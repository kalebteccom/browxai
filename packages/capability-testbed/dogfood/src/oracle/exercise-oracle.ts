import { createConnection, type Socket } from "node:net";
import { MANIFEST } from "../../../src/harness/manifest.js";
import { buildContext, callFailure, runExercise } from "../../../src/harness/driver.js";
import type { BrowxaiResult, Client, ManifestRow } from "../../../src/harness/types.js";
import type { DogfoodMission } from "../missions/schema.js";
import type { OracleToolOutcome } from "../report/schema.js";

interface RpcFrame {
  readonly id?: number;
  readonly result?: unknown;
  readonly error?: unknown;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

class SocketMcpClient implements Client {
  private readonly socket: Socket;
  private readonly requestTimeoutMs: number;
  private buffer = "";
  private nextId = 1;
  private closed = false;
  private readonly waiters = new Map<
    number,
    {
      resolve: (value: RpcFrame) => void;
      reject: (err: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();

  private constructor(socket: Socket, requestTimeoutMs: number) {
    this.socket = socket;
    this.requestTimeoutMs = requestTimeoutMs;
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => this.onData(chunk));
    socket.on("error", (err) => {
      this.closed = true;
      this.rejectAll(err instanceof Error ? err : new Error(String(err)));
    });
    socket.on("close", () => {
      this.closed = true;
      this.rejectAll(new Error("browxai oracle socket closed"));
    });
  }

  static async connect(
    socketPath: string,
    requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  ): Promise<SocketMcpClient> {
    const socket = await new Promise<Socket>((resolve, reject) => {
      const sock = createConnection(socketPath);
      const timer = setTimeout(() => {
        sock.destroy();
        reject(new Error(`timeout connecting to oracle socket ${socketPath}`));
      }, requestTimeoutMs);
      sock.once("connect", () => {
        clearTimeout(timer);
        resolve(sock);
      });
      sock.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    const client = new SocketMcpClient(socket, requestTimeoutMs);
    try {
      await client.request("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "browxai-dogfood-oracle", version: "0.0.0" },
      });
      client.notify("notifications/initialized", {});
      return client;
    } catch (err) {
      await client.close().catch(() => undefined);
      throw err;
    }
  }

  async callTool(name: string, args: Record<string, unknown> = {}): Promise<BrowxaiResult> {
    const response = await this.request("tools/call", { name, arguments: args });
    if (response.error !== undefined) {
      return { content: [], data: response.error, isError: true };
    }
    return response.result as BrowxaiResult;
  }

  open_session(args?: Record<string, unknown>): Promise<BrowxaiResult> {
    return this.callTool("open_session", args);
  }

  close_session(args?: Record<string, unknown>): Promise<BrowxaiResult> {
    return this.callTool("close_session", args);
  }

  close_sessions(args?: Record<string, unknown>): Promise<BrowxaiResult> {
    return this.callTool("close_sessions", args);
  }

  list_sessions(args?: Record<string, unknown>): Promise<BrowxaiResult> {
    return this.callTool("list_sessions", args);
  }

  async close(): Promise<void> {
    this.closed = true;
    this.rejectAll(new Error("browxai oracle client closed"));
    if (this.socket.destroyed) return;
    await new Promise<void>((resolve) => {
      this.socket.end(() => resolve());
    });
  }

  private rejectAll(err: Error): void {
    for (const waiter of this.waiters.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(err);
    }
    this.waiters.clear();
  }

  private request(method: string, params: unknown): Promise<RpcFrame> {
    if (this.closed || this.socket.destroyed) {
      return Promise.reject(new Error(`browxai oracle socket is closed (method=${method})`));
    }
    const id = this.nextId;
    this.nextId += 1;
    return new Promise<RpcFrame>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(id);
        reject(new Error(`oracle MCP request timed out after ${String(this.requestTimeoutMs)}ms: ${method}`));
      }, this.requestTimeoutMs);
      this.waiters.set(id, { resolve, reject, timer });
      try {
        this.socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      } catch (err) {
        clearTimeout(timer);
        this.waiters.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private notify(method: string, params: unknown): void {
    if (this.closed || this.socket.destroyed) return;
    try {
      this.socket.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
    } catch {
      /* ignore write errors on closing socket */
    }
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    for (;;) {
      const nl = this.buffer.indexOf("\n");
      if (nl < 0) return;
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (!line) continue;
      let frame: RpcFrame;
      try {
        frame = JSON.parse(line) as RpcFrame;
      } catch {
        continue;
      }
      if (typeof frame.id !== "number") continue;
      const waiter = this.waiters.get(frame.id);
      if (!waiter) continue;
      clearTimeout(waiter.timer);
      this.waiters.delete(frame.id);
      waiter.resolve(frame);
    }
  }
}

function manifestRow(tool: string): ManifestRow {
  const row = MANIFEST.find((entry) => entry.tool === tool);
  if (!row) throw new Error(`oracle requested unknown manifest tool: ${tool}`);
  return row;
}

async function withClient<T>(
  socketPath: string,
  timeoutMs: number,
  run: (client: Client) => Promise<T>,
): Promise<T> {
  const client = await SocketMcpClient.connect(socketPath, timeoutMs);
  try {
    return await run(client);
  } finally {
    await client.close();
  }
}

/** Open the session a mission prompt names, on the page it works on. */
export async function openMissionSession(input: {
  readonly socketPath: string;
  readonly session: string;
  readonly url: string;
  readonly timeoutMs: number;
}): Promise<void> {
  await withClient(input.socketPath, input.timeoutMs, async (client) => {
    const { session, url } = input;
    const failure = callFailure(await client.open_session({ session, mode: "incognito" }));
    if (failure !== undefined) throw new Error(`open_session failed: ${failure}`);
    const blocked = callFailure(await client.callTool("navigate", { session, url }));
    if (blocked !== undefined) throw new Error(`navigate failed: ${blocked}`);
  });
}

/** Close every session on the server, the ones an agent opened itself included. */
export async function closeAllSessions(socketPath: string, timeoutMs: number): Promise<void> {
  await withClient(socketPath, timeoutMs, async (client) => {
    await client.close_sessions({ all: true });
  });
}

export async function runMissionOracle(input: {
  readonly mission: DogfoodMission;
  readonly runIndex: number;
  readonly socketPath: string;
  readonly baseUrl: string;
  readonly workspace: string;
  readonly timeoutMs: number;
}): Promise<OracleToolOutcome[]> {
  const client = await SocketMcpClient.connect(input.socketPath, input.timeoutMs);
  try {
    const results: OracleToolOutcome[] = [];
    for (const tool of input.mission.oracle.exerciseTools) {
      const session = `oracle-${input.mission.id}-r${String(input.runIndex)}-${tool}`;
      let opened = false;
      try {
        const openResult = await client.open_session({ session, mode: "incognito" });
        const failure = callFailure(openResult);
        if (failure !== undefined) {
          results.push({ tool, outcome: "error", detail: `open_session failed: ${failure}` });
          continue;
        }
        opened = true;
        const ctx = await buildContext(client, session, input.baseUrl, input.workspace);
        const report = await runExercise(manifestRow(tool), ctx, input.timeoutMs);
        results.push({
          tool,
          outcome: report.outcome,
          ...(report.detail !== undefined ? { detail: report.detail } : {}),
        });
      } catch (err) {
        results.push({
          tool,
          outcome: "error",
          detail: err instanceof Error ? err.message : String(err),
        });
      } finally {
        if (opened) {
          await client.close_session({ session }).catch(() => undefined);
        }
      }
    }
    return results;
  } finally {
    await client.close();
  }
}
