<#
.SYNOPSIS
  无人值守导出 Illustrator 文字真值（字体实例 / 字号 / 字距 / 位置）为 TSV。

.DESCRIPTION
  通过 COM 连接（必要时启动）Illustrator，定位或打开指定 .ai，执行注入路径后的
  export-ai-text.jsx，写出 text-dump.tsv。全程不需要人工在 AI 里点菜单。

  为什么必须经过 AI：纯 Python 读 .ai 的 PDF 段能拿到字体实例清单
  （PostScript 段的 %%DocumentFonts）和每块文字的几何，但拿不到
  「哪块文字对应哪个可变字体实例」——PDF 的 /BaseFont 只写基础名、
  实例名被丢弃，这层映射只存在于 AI 的内存对象里。

.PARAMETER AiPath
  .ai 文件绝对路径。

.PARAMETER OutDir
  输出目录，默认 .ai 同目录。

.PARAMETER KeepOpen
  处理完不关闭该文档（默认：只在本次新打开时关闭）。

.PARAMETER TimeoutSec
  等待出文件的秒数，默认 60。

.EXAMPLE
  .\dump-ai-text.ps1 "F:\proj\poster.ai"

.EXAMPLE
  .\dump-ai-text.ps1 "F:\proj\poster.ai" -OutDir "F:\work\spec"
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true, Position = 0)][string]$AiPath,
    [string]$OutDir,
    [switch]$KeepOpen,
    [int]$TimeoutSec = 60
)

$ErrorActionPreference = 'Stop'

if (-not (Test-Path -LiteralPath $AiPath)) { throw "找不到文件: $AiPath" }
$AiPath = (Resolve-Path -LiteralPath $AiPath).Path

$jsx = Join-Path $PSScriptRoot 'export-ai-text.jsx'
if (-not (Test-Path -LiteralPath $jsx)) { throw "找不到 JSX: $jsx" }

if (-not $OutDir) { $OutDir = Split-Path -Parent $AiPath }
if (-not (Test-Path -LiteralPath $OutDir)) { New-Item -ItemType Directory -Path $OutDir -Force | Out-Null }
$OutDir = (Resolve-Path -LiteralPath $OutDir).Path
$outFile = Join-Path $OutDir 'text-dump.tsv'
if (Test-Path -LiteralPath $outFile) { Remove-Item -LiteralPath $outFile -Force }

# --- 连接或启动 Illustrator ---
$app = $null
try { $app = [Runtime.InteropServices.Marshal]::GetActiveObject('Illustrator.Application') } catch { }
if (-not $app) {
    Write-Verbose 'Illustrator 未运行，正在启动…'
    $app = New-Object -ComObject Illustrator.Application
    for ($i = 0; $i -lt 120 -and $app.Documents.Count -eq 0; $i++) { Start-Sleep -Milliseconds 500 }
}
Write-Verbose ("Illustrator {0} 已连接，已开文档 {1} 个" -f $app.Version, $app.Documents.Count)

$wasOpen = $false
for ($i = 1; $i -le $app.Documents.Count; $i++) {
    try { if ($app.Documents.Item($i).FullName -eq $AiPath) { $wasOpen = $true; break } } catch { }
}

# --- 把路径注入 JSX（转义反斜杠与双引号），再执行 ---
function ConvertTo-JsLiteral([string]$s) { return ($s -replace '\\', '\\\\' -replace '"', '\"') }
$tpl = Get-Content -LiteralPath $jsx -Raw -Encoding UTF8
$src = $tpl.Replace('@@DOC@@', (ConvertTo-JsLiteral $AiPath)).Replace('@@OUT@@', (ConvertTo-JsLiteral $outFile))
$result = $app.DoJavaScript($src)
Write-Verbose "JSX 返回: $result"

# --- 等文件落盘 ---
for ($i = 0; $i -lt $TimeoutSec * 2; $i++) {
    if (Test-Path -LiteralPath $outFile) { break }
    Start-Sleep -Milliseconds 500
}
if (-not (Test-Path -LiteralPath $outFile)) {
    throw "JSX 已执行但没产出 $outFile（返回: $result）"
}

# --- 收尾 ---
if (-not $wasOpen -and -not $KeepOpen) {
    try {
        for ($i = 1; $i -le $app.Documents.Count; $i++) {
            $d = $app.Documents.Item($i)
            if ($d.FullName -eq $AiPath) { $d.Close(2); break }
        }
    } catch { Write-Warning "关闭文档失败: $_" }
}

$rows = (Get-Content -LiteralPath $outFile -Encoding UTF8 |
         Where-Object { $_ -and -not $_.StartsWith('#') -and -not $_.StartsWith('artboard') }).Count
Write-Host ("[ai-text-dump] {0} 个文本框 -> {1}" -f $rows, $outFile)
Write-Output $outFile
