import { execFileSync } from 'node:child_process'
import { arch, availableParallelism, release, totalmem } from 'node:os'
import { withDesktopWorkload } from './desktop-host.ts'
import { desktopSearch } from './desktop-search.ts'
import { measureLoopback, rehearseDesktop } from './measure.ts'

const git = (...argv: string[]) => execFileSync('git', argv, {
  windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
}).trim()

async function main() {
  const rehearsal = process.argv[3] === '--rehearse'
  if (process.platform !== 'win32' || process.argv.length !== (rehearsal ? 4 : 3) || process.argv[2] !== '--exclusive-synthetic') {
    console.error('Reserve the Windows synthetic recovery slot and use --exclusive-synthetic.')
    process.exitCode = 2
    return
  }
  const controller = new AbortController()
  const stop = () => controller.abort()
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  let stage = 'preflight'
  let step = 'load'
  function mark(name: string) { step = name }
  try {
    if (rehearsal) {
      const result = await withDesktopWorkload(controller.signal, work =>
        rehearseDesktop(work.fixture, desktopSearch(work.restart, mark), controller.signal), mark, true)
      console.log(JSON.stringify({ scope: 'G34 UI rehearsal only', step, ...result }))
      if (result.failure) process.exitCode = 1
      return
    }
    const build = git('rev-parse', 'HEAD')
    if (!/^[a-f0-9]{40}$/.test(build) || git('status', '--porcelain')) throw new Error('UNPINNED')
    const started = new Date().toISOString()
    const start = performance.now()
    stage = 'host'
    const output = await withDesktopWorkload(controller.signal, async work => {
      const loadMs = performance.now() - start
      stage = 'queries'
      const measurements = await measureLoopback(work.fixture, desktopSearch(work.restart, mark), controller.signal)
      stage = 'cleanup'
      return {
        scope: 'G34 local Windows Edge only', build, started, ai: false,
        os: release(), arch: arch(), cpuCount: availableParallelism(), ramMiB: Math.round(totalmem() / 1048576),
        node: process.version, browserVersion: work.browserVersion, concurrency: 1, loadMs,
        network: 'HTTPS loopback', cache: 'cold per category = new Edge context and login, process and database kept',
        primary: work.primary, other: work.other, ...work.metadata, ...measurements, step,
      }
    }, mark)
    stage = 'final-check'
    controller.signal.throwIfAborted()
    if (git('rev-parse', 'HEAD') !== build || git('status', '--porcelain')) throw new Error('UNPINNED')
    console.log(JSON.stringify(output))
    if (!output.withinTarget) process.exitCode = 1
  } catch (error) {
    const failure = error instanceof Error && /^G34_[A-Z_]+$/.test(error.message) ? error.message : 'G34_INCOMPLETE'
    console.error(JSON.stringify({ scope: rehearsal ? 'G34 UI rehearsal only' : 'G34 local Windows Edge only', stage, step, failure }))
    process.exitCode = 1
  } finally {
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
  }
}
if (import.meta.main) await main()
