/**
 * 包裹的装配与复检：装两次不叠层、换名单不残留、卸载还原、方法缺失/被替换
 * 都点名报出来。
 *
 * 这一层决定「面板说的生效」有没有依据：`inspectModelBlock` 只认自己装的那份
 * 包装器；对不上就报 `overridden`，宿主没有就报 `missing`——绝不当成生效。
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  BLOCKED_METHODS,
  apply,
  blockSnapshotAt,
  blockStatus,
  clearBlock,
  currentBlock,
  inspectModelBlock,
  installModelBlock,
  loadBlock,
  modelBlockFilePath,
  readBlockState,
  restoreModelBlock,
  saveBlock,
  saveBlockUnlocked,
  withBlockLock,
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

/**
 * 阻断 1 的回归（审评 record 3348155c）：插件挂载时的首次读名单不能绕过写链。
 *
 * 老实现里 `apply` 的 `loadBlock()` 直接读文件并把结果写进模块快照——如果它和
 * 一条正在进行的勾选事务撞上，快照会被换成「读到的别人的名单」，而事务随后仍按
 * 自己早就读到的旧名单写回并回 ok。修法：读名单的发布也走同一条链
 * (`withBlockLock`)，快照只在链内移动。
 */
describe('挂载读与写事务交错（阻断 1 回归）', () => {
  /** 让出几个微任务/宏任务，等链上的任务推进。 */
  const tick = async (): Promise<void> => { await new Promise(resolve => { setTimeout(resolve, 0) }) }

  const mountCtx = (service: object): unknown => ({
    inject: (_deps: string[], body: (child: unknown) => void) => body({ llm: service }),
    effect: (factory: () => unknown) => factory(),
    logger: { warn: () => {} },
  })

  it('挂载读排队在写事务之后：事务完成前快照不动，结束后快照与文件一致', async () => {
    const { service } = fakeLlm()
    // `apply` 的挂载读用的是 process.env（生产语义）；这里把它指到临时 DSH_HOME。
    const previousHome = process.env['DSH_HOME']
    process.env['DSH_HOME'] = dir
    try {
      // 文件与快照都是 A（['openai']）。
      await saveBlock({ version: 1, providers: ['openai'], models: [] }, env())
      const before = blockSnapshotAt()
      // 另一进程在我们读完之后改了文件：文件变成 B，而本进程快照仍是 A。
      await writeFile(
        modelBlockFilePath(env()),
        JSON.stringify({ version: 1, providers: ['deepseek-official'], models: [] }),
        'utf8',
      )
      // 一条正在进行的写事务（等价于一次勾选）：先占住链，暂停，再写 C。
      let release!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      const inflight = withBlockLock(async () => {
        await gate
        await saveBlockUnlocked({ version: 1, providers: ['other'], models: [] }, env())
      })
      await tick()
      // 挂载（重载/重挂）在事务进行中发生：它的首次读必须排在这条链后面。
      apply(mountCtx(service))
      // 另一条等价的读（面板「重新读取」/下一次 GET 的读路径）：同样不得抢跑。
      let readSettled = false
      const pendingRead = loadBlock(env()).finally(() => { readSettled = true })
      const race = await Promise.race([
        pendingRead.then(() => 'read' as const),
        new Promise<'chain'>(resolve => { setTimeout(() => resolve('chain'), 30) }),
      ])
      // 关键断言：链被占着时读不能完成（老实现读文件后立刻发布，这里会拿到 'read'）。
      expect(race).toBe('chain')
      expect(readSettled).toBe(false)
      // 快照仍是 A：没有被「读到的 B」覆盖，时间戳也没动。
      expect([...currentBlock().providers]).toEqual(['openai'])
      expect(blockSnapshotAt()).toBe(before)
      release()
      await inflight
      await pendingRead
      await tick()
      // 事务写完之后挂载读才发布：快照 = 文件 = C，两边一致。
      const file = JSON.parse(await readFile(modelBlockFilePath(env()), 'utf8')) as { providers: string[] }
      expect([...currentBlock().providers]).toEqual(file.providers)
      expect(file.providers).toEqual(['other'])
    } finally {
      if (previousHome === undefined) delete process.env['DSH_HOME']
      else process.env['DSH_HOME'] = previousHome
    }
  })

  it('并发 6 次写 + 3 次挂载式读：最终快照与文件一致，最后一条应答与文件一致', async () => {
    const { service } = fakeLlm()
    await clearBlock(env())
    const models = ['m1', 'm2', 'm3', 'm4', 'm5', 'm6']
    const writes = models.map(model => withBlockLock(async () => {
      const { list } = await readBlockState(env())
      const next = {
        version: 1 as const,
        providers: [...list.providers],
        models: [...list.models, { provider: 'openai', model }],
      }
      await saveBlockUnlocked(next, env())
      return next
    }))
    const reads = [loadBlock(env()), loadBlock(env()), loadBlock(env())]
    const [written] = await Promise.all([Promise.all(writes), Promise.all(reads)])
    const file = JSON.parse(await readFile(modelBlockFilePath(env()), 'utf8')) as {
      providers: string[]
      models: { provider: string; model: string }[]
    }
    expect(file.models.map(entry => entry.model).sort()).toEqual([...models].sort())
    expect(listOfSnapshot()).toEqual({ providers: file.providers, models: file.models })
    // 每条写事务的应答（它自己写进去的那份）都能在最终文件里找到。
    for (const reply of written) {
      for (const entry of reply.models) expect(file.models).toContainEqual(entry)
    }
  })

  it('写失败不移动快照（仍是最后一次成功的那份，不是中途读到的）', async () => {
    const { service } = fakeLlm()
    await saveBlock({ version: 1, providers: ['openai'], models: [] }, env())
    const path = modelBlockFilePath(env())
    // 让写必然失败：目标路径被一个非空目录占住（rename 覆盖目录会 ENOTDIR/EISDIR）。
    await rm(path, { force: true })
    await mkdir(path, { recursive: true })
    await writeFile(join(path, 'occupied'), 'x', 'utf8')
    const reports: string[] = []
    installModelBlock(service, message => reports.push(message))
    await expect(
      withBlockLock(async () => {
        await readBlockState(env())
        await saveBlockUnlocked({ version: 1, providers: ['other'], models: [] }, env())
      }),
    ).rejects.toThrow()
    // 快照还是最后一次成功写进去的 A：既没有被失败写入「换掉」，也没有停在中途读到的空名单。
    expect([...currentBlock().providers]).toEqual(['openai'])
  })
})

/** 快照转成文件形状（与 listOf 一致），给「快照 = 文件」的断言用。 */
function listOfSnapshot(): { providers: string[]; models: { provider: string; model: string }[] } {
  const snapshot = currentBlock()
  const models: { provider: string; model: string }[] = []
  for (const provider of [...snapshot.models.keys()].sort()) {
    for (const model of [...(snapshot.models.get(provider) ?? [])].sort()) models.push({ provider, model })
  }
  return { providers: [...snapshot.providers].sort(), models }
}
