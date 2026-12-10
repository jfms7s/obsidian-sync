// WebSocket client for the hub (server/internal/hub): Auth first, then
// Subscribe, Ping every 30 s, reconnect with backoff (spec §5.4, §7.5).
import { create, fromBinary, toBinary, type MessageInitShape } from '@bufbuild/protobuf';
import { ClientFrameSchema, ErrorCode, ServerFrameSchema, type Error as ApiErrorFrame, type Notify } from '../gen/obsync/v1/obsync_pb';
import { backoffDelay, type BackoffPolicy, DEFAULT_BACKOFF } from '../util/backoff';
import type { Clock, TimerHandle } from '../util/clock';
import { toSafeNumber } from '../util/int';
import type { Random } from '../util/random';
import type { RateGate } from './gate';

/** The subset of the WebSocket API the hub client uses (browser, Obsidian and Node 22 all provide it). */
export interface WebSocketLike {
  binaryType: string;
  readonly readyState: number;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  send(data: Uint8Array<ArrayBuffer>): void;
  close(code?: number, reason?: string): void;
}

export type WebSocketFactory = (url: string) => WebSocketLike;

const PING_INTERVAL_MS = 30_000;
/** A socket that answers nothing for this long after a Ping is treated as dead. */
const PONG_TIMEOUT_MS = 15_000;

export interface HubHandlers {
  onNotify(vaultId: string, seq: number): void;
  /** Authenticated and subscribed (also after every reconnect: time to reconcile). */
  onConnected(): void;
  onDisconnected(): void;
  /** DEVICE_REVOKED or UNAUTHORIZED: the client has stopped and will not reconnect. */
  onAuthFailure(code: ErrorCode, message: string): void;
  /**
   * VAULT_NOT_FOUND (NOT_FOUND from a 0.1.x server): a subscribed vault is
   * gone or access was removed. The frame does not say which vault.
   */
  onVaultNotFound(): void;
}

interface HubOptions {
  url: string;
  token: string;
  vaultIds: string[];
  connect: WebSocketFactory;
  clock: Clock;
  random: Random;
  gate?: RateGate;
  backoff?: BackoffPolicy;
  pingIntervalMs?: number;
  pongTimeoutMs?: number;
}

export function defaultWebSocketFactory(url: string): WebSocketLike {
  return new WebSocket(url) as unknown as WebSocketLike;
}

export class HubClient {
  private ws: WebSocketLike | null = null;
  private stopped = true;
  private attempt = 0;
  private authed = false;
  private nonce = 0;
  private reconnectTimer: TimerHandle | null = null;
  private pingTimer: TimerHandle | null = null;
  private pongTimer: TimerHandle | null = null;
  private lastSeq = new Map<string, number>();

  constructor(private readonly opts: HubOptions, private readonly handlers: HubHandlers) {}

  get connected(): boolean {
    return this.authed;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    const wait = this.opts.gate?.remainingMs() ?? 0;
    if (wait > 0) this.reconnectTimer = this.opts.clock.setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, wait);
    else this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.clearTimers();
    const ws = this.ws;
    this.ws = null;
    if (ws) detach(ws, 1000, 'client stopping');
    if (this.authed) {
      this.authed = false;
      this.handlers.onDisconnected();
    }
  }

  private clearTimers(): void {
    for (const t of [this.reconnectTimer, this.pingTimer, this.pongTimer]) if (t) this.opts.clock.clearTimeout(t);
    this.reconnectTimer = this.pingTimer = this.pongTimer = null;
  }

  private send(frame: MessageInitShape<typeof ClientFrameSchema>['frame']): void {
    this.ws?.send(new Uint8Array(toBinary(ClientFrameSchema, create(ClientFrameSchema, { frame }))));
  }

  private connect(): void {
    if (this.stopped) return;
    let ws: WebSocketLike;
    try {
      ws = this.opts.connect(this.opts.url);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => this.send({ case: 'auth', value: { token: this.opts.token } });
    ws.onmessage = (ev) => this.onMessage(ev.data);
    ws.onerror = () => {
      // onclose follows and reconnects.
    };
    ws.onclose = () => this.onClose(ws);
  }

  private onClose(ws: WebSocketLike): void {
    if (ws !== this.ws) return;
    this.ws = null;
    this.clearTimers();
    if (this.authed) {
      this.authed = false;
      this.handlers.onDisconnected();
    }
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.stopped) return;
    const delay = backoffDelay(this.attempt++, this.opts.random, this.opts.backoff ?? DEFAULT_BACKOFF, this.opts.gate?.remainingMs() ?? 0);
    this.reconnectTimer = this.opts.clock.setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private schedulePing(): void {
    if (this.pingTimer) this.opts.clock.clearTimeout(this.pingTimer);
    this.pingTimer = this.opts.clock.setTimeout(() => {
      this.pingTimer = null;
      this.send({ case: 'ping', value: { nonce: BigInt(++this.nonce) } });
      this.pongTimer = this.opts.clock.setTimeout(() => {
        // No answer: the connection is half-open. Closing triggers a reconnect.
        this.pongTimer = null;
        const ws = this.ws;
        if (ws) {
          // Detached first: the socket's own (late) close must not run onClose again.
          detach(ws, 4000, 'pong timeout');
          this.onClose(ws);
        }
      }, this.opts.pongTimeoutMs ?? PONG_TIMEOUT_MS);
    }, this.opts.pingIntervalMs ?? PING_INTERVAL_MS);
  }

  private onMessage(data: unknown): void {
    if (!(data instanceof ArrayBuffer)) return;
    let frame;
    try {
      frame = fromBinary(ServerFrameSchema, new Uint8Array(data));
    } catch {
      return;
    }
    const f = frame.frame;
    switch (f.case) {
      case 'authOk':
        this.onAuthOk();
        break;
      case 'notify':
        this.onNotifyFrame(f.value);
        break;
      case 'pong':
        this.onPong();
        break;
      case 'error':
        this.onErrorFrame(f.value);
        break;
      default:
        break;
    }
  }

  private onAuthOk(): void {
    this.authed = true;
    this.attempt = 0;
    this.lastSeq.clear();
    this.send({ case: 'subscribe', value: { vaultIds: this.opts.vaultIds } });
    this.schedulePing();
    this.handlers.onConnected();
  }

  private onNotifyFrame(notify: Notify): void {
    let seq: number;
    try {
      seq = toSafeNumber(notify.seq, 'seq');
    } catch {
      return;
    }
    // The server keeps notifications monotonic per vault; this guards anyway.
    if (seq > (this.lastSeq.get(notify.vaultId) ?? -1)) {
      this.lastSeq.set(notify.vaultId, seq);
      this.handlers.onNotify(notify.vaultId, seq);
    }
  }

  private onPong(): void {
    // Only a Pong ends the wait: other frames (a Notify racing the Ping)
    // do not schedule the next Ping, so they must not cancel this one.
    if (this.pongTimer) this.opts.clock.clearTimeout(this.pongTimer);
    this.pongTimer = null;
    this.schedulePing();
  }

  private onErrorFrame({ code, message }: ApiErrorFrame): void {
    if (code === ErrorCode.DEVICE_REVOKED || code === ErrorCode.UNAUTHORIZED) {
      this.stop();
      this.handlers.onAuthFailure(code, message);
    } else if (code === ErrorCode.VAULT_NOT_FOUND || code === ErrorCode.NOT_FOUND) {
      // A 0.1.x server sends NOT_FOUND here; the hub has no other not-found.
      this.handlers.onVaultNotFound();
    }
    // RATE_LIMITED and other errors are followed by the server closing
    // the socket; onclose reconnects with backoff.
  }
}

function detach(ws: WebSocketLike, code: number, reason: string): void {
  ws.onclose = ws.onmessage = ws.onerror = ws.onopen = null;
  try {
    ws.close(code, reason);
  } catch {
    // already closed
  }
}
