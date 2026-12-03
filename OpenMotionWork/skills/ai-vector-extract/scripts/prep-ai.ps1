<#
.SYNOPSIS
  一条命令：给 Illustrator 文件，产出完整的动效素材包与规格。

.DESCRIPTION
  依次执行：
    1) dump-ai-text.ps1      —— COM 驱动 AI 导出文字真值（字体实例/字号/字距/位置）
    2) prep_ai.py            —— 解析 .ai 的 PDF 段：几何、位图（含 smask 合成）、矢量、字体子集化
    3) 合并 -> pages.spec.json + report.md

  产出目录（task 目录）：
    01-ref/            原始 .ai 副本
    02-assets/images/  位图
    02-assets/svg/     每页矢量
    02-assets/fonts-web/ 子集化字体
    03-work/spec/      geometry 结果、text-dump.tsv、pages.spec.json、report.md

.PARAMETER AiPath
  .ai 文件路径。

.PARAMETER TaskDir
  任务目录。不存在则创建。

.PARAMETER FontsDir
  原始完整字体所在目录（用于子集化）。省略则跳过字体产出。

.PARAMETER Width / Height
  目标像素画布，默认 1080×1440。

.EXAMPLE
  .\prep-ai.ps1 "F:\proj\poster.ai" ".\tasks\20261126-1400-my-poster" -FontsDir "F:\proj\Fonts"
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true, Position = 0)][string]$AiPath,
    [Parameter(Mandatory = $true, Position = 1)][string]$TaskDir,
    [string]$FontsDir,
    [int]$Width = 1080,
    [int]$Height = 1440
)

$ErrorActionPreference = 'Stop'
$here = $PSScriptRoot
$dump = Join-Path $here 'dump-ai-text.ps1'                      # skill 内：同目录
if (-not (Test-Path -LiteralPath $dump)) {
    $dump = Join-Path (Split-Path $here -Parent) 'ai-text-dump\dump-ai-text.ps1'   # 工作区内：兄弟目录
}
$prep = Join-Path $here 'prep_ai.py'

if (-not (Test-Path -LiteralPath $AiPath)) { throw "找不到 .ai: $AiPath" }
if (-not (Test-Path -LiteralPath $dump)) { throw "找不到 dump-ai-text.ps1: $dump" }
if (-not (Test-Path -LiteralPath $prep)) { throw "找不到 prep_ai.py: $prep" }
if ($FontsDir -and -not (Test-Path -LiteralPath $FontsDir)) { throw "找不到字体目录: $FontsDir" }

$AiPath = (Resolve-Path -LiteralPath $AiPath).Path
if (-not (Test-Path -LiteralPath $TaskDir)) { New-Item -ItemType Directory -Path $TaskDir -Force | Out-Null }
$TaskDir = (Resolve-Path -LiteralPath $TaskDir).Path
$spec = Join-Path $TaskDir '03-work\spec'
New-Item -ItemType Directory -Path $spec -Force | Out-Null

Write-Host "=== 1/3  从 Illustrator 导出文字真值 ==="
$tsv = & $dump -AiPath $AiPath -OutDir $spec
if (-not (Test-Path -LiteralPath $tsv)) { throw "文字真值导出失败（未见 text-dump.tsv）" }

Write-Host "`n=== 2/3  解析 .ai 几何 / 位图 / 矢量 / 字体 ==="
$pyArgs = @($prep, '--ai', $AiPath, '--task', $TaskDir, '--dump', $tsv,
            '--width', $Width, '--height', $Height)
if ($FontsDir) { $pyArgs += @('--fonts', (Resolve-Path -LiteralPath $FontsDir).Path) }
$pyOut = & python @pyArgs 2>&1
$pyOut | ForEach-Object { Write-Host $_ }
if ($pyOut -notcontains 'PREP_OK') { throw "prep_ai.py 未正常结束（未见到 PREP_OK）" }

Write-Host "`n=== 3/3  校验产出 ==="
$checks = @(
    @{ p = (Join-Path $TaskDir '01-ref');            n = '参考 .ai' },
    @{ p = (Join-Path $TaskDir '02-assets\images');  n = '位图' },
    @{ p = (Join-Path $TaskDir '02-assets\svg');     n = '矢量' },
    @{ p = (Join-Path $TaskDir '03-work\spec\pages.spec.json'); n = '规格 JSON' },
    @{ p = (Join-Path $TaskDir '03-work\spec\report.md');       n = '报告' }
)
$fail = 0
foreach ($c in $checks) {
    if (Test-Path -LiteralPath $c.p) {
        $cnt = if ((Get-Item -LiteralPath $c.p).PSIsContainer) { (Get-ChildItem -LiteralPath $c.p -File).Count } else { 1 }
        Write-Host ("  [OK] {0,-10} {1} 项  {2}" -f $c.n, $cnt, $c.p)
    } else { Write-Warning ("  [MISS] {0}  {1}" -f $c.n, $c.p); $fail++ }
}
if ($fail) { throw "$fail 项产出缺失" }

$specJson = Get-Content (Join-Path $spec 'pages.spec.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$lowCount = 0; $total = 0
foreach ($pg in $specJson.pages) { foreach ($b in $pg.blocks) { $total++; if ($b.confidence -eq 'low') { $lowCount++ } } }

Write-Host ""
Write-Host ("[prep-ai] 完成：{0} 页 / {1} 个文字块 / {2} 个低置信" -f $specJson.pages.Count, $total, $lowCount)
if ($lowCount -gt 0) {
    Write-Warning "有 $lowCount 块文字未匹配到字体，先看 report.md 再生成场景"
}
Write-Host ("报告: {0}" -f (Join-Path $spec 'report.md'))
Write-Output $TaskDir
