// Cohesive schema and collection-validation helpers for `device-emulation-tools.ts`.

import type { z as zod } from "zod";
import type { DeviceApi, SyntheticDevice } from "../session/device-emu.js";

export const MAX_DEVICES = 32;
export const MAX_COLLECTIONS = 32;
const MAX_COLLECTION_DEPTH = 8;
const MAX_COLLECTION_BYTES = 32 * 1024;
const FORBIDDEN_COLLECTION_KEYS = new Set(["__proto__", "constructor", "prototype"]);

interface CloneContext {
  readonly api: DeviceApi;
  readonly deviceIndex: number;
  readonly ancestors: Set<object>;
  readonly budget: { bytes: number };
}

function failCollection(ctx: CloneContext, reason: string): never {
  throw new Error(`emulate_${ctx.api}: devices[${ctx.deviceIndex}].collections ${reason}`);
}

function chargeBytes(ctx: CloneContext, bytes: number): void {
  ctx.budget.bytes += bytes;
  if (ctx.budget.bytes > MAX_COLLECTION_BYTES) {
    failCollection(ctx, `exceeds maximum serialized size of ${MAX_COLLECTION_BYTES} bytes`);
  }
}

function isDisallowedPrimitive(value: unknown): boolean {
  return (
    value === undefined ||
    typeof value === "bigint" ||
    typeof value === "function" ||
    typeof value === "symbol"
  );
}

function cloneArray(value: unknown[], depth: number, ctx: CloneContext): unknown[] {
  chargeBytes(ctx, 2);
  const out: unknown[] = [];
  for (let i = 0; i < value.length; i += 1) {
    out.push(cloneJsonValue(value[i], depth + 1, ctx));
  }
  return out;
}

function clonePlainObject(
  value: object,
  depth: number,
  ctx: CloneContext,
): Record<string, unknown> {
  const proto = Reflect.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    failCollection(ctx, "must contain only plain objects, arrays, and JSON primitives");
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_COLLECTION_KEYS.has(key)) {
      failCollection(ctx, `contains forbidden key "${key}"`);
    }
  }
  chargeBytes(ctx, 2);
  const record = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(record)) {
    const prop = record[key];
    if (prop === undefined) {
      chargeBytes(ctx, 1);
      continue;
    }
    chargeBytes(ctx, Buffer.byteLength(key, "utf8") + 4);
    out[key] = cloneJsonValue(prop, depth + 1, ctx);
  }
  return out;
}

function cloneJsonValue(value: unknown, depth: number, ctx: CloneContext): unknown {
  if (value === null || typeof value === "boolean") {
    chargeBytes(ctx, 5);
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) failCollection(ctx, "must contain only finite numbers");
    chargeBytes(ctx, String(value).length + 1);
    return value;
  }
  if (typeof value === "string") {
    chargeBytes(ctx, Buffer.byteLength(value, "utf8") + 3);
    return value;
  }
  if (isDisallowedPrimitive(value)) {
    failCollection(ctx, `contains non-JSON value of type ${typeof value}`);
  }
  if (typeof value !== "object") {
    failCollection(ctx, "contains unsupported value");
  }
  if (depth > MAX_COLLECTION_DEPTH) {
    failCollection(ctx, `exceeds maximum nesting depth of ${MAX_COLLECTION_DEPTH}`);
  }
  if (ctx.ancestors.has(value)) {
    failCollection(ctx, "contains circular reference");
  }
  ctx.ancestors.add(value);
  try {
    return Array.isArray(value)
      ? cloneArray(value, depth, ctx)
      : clonePlainObject(value, depth, ctx);
  } finally {
    ctx.ancestors.delete(value);
  }
}

export function validateAndCloneCollections(
  collections: unknown[],
  api: DeviceApi,
  deviceIndex: number,
): unknown[] {
  if (collections.length > MAX_COLLECTIONS) {
    throw new Error(
      `emulate_${api}: devices[${deviceIndex}].collections exceeds maximum length of ${MAX_COLLECTIONS}`,
    );
  }
  const ctx: CloneContext = { api, deviceIndex, ancestors: new Set(), budget: { bytes: 0 } };
  const cloned = cloneJsonValue(collections, 0, ctx) as unknown[];
  if (Buffer.byteLength(JSON.stringify(cloned), "utf8") > MAX_COLLECTION_BYTES) {
    failCollection(ctx, `exceeds maximum serialized size of ${MAX_COLLECTION_BYTES} bytes`);
  }
  return cloned;
}

export function normaliseDeviceList(
  api: DeviceApi,
  rawDevices: readonly SyntheticDevice[],
): SyntheticDevice[] {
  if (rawDevices.length > MAX_DEVICES) {
    throw new Error(`emulate_${api}: devices exceeds maximum length of ${MAX_DEVICES}`);
  }
  return rawDevices.map((d, i) =>
    d.collections !== undefined
      ? { ...d, collections: validateAndCloneCollections(d.collections, api, i) }
      : d,
  );
}

/** Shared SyntheticDevice input schema (every field optional; page wrappers
 *  default missing fields to deterministic placeholders). */
export function buildSyntheticDeviceSchema(z: typeof zod) {
  const str = (desc: string) => z.string().max(256).optional().describe(desc);
  const uint = (max: number, desc: string) =>
    z.number().int().nonnegative().max(max).optional().describe(desc);
  return z.object({
    name: str(
      'Display name. Bluetooth: `.name`; USB: `.productName`; HID: `.productName`. Default `"browxai-virtual"`.',
    ),
    id: str('Bluetooth: stable device id (UUID-style string). Default `"browxai-<api>-<index>"`.'),
    vendorId: uint(0xffff, "USB / HID: 16-bit USB-IF vendor id. Default `0x0000`."),
    productId: uint(0xffff, "USB / HID: 16-bit product id. Default `0x0000`."),
    manufacturerName: str('USB: human-readable manufacturer string. Default `"browxai virtual"`.'),
    serialNumber: str('USB: serial number string. Default `"BROWX-VIRTUAL"`.'),
    deviceClass: uint(0xff, "USB: 8-bit device class. Default `0xFF` (vendor-specific)."),
    deviceSubclass: uint(0xff, "USB: 8-bit device subclass. Default `0x00`."),
    deviceProtocol: uint(0xff, "USB: 8-bit device protocol. Default `0x00`."),
    services: z
      .array(z.string().min(1).max(128))
      .max(64)
      .optional()
      .describe(
        "Bluetooth: GATT primary service UUIDs the device advertises. Surfaced on the synthetic device as `device.uuids`. v1 does NOT emulate GATT service exchange — `gatt.getPrimaryService()` rejects.",
      ),
    collections: z
      .array(z.unknown())
      .max(MAX_COLLECTIONS)
      .optional()
      .describe(
        "HID: report-descriptor collection topology exposed on `device.collections`. Pass-through — the page sees whatever shape you supplied.",
      ),
  });
}
