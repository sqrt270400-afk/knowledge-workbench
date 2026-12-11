param(
    [switch]$SkipWebBuild,
    [switch]$SkipZip,
    [switch]$CopyLocalData
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$python = Join-Path $root '.venv\Scripts\python.exe'
$webDir = Join-Path $root 'web'
$spec = Join-Path $root 'desktop\zhixu.spec'
$icon = Join-Path $root 'desktop\zhixu.ico'
$releaseDir = Join-Path $root 'release'
$buildWorkDir = Join-Path $root 'build\pyinstaller'
$appDir = Join-Path $releaseDir '知序'
$exePath = Join-Path $appDir '知序.exe'
$zipPath = Join-Path $releaseDir '知序-Windows-x64.zip'

Push-Location $root
try {
    if (-not (Test-Path -LiteralPath $python)) {
        throw '未找到 .venv 虚拟环境，请先运行 .\scripts\start-local.ps1 -Build 初始化环境。'
    }

    if (-not $SkipWebBuild) {
        Write-Host '[1/5] 构建前端生产包...'
        Push-Location $webDir
        try {
            npm run build
            if ($LASTEXITCODE -ne 0) { throw '前端构建失败。' }
        } finally { Pop-Location }
    } else {
        Write-Host '[1/5] 跳过前端构建（使用已有 web/dist）。'
    }

    if (-not (Test-Path -LiteralPath (Join-Path $webDir 'dist\index.html'))) {
        throw '缺少 web/dist/index.html，请勿使用 -SkipWebBuild 或先执行 npm run build。'
    }

    Write-Host '[2/5] 生成软件图标...'
    & $python -X utf8 (Join-Path $root 'desktop\make_icon.py')
    if ($LASTEXITCODE -ne 0) { throw '生成应用图标失败。' }

    Write-Host '[3/5] 使用 PyInstaller 打包桌面软件...'
    if (Test-Path -LiteralPath $appDir) {
        Remove-Item -LiteralPath $appDir -Recurse -Force
    }
    New-Item -ItemType Directory -Path $releaseDir -Force | Out-Null
    & $python -m PyInstaller --noconfirm --clean --distpath $releaseDir --workpath $buildWorkDir $spec
    if ($LASTEXITCODE -ne 0) { throw 'PyInstaller 打包失败。' }

    if (-not (Test-Path -LiteralPath $exePath)) {
        throw "未生成预期可执行文件: $exePath"
    }

    # Optional: copy existing .data into portable package if requested.
    if ($CopyLocalData -and (Test-Path -LiteralPath (Join-Path $root '.data'))) {
        Write-Host '复制当前 .data 到打包目录...'
        Copy-Item -LiteralPath (Join-Path $root '.data') -Destination (Join-Path $appDir '.data') -Recurse -Force
    }

    $readmeText = @"
知序 · 个人知识工作台（Windows 桌面版）
====================================

运行方式
--------
1. 直接双击 `知序.exe` 即可打开独立桌面窗口（无需安装 Python 或 Node.js）。
2. 如需改用系统浏览器打开，可在命令行运行：`知序.exe --browser`。

数据存储
--------
- 个人数据库、附件与登录状态默认保存在同目录下的 `.data` 文件夹中，整个目录可随身拷贝迁移。
- 如果将软件放入只读目录（例如 Program Files），数据会自动存入 `%LOCALAPPDATA%\Zhixu\data`。
- 如需迁移已有知识库，把原项目的 `.data` 文件夹直接复制到 `知序.exe` 同级目录即可。
- 运行日志位于 `.data\desktop.log`。
"@
    Set-Content -LiteralPath (Join-Path $appDir '使用说明.txt') -Value $readmeText -Encoding UTF8

    Write-Host '[4/5] 启动打包产物执行自动化自检（--smoke-test）...'
    $tempData = Join-Path ([System.IO.Path]::GetTempPath()) ("zhixu-smoke-" + [System.Guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $tempData -Force | Out-Null
    $prevDataDir = $env:KNOWLEDGE_DATA_DIR
    try {
        $env:KNOWLEDGE_DATA_DIR = $tempData
        $proc = Start-Process -FilePath $exePath -ArgumentList '--smoke-test' -Wait -PassThru -NoNewWindow
        if ($proc.ExitCode -ne 0) {
            $logFile = Join-Path $tempData 'desktop.log'
            if (Test-Path -LiteralPath $logFile) {
                Get-Content -LiteralPath $logFile -Tail 40
            }
            throw "打包产物自检失败，退出码: $($proc.ExitCode)"
        }
    } finally {
        if ($null -eq $prevDataDir) {
            Remove-Item Env:KNOWLEDGE_DATA_DIR -ErrorAction SilentlyContinue
        } else {
            $env:KNOWLEDGE_DATA_DIR = $prevDataDir
        }
        Remove-Item -LiteralPath $tempData -Recurse -Force -ErrorAction SilentlyContinue
    }
    Write-Host '自检通过：内置 API、SQLite 迁移、后台任务与前端页面全部正常就绪！'

    if (-not $SkipZip) {
        Write-Host '[5/5] 生成便携压缩包...'
        if (Test-Path -LiteralPath $zipPath) { Remove-Item -LiteralPath $zipPath -Force }
        Compress-Archive -Path $appDir -DestinationPath $zipPath -CompressionLevel Optimal
        $zipSizeMb = [math]::Round((Get-Item -LiteralPath $zipPath).Length / 1MB, 1)
        Write-Host "打包完成！"
        Write-Host "  软件目录: $appDir"
        Write-Host "  可执行程序: $exePath"
        Write-Host "  便携分发包: $zipPath ($zipSizeMb MB)"
    } else {
        Write-Host "打包完成！可执行程序: $exePath"
    }
} finally {
    Pop-Location
}
