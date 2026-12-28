import { Equal } from '@sinclair/typebox/value'
import { reportSelection } from '../../../contracts/report-history.ts'
import type { StructuredHit, StructuredPage } from '../../../contracts/structured-search.ts'
import type { StoredView, ViewPage } from '../../../contracts/structured-views.ts'
import type { CatalogWorkspacePort } from '../features/catalog/index.ts'
import { searchPort } from '../features/search/port.ts'
import type { RecordChoice } from './record-picker-port.ts'
import { SessionRequestError } from './request-error.ts'

export interface ReportViewScope {
  list(signal: AbortSignal): Promise<StoredView[]>
  resolve(view: StoredView, signal: AbortSignal): Promise<RecordChoice[]>
  verify(view: StoredView, selected: readonly RecordChoice[], signal: AbortSignal): Promise<void>
}

export class ReportViewError extends Error {
  readonly code: 'VIEW_TOO_LARGE' | 'STALE_VIEW'
  readonly status: number

  constructor(code: ReportViewError['code']) {
    super(code)
    this.code = code
    this.status = code === 'VIEW_TOO_LARGE' ? 413 : 409
  }
}

const limit = reportSelection.properties.recordIds.maxItems!

function current(valid: boolean): asserts valid {
  if (!valid) throw new ReportViewError('STALE_VIEW')
}

async function read<T>(signal: AbortSignal, task: (active: AbortSignal) => Promise<T>) {
  signal.throwIfAborted()
  const controller = new AbortController()
  try {
    const result = await task(AbortSignal.any([signal, controller.signal]))
    signal.throwIfAborted()
    return result
  } catch (error) {
    // A failed detail read must also stop any sibling reads still in flight.
    controller.abort()
    signal.throwIfAborted()
    if (error instanceof SessionRequestError && (error.status === 404 || error.status === 409)) {
      throw new ReportViewError('STALE_VIEW')
    }
    throw error
  }
}

function matches(hit: StructuredHit, row: RecordChoice) {
  return !row.merged && row.id === hit.recordId && row.version === hit.version &&
    row.kind === hit.kind && row.modifiedAt === hit.modifiedAt
}

export function reportViewScope(catalog: CatalogWorkspacePort): ReportViewScope | undefined {
  const port = searchPort(catalog)
  if (!port) return
  const { list, query } = port

  async function views(signal: AbortSignal) {
    const items: StoredView[] = []
    let cursor: string | null = null
    do {
      signal.throwIfAborted()
      const page: ViewPage = await list(cursor ? { cursor } : {}, signal)
      items.push(...page.items)
      cursor = page.nextCursor
    } while (cursor)
    return items
  }

  async function requireView(view: StoredView, signal: AbortSignal) {
    const saved = (await views(signal)).find(item => item.id === view.id)
    current(!!saved && !saved.removed && Equal(view, saved))
  }

  async function hits(view: StoredView, signal: AbortSignal) {
    const { criteria, mode } = view.settings
    const items: StructuredHit[] = []
    let cursor: string | null = null
    let total: number | undefined
    do {
      signal.throwIfAborted()
      // The session port owns cursor scope, ordering and response validation.
      const page: StructuredPage = await query({ criteria, mode, limit: 50, ...(cursor && { cursor }) }, signal)
      if (page.totalMatched > limit) throw new ReportViewError('VIEW_TOO_LARGE')
      total ??= page.totalMatched
      current(total === page.totalMatched)
      items.push(...page.items)
      cursor = page.nextCursor
    } while (cursor)
    current(items.length === total)
    return items
  }

  async function check(view: StoredView, selected: readonly RecordChoice[], signal: AbortSignal) {
    const fresh = await hits(view, signal)
    current(fresh.length === selected.length && fresh.every((hit, i) => matches(hit, selected[i]!)))
    await requireView(view, signal)
  }

  return {
    list: signal => read(signal, async active =>
      (await views(active)).sort((a, b) => Number(b.settings.pinned) - Number(a.settings.pinned))),
    resolve: (source, signal) => read(signal, async active => {
      const view = structuredClone(source)
      await requireView(view, active)
      const found = await hits(view, active)
      const selected: RecordChoice[] = []
      // Search titles are excerpts. Read the same full records the manual picker displays.
      for (let offset = 0; offset < found.length; offset += 4) {
        active.throwIfAborted()
        const rows = await Promise.all(found.slice(offset, offset + 4).map(async hit => {
          const row = await catalog.readRecord(hit.recordId, active)
          const choice = Object.freeze({
            id: row.recordId, version: row.version, kind: row.kind, body: row.body,
            modifiedAt: row.modifiedAt, merged: row.mergedInto !== null,
          })
          current(matches(hit, choice) && Number.isFinite(Date.parse(choice.modifiedAt)))
          return choice
        }))
        selected.push(...rows)
      }
      // A member can leave or enter the view while the details are loading.
      await check(view, selected, active)
      return selected
    }),
    verify: (source, selected, signal) => read(signal, async active => {
      const view = structuredClone(source)
      const pins = [...selected]
      await requireView(view, active)
      await check(view, pins, active)
    }),
  }
}
