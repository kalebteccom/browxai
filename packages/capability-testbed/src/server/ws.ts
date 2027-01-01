// Minimal RFC 6455 WebSocket server — text frames only, zero dependencies.
// Enough to exercise browxai's ws_read / ws_send / ws_intercept tools against a
// real socket. Handles the upgrade handshake, masked client text frames, server
// text frames, ping/pong, and close. Not a general-purpose WS library.

import { createHash } from "node:crypto";
import type { Duplex } from "node:stream";
import type { IncomingMessage } from "node:http";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_PAYLOAD_BYTES = 1024 * 1024;
const MAX_BUFFER_BYTES = 2 * 1024 * 1024;
const MAX_FRAGMENTS = 1024;

export interface MinimalSocket {
  /** Send a UTF-8 text frame to the client. */
  send(text: string): void;
  /** Register a text-message handler. */
  onMessage(fn: (text: string) => void): void;
  /** Register a close handler. */
  onClose(fn: () => void): void;
  /** Close the connection (defaults to 1000 normal). */
  close(code?: number): void;
}

function rejectUpgrade(socket: Duplex, status: number, reason: string): undefined {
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
  return undefined;
}

function isAllowedOrigin(origin: string | string[] | undefined): boolean {
  if (origin === undefined) return true;
  if (typeof origin !== "string") return false;
  let originUrl: URL;
  try {
    originUrl = new URL(origin);
  } catch {
    return false;
  }
  if (originUrl.protocol !== "http:" && originUrl.protocol !== "https:") {
    return false;
  }
  const hostname = originUrl.hostname.toLowerCase();
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "[::1]" ||
    hostname === "::1"
  );
}

/** Complete the WebSocket upgrade handshake and return a MinimalSocket, or
 *  undefined if the request is not a valid WS upgrade. */
export function acceptUpgrade(req: IncomingMessage, socket: Duplex): MinimalSocket | undefined {
  const upgrade = req.headers.upgrade;
  if (typeof upgrade !== "string" || upgrade.toLowerCase() !== "websocket") {
    return rejectUpgrade(socket, 400, "Bad Request");
  }
  const version = req.headers["sec-websocket-version"];
  if (version !== "13") {
    return rejectUpgrade(socket, 400, "Bad Request");
  }
  const key = req.headers["sec-websocket-key"];
  if (typeof key !== "string" || key.trim().length === 0) {
    return rejectUpgrade(socket, 400, "Bad Request");
  }
  if (!isAllowedOrigin(req.headers.origin)) {
    return rejectUpgrade(socket, 403, "Forbidden");
  }
  // RFC 6455 §1.3 / §4.2.2 mandates SHA-1 for Sec-WebSocket-Accept.
  const accept = createHash("sha1")
    .update(key + GUID)
    .digest("base64");
  if (!socket.writable || socket.destroyed) {
    if (!socket.destroyed) socket.destroy();
    return undefined;
  }
  try {
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
  } catch {
    if (!socket.destroyed) socket.destroy();
    return undefined;
  }

  let messageHandlers: Array<(text: string) => void> = [];
  let closeHandlers: Array<() => void> = [];
  let closed = false;
  let buffer: Buffer = Buffer.alloc(0);
  let fragOpcode: number | null = null;
  let fragChunks: Buffer[] = [];
  let fragBytes = 0;
  let fragFrames = 0;

  function encodeFrame(opcode: number, payload: Buffer): Buffer {
    const len = payload.length;
    let header: Buffer;
    if (len < 126) {
      header = Buffer.from([0x80 | opcode, len]);
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    return Buffer.concat([header, payload]);
  }

  function safeWrite(frame: Buffer): void {
    if (closed || !socket.writable || socket.destroyed) return;
    try {
      socket.write(frame);
    } catch {
      emitClose();
    }
  }

  function emitClose(): void {
    if (closed) return;
    closed = true;
    const handlers = closeHandlers;
    closeHandlers = [];
    messageHandlers = [];
    buffer = Buffer.alloc(0);
    fragOpcode = null;
    fragChunks = [];
    fragBytes = 0;
    fragFrames = 0;
    for (const fn of handlers) {
      try {
        fn();
      } catch {
        // isolate close handler failures
      }
    }
  }

  function dispatchMessage(text: string): void {
    const handlers = messageHandlers.slice();
    for (const fn of handlers) {
      try {
        fn(text);
      } catch {
        // isolate message handler failures
      }
    }
  }

  const api: MinimalSocket = {
    send(text: string): void {
      safeWrite(encodeFrame(0x1, Buffer.from(text, "utf8")));
    },
    onMessage(fn): void {
      if (closed) return;
      messageHandlers.push(fn);
    },
    onClose(fn): void {
      if (closed) return;
      closeHandlers.push(fn);
    },
    close(code = 1000): void {
      if (closed) return;
      const validCode =
        Number.isInteger(code) &&
        code >= 1000 &&
        code <= 4999 &&
        code !== 1005 &&
        code !== 1006 &&
        code !== 1015
          ? code
          : 1000;
      const payload = Buffer.alloc(2);
      payload.writeUInt16BE(validCode, 0);
      if (socket.writable && !socket.destroyed) {
        try {
          socket.write(encodeFrame(0x8, payload));
        } catch {
          // socket may already be torn down
        }
      }
      try {
        if (!socket.destroyed) socket.end();
      } catch {
        // socket may already be torn down
      }
      emitClose();
    },
  };

  socket.on("data", (chunk: Buffer) => {
    if (closed) return;
    if (buffer.length + chunk.length > MAX_BUFFER_BYTES) {
      api.close(1009);
      return;
    }
    buffer = buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([buffer, chunk]);
    // Parse as many complete frames as the buffer holds.
    for (;;) {
      if (closed) return;
      if (buffer.length < 2) return;
      const first = buffer[0]!;
      const second = buffer[1]!;
      const fin = (first & 0x80) !== 0;
      const rsv = first & 0x70;
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      // Reject reserved bits (no extensions negotiated) and unmasked client frames (RFC 6455 §5.1).
      if (rsv !== 0 || !masked) {
        api.close(1002);
        return;
      }
      let len = second & 0x7f;
      const isControl = opcode >= 0x8;
      if (isControl && (!fin || len > 125 || opcode > 0xa)) {
        api.close(1002);
        return;
      }
      if (!isControl && opcode !== 0x0 && opcode !== 0x1 && opcode !== 0x2) {
        api.close(1002);
        return;
      }
      let offset = 2;
      if (len === 126) {
        if (buffer.length < offset + 2) return;
        len = buffer.readUInt16BE(offset);
        offset += 2;
      } else if (len === 127) {
        if (buffer.length < offset + 8) return;
        const bigLen = buffer.readBigUInt64BE(offset);
        // RFC 6455 §5.2: MSB of 64-bit payload length MUST be 0.
        if ((bigLen & 0x8000000000000000n) !== 0n) {
          api.close(1002);
          return;
        }
        if (bigLen > BigInt(MAX_PAYLOAD_BYTES)) {
          api.close(1009);
          return;
        }
        len = Number(bigLen);
        offset += 8;
      }
      if (len > MAX_PAYLOAD_BYTES) {
        api.close(1009);
        return;
      }
      if (buffer.length < offset + 4) return;
      const maskKey = buffer.subarray(offset, offset + 4);
      offset += 4;
      if (buffer.length < offset + len) return; // wait for the rest
      const payload = buffer.subarray(offset, offset + len);
      const decoded = Buffer.alloc(len);
      for (let i = 0; i < len; i++) {
        decoded[i] = payload[i]! ^ maskKey[i % 4]!;
      }
      const nextOffset = offset + len;
      buffer = nextOffset >= buffer.length ? Buffer.alloc(0) : buffer.subarray(nextOffset);

      if (opcode === 0x8) {
        api.close(decoded.length === 1 ? 1002 : 1000);
        return;
      } else if (opcode === 0x9) {
        safeWrite(encodeFrame(0xa, decoded)); // pong
      } else if (opcode === 0xa) {
        // pong ignored
      } else if (opcode === 0x0) {
        if (fragOpcode === null) {
          api.close(1002);
          return;
        }
        fragFrames += 1;
        if (fragFrames > MAX_FRAGMENTS || fragBytes + decoded.length > MAX_PAYLOAD_BYTES) {
          api.close(1009);
          return;
        }
        if (decoded.length > 0) {
          fragChunks.push(decoded);
          fragBytes += decoded.length;
        }
        if (fin) {
          const completedOpcode = fragOpcode;
          const combined = Buffer.concat(fragChunks);
          fragOpcode = null;
          fragChunks = [];
          fragBytes = 0;
          fragFrames = 0;
          if (completedOpcode === 0x1) {
            dispatchMessage(combined.toString("utf8"));
          }
        }
      } else if (opcode === 0x1 || opcode === 0x2) {
        if (fragOpcode !== null) {
          api.close(1002);
          return;
        }
        if (!fin) {
          fragOpcode = opcode;
          fragChunks = decoded.length > 0 ? [decoded] : [];
          fragBytes = decoded.length;
          fragFrames = 1;
        } else if (opcode === 0x1) {
          dispatchMessage(decoded.toString("utf8"));
        }
        // opcode 0x2 (binary) ignored
      }
    }
  });

  socket.on("close", emitClose);
  socket.on("error", emitClose);
  return api;
}
