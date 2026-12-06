$ErrorActionPreference = 'Stop'
$shell = New-Object -ComObject WScript.Shell
$old = $env:COREADER_SHORTCUT_OLD
$rust = $env:COREADER_SHORTCUT_NEW
$links = @(
    (Join-Path ([Environment]::GetFolderPath('Programs')) 'CoReader\CoReader.lnk'),
    (Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) 'CoReader.lnk')
)
foreach ($file in $links) {
    if (!(Test-Path -LiteralPath $file -PathType Leaf)) { continue }
    $link = $shell.CreateShortcut($file)
    if (![string]::Equals($link.TargetPath, $old, [StringComparison]::OrdinalIgnoreCase)) { continue }
    $link.TargetPath = $rust
    $link.WorkingDirectory = Split-Path -LiteralPath $rust
    $link.IconLocation = "$rust,0"
    $link.Save()
}
