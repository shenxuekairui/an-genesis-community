import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, rmdirSync } from 'node:fs'
import { join, resolve } from 'node:path'

export type ApkEvidence = {
  packageName: string, versionCode: number, versionName: string, signer: string, sha256: string,
}
const app = 'org.angenesis.eln.debug'

function digest(value: string) {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/i.test(value)) throw new Error('INVALID_DIGEST')
  return value.toLowerCase()
}

function one(text: string, prefix: string) {
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(line => line.startsWith(prefix))
  if (lines.length !== 1) throw new Error('AMBIGUOUS_APK_METADATA')
  return lines[0]!
}

function validate(row: ApkEvidence) {
  if (row.packageName !== app || !Number.isSafeInteger(row.versionCode) || row.versionCode < 1 ||
      row.versionCode > 2_100_000_000 || !/^[0-9A-Za-z][0-9A-Za-z.+_-]*-debug$/.test(row.versionName)) {
    throw new Error('INVALID_DEBUG_BUILD')
  }
  digest(row.signer)
  digest(row.sha256)
}

// Check the SDK outputs only after both tools have exited successfully.
// A printed certificate on its own is not proof that the APK verifies.
export function parseApkEvidence(badging: string, verified: string, sha256: string): ApkEvidence {
  const line = one(badging, 'package:')
  const meta = /^package: name='([^']+)' versionCode='([1-9][0-9]*)' versionName='([^']+)'(?: (.*))?$/.exec(line)
  const signer = one(verified, 'Signer #1 certificate SHA-256 digest:').split(': ')[1]
  if (!meta || /(?:^|\s)(?:name|versionCode(?:Major)?|versionName|split)=/.test(meta[4] ?? '') ||
      one(verified, 'Verifies') !== 'Verifies' ||
      one(verified, 'Verified using v2 scheme') !== 'Verified using v2 scheme (APK Signature Scheme v2): true' ||
      one(verified, 'Number of signers:') !== 'Number of signers: 1' ||
      verified.split(/\r?\n/).some(item => /^Signer #(?!1 )/.test(item.trim())) ||
      !signer || one(verified, 'Signer #1 certificate SHA-256 digest:') !== 'Signer #1 certificate SHA-256 digest: ' + signer) {
    throw new Error('INVALID_APK_EVIDENCE')
  }
  const result = {
    packageName: meta[1]!, versionCode: Number(meta[2]), versionName: meta[3]!,
    signer: digest(signer), sha256: digest(sha256),
  }
  validate(result)
  return result
}

// Build Tools 36 omits versionCodeMajor in badging. The debug app supports
// only a single 32-bit version, so never infer upgrade order from the low word alone.
export function assertManifestVersion(tree: string, version: number): void {
  const rows = tree.split(/\r?\n/).map(line => line.trim())
  const attr = 'A: http://schemas.android.com/apk/res/android:'
  const low = rows.filter(row => row.includes('(0x0101021b)'))
  const high = rows.filter(row => row.includes('(0x01010576)'))
  if (rows.filter(row => /^E: manifest \(line=\d+\)$/.test(row)).length !== 1 ||
      low.length !== 1 || low[0] !== attr + 'versionCode(0x0101021b)=' + version ||
      high.length > 1 || (high.length && high[0] !== attr + 'versionCodeMajor(0x01010576)=0')) {
    throw new Error('INVALID_MANIFEST_VERSION')
  }
}

export function assertUpgrade(previous: ApkEvidence, candidate: ApkEvidence): void {
  validate(previous)
  validate(candidate)
  if (digest(previous.signer) !== digest(candidate.signer)) throw new Error('SIGNER_CHANGED')
  if (candidate.versionCode <= previous.versionCode) throw new Error('VERSION_NOT_INCREASED')
  if (digest(previous.sha256) === digest(candidate.sha256)) throw new Error('UNCHANGED_APK')
}

const root = resolve(import.meta.dirname, '../..')
const local = join(root, '.local')
const archive = join(local, 'mobile-candidates')

function verifyBytes(file: string, pin: string) {
  const stat = lstatSync(file)
  if (!stat.isFile() || stat.nlink !== 1 || stat.size < 1 || stat.size > 256 * 1024 * 1024 ||
      createHash('sha256').update(readFileSync(file)).digest('hex') !== pin) throw new Error('APK_BYTES_CHANGED')
}

function inspect(file: string, pin: string) {
  const toolchain = join(local, 'toolchain')
  const sdk = join(toolchain, 'sdk', 'build-tools', '36.0.0')
  const jdks = readdirSync(toolchain).filter(name => name.startsWith('jdk-21'))
  if (jdks.length !== 1) throw new Error('EXPECTED_ONE_LOCAL_JDK_21')
  const java = join(toolchain, jdks[0]!, 'bin', 'java.exe')
  const options = { encoding: 'utf8', windowsHide: true, timeout: 60_000 } as const
  verifyBytes(file, pin)
  const verified = execFileSync(java, ['-jar', join(sdk, 'lib', 'apksigner.jar'),
    'verify', '--verbose', '--print-certs', file], options)
  const aapt = join(sdk, 'aapt2.exe')
  const badging = execFileSync(aapt, ['dump', 'badging', file], options)
  const tree = execFileSync(aapt, ['dump', 'xmltree', '--file', 'AndroidManifest.xml', file], options)
  verifyBytes(file, pin)
  const evidence = parseApkEvidence(badging, verified, pin)
  assertManifestVersion(tree, evidence.versionCode)
  return evidence
}

function regularDirectory(path: string) {
  const stat = lstatSync(path)
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('INVALID_ARCHIVE_DIRECTORY')
}

export function inspectUpgrade(first: string, second: string) {
  regularDirectory(local)
  regularDirectory(archive)
  const pin = digest(first)
  const other = digest(second)
  const previous = inspect(join(archive, pin + '.apk'), pin)
  const candidate = inspect(join(archive, other + '.apk'), other)
  assertUpgrade(previous, candidate)
  return { previous, candidate }
}

function run(args: string[]) {
  const [mode, first, second] = args
  if (!first || !((mode === 'freeze' && args.length === 2) || (mode === 'compare' && args.length === 3))) {
    throw new Error('EXPECTED_FREEZE_SHA_OR_COMPARE_TWO_SHAS')
  }
  const pin = digest(first)
  const file = join(archive, pin + '.apk')
  regularDirectory(local)
  if (mode === 'freeze') {
    const build = join(root, 'android/app/build/outputs/apk/debug/app-debug.apk')
    inspect(build, pin)
    mkdirSync(archive, { recursive: true })
    regularDirectory(archive)
    // A new build can replace app-debug.apk between inspection and copy.
    // Verify a private copy before reserving the permanent digest name.
    const stage = mkdtempSync(join(archive, '.freeze-'))
    const copy = join(stage, 'candidate.apk')
    try {
      copyFileSync(build, copy, constants.COPYFILE_EXCL)
      verifyBytes(copy, pin)
      try { copyFileSync(copy, file, constants.COPYFILE_EXCL) }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
    } finally {
      rmSync(copy, { force: true })
      rmdirSync(stage)
    }
    // A prior archive is always re-verified and never replaced.
    return { frozen: inspect(file, pin) }
  }
  return inspectUpgrade(first, second!)
}

if (import.meta.main) console.log(JSON.stringify(run(process.argv.slice(2))))
