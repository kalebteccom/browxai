import { describe, expect, it } from "vitest";
import {
  DEFAULT_DROPPED_HEADERS,
  SENSITIVE_HEADER_PATTERN,
  isSensitiveHeader,
} from "./sensitive-headers.js";

describe("sensitive-headers", () => {
  it("lists standard auth, cookie, API key, CSRF, session, and cloud credential headers", () => {
    for (const h of [
      "authorization",
      "proxy-authorization",
      "cookie",
      "set-cookie",
      "x-api-key",
      "api-key",
      "apikey",
      "x-auth-token",
      "x-access-token",
      "x-csrf-token",
      "x-xsrf-token",
      "x-amz-security-token",
      "x-goog-api-key",
      "private-token",
      "cf-access-client-secret",
      "cf-access-jwt-assertion",
      "x-session-token",
      "x-gitlab-token",
    ]) {
      expect(DEFAULT_DROPPED_HEADERS).toContain(h);
      expect(isSensitiveHeader(h)).toBe(true);
      expect(isSensitiveHeader(h.toUpperCase())).toBe(true);
    }
  });

  it("matches vendor-prefixed credential headers via SENSITIVE_HEADER_PATTERN", () => {
    for (const h of [
      "X-Custom-API-Key",
      "x-stripe-secret-key",
      "X-App-Auth-Token",
      "x-refresh-token",
      "x-id-token",
      "x-client-secret",
      "x-org-private-token",
      "x-custom-csrf-token",
      "x-tenant-session-token",
    ]) {
      expect(SENSITIVE_HEADER_PATTERN.test(h.toLowerCase())).toBe(true);
      expect(isSensitiveHeader(h)).toBe(true);
    }
  });

  it("does not drop benign transport, tracing, or content headers", () => {
    for (const h of [
      "content-type",
      "content-length",
      "accept",
      "user-agent",
      "cache-control",
      "x-request-id",
      "x-correlation-id",
      "x-trace",
      "x-echo",
      "sec-websocket-key",
      "sec-fetch-site",
      "x-github-api-version",
    ]) {
      expect(isSensitiveHeader(h)).toBe(false);
    }
  });
});
