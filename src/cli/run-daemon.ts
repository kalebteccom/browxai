// MCP socket daemon adapter for `browxai run`: translates engine-blind
// `FlowStepExecutor` operations into browxai MCP tool calls over an already
// connected socket client (`connectDaemon` from `shell-connect.ts`).

import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { failedBeforeDispatch } from "../flow/dispatch.js";
import type { FlowElementBag, FlowStepExecutor } from "../flow/index.js";
import { locatorRole } from "../util/locator-role.js";
import { buildDocument, EXIT, type ContentItem, type ToolResult } from "./shell-result.js";

export class DaemonCapabilityRefusedError extends Error {
  readonly requiredCapability: string;
  constructor(message: string, requiredCapability: string) {
    super(message);
    this.name = "DaemonCapabilityRefusedError";
    this.requiredCapability = requiredCapability;
  }
}

/** A person or an operator policy refused the call. */
export class DaemonPolicyRefusedError extends Error {
  readonly refusalCode: string;
  constructor(message: string, refusalCode: string) {
    super(message);
    this.name = "DaemonPolicyRefusedError";
    this.refusalCode = refusalCode;
  }
}

export class DaemonTransportLostError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DaemonTransportLostError";
  }
}

/** The daemon answered that the call failed. `mayHaveDispatched` is set when the
 *  action or expression may have run all the same. */
export class DaemonToolFailedError extends Error {
  readonly mayHaveDispatched: boolean;
  constructor(message: string, mayHaveDispatched: boolean) {
    super(message);
    this.name = "DaemonToolFailedError";
    this.mayHaveDispatched = mayHaveDispatched;
  }
}

/** Tools that change the page, or may. */
const ACTING_TOOLS: ReadonlySet<string> = new Set([
  "navigate",
  "click",
  "fill",
  "press",
  "hover",
  "select",
  "choose_option",
  "go_back",
  "go_forward",
  "eval_js",
]);

function mayHaveDispatched(tool: string, message: string, data: unknown): boolean {
  if (!ACTING_TOOLS.has(tool)) return false;
  // `choose_option` opens the control before it looks for the option, so a
  // failure to find one says nothing about the first click.
  if (tool === "choose_option") return true;
  const navigation = isRecord(data) ? data["navigation"] : undefined;
  if (isRecord(navigation) && navigation["changed"] === true) return true;
  return !failedBeforeDispatch(message);
}

const NO_ANSWER_CODES: readonly number[] = [ErrorCode.ConnectionClosed, ErrorCode.RequestTimeout];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `selector` as a Playwright expression matching the same set the action tools
 *  resolve it to. `role=r[name="n"]` is resolved there with `getByRole`, which
 *  matches the name as a case-insensitive substring. */
export function countExpression(selector: string): string {
  const s = selector.trim();
  const role = s.match(
    /^role=([a-zA-Z][a-zA-Z0-9-]*)\[name=("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')\]$/,
  );
  if (role) return `role=${locatorRole(role[1]!)}[name*=${role[2]} i]`;
  const roleOnly = s.match(/^role=([a-zA-Z][a-zA-Z0-9-]*)$/);
  return roleOnly ? `role=${locatorRole(roleOnly[1]!)}` : s;
}

async function sendDaemonTool(
  client: Client,
  tool: string,
  args: Record<string, unknown>,
  session: string | undefined,
  timeoutMs: number,
): Promise<ReturnType<typeof buildDocument>> {
  const payload = session !== undefined ? { ...args, session } : args;
  let toolRes: ToolResult;
  try {
    const res = await client.callTool({ name: tool, arguments: payload }, undefined, {
      timeout: timeoutMs,
    });
    const content = (res.content as ContentItem[] | undefined) ?? [];
    toolRes = { isError: res.isError === true, content };
  } catch (err) {
    if (err instanceof McpError && NO_ANSWER_CODES.includes(err.code)) {
      const timedOut = err.code === (ErrorCode.RequestTimeout as number);
      throw new DaemonTransportLostError(
        timedOut
          ? `daemon did not answer "${tool}" within ${timeoutMs} ms`
          : `connection to daemon lost during "${tool}": ${err.message}`,
      );
    }
    const message = err instanceof Error ? err.message : String(err);
    throw new DaemonToolFailedError(message, ACTING_TOOLS.has(tool));
  }
  return buildDocument(toolRes, 0);
}

async function callDaemonTool(
  client: Client,
  tool: string,
  args: Record<string, unknown>,
  session: string | undefined,
  timeoutMs: number,
): Promise<unknown> {
  const built = await sendDaemonTool(client, tool, args, session, timeoutMs);
  if (built.exitCode === EXIT.refused) {
    const data = built.doc.data;
    const cap =
      isRecord(data) && typeof data["requiredCapability"] === "string"
        ? data["requiredCapability"]
        : "unknown";
    const msg =
      isRecord(data) && typeof data["error"] === "string"
        ? data["error"]
        : `tool "${tool}" refused by capability gate (${cap})`;
    throw new DaemonCapabilityRefusedError(msg, cap);
  }
  if (built.exitCode !== EXIT.ok) {
    const data = built.doc.data;
    const msg =
      isRecord(data) && typeof data["error"] === "string"
        ? data["error"]
        : (built.doc.text ?? `tool "${tool}" failed`);
    if (isRecord(data) && typeof data["refusalCode"] === "string") {
      throw new DaemonPolicyRefusedError(msg, data["refusalCode"]);
    }
    throw new DaemonToolFailedError(msg, mayHaveDispatched(tool, msg, data));
  }
  return built.doc.data !== undefined ? built.doc.data : (built.doc.text ?? null);
}

/** Build a `FlowStepExecutor` backed by a connected browxai MCP socket client. */
export function createDaemonFlowExecutor(
  client: Client,
  opts: { readonly session?: string; readonly timeoutMs: number },
): FlowStepExecutor {
  const invoke = (tool: string, args: Record<string, unknown>): Promise<unknown> =>
    callDaemonTool(client, tool, args, opts.session, opts.timeoutMs);

  /** `verify_count` answers `ok:false` with the real count when it is not 1, so
   *  that answer is read here instead of being raised as a failed step. */
  const countLocator: FlowStepExecutor["countLocator"] = async ({ target }) => {
    const args = { selector: countExpression(target.selector), n: 1 };
    const { doc, exitCode } = await sendDaemonTool(
      client,
      "verify_count",
      args,
      opts.session,
      opts.timeoutMs,
    );
    const data = isRecord(doc.data) ? doc.data : {};
    if (data["ok"] === true) return 1;
    const failure = isRecord(data["failure"]) ? data["failure"] : {};
    if (typeof failure["actual"] === "number") return failure["actual"];
    if (exitCode === EXIT.refused) await invoke("verify_count", args);
    const why = [failure["actual"], data["error"], doc.text].find((v) => typeof v === "string");
    throw new Error(
      `could not count the matches of "${target.selector}": ${why ?? "no count returned"}`,
    );
  };

  /** What the last action reported about its target, for the assert that
   *  follows it. */
  let prior: { selector: string; element: Record<string, unknown> } | undefined;
  const act = async (
    tool: string,
    args: Record<string, unknown>,
    selector?: string,
  ): Promise<unknown> => {
    prior = undefined;
    const raw = await invoke(tool, args);
    const element = isRecord(raw) ? raw["element"] : undefined;
    if (selector !== undefined && isRecord(element)) prior = { selector, element };
    return raw;
  };
  const actionState = (selector: string | undefined, displayText: string) => {
    const element =
      prior && (selector === undefined || selector === prior.selector) ? prior.element : {};
    const owner = isRecord(element["ownerControl"]) ? element["ownerControl"] : {};
    const row = isRecord(element["container"]) ? element["container"] : {};
    const changed = owner["changed"];
    const rowText = row["rowText"];
    return {
      ownerControl: {
        displayTextAfter: displayText,
        ...(typeof changed === "boolean" ? { changed } : {}),
      },
      container: typeof rowText === "string" ? { rowText } : {},
    };
  };

  return {
    countLocator,
    navigate: ({ url }) => act("navigate", { url }),
    click: ({ target }) => act("click", { selector: target.selector }, target.selector),
    fill: ({ target, value }) => act("fill", { selector: target.selector, value }, target.selector),
    press: ({ key, target }) =>
      act(
        "press",
        { key, ...(target !== undefined ? { selector: target.selector } : {}) },
        target?.selector,
      ),
    hover: ({ target }) => act("hover", { selector: target.selector }, target.selector),
    select: ({ target, values }) =>
      act("select", { selector: target.selector, values: [...values] }, target.selector),
    waitFor: ({ target, text }) => {
      if (text !== undefined) return invoke("wait_for", { text });
      if (target !== undefined) return invoke("wait_for", { selector: target.selector });
      return invoke("wait_for", {});
    },
    chooseOption: ({ target, option, exact }) =>
      act(
        "choose_option",
        { selector: target.selector, option, ...(exact === false ? { exact } : {}) },
        target.selector,
      ),
    goBack: () => act("go_back", {}),
    goForward: () => act("go_forward", {}),
    extract: async ({ schema, target, scope }) => {
      const args: Record<string, unknown> = { schema };
      if (target !== undefined) {
        args["scope"] = countExpression(target.selector);
      } else if (scope !== undefined) {
        if (/^e\d+$/.test(scope)) args["ref"] = scope;
        else args["scope"] = scope;
      }
      const raw = await invoke("extract", args);
      if (isRecord(raw) && "data" in raw) return raw["data"];
      return raw;
    },
    find: ({ query }) => invoke("find", { query }),
    snapshot: ({ scope }) => invoke("snapshot", scope !== undefined ? { scope } : {}),
    evalJs: async ({ expr }) => {
      const raw = await invoke("eval_js", { expr });
      if (isRecord(raw) && "value" in raw) return raw["value"];
      return raw;
    },
    readElementBag: async ({ target }): Promise<FlowElementBag> => {
      // The element `countLocator` counted, not the selector as written.
      const selector = target !== undefined ? countExpression(target.selector) : "body";
      const raw = await invoke("extract", {
        schema: {
          type: "object",
          properties: {
            displayText: { type: "string", "x-browx-source": { selector, text: true } },
            value: { type: "string", "x-browx-source": { selector, value: true } },
          },
        },
      });
      const data = isRecord(raw) && isRecord(raw["data"]) ? raw["data"] : {};
      const displayText = typeof data["displayText"] === "string" ? data["displayText"] : "";
      const value = typeof data["value"] === "string" ? data["value"] : null;
      return {
        element: {
          displayText,
          value,
          ...actionState(target?.selector, displayText),
        },
      };
    },
  };
}
