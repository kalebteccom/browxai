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
  ClientConfigChangedError,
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
        {
          kind: "update",
          id: "cursor",
          path: dangling,
          before: "{}",
          after: "{}\n",
          entry: { command: "browxai", args: [], env: {} },
        },
        { sync: () => undefined },
      ),
    ).toThrow(/dangling symbolic link/);
  });

  it("preserves existing browxai env vars in JSON and Codex [mcp_servers.browxai.env] with no duplicate tables", () => {
    const home = makeTempHome();
    const sys = makeSys(home);

    // JSON client with existing env on browxai
    const cursorPath = join(home, ".cursor", "mcp.json");
    mkdirSync(join(home, ".cursor"), { recursive: true });
    writeFileSync(
      cursorPath,
      JSON.stringify(
        {
          mcpServers: {
            browxai: {
              command: "/old/browxai",
              args: [],
              env: {
                BROWX_ALLOWED_ORIGINS: "https://app.example.com",
                BROWX_CAPABILITIES: "read,navigation",
              },
            },
          },
        },
        null,
        2,
      ) + "\n",
    );
    const jsonPlan = planClientEntryUpdate(
      "cursor",
      { command: "/new/browxai", args: ["bridge"], env: {} },
      sys,
    );
    expect(jsonPlan.kind).toBe("update");
    if (jsonPlan.kind !== "update") return;
    expect(jsonPlan.entry.env).toEqual({
      BROWX_ALLOWED_ORIGINS: "https://app.example.com",
      BROWX_CAPABILITIES: "read,navigation",
    });
    applyClientEntryUpdate(jsonPlan, { sync: () => undefined });
    const afterJson = JSON.parse(readFileSync(cursorPath, "utf8")) as {
      mcpServers: { browxai: { command: string; args: string[]; env: Record<string, string> } };
    };
    expect(afterJson.mcpServers.browxai.env).toEqual({
      BROWX_ALLOWED_ORIGINS: "https://app.example.com",
      BROWX_CAPABILITIES: "read,navigation",
    });

    // Codex TOML with existing [mcp_servers.browxai.env] subtable
    const codexPath = join(home, ".codex", "config.toml");
    mkdirSync(join(home, ".codex"), { recursive: true });
    const codexBefore = [
      'model = "o3"',
      "",
      "[mcp_servers.browxai]",
      'command = "/old/browxai"',
      "args = []",
      "",
      "[mcp_servers.browxai.env]",
      'BROWX_ALLOWED_ORIGINS = "https://codex.example.com"',
      'BROWX_CAPABILITIES = "read"',
      "",
      "[mcp_servers.other]",
      'command = "other"',
      "args = []",
      "",
    ].join("\n");
    writeFileSync(codexPath, codexBefore);

    const codexPlan = planClientEntryUpdate(
      "codex",
      { command: "browxai", args: ["bridge"], env: {} },
      sys,
    );
    expect(codexPlan.kind).toBe("update");
    if (codexPlan.kind !== "update") return;
    expect(codexPlan.entry.env).toEqual({
      BROWX_ALLOWED_ORIGINS: "https://codex.example.com",
      BROWX_CAPABILITIES: "read",
    });
    applyClientEntryUpdate(codexPlan, { sync: () => undefined });
    const afterCodex = readFileSync(codexPath, "utf8");
    expect(afterCodex).not.toContain("[mcp_servers.browxai.env]");
    expect(afterCodex.match(/\[mcp_servers\.browxai\]/g)).toHaveLength(1);
    expect(afterCodex).toContain('BROWX_ALLOWED_ORIGINS = "https://codex.example.com"');
    expect(afterCodex).toContain('BROWX_CAPABILITIES = "read"');
    expect(afterCodex).toContain("[mcp_servers.other]");
  });

  it("keeps the other settings of the browxai entry", () => {
    const home = makeTempHome();
    const sys = makeSys(home);
    const entry = { command: "/new/browxai", args: ["bridge"], env: {} };
    mkdirSync(join(home, ".cursor"), { recursive: true });
    const before = {
      type: "stdio",
      command: "/old/browxai",
      args: [],
      env: { A: "1", PORT: 9 },
      disabled: true,
    };
    writeFileSync(
      join(home, ".cursor", "mcp.json"),
      JSON.stringify({ mcpServers: { browxai: before } }),
    );
    const json = planClientEntryUpdate("cursor", entry, sys);
    if (json.kind !== "update") throw new Error(json.kind);
    expect(JSON.parse(json.after)).toEqual({
      mcpServers: { browxai: { ...before, command: "/new/browxai", args: ["bridge"] } },
    });

    mkdirSync(join(home, ".codex"), { recursive: true });
    const codexPath = join(home, ".codex", "config.toml");
    writeFileSync(
      codexPath,
      [
        "[mcp_servers.browxai]",
        "startup_timeout_sec = 30",
        'command = "/old/browxai"',
        "args = [",
        '  "--verbose",',
        "]",
        'env.A = "1"',
        'enabled_tools = ["find"]',
        "",
        "[mcp_servers.other]",
        'command = "other"',
        "",
      ].join("\n"),
    );
    const toml = planClientEntryUpdate("codex", entry, sys);
    if (toml.kind !== "update") throw new Error(toml.kind);
    expect(toml.after).toBe(
      [
        "[mcp_servers.browxai]",
        'command = "/new/browxai"',
        'args = ["bridge"]',
        'env = { A = "1" }',
        "startup_timeout_sec = 30",
        'enabled_tools = ["find"]',
        "",
        "[mcp_servers.other]",
        'command = "other"',
        "",
      ].join("\n"),
    );
    writeFileSync(codexPath, toml.after);
    expect(planClientEntryUpdate("codex", entry, sys).kind).toBe("unchanged");
  });

  it("never overwrites an existing .browxai-bak across sequential applies", () => {
    const home = makeTempHome();
    const sys = makeSys(home);
    const cursorPath = join(home, ".cursor", "mcp.json");
    mkdirSync(join(home, ".cursor"), { recursive: true });
    const first =
      JSON.stringify({ mcpServers: { browxai: { command: "/v1/browxai", args: [] } } }, null, 2) +
      "\n";
    writeFileSync(cursorPath, first);

    const plan1 = planClientEntryUpdate(
      "cursor",
      { command: "/v2/browxai", args: [], env: {} },
      sys,
    );
    expect(plan1.kind).toBe("update");
    if (plan1.kind !== "update") return;
    applyClientEntryUpdate(plan1, { sync: () => undefined });
    const second = readFileSync(cursorPath, "utf8");

    const plan2 = planClientEntryUpdate(
      "cursor",
      { command: "/v3/browxai", args: [], env: {} },
      sys,
    );
    expect(plan2.kind).toBe("update");
    if (plan2.kind !== "update") return;
    applyClientEntryUpdate(plan2, { sync: () => undefined });

    expect(readFileSync(`${cursorPath}.browxai-bak`, "utf8")).toBe(first);
    expect(readFileSync(`${cursorPath}.browxai-bak.1`, "utf8")).toBe(second);
    expect(readFileSync(cursorPath, "utf8")).toContain("/v3/browxai");
  });

  it("aborts cleanly on TOCTOU mutation between plan and apply without writing or backing up", () => {
    const home = makeTempHome();
    const sys = makeSys(home);
    const cursorPath = join(home, ".cursor", "mcp.json");
    mkdirSync(join(home, ".cursor"), { recursive: true });
    const initial =
      JSON.stringify({ mcpServers: { browxai: { command: "/old/browxai", args: [] } } }, null, 2) +
      "\n";
    writeFileSync(cursorPath, initial);

    const plan = planClientEntryUpdate(
      "cursor",
      { command: "/new/browxai", args: [], env: {} },
      sys,
    );
    expect(plan.kind).toBe("update");
    if (plan.kind !== "update") return;

    // External modification happens after plan, before apply
    const mutated =
      JSON.stringify(
        { mcpServers: { browxai: { command: "/edited-elsewhere", args: [] } } },
        null,
        2,
      ) + "\n";
    writeFileSync(cursorPath, mutated);

    expect(() => applyClientEntryUpdate(plan, { sync: () => undefined })).toThrow(
      ClientConfigChangedError,
    );
    expect(readFileSync(cursorPath, "utf8")).toBe(mutated);
    expect(existsSync(`${cursorPath}.browxai-bak`)).toBe(false);
  });
});
