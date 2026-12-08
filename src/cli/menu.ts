// The no-argument menu (RFC 0024 sections 1 and 4.1). `browxai` run by a person
// in a terminal prints the banner and a short menu, reads one key and acts on it.
// `decideNoArgMode` in menu-guard.ts decides whether the menu runs at all; this
// module only runs once that guard has passed, so stdout here is a terminal.
//
// Keys: 1 to 4 pick an action, Enter picks the default, and q, Escape or Ctrl+C
// leave with exit 0 and nothing more printed. Any other key is ignored.

import type { Lang } from "../i18n/locale.js";
import { createTranslator } from "../i18n/translate.js";
import type { MessageKey } from "../i18n/catalog-en.js";
import { readSetupRecord, setupRecordPath } from "../setup/setup-record-file.js";
import type { SetupRecordRead } from "../setup/setup-record-file.js";
import { createOutput, type OutputStream } from "./ui/output.js";
import type { Env } from "./ui/terminal.js";

export type MenuChoice = "setup" | "check" | "serve" | "help" | "quit";

/** Whether `browxai setup` exists in this version. The menu's default and its
 *  setup entry follow it. */
export const SETUP_AVAILABLE = true;

/** The menu rows in display order: the key, the action and its label. */
const ROWS: ReadonlyArray<readonly [key: string, choice: MenuChoice, label: MessageKey]> = [
  ["1", "setup", "menu.setup"],
  ["2", "check", "menu.check"],
  ["3", "serve", "menu.serve"],
  ["4", "help", "menu.help"],
  ["q", "quit", "menu.quit"],
];

const CTRL_C = "\u0003";
const CTRL_D = "\u0004";
const ESCAPE = "\u001b";

/**
 * The action Enter picks: setup until setup has completed once, then the check.
 * While setup is not available it is always the check.
 */
export function menuDefault(completedOnce: boolean, setupAvailable = SETUP_AVAILABLE): MenuChoice {
  return setupAvailable && !completedOnce ? "setup" : "check";
}

/** The action one key press picks, or undefined for a key the menu ignores. An
 *  arrow key arrives as Escape plus more bytes, so it is ignored. */
export function keyChoice(key: string, fallback: MenuChoice): MenuChoice | undefined {
  if (key === "\r" || key === "\n" || key === "\r\n") return fallback;
  if (key === CTRL_C || key === CTRL_D || key === ESCAPE) return "quit";
  return ROWS.find(([k]) => k === key.toLowerCase())?.[1];
}

/** The part of a readable terminal the menu uses. `process.stdin` fits. */
export interface KeyInput {
  readonly isTTY?: boolean;
  setRawMode?(mode: boolean): unknown;
  on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  on(event: "end", listener: () => void): unknown;
  removeListener(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  removeListener(event: "end", listener: () => void): unknown;
  resume(): unknown;
  pause(): unknown;
}

/** Read one key press in raw mode and put the terminal back. The end of input
 *  reads as Ctrl+D. */
export function readKey(input: KeyInput): Promise<string> {
  return new Promise((resolve) => {
    const done = (key: string): void => {
      input.removeListener("data", onData);
      input.removeListener("end", onEnd);
      input.setRawMode?.(false);
      input.pause();
      resolve(key);
    };
    const onData = (chunk: Buffer | string): void => done(String(chunk));
    const onEnd = (): void => done(CTRL_D);
    input.setRawMode?.(true);
    input.on("data", onData);
    input.on("end", onEnd);
    input.resume();
  });
}

export interface MenuDeps {
  readonly stdin: KeyInput;
  readonly stdout: OutputStream;
  readonly env: Env;
  readonly lang: Lang;
  readonly version: string;
  /** Whether the setup record says setup completed once. */
  readonly completedOnce: boolean;
}

/** Print the banner and the menu, then wait for a key the menu knows. */
export async function runMenu(deps: MenuDeps): Promise<MenuChoice> {
  const out = createOutput({ stdout: deps.stdout, env: deps.env, lang: deps.lang });
  const { t } = createTranslator(deps.lang);
  const fallback = menuDefault(deps.completedOnce);
  out.banner(deps.version);
  deps.stdout.write("\n");
  for (const [key, , label] of ROWS) out.emit({ kind: "note", text: `${key}  ${t(label)}` });
  deps.stdout.write("\n");
  const label = ROWS.find(([, choice]) => choice === fallback)![2];
  out.emit({ kind: "note", text: t("menu.choose", { default: t(label) }) });
  for (;;) {
    const choice = keyChoice(await readKey(deps.stdin), fallback);
    if (choice !== undefined) return choice;
  }
}

/** What the CLI does after the menu: start the server, or exit with a code. */
export type MenuOutcome = { readonly serve: true } | { readonly exit: number };

export interface MenuActions {
  /** Runs `browxai setup` and returns its exit code. */
  readonly setup?: () => Promise<number>;
  /** Runs `browxai doctor` and returns its exit code. */
  readonly doctor: () => Promise<number>;
  /** Prints the top-level help. */
  readonly help: () => void;
}

/** Carry out one menu choice. */
export async function actOnChoice(
  choice: MenuChoice,
  deps: Pick<MenuDeps, "stdout" | "env" | "lang">,
  actions: MenuActions,
): Promise<MenuOutcome> {
  switch (choice) {
    case "quit":
      return { exit: 0 };
    case "serve":
      return { serve: true };
    case "check":
      return { exit: await actions.doctor() };
    case "help":
      actions.help();
      return { exit: 0 };
    case "setup": {
      if (actions.setup) return { exit: await actions.setup() };
      const out = createOutput({ stdout: deps.stdout, env: deps.env, lang: deps.lang });
      out.emit({ kind: "note", text: createTranslator(deps.lang).t("menu.setup-unavailable") });
      return { exit: 0 };
    }
  }
}

/** Whether the setup record says setup completed once. An absent, ignored or
 *  unreadable record says no. */
export function completedOnceFrom(
  read: () => SetupRecordRead = () => readSetupRecord(setupRecordPath()),
): boolean {
  try {
    const result = read();
    return result.state === "ok" && result.record.completedOnce !== undefined;
  } catch {
    return false;
  }
}
