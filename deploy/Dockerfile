# browxai in a container — the isolation the plugin and capability model does not provide.
#
# browxai runs plugins in-process with full Node access and, once you enable a
# posture-broadening capability, hands the agent real reach. The capability gate
# says what a tool is allowed to reach; it is not a boundary around the process.
# The boundary is this file.
#
# Base image ships Chromium plus its system dependencies and a non-root `pwuser`.
# Keep the tag's Playwright version aligned with the exact `playwright-core` version in
# package.json. A mismatch means the bundled browser and the driver disagree.
# The digest is the multi-arch index digest of that tag (read from
# mcr.microsoft.com on 2026-12-12), so a moved tag cannot change the image. To bump
# it, change the tag and take the new index digest of that tag in the same edit.
FROM mcr.microsoft.com/playwright:v1.65.1-noble@sha256:1507cbfc550a63a6b7396791ca4f00df17beb56342d2447b3f106c306f525579

# BROWX_HEADLESS=1: the container has no display, and browxai launches headed
# unless told otherwise.
# BROWX_CHANNEL=chromium: the image ships Playwright's Chromium and no Google
# Chrome. A session with no channel launches only an installed Chrome and is
# refused with `chrome-not-installed` without one.
# BROWX_DENY_PRIVATE_NETWORK=1: this image runs browxai for pages it does not
# trust, next to whatever the container can reach. The egress guard refuses
# loopback, RFC 1918, CGNAT and unique-local addresses on top of cloud metadata,
# which it always refuses. List a host the job needs in BROWX_EGRESS_ALLOW_HOSTS.
ENV NODE_ENV=production \
    BROWX_WORKSPACE=/workspace \
    BROWX_HEADLESS=1 \
    BROWX_CHANNEL=chromium \
    BROWX_DENY_PRIVATE_NETWORK=1

# All browxai file IO is workspace-rooted. Mount a volume here to keep profiles,
# screenshots and downloads outside the container's writable layer.
RUN mkdir -p /workspace && chown pwuser:pwuser /workspace

USER pwuser
WORKDIR /home/pwuser

# No install scripts: browxai has none, and the flag turns that into a property of
# the build. The browxai version is required: pass --build-arg BROWXAI_VERSION=X.Y.Z
# and the build stops with a message when it is missing. deploy/compose.yaml
# requires it too. There is no lockfile here, so browxai's own tarball is checked
# against the registry's integrity hash and its dependencies resolve to whatever
# their ranges allow on the day of the build. One lockfile fits one version, so the
# repository ships none; the containers guide has the recipe for your own
# (`npm install --package-lock-only` once, then `npm ci` here).
ARG BROWXAI_VERSION
RUN test -n "$BROWXAI_VERSION" || { echo "BROWXAI_VERSION is not set. Build with --build-arg BROWXAI_VERSION=X.Y.Z" >&2; exit 1; }
RUN npm install --ignore-scripts --no-save "browxai@${BROWXAI_VERSION}"

# The installed command on PATH, so a read-only container can run `browxai`
# directly (npx may want to write a cache) and `docker exec` finds it too.
ENV PATH="/home/pwuser/node_modules/.bin:${PATH}"

VOLUME ["/workspace"]

# stdio MCP transport by default. For the shared-server lane, override with
# ["npx","browxai","serve","--socket","/workspace/browxai.sock"].
ENTRYPOINT ["npx", "browxai"]
