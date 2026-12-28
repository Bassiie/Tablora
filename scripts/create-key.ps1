<#
.SYNOPSIS
    Creates the key that signs the app. Needed once; keep a copy of both files somewhere safe.
#>
$android = Resolve-Path "$PSScriptRoot\..\android"
$store = "$android\release.jks"
$properties = "$android\keystore.properties"
if ((Test-Path $store) -or (Test-Path $properties)) {
    Write-Host 'There already is a key. Tablets refuse updates that are signed with a different one, so nothing was changed.' -ForegroundColor Red
    exit 1
}
$keytool = 'C:\Program Files\Android\Android Studio\jbr\bin\keytool.exe'
if (-not (Test-Path $keytool)) { $keytool = 'keytool' }
$bytes = New-Object byte[] 24
[Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
$password = -join ($bytes | ForEach-Object { $_.ToString('x2') })
& $keytool -genkeypair -keystore $store -storetype PKCS12 -alias tablora -keyalg RSA -keysize 4096 -validity 10000 -storepass $password -dname 'CN=Tablora' 2>$null
if ($LASTEXITCODE -ne 0) { Write-Host 'Creating the key failed. Is Android Studio or Java installed?' -ForegroundColor Red; exit 1 }
[IO.File]::WriteAllText($properties, "storeFile=release.jks`nstorePassword=$password`nkeyAlias=tablora`n")
Write-Host "Key created. Back up these two files and never publish them:`n  $store`n  $properties" -ForegroundColor Green
