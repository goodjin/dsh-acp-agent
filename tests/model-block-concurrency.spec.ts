/**
 * 路由级并发：并发的 POST 不能丢更新。
 *
 * 2026-11-29 实机复现（record ede85970）：reset 之后并发两个 `set-model`
 * （不同模型），两条都回 `ok:true`，但 `blocked.json` 只剩后写的那条；6 个并发
 * 只剩 1 条。根因是「读名单 → 合并 → 写名单」三段不在同一条串行链上——每个请求
 * 都基于同一份旧名单合并，后写覆盖先写；`serialised()` 当时只包住写文件那一段。
 *
 * 这里刻意从**HTTP 层**打：注册路由 → 起真 `http.createServer` → `fetch` 并发，
 * 断言「所有并发条目都在、返回体与最终文件一致、文件始终可解析、无 .tmp 残留」。
 * 只测 `saveBlock` 直调是抓不到这个缺陷的（那是修好之后才成立的局部性质）。
 */

import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { readdir, readFile } from 'node:fs/promises'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MODEL_BLOCK_ROUTE_PATH, registerModelBlockRoute } from '../src/model-block-route.ts'
import { modelBlockFilePath } from '../src/model-block.ts'

let home = ''
let server: ReturnType<typeof createServer> | null = null
let url = ''

beforeEach(async () => { home = await mkdtemp(join(tmpdir(), 'wb-mbrace-')) })
afterEach(async () => {
  if (server !== null) await new Promise<void>(resolve => { server?.close(() => resolve()) })
  server = null
  await rm(home, { recursive: true, force: true })
})

const env = (): NodeJS.ProcessEnv => ({ DSH_HOME: home })

/** 两个 key 提供方，各几个模型（模型 id 由调用方拼）。 */
function fakeLlm() {
  const catalog: Record<string, string[]> = {
    openai: ['gpt-4o', 'gpt-4o-mini', 'gpt-4.1', 'gpt-4.1-mini', 'o3', 'o4-mini', 'gpt-5', 'gpt-5-mini'],
    'deepseek-official': ['deepseek-chat', 'deepseek-reasoner'],
  }
  return {
    listProviders: () => Object.keys(catalog).map(id => ({ id, name: id })),
    listConfigurableProviders: () => Object.keys(catalog).map(provider => ({ provider, displayName: provider })),
    async listModels(provider: string): Promise<unknown> {
      return (catalog[provider] ?? []).map(id => ({ id, name: id }))
    },
    async prepareCall(config: unknown): Promise<unknown> { return config },
  }
}

/** 起一个真 HTTP 服务，路由就是生产注册的那一个 handler。 */
async function start(): Promise<void> {
  const llm = fakeLlm()
  let handler: ((req: unknown, res: unknown) => void | Promise<void>) | undefined
  const ctx = {
    effect: (factory: () => unknown) => factory(),
    webServer: {
      register(route: { path: string; handler: (req: unknown, res: unknown) => void | Promise<void> }) {
        if (route.path === MODEL_BLOCK_ROUTE_PATH) handler = route.handler
        return () => {}
      },
    },
    connection: { admit: () => ({ peer: {} }) },
    llm,
  }
  registerModelBlockRoute(ctx as never, { llm, env: env(), report: () => {} })
  if (handler === undefined) throw new Error('route not registered')
  const active = handler
  server = createServer((req, res) => { void active(req, res) })
  await new Promise<void>(resolve => { server?.listen(0, '127.0.0.1', () => resolve()) })
  const address = server.address() as AddressInfo
  url = `http://127.0.0.1:${String(address.port)}${MODEL_BLOCK_ROUTE_PATH}`
}

type Reply = {
  ok?: boolean
  code?: string
  view?: { blocked: { providers: string[]; models: { provider: string; model: string }[] } }
  blocked?: { providers: string[]; models: { provider: string; model: string }[] }
}

async function post(body: Record<string, unknown>): Promise<Reply> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return await response.json() as Reply
}

async function get(): Promise<Reply> {
  const response = await fetch(url)
  return await response.json() as Reply
}

/**
 * 落盘的那份名单（顺带断言文件仍然可解析）。文件不存在 = reset 赢了的空结果，
 * 不是失败。
 */
async function fileList(): Promise<{ providers: string[]; models: { provider: string; model: string }[] }> {
  let text: string
  try {
    text = await readFile(modelBlockFilePath(env()), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { providers: [], models: [] }
    throw error
  }
  return JSON.parse(text) as { providers: string[]; models: { provider: string; model: string }[] }
}

/** 目录里不许留临时文件（原子写的半成品）。 */
async function strayTmpFiles(): Promise<string[]> {
  try {
    const entries = await readdir(join(home, 'model-block'))
    return entries.filter(name => name.includes('.tmp-'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

describe('并发 POST 不丢更新', () => {
  it('2 个并发 set-model：两条都在，文件与最后一条应答一致', async () => {
    await start()
    await post({ action: 'reset' })
    const replies = await Promise.all([
      post({ action: 'set-model', provider: 'openai', model: 'gpt-4o', blocked: true }),
      post({ action: 'set-model', provider: 'openai', model: 'gpt-4o-mini', blocked: true }),
    ])
    expect(replies.every(reply => reply.ok === true)).toBe(true)
    const file = await fileList()
    expect(file.models).toHaveLength(2)
    expect(file.models).toEqual(expect.arrayContaining([
      { provider: 'openai', model: 'gpt-4o' },
      { provider: 'openai', model: 'gpt-4o-mini' },
    ]))
    // 最后完成的那条应答就是文件的那份（不是它读到的那份旧名单）。
    const richest = replies
      .map(reply => reply.view?.blocked.models ?? [])
      .sort((left, right) => right.length - left.length)[0] ?? []
    expect(richest).toEqual(file.models)
    expect(await get().then(reply => reply.blocked?.models)).toEqual(file.models)
    expect(await strayTmpFiles()).toEqual([])
  })

  it('6 个并发 set-model：6 条全在', async () => {
    await start()
    await post({ action: 'reset' })
    const models = ['gpt-4o', 'gpt-4o-mini', 'gpt-4.1', 'gpt-4.1-mini', 'o3', 'o4-mini']
    const replies = await Promise.all(models.map(model => post({ action: 'set-model', provider: 'openai', model, blocked: true })))
    expect(replies.filter(reply => reply.ok === true)).toHaveLength(6)
    const file = await fileList()
    expect(file.models.map(entry => entry.model).sort()).toEqual([...models].sort())
    // 每条应答都至少包含它自己那一条（没有「我 ok 了但其实没写进去」）。
    replies.forEach((reply, index) => {
      const own = { provider: 'openai', model: models[index] as string }
      expect(reply.view?.blocked.models ?? []).toContainEqual(own)
    })
    expect(await get().then(reply => reply.blocked?.models)).toEqual(file.models)
    expect(await strayTmpFiles()).toEqual([])
  })

  it('12 个并发（10 个模型 + 2 个提供方）：一条不丢', async () => {
    await start()
    await post({ action: 'reset' })
    const models = ['gpt-4o', 'gpt-4o-mini', 'gpt-4.1', 'gpt-4.1-mini', 'o3', 'o4-mini', 'gpt-5', 'gpt-5-mini', 'deepseek-chat', 'deepseek-reasoner']
    const requests = [
      ...models.map(model => post({
        action: 'set-model',
        provider: model.startsWith('deepseek') ? 'deepseek-official' : 'openai',
        model,
        blocked: true,
      })),
      post({ action: 'set-provider', provider: 'openai', blocked: true }),
      post({ action: 'set-provider', provider: 'deepseek-official', blocked: true }),
    ]
    const replies = await Promise.all(requests)
    expect(replies.filter(reply => reply.ok === true)).toHaveLength(12)
    const file = await fileList()
    expect(file.models.map(entry => entry.model).sort()).toEqual([...models].sort())
    expect([...file.providers].sort()).toEqual(['deepseek-official', 'openai'])
    const read = await get()
    expect(read.blocked).toEqual({ providers: file.providers, models: file.models })
    expect(await strayTmpFiles()).toEqual([])
  })

  it('并发里混一条 reset：文件要么空、要么只剩那一条，永不是半截/坏文件', async () => {
    await start()
    await post({ action: 'reset' })
    await Promise.all([
      post({ action: 'set-model', provider: 'openai', model: 'gpt-4o', blocked: true }),
      post({ action: 'reset' }),
    ])
    const file = await fileList()
    // 串行链把两种顺序都变成可解释的结果：reset 在后 = 空；reset 在前 = 那一条。
    expect(file.models.length).toBeLessThanOrEqual(1)
    if (file.models.length === 1) expect(file.models[0]).toEqual({ provider: 'openai', model: 'gpt-4o' })
    expect(file.providers).toEqual([])
    expect(await strayTmpFiles()).toEqual([])
  })

  it('并发取消 + 新增也能收敛（同一模型先加后删，最终只剩另一条）', async () => {
    await start()
    await post({ action: 'reset' })
    await post({ action: 'set-model', provider: 'openai', model: 'gpt-4o', blocked: true })
    await Promise.all([
      post({ action: 'set-model', provider: 'openai', model: 'gpt-4o', blocked: false }),
      post({ action: 'set-model', provider: 'openai', model: 'gpt-4o-mini', blocked: true }),
    ])
    const file = await fileList()
    expect(file.models).toEqual([{ provider: 'openai', model: 'gpt-4o-mini' }])
    expect(await strayTmpFiles()).toEqual([])
  })
})
