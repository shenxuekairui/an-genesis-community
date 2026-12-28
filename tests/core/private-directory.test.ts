import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { createPrivateDirectory } from '../../infra/local/private-directory.ts'

test.runIf(process.platform === 'win32')('a fresh database root inherits only its owner SID without pwsh on PATH', () => {
  const parent = realpathSync.native(mkdtempSync(join(tmpdir(), 'eln-private-test-')))
  const root = join(parent, 'synthetic db')
  const marker = join(root, 'marker')
  try {
    vi.stubEnv('PATH', '')
    createPrivateDirectory(root)
    writeFileSync(marker, 'synthetic', { flag: 'wx' })
    expect(() => createPrivateDirectory(root)).toThrow()
    expect(readFileSync(marker, 'utf8')).toBe('synthetic')
    const tool = join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    // Read back the effective ACL of both objects using an independent OS API.
    execFileSync(tool, ['-NonInteractive', '-NoProfile', '-Command', `
      $ErrorActionPreference='Stop'
      $me=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
      foreach ($path in @($env:TEST_PRIVATE_ROOT,$env:TEST_PRIVATE_FILE)) {
        $acl=if ($path -eq $env:TEST_PRIVATE_ROOT) { [IO.Directory]::GetAccessControl($path) }
          else { [IO.File]::GetAccessControl($path) }
        if ($path -eq $env:TEST_PRIVATE_ROOT -and !$acl.AreAccessRulesProtected) {exit 2}
        $entries=$acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])
        if (!$entries.Count) {exit 3}
        foreach ($rule in $entries) {
          if ($rule.IdentityReference.Value -ne $me -or $rule.AccessControlType -ne 'Allow' -or
            $rule.FileSystemRights -ne 'FullControl') {exit 4}
        }
      }`], { windowsHide: true, env: { ...process.env, TEST_PRIVATE_ROOT: root, TEST_PRIVATE_FILE: marker } })
  } finally {
    vi.unstubAllEnvs()
    rmSync(parent, { recursive: true, force: true })
  }
})
