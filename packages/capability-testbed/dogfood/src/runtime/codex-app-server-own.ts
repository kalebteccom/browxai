import { spawn as nodeSpawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import {
  buildCodexTurnInput,
  mapCodexNotification,
  type CodexEvent,
  type RpcFrame,
} from "./codex-events.js";
import {
  DEFAULT_BROWXAI_SERVER_NAMES,
  type CodexApprovalPolicy,
  type CodexEffort,
  type CodexSandbox,
} from "../config.js";

export { DEFAULT_BROWXAI_SERVER_NAMES };

export interface CodexChild {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly pid?: number;
  kill(signal?: NodeJS.Signals): boolean;
  on(event: "close" | "error", cb: (...args: never[]) => void): void;
}

export interface SpawnRequest {
  readonly cwd: string;
  readonly codexBin: string;
  readonly appServerArgs: readonly string[];
  readonly env: NodeJS.ProcessEnv;
}

export type SpawnFn = (request: SpawnRequest) => CodexChild;

export interface CodexOwnOptions {
  readonly cwd: string;
  readonly codexBin: string;
  readonly appServerArgs?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly model: string;
  readonly effort: CodexEffort;
  readonly sandbox: CodexSandbox;
  readonly approvalPolicy: CodexApprovalPolicy;
}

// Approval methods must never be auto-approved outside the read-only sandbox;
// under `workspace-write` or `danger-full-access` we decline them so
// unattended runs cannot execute arbitrary commands or modify files.
const APPROVAL_METHODS = new Set([
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
  "applyPatchApproval",
  "execCommandApproval",
  "item/permissions/requestApproval",
  "item/tool/requestUserInput",
]);

// MCP "elicitation" = a server asking the client for input/confirmation mid
// tool-call. An unattended dogfood turn has no one to answer, so we DECLINE
// rather than let the call block until the mission timeout (the failure mode
// the live run hit when the agent reached the attach-mode browxai server).
const ELICITATION_METHODS = new Set([
  "mcpServer/elicitation/request",
  "elicitation/create",
  "elicitation/request",
]);

const defaultSpawn: SpawnFn = (request) =>
  nodeSpawn(request.codexBin, ["app-server", ...request.appServerArgs], {
    cwd: request.cwd,
    env: request.env,
    stdio: ["pipe", "pipe", "inherit"],
  }) as unknown as CodexChild;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object"
    ? (value as Record<string, unknown>)
    : undefined;
}

function threadIdFromResult(result: unknown): string | undefined {
  const obj = asRecord(result);
  const thread = asRecord(obj?.thread);
  const nested = thread?.id;
  if (typeof nested === "string" && nested.length > 0) return nested;
  const direct = obj?.threadId;
  return typeof direct === "string" && direct.length > 0 ? direct : undefined;
}

function threadIdFromNotification(params: unknown): string | undefined {
  const obj = asRecord(params);
  const thread = asRecord(obj?.thread);
  const nested = thread?.id;
  if (typeof nested === "string" && nested.length > 0) return nested;
  const direct = obj?.threadId;
  return typeof direct === "string" && direct.length > 0 ? direct : undefined;
}

export class InlineCodexAppServerOwn {
  private readonly child: CodexChild;
  private readonly opts: CodexOwnOptions;
  private buffer = "";
  private nextId = 1;
  private initializeId = 0;
  private ready = false;
  private closed = false;
  private exited = false;
  private stopPromise: Promise<void> | undefined;
  private threadId: string | null = null;
  private currentTurnId: string | null = null;
  private rawHandler?: (direction: "in" | "out", frame: RpcFrame) => void;
  private readonly rawBacklog: Array<{ direction: "in" | "out"; frame: RpcFrame }> = [];
  private readonly nativeIdListeners: Array<(nativeId: string) => void> = [];
  private readonly exitListeners: Array<() => void> = [];
  private readonly eventQueue: CodexEvent[] = [];
  private readonly waiters: Array<(event: CodexEvent | null) => void> = [];

  constructor(opts: CodexOwnOptions, spawn: SpawnFn = defaultSpawn) {
    this.opts = opts;
    this.child = spawn({
      cwd: opts.cwd,
      codexBin: opts.codexBin,
      appServerArgs: opts.appServerArgs ?? [],
      env: opts.env ?? process.env,
    });
    this.child.stdin?.on?.("error", () => {
      /* ignore async EPIPE/write errors when child exits early */
    });
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => this.onData(chunk));
    this.child.on("error", (err: Error) => {
      this.exited = true;
      this.notifyExitListeners();
      this.flush({
        kind: "rpc_error",
        requestId: "spawn",
        message: err.message,
        atMs: Date.now(),
      });
    });
    this.child.on("close", () => {
      this.closed = true;
      this.exited = true;
      this.notifyExitListeners();
      this.flush(null);
    });
    this.initializeId = this.send("initialize", {
      clientInfo: { name: "browxai-dogfood", title: null, version: "0.0.0" },
      capabilities: null,
    });
  }

  onRaw(handler: (direction: "in" | "out", frame: RpcFrame) => void): void {
    this.rawHandler = handler;
    for (const entry of this.rawBacklog.splice(0)) handler(entry.direction, entry.frame);
  }

  nativeId(): string | null {
    return this.threadId;
  }

  onNativeId(handler: (nativeId: string) => void): void {
    this.nativeIdListeners.push(handler);
    if (this.threadId !== null) handler(this.threadId);
  }

  pid(): number | null {
    return this.closed || this.exited ? null : (this.child.pid ?? null);
  }

  async *events(): AsyncIterable<CodexEvent> {
    while (!this.closed || this.eventQueue.length > 0) {
      const queued = this.eventQueue.shift();
      if (queued) {
        yield queued;
        continue;
      }
      const event = await new Promise<CodexEvent | null>((resolve) => {
        this.waiters.push(resolve);
      });
      if (event === null) return;
      yield event;
    }
  }

  async waitForReady(timeoutMs = 30_000): Promise<string | null> {
    await this.waitForThreadId(timeoutMs);
    return this.threadId;
  }

  async startTurn(text: string, timeoutMs = 30_000): Promise<void> {
    await this.waitForThreadId(timeoutMs);
    if (this.threadId === null) {
      throw new Error("codex app-server: thread/start did not return a thread id");
    }
    this.send("turn/start", {
      threadId: this.threadId,
      input: buildCodexTurnInput(text),
    });
  }

  interrupt(): Promise<void> {
    if (this.threadId === null || this.currentTurnId === null) return Promise.resolve();
    this.send("turn/interrupt", { threadId: this.threadId, turnId: this.currentTurnId });
    return Promise.resolve();
  }

  stop(): Promise<void> {
    if (this.stopPromise !== undefined) return this.stopPromise;
    this.closed = true;
    this.flush(null);
    try {
      if (this.child.stdin && !this.child.stdin.destroyed) {
        this.child.stdin.end();
      }
    } catch {
      /* stdin already closed */
    }
    if (this.exited) {
      this.stopPromise = Promise.resolve();
      return this.stopPromise;
    }
    try {
      this.child.kill("SIGTERM");
    } catch {
      /* child already exited */
    }
    this.stopPromise = new Promise<void>((resolve) => {
      let settled = false;
      const onExit = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.removeExitListener(onExit);
        resolve();
      };
      const timer = setTimeout(() => {
        if (!this.exited) {
          try {
            this.child.kill("SIGKILL");
          } catch {
            /* child already exited */
          }
        }
        onExit();
      }, 500);
      this.exitListeners.push(onExit);
      if (this.exited) onExit();
    });
    return this.stopPromise;
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    for (;;) {
      const nl = this.buffer.indexOf("\n");
      if (nl < 0) return;
      let line = this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(nl + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (line.trim().length === 0) continue;
      let frame: RpcFrame;
      try {
        frame = JSON.parse(line) as RpcFrame;
      } catch {
        continue;
      }
      this.handle(frame);
    }
  }

  private writeFrame(frame: RpcFrame): boolean {
    const stdin = this.child.stdin;
    if (this.closed || !stdin || stdin.destroyed) return false;
    try {
      stdin.write(`${JSON.stringify(frame)}\n`);
      return true;
    } catch {
      this.closed = true;
      return false;
    }
  }

  private send(method: string, params: unknown): number {
    const id = this.nextId;
    this.nextId += 1;
    const frame = { id, method, params };
    this.emitRaw("out", frame);
    this.writeFrame(frame);
    return id;
  }

  private notify(method: string, params: unknown): void {
    const frame = { method, params };
    this.emitRaw("out", frame);
    this.writeFrame(frame);
  }

  private reply(id: string | number, result: unknown): void {
    const frame = { id, result };
    this.emitRaw("out", frame);
    this.writeFrame(frame);
  }

  private handle(frame: RpcFrame): void {
    this.emitRaw("in", frame);
    const now = Date.now();

    if (frame.id === this.initializeId && !this.ready && frame.error === undefined) {
      this.ready = true;
      this.notify("initialized", {});
      this.send("thread/start", {
        model: this.opts.model,
        reasoningEffort: this.opts.effort,
        sandbox: this.opts.sandbox,
        approvalPolicy: this.opts.approvalPolicy,
      });
      return;
    }

    const resultThreadId = threadIdFromResult(frame.result);
    if (resultThreadId) this.setThreadId(resultThreadId);
    if (frame.method === "thread/started") {
      const notificationThreadId = threadIdFromNotification(frame.params);
      if (notificationThreadId) this.setThreadId(notificationThreadId);
    }
    if (
      frame.method !== undefined &&
      APPROVAL_METHODS.has(frame.method) &&
      frame.id !== undefined
    ) {
      // Only auto-approve under the read-only sandbox where shell/file writes
      // are constrained by Codex itself. Under wider sandboxes (such as
      // `danger-full-access` or `workspace-write`), decline approval requests
      // so unattended runs cannot execute arbitrary commands or patch files.
      const decision = this.opts.sandbox === "read-only" ? "accept" : "decline";
      this.reply(frame.id, { decision });
      return;
    }
    if (
      frame.method !== undefined &&
      ELICITATION_METHODS.has(frame.method) &&
      frame.id !== undefined
    ) {
      // An unattended dogfood turn has no human to answer interactive MCP
      // elicitation prompts, so decline immediately instead of stalling until
      // the mission timeout (matches the ELICITATION_METHODS comment above).
      this.reply(frame.id, { action: "decline" });
      return;
    }

    for (const event of mapCodexNotification(frame, now)) {
      if (event.kind === "status") {
        this.currentTurnId = event.state === "active" ? (event.turnId ?? null) : null;
      }
      this.flush(event);
    }
  }

  private setThreadId(threadId: string): void {
    if (this.threadId !== null) return;
    this.threadId = threadId;
    for (const handler of this.nativeIdListeners) handler(threadId);
  }

  private emitRaw(direction: "in" | "out", frame: RpcFrame): void {
    const handler = this.rawHandler;
    if (handler) {
      handler(direction, frame);
      return;
    }
    this.rawBacklog.push({ direction, frame });
  }

  private notifyExitListeners(): void {
    for (const handler of [...this.exitListeners]) handler();
  }

  private removeExitListener(handler: () => void): void {
    const idx = this.exitListeners.indexOf(handler);
    if (idx >= 0) this.exitListeners.splice(idx, 1);
  }

  private waitForThreadId(timeoutMs: number): Promise<void> {
    if (this.threadId !== null || this.exited || this.closed) return Promise.resolve();
    return new Promise((resolve) => {
      let settled = false;
      const onNativeId = (): void => done();
      const onExit = (): void => done();
      const done = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const idIdx = this.nativeIdListeners.indexOf(onNativeId);
        if (idIdx >= 0) this.nativeIdListeners.splice(idIdx, 1);
        this.removeExitListener(onExit);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      this.nativeIdListeners.push(onNativeId);
      this.exitListeners.push(onExit);
      if (this.threadId !== null || this.exited || this.closed) done();
    });
  }

  private flush(event: CodexEvent | null): void {
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter(event);
      return;
    }
    if (event !== null) this.eventQueue.push(event);
  }
}

export function codexMcpConfigArgs(input: {
  readonly command: string;
  readonly args: readonly string[];
  readonly startupTimeoutSec?: number;
  readonly toolTimeoutSec?: number;
  readonly serverNames?: readonly string[];
}): string[] {
  const quote = (value: string): string => JSON.stringify(value);
  const names = input.serverNames ?? DEFAULT_BROWXAI_SERVER_NAMES;
  const argsLiteral = `[${input.args.map((arg) => quote(arg)).join(",")}]`;
  const out: string[] = [];
  for (const name of names) {
    out.push(
      "-c",
      `mcp_servers.${name}.command=${quote(input.command)}`,
      "-c",
      `mcp_servers.${name}.args=${argsLiteral}`,
      "-c",
      `mcp_servers.${name}.startup_timeout_sec=${String(input.startupTimeoutSec ?? 30)}`,
      "-c",
      `mcp_servers.${name}.tool_timeout_sec=${String(input.toolTimeoutSec ?? 180)}`,
    );
  }
  return out;
}
