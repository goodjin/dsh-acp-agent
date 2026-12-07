/**
 * The settings section where the user picks which models each ACP preset may
 * offer — a positive whitelist.
 *
 * It lists each built-in preset's RAW model list (the full set the agent can
 * serve, read straight from the host's `/acp-agent/selection` route), with one
 * checkbox per model. A checked model shows up in the picker; an unchecked one
 * never appears. Each preset's selection is stored independently under its own
 * scope (`${DSH_HOME}/acp-<preset>/selection.json`), so toggling Codex never
 * touches Claude.
 *
 * The official Settings → Models page stays untouched — the API keys live there
 * and are never part of this choice. The host already publishes the catalog
 * filtered by these selections, so the picker reads the host catalog directly;
 * this section only reads the RAW list (to draw the checkboxes) and POSTs the
 * chosen subset (so the host can re-publish).
 */

import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import type { ReactNode } from 'react'
import { refreshGlobalCatalogSnapshot, refreshPresetsOneByOne } from './model-refresh.ts'
import type { RefreshEntryState } from './model-refresh.ts'
import { ProviderQuotaBlock } from './quota-pill.ts'
import type { QuotaPillSpec, QuotaPoller } from './quota-pill.ts'
import { fallbackT } from './locales.ts'
import { ActionButton, TitleRow, styles as sharedStyles } from './shared-ui.ts'
import styles from './acp-selection.module.css'

/** Shared identity of the settings rail row and the body it mounts. */
export const ACP_SELECTION_PANEL_ID = 'acp-agent-acp-selection'
/** Below the hosts section (100), so it reads as a second setting. */
export const ACP_SELECTION_PANEL_ORDER = 110

/**
 * 宿主勾选读写路由的 exact 路径（与 selection-route.ts 的 SELECTION_ROUTE_PATH
 * 一致）。在这里重声明而不 import 宿主模块：浏览器半边不能拖进 `node:http`
 * 之类的宿主依赖——那是 selection-route.ts（宿主侧），客户端只认这条路径字符串。
 */
export const SELECTION_ROUTE_PATH = '/acp-agent/selection'

/** The `t` seat: either the framework-synthesized one or our fallback dictionary. */
export type AcpSelectionT = (key: string, params?: Record<string, string | number>) => string

/** One model row the section lists. */
export type AcpSelectionModel = {
  readonly id: string
  readonly name: string
}

/** One preset's whitelist state. */
export type AcpSelectionPreset = {
  /** preset id (`acp-codex`…); the host keys the scope on it. */
  readonly preset: string
  /** 落盘 scope (`acp-codex`…). */
  readonly scope: string
  readonly name: string
  readonly models: readonly AcpSelectionModel[]
  /** Checked model ids; `undefined` = the user never chose (default: all on). */
  readonly selected: readonly string[] | undefined
  readonly custom: boolean
}

/** The settings page's view of the whitelist. */
export type AcpSelectionSnapshot = {
  readonly status: 'idle' | 'loading' | 'ready' | 'error'
  readonly presets: readonly AcpSelectionPreset[]
  readonly error: string | null
}

/** The route's GET reply shape. */
type SelectionListReply = {
  ok: true
  presets: AcpSelectionPreset[]
}

/** What the section reads from the page wiring, without the framework shares. */
export type AcpSelectionBusinessProps = {
  /**
   * 读一次 `/acp-agent/selection`（GET）：列出各 preset 的 RAW 模型清单 + 用户勾了
   * 哪些。接线层提供（浏览器侧用 fetch），缺省（老接线/测试）则读不到清单。
   */
  readonly readSelections?: () => Promise<unknown>
  /** 保存某个 preset 的勾选（POST 到宿主路由）。 */
  readonly saveSelection?: (preset: string, ids: readonly string[] | undefined) => Promise<void>
  /**
   * 勾选落盘成功后让输入框的模型选择器失效重载（全局目录快照的 `refresh()`）。
   */
  readonly refreshGlobalCatalog?: (() => void) | undefined
  /**
   * 本插件各 provider 的额度轮询器（与 composer 胶囊同源，apply 里各建一只）。
   * 每个 provider 的额度只画在它自己的卡片里，不汇总。
   */
  readonly quotaPollers?: readonly { readonly spec: QuotaPillSpec; readonly poller: QuotaPoller }[] | undefined
}

/** The wiring's face plus the framework's `t` seat. */
export type AcpSelectionPanelProps = { t?: AcpSelectionT } & AcpSelectionBusinessProps

/**
 * The slot face this section registers through. `settings.section` is a list
 * kind slot declared by the shell; one more id in it is one more rail row.
 */
export type AcpSelectionSlotHost = {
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

const NOOP = (): void => {}

/**
 * 顶层「启用此 agent」总闸的当前状态——纯函数，便于单测、与渲染解耦。
 *
 * 一处真相：开 = 该 preset 在白名单管控内（下面逐个勾选生效）；关 = 整个 agent
 * 这轮不展示任何模型。落盘只有两种「关」的表达，二者都算关：
 * - `selected === undefined` 永不该是关（没勾过 = 默认全开），所以关只来自
 *   `custom && selected.length === 0`（显式空名单 []，宿主据此隐藏该 group）；
 * - 其余（undefined 或 length>0）都是开。
 * 这样与全选/反选/逐勾不打架：总闸只管「开/关」这一层，逐个勾选只管开着的
 * 时候下面留哪几个，两层各管一摊，落盘值始终自洽。
 * @param preset - 该 preset 小节。
 * @returns 总闸是否处于「开」。
 */
export function presetEnabled(preset: AcpSelectionPreset): boolean {
  return !(preset.custom && preset.selected !== undefined && preset.selected.length === 0)
}

/**
 * 顶层总闸切换后该落盘的 id 列表——纯函数，便于单测、与渲染解耦。
 *
 * - 关（on=false）：整个 agent 不展示任何模型，落显式空名单 []（复用空名单
 *   语义，宿主隐藏该 group）。下面的逐个勾选此时被总闸覆盖。
 * - 开（on=true）：下面勾选生效。当前若是「关」（空名单），回到默认全在
 *   （全量，persist 会把它落成 undefined = 删文件）；否则保留用户已有的那份
 *   勾选不动。
 * @param preset - 该 preset 小节。
 * @param on - 勾选框目标状态。
 * @returns 该落盘的 id 列表（空数组 = 关 / 清空；全量 = 回到默认全在）。
 */
export function enabledToggleIds(preset: AcpSelectionPreset, on: boolean): readonly string[] {
  if (!on) return []
  if (!presetEnabled(preset)) return preset.models.map(model => model.id)
  return preset.selected ?? preset.models.map(model => model.id)
}

/**
 * Parse the route reply into a snapshot. A bad shape reads as an error rather
 * than a crash: the section stays on screen showing a retry line.
 */
function parseReply(raw: unknown): { presets?: readonly AcpSelectionPreset[]; error?: string } {
  if (typeof raw !== 'object' || raw === null) return { error: 'bad-reply' }
  const record = raw as { ok?: unknown; presets?: unknown }
  if (record['ok'] !== true) return { error: 'bad-reply' }
  if (!Array.isArray(record['presets'])) return { error: 'bad-reply' }
  const presets: AcpSelectionPreset[] = []
  for (const entry of record['presets']) {
    if (typeof entry !== 'object' || entry === null) continue
    const e = entry as {
      preset?: unknown; scope?: unknown; name?: unknown; models?: unknown; selected?: unknown; custom?: unknown
    }
    if (typeof e['preset'] !== 'string' || e['preset'] === '') continue
    const models: AcpSelectionModel[] = []
    if (Array.isArray(e['models'])) {
      for (const model of e['models']) {
        if (typeof model !== 'object' || model === null) continue
        const m = model as { id?: unknown; name?: unknown }
        if (typeof m['id'] !== 'string' || m['id'] === '') continue
        models.push({ id: m['id'], name: typeof m['name'] === 'string' && m['name'] !== '' ? m['name'] : m['id'] })
      }
    }
    const selected = Array.isArray(e['selected'])
      ? (e['selected'] as unknown[]).filter((id): id is string => typeof id === 'string' && id !== '')
      : undefined
    presets.push({
      preset: e['preset'],
      scope: typeof e['scope'] === 'string' ? e['scope'] : e['preset'],
      name: typeof e['name'] === 'string' && e['name'] !== '' ? e['name'] : e['preset'],
      models,
      selected,
      custom: e['custom'] === true,
    })
  }
  return { presets }
}

/**
 * Register the section into the settings dialog.
 * @param slots - the page's slot registry face.
 * @param face - what the section reads.
 * @param label - the rail row's label, re-read per render.
 */
export function registerAcpSelectionSection(
  slots: AcpSelectionSlotHost,
  face: AcpSelectionBusinessProps,
  label: () => string,
): void {
  slots.inject('settings.section', () => slots.register(
    {
      name: 'settings.section',
      id: ACP_SELECTION_PANEL_ID,
      order: ACP_SELECTION_PANEL_ORDER,
      label,
      locale: 'acpAgentClient',
      inject: () => face,
    },
    AcpSelectionPanel,
  ))
}

/**
 * Render the settings section.
 * @param props - injected face plus the locale seat.
 */
export function AcpSelectionPanel(
  { readSelections, saveSelection, refreshGlobalCatalog, quotaPollers, t }: AcpSelectionPanelProps,
): ReactNode {
  const say = t ?? fallbackT
  const snapshot = useSyncExternalStore(
    useCallback((listener: () => void) => {
      const dispose = startSelections(readSelections, listener)
      return dispose
    }, [readSelections]),
    () => currentSelections(),
    () => currentSelections(),
  )
  const [busy, setBusy] = useState<string | null>(null)
  // 「刷新模型列表」按 preset 记「进行中 / 上次结果」，一张卡一行（旧版面板的
  // 同款位置：行头按钮、行下一句话）。宿主侧自带每 preset 并发锁，这里再挡一层
  // 只是少一次明知会被拒的往返。
  const [refreshes, setRefreshes] = useState<Record<string, RefreshEntryState>>({})
  const refreshRunning = Object.values(refreshes).some(entry => entry.phase === 'loading')

  // Every mount asks the host again: presets can be added or removed between
  // two openings of the settings dialog. `startSelections` kicks the first read
  // on subscribe; the explicit reload here covers a reader that arrives late.
  useEffect(() => {
    void reloadSelections(readSelections)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [readSelections])


  /**
   * 顶层总闸切换。这是该 preset 唯一能写「空名单」的入口，故也复用单勾取消
   * 最后一个模型时不发空的那条防零保护：从开到关时若下面原本是全勾（落盘 undefined
   * 或全量），同样落到全选而不是裸 []，避免宿主把「从未配置」误读成「用户主动
   * 清空」。反选清空的「允许零模型」仍只走 invertAll 那条路，这里不抢。
   * @param preset - 该 preset 小节。
   * @param on - 勾选框目标状态：true = 启用（下面勾选生效），false = 整个 agent 不展示。
   */
  const toggleEnabled = (preset: AcpSelectionPreset, on: boolean): void => {
    if (busy !== null) return
    persist(preset, enabledToggleIds(preset, on))
  }

  /**
   * Persist one preset's chosen model subset through the same path as a single
   * checkbox: POST to the host selection route (落盘), then re-publish the model
   * directories and re-read this section.
   *
   * 落盘语义对齐宿主路由：`finalIds` 等于该节全部模型 → 发 undefined（删文件 =
   * 默认全在）；否则发 `finalIds` 本身（含空数组 = 反选清空的显式空名单，宿主
   * 据此隐藏该 preset 的 group）。
   * @param preset - 该 preset 小节。
   * @param finalIds - 该节最终勾选 id 列表（调用方已按需处理防零）。
   */
  const persist = (preset: AcpSelectionPreset, finalIds: readonly string[]): void => {
    if (busy !== null) return
    setBusy(preset.preset)
    // 空数组（反选清空 / 总闸关）如实落 [] = 该 agent 不展示；等于全量的非空
    // 名单落 undefined（删文件 = 默认全在）；其余落 finalIds 本身。
    const payload = finalIds.length === preset.models.length
      ? undefined
      : finalIds
    void (saveSelection?.(preset.preset, payload) ?? Promise.resolve())
      .then(() => {
        refreshGlobalCatalog?.()
        return reloadSelections(readSelections)
      })
      .catch(() => undefined)
      .finally(() => setBusy(null))
  }

  const toggle = (preset: AcpSelectionPreset, modelId: string, checked: boolean): void => {
    if (busy !== null) return
    const current = [...checkedIdsOf(preset)]
    const next = checked
      ? current.includes(modelId) ? current : [...current, modelId]
      : current.filter(id => id !== modelId)
    // Last model may not be unchecked: a row with zero models drops the current
    // model out of the catalog, the composer's effort axis vanishes, and the host
    // refuses the selection and reports it (the same guard the model picker uses).
    // Restoring every model is the honest "back to default" — not an empty row.
    // (反选清空的「允许零模型」走 invertAll 那条路，这里保留单勾的防零保护。)
    const finalIds = next.length === 0 ? preset.models.map(model => model.id) : next
    persist(preset, finalIds)
  }

  /** 勾上该小节所有模型（= 回到默认全在，落盘 undefined）。 */
  const selectAll = (preset: AcpSelectionPreset): void => {
    if (busy !== null || preset.models.length === 0) return
    persist(preset, preset.models.map(model => model.id))
  }

  /**
   * 该小节勾选状态取反。如实取反、允许结果为零：全选后反选 = 该 agent 这轮
   * 不展示任何模型（落显式空名单 []，宿主隐藏其 group）。要恢复得进「acp-agent」
   * 设置重新勾选。单个勾选取消最后一个的防零保护不套到这里（那条路另有处理）。
   */
  const invertAll = (preset: AcpSelectionPreset): void => {
    if (busy !== null || preset.models.length === 0) return
    const checked = checkedIdsOf(preset)
    const inverted = preset.models.map(model => model.id).filter(id => !checked.has(id))
    persist(preset, inverted)
  }

  /**
   * 「刷新模型列表」：把本节列出的每个 preset 逐个交给宿主刷新路由（preset id
   * 就是刷新器登记表的键：`acp-grok`…，与 /acp-agent/selection 列出的一致）。
   * 逐个而不是并发——每个 ACP 探针都要拉起一个短暂的外部 agent 进程，一个按钮
   * 不该同时点四个进程。任一家成功就让输入框选择器的全局目录快照失效重载，并
   * 重读本节的 RAW 清单，让卡片立刻显示刷新后的模型。
   */
  const startRefreshAll = (): void => {
    if (refreshRunning || snapshot.status !== 'ready' || snapshot.presets.length === 0) return
    void refreshPresetsOneByOne({
      fetchImpl: fetch,
      presetIds: snapshot.presets.map(preset => preset.preset),
      onEntry: (presetId, state) => {
        setRefreshes(previous => ({ ...previous, [presetId]: state }))
      },
      say,
      onAnySuccess: () => {
        refreshGlobalCatalog?.()
        void reloadSelections(readSelections)
      },
    })
  }

  return acpSelectionView({
    say,
    snapshot,
    busy,
    refreshes,
    refreshRunning,
    onReload: () => { void reloadSelections(readSelections) },
    onToggleEnabled: toggleEnabled,
    onToggleModel: toggle,
    onSelectAll: selectAll,
    onInvertAll: invertAll,
    onRefreshAll: startRefreshAll,
    ...(quotaPollers === undefined ? {} : { quotaPollers }),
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
export type AcpSelectionViewProps = {
  /** 文案函数。 */
  readonly say: AcpSelectionT
  /** 当前快照。 */
  readonly snapshot: AcpSelectionSnapshot
  /** 正在落盘的 preset（无则 null）。 */
  readonly busy: string | null
  /** 每个 preset 的刷新状态。 */
  readonly refreshes: Readonly<Record<string, RefreshEntryState>>
  /** 有刷新在跑（按钮据此禁用）。 */
  readonly refreshRunning: boolean
  /** 「重新读取」本节清单。 */
  readonly onReload: () => void
  /** 顶层总闸切换。 */
  readonly onToggleEnabled: (preset: AcpSelectionPreset, on: boolean) => void
  /** 单个模型勾选。 */
  readonly onToggleModel: (preset: AcpSelectionPreset, modelId: string, checked: boolean) => void
  /** 全选。 */
  readonly onSelectAll: (preset: AcpSelectionPreset) => void
  /** 反选。 */
  readonly onInvertAll: (preset: AcpSelectionPreset) => void
  /** 「刷新模型列表」：逐个刷新本节列出的 preset。 */
  readonly onRefreshAll: () => void
  /** 各家额度轮询器；每个 provider 的额度只画在它自己的区域。 */
  readonly quotaPollers?: AcpSelectionBusinessProps['quotaPollers']
}

/**
 * 白名单段（挑哪些模型进选择器）的视图。
 *
 * 标题行与工具条走共享 UI 包（标题左 / 动作右，按钮与间距和其它插件一致），
 * preset 卡与模型清单的 CSS 模块内部结构保持原样。
 * @param props - 状态与回调。
 * @returns 元素树。
 */
export function acpSelectionView(props: AcpSelectionViewProps): ReactNode {
  const { say, snapshot, busy, refreshes, refreshRunning, quotaPollers } = props
  return (
    <div className={styles.root} style={sharedStyles.root}>
      <TitleRow
        title={fallbackT('acpSelection.title')}
        level={2}
        attrs={{
          row: 'data-acp-selection-title-row',
          title: 'data-acp-selection-title',
          actions: 'data-acp-selection-title-actions',
        }}
        actions={(
          <ActionButton
            attr="data-acp-selection-refresh"
            disabled={refreshRunning || snapshot.status !== 'ready' || snapshot.presets.length === 0}
            onClick={props.onRefreshAll}
          >{say('acpVisibility.refresh.button')}</ActionButton>
        )}
      />
      <p className={styles.intro}>{fallbackT('acpSelection.intro')}</p>
      <div className={styles.toolbar} style={sharedStyles.toolbar}>
        <span className={styles.summary} style={sharedStyles.summary}>
          {fallbackT('acpSelection.summary', {
            presets: snapshot.presets.length,
            models: snapshot.presets.reduce((total, preset) => total + preset.models.length, 0),
          })}
        </span>
        <button
          type="button"
          className={styles.action}
          style={sharedStyles.action}
          disabled={snapshot.status === 'loading'}
          onClick={props.onReload}
        >{fallbackT('acpSelection.reload')}</button>
      </div>
      {snapshot.status === 'error' && snapshot.error !== null && (
        <div className={styles.errorRow}>
          <p className={styles.stateBad} role="alert">{fallbackT('acpSelection.error')}</p>
          <button
            type="button"
            className={styles.action}
            style={sharedStyles.action}
            onClick={props.onReload}
          >{fallbackT('acpSelection.retry')}</button>
        </div>
      )}
      {(snapshot.status === 'idle' || snapshot.status === 'loading') && (
        <p className={styles.stateLine} role="status">{fallbackT('acpSelection.loading')}</p>
      )}
      {snapshot.status === 'ready' && (
        snapshot.presets.length === 0
          ? <p className={styles.stateLine}>{fallbackT('acpSelection.empty')}</p>
          : <div className={styles.presets}>
              {snapshot.presets.map(preset => (
                <div className={styles.preset} key={preset.preset} data-preset={preset.preset}>
                  <div className={styles.presetHead}>
                    <label className={styles.enableToggle}>
                      <input
                        type="checkbox"
                        checked={presetEnabled(preset)}
                        disabled={busy === preset.preset || preset.models.length === 0}
                        aria-label={fallbackT('acpSelection.enableNamed', { preset: preset.name })}
                        onChange={event => { props.onToggleEnabled(preset, event.target.checked) }}
                      />
                      <span className={styles.presetName}>{preset.name}</span>
                    </label>
                    <code className={styles.route}>{preset.preset}</code>
                    {preset.models.length > 0 && (
                      <span className={styles.presetActions}>
                        <button
                          type="button"
                          className={styles.action}
                          disabled={busy === preset.preset || !presetEnabled(preset)}
                          onClick={() => { props.onSelectAll(preset) }}
                        >{fallbackT('acpSelection.selectAll')}</button>
                        <button
                          type="button"
                          className={styles.action}
                          disabled={busy === preset.preset || !presetEnabled(preset)}
                          onClick={() => { props.onInvertAll(preset) }}
                        >{fallbackT('acpSelection.invertAll')}</button>
                      </span>
                    )}
                  </div>
                  {preset.models.length === 0
                    ? <p className={styles.note}>{fallbackT('acpSelection.noModels')}</p>
                    : (
                      <ul className={styles.models} data-disabled={!presetEnabled(preset) || undefined}>
                        {preset.models.map(model => (
                          <li key={model.id}>
                            <label>
                              <input
                                type="checkbox"
                                checked={presetEnabled(preset) && checkedIdsOf(preset).has(model.id)}
                                disabled={busy === preset.preset || !presetEnabled(preset)}
                                aria-label={fallbackT('acpSelection.modelToggleNamed', { name: model.name, preset: preset.name })}
                                onChange={event => { props.onToggleModel(preset, model.id, event.target.checked) }}
                              />
                              <span>{model.name}</span>
                              <code className={styles.modelId}>{model.id}</code>
                            </label>
                          </li>
                        ))}
                      </ul>
                    )}
                  {refreshLineOf(refreshes, preset.preset, say)}
                  {quotaBlockOf(quotaPollers, `acp:${preset.preset}`, say)}
                </div>
              ))}
            </div>
      )}
      {snapshot.status === 'ready' ? deepseekQuotaBlock(quotaPollers, say) : null}
    </div>
  )
}

/**
 * 一个 provider 的额度块：只在它的轮询器存在时画，挂在它自己的卡片里。
 * @param pollers - apply 里建的各家轮询器。
 * @param providerId - 目录里的 provider id（如 `acp:acp-codex`）。
 * @param say - 文案函数。
 * @returns 额度块，或 null。
 */
function quotaBlockOf(
  pollers: AcpSelectionBusinessProps['quotaPollers'],
  providerId: string,
  say: AcpSelectionT,
): ReactNode {
  const entry = pollers?.find(item => item.spec.providerId.includes(providerId))
  if (entry === undefined) return null
  return <ProviderQuotaBlock poller={entry.poller} spec={entry.spec} t={say} />
}

/**
 * DeepSeek 官方账户的额度块：它不是 ACP preset，没有卡片可挂，
 * 所以在 preset 列表之后单独给它一块（仍然只画它自己的数字）。
 * @param pollers - apply 里建的各家轮询器。
 * @param say - 文案函数。
 * @returns 额度块，或 null。
 */
function deepseekQuotaBlock(
  pollers: AcpSelectionBusinessProps['quotaPollers'],
  say: AcpSelectionT,
): ReactNode {
  const entry = pollers?.find(item => item.spec.provider === 'deepseek')
  if (entry === undefined) return null
  return (
    <div className={styles.preset} data-preset="deepseek-account">
      <div className={styles.presetHead}>
        <span className={styles.presetName}>DeepSeek</span>
        <code className={styles.route}>deepseek-account</code>
      </div>
      <ProviderQuotaBlock poller={entry.poller} spec={entry.spec} t={say} />
    </div>
  )
}

/**
 * 一个 preset 的勾选状态：没勾过 = 默认全在。
 * @param preset - 该 preset 小节。
 * @returns 勾上的模型 id。
 */
export function checkedIdsOf(preset: AcpSelectionPreset): Set<string> {
  const source = preset.selected ?? preset.models.map(model => model.id)
  return new Set(source)
}

/**
 * One preset's refresh line, under its own card: running, or the answer.
 * @param refreshes - 每个 preset 的刷新状态。
 * @param presetId - 该 preset 的 id。
 * @param say - 文案函数。
 * @returns 一行状态，或 null（没刷过）。
 */
function refreshLineOf(
  refreshes: Readonly<Record<string, RefreshEntryState>>,
  presetId: string,
  say: AcpSelectionT,
): ReactNode {
  const refresh = refreshes[presetId]
  if (refresh === undefined) return null
  if (refresh.phase === 'loading') {
    return <p className={styles.note} role="status">{say('acpVisibility.refresh.refreshing')}</p>
  }
  return (
    <p className={refresh.ok ? styles.note : styles.stateBad} role={refresh.ok ? 'status' : 'alert'}>
      {refresh.text}
    </p>
  )
}

/**
 * A tiny external store so `useSyncExternalStore` re-renders on reload. The
 * section is the only subscriber, so the store lives at module scope for the
 * life of one mounted instance and is replaced on each reload.
 */
let liveSnapshot: AcpSelectionSnapshot = { status: 'idle', presets: [], error: null }
const liveListeners = new Set<() => void>()

function publish(next: AcpSelectionSnapshot): void {
  if (next.status === liveSnapshot.status
    && next.presets === liveSnapshot.presets
    && next.error === liveSnapshot.error) return
  liveSnapshot = next
  for (const listener of [...liveListeners]) listener()
}

function currentSelections(): AcpSelectionSnapshot {
  return liveSnapshot
}

/** Re-read the route and publish the result. */
async function reloadSelections(read: (() => Promise<unknown>) | undefined): Promise<void> {
  if (read === undefined) {
    publish({ status: 'error', presets: [], error: 'no-reader' })
    return
  }
  publish({ status: 'loading', presets: liveSnapshot.presets, error: null })
  try {
    const parsed = parseReply(await read())
    if (parsed.error !== undefined) {
      publish({ status: 'error', presets: [], error: parsed.error })
      return
    }
    publish({ status: 'ready', presets: parsed.presets ?? [], error: null })
  } catch {
    publish({ status: 'error', presets: [], error: 'read-failed' })
  }
}

/**
 * Subscribe to the live store and kick the first read on mount. Returns a
 * disposer that unsubscribes (the store is module-scoped, but the listener
 * set is per-mount so a hot swap leaves nothing dangling).
 */
function startSelections(read: (() => Promise<unknown>) | undefined, listener: () => void): () => void {
  liveListeners.add(listener)
  if (liveSnapshot.status === 'idle') void reloadSelections(read)
  return () => { liveListeners.delete(listener) }
}
