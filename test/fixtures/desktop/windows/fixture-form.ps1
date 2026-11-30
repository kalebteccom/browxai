# Minimal PowerShell WinForms fixture for manual Windows UIA keystone verification (RFC 0016).
# Exposes named controls (AutomationId via Control.Name) and a masked password TextBox.

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$form = New-Object System.Windows.Forms.Form
$form.Name = "MainFixtureForm"
$form.Text = "Browxai Windows Fixture"
$form.Size = New-Object System.Drawing.Size(420, 260)
$form.StartPosition = "CenterScreen"

$accountBox = New-Object System.Windows.Forms.TextBox
$accountBox.Name = "AccountBox"
$accountBox.AccessibleName = "Account name"
$accountBox.Text = "demo-user"
$accountBox.Location = New-Object System.Drawing.Point(24, 20)
$accountBox.Size = New-Object System.Drawing.Size(350, 24)
$form.Controls.Add($accountBox)

$passwordBox = New-Object System.Windows.Forms.TextBox
$passwordBox.Name = "PasswordBox"
$passwordBox.AccessibleName = "Password"
$passwordBox.UseSystemPasswordChar = $true
$passwordBox.Text = "top-secret-winforms-value"
$passwordBox.Location = New-Object System.Drawing.Point(24, 58)
$passwordBox.Size = New-Object System.Drawing.Size(350, 24)
$form.Controls.Add($passwordBox)

$rememberCheck = New-Object System.Windows.Forms.CheckBox
$rememberCheck.Name = "RememberCheck"
$rememberCheck.Text = "Remember session"
$rememberCheck.Location = New-Object System.Drawing.Point(24, 96)
$rememberCheck.Size = New-Object System.Drawing.Size(220, 24)
$form.Controls.Add($rememberCheck)

$statusLabel = New-Object System.Windows.Forms.Label
$statusLabel.Name = "StatusLabel"
$statusLabel.Text = "Ready"
$statusLabel.Location = New-Object System.Drawing.Point(24, 178)
$statusLabel.Size = New-Object System.Drawing.Size(350, 24)
$form.Controls.Add($statusLabel)

$saveButton = New-Object System.Windows.Forms.Button
$saveButton.Name = "SaveButton"
$saveButton.Text = "Save Changes"
$saveButton.Location = New-Object System.Drawing.Point(24, 132)
$saveButton.Size = New-Object System.Drawing.Size(140, 32)
$saveButton.Add_Click({
    $statusLabel.Text = "Saved " + $accountBox.Text
})
$form.Controls.Add($saveButton)

$form.Add_Shown({
    $form.Activate()
    [Console]::Out.WriteLine("READY pid=$PID")
    [Console]::Out.Flush()
})

[void]$form.ShowDialog()
