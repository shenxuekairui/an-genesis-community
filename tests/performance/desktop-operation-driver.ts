// One disposable loopback host, four isolated sessions. The scheduler owns
// the separate 15 s clocks for preparation, each action and the entire finish.
import { randomUUID } from 'node:crypto'
import type { Page } from '@playwright/test'
import { testHostname } from '../core/fixed-test-tls.ts'
import { prepareDraft } from './desktop-draft.ts'
import type { DesktopWorkload } from './desktop-host.ts'
import type { Organizer } from './desktop-organizer.ts'
import { beginRetry } from './desktop-retry.ts'
import { beginUpload } from './desktop-upload.ts'
import type { OperationDriver } from './measure.ts'

type Scenario = Parameters<OperationDriver['prepare']>[0]
type Action = Awaited<ReturnType<OperationDriver['prepare']>>
type Round = {
  scenario: Scenario
  jobs: { name: string, page: Page, job: Organizer }[]
  pending: Promise<unknown> | undefined
  closing: boolean
  failed: boolean
  saved: boolean
}

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('G34_OPERATION_STATE')
}

async function reset(page: Page, home: string, signal: AbortSignal) {
  signal.throwIfAborted()
  check(page.url() === home && (await page.reload())?.ok() && page.url() === home)
  await page.getByText('已准备离线页面', { exact: true }).waitFor()
  const nav = page.getByRole('navigation', { name: '实验手记', exact: true })
  await nav.getByRole('button', { name: '录入', exact: true, pressed: true })
    .and(nav.locator('button:enabled')).waitFor()
  await nav.getByRole('button', { name: '记录与日历', exact: true }).and(nav.locator('button:enabled')).waitFor()
  await page.locator('[data-workspace-state="workbench"] [data-capture-action="manual"]:enabled').waitFor()
  check(!await page.locator('[data-workspace-state="capture"]').count() && page.context().pages().length === 1)
  signal.throwIfAborted()
}

export async function desktopOperationDriver(work: DesktopWorkload, signal: AbortSignal,
  mark: (name: string) => void): Promise<OperationDriver> {
  signal.throwIfAborted()
  const organizer = work.organizer
  check(process.platform === 'win32' && organizer)
  const shutdown = new AbortController()
  const live = AbortSignal.any([signal, shutdown.signal])
  const lanes = [
    { scenario: 'weak-retry', name: 'retry', page: await work.background(live), begin: beginRetry },
    { scenario: 'offline-organizer', name: 'organizer', page: await work.background(live), begin: organizer.beginOrganizer },
    { scenario: 'large-upload', name: 'upload', page: await work.background(live), begin: beginUpload },
  ] as const
  const front = await work.restart(live)
  const pages = [...lanes.map(lane => lane.page), front]
  const home = front.url()
  const { port } = new URL(home)
  check(home === 'https://' + testHostname + ':' + port + '/' && Number(port) > 1023 &&
    new Set(pages.map(page => page.context())).size === 4 &&
    pages.every(page => page.url() === home && page.context().pages().length === 1))

  let current: Round | undefined
  let sequence = 0
  let stage = 'ready'
  function note(name: string) { stage = name; mark(name) }
  function stopFront() { if (!front.isClosed()) void front.close().catch(() => {}) }
  function stopAll() {
    if (!shutdown.signal.aborted) {
      shutdown.abort()
      stopFront()
    }
  }

  // A timed-out Playwright operation can reject after the scheduler has
  // entered finish. Join it before inspecting the list of started jobs.
  async function track<T>(round: Round, run: () => Promise<T>) {
    check(current === round && !round.closing && !round.pending && !round.failed && !round.saved)
    const pending = run()
    round.pending = pending
    try {
      return await pending
    } catch {
      round.failed = true
      throw new Error('G34_OPERATION_FAILED')
    } finally { round.pending = undefined }
  }

  return {
    async prepare(scenario, step) {
      check(!current)
      const round: Round = { scenario, jobs: [], pending: undefined, closing: false, failed: false, saved: false }
      current = round
      return track<Action>(round, async () => {
        const start = AbortSignal.any([live, step])
        const marker = '合成-' + String(++sequence).padStart(2, '0') + '-' + randomUUID().slice(0, 8)
        const requested = lanes.filter(lane => scenario === 'combined' || scenario === lane.scenario)
        check(requested.length === (scenario === 'combined' ? 3 : 1))
        // Only interrupt the job still starting. Previously armed jobs
        // belong to finish, with its own clock. Upload takes the lock last.
        for (const lane of requested) {
          start.throwIfAborted()
          note('prepare-' + lane.name)
          const setup = new AbortController()
          const cancel = () => setup.abort()
          start.addEventListener('abort', cancel, { once: true })
          try {
            const job = await lane.begin(lane.page, marker + '-' + lane.name, AbortSignal.any([live, setup.signal]))
            round.jobs.push({ name: lane.name, page: lane.page, job })
          } finally { start.removeEventListener('abort', cancel) }
        }
        const active = () => round.jobs.length === requested.length && round.jobs.every(({ job }) => job.active())
        start.throwIfAborted()
        note('prepare-draft')
        check(active())
        start.addEventListener('abort', stopFront, { once: true })
        let act: Action
        try {
          act = await prepareDraft(front, marker + '-前台', active, start, note)
          start.throwIfAborted()
          check(active())
        } finally { start.removeEventListener('abort', stopFront) }
        return (action, deadline) => track(round, async () => {
          note(action)
          const during = AbortSignal.any([live, deadline])
          during.throwIfAborted()
          during.addEventListener('abort', stopFront, { once: true })
          try {
            const result = await act(action, during)
            during.throwIfAborted()
            round.failed = !result.active || !result.focusIntact || !result.textIntact || (action === 'save' && !result.saved)
            round.saved = action === 'save' && !round.failed
            return result
          } finally { during.removeEventListener('abort', stopFront) }
        })
      })
    },
    async finish(scenario, step) {
      const round = current
      check(round && !round.closing && scenario === round.scenario)
      round.closing = true
      const last = stage
      const end = AbortSignal.any([live, step])
      end.addEventListener('abort', stopAll, { once: true })
      try {
        if (end.aborted) stopAll()
        await round.pending?.catch(() => {})
        let failure = ''
        const reverse = round.jobs.toReversed()
        for (const { name, job } of reverse) {
          note('finish-' + name)
          try {
            await job.finish(end)
            check(!job.active())
          } catch { failure ||= 'finish-' + name }
        }
        if (failure) note(failure)
        check(!failure && !end.aborted)
        // Never reload over a failed or incomplete foreground edit. The
        // scheduler stops here and the host disposes these isolated pages.
        if (!round.saved) { note(last); return }
        for (const { name, page } of [...reverse, { name: 'draft', page: front }]) {
          note('reset-' + name)
          await reset(page, home, end)
        }
        current = undefined
      } catch {
        stopAll()
        throw new Error('G34_OPERATION_FINISH')
      } finally { end.removeEventListener('abort', stopAll) }
    },
  }
}
