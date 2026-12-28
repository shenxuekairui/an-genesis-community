#requires -Version 7.0
param([switch]$VerifyOnly, [switch]$SessionInterop, [switch]$CatalogInterop, [switch]$ReplayInterop,
      [ValidatePattern('^[a-fA-F0-9]{64}$')][string]$PreviousApk,
      [ValidatePattern('^[a-fA-F0-9]{64}$')][string]$CandidateApk)

$ErrorActionPreference = 'Stop'
Set-Location (Split-Path $PSScriptRoot)
$base = Join-Path $PWD '.local/toolchain'
$jdk = Get-ChildItem -Path $base -Directory -Filter 'jdk-21*' -ErrorAction SilentlyContinue | Select-Object -First 1
if ($jdk) { $env:JAVA_HOME = $jdk.FullName }
if (Test-Path "$base/sdk") { $env:ANDROID_HOME = "$base/sdk" }
if (-not $env:JAVA_HOME -or -not $env:ANDROID_HOME) { throw 'Set JAVA_HOME (21) and ANDROID_HOME (API 36).' }
$env:ANDROID_USER_HOME = "$base/android-home"
$env:GRADLE_USER_HOME = "$base/gradle"
$env:Path = "$env:JAVA_HOME/bin;$env:ANDROID_HOME/platform-tools;$env:Path"
$buildTools = "$env:ANDROID_HOME/build-tools/36.0.0"
$apk = 'android/app/build/outputs/apk/debug/app-debug.apk'

function Assert-BundledConfig($settings) {
  if ($settings.server -or $settings.webDir -cne 'web/dist' -or $settings.android.allowMixedContent -ne $false -or
      $settings.android.loggingBehavior -cne 'none' -or $settings.android.webContentsDebuggingEnabled -ne $false) {
    throw 'Refusing remote or unsafe WebView configuration.'
  }
}

if ($ReplayInterop -and ($VerifyOnly -or $SessionInterop -or $CatalogInterop -or $PreviousApk -or $CandidateApk)) {
  throw 'Run the isolated attachment replay separately.'
}
if (($PreviousApk -or $CandidateApk) -and
    (!$PreviousApk -or !$CandidateApk -or !($SessionInterop -or $CatalogInterop) -or $VerifyOnly)) {
  throw 'The Room rehearsal requires an interop mode and both archived APK digests.'
}
if ($SessionInterop -or $CatalogInterop -or $ReplayInterop) {
  & ./android/gradlew.bat -p android --console=plain --no-watch-fs :app:prepareSessionInterop
  if ($LASTEXITCODE) { throw 'Cannot prepare session test runtime.' }
  $interopOptions = @()
  if ($ReplayInterop) { $interopOptions += '--replay' }
  if ($CatalogInterop) { $interopOptions += '--catalog' }
  if ($PreviousApk) { $interopOptions += @('--rehearse', $PreviousApk, $CandidateApk) }
  node tests/core/mobile/session-interop.ts @interopOptions
  if ($LASTEXITCODE) { throw 'Session interoperability check failed.' }
  exit 0
}

if (!$VerifyOnly) {
  npm run android:sync
  if ($LASTEXITCODE) { throw 'Vite or Capacitor sync failed.' }
  & ./android/gradlew.bat -p android --console=plain --no-watch-fs :app:testDebugUnitTest :app:lintDebug :app:assembleDebug
  if ($LASTEXITCODE) { throw 'Android tests, lint or build failed.' }
  . "$PSScriptRoot/android-reports.ps1"
  Assert-AndroidTestReports 'android/app/src/test/java' 'android/app/build/test-results/testDebugUnitTest'
}

& "$buildTools/apksigner.bat" verify --verbose --print-certs $apk
if ($LASTEXITCODE) { throw 'APK signature verification failed.' }
$badging = & "$buildTools/aapt2.exe" dump badging $apk
if ($LASTEXITCODE) { throw 'Cannot read APK manifest.' }
if (!($badging -cmatch "^package: name='org\.angenesis\.eln\.debug' ") -or
    !($badging -cmatch "^launchable-activity: name='org\.angenesis\.eln\.MainActivity'")) {
  throw 'Unexpected Android package or launcher.'
}
$permissions = $badging -match '^uses-permission'
if ($permissions -cnotcontains "uses-permission: name='android.permission.CAMERA'" -or
    ($badging -cmatch "^uses-(?:implied-)?feature: name='android\.hardware\.camera")) {
  throw 'Camera permission must be present and camera hardware must remain optional.'
}
# The background sender uses constrained, non-foreground WorkManager jobs.
# Pin the entire permission set, including absences, so unrelated grants fail verification.
$expectedPermissions = @("uses-permission: name='android.permission.INTERNET'",
  "uses-permission: name='android.permission.CAMERA'",
  "uses-permission: name='android.permission.ACCESS_NETWORK_STATE'",
  "uses-permission: name='android.permission.WAKE_LOCK'",
  "uses-permission: name='android.permission.RECEIVE_BOOT_COMPLETED'",
  "uses-permission: name='org.angenesis.eln.debug.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION'")
if (Compare-Object -ReferenceObject $expectedPermissions -DifferenceObject $permissions -CaseSensitive) {
  throw 'Unexpected Android permission set. Review every addition or removal.'
}
$badging -match '^(package:|application-label:|launchable-activity:|uses-permission|minSdkVersion|targetSdkVersion)'

$zip = [IO.Compression.ZipFile]::OpenRead((Resolve-Path $apk))
try {
  if (@($zip.Entries | Where-Object FullName -eq 'assets/capacitor.config.json').Count -ne 1) { throw 'Expected one Capacitor configuration.' }
  $config = $zip.GetEntry('assets/capacitor.config.json')
  if (!$config) { throw 'Missing Capacitor configuration.' }
  $reader = [IO.StreamReader]::new($config.Open())
  try { $settings = $reader.ReadToEnd() | ConvertFrom-Json } finally { $reader.Dispose() }
  Assert-BundledConfig $settings
  . "$PSScriptRoot/android-assets.ps1"
  Assert-AndroidAssets -Zip $zip -Root (Resolve-Path web/dist).Path
} finally {
  $zip.Dispose()
}
Write-Output "APK SHA-256 $((Get-FileHash $apk).Hash)"
Write-Output (Resolve-Path $apk).Path
