/**
 * 「刷新模型列表」的宿主侧核心：登记表、按 kind 的分派、探针取数。
 *
 * 探针走假 transport 喂帧：initialize → session/new → dialect 读清单 → close。
 */

import { describe, expect, it } from 'vitest'
import { AcpClient } from '../src/client.ts'
import type { AcpTransport } from '../src/transport.ts'
import {
  clearModelRefreshers,
  modelRefresherOf,
  refreshPresetModels,
  registerModelRefresher,
} from '../src/model-refresh.ts'
import type { ReportedModel } from '../src/catalog-registration.ts'
import { cursorDialect } from '../src/dialects/cursor.ts'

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
  it('没有上游清单的 kind：如实回「已重读」，账本不写', async () => {
    const recorded: ReportedModel[][] = []
    for (const agent of ['claude', 'cursor', 'qoder']) {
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
    expect(modelRefresherOf('acp-qoder')).toBeUndefined()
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
