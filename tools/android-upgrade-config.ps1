#requires -Version 7.0

# Read only static constants of the app's BuildConfig. A string found elsewhere
# in the DEX (for example in an old endpoint or a library) is not evidence.
function Read-AndroidDebugConfig([string[]]$Lines) {
  $descriptor = 'Lorg/angenesis/eln/BuildConfig;'
  $matchesClass = @(for ($i = 0; $i -lt $Lines.Length; $i++) {
    if ($Lines[$i] -cmatch "^\s*Class descriptor\s*:\s*'([^']+)'\s*$" -and $Matches[1] -ceq $descriptor) { $i }
  })
  if (!$matchesClass.Count) { return $null }
  if ($matchesClass.Count -ne 1) { throw 'Duplicate app BuildConfig.' }

  $fields = [Collections.Generic.Dictionary[string,string]]::new([StringComparer]::Ordinal)
  $inside = $false
  $complete = $false
  $field = $null
  for ($i = $matchesClass[0] + 1; $i -lt $Lines.Length; $i++) {
    $line = $Lines[$i].Trim()
    if ($line -cmatch '^Class descriptor\b') { break }
    if ($line -cmatch '^Static fields\s*-$') {
      if ($inside) { throw 'Duplicate static field section.' }
      $inside = $true
      continue
    }
    if (!$inside) { continue }
    if ($line -cmatch '^Instance fields\s*-$') { $complete = $true; break }
    if ($line -cmatch '^#\d+\s*:\s*\(in ([^)]*)\)$') {
      if ($Matches[1] -cne $descriptor -or $null -ne $field) { throw 'Malformed static field.' }
      $field = @{}
      continue
    }
    if (!$line) { continue }
    if ($null -eq $field -or $line -cnotmatch '^(name|type|access|value)\s*:\s*(.+)$') {
      throw 'Invalid BuildConfig field descriptor.'
    }
    $key = $Matches[1]
    if ($field.ContainsKey($key)) { throw 'Duplicate field attribute.' }
    $field[$key] = $Matches[2]
    if ($key -cne 'value') { continue }
    if ($field.access -cne '0x0019 (PUBLIC STATIC FINAL)' -or $field.name -cnotmatch "^'([A-Z0-9_]+)'$") {
      throw 'Invalid BuildConfig constant.'
    }
    $name = $Matches[1]
    if ($name -ceq 'VERSION_CODE') {
      if ($field.type -cne "'I'" -or $field.value -cnotmatch '^[1-9][0-9]{0,9}$') { throw 'Invalid DEX version.' }
      $fields.Add($name, $field.value)
    } elseif ($name -ceq 'DEBUG') {
      # Android initializes this flag at runtime. Check BUILD_TYPE and the package instead.
      if ($field.type -cne "'Z'" -or $field.value -cnotin 'true','false') { throw 'Invalid debug flag.' }
      $fields.Add($name, $field.value)
    } else {
      if ($field.type -cne "'Ljava/lang/String;'" -or $field.value -cnotmatch '^"([^"\\]*)"$') {
        throw 'Expected BuildConfig string constant.'
      }
      $fields.Add($name, $Matches[1])
    }
    $field = $null
  }
  if (!$complete -or $null -ne $field) { throw 'Truncated BuildConfig.' }
  foreach ($name in 'APPLICATION_ID','BUILD_TYPE','VERSION_NAME','VERSION_CODE','DEV_API_ORIGIN',
                   'DEV_HEALTH_URL','DEV_CERT_BASE64','FIXED_API_ORIGIN','INSTANCE_ID') {
    if (!$fields.ContainsKey($name)) { throw "Missing configuration field: $name" }
  }
  if ($fields['APPLICATION_ID'] -cne 'org.angenesis.eln.debug' -or $fields['BUILD_TYPE'] -cne 'debug' -or
      $fields['VERSION_NAME'] -cnotmatch '^[A-Za-z0-9][A-Za-z0-9.+_-]*-debug$' -or
      $fields['DEV_API_ORIGIN'] -cne 'https://localhost:18443' -or
      $fields['DEV_HEALTH_URL'] -cne 'http://localhost:13100/healthz' -or $fields['FIXED_API_ORIGIN'] -cne '' -or
      $fields['INSTANCE_ID'] -cnotmatch '^dev-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$') {
    throw 'Not a configured development endpoint.'
  }
  $cert = [Convert]::FromBase64String($fields['DEV_CERT_BASE64'])
  if (!$cert.Length -or [Convert]::ToBase64String($cert) -cne $fields['DEV_CERT_BASE64']) {
    throw 'Invalid development certificate encoding.'
  }
  [pscustomobject]@{
    packageName = $fields['APPLICATION_ID']
    versionCode = [int]$fields['VERSION_CODE']
    versionName = $fields['VERSION_NAME']
    instanceId = $fields['INSTANCE_ID']
    certificateDigest = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($cert))
  }
}

function Assert-AndroidDebugUpgrade($Previous, $Candidate, $Pair) {
  foreach ($key in 'previous','candidate') {
    $meta = $Pair.$key
    $config = if ($key -ceq 'previous') { $Previous } else { $Candidate }
    if (!$config -or !$meta -or $config.packageName -cne $meta.packageName -or
        $config.versionCode -ne $meta.versionCode -or $config.versionName -cne $meta.versionName) {
      throw 'DEX and verified APK metadata disagree.'
    }
  }
  if ($Previous.versionCode -ge $Candidate.versionCode) { throw 'Expected an increasing debug version.' }
  if (!$Previous.instanceId -or $Previous.instanceId -cne $Candidate.instanceId) {
    throw 'Development instance changed. Existing drafts belong to a different partition.'
  }
  [pscustomobject]@{
    sameInstance = $true
    sameCertificate = $Previous.certificateDigest -ceq $Candidate.certificateDigest
  }
}

# Compare the same trimmed PEM bytes and public instance that Gradle embeds.
# This does not open a port, load a private key, install trust or assert TLS connectivity.
function Confirm-AndroidDebugEndpoint($Config, [string]$PublicId, [string]$Pem,
                                      [DateTimeOffset]$At = [DateTimeOffset]::UtcNow) {
  if ($Config.instanceId -cne "dev-$PublicId") { throw 'Local development instance differs from the APK.' }
  if ($Pem -cnotmatch '\A-----BEGIN CERTIFICATE-----([A-Za-z0-9+/=\r\n]+)-----END CERTIFICATE-----\z') {
    throw 'Expected exactly one public development certificate.'
  }
  $der = [Convert]::FromBase64String($Matches[1])
  $hash = [Security.Cryptography.SHA256]::HashData([Text.Encoding]::ASCII.GetBytes($Pem))
  if ($Config.certificateDigest -cne [Convert]::ToHexString($hash)) {
    throw 'Local public development certificate differs from the APK.'
  }
  $cert = [Security.Cryptography.X509Certificates.X509Certificate2]::new($der)
  try {
    if (!$cert.MatchesHostname('localhost', $false, $false)) { throw 'Expected a localhost DNS name.' }
    $until = $cert.NotAfter.ToUniversalTime()
    if ($At.UtcDateTime -lt $cert.NotBefore.ToUniversalTime() -or $At.UtcDateTime -ge $until) {
      throw 'Development certificate outside its validity period.'
    }
    return $until.ToString("yyyy-MM-dd'T'HH:mm:ss'Z'", [Globalization.CultureInfo]::InvariantCulture)
  } finally { $cert.Dispose() }
}
