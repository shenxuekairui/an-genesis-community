import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import type { Folder } from '../../../contracts/catalog.ts'
import type { RecordKind } from '../../../contracts/records.ts'
import type { ReportSourceKind } from '../../../contracts/report.ts'
import type { CatalogWorkspacePort, FindResultItemWithServerLocators } from '../features/catalog/index.ts'
import type { RecordChoice } from './record-picker-port.ts'
import { SessionRequestError } from './request-error.ts'
import desk from './report-desk.module.css'
import styles from './ReportScope.module.css'

export type ReportScopePort = Pick<CatalogWorkspacePort, 'search' | 'listFolders' | 'readRecord'>
export type ReportChoice = RecordChoice & { readonly occurredOn?: string | null, readonly project?: Folder }
// Only pages of the same search share this object. The marker contains no filter details.
export type ReportRangeSource = { readonly kind: Exclude<ReportSourceKind, 'view'> }
export const reportLimit = 100
export const recordKinds = {
  note: '手记', observation: '观察', measurement: '测量', experiment: '实验',
  discussion: '讨论', plan: '计划', todo: '待办', reservation: '预约',
} satisfies Record<RecordKind, string>
const kinds = Object.keys(recordKinds) as RecordKind[]
const size = 20
const overflow = '全选后将超过 100 条，已保留原选择。请缩小范围或逐条勾选。'
const changed = '检索结果已变化，请重新预览范围。'
export class ProjectChanged extends Error {
  constructor() { super(changed) }
}

type Criteria = { from: string, to: string, project: string }
type Result = {
  rows: ReportChoice[], ids: string[], next: string | null, total: number | undefined,
  pin: Folder | undefined, source: ReportRangeSource,
}
type Props = {
  catalog: ReportScopePort
  signal: AbortSignal
  disabled: boolean
  selected: readonly ReportChoice[]
  onBusy: (busy: boolean) => void
  onFailure: (error: unknown) => void
  onChoose: (rows: ReportChoice[], source: ReportRangeSource) => void
  renderRows: (rows: readonly ReportChoice[]) => ReactNode
}

function day(value: string) {
  const instant = value + 'T00:00:00.000Z'
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && !value.startsWith('0000-') &&
    Number.isFinite(Date.parse(instant)) && new Date(instant).toISOString() === instant
}

function includesDate({ from, to }: Criteria, date: string | null) {
  return !(from || to) || (!!date && day(date) && (!from || date >= from) && (!to || date <= to))
}

export function sameRecord(a: RecordChoice, b: RecordChoice) {
  return !b.merged && a.version === b.version && a.kind === b.kind && a.modifiedAt === b.modifiedAt && a.body === b.body
}

// Moving a record between projects does not advance its record version.
// Trash/restore can change the visible membership without editing the folder.
export async function verifyProjects(port: ReportScopePort, pins: ReadonlySet<Folder>, signal: AbortSignal) {
  const folders = await port.listFolders(signal)
  signal.throwIfAborted()
  for (const pin of pins) {
    const fresh = folders.find(f => f.id === pin.id && f.kind === 'project' && !f.removed)
    if (!fresh || fresh.version !== pin.version || fresh.recordIds.length !== pin.recordIds.length ||
        fresh.recordIds.some((id, index) => id !== pin.recordIds[index])) throw new ProjectChanged()
  }
}

async function readPage(port: ReportScopePort, criteria: Criteria, pages: Result[], selected: readonly ReportChoice[],
  signal: AbortSignal): Promise<Result> {
  const { from, to, project } = criteria
  const pin = project ? pages[0]?.pin ?? structuredClone((await port.listFolders(signal))
    .find(f => f.id === project && f.kind === 'project' && !f.removed)) : undefined
  signal.throwIfAborted()
  if (project && pin?.id !== project) throw new Error(changed)
  const result = await port.search({
    query: '', mode: 'literal', limit: size, cursor: pages.at(-1)?.next ?? null,
    filters: { kinds, ...(from && { dateFrom: from }), ...(to && { dateTo: to }), ...(project && { folderId: project }) },
  }, signal)
  signal.throwIfAborted()
  const { items, nextCursor: next, totalMatched: total } = result
  const seen = new Set(pages.flatMap(page => page.ids))
  const ids = items.map(item => item.id)
  if (pin) {
    const members = new Set(pin.recordIds)
    if (ids.some(id => !members.has(id))) throw new Error(changed)
  }
  const count = seen.size + ids.length
  if (ids.some(id => seen.has(id)) || new Set(ids).size !== ids.length ||
      (next !== null && (!items.length || pages.some(page => page.next === next))) ||
      (pages.length && pages[0]!.total !== total) ||
      (total !== undefined && (next === null ? count !== total : count >= total))) throw new Error(changed)

  // Catalog search can also match a return event or an undated record's
  // entry time. Only the authorized record's own local date qualifies here.
  const rows: ReportChoice[] = []
  async function read(hit: FindResultItemWithServerLocators): Promise<ReportChoice | undefined> {
    if (!Object.hasOwn(recordKinds, hit.kind)) return
    if (project && 'folderIds' in hit && (!Array.isArray(hit.folderIds) || !hit.folderIds.includes(project))) {
      throw new Error(changed)
    }
    if (hit.occurred && !includesDate(criteria, hit.occurred.precision === 'unknown' ? null : hit.occurred.localDate)) return
    const record = await port.readRecord(hit.id, signal)
    signal.throwIfAborted()
    const { recordId, kind, version, body, modifiedAt, occurred, mergedInto } = record
    const occurredOn = occurred.precision === 'unknown' ? null : occurred.localDate
    const row = { id: recordId, version, kind, body, modifiedAt, occurredOn, merged: mergedInto !== null,
      ...(pin && { project: pin }) }
    const previous = selected.find(item => item.id === hit.id)
    if (previous && !sameRecord(previous, row)) throw new SessionRequestError('VERSION_CONFLICT')
    if (recordId !== hit.id || kind !== hit.kind || (hit.version !== undefined && hit.version !== version) ||
        (hit.updatedAt !== undefined && hit.updatedAt !== modifiedAt) || !Number.isFinite(Date.parse(modifiedAt))) {
      throw new Error(changed)
    }
    return includesDate(criteria, occurredOn) ? row : undefined
  }
  // Bound concurrent detail requests and preserve the server's citation order.
  for (let i = 0; i < items.length; i += 4) {
    signal.throwIfAborted()
    const batch = await Promise.all(items.slice(i, i + 4).map(read))
    for (const row of batch) if (row) rows.push(row)
  }
  const source: ReportRangeSource = pages[0]?.source ?? {
    kind: project ? (from || to ? 'date-project' : 'project') : 'date',
  }
  return { rows, ids, next, total, pin, source }
}

export function ReportScope({ catalog, signal, disabled, selected, onBusy, onFailure, onChoose, renderRows }: Props) {
  const [criteria, setCriteria] = useState<Criteria>({ from: '', to: '', project: '' })
  const [projects, setProjects] = useState<readonly Folder[]>([])
  const [pages, setPages] = useState<Result[]>([])
  const [index, setIndex] = useState(0)
  const [loading, setLoading] = useState('')
  const [problem, setProblem] = useState('')
  const request = useRef<AbortController | null>(null)
  const page = pages[index]
  const { from, to, project } = criteria
  const invalid = (from && !day(from)) || (to && !day(to)) ? '请填写有效的发生日期。'
    : from && to && from > to ? '开始日期不能晚于结束日期。' : ''
  const busy = disabled || !!loading
  const labels = new Map<string, number>()
  for (const folder of projects) labels.set(folder.label, (labels.get(folder.label) ?? 0) + 1)

  function clear() {
    setIndex(0)
    setPages([])
    setProblem('')
  }

  async function run(label: string, work: (current: AbortSignal) => Promise<void>) {
    if (request.current || signal.aborted) return
    const controller = new AbortController()
    request.current = controller
    const current = AbortSignal.any([signal, controller.signal])
    setLoading(label)
    onBusy(true)
    setProblem('')
    try {
      await work(current)
    } catch (error) {
      if (current.aborted) return
      clear()
      const { status, code } = (error ?? {}) as { status?: number, code?: string }
      if (status === 401 || status === 403 || status === 404 || status === 409 ||
          ['FORBIDDEN', 'SESSION_EXPIRED', 'STALE_SESSION', 'NOT_FOUND', 'VERSION_CONFLICT'].includes(code ?? '')) {
        onFailure(error)
      } else {
        setProblem(error instanceof Error && error.message === changed ? changed : label + '未完成，请重试。')
      }
    } finally {
      controller.abort()
      if (request.current === controller) {
        request.current = null
        setLoading('')
        onBusy(false)
      }
    }
  }

  function folders() {
    clear()
    void run('读取课题', async current => {
      const values = await catalog.listFolders(current)
      current.throwIfAborted()
      const active = values.filter(folder => folder.kind === 'project' && !folder.removed)
      setProjects(active)
      if (project && !active.some(folder => folder.id === project)) {
        setCriteria({ ...criteria, project: '' })
        setProblem('课题已不可用，请重新选择。')
      }
    })
  }

  useLayoutEffect(() => {
    folders()
    return () => {
      request.current?.abort()
      request.current = null
      onBusy(false)
    }
  }, [catalog, signal])

  function edit(change: Partial<Criteria>) {
    clear()
    setCriteria({ ...criteria, ...change })
  }

  function load(previous: Result[]) {
    void run('预览范围', async current => {
      const next = await readPage(catalog, criteria, previous, selected, current)
      if (next.pin) await verifyProjects(catalog, new Set([next.pin]), current)
      current.throwIfAborted()
      setPages([...previous, next])
      setIndex(previous.length)
    })
  }

  function move(target: number) {
    setProblem('')
    if (pages[target]) setIndex(target)
    else if (page?.next) load(pages)
  }

  function select(all: boolean) {
    if (!page || busy) return
    void run(all ? '全选全部结果' : '全选本页', async current => {
      // Commit once, after the last page. Overflow or an interrupted read
      // must not leave a partially applied selection or reorder earlier pins.
      const union = new Map(selected.map(row => [row.id, row]))
      if (page.pin) await verifyProjects(catalog, new Set([page.pin]), current)
      const checked = pages.slice()
      for (let i = all ? 0 : index; ; i++) {
        if (!checked[i]) checked.push(await readPage(catalog, criteria, checked, selected, current))
        current.throwIfAborted()
        const part = checked[i]!
        for (const row of part.rows) {
          if (row.merged || union.has(row.id)) continue
          union.set(row.id, row)
          if (union.size > reportLimit) {
            setProblem(overflow)
            return
          }
        }
        if (!all || !part.next) break
      }
      if (page.pin && checked.length > pages.length) await verifyProjects(catalog, new Set([page.pin]), current)
      current.throwIfAborted()
      setPages(checked)
      if (union.size > selected.length) onChoose([...union.values()], page.source)
      else setProblem('没有可新增的记录。已选记录保持不变。')
    })
  }

  return <section aria-label="日期与课题范围" className={styles.scope}>
    <p>按记录发生日筛选，包含起止两天。只选课题时也列出无日期记录。选择会追加到已有引文，同一记录只计一次。</p>
    <div className={styles.fields}>
      <label>开始日期<input type="date" value={from} disabled={busy} onChange={e => edit({ from: e.target.value })} /></label>
      <label>结束日期<input type="date" value={to} disabled={busy} onChange={e => edit({ to: e.target.value })} /></label>
      <label>课题<select aria-label="课题" value={project} disabled={busy} onChange={e => edit({ project: e.target.value })}>
        <option value="">不限课题</option>
        {projects.map(folder => <option key={folder.id} value={folder.id}>
          {folder.label}{labels.get(folder.label)! > 1 && ' · ' + folder.id}
        </option>)}
      </select></label>
    </div>
    <div className={desk.bar}>
      <button type="button" disabled={busy} onClick={folders}>刷新课题</button>
      <button type="button" disabled={busy || !!invalid || !(from || to || project)}
        onClick={() => { clear(); load([]) }}>预览范围</button>
    </div>
    {invalid && <p role="alert">{invalid}</p>}
    {loading && <p role="status">{loading}中…</p>}
    {problem && <p role="alert">{problem}</p>}
    {page && <>
      <p role="status">{page.total !== undefined && '目录命中 ' + page.total + ' 条。'}
        本页符合条件 {page.rows.length} 条，可选 {page.rows.filter(row => !row.merged).length} 条。
        {page.next && '还有下一页。'}全选超过 100 条时不会更改选择。</p>
      <div className={desk.bar}>
        <button type="button" disabled={busy || !page.rows.some(row => !row.merged)}
          onClick={() => select(false)}>全选本页</button>
        <button type="button" disabled={busy || (!pages.at(-1)?.next && !pages.some(p => p.rows.some(row => !row.merged)))}
          onClick={() => select(true)}>全选全部结果</button>
      </div>
      {renderRows(page.rows)}
      {(index > 0 || page.next) && <nav aria-label="范围翻页" className={desk.bar}>
        <button type="button" disabled={busy || !index} onClick={() => move(index - 1)}>上一页</button>
        <span>第 {index + 1} 页</span>
        <button type="button" disabled={busy || !page.next} onClick={() => move(index + 1)}>下一页</button>
      </nav>}
    </>}
  </section>
}
