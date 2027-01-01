// The stdio transport of a server whose client can disappear. A client that is killed
// sends no signal: its end of the pipes closes, and nothing in the SDK's stdio transport
// reacts to that. With a session open the server and its browser would then run for
// ever, and the next answer it wrote would fail with EPIPE.
//
// - Standard output failing means the client is gone. `onGone` runs at once.
// - Standard input ending means no more requests. Answers still owed are written first,
//   for a script that pipes its requests in and reads the answers, for at most
//   `ANSWER_GRACE_MS`. Then `onGone` runs.

import type { Readable, Writable } from "node:stream";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage, RequestId } from "@modelcontextprotocol/sdk/types.js";

/** Longest the server goes on for answers nobody may be reading. */
export const ANSWER_GRACE_MS = 30_000;

function isRequestId(id: unknown): id is RequestId {
  return typeof id === "string" || typeof id === "number";
}

export class ClientWatchedStdio implements Transport {
  private readonly inner: StdioServerTransport;
  private readonly owed = new Set<RequestId>();
  private inputEnded = false;
  private started = false;
  private closed = false;
  private gone = false;
  private grace: NodeJS.Timeout | undefined;
  private readonly onStdoutError = (): void => this.end("standard output closed");
  private readonly onStdinEnd = (): void => this.onInputEnd();

  public onclose?: () => void;
  public onerror?: (error: Error) => void;
  public onmessage?: Transport["onmessage"];

  constructor(
    private readonly onGone: (why: string) => void,
    private readonly stdin: Readable = process.stdin,
    private readonly stdout: Writable = process.stdout,
  ) {
    this.inner = new StdioServerTransport(stdin, stdout);
    this.inner.onmessage = (message) => {
      if (message !== null && typeof message === "object" && "method" in message) {
        if (message.method === "notifications/cancelled") {
          const cancelledId = (message.params as { requestId?: unknown } | undefined)?.requestId;
          if (isRequestId(cancelledId)) {
            this.owed.delete(cancelledId);
            if (this.inputEnded) this.endWhenAnswered();
          }
        } else if ("id" in message && isRequestId(message.id)) {
          this.owed.add(message.id);
        }
      }
      this.onmessage?.(message);
    };
    this.inner.onclose = () => this.onclose?.();
    this.inner.onerror = (error) => this.onerror?.(error);
  }

  async start(): Promise<void> {
    if (this.closed) throw new Error("ClientWatchedStdio already closed");
    if (this.started) {
      await this.inner.start();
      return;
    }
    this.started = true;
    this.stdout.on("error", this.onStdoutError);
    this.stdin.once("end", this.onStdinEnd);
    this.stdin.once("close", this.onStdinEnd);
    try {
      await this.inner.start();
    } catch (err) {
      this.started = false;
      this.detachListeners();
      throw err;
    }
  }

  async send(message: JSONRPCMessage): Promise<void> {
    let onSendError: ((err: Error) => void) | undefined;
    let onSendClose: (() => void) | undefined;
    try {
      if (this.closed || this.stdout.destroyed || this.stdout.writableEnded) {
        throw new Error("standard output closed");
      }
      // StdioServerTransport.send() waits on `once("drain")` with no error/close
      // rejection, so race it against stdout failure/close to avoid hanging forever.
      await new Promise<void>((resolve, reject) => {
        onSendError = (err: Error) => reject(err);
        onSendClose = () => reject(new Error("standard output closed"));
        this.stdout.once("error", onSendError);
        this.stdout.once("close", onSendClose);
        Promise.resolve(this.inner.send(message)).then(resolve, reject);
      });
    } finally {
      if (onSendError) this.stdout.off("error", onSendError);
      if (onSendClose) this.stdout.off("close", onSendClose);
      if (
        message !== null &&
        typeof message === "object" &&
        !("method" in message) &&
        "id" in message &&
        isRequestId(message.id)
      ) {
        this.owed.delete(message.id);
        if (this.inputEnded) this.endWhenAnswered();
      }
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.gone = true;
    clearTimeout(this.grace);
    this.grace = undefined;
    this.owed.clear();
    this.detachListeners();
    await this.inner.close();
  }

  private detachListeners(): void {
    this.stdout.off("error", this.onStdoutError);
    this.stdin.off("end", this.onStdinEnd);
    this.stdin.off("close", this.onStdinEnd);
  }

  private onInputEnd(): void {
    if (this.inputEnded || this.gone) return;
    this.inputEnded = true;
    this.grace = setTimeout(() => this.end("standard input closed"), ANSWER_GRACE_MS);
    this.grace.unref();
    this.endWhenAnswered();
  }

  private endWhenAnswered(): void {
    if (this.gone || this.owed.size > 0) return;
    if (this.stdout.destroyed || this.stdout.writableEnded) {
      this.end("standard output closed");
      return;
    }
    try {
      // An empty write calls back once everything before it has been handed over.
      this.stdout.write("", () => this.end("standard input closed"));
    } catch {
      this.end("standard output closed");
    }
  }

  private end(why: string): void {
    if (this.gone) return;
    this.gone = true;
    clearTimeout(this.grace);
    this.grace = undefined;
    this.onGone(why);
  }
}
