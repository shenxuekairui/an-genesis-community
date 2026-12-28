import { Equal } from '@sinclair/typebox/value'
import type { ModelTarget, SelectedSource } from '../../../../contracts/model-preview.ts'
import type { ModelSuggestion } from '../../../../contracts/model-suggestions.ts'
import type { ReviewBoard, ReviewRow, decisions, destinations } from './review.ts'

export type ReviewEdit = Readonly<{
  route: keyof typeof destinations
  reason: string
  correction: string
}>
export type ReviewAction = keyof typeof decisions
export type ReviewDecision = Readonly<{
  id: string
  role: ModelSuggestion['role']
  action: ReviewAction
  route?: ReviewEdit['route']
  correction?: string
  reason?: string
  sourceRefs: readonly SelectedSource[]
  targetRef?: ModelTarget
}>

// Cursor, local choices and unfinished edits only. Nothing here is a record
// write or an assertion of authority to adopt a value.
export type ReviewDraft = Readonly<{
  jobId: string
  previewId: string
  scopeDigest: string
  assessmentRevision: string | null
  selectedId: string | null
  choices: readonly ReviewDecision[]
  edits: Readonly<Record<string, ReviewEdit>>
}>

export type ReviewPort = Readonly<{
  onDraftChange?: (draft: ReviewDraft) => void
  onManual?: (draft: ReviewDraft) => void
}>

export function emptyDraft(board: ReviewBoard): ReviewDraft {
  const { job, preview, assessment } = board.input
  return {
    jobId: job.jobId, previewId: preview.previewId, scopeDigest: preview.scopeDigest,
    assessmentRevision: assessment?.revision ?? null, selectedId: board.rows[0]?.item.id ?? null,
    choices: [], edits: {},
  }
}

export function editFor(row: ReviewRow, draft: ReviewDraft): ReviewEdit {
  return draft.edits[row.item.id] ?? { route: row.routes[0]!, reason: '', correction: '' }
}

function valid(text: string) {
  return typeof text === 'string' && text.length <= 4096 && !/[\u0000\p{Cs}]/u.test(text)
}

export function allowed(board: ReviewBoard, row: ReviewRow, action: ReviewAction, edit: ReviewEdit) {
  if (!valid(edit.reason) || !valid(edit.correction) || !row.routes.includes(edit.route)) return false
  if (action === 'defer' || action === 'reject') return true
  if (board.stale) return false
  const conflict = row.finding?.kind === 'conflict'
  if (conflict && !edit.reason.trim()) return false
  if (action === 'keep') return conflict
  if (action === 'correct') {
    return edit.route !== 'reference' && !!edit.reason.trim() && !!edit.correction.trim() &&
      (row.unclear || edit.correction !== row.item.value)
  }
  return action === 'propose' && !row.unclear && !edit.correction.trim()
}

function decision(board: ReviewBoard, row: ReviewRow, action: ReviewAction, edit: ReviewEdit): ReviewDecision {
  const { id, role, targetRef } = row.item
  return {
    id, role, action,
    ...(action === 'correct' || action === 'propose' ? { route: edit.route } : {}),
    ...(action === 'correct' ? { correction: edit.correction } : {}),
    ...(edit.reason.trim() ? { reason: edit.reason } : {}),
    ...(targetRef ? { targetRef: structuredClone(targetRef) } : {}),
    sourceRefs: row.materials.map(index => structuredClone(board.input.request.sourceRefs[index]!)),
  }
}

export function choose(board: ReviewBoard, draft: ReviewDraft, id: string, action: ReviewAction): ReviewDraft {
  const row = board.rows.find(entry => entry.item.id === id)
  if (!row || draft.choices.some(choice => choice.id === id)) return draft
  const edit = editFor(row, draft)
  if (!allowed(board, row, action, edit)) return draft
  return { ...draft, selectedId: id, choices: [...draft.choices, decision(board, row, action, edit)] }
}

export function batchRows(board: ReviewBoard, draft: ReviewDraft) {
  const chosen = new Set(draft.choices.map(choice => choice.id))
  return board.rows.filter(({ item, batch }) => batch && !draft.edits[item.id] && !chosen.has(item.id))
}

export function batchChoices(board: ReviewBoard, draft: ReviewDraft, ids: readonly string[]): ReviewDraft {
  const rows = batchRows(board, draft)
  // A changed shortlist needs a fresh preview. Never expand a prior consent.
  if (!rows.length || ids.length !== rows.length || rows.some((row, i) => ids[i] !== row.item.id)) return draft
  const staged = rows.map(row => decision(board, row, 'propose', editFor(row, draft)))
  return { ...draft, choices: [...draft.choices, ...staged] }
}

// A draft-only host navigates unchosen rows. When the host reports writes,
// only confirmed receipts can remove a row, even if every choice is drafted.
export function pendingRows(board: ReviewBoard, draft: ReviewDraft, settled?: ReadonlySet<string>) {
  const done = settled ?? new Set(draft.choices.filter(choice => choice.action !== 'defer').map(choice => choice.id))
  const index = board.rows.findIndex(row => row.item.id === draft.selectedId)
  return [...board.rows.slice(index + 1), ...board.rows.slice(0, index + 1)]
    .filter(row => !done.has(row.item.id))
}

// Resume only against the same host-bound result and assessment. Rebuild
// evidence from the approved material slots, never from caller-supplied refs.
export function resumeDraft(board: ReviewBoard, previous?: ReviewDraft): ReviewDraft {
  const empty = emptyDraft(board)
  if (!previous || previous.jobId !== empty.jobId || previous.previewId !== empty.previewId ||
      previous.scopeDigest !== empty.scopeDigest || previous.assessmentRevision !== empty.assessmentRevision ||
      !board.rows.some(row => row.item.id === previous.selectedId)) return empty
  const edits: Record<string, ReviewEdit> = {}
  for (const { item, routes } of board.rows) {
    const edit = previous.edits[item.id]
    if (!edit) continue
    if (!routes.includes(edit.route) || !valid(edit.reason) || !valid(edit.correction)) return empty
    edits[item.id] = { route: edit.route, reason: edit.reason, correction: edit.correction }
  }
  let restored: ReviewDraft = { ...empty, edits }
  for (const prior of previous.choices) {
    const next = choose(board, restored, prior.id, prior.action)
    if (next === restored || !Equal(next.choices.at(-1), prior)) return empty
    restored = next
  }
  return { ...restored, selectedId: previous.selectedId }
}
