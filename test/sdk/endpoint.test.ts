// Endpoint-parsing test — exercises the `unix://` / `pipe://` scheme
// validation that the socket transport applies. Pure hermetic, no socket
// opened.

import { describe, it, expect } from "vitest";
import { resolveEndpointPath } from "../../src/sdk/transport-socket.js";

describe("resolveEndpointPath — unix:// + pipe:// + reject-unknown", () => {
  it.each<{ label: string; endpoint: string; path?: string; error?: RegExp }>([
    {
      label: "unix:///tmp/browxai.sock → /tmp/browxai.sock",
      endpoint: "unix:///tmp/browxai.sock",
      path: "/tmp/browxai.sock",
    },
    {
      label: "pipe://./pipe/browxai → \\\\.\\pipe\\browxai (Windows named-pipe form)",
      endpoint: "pipe://./pipe/browxai",
      path: "\\\\.\\pipe\\browxai",
    },
    {
      label: "rejects http:// schemes with an actionable error",
      endpoint: "http://localhost:9999/",
      error: /unsupported endpoint scheme/,
    },
    {
      label: "rejects unix:// with an empty path",
      endpoint: "unix://",
      error: /empty unix:\/\/ path/,
    },
    {
      label: "rejects unix:// containing a NUL byte",
      endpoint: "unix:///tmp/a\0b.sock",
      error: /NUL byte/,
    },
    {
      label: "rejects pipe:// containing a NUL byte",
      endpoint: "pipe://./pipe/a\0b",
      error: /NUL byte/,
    },
    {
      label: "rejects pipe:// not under the local pipe prefix",
      endpoint: "pipe://./not-a-pipe",
      error: /local pipe prefix/,
    },
    {
      label: "rejects pipe:// with path traversal",
      endpoint: "pipe://./pipe/../foo",
      error: /path separators or traversal/,
    },
    {
      label: "rejects pipe:// with nested path segments",
      endpoint: "pipe://./pipe/a/b",
      error: /path separators or traversal/,
    },
    {
      label: "rejects pipe:// with an empty pipe name",
      endpoint: "pipe://./pipe/",
      error: /pipe name is empty/,
    },
    {
      label: "rejects pipe:// containing control characters",
      endpoint: "pipe://./pipe/bad\nname",
      error: /control characters/,
    },
  ])("$label", ({ endpoint, path, error }) => {
    if (error) expect(() => resolveEndpointPath(endpoint)).toThrow(error);
    else expect(resolveEndpointPath(endpoint)).toBe(path);
  });
});
