import { createConnection, type Socket } from "node:net";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  if (i < 0) return undefined;
  const value = args[i + 1];
  return value && !value.startsWith("--") ? value : undefined;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => {
    setTimeout(resolveDelay, ms);
  });
}

async function connectWithRetry(socketPath: string, timeoutMs: number): Promise<Socket> {
  const started = Date.now();
  let lastError: Error | null = null;
  while (Date.now() - started < timeoutMs) {
    try {
      return await new Promise<Socket>((resolveConnect, reject) => {
        const socket = createConnection(socketPath);
        socket.once("connect", () => resolveConnect(socket));
        socket.once("error", reject);
      });
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      await delay(100);
    }
  }
  throw new Error(
    `browxai socket proxy could not connect to ${socketPath}: ${lastError?.message ?? "timeout"}`,
  );
}

export async function runBrowxaiSocketProxy(
  argv: readonly string[] = process.argv.slice(2),
): Promise<number> {
  const socketPath = valueAfter(argv, "--socket");
  if (!socketPath) {
    process.stderr.write("usage: browxai-socket-proxy --socket <path>\n");
    return 2;
  }
  const socket = await connectWithRetry(socketPath, 30_000);
  let socketFailed = false;
  process.stdin.on("error", (err) => {
    process.stderr.write(`browxai socket proxy stdin error: ${err.message}\n`);
    socket.destroy();
  });
  process.stdout.on("error", (err) => {
    process.stderr.write(`browxai socket proxy stdout error: ${err.message}\n`);
    socket.destroy();
  });
  process.stdin.pipe(socket);
  socket.pipe(process.stdout);
  socket.on("error", (err) => {
    socketFailed = true;
    process.stderr.write(`browxai socket proxy error: ${err.message}\n`);
  });
  return await new Promise<number>((resolveExit) => {
    socket.on("close", () => resolveExit(socketFailed ? 1 : 0));
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runBrowxaiSocketProxy().then(
    (code) => process.exit(code),
    (err: unknown) => {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    },
  );
}
