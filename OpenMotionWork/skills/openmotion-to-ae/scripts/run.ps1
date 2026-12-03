# 用 pwsh 跑：一条命令把 OpenMotion 工程转成可编辑 AE 工程（AE 2025）
#
#   .\run.ps1 -Project "F:\...\data\projects\<projectId>" -Out "F:\...\03-work\ae-export"
#
# 只做 export + build。打开 AE、看结构、核对内容，由人来做。
# 前置：AE 2025、Node 18+、ffmpeg、git；AE 脚本权限已开。
param(
    [Parameter(Mandatory = $true)][string]$Project,
    [Parameter(Mandatory = $true)][string]$Out,
    [string]$Aep,
    [int]$Fps = 30,
    [switch]$ReuseExport
)

$ErrorActionPreference = 'Stop'
$skillRoot = Split-Path -Parent $PSScriptRoot
# 优先使用工作区自带的升级版 tasks\_reference\hf2ae（含 PIPELINE.md / audit.mjs / AE 25 适配）
$bundledHf2ae = Join-Path (Split-Path (Split-Path $skillRoot -Parent) -Parent) 'tasks\_reference\hf2ae'
$cwdHf2ae = Join-Path (Get-Location).Path 'tasks\_reference\hf2ae'
if (Test-Path (Join-Path $bundledHf2ae 'scripts\hf2ae.mjs')) {
    $vendor = $bundledHf2ae
} elseif (Test-Path (Join-Path $cwdHf2ae 'scripts\hf2ae.mjs')) {
    $vendor = $cwdHf2ae
} else {
    $vendor = Join-Path $skillRoot 'vendor\hf2ae'
}
$script = Join-Path $vendor 'scripts\hf2ae.mjs'
$patch = Join-Path $PSScriptRoot 'patch-hf2ae.py'

function Get-Node {
    $n = Get-Command node -ErrorAction SilentlyContinue
    if ($n) { return $n.Source }
    $candidates = @(
        "$env:USERPROFILE\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
    )
    foreach ($c in $candidates) { if (Test-Path $c) { return $c } }
    throw "找不到 node（需要 18+）"
}

# 1. 转换器本体：没有就克隆（只读依赖，不装全局）
if (-not (Test-Path $script)) {
    Write-Host "克隆 hyperframes-to-after-effects 到 $vendor ..."
    New-Item -ItemType Directory -Force -Path (Split-Path $vendor -Parent) | Out-Null
    git clone --depth 1 https://github.com/korbanovalex/hyperframes-to-after-effects $vendor
}

# 2. 固定支持 AE 2025：打兼容补丁（幂等）
python $patch $vendor

if (-not (Test-Path $Project)) { throw "工程目录不存在：$Project" }
New-Item -ItemType Directory -Force -Path $Out | Out-Null
if (-not $Aep) { $Aep = Join-Path $Out 'openmotion.aep' }

$node = Get-Node

# 3. 环境自检（AE 2025 / aerender / chrome / ffmpeg）
Write-Host "`n=== doctor ==="
& $node $script doctor $Project

# 4. 采样（慢，180 帧素材约 60s）。已采样可 -ReuseExport 跳过。
if (-not $ReuseExport -or -not (Test-Path (Join-Path $Out 'manifest.json'))) {
    Write-Host "`n=== export (采样) ==="
    & $node $script export $Project --out $Out --fps $Fps
} else {
    Write-Host "`n=== export 跳过（复用已有采样）==="
}

# 5. 构建 .aep：AE 里有打开的工程会直接失败，先清掉
Write-Host "`n=== build ==="
Get-Process AfterFX -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Seconds 2
& $node $script build --out $Out --aep $Aep

if (Test-Path $Aep) {
    $size = (Get-Item $Aep).Length
    Write-Host "`n完成：$Aep  ($([math]::Round($size/1KB)) KB)"
    if ($size -lt 200KB) {
        Write-Warning "产物偏小（<200KB），大概率是构建中断。查 $(Join-Path $Out 'ae_build_log.txt') 里的 FAILED / Error。"
    }
    Write-Host "在 AE 里打开后看 'scene-a' 合成（main 只是外壳）。"
} else {
    Write-Warning "没有生成 .aep，查日志：$(Join-Path $Out 'ae_build_log.txt')"
}
