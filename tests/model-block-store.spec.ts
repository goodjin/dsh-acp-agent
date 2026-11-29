/**
 * 名单的存储层：原子写、写串行、坏文件降级、上限截断、reset 删文件。
 *
 * 最要紧的一条：坏文件时**什么都不屏蔽**，模型清单原样——不是空清单。空清单
 * 会把当前模型踢出目录（本仓 codex 的教训），「屏蔽坏了」不该变成「全都没了」。
 */

import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  MAX_PROVIDERS,
  blockSnapshotAt,
  clearBlock,
  currentBlock,
  installModelBlock,
  listOf,
  loadBlock,
  modelBlockFilePath,
  parseBlockFile,
  readBlockFile,
  saveBlock,
  snapshotOf,
} from '../src/model-block.ts'

let dir = ''
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'wb-mbstore-')) })
afterEach(async () => { await rm(dir, { recursive: true, force: true }) })

const env = (): NodeJS.ProcessEnv => ({ DSH_HOME: dir })

describe('路径', () => {
  it('落在 ${DSH_HOME}/model-block/blocked.json', () => {
    expect(modelBlockFilePath({ DSH_HOME: '/tmp/x' })).toBe('/tmp/x/model-block/blocked.json')
  })
})

describe('原子写', () => {
  it('写出来的文件可解析，且不留临时文件', async () => {
    await saveBlock({ version: 1, providers: ['openai'], models: [{ provider: 'openai', model: 'a' }] }, env())
    const text = await readFile(modelBlockFilePath(env()), 'utf8')
    expect(JSON.parse(text)).toEqual({ version: 1, providers: ['openai'], models: [{ provider: 'openai', model: 'a' }] })
    const entries = await readdir(join(dir, 'model-block'))
    expect(entries.filter(name => name.includes('.tmp-'))).toEqual([])
  })

  it('并发两次写按调用顺序串行（后写的赢），文件始终完整', async () => {
    const first: Parameters<typeof saveBlock>[0] = { version: 1, providers: ['openai'], models: [] }
    const second: Parameters<typeof saveBlock>[0] = { version: 1, providers: ['other'], models: [] }
    await Promise.all([saveBlock(first, env()), saveBlock(second, env())])
    const text = await readFile(modelBlockFilePath(env()), 'utf8')
    expect(JSON.parse(text)).toEqual({ version: 1, providers: ['other'], models: [] })
    const entries = await readdir(join(dir, 'model-block'))
    expect(entries.filter(name => name.includes('.tmp-'))).toEqual([])
  })

  it('写成功后快照同步换新（过滤器立刻按新名单）', async () => {
    await saveBlock({ version: 1, providers: ['openai'], models: [] }, env())
    expect(currentBlock().providers.has('openai')).toBe(true)
    expect(blockSnapshotAt()).toBeGreaterThan(0)
  })
})

describe('读与降级', () => {
  it('没有文件 → 空名单 + missing（正常状态，不是错误）', async () => {
    const state = await loadBlock(env())
    expect(state.state).toBe('missing')
    expect(currentBlock().providers.size).toBe(0)
    expect(currentBlock().models.size).toBe(0)
  })

  it('坏 JSON → 空名单 + corrupt，且 listModels 仍返回全量（不是空）', async () => {
    await mkdir(join(dir, 'model-block'), { recursive: true })
    await writeFile(join(dir, 'model-block', 'blocked.json'), '{oops', 'utf8')
    const state = await loadBlock(env())
    expect(state.state).toBe('corrupt')
    const service = {
      listProviders: () => [{ id: 'openai' }],
      listConfigurableProviders: () => [{ provider: 'openai' }],
      listModels: async (_provider: string) => [{ id: 'a' }, { id: 'b' }],
      prepareCall: async () => ({}),
    }
    installModelBlock(service, () => {})
    const models = await service.listModels('openai') as { id: string }[]
    expect(models.map(model => model.id)).toEqual(['a', 'b'])
  })

  it('字段类型错 → partial，好条目保留', () => {
    const parsed = parseBlockFile(JSON.stringify({
      version: 1,
      providers: ['openai', 42],
      models: [{ provider: 'openai', model: 'a' }, { provider: 'openai' }, 'nope'],
    }), '/x')
    expect(parsed.file.state).toBe('partial')
    expect(parsed.list.providers).toEqual(['openai'])
    expect(parsed.list.models).toEqual([{ provider: 'openai', model: 'a' }])
    expect(parsed.file.error).toBeDefined()
  })

  it('空白与重复不算无效条目（不标 partial，也不挤占上限）', () => {
    const parsed = parseBlockFile(JSON.stringify({
      version: 1,
      providers: ['  ', 'openai', 'openai', '', 'other'],
      models: [
        { provider: 'openai', model: 'a' },
        { provider: 'openai', model: 'a' },
        { provider: 'openai', model: '   ' },
      ],
    }), '/x')
    // 只有「认不出来的条目」才计入丢弃：空白与重复静默跳过。
    expect(parsed.file.state).toBe('ok')
    expect(parsed.list.providers).toEqual(['openai', 'other'])
    expect(parsed.list.models).toEqual([{ provider: 'openai', model: 'a' }])
    // 真正认不出来的（数字 / 缺字段 / 非对象）照旧计入并标 partial。
    const bad = parseBlockFile(JSON.stringify({ version: 1, providers: [42], models: ['nope'] }), '/x')
    expect(bad.file.state).toBe('partial')
    expect(bad.file.error).toContain('2 invalid entries ignored')
  })

  it('顶层不是对象 / providers 不是数组 → corrupt', () => {
    expect(parseBlockFile('[]', '/x').file.state).toBe('corrupt')
    expect(parseBlockFile('{"providers":"openai"}', '/x').file.state).toBe('corrupt')
    expect(parseBlockFile('{"models":{}}', '/x').file.state).toBe('corrupt')
  })

  it('存在但两个清单都没有（{} / 只有 version）→ partial，仍按空名单处理', async () => {
    // 安全语义不变（不屏蔽任何东西），但不再读成「一切正常」：这份文件不是本插件
    // 写出来的形状，用户手改坏了要看得见（面板黄条说明），不能静默当成空名单。
    const path = join(dir, 'model-block', 'blocked.json')
    await mkdir(join(dir, 'model-block'), { recursive: true })
    await writeFile(path, '{}', 'utf8')
    const empty = await parseBlockFile('{}', '/x')
    expect(empty.file.state).toBe('partial')
    expect(empty.file.error).toBeDefined()
    expect(empty.list).toEqual({ version: 1, providers: [], models: [] })
    expect(parseBlockFile('{"version":1}', '/x').file.state).toBe('partial')
    const read = await readBlockFile(path)
    expect(read.file.state).toBe('partial')
    // 只写了其中一个字段是可以理解的内容：照样按 ok 处理（另一个当空清单）。
    expect(parseBlockFile('{"providers":["openai"]}', '/x').file.state).toBe('ok')
    expect(parseBlockFile('{"models":[]}', '/x').file.state).toBe('ok')
    const missing = await readBlockFile(join(dir, 'nope', 'blocked.json'))
    expect(missing.file.state).toBe('missing')
  })

  it('未知 provider/model 条目原样保留（不按当前清单剪枝）', async () => {
    await mkdir(join(dir, 'model-block'), { recursive: true })
    await writeFile(join(dir, 'model-block', 'blocked.json'), JSON.stringify({
      version: 1,
      providers: ['gone-provider'],
      models: [{ provider: 'gone-provider', model: 'gone-model' }],
    }), 'utf8')
    await loadBlock(env())
    await saveBlock(listOf(currentBlock()), env())
    const text = JSON.parse(await readFile(modelBlockFilePath(env()), 'utf8')) as { providers: string[]; models: { provider: string; model: string }[] }
    expect(text.providers).toEqual(['gone-provider'])
    expect(text.models).toEqual([{ provider: 'gone-provider', model: 'gone-model' }])
  })
})

describe('上限与 reset', () => {
  it('providers 超过上限 → 截断并记 partial', () => {
    const many = Array.from({ length: MAX_PROVIDERS + 5 }, (_, index) => `p${String(index)}`)
    const parsed = parseBlockFile(JSON.stringify({ version: 1, providers: many, models: [] }), '/x')
    expect(parsed.file.state).toBe('partial')
    expect(parsed.list.providers.length).toBe(MAX_PROVIDERS)
  })

  it('reset 删掉文件并清空快照', async () => {
    await saveBlock({ version: 1, providers: ['openai'], models: [] }, env())
    await clearBlock(env())
    const state = await readBlockFile(modelBlockFilePath(env()))
    expect(state.file.state).toBe('missing')
    expect(currentBlock().providers.size).toBe(0)
  })
})

describe('快照与清单互转', () => {
  it('快照 → 清单按 provider/model 排序，重复项去重', () => {
    const snapshot = snapshotOf({
      version: 1,
      providers: ['b', 'a', 'a'],
      models: [{ provider: 'b', model: 'z' }, { provider: 'a', model: 'y' }, { provider: 'a', model: 'y' }],
    })
    expect(listOf(snapshot)).toEqual({
      version: 1,
      providers: ['a', 'b'],
      models: [{ provider: 'a', model: 'y' }, { provider: 'b', model: 'z' }],
    })
  })
})
