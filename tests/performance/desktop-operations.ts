// A small Windows rehearsal, not the AC32 timing distribution. Independent
// contexts share one disposable account but have independent local storage.
import { randomUUID } from 'node:crypto'
import { withDesktopWorkload } from './desktop-host.ts'
import { prepareDraft } from './desktop-draft.ts'
import { beginRetry } from './desktop-retry.ts'
import { beginUpload, uploadBytes, uploadBytesPerSecond } from './desktop-upload.ts'
import type { Organizer } from './desktop-organizer.ts'

async function main() {
  const scenario = process.argv[4] ?? 'weak-retry'
  if (process.platform !== 'win32' || process.argv.length > 5 ||
    (scenario !== 'weak-retry' && scenario !== 'large-upload' && scenario !== 'offline-organizer' && scenario !== 'combined') ||
    process.argv[2] !== '--exclusive-synthetic' || process.argv[3] !== '--rehearse') {
    console.error('Reserve the Windows synthetic recovery slot and use --exclusive-synthetic --rehearse.')
    process.exitCode = 2
    return
  }
  const controller = new AbortController()
  const stop = () => controller.abort()
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)])
  const scope = 'G34 Windows Edge loopback rehearsal only'
  const samples: object[] = []
  let stage = 'load'
  let finished = false
  function mark(name: string) { stage = name }
  try {
    const details = await withDesktopWorkload(signal, async work => {
      const wants = (kind: string) => scenario === kind || scenario === 'combined'
      const retry = wants('weak-retry') && await work.background(signal)
      const organizer = wants('offline-organizer') && await work.background(signal)
      const upload = wants('large-upload') && await work.background(signal)
      const page = await work.restart(signal)
      const marker = '合成-' + randomUUID().slice(0, 8)
      const tasks: { kind: string, job: Organizer }[] = []
      const step = () => AbortSignal.any([signal, AbortSignal.timeout(15_000)])
      const deadline = setTimeout(stop, 30_000)
      try {
        // Hold the receipt before the organizer, and pace the upload last.
        // The receiving transaction can hold the account lock until EOF.
        if (retry) {
          mark('prepare-retry')
          tasks.push({ kind: 'retry', job: await beginRetry(retry, marker + '-回执', signal) })
        }
        if (organizer) {
          mark('prepare-organizer')
          if (!work.organizer) throw new Error('G34_ORGANIZER_MISSING')
          tasks.push({ kind: 'organizer', job: await work.organizer.beginOrganizer(organizer, marker + '-整理', signal) })
        }
        if (upload) {
          mark('prepare-upload')
          tasks.push({ kind: 'upload', job: await beginUpload(upload, marker + '-附件', signal) })
        }
        clearTimeout(deadline)
        const active = () => tasks.length === (scenario === 'combined' ? 3 : 1) && tasks.every(t => t.job.active())
        mark('prepare-draft')
        const act = await prepareDraft(page, marker + '-前台', active, step(), mark)
        for (const action of ['input', 'switch', 'save'] as const) {
          mark(action)
          const t = performance.now()
          const result = await act(action, step())
          const elapsedMs = Math.round(performance.now() - t)
          samples.push({ action, elapsedMs, ...result })
          if (!result.active || !result.textIntact || !result.focusIntact || (action === 'save' && !result.saved)) {
            throw new Error('G34_DRAFT_INCOMPLETE')
          }
        }
      } finally {
        clearTimeout(deadline)
        const last = stage
        let failed = ''
        for (const { kind, job } of tasks.reverse()) {
          try { await job.finish(step()) } catch { failed ||= 'finish-' + kind }
        }
        if (failed) {
          mark(failed)
          throw new Error('G34_BACKGROUND_FINISH')
        }
        finished = tasks.length === (scenario === 'combined' ? 3 : 1)
        mark(last)
      }
      mark('cleanup')
      return { browser: work.browserVersion, ...(upload && { uploadBytes, uploadBytesPerSecond }),
        ...(work.organizer && { adapter: work.organizer.revision }) }
    }, mark, scenario === 'weak-retry' ? true : scenario)
    signal.throwIfAborted()
    console.log(JSON.stringify({ scope, scenario, ...details, finished, samples }))
  } catch (error) {
    const failure = error instanceof Error && /^G34_[A-Z_]+$/.test(error.message) ? error.message : 'G34_INCOMPLETE'
    console.error(JSON.stringify({ scope, scenario, stage, failure, finished, samples }))
    process.exitCode = 1
  } finally {
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
  }
}
if (import.meta.main) await main()
