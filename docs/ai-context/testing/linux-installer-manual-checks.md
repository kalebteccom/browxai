# Linux installer manual checks

Manual pass for `scripts/install.sh` on a clean Linux VM (`x64` or `arm64`, default non-root user, `curl` present, no Node, no browxai).

1. Download the script, compare its SHA-256 with the release page, and run `sh install.sh --dry-run`: every step prints, and nothing under `~` changed.
2. Run `sh install.sh`: the steps print in the CLI step format with no raw `curl` output and no absolute user path, the install lands under `~/.local/share/browxai`, and nothing outside the home and temporary directories changed.
3. With `gh` absent: the output says provenance was not checked and only the SHA-256 matched. With `gh` installed and signed in: the output reports the attestation verified.
4. With a safe directory on `PATH` (for example `~/.local/bin`): `browxai --version` runs in the same terminal. Without one: the exact `export` line prints, no shell profile changed (compare `~/.profile`, `~/.bashrc` and `~/.zshrc` timestamps), and the line works once pasted.
5. Run it again: "already installed", no change. Install the previous release, then run the new script: it upgrades in place and `browxai --version` shows the new version.
6. Put a regular file named `browxai` at the link path and run it: it stops with a plain sentence, and the file is untouched.
7. Run with `CI=1`: the one-sentence refusal prints and it exits 1.
8. Run with `LANG=es_ES.UTF-8`: Spanish throughout. Run with `NO_COLOR=1` and `TERM=dumb`: no color, and word glyphs in the second.
9. Run `npx -y browxai setup` over SSH and answer Server or VM (once the setup wizard lands): it offers the installer, a no continues the wizard, and `--yes` never runs it.
10. On a Mac, run `sh scripts/install.sh`: the one-sentence refusal prints and names the Browxai app and the Homebrew cask.
11. On a minimal image with no `libatomic` (for example `debian:bookworm-slim` plus `curl`): `sh install.sh` exits 1, names `libatomic.so.1` and the packages `libatomic1` and `libatomic`, prints no success line and leaves nothing under `~/.local/share/browxai`. After `apt-get install libatomic1` the same command installs.
12. Fetch `https://browxai.com/install.sh` and `https://browxai.com/install.sh.sha256` with `curl -sSI --proto '=https' --tlsv1.2`: each answers `302` with `Cache-Control: no-store` and a `location` on `github.com/kalebteccom/browxai/releases/latest/download/`. Then follow the two-step form from the getting-started page (download both, `sha256sum -c install.sh.sha256`, read the script, `sh install.sh`) and confirm the checksum passes and the install matches step 2. Run this only after a stable release carries `install.sh`, since the redirect target does not exist before that.
