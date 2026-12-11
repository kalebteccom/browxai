# RFC 0022 spike, partial run: U15 and U6 on scratch directories

Date: 2026-12-10. Mac: arm64, macOS 26.5, Xcode installed, admin user. App: the published `browxai-0.29.1-macos-arm64.zip`, extracted with `ditto` into a scratch directory. Nothing under `/Applications`, no launch agent and no running daemon was touched.

## U15: where the stapled ticket lives

- The stapled ticket is `Contents/CodeResources` (1,695 bytes, starts with the bytes `s8ch`, then a DER blob). `Contents/_CodeSignature/CodeResources` is the signature seal and is a different file.
- `codesign -dv --verbose=2` prints `Notarization Ticket=stapled` for a stapled app. With the network denied (`sandbox-exec` with `(deny network*)`) it prints the same line.
- With the network denied, `spctl -a -vvv -t exec` answers `accepted` with `source=Notarized Developer ID`, and `codesign --verify --deep --strict` exits 0.
- `xcrun stapler validate` needs the network. Online it downloads the ticket and reports `The validate action worked!`. With the network denied it fails with error 68 (`CloudKit's response is inconsistent with expections`), although the app is stapled.
- Result for the updater: prove the staple offline with the `Notarization Ticket=stapled` line from `codesign -dv` (or `spctl -a -t exec`). `stapler validate` cannot do it.
- Not checked: whether `stapler` exists on a Mac without Xcode or the command line tools. This Mac has Xcode, and `xcrun -f stapler` resolves into it.

## U6, partly: `RENAME_SWAP` on scratch directories

- `renameatx_np(a, "Browxai.app", b, "Browxai.app", RENAME_SWAP)` between two descriptors opened with `O_DIRECTORY | O_NOFOLLOW` returned 0, and the two directories exchanged contents. Run as an admin user.
- `/Applications` and the home directory sit on the same volume (`/dev/disk3s5`), as the swap needs.
- Not run: a swap with a real `/Applications/Browxai.app`, a swap as a standard user, and the App Management prompt. These need the live app and a second account, so they wait for a supervised run.

## Left for a supervised run

U6 against `/Applications`, U7 (daemon stop routes), U8 (login item after the swap and after a reboot), U9, U10, U11 and U12. They stop the live daemon, replace the installed app or need a reboot.
