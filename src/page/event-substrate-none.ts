// NoopEventSubstrate (RFC 0009 P4) - EventSubstrate for engines whose event
// capture lives on a dedicated lazy stream (native mobile engines use the lazy
// `NativeLogTail` + `NativeReplayRecorder` so no child log process spawns until
// `console_read` or `start_recording`, and desktop-app engines have no browser
// console/navigation event stream). Emits nothing and returns a no-op
// unsubscribe so session wiring and replay stay uniform without duplicating
// native device logs.

import type {
  EventSubscribeOptions,
  EventSubstrate,
  TargetEvent,
} from "./event-substrate-types.js";

export class NoopEventSubstrate implements EventSubstrate {
  constructor(readonly engine: string) {}

  subscribe(_handler: (e: TargetEvent) => void, _opts?: EventSubscribeOptions): () => void {
    return () => undefined;
  }
}
