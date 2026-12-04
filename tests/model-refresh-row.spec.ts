/**
 * 「刷新模型列表」整条链的接线与文案：
 * - 声明行真的在 cordis.patch.yml 里、package.json 真的导出那个子路径、health
 *   自报清单真的期望它——三处少一处都是「装上但不存在」的静默失败；
 * - applyAcpPlugin 真的把自己的刷新器登记进共享表（claude 那条还能直接调通）；
 * - locales 的八种界面语言都带全刷新文案。
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { applyAcpPlugin, type AcpPluginContext } from '../src/plugin.ts'
import { clearModelRefreshers, modelRefresherOf } from '../src/model-refresh.ts'
import { EXPECTED_ROWS } from '../src/health.ts'
import { refreshMessage, refreshPresetsOneByOne, requestModelRefresh } from '../src/client/model-refresh.ts'
import type { ModelRefreshReply, RefreshEntryState } from '../src/client/model-refresh.ts'
import { emptyBlocked, modelBlockView, refreshTargetLabel } from '../src/client/model-block-section.tsx'
import type { ModelBlockViewProps } from '../src/client/model-block-section.tsx'
import { acpSelectionView } from '../src/client/acp-selection-section.tsx'
import type { AcpSelectionViewProps } from '../src/client/acp-selection-section.tsx'
import { styles as sharedStyles } from '../src/client/shared-ui.ts'
import { byData, elements, indexOfData, text } from './support/element-tree.ts'
import { de, en, es, fr, ja, pt, ru, zh, fallbackT } from '../src/client/locales.ts'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const PATCH = readFileSync(`${ROOT}/cordis.patch.yml`, 'utf8')
const PACKAGE = JSON.parse(readFileSync(`${ROOT}/package.json`, 'utf8')) as {
  exports?: Record<string, { types?: string; default?: string }>
}

/** 新增刷新文案的全部键。 */
const REFRESH_KEYS = [
  'acpVisibility.refresh.button',
  'acpVisibility.refresh.named',
  'acpVisibility.refresh.refreshing',
  'acpVisibility.refresh.upstream',
  'acpVisibility.refresh.unverified',
  'acpVisibility.refresh.reread',
  'acpVisibility.refresh.codexHint',
  'acpVisibility.refresh.busy',
  'acpVisibility.refresh.failed',
  'acpVisibility.refresh.qoderHint',
  'acpVisibility.refresh.anotherPlugin',
  'acpVisibility.refresh.notLoggedIn',
  'acpVisibility.refresh.authFailed',
  'acpVisibility.refresh.emptyList',
  'acpVisibility.refresh.timeout',
  'acpVisibility.refresh.spawnFailed',
  'acpVisibility.refresh.sessionFailed',
  'acpVisibility.refresh.loginHint',
] as const

describe('接线：声明行 / 导出 / 自报清单', () => {
  it('cordis.patch.yml 有一行挂 model-refresh 路由', () => {
    expect(PATCH).toMatch(/- id: acp-agent-model-refresh\n      name: '@goodjin2\/dsh-acp-agent\/model-refresh'/)
  })

  it('package.json 导出该子路径，入口指向路由模块（types 是源码、default 是产物）', () => {
    const entry = PACKAGE.exports?.['./model-refresh']
    expect(entry?.types).toBe('./src/model-refresh-route.ts')
    expect(entry?.default).toBe('./lib/src/model-refresh-route.js')
  })

  it('health 自报清单期望这一行（加行要两处同改）', () => {
    expect(EXPECTED_ROWS.map(row => row.id)).toContain('acp-agent-model-refresh')
  })
})

describe('接线：applyAcpPlugin 登记刷新器', () => {
  it('挂载后共享表里查得到该预置的刷新器', async () => {
    clearModelRefreshers()
    const context = {
      on: () => { return () => {} },
    } as unknown as AcpPluginContext
    await applyAcpPlugin(context, 'acp-grok', {
      agent: 'grok',
      command: '/Users/good/.local/bin/grok',
      models: [{ id: 'grok-4.7', name: 'Grok 4.7', contextWindow: 1100000 }],
    }, { install: () => {} })
    expect(modelRefresherOf('acp-grok')).toBeDefined()
  })

  it('claude 行的刷新器可直接调：如实回「已重读」，不写账本', async () => {
    clearModelRefreshers()
    const context = {
      on: () => { return () => {} },
    } as unknown as AcpPluginContext
    await applyAcpPlugin(context, 'acp-claude', {
      agent: 'claude',
      url: 'ws://127.0.0.1:2419',
      models: [{ id: 'claude-opus', name: 'Opus' }],
    }, { install: () => {} })
    const refresher = modelRefresherOf('acp-claude')
    expect(refresher).toBeDefined()
    await expect(refresher?.()).resolves.toEqual({ ok: true, kind: 'reread', agent: 'claude' })
    clearModelRefreshers()
  })
})

describe('文案：八种界面语言都带全刷新键', () => {
  const dictionaries = { zh, en, ja, es, fr, de, ru, pt }
  it('每种语言 10 个键全有且非空', () => {
    for (const [language, dictionary] of Object.entries(dictionaries)) {
      for (const key of REFRESH_KEYS) {
        const value = dictionary[key]
        expect(value, `${language} 缺 ${key}`).toBeDefined()
        expect(value?.length, `${language} 的 ${key} 是空的`).toBeGreaterThan(0)
      }
    }
  })

  it('zh 与 en 的按钮文案是「刷新模型列表 / Refresh model list」', () => {
    expect(zh['acpVisibility.refresh.button']).toBe('刷新模型列表')
    expect(en['acpVisibility.refresh.button']).toBe('Refresh model list')
  })
})

describe('折文案：应答形状 → 一句话', () => {
  it('upstream：总数与新增，附窗口说明', () => {
    const reply: ModelRefreshReply = { ok: true, kind: 'upstream', total: 13, added: 10, unverifiedWindow: 4 }
    const line = refreshMessage(reply, fallbackT)
    expect(line).toContain('已刷新：13 个模型（新增 10 个）')
    expect(line).toContain('4 个模型未验证上下文窗口')
  })

  it('upstream：没有新增就没有窗口注脚', () => {
    const line = refreshMessage({ ok: true, kind: 'upstream', total: 4, added: 0, unverifiedWindow: 0 }, fallbackT)
    expect(line).toBe('已刷新：4 个模型（新增 0 个）。')
  })

  it('reread：如实说明；codex 附去 dsh-codex 的提示', () => {
    expect(refreshMessage({ ok: true, kind: 'reread' }, fallbackT))
      .toContain('该提供方暂不支持从上游拉取清单')
    const codex = refreshMessage({ ok: true, kind: 'reread', hint: 'codex' }, fallbackT)
    expect(codex).toContain('dsh-codex 插件的设置段')
  })

  it('busy 与失败：原因进文案', () => {
    expect(refreshMessage({ ok: false, code: 'busy', error: 'a refresh is already running' }, fallbackT))
      .toBe('刷新正在进行中，请等它完成。')
    expect(refreshMessage({ ok: false, error: 'serve refused to start' }, fallbackT))
      .toBe('刷新失败：serve refused to start')
  })

  it('探针的失败原因各有各的说法，没登录时带登录命令', () => {
    const notLoggedIn = refreshMessage({
      ok: false, reason: 'not-logged-in', login: 'qoderclicn login', error: 'the qoder agent refused the session',
    }, fallbackT)
    expect(notLoggedIn).toContain('没有登录')
    expect(notLoggedIn).toContain('qoderclicn login')
    expect(refreshMessage({ ok: false, reason: 'empty-list', error: 'reported no models' }, fallbackT))
      .toContain('清单是空的')
    expect(refreshMessage({ ok: false, reason: 'timeout', error: 'did not answer' }, fallbackT))
      .toContain('超时')
    expect(refreshMessage({ ok: false, reason: 'spawn-failed', error: 'spawn ENOENT' }, fallbackT))
      .toContain('拉起外部 agent 失败')
    expect(refreshMessage({ ok: false, reason: 'auth-failed', error: 'login step failed' }, fallbackT))
      .toContain('登录校验没通过')
  })

  it('not-ours：按 hint 指路到对应插件，未知提供方给通用文案，不透内部腔', () => {
    expect(refreshMessage({ ok: false, code: 'not-ours', hint: 'codex', error: 'internal detail' }, fallbackT))
      .toContain('dsh-codex 插件的设置段')
    expect(refreshMessage({ ok: false, code: 'not-ours', hint: 'qoder', error: 'internal detail' }, fallbackT))
      .toContain('dsh-qoder 插件的设置段')
    const generic = refreshMessage({ ok: false, code: 'not-ours', error: 'internal detail' }, fallbackT)
    expect(generic).toContain('这个提供方由另一个插件挂载')
    // 内部错误腔绝不进文案
    expect(generic).not.toContain('internal detail')
    expect(refreshMessage({ ok: false, code: 'not-ours', hint: 'codex', error: 'internal detail' }, fallbackT))
      .not.toContain('internal detail')
  })
})

describe('浏览器取数：坏情况都折成 ok:false，从不 reject', () => {
  it('POST 到刷新路由，带 preset；成功应答原样返回', async () => {
    const calls: { url: string; init?: RequestInit }[] = []
    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      calls.push({ url: String(url), init })
      return new Response(JSON.stringify({ ok: true, kind: 'upstream', total: 13, added: 10, unverifiedWindow: 4 }), { status: 200 })
    }) as typeof fetch
    const reply = await requestModelRefresh(fetchImpl, 'grok')
    expect(calls[0]?.url).toBe('/acp-agent/models/refresh')
    expect(calls[0]?.init?.method).toBe('POST')
    expect(String((calls[0]?.init?.body as BodyInit))).toBe(JSON.stringify({ preset: 'grok' }))
    expect(reply).toEqual({ ok: true, kind: 'upstream', total: 13, added: 10, unverifiedWindow: 4 })
  })

  it('网络异常 / 非 JSON / 怪形状 / busy 都落 ok:false', async () => {
    const boom = (async () => { throw new Error('network gone') }) as unknown as typeof fetch
    expect(await requestModelRefresh(boom, 'grok')).toEqual({ ok: false, error: 'network gone' })
    const noJson = (async () => new Response('<html>', { status: 502 })) as unknown as typeof fetch
    const noJsonReply = await requestModelRefresh(noJson, 'grok')
    expect(noJsonReply.ok).toBe(false)
    expect((noJsonReply as { error: string }).error).toContain('502')
    const weird = (async () => new Response(JSON.stringify({ hello: 1 }), { status: 200 })) as unknown as typeof fetch
    expect((await requestModelRefresh(weird, 'grok')).ok).toBe(false)
    const busy = (async () => new Response(JSON.stringify({ ok: false, code: 'busy', error: 'running' }), { status: 200 })) as typeof fetch
    expect(await requestModelRefresh(busy, 'grok')).toEqual({ ok: false, code: 'busy', error: 'running' })
  })
})

describe('按钮接线：两个设置段都挂了「刷新模型列表」', () => {
  const SELECTION = readFileSync(`${ROOT}/src/client/acp-selection-section.tsx`, 'utf8')
  const BLOCK = readFileSync(`${ROOT}/src/client/model-block-section.tsx`, 'utf8')
  const INDEX = readFileSync(`${ROOT}/src/client/index.ts`, 'utf8')

  it('白名单段：走共享的逐个刷新 helper，按钮用现成文案，结果行进卡片', () => {
    expect(SELECTION).toMatch(/refreshPresetsOneByOne/)
    expect(SELECTION).toMatch(/acpVisibility\.refresh\.button/)
    expect(SELECTION).toMatch(/acpVisibility\.refresh\.refreshing/)
    expect(SELECTION).toMatch(/refreshLineOf\(refreshes, preset\.preset, say\)/)
    // preset id 就是按钮发的 agent 标识（与刷新器登记表同键）
    expect(SELECTION).toMatch(/presetIds: snapshot\.presets\.map\(preset => preset\.preset\)/)
  })

  it('屏蔽段：经 refreshTargets 枚举 preset 再逐个刷新，结果行带展示名', () => {
    expect(BLOCK).toMatch(/refreshPresetsOneByOne/)
    expect(BLOCK).toMatch(/acpVisibility\.refresh\.button/)
    expect(BLOCK).toMatch(/refreshTargets/)
    expect(BLOCK).toMatch(/refreshTargetLabel\(presetId\)/)
  })

  it('接线层真的给屏蔽段挂了 refreshTargets（selection 路由 GET）', () => {
    expect(INDEX).toMatch(/face\.refreshTargets = readRefreshTargetsOf/)
    expect(INDEX).toMatch(/SELECTION_ROUTE_PATH, \{ headers: \{ accept: 'application\/json' \} \}/)
  })

  it('两段的标题行都换成共享的 TitleRow + ActionButton（不再是各自的 CSS 类名）', () => {
    expect(SELECTION).toMatch(/<TitleRow/)
    expect(SELECTION).toMatch(/<ActionButton/)
    expect(BLOCK).toMatch(/<TitleRow/)
    expect(BLOCK).toMatch(/<ActionButton/)
  })

  it('「重新读取」本地重读按钮保持原位（工具条里，两段各一处）', () => {
    expect(SELECTION).toMatch(/acpSelection\.reload/)
    expect(BLOCK).toMatch(/acpVisibility\.reload/)
  })
})

describe('展示名：preset id 剥 acp- 前缀', () => {
  it('acp-codex → codex；不带前缀的原样返回', () => {
    expect(refreshTargetLabel('acp-codex')).toBe('codex')
    expect(refreshTargetLabel('acp-grok')).toBe('grok')
    expect(refreshTargetLabel('grok')).toBe('grok')
  })
})

describe('一次点击逐个刷新：refreshPresetsOneByOne', () => {
  it('按给定顺序逐个 POST，每项先 loading 再 done，文案走 refreshMessage', async () => {
    const bodies: string[] = []
    const queue: ModelRefreshReply[] = [
      { ok: true, kind: 'upstream', total: 13, added: 10, unverifiedWindow: 4 },
      { ok: true, kind: 'reread' },
      { ok: false, code: 'busy', error: 'running' },
    ]
    const fetchImpl = (async (_url: string | URL, init?: RequestInit) => {
      bodies.push(String(init?.body))
      return new Response(JSON.stringify(queue.shift()), { status: 200 })
    }) as typeof fetch
    const entries: { presetId: string; state: RefreshEntryState }[] = []
    let successes = 0
    await refreshPresetsOneByOne({
      fetchImpl,
      presetIds: ['acp-codex', 'acp-claude', 'acp-grok'],
      onEntry: (presetId, state) => { entries.push({ presetId, state }) },
      say: fallbackT,
      onAnySuccess: () => { successes += 1 },
    })
    expect(bodies).toEqual([
      JSON.stringify({ preset: 'acp-codex' }),
      JSON.stringify({ preset: 'acp-claude' }),
      JSON.stringify({ preset: 'acp-grok' }),
    ])
    const phasesOf = (presetId: string): string[] =>
      entries.filter(entry => entry.presetId === presetId).map(entry => entry.state.phase)
    expect(phasesOf('acp-codex')).toEqual(['loading', 'done'])
    expect(phasesOf('acp-claude')).toEqual(['loading', 'done'])
    expect(phasesOf('acp-grok')).toEqual(['loading', 'done'])
    const codexDone = entries.filter(entry => entry.presetId === 'acp-codex').at(-1)?.state
    expect(codexDone?.phase === 'done' && codexDone.ok).toBe(true)
    expect(codexDone?.phase === 'done' && codexDone.text).toContain('已刷新：13 个模型（新增 10 个）')
    const grokDone = entries.filter(entry => entry.presetId === 'acp-grok').at(-1)?.state
    expect(grokDone?.phase === 'done' && grokDone.ok).toBe(false)
    expect(grokDone?.phase === 'done' && grokDone.text).toBe('刷新正在进行中，请等它完成。')
    expect(successes).toBe(1)
  })

  it('全部失败就不喊成功：onAnySuccess 一次都不调', async () => {
    const fetchImpl = (async () => new Response(JSON.stringify({ ok: false, error: 'refused' }), { status: 200 })) as typeof fetch
    let successes = 0
    await refreshPresetsOneByOne({
      fetchImpl,
      presetIds: ['acp-codex', 'acp-claude'],
      onEntry: () => {},
      say: fallbackT,
      onAnySuccess: () => { successes += 1 },
    })
    expect(successes).toBe(0)
  })

  it('单次调用抛错不炸循环：折成失败行继续下一个（防将来改坏 helper）', async () => {
    let calls = 0
    const refresh = (async () => {
      calls += 1
      if (calls === 1) throw new Error('boom')
      return { ok: true, kind: 'reread' } satisfies ModelRefreshReply
    }) as unknown as typeof requestModelRefresh
    const done: { presetId: string; state: RefreshEntryState }[] = []
    let successes = 0
    await refreshPresetsOneByOne({
      fetchImpl: (async () => new Response('{}', { status: 200 })) as typeof fetch,
      presetIds: ['acp-codex', 'acp-claude'],
      onEntry: (presetId, state) => {
        if (state.phase === 'done') done.push({ presetId, state })
      },
      say: fallbackT,
      onAnySuccess: () => { successes += 1 },
      refresh,
    })
    expect(calls).toBe(2)
    expect(done).toHaveLength(2)
    expect(done[0]?.presetId).toBe('acp-codex')
    expect(done[0]?.state.phase === 'done' && done[0].state.ok).toBe(false)
    expect(done[0]?.state.phase === 'done' && done[0].state.text).toBe('刷新失败：boom')
    expect(done[1]?.state.phase === 'done' && done[1].state.ok).toBe(true)
    expect(successes).toBe(1)
  })

  it('空清单空转：不发请求、不喊成功', async () => {
    let requests = 0
    const fetchImpl = (async () => { requests += 1; return new Response('{}', { status: 200 }) }) as typeof fetch
    await refreshPresetsOneByOne({
      fetchImpl,
      presetIds: [],
      onEntry: () => {},
      say: fallbackT,
      onAnySuccess: () => { throw new Error('must not fire') },
    })
    expect(requests).toBe(0)
  })
})


/**
 * 旧断言 → 新断言的对应表（本次把「锁死 CSS 类名」换成「验证最终宿主元素树」）：
 *
 * | 旧断言 | 新断言 |
 * | --- | --- |
 * | 两份 CSS 里都有 `.titleRow { display: flex }` | 标题行元素的 style 就是共享 token `styles.titleRow`（`justify-content: space-between`） |
 * | 两份 CSS 里都有 `.titleAction { margin-left: auto }` | 刷新按钮落在标题行的「动作」容器里，且在标题之后（标题左 / 动作右） |
 * | 两段源码里都有 ``className={`${styles.action} ${styles.titleAction}`}`` | 刷新按钮是共享 `ActionButton`，带 `data-acp-*-refresh` 标识、忙时禁用、点击触发刷新 |
 * | （无）按钮文案 | 按钮文案来自 `acpVisibility.refresh.button`（用记键的 `t` 验） |
 * | （无）旧 `data-*` | provider 卡 `data-provider`、preset 卡 `data-preset`、清单 `data-disabled` 原样保留 |
 */

const BLOCK_PROVIDERS = [
  { id: 'openai', name: 'OpenAI', models: [{ id: 'gpt-4o', name: 'GPT-4o' }] },
]

function blockProps(overrides: Partial<ModelBlockViewProps> = {}): ModelBlockViewProps {
  return {
    say: fallbackT,
    snap: {
      status: 'ready',
      providers: BLOCK_PROVIDERS,
      blocked: emptyBlocked(),
      hostStatus: null,
      error: null,
    },
    busy: null,
    expanded: {},
    confirmReset: false,
    refreshes: {},
    refreshOrder: [],
    enumerateError: null,
    refreshing: false,
    refreshRunning: false,
    refreshAvailable: true,
    onReload: () => {},
    onPost: () => {},
    onExpand: () => {},
    onConfirmReset: () => {},
    onRefreshAll: () => {},
    ...overrides,
  }
}

function selectionProps(overrides: Partial<AcpSelectionViewProps> = {}): AcpSelectionViewProps {
  return {
    say: fallbackT,
    snapshot: {
      status: 'ready',
      presets: [{
        preset: 'acp-codex',
        scope: 'acp-codex',
        name: 'Codex',
        models: [{ id: 'gpt-5', name: 'GPT-5' }],
        selected: undefined,
        custom: false,
      }],
      error: null,
    },
    busy: null,
    refreshes: {},
    refreshRunning: false,
    onReload: () => {},
    onToggleEnabled: () => {},
    onToggleModel: () => {},
    onSelectAll: () => {},
    onInvertAll: () => {},
    onRefreshAll: () => {},
    ...overrides,
  }
}

/** 记键的文案函数：键被谁问过、按钮上写的是什么，一眼可见。 */
function spySay(): { say: (key: string, params?: Record<string, string | number>) => string; keys: string[] } {
  const keys: string[] = []
  return {
    keys,
    say: (key: string, params?: Record<string, string | number>): string => {
      keys.push(key)
      return `T:${key}`
    },
  }
}

describe('共享视图：屏蔽段（标题左 / 动作右）', () => {
  it('标题行用共享 token，标题在左、刷新按钮在右', () => {
    const view = modelBlockView(blockProps())
    const row = byData(view, 'data-acp-model-block-title-row')
    expect(row).toBeDefined()
    // 标题行就是共享包那份 token（space-between ⇒ 动作被推到右端）
    expect(row?.props.style).toBe(sharedStyles.titleRow)
    const rowIndex = indexOfData(view, 'data-acp-model-block-title-row')
    const titleIndex = indexOfData(view, 'data-acp-model-block-title')
    const actionsIndex = indexOfData(view, 'data-acp-model-block-title-actions')
    const buttonIndex = indexOfData(view, 'data-acp-model-block-refresh')
    expect(titleIndex).toBeGreaterThan(rowIndex)
    expect(actionsIndex).toBeGreaterThan(titleIndex)
    expect(buttonIndex).toBeGreaterThan(actionsIndex)
    // 按钮就在「动作」容器里，不是漂在标题行外面
    const actions = byData(view, 'data-acp-model-block-title-actions')
    expect(actions).toBeDefined()
    expect(elements(actions).some(el => el.props['data-acp-model-block-refresh'] !== undefined)).toBe(true)
  })

  it('刷新按钮的文案来自 acpVisibility.refresh.button', () => {
    const { say, keys } = spySay()
    const view = modelBlockView(blockProps({ say }))
    const button = byData(view, 'data-acp-model-block-refresh')
    expect(text(button)).toBe('T:acpVisibility.refresh.button')
    expect(keys).toContain('acpVisibility.refresh.button')
  })

  it('忙的时候按钮禁用；没有枚举入口也禁用；空闲时可点', () => {
    const busyButton = byData(modelBlockView(blockProps({ refreshRunning: true })), 'data-acp-model-block-refresh')
    expect(busyButton?.props.disabled).toBe(true)
    const noTargets = byData(modelBlockView(blockProps({ refreshAvailable: false })), 'data-acp-model-block-refresh')
    expect(noTargets?.props.disabled).toBe(true)
    const idle = byData(modelBlockView(blockProps()), 'data-acp-model-block-refresh')
    expect(idle?.props.disabled).toBe(false)
  })

  it('点刷新按钮就走刷新链路（回调被触发一次）', () => {
    let clicks = 0
    const view = modelBlockView(blockProps({ onRefreshAll: () => { clicks += 1 } }))
    const button = byData(view, 'data-acp-model-block-refresh')
    const onClick = button?.props.onClick
    expect(typeof onClick).toBe('function')
    ;(onClick as () => void)()
    expect(clicks).toBe(1)
  })

  it('旧标识还在：provider 卡的 data-provider 与清单的 data-disabled', () => {
    const view = modelBlockView(blockProps({
      snap: {
        status: 'ready',
        providers: BLOCK_PROVIDERS,
        blocked: { providers: ['openai'], models: [] },
        hostStatus: null,
        error: null,
      },
    }))
    expect(byData(view, 'data-provider', 'openai')).toBeDefined()
    expect(byData(view, 'data-disabled', true)).toBeDefined()
  })

  it('provider 卡与折叠照旧：模型多过阈值先折起来，展开后能收回去', () => {
    const many = Array.from({ length: 21 }, (_, index) => ({ id: `m${index}`, name: `M${index}` }))
    const folded = modelBlockView(blockProps({
      snap: {
        status: 'ready',
        providers: [{ id: 'openai', name: 'OpenAI', models: many }],
        blocked: emptyBlocked(),
        hostStatus: null,
        error: null,
      },
    }))
    expect(text(folded)).toContain(fallbackT('acpVisibility.effective.expand', { count: 21 }))
    const opened = modelBlockView(blockProps({
      expanded: { openai: true },
      snap: {
        status: 'ready',
        providers: [{ id: 'openai', name: 'OpenAI', models: many }],
        blocked: emptyBlocked(),
        hostStatus: null,
        error: null,
      },
    }))
    expect(text(opened)).toContain(fallbackT('acpVisibility.effective.collapse'))
  })
})

describe('共享视图：白名单段（标题左 / 动作右）', () => {
  it('标题行用共享 token，标题在左、刷新按钮在右', () => {
    const view = acpSelectionView(selectionProps())
    const row = byData(view, 'data-acp-selection-title-row')
    expect(row?.props.style).toBe(sharedStyles.titleRow)
    const rowIndex = indexOfData(view, 'data-acp-selection-title-row')
    const titleIndex = indexOfData(view, 'data-acp-selection-title')
    const actionsIndex = indexOfData(view, 'data-acp-selection-title-actions')
    const buttonIndex = indexOfData(view, 'data-acp-selection-refresh')
    expect(titleIndex).toBeGreaterThan(rowIndex)
    expect(actionsIndex).toBeGreaterThan(titleIndex)
    expect(buttonIndex).toBeGreaterThan(actionsIndex)
    // 按钮就在「动作」容器里，不是漂在标题行外面
    const actions = byData(view, 'data-acp-selection-title-actions')
    expect(actions).toBeDefined()
    expect(elements(actions).some(el => el.props['data-acp-selection-refresh'] !== undefined)).toBe(true)
  })

  it('刷新按钮的文案来自 acpVisibility.refresh.button', () => {
    const { say, keys } = spySay()
    const view = acpSelectionView(selectionProps({ say }))
    const button = byData(view, 'data-acp-selection-refresh')
    expect(text(button)).toBe('T:acpVisibility.refresh.button')
    expect(keys).toContain('acpVisibility.refresh.button')
  })

  it('忙的时候按钮禁用；清单没到手 / 没有 preset 也禁用', () => {
    const busyButton = byData(acpSelectionView(selectionProps({ refreshRunning: true })), 'data-acp-selection-refresh')
    expect(busyButton?.props.disabled).toBe(true)
    const loading = byData(
      acpSelectionView(selectionProps({ snapshot: { status: 'loading', presets: [], error: null } })),
      'data-acp-selection-refresh',
    )
    expect(loading?.props.disabled).toBe(true)
    const idle = byData(acpSelectionView(selectionProps()), 'data-acp-selection-refresh')
    expect(idle?.props.disabled).toBe(false)
  })

  it('清单读回来了但一个 preset 都没有：刷新按钮同样点不动', () => {
    const noPresets = byData(
      acpSelectionView(selectionProps({ snapshot: { status: 'ready', presets: [], error: null } })),
      'data-acp-selection-refresh',
    )
    expect(noPresets).toBeDefined()
    expect(noPresets?.props.disabled).toBe(true)
  })

  it('点刷新按钮就走刷新链路（回调被触发一次）', () => {
    let clicks = 0
    const view = acpSelectionView(selectionProps({ onRefreshAll: () => { clicks += 1 } }))
    const button = byData(view, 'data-acp-selection-refresh')
    const onClick = button?.props.onClick
    expect(typeof onClick).toBe('function')
    ;(onClick as () => void)()
    expect(clicks).toBe(1)
  })

  it('旧标识还在：preset 卡的 data-preset 与清单的 data-disabled', () => {
    const view = acpSelectionView(selectionProps({
      snapshot: {
        status: 'ready',
        presets: [{
          preset: 'acp-codex',
          scope: 'acp-codex',
          name: 'Codex',
          models: [{ id: 'gpt-5', name: 'GPT-5' }],
          selected: [],
          custom: true,
        }],
        error: null,
      },
    }))
    expect(byData(view, 'data-preset', 'acp-codex')).toBeDefined()
    expect(byData(view, 'data-disabled', true)).toBeDefined()
  })
})

describe('接线：面板把刷新按钮接到各自的 startRefreshAll', () => {
  const SELECTION = readFileSync(`${ROOT}/src/client/acp-selection-section.tsx`, 'utf8')
  const BLOCK = readFileSync(`${ROOT}/src/client/model-block-section.tsx`, 'utf8')

  it('两段面板都把 startRefreshAll 作为刷新按钮的回调传进视图', () => {
    expect(BLOCK).toMatch(/onRefreshAll: startRefreshAll/)
    expect(SELECTION).toMatch(/onRefreshAll: startRefreshAll/)
  })
})
