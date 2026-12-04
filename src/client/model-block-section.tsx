/**
 * The settings section where the user hides API-key providers and individual
 * models on this machine.
 *
 * What "hidden" buys, and why there are two levels: a hidden provider vanishes
 * from the model pickers (composer seat, `/model` popup, role/subagent model
 * pickers, Settings → Models cards) *and* is refused on the send path — the host
 * half wraps `llm.prepareCall` for exactly that. A model hidden on its own
 * disappears from the same four places and is refused the same way.
 *
 * Only key-backed providers are listed: the host's configurable-provider
 * directory minus the account-login entry. ACP / Codex / WorkBuddy / Qoder rows
 * register adapters and never appear in that directory, so they cannot be
 * hidden here — their own settings sections stay in charge of them.
 *
 * The list lives on the host (`/acp-agent/model-block`); this section holds no
 * local cache, so the choice survives a browser switch. Every toggle POSTs
 * immediately (then re-publishes the model catalog snapshot and re-reads the
 * host), and the host's own self-check decides what the status bar says: a wrap
 * that is not in place, or a list file that cannot be read, must never look
 * like "it works".
 */

import { useCallback, useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import { ActionButton, TitleRow, styles as sharedStyles } from './shared-ui.ts'
import { fallbackT } from './locales.ts'
import { refreshPresetsOneByOne } from './model-refresh.ts'
import type { RefreshEntryState } from './model-refresh.ts'
import styles from './model-block.module.css'

/** Shared identity of the settings rail row and the body it mounts. */
export const MODEL_BLOCK_PANEL_ID = 'acp-agent-model-block'
/** Below the hosts section (100) and the ACP selection section (110). */
export const MODEL_BLOCK_PANEL_ORDER = 120

/**
 * 宿主屏蔽名单路由的 exact 路径（与 model-block-route.ts 的
 * MODEL_BLOCK_ROUTE_PATH 一致）。在这里重声明而不 import 宿主模块：浏览器半边
 * 不能拖进 `node:http` 之类的宿主依赖。
 */
export const MODEL_BLOCK_ROUTE_PATH = '/acp-agent/model-block'

/** A provider's model list is folded away past this many rows. */
export const MODEL_BLOCK_COLLAPSE_AT = 20

/** The `t` seat: either the framework-synthesized one or our fallback dictionary. */
export type ModelBlockT = (key: string, params?: Record<string, string | number>) => string

/** One provider row. */
export type ModelBlockProvider = {
  readonly id: string
  readonly name: string
  readonly models: readonly { readonly id: string; readonly name: string }[]
}

/** One hidden route. */
export type ModelBlockRoute = { readonly provider: string; readonly model: string }

/** The hidden list as the host reports it. */
export type ModelBlockBlocked = {
  readonly providers: readonly string[]
  readonly models: readonly ModelBlockRoute[]
}

/** The host's self-check. */
export type ModelBlockHostStatus = {
  readonly installed: boolean
  readonly methods: Readonly<Record<string, string>>
  readonly file: { readonly path: string; readonly state: string; readonly error?: string }
  readonly snapshotAt: number
  readonly reasons: readonly string[]
}

/** The section's whole state. */
export type ModelBlockSnapshot = {
  readonly status: 'idle' | 'loading' | 'ready' | 'error'
  readonly providers: readonly ModelBlockProvider[]
  readonly blocked: ModelBlockBlocked
  readonly hostStatus: ModelBlockHostStatus | null
  /** Why the read failed (`read-failed`, `bad-reply`, `no-reader`). */
  readonly error: string | null
}

/** What the section reads from the page wiring, without the framework shares. */
export type ModelBlockBusinessProps = {
  /** 读一次 `/acp-agent/model-block`（GET）：未过滤清单 + 名单 + 生效自检。 */
  readonly readBlock?: () => Promise<unknown>
  /** POST 一个动作（`set-provider` / `set-model` / `reset` / `reload`）。 */
  readonly saveBlock?: (payload: Record<string, unknown>) => Promise<unknown>
  /** 勾选落盘成功后让输入框的模型选择器失效重载。 */
  readonly refreshGlobalCatalog?: (() => void) | undefined
  /**
   * 枚举本插件挂载的 ACP preset id（`acp-grok`…，刷新器登记表的键）。
   * 本段列出的提供方是宿主的 API-key 行，不在刷新路由的管辖内；「刷新模型
   * 列表」刷的是这些 ACP preset。接线层复用 `/acp-agent/selection` 的 GET
   * 提供；缺省（老接线/测试）按钮置灰。
   */
  readonly refreshTargets?: () => Promise<readonly string[]>
}

/** The wiring's face plus the framework's `t` seat. */
export type ModelBlockPanelProps = { t?: ModelBlockT } & ModelBlockBusinessProps

/** The slot face this section registers through. */
export type ModelBlockSlotHost = {
  inject(key: string, callback: () => unknown): unknown
  register(options: {
    name: string
    id?: string
    order?: number
    label?: () => string
    locale?: string
    inject?: () => unknown
  }, component: unknown): unknown
}

/** One line of the status bar. */
export type ModelBlockStatusLine = {
  readonly tone: 'error' | 'warn' | 'ok' | 'neutral'
  readonly key: string
  readonly params?: Record<string, string | number>
}

/** An empty list — the state before the first read. */
export function emptyBlocked(): ModelBlockBlocked {
  return { providers: [], models: [] }
}

/**
 * How many things are hidden, for the toolbar summary.
 * @param blocked - the hidden list.
 */
export function blockedCounts(blocked: ModelBlockBlocked): { providers: number; models: number } {
  return { providers: blocked.providers.length, models: blocked.models.length }
}

/**
 * Parse the host's GET reply (and the POST reply's nested `view`).
 *
 * A shape this cannot read becomes an error snapshot rather than a crash: the
 * panel stays on screen with a retry line, which is the honest report for "the
 * host half answered something else".
 * @param raw - the parsed JSON body.
 * @returns the snapshot, or the reason it could not be read.
 */
export function parseBlockReply(raw: unknown): { snapshot: ModelBlockSnapshot } | { error: string } {
  if (typeof raw !== 'object' || raw === null) return { error: 'bad-reply' }
  const outer = raw as { ok?: unknown; view?: unknown }
  if (outer['ok'] !== true) return { error: 'bad-reply' }
  const body = typeof outer['view'] === 'object' && outer['view'] !== null ? outer['view'] : raw
  const record = body as { providers?: unknown; blocked?: unknown; status?: unknown }
  const providers: ModelBlockProvider[] = []
  if (Array.isArray(record['providers'])) {
    for (const entry of record['providers']) {
      if (typeof entry !== 'object' || entry === null) continue
      const e = entry as { id?: unknown; name?: unknown; models?: unknown }
      if (typeof e['id'] !== 'string' || e['id'] === '') continue
      const models: { id: string; name: string }[] = []
      if (Array.isArray(e['models'])) {
        for (const model of e['models']) {
          if (typeof model !== 'object' || model === null) continue
          const m = model as { id?: unknown; name?: unknown }
          if (typeof m['id'] !== 'string' || m['id'] === '') continue
          models.push({ id: m['id'], name: typeof m['name'] === 'string' && m['name'] !== '' ? m['name'] : m['id'] })
        }
      }
      providers.push({
        id: e['id'],
        name: typeof e['name'] === 'string' && e['name'] !== '' ? e['name'] : e['id'],
        models,
      })
    }
  }
  const blocked = parseBlocked(record['blocked'])
  return {
    snapshot: {
      status: 'ready',
      providers,
      blocked,
      hostStatus: parseHostStatus(record['status']),
      error: null,
    },
  }
}

function parseBlocked(raw: unknown): ModelBlockBlocked {
  if (typeof raw !== 'object' || raw === null) return emptyBlocked()
  const record = raw as { providers?: unknown; models?: unknown }
  const providers = Array.isArray(record.providers)
    ? (record.providers as unknown[]).filter((id): id is string => typeof id === 'string' && id !== '')
    : []
  const models: ModelBlockRoute[] = []
  if (Array.isArray(record.models)) {
    for (const entry of record.models) {
      if (typeof entry !== 'object' || entry === null) continue
      const e = entry as { provider?: unknown; model?: unknown }
      if (typeof e.provider !== 'string' || e.provider === '') continue
      if (typeof e.model !== 'string' || e.model === '') continue
      models.push({ provider: e.provider, model: e.model })
    }
  }
  return { providers, models }
}

function parseHostStatus(raw: unknown): ModelBlockHostStatus | null {
  if (typeof raw !== 'object' || raw === null) return null
  const record = raw as { installed?: unknown; methods?: unknown; file?: unknown; snapshotAt?: unknown; reasons?: unknown }
  const methods: Record<string, string> = {}
  if (typeof record.methods === 'object' && record.methods !== null) {
    for (const [name, state] of Object.entries(record.methods as Record<string, unknown>)) {
      if (typeof state === 'string') methods[name] = state
    }
  }
  const file = typeof record.file === 'object' && record.file !== null
    ? record.file as { path?: unknown; state?: unknown; error?: unknown }
    : {}
  const reasons = Array.isArray(record.reasons)
    ? (record.reasons as unknown[]).filter((reason): reason is string => typeof reason === 'string')
    : []
  return {
    installed: record.installed === true,
    methods,
    file: {
      path: typeof file.path === 'string' ? file.path : '',
      state: typeof file.state === 'string' ? file.state : 'missing',
      ...(typeof file.error === 'string' && file.error !== '' ? { error: file.error } : {}),
    },
    snapshotAt: typeof record.snapshotAt === 'number' ? record.snapshotAt : 0,
    reasons,
  }
}

/**
 * The status bar's lines, derived from the host's self-check.
 *
 * Three separate failures, each named: a method the host no longer has, a
 * method somebody else replaced, and a list file that could not be read. None of
 * them may be reported as "works" — that is the whole reason this bar exists.
 * @param hostStatus - the host's self-check, when there was one.
 * @param readError - why the read itself failed, when it did.
 * @param blocked - the hidden list, for the positive line's counts.
 */
export function statusLines(
  hostStatus: ModelBlockHostStatus | null,
  readError: string | null,
  blocked: ModelBlockBlocked = emptyBlocked(),
): ModelBlockStatusLine[] {
  if (readError !== null) return [{ tone: 'error', key: 'acpVisibility.effective.hostSilent' }]
  if (hostStatus === null) return [{ tone: 'error', key: 'acpVisibility.effective.hostSilent' }]
  const lines: ModelBlockStatusLine[] = []
  for (const [method, state] of Object.entries(hostStatus.methods)) {
    if (state === 'missing') lines.push({ tone: 'error', key: 'acpVisibility.effective.missing', params: { method } })
    if (state === 'overridden') lines.push({ tone: 'error', key: 'acpVisibility.effective.overridden', params: { method } })
  }
  // Everything wrapped but the host does not call it installed (an older host
  // that reports differently): never read that as "in force".
  if (!hostStatus.installed && lines.length === 0) {
    lines.push({ tone: 'error', key: 'acpVisibility.effective.missing', params: { method: 'llm.prepareCall' } })
  }
  if (hostStatus.file.state === 'corrupt') {
    lines.push({
      tone: 'error',
      key: 'acpVisibility.effective.fileCorrupt',
      params: { detail: hostStatus.file.error ?? hostStatus.file.path },
    })
  } else if (hostStatus.file.state === 'partial') {
    lines.push({
      tone: 'warn',
      key: 'acpVisibility.effective.filePartial',
      params: { detail: hostStatus.file.error ?? '' },
    })
  }
  if (lines.length > 0) return lines
  const counts = blockedCounts(blocked)
  if (counts.providers === 0 && counts.models === 0) {
    return [{ tone: 'neutral', key: 'acpVisibility.effective.idle' }]
  }
  return [{
    tone: 'ok',
    key: 'acpVisibility.effective.ok',
    params: { providers: counts.providers, models: counts.models, at: formatSnapshotAt(hostStatus.snapshotAt) },
  }]
}

/**
 * Whether a provider's model checkboxes are usable: a hidden provider greys
 * them out (the existing hint says why), and the per-model choices stay stored
 * untouched underneath.
 * @param blocked - the hidden list.
 * @param provider - the provider row.
 */
export function modelsDisabled(blocked: ModelBlockBlocked, provider: string): boolean {
  return blocked.providers.includes(provider)
}

/**
 * A model is shown checked when its own entry is there.
 * @param blocked - the hidden list.
 * @param provider - the provider route.
 * @param model - the exact model id.
 */
export function isModelBlocked(blocked: ModelBlockBlocked, provider: string, model: string): boolean {
  return blocked.models.some(entry => entry.provider === provider && entry.model === model)
}

/** The POST body for a provider toggle. */
export function providerPayload(provider: string, blocked: boolean): Record<string, unknown> {
  return { action: 'set-provider', provider, blocked }
}

/** The POST body for a model toggle. */
export function modelPayload(provider: string, model: string, blocked: boolean): Record<string, unknown> {
  return { action: 'set-model', provider, model, blocked }
}

/** Whether this provider's model list should be folded by default. */
export function shouldCollapse(models: readonly unknown[]): boolean {
  return models.length > MODEL_BLOCK_COLLAPSE_AT
}

/**
 * 刷新结果行的展示名：preset id 剥掉 `acp-` 前缀（`acp-codex` → `codex`）。
 * 旧版面板把每个提供方的刷新结果行放在它自己的行下，名字不必写；本段的结果
 * 行聚在标题行下，名字得写进行里才认得出是谁的。
 */
export function refreshTargetLabel(presetId: string): string {
  return presetId.startsWith('acp-') ? presetId.slice(4) : presetId
}

/**
 * A short, locale-neutral clock for the snapshot age (`HH:MM`), so the status
 * line can say when the host last read the list.
 * @param at - ms since epoch (`0` = never).
 */
export function formatSnapshotAt(at: number): string {
  if (!Number.isFinite(at) || at <= 0) return '—'
  const date = new Date(at)
  const hours = String(date.getHours()).padStart(2, '0')
  const minutes = String(date.getMinutes()).padStart(2, '0')
  return `${hours}:${minutes}`
}

/**
 * Register the section into the settings dialog.
 * @param slots - the page's slot registry face.
 * @param face - what the section reads.
 * @param label - the rail row's label, re-read per render.
 */
export function registerModelBlockSection(
  slots: ModelBlockSlotHost,
  face: ModelBlockBusinessProps,
  label: () => string,
): void {
  slots.inject('settings.section', () => slots.register(
    {
      name: 'settings.section',
      id: MODEL_BLOCK_PANEL_ID,
      order: MODEL_BLOCK_PANEL_ORDER,
      label,
      locale: 'acpAgentClient',
      inject: () => face,
    },
    ModelBlockPanel,
  ))
}

/**
 * Render the settings section.
 * @param props - injected face plus the locale seat.
 */
export function ModelBlockPanel(
  { readBlock, saveBlock, refreshGlobalCatalog, refreshTargets, t }: ModelBlockPanelProps,
): ReactNode {
  const say: ModelBlockT = t ?? fallbackT
  const [snap, setSnap] = useState<ModelBlockSnapshot>({
    status: 'idle',
    providers: [],
    blocked: emptyBlocked(),
    hostStatus: null,
    error: null,
  })
  const [busy, setBusy] = useState<string | null>(null)
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const [confirmReset, setConfirmReset] = useState(false)
  // 「刷新模型列表」：一次点击按顺序刷完所有 ACP preset。按 preset 记「进行中 /
  // 上次结果」（行聚在标题行下，行首带 preset 展示名）；宿主侧自带每 preset
  // 并发锁，这里再挡一层只是少一次明知会被拒的往返。
  const [refreshes, setRefreshes] = useState<Record<string, RefreshEntryState>>({})
  const [refreshOrder, setRefreshOrder] = useState<readonly string[]>([])
  const [enumerateError, setEnumerateError] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const refreshRunning = refreshing
    || Object.values(refreshes).some(entry => entry.phase === 'loading')

  const reload = useCallback(async (): Promise<void> => {
    if (readBlock === undefined) {
      setSnap({ status: 'error', providers: [], blocked: emptyBlocked(), hostStatus: null, error: 'no-reader' })
      return
    }
    setSnap(current => ({ ...current, status: 'loading', error: null }))
    try {
      const parsed = parseBlockReply(await readBlock())
      if ('error' in parsed) {
        setSnap({ status: 'error', providers: [], blocked: emptyBlocked(), hostStatus: null, error: parsed.error })
        return
      }
      setSnap(parsed.snapshot)
    } catch {
      setSnap({ status: 'error', providers: [], blocked: emptyBlocked(), hostStatus: null, error: 'read-failed' })
    }
  }, [readBlock])

  // Every mount asks the host again: providers can be added or removed between
  // two openings of the settings dialog, and the wrap can have changed.
  useEffect(() => {
    void reload()
  }, [reload])

  const post = (key: string, payload: Record<string, unknown>): void => {
    if (busy !== null) return
    setBusy(key)
    void (saveBlock?.(payload) ?? Promise.reject(new Error('no-writer')))
      .then(() => {
        // The pickers read the global catalog snapshot; without this they keep
        // the old list until something else re-reads it.
        refreshGlobalCatalog?.()
        return reload()
      })
      .catch(() => {
        // No optimistic update: read the host back and let the status bar (or the
        // retry line) say what actually happened.
        return reload()
      })
      .finally(() => setBusy(null))
  }

  /**
   * 「刷新模型列表」：先枚举本插件挂载的 ACP preset（接线层走 /acp-agent/selection
   * 的 GET），再逐个交给宿主刷新路由。逐个而不是并发——每个 ACP 探针都要拉起
   * 一个短暂的外部 agent 进程，一个按钮不该同时点四个进程。任一家成功就让
   * 输入框选择器的全局目录快照失效重载，并重读本节（屏蔽名单本身不受影响，
   * 但提供方清单可以是新的）。
   */
  const startRefreshAll = (): void => {
    if (refreshRunning || refreshTargets === undefined) return
    setRefreshing(true)
    setEnumerateError(null)
    void refreshTargets()
      .then(ids => {
        setRefreshOrder(ids)
        return refreshPresetsOneByOne({
          fetchImpl: fetch,
          presetIds: ids,
          onEntry: (presetId, state) => {
            setRefreshes(previous => ({ ...previous, [presetId]: state }))
          },
          say,
          onAnySuccess: () => {
            refreshGlobalCatalog?.()
            return reload()
          },
        })
      })
      .catch((error: unknown) => {
        // 枚举失败（selection 路由不在 / 应答不对）：一行如实失败，不带崩设置段。
        setRefreshOrder([])
        setEnumerateError(error instanceof Error ? error.message : String(error))
      })
      .finally(() => setRefreshing(false))
  }

  return modelBlockView({
    say,
    snap,
    busy,
    expanded,
    confirmReset,
    refreshes,
    refreshOrder,
    enumerateError,
    refreshing,
    refreshRunning,
    // 没有接线层给的枚举入口就点不动（老接线 / 测试环境）。
    refreshAvailable: refreshTargets !== undefined,
    onReload: () => { void reload() },
    onPost: post,
    onExpand: (providerId: string, open: boolean) => {
      setExpanded(current => ({ ...current, [providerId]: open }))
    },
    onConfirmReset: setConfirmReset,
    onRefreshAll: startRefreshAll,
  })
}

/**
 * 视图参数：状态与回调都摊在这里，渲染本身是纯函数。
 *
 * 拆出这一层是为了让测试能摊开宿主真正画出来的那棵元素树（本仓不挂
 * react-dom，共享包的 helpers 同款做法：把函数组件就地展开），断言的是
 * 「标题在左、动作在右、按钮禁用、点了会刷新」这些看得见的行为，而不是
 * 源码里的类名。
 */
export type ModelBlockViewProps = {
  /** 文案函数。 */
  readonly say: ModelBlockT
  /** 当前快照。 */
  readonly snap: ModelBlockSnapshot
  /** 正在落盘的键（无则 null）。 */
  readonly busy: string | null
  /** 展开了哪些提供方。 */
  readonly expanded: Readonly<Record<string, boolean>>
  /** 「全部恢复」是不是在等确认。 */
  readonly confirmReset: boolean
  /** 每个 preset 的刷新状态。 */
  readonly refreshes: Readonly<Record<string, RefreshEntryState>>
  /** 刷新的 preset 顺序。 */
  readonly refreshOrder: readonly string[]
  /** 枚举 preset 失败的原因。 */
  readonly enumerateError: string | null
  /** 正在枚举 / 刷新。 */
  readonly refreshing: boolean
  /** 有刷新在跑（按钮据此禁用）。 */
  readonly refreshRunning: boolean
  /** 接线层给了枚举入口（没有就禁用刷新按钮）。 */
  readonly refreshAvailable: boolean
  /** 「重新读取」本地清单。 */
  readonly onReload: () => void
  /** 落盘一个动作。 */
  readonly onPost: (key: string, payload: Record<string, unknown>) => void
  /** 展开 / 收起某个提供方的模型清单。 */
  readonly onExpand: (providerId: string, open: boolean) => void
  /** 「全部恢复」的确认态。 */
  readonly onConfirmReset: (confirm: boolean) => void
  /** 「刷新模型列表」：逐个刷新本插件挂载的 ACP preset。 */
  readonly onRefreshAll: () => void
}

/**
 * 屏蔽提供方与模型：这一段的视图。
 *
 * 标题行与工具条走共享 UI 包（标题左 / 动作右，按钮与间距和其它插件一致），
 * provider 卡、折叠与 CSS 模块内部结构保持原样。
 * @param props - 状态与回调。
 * @returns 元素树。
 */
export function modelBlockView(props: ModelBlockViewProps): ReactNode {
  const {
    say, snap, busy, expanded, confirmReset, refreshes,
    refreshOrder, enumerateError, refreshing, refreshRunning, refreshAvailable,
  } = props
  const lines = statusLines(snap.hostStatus, snap.status === 'error' ? (snap.error ?? 'read-failed') : null, snap.blocked)
  const counts = blockedCounts(snap.blocked)

  return (
    <div className={styles.root} style={sharedStyles.root}>
      <TitleRow
        title={say('acpVisibility.title')}
        level={2}
        attrs={{
          row: 'data-acp-model-block-title-row',
          title: 'data-acp-model-block-title',
          actions: 'data-acp-model-block-title-actions',
        }}
        actions={(
          <ActionButton
            attr="data-acp-model-block-refresh"
            disabled={refreshRunning || !refreshAvailable}
            onClick={props.onRefreshAll}
          >{say('acpVisibility.refresh.button')}</ActionButton>
        )}
      />
      {(refreshing || enumerateError !== null || refreshOrder.length > 0) && (
        <div>
          {refreshing && refreshOrder.length === 0 && enumerateError === null && (
            <p className={styles.note} role="status">{say('acpVisibility.refresh.refreshing')}</p>
          )}
          {enumerateError !== null && (
            <p className={`${styles.note} ${styles.noteBad}`} role="alert">
              {say('acpVisibility.refresh.failed', { reason: enumerateError })}
            </p>
          )}
          {refreshOrder.map(presetId => {
            const entry = refreshes[presetId]
            if (entry === undefined) return null
            if (entry.phase === 'loading') {
              return (
                <p className={styles.note} role="status" key={presetId}>
                  <code className={styles.route}>{refreshTargetLabel(presetId)}</code>{' '}
                  {say('acpVisibility.refresh.refreshing')}
                </p>
              )
            }
            return (
              <p
                className={entry.ok ? styles.note : `${styles.note} ${styles.noteBad}`}
                role={entry.ok ? 'status' : 'alert'}
                key={presetId}
              >
                <code className={styles.route}>{refreshTargetLabel(presetId)}</code> {entry.text}
              </p>
            )
          })}
        </div>
      )}
      <p className={styles.intro}>{say('acpVisibility.intro')}</p>
      <div className={styles.status}>
        {lines.map((line, index) => (
          <p
            key={`${line.key}-${String(index)}`}
            role={line.tone === 'error' ? 'alert' : 'status'}
            className={`${styles.line} ${lineClass(line.tone)}`}
          >
            {say(line.key, line.params)}
          </p>
        ))}
      </div>
      <div className={styles.toolbar} style={sharedStyles.toolbar}>
        <span className={styles.summary} style={sharedStyles.summary}>
          {counts.providers === 0 && counts.models === 0
            ? say('acpVisibility.summaryNone')
            : say('acpVisibility.summary', { agents: counts.providers, models: counts.models })}
        </span>
        <button
          type="button"
          className={styles.action}
          style={sharedStyles.action}
          disabled={snap.status === 'loading' || busy !== null}
          onClick={props.onReload}
        >{say('acpVisibility.reload')}</button>
        {confirmReset
          ? (
            <>
              <button
                type="button"
                className={`${styles.action} ${styles.actionDanger}`}
                style={{ ...sharedStyles.action, borderColor: 'var(--dsw-alias-state-error-primary)', color: 'var(--dsw-alias-state-error-primary)' }}
                disabled={busy !== null}
                onClick={() => {
                  props.onConfirmReset(false)
                  props.onPost('reset', { action: 'reset' })
                }}
              >{say('acpVisibility.effective.resetConfirm')}</button>
              <button
                type="button"
                className={styles.action}
                style={sharedStyles.action}
                disabled={busy !== null}
                onClick={() => props.onConfirmReset(false)}
              >{say('acpVisibility.effective.cancel')}</button>
            </>
          )
          : (
            <button
              type="button"
              className={styles.action}
              style={sharedStyles.action}
              disabled={snap.status !== 'ready' || busy !== null || (counts.providers === 0 && counts.models === 0)}
              onClick={() => props.onConfirmReset(true)}
            >{say('acpVisibility.reset')}</button>
          )}
      </div>
      {(snap.status === 'idle' || snap.status === 'loading') && (
        <p className={styles.state} role="status">{say('acpVisibility.loading')}</p>
      )}
      {snap.status === 'ready' && snap.providers.length === 0 && (
        <p className={styles.state}>{say('acpVisibility.empty')}</p>
      )}
      {snap.status === 'ready' && snap.providers.length > 0 && (
        <div className={styles.providers}>
          {snap.providers.map(provider => {
            const providerBlocked = snap.blocked.providers.includes(provider.id)
            const folded = shouldCollapse(provider.models) && expanded[provider.id] !== true
            return (
              <div className={styles.provider} key={provider.id} data-provider={provider.id}>
                <div className={styles.head}>
                  <label className={styles.toggle}>
                    <input
                      type="checkbox"
                      checked={providerBlocked}
                      disabled={busy !== null}
                      aria-label={say('acpVisibility.agentToggleNamed', { name: provider.name })}
                      onChange={event => {
                        props.onPost(provider.id, providerPayload(provider.id, event.target.checked))
                      }}
                    />
                    <span className={styles.name}>{provider.name}</span>
                  </label>
                  <code className={styles.route}>{provider.id}</code>
                </div>
                {provider.models.length === 0
                  ? <p className={styles.note}>{say('acpVisibility.noModels')}</p>
                  : (
                    <>
                      {folded
                        ? (
                          <button
                            type="button"
                            className={styles.action}
                            onClick={() => props.onExpand(provider.id, true)}
                          >{say('acpVisibility.effective.expand', { count: provider.models.length })}</button>
                        )
                        : (
                          <>
                            <ul className={styles.models} data-disabled={modelsDisabled(snap.blocked, provider.id) || undefined}>
                              {provider.models.map(model => (
                                <li key={model.id}>
                                  <label>
                                    <input
                                      type="checkbox"
                                      checked={isModelBlocked(snap.blocked, provider.id, model.id)}
                                      disabled={busy !== null || providerBlocked}
                                      aria-label={say('acpVisibility.modelToggleNamed', { name: model.name })}
                                      onChange={event => {
                                        props.onPost(`${provider.id}/${model.id}`, modelPayload(provider.id, model.id, event.target.checked))
                                      }}
                                    />
                                    <span>{model.name}</span>
                                    <code className={styles.modelId}>{model.id}</code>
                                  </label>
                                </li>
                              ))}
                            </ul>
                            {shouldCollapse(provider.models) && (
                              <button
                                type="button"
                                className={styles.action}
                                onClick={() => props.onExpand(provider.id, false)}
                              >{say('acpVisibility.effective.collapse')}</button>
                            )}
                          </>
                        )}
                      {providerBlocked && (
                        <p className={styles.note}>{say('acpVisibility.agentHiddenHint')}</p>
                      )}
                    </>
                  )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}


function lineClass(tone: ModelBlockStatusLine['tone']): string {
  if (tone === 'error') return styles.lineError ?? ''
  if (tone === 'warn') return styles.lineWarn ?? ''
  if (tone === 'ok') return styles.lineOk ?? ''
  return styles.lineNeutral ?? ''
}
