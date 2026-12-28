import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'

// Ephemeral test-only credentials. Neither PEM block touches disk or logs.
export const testHostname = 'notebook.eln.test'
export function trialTls() {
  const git = execFileSync('git', ['--exec-path'], { encoding: 'utf8', windowsHide: true }).trim()
  const openssl = process.platform === 'win32' ? resolve(git, '../../../usr/bin/openssl.exe') : 'openssl'
  const pem = execFileSync(openssl, ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-nodes', '-days', '1', '-subj', '/CN=' + testHostname, '-addext', 'subjectAltName=DNS:' + testHostname,
    '-addext', 'basicConstraints=critical,CA:FALSE', '-addext', 'extendedKeyUsage=serverAuth',
    '-out', '-', '-keyout', '-'], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8' })
  const key = pem.match(/-----BEGIN PRIVATE KEY-----[\s\S]*?-----END PRIVATE KEY-----/)?.[0]
  const cert = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/)?.[0]
  if (!key || !cert) throw new Error('Cannot prepare ephemeral synthetic TLS')
  return { key: Buffer.from(key), cert: Buffer.from(cert) }
}
