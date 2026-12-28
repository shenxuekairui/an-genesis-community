import { expect, test } from 'vitest'
import { assertManifestVersion, assertUpgrade, parseApkEvidence } from '../../../infra/mobile/apk-pair.ts'

const packageName = 'org.angenesis.eln.debug'
const signer = 'A1b2'.repeat(16)
const previousHash = 'D3e4'.repeat(16)
const candidateHash = 'f567'.repeat(16)
const cert = 'Signer #1 certificate SHA-256 digest: ' + signer
const v2 = 'Verified using v2 scheme (APK Signature Scheme v2): true'
const verified = [
  'Verifies',
  'Verified using v1 scheme (JAR signing): false',
  v2,
  'Verified using v3 scheme (APK Signature Scheme v3): false',
  'Number of signers: 1',
  cert,
  'Signer #1 public key SHA-256 digest: ' + 'b'.repeat(64),
].join('\r\n') + '\r\n'

function badging(version: string, name: string = packageName) {
  return `package: name='${name}' versionCode='${version}' versionName='0.1.0-debug' platformBuildVersionName='16'\nsdkVersion:'24'\n`
}

test('reads the certificate rather than the public key and compares version codes numerically', () => {
  const previous = parseApkEvidence(badging('9'), verified, previousHash)
  const candidate = parseApkEvidence(badging('10'), verified.replaceAll('\r\n', '\n'), candidateHash)
  expect(previous).toStrictEqual({
    packageName, versionCode: 9, versionName: '0.1.0-debug',
    signer: signer.toLowerCase(), sha256: previousHash.toLowerCase(),
  })
  expect(candidate.versionCode).toBe(10)
  expect(() => assertUpgrade(previous, candidate)).not.toThrow()
})

test('rejects a different package, a lookalike package and ambiguous package evidence', () => {
  for (const input of [
    badging('1', 'org.angenesis.eln'), badging('1', packageName + '.other'),
    badging('1', packageName.replaceAll('.', 'x')), badging('1') + badging('2'),
    badging('1') + badging('1'),
  ]) expect(() => parseApkEvidence(input, verified, previousHash)).toThrow()
})

test('rejects a high version word in badging even if the low version increases', () => {
  const high = badging('14').replace(' platformBuildVersionName', " versionCodeMajor='1' platformBuildVersionName")
  expect(() => parseApkEvidence(high, verified, previousHash)).toThrow('INVALID_APK_EVIDENCE')
})

test('checks the binary manifest since badging can omit the high version word', () => {
  const header = '  E: manifest (line=1)\n'
  const low = '    A: http://schemas.android.com/apk/res/android:versionCode(0x0101021b)=14\n'
  const high = '    A: http://schemas.android.com/apk/res/android:versionCodeMajor(0x01010576)='
  expect(() => assertManifestVersion(header + low, 14)).not.toThrow()
  expect(() => assertManifestVersion(header + low + high + '0', 14)).not.toThrow()
  for (const bad of [header, low, header + low + low, header + low + high + '1',
    header + low + high + '0\n' + high + '0', header + low + high + '0x1',
    header + low + high.replace('versionCodeMajor', 'unknown') + '1',
  ]) expect(() => assertManifestVersion(bad, 14)).toThrow('INVALID_MANIFEST_VERSION')
  expect(() => assertManifestVersion(header + low, 13)).toThrow('INVALID_MANIFEST_VERSION')
})

test('rejects malformed or unsafe version codes', () => {
  for (const version of ['', '-1', '1.5', '1e2', '2junk', '9007199254740993']) {
    expect(() => parseApkEvidence(badging(version), verified, previousHash)).toThrow()
  }
})

test('requires positive v2 verification and one unambiguous signer', () => {
  for (const report of [
    verified.replace('Verifies', 'DOES NOT VERIFY'),
    verified.replace(v2, v2.replace('true', 'false')),
    verified.replace('Number of signers: 1', 'Number of signers: 2'),
    verified + 'Number of signers: 1\n',
    verified + cert + '\n',
    verified + cert.replace('#1', '#2') + '\n',
    verified.replace(cert, ''),
  ]) expect(() => parseApkEvidence(badging('1'), report, previousHash)).toThrow()
})

test('does not accept partial or non-hex certificate and artifact digests', () => {
  for (const digest of ['a'.repeat(63), 'a'.repeat(65), 'g'.repeat(64)]) {
    expect(() => parseApkEvidence(badging('1'), verified.replace(signer, digest), previousHash)).toThrow()
    expect(() => parseApkEvidence(badging('1'), verified, digest)).toThrow()
  }
})

test('rejects a wrong certificate, another package, unchanged bytes, same version and downgrade independently', () => {
  const previous = parseApkEvidence(badging('9'), verified, previousHash)
  const candidate = parseApkEvidence(badging('10'), verified, candidateHash)
  for (const change of [
    { signer: 'c'.repeat(64) }, { packageName: 'org.angenesis.eln' }, { sha256: previous.sha256 },
    { versionCode: 9 }, { versionCode: 8 },
  ]) expect(() => assertUpgrade(previous, { ...candidate, ...change })).toThrow()
})
