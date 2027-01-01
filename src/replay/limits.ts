// Size limits of the `.browx` container, shared by the writer and both readers
// so every archive browxai writes can be read back. No Node imports: the
// offline player bundles this file.

export interface ArtifactLimits {
  /** One entry, decompressed. `events.jsonl` is measured before compression. */
  entryBytes: number;
  /** All entries of an archive together, decompressed. */
  archiveBytes: number;
  /** Entries in one archive. The zip format without zip64 holds no more. */
  entries: number;
  /** Maximum parsed events in one log. */
  maxEvents?: number;
}

export const ARTIFACT_LIMITS: Readonly<ArtifactLimits & { maxEvents: number }> = {
  entryBytes: 128 * 1024 * 1024,
  archiveBytes: 256 * 1024 * 1024,
  entries: 0xffff,
  maxEvents: 2_000_000,
};
