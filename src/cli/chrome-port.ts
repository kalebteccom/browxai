// Whether something already listens on the debugging port `chrome start` is
// about to use. Chrome launches anyway when it cannot bind the port. Chrome
// cannot serve the debugging protocol on a port that is taken.

import { connect } from "node:net";

const PROBE_TIMEOUT_MS = 1_000;

function accepts(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const done = (answered: boolean): void => {
      socket.destroy();
      resolve(answered);
    };
    socket.setTimeout(PROBE_TIMEOUT_MS, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

/** True when a connection to `port` is accepted on either loopback address. */
export async function portInUse(port: number): Promise<boolean> {
  const answers = await Promise.all(["127.0.0.1", "::1"].map((host) => accepts(host, port)));
  return answers.includes(true);
}
