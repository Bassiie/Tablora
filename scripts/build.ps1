<#
.SYNOPSIS
    Builds a signed release APK. Use a higher -VersionCode for every update.
.EXAMPLE
  .\scripts\build.ps1 -VersionCode 2 -VersionName 0.2.0
#>
param([Parameter(Mandatory)][int]$VersionCode, [Parameter(Mandatory)][string]$VersionName)
$android = Resolve-Path "$PSScriptRoot\..\android"
if (-not (Test-Path "$android\keystore.properties")) {
    Write-Host 'keystore.properties is missing. First time: run scripts\create-key.ps1. Otherwise restore your backup: with a different key existing tablets refuse the update.' -ForegroundColor Red
    exit 1
}
$jbr = 'C:\Program Files\Android\Android Studio\jbr'
if (Test-Path $jbr) { $env:JAVA_HOME = $jbr }
# Where Android Studio puts the SDK by default.
if (-not $env:ANDROID_HOME -and -not (Test-Path "$android\local.properties")) { $env:ANDROID_HOME = "$env:LOCALAPPDATA\Android\Sdk" }
Push-Location $android
try { & .\gradlew.bat assembleRelease "-PversionCode=$VersionCode" "-PversionName=$VersionName" --console=plain -q } finally { Pop-Location }
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
$dist = Join-Path (Split-Path $PSScriptRoot) 'dist'
New-Item -ItemType Directory -Force $dist | Out-Null
$apk = "$env:LOCALAPPDATA\Tablora\build\app\outputs\apk\release\app-release.apk"
Copy-Item $apk "$dist\tablora-$VersionName.apk" -Force
Copy-Item $apk "$dist\tablora.apk" -Force
Write-Host "APK: $dist\tablora-$VersionName.apk" -ForegroundColor Green
