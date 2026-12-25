param([int]$Repeat = 2)

$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Windows.Forms
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class SelectionFixtureWindow {
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
}
'@

$form = New-Object Windows.Forms.Form
$form.Text = "Fuyu selection acceptance fixture"
$form.Width = 540
$form.Height = 180
$form.StartPosition = "CenterScreen"
$form.TopMost = $true
$editor = New-Object Windows.Forms.RichTextBox
$editor.Dock = "Fill"
$sample = "Selection fixture " + [char]0x4E2D + [char]0x6587
$editor.Text = "$sample`r`nUnselected text"
$form.Controls.Add($editor)

$timer = New-Object Windows.Forms.Timer
$timer.Interval = 800
$script:sent = 0
$timer.Add_Tick({
    if ($script:sent -ge $Repeat) {
        $timer.Stop()
        $form.Close()
        return
    }
    $form.Activate()
    [void]$editor.Focus()
    if ([SelectionFixtureWindow]::GetForegroundWindow() -ne $form.Handle -or !$editor.Focused) { return }
    $editor.Select(0, $sample.Length)
    [Windows.Forms.SendKeys]::SendWait("^%+{F10}")
    $script:sent++
})
$form.Add_Shown({ $timer.Start() })
[void]$form.ShowDialog()
