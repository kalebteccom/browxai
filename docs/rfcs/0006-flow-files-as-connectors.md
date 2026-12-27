# RFC 0006: Flow files as connectors (typed inputs, outputs, assertions, compile to MCP)

**Date:** 2026-09-09
**Status:** Implemented (v1 core + secret inputs + versioning + non-abort failure modes). Prerequisite 1 (record reads), Prerequisite 2 (locator stability contract), flow format additions (`inputs` including `type: secret` routed through `register_secret` alias handles, `outputs`, `{{...}}` interpolation, `assert`, `recordedAgainst` versioning and staleness diagnostics in `src/flow/staleness.ts`, non-abort step failure modes `onError` / `onFail` in `src/flow/failure-policy.ts`), `--target ts` / `--target mcp` compilers (`src/flow/compile*.ts`, `browxai compile` in `src/cli/compile.ts`), and the direct runner (`src/flow/runner.ts`, `browxai run` in `src/cli/run.ts`) are built. Transactional `compensate` remains out of scope (use the TypeScript target when control flow is needed).
**Trigger:** [`2026-09-09-rowin-profile.md`](../ai-context/adopter-reports/2026-09-09-rowin-profile.md) item 7. An adopter drove a dozen platforms daily for six months, exported a recording successfully, and found the export could not express the thing the session was actually for.

## The gap

`export_playwright_script` works. A two-step recording against a live site emitted valid TypeScript with the correct selector and the spec passed in 8.5 seconds under `@playwright/test` with no hand-editing. `end_recording` emits the flow-file YAML alongside, and the header comment flags tier-5 selectors with `// TODO: fragile selector`.

But the recorder keys off `DispatchedAction`, so it captures navigate / click / fill / press / hover / select / waitFor / chooseOption / goBack / goForward. `find`, `extract`, `snapshot` and `eval_js` produce no dispatched action and never enter the trace (`src/page/recording.ts:104-121`, and the `lowerStep` switch in `src/page/export-playwright-script.ts`).

So a session whose purpose was to **read** something exports as a script that performs the navigation and returns nothing. The reporter's worked example: open a mail thread, read sender and body, act on it. Exported, that is a script which opens the page and clicks reply, with all the reading dropped.

A replayable script that produces no output is a macro. What the adopter wants is a **function**.

Secondary: there are no parameters. The URL is baked in, and nothing distinguishes a value that was incidental to the recording from a value that is the input.

## The observation this RFC rests on

The YAML is already closer to the target than the TypeScript is, because it already hoists selectors into a named `locators:` block:

```yaml
name: gmail-reply
locators:
  reply_button: 'role=button[name="Reply"]'
  body_field: 'role=textbox[name="Message Body"]'
steps:
  - id: open-1
    action: navigate
    value: "https://mail.google.com/mail/u/0/#inbox"
```

That block is a seam. A flow file with typed inputs and outputs **is** an MCP tool definition: name, description, input schema, handler. The mapping is mechanical; nothing has to be invented.

## Proposal

Four additions to the flow-file format, then two compile targets.

### `inputs`

```yaml
inputs:
  subject: { type: string, required: true, description: "Thread subject to reply to" }
  body: { type: string, required: true }
  replyAll: { type: boolean, default: false }
```

Lowers directly to an MCP tool's input schema, and to a typed parameter object on the TypeScript target.

### `outputs`

```yaml
outputs:
  sent: { type: boolean, from: assert.send_confirmed }
  recipients: { type: array, from: extract.recipient_list }
```

Binds to recorded **read** steps. This is what turns a macro into a function, and it is why the prerequisite below is load-bearing: with no reads in the trace there is nothing for `from:` to reference.

### `{{...}}` interpolation

```yaml
- id: fill-1
  action: fill
  target: $body_field
  value: "{{ body }}"
```

Substitution happens at run time against the resolved inputs. Unresolved references are a load-time error, not a run-time surprise.

### `assert` as a first-class step

```yaml
- id: guard-1
  action: assert
  target: $thread_subject
  expect: { textIncludes: "{{ subject }}" }
  onFail: abort
```

This one earns its place from field evidence rather than symmetry. The reporter sent two real emails through browxai, and guarded both by re-reading the page inside the same script that acted: checking the thread subject before clicking reply, and the composed body before clicking send. Both guards were hand-written `eval_js` calls. Given attached-mode sessions did not isolate at the time (RFC 0005), that guard was the only thing standing between an automated send and the wrong thread, and it was written by hand twice.

Reuse the predicate vocabulary that `batch`'s `expect` already defines rather than inventing a second assertion DSL.

### Compile targets

- `browxai compile flow.yaml --target mcp` → a runnable MCP server exposing the flow as one tool.
- `browxai compile flow.yaml --target ts` → the current TypeScript export, now with typed params and a return value.
- `browxai run flow.yaml --param subject=...` → direct execution.

## Prerequisites

**1. Record the reads: LANDED.** `RecordedStep` is now a discriminated union of an action step and a read step, covering `extract` / `find` / `snapshot` / `eval_js`. Both the YAML draft and the `.spec.ts` export lower them, and an exported spec now returns values instead of nothing. `outputs` has something to bind to. See `docs/ai-context/recorder-and-replay/action-trace-contract.md` for the recorded shape.

Two fidelity limits that constrain `outputs` and should be designed around rather than discovered later: `extract` lowering reads the recorded schema's `x-browx-source.selector`, so nested object/array properties are not lowered; and a ref-scoped `extract({ref:"eN"})` lowers page-wide with a TODO, because refs are session-local and mean nothing on replay. `snapshot` lowers to a comment by design (a serialised a11y tree is not a script step) and is counted as unhandled rather than inflating the `handled` stat.

**2. Locators need a stability contract: LANDED (`src/flow/`).** `src/flow/stability.ts` separates snapshot-time `stability` (`high | medium | low`, inferred from selector tier or declared) from cross-deploy `durability` (`snapshot-only | verified-durable`, defaulting to `snapshot-only` so `stability: "high"` never implies deploy survival). Low-stability locators default to `onMiss: "refuse"`, strict mode rejects unallowed low-stability or overstated locators at load time, and `evaluateLocatorMatch` always refuses ambiguous multi-matches. `src/flow/schema.ts`, `src/flow/secret-sinks.ts`, `src/flow/interpolation.ts`, `src/flow/assert.ts`, and `src/flow/recorder-bridge.ts` add load-time validation for typed `inputs` (scalars plus `type: secret` alias handles validated against `/^[A-Z][A-Z0-9_]*$/` and restricted to `fill` values), `outputs.*.from` step bindings, single-pass `{{...}}` interpolation, `assert` steps (`onFail: "abort"` reusing `src/util/batch.ts` and `src/util/predicates.ts`), and conversion from `Recorder` traces.

## Why this is the payoff

Every site an adopter drives that has no public API becomes a flow file, and the compiled MCP server is the connector nobody ships. The reporter's own list: Gmail, LinkedIn, Wellfound, A.Team, Greenhouse. The browser is the integration surface of last resort, and this turns a recording of one into a callable tool.

## Open questions

- **Secrets (decided and built in v1).** A flow input with `type: secret` never holds a raw secret value in YAML, CLI flags, MCP arguments, generated TypeScript, or error messages. Callers pass a registered secret alias matching `/^[A-Z][A-Z0-9_]*$/` from `register_secret({ name, value })` (an optional `default` is only accepted when it also matches the alias grammar). Secret placeholders are restricted at load and run time to sole-value `fill` step `value` fields (`secret-input-unsafe-sink` everywhere else), interpolate to `<ALIAS>` for `SecretRegistry` materialization, and require the off-by-default `"secrets"` capability fail-closed. Flows with `type: secret` inputs execute via `browxai run` against a `browxai serve --socket` daemon (where `SecretRegistry` materializes `<ALIAS>` with origin scoping and egress masking); standalone `browxai compile --target ts` and `--target mcp` fail closed with `secret-input-requires-daemon` because raw Playwright scripts have no `register_secret` runtime.
- **Failure semantics beyond `onFail: abort` (decided and built in v1).** Steps default to fail-closed `"abort"` when omitted. Any action, read, or assert step accepts `onError: "abort" | "continue" | "retry"` (and assert steps also accept `onFail: "abort" | "continue" | "retry"`, mutually exclusive with `onError`). `"retry"` accepts bounded `retries` (integer 1 to 5, default 2) and `retryDelayMs` (integer 0 to 30000, default 250) and aborts if all attempts fail. `"continue"` records a structured `FlowStepErrorRecord` in `stepErrors` and advances; failed `assert` steps bound to boolean outputs evaluate to `false`, while failed non-assert output steps still fail closed with `missing-step-result`. Security and control errors (`aborted`, `capability-refused`, `secret-input-unsafe-sink`, schema/input errors) are non-recoverable and never swallowed or retried. Both `--target ts` and `--target mcp` emit self-contained bounded retry and error-recording helpers only when non-abort steps are present. Transactional `"compensate"` remains out of scope.
- **Versioning (decided for v1).** Flows accept an optional top-level `recordedAgainst` ISO-8601 calendar date (`YYYY-MM-DD`) or UTC timestamp (`YYYY-MM-DDTHH:MM:SSZ`), validated fail-closed at load time. `src/flow/staleness.ts` computes deterministic staleness diagnostics (`fresh` / `stale` / `unrecorded` / `future`, 90-day default threshold) surfaced as non-blocking warnings in `planFlowRun`, `runFlow`, `browxai run --dry-run`, and flow compilers, while preserving `recordedAgainst` in `FLOW_DESCRIPTOR` metadata.
- **Capability posture (decided for v1).** The compiler derives the minimal capability set from the flow's steps, declares it on `FLOW_DESCRIPTOR` / `REQUIRED_CAPABILITIES`, and enforces it fail-closed against `BROWX_CAPABILITIES` at tool call time.

## Not in scope

Not a general workflow engine. No branching, no loops, no scheduling. A flow file is a recorded interaction with typed edges. The moment it grows control flow, the TypeScript target is the better answer and the format should say so.
