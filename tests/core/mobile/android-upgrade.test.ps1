#requires -Version 7.0
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/../../../tools/android-upgrade-config.ps1"

# Reproduce dexdump -n with synthetic fields only. DEBUG is initialized by <clinit>.
$instance = 'dev-00000000-0000-4000-8000-00000000000a'
$values = [ordered]@{
  APPLICATION_ID = '"org.angenesis.eln.debug"'
  BUILD_TYPE = '"debug"'
  DEBUG = 'false'
  DEV_API_ORIGIN = '"https://localhost:18443"'
  DEV_CERT_BASE64 = '"QUJD"'
  DEV_HEALTH_URL = '"http://localhost:13100/healthz"'
  FIXED_API_ORIGIN = '""'
  INSTANCE_ID = '"' + $instance + '"'
  VERSION_CODE = '15'
  VERSION_NAME = '"0.1.14-debug"'
}
$passed = 0

function New-ConfigDump([hashtable]$Change = @{}, [string]$Descriptor = 'Lorg/angenesis/eln/BuildConfig;',
                        [int]$Number = 0, [string]$Omit, [string]$Repeat, [string]$NoValue, [string]$Move) {
  "Class #$Number            -"
  "  Class descriptor  : '$Descriptor'"
  '  Access flags      : 0x0011 (PUBLIC FINAL)'
  "  Superclass        : 'Ljava/lang/Object;'"
  '  Interfaces        -'
  '  Static fields     -'
  $names = @($values.Keys | Where-Object { $_ -cne $Omit -and $_ -cne $Move })
  if ($Repeat) { $names += $Repeat }
  $names += 'Instance fields'
  if ($Move) { $names += $Move }
  $index = 0
  foreach ($name in $names) {
    if ($name -ceq 'Instance fields') {
      '  Instance fields   -'
      $index = 0
      continue
    }
    $type = if ($name -ceq 'VERSION_CODE') { 'I' } elseif ($name -ceq 'DEBUG') { 'Z' } else { 'Ljava/lang/String;' }
    $value = if ($Change.ContainsKey($name)) { $Change[$name] } else { $values[$name] }
    "    #$index              : (in $Descriptor)"
    "      name          : '$name'"
    "      type          : '$type'"
    '      access        : 0x0019 (PUBLIC STATIC FINAL)'
    if ($name -cne $NoValue) { "      value         : $value" }
    $index++
  }
  '  Direct methods    -'
}

function Assert-UpgradeRejected([string]$Case, [scriptblock]$Check) {
  try { & $Check | Out-Null }
  catch { $script:passed++; return }
  throw "Expected rejection for $Case"
}

$pair = [pscustomobject]@{
  previous = [pscustomobject]@{ packageName = 'org.angenesis.eln.debug'; versionCode = 14; versionName = '0.1.13-debug' }
  candidate = [pscustomobject]@{ packageName = 'org.angenesis.eln.debug'; versionCode = 15; versionName = '0.1.14-debug' }
}
$old = New-ConfigDump -Change @{ VERSION_CODE = '14'; VERSION_NAME = '"0.1.13-debug"' }
$valid = New-ConfigDump -Number 1
$decoy = New-ConfigDump -Descriptor 'Lorg/angenesis/eln/BuildConfigExtra;' -Change @{ BUILD_TYPE = '"release"' }
$other = New-ConfigDump -Descriptor 'Lother/BuildConfig;' -Number 2 -Change @{ INSTANCE_ID = '""' }
foreach ($unrelated in @($decoy, $other)) {
  if ($null -ne (Read-AndroidDebugConfig -Lines $unrelated)) { throw 'Unexpected matching class' }
  $passed++
}
$previous = Read-AndroidDebugConfig -Lines $old
$candidate = Read-AndroidDebugConfig -Lines ($decoy + $valid + $other)
if ($null -eq $previous -or $null -eq $candidate -or $previous -is [array] -or $candidate -is [array]) {
  throw 'Expected a single parsed class per build'
}
function Assert-ComparisonResult($Config, [bool]$SameCertificate) {
  $result = @(Assert-AndroidDebugUpgrade -Previous $previous -Candidate $Config -Pair $pair)
  if ($result.Count -ne 1 -or $result[0] -isnot [pscustomobject] -or
      $result[0].sameInstance -isnot [bool] -or !$result[0].sameInstance -or
      $result[0].sameCertificate -isnot [bool] -or $result[0].sameCertificate -ne $SameCertificate) {
    throw 'Unexpected upgrade comparison result'
  }
  $script:passed++
}
Assert-ComparisonResult $candidate $true
$rotated = Read-AndroidDebugConfig -Lines (New-ConfigDump -Change @{ DEV_CERT_BASE64 = '"qUJD"' })
Assert-ComparisonResult $rotated $false
$changed = Read-AndroidDebugConfig -Lines (New-ConfigDump -Change @{ INSTANCE_ID = '"dev-00000000-0000-4000-8000-00000000000b"' })
Assert-UpgradeRejected 'different instance' {
  Assert-AndroidDebugUpgrade -Previous $previous -Candidate $changed -Pair $pair
}
foreach ($side in 'previous', 'candidate') {
  foreach ($key in 'versionCode', 'versionName', 'packageName') {
    $bad = $pair | ConvertTo-Json | ConvertFrom-Json
    $bad.$side.$key = if ($key -cne 'versionCode') { $pair.$side.$key.ToUpperInvariant() }
      elseif ($side -ceq 'previous') { 13 } else { 16 }
    Assert-UpgradeRejected "$side $key" { Assert-AndroidDebugUpgrade -Previous $previous -Candidate $candidate -Pair $bad }
  }
}
foreach ($key in $values.Keys) {
  if ($key -ceq 'DEBUG') { continue }
  $missing = New-ConfigDump -Omit $key
  Assert-UpgradeRejected "absent $key" { Read-AndroidDebugConfig -Lines ($missing + $other) }
}
Assert-UpgradeRejected 'duplicate class' { Read-AndroidDebugConfig -Lines ($old + $valid) }
Assert-UpgradeRejected 'duplicate field' { Read-AndroidDebugConfig -Lines (New-ConfigDump -Repeat 'INSTANCE_ID') }
Assert-UpgradeRejected 'missing value' { Read-AndroidDebugConfig -Lines (New-ConfigDump -NoValue 'BUILD_TYPE') }
Assert-UpgradeRejected 'instance field' { Read-AndroidDebugConfig -Lines (New-ConfigDump -Move 'VERSION_NAME') }
foreach ($change in @(
  @{ APPLICATION_ID = '"org.angenesis.eln"' },
  @{ BUILD_TYPE = '"release"' },
  @{ VERSION_NAME = '"0.1.14"' },
  @{ VERSION_CODE = '0' },
  @{ VERSION_CODE = '0x0f' },
  @{ INSTANCE_ID = '"' + $instance.Replace('00a','00A') + '"' },
  @{ DEV_API_ORIGIN = '"http://localhost:18443"' },
  @{ DEV_HEALTH_URL = '"http://localhost:13100/other"' },
  @{ FIXED_API_ORIGIN = '"https://example.invalid"' }
)) {
  Assert-UpgradeRejected "invalid $($change.Keys)" { Read-AndroidDebugConfig -Lines (New-ConfigDump -Change $change) }
}
# Only synthetic, in-memory material. No development key or certificate files.
$at = [DateTimeOffset]::Parse('2026-12-27T07:00:00Z')
$key = [Security.Cryptography.ECDsa]::Create()
try {
  $request = [Security.Cryptography.X509Certificates.CertificateRequest]::new(
    'CN=localhost', $key, [Security.Cryptography.HashAlgorithmName]::SHA256)
  $san = [Security.Cryptography.X509Certificates.SubjectAlternativeNameBuilder]::new()
  $san.AddDnsName('localhost')
  $request.CertificateExtensions.Add($san.Build())
  $cert = $request.CreateSelfSigned($at.AddDays(-1), $at.AddDays(1))
  try { $pem = $cert.ExportCertificatePem() } finally { $cert.Dispose() }
} finally { $key.Dispose() }
$base64 = [Convert]::ToBase64String([Text.Encoding]::ASCII.GetBytes($pem))
$debug = Read-AndroidDebugConfig -Lines (New-ConfigDump -Change @{ DEV_CERT_BASE64 = '"' + $base64 + '"' })
$publicId = $instance.Substring(4)
$until = Confirm-AndroidDebugEndpoint $debug $publicId $pem $at
if ($until -ne '2026-12-28T07:00:00Z') { throw 'Unexpected expiry.' }
$passed++
Assert-UpgradeRejected 'wrong server' { Confirm-AndroidDebugEndpoint $debug ($publicId + 'b') $pem $at }
Assert-UpgradeRejected 'rotated certificate' { Confirm-AndroidDebugEndpoint $rotated $publicId $pem $at }
Assert-UpgradeRejected 'certificate chain' { Confirm-AndroidDebugEndpoint $debug $publicId ($pem + $pem) $at }
Assert-UpgradeRejected 'expired' { Confirm-AndroidDebugEndpoint $debug $publicId $pem $at.AddDays(1) }
Assert-UpgradeRejected 'not yet valid' { Confirm-AndroidDebugEndpoint $debug $publicId $pem $at.AddDays(-2) }
Write-Output "Passed $passed Android upgrade configuration checks."
