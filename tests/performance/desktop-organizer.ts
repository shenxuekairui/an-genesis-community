// G34 operations only. Create once for the disposable desktop-host HTTPS API
// after seeding. Never install on the seed server, query baseline or a live app.
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual as same } from 'node:util'
import type { Page, Request } from '@playwright/test'
import { Check } from '@sinclair/typebox/value'
import { session } from '../../contracts/core.ts'
import { modelJob } from '../../contracts/model-job.ts'
import { modelPreview, type PreviewRequest, type RenderedInputs } from '../../contracts/model-preview.ts'
import { isModelSuggestions } from '../../contracts/model-suggestions.ts'
import type { RecordDetail } from '../../contracts/records.ts'
import { createDeployments } from '../../server/src/ai/deployments.ts'
import { testHostname } from '../core/fixed-test-tls.ts'
import {
  budget, button, chooseMaterial, createMaterial, desk, observation, read, readPreferences, requireStep,
  response, settings, type Budget,
} from './desktop-organizer-ui.ts'

export type Organizer = { active(): boolean, finish(signal: AbortSignal): Promise<void> }
const revision = 'g34-offline-1'

function latch() {
  let open!: () => void
  const promise = new Promise<void>(resolve => { open = resolve })
  return { promise, open }
}

// The pause is inside the adapter, after the server reserves the real job
// and rechecks permission. No HTTP exchange or result is intercepted.
function attempt(context: string) {
  const expected = { context, items: [{ kind: 'text', text: observation }] }
  const entered = latch(), released = latch()
  let armed = false, waiting = false, stopped = false, approved = false
  let calls = 0, completed = 0
  function abort() {
    stopped = true
    entered.open()
    released.open()
  }
  function active() {
    return waiting && calls === 1 && !approved && !stopped
  }
  async function adapter(input: RenderedInputs, signal: AbortSignal) {
    if (++calls !== 1 || !armed || stopped || signal.aborted || !same(input, expected)) {
      abort()
      throw new Error('G34_ORGANIZER_INPUT')
    }
    signal.addEventListener('abort', abort, { once: true })
    waiting = true
    entered.open()
    try {
      await released.promise
      requireStep(!stopped && !signal.aborted && approved && calls === 1)
      completed++
      return JSON.stringify({
        transcript: observation,
        suggestions: [{ role: 'observation', inputIndices: [0], value: observation, uncertain: false, reason: '原文' }],
      })
    } finally {
      waiting = false
      signal.removeEventListener('abort', abort)
    }
  }
  return {
    expected, active, adapter, abort,
    arm() { requireStep(!calls && !stopped); armed = true },
    async started(left: Budget) {
      const timer = setTimeout(abort, left().timeout)
      try { await entered.promise } finally { clearTimeout(timer) }
      requireStep(active())
    },
    complete() { requireStep(active()); approved = true; released.open() },
    done() { return !stopped && !waiting && calls === 1 && completed === 1 },
  }
}

async function checkJob(page: Page, origin: string, modelId: string, jobId: string,
  expected: 'running' | 'succeeded', left: Budget) {
  const job = await read(page, origin, 'jobs/' + jobId, left)
  requireStep(Check(modelJob, job) && job.jobId === jobId && job.modelId === modelId &&
    job.status === expected && !job.retryOf)
}

async function submit(page: Page, origin: string, scope: PreviewRequest, gate: ReturnType<typeof attempt>, left: Budget) {
  const area = desk(page)
  const [preview] = await Promise.all([
    response(page, origin, 'ai/previews', left), button(area, '预览发送内容').click(left()),
  ])
  requireStep(preview.status() === 200 && same(preview.request().postDataJSON(), scope))
  const ticket: unknown = await preview.json()
  requireStep(Check(modelPreview, ticket) && ticket.modelId === scope.modelId && same(ticket.renderedInputs, gate.expected))
  const panel = area.getByRole('region', { name: '发送预览', exact: true })
  await panel.getByText(observation, { exact: true }).waitFor(left())
  await panel.getByText(scope.context, { exact: true }).waitFor(left())
  gate.arm()
  const [posted] = await Promise.all([
    response(page, origin, 'ai/jobs', left), button(panel, '确认发送给模型').click(left()),
  ])
  requireStep(posted.status() === 202 && same(posted.request().postDataJSON(),
    { previewId: ticket.previewId, scopeDigest: ticket.scopeDigest }))
  const job: unknown = await posted.json()
  requireStep(Check(modelJob, job) && job.modelId === scope.modelId && !job.retryOf && job.status === 'running')
  const card = area.getByRole('article').filter({ hasText: job.jobId })
  await card.getByRole('heading', { name: '正在整理', exact: true }).waitFor(left())
  await gate.started(left)
  await checkJob(page, origin, scope.modelId, job.jobId, 'running', left)
  return { jobId: job.jobId, card }
}

async function collect(page: Page, origin: string, task: Awaited<ReturnType<typeof submit>>,
  scope: PreviewRequest, gate: ReturnType<typeof attempt>, left: Budget) {
  const { jobId, card } = task
  // Let the production job card poll and request its own review, once.
  const review = response(page, origin, 'ai/jobs/' + jobId + '/review', left)
  gate.complete()
  const reply = await review
  requireStep(reply.status() === 200 && same(reply.request().postDataJSON(), scope))
  const result: unknown = await reply.json()
  requireStep(isModelSuggestions(result, scope) && result.transcript === observation && result.suggestions.length === 1)
  const [item] = result.suggestions
  requireStep(item && item.role === 'observation' && item.value === observation && !item.uncertain &&
    !item.targetRef && same(item.sourceRefs, scope.sourceRefs))
  await card.getByRole('heading', { name: '整理完成', exact: true }).waitFor(left())
  await button(card, '对照原文逐项复核').waitFor(left())
  await checkJob(page, origin, scope.modelId, jobId, 'succeeded', left)
  requireStep(gate.done())
}

// Pass the exact local desktop-host origin and work.matchesPrimary. Each
// factory owns a fresh model identifier. Even another disposable host with
// the same hostname cannot supply the required catalog or account.
export function desktopOrganizer(origin: string, matchesPrimary: (session: unknown) => boolean) {
  const url = new URL(origin)
  requireStep(origin === 'https://' + testHostname + ':' + url.port && Number(url.port) > 1023)
  const modelId = 'g34.offline.' + randomUUID()
  const model = { modelId, name: '合成文字整理', service: 'G34 本机离线替身', text: true, vision: false }
  let current: ReturnType<typeof attempt> | undefined
  let material: RecordDetail | undefined
  let invalid = false
  const deployments = createDeployments([{
    model, revision,
    async adapter(input, signal) {
      if (!current) {
        invalid = true
        throw new Error('G34_ORGANIZER_IDLE')
      }
      return current.adapter(input, signal)
    },
  }])
  // The schedule permits at most 100 rounds each of organizer and combined.
  // No other model or adapter is registered in this one-use test process.
  const options = { deployments, modelLimits: { timeoutMs: 90_000, perMinute: 200 } }

  async function beginOrganizer(page: Page, marker: string, signal: AbortSignal): Promise<Organizer> {
    const left = budget(signal)
    left()
    requireStep(!current && !invalid && page.url() === origin + '/' && marker.trim() &&
      marker.length <= 1024 && !/[\p{Cc}\p{Cs}]/u.test(marker))
    // Do not send the foreground text, even to the local substitute.
    const context = 'G34 合成观察 ' + createHash('sha256').update(marker).digest('hex').slice(0, 24)
    const gate = attempt(context)
    current = gate
    let control: ReturnType<typeof settings> | undefined
    let finishing = false
    const writes: string[] = []
    const observe = (request: Request) => {
      if (request.method() === 'GET' || request.method() === 'HEAD') return
      const uri = new URL(request.url())
      writes.push(request.method() + ' ' + uri.pathname)
    }
    const start = ['PATCH /api/v1/preferences', 'POST /api/v1/ai/previews', 'POST /api/v1/ai/jobs']
    const active = () => current === gate && !finishing && !invalid && !signal.aborted && !page.isClosed() &&
      gate.active() && same(writes, start)
    page.once('close', gate.abort)
    signal.addEventListener('abort', gate.abort, { once: true })

    async function cleanup() {
      gate.abort()
      try {
        await control?.restore()
      } catch {
        invalid = true
        throw new Error('G34_ORGANIZER_RESTORE')
      } finally {
        page.off('request', observe)
        page.off('close', gate.abort)
        signal.removeEventListener('abort', gate.abort)
        current = undefined
      }
    }

    try {
      const owner = await read(page, origin, 'session', left)
      requireStep(Check(session, owner) && !owner.aiEnabled && matchesPrimary(owner))
      requireStep(same(await read(page, origin, 'models', left), { items: [model] }))
      const initial = await readPreferences(page, origin, left)
      requireStep(!initial.aiEnabled && initial.textModelId === null && initial.visionModelId === null)
      material ??= await createMaterial(page, origin, left)
      const original = material
      const path = 'records/' + original.recordId
      requireStep(same(await read(page, origin, path, left), original))
      page.on('request', observe)
      control = settings(page, origin, modelId, initial, owner)
      await control.enable(left)
      const source = await chooseMaterial(page, original, context, left)
      const scope = { modelId, context, sourceRefs: [source], targetVersions: [] }
      const task = await submit(page, origin, scope, gate, left)
      left()
      requireStep(active())

      async function finish(stop: AbortSignal) {
        requireStep(!finishing && current === gate)
        const pending = active()
        finishing = true
        const remaining = budget(stop)
        stop.addEventListener('abort', gate.abort, { once: true })
        try {
          remaining()
          requireStep(pending)
          await collect(page, origin, task, scope, gate, remaining)
          requireStep(same(await read(page, origin, path, remaining), original))
        } catch {
          throw new Error('G34_ORGANIZER_RESULT')
        } finally {
          stop.removeEventListener('abort', gate.abort)
          await cleanup()
        }
        // The review is read-only. No record, adoption, retry, rejection or
        // other extra mutation may occur between setup and restoration.
        requireStep(same(writes, [...start, 'POST /api/v1/ai/jobs/' + task.jobId + '/review', start[0]]))
        stop.throwIfAborted()
      }
      return { active, finish }
    } catch {
      await cleanup()
      throw new Error('G34_ORGANIZER_PREPARE')
    }
  }
  return { options, revision, beginOrganizer }
}
