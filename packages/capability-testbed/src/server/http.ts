// Zero-dependency HTTP + WebSocket server for the testbed. Serves registered
// page surfaces, their extra routes, and accepts WS upgrades on registered
// socket paths. Built on Node's `http` module only.

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { surfaces, pageFor, routeFor, allowedMethodsFor, socketFor } from "./registry.js";
import { acceptUpgrade } from "./ws.js";
import { doc, esc } from "./html.js";
import "./pages/index.js"; // side-effect: registers every surface

const DEFAULT_PORT = 5187;
const MAX_BODY_BYTES = 1024 * 1024;

class PayloadTooLargeError extends Error {
  readonly statusCode = 413;
  constructor(limit: number) {
    super(`request body exceeds ${limit} bytes`);
    this.name = "PayloadTooLargeError";
  }
}

function parsePort(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_PORT;
  const trimmed = raw.trim();
  if (trimmed === "" || !/^\d+$/.test(trimmed)) return DEFAULT_PORT;
  const n = Number(trimmed);
  if (!Number.isInteger(n) || n < 0 || n > 65535) return DEFAULT_PORT;
  return n;
}

function writeUpgradeError(socket: Duplex, status: number, reason: string): void {
  if (socket.writable && !socket.destroyed) {
    try {
      const body = `${status} ${reason}\n`;
      socket.end(
        `HTTP/1.1 ${status} ${reason}\r\n` +
          "Content-Type: text/plain; charset=utf-8\r\n" +
          `Content-Length: ${Buffer.byteLength(body)}\r\n` +
          "Connection: close\r\n\r\n" +
          body,
      );
    } catch {
      socket.destroy();
    }
  } else if (!socket.destroyed) {
    socket.destroy();
  }
}

export interface RunningServer {
  readonly url: string;
  readonly port: number;
  close(): Promise<void>;
}

function indexHtml(): string {
  const rows = surfaces()
    .slice()
    .sort((a, b) => a.id.localeCompare(b.id))
    .map(
      (s) =>
        `<li><a href="${esc(s.path)}" data-surface-link="${esc(s.id)}">${esc(s.title)}</a> — ${esc(s.blurb)}</li>`,
    )
    .join("\n");
  return doc(
    "browxai capability testbed",
    `<p data-testid="intro">Surfaces that exercise every browxai capability.</p>
<ul data-testid="surface-list">
${rows}
</ul>`,
    { surfaceId: "index" },
  );
}

async function readBody(req: IncomingMessage): Promise<string> {
  if (req.method === "GET" || req.method === "HEAD") return "";
  const contentLength = Number(req.headers["content-length"]);
  if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
    throw new PayloadTooLargeError(MAX_BODY_BYTES);
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new PayloadTooLargeError(MAX_BODY_BYTES);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function send(
  res: ServerResponse,
  status: number,
  type: string,
  body: string,
  extraHeaders?: Record<string, string>,
): void {
  const headers: Record<string, string | number> = {
    // Permit COOP/COEP-sensitive features and let pages set their own headers.
    "cache-control": "no-store",
    ...extraHeaders,
    "content-type": type,
    "content-length": Buffer.byteLength(body),
    "x-content-type-options": "nosniff",
  };
  res.writeHead(status, headers);
  if (res.req?.method === "HEAD") {
    res.end();
  } else {
    res.end(body);
  }
}

export function startServer(port = parsePort(process.env.TESTBED_PORT)): Promise<RunningServer> {
  let boundPort = port;
  const server = createServer((req, res) => {
    void handle(req, res);
  });
  // `closeAllConnections` leaves upgraded sockets open, and `close` waits for them.
  const upgraded = new Set<Duplex>();

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      let url: URL;
      try {
        url = new URL(req.url ?? "/", `http://localhost:${boundPort}`);
      } catch {
        send(res, 400, "text/plain; charset=utf-8", "bad request");
        return;
      }
      const method = req.method ?? "GET";

      if (url.pathname === "/" || url.pathname === "/index.html") {
        if (method !== "GET" && method !== "HEAD") {
          send(res, 405, "text/plain; charset=utf-8", "method not allowed", {
            allow: "GET, HEAD",
          });
          return;
        }
        send(res, 200, "text/html; charset=utf-8", indexHtml());
        return;
      }
      if (url.pathname === "/healthz") {
        if (method !== "GET" && method !== "HEAD") {
          send(res, 405, "text/plain; charset=utf-8", "method not allowed", {
            allow: "GET, HEAD",
          });
          return;
        }
        send(res, 200, "application/json", JSON.stringify({ ok: true }));
        return;
      }

      const route = routeFor(method, url.pathname);
      if (route) {
        const body = await readBody(req);
        await route.handle({ url, method, req, res, body });
        if (!res.writableEnded) res.end();
        return;
      }

      const page = pageFor(url.pathname);
      if (page && (method === "GET" || method === "HEAD")) {
        send(res, 200, "text/html; charset=utf-8", page.html());
        return;
      }

      const allowed = allowedMethodsFor(url.pathname);
      if (allowed.length > 0) {
        send(res, 405, "text/plain; charset=utf-8", "method not allowed", {
          allow: allowed.join(", "),
        });
        return;
      }

      send(res, 404, "text/plain; charset=utf-8", `not found: ${url.pathname}`);
    } catch (err) {
      if (!res.headersSent) {
        if (err instanceof PayloadTooLargeError) {
          send(res, err.statusCode, "text/plain; charset=utf-8", err.message, {
            connection: "close",
          });
        } else {
          const message = err instanceof Error ? err.message : String(err);
          send(res, 500, "text/plain; charset=utf-8", `error: ${message}`);
        }
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  }

  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on("error", () => {});
    upgraded.add(socket);
    socket.once("close", () => upgraded.delete(socket));
    let sock: ReturnType<typeof socketFor>;
    let url: URL;
    try {
      try {
        url = new URL(req.url ?? "/", `http://localhost:${boundPort}`);
      } catch {
        writeUpgradeError(socket, 400, "Bad Request");
        return;
      }
      sock = socketFor(url.pathname);
      if (!sock) {
        writeUpgradeError(socket, 404, "Not Found");
        return;
      }
    } catch {
      writeUpgradeError(socket, 400, "Bad Request");
      return;
    }
    let ms: ReturnType<typeof acceptUpgrade>;
    try {
      if (head && head.length > 0) socket.unshift(head);
      ms = acceptUpgrade(req, socket);
    } catch {
      writeUpgradeError(socket, 400, "Bad Request");
      return;
    }
    if (!ms) return;
    try {
      sock.onConnect(ms, url);
    } catch {
      ms.close(1011);
    }
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    // Loopback only: the harness and its browsers run on this machine.
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      const addr = server.address() as AddressInfo;
      boundPort = addr.port;
      const url = `http://localhost:${boundPort}`;
      resolve({
        url,
        port: boundPort,
        close: () =>
          new Promise<void>((res) => {
            server.closeAllConnections?.();
            for (const socket of upgraded) socket.destroy();
            server.close(() => res());
          }),
      });
    });
  });
}
