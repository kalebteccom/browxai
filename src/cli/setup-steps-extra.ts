// Step handlers for `browxai setup` (part 2: browser, clients, consent,
// permissions, check). See RFC 0024 sections 2.2, 4, 8, and Q3/Q18.

import { findingsFrom } from "../doctor/findings-from.js";
import { docsUrl } from "../util/docs-links.js";
import { CURRENT_CONSENT_VERSION, resolveFindings } from "./doctor-findings.js";
import { CLIENT_LABELS, clientInstructions, detectClients, type ClientId } from "./init-clients.js";
import { initEntries } from "./init-entries.js";
import { lineDiff, type UserConfigPlan } from "./init-user-config.js";
import { evaluateStep, formatDoneLabel } from "./setup-model.js";
import {
  toWizardContext,
  type MutableSetupState,
  type SetupRuntime,
  type StepOutcome,
} from "./setup-steps.js";

/** Step: Browser (`browser`). */
export async function stepBrowser(
  rt: SetupRuntime,
  state: MutableSetupState,
  canBack: boolean,
): Promise<StepOutcome> {
  const { i18n, out } = rt;
  for (;;) {
    if (state.facts["browser.available"] === true) {
      out.emit({ kind: "ok", text: i18n.t("setup.browser.found") });
      return "next";
    }
    out.emit({
      kind: "warn",
      text: i18n.t("setup.browser.missing"),
      next: i18n.t("setup.browser.missing-next"),
    });
    out.emit({ kind: "note", text: i18n.t("doctor.fix.install-chrome") });
    if (rt.nonInteractive) return "next";

    const action = await rt.prompter.retryOrSkip(i18n.t("setup.step.retry-or-skip"), canBack);
    if (action.kind === "back") return "back";
    if (action.kind === "leave") return "leave";
    if (action.value === "skip") {
      rt.saveRecord({ skip: ["browser"] });
      out.emit({ kind: "note", text: i18n.t("setup.step.skip") });
      return "next";
    }
    state.facts["browser.available"] = rt.probeBrowser();
  }
}

function addConnectedClient(state: MutableSetupState, id: ClientId): void {
  const current = state.facts["clients.connected"] ?? [];
  if (!current.includes(id)) {
    state.facts["clients.connected"] = [...current, id];
  }
}

/** Step: Connect your AI tools (`clients`). */
export async function stepClients(
  rt: SetupRuntime,
  state: MutableSetupState,
  canBack: boolean,
): Promise<StepOutcome> {
  const { i18n, out } = rt;
  const connected = new Set(state.facts["clients.connected"] ?? []);
  for (const id of state.clients.connected) {
    out.emit({
      kind: "ok",
      text: i18n.t("setup.clients.connected", { client: CLIENT_LABELS[id] }),
    });
  }

  if (rt.opts.clients === "none") {
    rt.saveRecord({ skip: ["clients"] });
    return "next";
  }

  const detected = detectClients(rt.clientSystem);
  const candidates: ClientId[] =
    rt.opts.clients !== undefined
      ? [...rt.opts.clients]
      : detected.filter((id) => !connected.has(id));

  if (candidates.length === 0) {
    if (connected.size === 0) out.emit({ kind: "note", text: i18n.t("setup.clients.none-found") });
    return "next";
  }

  let picked: ClientId[] = candidates;
  if (!rt.nonInteractive && rt.opts.clients === undefined) {
    const defaultIndices =
      state.selectedClients.length > 0
        ? candidates
            .map((id, idx) => (state.selectedClients.includes(id) ? idx : -1))
            .filter((idx) => idx >= 0)
        : candidates.map((_, idx) => idx);
    const chosen = await rt.prompter.multiSelect(
      i18n.t("setup.clients.pick"),
      candidates.map((id) => CLIENT_LABELS[id]),
      defaultIndices,
      canBack,
    );
    if (chosen.kind === "back") return "back";
    if (chosen.kind === "leave") return "leave";
    picked = chosen.value.map((idx) => candidates[idx]!);
    state.selectedClients = [...picked];
  }

  if (picked.length === 0) {
    rt.saveRecord({ skip: ["clients"] });
    out.emit({ kind: "note", text: i18n.t("setup.step.skip") });
    return "next";
  }

  const entries = initEntries({
    distCli: rt.distCli,
    launcher: rt.launcher,
    app: state.appBundle,
    execPath: rt.execPath,
    onPath: state.facts["command.onPath"] === true,
    env: {},
  });

  const plans: Array<{ id: ClientId; plan: UserConfigPlan }> = [];
  for (const id of picked) {
    if (id === "claude-code") {
      out.emit({
        kind: "note",
        text: clientInstructions(id, entries.forClient(id), rt.clientSystem),
      });
      continue;
    }
    plans.push({ id, plan: rt.planUser(id, entries.forClient(id), rt.clientSystem) });
  }

  const writable = plans.filter(
    (p): p is { id: ClientId; plan: Extract<UserConfigPlan, { kind: "add" }> } =>
      p.plan.kind === "add",
  );
  for (const { id, plan } of plans) {
    if (plan.kind === "present") {
      addConnectedClient(state, id);
      out.emit({
        kind: "ok",
        text: i18n.t("setup.clients.connected", { client: CLIENT_LABELS[id] }),
      });
    } else if (plan.kind === "refuse") {
      out.emit({ kind: "warn", text: plan.message });
    }
  }
  if (writable.length === 0) return "next";

  if (rt.dryRun) {
    for (const { id } of writable) {
      out.emit({ kind: "note", text: CLIENT_LABELS[id] });
    }
    return "next";
  }

  if (!rt.nonInteractive) {
    const show = await rt.prompter.yesNo(i18n.t("setup.clients.show-changes"), false, canBack);
    if (show.kind === "back") return "back";
    if (show.kind === "leave") return "leave";
    if (show.value) {
      for (const { plan } of writable) {
        for (const line of lineDiff(plan.before, plan.after, plan.path).split("\n")) {
          out.emit({ kind: "note", text: line });
        }
      }
    }
    const write = await rt.prompter.yesNo(i18n.t("setup.clients.write-confirm"), true, canBack);
    if (write.kind === "back") return "back";
    if (write.kind === "leave") return "leave";
    if (!write.value) {
      rt.saveRecord({ skip: ["clients"] });
      out.emit({ kind: "note", text: i18n.t("setup.step.skip") });
      return "next";
    }
  }

  for (const { id, plan } of writable) {
    try {
      rt.applyUser(plan);
      addConnectedClient(state, id);
      out.emit({
        kind: "ok",
        text: i18n.t("setup.clients.connected", { client: CLIENT_LABELS[id] }),
      });
      out.emit({ kind: "detail", text: i18n.t("detail.location", { path: plan.path }) });
    } catch (e) {
      out.emit({
        kind: "warn",
        text: `${CLIENT_LABELS[id]}: ${e instanceof Error ? e.message : String(e)}`,
      });
    }
  }
  state.selectedClients = [];
  return "next";
}

/** Step: What agents may do (`consent`). Never widens capabilities (Q18). */
export async function stepConsent(
  rt: SetupRuntime,
  state: MutableSetupState,
  canBack: boolean,
): Promise<StepOutcome> {
  const { i18n, out } = rt;
  const ctx = toWizardContext(rt, state);
  const stepState = evaluateStep("consent", ctx);

  out.emit({ kind: "note", text: i18n.t("setup.consent.defaults") });
  out.emit({ kind: "note", text: i18n.t("setup.consent.confirmations") });
  out.emit({ kind: "note", text: i18n.t("setup.consent.widen") });
  out.emit({ kind: "detail", text: docsUrl.threatModelCapabilities });

  if (stepState.done) {
    const label = formatDoneLabel("consent", stepState, state.record, rt.lang, i18n);
    out.emit({ kind: "ok", text: label });
    return "next";
  }

  if (rt.nonInteractive) {
    rt.saveRecord({
      consent: { defaultsVersion: CURRENT_CONSENT_VERSION, desktopApps: state.desktopEnabled },
    });
    state.facts["consent.recordedVersion"] = CURRENT_CONSENT_VERSION;
    out.emit({ kind: "ok", text: i18n.t("setup.step.done") });
    return "next";
  }

  const ok = await rt.prompter.yesNo(i18n.t("setup.consent.confirm"), true, canBack);
  if (ok.kind === "back") return "back";
  if (ok.kind === "leave") return "leave";
  if (!ok.value) {
    rt.saveRecord({ skip: ["consent"] });
    out.emit({ kind: "note", text: i18n.t("setup.step.skip") });
    return "next";
  }
  rt.saveRecord({
    consent: { defaultsVersion: CURRENT_CONSENT_VERSION, desktopApps: state.desktopEnabled },
  });
  state.facts["consent.recordedVersion"] = CURRENT_CONSENT_VERSION;
  out.emit({ kind: "ok", text: i18n.t("setup.step.done") });
  return "next";
}

/** Step: Desktop permissions (`permissions`, only when `native-desktop` is on). */
export async function stepPermissions(
  rt: SetupRuntime,
  state: MutableSetupState,
  canBack: boolean,
): Promise<StepOutcome> {
  const { i18n, out } = rt;
  for (;;) {
    const done = evaluateStep("permissions", toWizardContext(rt, state)).done;
    if (done) {
      out.emit({ kind: "ok", text: i18n.t("setup.step.done") });
      return "next";
    }
    if (rt.doctorPlatform === "macos") {
      out.emit({ kind: "warn", text: i18n.t("setup.permissions.macos-terminal") });
      out.emit({ kind: "note", text: i18n.t("setup.permissions.macos-app") });
    } else {
      out.emit({
        kind: "warn",
        text: i18n.t("doctor.desktop.linux-atspi-off.body"),
        next: i18n.t("doctor.fix.enable-atspi"),
      });
    }
    if (rt.nonInteractive) return "next";

    const action = await rt.prompter.retryOrSkip(i18n.t("setup.step.retry-or-skip"), canBack);
    if (action.kind === "back") return "back";
    if (action.kind === "leave") return "leave";
    if (action.value === "skip") {
      rt.saveRecord({ skip: ["permissions"] });
      out.emit({ kind: "note", text: i18n.t("setup.step.skip") });
      return "next";
    }
    const probed = await rt.probePermissions();
    if (probed.accessibility !== undefined) {
      state.facts["permission.accessibility"] = probed.accessibility;
    }
    if (probed.screenRecording !== undefined) {
      state.facts["permission.screenRecording"] = probed.screenRecording;
    }
    if (probed.atspiReachable !== undefined) {
      state.facts["desktop.atspiReachable"] = probed.atspiReachable;
    }
  }
}

/** Step: Check (`check`): smoke test plus active doctor findings, one line each. */
export async function stepCheck(rt: SetupRuntime, state: MutableSetupState): Promise<StepOutcome> {
  const { i18n, out } = rt;
  const specs = findingsFrom(rt.registry, state.facts, "cli");
  const findings = resolveFindings(specs, rt.lang);
  for (const f of findings) {
    const kind = f.severity === "blocking" ? "fail" : f.severity === "attention" ? "warn" : "note";
    if (kind === "note") {
      out.emit({ kind: "note", text: `${f.title} (${f.code})` });
    } else {
      out.emit({
        kind,
        text: `${f.title} (${f.code})`,
        ...(f.fix ? { next: f.fix } : {}),
      });
    }
  }

  if (!rt.dryRun && state.facts["browser.available"] === true) {
    const smoke = await rt.runSmokeCheck();
    out.emit({
      kind: smoke.ok ? "ok" : "warn",
      text: smoke.message.replace(/^[✓✗]\s*/, ""),
    });
  } else if (findings.length === 0) {
    out.emit({ kind: "ok", text: i18n.t("setup.check.ok") });
  }
  return "next";
}
