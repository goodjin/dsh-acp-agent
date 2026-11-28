/**
 * External agents presented to the model selector as providers.
 *
 * DSH's model catalog is Host-generation-global by design, and the adapter
 * contract explicitly blesses an adapter that only advertises models
 * ("Adapters used there must advertise their available models; the base empty
 * catalog offers no GUI selection"). So each external agent gets one provider
 * route, and the existing UI — which already renders provider + model — gains
 * those groups with no client change at all.
 *
 * The route is also the routing key: a selection carries the route, which is
 * what lets "pick a model, switch agent" work without a second lookup table.
 */

import type { AcpDialect } from './index.ts'
import type { MiniMaxStreamChunk } from './minimaxi/index.ts'
import type { GlmStreamChunk } from './zcode/index.ts'
import type { PresetConfig } from './registry.ts'
import { isModelBackedAgent } from './model-plugins.ts'
import { baseIdOf } from './model-selection.ts'
import { currentSelection } from './selection.ts'
import { GatewayChunkQueue } from './gateway.ts'
import type { GatewayChunk, GatewaySink } from './gateway.ts'

/** One model as the catalog publishes it. */
export type CatalogModel = {
  readonly provider: string
  readonly id: string
  readonly name: string
  readonly description?: string
  /**
   * Reasoning efforts this model offers, when the agent publishes one model per
   * effort as `base[effort]`. Absent for bare-id agents — DSH's picker renders a
   * reasoning sub-control exactly when this is present, which is what turns the
   * effort into a separate axis instead of N duplicate rows.
   */
  readonly reasoning?: { readonly efforts: readonly { readonly id: string; readonly name: string }[] }
  /**
   * The model's context capacity, as the host's compaction (`dsh-compaction-basic`)
   * reads through `resolveModel`. Absent means "capacity undeclared", which the
   * compaction answers with "no context capacity" and a dead switch — so a
   * declared window must reach this field, not stop at the config list.
   */
  readonly context?: { readonly contextWindow: number }
}

/**
 * One collapsed base model as the catalog publishes it: base id, base display
 * name, the declared description, and — only when the agent publishes efforts —
 * a `reasoning.efforts` array, which is the signal DSH's picker reads to render
 * the effort as a separate choice instead of one row per effort.
 *
 * Deliberately omits `defaultEffort`: DSH's picker treats an absent default as
 * "show a Provider default row and pre-select nothing" (it synthesizes that row
 * only when `defaultEffort` is undefined), which is the honest first paint — the
 * agent picks its own default until the user chooses an effort. Setting one here
 * would silently pre-select an effort the user never chose.
 */
function collapsedToCatalog(
  provider: string,
  model: CollapsedModel,
  declaredEfforts?: readonly { readonly id: string; readonly name?: string }[],
): CatalogModel {
  // 档位来源有两条：模型 id 里归并出来的（codex 那种 `base[effort]`），或者 preset
  // 声明的（claude/grok 的会话级选项、zcode/minimax 这种模型插件）。前者优先——
  // 它带着 wire id，能一字不差拼回去。
  const efforts = model.efforts !== undefined
    ? model.efforts.map(effort => ({ id: effort.id, name: effort.name }))
    : declaredEfforts?.map(effort => ({ id: effort.id, name: effort.name ?? effortLabelOf(effort.id) }))
  return {
    provider,
    id: model.baseId,
    name: model.displayName,
    ...(model.description === undefined ? {} : { description: model.description }),
    ...(efforts === undefined || efforts.length === 0 ? {} : { reasoning: { efforts } }),
    ...(model.contextWindow === undefined ? {} : { context: { contextWindow: model.contextWindow } }),
  }
}

/** One selectable reasoning effort, as a model the agent offers it. */
export type CatalogEffort = {
  /** The wire value the agent selects on — the `[suffix]` after the base id. */
  readonly id: string
  /** Human label for the effort alone（`Low`/`High`/`xHigh`…），不带模型名前缀。 */
  readonly name: string
  /** The full wire id this effort stands for (`base[id]`), so a selection re-attaches it verbatim. */
  readonly wireId: string
}

/** A model after collapsing same-base entries: one base, its efforts (absent when the agent offers none). */
export type CollapsedModel = {
  /** The base wire id, with any `[effort]` suffix stripped. */
  readonly baseId: string
  /** The display name for the single base entry. */
  readonly displayName: string
  /** The declared description from the agent's report, or undefined. */
  readonly description?: string
  /** The efforts this model offers, or undefined when the agent publishes bare ids. */
  readonly efforts: readonly CatalogEffort[] | undefined
  /** The declared context window, carried through to the catalog entry. */
  readonly contextWindow?: number
}

/**
 * 强度的显示名：只写强度本身，不重复模型名。
 *
 * 真机清单里 codex 每一项都叫 `<模型> (low)` 这种，选择器把 effort 当**模型下的一档**
 * 渲染，于是下拉里出现「6.1 Sol (low)」——模型名在上面已经有了，这里再写一遍既长又
 * 分不清档位。按档位名给独立单词：`low` → `Low`、`xhigh` → `xHigh`、`max` → `Max`，
 * 未知后缀首字母大写兜底（不猜语义，也不把它丢掉）。
 * @param effort - `[suffix]` 里的原始写法。
 * @returns 只含强度本身的标签。
 */
export function effortLabelOf(effort: string): string {
  const known: Record<string, string> = {
    none: 'None',
    off: 'Off',
    minimal: 'Minimal',
    low: 'Low',
    medium: 'Medium',
    high: 'High',
    xhigh: 'xHigh',
    max: 'Max',
    ultra: 'Ultra',
  }
  const normalized = effort.trim().toLowerCase()
  const label = known[normalized]
  if (label !== undefined) return label
  return normalized === '' ? effort : `${normalized.slice(0, 1).toUpperCase()}${normalized.slice(1)}`
}

/**
 * Split a model id into its base and reasoning-effort suffix.
 *
 * Some agents (codex-acp, confirmed on a live `session/new` 2026-10-12) publish
 * one model per effort as `base[effort]` — six genuinely distinct wire ids, not a
 * display label. Others (claude, grok) publish bare ids with no suffix. This
 * returns the split for a suffixed id and `undefined` effort for a bare one, so
 * the caller can collapse same-base entries without assuming a fixed vocabulary.
 */
function splitEffort(id: string): { base: string; effort: string } | undefined {
  const open = id.lastIndexOf('[')
  if (open === -1 || !id.endsWith(']')) return undefined
  const base = id.slice(0, open)
  const effort = id.slice(open + 1, -1)
  if (base === '' || effort === '' || effort.includes(']') || effort.includes('[')) return undefined
  return { base, effort }
}

/**
 * Collapse same-base models into one entry and collect their efforts.
 *
 * This is what makes "reasoning effort its own choice" and "no duplicate models"
 * hold at once: a model published as `base[low]`…`base[ultra]` becomes a single
 * `base` entry carrying every effort, so DSH's picker shows the model once and
 * offers the effort as a separate axis (it renders a reasoning sub-control
 * exactly when the model advertises `reasoning.efforts`). A bare-id agent is
 * returned unchanged — no invented efforts, no collapsed rows.
 *
 * The base display name keeps what the agent reported; each effort is labelled by
 * the effort alone（`Low`/`High`…，见 {@link effortLabelOf}），because the picker
 * already shows the model name above the effort control。The base id is the most
 * common spelling among a model's entries (first wins ties),
 * which is stable because a model's entries share one spelling in practice.
 * @param models - The models one preset's agent offers, possibly with `[effort]` suffixes.
 * @returns One entry per base model, in first-seen order, efforts in first-seen order.
 */
export function collapseEffortModels(models: readonly { id: string; name: string; description?: string; contextWindow?: number }[]): CollapsedModel[] {
  const order: string[] = []
  const byBase = new Map<string, { wireId?: string; displayName: string; description?: string; count: number; efforts: CatalogEffort[]; contextWindow?: number }>()
  for (const model of models) {
    const split = splitEffort(model.id)
    if (split === undefined) {
      // Bare-id agent (claude, grok): collapse by display name, not wire id.
      // claude publishes five entries (default/opus/fable/sonnet/haiku) that all
      // display as "GLM-5.3"; without name-based dedup the picker shows five
      // identical rows. The first entry's real wire id is kept as baseId so a
      // selection re-attaches to a real id, not the display label.
      const existing = byBase.get(model.name)
      if (existing === undefined) {
        order.push(model.name)
        byBase.set(model.name, { wireId: model.id, displayName: model.name, count: 1, ...(model.description === undefined ? {} : { description: model.description }), ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }), efforts: undefined as unknown as CatalogEffort[] })
      } else {
        existing.count += 1
        if (existing.description === undefined && model.description !== undefined) existing.description = model.description
        if (existing.contextWindow === undefined && model.contextWindow !== undefined) existing.contextWindow = model.contextWindow
      }
      continue
    }
    const existing = byBase.get(split.base)
    if (existing === undefined) {
      order.push(split.base)
      byBase.set(split.base, { displayName: baseName(model.name, split.effort), ...(model.description === undefined ? {} : { description: model.description }), ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }), count: 1, efforts: [{ id: split.effort, name: effortLabelOf(split.effort), wireId: model.id }] })
      continue
    }
    existing.count += 1
    if (existing.description === undefined && model.description !== undefined) existing.description = model.description
    if (existing.contextWindow === undefined && model.contextWindow !== undefined) existing.contextWindow = model.contextWindow
    if (existing.efforts !== undefined && !existing.efforts.some(effort => effort.id === split.effort)) {
      existing.efforts.push({ id: split.effort, name: effortLabelOf(split.effort), wireId: model.id })
    }
  }
  return order.map(base => {
    const entry = byBase.get(base) as { wireId?: string; displayName: string; description?: string; count: number; efforts: CatalogEffort[]; contextWindow?: number }
    // Bare-id rows carry the real wire id; suffixed rows use the stripped base id.
    return { baseId: entry.wireId ?? base, displayName: entry.displayName, ...(entry.description === undefined ? {} : { description: entry.description }), ...(entry.contextWindow === undefined ? {} : { contextWindow: entry.contextWindow }), efforts: entry.efforts }
  })
}

/**
 * The accumulator entry for one base model, with `description` omitted entirely
 * when the agent reported none — `exactOptionalPropertyTypes` rejects an explicit
 * `undefined` for an optional property, so the field is left off rather than set.
 */
/** Strip a trailing ` (effort)` from a display name, leaving the base model's label. */
function baseName(name: string, effort: string): string {
  const suffix = `(${effort})`
  return name.endsWith(suffix) ? name.slice(0, -suffix.length).trim() : name
}


/** What the adapter needs from the outside world. */
export type CatalogDeps = {
  /** The models one preset's agent reports for itself. */
  modelsOf(presetId: string): readonly { readonly id: string; readonly name: string; readonly description?: string; readonly contextWindow?: number }[]
  /**
   * The models one preset's agent reported on its live `session/new` reply, or
   * `undefined` while none has arrived this host generation. Present wins over
   * `modelsOf` — including present-and-empty, which is the agent saying it
   * serves nothing; the configured list must not resurrect over that answer.
   * Exception: a model-backed row (zcode/minimaxi, answered in our own loop)
   * falls back to the declared list on present-and-empty — its empty report
   * can only be an anomaly, and the host caches the catalog per generation.
   */
  runtimeModelsOf?(presetId: string): readonly { readonly id: string; readonly name: string; readonly description?: string }[] | undefined
  /** The frame dialect of one preset's agent. */
  dialectOf(presetId: string): AcpDialect | undefined
  /**
   * Make sure one preset's model list is in the runtime ledger before the
   * catalog answers.
   *
   * A model plugin can learn its list on its own (it logs in and asks the
   * upstream). The picker asks for the list when the user opens it — which is
   * before anyone sent a message — so the list has to be ready by then, or the
   * user sees the static fallback instead of the real one.
   */
  ensureModels?(presetId: string): Promise<void>
  /**
   * The in-place answerer for sessions this row does not drive. When the
   * adapter is absent, a foreign conversation request can only be refused.
   */
  gateway?: {
    answer(sessionId: string, presetId: string, request: {
      readonly messages: readonly unknown[]
      readonly modelId?: string
      readonly reasoningEffort?: string
      readonly signal?: AbortSignal
      /** The open turn and step when the caller knows them; the gateway
       *  otherwise resolves them from the loop's own announcement. */
      readonly position?: { readonly turn: number; readonly step: number }
    }, sink: GatewaySink): Promise<void>
  }
  /**
   * A preset that is itself a model. Returning a stream answers the request
   * here — tools included — and the native loop keeps the turn. Returning
   * `undefined` leaves the request on the gateway path.
   */
  modelStream?(presetId: string, request: CatalogTurnRequest): AsyncIterable<GlmStreamChunk | MiniMaxStreamChunk> | undefined
}

const ROUTE_PREFIX = 'acp:'

/**
 * The provider route for one preset.
 *
 * Derived from the preset id rather than stored, so it is stable across calls
 * and carries the preset back with it.
 */
export function providerRoute(presetId: string): string {
  return `${ROUTE_PREFIX}${presetId}`
}

/** The preset a route stands for, or `undefined` for a native route. */
export function presetOfRoute(route: string): string | undefined {
  return route.startsWith(ROUTE_PREFIX) ? route.slice(ROUTE_PREFIX.length) : undefined
}

/** Which preset serves one exact model, if any. */
export function presetForModel(
  config: PresetConfig,
  deps: CatalogDeps,
  route: string,
  modelId: string,
): string | undefined {
  const presetId = presetOfRoute(route)
  if (presetId === undefined) return undefined
  if (config.presets[presetId] === undefined) return undefined
  // Base-to-base: effort publishers declare `base[effort]` while the picker
  // collapses to the base, so a pick that arrives here names the bare base —
  // an exact comparison would call the row's own collapsed pick unserved and
  // the switch chain would die as "the takeover did not happen" before it
  // could plan anything.
  const base = baseIdOf(modelId)
  return (deps.runtimeModelsOf?.(presetId) ?? deps.modelsOf(presetId)).some(model => baseIdOf(model.id) === base)
    ? presetId
    : undefined
}

/** Names shown in the selector for the agents we drive. */
const DISPLAY: Readonly<Record<string, string>> = {
  grok: 'Grok',
  claude: 'Claude',
  codex: 'Codex',
  cursor: 'Cursor',
  // The `qoder` agent id is the **domestic** build (`qoderclicn`) → "QoderCN".
  // The `acp-qoder-cn` preset row was retired (dsh-qodercn direct-signing row
  // replaced it); the qoder dialect stays registered in this plugin, so this
  // DISPLAY label is kept for the dialect's provider name.
  qoder: 'QoderCN',
  zcode: 'ZCode',
  minimaxi: 'MiniMax',
}

/**
 * What a native model request carries into `stream`.
 *
 * The loop passes a full generate request. ACP routes only need the fields
 * the gateway already forwarded; a model plugin also needs the tools, the
 * system text, and the output cap, because it is the model.
 */
export type CatalogTurnRequest = {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: unknown
  readonly sessionId?: unknown
  readonly messages?: readonly unknown[]
  readonly purpose?: unknown
  readonly signal?: unknown
  readonly tools?: readonly { readonly name: string; readonly description?: string; readonly parameters?: Record<string, unknown> }[]
  readonly system?: unknown
  readonly maxTokens?: unknown
}

/** Chunks a catalog stream may yield: the gateway's text, or a real model's tool calls. */
export type CatalogStreamChunk = GatewayChunk | GlmStreamChunk | MiniMaxStreamChunk

/**
 * The catalog-facing adapter.
 *
 * ACP agents only advertise models here. Their turns are driven by the
 * replaced step, so `stream` for those routes borrows the agent through the
 * gateway and refuses anything that is not a conversation. A model plugin is
 * the exception: its `stream` is the model call, tool calls included, and the
 * native loop keeps the turn.
 */
export function catalogAdapter(config: PresetConfig, deps: CatalogDeps): CatalogAdapterLike {
  // One source of truth for every catalog-facing answer: the agent's own
  // report once one has landed, the operator's configured list until then.
  // Resolving and routing must read the same list the picker advertised, or a
  // selection can advertise from one list and route against another.
  //
  // Scope note on present-and-empty: for an external agent row an empty
  // report means "this agent serves nothing" — deliberate, the configured
  // list must not resurrect over it. For a model-backed row (zcode/minimaxi,
  // answered in our own loop) an empty report can only be an anomaly, and the
  // host caches the catalog per generation — one empty answer sticks and the
  // picker keeps showing "select a model" (2026-11-17 field report). So a
  // model-backed row falls back to the declared list instead.
  const modelsFor = (presetId: string): readonly { readonly id: string; readonly name: string; readonly description?: string; readonly contextWindow?: number }[] => {
    const runtimeList = deps.runtimeModelsOf?.(presetId)
    const base = runtimeList !== undefined && (runtimeList.length > 0 || !isModelBackedAgent(config.presets[presetId]?.agent))
      ? runtimeList
      : deps.modelsOf(presetId)
    // 正向白名单：用户在设置里勾了哪些模型就只留哪些。scope 就是 preset id
    // （acp-codex / acp-grok…），与 cordis.patch.yml 里的预设行、以及落盘的
    // ${DSH_HOME}/<presetId>/selection.json 一一对应。没勾过（undefined）原样
    // 返回——默认全在，升级不破坏现状。勾过 → 只留勾中的那几个，未勾的完全不出现。
    //
    // 过滤认 base id：codex 这类 agent 把 effort 编进 id（`gpt-6.1-sol[low]`…
    // 五个），而白名单存的是塌缩后的 base id（`gpt-6.1-sol`）。直接按原 id 过滤
    // 会一个都匹配不上（`[low]` ≠ base），codex 白名单一生效就全空。按
    // `baseIdOf(model.id)` 过滤，五个 effort 变体都放行，随后 collapseEffortModels
    // （listModels 里）合成一条 + 把 effort 当独立轴。effort 不掺进白名单。
    const selection = currentSelection(presetId)
    if (selection === undefined) return base
    if (selection.length === 0) return []
    const wanted = new Set(selection)
    return base.filter(model => wanted.has(baseIdOf(model.id)))
  }
  const adapter: CatalogAdapterLike = {
    providerInfo: (provider: string) => {
      const presetId = presetOfRoute(provider) ?? ''
      const agent = config.presets[presetId]?.agent
      return { id: provider, name: (agent === undefined ? undefined : DISPLAY[agent]) ?? presetId }
    },

    listModels: async (provider: string) => {
      const presetId = presetOfRoute(provider)
      if (presetId === undefined) return []
      if (config.presets[presetId] === undefined) return []
      // Whole-body guard: any failure on this chain (list preparation, ledger,
      // collapse helpers) degrades to the declared list — a catalog group must
      // never come back empty or failed, because the host filters empty groups
      // and caches the result per generation (2026-11-17 field report: after
      // one failed load the picker kept showing "select a model").
      try {
        // 先让模型插件把清单备好（它自己登录、自己问上游），再回答。
        await deps.ensureModels?.(presetId)
        const models = modelsFor(presetId)
        // Collapse same-base entries (one model published as base[low]…base[ultra])
        // into a single row carrying its efforts, so the picker shows the model
        // once and reasoning effort becomes a separate axis rather than N rows.
        // A preset that opts out (cursor, whose ids carry a config suffix rather
        // than an effort) gets one row per id, uncollapsed.
        const declaredEfforts = config.presets[presetId]?.efforts
        if (config.presets[presetId]?.collapseEfforts === false) {
          return models.map(model => collapsedToCatalog(provider, {
            baseId: model.id,
            displayName: model.name,
            ...(model.description === undefined ? {} : { description: model.description }),
            efforts: undefined,
          }, declaredEfforts))
        }
        return collapseEffortModels(models).map(model => collapsedToCatalog(provider, model, declaredEfforts))
      } catch (error) {
        console.warn(`[catalog] ${presetId} listModels failed, falling back to the declared list:`, error instanceof Error ? error.message : error)
        return deps.modelsOf(presetId).map(model => ({ provider, id: model.id, name: model.name }))
      }
    },

    // The catalog resolves every advertised model once at build time, and the
    // runtime also resolves ids that never went through the catalog (a session
    // stamped with one before the list changed). An adapter that omits this
    // method takes its whole provider group out of the picker as a failure, so
    // undeclared ids get the runtime's own default answer — identity metadata —
    // rather than a throw.
    resolveModel: async (provider: string, model: string): Promise<CatalogModel> => {
      const presetId = presetOfRoute(provider)
      const declared = presetId === undefined
        ? undefined
        : modelsFor(presetId).find(candidate => candidate.id === model)
      if (declared !== undefined) {
        return {
          provider,
          id: declared.id,
          name: declared.name,
          ...(declared.description === undefined ? {} : { description: declared.description }),
          ...(declared.contextWindow === undefined ? {} : { context: { contextWindow: declared.contextWindow } }),
        }
      }
      // The id may be a base the catalog collapsed (the picker selects the base
      // and rides effort separately) or a bare id an older session carries.
      // Resolve it against the collapsed list so metadata and reasoning stay
      // aligned with what the picker advertised.
      const collapsed = presetId === undefined
        ? undefined
        : collapseEffortModels(modelsFor(presetId)).find(entry => entry.baseId === model)
      if (collapsed === undefined) return { provider, id: model, name: model }
      return collapsedToCatalog(provider, collapsed, config.presets[presetId ?? '']?.efforts)
    },

    // An async generator rather than a synchronous throw: the switch hook is
    // async, and the generator's rejection surfaces to the loop as the turn's
    // error — loud, and never a silently empty answer.
    // The zcode route carries a bounded retry policy: SERVER/TRANSPORT/TIMEOUT/
    // RATE_LIMIT failures retry on a 5s-start exponential backoff, 4 tries max
    // (~90s ceiling). The GLM 500 the field hit ("retry later") lands in this
    // window instead of ending the turn. Other routes keep the host default.
    providerRetryPolicy: (provider: string): ModelRetryPolicy | undefined => {
      const presetId = presetOfRoute(provider)
      if (config.presets[presetId ?? '']?.agent !== 'zcode') return undefined
      return {
        mode: 'normal',
        maxRetries: 4,
        retryableCodes: ['SERVER', 'TRANSPORT', 'TIMEOUT', 'RATE_LIMIT'],
        initialDelayMs: 5_000,
        maxDelayMs: 60_000,
        jitterRatio: 0.1,
      }
    },
    stream: function stream(options: CatalogTurnRequest): AsyncIterable<CatalogStreamChunk> {
      return (async function* foreignModelRequest(): AsyncIterable<CatalogStreamChunk> {
        const presetId = presetOfRoute(options.provider)
        // A model plugin answers as the model. Background calls (a title, a
        // compaction) are ordinary requests for it, and tool chunks go back
        // to the loop that asked.
        if (presetId !== undefined && deps.modelStream !== undefined) {
          const direct = deps.modelStream(presetId, options)
          if (direct !== undefined) {
            yield* direct
            return
          }
        }
        // Background housekeeping (session titles, compaction) borrows the
        // session's route but is not a conversation turn: prompting the
        // external agent for a title would double-bill and drift the
        // conversation. It refuses by name instead — the title then falls back
        // to the first-prompt text, exactly as it already does for sessions
        // our rows drive (verified against the reference: only these two
        // purposes exist, and the turn's own request never sets one).
        if (typeof options.purpose === 'string' && options.purpose !== '') {
          throw new Error(
            `acp catalog: ${options.provider}/${options.model} does not serve background ${options.purpose} requests — only a conversation turn may reach the external agent`,
          )
        }
        if (presetId === undefined) {
          throw new Error(
            `acp catalog: ${options.provider}/${options.model} never streams on its own — an external turn is either driven by the replaced step or answered in place through the gateway`,
          )
        }
        if (typeof options.sessionId !== 'string' || presetId === undefined || deps.gateway === undefined) {
          // Sessions our rows drive never reach a native model request — the
          // takeover replaces the step — so a request arriving here without a
          // session (or an answerer) has nowhere honest to go.
          throw new Error(
            `acp catalog: ${options.provider}/${options.model} never streams on its own — an external turn is either driven by the replaced step or answered in place through the gateway`,
          )
        }
        // The pick is answered in place: the conversation stays in this
        // session, and the external agent's words arrive as this model's own
        // chunk stream. Nothing moves.
        const queue = new GatewayChunkQueue()
        const messages = Array.isArray(options.messages) ? options.messages : []
        const answering = deps.gateway.answer(options.sessionId, presetId, {
          messages,
          ...(typeof options.model === 'string' ? { modelId: options.model } : {}),
          ...(typeof options.reasoningEffort === 'string' && options.reasoningEffort !== ''
            ? { reasoningEffort: options.reasoningEffort }
            : {}),
          ...(options.signal instanceof AbortSignal ? { signal: options.signal } : {}),
          // 不传 position。GenerateOptions 本就没有轮次步数，硬塞一个 0/0 占位
          // 会让会话日志收下一组永远对不上的编号：界面按事件落在哪两个边界之间
          // 定位，看不出来；而 session-format 的 requireStep 是打开会话时才查的，
          // 那时整份日志已经打不开。网关会自己去问循环报出的那一对。
        }, { chunk: chunk => { queue.push(chunk) } })
        void answering.then(
          () => { queue.close() },
          error => { queue.close(error) },
        )
        yield* queue.iterate()
      })()
    },

    // The loop resolves every native step through `llm.prepareCall()` before
    // the request is admitted (reference agent-loop `prepareRequest`, which
    // tolerates only a missing adapter — not a broken one), and the runtime
    // forwards that to the adapter unconditionally. A class-based adapter
    // inherits a default that composes `resolveModel` + `stream`; the runtime
    // packages cannot be imported here (see `dispatch.ts` for why), so the
    // same composition is stated on the object. Without it, a pick of one of
    // our models in a session that still runs its native step dies as a
    // TypeError before `stream` — and the switch chain behind it — runs.
    prepareCall: async (provider: string, model: string) => ({
      model: await adapter.resolveModel(provider, model),
      stream: (options: Parameters<CatalogAdapterLike['stream']>[0]) => adapter.stream(options),
    }),

    // The host asks every registered adapter for two more things, and it does
    // not check whether they exist: the image pricing of a route, while it
    // measures a session's tokens, and the image projection of a route, when a
    // request carries an image. A class-based adapter inherits the host's
    // defaults for those — no pricing declared, the normalized image kept as
    // it is — but the runtime packages cannot be imported here (see
    // `dispatch.ts` for why), so an object adapter has to state them itself.
    // Omitting either one does not cost that one route: the host measures
    // every route it knows, so the TypeError takes down all of them — a model
    // switch died exactly like that on 2026-11-06, before the switch chain
    // behind it could run at all.
    imageRequestPricing: (): undefined => undefined,
    imageRequestTarget: (_provider: string, _model: string, image: CatalogImageProjection) => ({
      width: image.width,
      height: image.height,
      maxBytes: image.bytes,
    }),
  }
  return adapter
}

/** The adapter surface the runtime consumes, stated here so this compiles alone. */
/** The host's dsh-llm-retry normal-mode policy (llm-streaming.md §ResolvedRetryPolicy). */
export type ModelRetryPolicy = {
  readonly mode: 'normal'
  readonly maxRetries: number
  readonly retryableCodes: readonly string[]
  readonly initialDelayMs: number
  readonly maxDelayMs: number
  readonly jitterRatio: number
}

export type CatalogAdapterLike = {
  providerInfo(provider: string): { id: string; name: string }
  listModels(provider: string): Promise<readonly CatalogModel[]>
  /**
   * The runtime resolves exact model metadata through this — once per advertised
   * model while the catalog builds, and for any model id a session carries. An
   * adapter that omits it has every route it owns reported as a catalog
   * failure, which the picker then silently drops.
   */
  resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<CatalogModel>
  /**
   * The loop's per-step preparation entry: the runtime calls this on the
   * adapter for every native step on one of our routes, before the request is
   * admitted or dispatched. The base class a class-based adapter inherits
   * composes `resolveModel` + `stream`; an object adapter states the same
   * composition or the step dies as a TypeError before the switch chain runs.
   */
  prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<{
    model: CatalogModel
    stream(options: CatalogTurnRequest): AsyncIterable<CatalogStreamChunk>
  }>
  stream(options: CatalogTurnRequest): AsyncIterable<CatalogStreamChunk>
  /**
   * The runtime asks every registered adapter for this, without checking that
   * it exists — an adapter that omits it takes down every route, not just its
   * own. Undefined means "use the normal defaults", which is what we mean.
   */
  providerRetryPolicy(provider: string): ModelRetryPolicy | undefined
  /**
   * The runtime resolves a route's image pricing while it measures a session's
   * tokens, again without checking that the method exists. Undefined means
   * "this route declares no pricing", which is what we mean: our routes price
   * their images nowhere, and the runtime falls back to its neutral estimate.
   */
  imageRequestPricing(provider: string, model: string): undefined
  /**
   * The runtime resolves a route's image projection when a request carries an
   * image, also unconditionally. The host's default keeps the normalized image
   * as it is; ours does the same.
   */
  imageRequestTarget(provider: string, model: string, image: CatalogImageProjection): {
    width: number | undefined
    height: number | undefined
    maxBytes: number | undefined
  }
}

/** The normalized image the runtime hands to an adapter's projection. */
export type CatalogImageProjection = {
  readonly width?: number
  readonly height?: number
  readonly bytes?: number
}
