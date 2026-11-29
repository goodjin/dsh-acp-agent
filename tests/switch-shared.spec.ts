/**
 * The fabric every mounted row shares: the mounted-preset directory the
 * planner reads, and the handover/switch ledgers a cross-row switch writes and
 * consumes.
 */

import { describe, expect, it } from 'vitest'
import { makeSwitchShared } from '../src/switch-shared.ts'

const CURSOR = { agent: 'cursor', url: 'ws://127.0.0.1:2419' } as const
const QODER = {
  agent: 'qoder',
  command: 'qoder',
  models: [{ id: 'qoder-max', name: 'Qoder Max', contextWindow: 272_000 }],
} as const

describe('mounted-preset directory', () => {
  it('shows every registered preset to the planner', () => {
    const shared = makeSwitchShared()
    shared.registerPreset('acp-cursor', CURSOR, [])
    shared.registerPreset('acp-qoder', QODER, [{ id: 'qoder-max', name: 'Qoder Max', contextWindow: 272_000 }])
    expect(Object.keys(shared.config().presets)).toEqual(['acp-cursor', 'acp-qoder'])
    expect(shared.modelsOf('acp-qoder').map(model => model.id)).toEqual(['qoder-max'])
    expect(shared.modelsOf('acp-unknown')).toEqual([])
  })

  it('answers the declared window, and only a usable one', () => {
    const shared = makeSwitchShared()
    shared.registerPreset('acp-qoder', QODER, [
      { id: 'qoder-max', name: 'Qoder Max', contextWindow: 272_000 },
      { id: 'qoder-lite', name: 'Qoder Lite' },
    ])
    expect(shared.contextWindowOf('acp-qoder', 'qoder-max')).toBe(272_000)
    expect(shared.contextWindowOf('acp-qoder', 'qoder-lite')).toBeUndefined()
    expect(shared.contextWindowOf('acp-unknown', 'qoder-max')).toBeUndefined()
  })
})

describe('handover ledger', () => {
  it('hands the priming to the first taker and only them', () => {
    const shared = makeSwitchShared()
    shared.primeHandover('n1', '记录')
    expect(shared.takeHandover('n1')).toBe('记录')
    expect(shared.takeHandover('n1')).toBeUndefined()
  })

  it('restores priming that failed to deliver', () => {
    const shared = makeSwitchShared()
    shared.primeHandover('n1', '记录')
    expect(shared.takeHandover('n1')).toBe('记录')
    shared.restoreHandover('n1', '记录')
    expect(shared.takeHandover('n1')).toBe('记录')
  })
})

describe('switch records', () => {
  it('remembers the switch a source session made', () => {
    const shared = makeSwitchShared()
    shared.recordSwitch('s1', { target: 'acp-qoder', sessionId: 'n1' })
    expect(shared.switchFor('s1')).toEqual({ target: 'acp-qoder', sessionId: 'n1' })
    expect(shared.switchFor('s2')).toBeUndefined()
  })

  it('stops pointing at a new session that no longer exists', () => {
    // A deleted session is not a place to send anyone; the switch may be made
    // again instead.
    const sessions = new Map([['n1', { id: 'n1' }]])
    const shared = makeSwitchShared({ sessionById: id => sessions.get(id) })
    shared.recordSwitch('s1', { target: 'acp-qoder', sessionId: 'n1' })
    expect(shared.switchFor('s1')).toEqual({ target: 'acp-qoder', sessionId: 'n1' })
    sessions.delete('n1')
    expect(shared.switchFor('s1')).toBeUndefined()
  })
})
