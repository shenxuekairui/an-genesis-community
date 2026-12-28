// Measure the foreground of a small synthetic profile. Never merge these
// samples with the ten-thousand-row search or with real devices and networks.
import { execFileSync } from 'node:child_process'
import { arch, availableParallelism, release, totalmem } from 'node:os'
import { withDesktopWorkload } from './desktop-host.ts'
import { desktopOperationDriver } from './desktop-operation-driver.ts'
import { uploadBytes, uploadBytesPerSecond } from './desktop-upload.ts'
import { measureLoopbackOperations } from './measure.ts'

function revision() {
  const git = (...argv: string[]) => execFileSync('git', argv, {
    windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
  }).trim()
  const build = git('rev-parse', 'HEAD')
  if (!/^[a-f0-9]{40}$/.test(build) || git('status', '--porcelain')) throw new Error('G34_UNPINNED')
  return build
}

async function main() {
  if (process.platform !== 'win32' || process.argv.length !== 3 || process.argv[2] !== '--exclusive-synthetic') {
    console.error('Reserve the Windows synthetic recovery slot and use --exclusive-synthetic.')
    process.exitCode = 2
    return
  }
  const scope = 'G34 Windows Edge operations, synthetic loopback only'
  const controller = new AbortController()
  const stop = () => controller.abort()
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15 * 60_000)])
  let stage = 'preflight'
  function mark(name: string) {
    stage = /^[a-z][a-z0-9-]{0,47}$/.test(name) ? name : 'operation'
  }
  try {
    const build = revision()
    const started = new Date().toISOString()
    mark('load')
    const output = await withDesktopWorkload(signal, async work => {
      if (!work.organizer || work.fixture.size !== 10) throw new Error('G34_INVALID_PROFILE')
      const driver = await desktopOperationDriver(work, signal, mark)
      const result = await measureLoopbackOperations(driver, signal)
      return {
        scope, build, started, ended: new Date().toISOString(), os: release(), arch: arch(),
        cpuCount: availableParallelism(), ramMiB: Math.round(totalmem() / 1048576),
        node: process.version, browserVersion: work.browserVersion, contexts: 4,
        network: 'HTTPS loopback', uploadBytes, uploadBytesPerSecond, seedRowsPerSpace: 10,
        adapter: work.organizer.revision, externalModels: false, stage, result,
      }
    }, mark, 'operation-series')
    signal.throwIfAborted()
    if (revision() !== build) throw new Error('G34_UNPINNED')
    console.log(JSON.stringify(output))
    const { failures, groups, raw } = output.result
    if (!output.result.completed || failures.length || raw.length !== 120 || groups.length !== 12 ||
        groups.some(row => row.count !== 10 || row.p95 === null)) process.exitCode = 1
  } catch (error) {
    const failure = error instanceof Error && /^G34_[A-Z_]+$/.test(error.message) ? error.message : 'G34_INCOMPLETE'
    console.error(JSON.stringify({ scope, stage, failure }))
    process.exitCode = 1
  } finally {
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
  }
}
if (import.meta.main) await main()
