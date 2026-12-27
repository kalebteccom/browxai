// The event-subscription capability seam (RFC 0009 P4) - barrel.
// The port lives in `event-substrate-types.ts` (zero vendor imports, so
// `ports-name-no-vendor-type` holds), and the implementations live in sibling
// adapter modules:
//   - PlaywrightEventSubstrate -> `event-substrate-playwright.ts`
//   - SafariEventSubstrate     -> `event-substrate-safari.ts`
//   - NoopEventSubstrate       -> `event-substrate-none.ts`

export {
  PlaywrightEventSubstrate,
  type PlaywrightEventScope,
} from "./event-substrate-playwright.js";
export { SafariEventSubstrate } from "./event-substrate-safari.js";
export { NoopEventSubstrate } from "./event-substrate-none.js";
export type {
  EventSubscribeOptions,
  EventSubstrate,
  TargetEvent,
  TargetEventKind,
} from "./event-substrate-types.js";
