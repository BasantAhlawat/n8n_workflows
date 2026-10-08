# Starts n8n (Docker) and the Copilot bridge (host). Run from anywhere: .\start.ps1
Set-Location $PSScriptRoot
docker compose up -d
$up = try { (Invoke-RestMethod http://127.0.0.1:8787/health -TimeoutSec 2).status -eq 'ok' } catch { $false }
if (-not $up) {
    Start-Process node -ArgumentList 'copilot-bridge\server.js' -WindowStyle Minimized
    Write-Host 'Copilot bridge started in a minimized window.'
} else {
    Write-Host 'Copilot bridge already running.'
}
Write-Host 'n8n: http://localhost:5678'
