// Server-side attach/binding adapter for Web Bluetooth / WebUSB / WebHID
// device emulation (realm 3 of 3 — see `device-emu.ts` for the module
// overview). This is the Playwright/CDP wiring half: it installs the
// `__browx_device_check` exposeBinding (page-side `requestDevice` calls route
// here, consult the catalog on `DeviceEmulationState`, get recorded, and
// return a `{decision, devices}` envelope) and injects the browser-realm page
// script (`device-emu-page-script.ts`) on every new document. The Node-side
// policy state lives in `device-emu-state.ts`. Both are leaf modules this
// file imports directly — never via the `device-emu.ts` barrel — so no cycle.

import type { BrowserContext, Page } from "playwright-core";
import { boundPageCall } from "../util/deadline.js";
import { capMasked, PLAIN_CUT, textCutFor, type TextCut } from "../util/frame-cap.js";
import { log } from "../util/logging.js";
import type { SecretRegistry } from "../util/secrets.js";
import { bindingGuard } from "./binding-guard.js";
import { contextBindingBudget } from "./context-binding-budget.js";
import { installSharedBinding, type BindingOwner } from "./shared-binding.js";
import {
  SUPPORTED_DEVICE_APIS,
  type DeviceApi,
  type DeviceEmulationState,
  type DeviceRequestRecord,
} from "./device-emu-state.js";
import { DEVICE_EMU_PAGE_SCRIPT } from "./device-emu-page-script.js";

/** The most characters of serialised filters a request record keeps. */
const FILTERS_MAX_CHARS = 4096;

/** The filters a `requestDevice` call passed, for the request record.
 *  Filters are usually a few hundred characters (a couple of service UUIDs).
 *  Filters longer than `FILTERS_MAX_CHARS` once serialised are masked, then
 *  cut, and kept only when the cut text still parses with a `"…"` tail; a
 *  registered value that crosses the cut is masked before it, so no head of
 *  it is kept. */
export function safeFilters(raw: unknown, cut: TextCut = PLAIN_CUT): unknown {
  try {
    const s = JSON.stringify(raw);
    if (s.length <= FILTERS_MAX_CHARS) return raw;
    const { payload, truncated } = capMasked(s, FILTERS_MAX_CHARS, cut.mask, cut.slack);
    return JSON.parse(truncated ? payload + '"…"}' : payload); // best-effort
  } catch {
    return undefined;
  }
}

/** Server-side wire-up. Installs:
 *   - `__browx_device_check` exposeBinding: page-side `requestDevice` calls
 *     route here; we read the catalog for the requested API, record the
 *     call, and return `{decision, devices}`. `decision` is informational
 *     (the page-side wrapper consults `devices.length` to pick the
 *     spec-correct empty-result shape per API).
 *   - The page-side init script (re-injected by Playwright on every new
 *     document).
 *
 *  Idempotent on the same context. Errors during install are logged and
 *  swallowed — the page-side wrapper falls back to "decision: refused,
 *  devices: []" when the binding is missing, so a page calling
 *  requestDevice never deadlocks.
 *
 *  `secrets` is the session's registry. Long filters are masked with it
 *  before they are cut; it is read on each call, so a value registered after
 *  the attach is masked too.
 */
export async function attachDeviceEmulation(
  context: BrowserContext,
  state: DeviceEmulationState,
  secrets?: SecretRegistry | null,
  owner?: BindingOwner,
): Promise<void> {
  if (state.hasContext(context)) return;
  state.markContext(context);

  try {
    // Over budget a call answers "refused", or never settles; it never hands out a device.
    await installSharedBinding(
      owner,
      context,
      "__browx_device_check",
      bindingGuard.wrap(
        "device_check",
        "decision",
        (_source, payload: string) => {
          try {
            const o = JSON.parse(payload) as {
              api?: string;
              filters?: unknown;
              listing?: unknown;
            };
            const api = o.api as DeviceApi;
            if (!SUPPORTED_DEVICE_APIS.includes(api)) {
              return JSON.stringify({ decision: "refused", devices: [] });
            }
            const ts = Date.now();
            const filters = safeFilters(o.filters ?? null, textCutFor(secrets));
            // `getDevices()` reads the same catalog but asks for nothing, so it
            // is not one of the requests `device_requests` reports.
            const record = (handledAs: DeviceRequestRecord["handledAs"], returned: number) => {
              if (o.listing === true) return;
              state.record({
                api,
                handledAs,
                returned,
                ts,
                ...(filters !== undefined && filters !== null ? { filters } : {}),
              });
            };
            // Capability is off → refuse: page-side wrapper still resolves
            // to the user-dismissed shape (Bluetooth/USB reject; HID returns
            // []), but we record the call so `device_requests` shows "the
            // page asked for hardware and you didn't have the capability on".
            if (!state.capabilityEnabled()) {
              record("refused", 0);
              return JSON.stringify({ decision: "refused", devices: [] });
            }
            const cat = state.catalog(api);
            const devices = cat.devices;
            const handledAs: DeviceRequestRecord["handledAs"] =
              devices.length > 0 ? "resolved" : api === "hid" ? "empty" : "rejected";
            const returned = api === "hid" ? devices.length : devices.length > 0 ? 1 : 0;
            record(handledAs, returned);
            // Bluetooth/USB are single-result picker APIs: the page-side
            // wrapper expects to find devices[0] in the response and rejects
            // when the list is empty. HID is multi-result: empty resolves
            // with []. We pass the catalog verbatim; the wrapper knows the
            // shape.
            const responseDevices = api === "hid" ? devices : devices.slice(0, 1);
            return JSON.stringify({ decision: handledAs, devices: responseDevices });
          } catch (err) {
            log.warn("session.device-emu: check handler error", {
              error: err instanceof Error ? err.message : String(err),
            });
            return JSON.stringify({ decision: "refused", devices: [] });
          }
        },
        { denyResult: () => JSON.stringify({ decision: "refused", devices: [] }) },
      ),
      () => JSON.stringify({ decision: "refused", devices: [] }),
    );
  } catch (err) {
    log.warn(
      "session.device-emu: exposeBinding install failed; page-side wrapper falls back to refused",
      {
        error: err instanceof Error ? err.message : String(err),
      },
    );
  }

  try {
    await contextBindingBudget.installInitScript(
      context,
      "device-emu:page-script",
      DEVICE_EMU_PAGE_SCRIPT,
    );
    for (const page of context.pages()) {
      await boundPageCall(page.evaluate(DEVICE_EMU_PAGE_SCRIPT), "device-emu-page-inject", () => {
        log.warn(
          "session.device-emu: timed out injecting init script into existing page; skipping",
        );
      });
    }
  } catch (err) {
    log.warn("session.device-emu: addInitScript failed", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/** Re-apply the init script to an existing page (no-op when the page-side
 *  guard is already set). Used by callers that opened pages BEFORE the
 *  attach engaged (rare). Public for tests; production callers go through
 *  `attachDeviceEmulation` which handles existing pages too. */
export async function reinjectDeviceEmuOnPage(page: Page): Promise<void> {
  await page.evaluate(DEVICE_EMU_PAGE_SCRIPT).catch(() => undefined);
}
