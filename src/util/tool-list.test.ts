import { describe, it, expect } from "vitest";
// The core-tool rows come from the tools-layer bootstrap the server imports.
import "../tools/tool-metadata.js";
import { resolveCapabilities } from "./capabilities.js";
import { createToolListing, parseToolList } from "./tool-list.js";
import { CORE_TOOLS, TOOL_CATALOG_TOOL } from "./tool-profile.js";

const caps = (list?: string) => resolveCapabilities({ BROWX_CAPABILITIES: list });

describe("parseToolList", () => {
  it("returns undefined for unset and blank, and the mode otherwise", () => {
    expect(parseToolList(undefined)).toBeUndefined();
    expect(parseToolList("  ")).toBeUndefined();
    expect(parseToolList("all")).toBe("all");
    expect(parseToolList("ENABLED")).toBe("enabled");
  });

  it("throws on anything else, naming the source", () => {
    expect(() => parseToolList("yes")).toThrow(/BROWX_TOOL_LIST: unknown value "yes"/);
    expect(() => parseToolList("yes", "user.toolList")).toThrow(/^user\.toolList: unknown value/);
  });
});

describe("createToolListing", () => {
  it("lists everything in all mode, whatever the capabilities", () => {
    const listing = createToolListing("all", caps());
    expect(listing.isListed("eval_js")).toBe(true);
    expect(listing.isListed("no_such_tool")).toBe(true);
  });

  it("follows the call-time gate for core tools in enabled mode", () => {
    const off = createToolListing("enabled", caps());
    expect(off.isListed("snapshot")).toBe(true);
    expect(off.isListed("open_session")).toBe(true);
    expect(off.isListed("eval_js")).toBe(false);
    expect(off.isListed("network_body")).toBe(false);
    const on = createToolListing("enabled", caps("read,navigation,action,human,eval"));
    expect(on.isListed("eval_js")).toBe(true);
    expect(on.isListed("network_body")).toBe(false);
  });

  it("forgets a plugin tool that was unregistered", () => {
    const listing = createToolListing("enabled", caps(), "core");
    listing.notePluginTool("ns_thing", ["read"]);
    expect(listing.isListed("ns_thing")).toBe(true);
    listing.forgetPluginTool("ns_thing");
    expect(listing.isListed("ns_thing")).toBe(false);
  });

  it("applies the declared capability of a plugin tool", () => {
    const listing = createToolListing("enabled", caps());
    listing.notePluginTool("ns_read_thing", ["read"]);
    listing.notePluginTool("ns_eval_thing", ["eval"]);
    listing.notePluginTool("ns_plain_thing", []);
    expect(listing.isListed("ns_read_thing")).toBe(true);
    expect(listing.isListed("ns_eval_thing")).toBe(false);
    expect(listing.isListed("ns_plain_thing")).toBe(true);
    const withEval = createToolListing("enabled", caps("read,navigation,action,human,eval"));
    withEval.notePluginTool("ns_eval_thing", ["eval"]);
    expect(withEval.isListed("ns_eval_thing")).toBe(true);
  });
});

describe("createToolListing with the core profile", () => {
  it("lists the core tools, the discovery tool and nothing else of the core surface", () => {
    const listing = createToolListing("all", caps(), "core");
    expect(listing.profile).toBe("core");
    for (const name of CORE_TOOLS) expect(listing.isListed(name)).toBe(true);
    expect(listing.isListed(TOOL_CATALOG_TOOL)).toBe(true);
    expect(listing.isListed("open_session")).toBe(false);
    expect(listing.isListed("eval_js")).toBe(false);
    expect(listing.isListed("get_config")).toBe(false);
  });

  it("keeps plugin tools listed, whatever the profile", () => {
    const listing = createToolListing("all", caps(), "core");
    listing.notePluginTool("ns_thing", ["eval"]);
    expect(listing.isListed("ns_thing")).toBe(true);
  });

  it("applies the capability filter first: a plugin tool with its capability off stays out under enabled", () => {
    const listing = createToolListing("enabled", caps(), "core");
    listing.notePluginTool("ns_eval_thing", ["eval"]);
    listing.notePluginTool("ns_plain_thing", []);
    expect(listing.isListed("ns_eval_thing")).toBe(false);
    expect(listing.isListed("ns_plain_thing")).toBe(true);
  });

  it("with toolList all, keeps a core tool whose capability is off", () => {
    // With only `read` on, `click` (an `action` tool) has its capability off.
    const readOnly = caps("read");
    const all = createToolListing("all", readOnly, "core");
    const enabled = createToolListing("enabled", readOnly, "core");
    expect(all.isListed("click")).toBe(true);
    expect(enabled.isListed("click")).toBe(false);
    expect(enabled.isListed("snapshot")).toBe(true);
  });

  it("changes nothing under the full profile", () => {
    const full = createToolListing("all", caps(), "full");
    const unset = createToolListing("all", caps());
    for (const name of ["eval_js", "open_session", "click", "no_such_tool"]) {
      expect(full.isListed(name)).toBe(true);
      expect(unset.isListed(name)).toBe(true);
    }
  });

  it("applies the same narrow tool set and capability filter under agy-compact", () => {
    const readOnly = caps("read");
    const compact = createToolListing("enabled", readOnly, "agy-compact");
    compact.notePluginTool("ns.eval_thing", ["eval"]);
    compact.notePluginTool("ns.plain_thing", []);
    expect(compact.profile).toBe("agy-compact");
    expect(compact.isListed("snapshot")).toBe(true);
    expect(compact.isListed("click")).toBe(false);
    expect(compact.isListed("open_session")).toBe(false);
    expect(compact.isListed(TOOL_CATALOG_TOOL)).toBe(true);
    expect(compact.isListed("ns.eval_thing")).toBe(false);
    expect(compact.isListed("ns.plain_thing")).toBe(true);
  });
});

describe("createToolListing load (lazy loading)", () => {
  it("adds a runnable tool the profile left out, and tells each listener once", () => {
    const listing = createToolListing("enabled", caps(), "core");
    const heard: string[] = [];
    listing.onChange(() => heard.push("a"));
    listing.onChange(() => heard.push("b"));
    expect(listing.isListed("get_config")).toBe(false);
    expect(listing.load(["get_config", "get_config"])).toEqual(["get_config"]);
    expect(listing.isListed("get_config")).toBe(true);
    expect(heard).toEqual(["a", "b"]);
  });

  it("returns nothing and tells no one when every tool is already listed", () => {
    const listing = createToolListing("enabled", caps(), "core");
    let heard = 0;
    listing.onChange(() => heard++);
    expect(listing.load(["snapshot", TOOL_CATALOG_TOOL])).toEqual([]);
    expect(heard).toBe(0);
  });

  it("refuses a tool whose capability is off and loads none of the batch, in either toolList mode", () => {
    for (const mode of ["enabled", "all"] as const) {
      const listing = createToolListing(mode, caps(), "core");
      let heard = 0;
      listing.onChange(() => heard++);
      expect(listing.isRunnable("eval_js")).toBe(false);
      expect(() => listing.load(["get_config", "eval_js"])).toThrow(/eval_js/);
      expect(listing.isListed("eval_js")).toBe(false);
      expect(listing.isListed("get_config")).toBe(false);
      expect(heard).toBe(0);
    }
  });

  it("refuses a plugin tool whose declared capability is off", () => {
    const listing = createToolListing("enabled", caps(), "core");
    listing.notePluginTool("ns.eval_thing", ["eval"]);
    expect(listing.isRunnable("ns.eval_thing")).toBe(false);
    expect(() => listing.load(["ns.eval_thing"])).toThrow(/ns\.eval_thing/);
  });

  it("needs every capability a plugin tool declared, as the plugin gate does", () => {
    const listing = createToolListing("enabled", caps(), "core");
    listing.notePluginTool("ns.two", ["read", "eval"]);
    listing.notePluginTool("ns.one", ["read"]);
    expect(listing.isRunnable("ns.two")).toBe(false);
    expect(listing.isListed("ns.two")).toBe(false);
    expect(listing.isRunnable("ns.one")).toBe(true);
    const withEval = createToolListing(
      "enabled",
      caps("read,navigation,action,human,eval"),
      "core",
    );
    withEval.notePluginTool("ns.two", ["read", "eval"]);
    expect(withEval.isRunnable("ns.two")).toBe(true);
  });

  it("loads a tool whose capability is on at start", () => {
    const listing = createToolListing("enabled", caps("read,navigation,action,human,eval"), "core");
    expect(listing.isLoaded("eval_js")).toBe(false);
    expect(listing.load(["eval_js"])).toEqual(["eval_js"]);
    expect(listing.isListed("eval_js")).toBe(true);
    expect(listing.isLoaded("eval_js")).toBe(true);
    expect(listing.isLoaded("snapshot")).toBe(false);
  });

  it("stops telling a listener after it unsubscribes, and keeps telling the rest when one throws", () => {
    const listing = createToolListing("enabled", caps(), "core");
    let kept = 0;
    let dropped = 0;
    listing.onChange(() => {
      throw new Error("client gone");
    });
    const off = listing.onChange(() => dropped++);
    listing.onChange(() => kept++);
    off();
    listing.load(["get_config"]);
    expect(dropped).toBe(0);
    expect(kept).toBe(1);
  });
});
