/**
 * 「刷新模型列表」的宿主侧核心：登记表、zcode 合并规则、按 kind 的分派。
 *
 * 合并规则（任务验收的口径）：上游 id 与声明仅大小写不同 = 同一模型，保留声明的
 * id/名称/窗口；glm-5 族的新模型沿用该族已声明窗口；其余新模型不带窗口并计数说明。
 * 探针走假 transport 喂帧：initialize → session/new → dialect 读清单 → close。
 */

import { describe, expect, it } from 'vitest'
import { AcpClient } from '../src/client.ts'
import type { AcpTransport } from '../src/transport.ts'
import {
  clearModelRefreshers,
  mergeZcodeModels,
  modelRefresherOf,
  refreshPresetModels,
  registerModelRefresher,
} from '../src/model-refresh.ts'
import type { ReportedModel } from '../src/catalog-registration.ts'
import { cursorDialect } from '../src/dialects/cursor.ts'

/** 声明清单（cordis.patch.yml acp-zcode 的三条）。 */
const DECLARED: readonly ReportedModel[] = [
  { id: 'GLM-5.3', name: 'GLM 5.3', description: 'GLM Coding Plan', contextWindow: 1000000 },
  { id: 'GLM-5.3-Flash', name: 'GLM 5.3-Flash', description: 'GLM Coding Plan', contextWindow: 1000000 },
  { id: 'GLM-5.2', name: 'GLM 5.2', description: 'GLM Coding Plan', contextWindow: 1000000 },
]

/** 网关真机清单（2026-11-24 实测的 13 条，全小写）。 */
const UPSTREAM = [
  { id: 'glm-4.5', name: 'GLM-4.5' },
  { id: 'glm-4.5-air', name: 'GLM-4.5-Air' },
  { id: 'glm-4.6', name: 'GLM-4.6' },
  { id: 'glm-4.7', name: 'GLM-4.7' },
  { id: 'glm-5', name: 'GLM-5' },
  { id: 'glm-5-turbo', name: 'GLM-5-Turbo' },
  { id: 'glm-5.1', name: 'GLM-5.1' },
  { id: 'glm-5.2', name: 'GLM-5.2' },
  { id: 'glm-5.3', name: 'GLM-5.3' },
  { id: 'glm-5.3-flash', name: 'GLM-5.3-Flash' },
  { id: 'glm-5.3-flashx', name: 'GLM-5.3-FlashX' },
  { id: 'glm-5.3-flashx-legal', name: 'GLM-5.3-FlashX-Legal' },
  { id: 'glm-5.4', name: 'GLM-5.4' },
]

describe('mergeZcodeModels（大小写合并与窗口规则）', () => {
  const merged = mergeZcodeModels(DECLARED, UPSTREAM)

  it('13 条全保，新增 10 条', () => {
    expect(merged.models).toHaveLength(13)
    expect(merged.added).toBe(10)
  })

  it('仅大小写不同的 id 用声明的 id、名称、描述与窗口', () => {
    const byId = new Map(merged.models.map(model => [model.id, model]))
    expect(byId.get('GLM-5.3')).toEqual({
      id: 'GLM-5.3', name: 'GLM 5.3', description: 'GLM Coding Plan', contextWindow: 1000000,
    })
    expect(byId.get('GLM-5.3-Flash')?.id).toBe('GLM-5.3-Flash')
    expect(byId.get('GLM-5.2')?.contextWindow).toBe(1000000)
    // 上游的小写写法不保留
    expect(byId.get('glm-5.3')).toBeUndefined()
  })

  it('glm-5 族新模型沿用族窗口（6 条），并计数', () => {
    const byId = new Map(merged.models.map(model => [model.id, model]))
    for (const id of ['glm-5', 'glm-5-turbo', 'glm-5.1', 'glm-5.4', 'glm-5.3-flashx', 'glm-5.3-flashx-legal']) {
      expect(byId.get(id)?.contextWindow, id).toBe(1000000)
      expect(byId.get(id)?.description, id).toBeUndefined()
    }
    expect(merged.familyWindow).toBe(6)
  })

  it('族外新模型不带窗口（4 条），并计数', () => {
    const byId = new Map(merged.models.map(model => [model.id, model]))
    for (const id of ['glm-4.5', 'glm-4.5-air', 'glm-4.6', 'glm-4.7']) {
      const model = byId.get(id)
      expect(model, id).toBeDefined()
      expect(model?.contextWindow, id).toBeUndefined()
    }
    expect(merged.unverifiedWindow).toBe(4)
  })

  it('声明里没有任何 glm-5 族窗口时，族外规则兜底（不带窗口）', () => {
    const merged = mergeZcodeModels([{ id: 'GLM-4.6', name: 'GLM 4.6' }], [{ id: 'glm-5.9', name: 'GLM-5.9' }])
    expect(merged.models[0]?.contextWindow).toBeUndefined()
    expect(merged.unverifiedWindow).toBe(1)
    expect(merged.familyWindow).toBe(0)
  })

  it('保序（按上游顺序）且大小写无关去重', () => {
    const merged = mergeZcodeModels([], [{ id: 'b', name: 'B' }, { id: 'a', name: 'A' }, { id: 'B', name: 'B2' }])
    expect(merged.models.map(model => model.id)).toEqual(['b', 'a'])
    expect(merged.added).toBe(2)
  })
})

/** 会喂帧的假 transport：记录发出的行，测试手工投递应答。 */
function fakeTransport(): AcpTransport & {
  readonly sent: string[]
  deliver(frame: unknown): void
  die(reason: string): void
  closeCount(): number
} {
  const sent: string[] = []
  let handler: (line: string) => void = () => {}
  let death: (reason: string) => void = () => {}
  let closes = 0
  const transport = {
    sent,
    send: (line: string) => { sent.push(line) },
    onLine: (next: (line: string) => void) => { handler = next },
    onDeath: (next: (reason: string) => void) => { death = next },
    lastFrameAt: () => 0,
    lastDiagnosticAt: () => 0,
    stderrTail: () => [] as readonly string[],
    close: () => { closes += 1 },
    deliver: (frame: unknown) => { handler(JSON.stringify(frame)) },
    die: (reason: string) => { death(reason) },
    closeCount: () => closes,
  }
  return transport as typeof transport & AcpTransport
}

describe('refreshPresetModels（按 kind 分派）', () => {
  it('zcode：上游清单按规则合并后入账本，计数齐全', async () => {
    const recorded: ReportedModel[][] = []
    const outcome = await refreshPresetModels({
      presetId: 'acp-zcode',
      agent: 'zcode',
      declared: DECLARED,
      previous: undefined,
      record: models => { recorded.push([...models]) },
      deps: { fetchZcode: async () => UPSTREAM },
    })
    expect(recorded[0]).toHaveLength(13)
    expect(outcome).toEqual({
      ok: true, kind: 'upstream', agent: 'zcode', total: 13, added: 10, familyWindow: 6, unverifiedWindow: 4,
    })
  })

  it('其余 kind：如实回「已重读」，账本不写', async () => {
    const recorded: ReportedModel[][] = []
    for (const agent of ['claude', 'codex', 'cursor', 'qoder', 'minimaxi']) {
      const outcome = await refreshPresetModels({
        presetId: `acp-${agent}`,
        agent,
        declared: [],
        previous: undefined,
        record: models => { recorded.push([...models]) },
      })
      expect(outcome).toEqual({ ok: true, kind: 'reread', agent })
    }
    expect(recorded).toHaveLength(0)
  })
})

describe('refreshPresetModels（ACP 行的通用探针）', () => {
  it('没有本地命令的 ACP 行：如实回「已重读」（没什么可拉起）', async () => {
    const recorded: ReportedModel[][] = []
    const outcome = await refreshPresetModels({
      presetId: 'acp-claude',
      agent: 'claude',
      declared: [],
      previous: undefined,
      record: models => { recorded.push([...models]) },
    })
    expect(outcome).toEqual({ ok: true, kind: 'reread', agent: 'claude' })
    expect(recorded).toHaveLength(0)
  })
})

describe('刷新器登记表', () => {
  it('登记后可查，重复登记覆盖，未登记的查不到', async () => {
    clearModelRefreshers()
    const calls: string[] = []
    registerModelRefresher('acp-cursor', async () => { calls.push('one'); return { ok: true, kind: 'reread', agent: 'cursor' } })
    expect(modelRefresherOf('acp-cursor')).toBeDefined()
    expect(modelRefresherOf('acp-zcode')).toBeUndefined()
    registerModelRefresher('acp-cursor', async () => { calls.push('two'); return { ok: true, kind: 'reread', agent: 'cursor' } })
    await modelRefresherOf('acp-cursor')?.()
    expect(calls).toEqual(['two'])
    clearModelRefreshers()
    expect(modelRefresherOf('acp-cursor')).toBeUndefined()
  })
})

describe('探针用 AcpClient 的最小面（不碰权限/终端）', () => {
  it('客户端构造后 permission 默认拒绝：探针绝不被权限卡死', async () => {
    const transport = fakeTransport()
    const client = new AcpClient(transport, cursorDialect)
    const decision = await client.onPermissionRequest({ sessionId: 's', options: [], kind: 'permission' } as never)
    expect(decision.outcome).toBe('reject')
  })
})
