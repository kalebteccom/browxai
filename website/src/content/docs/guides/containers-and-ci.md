---
title: Run browxai in a container and in CI
description: Build the reference Docker image, run it with the reference compose file, keep a workspace volume, share one server between containers over a socket, run a script in a CI job, and leave the right capabilities off.
---

This page gets browxai running headless in a container, then in a CI job. It
starts from the reference
[`deploy/Dockerfile`](https://github.com/kalebteccom/browxai/blob/main/deploy/Dockerfile)
in the repository, and from
[`deploy/compose.yaml`](https://github.com/kalebteccom/browxai/blob/main/deploy/compose.yaml),
which runs it with the safe defaults on. Nothing here opens a TCP port, and the
[security section](#security-for-a-pipeline) at the end says what to leave off.

## The reference image

The Dockerfile starts from Playwright's own image, `mcr.microsoft.com/playwright`.
That base gives you Chromium with the system libraries it needs and a non-root
user called `pwuser`. The tag is followed by the image's multi-arch digest, so a
moved tag cannot change what you build. The Dockerfile then installs browxai into
that user's home directory with `npm install --ignore-scripts`, puts the
installed `browxai` command on `PATH`, sets four `BROWX_*` environment
variables (plus `NODE_ENV=production`) and declares `/workspace` as a volume.

### Why the tag has to match

browxai pins `playwright-core` to one exact version, and the base image tag names
the same version (`v1.65.1-noble` for browxai 0.38.0). The browser inside the
image is the build that Playwright version expects. With any other tag the
browser and the driver disagree, and the first session fails with Playwright's
"Executable doesn't exist" error.

The build argument `BROWXAI_VERSION` names the browxai release to install, and the
build stops with a message when you leave it out. Read that release's Playwright
version from the registry:

```bash
npm view browxai@0.38.0 dependencies.playwright-core
```

When you move to a newer browxai whose Playwright version differs, change the tag
and its digest in the same edit. The digest is the index digest of that tag on
`mcr.microsoft.com`.

The image installs browxai from the registry with `npm install` and no lockfile.
npm checks the browxai tarball against the integrity hash the registry gives for
that version, so you get the release you named. browxai's own dependencies float:
each resolves to the newest version its range allows on the day you build, so two
builds of the same browxai version can differ. For a reproducible image, build
once, tag it, and run that image, or add your own lockfile and install with
`npm ci`. The repository ships no lockfile for the image, because the version is a
build argument and one lockfile fits one version. To make one for the version you
build:

```bash
mkdir browxai-lock && cd browxai-lock
npm install --package-lock-only --ignore-scripts --save-exact browxai@0.38.0
cp package.json package-lock.json ../deploy/
```

The `npm install` line resolves the whole tree from the registry without
downloading a tarball or running a script; it was run once against 0.33.1. Then
replace the `npm install` line of the Dockerfile with these two:

```dockerfile
COPY --chown=pwuser:pwuser package.json package-lock.json ./
RUN npm ci --ignore-scripts
```

`npm ci` installs exactly what the lockfile names and checks every tarball against
its integrity hash. Make a new lockfile whenever you change the version. The
Dockerfile change is not built or run here.

### Build and check it

```bash
docker build --build-arg BROWXAI_VERSION=0.38.0 -t browxai-ref deploy/
docker run --rm browxai-ref doctor
```

The entrypoint is `browxai`, so anything after the image name is a browxai
subcommand. `doctor` prints one line per area and exits 0 when nothing failed.

### What the image sets

| Setting                        | Why                                                                                                                                                                                                                            |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `BROWX_HEADLESS=1`             | A container has no display. browxai launches headed unless told otherwise, and the first session fails without a display.                                                                                                      |
| `BROWX_WORKSPACE=/workspace`   | All browxai file IO is rooted here, never in the working directory. Profiles, screenshots and downloads land in this directory.                                                                                                |
| `BROWX_CHANNEL=chromium`       | The image has Playwright's Chromium and no Google Chrome. Without this, every session is refused with `chrome-not-installed`.                                                                                                  |
| `BROWX_DENY_PRIVATE_NETWORK=1` | The egress guard refuses loopback, RFC 1918, CGNAT and unique-local addresses, on top of the cloud-metadata and link-local addresses it always refuses. A page cannot send the browser to the host's LAN or another container. |
| `USER pwuser`                  | browxai and Chromium run as a non-root user. `/workspace` is created and owned by that user with mode `0700` in the image.                                                                                                     |
| `VOLUME ["/workspace"]`        | Mount a volume here to keep the workspace out of the container's writable layer, so you can inspect it or throw it away on its own.                                                                                            |

A named volume that starts empty takes its ownership from the image, so
`pwuser` can write to it. A bind mount hides the image's directory. The host
directory has to be writable by the uid `pwuser` has inside the image.

Run it as a stdio MCP server, which is what the entrypoint does with no arguments.
Keep stdin open with `-i`:

```bash
docker run -i --rm --init -v browxai-workspace:/workspace browxai-ref
```

`--init` adds a small init process, so Chromium's child processes get reaped and
signals reach browxai.

### Which browser it launches

With no `BROWX_CHANNEL`, a session launches the installed Google Chrome and
nothing else. The Playwright image has none, so without the opt-in every session
is refused with `chrome-not-installed`. The reference image sets
`BROWX_CHANNEL=chromium`, which launches the bundled Chromium. Set it in any
container or CI job that has no Google Chrome, your own images included.

### Sandbox flags and shared memory

browxai adds no `--disable-dev-shm-usage` to the Chromium launch, and it never
writes `--no-sandbox` itself. The flags it builds itself are few:
`--disable-web-security` and `--disable-site-isolation-trials` only when
`BROWX_DISABLE_WEB_SECURITY` is set, the extension flags when you load an
extension, and three background-throttling flags when `open_session` gets
`backgroundThrottling: "disabled"`. It also drops Playwright's
`--enable-automation` switch. See `src/session/launch-options.ts` and
`src/session/chromium-launch-posture.ts`.

Chromium's own OS sandbox is a separate setting, `BROWX_CHROMIUM_SANDBOX`
(config key `chromiumSandbox`). In the Playwright source browxai builds on,
Chromium gets `--no-sandbox` unless a launch sets `chromiumSandbox: true`, and
`--disable-dev-shm-usage` is among Playwright's default switches. The setting
decides whether browxai passes `chromiumSandbox: true`:

| Value            | What a launched browser does                                                                                                                                 |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `auto` (default) | Asks for the sandbox when the process is not root, not in a container, and the host can run it. Otherwise launches with `--no-sandbox` and logs one warning. |
| `on`             | Always asks for the sandbox. A launch that cannot start it fails, and the error names `BROWX_CHROMIUM_SANDBOX=off`.                                          |
| `off`            | Playwright's default: `--no-sandbox`. A `serve --socket` daemon prints one warning at start; a stdio server prints none.                                     |

`auto` launches with `--no-sandbox` in exactly these cases, and in no other:

1. The process runs as root, on any platform.
2. On Linux, the process is in a container (see below for how that is detected).
3. On Linux, the browser is the bundled Chromium or the headless shell, and the
   kernel allows no user namespaces (`user.max_user_namespaces` is 0 or
   `kernel.unprivileged_userns_clone` is 0) or an AppArmor policy restricts them
   (`kernel.apparmor_restrict_unprivileged_userns` is 1).
4. This launch failed with an error that names the sandbox and was retried without
   it, or, outside a `serve --socket` daemon, an earlier launch of the same browser
   in this process did.

Each fallback shows in three places. The server prints one warning at start when
cases 1 to 3 already apply, and when the process is a `serve --socket` daemon the
line names the socket a renderer exploit could reach. `browxai doctor` shows its
`chromium-sandbox` row as a warning. `open_session` and `list_sessions` carry a
`chromiumSandbox` field (`on`, `mode`, `reason`) for every Chromium browser
browxai launched, so `on: false` and the reason are in the session's own result.
A daemon keeps the fallback, because the reference container, CI runners that run
as root, and a Linux desktop with an AppArmor policy on user namespaces all run
`serve --socket` and have no sandbox to start. `BROWX_CHROMIUM_SANDBOX=on` is the
setting that refuses a launch without the sandbox.

A container is detected from `/.dockerenv`, `/run/.containerenv` or a container
name in `/proc/1/cgroup`. A container running the reference image needs no
setting: `auto` launches Chromium with `--no-sandbox` and the container is the
boundary around page content, as it was before this setting existed. The warning
prints once per process. Set `BROWX_CHROMIUM_SANDBOX=off` (for example
`-e BROWX_CHROMIUM_SANDBOX=off` on `docker run`) to say that is on purpose and
drop the warning. A `serve --socket` daemon still prints one line at start with
`off`, because its socket is in reach of a page. CI runners that run as root get the same result for the same
reason, because Chromium does not start its sandbox as root.

Container detection reads marker files and cgroup hints, and a host on cgroup v2
with no marker file (some containerd and Kubernetes setups) shows neither. There
the first launch asks for the sandbox, fails, retries once without it and logs
one warning. Later launches in the same process remember that and skip the sandbox
with no second failed start. `BROWX_CHROMIUM_SANDBOX=off` skips the first attempt
too. A `serve --socket` daemon remembers no failure: each launch tries the
sandbox again and each downgrade prints its own warning, so one failure (a pids
limit hit by many sessions, say) does not downgrade every later session.

On Windows `auto` tries the sandbox and has no launch-time failure signal for a
restricted environment, such as a Server Core container or a service account. If
pages crash there, set `BROWX_CHROMIUM_SANDBOX=off`. Windows is not verified.

`on` in a container needs an environment that supports Chromium's sandbox. When
a launch fails on it, Playwright's own message says to "Configure your environment
to support sandboxing". For the reference container,
[Turn the sandbox on in the container](#turn-the-sandbox-on-in-the-container)
has an override that is meant to give it what it needs, untested. To see what
`auto` decided on a host and why, run `browxai doctor` there. Its
`chromium-sandbox` row says.

A Chrome you start yourself and attach to keeps its own sandbox, including one
started with `browxai chrome start`. With the sandbox off, the container is the
boundary around page content, and the capability gates and origin lists are
policy. That makes the non-root user and the security section below matter.

## The reference deployment

[`deploy/compose.yaml`](https://github.com/kalebteccom/browxai/blob/main/deploy/compose.yaml)
builds that image and runs one long-lived `browxai serve --socket` daemon from it,
for an MCP client on the same machine. It carries no secret and has no default
version, so you name the release you checked:

```bash
export BROWXAI_VERSION=0.38.0
docker compose -f deploy/compose.yaml up -d --build
```

The service starts with these settings:

| Setting                                           | What it does                                                                                                                                          |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `user: pwuser`                                    | The image's non-root user.                                                                                                                            |
| `read_only: true`                                 | The root filesystem cannot be written. browxai writes to the workspace volume and Chromium to the scratch below.                                      |
| `tmpfs: /tmp`, `HOME=/tmp`                        | 512 MB of scratch in memory, mounted `noexec,nosuid,nodev`, gone when the container stops. Chromium's config and temporary profiles land here.        |
| `pids_limit: 512`                                 | Room for several Chromium sessions, each of which runs tens of processes, and a stop for a fork bomb.                                                 |
| `mem_limit: 2g`                                   | Enough for one or two ordinary pages. Not measured here: raise it for heavy pages.                                                                    |
| `shm_size: 1g`                                    | Chromium's shared memory, in place of Docker's 64 MB default.                                                                                         |
| `logging: local, max-size 10m`                    | Caps the container log, so a chatty page cannot fill the disk.                                                                                        |
| `cap_drop: ALL`, `no-new-privileges`              | No extra capabilities, and a process cannot gain any.                                                                                                 |
| `init: true`                                      | Reaps Chromium's child processes and passes signals on.                                                                                               |
| `BROWX_CAPABILITIES=read,navigation,action,human` | The default capability set, written out. Add to it only for what a job needs.                                                                         |
| `BROWX_CHROMIUM_SANDBOX=off`                      | Chromium launches with `--no-sandbox`, as `auto` would in a container. The daemon prints one warning at start that names its socket.                  |
| `BROWX_DENY_PRIVATE_NETWORK=1`                    | The egress guard refuses the private network as well as cloud metadata. `BROWX_EGRESS_ALLOW_HOSTS`, commented out, lets a host the job tests through. |
| no `ports`                                        | The only listener is the socket in the workspace volume, mode `0600`.                                                                                 |

`BROWX_CHROMIUM_SANDBOX=on` refuses a launch that cannot start the sandbox. This
container drops every capability and keeps Docker's default seccomp profile, which
blocks the user namespaces Chromium's sandbox needs, so `on` fails here as the file
ships. [Turn the sandbox on in the container](#turn-the-sandbox-on-in-the-container)
is the override for that.

With the sandbox off, a renderer exploit in a page runs as `pwuser`, the same user
as the daemon. From there it can connect to `/workspace/browxai.sock` and drive
every capability that is enabled, read the profiles, cookies and downloads in
`/workspace`, and reach any network the container can reach: your host's LAN, the
cloud metadata address `169.254.169.254` on a cloud runner, and other services in
the same compose project. The container bounds only the escape to the host.
`cap_drop`, `read_only` and the non-root user make that escape harder and do
nothing about the rest. So:

- Run the container on a network with no route to internal services.
  [Block private networks](#block-private-networks) has a compose override and the
  host rules. An `internal` Docker network does it too when the pages are local to
  the deployment.
- Give it only the capabilities the job needs, and leave the rest of the list off.
- Keep nothing in `/workspace` that you would not hand to the pages you visit.

See [Sandbox flags and shared memory](#sandbox-flags-and-shared-memory).

### The egress guard

The image and the compose file set `BROWX_DENY_PRIVATE_NETWORK=1`. Every session's
browser then refuses requests to loopback, RFC 1918 (`10.0.0.0/8`, `172.16.0.0/12`,
`192.168.0.0/16`), CGNAT (`100.64.0.0/10`, which Tailscale uses) and unique-local IPv6
addresses, and to the cloud-metadata and link-local addresses it refuses everywhere.
The guard checks the URL `navigate` is given, each redirect hop, the page's own
requests, frames, popups, workers and WebSockets, and the address the browser
connected to. A refusal reaches the agent as one `egress-guard:` line that names the
host and the class of address, never the address a name resolved to.

A job that tests an app in another compose service reaches it on a private address.
List that host:

```yaml
environment:
  BROWX_EGRESS_ALLOW_HOSTS: app,api.internal
```

An address entry (`172.18.0.5`) also lets through a name that resolves to it. The
list is read at start and `set_config` cannot change it. With the private network
denied, a name the guard cannot resolve is refused (list it if the job needs it), and
pages cannot register a service worker.

The firewall advice above still holds, and for metadata it is the control. The guard
is policy inside the browser: a page whose DNS answers the guard with a public
address and the browser with `169.254.169.254` reads the response, and a renderer
exploit is past the guard entirely. Deny metadata and private ranges at the network
level under the container. The
[threat model](/security/threat-model/#egress-guard) lists what gets through.

### Turn the sandbox on in the container

**Untested.** Nothing in the repository has run this override, and no release
claims it works. It is here so you can try `on` without writing a seccomp profile
yourself.

[`deploy/compose.sandbox.yaml`](https://github.com/kalebteccom/browxai/blob/main/deploy/compose.sandbox.yaml)
changes two things on top of the reference file:

- It sets the seccomp profile
  [`deploy/seccomp-chromium.json`](https://github.com/kalebteccom/browxai/blob/main/deploy/seccomp-chromium.json).
  That file is Docker's default profile (moby/profiles at commit `9ee3204f`) with
  one rule added at the end, which allows `clone`, `unshare` and `chroot` without
  `CAP_SYS_ADMIN`. Chromium's namespace sandbox uses them to create its user, PID
  and network namespaces and to chroot into an empty directory. `mount`, `setns`,
  `bpf` and the rest stay as Docker has them.
- It sets `BROWX_CHROMIUM_SANDBOX=on`, so a launch that cannot start the sandbox
  fails with the cause. It never falls back.

Everything else stays: `cap_drop: ALL`, `no-new-privileges`, the read-only root and
`pwuser`. The namespace sandbox does not need a setuid helper, so
`no-new-privileges` does not stop it.

**`on` here is a trade-off.** The added rule (the last entry of `syscalls`, index 62) allows `clone`
and `unshare` with any flags, and Docker's default already allows `AF_NETLINK`
sockets. So any code in the container, an exploited renderer included, can create a
user and a network namespace, hold `CAP_NET_ADMIN` inside it, and reach the kernel's
nf_tables code from there. That is the attack surface of CVE-2022-1015,
CVE-2023-32233 and CVE-2024-1086. `mount` and `setns` stay blocked. Filtering the
`clone` flags would not help, because Chromium needs `CLONE_NEWUSER`,
`CLONE_NEWPID` and `CLONE_NEWNET` together. You get Chromium's sandbox between a
page and browxai's daemon, and you give the container more of the host kernel to
attack. Keep the host kernel patched if you choose it.

Check the merged file once before you start it. Nothing in the repository has
run this:

```bash
docker compose -f deploy/compose.yaml -f deploy/compose.sandbox.yaml config
```

The `security_opt` list should hold both `no-new-privileges:true` and the seccomp
entry, and the environment should show `BROWX_CHROMIUM_SANDBOX: "on"`.

```bash
export BROWXAI_VERSION=0.38.0
docker compose -f deploy/compose.yaml -f deploy/compose.sandbox.yaml up -d --build
docker exec browxai-reference browxai call open_session '{"session":"check","mode":"incognito"}'
```

When `open_session` returns `ok: true` with `chromiumSandbox.on: true`, the
sandbox started. When it fails, the error quotes Chromium's message. The usual
causes are on the host:

- The kernel allows no unprivileged user namespaces (`sysctl user.max_user_namespaces`
  is 0).
- Ubuntu 23.10 and later restrict them with AppArmor
  (`kernel.apparmor_restrict_unprivileged_userns=1`), and Docker's `docker-default`
  AppArmor profile does not grant `userns`. Give this container its own AppArmor
  profile that allows `userns` (`security_opt: apparmor=<profile>`). Leave the host
  sysctl as it is: turning it off opens user namespaces to every process on the
  host.
- Compose could not find the profile. Compose v2 reads the path relative to the
  project directory (`deploy/`). Give the absolute path if your version reads it
  from the shell's directory.

### Block private networks

**Untested.** Nothing in the repository has run this override or these rules.

A page should reach the public sites the job visits and nothing on your side of the
network. Compose cannot filter destinations, so
[`deploy/compose.egress.yaml`](https://github.com/kalebteccom/browxai/blob/main/deploy/compose.egress.yaml)
puts the container on its own IPv4 bridge named `br-browxai`, and host rules on that
interface do the blocking. The rules match the interface name, so the network has no
fixed subnet; a pinned one could overlap a LAN or VPN route on the host and cut off a
remote session. Run the rules as root on the Docker host (Linux; Docker Desktop has
no host chain to add them to) before you start the container. iptables matches the
interface by name, so it does not have to exist yet.

```bash
set -eu
if ! iptables -n -L DOCKER-USER >/dev/null 2>&1; then
  echo "no DOCKER-USER chain: Docker is not managing iptables here (nftables backend or firewalld); use the nftables rules" >&2
  exit 1
fi
for net in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 127.0.0.0/8 169.254.0.0/16 \
           100.64.0.0/10 168.63.129.16/32 192.0.0.0/24 198.18.0.0/15 \
           224.0.0.0/4 240.0.0.0/4 0.0.0.0/8; do
  iptables -I DOCKER-USER -i br-browxai -d "$net" -j REJECT
done
iptables -I INPUT -i br-browxai -j REJECT
iptables -I INPUT -i br-browxai -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
# IPv6 is off on the network; reject anything that leaves the bridge over it anyway.
v6chain=DOCKER-USER
ip6tables -n -L DOCKER-USER >/dev/null 2>&1 || v6chain=FORWARD
ip6tables -I "$v6chain" -i br-browxai -j REJECT
ip6tables -I INPUT -i br-browxai -j REJECT

BROWXAI_VERSION=0.38.0 docker compose -f deploy/compose.yaml -f deploy/compose.egress.yaml up -d --build
```

The script stops at the first error, and first checks that Docker manages a
`DOCKER-USER` chain. With Docker's nftables backend or firewalld there is none, and
the script exits before adding anything, so a half-applied set cannot go unnoticed;
use the nftables form below there.

The ranges are the private networks (RFC 1918), loopback, link-local (which holds
the `169.254.169.254` metadata address of AWS, GCP and Azure), CGNAT
`100.64.0.0/10` (Tailscale, and Alibaba Cloud's `100.100.100.200` metadata
address), Azure's `168.63.129.16`, IETF protocol assignments `192.0.0.0/24`,
benchmarking `198.18.0.0/15`, multicast and the reserved `240.0.0.0/4`. IPv6 is off
on the network, and the `ip6tables` lines reject any IPv6 from the bridge anyway.
`DOCKER-USER` catches traffic the host forwards. The `INPUT` rules catch traffic to
the host itself, whose bridge address is the container's gateway.

DNS goes to Docker's embedded resolver at `127.0.0.11` inside the container. How
dockerd forwards the query on depends on the Docker version. If the query leaves
through the container's network and your upstream resolver has a private address,
these rules block it and every page fails to load: the setup fails closed. Allow
that one resolver address with a rule above the `REJECT` rules.

The same rules for a host that uses nftables directly. The `inet` table covers IPv4
and IPv6 in one place:

```
table inet browxai_egress {
  chain forward {
    type filter hook forward priority -1; policy accept;
    iifname "br-browxai" meta nfproto ipv6 reject
    iifname "br-browxai" ip daddr { 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 127.0.0.0/8, 169.254.0.0/16, 100.64.0.0/10, 168.63.129.16, 192.0.0.0/24, 198.18.0.0/15, 224.0.0.0/4, 240.0.0.0/4, 0.0.0.0/8 } reject
  }
  chain input {
    type filter hook input priority -1; policy accept;
    iifname "br-browxai" ct state established,related accept
    iifname "br-browxai" reject
  }
}
```

Rules added this way are gone after a reboot unless you save them with your
distribution's tool. To combine both overrides, pass all three files:
`-f deploy/compose.yaml -f deploy/compose.sandbox.yaml -f deploy/compose.egress.yaml`.

The container is named `browxai-reference`, so an MCP client can start the stdio
bridge inside it with `docker exec`. The client's server entry is a command:

```bash
claude mcp add browxai --scope user -- docker exec -i browxai-reference browxai bridge
```

[Connect MCP clients to one daemon](/guides/bridge/) covers what the bridge
relays and what happens when the daemon stops. The shell route works the same
way:

```bash
docker exec browxai-reference browxai tools
docker exec browxai-reference browxai call open_session '{"session":"work","mode":"incognito"}'
```

The compose file sets `BROWX_SOCKET`, so neither command needs `--socket`. To stop
the daemon, run `docker compose -f deploy/compose.yaml down -t 40`. The daemon can
take 35 seconds to close its sessions, and Docker kills it after 10 by default. A
killed daemon leaves a HAR being recorded unscrubbed. The workspace volume
stays until you remove it with `docker volume rm browxai-reference_workspace`.

To ask a person before any site outside a list, uncomment `BROWX_ALLOWED_ORIGINS`
in the file. See the [security section](#security-for-a-pipeline).

### Check a release

[`test/scripts/reference-deployment-smoke.sh`](https://github.com/kalebteccom/browxai/blob/main/test/scripts/reference-deployment-smoke.sh)
checks that a published version still works as this deployment. Given
`--version X.Y.Z` it:

1. Checks that the npm registry serves that version and that its `playwright-core`
   pin equals the Playwright tag in `deploy/Dockerfile`.
2. Parses `deploy/compose.yaml` with that version, when the Compose plugin is installed.
3. Builds the image from the package on the registry.
4. Runs one container with the compose file's settings and no network (`--network none`,
   since the page is served on loopback inside it) and checks `browxai --version`,
   `browxai doctor --json` (the `runtime` and `node` rows must be ok, every other row
   is printed and never fails the run), and an `open_session`, `navigate` and `snapshot`
   on a page the container serves to itself.

It exits non-zero with one plain line on the first thing that fails. The
`reference-deployment-smoke` workflow runs it from the Actions tab with a version
input. It runs by hand only and uses no secret. It ran once against the
published 0.30.0 and passed (GitHub Actions run 48917091032, 2026-12-12).

What it does not do: it never starts the compose file, so `browxai serve --socket`,
the socket's `0600` mode, the healthcheck and `browxai bridge` are not exercised.
It also runs with no network, so it says nothing about the container's network. After
a release, check those by hand, one command each:

```bash
# the compose file starts, and the daemon's socket appears (waits for the healthcheck)
BROWXAI_VERSION=X.Y.Z docker compose -f deploy/compose.yaml up -d --build --wait

# the socket is owner-only and owned by the container's user: prints "600 pwuser"
docker exec browxai-reference stat -c '%a %U' /workspace/browxai.sock

# the bridge reaches the daemon: prints one JSON-RPC response with a result
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"check","version":"0"}}}' \
  | docker exec -i browxai-reference browxai bridge
```

### Watch a session and answer its prompts

With the compose file as it ships, nobody can. A prompt from `await_human` or a
confirmation hook goes to a DevTools console in the page's own isolated world, and
a headless container with no display and no published port has no console to
answer from. The call waits out its timeout (five minutes unless `timeoutMs`
says otherwise, one hour at most) and a confirmation hook refuses. The
`BROWX_ALLOWED_ORIGINS` line in the compose file would hit this wall.

The other answer path is the operator channel, and it comes with two limits.

- browxai ships no program that plays the person's side on Linux or in a
  container. The channel is a Unix socket that a program of yours listens on.
  browxai dials it, never listens. The wire format (JSON lines, a handshake
  proved with a shared token, request and answer frames) is written up in
  [`docs/integrations/remotxai.md`](https://github.com/kalebteccom/browxai/blob/main/docs/integrations/remotxai.md)
  and, for the live view, in the
  [tool reference](https://github.com/kalebteccom/browxai/blob/main/docs/tool-reference.md).
  `Browxai.app` and the Windows app are the listeners for their own daemons.
- The stream is one way. The protocol has no frame that sends a click or a
  keystroke into the page, so a person cannot take over the mouse of a session in
  the container. What a person can do is answer: acknowledge, confirm, choose,
  type a value, approve, deny or abort.

To set it up on the reference compose file, add a second file that turns the
capabilities on and names the socket. It is yours, not part of the repository:

```yaml
# operator.yaml
services:
  browxai:
    environment:
      BROWX_CAPABILITIES: read,navigation,action,human,operator-channel,live-view
      BROWX_OPERATOR_SOCKET: /workspace/operator/operator.sock
      BROWX_OPERATOR_TOKEN: ${BROWX_OPERATOR_TOKEN:?set a token of at least 16 characters}
```

Leave `live-view` out of the list when you only need prompts answered. `live-view`
needs `operator-channel`, and with it on alone the server refuses to start.

Then, in this order:

1. With the container from the first compose command running, make the socket's
   directory inside it as the container's user. The workspace volume keeps it when
   step 3 recreates the container. The server checks it at start. The directory has to be mode `0700` and the socket
   mode `0600`, both owned by the user that runs browxai, or the server refuses to
   start. The root filesystem is read only, so use the workspace volume:

   ```bash
   docker exec browxai-reference mkdir -m 700 /workspace/operator
   ```

2. Run your listener as `pwuser` where it can reach that path: in the same
   container through `docker exec`, or in a second container from the same image
   that mounts the same volume. It creates `operator.sock` (mode `0600`) and holds
   the token. A 32-character hex string from 128 random bits is enough, and 16
   characters is the shortest browxai accepts.
3. Start the daemon with both files:

   ```bash
   export BROWX_OPERATOR_TOKEN=$(openssl rand -hex 16)
   BROWXAI_VERSION=0.38.0 docker compose -f deploy/compose.yaml -f operator.yaml up -d --build
   ```

browxai reads the two variables once at start and removes them from its own
environment, so Chromium never inherits them. If the socket is not there yet it
retries, and when the connection drops it redials every 250 ms to 5 s. A wrong
owner or mode, a short token or a missing variable stops the daemon at start, and
`restart: unless-stopped` then restarts it in a loop.

With the channel up, every prompt of every session on the daemon goes to your
listener and only its answer counts. A DevTools answer is ignored. While the
listener is down a prompt stays pending, goes out again after the redial, and is
denied at its timeout. It never falls back to DevTools. A secret typed by a
person (`await_human` with `kind: "input"` and `secret: true`) also needs the
`secrets` capability, and your listener has to show a masked field for it.

To watch a session, the listener sends `view.start` with the session's name after
that session is open (`unknown-session` otherwise) and acknowledges each frame
with `frame.ack`. Frames are JPEG, at most 5 fps and 1280 px wide, split into
parts that fit a 64 KiB line. Four streams can run at once. Only Chromium
sessions stream, and the reference image launches Chromium. The listener has to
start the stream again after every redial.

Three cautions:

- **Frames are pixels.** Secret masking does not cover them, so a password or
  token visible in the viewport reaches the listener as drawn. Nothing writes a
  frame to the workspace or a log. Your listener should do the same, and treat
  every frame as untrusted page content.
- **The token sits in the daemon's initial environment.** The repository's design
  notes say a process of the same user can read it there on Linux. Chromium runs
  as `pwuser` in this container, and with the sandbox off an exploited page is
  such a process. Keep that in mind next to the warning above, and keep the
  listener's authority narrow.
- **Not run here.** The channel and the live view have tests against real Chromium
  and a real Unix socket on a host. Nothing in the repository runs them inside this
  container, and a socket on a bind mount that Docker Desktop shares with the host
  is untested.

## One server, several containers

`browxai serve --socket PATH` runs one long-lived server on a Unix socket. Every
client that connects shares its sessions, its config and its capability set. Each
session still launches its own browser process. Put the socket
on the workspace volume and a second container can reach it.

```bash
docker volume create browxai-workspace

docker run -d --init --name browxai-daemon \
  -v browxai-workspace:/workspace \
  browxai-ref serve --socket /workspace/browxai.sock
```

A second container from the same image runs the shell commands against it.
[Drive browxai from a shell](/guides/shell-route/) covers `browxai tools`,
`browxai call`, the JSON output and the exit codes.

```bash
docker run --rm -v browxai-workspace:/workspace browxai-ref \
  tools --socket /workspace/browxai.sock

docker run --rm -v browxai-workspace:/workspace browxai-ref \
  call open_session '{"session":"work","mode":"incognito"}' --socket /workspace/browxai.sock

docker run --rm -v browxai-workspace:/workspace browxai-ref \
  call navigate '{"session":"work","url":"https://example.com"}' --socket /workspace/browxai.sock
```

The SDK attaches the same way, from a script in a project that has browxai
installed:

```ts
import { createBrowxai } from "browxai";

const browxai = await createBrowxai({ endpoint: "unix:///workspace/browxai.sock" });
await browxai.snapshot({ session: "work" });
await browxai.close(); // ends this connection only, the server keeps running
```

The capability set belongs to the server. Pass `-e BROWX_CAPABILITIES=...` to the
`docker run` that starts the daemon, because a client cannot widen it.

### The socket file and user ids

The daemon creates the socket with mode `0600`. It sets the umask before the
socket exists, so the file is never wider. Only the user that runs the daemon (and
root) can connect, and Linux checks the numeric uid.

- A second container from the same image runs as `pwuser` too, so the uid matches
  and it connects.
- A process with another uid gets a permission error. `browxai call` reports it
  as exit code 3, and `createBrowxai` throws.
- To reach the daemon from the host, run the daemon with `--user "$(id -u):$(id -g)"`
  and a bind mount the host user owns, so the socket belongs to you. That setup is
  not tested here. On Docker Desktop the containers run inside a VM, and a socket
  on a bind mount may not be reachable from the host side, so use a second
  container there.

The daemon removes a stale socket at its path when it starts, so
`docker restart -t 40 browxai-daemon` works. When another daemon is listening there,
the start exits 2. The daemon handles SIGTERM by closing its connections and
sessions and removing the socket, so end it with `docker stop -t 40 browxai-daemon`.
The close can take 35 seconds, and Docker kills the daemon after 10 by default. A
killed daemon leaves a HAR being recorded unscrubbed.

## A CI job

A pipeline job needs four things: browxai installed, the machine checked, a
script that does the work, and an exit code the runner can read. Both examples
below run the same script. Save it as `ci/check.mjs` in your repository:

```js
import { createBrowxai } from "browxai";

const browxai = await createBrowxai(); // in-process, headless from BROWX_HEADLESS=1
const session = "ci";
let code = 0;
try {
  const opened = await browxai.open_session({ session, mode: "incognito" });
  if (!opened.ok) throw new Error(opened.error ?? "open_session failed");

  const nav = await browxai.navigate({ session, url: "https://example.com", timeoutMs: 30000 });
  if (!nav.ok) throw new Error(`navigate failed: ${JSON.stringify(nav.failure)}`);

  const check = await browxai.verify_count({ session, selector: "h1", n: 1 });
  if (!check.ok) throw new Error(`check failed: ${JSON.stringify(check.failure)}`);
} catch (err) {
  console.error(err);
  code = 1;
} finally {
  await browxai.close();
}
process.exit(code);
```

`mode: "incognito"` gives the job a clean browser context with nothing on disk.
The default session is a persistent profile in the workspace, and only one live
session can hold a profile.

### GitHub Actions, in the reference image

This job builds the reference image and runs the script inside it, so the
browser is never on the runner itself. It copies the script into the image's home
directory, where `import "browxai"` resolves.

```yaml
name: browser-check
on: [pull_request]
permissions: {}

jobs:
  browser-check:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0
        with:
          persist-credentials: false
      - name: Build the reference image
        run: docker build --build-arg BROWXAI_VERSION=0.38.0 -t browxai-ref deploy/
      - name: Check the environment
        run: docker run --rm browxai-ref doctor
      - name: Run the script
        run: |
          docker run --rm --init --entrypoint node \
            -e BROWX_CAPABILITIES=read,navigation,action,human \
            -v "$PWD/ci/check.mjs:/home/pwuser/check.mjs:ro" \
            browxai-ref check.mjs
```

The step fails when the container exits non-zero, and `docker run` passes the
script's exit code through. `timeout-minutes` stops a job that hangs somewhere a
per-call deadline cannot see.

### Generic shell, on the runner

Without Docker, install browxai and a browser on the machine. This version also
shows the daemon route, where each step is one `browxai call` and `set -e` stops
at the first failure.

```bash
#!/bin/sh
set -eu

npm ci --ignore-scripts
npx playwright-core@1.65.1 install --with-deps chromium

export BROWX_HEADLESS=1
export BROWX_CHANNEL=chromium
export BROWX_WORKSPACE="$(mktemp -d)"

npx browxai doctor          # exit 0 when no check failed, 1 otherwise

node ci/check.mjs           # the SDK script above, exit 0 or 1
```

For the daemon route, replace the last line with:

```bash
sock="$BROWX_WORKSPACE/browxai.sock"
npx browxai serve --socket "$sock" &
daemon=$!
trap 'kill "$daemon"' EXIT

i=0
until [ -S "$sock" ]; do
  i=$((i + 1))
  [ "$i" -le 100 ] || { echo "daemon did not start" >&2; exit 3; }
  sleep 0.2
done

export BROWX_SOCKET="$sock" BROWX_SESSION=ci
npx browxai call open_session '{"mode":"incognito"}'
npx browxai call navigate '{"url":"https://example.com","timeoutMs":30000}'
npx browxai call verify_count '{"selector":"h1","n":1}'
npx browxai call close_session
```

`mktemp -d` creates a directory only the job's user can enter, which suits the
socket. Exit codes from `browxai call`: 0 ok, 1 the tool failed or its result
has `ok: false` (a failed `verify_count` is one), 2 usage, 3 the daemon could not
be reached, 4 a capability gate refused the call. A step that gets 4 won't pass
on retry. The capability set has to change and the daemon has to restart.

On a GitHub-hosted runner the browser install adds the download described below to
each run unless you cache it. The Docker version above builds an image instead.

## Resources

- **Per-call deadline.** Every action and read tool runs under a hard deadline,
  `actionTimeoutMs`, 5000 ms by default. A stuck page returns an `ok:false`
  anti-wedge failure within that time, so a call can't hang the job. Each tool
  takes a `timeoutMs` for one call that you know is slow, and the script above
  passes 30000 for a first `navigate`. The deadline cannot cancel the work that
  got stuck. If `snapshot`, `navigate` or `screenshot` keep timing out on one
  session, close it and open a new one. The deadline applies to each call. A script
  can still run long, so keep a job timeout too.
- **Browser download.** On a machine with no Google Chrome, the bundled Chromium
  is about 300 MB to download and about 700 MB on disk, per the
  [getting started](/getting-started/) page. The reference image already holds the
  browser, so a container run downloads nothing.
- **One daemon, one browser per session.** Clients that attach to the same
  `serve --socket` server share its sessions, and each session is its own
  browser process. Give each client its own session id, run calls on a single
  session one at a time, and close sessions when a job is done.
- **The workspace.** Profiles, screenshots, downloads and diagnostics all land in
  `BROWX_WORKSPACE`. Use a fresh directory or volume per job, and delete it
  afterwards.
- **Navigation confirmation.** With `BROWX_ALLOWED_ORIGINS` set, a `navigate` to
  an origin off the list asks for a person to confirm, and a headless job has no
  one to answer. The call waits five minutes, then fails. List every origin the
  script visits. See [Configuration](/guides/configuration/).

## Security for a pipeline

The capability gate and the origin list are policy for what the tools do when
asked. The container is the boundary around the process. The
[best practices](/security/best-practices/) page has the full list, including the
deployment checklist. For a pipeline job:

- Start from the default capabilities and add only what the script needs.
  `BROWX_CAPABILITIES` replaces the default set, so a list has to keep
  `read,navigation,action,human`.
- Leave `eval`, `network-body`, `secrets`, `credentials`, `captcha`, `stealth`,
  `extensions`, `byob-attach`, `self-approval`, `human-gate-override`,
  `operator-channel` and `live-view` off. They need a person at the other end, and
  [Watch a session and answer its prompts](#watch-a-session-and-answer-its-prompts)
  says what that takes. A job that saves screenshots needs only
  `file-io`:

  ```bash
  BROWX_CAPABILITIES=read,navigation,action,human,file-io
  ```

  Output stays inside `BROWX_WORKSPACE`.

- Set `BROWX_ALLOWED_ORIGINS` to the sites the job tests, as a comma-separated
  list. `https://*.example.com` matches subdomains.
- Keep `BROWX_DENY_PRIVATE_NETWORK=1` from the image, and list in
  `BROWX_EGRESS_ALLOW_HOSTS` only the internal hosts the job tests.
- Give the container only the network routes the job needs, and keep your
  internal services out of reach. The pipeline runner holds credentials, which is
  why the browser goes in a container.
- Don't bake a logged-in profile into an image. A profile holds live credentials.
- Pin the browxai version and commit your lockfile. Read
  [the threat model](/security/threat-model/) before enabling any capability that
  isn't in the default set.
