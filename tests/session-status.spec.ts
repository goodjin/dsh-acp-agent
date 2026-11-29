/**
 * 状态帧读法：哪些帧说明 agent 在干什么、哪些只是背景。
 *
 * 这里钉的是「超时消息里那句话」的依据：压缩上下文、模式切换要能被认出来。
 */

import { describe, expect, it } from 'vitest'
import type { AcpFrame } from '../src/acp-client.ts'
import { readSessionStatus } from '../src/session-status.ts'

function update(kind: string, extra: Record<string, unknown> = {}): AcpFrame {
  return { method: 'session/update', params: { update: { sessionUpdate: kind, ...extra } } }
}

describe('readSessionStatus', () => {
  it('压缩上下文的状态各有一套读法', () => {
    expect(readSessionStatus(update('compaction_update', { status: 'in_progress' }))).toEqual({
      key: 'compaction:in_progress',
      label: '正在压缩上下文',
      working: true,
      notable: false,
    })
    expect(readSessionStatus(update('compaction_update', { status: 'failed', error: 'boom' }))).toMatchObject({
      label: '上下文压缩失败：boom',
    })
    expect(readSessionStatus(update('compaction_update', { status: 'completed' }))).toMatchObject({
      label: '上下文压缩完成',
    })
  })

  it('模式切换值得提示', () => {
    expect(readSessionStatus(update('current_mode_update', { currentModeId: 'agent' }))).toEqual({
      key: 'mode:agent',
      label: '模式切换：agent',
      working: true,
      notable: true,
    })
  })

  it('标题、内容帧与协议应答不是状态', () => {
    expect(readSessionStatus(update('session_info_update', { title: '修超时' }))).toBeUndefined()
    expect(readSessionStatus(update('agent_message_chunk', { content: { type: 'text', text: 'hi' } }))).toBeUndefined()
    expect(readSessionStatus(update('usage_update', { used: 1, size: 2 }))).toBeUndefined()
    expect(readSessionStatus({ id: 3, result: {} })).toBeUndefined()
  })

  it('厂商私有包装里的状态帧也认', () => {
    const wrapped: AcpFrame = {
      method: 'x/private_update',
      params: { update: { sessionUpdate: 'compaction_update', status: 'in_progress' } },
    }
    expect(readSessionStatus(wrapped)?.key).toBe('compaction:in_progress')
  })
})
