import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { cluster, type Mode } from './cluster.ts'

// Private per-worktree development credentials. Never install these in the OS trust store.
export function localTls(mode: Mode) {
  const root = join(dirname(cluster(mode).data), 'tls')
  const instance = join(dirname(root), 'public-instance.txt')
  if (!existsSync(instance)) writeFileSync(instance, randomUUID(), { flag: 'wx' })
  const cert = join(root, 'localhost.pem')
  const key = join(root, 'localhost.key')
  if (!existsSync(root)) {
    const git = execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim()
    const openssl = resolve(git, '../../../usr/bin/openssl.exe')
    if (!existsSync(openssl)) throw new Error('Require Git for Windows with OpenSSL')
    mkdirSync(root)
    execFileSync(openssl, ['req', '-x509', '-newkey', 'rsa:3072', '-nodes',
      '-days', '30', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost',
      '-addext', 'basicConstraints=critical,CA:FALSE', '-addext', 'extendedKeyUsage=serverAuth',
      '-out', cert, '-keyout', key], { windowsHide: true, stdio: 'ignore' })
  }
  if (!lstatSync(root).isDirectory() || !lstatSync(cert).isFile() || !lstatSync(key).isFile()) {
    throw new Error('Unsafe TLS directory')
  }
  return { cert: readFileSync(cert), key: readFileSync(key) }
}
