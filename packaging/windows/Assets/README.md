# Windows MSIX Visual Assets

These PNG assets are sized from `brand/browxai-glass-aurora-1024.png` for the
unsigned MSIX template in `packaging/windows/Package.appxmanifest.template`:

- `Square44x44Logo.png` (44x44 RGBA PNG): taskbar, Start list, and App list icon.
- `Square150x150Logo.png` (150x150 RGBA PNG): medium Start tile icon.
- `StoreLogo.png` (50x50 RGBA PNG): Microsoft Store and installer badge icon.

Before submitting the first production package to Microsoft Partner Center,
optional scale-200 (`*.scale-200.png`) and unplated taskbar targetsize variants
can be generated from the same 1024x1024 master without changing manifest paths.
