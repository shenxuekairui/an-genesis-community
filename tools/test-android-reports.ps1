#requires -Version 7.0
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/android-reports.ps1"

$root = Join-Path ([IO.Path]::GetTempPath()) "eln-report-$([guid]::NewGuid())"
$source = Join-Path $root 'Example.java'
$report = Join-Path $root 'TEST-demo.Example.xml'
$valid = @"
<testsuite name="demo.Example" tests="2" skipped="0" failures="0" errors="0">
  <testcase name="first" classname="demo.Example"/>
  <testcase name="second" classname="demo.Example"/>
</testsuite>
"@

function Assert-ReportRejected([string]$Expected) {
  try { Assert-AndroidTestReports $root $root | Out-Null }
  catch {
    if ($_.Exception.Message.StartsWith($Expected)) { return }
    throw
  }
  throw "Report must fail with $Expected"
}

New-Item -ItemType Directory -Path $root | Out-Null
try {
  Assert-ReportRejected 'No Android JVM'
  [IO.File]::WriteAllText($source, "package demo;`n@Test public void first() {}`n@org.junit.Test public void second() {}")
  Assert-ReportRejected 'Missing JVM'
  foreach ($bad in @(
    $valid.Replace('tests="2"', 'tests="0"'),
    $valid.Replace('skipped="0"', 'skipped="1"'),
    $valid.Replace('errors="0"', 'errors="1"'),
    $valid.Replace('failures="0"', 'failures="1"'),
    $valid.Replace('name="demo.Example"', 'name="demo.Other"'),
    $valid.Replace('tests="2"', 'tests="1"').Replace('<testcase name="first" classname="demo.Example"/>', ''),
    $valid.Replace('classname="demo.Example"/>', 'classname="demo.Example"><skipped/></testcase>')
  )) {
    [IO.File]::WriteAllText($report, $bad)
    Assert-ReportRejected 'Incomplete'
  }
  [IO.File]::WriteAllText($report, $valid.Replace('classname="demo.Example"', 'classname="demo.Other"'))
  Assert-ReportRejected 'Unexpected JVM'
  [IO.File]::WriteAllText($report, $valid)
  Assert-AndroidTestReports $root $root
} finally {
  foreach ($path in @($source, $report)) {
    if (Test-Path -LiteralPath $path -PathType Leaf) { Remove-Item -LiteralPath $path }
  }
  [IO.Directory]::Delete($root)
}
