#!/usr/bin/env node
// Turn a real `devicectl` JSON result into a sample that is safe to commit.
//
//   xcrun devicectl list devices --json-output /tmp/devices.json
//   node scripts/ios/devicectl-sample.mjs /tmp/devices.json
//
// It keeps the shape: every key, every array length, every boolean and null. A
// string is kept only under one of the KEPT keys, which hold a model, a version or
// a state. Every other string becomes "<string>" and every number becomes 0,
// because names, identifiers, UDIDs, serial numbers, ECIDs and hostnames are all
// personal data here (RFC 0014 section 10). Read the output before you commit it.

import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const KEPT = new Set([
  "commandType",
  "developerModeStatus",
  "deviceType",
  "marketingName",
  "osVersionNumber",
  "outcome",
  "pairingState",
  "platform",
  "productType",
  "reality",
  "transportType",
  "tunnelState",
]);

export function maskSample(value, key = "") {
  if (Array.isArray(value)) return value.map((v) => maskSample(v, key));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, maskSample(v, k)]));
  }
  if (typeof value === "string") return KEPT.has(key) ? value : "<string>";
  return typeof value === "number" ? 0 : value;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = process.argv[2];
  if (!file) {
    console.error("usage: node scripts/ios/devicectl-sample.mjs <devicectl JSON file>");
    process.exit(2);
  }
  console.log(JSON.stringify(maskSample(JSON.parse(readFileSync(file, "utf8"))), null, 2));
}
