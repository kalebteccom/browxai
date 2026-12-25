// ESLint flat-config for browxai.
//
// Style + lint baseline. Load-bearing rules ship as `error` from day one;
// noisier rules ship as `warn` and get promoted in a follow-up phase that
// converges to zero warns. Two custom rules are wired here:
//
//   - tracker-id ban — comments must not contain project-management IDs
//     ("W-" + letter + digit, Round-N, ask-#-N, JIRA-style, LINEAR-style,
//     GEN-N, T-N, "R" + digits + "-#" + digits). These are PM artifacts,
//     not code context — they rot, mean nothing to a future reader, and
//     belong in the commit/PR body. Comments should state the actual
//     reason.
//
//   - page-eval-stringified-arrow — flags page.evaluate() / evaluateHandle()
//     / evaluateAll() called with a TemplateLiteral or string Literal.
//     Caught the dom_export + element_export root-cause class: stringified
//     arrows lose the closure, capture nothing, and silently mis-evaluate.
//     Use a function-expression argument instead.
//
// Both ship as `error`; both have zero violations in the current tree.

import js from "@eslint/js";
import tseslint from "typescript-eslint";
import importPlugin from "eslint-plugin-import-x";
import globals from "globals";

const TRACKER_ID_PATTERN =
  "\\b(W-[A-Z]\\d+|Round-?\\d+|ask\\s*#\\d+|TICKET-\\d+|JIRA-\\d+|LINEAR-\\d+|GEN-\\d+|T-\\d+|R-\\d+|R\\d+-#\\d+)\\b";

// Custom rule: ban tracker-style IDs in comments.
const noTrackerIdsInComments = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow project-management tracker IDs in comments (W- / Round / ask / JIRA / LINEAR / GEN / T / R- / Rnd-# style).",
    },
    schema: [],
    messages: {
      trackerId:
        'Tracker IDs (W-/Round-/ask #/JIRA-/LINEAR-/GEN-/T-/R-style) do not belong in code comments — they are project-management artifacts that rot and mean nothing to a future reader. State the actual reason instead. (Matched: "{{ match }}")',
    },
  },
  create(context) {
    const re = new RegExp(TRACKER_ID_PATTERN);
    return {
      Program() {
        const sourceCode = context.sourceCode ?? context.getSourceCode();
        for (const comment of sourceCode.getAllComments()) {
          const m = comment.value.match(re);
          if (m) {
            context.report({
              loc: comment.loc,
              messageId: "trackerId",
              data: { match: m[0] },
            });
          }
        }
      },
    };
  },
};

// Custom rule: flag page.evaluate(`...`) / page.evaluate("...") — stringified
// arrows / strings as the first arg are the foot-gun we keep hitting.
const noPageEvalStringifiedArrow = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow string / template-literal first arg to page.evaluate / evaluateHandle / evaluateAll — pass a function instead.",
    },
    schema: [],
    messages: {
      stringified:
        "page.{{ name }}() called with a {{ kind }} first argument. Stringified arrows lose their closure and execute as opaque source — pass a function expression instead and forward captured values via the second argument.",
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        const callee = node.callee;
        if (callee.type !== "MemberExpression" || !callee.property) return;
        const name = callee.property.name;
        if (name !== "evaluate" && name !== "evaluateHandle" && name !== "evaluateAll") {
          return;
        }
        const first = node.arguments[0];
        if (!first) return;
        if (first.type === "TemplateLiteral") {
          context.report({
            node: first,
            messageId: "stringified",
            data: { name, kind: "template literal" },
          });
        } else if (first.type === "Literal" && typeof first.value === "string") {
          context.report({
            node: first,
            messageId: "stringified",
            data: { name, kind: "string literal" },
          });
        }
      },
    };
  },
};

// RFC 0004 L1 (the closed core). Custom rule: ban branching on an EngineKind
// string literal — `engine === "safari"`, `session.engine !== "chromium"`,
// `case "webkit":` — outside the engine-select layer. Engine dispatch belongs in
// the EngineRegistry (post-D1) and the capability-driven substrate selectors, not
// scattered through handlers; an eighth engine must be a new adapter behind the
// port, never an edit to 5-8 existing files. Mirrors the existing custom-rule
// idiom (meta.type "problem", schema [], create(context) visitor).
const ENGINE_KINDS = [
  "chromium",
  "firefox",
  "webkit",
  "android",
  "safari",
  "ios-app",
  "android-app",
  "electron",
  "macos-app",
  "windows-app",
  "linux-app",
];

// Files whose single responsibility IS engine selection — engine literals are the
// point there, not a leak. select.ts / capabilities.ts / registry.ts (post-D1)
// are FILES (anchored with `\.ts$`); adapters/ is a DIRECTORY (prefix).
//
// RATCHET (RFC 0009 P1): `src/page/snapshot-substrate-select.ts` and
// `src/page/network-substrate-select.ts` left this list. Both branched on
// `session.engine === "safari"`, which was a second spelling of
// `caps.subInterfaces.has("page")` — the fact RFC 0004 D5 already declares. They
// now read the declaration through `engineDeclares`, so the literal is gone and
// the exemption with it. An entry comes off this list in the phase that removes
// its last literal; putting one back is an RFC amendment with a written reason,
// never an inline disable (the §7 meta-rule).
function normalizeFilename(context) {
  return (context.filename ?? context.getFilename()).replaceAll("\\", "/");
}

const ENGINE_SELECT_ALLOWLIST = [
  /src\/engine\/(registry|select|capabilities)\.ts$/,
  /src\/engine\/adapters\//,
  // launch-options.ts is the engine-launch layer (called only by the
  // adapters/<engine>.engine.ts modules): the `engine !== "chromium"` branch
  // chooses the Chromium-only `--disable-web-security` flag form vs the Firefox
  // prefs path — launch-shaping that is legitimately engine-aware, the same role
  // as the select / adapter files. (RFC 0004 P1.)
  /src\/session\/launch-options\.ts$/,
];

const noEngineLiteralBranches = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow branching on an EngineKind string literal outside the engine-select layer. " +
        "Engine dispatch belongs in the EngineRegistry / substrate selectors, not in handlers.",
    },
    schema: [],
    messages: {
      engineLiteral:
        'Engine dispatch on the literal "{{ engine }}" does not belong here. A handler must be ' +
        "engine-agnostic: route through the capability substrates (actionsFor / captureFor / " +
        "snapshotSubstrateFor / networkSubstrateFor) or the EngineRegistry, never an " +
        '`engine === "{{ engine }}"` branch. See architecture-principles.md §4 and RFC 0004 L1.',
    },
  },
  create(context) {
    const filename = normalizeFilename(context);
    if (ENGINE_SELECT_ALLOWLIST.some((re) => re.test(filename))) return {};

    const flagIfEngineLiteral = (node, literalNode) => {
      if (
        literalNode &&
        literalNode.type === "Literal" &&
        typeof literalNode.value === "string" &&
        ENGINE_KINDS.includes(literalNode.value)
      ) {
        context.report({
          node,
          messageId: "engineLiteral",
          data: { engine: literalNode.value },
        });
      }
    };

    return {
      // `x === "safari"`, `x !== "firefox"`
      BinaryExpression(node) {
        if (node.operator !== "===" && node.operator !== "!==") return;
        flagIfEngineLiteral(node, node.right);
        flagIfEngineLiteral(node, node.left);
      },
      // `case "webkit":`
      SwitchCase(node) {
        flagIfEngineLiteral(node, node.test);
      },
    };
  },
};

// RFC 0004 L3 (one reason to change) at the gate. Custom rule: ban inlined
// capability-gate logic — `caps.enabled.has(...)`, `capabilities.includes(...)`,
// and direct reads of the TOOL_CAPABILITY map — outside the gate's home files.
// The security decision is centralized in ToolHost.gateCheck / engineGate; a
// handler that scatters its own gate logic breaks SRP and the audit surface. The
// rule keys on the member-chain ROOT being `caps`/`capabilities` (so `host.caps…`,
// rooted at `host`, is untouched) and on the `TOOL_CAPABILITY` identifier.
const GATE_OWNER_ALLOWLIST = [
  /src\/tools\/host(-build)?\.ts$/,
  /src\/util\/capabilities\.ts$/,
  /src\/engine\/tool-gate\.ts$/,
  // sub-interface.ts is the ONE reader of `EngineCapabilities.subInterfaces`
  // (RFC 0009 P1). Centralising that read is the same move this rule enforces:
  // the declaration is consulted in one place and everything else calls
  // `engineDeclares(...)`. tool-gate.ts, already on this list, is now one of its
  // callers rather than a second reader.
  /src\/engine\/sub-interface\.ts$/,
];

const noInlinedCapabilityChecks = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow inlined capability-gate logic in handlers. Route through " +
        "ToolHost.gateCheck (capability dimension) / ToolHost.engineGate (engine dimension).",
    },
    schema: [],
    messages: {
      inlined:
        "Inlined capability check ('{{ snippet }}'). The gate is centralized: call " +
        "`const g = gateCheck(toolName); if (g) return g;` (or `engineGate` for the engine " +
        "dimension) at the top of the handler. Scattered gate logic breaks SRP and the audit " +
        "surface. See code-quality.md SOLID §, RFC 0004 L3.",
    },
  },
  create(context) {
    const filename = normalizeFilename(context);
    if (GATE_OWNER_ALLOWLIST.some((re) => re.test(filename))) return {};

    const CAP_OBJECTS = new Set(["caps", "capabilities"]);
    const CAP_METHODS = new Set(["has", "includes"]);

    return {
      // caps.enabled.has(...) / capabilities.includes(...)
      CallExpression(node) {
        const callee = node.callee;
        if (callee.type !== "MemberExpression") return;
        if (!callee.property || !CAP_METHODS.has(callee.property.name)) return;
        // Walk the member chain to its root.
        let root = callee.object;
        while (root.type === "MemberExpression") root = root.object;
        if (root.type === "Identifier" && CAP_OBJECTS.has(root.name)) {
          context.report({
            node,
            messageId: "inlined",
            data: { snippet: context.sourceCode.getText(node).slice(0, 48) },
          });
        }
      },
      // direct read of the TOOL_CAPABILITY map outside the gate owners
      Identifier(node) {
        if (node.name === "TOOL_CAPABILITY") {
          context.report({ node, messageId: "inlined", data: { snippet: "TOOL_CAPABILITY" } });
        }
      },
    };
  },
};

// RFC 0004 D11 (function-size budget) — registration-aware variant of the
// built-in `max-lines-per-function`. Two narrow, named categories of function
// are inherently large for structural reasons and are exempted by an auditable
// name pattern (never a file-level `off`):
//
//   1. The `registerXxxTools(host)` wrappers — description-string-dominated
//      scaffolding: each is a flat sequence of
//      `host.register(name, { description: "…long help text…", inputSchema }, handler)`
//      calls. Splitting one to hit the 70-line ceiling would (a) fragment a
//      single cohesive registration surface, and (b) risk reordering the
//      `register` calls — which perturbs the `coreToolNames` registration-order
//      snapshot (plugin-runtime.ts) the P3 behavior-preservation oracle pins.
//      Matched by /^register[A-Z]\w*Tools$/.
//
//   2. The page-evaluate function literals — uppercase `*_FN` constants passed
//      whole to `page.evaluate(fn, args)` (e.g. PAGE_CAPTURE_FN, PAGE_WALK_FN,
//      PAGE_DETECT_FN, SUBTREE_DISCOVERY_FN). Playwright serializes the ENTIRE
//      function source and re-evaluates it in the browser realm, so it MUST be
//      self-contained: any helper it factors out has to be a nested declaration
//      (a module-scope helper would be lost on serialization). The function's
//      own line count therefore necessarily includes its helpers — it cannot be
//      reduced by extraction without breaking the serialization contract. The
//      page-eval foot-gun this convention guards against is exactly what the
//      `no-page-eval-stringified-arrow` rule enforces. Matched by /^[A-Z][A-Z0-9_]*_FN$/.
//
// Every OTHER function — handler bodies, ordinary helpers, page logic — is
// budgeted normally, so an oversized handler still warns. This is the §7
// reviewable-config escape valve, implemented as a rule (auditable: only the two
// named categories are skipped) rather than a blanket disable.
const REGISTRATION_WRAPPER_RE = /^register[A-Z]\w*Tools$/;
const PAGE_EVAL_LITERAL_RE = /^[A-Z][A-Z0-9_]*_FN$/;

function functionName(node) {
  if (node.id && node.id.name) return node.id.name;
  const parent = node.parent;
  if (parent && parent.type === "VariableDeclarator" && parent.id.type === "Identifier") {
    return parent.id.name;
  }
  if (parent && parent.type === "Property" && parent.key && parent.key.type === "Identifier") {
    return parent.key.name;
  }
  return null;
}

function countFunctionLines(node, sourceCode, { skipBlankLines, skipComments }) {
  const lines = sourceCode.lines;
  const start = node.loc.start.line;
  const end = node.loc.end.line;
  const commentLines = new Set();
  if (skipComments) {
    for (const c of sourceCode.getAllComments()) {
      for (let l = c.loc.start.line; l <= c.loc.end.line; l++) commentLines.add(l);
    }
  }
  let count = 0;
  for (let l = start; l <= end; l++) {
    const text = lines[l - 1] ?? "";
    if (skipBlankLines && text.trim() === "") continue;
    if (
      skipComments &&
      commentLines.has(l) &&
      text.replace(/\/\/.*$|\/\*.*$|^\s*\*.*$/g, "").trim() === ""
    ) {
      continue;
    }
    count++;
  }
  return count;
}

const maxLinesPerFunctionRegistrationAware = {
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Like max-lines-per-function, but exempts the register*Tools registration " +
        "wrappers (description-string-dominated scaffolding per RFC 0004 §7).",
    },
    schema: [
      {
        type: "object",
        properties: {
          max: { type: "integer", minimum: 0 },
          skipBlankLines: { type: "boolean" },
          skipComments: { type: "boolean" },
        },
        additionalProperties: false,
      },
    ],
    messages: {
      tooLong: "{{ name }} has too many lines ({{ count }}). Maximum allowed is {{ max }}.",
    },
  },
  create(context) {
    const opts = context.options[0] ?? {};
    const max = opts.max ?? 70;
    const skipBlankLines = opts.skipBlankLines ?? false;
    const skipComments = opts.skipComments ?? false;
    const sourceCode = context.sourceCode ?? context.getSourceCode();

    function check(node) {
      const name = functionName(node);
      if (name && REGISTRATION_WRAPPER_RE.test(name)) return; // exempt register*Tools wrappers
      if (name && PAGE_EVAL_LITERAL_RE.test(name)) return; // exempt page-evaluate *_FN literals
      const count = countFunctionLines(node, sourceCode, { skipBlankLines, skipComments });
      if (count > max) {
        const label = name ? `Function '${name}'` : "Function";
        context.report({
          node,
          messageId: "tooLong",
          data: { name: label, count, max },
        });
      }
    }

    return {
      FunctionDeclaration: check,
      FunctionExpression: check,
      ArrowFunctionExpression: check,
    };
  },
};

// RFC 0004 D11 (function-complexity budget) — registration-aware variant of the
// built-in `complexity` rule, the cyclomatic-complexity sibling of
// `max-lines-per-function-registration-aware` above. It exempts the SAME two
// name-matched categories (the `register*Tools` wrappers and the page-evaluate
// `*_FN` literals) for the SAME structural reason: a page-evaluate function is
// serialized whole and re-evaluated in the browser realm, so it must be
// self-contained — its decision points (the per-shim global-fallback `??`
// chains, the DataTransfer / DragEvent capability probes, the older-browser
// fallback branches) cannot be factored into module-scope helpers without
// breaking the serialization contract the `no-page-eval-stringified-arrow` rule
// guards. Its complexity is therefore irreducible by extraction. Every OTHER
// function is budgeted normally, so an over-branchy handler still warns. This is
// the §7 reviewable-config escape valve, implemented as a rule (auditable: only
// the two named categories are skipped) rather than a blanket `complexity: off`.
//
// The decision-point set mirrors ESLint's built-in `complexity` exactly so the
// two agree on every non-exempt function: the function entry counts 1, then +1
// for each `if`, `for` / `for-in` / `for-of`, `while`, `do-while`, `case` with a
// test (not `default`), `catch`, `&&` / `||` / `??`, ternary `?:`, the
// short-circuit assignments `&&=` / `||=` / `??=`, and each optional-chaining
// `?.`. Nested functions are NOT descended into — each function owns its own
// score, exactly as the built-in scopes it.
const COMPLEXITY_DECISION_VISITORS = new Set([
  "IfStatement",
  "ForStatement",
  "ForInStatement",
  "ForOfStatement",
  "WhileStatement",
  "DoWhileStatement",
  "CatchClause",
  "ConditionalExpression",
]);
const NESTED_FUNCTION_TYPES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
]);

function countComplexity(fnNode, sourceCode) {
  const visitorKeys = sourceCode.visitorKeys;
  let complexity = 1; // function entry
  const walk = (node, isRoot) => {
    if (!node || typeof node.type !== "string") return;
    // Stop at a nested function boundary — it gets its own complexity score,
    // exactly as the built-in `complexity` rule scopes each function.
    if (!isRoot && NESTED_FUNCTION_TYPES.has(node.type)) return;
    if (COMPLEXITY_DECISION_VISITORS.has(node.type)) {
      complexity++;
    } else if (node.type === "SwitchCase") {
      if (node.test) complexity++; // `case x:` counts; bare `default:` does not
    } else if (node.type === "LogicalExpression") {
      // `&&`, `||`, `??` are all short-circuit decision points.
      complexity++;
    } else if (
      node.type === "AssignmentExpression" &&
      (node.operator === "&&=" || node.operator === "||=" || node.operator === "??=")
    ) {
      complexity++;
    } else if (
      (node.type === "MemberExpression" ||
        node.type === "CallExpression" ||
        node.type === "Property") &&
      node.optional === true
    ) {
      complexity++; // optional chaining `?.`
    }
    const keys = visitorKeys[node.type] ?? [];
    for (const key of keys) {
      const child = node[key];
      if (Array.isArray(child)) {
        for (const c of child) if (c && typeof c.type === "string") walk(c, false);
      } else if (child && typeof child.type === "string") {
        walk(child, false);
      }
    }
  };
  walk(fnNode, true);
  return complexity;
}

const complexityRegistrationAware = {
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Like the built-in `complexity`, but exempts the register*Tools registration " +
        "wrappers and the page-evaluate *_FN literals (serialized-whole, irreducible " +
        "by extraction) per RFC 0004 §7.",
    },
    schema: [
      {
        type: "object",
        properties: {
          max: { type: "integer", minimum: 0 },
        },
        additionalProperties: false,
      },
    ],
    messages: {
      tooComplex: "{{ name }} has a complexity of {{ complexity }}. Maximum allowed is {{ max }}.",
    },
  },
  create(context) {
    const opts = context.options[0] ?? {};
    const max = opts.max ?? 15;
    const sourceCode = context.sourceCode ?? context.getSourceCode();

    function check(node) {
      const name = functionName(node);
      if (name && REGISTRATION_WRAPPER_RE.test(name)) return; // exempt register*Tools wrappers
      if (name && PAGE_EVAL_LITERAL_RE.test(name)) return; // exempt page-evaluate *_FN literals
      const complexity = countComplexity(node, sourceCode);
      if (complexity > max) {
        const label = name ? `Function '${name}'` : "Function";
        context.report({
          node,
          messageId: "tooComplex",
          data: { name: label, complexity, max },
        });
      }
    }

    return {
      FunctionDeclaration: check,
      FunctionExpression: check,
      ArrowFunctionExpression: check,
    };
  },
};

// RFC 0004 L7 (bounded everything), BEST-EFFORT / ADVISORY. Custom rule: flag a
// `while` / `for` (classic) / `for…of` / `do-while` loop that has NEITHER an
// obvious counter-comparison test (`i < N`, `i < arr.length`) NOR a nearby
// cap/bound/limit/max/guard comment. A linter cannot prove termination (halting
// problem), so this rule is honestly advisory — it ships `warn`, NEVER `error`
// (0004-05 §1.3), and exists to FORCE A HUMAN DECISION at the loop ("state the
// bound, and assert it"), not to verify the bound. Same "make the author state
// the bound" posture as the tracker-id rule. A counted `for (let i = 0; i < n;
// i++)` passes; `for (;;)`, `for (; cond;)`, and an uncommented `for…of`/`while`
// warn. Mirrors the existing custom-rule idiom (meta/schema/create visitor).
const NO_BOUND_COMMENT = /\b(cap|bound|bounded|limit|max|guard)\b/i;

const boundedResource = {
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Flag potentially-unbounded loops (while / for / for-of / do-while without an explicit " +
        "counter bound) that lack a nearby cap/bound comment. Best-effort: prompts the author to " +
        "state the bound. Advisory (warn), never error — a linter cannot prove termination.",
    },
    schema: [],
    messages: {
      unbounded:
        "This loop has no obvious counter bound and no cap/bound comment nearby. L7 (bounded " +
        "everything) requires an explicit, tested bound on every loop, ring, and wait — even a " +
        "`while (true)` ring needs a `// cap: N` and a break. State the bound in a comment (and " +
        "assert it with invariant(), and pin it with a bounded-resource test), or rewrite as a " +
        "counted loop. Advisory: this is a prompt for a human decision, not a proof.",
    },
  },
  create(context) {
    const sourceCode = context.sourceCode ?? context.getSourceCode();
    const hasNearbyBoundComment = (node) => {
      const before = sourceCode.getCommentsBefore(node);
      const inside = sourceCode.getCommentsInside(node);
      return [...before, ...inside].some((c) => NO_BOUND_COMMENT.test(c.value));
    };
    const looksCounted = (test) =>
      test && test.type === "BinaryExpression" && ["<", "<=", ">", ">="].includes(test.operator);

    const check = (node) => {
      // `node.test` exists on For/While/DoWhile (null for `for(;;)` ⇒ flagged).
      if (node.test && looksCounted(node.test)) return; // counted for/while — fine
      if (hasNearbyBoundComment(node)) return; // author declared the bound
      context.report({ node, messageId: "unbounded" });
    };
    // Scoped to the GENUINELY-unbounded loop forms — `while` / `do-while` /
    // classic `for` whose condition is not a counter comparison (`while (cond)`,
    // `for (;;)`, `for (; cond;)`). These are the real L7 hazard: a `while (true)`
    // ring, an uncounted poll. `for…of` / `for…in` iterate a FINITE collection by
    // construction (the iterable's own length is the bound), so flagging every
    // uncommented `for…of` is noise that drowns the signal — it is deliberately
    // omitted here. (Deviation from 0004-05 §1.3's literal `ForOfStatement` visitor,
    // recorded in the P5 report: the rule stays advisory and best-effort; narrowing
    // it to the unbounded forms keeps it a USEFUL prompt rather than 200 false
    // positives on finite-collection iteration. A `for…of` over a potentially
    // unbounded stream still warrants a `// cap:` comment + a bounded-resource test,
    // by code-review/the architecture-fitness-auditor, not this heuristic.)
    return {
      WhileStatement: check,
      DoWhileStatement: check,
      ForStatement: check,
    };
  },
};

const browxaiLocal = {
  rules: {
    "no-tracker-ids-in-comments": noTrackerIdsInComments,
    "no-page-eval-stringified-arrow": noPageEvalStringifiedArrow,
    "no-engine-literal-branches": noEngineLiteralBranches, // L1
    "no-inlined-capability-checks": noInlinedCapabilityChecks, // L3 (gate centralization)
    "bounded-resource": boundedResource, // L7 (best-effort, advisory warn)
    "max-lines-per-function-registration-aware": maxLinesPerFunctionRegistrationAware,
    "complexity-registration-aware": complexityRegistrationAware,
  },
};

export default tseslint.config(
  {
    ignores: [
      "dist/**",
      "packages/*/dist/**",
      "packages/plugins/*/dist/**",
      "node_modules/**",
      "coverage/**",
      "artifacts/**",
      "website/**",
      // The agentic capability-testbed is a non-CI test app + harness driven on
      // demand (Full Report > Diagnose > Fix). It is app/harness code with its
      // own tsconfig — not browxai source under the architecture budgets / custom
      // rules — so it is excluded from `pnpm lint`.
      "packages/capability-testbed/**",
      "**/*.generated.*",
      ".claude/**",
      // Reproducible probe artifacts — standalone Node scripts (console output,
      // exploratory locals); they are reference material, not source.
      "docs/rfcs/references/safari-probe/**",
    ],
  },
  js.configs.recommended,
  // Base JS/non-TS rules — no type-aware rules here so .js/.mjs/.cjs lint.
  {
    files: ["**/*.{js,mjs,cjs}"],
    plugins: {
      "import-x": importPlugin,
      "browxai-local": browxaiLocal,
    },
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "module",
      globals: { ...globals.node },
    },
    rules: {
      "no-console": ["warn", { allow: ["error", "warn"] }],
      "import-x/no-duplicates": "error",
      "browxai-local/no-tracker-ids-in-comments": "error",
      "browxai-local/no-page-eval-stringified-arrow": "error",
      // RFC 0004 architecture guardrails. P0 lands them at `error` but
      // scoped to NEW violations only — the known-debt files P1/P2 clean up
      // are turned OFF in a dedicated override block below. A new literal /
      // inlined gate in any other file errors immediately.
      "browxai-local/no-engine-literal-branches": "error", // -> whole-tree clean in P1
      "browxai-local/no-inlined-capability-checks": "error", // -> whole-tree clean in P2
    },
  },
  // Type-aware TS rules — scoped to .ts/.tsx, with projectService so
  // typescript-eslint picks the right tsconfig per file (root + plugin
  // packages) without us listing every one.
  ...tseslint.configs.recommendedTypeChecked.map((c) => ({
    ...c,
    files: ["**/*.{ts,tsx}"],
  })),
  {
    files: ["**/*.{ts,tsx}"],
    plugins: {
      "import-x": importPlugin,
      "browxai-local": browxaiLocal,
    },
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "module",
      globals: { ...globals.node },
      parserOptions: {
        // tsconfig.eslint.json explicitly widens include to cover the
        // top-level vitest configs, the test/ tree, and plugin
        // in-package *.test.ts + schema.d.ts files that the per-package
        // tsconfigs intentionally exclude. Used for lint only — never
        // emits.
        project: ["./tsconfig.eslint.json"],
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      // Load-bearing async-safety — error from day one.
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/await-thenable": "error",
      "@typescript-eslint/no-misused-promises": "error",

      // Unused-var hygiene — `^_` escape for the intentional case.
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
        },
      ],

      // Stage 2d: promoted to error after triage + per-site fix.
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/consistent-type-assertions": "error",
      "@typescript-eslint/no-redundant-type-constituents": "error",
      "@typescript-eslint/restrict-template-expressions": "error",
      "@typescript-eslint/no-base-to-string": "error",
      "@typescript-eslint/require-await": "error",
      "@typescript-eslint/no-empty-object-type": "error",
      "@typescript-eslint/prefer-promise-reject-errors": "error",
      "@typescript-eslint/only-throw-error": "error",
      "@typescript-eslint/unbound-method": "error",

      // Full no-unsafe enforcement. The MCP tools/call boundary is typed (each
      // handler's args are inferred from its own zod `inputSchema`, the exact
      // shape the SDK parses the wire payload into) and the page-evaluate
      // returns are typed at their call sites, so untyped external data no
      // longer flows as `any` through production code.
      "@typescript-eslint/no-unsafe-assignment": "error",
      "@typescript-eslint/no-unsafe-member-access": "error",
      "@typescript-eslint/no-unsafe-call": "error",
      "@typescript-eslint/no-unsafe-argument": "error",
      "@typescript-eslint/no-unsafe-return": "error",

      // Stage 2c: re-enabled after per-call audit. Catches load-bearing `as T`
      // and `!` assertions; necessary ones get a per-line disable + WHY.
      // Note: no-unnecessary-non-null-assertion does not exist in
      // @typescript-eslint v8 — the unnecessary-`!` case is covered by
      // no-unnecessary-type-assertion.
      "@typescript-eslint/no-unnecessary-type-assertion": "error",

      // Ban undocumented ts-ignore / ts-expect-error.
      "@typescript-eslint/ban-ts-comment": [
        "error",
        {
          "ts-expect-error": "allow-with-description",
          "ts-ignore": "allow-with-description",
          "ts-nocheck": "allow-with-description",
          "ts-check": false,
          minimumDescriptionLength: 5,
        },
      ],

      "no-console": ["warn", { allow: ["error", "warn"] }],

      "import-x/no-duplicates": "error",

      // browxai-specific custom rules — error from day one.
      "browxai-local/no-tracker-ids-in-comments": "error",
      "browxai-local/no-page-eval-stringified-arrow": "error",
      // RFC 0004 architecture guardrails (L1 / L3). `error` everywhere, with the
      // known-debt files (which P1/P2 clean up) turned OFF in the dedicated
      // override block below — so a NEW engine literal or inlined gate errors
      // anywhere outside that allowlist, while existing debt does not block the
      // gate. Promote to whole-tree (drop the override) in P1 / P2.
      "browxai-local/no-engine-literal-branches": "error",
      "browxai-local/no-inlined-capability-checks": "error",
    },
  },
  // RFC 0004 L7 — the bounded-resource lint rule. ADVISORY (`warn`), NEVER `error`
  // (0004-05 §1.3): it is a halting-problem heuristic that cannot PROVE
  // termination, so it prompts a human decision at the loop rather than blocking
  // the build. The proof of a bound is the `bounded-resource.test.ts` budget test
  // + the `invariant()` termination check, not this rule. Scoped to the
  // resource-handling layer (`src/page/**`, `src/util/**`) where rings / walks /
  // waits live; the rest of the tree does not carry the bounded-resource concern.
  {
    files: ["src/page/**/*.ts", "src/util/**/*.ts"],
    ignores: ["**/*.test.ts"],
    rules: {
      "browxai-local/bounded-resource": "warn",
    },
  },
  // RFC 0004 D11 — the size / complexity budgets (L3). Sized from the CURRENT
  // HEALTHY modules (input-tools.ts 212, canvas-tools.ts 444, tool-gate.ts 145),
  // not the god-modules — so they are a ratchet that holds AFTER the D3 split,
  // not an aspiration. They shipped `warn` in P0 (visible, non-blocking) and are
  // now `error` in P3: the D3 god-module split brought every offender under
  // budget, so the tree is 0-violation at these thresholds and the gate can hold
  // the ratchet at `error` — the architecture physically cannot re-bloat through
  // a green `pnpm lint`. (RFC 0004 §4 budget table; 0004-04 §4.1 P3 DoD.)
  {
    files: ["src/tools/*-tools.ts", "src/page/**/*.ts"],
    rules: {
      "max-lines": ["error", { max: 450, skipBlankLines: true, skipComments: true }],
      // The built-in is turned OFF in favour of the registration-aware variant
      // (browxai-local), which is identical except it exempts the register*Tools
      // wrappers — see the rule's definition above for the rationale.
      "max-lines-per-function": "off",
      "browxai-local/max-lines-per-function-registration-aware": [
        "error",
        { max: 70, skipBlankLines: true, skipComments: true },
      ],
      // The built-in `complexity` is turned OFF in favour of the
      // registration-aware variant (browxai-local), identical except it exempts
      // the register*Tools wrappers and the page-evaluate *_FN literals (which a
      // page-evaluate function cannot reduce by extraction without breaking the
      // serialization contract) — see the rule's definition above for the
      // rationale, exactly as the line-count rule above does.
      complexity: "off",
      "browxai-local/complexity-registration-aware": ["error", { max: 15 }],
      "max-params": ["error", { max: 5 }],
    },
  },
  // The composition root gets the hardest, and only `error`, budget: it is
  // composition-only, so the ceiling trips immediately on any business-logic
  // creep. Tightened 400 -> 280 once the target-resolution helpers and the
  // per-capability warning copy moved out to tools/target-resolve.ts and the
  // CAPABILITY_WARNINGS table in util/capabilities.ts (it is ~217 code lines
  // now). (RFC 0004 §4.)
  {
    files: ["src/server.ts"],
    rules: {
      "max-lines": ["error", { max: 280, skipBlankLines: true, skipComments: true }],
    },
  },
  // File-size ceiling WIDENED to the historically-uncovered tree. The 450 block
  // above globs only `src/tools/*-tools.ts` + `src/page/**`, so god-files in
  // util / session / sdk / plugin / cli and the non-`*-tools.ts` composition
  // files grew unseen. This block makes the file-size gate see EVERY production
  // source file at the same ceiling, so no new oversized file can land anywhere.
  // The function-length / complexity budgets stay scoped to tools + page until
  // those functions are split (a later ratchet step). Pre-existing offenders are
  // parked in the allowlist block that follows, each tracked for a one-reason-to-
  // change split in docs/ai-context/architecture/module-and-file-size.md.
  {
    files: [
      "src/util/**/*.ts",
      "src/session/**/*.ts",
      "src/sdk/**/*.ts",
      "src/plugin/**/*.ts",
      "src/cli/**/*.ts",
      "src/engine/**/*.ts",
      "src/policy/**/*.ts",
      "src/helper/**/*.ts",
      "src/replay/**/*.ts",
      "src/tools/**/*.ts",
      "src/transport/**/*.ts",
      "src/setup/**/*.ts",
    ],
    ignores: ["**/*.test.ts"],
    rules: {
      "max-lines": ["error", { max: 450, skipBlankLines: true, skipComments: true }],
    },
  },
  // RFC 0004 P1 — `no-engine-literal-branches` is now whole-tree clean: the four
  // session-layer dispatch files (session-registry / managed / incognito / byob)
  // were relocated behind the EngineRegistry, so they leave this list.
  //
  // RATCHET (electron): `src/server.ts` leaves it too. Its one literal was
  // `serverEngine === "android"` picking the default session MODE, and a second
  // attach-only engine made that spelling wrong rather than merely untidy — it
  // would have silently defaulted an electron server to `persistent`. It now
  // calls `engineIsAttachOnly`, the engine layer's own declaration, which is
  // what the rule asks for. An entry comes off this list in the change that
  // removes its last literal.
  //
  // What remains is the one NON-dispatch engine reference the rule still flags
  // and which is legitimately engine-aware (with no dispatch chain to relocate):
  //   - cli/doctor.ts — `selectedEngine === "chromium"` is a diagnostic check in
  //     the doctor report, not a dispatch.
  // Kept allowlisted (with this rationale) per the §7 meta-rule's reviewable-config
  // escape valve — never an inline disable. A NEW engine-literal dispatch in any
  // other file still errors.
  {
    files: ["src/cli/doctor.ts"],
    rules: {
      "browxai-local/no-engine-literal-branches": "off",
    },
  },
  // RFC 0004 P2 — inlined capability-check debt (P2 colocates the gate at
  // host.register; until then these legitimately read the capability set).
  // playwright-post-wire.ts joins this list: the session-creation capability reads
  // (`caps.enabled.has("stealth"/"action"/"read")` — whether to install the
  // stealth / ws-interactive / workers page wrappers at session creation) moved
  // here verbatim from session-registry.ts, which was already allowlisted for this
  // rule. They are NOT tool-handler gate checks (the `no-inlined-capability-checks`
  // target) — they are creation-time wiring decisions — so they ride the same
  // allowlist their origin file did.
  {
    files: [
      "src/server.ts",
      "src/session/playwright-post-wire.ts",
      // session-registry retains its creation-time capability read
      // (`new WebDeviceEmulationState(caps.enabled.has("device-emulation"))`) — a
      // wiring decision, not a tool-handler gate; it rode this allowlist pre-P1 and
      // is a P2 concern (the engine-literal P1 promotion left it on this list).
      "src/tools/session-registry.ts",
      // The P3 god-module split (D3) relocated read-observe / emulation-config
      // into per-family modules verbatim. The inline reads here are egress-masking
      // (`caps.enabled.has("secrets")`) and creation-time wiring — the SAME P2 debt
      // their origin files carried, moved file-to-file, not new violations. They
      // ride the allowlist their origin file did until the EgressSanitiser chokepoint
      // (D4(c)) retires the secrets reads.
      "src/tools/read-observe-dom-tools.ts",
      "src/tools/read-observe-verify-tools.ts",
      "src/tools/read-observe-buffer-tools.ts",
      // `network_read` / `ws_read` / `network_body` split out of
      // read-observe-buffer-tools.ts (above) when the sub-interface gate pushed that
      // file past the size ceiling. The one inline read here is the same
      // egress-masking `caps.enabled.has("secrets")` that moved with it, not a new
      // violation; it rides its origin file's allowlist entry.
      "src/tools/read-observe-network-tools.ts",
      // The P3 split extracted the persistent-session extension context rebuild
      // out of extensions-batch-tools.ts (already allowlisted) into
      // extensions-rebuild.ts. The inline reads here are creation-time wiring
      // (`caps.enabled.has("stealth"/"action"/"read")` — whether to re-install the
      // stealth / ws-interactive / workers wrappers on the rebuilt context), NOT
      // tool-handler gates — the SAME P2 debt their origin file carried, moved
      // file-to-file. They ride the allowlist their origin file did.
      "src/tools/extensions-rebuild.ts",
      // The P3 family split moved the `plan` handler's fallback-strategy reads
      // (`caps.enabled.has("action"/"eval")` selecting the coords/evalJs ranking
      // fallbacks — NOT a tool-handler gate) verbatim out of forms-recording-tools.ts
      // (already allowlisted) into forms-plan-tools.ts. Same P2 debt, moved
      // file-to-file; rides the same allowlist its origin file did.
      "src/tools/forms-plan-tools.ts",
      "src/tools/plugin-runtime.ts",
      "src/sdk/client.ts",
      "src/sdk/registry.ts",
    ],
    rules: {
      "browxai-local/no-inlined-capability-checks": "off",
    },
  },
  // Page-side code (runs inside the browser via page.evaluate(fn, args)).
  {
    files: ["src/page/**/*.ts"],
    languageOptions: {
      globals: { ...globals.browser, ...globals.node },
    },
  },
  // Test files — relax async-safety + console hygiene.
  {
    files: ["**/*.test.ts", "**/*.test.tsx", "**/*.spec.ts", "test/**/*.ts", "src/**/*.test.ts"],
    rules: {
      "@typescript-eslint/no-floating-promises": "off",
      "@typescript-eslint/no-misused-promises": "off",
      "no-console": "off",
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-unsafe-assignment": "off",
      "@typescript-eslint/no-unsafe-member-access": "off",
      "@typescript-eslint/no-unsafe-call": "off",
      "@typescript-eslint/no-unsafe-argument": "off",
      "@typescript-eslint/no-unsafe-return": "off",
      "@typescript-eslint/unbound-method": "off",
      "@typescript-eslint/require-await": "off",
      // Tests routinely coerce `unknown` payloads (e.g. captured warn-call
      // args from a vitest spy) into strings for regex-matchers — `String(x
      // ?? "")` is the pattern of record. Off here; production code still
      // gates as error.
      "@typescript-eslint/no-base-to-string": "off",
      "@typescript-eslint/restrict-template-expressions": "off",
      // The RFC 0004 architecture guardrails target the HANDLER / production
      // layer — tests legitimately read TOOL_CAPABILITY, drive `caps.has(...)`,
      // and parametrize over EngineKind literals (the fitness suite itself does
      // exactly this to FREEZE those surfaces). Off in tests; production gates as
      // error.
      "browxai-local/no-engine-literal-branches": "off",
      "browxai-local/no-inlined-capability-checks": "off",
      // RFC 0004 D11 size/complexity budgets target SOURCE modules, not tests.
      // Test files are legitimately long: a single `describe`/`it` block models
      // one scenario end-to-end (fixtures + drive + multi-assertion), and a
      // table-driven `it.each` body is one cohesive case-matrix — splitting
      // either to chase a 70-line / 450-line ceiling fragments the scenario and
      // hurts readability without reducing production risk. The budgets exist to
      // keep the shippable surface small; test bulk is not shippable surface.
      // Off for tests (this override also matches the `src/page/**/*.test.ts`
      // files, which the page-budget block above would otherwise flag). The §7
      // reviewable-config escape valve, never an inline disable.
      "max-lines": "off",
      "max-lines-per-function": "off",
      "browxai-local/max-lines-per-function-registration-aware": "off",
      complexity: "off",
      "browxai-local/complexity-registration-aware": "off",
      "max-params": "off",
    },
  },
  // Substrate adapters
  // (`src/page/*-substrate-{playwright,safari,cdp,ios,android-app,none}.ts`) —
  // `async` is part of the port contract here, so `require-await` is inverted.
  //
  // Every adapter is built over an INJECTED accessor:
  // `new PlaywrightTargetSubstrate(() => requirePage(e.session), …)`. On an
  // attached (BYOB) session that accessor throws `attach-target-gone` the moment
  // the user closes the tab. A method typed `Promise<T>` but declared WITHOUT
  // `async` lets that throw escape SYNCHRONOUSLY, before a promise exists, past
  // every caller's `.catch()` — `list_sessions` lost its whole registry listing
  // to one dead tab that way, and `point_probe` lost its structured failure
  // envelope. So an adapter method whose body never awaits (a refusal constant,
  // a one-line delegate to a synchronous read) still MUST be `async`: the
  // keyword is what turns the throw into a rejection the caller can guard.
  //
  // `require-await` would push exactly those bodies back to the broken spelling.
  // It is off for the adapter files only, and
  // `test/architecture/substrate-adapter-async.test.ts` enforces the opposite
  // rule — EVERY Promise-returning adapter method is `async` — so the surface is
  // gated, not ungoverned. The §7 reviewable-config escape valve, never an
  // inline disable.
  {
    files: [
      "src/page/*-substrate-playwright.ts",
      "src/page/*-substrate-safari.ts",
      "src/page/*-substrate-cdp.ts",
      // RFC 0008's two native engines, and the no-protocol network substrate two
      // engines share. All are adapters and all carry the same hazard.
      "src/page/*-substrate-ios.ts",
      "src/page/*-substrate-android-app.ts",
      "src/page/*-substrate-none.ts",
    ],
    rules: {
      "@typescript-eslint/require-await": "off",
    },
  },
  // src/server.ts + src/tools/* — MCP tool-handler registration. The MCP SDK's
  // `s.tool(name, schema, handler)` signature requires the handler to
  // return `Promise<ToolResponse>`, so handlers must be declared `async`
  // even when the body is intrinsically synchronous (gate-check + sync
  // file read + JSON.stringify). The honest fixes are either (a) a
  // structural change to the handler-registration shape that accepts
  // sync handlers, or (b) wrapping every literal return in `Promise.resolve(...)`
  // and dropping `async` (many sites × ~3 returns each = mechanical
  // changes that add no value to the reader). Off here; every other file
  // in the tree gates `require-await` as error. The per-family tool modules
  // own the same register() blocks the composition root used to, so the same
  // exemption applies.
  {
    files: ["src/server.ts", "src/tools/*.ts"],
    rules: {
      "@typescript-eslint/require-await": "off",
    },
  },
  // Tooling scripts — console is the output channel.
  {
    files: ["scripts/**/*.mjs", "scripts/**/*.js", "scripts/**/*.ts"],
    rules: {
      "no-console": "off",
      "@typescript-eslint/no-explicit-any": "off",
    },
  },
  // Replay panel scripts run in a sandboxed browser frame, not in node. They get
  // the browser globals and the `registerPanel` the player defines for them.
  {
    files: ["examples/replay-panels/**/*.js"],
    languageOptions: {
      sourceType: "script",
      globals: { ...globals.browser, registerPanel: "readonly" },
    },
  },
  // Config files.
  {
    files: ["*.config.{ts,js,mjs}", "vitest.*.config.ts", "eslint.config.js"],
    rules: {
      "@typescript-eslint/no-explicit-any": "off",
      "no-console": "off",
    },
  },
);
