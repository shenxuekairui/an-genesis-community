import { execFileSync, spawnSync } from 'node:child_process'
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createPrivateDirectory } from './private-directory.ts'

export type Mode = 'test' | 'dev'
const project = realpathSync.native(fileURLToPath(new URL('../../', import.meta.url)))
const bin = join(project, 'node_modules/@embedded-postgres/windows-x64/native/bin')
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^PG/i.test(key)))

function directory(path: string, create = false) {
  if (create && !existsSync(path)) mkdirSync(path)
  const stat = lstatSync(path)
  if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync.native(path) !== path) {
    throw new Error('Unsafe local directory')
  }
  return path
}

const secret = () => randomBytes(32).toString('hex')

export function cluster(mode: Mode, create = false) {
  return configure(mode, create)
}

// One disposable destination, with a new cluster identity and its own port.
// No caller chooses the directory. Only this invocation may clean it up.
export async function withRecoveryCluster(work: (target: ReturnType<typeof cluster>) => Promise<void>) {
  const drill = randomUUID()
  const target = configure('test', true, drill)
  const root = join(project, '.local', 'pg17-recovery-' + drill)
  if (!target.control('start')) throw new Error('Unexpected recovery process')
  try {
    await work(target)
  } finally {
    target.control('stop')
    const checked = configure('test', false, drill)
    if (checked.id !== target.id || checked.data !== join(root, 'data') || directory(root) !== root) {
      throw new Error('Recovery instance changed')
    }
    rmSync(root, { recursive: true })
  }
}

function configure(mode: Mode, create: boolean, drill?: string) {
  if (mode !== 'test' && mode !== 'dev') throw new Error('Unknown environment')
  if (resolve('.') !== project) throw new Error('Run from project root')
  const branch = execFileSync('git', ['branch', '--show-current'], { encoding: 'utf8' }).trim()
  if (!['main', 'codex/integration', 'codex/antigravity'].includes(branch)) throw new Error('Unexpected branch')
  const defaultPort = (drill ? 55451 : mode === 'test' ? 55431 : 55441) + Number(branch === 'codex/antigravity')
  // The usual ports are in the Windows dynamic client range. Keep the same
  // verified instance and lock, changing only this test run's listen socket.
  const port = mode === 'test' && process.env.ELN_TEST_LOW_PORT === '1' ? defaultPort - 20000 : defaultPort
  const parent = directory(join(project, '.local'), create)
  const root = join(parent, 'pg17-' + (drill ? 'recovery-' + drill : mode))
  if (drill && (mode !== 'test' || (create && existsSync(root)))) throw new Error('Unsafe recovery instance')
  const marker = join(root, 'instance.json')
  const data = join(root, 'data')
  const blobs = join(root, 'blobs')
  const database = 'eln_' + mode
  if (create && !existsSync(root)) {
    createPrivateDirectory(root)
    const admin = secret()
    const passwordFile = join(root, 'init.password')
    writeFileSync(passwordFile, admin, { flag: 'wx' })
    try {
      execFileSync(join(bin, 'initdb.exe'), ['-D', data, '-U', 'eln_owner', '--pwfile=' + passwordFile,
        '--auth=scram-sha-256', '--encoding=UTF8', '--locale=C', '--data-checksums'], { env, windowsHide: true })
    } finally {
      unlinkSync(passwordFile)
    }
    directory(blobs, true)
    const id = secret()
    writeFileSync(join(blobs, '.instance'), id, { flag: 'wx' })
    writeFileSync(marker, JSON.stringify({ root, database, port: defaultPort, admin, app: secret(), id }), { flag: 'wx' })
  }
  for (const path of [root, data, blobs]) directory(path)
  if (!lstatSync(marker).isFile()) throw new Error('Missing instance marker')
  const state = JSON.parse(readFileSync(marker, 'utf8'))
  if (state.root !== root || state.database !== database || state.port !== defaultPort ||
    ![state.admin, state.app, state.id].every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value))) {
    throw new Error('Wrong instance marker')
  }
  const stamp = join(blobs, '.instance')
  if (!lstatSync(stamp).isFile() || readFileSync(stamp, 'utf8') !== state.id) throw new Error('Wrong blob root')
  const config = {
    host: '127.0.0.1', port, database, ssl: false, options: '-c timezone=UTC',
    connectionTimeoutMillis: 5000, application_name: 'eln-' + mode,
  }
  return {
    data, blobs, mode, defaultPort, id: String(state.id),
    owner: { ...config, user: 'eln_owner', password: String(state.admin) },
    identity: { ...config, user: 'eln_identity',
      password: createHmac('sha256', state.admin).update('eln_identity').digest('hex') },
    app: { ...config, user: 'eln_app', password: String(state.app) },
    control(action: 'start' | 'stop' | 'interrupt') {
      if (action === 'interrupt' && !drill) throw new Error('Only disposable recovery clusters support interruption')
      const ctl = join(bin, 'pg_ctl.exe')
      const status = spawnSync(ctl, ['-D', data, 'status'], { env, windowsHide: true }).status
      if (status !== 0 && status !== 3) throw new Error('Cannot check PostgreSQL status')
      if ((action === 'start') === (status === 0)) return false
      const args = action === 'start'
        ? ['-l', join(root, 'postgres.log'), '-o',
          '-h 127.0.0.1 -p ' + port + ' -c log_min_error_statement=panic -c log_parameter_max_length_on_error=0']
        : ['-m', action === 'interrupt' ? 'immediate' : 'fast']
      execFileSync(ctl, ['-D', data, '-w', action === 'interrupt' ? 'stop' : action, ...args],
        { env, windowsHide: true, stdio: 'inherit' })
      return true
    },
  }
}
