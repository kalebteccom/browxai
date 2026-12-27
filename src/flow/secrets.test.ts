import { describe, expect, it, vi } from "vitest";
import {
  FlowCompileError,
  FlowInterpolationError,
  FlowRunError,
  SECRET_ALIAS_RE,
  buildMcpFlowDescriptor,
  compileFlowToMcp,
  compileFlowToTs,
  deriveFlowCapabilities,
  evaluateFlowAssert,
  isValidSecretAlias,
  planFlowRun,
  resolveFlowInputs,
  resolveTemplate,
  runFlow,
  validateFlow,
  type FlowDocument,
  type FlowStepExecutor,
} from "./index.js";
import { interpStepTemplate } from "./runner-helpers.js";

const VALID_LOGIN_FLOW: FlowDocument = {
  name: "acme-login",
  description: "Sign into Acme using a registered secret alias",
  locators: {
    user_field: '[data-testid="username"]',
    pass_field: '[data-testid="password"]',
    submit_btn: '[data-testid="submit"]',
  },
  inputs: {
    username: { type: "string", required: true },
    pw: { type: "secret", required: true, description: "Account password" },
    otp: { type: "secret", default: "LOGIN_OTP" },
  },
  steps: [
    { id: "open_1", action: "navigate", value: "https://acme.test/login" },
    { id: "fill_user", action: "fill", target: "$user_field", value: "{{ username }}" },
    { id: "fill_pw", action: "fill", target: "$pass_field", value: "{{ pw }}" },
    { id: "click_submit", action: "click", target: "$submit_btn" },
  ],
};

function makeExecutor(): FlowStepExecutor {
  return {
    navigate: vi.fn(async () => ({ ok: true })),
    click: vi.fn(async () => ({ ok: true })),
    fill: vi.fn(async () => ({ ok: true })),
    press: vi.fn(async () => ({ ok: true })),
    hover: vi.fn(async () => ({ ok: true })),
    select: vi.fn(async () => ({ ok: true })),
    waitFor: vi.fn(async () => ({ ok: true })),
    chooseOption: vi.fn(async () => ({ ok: true })),
    goBack: vi.fn(async () => ({ ok: true })),
    goForward: vi.fn(async () => ({ ok: true })),
    extract: vi.fn(async () => ({})),
    find: vi.fn(async () => ({})),
    snapshot: vi.fn(async () => ""),
    evalJs: vi.fn(async () => null),
    readElementBag: vi.fn(async () => ({ element: { displayText: "", value: null } })),
  };
}

describe("secret alias grammar and interpolation", () => {
  it("accepts only uppercase register_secret aliases and rejects raw secrets without echoing them", () => {
    expect(SECRET_ALIAS_RE.source).toBe("^[A-Z][A-Z0-9_]*$");
    expect(isValidSecretAlias("PASSWORD")).toBe(true);
    expect(isValidSecretAlias("LOGIN_PW_2")).toBe(true);
    expect(isValidSecretAlias("A")).toBe(true);

    const invalidSamples = [
      "SuperSecret!99",
      "password",
      "Login_PW",
      "<LOGIN_PW>",
      "LOGIN PW",
      " LOGIN_PW ",
      "1PASSWORD",
      "_PASSWORD",
      "",
    ];
    for (const sample of invalidSamples) {
      expect(isValidSecretAlias(sample)).toBe(false);
    }
    expect(isValidSecretAlias(123)).toBe(false);
    expect(isValidSecretAlias(true)).toBe(false);
    expect(isValidSecretAlias(null)).toBe(false);

    const rawSecret = "hunter2_NEVER_ECHO_ME";
    const resolved = resolveFlowInputs(
      { pw: { type: "secret", required: true } },
      { pw: rawSecret },
    );
    expect(resolved.ok).toBe(false);
    if (!resolved.ok) {
      expect(resolved.errors[0]!.code).toBe("invalid-secret-alias");
      expect(resolved.errors[0]!.message).toContain("register_secret");
      expect(resolved.errors[0]!.message).not.toContain(rawSecret);
    }

    const bracketed = resolveFlowInputs(
      { pw: { type: "secret", required: true } },
      { pw: "<LOGIN_PW>" },
    );
    expect(bracketed.ok).toBe(false);
    if (!bracketed.ok) {
      expect(bracketed.errors[0]!.code).toBe("invalid-secret-alias");
      expect(bracketed.errors[0]!.message).not.toContain("<LOGIN_PW>");
    }
  });

  it("enforces allowSecret and whole-value invariants in resolveTemplate without echoing invalid values", () => {
    const secrets = new Set(["pw"]);
    expect(
      resolveTemplate("{{ pw }}", { pw: "LOGIN_PW" }, { secretInputs: secrets, allowSecret: true }),
    ).toBe("<LOGIN_PW>");
    expect(
      resolveTemplate(
        "  {{ pw }}  ",
        { pw: "LOGIN_PW" },
        { secretInputs: secrets, allowSecret: true },
      ),
    ).toBe("<LOGIN_PW>");

    // Omitting allowSecret or setting allowSecret: false fails closed.
    expect(() =>
      resolveTemplate("{{ pw }}", { pw: "LOGIN_PW" }, { secretInputs: secrets }),
    ).toThrowError(FlowInterpolationError);
    expect(() =>
      resolveTemplate(
        "{{ pw }}",
        { pw: "LOGIN_PW" },
        { secretInputs: secrets, allowSecret: false },
      ),
    ).toThrowError(FlowInterpolationError);

    // Mixed literals fail closed even when allowSecret is true.
    expect(() =>
      resolveTemplate(
        "Bearer {{ pw }}",
        { pw: "LOGIN_PW" },
        { secretInputs: secrets, allowSecret: true },
      ),
    ).toThrowError(FlowInterpolationError);

    const leakedValue = "raw-password-xyz-999";
    let caughtMsg = "";
    try {
      resolveTemplate(
        "{{ pw }}",
        { pw: leakedValue },
        { secretInputs: secrets, allowSecret: true },
      );
    } catch (err) {
      caughtMsg = err instanceof Error ? err.message : String(err);
    }
    expect(caughtMsg).toContain("register_secret");
    expect(caughtMsg).not.toContain(leakedValue);
  });

  it("allows valid alias defaults on type: secret and rejects raw password defaults without echoing them", () => {
    const ok = validateFlow(VALID_LOGIN_FLOW);
    expect(ok.ok).toBe(true);

    const rawDefault = "MyRawPassword#123";
    const bad = validateFlow({
      name: "bad-default",
      locators: { box: '[data-testid="pw"]' },
      inputs: { pw: { type: "secret", default: rawDefault } },
      steps: [{ id: "f1", action: "fill", target: "$box", value: "{{ pw }}" }],
    });
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.issues[0]!.code).toBe("invalid-secret-alias");
      expect(bad.issues[0]!.message).not.toContain(rawDefault);
    }
  });
});

describe("strict secret sink restriction (secret-input-unsafe-sink)", () => {
  const baseLocators = {
    box: '[data-testid="box"]',
    btn: '[data-testid="btn"]',
    sel: '[data-testid="select"]',
  };

  it("rejects secret placeholders in every non-fill sink and partial fill values", () => {
    const pwFlow = (
      name: string,
      steps: FlowDocument["steps"],
      outputs?: FlowDocument["outputs"],
    ): FlowDocument => ({
      name,
      locators: baseLocators,
      inputs: { pw: { type: "secret", required: true } },
      ...(outputs !== undefined ? { outputs } : {}),
      steps,
    });
    const unsafeCases: Array<{ label: string; doc: FlowDocument }> = [
      {
        label: "navigate url",
        doc: pwFlow("s-nav", [
          { id: "s1", action: "navigate", value: "https://example.com/?p={{ pw }}" },
        ]),
      },
      {
        label: "eval_js expr",
        doc: pwFlow("s-eval", [{ id: "s1", read: "eval_js", expr: "window.x = '{{ pw }}'" }]),
      },
      {
        label: "assert textIncludes",
        doc: pwFlow("s-assert-text", [
          {
            id: "s1",
            action: "assert",
            target: "$box",
            expect: { textIncludes: "{{ pw }}" },
            onFail: "abort",
          },
        ]),
      },
      {
        label: "assert predicate value",
        doc: pwFlow("s-assert-pred", [
          {
            id: "s1",
            action: "assert",
            target: "$box",
            expect: { predicate: { kind: "equals", key: "element.value", value: "{{ pw }}" } },
            onFail: "abort",
          },
        ]),
      },
      {
        label: "assert predicate key",
        doc: pwFlow("s-assert-key", [
          {
            id: "s1",
            action: "assert",
            target: "$box",
            expect: { predicate: { kind: "exists", key: "element.{{ pw }}" } },
            onFail: "abort",
          },
        ]),
      },
      {
        label: "extract schema",
        doc: pwFlow("s-extract", [
          {
            id: "s1",
            read: "extract",
            schema: {
              type: "object",
              properties: {
                a: { type: "string", "x-browx-source": { selector: "[data-k='{{ pw }}']" } },
              },
            },
          },
        ]),
      },
      {
        label: "find query",
        doc: pwFlow("s-find", [{ id: "s1", read: "find", query: "{{ pw }}" }]),
      },
      {
        label: "snapshot scope",
        doc: pwFlow("s-snap", [{ id: "s1", read: "snapshot", scope: "{{ pw }}" }]),
      },
      {
        label: "click value",
        doc: pwFlow("s-click", [{ id: "s1", action: "click", target: "$btn", value: "{{ pw }}" }]),
      },
      {
        label: "select value",
        doc: pwFlow("s-select", [
          { id: "s1", action: "select", target: "$sel", value: "{{ pw }}" },
        ]),
      },
      {
        label: "press value",
        doc: pwFlow("s-press", [{ id: "s1", action: "press", target: "$box", value: "{{ pw }}" }]),
      },
      {
        label: "waitFor value",
        doc: pwFlow("s-wait", [{ id: "s1", action: "waitFor", value: "text:{{ pw }}" }]),
      },
      {
        label: "outputs binding to secret input",
        doc: pwFlow("s-out", [{ id: "s1", action: "navigate", value: "https://example.com" }], {
          leaked: { type: "string", from: "inputs.pw" },
        }),
      },
      {
        label: "outputs binding to secret fill step",
        doc: pwFlow(
          "s-out-fill",
          [{ id: "f1", action: "fill", target: "$box", value: "{{ pw }}" }],
          { leaked: { type: "string", from: "fill.f1" } },
        ),
      },
      {
        label: "fill value with surrounding literal text",
        doc: pwFlow("s-fill-mixed", [
          { id: "f1", action: "fill", target: "$box", value: "Bearer {{ pw }}" },
        ]),
      },
    ];

    for (const { label, doc } of unsafeCases) {
      const res = validateFlow(doc);
      expect(res.ok, `expected "${label}" to fail validation`).toBe(false);
      if (!res.ok) {
        expect(
          res.issues.some((i) => i.code === "secret-input-unsafe-sink"),
          `expected secret-input-unsafe-sink for "${label}", got ${JSON.stringify(res.issues)}`,
        ).toBe(true);
      }
      expect(() => compileFlowToTs(doc), `TS compile should refuse "${label}"`).toThrowError(
        FlowCompileError,
      );
      expect(() => compileFlowToMcp(doc), `MCP compile should refuse "${label}"`).toThrowError(
        FlowCompileError,
      );
    }
  });
  it("fails closed on placeholder-cap and schema-node-cap padding bypass attempts", () => {
    const paddedEval: FlowDocument = {
      name: "cap-eval-bypass",
      inputs: {
        x: { type: "string", default: "ok" },
        pw: { type: "secret", required: true },
      },
      steps: [
        {
          id: "e1",
          read: "eval_js",
          expr: `"${"{{ x }}".repeat(256)}{{ pw }}"`,
        },
      ],
    };
    const evalRes = validateFlow(paddedEval);
    expect(evalRes.ok).toBe(false);
    if (!evalRes.ok) {
      expect(evalRes.issues.some((i) => i.code === "secret-input-unsafe-sink")).toBe(true);
    }

    const paddedProps: Record<string, unknown> = {
      hidden: { type: "string", "x-browx-source": { selector: "[data-k='{{ pw }}']" } },
    };
    for (let i = 0; i < 1030; i += 1) {
      paddedProps[`k${i}`] = "benign";
    }
    const paddedExtract: FlowDocument = {
      name: "cap-schema-bypass",
      inputs: { pw: { type: "secret", required: true } },
      steps: [
        {
          id: "ex1",
          read: "extract",
          schema: { type: "object", properties: paddedProps },
        },
      ],
    };
    const extractRes = validateFlow(paddedExtract);
    expect(extractRes.ok).toBe(false);
    if (!extractRes.ok) {
      expect(extractRes.issues.some((i) => i.code === "secret-input-unsafe-sink")).toBe(true);
    }
  });
});

describe("secret inputs in compilers, runtime defense-in-depth, and direct runner", () => {
  it("refuses standalone TS and MCP compilation with secret-input-requires-daemon while keeping MCP descriptor metadata", () => {
    const validated = validateFlow(VALID_LOGIN_FLOW);
    expect(validated.ok).toBe(true);
    if (validated.ok) {
      expect(deriveFlowCapabilities(validated.flow)).toEqual([
        "navigation",
        "action",
        "read",
        "secrets",
      ]);
    }

    for (const compileFn of [compileFlowToTs, compileFlowToMcp]) {
      let caught: unknown;
      try {
        compileFn(VALID_LOGIN_FLOW);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(FlowCompileError);
      const ce = caught as FlowCompileError;
      expect(ce.code).toBe("secret-input-requires-daemon");
      expect(ce.message).toContain("browxai run");
      expect(ce.message).toContain("browxai serve --socket");
      expect(ce.message).toContain("SecretRegistry");
    }

    const desc = buildMcpFlowDescriptor(VALID_LOGIN_FLOW);
    expect(desc.derivedCapabilities).toEqual(["navigation", "action", "read", "secrets"]);
    expect(desc.inputSchema.properties.pw).toEqual({
      type: "string",
      pattern: "^[A-Z][A-Z0-9_]*$",
      description:
        "Account password (registered secret alias name from register_secret; never pass a raw secret value)",
    });
    expect(desc.inputSchema.properties.otp).toEqual({
      type: "string",
      pattern: "^[A-Z][A-Z0-9_]*$",
      description:
        "Secret alias handle (registered secret alias name from register_secret; never pass a raw secret value)",
      default: "LOGIN_OTP",
    });
  });

  it("blocks secret interpolation at runtime in interpStepTemplate and evaluateFlowAssert", () => {
    const secrets = new Set(["pw"]);
    expect(() =>
      interpStepTemplate("{{ pw }}", { pw: "ACME_PW" }, "nav_1", secrets, false),
    ).toThrowError(FlowRunError);
    expect(() =>
      interpStepTemplate("Bearer {{ pw }}", { pw: "ACME_PW" }, "fill_1", secrets, true),
    ).toThrowError(FlowRunError);

    expect(() =>
      evaluateFlowAssert(
        { textIncludes: "{{ pw }}" },
        { element: { displayText: "<ACME_PW>" } },
        { pw: "ACME_PW" },
        { secretInputs: secrets },
      ),
    ).toThrowError(FlowInterpolationError);
    expect(() =>
      evaluateFlowAssert(
        { predicate: { kind: "equals", key: "element.value", value: "{{ pw }}" } },
        { element: { value: "<ACME_PW>" } },
        { pw: "ACME_PW" },
        { secretInputs: secrets },
      ),
    ).toThrowError(FlowInterpolationError);
  });

  it("enforces secrets capability and alias validation in planFlowRun and runFlow", async () => {
    const plan = planFlowRun(VALID_LOGIN_FLOW, {
      params: { username: "ada", pw: "ACME_PW" },
    });
    expect(plan.derivedCapabilities).toEqual(["navigation", "action", "read", "secrets"]);
    expect(plan.resolvedInputs).toEqual({
      username: "ada",
      pw: "ACME_PW",
      otp: "LOGIN_OTP",
    });

    const executor = makeExecutor();
    const rawPw = "my-cleartext-password-777";
    let badErr: unknown;
    try {
      await runFlow(VALID_LOGIN_FLOW, {
        params: { username: "ada", pw: rawPw },
        executor,
        grantedCapabilities: ["navigation", "action", "read", "secrets"],
      });
    } catch (err) {
      badErr = err;
    }
    expect(badErr).toBeInstanceOf(FlowRunError);
    expect((badErr as FlowRunError).code).toBe("input-resolution-failed");
    expect((badErr as FlowRunError).message).not.toContain(rawPw);
    expect(executor.fill).not.toHaveBeenCalled();

    // Missing secrets capability -> fail closed before step 1.
    await expect(
      runFlow(VALID_LOGIN_FLOW, {
        params: { username: "ada", pw: "ACME_PW" },
        executor,
        grantedCapabilities: ["navigation", "action", "read"],
      }),
    ).rejects.toMatchObject({ code: "capability-refused", missingCapabilities: ["secrets"] });
    expect(executor.navigate).not.toHaveBeenCalled();

    // With secrets capability -> emits <ACME_PW> to fill.
    const res = await runFlow(VALID_LOGIN_FLOW, {
      params: { username: "ada", pw: "ACME_PW" },
      executor,
      grantedCapabilities: ["navigation", "action", "read", "secrets"],
    });
    expect(res.ok).toBe(true);
    expect(executor.fill).toHaveBeenNthCalledWith(1, expect.objectContaining({ value: "ada" }));
    expect(executor.fill).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ value: "<ACME_PW>" }),
    );
  });
});
