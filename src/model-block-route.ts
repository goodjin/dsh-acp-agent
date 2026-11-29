/**
 * Host-side entry for the settings section「屏蔽提供方与模型」.
 *
 * One exact route, GET and POST on the same path:
 * - GET  → the *unfiltered* provider/model list (a hidden provider must still be
 *          listed, otherwise it could never be restored), the hidden list, and
 *          the host's own self-check (`status`).
 * - POST → `set-provider` / `set-model` / `reset` / `reload`, merged into the
 *          current list and written atomically.
 *
 * Why the write lives on the host and not in the browser: the effect is a wrap
 * on the host's `llm` service, so the list and that in-memory snapshot must move
 * together; a browser cache cannot do that. It is also the only side that can
 * say whether the wrap is actually in place, which is the whole point of the
 * status field. The same envelope as the other routes in this repo: admission
 * through `connection.admit`, HTTP 200 + JSON (`no-store`) for every answer,
 * `405` with `allow`, bodies over 64 KiB refused.
 *
 * The attunement rule that keeps hand-edits from reaching other plugins: a
 * `set-*` provider must be one the host's configurable-provider directory
 * currently lists (and not `deepseek-account`), or already be in the hidden
 * list (so a stale entry can still be lifted). ACP / Codex / WorkBuddy / Qoder
 * rows are registered as adapters, never in that directory, so they cannot be
 * hidden from here at all.
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  BLOCKED_METHODS,
  DEEPSEEK_ACCOUNT_PROVIDER,
  blockStatus,
  blockViewOf,
  clearBlockUnlocked,
  currentBlock,
  inspectModelBlock,
  installModelBlock,
  listOf,
  loadBlock,
  publishBlock,
  rawMethod,
  readBlockState,
  saveBlockUnlocked,
  snapshotOf,
  withBlockLock,
} from './model-block.ts'
import type {
  BlockStatus,
  BlockView,
  BlockedEntry,
  BlockedList,
  BlockSnapshot,
} from './model-block.ts'

export const name = 'acp-agent-model-block-route'

/** webServer 挂路由；connection 做准入；llm 是包与读清单的对象。 */
export const inject = ['webServer', 'connection', 'llm']

/** exact 路由路径；浏览器侧的屏蔽段按这个常量取数。 */
export const MODEL_BLOCK_ROUTE_PATH = '/acp-agent/model-block'

/** 这个入口需要的宿主面（窄接口，测试立桩照这个来）。 */
export interface ModelBlockContext {
  effect(factory: () => unknown, label?: string): unknown
  webServer: {
    register(route: {
      kind: 'exact'
      path: string
      handler(request: IncomingMessage, response: ServerResponse): void | Promise<void>
    }): (() => void) | void
  }
  connection: {
    admit(request: IncomingMessage): { rejection: number } | { peer: unknown }
  }
  llm?: object
}

/** 注册时可选的注入面（测试用）；生产空着。 */
export interface ModelBlockRouteDeps {
  /** 换一个 llm 服务实例（测试注入假件；缺省用 ctx.llm）。 */
  readonly llm?: object
  /** 换一份环境（测试的 DSH_HOME）。 */
  readonly env?: NodeJS.ProcessEnv
  /** 换一个大声通报口（测试注入；缺省走 console.warn）。 */
  readonly report?: (message: string) => void
}

/** GET 应答：未过滤的清单 + 名单 + 生效自检。 */
export interface ModelBlockGetReply {
  readonly ok: true
  readonly providers: BlockView['providers']
  readonly blocked: BlockView['blocked']
  readonly status: BlockStatus
}

/** POST 成功应答：同一份视图（面板解析成同一份快照）。 */
export interface ModelBlockPostReply {
  readonly ok: true
  readonly view: {
    readonly providers: BlockView['providers']
    readonly blocked: BlockView['blocked']
    readonly status: BlockStatus
  }
}

/** POST 失败应答：`not-ours` = 不是本插件能管的提供方；`bad-request` = 动作或参数不对。 */
export interface ModelBlockFailureReply {
  readonly ok: false
  readonly code: 'not-ours' | 'bad-request' | 'too-large' | 'write-failed'
  readonly error: string
}

type Reply = ModelBlockGetReply | ModelBlockPostReply | ModelBlockFailureReply

/** What a parsed body may say. */
const ACTIONS = ['set-provider', 'set-model', 'reset', 'reload'] as const
type Action = (typeof ACTIONS)[number]

/**
 * 装载入口：挂上这条 exact 路由。
 * @param ctx - 宿主上下文（effect / webServer / connection / llm）。
 * @param deps - 可选注入面；测试换假件。
 */
export function apply(ctx: ModelBlockContext, deps: ModelBlockRouteDeps = {}): void {
  registerModelBlockRoute(ctx, deps)
}

/**
 * 注册屏蔽名单的读写路由。
 * @param ctx - 宿主上下文（effect / webServer / connection / llm）。
 * @param deps - 可选注入面；测试换假件。
 */
export function registerModelBlockRoute(ctx: ModelBlockContext, deps: ModelBlockRouteDeps = {}): void {
  const service = deps.llm ?? ctx.llm
  const env = deps.env ?? process.env
  const report = deps.report ?? ((message: string) => { console.warn(`[acp-agent] ${message}`) })

  /**
   * Re-attempt the wrap when the panel asks: a re-check that finds a method
   * replaced (or gone) is the only thing that can put hiding back. Installing
   * twice is safe — it rebuilds from the captured originals, never from the
   * property currently in place.
   */
  const ensureWrapped = (): void => {
    if (service === undefined) return
    const methods = inspectModelBlock(service)
    if (BLOCKED_METHODS.every(method => methods[method] === 'wrapped')) return
    installModelBlock(service, report)
  }

  /** The list has to be fresh and the wrap has to be in place before we answer. */
  const view = async (): Promise<ModelBlockPostReply['view']> => {
    // `loadBlock` publishes on the list's chain itself: a read taken while a
    // write is in flight queues behind it instead of replacing the snapshot with
    // the pre-write list.
    await loadBlock(env)
    ensureWrapped()
    const base = await blockViewOf(service)
    return { providers: base.providers, blocked: base.blocked, status: blockStatus(service) }
  }

  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: MODEL_BLOCK_ROUTE_PATH,
        async handler(req, res) {
          // 拒绝分支照抄官方 /api 的写法：状态码原样，短体固定。
          const admission = ctx.connection.admit(req)
          if ('rejection' in admission) {
            res.writeHead(admission.rejection)
            res.end(admission.rejection === 401 ? 'unauthorized' : 'forbidden')
            return
          }
          try {
            if (req.method === 'GET') {
              const fresh = await view()
              respondJson(res, { ok: true, ...fresh })
              return
            }
            if (req.method !== 'POST') {
              res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8', allow: 'GET, POST' })
              res.end('method not allowed')
              return
            }
            const body = await readBody(req)
            if (body === undefined) {
              respondJson(res, fail('too-large', 'request body is over 64 KiB'))
              return
            }
            const action = body['action']
            if (typeof action !== 'string' || !isAction(action)) {
              respondJson(res, fail('bad-request', 'action must be one of set-provider, set-model, reset, reload'))
              return
            }
            const applied = await applyAction(action, body)
            if ('ok' in applied) {
              respondJson(res, applied)
              return
            }
            respondJson(res, { ok: true, view: applied })
          } catch (error) {
            respondJson(res, fail('write-failed', error instanceof Error ? error.message : String(error)))
          }
        },
      }),
    'acp-agent-model-block-route: model block route',
  )

  /**
   * 执行一个动作并返回最新视图（或结构化失败）。
   *
   * The read–merge–write is one transaction on the list's chain
   * (`withBlockLock`): two concurrent POSTs each merge onto what the other
   * wrote, instead of both merging onto the same stale copy and the later one
   * dropping the earlier entry (2026-11-29 field report). Everything that
   * touches the list — including `reset` and `reload` — goes through the same
   * chain, so a reset cannot slip between another request's read and write.
   */
  async function applyAction(action: Action, body: Record<string, unknown>): Promise<ModelBlockPostReply['view'] | ModelBlockFailureReply> {
    const outcome = await withBlockLock(async (): Promise<
      { blocked: ModelBlockPostReply['view']['blocked'] } | ModelBlockFailureReply
    > => {
      // The truth is the file: re-read inside the transaction so a second host
      // process (desktop + CLI) or a hand edit is merged onto, not overwritten
      // from a stale snapshot. The read does not publish — the snapshot only
      // moves when this request's write actually lands, so a refused request
      // (bad-request / not-ours / write-failed) cannot change what is allowed to
      // send in the meantime (review, finding 3).
      const read = await readBlockState(env)
      if (action === 'reload') {
        publishBlock(read.list, read.file)
        return { blocked: currentBlocked() }
      }
      if (action === 'reset') {
        await clearBlockUnlocked(env)
        return { blocked: currentBlocked() }
      }
      const provider = typeof body['provider'] === 'string' ? body['provider'].trim() : ''
      if (provider === '') return fail('bad-request', 'provider is required')
      if (!isKnownProvider(service, snapshotOf(read.list), provider)) {
        return {
          ok: false,
          code: 'not-ours',
          error: `${provider} is not a key-backed provider on this host — manage it from its own settings section`,
        }
      }
      if (action === 'set-model' && (typeof body['model'] !== 'string' || body['model'].trim() === '')) {
        return fail('bad-request', 'model is required')
      }
      const blocked = body['blocked']
      if (typeof blocked !== 'boolean') return fail('bad-request', 'blocked must be true or false')
      const next = mergeBlock(snapshotOf(read.list), action, provider, body, blocked)
      try {
        await saveBlockUnlocked(next, env)
      } catch (error) {
        return fail('write-failed', error instanceof Error ? error.message : String(error))
      }
      return { blocked: currentBlocked() }
    })
    if ('ok' in outcome) return outcome
    ensureWrapped()
    const base = await blockViewOf(service)
    return { providers: base.providers, blocked: outcome.blocked, status: blockStatus(service) }
  }
}

/**
 * Merge one change into the current snapshot, keeping the two kinds of entry
 * independent: hiding a provider never rewrites or clears the model entries
 * underneath it, so lifting the provider restores exactly the per-model choices
 * the user made before.
 * @param snapshot - what is hidden now.
 * @param action - `set-provider` or `set-model`.
 * @param provider - the provider route.
 * @param body - the request body (carries `model` for `set-model`).
 * @param blocked - the target state.
 * @returns the list to persist.
 */
export function mergeBlock(
  snapshot: BlockSnapshot,
  action: 'set-provider' | 'set-model',
  provider: string,
  body: Record<string, unknown>,
  blocked: boolean,
): BlockedList {
  const current = listOf(snapshot)
  let providers = [...current.providers]
  let models: BlockedEntry[] = [...current.models]
  if (action === 'set-provider') {
    providers = blocked
      ? (providers.includes(provider) ? providers : [...providers, provider])
      : providers.filter(id => id !== provider)
  } else {
    const model = typeof body['model'] === 'string' ? body['model'].trim() : ''
    const held = models.some(entry => entry.provider === provider && entry.model === model)
    if (blocked) {
      if (!held) models = [...models, { provider, model }]
    } else {
      models = models.filter(entry => !(entry.provider === provider && entry.model === model))
    }
  }
  // Canonical order on the way out: the file's order then equals what the GET
  // builds from the snapshot, so a reply and the file never disagree just
  // because an entry was appended by whichever request won the race.
  return listOf(snapshotOf({ version: 1, providers, models }))
}

/**
 * A provider this route may speak about: one the host's configurable-provider
 * directory lists (minus the account-login entry), or one already in the hidden
 * list — a stale entry has to stay liftable.
 * @param service - the `llm` service instance.
 * @param snapshot - what is hidden now.
 * @param provider - the provider route to check.
 */
export function isKnownProvider(service: object | undefined, snapshot: BlockSnapshot, provider: string): boolean {
  if (provider === DEEPSEEK_ACCOUNT_PROVIDER) return false
  if (snapshot.providers.has(provider)) return true
  if (snapshot.models.has(provider)) return true
  const listDirectory = rawMethod(service, 'listConfigurableProviders')
  if (listDirectory === undefined) return false
  let raw: unknown
  try {
    raw = listDirectory()
  } catch {
    return false
  }
  if (!Array.isArray(raw)) return false
  return raw.some(entry => {
    if (typeof entry !== 'object' || entry === null) return false
    return (entry as { provider?: unknown }).provider === provider
  })
}

/**
 * The hidden list as it stands in the snapshot — what the reply and the panel
 * print, built from the same value the write just swapped in.
 */
function currentBlocked(): ModelBlockPostReply['view']['blocked'] {
  const list = listOf(currentBlock())
  return { providers: list.providers, models: list.models }
}

function isAction(value: string): value is Action {
  return (ACTIONS as readonly string[]).includes(value)
}

function fail(code: ModelBlockFailureReply['code'], error: string): ModelBlockFailureReply {
  return { ok: false, code, error }
}

/**
 * 读请求体；超过 64 KiB 返回 `undefined`（本路由只收一个动作 + 两个字符串）。
 * @param req - the request.
 * @returns the parsed body, or `undefined` when it is too large.
 */
async function readBody(req: IncomingMessage): Promise<Record<string, unknown> | undefined> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > 64 * 1024) return undefined
    chunks.push(Buffer.from(chunk as Uint8Array))
  }
  const text = Buffer.concat(chunks).toString('utf8')
  if (text.trim() === '') return {}
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
    return parsed as Record<string, unknown>
  } catch {
    return {}
  }
}

/** JSON 应答：no-store（结果归浏览器即时展示，不许任何一环替我们缓存）。 */
function respondJson(res: ServerResponse, payload: Reply): void {
  const body = JSON.stringify(payload)
  res.writeHead(200, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}
