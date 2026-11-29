/**
 * Transport tests.
 *
 * The WebSocket case is here for one reason: an external agent's connection
 * shape is not derivable from its code. It carries the secret in the URL as
 * `server-key` and has no Authorization header at all — a fact that was only
 * visible from a real serve process. Getting it wrong fails as a silent
 * 401-style rejection, so the URL is pinned here rather than rediscovered later.
 */

import { describe, expect, it, vi } from 'vitest'
import { ActivityBeacon, StdioAcpTransport, WebSocketAcpTransport } from '../src/transport.ts'

/** A socket stand-in with just the surface the transport touches. */
function fakeSocket() {
  const state = {
    sent: [] as string[],
    closed: false,
    open: false,
    listener: undefined as ((line: string) => void) | undefined,
    opener: undefined as (() => void) | undefined,
    dier: undefined as ((reason: string) => void) | undefined,
  }
  return {
    state,
    /** Stand in for the socket finishing its handshake. */
    connect() {
      state.open = true
      state.opener?.()
    },
    send(line: string) {
      // A real WebSocket throws when sent to before it has connected. Modelling
      // that is the only way the queueing behaviour is actually under test.
      if (!state.open) throw new Error('Sent before connected.')
      state.sent.push(line)
    },
    close() { state.closed = true },
    onMessage(handler: (line: string) => void) { state.listener = handler },
    onOpen(handler: () => void) { state.opener = handler },
    onDeath(handler: (reason: string) => void) { state.dier = handler },
    deliver(line: string) { state.listener?.(line) },
    die(reason: string) { state.dier?.(reason) },
  }
}

describe('WebSocketAcpTransport', () => {
  it('routes incoming messages to the handler', () => {
    const socket = fakeSocket()
    const transport = new WebSocketAcpTransport({ url: 'ws://x/ws?server-key=y', createSocket: () => socket })
    const seen: string[] = []
    transport.onLine(line => seen.push(line))
    socket.deliver('{"a":1}')
    expect(seen).toEqual(['{"a":1}'])
  })

  it('holds frames written before the socket connects, then flushes them in order', () => {
    // The client opens a connection and immediately writes its initialize
    // request. A real WebSocket refuses that with "Sent before connected", so
    // queueing is not a nicety — without it the very first request throws.
    const socket = fakeSocket()
    const transport = new WebSocketAcpTransport({ url: 'ws://x/ws?server-key=y', createSocket: () => socket })
    transport.send('{"first":1}')
    transport.send('{"second":2}')
    expect(socket.state.sent).toEqual([])

    socket.connect()
    expect(socket.state.sent).toEqual(['{"first":1}', '{"second":2}'])
  })

  it('writes frames that arrive after the connection is up', () => {
    const socket = fakeSocket()
    const transport = new WebSocketAcpTransport({ url: 'ws://x/ws?server-key=y', createSocket: () => socket })
    socket.connect()
    transport.send('{"b":2}')
    expect(socket.state.sent).toEqual(['{"b":2}'])
  })

  it('closes the socket', () => {
    const socket = fakeSocket()
    const WebSocketAcpTransportCtor = WebSocketAcpTransport
    new WebSocketAcpTransportCtor({ url: 'ws://x/ws?server-key=y', createSocket: () => socket }).close()
    expect(socket.state.closed).toBe(true)
  })
})

describe('ActivityBeacon', () => {
  it('帧与诊断分开计时，stderr 进环形缓冲且上限 20 行', () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(1_000_000)
      const beacon = new ActivityBeacon()
      expect(beacon.lastFrameAt()).toBe(1_000_000)
      expect(beacon.lastDiagnosticAt()).toBe(1_000_000)
      vi.setSystemTime(1_000_100)
      beacon.frame()
      expect(beacon.lastFrameAt()).toBe(1_000_100)
      expect(beacon.lastDiagnosticAt()).toBe(1_000_000)
      vi.setSystemTime(1_000_200)
      beacon.diagnostic('first warning')
      expect(beacon.lastDiagnosticAt()).toBe(1_000_200)
      expect(beacon.lastFrameAt()).toBe(1_000_100)
      for (let index = 0; index < 25; index++) beacon.diagnostic(`line-${index}`)
      const tail = beacon.stderrTail()
      expect(tail).toHaveLength(20)
      expect(tail[0]).toBe('line-5')
      expect(tail[19]).toBe('line-24')
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('WebSocketAcpTransport 信标', () => {
  it('socket 收到帧后 lastFrameAt 前移，lastDiagnosticAt 不动且无 stderr', () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(2_000_000)
      const socket = fakeSocket()
      const transport = new WebSocketAcpTransport({ url: 'ws://x/ws?server-key=y', createSocket: () => socket })
      transport.onLine(() => {})
      vi.setSystemTime(2_000_500)
      socket.deliver('{"jsonrpc":"2.0"}')
      expect(transport.lastFrameAt()).toBe(2_000_500)
      expect(transport.lastDiagnosticAt()).toBe(2_000_000)
      expect(transport.stderrTail()).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })

  it('认不出的帧也计帧：没处理的事件同样重计静默期限', () => {
    // 用户规则：有事件就要重新计时，不能因为插件没处理就不计时。信标在
    // 分发之前计数，所以哪怕这行既不是 JSON、也不是任何已知 method，只要
    // agent 发过来，就说明连接是活的。
    vi.useFakeTimers()
    try {
      vi.setSystemTime(2_100_000)
      const socket = fakeSocket()
      const transport = new WebSocketAcpTransport({ url: 'ws://x/ws?server-key=y', createSocket: () => socket })
      transport.onLine(() => {})
      vi.setSystemTime(2_100_700)
      socket.deliver('this is not json at all')
      expect(transport.lastFrameAt()).toBe(2_100_700)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('StdioAcpTransport 信标', () => {
  it('stdout 行计帧、stderr 行计诊断，两者时间戳互不覆盖', async () => {
    const before = Date.now()
    const lines: string[] = []
    const transport = new StdioAcpTransport({
      command: process.execPath,
      args: ['-e', [
        'console.log(JSON.stringify({ a: 1 }))',
        "setTimeout(() => process.stderr.write('warn-one\\n'), 40)",
        'setTimeout(() => console.log(JSON.stringify({ b: 2 })), 90)',
        "setTimeout(() => process.stderr.write('warn-two\\n'), 140)",
        'setTimeout(() => {}, 400)',
      ].join(';')],
    })
    transport.onLine(line => lines.push(line))
    try {
      await new Promise(resolve => setTimeout(resolve, 500))
      expect(lines).toHaveLength(2)
      expect(transport.stderrTail()).toEqual(['warn-one', 'warn-two'])
      expect(transport.lastFrameAt()).toBeGreaterThan(before)
      expect(transport.lastDiagnosticAt()).toBeGreaterThan(transport.lastFrameAt())
    } finally {
      transport.close()
    }
  }, 10_000)
})

