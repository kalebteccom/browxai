import { EXERCISES } from "./exercises/index.js";
import type {
  BrowxaiResult,
  Client,
  Exercise,
  ExerciseCtx,
  ExerciseResult,
  ManifestRow,
  ToolReport,
} from "./types.js";

const logsByContext = new WeakMap<ExerciseCtx, string[]>();
const stopByContext = new WeakMap<ExerciseCtx, () => void>();

/** How long a timed-out exercise gets to close what it opened. */
const SETTLE_TIMEOUT_MS = 5_000;

/** Calls an exercise may still make after its timeout: they tear down and never
 *  start a session, which any other call on a closed session id would do. */
const CLEANUP_TOOLS: ReadonlySet<string> = new Set([
  "close_session",
  "close_sessions",
  "reset_config",
]);

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function errorEvidence(err: unknown): Record<string, unknown> {
  if (err instanceof Error) {
    return {
      name: err.name,
      message: err.message,
      stack: err.stack,
    };
  }
  return { thrown: err };
}

async function resultWithTimeout(
  exercise: Promise<ExerciseResult>,
  timeoutMs: number,
): Promise<ExerciseResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      exercise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`exercise timed out after ${timeoutMs}ms`)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

function joinedUrl(baseUrl: string, path: string): string {
  return `${baseUrl}${path.startsWith("/") ? path : `/${path}`}`;
}

/** Why a tool result is a failure, or undefined when its body says `ok:true`. A
 *  tool answers a failed launch or navigation with `ok:false` and no `isError`. */
export function callFailure(result: BrowxaiResult): string | undefined {
  let body = result.data;
  if (body === undefined && Array.isArray(result.content)) {
    const text = (result.content as Array<{ text?: unknown } | undefined>)[0]?.text;
    try {
      body = typeof text === "string" ? (JSON.parse(text) as unknown) : undefined;
    } catch {
      body = text;
    }
  }
  const record = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  if (result.isError !== true && record.ok === true) return undefined;
  return typeof record.error === "string" ? record.error : JSON.stringify(body ?? result.content);
}

/** `client`, until `stopped()`: after that only the cleanup tools go through. */
function guardedClient(client: Client, stopped: () => boolean): Client {
  const callTool: Client["callTool"] = (name, args) =>
    stopped() && !CLEANUP_TOOLS.has(name)
      ? Promise.reject(new Error(`exercise already timed out, ${name} was not sent`))
      : client.callTool(name, args);
  return {
    callTool,
    open_session: (args) => callTool("open_session", args),
    close_session: (args) => callTool("close_session", args),
    close_sessions: (args) => callTool("close_sessions", args),
    list_sessions: (args) => callTool("list_sessions", args),
    close: () => client.close(),
  };
}

export async function buildContext(
  sharedClient: Client,
  session: string,
  baseUrl: string,
  workspace: string,
): Promise<ExerciseCtx> {
  const log: string[] = [];
  let stopped = false;
  const client = guardedClient(sharedClient, () => stopped);
  const ctx: ExerciseCtx = {
    client,
    session,
    baseUrl,
    workspace,
    async goto(path: string): Promise<BrowxaiResult> {
      const result = await client.callTool("navigate", { session, url: joinedUrl(baseUrl, path) });
      try {
        await client.callTool("snapshot", { session });
      } catch {
        await delay(250);
      }
      return result;
    },
    async call(tool: string, args: Record<string, unknown> = {}): Promise<BrowxaiResult> {
      return client.callTool(tool, { ...args, session });
    },
    log(msg: string): void {
      log.push(msg);
    },
  };
  logsByContext.set(ctx, log);
  stopByContext.set(ctx, () => {
    stopped = true;
  });
  return ctx;
}

export async function runExercise(
  row: ManifestRow,
  ctx: ExerciseCtx,
  timeoutMs: number,
  exercise: Exercise | undefined = EXERCISES[row.tool],
): Promise<ToolReport> {
  const started = Date.now();
  const log = logsByContext.get(ctx) ?? [];

  if (!exercise) {
    return {
      tool: row.tool,
      capability: row.capability,
      outcome: "pending",
      detail: "No exercise registered for this tool",
      durationMs: Date.now() - started,
      log: [...log],
    };
  }

  const running = Promise.resolve().then(() => exercise(ctx));
  try {
    const result = await resultWithTimeout(running, timeoutMs);
    return {
      tool: row.tool,
      capability: row.capability,
      outcome: result.outcome,
      detail: result.detail,
      evidence: result.evidence,
      durationMs: Date.now() - started,
      log: [...log],
    };
  } catch (err) {
    // The next exercise starts only after this one has closed what it opened.
    stopByContext.get(ctx)?.();
    await resultWithTimeout(running, SETTLE_TIMEOUT_MS).catch(() => undefined);
    return {
      tool: row.tool,
      capability: row.capability,
      outcome: "error",
      detail: err instanceof Error ? err.message : "Exercise threw a non-Error value",
      evidence: errorEvidence(err),
      durationMs: Date.now() - started,
      log: [...log],
    };
  }
}
