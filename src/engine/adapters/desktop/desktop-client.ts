// The protocol client: a `DesktopDriver` over one helper connection. It sends
// one JSON-RPC request per driver call, matches the answer by id, enforces a
// timeout per call, and turns a helper refusal into a `DesktopError` carrying
// the helper's own code.
//
// It makes no policy decision. The fence, the hit test, the allowlist and the
// limits are the daemon's and the helper's; this is the wire.

import type { NativePoint } from "../../native-types.js";
import type {
  DesktopApp,
  DesktopAxTreeState,
  DesktopCapture,
  DesktopDriver,
  DesktopElementAction,
  DesktopElementPath,
  DesktopForeground,
  DesktopHello,
  DesktopHit,
  DesktopInputTarget,
  DesktopKeyChord,
  DesktopMatch,
  DesktopPermissions,
  DesktopPlatform,
  DesktopPointerEvent,
  DesktopQuery,
  DesktopTree,
  DesktopTreeBudget,
  DesktopWindow,
} from "../../desktop-types.js";
import { DesktopError, DESKTOP_EXTRA_CODES, refusalFrom } from "./desktop-errors.js";
import {
  decodeResponse,
  DESKTOP_PROTOCOL_VERSION,
  encodeFrame,
  LineDecoder,
  type DesktopMethod,
  type DesktopMethods,
  type DesktopTransport,
  type RpcResponse,
} from "./desktop-protocol.js";

/** Default per-call timeout. A tree walk gets its own budget plus this margin. */
export const DEFAULT_CALL_TIMEOUT_MS = 10_000;

/** What the Linux helper can wait on the desktop portal in one call: three setup
 *  steps of 10 s, then 60 s for the person's consent. */
const LINUX_PORTAL_WAIT_MS = 90_000;

/** The helper's own wait inside a call, per platform. The call's timeout is this
 *  plus the default one, so the helper answers first. */
type HelperWaits = Readonly<Partial<Record<DesktopMethod, number>>>;
const PORTAL_WAITS: HelperWaits = {
  pointer: LINUX_PORTAL_WAIT_MS,
  keys: LINUX_PORTAL_WAIT_MS,
  text: LINUX_PORTAL_WAIT_MS,
  scroll: LINUX_PORTAL_WAIT_MS,
  captureWindow: LINUX_PORTAL_WAIT_MS,
};
const HELPER_WAITS: Readonly<Record<DesktopPlatform, HelperWaits>> = {
  linux: {},
  macos: { captureWindow: 15_000 },
  windows: {},
};

interface Pending {
  method: DesktopMethod;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface DesktopClientOptions {
  timeoutMs?: number;
  /** The helper reaches input and capture through the desktop portal, as on a
   *  Wayland session, so those calls can wait for a person. */
  usesPortal?: boolean;
}

export class DesktopHelperClient implements DesktopDriver {
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly decoder = new LineDecoder();
  private closed: Error | undefined;
  private closingPromise: Promise<void> | undefined;
  private readonly timeoutMs: number;
  private readonly usesPortal: boolean;
  /** Set by `hello`. */
  private platform: DesktopPlatform | undefined;

  constructor(
    private readonly transport: DesktopTransport,
    opts: DesktopClientOptions = {},
  ) {
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
    this.usesPortal = opts.usesPortal ?? false;
    transport.onData((chunk) => this.receive(chunk));
    transport.onClose((reason) => this.fail(reason));
  }

  private receive(chunk: string): void {
    let lines: string[];
    try {
      lines = this.decoder.push(chunk);
    } catch (err) {
      this.fail(err as Error);
      this.transport.close();
      return;
    }
    for (const line of lines) {
      let response: RpcResponse;
      try {
        response = decodeResponse(line);
      } catch (err) {
        this.fail(err as Error);
        this.transport.close();
        return;
      }
      this.settle(response);
    }
  }

  private settle(response: RpcResponse): void {
    const call = this.pending.get(response.id);
    if (!call) {
      // The helper refuses a connection over its limit before any request,
      // with id 0, then closes. That refusal ends the connection.
      if ("error" in response && response.error.data?.code === DESKTOP_EXTRA_CODES.helperBusy) {
        this.fail(refusalFrom(DESKTOP_EXTRA_CODES.helperBusy, response.error.message));
        this.transport.close();
      }
      // Any other answer to nothing pending (a call that already timed out) is dropped.
      return;
    }
    this.pending.delete(response.id);
    clearTimeout(call.timer);
    if ("error" in response) {
      const code = response.error.data?.code ?? DESKTOP_EXTRA_CODES.helperProtocol;
      const err = refusalFrom(code, response.error.message);
      Object.assign(err, { data: response.error.data });
      call.reject(err);
      return;
    }
    call.resolve(response.result);
  }

  /** Reject every pending call and refuse every later one. */
  private fail(reason?: Error): void {
    if (this.closed) return;
    this.closed =
      reason instanceof DesktopError
        ? reason
        : new DesktopError(
            DESKTOP_EXTRA_CODES.helperClosed,
            `the connection to the desktop helper closed${reason ? ` (${reason.message})` : ""}.`,
          );
    for (const [id, call] of this.pending) {
      clearTimeout(call.timer);
      call.reject(this.closed);
      this.pending.delete(id);
    }
  }

  private timeoutFor(method: DesktopMethod): number {
    const waits = this.usesPortal
      ? PORTAL_WAITS
      : this.platform
        ? HELPER_WAITS[this.platform]
        : undefined;
    return (waits?.[method] ?? 0) + this.timeoutMs;
  }

  private call<M extends DesktopMethod>(
    method: M,
    params: DesktopMethods[M]["params"],
    timeoutMs: number = this.timeoutFor(method),
  ): Promise<DesktopMethods[M]["result"]> {
    if (this.closed) return Promise.reject(this.closed);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new DesktopError(
            DESKTOP_EXTRA_CODES.helperTimeout,
            `the desktop helper did not answer \`${method}\` within ${timeoutMs} ms.`,
          ),
        );
      }, timeoutMs);
      this.pending.set(id, {
        method,
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });
      try {
        this.transport.send(encodeFrame({ jsonrpc: "2.0", id, method, params }));
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /** Also checks the protocol version: a helper on another version refuses. */
  async hello(): Promise<DesktopHello> {
    const hello = await this.call("hello", { protocol: DESKTOP_PROTOCOL_VERSION });
    if (hello.protocol !== DESKTOP_PROTOCOL_VERSION) {
      throw new DesktopError(
        DESKTOP_EXTRA_CODES.protocolMismatch,
        `the desktop helper speaks protocol ${hello.protocol} and this server speaks ` +
          `${DESKTOP_PROTOCOL_VERSION}. Update browxai and the helper together.`,
      );
    }
    this.platform = hello.platform;
    return hello;
  }

  requestPermissions(): Promise<DesktopPermissions> {
    return this.call("requestPermissions", {});
  }

  apps(): Promise<DesktopApp[]> {
    return this.call("apps", {});
  }

  launch(identity: string): Promise<DesktopApp> {
    return this.call("launch", { identity });
  }

  async quit(identity: string, pid?: number): Promise<void> {
    await this.call("quit", { identity, ...(pid === undefined ? {} : { pid }) });
  }

  windows(pid: number): Promise<DesktopWindow[]> {
    return this.call("windows", { pid });
  }

  async focusWindow(windowId: string): Promise<void> {
    await this.call("focusWindow", { windowId });
  }

  /** The walk's own budget plus the default margin, so a slow walk reports
   *  `truncated` instead of timing out. */
  tree(pid: number, windowId: string, budget: DesktopTreeBudget): Promise<DesktopTree> {
    return this.call("tree", { pid, windowId, budget }, budget.maxMs + this.timeoutMs);
  }

  find(query: DesktopQuery): Promise<DesktopMatch[]> {
    return this.call("find", { query });
  }

  async act(path: DesktopElementPath, action: DesktopElementAction): Promise<void> {
    await this.call("act", { path, action });
  }

  async setValue(path: DesktopElementPath, text: string): Promise<void> {
    await this.call("setValue", { path, text });
  }

  async pointer(target: DesktopInputTarget, event: DesktopPointerEvent): Promise<void> {
    await this.call("pointer", { target, event });
  }

  async keys(target: DesktopInputTarget, chord: DesktopKeyChord): Promise<void> {
    await this.call("keys", { target, chord });
  }

  text(target: DesktopInputTarget, text: string): Promise<{ sent: number }> {
    return this.call("text", { target, text });
  }

  async scroll(target: DesktopInputTarget, at: NativePoint, dx: number, dy: number): Promise<void> {
    await this.call("scroll", { target, at, dx, dy });
  }

  frontmost(): Promise<DesktopForeground> {
    return this.call("frontmost", {});
  }

  hitTest(point: NativePoint): Promise<DesktopHit> {
    return this.call("hitTest", { point });
  }

  async captureWindow(windowId: string): Promise<DesktopCapture> {
    const r = await this.call("captureWindow", { windowId });
    return { png: Buffer.from(r.pngBase64, "base64"), width: r.width, height: r.height };
  }

  async humanIdleMs(): Promise<number> {
    return (await this.call("humanIdleMs", {})).ms;
  }

  async axTreeEnable(pid: number): Promise<DesktopAxTreeState> {
    return (await this.call("axTreeEnable", { pid })).state;
  }

  async axTreeRestore(pid: number): Promise<void> {
    await this.call("axTreeRestore", { pid });
  }

  async axEnhancedEnable(pid: number): Promise<DesktopAxTreeState> {
    return (await this.call("axEnhancedEnable", { pid })).state;
  }

  async axEnhancedRestore(pid: number): Promise<void> {
    await this.call("axEnhancedRestore", { pid });
  }

  /** Tell the helper this session is done, then drop the connection. A helper
   *  that is already gone is not an error here. */
  close(): Promise<void> {
    if (this.closingPromise) return this.closingPromise;
    this.closingPromise = (async () => {
      try {
        if (!this.closed) {
          await this.call("close", {}, Math.min(this.timeoutMs, 1_000)).catch(() => undefined);
        }
      } finally {
        this.fail();
        this.transport.close();
      }
    })();
    return this.closingPromise;
  }
}
