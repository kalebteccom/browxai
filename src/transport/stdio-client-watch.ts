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

export class ClientWatchedStdio implements Transport {
  private readonly inner: StdioServerTransport;
  private readonly owed = new Set<RequestId>();
  private inputEnded = false;
  private gone = false;
  private grace: NodeJS.Timeout | undefined;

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
      if ("method" in message && "id" in message) this.owed.add(message.id);
      this.onmessage?.(message);
    };
    this.inner.onclose = () => this.onclose?.();
    this.inner.onerror = (error) => this.onerror?.(error);
  }

  async start(): Promise<void> {
    this.stdout.on("error", () => this.end("standard output closed"));
    this.stdin.once("end", () => this.onInputEnd());
    this.stdin.once("close", () => this.onInputEnd());
    await this.inner.start();
  }

  async send(message: JSONRPCMessage): Promise<void> {
    await this.inner.send(message);
    if ("method" in message || !("id" in message) || message.id === undefined) return;
    this.owed.delete(message.id);
    if (this.inputEnded) this.endWhenAnswered();
  }

  async close(): Promise<void> {
    clearTimeout(this.grace);
    await this.inner.close();
  }

  private onInputEnd(): void {
    if (this.inputEnded) return;
    this.inputEnded = true;
    this.grace = setTimeout(() => this.end("standard input closed"), ANSWER_GRACE_MS);
    this.grace.unref();
    this.endWhenAnswered();
  }

  private endWhenAnswered(): void {
    if (this.owed.size > 0) return;
    // An empty write calls back once everything before it has been handed over.
    this.stdout.write("", () => this.end("standard input closed"));
  }

  private end(why: string): void {
    if (this.gone) return;
    this.gone = true;
    clearTimeout(this.grace);
    this.onGone(why);
  }
}
