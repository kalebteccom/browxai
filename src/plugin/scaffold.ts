// Plan for `browxai plugin init`: validate the package name, work out the
// manifest namespace and render the file tree as an in-memory map. Pure: the
// filesystem writer lives in `./init-command.ts`.

import { isValidNpmPackageName } from "../util/npm-package-name.js";
import { RESERVED_NAMESPACES } from "./manifest.js";
import {
  changelogMd,
  gitignore,
  indexTestTs,
  indexTs,
  packageJson,
  readmeMd,
  schemaDts,
  tsconfigJson,
} from "./scaffold-templates.js";

/** Conventional prefix of a community plugin's package name. */
const NAME_PREFIX = "browxai-plugin-";
/** Same pattern the manifest schema enforces on `browxai.namespace`. */
const NAMESPACE_RE = /^[a-z][a-z0-9_]*$/;
const MAX_NAMESPACE_LENGTH = 64;
/** The first-party scope. A package under it claims the `kalebtec` tier, so a scaffold refuses it. */
const FIRST_PARTY_SCOPE = "@browxai/";

export interface ScaffoldPlan {
  readonly name: string;
  readonly namespace: string;
  /** Last path segment of the package name, the default directory name. */
  readonly dirName: string;
  /** Relative POSIX path to file contents, in write order. */
  readonly files: ReadonlyArray<readonly [path: string, content: string]>;
}

export type ScaffoldPlanResult =
  | { readonly ok: true; readonly plan: ScaffoldPlan }
  | { readonly ok: false; readonly error: string };

/** The package name without its `@scope/`. */
export function unscopedName(name: string): string {
  const slash = name.indexOf("/");
  return slash === -1 ? name : name.slice(slash + 1);
}

/** Why a namespace is unusable, or `undefined` when it is fine. */
export function namespaceProblem(namespace: string): string | undefined {
  if (!NAMESPACE_RE.test(namespace)) {
    return `namespace ${JSON.stringify(namespace)} must match ${String(NAMESPACE_RE)} (lowercase letters, digits and underscores, starting with a letter)`;
  }
  if (namespace.length > MAX_NAMESPACE_LENGTH) {
    return `namespace ${JSON.stringify(namespace)} must be at most ${MAX_NAMESPACE_LENGTH} characters`;
  }
  if (RESERVED_NAMESPACES.has(namespace)) {
    return `namespace ${JSON.stringify(namespace)} is reserved for the core surface`;
  }
  return undefined;
}

/** `@org/browxai-plugin-my-tool` becomes `my_tool`. Returns `""` when nothing usable is left. */
export function deriveNamespace(name: string): string {
  const bare = unscopedName(name);
  const stem = bare.startsWith(NAME_PREFIX) ? bare.slice(NAME_PREFIX.length) : bare;
  return stem.replace(/[-.~]+/g, "_").replace(/^_+|_+$/g, "");
}

/**
 * Validate `name` (and an optional explicit `namespace`) and render the tree.
 * The name goes through the same `isValidNpmPackageName` check the plugin
 * loader applies to `plugins.json`, so a scaffolded package is always one the
 * loader accepts.
 */
export function planScaffold(name: string, namespaceOverride?: string): ScaffoldPlanResult {
  if (!isValidNpmPackageName(name)) {
    return {
      ok: false,
      error: `${JSON.stringify(name)} is not a valid package name: use lowercase letters, digits, "-", "." or "_", with an optional "@scope/" prefix, up to 214 characters (for example browxai-plugin-notes or @acme/browxai-plugin-notes)`,
    };
  }
  if (name.startsWith(FIRST_PARTY_SCOPE)) {
    return {
      ok: false,
      error: `the ${FIRST_PARTY_SCOPE.slice(0, -1)} scope belongs to first-party plugins: pick another name`,
    };
  }
  const bare = unscopedName(name);
  if (bare.startsWith("~")) {
    return {
      ok: false,
      error: `${JSON.stringify(name)} would name a directory starting with "~", which a shell reads as the home directory: pick another name`,
    };
  }
  if (bare.startsWith("-")) {
    return {
      ok: false,
      error: `${JSON.stringify(name)} would name a directory starting with "-", which a shell may read as an option: pick another name`,
    };
  }
  const namespace = namespaceOverride ?? deriveNamespace(name);
  if (namespace === "") {
    return {
      ok: false,
      error: `cannot derive a namespace from ${JSON.stringify(name)}: pass --namespace <ns>`,
    };
  }
  const problem = namespaceProblem(namespace);
  if (problem !== undefined) {
    return {
      ok: false,
      error: namespaceOverride === undefined ? `${problem}: pass --namespace <ns>` : problem,
    };
  }
  const values = { name, namespace };
  return {
    ok: true,
    plan: {
      name,
      namespace,
      dirName: unscopedName(name),
      files: [
        ["package.json", packageJson(values)],
        ["tsconfig.json", tsconfigJson()],
        ["README.md", readmeMd(values)],
        ["CHANGELOG.md", changelogMd(values)],
        [".gitignore", gitignore()],
        ["schema.d.ts", schemaDts(values)],
        ["src/index.ts", indexTs(values)],
        ["src/index.test.ts", indexTestTs(values)],
      ],
    },
  };
}
