# Windows WinForms Desktop Fixture

Small PowerShell WinForms application with known `AutomationId` values (`Control.Name`) and a masked `TextBox` (`UseSystemPasswordChar = $true`), used for manual verification of the `windows-app` UIA helper (`test/keystone/windows-app.keystone.test.ts`).

## Controls

| AutomationId (`Name`) | Control                             | UIA Role                     |
| --------------------- | ----------------------------------- | ---------------------------- |
| `MainFixtureForm`     | `Form`                              | `Window`                     |
| `AccountBox`          | `TextBox`                           | `Edit`                       |
| `PasswordBox`         | `TextBox` (`UseSystemPasswordChar`) | `Edit` (`IsPassword = true`) |
| `RememberCheck`       | `CheckBox`                          | `CheckBox`                   |
| `SaveButton`          | `Button`                            | `Button`                     |
| `StatusLabel`         | `Label`                             | `Text`                       |

## Running interactively on Windows

```powershell
powershell.exe -NoProfile -File test\fixtures\desktop\windows\fixture-form.ps1
```
