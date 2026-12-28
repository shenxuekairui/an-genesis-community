#requires -Version 7.0

# Gradle may return success with stale discovery after switching branches.
# Use the checked-out JUnit 4 sources as a lower bound, never a fixed test total.
function Assert-AndroidTestReports([string]$SourceRoot, [string]$ReportRoot) {
  $total = 0
  $suites = 0
  foreach ($source in Get-ChildItem -LiteralPath $SourceRoot -File -Recurse -Filter '*.java') {
    $text = [IO.File]::ReadAllText($source.FullName)
    $minimum = [regex]::Matches($text, '(?m)^\s*@(?:org\.junit\.)?Test\b').Count
    if (!$minimum) { continue }
    $package = [regex]::Match($text, '(?m)^\s*package\s+([\w.]+)\s*;').Groups[1].Value
    if (!$package) { throw "Missing Java test package in $($source.Name)" }
    $name = "$package.$($source.BaseName)"
    $path = Join-Path $ReportRoot "TEST-$name.xml"
    if (!(Test-Path -LiteralPath $path -PathType Leaf)) { throw "Missing JVM test report for $name" }

    $doc = [xml][IO.File]::ReadAllText($path)
    $suite = $doc.DocumentElement
    $cases = $suite.SelectNodes('testcase')
    if ($suite.LocalName -cne 'testsuite' -or $suite.GetAttribute('name') -cne $name -or
        $suite.GetAttribute('tests') -cne [string]$cases.Count -or $cases.Count -lt $minimum -or
        $suite.GetAttribute('failures') -cne '0' -or $suite.GetAttribute('errors') -cne '0' -or
        $suite.GetAttribute('skipped') -cne '0' -or $suite.SelectSingleNode('testcase/*[self::failure or self::error or self::skipped]')) {
      throw "Incomplete or unsuccessful JVM test report for $name (expected at least $minimum cases)"
    }
    foreach ($case in $cases) {
      if ($case.GetAttribute('classname') -cne $name -or !$case.GetAttribute('name')) {
        throw "Unexpected JVM test case for $name"
      }
    }
    $suites++
    $total += $cases.Count
  }
  if (!$suites) { throw 'No Android JVM test sources found.' }
  Write-Output "Verified $total JVM tests across $suites source files."
}
