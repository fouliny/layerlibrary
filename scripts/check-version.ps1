# 版本一致性校验：version.json 是唯一来源，代码里三处必须是它
# 用法：pwsh -NoProfile -File scripts\check-version.ps1
# 失败退出码 1（build-release.bat 会据此中止打包）

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$expected = (Get-Content -Raw (Join-Path $root 'version.json') | ConvertFrom-Json).version
if (-not $expected) { Write-Host 'version.json 里没有 version 字段'; exit 1 }

$targets = @(
  @{ File = 'main.js';                           Pattern = 'REQUIRED_SCRIPT_VERSION\s*=\s*"([^"]+)"' },
  @{ File = 'JSX\hostscript.jsx';                Pattern = 'PSL_SCRIPT_VERSION\s*=\s*"([^"]+)"' },
  @{ File = 'CSXS\manifest.xml';                 Pattern = 'ExtensionBundleVersion="([^"]+)"' },
  @{ File = 'CSXS\manifest.xml';                 Pattern = '<Extension Id="com\.pslib\.layerlibrary\.panel" Version="([^"]+)"' }
)

$bad = @()
foreach ($t in $targets) {
  $path = Join-Path $root $t.File
  $m = Select-String -LiteralPath $path -Pattern $t.Pattern | Select-Object -First 1
  $got = if ($m) { $m.Matches[0].Groups[1].Value } else { '' }
  if ($got -ne $expected) { $bad += ('{0} → 期望 {1}，实际 {2}' -f $t.File, $expected, ($(if ($got) { $got } else { '未找到' }))) }
}

if ($bad.Count) {
  Write-Host '版本号不一致：'
  $bad | ForEach-Object { Write-Host ('  · ' + $_) }
  Write-Host '先运行 scripts\bump-version.ps1 统一版本号，再打包。'
  exit 1
}
Write-Host ('版本号一致：v' + $expected)
