# Quick manual test of the bridge: .\copilot-bridge\test.ps1
$root = Split-Path $PSScriptRoot -Parent
$tok = ((Get-Content "$root\.env" | Where-Object { $_ -like 'BRIDGE_TOKEN=*' }) -split '=', 2)[1]
$h = @{ Authorization = "Bearer $tok" }
$url = 'http://127.0.0.1:8787/ask'

Write-Host '--- no auth (expect 401)'
try { Invoke-RestMethod -Method Post $url -Body '{"prompt":"hi"}' -ContentType 'application/json' } catch { $_.Exception.Response.StatusCode.value__ }

Write-Host '--- ask'
$body = @{ prompt = 'Write a friendly SMS (max 140 chars) reminding Basant about a dentist appointment tomorrow at 5pm. Output only the SMS text.' } | ConvertTo-Json
$r = Invoke-RestMethod -Method Post $url -Headers $h -ContentType 'application/json' -Body $body
$r | ConvertTo-Json

Write-Host '--- follow-up in the same session'
$body = @{ prompt = 'Now make it under 80 chars. Output only the SMS.'; sessionId = $r.sessionId } | ConvertTo-Json
Invoke-RestMethod -Method Post $url -Headers $h -ContentType 'application/json' -Body $body | ConvertTo-Json
