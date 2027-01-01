// Re-export shim: the Windows NTFS ACL verifier lives in `src/util/windows-acl.ts`
// so `src/util/` modules stay leaf modules without reaching up into adapters
// (`.dependency-cruiser.cjs` rule `util-is-a-leaf`).

export * from "../../../util/windows-acl.js";
