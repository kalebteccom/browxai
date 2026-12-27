// A response body stored as an archive asset is recorded page content. The built
// player has to show markup in it as text: nothing may be created from it.

import { it, expect } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright-core";

import { AssetStore, writeArtifact } from "../../src/replay/artifact.js";
import { REPLAY_SCHEMA_VERSION } from "../../src/replay/schema.js";
import { buildPlayerHtml, packPlayerHtml } from "../../scripts/build-replay-player.js";
import { engineGate, gatedDescribe } from "./keystone-gate.js";

const BODY = '<img id="from-archive" src="x" onerror="window.__pwned=1"></pre><b id="bold">hi</b>';

gatedDescribe(engineGate("chromium"))("replay player: bodyAsset text", () => {
  it("is shown as text and creates no element", { timeout: 120_000 }, async () => {
    const ws = mkdtempSync(join(tmpdir(), "browx-asset-escape-"));
    const browser = await chromium.launch();
    try {
      const assets = new AssetStore();
      const bodyAsset = assets.add(BODY);
      const events = [
        {
          t: 10,
          type: "net/request",
          v: 1,
          payload: { requestId: "r1", request: { method: "GET", url: "https://a.test/x" } },
        },
        {
          t: 20,
          type: "net/response",
          v: 1,
          payload: { requestId: "r1", response: { status: 200 }, bodyAsset },
        },
        // A step after the response, so the playhead can be moved past it.
        { t: 30, type: "action/call", v: 1, payload: { tool: "click", args: {} } },
        { t: 40, type: "action/result", v: 1, payload: { tool: "click", ok: true } },
      ];
      const written = await writeArtifact({
        workspaceRoot: ws,
        path: "hostile.browx",
        manifest: {
          schemaVersion: REPLAY_SCHEMA_VERSION,
          sessionId: "hostile",
          clockOrigin: 0,
          tier: "reexecutable",
          browxaiVersion: "0.0.0",
          engine: "chromium",
          counts: {},
        },
        events: events.map((e) => JSON.stringify(e)).join("\n") + "\n",
        assets,
      });
      const file = join(ws, "player.html");
      await writeFile(
        file,
        packPlayerHtml(await buildPlayerHtml(), await readFile(written.path)),
        "utf8",
      );

      const page = await browser.newPage();
      await page.goto(pathToFileURL(file).href);
      await page.locator('body[data-player-state="ready"]').waitFor();
      // The playhead has to pass the response before the row shows it.
      await page.locator("#steps li.step").last().click();
      await page.locator('.panel-tab[data-panel-id="network"]').click();
      await page.locator(".panel-network .prow-net:not(.prow-head)").first().click();
      const body = page.locator('.panel-network .panel-detail [data-section="response-body"]');
      await expect.poll(() => body.textContent()).toContain(BODY);
      expect(await page.locator("#from-archive, #bold").count()).toBe(0);
      const ran = await page.evaluate(() => "__pwned" in globalThis);
      expect(ran).toBe(false);
    } finally {
      await browser.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });
});
