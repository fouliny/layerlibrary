# MuMu助手 一键发布：创建 GitHub Release + 上传安装包
# 用法（在项目根目录）：pwsh -File publish-release.ps1
#   版本号来源：JSX/hostscript.jsx 的 PSL_SCRIPT_VERSION（发版前只改这一处）
#   Release 说明来源：README.md「📜 更新历史」中与该版本匹配的条目（不再硬编码文案）
#   前置：先跑 build-release.bat 生成 releases\MuMuHelper-v<版本>.zip

$ErrorActionPreference = 'Stop'
$repo = "fouliny/layerlibrary"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $root

# --- 1. 定位 git（不再写死安装路径）---
$gitCmd = Get-Command git -ErrorAction SilentlyContinue
if ($gitCmd) { $git = $gitCmd.Source }
elseif (Test-Path "C:\Program Files\Git\cmd\git.exe") { $git = "C:\Program Files\Git\cmd\git.exe" }
else { throw "未找到 git，请先安装 Git for Windows。" }

# --- 2. 从 credential store 取 token ---
$cred = "url=https://github.com`n`n" | & $git credential fill
$pw = $cred | Where-Object { $_ -like "password=*" } | Select-Object -First 1
if (-not $pw) { throw "无法从 git credential store 取到 GitHub token（先执行一次 git push 让它记住凭据）。" }
$token = $pw.Substring(9)
$headers = @{ Authorization = "token $token"; "User-Agent" = "PS" }

# --- 3. 读版本号 ---
$ver = (Select-String -Path "JSX\hostscript.jsx" -Pattern "PSL_SCRIPT_VERSION[^0-9]*(\d+(?:\.\d+)*)" | Select-Object -First 1).Matches[0].Groups[1].Value
if (-not $ver) { throw "JSX\hostscript.jsx 中未找到 PSL_SCRIPT_VERSION" }
$zip = "releases\MuMuHelper-v$ver.zip"
$tag = "v$ver"
if (-not (Test-Path $zip)) { throw "缺少安装包 $zip，请先运行 build-release.bat" }
Write-Output "版本: $ver  安装包: $zip"

# --- 4. 从 README 更新历史生成 Release 说明 ---
$readme = Get-Content -LiteralPath "README.md" -Raw -Encoding UTF8
$sec = [regex]::Match($readme, '(?s)##\s*📜\s*更新历史(.*?)(?=\n---|\n##\s)')
if (-not $sec.Success) { throw "README.md 中未找到「📜 更新历史」段落" }
$histLines = ($sec.Groups[1].Value -split "`r?`n") | Where-Object { $_ -match '^\s*-\s' }

function Clean-Line($line) {
    $t = $line -replace '^\s*-\s*', ''
    $t = $t -replace '[🆕✨⭐]', ''
    $t = $t -replace '\*\*', ''
    return $t.Trim()
}

$hitPat  = 'v' + [regex]::Escape($ver) + '\*\*'
$current = $histLines | Where-Object { $_ -match $hitPat }
$prev    = $histLines | Where-Object { $_ -notmatch $hitPat } | Select-Object -First 5

$newPart  = ($current | ForEach-Object { '- ' + (Clean-Line $_) }) -join "`n"
$prevPart = ($prev    | ForEach-Object { '- ' + (Clean-Line $_) }) -join "`n"
if (-not $newPart)  { $newPart  = "- 见 README 更新历史" }
if (-not $prevPart) { $prevPart = "- 见 README 更新历史" }

$deploy = @"
### 📦 部署
- Windows：下载 zip 解压，双击【一键部署MuMu助手.bat】，重启 Photoshop 即可
- Mac：下载 zip 解压，双击【一键部署MuMu助手.command】（无权限时终端执行 bash 一键部署MuMu助手.command），重启 Photoshop 即可
"@

$notes = @"
## MuMu助手 v$ver

### ✨ 本次更新
$newPart

### ✨ 此前版本亮点
$prevPart

$deploy
"@

# --- 5. 建 Release（已存在则复用）---
$rel = $null
try {
    $rel = Invoke-RestMethod -Uri "https://api.github.com/repos/$repo/releases/tags/$tag" -Headers $headers -TimeoutSec 20
    Write-Output "Release $tag 已存在，复用: $($rel.html_url)"
} catch {
    $bodyObj = @{ tag_name = $tag; name = "MuMu助手 v$ver"; body = $notes; draft = $false; prerelease = $false } | ConvertTo-Json -Depth 5
    $rel = Invoke-RestMethod -Method Post -Uri "https://api.github.com/repos/$repo/releases" -Headers $headers -ContentType "application/json; charset=utf-8" -Body ([System.Text.Encoding]::UTF8.GetBytes($bodyObj)) -TimeoutSec 30
    Write-Output "Release 已创建: $($rel.html_url)"
}

# --- 6. 同名附件先删后传，避免 422 ---
$dup = $rel.assets | Where-Object { $_.name -eq "MuMuHelper-v$ver.zip" }
foreach ($a in $dup) {
    Invoke-RestMethod -Method Delete -Uri ("https://api.github.com/repos/$repo/releases/assets/" + $a.id) -Headers $headers -TimeoutSec 20
    Write-Output "已移除同名旧附件: $($a.name)"
}

$uploadUrl = $rel.upload_url.Split("{")[0]
$assetHeaders = @{ Authorization = "token $token"; "User-Agent" = "PS"; "Content-Type" = "application/zip" }
$asset = Invoke-RestMethod -Method Post -Uri ($uploadUrl + "?name=MuMuHelper-v$ver.zip") -Headers $assetHeaders -InFile $zip -TimeoutSec 120
Write-Output ("附件已上传: " + $asset.name + " (" + $asset.size + " bytes)")

# --- 7. 校验 ---
$check = Invoke-RestMethod -Uri "https://api.github.com/repos/$repo/releases/tags/$tag" -Headers $headers -TimeoutSec 20
Write-Output ("校验通过，当前附件: " + (($check.assets | ForEach-Object { $_.name }) -join ", "))