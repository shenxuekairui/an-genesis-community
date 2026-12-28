import { useCallback, useId, useLayoutEffect, useRef, useState } from 'react'
import { isReportSnapshot, type ReportSnapshot, type ReportSourceKind } from '../../../contracts/report.ts'
import type { SavedReport } from '../../../contracts/report-history.ts'
import type { StoredView } from '../../../contracts/structured-views.ts'
import type { ReportViewScope } from './report-view-scope.ts'
import { ReportViewScopePicker } from './ReportViewScope.tsx'
import type { ReportHistoryClient, ReportAttempt } from './report-history-client.ts'
import { SavedReports } from './SavedReports.tsx'
import { ReportEvidence } from './ReportEvidence.tsx'
import { SnapshotActions, downloadReport } from './SavedReportActions.tsx'
import { Dialog } from '../ui/Dialog.tsx'
import { initialReportView, ReportView } from '../views/report/index.ts'
import type { RecordChoice, RecordPickerPort } from './record-picker-port.ts'
import {
  ProjectChanged, ReportScope, recordKinds, reportLimit as limit, sameRecord, verifyProjects,
  type ReportChoice, type ReportRangeSource, type ReportScopePort,
} from './ReportScope.tsx'
import { SessionRequestError } from './request-error.ts'
import styles from './report-desk.module.css'

type Props = {
  history?: ReportHistoryClient
  catalog?: ReportScopePort | undefined
  views?: ReportViewScope | undefined
  picker: RecordPickerPort
  preview: (recordIds: string[], signal: AbortSignal, sourceKind?: ReportSourceKind) => Promise<ReportSnapshot>
  signal: AbortSignal
  active: boolean
  offline: boolean
  onDirtyChange?: (dirty: boolean) => void
}
type Page = Awaited<ReturnType<RecordPickerPort['list']>>
type SelectionSource = ReportRangeSource | { kind: 'view', view: StoredView }
const kinds: Record<string, string> = recordKinds
const modified = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })

// D01 emits one R-n citation per distinct record, in request order, then
// measurement and analysis citations with independent versions.
function matches(report: ReportSnapshot, selected: RecordChoice[], sourceKind?: ReportSourceKind) {
  return isReportSnapshot(report) && report.sourceKind === sourceKind && selected.every((record, i) => {
    const pin = report.citations[i]
    return pin?.code === 'R-' + (i + 1) && pin.version === record.version && pin.analysisVersion === undefined
  }) && report.citations.slice(selected.length).every(pin => !pin.code.startsWith('R-'))
}

function Summary({ row }: { row: ReportChoice }) {
  const chars = Array.from(row.body.slice(0, 200))
  return <span className={styles.entry}>
    <strong dir="auto">{chars.slice(0, 90).join('') || '无正文'}{chars.length > 90 && '…'}</strong>
    <small>{kinds[row.kind] ?? '记录'} · 第 {row.version} 版 · {row.occurredOn === undefined
      ? '修改于 ' + modified.format(new Date(row.modifiedAt)) : row.occurredOn ? '发生于 ' + row.occurredOn : '发生日期待补'}
      {row.merged && ' · 已合并'}</small>
    <bdi>{row.id}</bdi>
  </span>
}

export function ReportDesk(props: Props) {
  const { picker, signal, history } = props
  const [owner, setOwner] = useState({ picker, signal, history, key: 0 })
  if (owner.picker !== picker || owner.signal !== signal || owner.history !== history) {
    setOwner({ picker, signal, history, key: owner.key + 1 })
    return null
  }
  return <Workspace key={owner.key} {...props} />
}

type Library = { initial?: SavedReport, initialDraft?: string }
const ignore = () => {}

function Workspace(props: Props) {
  const [library, open] = useState<Library>()
  const { history, signal, active, offline, onDirtyChange } = props
  if (history && library) {
    return <SavedReports client={history} {...library} active={active} signal={signal} offline={offline}
      onDirtyChange={onDirtyChange ?? ignore} onClose={() => open(undefined)} />
  }
  return <Desk {...props} open={open} />
}

function Desk({ picker, catalog, views, preview, history, signal, active, offline, onDirtyChange, open }:
  Props & { open: (library: Library) => void }) {
  const [locked, setLocked] = useState(signal.aborted)
  const [page, setPage] = useState<Page>()
  const [cursors, setCursors] = useState<string[]>([])
  const [filter, setFilter] = useState('')
  const [selected, setSelected] = useState<ReportChoice[]>([])
  const [origin, setOrigin] = useState<SelectionSource>()
  const selectedView = origin?.kind === 'view' ? origin.view : undefined
  // Scope queries belong to the current catalogue binding. Drafts and
  // pending saves belong to the report session even if that port changes.
  const [rangePort, setRangePort] = useState<ReportScopePort>()
  const ranged = !!catalog && rangePort === catalog
  const [scopeBusy, setScopeBusy] = useState(false)
  const [snapshot, setSnapshot] = useState<ReportSnapshot>()
  const [view, setView] = useState(initialReportView)
  const draftId = useId()
  const [draft, setDraft] = useState('')
  const [expanded, setExpanded] = useState(true)
  const [sourceOpen, setSourceOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const [working, setWorking] = useState(false)
  const [problem, setProblem] = useState('')
  const [confirming, setConfirming] = useState(false)
  const [pending, setPending] = useState<ReportAttempt>()
  const [saving, setSaving] = useState(false)
  const savingNow = useRef(false)
  const request = useRef<AbortController | null>(null)
  const canRead = active && !offline && !locked && !signal.aborted
  const busy = loading || scopeBusy || working || !!pending || saving
  const dirty = (!!draft || !!pending || saving) && !locked && !signal.aborted

  const lock = useCallback(() => setLocked(true), [])
  useLayoutEffect(() => {
    signal.addEventListener('abort', lock, { once: true })
    return () => signal.removeEventListener('abort', lock)
  }, [signal, lock])

  useLayoutEffect(() => {
    if (!dirty) return
    onDirtyChange?.(true)
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = true }
    window.addEventListener('beforeunload', warn)
    return () => {
      window.removeEventListener('beforeunload', warn)
      onDirtyChange?.(false)
    }
  }, [dirty, onDirtyChange])

  function choose(rows: ReportChoice[], nextOrigin?: SelectionSource) {
    setSelected(rows)
    setOrigin(nextOrigin)
    setSnapshot(undefined)
    setExpanded(true)
    setSourceOpen(false)
    setView(current => ({ ...current, page: 1, sourceCode: null }))
    setProblem('')
  }

  function failure(error: unknown, listing: boolean) {
    const { code, status } = (error ?? {}) as { code?: string, status?: number }
    if (status === 401 || status === 403 || code === 'SESSION_EXPIRED' || code === 'STALE_SESSION' || code === 'FORBIDDEN') {
      setLocked(true)
    } else if (code === 'STALE_VIEW' || code === 'VIEW_TOO_LARGE') {
      choose([])
      setProblem('智能视图或匹配结果已变化，请重新核对视图后再生成。')
    } else if (status === 404 || status === 409 || code === 'NOT_FOUND' || code === 'VERSION_CONFLICT') {
      choose([])
      setPage(undefined)
      if (!listing) setRangePort(undefined)
      setProblem('所选记录已变化或不再可用。请刷新记录后重新选择。')
    } else if (status === 413 || code === 'FILE_TOO_LARGE') {
      setProblem('范围过大，请减少所选记录后再试。')
    } else {
      setProblem(listing ? '暂时无法读取记录，请刷新重试。' : '无法生成简报预览，请核对选择后重试。')
    }
  }

  useLayoutEffect(() => {
    setSourceOpen(false)
    setWorking(false)
    setConfirming(false)
    setLoading(canRead && !pending && !ranged)
    if (!canRead || pending) return
    const controller = new AbortController()
    const current = AbortSignal.any([signal, controller.signal])
    async function read() {
      try {
        const result = await picker.list(cursors.at(-1) ?? null, current)
        if (current.aborted) return
        if (result.nextCursor !== null && cursors.includes(result.nextCursor)) throw new Error('INVALID_CURSOR')
        const retained = selected.filter(row => {
          const fresh = result.items.find(item => item.id === row.id)
          return fresh ? sameRecord(row, fresh) : !page?.items.some(item => item.id === row.id)
        })
        if (retained.length !== selected.length && selectedView) {
          failure({ code: 'STALE_VIEW' }, true)
        } else if (retained.length !== selected.length) {
          choose(retained)
          setProblem('部分记录已变化，已取消相应选择。请重新核对版本。')
        }
        setPage(result)
      } catch (error) {
        if (current.aborted) return
        setPage(undefined)
        setExpanded(true)
        setSnapshot(undefined)
        failure(error, true)
      } finally {
        if (!current.aborted) setLoading(false)
      }
    }
    if (!ranged) void read()
    return () => {
      controller.abort()
      request.current?.abort()
      request.current = null
    }
  }, [canRead, picker, signal, cursors, pending, ranged])

  async function save() {
    if (!history || !snapshot || !canRead || savingNow.current || (!pending && !confirming)) return
    savingNow.current = true
    setSaving(true)
    setConfirming(false)
    setProblem('')
    let attempt = pending
    try {
      attempt ??= history.prepareCreate(snapshot)
      setPending(attempt)
      const initial = await attempt.save(signal)
      if (!signal.aborted) open({ initial, initialDraft: draft })
    } catch (error) {
      if (signal.aborted) return
      if (error instanceof SessionRequestError && (error.kind === 'session' || error.status === 403)) {
        setLocked(true)
      } else if (!attempt || (!attempt.confirmed && error instanceof SessionRequestError &&
          error.written === false && (!pending || error.code === 'STALE_PREVIEW'))) {
        setPending(undefined)
        setSnapshot(undefined)
        setExpanded(true)
        setProblem('预览已失效或依据已变化，本次未保存。请重新生成预览并核对内容。')
      } else {
        setProblem(attempt.confirmed ? '第 1 版已保存，尚未读回。重读不会再次写入。' :
          '尚未确认是否保存。请用原请求重试，正文草稿仍在本页。')
      }
    } finally {
      savingNow.current = false
      setSaving(false)
    }
  }

  function navigate(next: string[]) {
    if (!canRead || busy) return
    if (next.at(-1) !== cursors.at(-1)) setPage(undefined)
    setProblem('')
    setCursors(next)
  }

  async function generate() {
    if (!canRead || busy || request.current || (!ranged && !page) || !selected.length) return
    const controller = new AbortController()
    request.current = controller
    const current = AbortSignal.any([signal, controller.signal])
    setProblem('')
    setWorking(true)
    setSourceOpen(false)
    setSnapshot(undefined)
    const projects = new Set(selected.flatMap(row => row.project ? [row.project] : []))
    try {
      if (selectedView) {
        if (!views) return failure({ code: 'STALE_VIEW' }, false)
        await views.verify(selectedView, selected, current)
        if (current.aborted) return
      }
      if (projects.size && !catalog) throw new ProjectChanged()
      if (projects.size && catalog) await verifyProjects(catalog, projects, current)
      current.throwIfAborted()
      const ids = selected.map(row => row.id)
      const result = origin ? await preview(ids, current, origin.kind) : await preview(ids, current)
      if (projects.size && catalog) await verifyProjects(catalog, projects, current)
      if (current.aborted) return
      if (!matches(result, selected, origin?.kind)) {
        choose([])
        setPage(undefined)
        setRangePort(undefined)
        setProblem('简报来源、引文或记录版本与选择不一致。请刷新记录后重新选择。')
        return
      }
      setSnapshot(result)
      setExpanded(false)
      setView(previous => ({ ...previous, sourceCode: null, page: 1 }))
    } catch (error) {
      if (current.aborted) return
      setExpanded(true)
      if (error instanceof ProjectChanged) {
        choose(selected.filter(row => !row.project))
        setRangePort(undefined)
        setProblem('课题成员已变化，已取消按课题选入的记录。请重新预览范围。')
        return
      }
      failure(error, false)
    } finally {
      if (!current.aborted) {
        setWorking(false)
        request.current = null
      }
    }
  }

  function download(report: ReportSnapshot, format: 'html' | 'md' | 'csv' = 'html') {
    if (signal.aborted || report !== snapshot || busy) return
    try { downloadReport(report, format) } catch { setProblem('无法下载简报，请重试。') }
  }

  if (!active) return null
  if (locked || signal.aborted) return <p role="alert">当前会话已失效，请重新登录。</p>
  const query = filter.trim().toLocaleLowerCase()
  const items = page?.items.filter(row => !query ||
    [row.id, row.body, kinds[row.kind]].some(text => text?.toLocaleLowerCase().includes(query)))
  const next = page?.nextCursor
  const source = view.sourceCode ?? snapshot?.citations[0]?.code
  // The picker has only the record body. A hypothesis lives in its pinned
  // fields, so an unavailable citation must not fall back to that body.
  const hypothesis = source?.startsWith('R-') && snapshot?.statements.some(
    statement => statement.kind === 'hypothesis' && statement.refs.includes(source))
  const record = hypothesis ? undefined : selected.find((_, i) => source === 'R-' + (i + 1))
  const remote = canRead && history && source && (hypothesis || /^[MA]-/.test(source)) ? source : undefined
  const editable = !offline && !busy
  // Interrupting a refresh retires the prior snapshot and its toggle. Keep
  // the selection accessible without forcing another request for that scope.
  const showRange = expanded || (!snapshot && !working)
  function rows(entries: readonly ReportChoice[]) {
    return <ul className={styles.rows}>{entries.map(row => {
      const checked = selected.some(item => item.id === row.id)
      return <li key={row.id}><label className={styles.row}>
        <input type="checkbox" checked={checked} disabled={!editable || row.merged || (!checked && selected.length >= limit)}
          onChange={() => choose(checked ? selected.filter(item => item.id !== row.id) : [...selected, row])} />
        <Summary row={row} />
      </label></li>
    })}</ul>
  }
  return <section aria-label="简报工作台" className={styles.desk}>
    <div className={styles.panel}>
      <header className={styles.bar}>
        <h2>简报范围</h2>
        {history && <button type="button" disabled={!canRead || busy || !!draft}
          onClick={() => open({})}>查看已保存简报</button>}
        <span role="status">已选 {selected.length} / {limit} 条</span>
        {snapshot && <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? '收起范围' : '调整选择'}
        </button>}
      </header>
      {offline && <p role="status">当前离线，联网后可刷新记录或生成简报预览。</p>}
      {showRange && <>
        <p>按勾选顺序编排记录引文，可跨页选择。已合并的记录不可选。</p>
        {views && <ReportViewScopePicker port={views} active={canRead} signal={signal} disabled={!editable}
          onChoose={(view, rows) => choose(rows, { kind: 'view', view })} />}
        {selectedView && <p>来自智能视图「<bdi>{selectedView.settings.label}</bdi>」第 {selectedView.version} 版。
          生成前将复核完整范围，增减记录后改为手选。</p>}
        {catalog && <button type="button" disabled={!canRead || working || !!pending || saving}
          onClick={() => { setProblem(''); setRangePort(ranged ? undefined : catalog) }}>
          {ranged ? '返回手选' : '按日期或课题选择'}
        </button>}
        {ranged && catalog ? canRead && !pending &&
          <ReportScope catalog={catalog} signal={signal} selected={selected} disabled={!editable}
            onBusy={setScopeBusy} onFailure={error => failure(error, true)} renderRows={rows}
            onChoose={(rows, range) => choose(rows, !selected.length || origin === range ? range : undefined)} /> : <>
          <div className={styles.bar}>
            <input type="search" aria-label="筛选本页记录" value={filter} placeholder="筛选本页的正文、类型或编号"
              onChange={event => setFilter(event.target.value)} />
            <button type="button" disabled={!editable} onClick={() => navigate([...cursors])}>刷新记录</button>
          </div>
          {loading ? <p role="status">正在读取记录…</p> : items && (items.length ?
            rows(items) : <p>{query ? '本页没有匹配的记录。' : '本页没有记录。'}</p>)}
          {(cursors.length > 0 || next) && <nav aria-label="记录翻页" className={styles.bar}>
            <button type="button" disabled={!editable || !cursors.length}
              onClick={() => navigate(cursors.slice(0, -1))}>上一页</button>
            <span>第 {cursors.length + 1} 页</span>
            <button type="button" disabled={!editable || !next}
              onClick={() => next && navigate([...cursors, next])}>下一页</button>
          </nav>}
        </>}
        {!!selected.length && <details className={styles.review}>
          <summary>核对已选记录（{selected.length}）</summary>
          <ol>{selected.map((row, i) => <li key={row.id} className={styles.bar}>
            <strong>R-{i + 1}</strong><Summary row={row} />
            <button type="button" disabled={!editable} onClick={() => choose(selected.filter(item => item.id !== row.id))}>
              移除 R-{i + 1}
            </button>
          </li>)}</ol>
        </details>}
      </>}
      {problem && <p role="alert">{problem}</p>}
      <div className={styles.actions}>
        {history && snapshot && (pending ?
          <button type="button" className={styles.primary} disabled={!canRead || saving} onClick={() => void save()}>
            {saving ? '正在核对…' : pending.confirmed ? '重读已保存版本' : '重试原提交'}
          </button> :
          <button type="button" className={styles.primary} disabled={!editable}
            onClick={() => setConfirming(true)}>保存为简报</button>)}
        {showRange && <button type="button" disabled={!editable || !selected.length} onClick={() => choose([])}>清空选择</button>}
        <button type="button" className={styles.primary} disabled={!editable || (!ranged && !page) || !selected.length}
          onClick={() => void generate()}>{working ? '正在生成…' : '生成简报预览'}</button>
      </div>
    </div>
    {history && snapshot && <Dialog open={confirming && canRead} title="保存这份简报？"
      onClose={() => setConfirming(false)} footer={<>
        <button type="button" onClick={() => setConfirming(false)}>取消</button>
        <button type="button" disabled={!canRead || busy} onClick={() => void save()}>确认保存第 1 版</button>
      </>}>
      <p>{snapshot.selection}</p>
      <p>第 1 版保留数据截止 {snapshot.asOf} 的比较、陈述和依据。以后编辑正文不会改变这些数据。</p>
      {!!draft && <p>正文草稿会带到下一页，需再点「保存简报版本」才能写入第 2 版。</p>}
    </Dialog>}
    {(snapshot || draft) && <p className={styles.notice}>
      {history ? '请先保存简报，再单独保存正文。调整范围后请重新核对草稿。' :
        '正文草稿仅在当前页面保留。请在离开前复制需要的文字，调整范围后重新核对。'}
      {snapshot && '可下载完整快照或离线打印。文件均不含正文草稿。'}
    </p>}
    {snapshot && <SnapshotActions snapshot={snapshot} signal={signal} busy={busy} download={download} />}
    {snapshot ? <ReportView snapshot={snapshot} body={draft} onBodyChange={setDraft} view={view} onViewChange={setView}
      busy={busy} onPrint={download} {...((record || remote) && { onOpenSource: () => setSourceOpen(true) })} /> :
      draft && <div className={styles.notice}><label htmlFor={draftId}>正文草稿</label>
        <textarea id={draftId} rows={6} readOnly={offline} value={draft} onChange={event => setDraft(event.target.value)} />
      </div>}
    {snapshot && record && <Dialog open={sourceOpen} title={'记录依据 ' + source + ' · 第 ' + record.version + ' 版'}
      onClose={() => setSourceOpen(false)}>
      {sourceOpen && <p className={styles.body} dir="auto">{record.body || '无正文'}</p>}
    </Dialog>}
    {snapshot && remote && history && sourceOpen && <ReportEvidence client={history}
      preview={snapshot} code={remote} signal={signal} onDenied={lock} onClose={() => setSourceOpen(false)} />}
  </section>
}
