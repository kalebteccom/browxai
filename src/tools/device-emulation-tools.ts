import { BYOB_DEVICE_EMU_WARNING, type DeviceApi } from "../session/device-emu.js";
import { estimateTokens } from "../util/tokens.js";
import type { ToolHost } from "./host.js";
import { SESSION_ARG } from "./schemas.js";
import { errorResult, jsonResult } from "./json-result.js";
import {
  buildSyntheticDeviceSchema,
  MAX_DEVICES,
  normaliseDeviceList,
} from "./device-emulation-helpers.js";

function apiLabel(api: DeviceApi): string {
  if (api === "bluetooth") return "Web Bluetooth";
  return api === "usb" ? "WebUSB" : "WebHID";
}

function apiDescription(api: DeviceApi, hint: string): string {
  const filled =
    api === "hid"
      ? "resolves with the matching device list"
      : "resolves with the first matching device";
  const cleared =
    api === "hid"
      ? "resolves with `[]`, the dismissed-picker shape for HID"
      : "rejects with `NotFoundError`, the dismissed-picker shape";
  return (
    `Stage a synthetic ${apiLabel(api)} device catalog for this session, so the page's \`navigator.${api}.requestDevice()\` resolves with the devices you supply. Requires the \`device-emulation\` capability (off by default): the page is told that physical devices exist that do not. ${hint} ` +
    `\`{devices: [...]}\` installs a catalog (the next requestDevice call ${filled}); \`{devices: []}\` or omitting \`devices\` clears it (the next call ${cleared}). Persists across navigation. Read what the page asked for with \`device_requests\`. Returns \`{ok, session, api, catalog:{devices:[…]}, warnings?, tokensEstimate}\`.`
  );
}

/**
 * Synthetic device emulation — the off-by-default `device-emulation` surface.
 * Web Bluetooth / WebUSB / WebHID catalog staging (`emulate_bluetooth` /
 * `emulate_usb` / `emulate_hid`): the page-side wrapper around
 * `navigator.<api>.requestDevice()` resolves with agent-supplied devices.
 * Registered through the shared `ToolHost` seam.
 */
export function registerDeviceEmulationTools(host: ToolHost): void {
  const { z, register, gateCheck, subInterfaceGate, entryFor } = host;
  const syntheticDeviceSchema = buildSyntheticDeviceSchema(z);

  const registerEmulateApi = (toolName: string, api: DeviceApi, hint: string): void => {
    const devicesDesc =
      api === "hid"
        ? "All entries are returned to the page on every requestDevice() call."
        : "Only the first entry is returned to the page on requestDevice() (Bluetooth/USB pickers are single-result).";
    register(
      toolName,
      {
        capability: "device-emulation",
        description: apiDescription(api, hint),
        inputSchema: {
          devices: z
            .array(syntheticDeviceSchema)
            .max(MAX_DEVICES)
            .optional()
            .describe(
              `Synthetic devices to expose. Omit or pass \`[]\` to clear the catalog. ${devicesDesc}`,
            ),
          ...SESSION_ARG,
        },
      },
      async (args) => {
        const g = gateCheck(toolName);
        if (g) return g;
        const e = await entryFor(args.session);
        const sg = subInterfaceGate(toolName, "page", e);
        if (sg) return sg;
        try {
          const devices = normaliseDeviceList(api, args.devices ?? []);
          const catalog = e.webDeviceEmulation.set(api, devices);
          const warnings = e.mode === "attached" ? [BYOB_DEVICE_EMU_WARNING] : [];
          const body: Record<string, unknown> = { ok: true, session: e.id, api, catalog };
          if (warnings.length) body.warnings = warnings;
          body.tokensEstimate = estimateTokens(JSON.stringify(body));
          return jsonResult(body);
        } catch (err) {
          return errorResult(err);
        }
      },
    );
  };

  registerEmulateApi(
    "emulate_bluetooth",
    "bluetooth",
    "The synthetic `BluetoothDevice` has `{id, name, uuids, gatt}`; `gatt.connect()` resolves with a stub server whose `getPrimaryService()` rejects, so pages that only need the picker to resolve work and pages that read characteristics do not.",
  );
  registerEmulateApi(
    "emulate_usb",
    "usb",
    "The synthetic `USBDevice` has vendor, product, class, manufacturer and serial fields; `open()`, `selectConfiguration()` and `claimInterface()` resolve; transfers (`transferIn`, `transferOut`, `controlTransferIn`, `controlTransferOut`) resolve with zero-byte payloads, so no data flows.",
  );
  registerEmulateApi(
    "emulate_hid",
    "hid",
    "The synthetic `HIDDevice` has vendor, product, productName and collections; `open()`, `sendReport()` and `sendFeatureReport()` resolve; `receiveFeatureReport()` resolves with an empty DataView; `oninputreport` never fires.",
  );
}
