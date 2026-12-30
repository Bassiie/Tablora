<#
.SYNOPSIS
    Sets up a tablet over USB as a Tablora device. Running it again does no harm.
.EXAMPLE
    .\scripts\provision.ps1 -Server http://192.168.1.10:8080 -Token CODE -Name "Living room"
#>
param(
    [Parameter(Mandatory)][ValidatePattern('^https?://[^\s'']+$')][string]$Server,
    [Parameter(Mandatory)][ValidatePattern('^[\w-]+$')][string]$Token,
    [ValidatePattern("^[^'`"]*$")][string]$Name = '',
    [ValidatePattern('^[\w-]*$')][string]$Pin = '',
    [string]$Serial,
    [string]$Apk
)
# Not as a default value: with powershell -File, $PSScriptRoot is still empty there.
if (-not $Apk) { $Apk = Join-Path (Split-Path $PSScriptRoot) 'dist\tablora.apk' }
$pkg = 'nl.tablora.agent'
$target = if ($Serial) { @('-s', $Serial) } else { @() }

function Invoke-Adb {
    # Keeps stderr from causing false errors in Windows PowerShell 5.1.
    $ErrorActionPreference = 'Continue'
    $out = (& adb @target @args 2>&1 | ForEach-Object { "$_" }) -join "`n"
    [pscustomobject]@{ Ok = ($LASTEXITCODE -eq 0); Text = $out }
}
function Assert-Adb($what, $r) {
    if (-not $r.Ok) { Write-Host "ERROR at: $what`n$($r.Text)" -ForegroundColor Red; exit 1 }
    Write-Host "OK  $what"
}

if (-not (Test-Path $Apk)) { Write-Host "APK is missing: $Apk. Run scripts\build.ps1 first." -ForegroundColor Red; exit 1 }
Assert-Adb 'Tablet found' (Invoke-Adb get-state)
Assert-Adb 'App installed' (Invoke-Adb install -r $Apk)

$owners = (Invoke-Adb shell dpm list-owners).Text
if ($owners -match [regex]::Escape($pkg)) {
    Write-Host 'OK  App is already Device Owner'
} else {
    # Right after booting Android sometimes wrongly reports accounts: try again for a while.
    for ($i = 0; $i -lt 5; $i++) {
        if ($i) { Start-Sleep 4 }
        $r = Invoke-Adb shell dpm set-device-owner "$pkg/.AdminReceiver"
        if ($r.Text -notmatch 'already some accounts') { break }
    }
    if (-not $r.Ok -or $r.Text -notmatch 'Success') {
        Write-Host "ERROR: setting Device Owner was refused.`n$(($r.Text -split "`n" | Where-Object { $_ -match 'Exception:|^Error' }) -join "`n")" -ForegroundColor Red
        Write-Host 'Usually there still is an account on the tablet. Remove all accounts or reset the tablet without a Google account.'
        exit 1
    }
    Write-Host 'OK  Device Owner set'
}
Assert-Adb 'Permission: remote screen' (Invoke-Adb shell pm grant $pkg android.permission.WRITE_SECURE_SETTINGS)
Assert-Adb 'Permission: smooth remote screen' (Invoke-Adb shell appops set $pkg PROJECT_MEDIA allow)
Assert-Adb 'Permission: files' (Invoke-Adb shell appops set $pkg MANAGE_EXTERNAL_STORAGE allow)
Assert-Adb 'Permission: fixed orientation' (Invoke-Adb shell appops set $pkg WRITE_SETTINGS allow)
Assert-Adb 'Permission: screen time of apps' (Invoke-Adb shell appops set $pkg GET_USAGE_STATS allow)
Assert-Adb 'Excluded from battery saving' (Invoke-Adb shell cmd deviceidle whitelist "+$pkg")

$r = Invoke-Adb shell ("am broadcast --include-stopped-packages -n $pkg/.ProvisionReceiver --es server '$Server' --es token '$Token' --es name '$Name'" + $(if ($Pin) { " --es pin '$Pin'" } else { '' }))
if ($r.Text -notmatch 'data="OK"') { Write-Host "ERROR while enrolling:`n$($r.Text)" -ForegroundColor Red; exit 1 }
Write-Host "Done. The tablet appears within a few seconds at $Server" -ForegroundColor Green
