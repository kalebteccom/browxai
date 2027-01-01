# Best practices for adopters

Operational practices for teams integrating browxai. Each practice carries its rationale inline; the full analysis lives in [the threat model](./threat-model.md).

## Install

- `npm install browxai --ignore-scripts`: browxai has no install-time scripts; the flag enforces it as defense in depth.
- Pin exact versions in `package.json` for high-assurance deployments (`"browxai": "1.2.3"`, not `^1.2.3`).
- Commit your lockfile. Use `npm ci` or `pnpm install --frozen-lockfile` in CI; never loose `install`.

## Verify

- After install: `npm audit signatures` verifies the published provenance.
- Watch GitHub Security Advisories on `kalebteccom/browxai`.
- `browxai doctor` checks the machine and your settings: Node version, browser, workspace, capabilities, origin policy and plugins. It does not check the install against the published provenance. `npm audit signatures` does that.

## Capability posture

browxai ships every capability past `read`, `navigation`, `action` and `human` off by default, among them `eval`, `byob-attach`, `extensions`, `device-emulation`, `secrets`, `network-body`, `file-io`, `stealth` and `captcha`. Enabling any of these opts in to a broader risk surface. Read `docs/threat-model.md` before enabling a capability.

The capability gate documents what a tool is allowed to reach. It does not contain a tool that has reached it.

## Desktop app permissions

Enabling `native-desktop` lets an agent drive native desktop apps on the host machine. On macOS with `Browxai.app` connected, every installed app that is not blocked is allowed by default, behind a prompt answered with Touch ID, Apple Watch, or your login password (Deny is the default).

- **Use "Apps that open without asking" deliberately.** Adding an app from the prompt ("Don't ask again for `<app>`") or in `Browxai.app` Capabilities skips future prompts and Touch ID for that app. That includes high-reach apps such as browsers, terminals, and password managers: saved entries have no expiry and stay until you remove them. Each use of a saved high-reach app writes an audit line (`desktop open <identity> via always-allow (<category>)`) to the daemon log and shows a passive notice in the menu bar and macOS Notification Center, and the daemon re-verifies the app's code signature on each silent open or launch. Nothing bounds what an agent does inside an allowed app, so a saved terminal stays same-user shell access until removed.
- **Block sensitive apps explicitly.** Add banking, finance, or other apps an agent should never touch to "Blocked apps" (`desktopPermaban` in `Browxai.app`, or `BROWX_DESKTOP_PERMABAN` in the environment). Blocked apps override every allow with `desktop-app-permabanned` and no prompt. Browxai's own windows, System Settings, and macOS/Windows/Linux security and authentication dialogs sit on a built-in block list that nobody can remove.
- **Keep the settings seal intact.** `Browxai.app` seals its desktop app lists and version 2 settings in `daemon-settings.json` with an HMAC (`browxai-desktop-lists-seal-v4`) keyed from a login Keychain item scoped to Browxai. Do not hand-edit `daemon-settings.json`: a tampered or replayed file fails closed and drops file-sourced allows while keeping bans.
- **Headless and CLI deployments fail closed.** Without `Browxai.app`'s approval channel, default-prompt stays off: configure `BROWX_DESKTOP_APPS`, `BROWX_DESKTOP_APP`, and `BROWX_DESKTOP_PERMABAN` in the server's environment. High-reach apps listed only through `BROWX_DESKTOP_APPS` still require a human channel and refuse with `desktop-app-needs-person` when headless.

## Plugin trust

Plugins are in-process JS modules with full Node access. Treat plugin adoption like a dependency review:

- Prefer `@browxai/*` first-party plugins (and the bare `browxai` host package).
- For a third-party plugin, read what it declares (`browxai plugin info <pkg>`) and audit the live set with `plugins_list`.
- Read [plugin governance](./plugin-governance.md) for what the trust tier does and does not tell you.

The trust tier is a label describing where code came from. It is not enforcement: the loader gates every tier identically, and nothing intercepts a plugin's calls to check it only touches what it declared. A plugin runs in the host process with the host's permissions.

## Run it in a container

This is the one control on this page that is a boundary. The rest are policy.

Everything else browxai ships (capability gates, the origin allow/blocklist, confirmation hooks, trust tiers) is administrative. It governs what the tool surface will do on request. None of it constrains what already-running code in the host process can reach, because none of it can: the process has whatever the OS gave it. A capability gate documents what a tool is allowed to reach. It does not contain a plugin that has reached past it.

So for any deployment where you did not write every plugin yourself, or where an off-by-default capability is on, put the process inside something the OS enforces:

- Run in an ephemeral container or VM. [`deploy/Dockerfile`](https://github.com/kalebteccom/browxai/blob/main/deploy/Dockerfile) is a working starting point: Playwright's base image, a non-root user, `--ignore-scripts`, and a workspace volume. [`deploy/compose.yaml`](https://github.com/kalebteccom/browxai/blob/main/deploy/compose.yaml) runs it with a read-only root filesystem, no capabilities and no published port.
- Run as a non-root user. The reference Dockerfile already does.
- Set `BROWX_HEADLESS=1`. A container has no display and browxai launches headed unless told otherwise. The reference Dockerfile sets it.
- Give the container no route to your local network. A plugin or a page that reaches your internal services is the lateral-movement case, and network policy is where you stop it.
- Mount `$BROWX_WORKSPACE` as a volume so profiles, screenshots, downloads and diagnostics live outside the writable layer and can be inspected or discarded independently.
- Treat an authenticated profile inside the container as a live credential. It is one.
- Run browxai in a container or VM you are happy to lose. The browsers it launches use Chromium's OS sandbox only where the host supports it: `BROWX_CHROMIUM_SANDBOX=auto` (the default) turns it on for a non-root user on macOS, Windows and Linux (the bundled Chromium also needs user namespaces), and launches with `--no-sandbox` as root, in a container, or when the sandbox fails to start. Check what a host got with `browxai doctor`. Where it is off, do not point browxai at hostile pages from a machine that holds secrets. Set `BROWX_CHROMIUM_SANDBOX=on` to refuse a launch that would go without it. Each session's `open_session` result carries `chromiumSandbox` with `on` and the reason. For the reference container, `deploy/compose.sandbox.yaml` turns the sandbox on with a seccomp profile and `deploy/compose.egress.yaml` cuts the container off from private and metadata addresses; both are untested, see the containers guide.

Node's `--permission` model is not a substitute here. It is process-wide, and browxai legitimately needs filesystem access for profiles and downloads plus child-process access to launch a browser, so the permissions that would matter are exactly the ones it must hold. Per-plugin restriction is not achievable while plugins are in-process; that would require out-of-process plugins, which the v1 runtime deliberately does not do.

## CI hygiene for adopter pipelines

If you integrate browxai into your own CI:

- Pin every GitHub Action by full SHA.
- Use `permissions: {}` at workflow level; elevate per-job only.
- Avoid third-party GitHub Apps that require org-wide write access.
- Use `npm ci --ignore-scripts` in CI as a baseline.
- Run browxai itself in a container in the pipeline. A CI runner is a machine with credentials on it, and hot-testing a branch means driving a browser at code that has not been reviewed yet.

## Deployment checklist

Before a browxai process handles anything you would mind losing:

- [ ] Running in a container or VM, not directly on the host.
- [ ] Non-root user.
- [ ] No route from the container to your internal network.
- [ ] `$BROWX_WORKSPACE` on a mounted volume, not the container's writable layer.
- [ ] Exact version pinned, lockfile committed, `--ignore-scripts` on install.
- [ ] `npm audit signatures` clean after install.
- [ ] Every enabled off-by-default capability has a reason someone can state out loud, checked against [the threat model](./threat-model.md).
- [ ] Every installed plugin's declared capabilities reviewed via `plugins_list`.
- [ ] Any authenticated profile treated as a credential: not baked into an image, not committed, rotated when the container is.
