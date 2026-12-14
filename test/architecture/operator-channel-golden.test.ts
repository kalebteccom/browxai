// Drift guard for the app's side of the operator channel. Browxai.app owns the
// socket and answers browxai's requests in Swift
// (macos/launcher/status-operator-*.swift), so its copy of the wire rules is
// pinned to golden files under test/fixtures/operator-channel/.
//
// This file holds those files to the TypeScript side: the limits to the
// exported constants, the proofs to `handshakeProof` and `proofMatches`, every
// request frame to `requestFrame` and `classOf`, every answer case to
// `checkAnswer`, each refusal the app sends to an answer `checkAnswer`
// accepts, and every answer the app's prompt alerts send (prompts.json) to an
// answer `checkAnswer` accepts, with no grant. resolved.json holds the
// `resolved` outcomes to the wire doc's list and its notice keys to both
// desktop catalogs. macos/launcher/status-operator-protocol-check.swift (local, not in CI)
// holds the Swift rules to the same files, so neither side drifts without a
// failure.

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  MAX_FRAME_BYTES,
  MAX_GRANT_TTL_SECONDS,
  MIN_TOKEN_LENGTH,
  OPERATOR_PROTOCOL_VERSION,
  checkAnswer,
  handshakeProof,
  proofMatches,
  type AnswerRules,
} from "../../src/helper/operator-protocol.js";
import {
  CLASS_LIMIT,
  MAX_PENDING,
  SESSION_LIMIT,
  classOf,
  requestFrame,
  type OperatorPrompt,
} from "../../src/helper/operator-frames.js";
import {
  MAX_DESKTOP_ID_CHARS,
  MAX_DESKTOP_LIST_ENTRIES,
  checkDesktopListsFrame,
  checkDesktopOpenNoticeFrame,
  desktopOpenNoticeFrame,
} from "../../src/helper/operator-desktop-frames.js";
import { validateDesktopListsUpdate } from "../../src/engine/adapters/desktop/desktop-live-lists.js";
import { DESKTOP_EN } from "../../src/i18n/catalog-desktop-en.js";
import { DESKTOP_ES } from "../../src/i18n/catalog-desktop-es.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const GOLDEN = join(ROOT, "test", "fixtures", "operator-channel");

function golden<T>(name: string): T {
  return JSON.parse(readFileSync(join(GOLDEN, name), "utf8")) as T;
}

type Frame = Record<string, unknown>;

/** Expand golden shorthands:
 *  - `{ "$repeat": s, "times": n, "$prefix"?: p }` -> `(p ?? "") + s.repeat(n)`
 *  - `{ "$seq": prefix, "count": n }` -> `[prefix + 0, ..., prefix + (n - 1)]` */
function expand(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(expand);
  if (typeof value !== "object" || value === null) return value;
  const o = value as Record<string, unknown>;
  if (typeof o.$repeat === "string" && typeof o.times === "number") {
    const prefix = typeof o.$prefix === "string" ? o.$prefix : "";
    return prefix + o.$repeat.repeat(o.times);
  }
  if (typeof o.$seq === "string" && typeof o.count === "number") {
    return Array.from({ length: o.count }, (_, i) => `${o.$seq}${i}`);
  }
  return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, expand(v)]));
}

interface Limits {
  version: number;
  maxFrameBytes: number;
  maxGrantTtlSeconds: number;
  minTokenLength: number;
  maxInputChars: number;
  maxChoices: number;
  maxPending: number;
  maxDesktopListEntries: number;
  maxDesktopIdChars: number;
  classLimit: Record<string, number>;
  sessionLimit: Record<string, number>;
  personOnlyScopes: string[];
}

interface RequestCase {
  name: string;
  id: string;
  createdAt: number;
  ask: { session: string; timeoutMs: number; prompt: OperatorPrompt };
  class: string;
  frame: Frame;
  app: {
    kind: string;
    grantAllowed: boolean;
    refusal: string;
    daemonTimeoutMs: number;
    shownWhenOnlyDesktopAppOpens: boolean;
  };
}

interface AnswerCase {
  name: string;
  rules: AnswerRules;
  frame: Frame;
  expect: Frame;
}

interface PromptCase {
  request: string;
  buttons: string[];
  accessory: string;
  ownerAuthentication: boolean;
  outcomes: Array<{ name: string; press: number | string; answer: Frame }>;
}

interface WireCase {
  name: string;
  frame: Frame;
  expect: { parse: string; decision?: string };
}

interface DesktopListsCase {
  name: string;
  frame: Frame;
  wireOk: boolean;
  macos: { ok: boolean; code?: string };
}

interface DesktopOpenNoticeCase {
  name: string;
  frame: Frame;
  wireOk: boolean;
  macosOk: boolean;
}

const limits = golden<Limits>("limits.json");
const requests = golden<{ cases: RequestCase[] }>("requests.json").cases;
const answers = golden<{ cases: AnswerCase[] }>("answers.json").cases;
const wire = golden<{ cases: WireCase[] }>("wire.json").cases;
const prompts = golden<{ cases: PromptCase[] }>("prompts.json").cases;
const desktopListsCases = golden<{ cases: DesktopListsCase[] }>("desktop-lists.json").cases;
const desktopNoticeCases = golden<{ cases: DesktopOpenNoticeCase[] }>(
  "desktop-open-notice.json",
).cases;

describe("operator channel golden files", () => {
  it("limits match the TypeScript constants", () => {
    expect(limits.version).toBe(OPERATOR_PROTOCOL_VERSION);
    expect(limits.maxFrameBytes).toBe(MAX_FRAME_BYTES);
    expect(limits.maxGrantTtlSeconds).toBe(MAX_GRANT_TTL_SECONDS);
    expect(limits.minTokenLength).toBe(MIN_TOKEN_LENGTH);
    expect(limits.maxPending).toBe(MAX_PENDING);
    expect(limits.maxDesktopListEntries).toBe(MAX_DESKTOP_LIST_ENTRIES);
    expect(limits.maxDesktopIdChars).toBe(MAX_DESKTOP_ID_CHARS);
    expect(limits.classLimit).toEqual(CLASS_LIMIT);
    expect(limits.sessionLimit).toEqual(SESSION_LIMIT);
  });

  it("the input cap is the one checkAnswer enforces", () => {
    const rules: AnswerRules = { answers: ["done", "abort"], humanKind: "input" };
    const at = "y".repeat(limits.maxInputChars);
    expect(checkAnswer(rules, { decision: "done", value: at }).ok).toBe(true);
    expect(checkAnswer(rules, { decision: "done", value: `${at}y` }).ok).toBe(false);
  });

  it("a choice list is cut to maxChoices, and the rest are counted", () => {
    const choices = Array.from({ length: limits.maxChoices + 18 }, (_, i) => `c${i}`);
    const { frame, rules } = requestFrame(
      "req_x",
      {
        session: "s",
        timeoutMs: 1_000,
        mask: (v) => v,
        prompt: { kind: "human", humanKind: "choose", prompt: "p", choices },
      },
      0,
    );
    expect(frame.choices).toHaveLength(limits.maxChoices);
    expect(frame.omittedChoices).toBe(18);
    expect(rules.choiceCount).toBe(limits.maxChoices);
  });

  it("handshake proofs match handshakeProof and proofMatches", () => {
    const h = golden<{
      token: string;
      helloNonce: string;
      daemonNonce: string;
      proofs: { daemon: string; browxai: string };
      matches: Array<{ name: string; expected: string; presented: unknown; matches: boolean }>;
    }>("handshake.json");
    expect(handshakeProof(h.token, "daemon", h.helloNonce, h.daemonNonce)).toBe(h.proofs.daemon);
    expect(handshakeProof(h.token, "browxai", h.helloNonce, h.daemonNonce)).toBe(h.proofs.browxai);
    expect(h.matches.length).toBeGreaterThan(5);
    for (const m of h.matches) {
      expect(proofMatches(m.expected, m.presented ?? undefined), m.name).toBe(m.matches);
    }
  });

  it("every request frame is what requestFrame builds, in the class classOf gives", () => {
    expect(requests.length).toBeGreaterThan(10);
    for (const c of requests) {
      const { frame } = requestFrame(
        c.id,
        {
          session: c.ask.session,
          timeoutMs: c.ask.timeoutMs,
          mask: (v) => v,
          prompt: c.ask.prompt,
        },
        c.createdAt,
      );
      expect(frame, c.name).toEqual(c.frame);
      expect(classOf(c.ask.prompt), c.name).toBe(c.class);
      expect(c.app.daemonTimeoutMs, c.name).toBe(c.ask.timeoutMs);
    }
  });

  it("the person-only scopes never offer a grant on the wire", () => {
    for (const c of requests) {
      if (limits.personOnlyScopes.includes(String(c.frame.scope))) {
        expect(c.frame.grantScopes, c.name).toBeUndefined();
        expect(c.app.grantAllowed, c.name).toBe(false);
      }
    }
    const scopes = new Set(requests.map((c) => c.frame.scope));
    for (const s of limits.personOnlyScopes) expect(scopes.has(s), s).toBe(true);
  });

  it("each refusal the app sends is an answer browxai accepts", () => {
    for (const c of requests) {
      const { rules } = requestFrame(
        c.id,
        {
          session: c.ask.session,
          timeoutMs: c.ask.timeoutMs,
          mask: (v) => v,
          prompt: c.ask.prompt,
        },
        c.createdAt,
      );
      expect(checkAnswer(rules, { decision: c.app.refusal }).ok, c.name).toBe(true);
    }
  });

  it("every answer case gets the checkAnswer result", () => {
    expect(answers.length).toBeGreaterThan(30);
    for (const c of answers) {
      expect(checkAnswer(c.rules, expand(c.frame) as Frame), c.name).toEqual(expand(c.expect));
    }
  });

  it("every answer the app's prompts send is one browxai accepts, with no grant", () => {
    const byName = new Map(requests.map((c) => [c.name, c]));
    for (const c of requests) {
      expect(
        prompts.some((p) => p.request === c.name),
        c.name,
      ).toBe(true);
    }
    for (const p of prompts) {
      const c = byName.get(p.request);
      expect(c, p.request).toBeDefined();
      if (!c) continue;
      const { rules } = requestFrame(
        c.id,
        {
          session: c.ask.session,
          timeoutMs: c.ask.timeoutMs,
          mask: (v) => v,
          prompt: c.ask.prompt,
        },
        c.createdAt,
      );
      if (c.frame.kind === "approval") expect(p.buttons, p.request).toEqual(["Deny", "Allow"]);
      // Owner authentication: every person-only scope, including every
      // `native_desktop_app` prompt (RFC 0025 section 1.3 & Slice P5).
      expect(p.ownerAuthentication, p.request).toBe(
        limits.personOnlyScopes.includes(String(c.frame.scope)),
      );
      expect(p.outcomes.length, p.request).toBeGreaterThan(1);
      for (const o of p.outcomes) {
        const answer = expand(o.answer) as Frame;
        const name = `${p.request}: ${o.name}`;
        expect(answer.grant, name).toBeUndefined();
        const got = checkAnswer(rules, answer);
        expect(got.ok, name).toBe(true);
        if (got.ok) expect(got.grant, name).toBeUndefined();
      }
    }
  });

  it("wire cases are version 1 request objects with the refusal they expect", () => {
    for (const c of wire) {
      expect(c.frame.v, c.name).toBe(OPERATOR_PROTOCOL_VERSION);
      expect(c.frame.type, c.name).toBe("request");
      if (c.expect.parse === "refuse") {
        const offered = Array.isArray(c.frame.answers) ? (c.frame.answers as string[]) : [];
        // A refusal is only ever a decision the frame offered, or the fallback.
        if (offered.length > 0) expect(offered, c.name).toContain(c.expect.decision);
      }
    }
  });

  it("desktop-lists cases match wire and macOS domain validation", () => {
    expect(desktopListsCases.length).toBeGreaterThan(20);
    for (const c of desktopListsCases) {
      const frame = expand(c.frame) as Frame;
      const wireCheck = checkDesktopListsFrame(frame);
      expect(wireCheck.ok, `${c.name} (wire)`).toBe(c.wireOk);
      if (!wireCheck.ok) {
        expect(c.macos.ok, `${c.name} (macos)`).toBe(false);
        expect(wireCheck.code, `${c.name} (wire code)`).toBe(c.macos.code);
        continue;
      }
      const mac = validateDesktopListsUpdate("macos", wireCheck.lists);
      expect(mac.ok, `${c.name} (macos)`).toBe(c.macos.ok);
      if (!mac.ok) {
        expect(mac.code, `${c.name} (macos code)`).toBe(c.macos.code);
      }
    }
  });

  it("desktop-open-notice cases match wire validation and frame builder", () => {
    expect(desktopNoticeCases.length).toBeGreaterThan(10);
    for (const c of desktopNoticeCases) {
      const frame = expand(c.frame) as Frame;
      const wireCheck = checkDesktopOpenNoticeFrame(frame);
      expect(wireCheck.ok, `${c.name} (wire)`).toBe(c.wireOk);
      if (wireCheck.ok) {
        expect(desktopOpenNoticeFrame(wireCheck.notice), `${c.name} (builder)`).toEqual(frame);
      }
    }
  });
});

interface ResolvedCase {
  name: string;
  kind: string;
  outcome: string | null;
  unknown?: boolean;
  cause: string;
  noticeKey: string;
}

describe("operator channel resolved golden", () => {
  const resolved = golden<{ cases: ResolvedCase[] }>("resolved.json").cases;

  it("covers exactly the outcomes the wire doc lists", () => {
    const doc = readFileSync(join(ROOT, "docs", "integrations", "remotxai.md"), "utf8");
    const line = /^- `outcome` is one of (.+)\.$/m.exec(doc)?.[1] ?? "";
    const documented = [...line.matchAll(/`([a-z-]+)`/g)].map((m) => m[1]).sort();
    const known = [...new Set(resolved.filter((c) => !c.unknown).map((c) => c.outcome))].sort();
    expect(documented).toContain("detected");
    expect(known).toEqual(documented);
  });

  it("names a notice line both desktop catalogs carry", () => {
    for (const c of resolved) {
      expect(DESKTOP_EN, c.name).toHaveProperty([c.noticeKey]);
      expect(DESKTOP_ES, c.name).toHaveProperty([c.noticeKey]);
    }
  });

  it("ends only an acknowledge as detected", () => {
    for (const c of resolved) {
      expect(c.cause === "detected", c.name).toBe(
        c.kind === "acknowledge" && c.outcome === "detected",
      );
    }
  });
});
