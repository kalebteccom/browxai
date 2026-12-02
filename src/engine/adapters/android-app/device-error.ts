// Shared named device error leaf for the `android-app` adapter.
// Kept in a dependency-free leaf so `device.ts`, `pinch-runner.ts`,
// `pinch-phone.ts`, and `phone-io.ts` share one class without circular imports.

/** A named device failure. `code` is the greppable reason a handler renders; the
 *  message carries the operator-facing fix. */
export class NativeDeviceError extends Error {
  readonly code: string;
  constructor(code: string, detail: string) {
    super(`${code}: ${detail}`);
    this.name = "NativeDeviceError";
    this.code = code;
  }
}
