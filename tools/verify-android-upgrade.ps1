#requires -Version 7.0
<#
.SYNOPSIS
Checks whether two archived debug builds select the same development instance.
.DESCRIPTION
Supply the two frozen APK SHA-256 digests. No device or service is contacted.
Use -CheckLocalEndpoint to compare both packages to the current public development
instance and certificate. No private key is read.
This is a static preflight. It does not demonstrate device migration or TLS trust.
#>
param(
  [Parameter(Mandatory)][ValidatePattern('^[a-fA-F0-9]{64}$')][string]$PreviousApk,
  [Parameter(Mandatory)][ValidatePattern('^[a-fA-F0-9]{64}$')][string]$CandidateApk,
  [switch]$CheckLocalEndpoint
)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/android-upgrade-config.ps1"
$root = Split-Path $PSScriptRoot
$local = Join-Path $root '.local'
$dump = Join-Path $local 'toolchain/sdk/build-tools/36.0.0/dexdump.exe'

function Read-ArchivedDebugConfig([string]$Digest) {
  $file = Join-Path $local "mobile-candidates/$Digest.apk"
  $stream = [IO.File]::Open($file, 'Open', 'Read', 'Read')
  try {
    if ((Get-FileHash -InputStream $stream).Hash -ne $Digest) { throw 'Archived APK changed.' }
    $stream.Position = 0
    $zip = [IO.Compression.ZipArchive]::new($stream, 'Read', $true)
    try {
      $result = $null
      $names = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
      foreach ($entry in $zip.Entries) {
        if ($entry.FullName -cnotmatch '^classes(?:[2-9]|[1-9][0-9]+)?\.dex$') { continue }
        if (!$names.Add($entry.FullName)) { throw 'Ambiguous DEX entry.' }
        $reader = $entry.Open()
        $buffer = [IO.MemoryStream]::new()
        try {
          $reader.CopyTo($buffer)
          # Skip libraries. Only the parsed class declaration below can identify the app.
          $text = [Text.Encoding]::ASCII.GetString($buffer.GetBuffer(), 0, $buffer.Length)
          if (!$text.Contains('Lorg/angenesis/eln/BuildConfig;')) { continue }
          # Windows dexdump cannot directly map compressed DEX entries in an APK.
          $temp = Join-Path $local ("upgrade-" + [guid]::NewGuid().ToString('N') + '.dex')
          $output = [IO.File]::Open($temp, 'CreateNew', 'Write', 'None')
          try {
            try { $buffer.WriteTo($output) } finally { $output.Dispose() }
            $lines = & $dump -n $temp
            if ($LASTEXITCODE) { throw 'SDK could not inspect the archived DEX.' }
            $found = Read-AndroidDebugConfig -Lines $lines
            if ($null -ne $found) {
              if ($null -ne $result) { throw 'Multiple DEX files define the app configuration.' }
              $result = $found
            }
          } finally {
            Remove-Item -LiteralPath $temp -ErrorAction Stop
          }
        } finally {
          $buffer.Dispose()
          $reader.Dispose()
        }
      }
      for ($i = 1; $i -le $names.Count; $i++) {
        $expected = if ($i -eq 1) { 'classes.dex' } else { "classes$i.dex" }
        if (!$names.Contains($expected)) { throw 'Missing or non-contiguous DEX entries.' }
      }
      if ($null -eq $result) { throw 'Missing app BuildConfig.' }
      return $result
    } finally { $zip.Dispose() }
  } finally { $stream.Dispose() }
}

# The existing verifier pins the archive bytes, signing key, package and version order.
$metadata = node "$root/infra/mobile/apk-pair.ts" compare $PreviousApk $CandidateApk
if ($LASTEXITCODE) { throw 'APK pair verification failed.' }
$pair = $metadata | ConvertFrom-Json
$first = Read-ArchivedDebugConfig $pair.previous.sha256
$second = Read-ArchivedDebugConfig $pair.candidate.sha256
$check = Assert-AndroidDebugUpgrade -Previous $first -Candidate $second -Pair $pair
if (!$check.sameCertificate) { Write-Warning 'Development certificate changed. Recheck TLS before use.' }
$report = [ordered]@{
  previousVersion = $first.versionCode
  candidateVersion = $second.versionCode
  sameInstance = $check.sameInstance
  sameCertificate = $check.sameCertificate
}
if ($CheckLocalEndpoint) {
  $dev = Join-Path $local 'pg17-dev'
  $tls = Join-Path $dev 'tls'
  $public = Join-Path $dev 'public-instance.txt'
  $pemPath = Join-Path $tls 'localhost.pem'
  foreach ($path in $local, $dev, $tls, $public, $pemPath) {
    $item = Get-Item -LiteralPath $path -Force
    if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $item.LinkType) {
      throw 'Expected local development metadata without links.'
    }
  }
  $id = [IO.File]::ReadAllText($public).Trim()
  $pem = [IO.File]::ReadAllText($pemPath, [Text.Encoding]::ASCII).Trim()
  $null = Confirm-AndroidDebugEndpoint $first $id $pem
  $report.localCertificateExpiresUtc = Confirm-AndroidDebugEndpoint $second $id $pem
  $report.matchesLocalPublicConfig = $true
}
[pscustomobject]$report | ConvertTo-Json -Compress
