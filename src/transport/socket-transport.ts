// Shared MCP-over-Unix-socket transport. Reuses the MCP SDK's existing
// newline-delimited JSON framing (`ReadBuffer` + `serializeMessage` /
// `deserializeMessage`) so the wire format on a socket is byte-identical to
// the stdio path. The class implements the MCP `Transport` interface and is
// usable on BOTH ends:
//
//   - server side: `new SocketTransport(socket).start()` after `net.Server`
//     accepts a connection, then `mcpServer.connect(socketTransport)`.
//
//   - client side: `new SocketTransport(socket).start()` after `net.connect`
//     resolves, then `mcpClient.connect(socketTransport)`.
//
// Why not extend the existing stdio transport? Its constructor is bound to
// `process.stdin` / `process.stdout` and would attach a real `data` handler
// to stdin, which is exactly the side-effect we want to avoid in a server
// embedding the SDK. A small dedicated transport keeps the surface tight.
//
// Why this lives in src/transport/ (a neutral module) rather than src/sdk/:
// it is a shared wire primitive used by BOTH the server (src/cli/serve.ts)
// and the SDK client (src/sdk/transport-socket.ts). Homing it under src/sdk/
// forced the CLI to reach into the SDK package surface — an ownership
// inversion. A neutral transport module is the seam both ends import.

import type { Duplex } from "node:stream";
import { ReadBuffer, serializeMessage } from "@modelcontextprotocol/sdk/shared/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";

/** Longest incoming line, in bytes, the transport buffers before it closes the
 *  connection: 32 MiB. The framing is newline-delimited, so a peer that never
 *  sends a newline would otherwise grow the read buffer without limit. */
export const MAX_SOCKET_MESSAGE_BYTES = 32 * 1024 * 1024;

/** Room in the read buffer past the longest line, for the newline that ends it.
 *  Incoming data is appended one line at a time, so the buffer never holds more
 *  than one line and its newline. The read buffer's own cap is set from the line
 *  limit plus this, because its default is lower than the line limit. */
const READ_BUFFER_SLACK_BYTES = 1;

const NEWLINE = 0x0a;

export class SocketTransport implements Transport {
  private static readonly _ignoreError = (): void => undefined;

  private readonly _socket: Duplex;
  private readonly _readBuffer: ReadBuffer;
  private readonly _maxMessageBytes: number;
  /** Copied slices of the current unfinished line, joined once when `\n` arrives so
   *  trickled reads stay O(N) instead of triggering repeated O(N^2) Buffer.concat copies. */
  private _partialChunks: Buffer[] = [];
  /** Bytes buffered since the last newline: the length of the line in progress. */
  private _pendingBytes = 0;
  private _started = false;
  private _closed = false;
  private _closePromise?: Promise<void>;

  public onclose?: () => void;
  public onerror?: (error: Error) => void;
  public onmessage?: (message: JSONRPCMessage) => void;

  constructor(socket: Duplex, opts: { maxMessageBytes?: number } = {}) {
    const maxMessageBytes = opts.maxMessageBytes ?? MAX_SOCKET_MESSAGE_BYTES;
    if (
      !Number.isSafeInteger(maxMessageBytes) ||
      maxMessageBytes <= 0 ||
      !Number.isSafeInteger(maxMessageBytes + READ_BUFFER_SLACK_BYTES)
    ) {
      throw new RangeError(
        `SocketTransport: maxMessageBytes must be a positive integer (got ${String(maxMessageBytes)})`,
      );
    }
    this._socket = socket;
    this._maxMessageBytes = maxMessageBytes;
    this._readBuffer = new ReadBuffer({
      maxBufferSize: this._maxMessageBytes + READ_BUFFER_SLACK_BYTES,
    });
  }

  public start(): Promise<void> {
    if (this._closed) {
      return Promise.reject(new Error("SocketTransport already closed"));
    }
    if (this._started) {
      return Promise.reject(new Error("SocketTransport already started"));
    }
    this._started = true;
    this._socket.on("data", this._onData);
    this._socket.on("error", this._onError);
    this._socket.on("close", this._onClose);
    return Promise.resolve();
  }

  public async send(message: JSONRPCMessage): Promise<void> {
    if (this._closed || this._socket.destroyed || this._socket.writableEnded) {
      throw new Error("SocketTransport: send after close");
    }
    return new Promise<void>((resolve, reject) => {
      const line = serializeMessage(message);
      this._socket.write(line, (err) => (err ? reject(err) : resolve()));
    });
  }

  public close(): Promise<void> {
    if (this._closePromise) return this._closePromise;
    if (this._closed) return Promise.resolve();
    this._closed = true;
    this._closePromise = this._performClose();
    return this._closePromise;
  }

  private async _performClose(): Promise<void> {
    this._socket.removeListener("data", this._onData);
    // The peer can still reset the connection while the queued output flushes. With no
    // listener that error would be an uncaught exception for the whole process.
    this._suppressSocketErrors();
    this._socket.removeListener("error", this._onError);
    this._socket.removeListener("close", this._onClose);
    this._resetReadState();
    await new Promise<void>((resolve) => {
      if (this._socket.destroyed) return resolve();
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        this._socket.removeListener("close", done);
        this._socket.removeListener("error", done);
        resolve();
      };
      this._socket.once("close", done);
      this._socket.once("error", done);
      try {
        this._socket.end(done);
      } catch {
        done();
      }
    });
    this.onclose?.();
  }

  private _suppressSocketErrors(): void {
    this._socket.removeListener("error", SocketTransport._ignoreError);
    this._socket.on("error", SocketTransport._ignoreError);
  }

  private _resetReadState(): void {
    this._readBuffer.clear();
    this._partialChunks = [];
    this._pendingBytes = 0;
  }

  private _onData = (chunk: Buffer | string): void => {
    if (this._closed) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (this._overLimit(buf)) {
      this._closeWithError(
        `SocketTransport: an incoming message is over the ${this._maxMessageBytes}-byte limit; closing the connection`,
      );
      return;
    }
    // This runs inside the socket's `data` event, where a throw would be an uncaught
    // exception for the whole process. Anything that goes wrong closes this connection.
    try {
      this._appendByLine(buf);
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      this._closeWithError(`SocketTransport: could not read an incoming message (${why})`);
    }
  };

  /** Append `chunk` one line at a time and deliver each finished line, so the read
   *  buffer holds one line at most whatever the size of the chunk. Partial lines stay
   *  in `_partialChunks` until `\n` arrives so trickled reads stay O(N). */
  private _appendByLine(chunk: Buffer): void {
    let start = 0;
    // cap: one pass per newline in `chunk`; `start` moves past each one.
    while (start < chunk.length && !this._closed) {
      const newline = chunk.indexOf(NEWLINE, start);
      const end = newline === -1 ? chunk.length : newline + 1;
      const slice = chunk.subarray(start, end);
      if (newline === -1) {
        // Copy small trickled slices so they cannot pin oversized slab ArrayBuffers.
        this._partialChunks.push(Buffer.from(slice));
      } else {
        let completeLine: Buffer;
        if (this._partialChunks.length === 0) {
          completeLine = slice;
        } else {
          this._partialChunks.push(slice);
          completeLine = Buffer.concat(this._partialChunks);
          this._partialChunks = [];
        }
        this._readBuffer.append(completeLine);
        this._deliverLine();
      }
      start = end;
    }
  }

  /** Track the line in progress across chunks. True when any line, finished or
   *  not, runs past the limit. */
  private _overLimit(chunk: Buffer): boolean {
    let pending = this._pendingBytes;
    let start = 0;
    // cap: one pass per newline in `chunk`; `start` moves past each, so it ends at the last one.
    for (;;) {
      const newline = chunk.indexOf(NEWLINE, start);
      if (newline === -1) {
        pending += chunk.length - start;
        break;
      }
      if (pending + (newline - start) > this._maxMessageBytes) return true;
      pending = 0;
      start = newline + 1;
    }
    if (pending > this._maxMessageBytes) return true;
    this._pendingBytes = pending;
    return false;
  }

  /** Destroy the connection and report why. Nothing more is read from it. */
  private _closeWithError(message: string): void {
    if (this._closed) return;
    this._closed = true;
    this._socket.removeListener("data", this._onData);
    this._suppressSocketErrors();
    this._socket.removeListener("error", this._onError);
    this._socket.removeListener("close", this._onClose);
    this._resetReadState();
    this._socket.destroy();
    try {
      this.onerror?.(new Error(message));
    } catch {
      // A listener that throws must not turn a closed connection into an uncaught exception.
    }
    try {
      this.onclose?.();
    } catch {
      // Same: a throwing close listener must not escape the data event.
    }
  }

  private _onError = (err: Error): void => {
    if (this._closed) return;
    try {
      this.onerror?.(err);
    } catch {
      // A throwing error listener must not escape the socket event as an uncaught exception.
    }
  };

  private _onClose = (): void => {
    if (this._closed) return;
    this._closed = true;
    this._socket.removeListener("data", this._onData);
    this._socket.removeListener("error", this._onError);
    this._socket.removeListener("close", this._onClose);
    this._resetReadState();
    try {
      this.onclose?.();
    } catch {
      // A throwing close listener must not escape the socket event as an uncaught exception.
    }
  };

  /** Deliver the line the read buffer just finished. A line that is not a valid
   *  message is reported and dropped: the buffer has already moved past it, so the
   *  lines after it in the same chunk still arrive. */
  private _deliverLine(): void {
    let msg: JSONRPCMessage | null;
    try {
      msg = this._readBuffer.readMessage();
    } catch (err) {
      try {
        this.onerror?.(err instanceof Error ? err : new Error(String(err)));
      } catch {
        // Keep reading subsequent lines if error listener throws.
      }
      return;
    } finally {
      // Release ReadBuffer's empty subarray view immediately so a completed large
      // message cannot pin its backing ArrayBuffer on an idle connection.
      this._readBuffer.clear();
    }
    if (!msg) return;
    try {
      this.onmessage?.(msg);
    } catch (err) {
      try {
        this.onerror?.(err instanceof Error ? err : new Error(String(err)));
      } catch {
        // Keep reading subsequent lines if error listener throws.
      }
    }
  }
}
