#requires -Version 7.0

function Assert-AndroidAssets([IO.Compression.ZipArchive]$Zip, [string]$Root) {
  # ZIP names and WebView requests are case sensitive even on the Windows build host.
  $dist = [Collections.Generic.Dictionary[string,string]]::new([StringComparer]::Ordinal)
  foreach ($file in Get-ChildItem -LiteralPath $Root -File -Force -Recurse) {
    $relative = [IO.Path]::GetRelativePath($Root, $file.FullName).Replace('\','/')
    $dist.Add($relative, $file.FullName)
  }
  if (!$dist.ContainsKey('index.html')) { throw 'Missing Vite entry.' }
  $html = Get-Content -LiteralPath $dist['index.html'] -Raw
  $refs = [regex]::Matches($html, '(?i)\b(?:src|href)\s*=\s*(?:(["''])([^"'']+)\1)?')
  if (!$refs.Count -or $html -match '<(?:base|iframe)\b' -or
      $html -cnotmatch '<script\s+[^>]*\btype=["'']module["''][^>]*\ssrc=["'']/assets/[A-Za-z0-9_.-]+\.js["'']') {
    throw 'Invalid Vite entry.'
  }
  foreach ($ref in $refs) {
    $path = $ref.Groups[2].Value
    if ($path -cnotmatch '^/assets/[A-Za-z0-9_.-]+\z' -or !$dist.ContainsKey($path.Substring(1))) {
      throw 'Unexpected external or missing Vite entry reference.'
    }
  }

  $prefix = 'assets/public/'
  $seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
  foreach ($entry in $Zip.Entries) {
    if (!$entry.FullName.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) { continue }
    if (!$entry.FullName.StartsWith($prefix, [StringComparison]::Ordinal)) { throw 'Ambiguous public asset path.' }
    $name = $entry.FullName.Substring($prefix.Length)
    if (!$seen.Add($name)) { throw "Duplicate public asset: $name" }
    # Capacitor sync creates just these two empty compatibility shims outside dist.
    if ($name -cin 'cordova.js','cordova_plugins.js') {
      if ($entry.Length -ne 0 -or $dist.ContainsKey($name)) { throw "Unexpected Cordova content: $name" }
      continue
    }
    if (!$dist.ContainsKey($name)) { throw "Unexpected public asset: $name" }
    $stream = $entry.Open()
    try { $packed = Get-FileHash -Algorithm SHA256 -InputStream $stream } finally { $stream.Dispose() }
    if ($packed.Hash -ne (Get-FileHash -LiteralPath $dist[$name]).Hash) { throw "Stale asset: $name" }
  }
  foreach ($name in $dist.Keys) {
    if (!$seen.Contains($name)) { throw "Missing asset: $name" }
  }
  Write-Output "Verified $($dist.Count) embedded Vite files."
}
