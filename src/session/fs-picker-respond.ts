// Validation and size limits for the files that answer a File System Access
// picker, shared by `fs_picker_respond` and an `ask-human` answer.

import { lstatSync, type Stats } from "node:fs";
import { basename as pathBasename } from "node:path";

import { readBoundedRegularFile } from "../util/bounded-file-read.js";
import {
  MAX_FS_PICKER_FILE_BYTES,
  MAX_FS_PICKER_FILES,
  resolveWorkspaceFsPath,
  type FsPickerApi,
  type FsPickerFile,
} from "./fs-picker.js";

/** Stat and validate type/size bounds for a `showOpenFilePicker` disk entry. */
function statOpenPickerFile(
  f: FsPickerFile,
  resolved: string,
  remainingBytes: number,
  maxBytes: number,
): Stats {
  let st: Stats;
  try {
    st = lstatSync(resolved);
  } catch (err) {
    throw new Error(
      `fs_picker_respond: failed to read \`path\` ${JSON.stringify(f.path)}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (st.isSymbolicLink()) {
    throw new Error(
      `fs_picker_respond: failed to read \`path\` ${JSON.stringify(f.path)}: refusing to read "${resolved}": it is a symbolic link`,
    );
  }
  if (!st.isFile()) {
    throw new Error(`fs_picker_respond: \`path\` ${JSON.stringify(f.path)} must be a regular file`);
  }
  if (st.size > maxBytes) {
    throw new Error(
      `fs_picker_respond: \`path\` ${JSON.stringify(f.path)} (${st.size} bytes) exceeds the ${maxBytes}-byte per-file limit`,
    );
  }
  if (st.size > remainingBytes) {
    throw new Error(`fs_picker_respond: total files size exceeds the ${maxBytes}-byte limit`);
  }
  return st;
}

/** Verify a trailing `showOpenFilePicker` entry is still a 0-byte regular file
 *  when previous entries consumed the full byte budget. */
function readZeroBytePickerFile(
  f: FsPickerFile,
  resolved: string,
  maxBytes: number,
): { file: FsPickerFile; bytes: number } {
  // Previous entries consumed the byte budget; verify a 0-byte regular file
  // without passing maxBytes: 0 to readBoundedRegularFile (positive integer).
  const totalLimitErr = () =>
    new Error(`fs_picker_respond: total files size exceeds the ${maxBytes}-byte limit`);
  const probe = readBoundedRegularFile(resolved, {
    maxBytes: 1,
    tool: "fs_picker_respond",
    noFollow: true,
    onTooLarge: totalLimitErr,
  });
  if (probe.length > 0) {
    throw totalLimitErr();
  }
  return {
    file: {
      ...f,
      contents: "",
      name: f.name ?? pathBasename(resolved),
    },
    bytes: 0,
  };
}

/** Validate a single `fs_picker_respond` entry and read its disk bytes when
 *  `api === "showOpenFilePicker"` and `path` is supplied. Enforces regular-file
 *  type + per-file and cumulative byte caps before reading. */
function readOpenPickerPath(
  workspaceRoot: string,
  f: FsPickerFile,
  remainingBytes: number,
  maxBytes: number,
): { file: FsPickerFile; bytes: number } {
  const resolved = resolveWorkspaceFsPath(workspaceRoot, f.path!);
  statOpenPickerFile(f, resolved, remainingBytes, maxBytes);
  if (remainingBytes <= 0) {
    return readZeroBytePickerFile(f, resolved, maxBytes);
  }
  let bytes: Buffer;
  try {
    bytes = readBoundedRegularFile(resolved, {
      maxBytes: Math.min(maxBytes, remainingBytes),
      tool: "fs_picker_respond",
      noFollow: true,
    });
  } catch (err) {
    throw new Error(
      `fs_picker_respond: failed to read \`path\` ${JSON.stringify(f.path)}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (bytes.length > maxBytes || bytes.length > remainingBytes) {
    throw new Error(
      `fs_picker_respond: \`path\` ${JSON.stringify(f.path)} exceeds the ${maxBytes}-byte limit`,
    );
  }
  return {
    file: {
      ...f,
      contents: bytes.toString("base64"),
      name: f.name ?? pathBasename(resolved),
    },
    bytes: bytes.length,
  };
}

/** Validate entry count, mutually-exclusive `path`/`contents`, and workspace
 *  confinement for every `fs_picker_respond` entry before any disk read. */
function validateFsPickerEntries(workspaceRoot: string, files: FsPickerFile[]): void {
  if (files.length > MAX_FS_PICKER_FILES) {
    throw new Error(
      `fs_picker_respond: \`files\` cannot contain more than ${MAX_FS_PICKER_FILES} entries (got ${files.length})`,
    );
  }
  for (const f of files) {
    if (f.path !== undefined && f.contents !== undefined) {
      throw new Error("fs_picker_respond: each file must pass exactly one of `path` or `contents`");
    }
    if (f.path === undefined && f.contents === undefined) {
      throw new Error("fs_picker_respond: each file must pass `path` or `contents`");
    }
    if (f.path !== undefined) {
      resolveWorkspaceFsPath(workspaceRoot, f.path);
    }
  }
}

/** Validate per-file and cumulative raw base64 + decoded sizes for an inline
 *  `fs_picker_respond` entry. */
function measureInlinePickerContents(
  contents: unknown,
  totalBytes: number,
  totalRawLen: number,
  maxBytes: number,
  maxTotalRawLen: number,
): { bytes: number; rawLen: number } {
  if (typeof contents !== "string") {
    throw new Error("fs_picker_respond: inline `contents` must be a base64 string");
  }
  // Reject excessively padded non-base64 input before Buffer.byteLength ignores it.
  const maxRawLen = Math.max(maxBytes * 2 + 16, 1024);
  if (contents.length > maxRawLen) {
    throw new Error(
      `fs_picker_respond: inline \`contents\` exceeds the ${maxBytes}-byte per-file limit`,
    );
  }
  if (totalRawLen + contents.length > maxTotalRawLen) {
    throw new Error(`fs_picker_respond: total files size exceeds the ${maxBytes}-byte limit`);
  }
  const size = Buffer.byteLength(contents, "base64");
  if (size > maxBytes) {
    throw new Error(
      `fs_picker_respond: inline \`contents\` (${size} bytes) exceeds the ${maxBytes}-byte per-file limit`,
    );
  }
  if (totalBytes + size > maxBytes) {
    throw new Error(`fs_picker_respond: total files size exceeds the ${maxBytes}-byte limit`);
  }
  return { bytes: size, rawLen: contents.length };
}

/** Validate and prepare `fs_picker_respond` file entries. Skips `readFileSync`
 *  for `showSaveFilePicker` (write target) and `showDirectoryPicker` (only
 *  basename is exposed as `.name`). Exported for unit tests. */
export function prepareFsPickerRespondFiles(
  workspaceRoot: string,
  api: FsPickerApi,
  files: FsPickerFile[],
  maxBytes: number = MAX_FS_PICKER_FILE_BYTES,
): FsPickerFile[] {
  validateFsPickerEntries(workspaceRoot, files);
  const prepared: FsPickerFile[] = [];
  const maxTotalRawLen = Math.max(maxBytes * 2 + files.length * 16, 1024);
  let totalBytes = 0;
  let totalRawLen = 0;
  for (const f of files) {
    if (f.contents !== undefined) {
      const measured = measureInlinePickerContents(
        f.contents,
        totalBytes,
        totalRawLen,
        maxBytes,
        maxTotalRawLen,
      );
      totalBytes += measured.bytes;
      totalRawLen += measured.rawLen;
      prepared.push(f);
      continue;
    }
    if (api === "showSaveFilePicker" || api === "showDirectoryPicker") {
      prepared.push(f);
      continue;
    }
    const read = readOpenPickerPath(workspaceRoot, f, maxBytes - totalBytes, maxBytes);
    totalBytes += read.bytes;
    prepared.push(read.file);
  }
  return prepared;
}
