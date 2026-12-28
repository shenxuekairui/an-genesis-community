import { checkBackup, checkBackupFile } from './backup.ts'
import { frame, pin, sample } from './demo.ts'

export function check(args: string[]) {
  if (args.length === 1 && args[0] === '--demo') {
    const { inventory, original, evidence } = sample()
    const bytes = frame(JSON.stringify(inventory), original)
    return { synthetic: true, ...checkBackup(bytes, pin(bytes), evidence) }
  }
  const [path, bytes, sha256, evidence] = args
  if (args.length < 3 || args.length > 4 || !path?.endsWith('.elnbackup') ||
      !bytes || !/^[1-9][0-9]{0,8}$/.test(bytes) || !sha256 || !/^[a-f0-9]{64}$/.test(sha256) ||
      (evidence !== undefined && !evidence.endsWith('.json'))) {
    return { status: 'failed', code: 'USAGE', usage:
      'node tests/portability/check.ts --demo | <copy.elnbackup> <issuedBytes> <issuedSha256> [evidence.json]' } as const
  }
  return checkBackupFile(path, { bytes: Number(bytes), sha256 }, evidence)
}

if (import.meta.main) {
  const result = check(process.argv.slice(2))
  console.log(JSON.stringify(result))
  if (result.status === 'failed') process.exitCode = result.code === 'USAGE' ? 2 : 1
}
