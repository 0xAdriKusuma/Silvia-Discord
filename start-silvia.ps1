param(
    [switch]$UseSystemCa
)

$ErrorActionPreference = 'Stop'

$RootDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$TtsPython = Join-Path $RootDir 'tts-server\.venv\Scripts\python.exe'
$TtsScript = Join-Path $RootDir 'tts-server\app.py'
$RefWav = Join-Path $RootDir 'tts-server\voices\ref.wav'
$BotDir = Join-Path $RootDir 'bot'
$BotEnv = Join-Path $BotDir '.env'
$HealthUrl = 'http://127.0.0.1:8000/health'
$TtsWaitTimeoutSec = 180

function Get-TtsHealth {
    try {
        return Invoke-RestMethod -Uri $HealthUrl -TimeoutSec 2 -ErrorAction Stop
    } catch {
        return $null
    }
}

Write-Host '=== Silvia Voice Bot Launcher ===' -ForegroundColor Cyan

# Basic prerequisite checks
$missing = @()
if (-not (Test-Path $TtsPython)) { $missing += "Python venv tidak ditemukan: $TtsPython" }
if (-not (Test-Path $TtsScript)) { $missing += "Script TTS tidak ditemukan: $TtsScript" }
if (-not (Test-Path $RefWav)) { $missing += "File ref.wav tidak ditemukan: $RefWav" }
if (-not (Test-Path $BotEnv)) { $missing += "File bot\.env tidak ditemukan: $BotEnv" }
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { $missing += 'Node.js tidak ditemukan di PATH.' }

if ($missing.Count -gt 0) {
    Write-Host ''
    Write-Host 'Prasyarat belum lengkap:' -ForegroundColor Red
    foreach ($item in $missing) {
        Write-Host "  - $item" -ForegroundColor Red
    }
    exit 1
}

$ttsProcess = $null
$startedTts = $false

$health = Get-TtsHealth
if ($null -ne $health -and $health.model_loaded -eq $true) {
    Write-Host '[1/2] Server TTS sudah aktif dan siap.' -ForegroundColor Green
} else {
    Write-Host '[1/2] Menyalakan Server TTS di jendela terpisah...' -ForegroundColor Yellow
    $ttsProcess = Start-Process -FilePath $TtsPython -ArgumentList @($TtsScript) -WorkingDirectory (Join-Path $RootDir 'tts-server') -PassThru
    $startedTts = $true

    $deadline = (Get-Date).AddSeconds($TtsWaitTimeoutSec)
    $ready = $false
    while ((Get-Date) -lt $deadline) {
        if ($ttsProcess.HasExited) {
            Write-Host ''
            Write-Host "Server TTS berhenti lebih awal (exit code: $($ttsProcess.ExitCode)). Cek jendela TTS untuk detail error." -ForegroundColor Red
            exit 1
        }

        $health = Get-TtsHealth
        if ($null -ne $health) {
            if ($health.startup_error) {
                Write-Host ''
                Write-Host "Server TTS gagal startup: $($health.startup_error)" -ForegroundColor Red
                exit 1
            }
            if ($health.model_loaded -eq $true) {
                $ready = $true
                break
            }
        }

        Write-Host '.' -NoNewline
        Start-Sleep -Seconds 2
    }

    Write-Host ''
    if (-not $ready) {
        Write-Host "Timeout menunggu Server TTS siap setelah $TtsWaitTimeoutSec detik." -ForegroundColor Red
        if ($startedTts -and $null -ne $ttsProcess -and -not $ttsProcess.HasExited) {
            Stop-Process -Id $ttsProcess.Id -Force -ErrorAction SilentlyContinue
        }
        exit 1
    }

    Write-Host '[1/2] Server TTS siap!' -ForegroundColor Green
}

$Host.UI.RawUI.WindowTitle = 'Silvia Discord Bot'
Write-Host '[2/2] Menyalakan Bot Discord (tekan Ctrl+C untuk mematikan bot & server TTS)...' -ForegroundColor Cyan
Write-Host ''

$nodeArgs = @()
if ($UseSystemCa) {
    $nodeArgs += '--use-system-ca'
}
$nodeArgs += 'src/index.js'

try {
    Push-Location $BotDir
    & node @nodeArgs
} finally {
    Pop-Location
    if ($startedTts -and $null -ne $ttsProcess -and -not $ttsProcess.HasExited) {
        Write-Host ''
        Write-Host 'Mematikan Server TTS untuk mengosongkan VRAM...' -ForegroundColor Yellow
        Stop-Process -Id $ttsProcess.Id -Force -ErrorAction SilentlyContinue
        Write-Host 'Selesai.' -ForegroundColor Green
    }
}
