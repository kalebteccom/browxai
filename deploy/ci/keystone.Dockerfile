# CI image for the browser keystone shards (.woodpecker/browser.yml, steps keystone-1 to keystone-4).
#
# Why it exists: every shard used to run `playwright-core install-deps chromium firefox webkit`
# on a fresh node:26-bookworm container, an apt update plus about 190 MB of packages, 93 s on
# every shard of every pipeline. The OS libraries live in the container, so they are baked in here
# once. The browsers themselves still come from the host cache volume (the `browsers` step).
#
# The tag is `browxai-ci:node26-pw<PLAYWRIGHT_VERSION>`. PLAYWRIGHT_VERSION must equal the exact
# `playwright-core` dependency in package.json, and browser.yml must use that tag:
# test/architecture/keystone-ci-image.test.ts fails when the three disagree. When playwright-core
# is bumped, rebuild the image with the new version and update the tag in browser.yml in the same
# commit. How to build and load it on the CI box: docs/ai-context/testing/keystone-ci-image.md.
#
#   docker build -f deploy/ci/keystone.Dockerfile \
#     --build-arg PLAYWRIGHT_VERSION=1.65.1 -t browxai-ci:node26-pw1.65.1 deploy/ci
#
# The digest is the multi-arch index digest of the tag (read from Docker Hub on 2026-12-28), the same
# one the Node 26 steps of gate.yml use, so a moved tag cannot change the base of a rebuild. To bump it, take
# the new index digest of the tag for all of them.
#
# There is no USER line, so the container runs as root. The clone, install and plugin-build steps run as
# root and own the shared workspace, and vitest writes its cache and bundled config into node_modules
# there, so another user would need the ownership changed between the steps. The shards have never been
# run as another user. No registry serves this image and nothing deploys it. The image for adopters is
# deploy/Dockerfile, which runs as pwuser.
FROM node:26-bookworm@sha256:46b1474ea201f33d5e7e48161021d9951de265d886ec0e638ebfb430ac3e84be

LABEL org.opencontainers.image.title="browxai-ci" \
      org.opencontainers.image.description="CI shard image with Node 26, pnpm, and Playwright OS dependencies" \
      org.opencontainers.image.source="https://github.com/kalebteccom/browxai" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.vendor="Kalebtec"

SHELL ["/bin/bash", "-o", "pipefail", "-c"]

ARG PLAYWRIGHT_VERSION=1.65.1
ARG PNPM_VERSION=10.34.10

# install-deps only needs the playwright-core CLI, not the browsers: no browser is downloaded here.
# Runs as root intentionally: .woodpecker/browser.yml runs `corepack enable` (writes /usr/local/bin)
# and mounts host cache volumes.
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
RUN [[ $PLAYWRIGHT_VERSION =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] \
 && npm install --global --ignore-scripts --no-audit --no-fund --prefix /tmp/pw "playwright-core@${PLAYWRIGHT_VERSION}" \
 && DEBIAN_FRONTEND=noninteractive /tmp/pw/bin/playwright-core install-deps chromium firefox webkit \
 && rm -rf /tmp/pw /root/.npm /var/lib/apt/lists/* /var/cache/apt/archives/*

# node:26 no longer ships corepack, so it is installed here (browser.yml used to do that on every shard). The steps run
# `corepack enable` and then pnpm. The version prepared here is package.json's packageManager. The shards
# do not read it: browser.yml points COREPACK_HOME at the host cache, which the `install` step fills.
RUN [[ $PNPM_VERSION =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] \
 && (command -v corepack >/dev/null || npm install --global --ignore-scripts --no-audit --no-fund corepack) \
 && corepack enable \
 && COREPACK_ENABLE_DOWNLOAD_PROMPT=0 corepack prepare "pnpm@${PNPM_VERSION}" --activate \
 && rm -rf /root/.npm
