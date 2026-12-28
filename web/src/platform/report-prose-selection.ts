import { Check } from '@sinclair/typebox/value'
import { renderedInputs } from '../../../contracts/model-preview.ts'
import {
  isSavedReport, reportReceipt, type ReportReceipt, type SavedReport,
} from '../../../contracts/report-history.ts'
import { countCodePoints, mapDomOffsetToRawOffset } from '../views/quick-note/quick-note-state.ts'

type Area = Pick<HTMLTextAreaElement, 'value' | 'selectionStart' | 'selectionEnd'>
type Result<T> = { ok: true, value: T } | { ok: false, reason: string }
type Range = { start: number, end: number }
export type ReportProseSelection = ReportReceipt & { ranges: Range[] }
export type ReportProseMark = Readonly<ReportReceipt & Omit<Area, 'value'> & { text: string }>

const limit = renderedInputs.properties.items.maxItems!
const stale = '简报或版本已变化，请在最新版正文中重新选择。'
const fail = (reason: string) => ({ ok: false as const, reason })

// Use the editor state for the dirty check. Only the DOM value normalizes newlines.
function editor(head: SavedReport | undefined, draft: string) {
  if (!isSavedReport(head)) return fail('请先读取已保存的简报。')
  if (draft !== head.body) return fail('正文有未保存的修改，请先保存或放弃修改，再选择句群。')
  if (!head.body.trim()) return fail('这版简报还没有正文，请先编辑并保存。')
  if (!Check(reportReceipt.properties.version, head.version + 1)) return fail('简报已达版本上限，无法继续整理。')
  return { ok: true as const, head, display: head.body.replace(/\r\n?/g, '\n') }
}

// Match the report service's sentence boundaries. A dot inside a number is
// not a full stop. Do not infer boundaries with the browser's locale.
function complete(text: string, following: string | undefined) {
  if (following && /[。！？!?”’」』】）]/u.test(following)) return false
  return /[。！？!?][”’」』】）"']*$/u.test(text) ||
    (text.endsWith('.') && (following === undefined || /\s/u.test(following)))
}

// A same-line citation belongs to the preceding sentence even when the
// marked passage starts at the citation, after the author's spaces.
const citation = /^[^\S\r\n\u2028\u2029]*[（(【\[]\s*[RMA]-[1-9]/u
const linked = '请把引文编号和它对应的句子放在同一组。'

function ranges(body: string, display: string, start: number, end: number, cuts: readonly number[]): Result<Range[]> {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
      start < 0 || end > display.length || start >= end) return fail('请拖选一段连续的完整正文。')
  // The user may mark breaks in any order. Never sort or change their array.
  const breaks = [...cuts]
  if (breaks.some(at => !Number.isSafeInteger(at) || at <= start || at >= end) ||
      new Set(breaks).size !== breaks.length) return fail('请在选区内的不同位置分组。')
  const offsets = [start, ...breaks.sort((a, b) => a - b), end]
  if (offsets.some(at => at > 0 && display.codePointAt(at - 1)! > 0xffff)) {
    return fail('选区或分组位置切开了一个字符，请移到表情或文字的前后。')
  }
  const raw = offsets.map(at => mapDomOffsetToRawOffset(body, at))
  const prefix = body.slice(0, raw[0]).trimEnd()
  if (prefix && !complete(prefix, body[prefix.length])) return fail('请从完整句子的开头选起。')
  if (prefix && citation.test(body.slice(prefix.length))) return fail(linked)

  const result: Range[] = []
  let previous = 0, points = 0
  for (let i = 1; i < raw.length; i++) {
    // Leave outer whitespace in place and keep separators out of the sentence
    // groups. No non-whitespace can be skipped, and inner line endings stay raw.
    const part = body.slice(raw[i - 1], raw[i]).trimStart()
    const text = part.trimEnd()
    const left = raw[i]! - part.length, right = left + text.length
    const label = cuts.length ? '第 ' + i + ' 组' : '选区'
    if (!/[\p{L}\p{N}]/u.test(text)) return fail(label + '缺少文字或数字，请调整选择。')
    if (/\p{Bidi_Control}/u.test(text)) return fail('选区含有隐藏的文字方向控制符，请检查原文后重新选择。')
    if (!complete(text, body[right])) {
      return fail(label + '没有完整结束，请选到句末标点和引号之后，避免拆开小数。')
    }
    if (citation.test(body.slice(right))) return fail(linked)
    points += countCodePoints(body.slice(previous, left))
    const size = countCodePoints(text)
    result.push({ start: points, end: points + size })
    points += size
    previous = right
  }
  return { ok: true, value: result }
}

// Capture only a deliberate selection. The mark is local UI state, not a request.
export function markReportProse(head: SavedReport | undefined, draft: string, area: Area): Result<ReportProseMark> {
  const state = editor(head, draft)
  if (!state.ok) return state
  const { value, selectionStart, selectionEnd } = area
  if (state.display !== value) return fail(stale)
  const checked = ranges(state.head.body, value, selectionStart, selectionEnd, [])
  if (!checked.ok) return checked
  const { reportId, version } = state.head
  return { ok: true, value: Object.freeze({
    reportId, version, selectionStart, selectionEnd, text: value.slice(selectionStart, selectionEnd),
  }) }
}

// Cuts are absolute UTF-16 caret positions in the same textarea. Recheck
// against the current saved head and draft before handing off just the pins.
export function reportProseSelection(head: SavedReport | undefined, draft: string, mark: ReportProseMark,
  cuts: readonly number[]): Result<ReportProseSelection> {
  const state = editor(head, draft)
  if (!state.ok) return state
  const { reportId, version, body } = state.head
  const { selectionStart, selectionEnd } = mark
  if (mark.reportId !== reportId || mark.version !== version ||
      state.display.slice(selectionStart, selectionEnd) !== mark.text) return fail(stale)
  if (!cuts.length || cuts.length >= limit) return fail('请手动分成 2 至 ' + limit + ' 个相邻句群。')
  const checked = ranges(body, state.display, selectionStart, selectionEnd, cuts)
  if (!checked.ok) return checked
  return { ok: true, value: { reportId, version, ranges: checked.value } }
}
