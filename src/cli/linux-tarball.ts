// Recognises a browxai that runs from the Linux release tarball (RFC 0026). The
// installer (scripts/install.sh) lays it out as
//
//   <install>/.browxai-managed
//   <install>/current -> versions/<v>
//   <install>/versions/<v>/{bin/browxai, node/bin/node, app/dist/cli.js, ...}
//
// and the `bin/browxai` wrapper sets BROWX_INSTALL_KIND=linux-tarball and
// BROWX_INSTALL_DIR before it execs the bundled node on `app/dist/cli.js`.
//
// `browxai doctor` and `browxai runtime` use this to tell a tarball install from
// an npm runtime: the bundled node has no `npm-cli.js`, so `browxai runtime
// install` cannot work there and the install updates by re-running install.sh.

import { existsSync } from "node:fs";
import { join } from "node:path";

/** The wrapper's BROWX_INSTALL_KIND value. */
export const LINUX_TARBALL_KIND = "linux-tarball";

/** The file the installer drops in the install directory. */
export const LINUX_TARBALL_MARKER = ".browxai-managed";

const TARBALL_CLI = /^(.*)[\\/]versions[\\/]([^\\/]+)[\\/]app[\\/]dist[\\/]cli\.js$/;
const NPM_PACKAGE_CLI = /[\\/]node_modules[\\/]browxai[\\/]dist[\\/]cli\.js$/;

export interface LinuxTarballInstall {
  /** `${XDG_DATA_HOME:-$HOME/.local/share}/browxai`, where the marker sits. */
  installDir: string;
  /** The name of the version directory the real `cli.js` sits in, when known. */
  versionDir: string | undefined;
}

export interface LinuxTarballDeps {
  env: NodeJS.ProcessEnv;
  /** The real path of the `cli.js` this process runs. */
  selfCli: string;
  /** Whether a path exists. Tests replace it. */
  exists?: (path: string) => boolean;
}

/** The Linux tarball install this process runs from, or undefined.
 *
 *  Two signals, both needing the installer's marker file: the real path of
 *  `cli.js` (`<install>/versions/<v>/app/dist/cli.js`), or the wrapper's
 *  BROWX_INSTALL_KIND and BROWX_INSTALL_DIR. The path wins when both exist, and
 *  the variables count only when this process is not an npm package, so a child
 *  that inherits them from a tarball parent is not taken for one. */
export function linuxTarballInstall(deps: LinuxTarballDeps): LinuxTarballInstall | undefined {
  const exists = deps.exists ?? existsSync;
  const marked = (dir: string): boolean => exists(join(dir, LINUX_TARBALL_MARKER));
  const fromPath = TARBALL_CLI.exec(deps.selfCli);
  if (fromPath?.[1] && marked(fromPath[1])) {
    return { installDir: fromPath[1], versionDir: fromPath[2] };
  }
  if (NPM_PACKAGE_CLI.test(deps.selfCli)) return undefined;
  const dir = deps.env.BROWX_INSTALL_DIR?.trim();
  if (
    deps.env.BROWX_INSTALL_KIND === LINUX_TARBALL_KIND &&
    dir &&
    dir.startsWith("/") &&
    marked(dir)
  ) {
    return { installDir: dir, versionDir: undefined };
  }
  return undefined;
}

/** What `browxai runtime <verb>` prints on a Linux tarball install. */
export function linuxTarballRuntimeMessage(install: LinuxTarballInstall): string {
  return (
    `browxai runtime: this copy is a Linux release tarball install (${install.installDir}). ` +
    "It updates by re-running install.sh, which swaps the version in place. " +
    "To manage an npm runtime instead, install browxai with npm on a host that has Node and npm, " +
    "or set BROWX_RUNTIME_NODE to a node that ships npm and run browxai runtime install again.\n"
  );
}
