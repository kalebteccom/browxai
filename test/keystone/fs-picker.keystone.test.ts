// fs-picker keystone — drive a real headless Chromium against the fixture's
// showSaveFilePicker handler, exercise each policy mode end-to-end.
//
// `fs_picker_respond` is gated on the off-by-default `file-io` capability
// (workspace-rooted egress on the createWritable() write target). The gate
// is resolved ONCE at server start, so we spin up our own server here with
// the capability enabled — same pattern as the page-archive keystone.
//
// What this proves end-to-end (a real headless Chrome, no mocks below
// the tool layer):
//   - DEFAULT raise: a page calling `showSaveFilePicker` does NOT deadlock
//     (the contract). The picker promise rejects with NotAllowedError; the
//     ActionResult surfaces `fsPickerRequests:[{api,handledAs:"raised"}]`.
//   - allow + fs_picker_respond: the page receives a synthetic
//     FileSystemFileHandle; createWritable() → write() → close() persists
//     to the agent-supplied workspace-rooted path.
//   - deny: NotAllowedError + handledAs:"denied".

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer as createHttpServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createServer } from "../../src/server.js";
import { startFixture, waitFor, type Fixture } from "./fixture.js";

type Handlers = Awaited<ReturnType<typeof createServer>>["handlers"];

const KEYSTONE_TIMEOUT = 120_000;

let fixture: Fixture;
let server: Awaited<ReturnType<typeof createServer>>;
let handlers: Handlers;
let workspace: string;
const savedEnv: Record<string, string | undefined> = {};
let writerPage: Server;
let writerUrl: string;

// Writes a save-picker file in ways the shared fixture does not. The report
// goes into the title of the button's output.
const WRITER_PAGE = `<!doctype html><title>writer</title>
<button data-testid="blobs">blobs</button>
<button data-testid="reopen">reopen</button>
<output data-testid="report">unset</output>
<script>
  const report = document.querySelector('[data-testid="report"]');
  const run = (id, body) => {
    document.querySelector('[data-testid="' + id + '"]').onclick = async () => {
      try {
        const handle = await window.showSaveFilePicker();
        await body(handle);
        report.textContent = "done-" + id;
      } catch (err) {
        report.textContent = "failed " + err.name + " " + err.message;
      }
    };
  };
  run("blobs", async (handle) => {
    const w = await handle.createWritable();
    const large = new Uint8Array(3 * 1024 * 1024).fill(120);
    await Promise.all([
      w.write(new Blob(["blob|"])),
      w.write({ type: "write", data: new Blob(["wrapped|"]) }),
      w.write("text|"),
      w.write(large),
      w.close(),
    ]);
  });
  run("reopen", async (handle) => {
    const first = await handle.createWritable();
    await first.write("a long first version");
    await first.close();
    const second = await handle.createWritable();
    await second.write("dropped by the next writable");
    const third = await handle.createWritable();
    await second.abort();
    await second.close();
    await third.write("third");
    await third.close();
    const fourth = await handle.createWritable({ keepExistingData: true });
    await fourth.write("+kept");
    await fourth.close();
  });
</script>`;

async function callJson<T = Record<string, unknown>>(
  name: string,
  args: Record<string, unknown>,
): Promise<T> {
  const fn = handlers[name];
  if (!fn) throw new Error(`fs-picker keystone: no handler "${name}"`);
  const res = await fn(args);
  const text = (res.content[0] as { text: string }).text;
  return JSON.parse(text) as T;
}

async function callText(name: string, args: Record<string, unknown>): Promise<string> {
  const res = await handlers[name]!(args);
  return (res.content[0] as { text: string }).text;
}

/** Open the writer page, stage `path` and click the button named `id`. */
async function runWriter(session: string, id: string, path: string): Promise<void> {
  await callJson("open_session", { session, mode: "incognito" });
  await callJson("set_fs_picker_policy", { session, mode: "allow" });
  await callJson("fs_picker_respond", {
    session,
    api: "showSaveFilePicker",
    files: [{ path }],
  });
  await callJson("navigate", { session, url: writerUrl });
  await callJson("click", { session, selector: `[data-testid="${id}"]` });
  let seen = "";
  await waitFor(
    async () => {
      seen = await callText("snapshot", { session });
      return seen.includes(`done-${id}`) || seen.includes("failed ");
    },
    { timeoutMs: 30_000 },
  ).catch(() => undefined);
  expect(seen).toContain(`done-${id}`);
}

beforeAll(async () => {
  for (const k of Object.keys(process.env)) {
    if (k.startsWith("BROWX_") && k !== "BROWX_CHANNEL") {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
  }
  workspace = mkdtempSync(join(tmpdir(), "browx-fspicker-ks-"));
  process.env.BROWX_WORKSPACE = workspace;
  // Enable `file-io` for the lifetime of this server — fs_picker_respond's gate.
  process.env.BROWX_CAPABILITIES = "read,navigation,action,human,file-io";

  fixture = await startFixture();
  writerPage = createHttpServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" }).end(WRITER_PAGE);
  });
  await new Promise<void>((resolve) => writerPage.listen(0, "127.0.0.1", resolve));
  writerUrl = `http://127.0.0.1:${(writerPage.address() as AddressInfo).port}/`;
  server = await createServer({ headless: true });
  handlers = server.handlers;
}, KEYSTONE_TIMEOUT);

afterAll(async () => {
  await server?.shutdown().catch(() => undefined);
  await fixture?.close().catch(() => undefined);
  writerPage?.closeAllConnections();
  writerPage?.close();
  delete process.env.BROWX_WORKSPACE;
  delete process.env.BROWX_CAPABILITIES;
  for (const [k, v] of Object.entries(savedEnv)) if (v !== undefined) process.env[k] = v;
  if (workspace) rmSync(workspace, { recursive: true, force: true });
}, KEYSTONE_TIMEOUT);

describe("fs-picker keystone — showSaveFilePicker against real Chromium", () => {
  it(
    "default raise rejects, allow+respond writes to workspace, deny rejects with NotAllowedError",
    async () => {
      const session = "ks-fspicker";
      await callJson("open_session", { session, mode: "incognito" });
      await callJson("navigate", { session, url: `${fixture.url}/` });

      // (1) DEFAULT raise — the click triggers showSaveFilePicker which the
      // stub rejects; the result surfaces fsPickerRequests with handledAs:
      // "raised". The page never deadlocks; it sees NotAllowedError.
      const clickRaised = await callJson<{
        ok: boolean;
        fsPickerRequests?: Array<{ api: string; handledAs: string; suggestedName?: string }>;
      }>("click", { session, selector: '[data-testid="save-btn-fs"]' });
      expect(Array.isArray(clickRaised.fsPickerRequests)).toBe(true);
      const raisedReq = clickRaised.fsPickerRequests!.find((r) => r.api === "showSaveFilePicker");
      expect(raisedReq, "save-picker request recorded under raise mode").toBeTruthy();
      expect(raisedReq!.handledAs).toBe("raised");
      expect(raisedReq!.suggestedName).toBe("keystone.txt");
      // The page promise resolves to a picker-error; poll until the output
      // transitions.
      let raisedText = "";
      await waitFor(
        async () => {
          raisedText = await callText("snapshot", { session });
          return raisedText.includes("picker-error");
        },
        { timeoutMs: 15_000 },
      ).catch(() => undefined);
      expect(raisedText).toMatch(/picker-error name=NotAllowedError/);

      // (2) Flip to allow + stage a workspace-rooted destination.
      const setPol = await callJson<{ ok: boolean; policy: { mode: string } }>(
        "set_fs_picker_policy",
        { session, mode: "allow" },
      );
      expect(setPol.ok).toBe(true);
      expect(setPol.policy.mode).toBe("allow");
      const respond = await callJson<{ ok: boolean; queued: { api: string; fileCount: number } }>(
        "fs_picker_respond",
        { session, api: "showSaveFilePicker", files: [{ path: "ks-fspicker-out.txt" }] },
      );
      expect(respond.ok).toBe(true);
      expect(respond.queued.fileCount).toBe(1);

      const clickAllowed = await callJson<{
        ok: boolean;
        fsPickerRequests?: Array<{ api: string; handledAs: string }>;
      }>("click", { session, selector: '[data-testid="save-btn-fs"]' });
      const allowReq = (clickAllowed.fsPickerRequests ?? []).find(
        (r) => r.api === "showSaveFilePicker",
      );
      expect(allowReq, "save-picker request recorded under allow mode").toBeTruthy();
      expect(allowReq!.handledAs).toBe("allowed");

      // Poll until the page reports the write completed. The page calls
      // createWritable() → write(payload) → close() which round-trips
      // through the binding; needs a beat for the bytes to land on disk.
      let allowText = "";
      await waitFor(
        async () => {
          allowText = await callText("snapshot", { session });
          return allowText.includes("wrote name=");
        },
        { timeoutMs: 15_000 },
      ).catch(() => undefined);
      expect(allowText).toMatch(/wrote name=ks-fspicker-out\.txt bytes=\d+/);

      // The bytes the page wrote actually landed at the workspace path.
      const persisted = join(workspace, "ks-fspicker-out.txt");
      expect(existsSync(persisted), "workspace file persisted").toBe(true);
      expect(readFileSync(persisted, "utf8")).toMatch(/^keystone-payload-\d+$/);

      // (3) Flip to deny + re-trigger; the stub throws NotAllowedError.
      await callJson("set_fs_picker_policy", { session, mode: "deny" });
      const clickDenied = await callJson<{
        ok: boolean;
        fsPickerRequests?: Array<{ api: string; handledAs: string }>;
      }>("click", { session, selector: '[data-testid="save-btn-fs"]' });
      const denyReq = (clickDenied.fsPickerRequests ?? []).find(
        (r) => r.api === "showSaveFilePicker",
      );
      expect(denyReq, "save-picker request recorded under deny mode").toBeTruthy();
      expect(denyReq!.handledAs).toBe("denied");
      let denyText = "";
      await waitFor(
        async () => {
          denyText = await callText("snapshot", { session });
          return denyText.includes("picker-error");
        },
        { timeoutMs: 15_000 },
      ).catch(() => undefined);
      expect(denyText).toMatch(/picker-error name=NotAllowedError/);

      await callJson("close_session", { session });
    },
    KEYSTONE_TIMEOUT,
  );

  it(
    "writes Blob and large chunks in the order the page made the calls",
    async () => {
      const session = "ks-fspicker-blobs";
      await runWriter(session, "blobs", "ks-blobs.bin");
      const bytes = readFileSync(join(workspace, "ks-blobs.bin"));
      const head = "blob|wrapped|text|";
      expect(bytes.subarray(0, head.length).toString()).toBe(head);
      expect(bytes.length).toBe(head.length + 3 * 1024 * 1024);
      expect(bytes.subarray(head.length).every((b) => b === 120)).toBe(true);
      await callJson("close_session", { session });
    },
    KEYSTONE_TIMEOUT,
  );

  it(
    "starts the file over on each createWritable()",
    async () => {
      const session = "ks-fspicker-reopen";
      await runWriter(session, "reopen", "ks-reopen.txt");
      expect(readFileSync(join(workspace, "ks-reopen.txt"), "utf8")).toBe("third+kept");
      await callJson("close_session", { session });
    },
    KEYSTONE_TIMEOUT,
  );

  it(
    "workspace escape on fs_picker_respond is rejected at the tool layer",
    async () => {
      const session = "ks-fspicker-escape";
      await callJson("open_session", { session, mode: "incognito" });
      const respond = await callJson<{ ok: boolean; error?: string }>("fs_picker_respond", {
        session,
        api: "showSaveFilePicker",
        files: [{ path: "../escape.txt" }],
      });
      expect(respond.ok).toBe(false);
      expect(respond.error).toMatch(/inside \$BROWX_WORKSPACE/);
      await callJson("close_session", { session });
    },
    KEYSTONE_TIMEOUT,
  );
});
