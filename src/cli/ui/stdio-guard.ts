// stdout is the MCP wire when browxai runs as a stdio server. One stray banner or
// step line on it corrupts the client's session. The server path closes this
// latch before it starts, and from then on every write the output layer makes is
// dropped, whichever renderer made it and whenever it was created. There is no
// way to reopen the latch in a running process.

let locked = false;

/** Called by the stdio server path before anything else can write. */
export function lockStdoutForMcp(): void {
  locked = true;
}

/** Whether the process is a stdio MCP server, so the output layer stays silent. */
export function stdoutLockedForMcp(): boolean {
  return locked;
}

/** Tests only: a fresh process state between cases. */
export function resetStdoutLockForTests(): void {
  locked = false;
}
