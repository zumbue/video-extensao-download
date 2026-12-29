param(
    [string]$Root = ""
)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

if ([string]::IsNullOrWhiteSpace($Root)) {
    $Root = Split-Path -Parent $PSScriptRoot
} else {
    $Root = $Root.Trim().Trim('"')
}
$Root = (Resolve-Path -LiteralPath $Root).Path

$HostName = "com.videoextensao.download"
# ExtensionId is the Chrome id derived from the key in extension/manifest.json.
$ExtensionId = "cgollnjfijlggoeoihnkddekmkambgel"
$FirefoxId = "video-extensao-download@local"
$Port = 8734
if ($env:MDE_PORT) { $Port = [int]$env:MDE_PORT }

try {
    Get-ChildItem -LiteralPath $Root -Recurse -File -ErrorAction SilentlyContinue |
        Unblock-File -ErrorAction SilentlyContinue
} catch {
}

function Update-SessionPath {
    $parts = New-Object System.Collections.Generic.List[string]
    foreach ($scope in @("Machine", "User")) {
        $raw = [Environment]::GetEnvironmentVariable("Path", $scope)
        if ($raw) {
            foreach ($entry in ($raw -split ";")) {
                if (-not [string]::IsNullOrWhiteSpace($entry)) {
                    $parts.Add($entry.Trim())
                }
            }
        }
    }
    foreach ($current in ($env:Path -split ";")) {
        if (-not [string]::IsNullOrWhiteSpace($current)) {
            $parts.Add($current.Trim())
        }
    }
    $extraDirs = @(
        (Join-Path $env:LOCALAPPDATA "Microsoft\WinGet\Links"),
        (Join-Path $env:ProgramFiles "nodejs")
    )
    if (${env:ProgramFiles(x86)}) {
        $extraDirs += (Join-Path ${env:ProgramFiles(x86)} "nodejs")
    }
    $wingetPkgs = Join-Path $env:LOCALAPPDATA "Microsoft\WinGet\Packages"
    if (Test-Path -LiteralPath $wingetPkgs) {
        try {
            foreach ($exeName in @("ffmpeg.exe", "node.exe", "deno.exe")) {
                $foundBins = Get-ChildItem -LiteralPath $wingetPkgs -Recurse -File -Filter $exeName -ErrorAction SilentlyContinue
                foreach ($bin in $foundBins) {
                    $extraDirs += $bin.DirectoryName
                }
            }
        } catch {
        }
    }
    foreach ($candidate in $extraDirs) {
        if ($candidate -and (Test-Path -LiteralPath $candidate)) {
            $parts.Add($candidate)
        }
    }
    $seen = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
    $unique = New-Object System.Collections.Generic.List[string]
    foreach ($item in $parts) {
        if ($seen.Add($item)) {
            $unique.Add($item)
        }
    }
    $env:Path = ($unique -join ";")
}

function Invoke-Checked([string]$Exe, [string[]]$Arguments) {
    $prev = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        & $Exe @Arguments
        return $LASTEXITCODE
    } catch {
        return 1
    } finally {
        $ErrorActionPreference = $prev
    }
}

function Test-PythonCandidate([string]$Exe, [string[]]$PrefixArgs) {
    $prev = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        $checkArgs = @()
        if ($PrefixArgs) { $checkArgs += $PrefixArgs }
        $checkArgs += @("-c", "import sys, venv; raise SystemExit(0 if sys.version_info >= (3, 10) else 1)")
        $null = & $Exe @checkArgs 2>$null
        return ($LASTEXITCODE -eq 0)
    } catch {
        return $false
    } finally {
        $ErrorActionPreference = $prev
    }
}

function Find-Python {
    $pyCmd = Get-Command py -ErrorAction SilentlyContinue
    if ($pyCmd -and (Test-PythonCandidate $pyCmd.Source @("-3"))) {
        return @{ Exe = $pyCmd.Source; Args = @("-3") }
    }
    $pythonCmd = Get-Command python -ErrorAction SilentlyContinue
    if ($pythonCmd -and ($pythonCmd.Source -notmatch "\\Microsoft\\WindowsApps\\")) {
        if (Test-PythonCandidate $pythonCmd.Source @()) {
            return @{ Exe = $pythonCmd.Source; Args = @() }
        }
    }
    $roots = @(
        (Join-Path $env:LOCALAPPDATA "Programs\Python"),
        $env:ProgramFiles
    )
    foreach ($base in $roots) {
        if ($base -and (Test-Path -LiteralPath $base)) {
            $dirs = Get-ChildItem -LiteralPath $base -Directory -Filter "Python3*" -ErrorAction SilentlyContinue |
                Sort-Object Name -Descending
            foreach ($dirItem in $dirs) {
                $candidate = Join-Path $dirItem.FullName "python.exe"
                if ((Test-Path -LiteralPath $candidate) -and (Test-PythonCandidate $candidate @())) {
                    return @{ Exe = $candidate; Args = @() }
                }
            }
        }
    }
    if ($pythonCmd -and (Test-PythonCandidate $pythonCmd.Source @())) {
        return @{ Exe = $pythonCmd.Source; Args = @() }
    }
    return $null
}

function Test-JsRuntime {
    foreach ($name in @("node", "deno", "bun")) {
        $cmd = Get-Command $name -ErrorAction SilentlyContinue
        if ($cmd) { return $true }
    }
    return $false
}

function Install-WingetPackage([string]$PackageId, [string]$Label) {
    $winget = Get-Command winget -ErrorAction SilentlyContinue
    if (-not $winget) { return $false }
    Write-Host "Instalando $Label pelo winget (pode levar alguns instantes)..."
    $code = Invoke-Checked $winget.Source @(
        "install",
        "--id", $PackageId,
        "-e",
        "--accept-package-agreements",
        "--accept-source-agreements",
        "--disable-interactivity"
    )
    Update-SessionPath
    return ($code -eq 0)
}

Write-Host "[1/4] Verificando programas necessarios..."
Update-SessionPath

$pySpec = Find-Python
$hasFfmpeg = [bool](Get-Command ffmpeg -ErrorAction SilentlyContinue)
$hasJs = Test-JsRuntime

if (-not $pySpec -or -not $hasFfmpeg -or -not $hasJs) {
    $wingetCmd = Get-Command winget -ErrorAction SilentlyContinue
    if ($wingetCmd) {
        if (-not $pySpec) {
            $null = Install-WingetPackage "Python.Python.3.12" "Python 3.12"
            $pySpec = Find-Python
        }
        if (-not $hasFfmpeg) {
            $null = Install-WingetPackage "Gyan.FFmpeg" "FFmpeg"
            $hasFfmpeg = [bool](Get-Command ffmpeg -ErrorAction SilentlyContinue)
        }
        if (-not $hasJs) {
            $null = Install-WingetPackage "OpenJS.NodeJS.LTS" "Node.js"
            $hasJs = Test-JsRuntime
        }
    }
}

if (-not $pySpec) {
    Write-Host ""
    Write-Host "ERRO: O Python 3.10 (ou mais novo) nao foi encontrado."
    Write-Host "Baixe e instale o Python em https://www.python.org/downloads/"
    Write-Host "Na primeira tela do instalador do Python, marque 'Add python.exe to PATH'."
    Write-Host "Depois abra o Instalar de novo."
    exit 1
}

if (-not $hasFfmpeg) {
    Write-Host ""
    Write-Host "ERRO: O FFmpeg nao foi encontrado."
    Write-Host "Abra o Terminal do Windows e rode: winget install Gyan.FFmpeg"
    Write-Host "Depois abra o Instalar de novo."
    exit 1
}

if (-not $hasJs) {
    Write-Host "AVISO: Node.js nao encontrado. Alguns videos do YouTube podem exigir Node.js (https://nodejs.org/)."
}

Write-Host "[2/4] Preparando ambiente Python (.venv)..."
$venvDir = Join-Path $Root ".venv"
$venvPy = Join-Path $venvDir "Scripts\python.exe"
if (-not (Test-Path -LiteralPath $venvPy) -or -not (Test-PythonCandidate $venvPy @())) {
    if (Test-Path -LiteralPath $venvDir) {
        Remove-Item -LiteralPath $venvDir -Recurse -Force -ErrorAction SilentlyContinue
    }
    $venvArgs = @()
    if ($pySpec.Args) { $venvArgs += $pySpec.Args }
    $venvArgs += @("-m", "venv", $venvDir)
    $venvCode = Invoke-Checked $pySpec.Exe $venvArgs
    if ($venvCode -ne 0 -or -not (Test-Path -LiteralPath $venvPy)) {
        Write-Host ""
        Write-Host "ERRO: Nao foi possivel criar o ambiente Python em .venv."
        exit 1
    }
}

Write-Host "[3/4] Instalando ou atualizando o yt-dlp..."
$reqFile = Join-Path $Root "host\requirements.txt"
$pipCode = Invoke-Checked $venvPy @("-m", "pip", "install", "--upgrade", "--disable-pip-version-check", "-r", $reqFile)
if ($pipCode -ne 0) {
    $ytCheck = Invoke-Checked $venvPy @("-c", "import yt_dlp")
    if ($ytCheck -ne 0) {
        Write-Host ""
        Write-Host "ERRO: Nao consegui instalar o yt-dlp. Confira a conexao com a internet e abra o Instalar de novo."
        exit 1
    }
    Write-Host "yt-dlp ja estava instalado; seguindo sem atualizar."
}

$startup = [Environment]::GetFolderPath("Startup")
if ($startup) {
    $oldShortcut = Join-Path $startup "Video Extensao Download.lnk"
    if (Test-Path -LiteralPath $oldShortcut) {
        Remove-Item -LiteralPath $oldShortcut -Force -ErrorAction SilentlyContinue
    }
}

function Stop-DownloadHost {
    try {
        $escaped = [Regex]::Escape($Root)
        Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
            $_.Name -match '^pythonw?\.exe$' -and $_.CommandLine -and $_.CommandLine -match $escaped -and $_.CommandLine -match '-m host'
        } | ForEach-Object {
            Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
        }
    } catch {
    }
}

Write-Host "[4/4] Registrando o servico no navegador..."
Stop-DownloadHost
Start-Sleep -Milliseconds 400

$dir = Join-Path $env:LOCALAPPDATA "video-extensao-download"
New-Item -ItemType Directory -Force -Path $dir | Out-Null
$cmd = Join-Path $Root "scripts\ved-host.cmd"
$cmdJson = $cmd.Replace("\", "\\").Replace('"', '\"')
$utf8 = New-Object System.Text.UTF8Encoding $false

$chromeManifest = Join-Path $dir "chrome.json"
$firefoxManifest = Join-Path $dir "firefox.json"
[System.IO.File]::WriteAllText($chromeManifest, @"
{
  "name": "$HostName",
  "description": "Video Extensao Download",
  "path": "$cmdJson",
  "type": "stdio",
  "allowed_origins": ["chrome-extension://${ExtensionId}/"]
}
"@, $utf8)
[System.IO.File]::WriteAllText($firefoxManifest, @"
{
  "name": "$HostName",
  "description": "Video Extensao Download",
  "path": "$cmdJson",
  "type": "stdio",
  "allowed_extensions": ["$FirefoxId"]
}
"@, $utf8)

function Register-Host([string]$Key, [string]$Manifest) {
    New-Item -Path $Key -Force | Out-Null
    Set-Item -LiteralPath $Key -Value $Manifest
}

foreach ($key in @(
    "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$HostName",
    "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\$HostName",
    "HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\$HostName",
    "HKCU:\Software\Chromium\NativeMessagingHosts\$HostName"
)) {
    Register-Host $key $chromeManifest
}
Register-Host "HKCU:\Software\Mozilla\NativeMessagingHosts\$HostName" $firefoxManifest

function Test-Health {
    try {
        $request = [System.Net.HttpWebRequest][System.Net.WebRequest]::Create("http://127.0.0.1:${Port}/health")
        $request.Proxy = $null
        $request.Timeout = 2000
        $request.ReadWriteTimeout = 2000
        $response = [System.Net.HttpWebResponse]$request.GetResponse()
        try {
            return ([int]$response.StatusCode -eq 200)
        } finally {
            $response.Close()
        }
    } catch {
        return $false
    }
}

$outLog = Join-Path $dir "install-out.log"
$errLog = Join-Path $dir "install-err.log"
Remove-Item -LiteralPath $outLog, $errLog -Force -ErrorAction SilentlyContinue

$previousIdle = $env:MDE_IDLE_EXIT
$previousUtf8 = $env:PYTHONUTF8
$previousUnbuf = $env:PYTHONUNBUFFERED
$env:MDE_IDLE_EXIT = "1"
$env:PYTHONUTF8 = "1"
$env:PYTHONUNBUFFERED = "1"

$proc = Start-Process -FilePath $venvPy -ArgumentList "-m", "host" -WorkingDirectory $Root -WindowStyle Hidden -RedirectStandardOutput $outLog -RedirectStandardError $errLog -PassThru
$ready = $false
foreach ($unused in 1..60) {
    Start-Sleep -Milliseconds 500
    if (Test-Health) {
        $ready = $true
        break
    }
    if ($proc.HasExited) {
        break
    }
}
if ($proc -and -not $proc.HasExited) {
    Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
}
Stop-DownloadHost

if ($null -eq $previousIdle) { Remove-Item Env:MDE_IDLE_EXIT -ErrorAction SilentlyContinue } else { $env:MDE_IDLE_EXIT = $previousIdle }
if ($null -eq $previousUtf8) { Remove-Item Env:PYTHONUTF8 -ErrorAction SilentlyContinue } else { $env:PYTHONUTF8 = $previousUtf8 }
if ($null -eq $previousUnbuf) { Remove-Item Env:PYTHONUNBUFFERED -ErrorAction SilentlyContinue } else { $env:PYTHONUNBUFFERED = $previousUnbuf }

if (-not $ready) {
    Write-Host ""
    Write-Host "ERRO: O servico local nao respondeu em http://127.0.0.1:${Port}/health."
    if (Test-Path -LiteralPath $errLog) {
        $details = (Get-Content -LiteralPath $errLog -Raw -ErrorAction SilentlyContinue)
        if (-not [string]::IsNullOrWhiteSpace($details)) {
            Write-Host $details.Trim()
        }
    }
    exit 1
}

Remove-Item -LiteralPath $outLog, $errLog -Force -ErrorAction SilentlyContinue

$extFolder = Join-Path $Root "extension"
Write-Host ""
Write-Host "Servico instalado e testado com sucesso!"
Write-Host "Agora carregue (ou recarregue) a extensao no navegador:"
Write-Host "  1. Abra chrome://extensions ou brave://extensions"
Write-Host "  2. Ative o Modo do desenvolvedor"
Write-Host "  3. Clique em Carregar sem compactacao e selecione: $extFolder"
exit 0
