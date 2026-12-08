# RFC 0025: Desktop app permissions model

**Date:** 2026-12-07
**Status:** Draft. Design only, no code. Written for a zero-trust review before any slice starts. Defaults are taken for every open question in section 11. Section 1.1 records the reversal of an earlier invariant; the owner confirmed it on 2026-12-07, with no expiry on a saved high-reach allow, and slice P8 is no longer held on that confirmation.
**Extends:** [RFC 0016](0016-native-desktop-engines.md) (the desktop engines, `BROWX_DESKTOP_APPS`, D4 to D6, G1 to G4, G9), [RFC 0020](0020-app-capability-settings.md) (the app-owned settings file, the safe writer, owner authentication, T4 and T5), [RFC 0023](0023-all-settings-in-the-app.md) (the version 2 file, the registry, hard lines H1 to H7). It also leans on [RFC 0024](0024-first-run-experience.md) section 6.4 for the string catalogs.
**Release:** Lands after v0.28.0. Nothing in v0.28.0 changes.

---

## Owner answers (2026-12-07)

1. **High-reach "Always allow" (slice P8): confirmed, with no expiry.** A saved allow on a high-reach app stays until the person removes it in Settings. The recommended design has no expiry, no renew action and no expired state. Every use of a saved high-reach allow still writes an audit line and shows a passive notice. The reversal in section 1.1 is confirmed, so P8 is no longer held on that confirmation. It still ships after P3 to P5 through its dependencies (section 10.2).
2. **Security guards: confirmed.** Owner authentication (Touch ID or the login password) on the prompt when granting; the HMAC seal over both lists with its key in a keychain item only Browxai can read (section 2.3); the `BROWX_DESKTOP_APPS` environment merge, whose entries are read-only allows (sections 3.5 and 6).
   - Clarification from the owner: authentication is required only when **granting** permission. That covers answering a prompt with Allow (with the box clear or checked), adding an entry to Permanent Allow in Settings, and removing a Permaban entry. It is not required on a later open of an app that is already on Permanent Allow: those opens (rows R4 and R5) are allowed with no prompt and no authentication.

---

## Directive

Owner directive, 2026-12-07, with two later rulings relayed the same day:

1. **Default open-with-prompt.** With `native-desktop` on, every desktop app is openable by an agent with no allowlist entry required, except apps on the Permaban list.
2. **One prompt with an "Always allow" box.** For an app on neither list, opening it shows the confirmation prompt, answered with Touch ID or the owner's login password, with an unchecked box that grants permanent permission. Approved with the box clear: this open only, and the next open asks again. Approved with the box checked: the app joins the Permanent Allow list through the app's owner-only writer, and later opens do not ask.
3. **Two lists in Settings.** Permanent Allow (editable, filled by the box) and Permaban (empty by default for the person's own entries; overrides Permanent Allow; refuses with no prompt).
4. **Ruling on high-reach apps.** "Always allow" is offered on every app that is not permabanned, high-reach apps included (browsers, terminals, password managers, Keychain Access). It stays unchecked by default, needs owner authentication, and the prompt carries a warning block that names the risk class. See section 1.1.
5. **Ruling on copy.** Prompt copy is for people who are not technical: no paths, no bundle identifiers, no internal terms. Final English and Spanish wording is written by a separate copy author. This RFC specifies slots, facts, controls, limits and a lint rule, and writes no final prompt wording (section 5).

## What exists today

Read on `origin/main` at the commit this RFC lands on.

- `desktopAppVerdict()` in `src/engine/adapters/desktop/desktop-app-policy.ts`: Browxai itself refuses (`desktop-app-self`); an empty `BROWX_DESKTOP_APPS` refuses every app (`desktop-app-not-allowlisted`); a listed app opens; a listed high-reach app asks a person every open; an unlisted high-reach app refuses (`desktop-app-high-reach`); any other unlisted app asks a person every open. Quit is for listed apps only.
- `BROWXAI_SELF_BUNDLE_IDS` holds `com.kalebtec.browxai` and `com.kalebtec.browxai.desktop-helper`, matched exactly without case.
- `desktop-high-reach.ts`: eight categories per OS. Arc (`company.thebrowser.Browser`) is on the macOS browser list. Keychain Access and System Settings are on it as `password-manager` and `system-settings`.
- `confirmDesktopOpen()` in `src/policy/desktop-open-confirm.ts` asks on the operator channel, waits 90 seconds, ignores any grant on the answer, and with no channel or no hook falls back to `confirmNativeDesktopApp()`, which refuses. The refusal code is `desktop-app-needs-person`.
- `desktopAppPrompt()` in `src/policy/desktop-app-prompt.ts` sends `scope: native_desktop_app`, `tool`, `summary`, `app` (the identity) and `category` (high-reach only). No `grantable`.
- `status-approval-model.swift`: Deny is the default button and Escape, Allow second. Allow asks for owner authentication only when `category` is set; any other app is allowed by the button. The title names the app by its installed bundle name and falls back to the bundle id. The bundle id is on its own line. No "remember".
- `approve_actions` cannot answer `native_desktop_app` (`confirmPersonOnly` never consults the approvals store).
- The settings file is version 1 with `capabilities`, `desktopApps`, `desktopApp` (RFC 0020); RFC 0020 section 10 and RFC 0023 design more keys, not yet built.

---

## 1. Policy

### 1.1 Reversal of an earlier invariant

- **Old rule.** A high-reach app asks a live person on every open, with no way to remember the answer (RFC 0016 D6 and G4, the `confirmPersonOnly` comment, the approval model's "No remember"). The owner confirmed this earlier in the project.
- **New rule.** A high-reach app can join Permanent Allow through an owner-authenticated "Always allow", after which opens of it do not ask.
- **Why it matters.** A per-open prompt is the only control that sees each high-reach session. Without it, an agent following instructions it read anywhere (a web page, a document, a chat) opens a persisted browser, terminal or password manager with nobody asked. A persisted terminal is same-user shell, which puts the agent inside the T5 boundary RFC 0020 leaves undefended: it can edit any file, run `launchctl setenv`, and reach every other app's data. A persisted browser acts on every signed-in account with no site rules and no per-action hold. A persisted password manager or Keychain Access shows secrets to the screen capture.
- **Confirmed by the owner on 2026-12-07, with no expiry.** A saved allow on a high-reach app stays until the person removes it in Settings. Slice P8 (section 10.2), which offers the box on high-reach apps, is no longer held on that confirmation. It ships after P3 to P5 through its dependencies. Until it ships, the box is hidden for high-reach apps and they ask on every open.
- **Safety net.** Section 1.4. It has no expiry: revocation, an audit line, a passive notice and Permaban.

### 1.2 Lists and identities

| List              | Source                                                                   | Editable by                                                              | Shown in Settings                           |
| ----------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------ | ------------------------------------------- |
| Built-in Permaban | Compiled into the daemon and the app (section 2)                         | Nobody. A code change with a review                                      | No rows. One line says it exists            |
| Permaban, person  | Settings file key `desktopPermaban`; `BROWX_DESKTOP_PERMABAN` (new, env) | The app, through the owner-authenticated writer; the env by the operator | Yes; env rows read-only, "from environment" |
| Permanent Allow   | Settings file key `desktopAlwaysAllow`; `BROWX_DESKTOP_APPS` (env)       | The app, through the owner-authenticated writer; the env by the operator | Yes; env rows read-only, "from environment" |

Identities are RFC 0016 section 2.1's, unchanged: macOS bundle id, exact, compared without case; Windows `aumid:` and `path:` (path compared without case); Linux `exe:` and `desktop:`. No wildcard and no prefix in a person's list. The built-in list alone may name a **family**: an id matches a family root when it equals the root or starts with the root plus `.`, compared without case. A family can only refuse more, so it fails closed.

### 1.3 The table

Order of evaluation, first match wins. "Enabled" means `native-desktop` is in the live capability set.

| #   | App state                                     | Not enabled             | Enabled, app channel connected                                                                         | Enabled, no human channel         |
| --- | --------------------------------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------ | --------------------------------- |
| R1  | Built-in Permaban, Browxai's own family       | refuse, capability gate | refuse `desktop-app-self`, no prompt                                                                   | refuse `desktop-app-self`         |
| R2  | Built-in Permaban, any other entry            | refuse, capability gate | refuse `desktop-app-permabanned`, no prompt                                                            | refuse `desktop-app-permabanned`  |
| R3  | Person's Permaban (file or env)               | refuse, capability gate | refuse `desktop-app-permabanned`, no prompt, even when also on Permanent Allow                         | refuse `desktop-app-permabanned`  |
| R4  | Permanent Allow from the file, not high-reach | refuse, capability gate | allow, no prompt, no authentication                                                                    | allow                             |
| R5  | Permanent Allow from the file, high-reach     | refuse, capability gate | allow, no prompt, no authentication, audit line and passive notice (section 1.4). Exists only after P8 | allow, audit line                 |
| R6  | Permanent Allow from the env, not high-reach  | refuse, capability gate | allow, no prompt                                                                                       | allow                             |
| R7  | Permanent Allow from the env, high-reach      | refuse, capability gate | prompt with the risk warning, box hidden (today's behaviour kept)                                      | refuse `desktop-app-needs-person` |
| R8  | High-reach, not on Permanent Allow            | refuse, capability gate | prompt with the risk warning. Box hidden until P8; offered after P8                                    | refuse `desktop-app-needs-person` |
| R9  | Any other app                                 | refuse, capability gate | prompt, box offered                                                                                    | refuse `desktop-app-needs-person` |

Rules that hold across the table:

- **Every prompt shown needs owner authentication to Allow.** Today a non-high-reach app is allowed by the button alone. Under default-prompt any installed app is one approval away, so the button alone is too little: every Allow, with or without the box, goes through one `LAContext` `.deviceOwnerAuthentication`. A cancelled, failed or unavailable authentication is a deny.
- **Authentication happens when granting, and only then.** The grants are an Allow on a prompt, adding an entry to Permanent Allow in Settings, and removing a Permaban entry. An app already on Permanent Allow (rows R4 and R5) opens with no prompt and no authentication, however many times it is opened. Removing an allow and adding a ban need none, because both narrow.
- **`approve_actions` never answers `native_desktop_app`.** Unchanged. No standing approval, `self-approval` or `human-gate-override` turns a prompt into an allow, and the hook stays in `STRICTER_WHEN_ABSENT`: a `BROWX_CONFIRM_REQUIRED` that leaves it out refuses rows R7 to R9 with no prompt.
- **No human channel fails closed** with `desktop-app-needs-person`, word for word today's path in `confirmPersonOnly`. A stdio server, an npm install and a headless Linux server have no app and so no channel (section 8).
- **Permaban beats everything** and refuses without asking. A person's Permaban entry beats a file or env Permanent Allow entry for the same identity, with no prompt and no override.
- **Launch.** `desktop_app_launch` and `open_session({ app: { launch: true } })` follow the same rows.
- **Quit.** Allowed for an app on Permanent Allow, and for the app the calling session was approved for. Refused otherwise, as today.
- **Default target.** `BROWX_DESKTOP_APP` (and the file's `desktopApp`) must be on Permanent Allow and not permabanned, else `desktop-app-default-not-listed` as today. With no default and exactly one Permanent Allow entry, that entry is the default. Otherwise `open_session` must name `app.id`, else `desktop-app-no-target`. An empty Permanent Allow list no longer refuses every session: `desktop-app-not-allowlisted` is kept only as the code for "no `app.id`, no default, empty list".
- **Prompt cooldown.** At most one desktop prompt is pending per daemon; a second open while one is pending refuses with `desktop-app-prompt-busy`. Three denials for the same identity within 10 minutes refuse further opens of it for 10 minutes with `desktop-app-prompt-cooldown`, with no prompt. This bounds prompt flooding, the attack that wins by tiring the person.
- **The verdict stays pure.** `desktopAppVerdict()` gains the two lists as inputs and stays a table over its inputs, so the goldens of section 10.1 cover it.

### 1.4 Safety net for a persisted high-reach allow

Options considered, for rows R5 and R8 once P8 ships. The owner ruled on 2026-12-07 that a saved high-reach allow has no expiry, so option A is declined.

| Option                                                                                                            | Effect                                                                                   |
| ----------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| A. Expiry: the entry lasts N days, then the app asks again with the box offered. Declined by the owner: no expiry | Would bound a forgotten allow, at the cost of one prompt per N days                      |
| B. Add only from Settings, with authentication, never from the prompt                                             | Strongest, and contradicts the ruling's "on the prompt"                                  |
| C. Audit line on every use                                                                                        | `desktop open <identity> via always-allow (<category>)` in the daemon log. Costs nothing |
| D. Passive notice on every use                                                                                    | A status item line and a notification naming the app; no click needed                    |
| E. Re-authentication in Settings to keep it after each daemon restart                                             | Ties the allow to the person being at the Mac after every login. Noisy                   |

**Recommended design: C and D, with revocation in Settings and Permaban.** No entry expires, high-reach or not. A saved allow stays until the person removes it in Settings. Every open through R5 writes the audit line and shows the passive notice, so a use of a saved high-reach allow is never silent. Removing the entry applies to the next open (section 3.5). A Permaban entry for the same identity beats the allow with no prompt. These controls make a use visible and a removal quick. None of them limits what a session does while the allow stands (section 7, row P11).

---

## 2. Self-protection and the built-in Permaban

The app itself, its helper, its daemon and its settings and updater windows are permabanned by identity, hard-coded, not removable and not shown as editable rows. This generalises RFC 0020 T4 and `BROWXAI_SELF_BUNDLE_IDS`: the self check becomes a family match, so a future Browxai helper or updater process is covered the day it ships. Every other entry protects a surface that changes what an agent may do: the store of OS grants, the owner authentication dialogs, or code-trust decisions.

### 2.1 The seed

macOS, roots matched as families where marked:

| Entry                                                          | Why                                                                                                   | Verify on a Mac                                                      |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `com.kalebtec.browxai` (family)                                | The app, its Settings and updater windows, the helper `.desktop-helper`, the bundled `node` (`.node`) | that every Browxai process carries an id in the family               |
| `com.apple.systempreferences`                                  | System Settings, home of Privacy and Security, where Accessibility and Screen Recording grants live   |                                                                      |
| `com.apple.settings` (family), `com.apple.preference` (family) | The pane extension processes System Settings hosts                                                    | the exact ids of the Privacy and Security pane processes on macOS 26 |
| `com.apple.SecurityAgent`                                      | Owner authentication and admin password dialogs                                                       |                                                                      |
| `com.apple.LocalAuthentication.UIAgent`                        | The Touch ID sheet that answers Browxai's own prompts                                                 | the id of the `coreauthd` UI process                                 |
| `com.apple.UserNotificationCenter`                             | System alerts, some permission prompts among them                                                     | which process draws TCC prompts on macOS 26                          |
| `com.apple.CoreServicesUIAgent`                                | Gatekeeper "open this app?" decisions                                                                 |                                                                      |
| `com.apple.loginwindow`                                        | Login and lock                                                                                        |                                                                      |

Windows: the desktop helper's image name from `helper-layout.ts` as a `path:` file-name match, `consent.exe`, `CredentialUIBroker.exe`, `LogonUI.exe`. Linux: the helper's `exe:` name, the polkit authentication agents (`polkit-gnome-authentication-agent-1`, `polkit-kde-authentication-agent-1`, `lxpolkit`), and the portal dialog hosts (`xdg-desktop-portal-gnome`, `xdg-desktop-portal-kde`). RFC 0016 G9 already refuses most of these inside the helper; the seed refuses them in the policy, before any prompt.

### 2.2 What moves and what stays

- System Settings leaves the high-reach table for the seed. Activity Monitor stays high-reach.
- Keychain Access, terminals and script editors stay high-reach under the ruling of the directive, item 4. The original brief listed Keychain Access and terminal-like apps for the seed; the ruling names them as "Always allow" candidates, so they are not seeded. Section 11 Q3 records the default.
- Finder joins the high-reach table as a new category, `file-manager`: it opens any file, and opening a `.command` file runs a shell script.

### 2.3 Tampering with the store from an allowed app

Any approved text editor (TextEdit, a code editor) can open the settings file, edit it, or restore an older W3/W6 backup sitting beside it. Under default-prompt that editor is one approval away, so RFC 0020 T5 is no longer only "other code the person runs". The control is a **seal**: the app keeps a random 256-bit key, its SHA-256 `keyCheckValue`, a monotonic positive `generation` counter, and a mirror of `lastGoodPermaban` inside a login file-keychain item whose `SecAccess` ACL names only Browxai's designated requirement. It writes `desktopListsGeneration` and `desktopListsSeal`, an HMAC-SHA-256 (`browxai-desktop-lists-seal-v3`) over the canonical form of `desktopListsGeneration`, `desktopAlwaysAllow`, `desktopPermaban`, `desktopApp`, `axTreeApps`, and the full normalized version 2 `settings` map (RFC 0023). (Only top-level `capabilities` stays temporarily outside the seal because capability toggles still write through the unsealed `writeDaemonSettings` path until the Settings UI unifies writes.)

The launcher, the same signed executable, pins every keychain lookup, add, update and delete to the user's login keychain (`~/Library/Keychains/login.keychain-db`, falling back to `login.keychain`) via `kSecMatchSearchList` and `kSecUseKeychain` instead of trusting the mutable default keychain or search list. It inspects the keychain item's `SecAccess` ACL on every read (and before any update), verifies `keyCheckValue`, checks `file.generation >= record.generation`, and checks `desktopListsSeal` before the handoff. Reading uses both `kSecUseAuthenticationUIFail` and `LAContext.interactionNotAllowed = true` so a locked keychain never hangs launch. A file edited or replayed from a backup fails the check, dropping file desktop allows and every widening, secret-adjacent, fail-closed, or gated `settings.*` entry while keeping bans, purely operational settings, and strictest narrowing values. Before sealing a write, the app verifies the current on-disk file against the keychain and strips any allow, `desktopApp`, `axTreeApps`, or widening/sensitive `settings.*` entry not backed by either a verified prior file or explicit owner authorization on that write, so an unrelated save never blesses tampered or unverified allows or settings. If a disk write fails after the keychain advances to `generation + 1`, the older `generation` file remains on disk and intentionally fails closed as `stale-generation` (zero file allows, mirrored bans kept) until the next sealed save advances to `generation + 2` and recovers. Reading the key from another process needs a keychain dialog, which `com.apple.SecurityAgent` draws and the seed refuses. Section 3.4 gives the fail-closed rule.

**Residual file-keychain limits (P4).** Developer ID builds of Browxai carry no entitlements on the launcher (RFC 0012 D6, enforced by `scripts/macos/verify-app.sh`) and no embedded provisioning profile, so Apple's Data Protection keychain (`kSecUseDataProtectionKeychain`) is unavailable without changing RFC 0012 D6 and the release pipeline. On the legacy login file-keychain:

- **Pre-seeding before first seal (accepted documented residual):** ACL inspection refuses any keychain item whose decrypt or change-ACL entry carries a wildcard, empty decrypt list, foreign trusted app, or non-zero prompt flags (`untrusted-keychain-acl`), and writes replace any pre-existing keychain item with `generation > 0` whenever no sealed version 2 file exists on disk yet. Even so, a same-user process with keychain API access can still pre-seed an item before first seal with a Browxai-only `SecAccess` (via path-based `SecTrustedApplicationCreateFromPath` on the Browxai binary), its own 256-bit key, a valid KCV, and a matching sealed version 2 `daemon-settings.json`. This is accepted as a documented residual on the file keychain because pre-P4 version 1 already allowed same-user edits to `daemon-settings.json`, high-reach apps still require per-open owner authentication (R7), and inherited env bans plus the built-in Permaban seed still survive.
- **Same-user keychain deletion plus file edit or v1 replacement:** A same-user process with shell or Security API access can delete the keychain item and edit or replace `daemon-settings.json`. Because a missing keychain item yields an empty mirrored ban list (`mirroredPermaban = []`), deleting the keychain item and editing the file loses the keychain ban mirror on both version 1 and version 2 files; replacing the file with an unsealed version 1 `desktopApps` file also triggers legacy migration while version 1 parsing remains supported. That residual case is bounded by RFC 0020 T5 (full same-user code execution), R7 on all high-reach apps (owner authentication every open, box hidden), inherited env bans, and the built-in Permaban seed; retiring version 1 `desktopApps` parsing after migration or moving to the Data Protection keychain closes the downgrade path.
- **Ad-hoc-signed developer builds:** An ad-hoc binary's designated requirement is its per-build cdhash, so rebuilding invalidates keychain ACL access and non-interactive reads return `.locked`, dropping all file allows fail-closed until re-sealed by the new build. Verify signed Developer ID behavior on a real Mac before release.

---

## 3. Data model

### 3.1 Keys

The settings file (`daemon-settings.json`) gains four keys (`desktopAlwaysAllow`, `desktopPermaban`, `desktopListsGeneration`, `desktopListsSeal`). Its `version` goes up by one: to 3 if RFC 0023's version 2 has shipped by then, else to 2 with RFC 0023 taking 3. An older launcher refuses the new version and fails closed (RFC 0020 Q4: default capabilities, no desktop app).

```json
{
  "version": 3,
  "desktopAlwaysAllow": [
    { "id": "com.example.notes", "added": "2026-12-08T10:02:00Z", "via": "prompt" },
    { "id": "company.thebrowser.Browser", "added": "2026-12-08T10:05:00Z", "via": "prompt" }
  ],
  "desktopPermaban": [{ "id": "com.example.bank", "added": "2026-12-08T10:07:00Z" }],
  "desktopListsGeneration": 1,
  "desktopListsSeal": "<base64 HMAC>"
}
```

- `via`: `prompt`, `settings` or `migrated`. No entry has an expiry field.
- `desktopApps` (version 1) migrates on the app's first write: each entry becomes a `desktopAlwaysAllow` entry with `via: migrated` and, for a high-reach entry, the R7 behaviour kept until the person confirms it in Settings with owner authentication. The launcher reads either key, never both (both present is `invalid-file`).
- Last-used time is kept by the app in a separate, unsealed, non-security file, `desktop-app-usage.json`, filled from the daemon's open notices (section 3.5). Losing it loses a display column and nothing else.

### 3.2 Validation and caps

- At most 256 entries per list, an id at most 1,024 characters, the file at most RFC 0020's 8 MB.
- Each `id` parses with the platform's identity rules (`BUNDLE_ID` on macOS). Duplicates compared without case are refused.
- A Browxai-family id or a built-in seed id in either person list is refused (`self-app`, `built-in-ban`), so the file can never claim to allow one.
- An id on both person lists is accepted and Permaban wins; Settings shows the conflict.
- An unknown key on an entry, `expires` included, is an invalid entry (section 3.4).

### 3.3 Who writes

- **Only the app**, through the RFC 0020 safe writer (W1 to W16) and the seal. The daemon never writes the file and never reads it (RFC 0023 section 4 fitness test stays).
- **No agent path adds to Permanent Allow.** No MCP tool, no `set_config` key, no registry entry an agent can reach. RFC 0023 H6 already forbids a standing pre-approval list an agent can write; Permanent Allow is written only after an owner authentication in the app, so it is posture the owner set. H6 gains one sentence saying so.
- **Gate per write**, by RFC 0023 section 2.6's direction rule: adding to Permanent Allow widens (owner); removing a Permaban entry widens (owner); removing an allow, adding a ban and Revoke all narrow (sheet only). Owner authentication belongs to the widening writes and to nothing that happens after one.

### 3.4 Fail-closed rules

| Condition                                                                   | Effect at launch                                                                                      |
| --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| File invalid as a whole                                                     | RFC 0023 section 2.4: fail closed. No file allows; built-in bans apply; env and mirrored bans apply   |
| Seal or generation missing, wrong, stale, untrusted ACL, or keychain locked | No file allows. File bans apply, plus the last-good ban list the app mirrors inside the keychain item |
| One entry invalid                                                           | The whole file fails closed, as `default-not-listed` does today                                       |
| `BROWX_DESKTOP_PERMABAN` does not parse                                     | The daemon refuses every desktop session with `desktop-setting-invalid`                               |

The pane shows which rule fired. The launcher always unions the keychain's mirrored `lastGoodPermaban` into `BROWX_DESKTOP_PERMABAN` and subtracts effective bans from file allows, even when the seal verifies, so a replayed backup or a failed disk write (which leaves the keychain at `generation + 1` and fails closed as `stale-generation` until the next save advances to `generation + 2`) never drops a ban. A same-user process that deletes the keychain item removes allows on any version 2 file and clears the keychain ban mirror; section 2.3 records the residual pre-seeding, ban-mirror loss, and version 1 downgrade bounds.

### 3.5 The handoff and live updates

- **At start.** The launcher sets `BROWX_DESKTOP_APPS` to the union of the file's allows and the inherited value, `BROWX_DESKTOP_APPS_SOURCE` to the ids that came from the file (so the daemon can tell R4 and R5 from R6 and R7), and `BROWX_DESKTOP_PERMABAN` to the union of the file's bans and the inherited value. This departs from RFC 0020 Q3 (the file replaces the inherited value) for these two lists only: a union never grants more than either source grants alone, a ban from either source wins, and the pane shows env rows.
- **While running.** After each successful write the app sends a `desktop-lists` frame on the operator channel with both file lists. The daemon replaces its file-derived sets in place; env-derived entries do not change. A narrowing applies to the next open at once. No restart, so an "Always allow" never closes open sessions. If the channel is down, the change applies at the next daemon start and Settings says so.
- **Open notices.** For every open via R5 or R4 the daemon sends `desktop-open-notice { app, via }` to the app, which records last-used and, for R5, shows the passive notice.

### 3.6 Ordering: the prompt answer and the write

1. The daemon sends the request with structured facts (section 5.2), including `rememberable: true` when the row offers the box.
2. The person presses Allow. One authentication runs, its reason chosen from the box state at that moment.
3. Box checked and authenticated: the app writes the entry with the seal, re-reads the file, re-parses it, checks the seal and that the entry is present. Result: `saved` or `failed`.
4. The app answers `approve` with `remember: "saved" | "failed"`, or with no `remember` when the box was clear.
5. The daemon opens the session either way. On `saved` it adds the id to its file-derived allow set. On `failed` the open result carries a warning that the app could not save "Always allow" and the next open asks again; the app shows the persist-failed notice.

The daemon rejects `remember` on a deny, on a request that did not offer it, and on any value outside the two, as `invalid-answer`, the same way `checkGrant()` rejects a grant today; an invalid answer is a deny. The write happens inside the 90-second wait, before the answer, so the session never opens on an allow the file does not hold. The session opening on a failed write keeps the person's explicit approval of this open.

---

## 4. The prompt

- **Controls, in order:** the app icon; the title slot; the body slots (app line with the signer line, the action line, the risk block when the app has a risk class, the unverified agent-supplied name); the "Always allow" checkbox with its help line; the buttons Deny and Allow.
- **Defaults:** the checkbox is clear on every prompt and never remembers its last state. Deny is the default button and Escape. Allow is second. The checkbox is never the initial key focus.
- **What each does:** Deny refuses this open with no authentication. Allow runs one owner authentication; with the box clear, success allows this open only; with the box checked, success allows this open and saves the entry (section 3.6). One Touch ID covers both. A later open of a saved app shows no prompt and runs no authentication.
- **When the box is hidden:** the request lacks `rememberable` (rows R7, and R8 until P8); the app is in the prompt cooldown; the channel is not the app (no other client shows prompts today).
- **High-reach warning.** The risk block for the app's category is always shown on rows R7 and R8, with or without the box. Once P8 ships, the box's help line on a high-reach app says the allow stays until the person removes it in Settings. The category words that exist today (`approvalCategoryWords`) carry over as the starting facts for the risk block slots.
- **App name.** The app reads the display name from the installed bundle: `CFBundleDisplayName`, then `CFBundleName`, from the localized info dictionary, cleaned by `approvalOneLine` and cut to 60 characters. With neither, the `appNameFallback` slot. The identifier is never shown; today's fallback to the bundle id goes.
- **Signer line.** A display name can be faked by any app. The app reads the code signature of the installed bundle and fills `signerKind` (`apple`, `identifiedDeveloper` with `developerName` from the certificate's organisation, `unsigned`). An `unsigned` app gets its own warning slot and no checkbox.

---

## 5. Prompt copy

### 5.1 One catalog

Every person-facing string lives in one catalog: the RFC 0024 S3 catalogs `src/i18n/catalog-en.ts` and `src/i18n/catalog-es.ts` (on the unmerged S3 branch at the time of writing, with `src/i18n/catalog-pending.json`). New keys sit under `prompt.*` and `settings.desktopApps.*`. A generator emits them into the app's `.strings` files, the way RFC 0024 section 6.4 emits `doctor.*` keys, so the app and the TS side read the same text. Every new key enters `catalog-pending.json` with the slice that reads it, so the copy author can fill the catalog before code exists.

**Daemon text and app text.** The daemon sends facts only: `app` (identity, used for lookup and never shown), `category`, `verb`, `rememberable`, `axTree`, `backgroundAx`. The app renders every person-facing word. The daemon's `summary` and `why` stay for the log and the agent's refusal text. Today's `why` strings (`not on BROWX_DESKTOP_APPS`, the high-reach and tree sentences) are agent text and never reach the dialog.

### 5.2 Slot inventory

Surfaces: **A** app dialog text, **T** Touch ID reason ("Browxai is trying to ..."), **N** status item notice or notification, **S** Settings sheet or row, **G** agent-visible refusal or warning (may be relayed to a person). Limits are in characters of the filled string with a 60-character `appName`, checked on both languages: title 60, body line 140, body total 600, button 20, checkbox 60, T 80, N 120, G 400.

Existing slots (current English quoted from the code):

| Slot id                                               | Surface | Facts                      | Controls                                                                                       | Auth | Current English                                                                                                                                                                                                                                                                                                                                                                          |
| ----------------------------------------------------- | ------- | -------------------------- | ---------------------------------------------------------------------------------------------- | ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `prompt.desktop.open.title`                           | A       | appName                    |                                                                                                |      | "Open a session on {name}?"                                                                                                                                                                                                                                                                                                                                                              |
| `prompt.desktop.launch.title`                         | A       | appName                    |                                                                                                |      | "Launch {name}?"                                                                                                                                                                                                                                                                                                                                                                         |
| `prompt.desktop.notListed`                            | A       | appName, verb              |                                                                                                |      | "{name} is not on the desktop apps list, so each open asks you."                                                                                                                                                                                                                                                                                                                         |
| `prompt.desktop.risk.<class>`                         | A       | appName, verb              |                                                                                                |      | "{name} is {what}. A session on it {reach}." per category, e.g. browser: "a web browser", "reads and acts on web pages and the accounts signed in to them"; terminal: "runs commands as you"; password-manager: "reads your passwords and other secrets"                                                                                                                                 |
| `prompt.desktop.appLine`                              | A       | (identity)                 |                                                                                                |      | "App: {bundle id}" (removed)                                                                                                                                                                                                                                                                                                                                                             |
| `prompt.desktop.actionLine`                           | A       | verb                       |                                                                                                |      | "Action: open a desktop session on this app" / "launch this app on this Mac"                                                                                                                                                                                                                                                                                                             |
| `prompt.agentNameLine`                                | A       | agentName (unverified, 64) |                                                                                                |      | "Session name from the agent, unverified: ..."                                                                                                                                                                                                                                                                                                                                           |
| `prompt.authLine`                                     | A       |                            |                                                                                                |      | "Allow asks for Touch ID, your Apple Watch or your login password."                                                                                                                                                                                                                                                                                                                      |
| `prompt.button.deny`                                  | A       |                            | default, Escape                                                                                |      | "Deny"                                                                                                                                                                                                                                                                                                                                                                                   |
| `prompt.button.allow`                                 | A       |                            | second                                                                                         | yes  | "Allow"                                                                                                                                                                                                                                                                                                                                                                                  |
| `prompt.desktop.authReason`                           | T       | appName, verb              |                                                                                                | yes  | "let an agent open a session on {name}" / "let an agent launch {name}"                                                                                                                                                                                                                                                                                                                   |
| `prompt.auth.cancelled/failed/unavailable`            | N       | noun                       |                                                                                                |      | "Authentication was cancelled, so the app open was denied." (and two more)                                                                                                                                                                                                                                                                                                               |
| `prompt.abandon.*`                                    | N       | cause                      |                                                                                                |      | "An approval request expired." / "was withdrawn." / "ended when the daemon disconnected."                                                                                                                                                                                                                                                                                                |
| `prompt.scope.<scope>.title/lead`                     | A       | scope                      |                                                                                                |      | navigate_off_allowlist: "Allow a page off the allowed sites?"; byob_action: "Allow an action in your attached browser?"; native_device_app: "Allow an app on your phone?"; native_desktop_app: "Allow a desktop app?"; native_secret_type: "Allow a password fill?"; permission: "Allow a site permission?"; notification: "Allow a page notification?"; other: "Allow an agent action?" |
| `prompt.scope.authReason.<scope>`                     | T       |                            |                                                                                                | yes  | "let an agent open a high-reach desktop app", "let an agent open an app on a connected phone", "let an agent type a stored secret into an app"                                                                                                                                                                                                                                           |
| `prompt.generic.*`                                    | A       | tool, summary (unverified) |                                                                                                |      | "Allow covers this one request.", "Browxai cut some of this text to fit.", "Request, unverified: ...", "Tool: ...", "Check: ...", "App on the phone: ..."                                                                                                                                                                                                                                |
| `prompt.human.<kind>.title/lead`                      | A       | agentText (unverified)     | acknowledge: OK, Abort; confirm: No, Yes; choose: Cancel, choices or Choose; input: OK, Cancel |      | "An agent is waiting for you", "An agent asks a yes or no question", "An agent asks you to pick one", "An agent asks you to type an answer", and their leads                                                                                                                                                                                                                             |
| `prompt.human.inputTooLong`, `prompt.human.abandon.*` | N       | max                        |                                                                                                |      | "The typed answer was over {n} characters, so the question was aborted." and three abandon lines                                                                                                                                                                                                                                                                                         |
| `settings.capability.*`                               | S       | capability, sessions       | Cancel, Turn on and restart                                                                    | some | RFC 0020 section 5.2 sheet; "turn on {names} in its settings file"; "Authentication was cancelled, so {what} stays off. Nothing was changed."                                                                                                                                                                                                                                            |
| `settings.desktopApps.addSheet`                       | S       | appName                    |                                                                                                |      | "Allow agents to read and act on {name}? ..." (RFC 0020 section 5.3)                                                                                                                                                                                                                                                                                                                     |
| `settings.axTree.sheet`                               | S       | appName, sessions          | Cancel, Turn on and restart                                                                    | yes  | RFC 0020 section 10.2                                                                                                                                                                                                                                                                                                                                                                    |
| `agent.desktop.*`                                     | G       | identity, code             |                                                                                                |      | `desktop-app-needs-person`, `desktop-app-self`, `desktop-app-high-reach`, `desktop-app-not-allowlisted` texts in `confirm.ts` and `desktop-app-policy.ts`                                                                                                                                                                                                                                |

New slots:

| Slot id                                                       | Surface | Facts                                                                                                                                                                       | Controls                            | Auth |
| ------------------------------------------------------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- | ---- |
| `prompt.desktop.ask.title`                                    | A       | appName, verb                                                                                                                                                               |                                     |      |
| `prompt.desktop.ask.body`                                     | A       | appName, verb                                                                                                                                                               |                                     |      |
| `prompt.desktop.signer.<kind>`                                | A       | developerName                                                                                                                                                               |                                     |      |
| `prompt.desktop.risk.<class>` (new set)                       | A       | appName; classes browser, terminal, scriptEditor, passwordManager (Keychain Access included), systemTool, installer, remoteAccess, security, fileManager, unsigned, unknown |                                     |      |
| `prompt.desktop.risk.axTree`, `.backgroundInput`              | A       | appName                                                                                                                                                                     |                                     |      |
| `prompt.desktop.always.label`                                 | A       | appName                                                                                                                                                                     | checkbox, clear                     | yes  |
| `prompt.desktop.always.help`                                  | A       | appName, settingsPlace                                                                                                                                                      |                                     |      |
| `prompt.desktop.authReason.once`                              | T       | appName, verb                                                                                                                                                               |                                     | yes  |
| `prompt.desktop.authReason.always`                            | T       | appName                                                                                                                                                                     |                                     | yes  |
| `prompt.desktop.persistFailed`                                | N       | appName                                                                                                                                                                     |                                     |      |
| `prompt.desktop.persistSaved`                                 | N       | appName                                                                                                                                                                     |                                     |      |
| `prompt.desktop.alwaysUsed`                                   | N       | appName                                                                                                                                                                     | Open Settings (notification action) |      |
| `prompt.desktop.cooldown`                                     | N       | appName, minutes                                                                                                                                                            |                                     |      |
| `prompt.desktop.banned`                                       | N       | appName                                                                                                                                                                     |                                     |      |
| `prompt.desktop.self`                                         | N       |                                                                                                                                                                             |                                     |      |
| `prompt.appNameFallback`                                      | A, T, N |                                                                                                                                                                             |                                     |      |
| `settings.desktopApps.allow.title/empty/row/envTag/lastUsed`  | S       | appName, date                                                                                                                                                               |                                     |      |
| `settings.desktopApps.ban.title/empty/row/envTag/builtInLine` | S       | appName                                                                                                                                                                     |                                     |      |
| `settings.desktopApps.allow.add`                              | S       | appName, riskClass                                                                                                                                                          | Cancel (default), Add               | yes  |
| `settings.desktopApps.allow.remove`                           | S       | appName                                                                                                                                                                     | Cancel (default), Remove            |      |
| `settings.desktopApps.allow.revokeAll`                        | S       | count                                                                                                                                                                       | Cancel (default), Revoke all        |      |
| `settings.desktopApps.ban.add`                                | S       | appName                                                                                                                                                                     | Cancel (default), Block             |      |
| `settings.desktopApps.ban.remove`                             | S       | appName                                                                                                                                                                     | Cancel (default), Unblock           | yes  |
| `settings.desktopApps.authReason.<action>`                    | T       | appName, count                                                                                                                                                              |                                     | yes  |
| `settings.desktopApps.sealBroken`                             | S       |                                                                                                                                                                             | Review                              |      |
| `settings.desktopApps.liveLater`                              | S       |                                                                                                                                                                             |                                     |      |
| `agent.desktop.permabanned`                                   | G       | identity, code                                                                                                                                                              |                                     |      |
| `agent.desktop.persistFailed`                                 | G       | identity                                                                                                                                                                    |                                     |      |
| `agent.desktop.promptBusy`, `.cooldown`, `.noTarget`          | G       | identity, minutes                                                                                                                                                           |                                     |      |

Button labels in the new rows name the slot. The copy author writes the words.

### 5.3 Copy lint

Extends `test/architecture/i18n-catalog-lint.test.ts` (RFC 0024 S3) for keys under `prompt.*` and `settings.desktopApps.*`, in both languages, in slice P2:

- **Forbidden shapes:** absolute POSIX paths, `~/`, Windows drive or UNC paths, `.app/Contents`; a reverse-DNS identifier (`[a-z0-9-]+(\.[a-z0-9-]+){2,}`, case-insensitive); `BROWX_`; tracker ids by the existing rule; `RFC` followed by digits; em dashes; the copy rules' banned words and contrast closers.
- **Forbidden terms** (English, with the Spanish counterparts in the same list): `web accessibility tree`, `accessibility tree`, `byob`, `byob_action`, `high-reach`, `high reach`, `origin rules`, `origin`, `operator channel`, `operator`, `session`, `daemon`, `allowlist`, `bundle id`, `identifier`, `capability`, `native-desktop`, `confirm hook`, `hook`, `MCP`, `socket`, `token`, `TCC`, `helper`, `permaban`, `árbol de accesibilidad`, `canal del operador`, `sesión`, `lista de permitidos`, `identificador`, `demonio`. Keys under `agent.*` are exempt from the term list and keep the path and em dash rules.
- **Required placeholder:** every `prompt.desktop.*` and `settings.desktopApps.*` slot that is about one app holds `{appName}`; no slot holds a placeholder for an identity.
- **Length:** each slot class's limit from section 5.2, computed with `{appName}` filled by a 60-character string and numbers at their widest.

---

## 6. Migration of `BROWX_DESKTOP_APPS`

- **Recommended: the env list keeps working as the Permanent Allow seed.** Env-listed apps behave as permanently allowed (rows R6 and R7), show read-only in Settings with the env tag, and cannot be removed from the window. The person can Permaban one to override it. The alternative, ignoring the env list once the file has entries, would silently break every headless setup and every Mac that uses `launchctl setenv`, and would put the RFC 0020 incident back in a new form.
- **High-reach entries from env keep today's prompt** (R7), box hidden, before and after P8. An env entry has no authenticated decision behind it.
- **Env and file both list an app.** One entry in the effective set, tagged with both sources; the file entry is removable, the env entry stays. Removing it from the file leaves the env allow in force, and the remove sheet says so.
- **`BROWX_DESKTOP_APP`.** Unchanged meaning; it must name a Permanent Allow entry (section 1.3).
- **Existing prompts.** The eight category descriptions in `approvalCategoryWords` become the facts behind the `prompt.desktop.risk.<class>` slots; the copy author rewrites their wording. Owner authentication, which today applies to high-reach prompts only, extends to every Allow on a desktop prompt. It runs when the person grants, and an app on Permanent Allow opens with none.
- **Behaviour changes a release note must list:** an empty list no longer refuses every app when the app's channel is connected; existing normal-app approvals that were button-only now authenticate at grant time, so an Allow on a prompt for a non-high-reach app needs Touch ID or the password, and an app already on Permanent Allow opens with no prompt and no authentication; System Settings is refused outright; Finder becomes high-reach.

---

## 7. Threat model

### 7.1 Rows

| #   | What can go wrong                                                                       | Control                                                                                                                                      | Residual                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| --- | --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P1  | Every installed app is now reachable after one approval                                 | Owner authentication on every Allow of a prompt, Deny default, prompt cooldown, the human-first pause and rate limits of RFC 0016 G8 and G11 | A person who approves without reading. The prompt is the control                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| P2  | An agent opens a banking or finance app                                                 | Prompt every open until the person checks the box; Permaban                                                                                  | No category catches finance apps. After "Always allow" the agent acts with the person's signed-in session in it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| P3  | A password manager under a name the table does not know                                 | Prompt, signer line, Permaban                                                                                                                | It gets the normal prompt with no risk block until the table learns it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| P4  | A remote desktop app                                                                    | High-reach, risk block                                                                                                                       | Once allowed, the agent reaches the other computers it is signed in to                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| P5  | An installer that asks for an administrator password                                    | SecurityAgent and the Windows and Linux auth dialogs are seeded bans; G9; secure fields refuse unregistered fills                            | A third-party installer that draws its own password field and is "Always allow"                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| P6  | Drag and drop to move data out                                                          | G2 and G7: pointer events stay inside the target window, the drop point is hit-tested                                                        | Moves inside one allowed app (attach a file to a mail) are in reach, as RFC 0016 section 8.4 says                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| P7  | An allowed editor rewrites the settings file to allow more                              | The seal (section 2.3)                                                                                                                       | An editor can delete allows or break the seal, which only narrows                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| P8  | An agent drives Settings, System Settings or the Touch ID sheet                         | Built-in Permaban (section 2)                                                                                                                | A new Apple process that hosts a grant pane under an id outside the seed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| P9  | Prompt fatigue: many prompts until the person clicks Allow                              | One pending prompt, cooldown after three denials, Deny default                                                                               | A slow agent can still ask once every few minutes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| P10 | A look-alike app named like a trusted one                                               | Signer line from the code signature; unsigned apps get no box                                                                                | A signed app from an identified developer with a misleading name                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| P11 | **A persisted allow on a high-reach app (after P8)** removes the per-open prompt for it | Owner authentication when the allow is saved, audit line and passive notice on every use, revocation in Settings, Permaban always wins       | Until the person removes the entry, any agent, including one following instructions from a page, opens that browser, terminal or password manager with nobody asked and no authentication. A saved allow on a terminal stays shell access as the person until removed, which reaches every file, every other app's data and the launch environment; no rule in this RFC bounds what happens after that. Revocation takes effect on the next open, the audit line and notice make each use visible after the fact, and a Permaban entry overrides the allow. None of the three stops a use that already started |
| P12 | A forged `remember` on the channel                                                      | Only the app holds the channel token; the daemon accepts `remember` only on an approve of a request that offered it                          | Same-user code with the token is T5                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| P13 | Headless server with no human channel                                                   | `desktop-app-needs-person` for every app off the env list                                                                                    | None new                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

### 7.2 The decision the owner is taking

Flipping from default-deny to default-prompt moves the boundary from "what the operator listed" to "what the person approves when asked". The set of reachable apps becomes everything installed minus the bans. The control left is a person reading a prompt and authenticating. With P8, a high-reach app can leave the prompt behind until the person removes it.

**What to tell users,** in the app guide and the release notes: agents can ask to use any app on the Mac; each time an app is not yet allowed, Browxai asks and needs Touch ID or your password; "Always allow" means agents use the app without asking and without Touch ID until you remove it in Settings, and that holds for browsers, terminals and password managers too; Browxai notes each use of those; apps you block never open for an agent, and Browxai's own windows and the Mac's security screens are always blocked.

---

## 8. Settings UI

A Desktop Apps pane section in RFC 0023's pane, macOS only.

- **Two lists**, Permanent Allow and Permaban, each with search, an empty state (RFC 0024 E2), and rows showing the app icon, display name, the env tag where it applies, and last-used time (date and time only; no window titles).
- **Add** opens a picker of installed apps (Launch Services and `NSWorkspace`, the same source as RFC 0020 T9), never a text field for identities. Adding an app already on the other list shows the conflict.
- **Remove**, per row; **Revoke all** for Permanent Allow, file entries only.
- **Authentication.** Add (to Permanent Allow) and removing a Permaban entry ask for Touch ID or the password. Remove, Revoke all and adding a ban do not.
- **Built-in bans** appear as one line with no rows and no controls.
- **Import and export** of both lists are disabled. RFC 0023 section 5.5's export leaves these keys out and its import refuses them.
- The seal state and the "applies after the next start" notice show above the lists when they apply.

## 9. CLI and headless

No app means no operator channel. Default-prompt cannot show a prompt, so rows R7 to R9 refuse with `desktop-app-needs-person`, unchanged. A headless operator allows apps exactly as today: `BROWX_DESKTOP_APPS` (now the Permanent Allow seed) and `BROWX_DESKTOP_APP`. They ban with `BROWX_DESKTOP_PERMABAN`. The built-in bans apply everywhere. The refusal text for `agent.desktop.needsPerson` names the env route, as today's `fix` line does.

---

## 10. Test plan and slices

### 10.1 Tests

- **Policy goldens.** `test/fixtures/desktop-policy/verdicts.json`: every row of section 1.3 times verb (open, launch, quit) times channel (app, none) times hook present or absent, read by a TS test against `desktopAppVerdict()` and by the Swift self-check against the Settings verdict display.
- **Identity and family goldens.** Case, family roots, look-alike prefixes (`com.kalebtec.browxaiX` does not match), Windows and Linux forms.
- **Owner-auth gating.** Swift self-check with the fake authenticator: every Allow authenticates; an open through R4 or R5 makes no authentication call and shows no prompt; adding to Permanent Allow and removing a Permaban entry authenticate, removing an allow does not; cancel, fail and unavailable deny and write nothing; one authentication covers the box; the box state at Allow time picks the reason.
- **Answer validation.** TS: `remember` on a deny, on a request without `rememberable`, or with an unknown value is `invalid-answer` and denies; `saved` adds to the live set; `failed` opens and warns.
- **Self-protection.** Every seed id refuses for every verb with the list, env and file all naming it; a file naming one is invalid; a `desktop-lists` frame naming one is rejected.
- **Seal.** Swift self-check: edited bytes, a missing key, a locked keychain, a reordered list; each falls back per section 3.4.
- **Prompt model.** Box hidden per section 4; risk block per class; name fallback never shows an identity; unsigned hides the box.
- **Copy lint** (section 5.3).
- **Manual on a Mac**, added to `docs/ai-context/testing/macos-manual-checks.md`: open an unlisted app and deny; allow once and see the next open ask; allow with the box and see the next open skip the prompt and Touch ID and the row appear; allow a high-reach app with the box and see the audit line and notice on each later open; cancel Touch ID with the box checked (nothing saved); make the file read-only and check the box (session opens, persist-failed notice); ban an allowed app (refused, no prompt); try System Settings and Browxai (refused, no prompt); edit the file in TextEdit (allows dropped); three denials (cooldown); a headless run (needs person); create a login-keychain item via path-based `SecTrustedApplicationCreateFromPath` vs `nil` and compare the serialized ACL blobs; test a pre-seed attempt before first seal; run `security delete-generic-password -s com.kalebtec.browxai.desktop-lists-seal -a desktop-lists-seal-v1` against the seal item and record whether macOS prompts or deletes silently.

### 10.2 Slices

Smallest first. Sizes: S under 300 changed lines, M under 800.

| Slice | Scope                                                                                                                                       | Size | Depends on                                   | Ships alone             |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------- | ---- | -------------------------------------------- | ----------------------- |
| P1    | Built-in Permaban seed with family match, `desktop-app-permabanned`, System Settings moved, Finder added, goldens                           | S    | none                                         | yes, narrowing only     |
| P2    | Slot keys in the catalogs and the pending list, copy lint                                                                                   | S    | RFC 0024 S3 catalogs merged                  | yes                     |
| P3    | `BROWX_DESKTOP_PERMABAN`, the env-source variable, verdict table v2 behind the app channel, `rememberable`, `remember` validation, cooldown | M    | P1                                           | no, with P5             |
| P4    | Settings file keys, seal, launcher handoff, migration of `desktopApps`, parser and handoff goldens                                          | M    | P1, RFC 0023 S3 or its v1 path               | no                      |
| P5    | Prompt model: owner auth on every Allow, checkbox, write-then-answer, name and signer, notices                                              | M    | P2, P3, P4                                   | ships P3 to P5 together |
| P6    | `desktop-lists` and `desktop-open-notice` frames, live sets, usage file                                                                     | S    | P5                                           | yes                     |
| P7    | Settings section: two lists, picker, remove, revoke all                                                                                     | M    | P4, P6                                       | yes                     |
| P8    | High-reach "Always allow" with no expiry, audit line, passive notice                                                                        | S    | P7 (owner confirmation of section 1.1 given) | yes                     |
| P9    | Docs: threat-model rows, tool reference, app guide, CHANGELOG, manual checklist                                                             | S    | each slice adds its part                     | per slice               |

P1 can ship first and alone. Default-prompt (P3) never ships without the prompt that authenticates every Allow (P5).

---

## 11. Open questions, defaults taken

| #   | Question                                                | Default taken                                                                      |
| --- | ------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Q1  | Owner authentication on a normal app's once-only Allow? | Yes, every Allow on a prompt. A standing allow opens with none (owner, 2026-12-07) |
| Q2  | Persist before or after the session opens?              | Write before the answer, open either way, say so on failure (section 3.6)          |
| Q3  | Seed Keychain Access and terminals?                     | No, per the ruling; they stay high-reach. System Settings is seeded                |
| Q4  | Env list and file list: replace or union?               | Union for both lists, Permaban wins (section 3.5)                                  |
| Q5  | Env-listed high-reach apps after P8?                    | Keep the per-open prompt (R7)                                                      |
| Q6  | High-reach expiry?                                      | None. Owner confirmed on 2026-12-07: a saved allow stays until removed             |
| Q7  | Seal the lists?                                         | Yes, keychain key bound to Browxai's designated requirement                        |
| Q8  | Show identifiers anywhere?                              | Settings row details only, never in a prompt                                       |
| Q9  | Unsigned apps?                                          | Prompt with a warning, no box                                                      |
| Q10 | Cooldown numbers?                                       | One pending prompt; three denials in 10 minutes block that app for 10 minutes      |
| Q11 | Windows and Linux Settings UI?                          | Out of scope; env lists only                                                       |

## Unverified

- Data Protection keychain needs entitlements and a provisioning profile, which requires a decision to relax RFC 0012 D6.
- The exact process ids for System Settings panes, the Touch ID sheet and TCC prompts on macOS 26 (section 2.1).
- That the login keychain is unlocked when the login agent starts, so the seal check can run. If it is not, the launcher fails closed on allows until the next start with the keychain open, and the pane must say so. On ad-hoc-signed developer builds, rebuilding changes the cdhash designated requirement so non-interactive reads return `.locked` and drop file allows; verify Developer ID persistence and ACL enforcement on a real Mac.
- That `Bundle(url:)` gives the localized display name for every installed app without launching it.
- Linux `exe:` currently matches by basename without symlink resolution (`x-terminal-emulator`, `gnome-terminal`, `dash`, `python3`, and usrmerge `/bin` vs `/usr/bin`); symlink canonicalization is tracked for the Linux slice.
- Windows `path:` rejects NTFS alternate data streams (`:`) and drive-relative paths, and `backend-windows` calls `CreateProcessW` with `lpApplicationName` directly (without appending `.exe`); verify extensionless `path:...\cmd` behavior on a real Windows host.

## Non-goals

- Bounding what an agent does inside an app the person allowed (RFC 0016 section 8.4).
- A wildcard or a per-developer allow.
- Any change to `approve_actions`, `self-approval` or `human-gate-override`.
