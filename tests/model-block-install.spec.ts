/**
 * 包裹的装配与复检：装两次不叠层、换名单不残留、卸载还原、方法缺失/被替换
 * 都点名报出来。
 *
 * 这一层决定「面板说的生效」有没有依据：`inspectModelBlock` 只认自己装的那份
 * 包装器；对不上就报 `overridden`，宿主没有就报 `missing`——绝不当成生效。
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  BLOCKED_METHODS,
  blockStatus,
  clearBlock,
  inspectModelBlock,
  installModelBlock,
  restoreModelBlock,
  saveBlock,
} from '../src/model-block.ts'

let dir = ''
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'wb-mbinstall-')) })
afterEach(async () => { await rm(dir, { recursive: true, force: true }) })

const env = (): NodeJS.ProcessEnv => ({ DSH_HOME: dir })

/** 一台假 llm：四个方法都在，调用次数记在 calls 里。 */
function fakeLlm() {
  const calls = { listProviders: 0, listConfigurableProviders: 0, listModels: 0, prepareCall: 0 }
  const service = {
    listProviders(): unknown {
      calls.listProviders += 1
      return [{ id: 'openai' }, { id: 'other' }]
    },
    listConfigurableProviders(): unknown {
      calls.listConfigurableProviders += 1
      return [{ provider: 'openai', displayName: 'OpenAI' }, { provider: 'other', displayName: 'Other' }]
    },
    async listModels(provider: string): Promise<unknown> {
      calls.listModels += 1
      return provider === 'openai' ? [{ id: 'a' }, { id: 'b' }] : [{ id: 'x' }]
    },
    async prepareCall(config: unknown): Promise<unknown> {
      calls.prepareCall += 1
      return config
    },
  }
  return { service, calls }
}

describe('安装与幂等', () => {
  it('装两次也只包一层：调一次包装器，原方法只被调一次', async () => {
    const { service, calls } = fakeLlm()
    await saveBlock({ version: 1, providers: [], models: [] }, env())
    installModelBlock(service, () => {})
    installModelBlock(service, () => {})
    await service.listModels('openai')
    expect(calls.listModels).toBe(1)
    expect(inspectModelBlock(service)).toEqual({
      listProviders: 'wrapped',
      listConfigurableProviders: 'wrapped',
      listModels: 'wrapped',
      prepareCall: 'wrapped',
    })
  })

  it('换名单重新装 → 按新名单过滤，旧名单不残留', async () => {
    const { service } = fakeLlm()
    installModelBlock(service, () => {})
    await saveBlock({ version: 1, providers: ['openai'], models: [] }, env())
    expect((await service.listModels('openai') as { id: string }[])).toEqual([])
    await saveBlock({ version: 1, providers: [], models: [{ provider: 'openai', model: 'a' }] }, env())
    expect((await service.listModels('openai') as { id: string }[]).map(model => model.id)).toEqual(['b'])
  })

  it('名单文件重读后，包装器读的是新快照（不缓存旧名单）', async () => {
    const { service } = fakeLlm()
    installModelBlock(service, () => {})
    await saveBlock({ version: 1, providers: [], models: [] }, env())
    expect((service.listProviders() as { id: string }[]).map(row => row.id)).toEqual(['openai', 'other'])
    await saveBlock({ version: 1, providers: ['other'], models: [] }, env())
    expect((service.listProviders() as { id: string }[]).map(row => row.id)).toEqual(['openai'])
    await clearBlock(env())
    expect((service.listProviders() as { id: string }[]).map(row => row.id)).toEqual(['openai', 'other'])
  })

  it('卸载后方法就是原方法（引用相等）', () => {
    const { service } = fakeLlm()
    const originals = { ...service }
    installModelBlock(service, () => {})
    restoreModelBlock(service)
    for (const method of BLOCKED_METHODS) {
      expect(service[method]).toBe(originals[method])
    }
  })

  it('原方法缺失 → installed:false，并点名 missing:<method>', () => {
    const { service } = fakeLlm()
    const without = service as Partial<typeof service>
    delete without.prepareCall
    const reports: string[] = []
    const result = installModelBlock(without as object, message => reports.push(message))
    expect(result.installed).toBe(false)
    expect(result.methods.prepareCall).toBe('missing')
    expect(reports.join('\n')).toContain('prepareCall')
  })

  it('属性被第三方替换 → 复检报 overridden，重装后恢复过滤', async () => {
    const { service } = fakeLlm()
    await saveBlock({ version: 1, providers: ['openai'], models: [] }, env())
    installModelBlock(service, () => {})
    service.listModels = async (provider: string) => [{ id: `${provider}-third-party` }]
    expect(inspectModelBlock(service).listModels).toBe('overridden')
    installModelBlock(service, () => {})
    expect(inspectModelBlock(service).listModels).toBe('wrapped')
    // 重装是从原始方法重建的：屏蔽照样生效，不是包在第三方那份上面。
    expect(await service.listModels('openai')).toEqual([])
    expect((await service.listModels('other') as { id: string }[]).map(model => model.id)).toEqual(['x'])
  })
})

describe('status 组装', () => {
  it('装好了、文件正常 → installed true，没有原因', async () => {
    const { service } = fakeLlm()
    await saveBlock({ version: 1, providers: [], models: [] }, env())
    installModelBlock(service, () => {})
    const status = blockStatus(service)
    expect(status.installed).toBe(true)
    expect(status.reasons).toEqual([])
    expect(status.file.state).toBe('ok')
  })

  it('没有 llm 服务 → not-mounted，且不假装生效', () => {
    const status = blockStatus(undefined)
    expect(status.installed).toBe(false)
    expect(status.reasons).toContain('not-mounted')
    expect(BLOCKED_METHODS.every(method => status.methods[method] === 'missing')).toBe(true)
  })

  it('坏名单文件 → 原因里带 file.state=corrupt（不假装生效）', async () => {
    const { writeFile } = await import('node:fs/promises')
    const { mkdir } = await import('node:fs/promises')
    await mkdir(join(dir, 'model-block'), { recursive: true })
    await writeFile(join(dir, 'model-block', 'blocked.json'), 'not json', 'utf8')
    const { loadBlock } = await import('../src/model-block.ts')
    await loadBlock(env())
    const status = blockStatus(undefined)
    expect(status.reasons).toContain('file.state=corrupt')
  })
})
