// Transport opener for the operator channel: dials a POSIX Unix socket via
// `net.createConnection` or routes a Windows named pipe strictly through the
// hardened native pipe verifier (`SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION`
// + `GetNamedPipeServerProcessId` SID check) before any handshake byte is sent.

import { createConnection } from "node:net";
import type { Duplex } from "node:stream";
import { isPipePath } from "../util/windows-pipe.js";
import {
  connectVerifiedWindowsPipe,
  type WindowsPipeClientOptions,
} from "../util/windows-pipe-client.js";

export interface DialedOperatorStream {
  readonly stream: Duplex;
  readonly alreadyConnected: boolean;
}

/** Open the operator channel transport; Windows named pipes always require server SID verification. */
export async function dialOperatorTransport(
  path: string,
  windowsPipeOpts?: WindowsPipeClientOptions,
): Promise<DialedOperatorStream> {
  if (isPipePath(path)) {
    const stream = await connectVerifiedWindowsPipe(path, windowsPipeOpts);
    return { stream, alreadyConnected: true };
  }
  return { stream: createConnection(path), alreadyConnected: false };
}

export interface DialHandlers {
  readonly isClosed: () => boolean;
  readonly onConnected: (sock: Duplex, alreadyConnected: boolean) => void;
  readonly onDialFailed: () => void;
}

/** Dial and hand the verified stream to `onConnected`, destroying it if closed mid-flight. */
export function openOperatorTransport(
  path: string,
  windowsPipeOpts: WindowsPipeClientOptions | undefined,
  handlers: DialHandlers,
): void {
  void dialOperatorTransport(path, windowsPipeOpts).then(
    ({ stream, alreadyConnected }) => {
      if (handlers.isClosed()) {
        stream.on("error", () => undefined);
        stream.destroy();
        return;
      }
      handlers.onConnected(stream, alreadyConnected);
    },
    () => {
      if (!handlers.isClosed()) handlers.onDialFailed();
    },
  );
}

export interface BindOperatorStreamCallbacks {
  readonly onReadyToHello: () => void;
  readonly onData: (chunk: string) => void;
  readonly onError: (err: NodeJS.ErrnoException) => void;
  readonly onClose: () => void;
}

/** Configure encoding and lifecycle listeners on a dialed operator stream. */
export function bindOperatorStream(
  sock: Duplex,
  alreadyConnected: boolean,
  cb: BindOperatorStreamCallbacks,
): void {
  sock.setEncoding("utf8");
  if (alreadyConnected) cb.onReadyToHello();
  else sock.once("connect", cb.onReadyToHello);
  sock.on("data", cb.onData);
  sock.on("error", cb.onError);
  sock.on("close", cb.onClose);
}
