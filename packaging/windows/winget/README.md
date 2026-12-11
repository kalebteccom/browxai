# Optional `winget` Community Manifest Templates

Windows distribution for Browxai is the **Microsoft Store MSIX** channel
([RFC 0028](../../../docs/rfcs/0028-windows-native-app.md), D10 and section 8.4).
Once published in the Microsoft Store, users can install Browxai directly via
`winget install --source msstore`.

The YAML files in this directory are optional community-manifest templates with
clearly fake placeholders (`0.0.0-placeholder`, `000000000000`,
`Kalebtec.Browxai.Placeholder_0000000000000`, and zeroed SHA-256 placeholders):

- `Kalebtec.Browxai.yaml`
- `Kalebtec.Browxai.installer.yaml`
- `Kalebtec.Browxai.locale.en-US.yaml`

Do not commit real Store product IDs, real Package Family Names, or signing
artifacts into these templates. See [`docs/windows-store-submission.md`](../../../docs/windows-store-submission.md)
for the operator release procedure.
