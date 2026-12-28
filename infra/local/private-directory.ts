import { execFileSync } from 'node:child_process'
import { lstatSync, mkdirSync, realpathSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

// A child launched by another desktop app may not inherit a PowerShell 7
// installation. Resolve both Windows tools from System32, never a project
// directory. No role credentials or database files exist before the ACL.
export function createPrivateDirectory(root: string) {
  const windows = process.env.SystemRoot
  if (!windows || !isAbsolute(windows) || !isAbsolute(root)) throw new Error('Invalid Windows root')
  const bin = join(windows, 'System32')
  const row = execFileSync(join(bin, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'],
    { encoding: 'utf8', windowsHide: true }).trim()
  const sid = /,"(S-1-(?:[0-9]+-)+[0-9]+)"$/.exec(row)?.[1]
  if (!sid || /[\r\n]/.test(row)) throw new Error('Cannot identify the Windows user')
  mkdirSync(root)
  const info = lstatSync(root)
  if (!info.isDirectory() || info.isSymbolicLink() || realpathSync.native(root) !== root) {
    throw new Error('Unsafe local directory')
  }
  execFileSync(join(bin, 'icacls.exe'), [root, '/inheritance:r', '/grant:r', '*' + sid + ':(OI)(CI)F'],
    { windowsHide: true })
}
