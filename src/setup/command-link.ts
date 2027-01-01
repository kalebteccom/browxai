// The rule that decides where, and whether, to link the `browxai` command into a
// directory already on PATH (RFC 0024 section 9). Pure: it reads facts a probe
// gathered and returns a decision with a stable reason code. The app's Swift port
// runs the same goldens in test/fixtures/command-link/cases.json, so a change here
// changes that file and the Swift model together.
//
// Writing the link is command-link-write.ts. Nothing here touches the filesystem.

/** Who owns a directory, from the point of view of the user running browxai. */
export type DirOwner = "user" | "root" | "other";

/** What a `browxai` link points at: this install, another browxai install, or
 *  something else. */
export type LinkTargetKind = "this" | "browxai" | "foreign";

/** What sits at `<dir>/browxai`. */
export type CommandAtEntry =
  | { kind: "none" }
  | { kind: "link"; target: string; targetExists: boolean; targetKind: LinkTargetKind }
  | { kind: "file" };

/** The facts a probe gathers for one PATH entry. Owner, mode and writability
 *  describe the resolved directory, after any symlink in the entry. */
export interface PathEntryFacts {
  /** The PATH entry as written. */
  entry: string;
  exists: boolean;
  isDirectory: boolean;
  /** The real path of the directory, every symlink resolved. */
  resolved: string;
  owner: DirOwner;
  /** Permission bits of the resolved directory, e.g. 0o755. */
  mode: number;
  /** The user can create files in it with no escalation. */
  writable: boolean;
  /** Some ancestor of the resolved directory can be changed by a user other than
   *  this one or root. A sticky ancestor whose child on the path is owned by this
   *  user or root does not count, since nobody else can rename that child. */
  ancestorWritableByOther: boolean;
  /** A Homebrew prefix `bin` directory. */
  homebrewBin: boolean;
  command: CommandAtEntry;
}

export interface CommandLinkInput {
  /** Every PATH entry, in PATH order. */
  entries: PathEntryFacts[];
  /** The real path of the home directory. */
  home: string;
  /** The real path of the workspace, when one is set. */
  workspace?: string;
  /** The real path of the app bundle this install runs from, when it does. */
  bundle?: string;
  /** The Homebrew cask manages the link. */
  caskManaged: boolean;
}

/** Why a PATH entry can't take the link. Stable: the goldens and the Swift port
 *  name these. */
export type IneligibleReason =
  | "empty-entry"
  | "relative-entry"
  | "missing"
  | "not-directory"
  | "temp-directory"
  | "app-bundle"
  | "workspace"
  | "other-owner"
  | "world-writable"
  | "group-writable"
  | "ancestor-writable"
  | "not-writable";

export type Eligibility = { eligible: true } | { eligible: false; reason: IneligibleReason };

export interface EntryVerdict {
  entry: string;
  eligibility: Eligibility;
}

/** The decision. `reason` is the stable code a caller maps to text. */
export type CommandLinkDecision =
  | { result: "alreadyLinked"; reason: "already-linked"; dir: string }
  | { result: "replace"; reason: "replace-browxai"; dir: string; oldTarget: string }
  | {
      result: "shadowed";
      reason: "shadowed-by-file" | "shadowed-by-foreign-link" | "shadowed-in-unsafe-directory";
      dir: string;
    }
  | { result: "caskManaged"; reason: "cask-managed" }
  | {
      result: "link";
      reason: "link-home-directory" | "link-path-directory" | "link-homebrew-directory";
      dir: string;
    }
  | {
      result: "noSafeDirectory";
      reason: "no-safe-directory";
      fallback: string;
      exportLine: string;
    };

export interface CommandLinkOutcome {
  decision: CommandLinkDecision;
  /** One verdict per PATH entry, in PATH order. */
  entries: EntryVerdict[];
}

/** Temporary directories: anything there can vanish or be shared. */
const TEMP_ROOTS = ["/tmp", "/private/tmp", "/var/folders", "/private/var/folders"];

/** `path` is `root` or inside it. Both are absolute, normalised paths. */
function within(path: string, root: string): boolean {
  if (root === "/") return true;
  return path === root || path.startsWith(`${root}/`);
}

/** Whether one PATH entry may take the link, and the first reason it can't. */
export function entryEligibility(
  facts: PathEntryFacts,
  input: Omit<CommandLinkInput, "entries" | "caskManaged">,
): Eligibility {
  const no = (reason: IneligibleReason): Eligibility => ({ eligible: false, reason });
  if (facts.entry === "") return no("empty-entry");
  if (!facts.entry.startsWith("/")) return no("relative-entry");
  if (!facts.exists) return no("missing");
  if (!facts.isDirectory) return no("not-directory");
  const dir = facts.resolved;
  if (TEMP_ROOTS.some((root) => within(dir, root))) return no("temp-directory");
  if (input.bundle && within(dir, input.bundle)) return no("app-bundle");
  if (input.workspace && within(dir, input.workspace)) return no("workspace");
  if (facts.owner === "other") return no("other-owner");
  if (facts.mode & 0o002) return no("world-writable");
  if (facts.mode & 0o020) return no("group-writable");
  if (facts.ancestorWritableByOther) return no("ancestor-writable");
  if (!facts.writable) return no("not-writable");
  return { eligible: true };
}

/** An entry a shell would search: absolute and non-empty. `.` and empty entries
 *  name the working directory, which no link should depend on. */
function searched(facts: PathEntryFacts): boolean {
  return facts.entry.startsWith("/");
}

/** One PATH entry with its verdict, so the steps below walk a single list. */
interface Judged {
  facts: PathEntryFacts;
  eligible: boolean;
}

/** Step 1: the first `browxai` on PATH settles the result. */
function firstCommand(judged: Judged[]): CommandLinkDecision | undefined {
  for (const { facts, eligible } of judged) {
    if (!searched(facts) || !facts.exists || !facts.isDirectory) continue;
    const command = facts.command;
    if (command.kind === "none") continue;
    const dir = facts.resolved;
    if (command.kind === "file") return { result: "shadowed", reason: "shadowed-by-file", dir };
    if (command.targetKind === "this") {
      return { result: "alreadyLinked", reason: "already-linked", dir };
    }
    if (command.targetKind === "foreign") {
      return { result: "shadowed", reason: "shadowed-by-foreign-link", dir };
    }
    if (!eligible) return { result: "shadowed", reason: "shadowed-in-unsafe-directory", dir };
    return { result: "replace", reason: "replace-browxai", dir, oldTarget: command.target };
  }
  return undefined;
}

/** Step 3: home directories first, then the rest, Homebrew last; PATH order
 *  within each group. */
function pickDirectory(judged: Judged[], home: string): CommandLinkDecision | undefined {
  const eligible = judged.filter((j) => j.eligible).map((j) => j.facts);
  const inHome = eligible.find(
    (f) => f.owner === "user" && !f.homebrewBin && within(f.resolved, home),
  );
  if (inHome) return { result: "link", reason: "link-home-directory", dir: inHome.resolved };
  const other = eligible.find((f) => !f.homebrewBin);
  if (other) return { result: "link", reason: "link-path-directory", dir: other.resolved };
  const brew = eligible[0];
  if (brew) return { result: "link", reason: "link-homebrew-directory", dir: brew.resolved };
  return undefined;
}

/** Decide where, and whether, to link the command. */
export function decideCommandLink(input: CommandLinkInput): CommandLinkOutcome {
  const judged = input.entries.map((facts) => ({
    facts,
    eligibility: entryEligibility(facts, input),
  }));
  const list = judged.map((j) => ({ facts: j.facts, eligible: j.eligibility.eligible }));
  const cask: CommandLinkDecision | undefined = input.caskManaged
    ? { result: "caskManaged", reason: "cask-managed" }
    : undefined;
  const decision = firstCommand(list) ??
    cask ??
    pickDirectory(list, input.home) ?? {
      result: "noSafeDirectory",
      reason: "no-safe-directory",
      fallback: `${input.home}/.local/bin`,
      exportLine: 'export PATH="$HOME/.local/bin:$PATH"',
    };
  return {
    decision,
    entries: judged.map((j) => ({ entry: j.facts.entry, eligibility: j.eligibility })),
  };
}

/** The Linux release tarball install directory, mirroring `resolve_home` and
 *  `resolve_data_home` in scripts/install.sh character for character: one trailing
 *  slash comes off HOME and off XDG_DATA_HOME, and `$XDG_DATA_HOME/browxai` is used
 *  when that value is absolute, has no `..` segment and is not empty after the
 *  strip. Otherwise it is `<home>/.local/share/browxai`. Pure. */
export function linuxTarballInstallDirs(env: { XDG_DATA_HOME?: string }, home: string): string[] {
  const xdg = env.XDG_DATA_HOME ?? "";
  if (xdg.startsWith("/") && !xdg.endsWith("/..") && !xdg.includes("/../")) {
    const stripped = xdg.endsWith("/") ? xdg.slice(0, -1) : xdg;
    if (stripped !== "") return [`${stripped}/browxai`];
  }
  return [`${home.endsWith("/") ? home.slice(0, -1) : home}/.local/share/browxai`];
}

/** Whether a link target has the shape of a browxai install: the app's bundled
 *  wrapper, the runtime launcher, the npm package's bin, or the Linux release
 *  tarball's `bin`, `current/bin` and `versions/<v>/bin` under `installDirs`
 *  (RFC 0026). Shape only, so a dangling link to a removed install still counts.
 *  The app bundle's id is a probe's check, not this one's.
 *
 *  scripts/install.sh `is_browxai_link_target` answers the same question for the
 *  same targets, and test/scripts/command-link-parity.test.ts keeps the two in
 *  step. The Swift and C# ports take no `installDirs`: they never see a Linux
 *  install.
 *
 *  A target with a `.` or `..` segment (`/./`, `/../` or a trailing `/..`) is never
 *  browxai's. The shape match reads text only, so `versions/../../../usr/bin/x`
 *  would otherwise pass it. */
export function isBrowxaiLinkTarget(
  target: string,
  runtimeDirs: string[] = [],
  installDirs: readonly string[] = [],
): boolean {
  if (
    target.includes("\0") ||
    target.includes("/../") ||
    target.includes("/./") ||
    target.endsWith("/..")
  ) {
    return false;
  }
  if (/\.app\/Contents\/Resources\/bin\/browxai$/.test(target)) return true;
  if (/\/\.browxai-runtime\/bin\/browxai$/.test(target)) return true;
  if (/\/node_modules\/browxai\/dist\/cli\.js$/.test(target)) return true;
  if (
    runtimeDirs.some((dir) => {
      const base = dir.replace(/\/+$/, "");
      return base !== "" && target === `${base}/bin/browxai`;
    })
  ) {
    return true;
  }
  return installDirs.some((root) => {
    if (root.replace(/\/+$/, "") === "") return false;
    if (target === `${root}/bin/browxai` || target === `${root}/current/bin/browxai`) return true;
    const prefix = `${root}/versions/`;
    if (!target.startsWith(prefix)) return false;
    // `versions/*/bin/browxai` in a shell `case` pattern: `*` crosses `/` and may be empty.
    return target.slice(prefix.length).endsWith("/bin/browxai");
  });
}
