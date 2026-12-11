# 版本号统一入口：改这一处，四处代码文件同步更新
# 用法：pwsh -NoProfile -File scripts\bump-version.ps1 -Version 32.3.16
# 只改版本号，不改 CHANGELOG 文案（更新历史仍需手写进 README）

param([Parameter(Mandatory = $true)][string]$Version)

$ErrorActionPreference = 'Stop'
if ($Version -notmatch '^\d+(\.\d+){0,2}$') { Write-Host '版本号格式应为 32 / 32.3 / 32.3.15'; exit 1 }

$root = Split-Path -Parent $PSScriptRoot
function Set-FileText($rel, $text) {
  $p = Join-Path $root $rel
  [System.IO.File]::WriteAllText($p, $text, (New-Object System.Text.UTF8Encoding($false)))
}

# 1) version.json
Set-FileText 'version.json' ("{`r`n  `"version`": `"$Version`"`r`n}`r`n")

# 2) main.js / hostscript.jsx / manifest.xml
$edits = @(
  @{ File = 'main.js';          Pattern = '(REQUIRED_SCRIPT_VERSION\s*=\s*")[^"]+(")';     Replace = "`${1}$Version`${2}" },
  @{ File = 'JSX\hostscript.jsx'; Pattern = '(PSL_SCRIPT_VERSION\s*=\s*")[^"]+(")';        Replace = "`${1}$Version`${2}" },
  @{ File = 'CSXS\manifest.xml';  Pattern = '(ExtensionBundleVersion=")[^"]+(")';            Replace = "`${1}$Version`${2}" },
  @{ File = 'CSXS\manifest.xml';  Pattern = '(<Extension Id="com\.pslib\.layerlibrary\.panel" Version=")[^"]+(")'; Replace = "`${1}$Version`${2}" }
)
foreach ($e in $edits) {
  $p = Join-Path $root $e.File
  $raw = [System.IO.File]::ReadAllText($p)
  $new = [regex]::Replace($raw, $e.Pattern, $e.Replace, 'None')
  if ($new -eq $raw) { Write-Host ("  · {0} 未匹配到版本号（检查正则）" -f $e.File); continue }
  Set-FileText $e.File $new
}

# 3) README 徽章
$readmePath = Join-Path $root 'README.md'
if (Test-Path $readmePath) {
  $raw = [System.IO.File]::ReadAllText($readmePath)
  $new = [regex]::Replace($raw, '版本-v\d+(\.\d+)*', ('版本-v' + $Version))
  if ($new -ne $raw) { Set-FileText 'README.md' $new }
}

Write-Host ("已统一版本号：v" + $Version)
Write-Host '下一步：pwsh -File scripts\check-version.ps1 校验'
