/**
 * Browser-side plugin entry for the ACP agent framework.
 *
 * Registers the agent-related UI surfaces into DSH's client slots:
 * - Model label (composer)
 * - Quota pills (below composer)
 * - ACP visibility panel (settings section)
 * - Handover card (agent switch notification)
 * - Switch progress bar
 * - Interrupted turn recovery
 * - ACP process view (session area)
 * - Markdown turn readers (session area)
 * - Mermaid diagrams (session area)
 * - Lost input surface
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import type { PropsRuntime, SlotCore, SlotMap } from '@deepseek-ai/dsh-client-ui-slots'

import { createQuotaPoller, QUOTA_PILL_SPECS, registerQuotaDockPills, remoteBalanceFetcher, routeQuotaFetcher } from './quota-pill.ts'
import type { QuotaPillSpec, QuotaPoller } from './quota-pill.ts'
import type { QuotaPillServices } from './quota-pill.ts'
import { refreshGlobalCatalogSnapshot } from './model-refresh.ts'
import { registerInterruptedTurnRecovery } from './interrupted-turn-recovery.ts'
import { SELECTION_ROUTE_PATH, registerAcpSelectionSection } from './acp-selection-section.tsx'
import { MODEL_BLOCK_ROUTE_PATH, registerModelBlockSection } from './model-block-section.tsx'
import { createElement } from 'react'
import { AgentSwitchHandoverCard, agentSwitchHandoverDefinition, registerAgentSwitchHandoverSurface } from './handover-card.ts'
import { registerLostInputSurface } from './lost-input.ts'
import { registerAcpProcessSurface } from './acp-process-surface.tsx'
import { createSwitchProgressStore, startSwitchProgressSurface } from './switch-progress.ts'
import { NAMESPACE, en, fallbackT, ja, pt, ru, es, fr, de, zh } from './locales.ts'
import type { RuntimeT } from './locales.ts'

export type ClientPanelContext = ClientContext & {
  readonly locale?: {
    readonly register?: (dictionaries: Record<string, unknown>) => void
    /** 当前界面语言（client-locale 的 store）；余额请求要用它派生 Platform 请求头。 */
    readonly getSnapshot?: () => { readonly active?: string }
  }
  /** api-remotes 注入的远端面；DeepSeek 余额走 `remote.account.getBalance`（与设置页同源）。 */
  readonly remote?: {
    readonly account?: {
      readonly getBalance?: (metadata: unknown) => Promise<unknown>
    }
  }
}

export const inject = ['slots', 'remote', 'remote.settings', 'remote.session', 'remote.workspaceFiles', 'uiConversation', 'uiWorkspace', 'sessions', 'locale']

type Log = (message: string) => void

function propertyOf(obj: unknown, name: string): unknown {
  return obj === null || obj === undefined ? undefined : (obj as unknown as Record<string, unknown>)[name]
}

function boundMethod(obj: unknown, name: string): Function | undefined {
  const fn = propertyOf(obj, name)
  return typeof fn === 'function' ? (fn as Function) : undefined
}

function readService(ctx: ClientContext, name: string): unknown {
  try {
    return ctx.get(name)
  } catch {
    return undefined
  }
}

function safeRegister(label: string, fn: () => void | (() => void), log: Log): void {
  try {
    fn()
  } catch (error) {
    log(`${label}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

export function apply(ctx: any, _config: unknown, log?: Log): () => void {
  const t: RuntimeT = (key, params) => fallbackT(key, params)
  // cordis 只把 (ctx, config) 交给插件，第三个参数从来没有人传。少了这个兜底，
  // 任何一处 safeRegister 报错都会在 catch 里再抛一个 TypeError——整条客户端
  // entry 变成 failed，而 boot 的 activation audit 会连带把整个页面判成失败。
  // 也就是说：一个本可以只丢一个表面的错误，会变成打不开界面。
  const say: Log = typeof log === 'function'
    ? log
    : (message: string) => { console.warn(`[acp-agent] ${message}`) }

  // 注册本插件的词典。
  //
  // 签名是 `register(namespace, { locale: dict })`：早先按 `register({ [NS]: {...} })`
  // 单参数调用，namespace 位置收到的是对象、第二参数是 undefined，内部
  // `Object.entries(undefined)` 直接抛 TypeError——被下面这层 try 吞掉，于是座位里
  // 的 `t` 永远解析不到词条，界面上看到的是 `quota.fiveHour.label` 这样的键名。
  // 词典本身带 disposer，挂到 ctx.effect 上，热替换时随插件一起撤。
  const registerLocale = propertyOf(ctx, 'locale')
  if (registerLocale !== undefined && typeof registerLocale === 'object') {
    const register = propertyOf(registerLocale, 'register')
    if (typeof register === 'function') {
      try {
        // 八种界面语言各注册一份（zh/en 全本，其余六种以 en 为底、新键各自翻译）。
        const dispose = (register as Function).call(registerLocale, NAMESPACE, {
          zh: { ...zh },
          en: { ...en },
          ja: { ...ja },
          es: { ...es },
          fr: { ...fr },
          de: { ...de },
          ru: { ...ru },
          pt: { ...pt },
        })
        const effect = boundMethod(ctx, 'effect')
        if (typeof dispose === 'function' && effect !== undefined) {
          (effect as Function).call(ctx, () => dispose, 'acp-agent: locale dictionaries')
        }
      } catch (error) {
        // 重复注册（同一命名空间已有该语言）也会抛：说一声，别静默。
        say(`locale dictionaries: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  // 各家额度轮询器（与 composer 胶囊共用）；设置页各段按 provider 读取。
  let quotaPollers: { spec: QuotaPillSpec; poller: QuotaPoller }[] | undefined

  // Quota pills below composer
  safeRegister('quota pills', () => {
    // 这两个服务由别的插件提供，apply 这一刻未必已经起来：快照下来会永久是
    // undefined，胶囊就判断不了当前模型而整枚不显示——而且只在装配顺序不利时
    // 复现（2026-11-03 的症状）。用 getter 让每次渲染读到当下的服务实例。
    const services: Partial<QuotaPillServices> = {
      get modelDirectories() {
        return ctx.get('modelDirectories') as QuotaPillServices['modelDirectories']
      },
    }
    // 三套口径（Codex / Claude / DeepSeek）**各建一只轮询器、各挂一条 dock**：
    // 路由、出现条件、文案各归各，provider id 互不相认。
    //
    // 轮询器必须 start：不 start 它一次也不问，快照永远是 undefined，胶囊整行
    // 不渲染——哪一家都不出现（2026-11 现场：迁进本仓时这段装配丢了，只剩
    // 一条，而且那只轮询器从没开跑）。取数失败也要说一句，别静默。
    const disposers: (() => void)[] = []
    const quotaEntries: { spec: QuotaPillSpec; poller: QuotaPoller }[] = []
    for (const spec of QUOTA_PILL_SPECS) {
      // 有 routePath 的走宿主路由；DeepSeek 的余额与设置页同源，直接走 remote
      // 通道（`remote.account.getBalance`），不该去问一条不存在的路由。
      const fetchQuota = spec.routePath !== undefined
        ? routeQuotaFetcher(spec.routePath, fetch)
        : remoteBalanceFetcher({
          remote: ctx.remote,
          locale: () => ctx.locale?.getSnapshot?.().active ?? 'en',
        })
      const poller = createQuotaPoller({
        fetchQuota,
        report: message => { say(`${spec.dockId}: ${message}`) },
      })
      poller.start()
      quotaEntries.push({ spec, poller })
      disposers.push(() => { poller.dispose() })
      disposers.push(registerQuotaDockPills(ctx.slots, poller, services, spec))
      // 回到页面时补问一次：轮询间隔五分钟，标签页睡着时它不跑。
      if (typeof window !== 'undefined' && typeof document !== 'undefined') {
        const onVisible = (): void => {
          if (document.visibilityState === 'visible') void poller.refresh()
        }
        window.addEventListener('visibilitychange', onVisible)
        disposers.push(() => { window.removeEventListener('visibilitychange', onVisible) })
      }
    }
    // 设置页各家额度区读的就是这几只轮询器：同一份数据、同一路由，不另开请求。
    quotaPollers = quotaEntries
    // 收尾：停掉轮询器、撤掉 dock 条目。
    ctx.effect(() => () => { for (const dispose of disposers.splice(0)) dispose() }, 'acp-agent: quota pills')
  }, say)

  // Interrupted turn recovery
  safeRegister('interrupted turn recovery', () => {
    return registerInterruptedTurnRecovery(ctx)
  }, say)

  // Handover card (agent switch notification)
  safeRegister('handover card', () => {
    const dispose = registerAgentSwitchHandoverSurface(ctx)
    return dispose
  }, say)

  // Lost input surface
  safeRegister('lost input', () => {
    return registerLostInputSurface(ctx)
  }, say)

  // ACP process view
  safeRegister('acp process surface', () => {
    return registerAcpProcessSurface(ctx, say)
  }, say)

  // Switch progress bar
  safeRegister('switch progress', () => {
    const store = createSwitchProgressStore()
    startSwitchProgressSurface({ ctx: ctx, store, slots: (ctx).slots })
    return () => {}
  }, say)

  // ACP model-selection settings section: per-preset positive whitelist
  safeRegister('acp selection section', () => {
    const slots = (ctx as { slots: unknown }).slots
    const reader = catalogReaderOf(ctx)
    const face: Record<string, unknown> = { t }
    if (reader !== undefined) face.catalogReader = reader
    // 勾选落盘后让输入框选择器的全局目录快照失效重载——它 ready 即回缓存，
    // 不失效就永远是旧清单（白名单改动要当场生效）。服务现取（apply 时它由
    // 别的模块提供、未必已起；取不到或形状不对由守卫助手静默降级）。
    face.refreshGlobalCatalog = () => { refreshGlobalCatalogSnapshot(() => ctx.get('modelDirectories')) }
    face.readSelections = readSelectionsOf
    face.saveSelection = saveSelectionOf
    // 额度只画在各家自己的卡片/区域里：把与胶囊同源的轮询器交给这一节。
    if (quotaPollers !== undefined) face.quotaPollers = quotaPollers
    registerAcpSelectionSection(slots as never, face as never, () => t('acpSelection.label'))

    return () => {}
  }, say)

  // Settings section「屏蔽提供方与模型」: hide key-backed providers/models on this
  // machine. Separate from the ACP whitelist above — this one is about providers
  // the host itself routes (API keys), and its hiding is enforced on the send
  // path by the host row's `llm.prepareCall` wrap.
  safeRegister('model block section', () => {
    const slots = (ctx as { slots: unknown }).slots
    const face: Record<string, unknown> = { t }
    face.readBlock = readModelBlockOf
    face.saveBlock = saveModelBlockOf
    face.refreshGlobalCatalog = () => { refreshGlobalCatalogSnapshot(() => ctx.get('modelDirectories')) }
    // 「刷新模型列表」的枚举：本段列出的提供方是宿主 API-key 行，不在刷新路由
    // 管辖内；按钮刷的是本插件挂载的 ACP preset，ids 复用 selection 路由的 GET。
    face.refreshTargets = readRefreshTargetsOf
    registerModelBlockSection(slots as never, face as never, () => t('acpVisibility.title'))

    return () => {}
  }, say)

  return () => {}
}

/**
 * 读 `/acp-agent/selection`（GET）：列出各 preset 的 RAW 模型 + 用户勾了哪些。
 * 坏情况都折成 reject（section 接住显示重试行），从不让设置段整个崩。
 */
async function readSelectionsOf(): Promise<unknown> {
  const res = await fetch(SELECTION_ROUTE_PATH, { headers: { accept: 'application/json' } })
  return await res.json()
}

/**
 * POST `/acp-agent/selection`：保存某 preset 的勾选（`ids` 缺省 = 回到默认全在）。
 */
async function saveSelectionOf(preset: string, ids: readonly string[] | undefined): Promise<void> {
  const body: Record<string, unknown> = { preset }
  if (ids !== undefined) body['ids'] = [...ids]
  const res = await fetch(SELECTION_ROUTE_PATH, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!res.ok) throw new Error(`保存失败（${String(res.status)}）`)
}

/**
 * 读 `/acp-agent/model-block`（GET）：未过滤的提供方/模型清单 + 屏蔽名单 + 宿主
 * 自检。坏情况都折成 reject（section 接住显示重试行），从不让设置段整个崩。
 */
async function readModelBlockOf(): Promise<unknown> {
  const res = await fetch(MODEL_BLOCK_ROUTE_PATH, { headers: { accept: 'application/json' } })
  return await res.json()
}

/**
 * POST `/acp-agent/model-block`：一个动作（`set-provider` / `set-model` /
 * `reset` / `reload`）。宿主回 200 + JSON，`ok:false` 由面板折成状态条。
 */
async function saveModelBlockOf(payload: Record<string, unknown>): Promise<unknown> {
  const res = await fetch(MODEL_BLOCK_ROUTE_PATH, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const body = await res.json()
  if (body !== null && typeof body === 'object' && (body as { ok?: unknown }).ok !== true) {
    throw new Error(`${String((body as { code?: unknown }).code ?? 'failed')}: ${String((body as { error?: unknown }).error ?? '')}`)
  }
  return body
}

/**
 * 枚举本插件挂载的 ACP preset id（`acp-grok`…，刷新器登记表的键）——屏蔽段
 * 「刷新模型列表」按钮的刷新目标。复用 `/acp-agent/selection` 的 GET：它列出的
 * 正是本插件 preset 行登记过的清单。坏情况都折成 reject（面板接住显示失败行），
 * 从不让设置段崩；空清单如实回空（没有可刷的对象，按钮空转一次）。
 */
async function readRefreshTargetsOf(): Promise<readonly string[]> {
  const res = await fetch(SELECTION_ROUTE_PATH, { headers: { accept: 'application/json' } })
  const body: unknown = await res.json()
  if (typeof body !== 'object' || body === null) throw new Error('bad-reply')
  const presets = (body as { presets?: unknown }).presets
  if (!Array.isArray(presets)) throw new Error('bad-reply')
  return presets
    .map(entry => (typeof entry === 'object' && entry !== null ? (entry as { preset?: unknown }).preset : undefined))
    .filter((id): id is string => typeof id === 'string' && id !== '')
}

function catalogReaderOf(ctx: ClientPanelContext): (() => Promise<unknown>) | undefined {
  const direct = readService(ctx, 'remote.session')
  const session = direct ?? propertyOf(readService(ctx, 'remote'), 'session')
  const read = boundMethod(session, 'modelCatalog')
  return read === undefined ? undefined : async () => await read.call(session)
}
