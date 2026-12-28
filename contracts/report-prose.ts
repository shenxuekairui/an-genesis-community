import { Type as T, type Static } from '@sinclair/typebox'
import { Check, Equal } from '@sinclair/typebox/value'
import { modelOption, renderedInputs, type RenderedInputs } from './model-preview.ts'
import { isSavedReport, reportEdit, reportReceipt, type ReportEdit, type SavedReport } from './report-history.ts'

const closed = { additionalProperties: false }
const count = { minItems: 2, maxItems: renderedInputs.properties.items.maxItems! }
const offset = T.Integer({ minimum: 0, maximum: reportEdit.properties.body.maxLength! })

// The user marks whole sentences or groups of sentences in one contiguous
// passage of the saved body. Offsets are Unicode code points, [start, end).
export const reportProseSelection = T.Object({
  ...reportReceipt.properties,
  ranges: T.Array(T.Object({ start: offset, end: offset }, closed), count),
}, closed)
export type ReportProseSelection = Static<typeof reportProseSelection>

// Only indices and layout instructions can come back. In particular, a model
// cannot supply a number, punctuation within a sentence, or its own connective.
export const reportProsePlan = T.Object({
  parts: T.Array(T.Object({
    index: T.Integer({ minimum: 0, maximum: count.maxItems - 1 }),
    before: T.Union([T.Literal('paragraph'), T.Literal('space'), T.Literal('also')]),
  }, closed), count),
}, closed)
export type ReportProsePlan = Static<typeof reportProsePlan>

export const reportProseRequest = T.Object({
  modelId: modelOption.properties.modelId, selection: reportProseSelection,
}, closed)
export type ReportProseRequest = Static<typeof reportProseRequest>

export function isReportProseRequest(input: unknown): input is ReportProseRequest {
  if (!Check(reportProseRequest, input)) return false
  let previous = 0
  for (const { start, end } of input.selection.ranges) {
    if (start < previous || start >= end) return false
    previous = end
  }
  return true
}

export function isReportProsePlan(input: unknown, size: number): input is ReportProsePlan {
  if (!Check(reportProsePlan, input) || input.parts.length !== size || input.parts[0]!.before !== 'paragraph') return false
  const indices = input.parts.map(part => part.index)
  return new Set(indices).size === size && indices.every(index => index < size)
}

function invalid(): never { throw new Error('INVALID_INPUT') }
function stale(): never { throw new Error('STALE_PREVIEW') }
function rejected(): never { throw new Error('INVALID_MODEL_RESPONSE') }

function decode(raw: string, size: number) {
  if (typeof raw !== 'string' || raw.length > 4096 || new TextEncoder().encode(raw).length > 4096) rejected()
  let plan: unknown
  try { plan = JSON.parse(raw) } catch { rejected() }
  if (!isReportProsePlan(plan, size)) rejected()
  return plan.parts
}

// Keep headings such as “假设：” with their sentence. Check the outside
// boundaries again after ordering so a period cannot join two numbers.
function complete(text: string, following: string | undefined) {
  const end = text.trimEnd()
  if (text === end && following && /[。！？!?”’」』】）]/u.test(following)) return false
  return /[。！？!?][”’」』】）"']*$/u.test(end) ||
    (end.endsWith('.') && (following === undefined || /\s/u.test(following) || end !== text))
}

const citation = /^[^\S\r\n\u2028\u2029]*[（(【\[]\s*[RMA]-[1-9]/u

// Supply the authorized head from history.read(ctx, reportId) at preparation,
// outbound confirmation and review. The host owns K6 consent, job and session
// binding. Only render()'s result is model input. review() never saves or
// adopts a change. After human review the normal report edit still checks CAS.
export function prepareReportProse(head: SavedReport, selection: ReportProseSelection) {
  if (!isSavedReport(head) || !Check(reportProseSelection, selection) ||
      !Check(reportReceipt.properties.version, head.version + 1)) invalid()
  if (selection.reportId !== head.reportId || selection.version !== head.version) stale()
  const pinned = structuredClone(head)
  const points = Array.from(pinned.body)
  const start = selection.ranges[0]!.start
  const prefix = points.slice(0, start).join('')
  const lead = prefix.trimEnd()
  if (lead && (!complete(prefix, points[start]) || citation.test(pinned.body.slice(lead.length)))) invalid()
  // A textarea has one caret position per newline, never one within a CRLF.
  const insideBreak = (at: number) => points[at - 1] === '\r' && points[at] === '\n'
  const texts: string[] = []
  let end = start
  for (const range of selection.ranges) {
    if (range.start < end || range.end <= range.start || range.end > points.length ||
        insideBreak(range.start) || insideBreak(range.end) ||
        points.slice(end, range.start).join('').trim()) invalid()
    const text = points.slice(range.start, range.end).join('')
    if (!complete(text, points[range.end]) || !/[\p{L}\p{N}]/u.test(text) || /\p{Bidi_Control}/u.test(text)) invalid()
    // Do not leave a trailing bracketed citation behind when moving a sentence.
    if (citation.test(points.slice(range.end).join(''))) invalid()
    texts.push(text)
    end = range.end
  }
  const original = points.slice(start, end).join('')
  const suffix = points.slice(end).join('')
  const newline = original.includes('\r\n') ? '\r\n' : '\n'
  const join = { paragraph: newline + newline, space: ' ', also: ' 此外，' }

  function render(current: SavedReport): RenderedInputs {
    if (!Equal(pinned, current)) stale()
    return { context: '', items: texts.map(text => ({ kind: 'text', text })) }
  }

  function review(current: SavedReport, raw: string) {
    if (!Equal(pinned, current)) stale()
    const parts = decode(raw, texts.length)
    const proposed = parts.map(({ index, before }, i) => {
      // A citation starting its own line must not become the previous
      // sentence's trailing reference when the separator is replaced.
      const text = texts[index]!
      if (before === 'space' && citation.test(text)) rejected()
      return (i ? join[before] : '') + text
    }).join('')
    if ((lead && (!complete(prefix, proposed[0]) || citation.test(prefix.slice(lead.length) + proposed))) ||
        !complete(proposed, suffix[0])) rejected()
    const edit: ReportEdit = { baseVersion: pinned.version, body: prefix + proposed + suffix }
    if (!Check(reportEdit, edit)) rejected()
    return { reportId: pinned.reportId, original, proposed, parts, suggestion: proposed === original ? null : edit }
  }

  return { render, review }
}

// Build the candidate locally from the pinned report. Only the approved
// order and separators arrive over the wire. This creates no revision.
export function applyReportProsePlan(head: SavedReport, selection: ReportProseSelection, plan: ReportProsePlan) {
  if (!isReportProsePlan(plan, selection.ranges.length)) rejected()
  return prepareReportProse(head, selection).review(head, JSON.stringify(plan))
}
