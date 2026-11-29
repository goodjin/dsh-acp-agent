/**
 * Line-oriented transport for ACP agents that speak JSON-RPC over stdio.
 *
 * Kept behind an interface so the client can be tested without a child process;
 * a WebSocket transport is the other side of the same interface.
 */

import { spawn as nodeSpawn } from 'node:child_process'

export interface AcpTransport {
  /** Write one newline-delimited JSON frame. */
  send(line: string): void
  /** Register the handler for frames arriving from the agent. */
  onLine(handler: (line: string) => void): void
  /**
   * Register the handler for the connection dying under us.
   *
   * Without this the client cannot tell "the agent is quiet" from "the agent is
   * gone", and every request in flight waits forever: a refused handshake, a
   * dropped socket and a killed child process all look identical from the
   * frame stream, which is silent in every one of those cases.
   */
  onDeath(handler: (reason: string) => void): void
  /**
   * Epoch ms of the last frame the agent sent. Frames are the smallest proof
   * of progress, so this is the timestamp a stall watchdog resets on.
   */
  lastFrameAt(): number
  /**
   * Epoch ms of the last stderr line. Deliberately NOT part of stall
   * detection: a backend wedged in its own retry loop keeps printing warnings
   * (2026-10-16 codex: "tls handshake eof" every so often for ten minutes),
   * and counting those as progress would make a dead turn look alive.
   */
  lastDiagnosticAt(): number
  /** The last stderr lines, oldest first, for error messages and status notes. */
  stderrTail(): readonly string[]
  close(): void
}

/**
 * One transport's activity record: frame progress and stderr diagnostics,
 * counted separately so a chatty-but-wedged agent is still recognizable as
 * silent (see `lastDiagnosticAt` for why the split exists).
 */
export class ActivityBeacon {
  private frameAt: number
  private diagnosticAt: number
  private readonly tail: string[] = []

  constructor() {
    const now = Date.now()
    this.frameAt = now
    this.diagnosticAt = now
  }

  /** A frame arrived from the agent: progress. */
  frame(): void {
    this.frameAt = Date.now()
  }

  /** A stderr line arrived: diagnostics, not progress. */
  diagnostic(line: string): void {
    this.diagnosticAt = Date.now()
    this.tail.push(line)
    // Bounded: a chatty agent must not turn a crash into a memory leak.
    if (this.tail.length > 20) this.tail.shift()
  }

  lastFrameAt(): number {
    return this.frameAt
  }

  lastDiagnosticAt(): number {
    return this.diagnosticAt
  }

  stderrTail(): readonly string[] {
    return [...this.tail]
  }
}

/**
 * Split a byte stream into lines.
 *
 * ACP stdio is newline-delimited JSON, but one frame can be split across chunks,
 * so this buffers rather than splitting each chunk blindly.
 */
function lineSplitter(onLine: (line: string) => void): (chunk: string) => void {
  let buffer = ''
  return chunk => {
    buffer += chunk
    let index: number
    while ((index = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (line.length > 0) onLine(line)
    }
  }
}

export type StdioTransportOptions = {
  readonly command: string
  readonly args?: readonly string[]
  readonly cwd?: string
  readonly env?: NodeJS.ProcessEnv
  /** Agent diagnostics land here; they are never part of the protocol. */
  readonly onDiagnostic?: (line: string) => void
  /**
   * Spawn the child in a process group of its own.
   *
   * Some agents start a helper of their own (cursor runs a worker server), and
   * killing the agent alone leaves that helper running — a refresh that
   * promises "nothing is left behind" would be lying. A group of its own can
   * be killed as a whole.
   *
   * Off by default: a session's agent is meant to live as long as the host
   * does, and a group kill there would reach further than the agent.
   */
  readonly detached?: boolean
}

/** ACP over a child process's stdin/stdout, as codex and claude both speak it. */
export class StdioAcpTransport implements AcpTransport {
  private readonly child: ReturnType<typeof nodeSpawn>
  /** Frames and stderr lines, counted apart (see ActivityBeacon for why). */
  private readonly beacon = new ActivityBeacon()
  private handler: (line: string) => void = () => {}
  private death: (reason: string) => void = () => {}
  /** Resolves once the child is really gone (its `close` event, or a failed spawn). */
  private readonly gone: Promise<void>

  private readonly options: StdioTransportOptions

  constructor(options: StdioTransportOptions) {
    this.options = options
    // Spawned here rather than in a field initializer: with class fields, the
    // initializers run before the constructor assigns `this.options`, so a
    // field initializer would dereference an undefined options.
    this.child = nodeSpawn(this.options.command, [...(this.options.args ?? [])], {
      ...(this.options.cwd === undefined ? {} : { cwd: this.options.cwd }),
      stdio: ['pipe', 'pipe', 'pipe'],
      ...(this.options.env === undefined ? {} : { env: this.options.env }),
      // Its own process group, so the whole tree can be signalled at once
      // (see `detached` in StdioTransportOptions).
      ...(this.options.detached === true ? { detached: true } : {}),
    })
    // Typed as possibly-null because spawn's stdio is a union; asking for
    // pipes above is what makes them present.
    const stdout = this.child.stdout
    const stderr = this.child.stderr
    const stdin = this.child.stdin
    if (stdout === null || stderr === null || stdin === null) {
      throw new Error(`acp agent ${this.options.command} did not start with pipes`)
    }
    stdout.setEncoding('utf8')
    stdout.on('data', lineSplitter(line => {
      this.beacon.frame()
      this.handler(line)
    }))
    stderr.setEncoding('utf8')
    stderr.on('data', chunk => {
      for (const line of chunk.split('\n')) {
        const trimmed = line.trim()
        if (trimmed.length === 0) continue
        this.beacon.diagnostic(trimmed)
        this.options.onDiagnostic?.(trimmed)
      }
    })
    this.child.on('error', error => {
      this.death(`acp agent ${this.options.command} could not run: ${error.message}`)
    })
    this.child.on('exit', (code, signal) => {
      const said = this.beacon.stderrTail().slice(-3).join(' / ')
      this.death(`acp agent ${this.options.command} exited (code=${code ?? 'none'} signal=${signal ?? 'none'})`
        + (said.length === 0 ? '' : `: ${said}`))
    })
    // The child's last word: it is gone when its streams close. `close` also
    // fires for a spawn that never started (ENOENT), so a failed start does
    // not leave a waiter hanging.
    this.gone = new Promise<void>(resolve => {
      this.child.once('close', () => { resolve() })
      this.child.once('error', () => { resolve() })
    })
  }

  lastFrameAt(): number {
    return this.beacon.lastFrameAt()
  }

  lastDiagnosticAt(): number {
    return this.beacon.lastDiagnosticAt()
  }

  stderrTail(): readonly string[] {
    return this.beacon.stderrTail()
  }

  onDeath(handler: (reason: string) => void): void {
    this.death = handler
  }

  send(line: string): void {
    this.child.stdin?.write(`${line}\n`)
  }

  onLine(handler: (line: string) => void): void {
    this.handler = handler
  }

  close(): void {
    this.signalTree('SIGTERM')
  }

  /**
   * Signal the child — and the helpers it started, when it has a group of
   * its own.
   *
   * Killing the agent alone is not enough for the agents that run a helper
   * (cursor's worker server): the helper outlives it and stays behind. With a
   * group of its own, the whole tree gets the signal.
   *
   * @param signal - the signal to send.
   */
  private signalTree(signal: NodeJS.Signals): void {
    if (this.options.detached === true && this.child.pid !== undefined) {
      try {
        process.kill(-this.child.pid, signal)
        return
      } catch {
        // The group is gone (or we may not signal it): fall through to the
        // child itself, which is the next best thing.
      }
    }
    this.child.kill(signal)
  }

  /**
   * Stop the child and wait until it is really gone.
   *
   * `close()` only asks: SIGTERM, and the process may ignore it, take its
   * time, or be a supervisor that outlives its child. A caller that has to
   * promise "no process is left behind" needs the second half — so this asks
   * politely, waits, and then insists.
   *
   * @param graceMs - how long the child may take to exit on SIGTERM.
   */
  async shutdown(graceMs = 2_000): Promise<void> {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return
    this.signalTree('SIGTERM')
    const exited = await Promise.race([this.gone.then(() => true), delay(graceMs).then(() => false)])
    if (exited) return
    this.signalTree('SIGKILL')
    await Promise.race([this.gone, delay(graceMs)])
  }
}

/** Wait a while; the timer does not keep the process alive on its own. */
function delay(ms: number): Promise<false> {
  return new Promise<false>(resolve => {
    const timer = setTimeout(() => { resolve(false) }, ms)
    timer.unref?.()
  })
}

/** The part of a WebSocket this transport needs, so tests can stand one in. */
export type SocketLike = {
  send(data: string): void
  close(): void
  onMessage(handler: (line: string) => void): void
  /** Called once the socket is ready to carry frames. */
  onOpen(handler: () => void): void
  /** Called once the socket is gone, with whatever reason it gave. */
  onDeath(handler: (reason: string) => void): void
}

export type WebSocketTransportOptions = {
  readonly url: string
  /** Injectable so the transport can be tested without a server. */
  readonly createSocket?: (url: string) => SocketLike
}

/** ACP over a WebSocket. */
export class WebSocketAcpTransport implements AcpTransport {
  private handler: (line: string) => void = () => {}
  private death: (reason: string) => void = () => {}
  private readonly beacon = new ActivityBeacon()
  private readonly socket: SocketLike
  private ready = false
  private readonly pending: string[] = []

  constructor(options: WebSocketTransportOptions) {
    this.socket = options.createSocket?.(options.url) ?? openBrowserWebSocket(options.url)
    this.socket.onOpen(() => {
      this.ready = true
      // Flushed in order: a WebSocket is ordered, so reordering here would be
      // a protocol error the agent would reject with no useful detail.
      for (const line of this.pending) this.socket.send(line)
      this.pending.length = 0
    })
  }

  send(line: string): void {
    // A WebSocket connects asynchronously and throws on a premature send. The
    // first thing a client does is write `initialize` immediately after
    // opening, so without this queue the very first request throws.
    if (this.ready) this.socket.send(line)
    else this.pending.push(line)
  }

  onLine(handler: (line: string) => void): void {
    this.handler = handler
    this.socket.onMessage(line => {
      this.beacon.frame()
      this.handler(line)
    })
  }

  onDeath(handler: (reason: string) => void): void {
    this.death = handler
    this.socket.onDeath(reason => this.death(reason))
  }

  lastFrameAt(): number {
    return this.beacon.lastFrameAt()
  }

  /** A socket carries no stderr channel; the constructor stamp stands. */
  lastDiagnosticAt(): number {
    return this.beacon.lastDiagnosticAt()
  }

  stderrTail(): readonly string[] {
    return []
  }

  close(): void {
    this.socket.close()
  }
}

/** Open the platform WebSocket and adapt its events to `SocketLike`. */
function openBrowserWebSocket(url: string): SocketLike {
  const socket = new WebSocket(url)
  return {
    send: data => socket.send(data),
    close: () => socket.close(),
    onOpen: handler => { socket.onopen = () => handler() },
    onMessage: handler => {
      socket.onmessage = event => handler(String(event.data))
    },
    // A refused handshake and a dropped socket both used to arrive here as an
    // empty frame, which parsed to nothing and was dropped in silence: the turn
    // then waited forever on a connection that was already gone.
    onDeath: handler => {
      socket.onerror = () => handler('acp agent connection errored')
      socket.onclose = event => handler(`acp agent connection closed${event.reason === '' ? '' : `: ${event.reason}`}`)
    },
  }
}
