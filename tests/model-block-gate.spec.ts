/**
 * 门禁：`llm.prepareCall` 是唯一真拒绝的地方。
 *
 * 为什么必须在这里拒：宿主 `prompt` 不校验模型（`requireModel` 只被 `selectModel`
 * 调），而 `listModels` 的注释写明目录成员不约束核心路由；每步必经的是
 * `prepareCall`。所以「看不见」之外还得有一道「发不出去」。
 *
 * 拒绝的文案由我们自己抛：宿主原生文案（`Select an available model…`、
 * `No adapter registered…`）既不带提供方名字，也不说去哪儿恢复。
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { clearBlock, installModelBlock, installModelBlock as install, saveBlock } from '../src/model-block.ts'

let dir = ''
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'wb-mbgate-')) })
afterEach(async () => { await rm(dir, { recursive: true, force: true }) })

const env = (): NodeJS.ProcessEnv => ({ DSH_HOME: dir })

function fakeLlm() {
  const seen: unknown[] = []
  return {
    seen,
    listProviders: () => [],
    listConfigurableProviders: () => [],
    listModels: async () => [],
    async prepareCall(config: unknown): Promise<unknown> {
      seen.push(config)
      return { prepared: config }
    },
  }
}

describe('prepareCall 门禁', () => {
  it('被屏蔽的模型 → 抛错，文案含 provider/model 与恢复路径', async () => {
    const service = fakeLlm()
    await saveBlock({ version: 1, providers: [], models: [{ provider: 'openai', model: 'gpt-4o' }] }, env())
    install(service, () => {})
    await expect(service.prepareCall({ provider: 'openai', model: 'gpt-4o' })).rejects.toThrow(/openai\/gpt-4o/)
    await expect(service.prepareCall({ provider: 'openai', model: 'gpt-4o' })).rejects.toThrow(/Settings →/)
    // 拒绝发生在调用原方法之前：一个字节都没发出去。
    expect(service.seen).toEqual([])
  })

  it('提供方整块屏蔽 → 文案点名提供方（不是泛化的「模型不可用」）', async () => {
    const service = fakeLlm()
    await saveBlock({ version: 1, providers: ['openai'], models: [] }, env())
    installModelBlock(service, () => {})
    await expect(service.prepareCall({ provider: 'openai', model: 'whatever' })).rejects.toThrow(/provider openai/)
    expect(service.seen).toEqual([])
  })

  it('未屏蔽的 route 照常放行，参数原样交给原方法', async () => {
    const service = fakeLlm()
    await saveBlock({ version: 1, providers: ['openai'], models: [{ provider: 'openai', model: 'gpt-4o' }] }, env())
    install(service, () => {})
    const config = { provider: 'deepseek-official', model: 'deepseek-chat' }
    const prepared = await service.prepareCall(config) as { prepared: unknown }
    expect(prepared.prepared).toEqual(config)
    expect(service.seen).toEqual([config])
  })

  it('全部恢复（reset）之后同一个 route 又能发出去', async () => {
    const service = fakeLlm()
    await saveBlock({ version: 1, providers: [], models: [{ provider: 'openai', model: 'gpt-4o' }] }, env())
    install(service, () => {})
    await expect(service.prepareCall({ provider: 'openai', model: 'gpt-4o' })).rejects.toThrow()
    await clearBlock(env())
    await expect(service.prepareCall({ provider: 'openai', model: 'gpt-4o' })).resolves.toBeDefined()
  })

  it('形状不对的 config 不拦（让宿主自己报错，别抢它的判断）', async () => {
    const service = fakeLlm()
    await saveBlock({ version: 1, providers: ['openai'], models: [] }, env())
    install(service, () => {})
    await expect(service.prepareCall(null)).resolves.toBeDefined()
    await expect(service.prepareCall({})).resolves.toBeDefined()
  })
})
