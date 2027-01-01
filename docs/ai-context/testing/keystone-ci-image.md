# Keystone CI image

The four keystone shard steps in `.woodpecker/browser.yml` run in a prebuilt image, `browxai-ci:node26-pw<version>`,
instead of `node:26-bookworm` plus a per-run `playwright-core install-deps`. The install cost 93 s on every shard of every
pipeline (an apt update and about 190 MB of OS libraries for Chromium, Firefox and WebKit). The image carries those libraries,
Node 26 and a prepared pnpm. The browsers still come from the host cache volume that the `browsers` step fills.

Source: `deploy/ci/keystone.Dockerfile`.

## Build and load on the CI box

The box runs images by exact tag and does not pull this one from a registry, so build it on the box:

```sh
docker build -f deploy/ci/keystone.Dockerfile \
  --build-arg PLAYWRIGHT_VERSION=1.65.1 -t browxai-ci:node26-pw1.65.1 deploy/ci
```

Use the `playwright-core` version from `package.json` for `PLAYWRIGHT_VERSION` and for the tag. A shard step fails fast at image
pull when the tag is missing, so build the image before the `browser.yml` change merges.

## Keeping it in step

- `test/architecture/keystone-ci-image.test.ts` fails when the Dockerfile's `PLAYWRIGHT_VERSION` default, the tags in
  `browser.yml`, `design-audit.yml`, `lighthouse.yml`, and `shots.yml`, and the `playwright-core` pin in `package.json`
  disagree. Bumping the pin therefore forces a rebuild and tag updates in the same commit. The same test fails when the
  Dockerfile's `PNPM_VERSION` default differs from `packageManager`, or when those steps reinstall OS libraries.
- The base image is pinned by digest, the same one the Node 26 steps of `gate.yml` use, and the same test fails when
  the two differ. For a security refresh, take the new index digest of `node:26-bookworm`, change all of them, and rebuild.
- The image runs as root because the shards write into a workspace that root owns. The comment above `FROM` in the
  Dockerfile has the reasons.
- A move of `packageManager` needs no rebuild: `browser.yml` sets
  `COREPACK_HOME` to the host cache, so the shards use the pnpm that the `install` step put there.
- The `browsers` step and general-agent workflows keep `node:26-bookworm`. `website-layout` and the manual browser-runner
  audits (`design-audit.yml`, `lighthouse.yml`, `shots.yml`) reuse `browxai-ci:node26-pw<version>`.
