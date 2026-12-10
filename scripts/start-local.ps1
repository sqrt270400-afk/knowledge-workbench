param(
    [ValidateRange(1, 65535)]
    [int]$Port = 8081,
    [string]$ListenAddress,
    [switch]$Build,          # 默认跳过构建；加 -Build 才安装依赖并构建前端
    [switch]$ForceInstall    # 强制重装前端依赖（需配合 -Build 使用）
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$python = Join-Path $root '.venv/Scripts/python.exe'
$webDir = Join-Path $root 'web'
$lockFile = Join-Path $webDir 'package-lock.json'
$stampFile = Join-Path $webDir 'node_modules/.install-stamp'
$distIndex = Join-Path $webDir 'dist/index.html'

Push-Location $root
try {
    # ---------- 后端：Python 虚拟环境与依赖 ----------
    if (-not (Test-Path -LiteralPath $python)) {
        Write-Host '未找到虚拟环境，正在创建...'
        python -m venv .venv
        if ($LASTEXITCODE) { throw '创建 Python 虚拟环境失败。' }
    }

    # 用 requirements.txt 的修改时间判断是否需要重装，避免每次 pip install
    $reqFile = Join-Path $root 'server/requirements.txt'
    $pipStamp = Join-Path $root '.venv/.pip-stamp'
    $needPip = -not (Test-Path -LiteralPath $pipStamp) -or
               ((Get-Item $reqFile).LastWriteTime -gt (Get-Item $pipStamp).LastWriteTime)
    if ($needPip) {
        Write-Host '安装后端依赖...'
        & $python -m pip install -q -r $reqFile
        if ($LASTEXITCODE) { throw '安装后端依赖失败。' }
        New-Item -ItemType File -Path $pipStamp -Force | Out-Null
    }

    # ---------- 前端：默认跳过，仅 -Build 时安装依赖并构建 ----------
    if ($Build) {
        Push-Location $webDir
        try {
            # 判断是否需要重装依赖：node_modules 不存在、锁文件比安装标记新、或强制重装
            $needInstall = $ForceInstall -or
                           -not (Test-Path -LiteralPath (Join-Path $webDir 'node_modules')) -or
                           -not (Test-Path -LiteralPath $stampFile) -or
                           ((Get-Item $lockFile).LastWriteTime -gt (Get-Item $stampFile).LastWriteTime)

            if ($needInstall) {
                Write-Host '安装前端依赖（npm ci）...'
                npm ci --no-audit --no-fund
                if ($LASTEXITCODE) { throw '安装前端依赖失败。' }
                New-Item -ItemType File -Path $stampFile -Force | Out-Null
            } else {
                Write-Host '前端依赖已是最新，跳过安装。'
            }

            Write-Host '构建前端...'
            npm run build
            if ($LASTEXITCODE) { throw '前端构建失败。' }
        } finally { Pop-Location }
    } else {
        Write-Host '默认跳过前端构建（如需构建请加 -Build）。'
    }

    if (-not (Test-Path -LiteralPath $distIndex)) {
        throw '前端产物不存在，请运行 .\start.ps1 -Build 生成后再启动。'
    }

    # ---------- 启动后端（托管前端产物） ----------
    $serveArgs = @('-m', 'server.local', '--port', $Port)
    if ($ListenAddress) { $serveArgs += @('--host', $ListenAddress) }
    Write-Host "本机访问 http://127.0.0.1:$Port 。可通过服务器 IP 或已解析的域名访问，按 Ctrl+C 停止。"
    & $python @serveArgs
    if ($LASTEXITCODE) { throw '工作台进程停止，请查看上方日志。' }
} finally {
    Pop-Location
}
