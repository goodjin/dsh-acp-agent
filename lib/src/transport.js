/**
 * Line-oriented transport for ACP agents that speak JSON-RPC over stdio.
 *
 * Kept behind an interface so the client can be tested without a child process;
 * a WebSocket transport is the other side of the same interface.
 */
import { spawn as nodeSpawn } from 'node:child_process';
/**
 * One transport's activity record: frame progress and stderr diagnostics,
 * counted separately so a chatty-but-wedged agent is still recognizable as
 * silent (see `lastDiagnosticAt` for why the split exists).
 */
export class ActivityBeacon {
    frameAt;
    diagnosticAt;
    tail = [];
    constructor() {
        const now = Date.now();
        this.frameAt = now;
        this.diagnosticAt = now;
    }
    /** A frame arrived from the agent: progress. */
    frame() {
        this.frameAt = Date.now();
    }
    /** A stderr line arrived: diagnostics, not progress. */
    diagnostic(line) {
        this.diagnosticAt = Date.now();
        this.tail.push(line);
        // Bounded: a chatty agent must not turn a crash into a memory leak.
        if (this.tail.length > 20)
            this.tail.shift();
    }
    lastFrameAt() {
        return this.frameAt;
    }
    lastDiagnosticAt() {
        return this.diagnosticAt;
    }
    stderrTail() {
        return [...this.tail];
    }
}
/**
 * Split a byte stream into lines.
 *
 * ACP stdio is newline-delimited JSON, but one frame can be split across chunks,
 * so this buffers rather than splitting each chunk blindly.
 */
function lineSplitter(onLine) {
    let buffer = '';
    return chunk => {
        buffer += chunk;
        let index;
        while ((index = buffer.indexOf('\n')) !== -1) {
            const line = buffer.slice(0, index).trim();
            buffer = buffer.slice(index + 1);
            if (line.length > 0)
                onLine(line);
        }
    };
}
/** ACP over a child process's stdin/stdout, as codex and claude both speak it. */
export class StdioAcpTransport {
    child;
    /** Frames and stderr lines, counted apart (see ActivityBeacon for why). */
    beacon = new ActivityBeacon();
    handler = () => { };
    death = () => { };
    /** Resolves once the child is really gone (its `close` event, or a failed spawn). */
    gone;
    options;
    constructor(options) {
        this.options = options;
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
        });
        // Typed as possibly-null because spawn's stdio is a union; asking for
        // pipes above is what makes them present.
        const stdout = this.child.stdout;
        const stderr = this.child.stderr;
        const stdin = this.child.stdin;
        if (stdout === null || stderr === null || stdin === null) {
            throw new Error(`acp agent ${this.options.command} did not start with pipes`);
        }
        stdout.setEncoding('utf8');
        stdout.on('data', lineSplitter(line => {
            this.beacon.frame();
            this.handler(line);
        }));
        stderr.setEncoding('utf8');
        stderr.on('data', chunk => {
            for (const line of chunk.split('\n')) {
                const trimmed = line.trim();
                if (trimmed.length === 0)
                    continue;
                this.beacon.diagnostic(trimmed);
                this.options.onDiagnostic?.(trimmed);
            }
        });
        this.child.on('error', error => {
            this.death(`acp agent ${this.options.command} could not run: ${error.message}`);
        });
        this.child.on('exit', (code, signal) => {
            const said = this.beacon.stderrTail().slice(-3).join(' / ');
            this.death(`acp agent ${this.options.command} exited (code=${code ?? 'none'} signal=${signal ?? 'none'})`
                + (said.length === 0 ? '' : `: ${said}`));
        });
        // The child's last word: it is gone when its streams close. `close` also
        // fires for a spawn that never started (ENOENT), so a failed start does
        // not leave a waiter hanging.
        this.gone = new Promise(resolve => {
            this.child.once('close', () => { resolve(); });
            this.child.once('error', () => { resolve(); });
        });
    }
    lastFrameAt() {
        return this.beacon.lastFrameAt();
    }
    lastDiagnosticAt() {
        return this.beacon.lastDiagnosticAt();
    }
    stderrTail() {
        return this.beacon.stderrTail();
    }
    onDeath(handler) {
        this.death = handler;
    }
    send(line) {
        this.child.stdin?.write(`${line}\n`);
    }
    onLine(handler) {
        this.handler = handler;
    }
    close() {
        this.signalTree('SIGTERM');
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
    signalTree(signal) {
        if (this.options.detached === true && this.child.pid !== undefined) {
            try {
                process.kill(-this.child.pid, signal);
                return;
            }
            catch {
                // The group is gone (or we may not signal it): fall through to the
                // child itself, which is the next best thing.
            }
        }
        this.child.kill(signal);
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
    async shutdown(graceMs = 2_000) {
        if (this.child.exitCode !== null || this.child.signalCode !== null)
            return;
        this.signalTree('SIGTERM');
        const exited = await Promise.race([this.gone.then(() => true), delay(graceMs).then(() => false)]);
        if (exited)
            return;
        this.signalTree('SIGKILL');
        await Promise.race([this.gone, delay(graceMs)]);
    }
}
/** Wait a while; the timer does not keep the process alive on its own. */
function delay(ms) {
    return new Promise(resolve => {
        const timer = setTimeout(() => { resolve(false); }, ms);
        timer.unref?.();
    });
}
/** ACP over a WebSocket. */
export class WebSocketAcpTransport {
    handler = () => { };
    death = () => { };
    beacon = new ActivityBeacon();
    socket;
    ready = false;
    pending = [];
    constructor(options) {
        this.socket = options.createSocket?.(options.url) ?? openBrowserWebSocket(options.url);
        this.socket.onOpen(() => {
            this.ready = true;
            // Flushed in order: a WebSocket is ordered, so reordering here would be
            // a protocol error the agent would reject with no useful detail.
            for (const line of this.pending)
                this.socket.send(line);
            this.pending.length = 0;
        });
    }
    send(line) {
        // A WebSocket connects asynchronously and throws on a premature send. The
        // first thing a client does is write `initialize` immediately after
        // opening, so without this queue the very first request throws.
        if (this.ready)
            this.socket.send(line);
        else
            this.pending.push(line);
    }
    onLine(handler) {
        this.handler = handler;
        this.socket.onMessage(line => {
            this.beacon.frame();
            this.handler(line);
        });
    }
    onDeath(handler) {
        this.death = handler;
        this.socket.onDeath(reason => this.death(reason));
    }
    lastFrameAt() {
        return this.beacon.lastFrameAt();
    }
    /** A socket carries no stderr channel; the constructor stamp stands. */
    lastDiagnosticAt() {
        return this.beacon.lastDiagnosticAt();
    }
    stderrTail() {
        return [];
    }
    close() {
        this.socket.close();
    }
}
/** Open the platform WebSocket and adapt its events to `SocketLike`. */
function openBrowserWebSocket(url) {
    const socket = new WebSocket(url);
    return {
        send: data => socket.send(data),
        close: () => socket.close(),
        onOpen: handler => { socket.onopen = () => handler(); },
        onMessage: handler => {
            socket.onmessage = event => handler(String(event.data));
        },
        // A refused handshake and a dropped socket both used to arrive here as an
        // empty frame, which parsed to nothing and was dropped in silence: the turn
        // then waited forever on a connection that was already gone.
        onDeath: handler => {
            socket.onerror = () => handler('acp agent connection errored');
            socket.onclose = event => handler(`acp agent connection closed${event.reason === '' ? '' : `: ${event.reason}`}`);
        },
    };
}
