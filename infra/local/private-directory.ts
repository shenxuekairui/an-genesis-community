import { execFileSync } from 'node:child_process'
import { lstatSync, mkdirSync, realpathSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

// A child launched by another desktop app may not inherit a PowerShell 7
// installation. Resolve Windows PowerShell from System32, never a project
// directory. No role credentials or database files exist before the ACL.
export function createPrivateDirectory(root: string) {
  const windows = process.env.SystemRoot
  if (!windows || !isAbsolute(windows) || !isAbsolute(root)) throw new Error('Invalid Windows root')
  const bin = join(windows, 'System32')
  mkdirSync(root)
  const info = lstatSync(root)
  if (!info.isDirectory() || info.isSymbolicLink() || realpathSync.native(root) !== root) {
    throw new Error('Unsafe local directory')
  }
  // Replace the DACL on this newly created empty root. Removing inherited
  // rules alone can leave explicit grants on a hosted Windows runner.
  const tool = join(bin, 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  execFileSync(tool, ['-NonInteractive', '-NoProfile', '-Command', `
    $ErrorActionPreference = 'Stop'
    $user = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $acl = [Security.AccessControl.DirectorySecurity]::new()
    $acl.SetAccessRuleProtection($true, $false)
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
      $user, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow'))
    [IO.Directory]::SetAccessControl($env:ELN_NEW_DIRECTORY, $acl)
    $actual = [IO.Directory]::GetAccessControl($env:ELN_NEW_DIRECTORY)
    $rules = $actual.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
    if (!$actual.AreAccessRulesProtected -or $rules.Count -ne 1 -or
        $rules[0].IdentityReference.Value -ne $user.Value -or $rules[0].AccessControlType -ne 'Allow' -or
        $rules[0].FileSystemRights -ne 'FullControl' -or $rules[0].InheritanceFlags -ne 'ContainerInherit, ObjectInherit' -or
        $rules[0].PropagationFlags -ne 'None') { throw 'Private directory permissions not confirmed' }
  `], { windowsHide: true, env: { ...process.env, ELN_NEW_DIRECTORY: root } })
}
