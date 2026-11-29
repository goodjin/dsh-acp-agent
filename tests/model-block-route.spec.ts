/**
 * 路由的契约：GET 给未过滤清单 + 名单 + 生效自检，POST 增量改名单。
 *
 * 两个容易搞反的点，这里都钉住：
 * - GET 读的是**原始方法**：被屏蔽的提供方照样列出来，否则面板里消失、只剩
 *   「全部恢复」一条路；
 * - 只能改本机能管的提供方（可配置目录里、且不是 deepseek-account），或者
 *   名单里已有的失效条目——手改文件去屏蔽 ACP/别的插件行走不通。
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MODEL_BLOCK_ROUTE_PATH, registerModelBlockRoute } from '../src/model-block-route.ts'
import { currentBlock, modelBlockFilePath } from '../src/model-block.ts'

let dir = ''
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'wb-mbroute-')) })
afterEach(async () => { await rm(dir, { recursive: true, force: true }) })

const env = (): NodeJS.ProcessEnv => ({ DSH_HOME: dir })

/** 一台假 llm：两个 key 提供方 + 一个账号提供方。 */
function fakeLlm() {
  const calls = { listProviders: 0, listConfigurableProviders: 0, listModels: 0, prepareCall: 0 }
  return {
    calls,
    listProviders(): unknown {
      calls.listProviders += 1
      return [
        { id: 'openai', name: 'OpenAI' },
        { id: 'deepseek-official', name: 'DeepSeek' },
        { id: 'deepseek-account', name: 'DeepSeek Account' },
      ]
    },
    listConfigurableProviders(): unknown {
      calls.listConfigurableProviders += 1
      return [
        { provider: 'openai', displayName: 'OpenAI', settingsNs: 'pi-ai', settingsPath: [] },
        { provider: 'deepseek-official', displayName: 'DeepSeek', settingsNs: 'deepseek-api-key', settingsPath: [] },
        { provider: 'deepseek-account', displayName: 'DeepSeek Account', settingsNs: 'deepseek-account', settingsPath: [] },
      ]
    },
    async listModels(provider: string): Promise<unknown> {
      calls.listModels += 1
      if (provider === 'openai') return [{ id: 'gpt-4o', name: 'GPT-4o' }, { id: 'gpt-4o-mini', name: 'GPT-4o mini' }]
      if (provider === 'deepseek-official') return [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }]
      return [{ id: 'account-model', name: 'Account model' }]
    },
    async prepareCall(config: unknown): Promise<unknown> {
      calls.prepareCall += 1
      return config
    },
  }
}

type Handler = (req: unknown, res: unknown) => void | Promise<void>

/** 注册路由并交出 handler。 */
function mount(llm: object = fakeLlm(), admit: (req: unknown) => { rejection: number } | { peer: unknown } = () => ({ peer: {} })) {
  let handler: Handler | undefined
  const ctx = {
    effect: (factory: () => unknown) => factory(),
    webServer: {
      register(route: { path: string; handler: Handler }) {
        if (route.path === MODEL_BLOCK_ROUTE_PATH) handler = route.handler
        return () => {}
      },
    },
    connection: { admit },
    llm,
  }
  registerModelBlockRoute(ctx as never, { llm, env: env() })
  expect(handler).toBeDefined()
  return handler!
}

async function call(handler: Handler, method: string, body?: unknown): Promise<{ status: number; headers: Record<string, string>; text: string; json: Record<string, unknown> | undefined }> {
  const chunks = body === undefined ? [] : [typeof body === 'string' ? body : JSON.stringify(body)]
  const req = {
    method,
    [Symbol.asyncIterator](): AsyncIterator<Buffer> {
      let index = 0
      return {
        next: async () => (index < chunks.length
          ? { value: Buffer.from(chunks[index++] as string), done: false }
          : { value: undefined as never, done: true }),
      }
    },
  }
  let status = 0
  let text = ''
  const headers: Record<string, string> = {}
  const res = {
    writeHead(code: number, extra?: Record<string, string>) {
      status = code
      for (const [name, value] of Object.entries(extra ?? {})) headers[name.toLowerCase()] = value
    },
    end(payload?: string) { text = payload ?? '' },
  }
  await handler(req, res)
  let json: Record<string, unknown> | undefined
  try {
    json = JSON.parse(text) as Record<string, unknown>
  } catch {
    json = undefined
  }
  return { status, headers, text, json }
}

describe('GET', () => {
  it('列出可配置的 key 提供方（去掉 deepseek-account）+ 各自模型 + 名单 + 自检', async () => {
    const handler = mount()
    const reply = await call(handler, 'GET')
    expect(reply.status).toBe(200)
    expect(reply.headers['cache-control']).toBe('no-store')
    const providers = reply.json?.['providers'] as { id: string; name: string; models: { id: string }[] }[]
    expect(providers.map(provider => provider.id)).toEqual(['openai', 'deepseek-official'])
    expect(providers[0]?.models.map(model => model.id)).toEqual(['gpt-4o', 'gpt-4o-mini'])
    expect(reply.json?.['blocked']).toEqual({ providers: [], models: [] })
    const status = reply.json?.['status'] as { installed: boolean; methods: Record<string, string>; file: { state: string }; reasons: string[] }
    expect(status.installed).toBe(true)
    expect(status.methods).toEqual({
      listProviders: 'wrapped',
      listConfigurableProviders: 'wrapped',
      listModels: 'wrapped',
      prepareCall: 'wrapped',
    })
    expect(status.reasons).toEqual([])
  })

  it('被屏蔽的提供方照样列出来（读的是未过滤的原始方法），并出现在 blocked 里', async () => {
    const handler = mount()
    await call(handler, 'POST', { action: 'set-provider', provider: 'openai', blocked: true })
    const reply = await call(handler, 'GET')
    const providers = reply.json?.['providers'] as { id: string; models: unknown[] }[]
    expect(providers.map(provider => provider.id)).toContain('openai')
    expect(providers.find(provider => provider.id === 'openai')?.models.length).toBe(2)
    expect(reply.json?.['blocked']).toEqual({ providers: ['openai'], models: [] })
  })

  it('清单里的模型读不出来（没配 key / 适配器未起）→ 提供方仍列出，模型为空', async () => {
    const llm = fakeLlm()
    llm.listModels = async (provider: string) => {
      if (provider === 'openai') throw new Error('NO_ADAPTER')
      return [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }]
    }
    const handler = mount(llm)
    const reply = await call(handler, 'GET')
    const providers = reply.json?.['providers'] as { id: string; models: unknown[] }[]
    expect(providers.map(provider => provider.id)).toEqual(['openai', 'deepseek-official'])
    expect(providers.find(provider => provider.id === 'openai')?.models).toEqual([])
  })
})

describe('POST', () => {
  it('set-provider 增量并入并落盘；再 GET 读回同一份', async () => {
    const handler = mount()
    const reply = await call(handler, 'POST', { action: 'set-provider', provider: 'openai', blocked: true })
    expect(reply.status).toBe(200)
    const view = reply.json?.['view'] as { blocked: { providers: string[] } }
    expect(view.blocked.providers).toEqual(['openai'])
    const text = JSON.parse(await readFile(modelBlockFilePath(env()), 'utf8')) as { providers: string[] }
    expect(text.providers).toEqual(['openai'])
    const read = await call(handler, 'GET')
    expect((read.json?.['blocked'] as { providers: string[] }).providers).toEqual(['openai'])
  })

  it('set-model 只管那一条；取消后名单回空', async () => {
    const handler = mount()
    let reply = await call(handler, 'POST', { action: 'set-model', provider: 'openai', model: 'gpt-4o', blocked: true })
    expect((reply.json?.['view'] as { blocked: { models: unknown[] } }).blocked.models).toEqual([{ provider: 'openai', model: 'gpt-4o' }])
    reply = await call(handler, 'POST', { action: 'set-model', provider: 'openai', model: 'gpt-4o', blocked: false })
    expect((reply.json?.['view'] as { blocked: { models: unknown[] } }).blocked.models).toEqual([])
  })

  it('屏蔽提供方不级联清掉下面的模型条目；解除后逐模型屏蔽照旧', async () => {
    const handler = mount()
    await call(handler, 'POST', { action: 'set-model', provider: 'openai', model: 'gpt-4o', blocked: true })
    await call(handler, 'POST', { action: 'set-provider', provider: 'openai', blocked: true })
    let reply = await call(handler, 'GET')
    expect(reply.json?.['blocked']).toEqual({ providers: ['openai'], models: [{ provider: 'openai', model: 'gpt-4o' }] })
    await call(handler, 'POST', { action: 'set-provider', provider: 'openai', blocked: false })
    reply = await call(handler, 'GET')
    expect(reply.json?.['blocked']).toEqual({ providers: [], models: [{ provider: 'openai', model: 'gpt-4o' }] })
  })

  it('不是 key 提供方 → not-ours（deepseek-account、ACP 行都进不来）', async () => {
    const handler = mount()
    for (const provider of ['deepseek-account', 'acp:qoder', 'qoder']) {
      const reply = await call(handler, 'POST', { action: 'set-provider', provider, blocked: true })
      expect(reply.json?.['ok']).toBe(false)
      expect(reply.json?.['code']).toBe('not-ours')
    }
  })

  it('名单里已有的失效提供方可以解除（不因为目录里没有就锁死）', async () => {
    await mkdir(join(dir, 'model-block'), { recursive: true })
    await writeFile(modelBlockFilePath(env()), JSON.stringify({ version: 1, providers: ['gone-provider'], models: [] }), 'utf8')
    const handler = mount()
    const reply = await call(handler, 'POST', { action: 'set-provider', provider: 'gone-provider', blocked: false })
    expect(reply.json?.['ok']).toBe(true)
    expect((reply.json?.['view'] as { blocked: { providers: string[] } }).blocked.providers).toEqual([])
  })

  it('reset 删文件、名单回空；reload 重读文件', async () => {
    const handler = mount()
    await call(handler, 'POST', { action: 'set-provider', provider: 'openai', blocked: true })
    let reply = await call(handler, 'POST', { action: 'reset' })
    expect((reply.json?.['view'] as { blocked: { providers: string[] } }).blocked.providers).toEqual([])
    await expect(readFile(modelBlockFilePath(env()), 'utf8')).rejects.toThrow()
    await mkdir(join(dir, 'model-block'), { recursive: true })
    await writeFile(modelBlockFilePath(env()), JSON.stringify({ version: 1, providers: ['deepseek-official'], models: [] }), 'utf8')
    reply = await call(handler, 'POST', { action: 'reload' })
    expect((reply.json?.['view'] as { blocked: { providers: string[] } }).blocked.providers).toEqual(['deepseek-official'])
  })

  it('动作或参数不对 → bad-request', async () => {
    const handler = mount()
    let reply = await call(handler, 'POST', { action: 'nonsense' })
    expect(reply.json?.['code']).toBe('bad-request')
    reply = await call(handler, 'POST', { action: 'set-provider', blocked: true })
    expect(reply.json?.['code']).toBe('bad-request')
    reply = await call(handler, 'POST', { action: 'set-model', provider: 'openai', blocked: true })
    expect(reply.json?.['code']).toBe('bad-request')
    reply = await call(handler, 'POST', { action: 'set-provider', provider: 'openai', blocked: 'yes' })
    expect(reply.json?.['code']).toBe('bad-request')
  })

  it('写失败：应答 write-failed，快照保持上一次成功的那份（不停在中途读到的名单）', async () => {
    const handler = mount()
    await call(handler, 'POST', { action: 'set-provider', provider: 'openai', blocked: true })
    expect([...currentBlock().providers]).toEqual(['openai'])
    // 让接下来的写必然失败：把目标路径换成非空目录（rename 覆盖目录会 ENOTDIR/EISDIR）。
    const path = modelBlockFilePath(env())
    await rm(path, { force: true })
    await mkdir(path, { recursive: true })
    await writeFile(join(path, 'occupied'), 'x', 'utf8')
    const reply = await call(handler, 'POST', { action: 'set-provider', provider: 'deepseek-official', blocked: true })
    expect(reply.json?.['ok']).toBe(false)
    expect(reply.json?.['code']).toBe('write-failed')
    // 快照没有被这次失败的写换掉，也没有停在事务里读到的那份。
    expect([...currentBlock().providers]).toEqual(['openai'])
  })

  it('超过 64 KiB 的请求体被拒（too-large）', async () => {
    const handler = mount()
    const reply = await call(handler, 'POST', JSON.stringify({ action: 'set-provider', provider: 'openai', blocked: true, pad: 'x'.repeat(70 * 1024) }))
    expect(reply.json?.['ok']).toBe(false)
    expect(reply.json?.['code']).toBe('too-large')
  })
})

describe('准入与形状', () => {
  it('admit 拒绝 → 401/403 短体，不落任何东西', async () => {
    const handler = mount(fakeLlm(), () => ({ rejection: 401 }))
    const reply = await call(handler, 'GET')
    expect(reply.status).toBe(401)
    expect(reply.text).toBe('unauthorized')
  })

  it('非 GET/POST → 405 带 allow', async () => {
    const handler = mount()
    const reply = await call(handler, 'PUT')
    expect(reply.status).toBe(405)
    expect(reply.headers['allow']).toBe('GET, POST')
  })

  it('POST 应答形状 = { ok:true, view:{ providers, blocked, status } }', async () => {
    const handler = mount()
    const reply = await call(handler, 'POST', { action: 'set-provider', provider: 'openai', blocked: true })
    const view = reply.json?.['view'] as { providers: unknown[]; blocked: unknown; status: { installed: boolean } }
    expect(Array.isArray(view.providers)).toBe(true)
    expect(view.status.installed).toBe(true)
  })
})
