import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyClientEntryUpdate,
  inspectClientConfigs,
  isOwnServerEntry,
  isStaleClientEntry,
  planClientEntryUpdate,
} from "./doctor-clients.js";
import type { ClientSystem } from "./init-clients.js";

const tempDirs: string[] = [];

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "browxai-doc-clients-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeSys(home: string, platform: NodeJS.Platform = "darwin"): ClientSystem {
  return {
    platform,
    home,
    env: {},
    exists: existsSync,
  };
}

describe("doctor client config inspection", () => {
  it("reports empty arrays when no client configs exist", () => {
    const home = makeTempHome();
    expect(inspectClientConfigs(makeSys(home))).toEqual({
      connected: [],
      stale: [],
      ownServer: [],
      entries: [],
    });
  });

  it("classifies bridge, own-server, and stale entries across JSON and Codex TOML", () => {
    const home = makeTempHome();
    const realBin = join(home, "real-browxai");
    writeFileSync(realBin, "#!/bin/sh\n", { mode: 0o755 });

    // Cursor: valid bridge entry
    const cursorDir = join(home, ".cursor");
    mkdirSync(cursorDir, { recursive: true });
    writeFileSync(
      join(cursorDir, "mcp.json"),
      JSON.stringify({
        mcpServers: {
          browxai: { command: realBin, args: ["bridge"], env: {} },
        },
      }),
    );

    // Claude Desktop: stale absolute command path
    const claudeDir = join(home, "Library", "Application Support", "Claude");
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(
      join(claudeDir, "claude_desktop_config.json"),
      JSON.stringify({
        mcpServers: {
          browxai: { command: join(home, "gone-browxai"), args: ["bridge"], env: {} },
        },
      }),
    );

    // Codex: own-server entry (no bridge arg)
    const codexDir = join(home, ".codex");
    mkdirSync(codexDir, { recursive: true });
    writeFileSync(
      join(codexDir, "config.toml"),
      '[mcp_servers.browxai]\ncommand = "browxai"\nargs = []\n',
    );

    const snapshot = inspectClientConfigs(makeSys(home));
    expect(snapshot.connected).toEqual(["cursor", "codex", "claude-desktop"]);
    expect(snapshot.stale).toEqual(["claude-desktop"]);
    expect(snapshot.ownServer).toEqual(["codex"]);
  });

  it("detects stale `node <missing-script>` entries and ignores bare commands", () => {
    const missing = () => false;
    expect(isStaleClientEntry({ command: "node", args: ["/missing/dist/cli.js"] }, missing)).toBe(
      true,
    );
    expect(isStaleClientEntry({ command: "browxai", args: [] }, missing)).toBe(false);
    expect(isStaleClientEntry({ command: "npx", args: ["-y", "browxai"] }, missing)).toBe(false);
    expect(isOwnServerEntry({ command: "browxai", args: [] })).toBe(true);
    expect(isOwnServerEntry({ command: "browxai", args: ["bridge"] })).toBe(false);
  });

  it("skips malformed client JSON files without throwing", () => {
    const home = makeTempHome();
    const cursorDir = join(home, ".cursor");
    mkdirSync(cursorDir, { recursive: true });
    writeFileSync(join(cursorDir, "mcp.json"), "{ not valid json");
    expect(inspectClientConfigs(makeSys(home)).connected).toEqual([]);
  });
});

describe("doctor client safe rewrite", () => {
  it("replaces only the browxai JSON entry and writes a .browxai-bak backup", () => {
    const home = makeTempHome();
    const cursorPath = join(home, ".cursor", "mcp.json");
    mkdirSync(join(home, ".cursor"), { recursive: true });
    const original =
      JSON.stringify(
        {
          mcpServers: {
            other: { command: "other-tool", args: [] },
            browxai: { command: "/old/path/browxai", args: [] },
          },
        },
        null,
        2,
      ) + "\n";
    writeFileSync(cursorPath, original);

    const plan = planClientEntryUpdate(
      "cursor",
      { command: "/new/app/browxai", args: ["bridge"], env: {} },
      makeSys(home),
    );
    expect(plan.kind).toBe("update");
    if (plan.kind !== "update") return;

    applyClientEntryUpdate(plan, { sync: () => undefined });
    const updated = JSON.parse(readFileSync(cursorPath, "utf8")) as {
      mcpServers: Record<string, { command: string; args: string[] }>;
    };
    expect(updated.mcpServers.other).toEqual({ command: "other-tool", args: [] });
    expect(updated.mcpServers.browxai).toEqual({
      command: "/new/app/browxai",
      args: ["bridge"],
      env: {},
    });
    expect(readFileSync(`${cursorPath}.browxai-bak`, "utf8")).toBe(original);
  });

  it("replaces only [mcp_servers.browxai] in Codex config.toml and keeps neighbors intact", () => {
    const home = makeTempHome();
    const codexPath = join(home, ".codex", "config.toml");
    mkdirSync(join(home, ".codex"), { recursive: true });
    const original = [
      'model = "o3"',
      "",
      "[mcp_servers.browxai]",
      'command = "/gone/browxai"',
      "args = []",
      "",
      "[mcp_servers.other]",
      'command = "other"',
      "args = []",
      "",
    ].join("\n");
    writeFileSync(codexPath, original);

    const plan = planClientEntryUpdate(
      "codex",
      { command: "browxai", args: ["bridge"], env: {} },
      makeSys(home),
    );
    expect(plan.kind).toBe("update");
    if (plan.kind !== "update") return;

    applyClientEntryUpdate(plan, { sync: () => undefined });
    const after = readFileSync(codexPath, "utf8");
    expect(after).toContain('model = "o3"');
    expect(after).toContain('command = "browxai"');
    expect(after).toContain('args = ["bridge"]');
    expect(after).toContain("[mcp_servers.other]");
    expect(readFileSync(`${codexPath}.browxai-bak`, "utf8")).toBe(original);
  });

  it("refuses claude-code, inline mcp_servers TOML, malformed JSON, and dangling symlinks", () => {
    const home = makeTempHome();
    const sys = makeSys(home);
    const entry = { command: "browxai", args: [], env: {} };

    expect(planClientEntryUpdate("claude-code", entry, sys).kind).toBe("refuse");

    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(
      join(home, ".codex", "config.toml"),
      'mcp_servers = { browxai = { command = "x" } }\n',
    );
    expect(planClientEntryUpdate("codex", entry, sys).kind).toBe("refuse");

    mkdirSync(join(home, ".cursor"), { recursive: true });
    writeFileSync(join(home, ".cursor", "mcp.json"), "{ broken");
    expect(planClientEntryUpdate("cursor", entry, sys).kind).toBe("refuse");

    const dangling = join(home, "dangling.json");
    symlinkSync(join(home, "nonexistent.json"), dangling);
    expect(() =>
      applyClientEntryUpdate(
        { kind: "update", id: "cursor", path: dangling, before: "{}", after: "{}\n" },
        { sync: () => undefined },
      ),
    ).toThrow(/dangling symbolic link/);
  });
});
