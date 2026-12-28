#requires -Version 7.0
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/../../../tools/android-assets.ps1"

$temp = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
$leaf = "eln-assets-$([guid]::NewGuid())"
$root = Join-Path $temp $leaf
$assets = Join-Path $root 'assets'
$html = @'
<!doctype html><html><head>
  <script type="module" crossorigin src="/assets/index-abc.js"></script>
  <link rel="stylesheet" crossorigin href="/assets/index-xyz.css">
</head><body><div id="root"></div></body></html>
'@
$files = [ordered]@{
  'index.html' = $html
  'assets/index-abc.js' = 'console.log("溯光")'
  'assets/index-xyz.css' = 'body{margin:0}'
  'assets/lazy.js' = 'export default 42'
}
$passed = 0

function Add-TestEntry($Archive, [string]$Path, [string]$Text) {
  $stream = $Archive.CreateEntry($Path).Open()
  try {
    $bytes = [Text.Encoding]::UTF8.GetBytes($Text)
    $stream.Write($bytes, 0, $bytes.Length)
  } finally { $stream.Dispose() }
}

function Assert-AssetCase([string]$Name, [switch]$Accept, [string]$Page = $html, [string]$Omit,
                          [string]$Add, [string]$Extra = '', [switch]$Changed, [switch]$Cordova) {
  # Keep the two HTML copies identical even when the entry reference itself is unsafe.
  [IO.File]::WriteAllText((Join-Path $root 'index.html'), $Page)
  $buffer = [IO.MemoryStream]::new()
  try {
    $writer = [IO.Compression.ZipArchive]::new($buffer, 'Create', $true)
    try {
      Add-TestEntry $writer 'assets/capacitor.config.json' '{}'
      foreach ($path in $files.Keys) {
        if ($path -ceq $Omit) { continue }
        $text = $files[$path]
        if ($path -ceq 'index.html') { $text = $Page }
        if ($Changed -and $path -ceq 'assets/index-xyz.css') { $text = 'body{margin:1}' }
        Add-TestEntry $writer "assets/public/$path" $text
      }
      if ($Cordova) {
        Add-TestEntry $writer 'assets/public/cordova.js' ''
        Add-TestEntry $writer 'assets/public/cordova_plugins.js' ''
      }
      if ($Add) { Add-TestEntry $writer "assets/public/$Add" $Extra }
    } finally { $writer.Dispose() }
    $buffer.Position = 0
    $zip = [IO.Compression.ZipArchive]::new($buffer, 'Read', $true)
    try {
      $rejected = $false
      try { $result = @(Assert-AndroidAssets -Zip $zip -Root $root) }
      catch {
        if ($Accept) { throw }
        $rejected = $true
      }
      if (!$Accept -and !$rejected) { throw "Expected asset rejection for $Name" }
      if ($Accept -and ($result.Count -ne 1 -or $result[0] -cne 'Verified 4 embedded Vite files.')) {
        throw "Unexpected verification report for $Name"
      }
    } finally { $zip.Dispose() }
  } finally { $buffer.Dispose() }
  $script:passed++
}

New-Item -ItemType Directory -Path $root | Out-Null
try {
  New-Item -ItemType Directory -Path $assets | Out-Null
  foreach ($path in $files.Keys) { [IO.File]::WriteAllText((Join-Path $root $path), $files[$path]) }
  Assert-AssetCase 'Vite module, stylesheet and unreferenced chunk' -Accept
  Assert-AssetCase 'empty Cordova shims' -Accept -Cordova
  Assert-AssetCase 'APK-only entry' -Page ($html.Replace('index-abc.js', 'old.js')) -Add 'assets/old.js' -Extra 'old()'
  Assert-AssetCase 'dist-only entry' -Omit 'assets/index-abc.js'
  Assert-AssetCase 'duplicate with matching bytes' -Add 'assets/index-abc.js' -Extra $files['assets/index-abc.js']
  Assert-AssetCase 'orphaned Vite chunk' -Add 'assets/old.js' -Extra 'old()'
  Assert-AssetCase 'old public root script' -Add 'old.js' -Extra 'old()'
  Assert-AssetCase 'nonempty Cordova shim' -Add 'cordova.js' -Extra 'old()'
  Assert-AssetCase 'nonempty Cordova plugin list' -Add 'cordova_plugins.js' -Extra 'old()'
  Assert-AssetCase 'different bytes at identical length' -Changed
  Assert-AssetCase 'remote module' -Page ($html.Replace('/assets/index-abc.js', 'https://example.invalid/old.js'))
  Assert-AssetCase 'traversing module' -Page ($html.Replace('/assets/index-abc.js', '/assets/../assets/index-abc.js'))
  Assert-AssetCase 'different filename case' -Page ($html.Replace('index-abc.js', 'Index-abc.js'))
  Assert-AssetCase 'missing lazy chunk' -Omit 'assets/lazy.js'
  Assert-AssetCase 'mixed-case external source' -Page ($html.Replace('<body>', '<body><img SrC="https://example.invalid/i">'))
  Assert-AssetCase 'unquoted external source' -Page ($html.Replace('<body>', '<body><img src=https://example.invalid/i>'))
  Write-Output "Passed $passed Android asset checks."
} finally {
  $expected = [IO.Path]::GetFullPath((Join-Path $temp $leaf))
  if ((Resolve-Path -LiteralPath $root).ProviderPath -cne $expected -or
      (Get-Item -LiteralPath $root).LinkType -or
      ((Test-Path -LiteralPath $assets) -and (Get-Item -LiteralPath $assets).LinkType)) {
    throw 'Unexpected synthetic asset directory. Cleanup refused.'
  }
  foreach ($path in $files.Keys) {
    $file = Join-Path $root $path
    if (Test-Path -LiteralPath $file -PathType Leaf) { Remove-Item -LiteralPath $file }
  }
  if (Test-Path -LiteralPath $assets -PathType Container) { [IO.Directory]::Delete($assets) }
  [IO.Directory]::Delete($root)
}
