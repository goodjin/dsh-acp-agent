/**
 * 面板的纯逻辑：解析宿主应答、勾选载荷、状态条（未生效 / 文件坏 / 宿主没响应）、
 * 提供方屏蔽时模型勾选置灰。
 *
 * 与仓库既有浏览器测试一致：不挂 react-dom/jsdom，组件本身不渲染，断言与渲染
 * 解耦的那几个函数——面板「说的」与宿主「报的」必须一模一样，否则红条本身就
 * 不可信。
 */

import { describe, expect, it } from 'vitest'
import {
  MODEL_BLOCK_COLLAPSE_AT,
  blockedCounts,
  emptyBlocked,
  formatSnapshotAt,
  isModelBlocked,
  modelsDisabled,
  modelPayload,
  parseBlockReply,
  providerPayload,
  shouldCollapse,
  statusLines,
} from '../src/client/model-block-section.tsx'
import type { ModelBlockBlocked, ModelBlockHostStatus } from '../src/client/model-block-section.tsx'

function hostStatus(partial: Partial<ModelBlockHostStatus> = {}): ModelBlockHostStatus {
  return {
    installed: true,
    methods: {
      listProviders: 'wrapped',
      listConfigurableProviders: 'wrapped',
      listModels: 'wrapped',
      prepareCall: 'wrapped',
    },
    file: { path: '/tmp/x/blocked.json', state: 'ok' },
    snapshotAt: 0,
    reasons: [],
    ...partial,
  }
}

const BLOCKED: ModelBlockBlocked = {
  providers: ['openai'],
  models: [{ provider: 'deepseek-official', model: 'deepseek-chat' }],
}

describe('parseBlockReply', () => {
  it('GET 形状（扁平）→ 清单 + 名单 + 自检', () => {
    const parsed = parseBlockReply({
      ok: true,
      providers: [{ id: 'openai', name: 'OpenAI', models: [{ id: 'gpt-4o', name: 'GPT-4o' }] }],
      blocked: BLOCKED,
      status: hostStatus(),
    })
    if ('error' in parsed) throw new Error('should parse')
    expect(parsed.snapshot.status).toBe('ready')
    expect(parsed.snapshot.providers[0]?.id).toBe('openai')
    expect(parsed.snapshot.providers[0]?.models[0]?.name).toBe('GPT-4o')
    expect(parsed.snapshot.blocked.providers).toEqual(['openai'])
    expect(parsed.snapshot.hostStatus?.installed).toBe(true)
  })

  it('POST 形状（view 包一层）→ 同一份快照', () => {
    const parsed = parseBlockReply({
      ok: true,
      view: { providers: [], blocked: BLOCKED, status: hostStatus({ installed: false }) },
    })
    if ('error' in parsed) throw new Error('should parse')
    expect(parsed.snapshot.blocked.providers).toEqual(['openai'])
    expect(parsed.snapshot.hostStatus?.installed).toBe(false)
  })

  it('ok:false / 非对象 → error（面板显示重试行，不崩）', () => {
    expect('error' in parseBlockReply({ ok: false, code: 'not-ours' })).toBe(true)
    expect('error' in parseBlockReply(null)).toBe(true)
    expect('error' in parseBlockReply('nope')).toBe(true)
  })

  it('坏条目被跳过，好条目保留（不因一条脏数据整块不显示）', () => {
    const parsed = parseBlockReply({
      ok: true,
      providers: [{ id: 'openai', models: [{ id: 'gpt-4o' }, { name: 'no id' }] }, { name: 'no id provider' }],
      blocked: { providers: ['openai', 42], models: [{ provider: 'x' }, { provider: 'x', model: 'y' }] },
      status: hostStatus(),
    })
    if ('error' in parsed) throw new Error('should parse')
    expect(parsed.snapshot.providers.map(provider => provider.id)).toEqual(['openai'])
    expect(parsed.snapshot.providers[0]?.models.map(model => model.id)).toEqual(['gpt-4o'])
    expect(parsed.snapshot.blocked.providers).toEqual(['openai'])
    expect(parsed.snapshot.blocked.models).toEqual([{ provider: 'x', model: 'y' }])
  })

  it('没有 status 字段 → hostStatus 为 null（面板会报宿主没响应）', () => {
    const parsed = parseBlockReply({ ok: true, providers: [], blocked: emptyBlocked() })
    if ('error' in parsed) throw new Error('should parse')
    expect(parsed.snapshot.hostStatus).toBeNull()
  })
})

describe('勾选载荷', () => {
  it('provider 载荷', () => {
    expect(providerPayload('openai', true)).toEqual({ action: 'set-provider', provider: 'openai', blocked: true })
    expect(providerPayload('openai', false)).toEqual({ action: 'set-provider', provider: 'openai', blocked: false })
  })
  it('model 载荷带 provider + model', () => {
    expect(modelPayload('openai', 'gpt-4o', true)).toEqual({ action: 'set-model', provider: 'openai', model: 'gpt-4o', blocked: true })
  })
})

describe('勾选状态与置灰', () => {
  it('提供方被屏蔽时，它下面的模型勾选置灰（且各自的条目仍在名单里）', () => {
    expect(modelsDisabled(BLOCKED, 'openai')).toBe(true)
    expect(modelsDisabled(BLOCKED, 'deepseek-official')).toBe(false)
    expect(isModelBlocked(BLOCKED, 'deepseek-official', 'deepseek-chat')).toBe(true)
    expect(isModelBlocked(BLOCKED, 'openai', 'gpt-4o')).toBe(false)
  })
  it('计数读名单本身（提供方与模型分开数）', () => {
    expect(blockedCounts(BLOCKED)).toEqual({ providers: 1, models: 1 })
    expect(blockedCounts(emptyBlocked())).toEqual({ providers: 0, models: 0 })
  })
  it('模型多于阈值才默认折叠', () => {
    expect(shouldCollapse(Array.from({ length: MODEL_BLOCK_COLLAPSE_AT }, () => ({})))).toBe(false)
    expect(shouldCollapse(Array.from({ length: MODEL_BLOCK_COLLAPSE_AT + 1 }, () => ({})))).toBe(true)
  })
})

describe('状态条', () => {
  it('宿主没有某方法 → 红条点名 missing:<method>', () => {
    const lines = statusLines(hostStatus({ installed: false, methods: { prepareCall: 'missing' } }), null, BLOCKED)
    expect(lines[0]).toEqual({ tone: 'error', key: 'acpVisibility.effective.missing', params: { method: 'prepareCall' } })
  })
  it('方法被替换 → 红条点名 overridden', () => {
    const lines = statusLines(hostStatus({ installed: false, methods: { listModels: 'overridden' } }), null, BLOCKED)
    expect(lines[0]?.tone).toBe('error')
    expect(lines[0]?.params).toEqual({ method: 'listModels' })
  })
  it('名单文件坏 → 红条说明「当下没有屏蔽任何东西」并带细节', () => {
    const lines = statusLines(hostStatus({ file: { path: '/p', state: 'corrupt', error: 'not JSON' } }), null, BLOCKED)
    expect(lines[0]?.key).toBe('acpVisibility.effective.fileCorrupt')
    expect(lines[0]?.params).toEqual({ detail: 'not JSON' })
  })
  it('部分条目无效 → 黄条（不是红条：好条目仍在生效）', () => {
    const lines = statusLines(hostStatus({ file: { path: '/p', state: 'partial', error: '1 invalid entries ignored' } }), null, BLOCKED)
    expect(lines[0]?.tone).toBe('warn')
    expect(lines[0]?.key).toBe('acpVisibility.effective.filePartial')
  })
  it('自检说没生效、却没有任何具名方法 → 也按红条（不读成「生效」）', () => {
    const lines = statusLines(hostStatus({ installed: false, methods: {} }), null, BLOCKED)
    expect(lines[0]?.tone).toBe('error')
    expect(lines[0]?.key).toBe('acpVisibility.effective.missing')
  })
  it('读失败 / 没有自检 → 红条「宿主半边没响应」', () => {
    expect(statusLines(null, 'read-failed', BLOCKED)[0]?.key).toBe('acpVisibility.effective.hostSilent')
    expect(statusLines(hostStatus(), 'bad-reply', BLOCKED)[0]?.key).toBe('acpVisibility.effective.hostSilent')
  })
  it('生效且名单非空 → 绿条带计数与快照时间', () => {
    const lines = statusLines(hostStatus({ snapshotAt: Date.parse('2026-01-01T08:05:00') }), null, BLOCKED)
    expect(lines[0]?.tone).toBe('ok')
    expect(lines[0]?.params).toMatchObject({ providers: 1, models: 1 })
  })
  it('生效但名单为空 → 中性提示（不假装在屏蔽）', () => {
    const lines = statusLines(hostStatus(), null, emptyBlocked())
    expect(lines[0]?.tone).toBe('neutral')
  })
})

describe('快照时间', () => {
  it('0 / 非法值 → 破折号；正常值 → HH:MM', () => {
    expect(formatSnapshotAt(0)).toBe('—')
    expect(formatSnapshotAt(Number.NaN)).toBe('—')
    expect(formatSnapshotAt(Date.parse('2026-01-01T08:05:00'))).toMatch(/^\d\d:\d\d$/)
  })
})
