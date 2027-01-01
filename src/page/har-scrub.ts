// Scrub a finished HAR file in place. Playwright writes the HAR when its
// recording stops (`stop_har`, the recording budget, or the session's teardown
// just before the context closes), and this runs right after.
//
// Two rules, both from the replay redactor's posture:
//   - The values of the credential headers that `isSensitiveHeader` names are
//     dropped (the names stay, with an empty value), and so are the parsed
//     `request.cookies` / `response.cookies` values Playwright derives from
//     the cookie headers.
//   - Every other header value, URL, query value, request body, text
//     response body, WebSocket message and page title is run through the
//     session's secrets masker, so a registered value becomes `<NAME>`.
//     Known token formats become `[REDACTED:<kind>]`. The request and
//     redirect URLs lose their username and password. An entry of `queryString` or `postData.params` with a
//     credential header's name is emptied; the URL and the body text keep the
//     value unless the masker matches it.
// With `content: "attach"` Playwright writes bodies to sidecar files, named by
// `response.content._file` and `request.postData._file`. A text response body
// and every request body is masked in its file. WebSocket frames would be a
// third kind, but `har.ts` turns them off. Recording to a `.zip` path is
// refused up front, so no archive reaches this module. Without the
// `network-body` capability the request body (`postData.text` and `postData.params`) is emptied too, since
// Playwright writes urlencoded form values there even with `content: "omit"`.
// An embedded base64 body with a text content type is decoded, masked and encoded
// again when it is valid UTF-8. Other base64 bodies are kept as recorded.

import {
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { isUtf8 } from "node:buffer";
import { basename, dirname, join, relative } from "node:path";
import { otherHarRecordingBeside } from "./har-active.js";
import {
  harDiscardWarning,
  harLeftoverWarning,
  harScrubWarning,
  type HarScrubResult,
  type SidecarFailure,
} from "./har-scrub-result.js";
import type { HarRecorderState } from "./har.js";
import { isSensitiveHeader } from "../util/sensitive-headers.js";
import { redactKnownSecrets } from "../util/secret-patterns.js";
import { stripUrlUserinfo } from "../util/url-sanitizer.js";
import { resolveWorkspaceWritePath } from "../session/storage.js";
import type { SecretRegistry } from "../util/secrets.js";
import { PRIVATE_FILE_MODE, tightenMode, writePrivateFile } from "../util/private-write.js";

/** Content types whose sidecar file is text: everything Playwright's
 *  `isTextualMimeType` accepts, plus anything that names a charset. */
const TEXT_MIME =
  /^(text\/|application\/(json|(x-)?javascript|xml|ecmascript|graphql|x-www-form-urlencoded)|application\/[^;]*\+(json|xml)|image\/svg)|charset=/i;

type Mask = (s: string) => string;
/** How to mask a body file. `byLine` is set when a registered value holds
 *  non-ASCII characters, the only values the per-line pass can add. */
interface BodyMask {
  readonly text: Mask;
  readonly byLine: boolean;
}

/** The most lines the per-line pass of `maskBody` takes. It runs on the
 *  daemon's main thread over a body the page wrote, so a longer one is refused,
 *  which deletes the file like any other that cannot be masked. */
export const MASK_MAX_LINES = 50_000;
type Rec = Record<string, unknown>;

const isRec = (v: unknown): v is Rec => !!v && typeof v === "object" && !Array.isArray(v);
const recs = (v: unknown): Rec[] => (Array.isArray(v) ? v.filter(isRec) : []);

function scrubNameValues(list: unknown, mask: Mask, dropAll: boolean): void {
  for (const nv of recs(list)) {
    if (typeof nv.value !== "string") continue;
    const name = typeof nv.name === "string" ? nv.name : "";
    nv.value = dropAll || isSensitiveHeader(name) ? "" : mask(nv.value);
  }
}

function scrubContentText(content: Rec, mask: Mask): void {
  if (typeof content.text !== "string") return;
  if (content.encoding !== "base64") {
    content.text = mask(content.text);
    return;
  }
  if (typeof content.mimeType !== "string" || !TEXT_MIME.test(content.mimeType)) return;
  const raw = Buffer.from(content.text, "base64");
  if (!isUtf8(raw)) return;
  const decoded = raw.toString("utf8");
  const masked = mask(decoded);
  if (masked !== decoded) content.text = Buffer.from(masked, "utf8").toString("base64");
}

function scrubMessage(msg: unknown, mask: Mask, keepBodies: boolean): void {
  if (!isRec(msg)) return;
  scrubNameValues(msg.headers, mask, false);
  scrubNameValues(msg.cookies, mask, true);
  scrubNameValues(msg.queryString, mask, false);
  if (typeof msg.url === "string") msg.url = mask(stripUrlUserinfo(msg.url));
  if (typeof msg.redirectURL === "string") {
    msg.redirectURL = mask(stripUrlUserinfo(msg.redirectURL));
  }
  const post = msg.postData;
  if (isRec(post)) {
    if (keepBodies) {
      if (typeof post.text === "string") post.text = mask(post.text);
      scrubNameValues(post.params, mask, false);
    } else {
      delete post.text;
      post.params = [];
    }
  }
  const content = msg.content;
  if (isRec(content)) {
    if (keepBodies) scrubContentText(content, mask);
    else {
      delete content.text;
      delete content.encoding;
    }
  }
}

/** The sidecar file an entry's request body lives in (`postData._file`). */
function requestSidecar(entry: Rec): string | null {
  const post = isRec(entry.request) ? entry.request.postData : undefined;
  return isRec(post) && typeof post._file === "string" ? post._file : null;
}

/** The sidecar file an entry's response body lives in (`content._file`), when
 *  its content type is text. */
function textResponseSidecar(entry: Rec): string | null {
  const content = isRec(entry.response) ? entry.response.content : undefined;
  if (!isRec(content) || typeof content._file !== "string") return null;
  if (content.encoding === "base64" || typeof content.mimeType !== "string") return null;
  return TEXT_MIME.test(content.mimeType) ? content._file : null;
}

/** Every `_file` name the document's requests and responses use, text or not. */
function allSidecarNames(doc: unknown): string[] {
  const log = isRec(doc) ? doc.log : undefined;
  const names: string[] = [];
  for (const entry of recs(isRec(log) ? log.entries : undefined)) {
    const sent = requestSidecar(entry);
    if (sent !== null) names.push(sent);
    const content = isRec(entry.response) ? entry.response.content : undefined;
    if (isRec(content) && typeof content._file === "string") names.push(content._file);
  }
  return names;
}

/** Scrub a parsed HAR document in place. Returns the sidecar files for the
 *  caller to mask: text response bodies, and request bodies of any type, since
 *  a multipart form or an untyped `fetch` body can carry a password too. */
export function scrubHarDocument(doc: unknown, mask: Mask, keepBodies = false): string[] {
  const effective: Mask = (s) => redactKnownSecrets(mask(s));
  const sidecars: string[] = [];
  const log = isRec(doc) ? doc.log : undefined;
  for (const page of recs(isRec(log) ? log.pages : undefined)) {
    if (typeof page.title === "string") page.title = effective(page.title);
  }
  for (const entry of recs(isRec(log) ? log.entries : undefined)) {
    scrubMessage(entry.request, effective, keepBodies);
    scrubMessage(entry.response, effective, keepBodies);
    for (const m of recs(entry._webSocketMessages)) {
      if (typeof m.data === "string") m.data = effective(m.data);
    }
    for (const name of [requestSidecar(entry), textResponseSidecar(entry)]) {
      if (name !== null) sidecars.push(name);
    }
  }
  return sidecars;
}

/** Scrub the HAR at `harPath` (already resolved under `workspaceRoot`) and its
 *  request body and text response sidecar files. `keepBodies` is true when the
 *  `network-body` capability is on: request bodies are then kept (masked) as the recorder wrote them.
 *  A missing file (nothing was recorded) or a `.zip` archive is reported,
 *  never thrown.
 *
 *  Fails closed. A HAR that cannot be read, parsed or written back (too large
 *  for one string, cut short, a full disk) still holds the cookie and
 *  authorization values the scrub would drop, so it is deleted with every
 *  sidecar file only it names, and `discarded` says why. When it cannot be told
 *  which ones only it names, every sidecar is masked and kept. A sidecar whose
 *  body cannot be masked is deleted the same way (`scrubSidecars`). */
export function scrubHarFile(
  workspaceRoot: string,
  harPath: string,
  secrets: SecretRegistry | null,
  keepBodies = false,
): HarScrubResult {
  if (harPath.toLowerCase().endsWith(".zip")) return { scrubbed: false, reason: "zip" };
  // Re-resolve through the workspace chokepoint before any read or write; the
  // file stays under BROWX_WORKSPACE.
  const target = resolveWorkspaceWritePath(workspaceRoot, relative(workspaceRoot, harPath), "har");
  if (!existsSync(target)) return { scrubbed: false, reason: "missing" };
  const mask: Mask = secrets
    ? (s) => redactKnownSecrets(secrets.applyMaskInText(s))
    : redactKnownSecrets;
  const bodyMask: BodyMask = {
    text: mask,
    byLine: Boolean(secrets && secrets.size() > 0 && secrets.hasNonAsciiValue()),
  };
  let sidecars: string[];
  let every: string[];
  let ownerOnly: boolean;
  try {
    const doc: unknown = JSON.parse(readFileSync(target, "utf8"));
    sidecars = scrubHarDocument(doc, mask, keepBodies);
    every = allSidecarNames(doc);
    // A HAR carries request and response headers, so it is written owner-only.
    ownerOnly = writePrivateFile(target, JSON.stringify(doc, null, 2));
  } catch (err) {
    return {
      scrubbed: false,
      reason: "unscrubbable",
      discarded: discardHar(workspaceRoot, target, err, bodyMask),
    };
  }
  const toMask = new Set(sidecars);
  const { failures, loose } = scrubSidecars(workspaceRoot, target, new Set(every), (name) =>
    toMask.has(name) ? bodyMask : null,
  );
  return {
    scrubbed: true,
    ...(failures.length > 0 ? { sidecarFailures: failures } : {}),
    ...nonEmpty({ notOwnerOnly: ownerOnly ? loose : [basename(target), ...loose] }),
  };
}

/** Make every sidecar in `names` owner-only, since Playwright wrote them with
 *  the default umask, and mask the ones `maskFor` has a mask for. Each is
 *  handled on its own: one that fails does not stop the rest.
 *
 *  Fails closed, as the HAR does: a sidecar that cannot be masked still holds
 *  registered secrets, so it is deleted. Playwright names a sidecar by a hash
 *  of its content, so one another HAR or a running recording in the directory
 *  needs, or may need, is kept and reported. `loose` names the files left on
 *  disk whose mode could not be changed. */
function scrubSidecars(
  workspaceRoot: string,
  target: string,
  names: Set<string>,
  maskFor: (name: string) => BodyMask | null,
): { failures: SidecarFailure[]; loose: string[] } {
  const failures: SidecarFailure[] = [];
  const loose: string[] = [];
  let others: ReturnType<typeof sidecarsOfOtherHars> | undefined;
  for (const name of names) {
    let file: string | null = null;
    let ownerOnly = true;
    try {
      file = sidecarPath(workspaceRoot, dirname(target), name);
      if (!file || !existsSync(file)) continue;
      ownerOnly = tightenMode(file, PRIVATE_FILE_MODE);
      maskSidecar(file, maskFor(name));
    } catch (err) {
      const why = scrubFailureReason(err);
      others ??= sidecarsOfOtherHars(target);
      const needed = !others.complete || others.names.has(name);
      const left = needed ? "needed" : removeSidecar(file);
      failures.push({ name, why, left });
      if (left === "deleted") continue;
    }
    if (!ownerOnly) loose.push(name);
  }
  return { failures, loose };
}

/** Delete a sidecar that could not be masked. `file` is null when its path was
 *  refused, and then nothing is touched. */
function removeSidecar(file: string | null): "deleted" | "stuck" {
  if (!file) return "stuck";
  try {
    // `file` was resolved under BROWX_WORKSPACE.
    unlinkSync(file);
    return "deleted";
  } catch (err) {
    return isGone(err) ? "deleted" : "stuck";
  }
}

const isGone = (err: unknown): boolean => (err as NodeJS.ErrnoException | null)?.code === "ENOENT";

/** A reason for a failed scrub that carries none of the file's contents. A
 *  `SyntaxError` from `JSON.parse` quotes the text around the fault, so only
 *  its class is kept. */
export function scrubFailureReason(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  if (code === "ERR_STRING_TOO_LONG" || code === "ERR_FS_FILE_TOO_LARGE") {
    return "too large to read into memory";
  }
  if (err instanceof SyntaxError) return "not valid JSON";
  if (err instanceof RangeError) return "too large to process";
  if (typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code)) return `file error ${code}`;
  return "scrub failed";
}

/** The finalize step for a recorded HAR: scrub it, and return a warning for
 *  the agent when it had to be deleted, a sidecar could not be masked, or a
 *  file could not be made owner-only.
 *  `done` is false only when the file is not there yet. Never throws. */
export function harFinalizer(
  workspaceRoot: string,
  secrets: SecretRegistry | null,
  keepBodies: boolean,
): (path: string) => { warning: string | null; done: boolean } {
  return (path) => {
    try {
      const r = scrubHarFile(workspaceRoot, path, secrets, keepBodies);
      if (r.reason === "missing") return { warning: null, done: false };
      if (r.discarded) return { warning: harDiscardWarning(path, r.discarded), done: true };
      return { warning: harScrubWarning(path, r), done: true };
    } catch (err) {
      return {
        warning: `HAR "${path}" could not be scrubbed (${scrubFailureReason(err)}) and was left in place: delete it.`,
        done: true,
      };
    }
  };
}

/** The finalize step for a new session, after making the files left in the
 *  workspace's `har/` directory owner-only. A daemon that died while a
 *  recording ran leaves Playwright's raw file there with the default umask.
 *  Files that stay readable are named on the session's next action and on its
 *  `stop_har` or `close_session` result. */
export function sessionHarFinalizer(
  workspaceRoot: string,
  secrets: SecretRegistry | null,
  keepBodies: boolean,
  state: Pick<HarRecorderState, "warnings" | "notices">,
): (path: string) => { warning: string | null; done: boolean } {
  const warning = harLeftoverWarning(tightenHarDir(workspaceRoot));
  if (warning) {
    state.warnings.push(warning);
    state.notices.push(warning);
  }
  return harFinalizer(workspaceRoot, secrets, keepBodies);
}

/** Make every regular file in `<workspace>/har/` owner-only. Links are left
 *  alone. Best-effort: returns the names of those whose mode could not be
 *  changed. Exported for the unit test. */
export function tightenHarDir(workspaceRoot: string): string[] {
  const dir = join(workspaceRoot, "har");
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const loose: string[] = [];
  for (const name of names) {
    try {
      // Regular files only; the file is under BROWX_WORKSPACE.
      const file = join(dir, name);
      if (lstatSync(file).isFile() && !tightenMode(file, PRIVATE_FILE_MODE)) loose.push(name);
    } catch {
      /* best-effort */
    }
  }
  return loose;
}

/** The sidecar names the other HARs next to `target` mention. `complete` is
 *  false when that may not be all of them: a HAR that cannot be read, is empty
 *  or stops short, or a recording still running there. A HAR is a `.har` file,
 *  or any other file that starts like one, since a recording may be saved under
 *  any name. Never throws: a file that cannot be read must not stop the
 *  discard. */
function sidecarsOfOtherHars(target: string): { names: Set<string>; complete: boolean } {
  const dir = dirname(target);
  const names = new Set<string>();
  let complete = !otherHarRecordingBeside(target);
  try {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name === basename(target) || e.isDirectory()) continue;
      const named = /\.har$/i.test(e.name);
      // `dir` is the HAR's own directory, under BROWX_WORKSPACE. A link is not
      // followed out of it.
      const file = join(dir, e.name);
      if (!e.isFile()) {
        if (named) complete = false;
        continue;
      }
      if (!named) {
        const har = startsLikeHar(file);
        if (har === null) complete = false;
        if (!har) continue;
      }
      const scan = scanSidecarNames(file);
      for (const n of scan.names) names.add(n);
      if (!scan.readAll || !scan.closed) complete = false;
    }
  } catch {
    complete = false;
  }
  return { names, complete };
}

/** True when `file` starts as a HAR does (`{"log":`), null when it cannot be
 *  read. */
function startsLikeHar(file: string): boolean | null {
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch {
    return null;
  }
  try {
    const head = Buffer.alloc(256);
    const n = readSync(fd, head, 0, head.length, 0);
    return /^(?:\u00ef\u00bb\u00bf)?\s*\{\s*"log"\s*:/.test(head.toString("latin1", 0, n));
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/** `raw` masked as UTF-8 text, or null when it is not valid UTF-8. */
function maskUtf8(raw: Buffer, mask: Mask): Buffer | null {
  return isUtf8(raw) ? Buffer.from(mask(raw.toString("utf8")), "utf8") : null;
}

/** True when `text` has more than `max` lines. Stops counting there. */
function hasMoreLinesThan(text: string, max: number): boolean {
  let lines = 1;
  // cap: ends after `max` line breaks, or at the last one.
  for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) {
    if (++lines > max) return true;
  }
  return false;
}

/** Mask a body and leave every other byte as it was. A body that is not all
 *  UTF-8 (a multipart form with an uploaded image) is masked as Latin-1, which
 *  keeps each byte and matches ASCII values. When a registered value is not
 *  ASCII, each line that is UTF-8 on its own is then masked as UTF-8 too. A
 *  body of one line has none, and a line of plain ASCII was masked already. A
 *  non-ASCII value that spans lines in such a body is missed. Throws when there
 *  are more than `MASK_MAX_LINES` lines to go through. */
function maskBody(raw: Buffer, mask: BodyMask): Buffer {
  const whole = maskUtf8(raw, mask.text);
  if (whole) return whole;
  const text = mask.text(raw.toString("latin1"));
  if (!mask.byLine || !text.includes("\n")) return Buffer.from(text, "latin1");
  if (hasMoreLinesThan(text, MASK_MAX_LINES)) throw new RangeError("too many lines to mask");
  const masked = text.split("\n").map((line) => {
    if (!/[\x80-\xff]/.test(line)) return line;
    return maskUtf8(Buffer.from(line, "latin1"), mask.text)?.toString("latin1") ?? line;
  });
  return Buffer.from(masked.join("\n"), "latin1");
}

/** With `mask`, mask a sidecar file's body in place. */
function maskSidecar(file: string, mask: BodyMask | null): void {
  if (!mask) return;
  const raw = readFileSync(file);
  const masked = maskBody(raw, mask);
  // workspace-rooted: `sidecarPath` resolved `file` inside $BROWX_WORKSPACE.
  if (!masked.equals(raw)) writePrivateFile(file, masked);
}

/** The lists that hold anything, so a clean result carries no empty fields. */
function nonEmpty<K extends string>(lists: Record<K, string[]>): Partial<Record<K, string[]>> {
  const out: Partial<Record<K, string[]>> = {};
  for (const key of Object.keys(lists) as K[]) if (lists[key].length > 0) out[key] = lists[key];
  return out;
}

/** Delete the sidecar files only the HAR at `target` names. Playwright names a
 *  sidecar by a hash of its content, so two HARs in one directory can share
 *  one: a shared one is masked and kept, and so is every one when the other
 *  HARs could not all be read. */
function discardSidecars(
  workspaceRoot: string,
  target: string,
  mask: BodyMask | null,
): Omit<NonNullable<HarScrubResult["discarded"]>, "bytes" | "why" | "deleted"> {
  const own = scanSidecarNames(target);
  const unlisted = own.readAll ? {} : { sidecarsUnlisted: true as const };
  if (own.names.size === 0) return { sidecars: 0, ...unlisted };
  const others = sidecarsOfOtherHars(target);
  let sidecars = 0;
  let kept = 0;
  const keptUnmasked: string[] = [];
  const undeleted: string[] = [];
  const notOwnerOnly: string[] = [];
  for (const name of own.names) {
    const keep = !others.complete || others.names.has(name);
    // One sidecar that resolves outside the workspace (a link) or cannot be
    // removed does not stop the rest. `unlinkSync` removes a link itself, and
    // each path is resolved under BROWX_WORKSPACE.
    try {
      const file = sidecarPath(workspaceRoot, dirname(target), name);
      if (!file) continue;
      if (!keep) {
        unlinkSync(file);
        sidecars++;
      } else if (existsSync(file)) {
        kept++;
        if (!tightenMode(file, PRIVATE_FILE_MODE)) notOwnerOnly.push(name);
        maskSidecar(file, mask);
      }
    } catch (err) {
      if (keep) keptUnmasked.push(name);
      else if (!isGone(err)) undeleted.push(name);
    }
  }
  return {
    sidecars,
    ...(kept > 0 ? { kept } : {}),
    ...(kept > 0 && !others.complete ? { keptUnsure: true as const } : {}),
    ...nonEmpty({ keptUnmasked, undeleted, notOwnerOnly }),
    ...unlisted,
  };
}

/** Delete a HAR the scrub could not handle, and its sidecar files. */
function discardHar(
  workspaceRoot: string,
  target: string,
  err: unknown,
  mask: BodyMask | null,
): NonNullable<HarScrubResult["discarded"]> {
  let bytes = 0;
  try {
    bytes = statSync(target).size;
  } catch {
    /* reported as 0 */
  }
  const files = discardSidecars(workspaceRoot, target, mask);
  let deleted = true;
  try {
    // `target` was resolved under BROWX_WORKSPACE.
    unlinkSync(target);
  } catch {
    deleted = !existsSync(target);
  }
  return { bytes, why: scrubFailureReason(err), deleted, ...files };
}

const SIDECAR_REF = /"_file"\s*:\s*"([A-Za-z0-9._-]{1,200})"/g;
/** How a whole HAR ends: the entries array, the log and the document close. */
const HAR_END = /\]\s*\}\s*\}\s*$/;
const SCAN_CHUNK = 1024 * 1024;
const SCAN_OVERLAP = 256;

/** The `_file` names a HAR mentions, read in chunks so a file too large to
 *  parse can still be scanned. `readAll` is false when it could not be read to
 *  its end, and `closed` is false when it does not end as a whole HAR does:
 *  empty, cut short or still being written. Never throws. Exported for the
 *  unit test. */
export function scanSidecarNames(file: string): {
  names: Set<string>;
  readAll: boolean;
  closed: boolean;
} {
  const names = new Set<string>();
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch {
    return { names, readAll: false, closed: false };
  }
  let carry = "";
  try {
    const buf = Buffer.alloc(SCAN_CHUNK);
    // cap: one pass over the file, SCAN_CHUNK bytes per read; stops at EOF.
    for (;;) {
      const n = readSync(fd, buf, 0, SCAN_CHUNK, null);
      if (n <= 0) break;
      const text = carry + buf.toString("latin1", 0, n);
      for (const m of text.matchAll(SIDECAR_REF)) names.add(m[1]!);
      carry = text.slice(-SCAN_OVERLAP);
    }
  } catch {
    return { names, readAll: false, closed: false };
  } finally {
    closeSync(fd);
  }
  return { names, readAll: true, closed: HAR_END.test(carry) };
}

/** A sidecar's path: only a bare file name next to the HAR is accepted, so a
 *  crafted `_file` cannot point anywhere else. Resolved under BROWX_WORKSPACE
 *  like the HAR itself. */
function sidecarPath(workspaceRoot: string, dir: string, name: string): string | null {
  if (basename(name) !== name || name === "." || name === "..") return null;
  return resolveWorkspaceWritePath(workspaceRoot, relative(workspaceRoot, join(dir, name)), "har");
}
