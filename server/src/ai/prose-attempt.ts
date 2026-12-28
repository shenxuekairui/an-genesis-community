import { isDeepStrictEqual } from 'node:util'
import { Check } from '@sinclair/typebox/value'
import { renderedInputs, type RenderedInputs } from '../../../contracts/model-preview.ts'
import { reportProsePlan, type ReportProsePlan } from '../../../contracts/report-prose.ts'
import { guardedAttempt, type Attempt, type ModelAdapter } from './attempt.ts'

export type ProseAttempt = Attempt<ReportProsePlan>
type Review = (raw: string) => ReportProsePlan

function inspect(raw: string, count: number, review: Review): ProseAttempt {
  const invalid = { status: 'failed', failure: 'invalid_response' } as const
  if (typeof raw !== 'string' || Buffer.byteLength(raw) > 4096) return invalid
  let plan: unknown
  try { plan = JSON.parse(raw) } catch { return invalid }
  if (!Check(reportProsePlan, plan) || plan.parts.length !== count ||
      plan.parts[0]!.before !== 'paragraph' || plan.parts.some(p => p.index >= count) ||
      new Set(plan.parts.map(p => p.index)).size !== count) return invalid

  // The local reviewer checks sentence boundaries, citations and the full
  // saved edition. Its result may also contain private text and an edit.
  try {
    if (!isDeepStrictEqual(review(raw).parts, plan.parts)) return invalid
  } catch (error) {
    return error instanceof Error && error.message === 'STALE_PREVIEW'
      ? { status: 'failed', failure: 'scope_changed' } : invalid
  }
  return { status: 'succeeded', result: { parts: plan.parts } }
}

// Only the already approved text crosses the adapter boundary. Capture the
// count independently of the mutable input and never attach the review result.
export function attemptProse(approved: RenderedInputs, adapter: ModelAdapter, signal: AbortSignal,
  timeoutMs: number, current: () => Promise<boolean>, review: Review, notAfter = Infinity): Promise<ProseAttempt> {
  return guardedAttempt<ReportProsePlan>(() => {
    if (!Check(renderedInputs, approved) || approved.context !== '' || approved.items.length < 2) return null
    const items: RenderedInputs['items'] = []
    for (const part of approved.items) {
      if (!part || part.kind !== 'text' || !part.text.trim() || /[\u0000\p{Cs}\p{Bidi_Control}]/u.test(part.text)) return null
      items.push({ kind: 'text', text: part.text })
    }
    const count = items.length
    return { payload: { context: '', items }, inspect: raw => inspect(raw, count, review) }
  }, adapter, signal, timeoutMs, current, notAfter)
}
