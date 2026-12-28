import { useId, useMemo, useRef, useState } from 'react'
import { isReportSnapshot, type ReportSnapshot } from '../../../../contracts/report.ts'
import { citationVersion, statementSections, type ReportCitation } from '../../../../modules/render/report/presentation.ts'
import { CompareView } from '../compare/CompareView.tsx'
import type { ComparisonState } from '../compare/comparison.ts'
import styles from './report.module.css'

export type ReportViewState = ComparisonState & Readonly<{ sourceCode: string | null }>
export const initialReportView: ReportViewState = Object.freeze({
  filter: 'all', page: 1, showCommon: false, sourceCode: null,
})

export type ReportViewProps = Readonly<{
  snapshot: ReportSnapshot
  // The host owns the independent prose and any new report version.
  body?: string
  onBodyChange?: (body: string) => void
  onSave?: (body: string) => void
  onPrint?: (snapshot: ReportSnapshot) => void
  onOpenSource?: (source: ReportCitation) => void
  busy?: boolean
  // Supply both to retain presentation state across host navigation.
  view?: ReportViewState
  onViewChange?: (next: ReportViewState) => void
}>

export function ReportView(props: ReportViewProps) {
  const valid = useMemo(() => isReportSnapshot(props.snapshot), [props.snapshot])
  if (!valid) {
    return <p role="alert">简报版本或引用不完整，请重新选择简报。</p>
  }
  const { asOf, version, title, selection } = props.snapshot
  return <ReportContents key={JSON.stringify([asOf, version, title, selection])} {...props} />
}

function ReportContents({ snapshot, body, onBodyChange, onSave, onPrint, onOpenSource, busy = false,
  view, onViewChange }: ReportViewProps) {
  const [local, setLocal] = useState(initialReportView)
  const state = view ?? local
  const { citations, comparisons, statements } = snapshot
  const source = state.sourceCode === null ? citations[0] : citations.find(item => item.code === state.sourceCode)
  const sections = statementSections(statements)
  const hypothesis = useRef<HTMLHeadingElement>(null)
  const evidence = useRef<HTMLHeadingElement>(null)
  const [origin, setOrigin] = useState<HTMLButtonElement | null>(null)
  const title = useRef<HTMLHeadingElement>(null)
  const draftId = useId()
  const draft = useRef<HTMLTextAreaElement>(null)

  function change(next: ReportViewState) {
    if (!view) setLocal(next)
    onViewChange?.(next)
  }

  function references(codes: readonly string[]) {
    if (!codes.length) return null
    return <span className={styles.refs}>{codes.map(code => <button type="button" key={code}
      aria-label={'查看依据 ' + code} aria-pressed={source?.code === code}
      onClick={event => {
        setOrigin(event.currentTarget)
        change({ ...state, sourceCode: code })
        evidence.current?.focus()
      }}>{code}</button>)}</span>
  }

  return <section className={styles.report} aria-label="比较与简报" aria-busy={busy}>
    <header className={styles.header}>
      <div>
        <p className={styles.meta}>简报第 {snapshot.version} 版 · 数据截止 <time>{snapshot.asOf}</time></p>
        <h2 tabIndex={-1} ref={title}>{snapshot.title}</h2>
        <p className={styles.scope}>选用范围　{snapshot.selection}</p>
      </div>
      <div className={styles.shortcuts}>
        {sections.some(section => section.kind === 'hypothesis') &&
          <button type="button" onClick={() => hypothesis.current?.focus()}>查看假设</button>}
        {body !== undefined && onBodyChange &&
          <button type="button" disabled={busy} onClick={() => draft.current?.focus()}>编辑正文</button>}
        {onPrint && <button type="button" disabled={busy} onClick={() => onPrint(snapshot)}>打印完整快照</button>}
      </div>
    </header>
    {onPrint && <p className={styles.meta}>打印包含本版的全部比较、陈述和依据，不受筛选影响，正文草稿不在其中。</p>}
    <div className={styles.layout}>
      <div className={styles.paper}>
        <CompareView groups={comparisons} state={state} references={references}
          onChange={next => { setOrigin(null); change({ ...state, ...next }) }} />
        {sections.length > 0 && <section aria-label="简报要点" className={styles.statements}>
          {sections.map(({ kind, title, items }) => <section key={kind} aria-label={title}
            className={kind === 'hypothesis' ? styles.hypothesis : undefined}>
            <h3 tabIndex={-1} ref={kind === 'hypothesis' ? hypothesis : null}>{title}</h3>
            <ul>{items.map(({ text, refs }, i) => <li key={i}><p>{text}</p>{references(refs)}</li>)}</ul>
          </section>)}
        </section>}
      </div>
      <div className={styles.side}>
        {citations.length > 0 && <section className={styles.paper} aria-label="依据与版本">
          <h3 tabIndex={-1} ref={evidence}>依据与版本</h3>
          <label>切换来源
            <select value={source?.code ?? ''} onChange={event => change({ ...state, sourceCode: event.currentTarget.value })}>
              {!source && <option value="" disabled>请重新选择</option>}
              {citations.map(item => <option key={item.code} value={item.code}>{item.code}</option>)}
            </select>
          </label>
          {source ? <div aria-live="polite" aria-atomic="true" className={styles.source}>
            <strong>{source.label}</strong>
            <p>{source.code} · {citationVersion(source)}</p>
          </div> : <p role="alert">先前选择的来源不在本版简报中。</p>}
          <div className={styles.shortcuts}>
            {source && onOpenSource && <button type="button" disabled={busy} onClick={() => onOpenSource(source)}>
              打开此版依据
            </button>}
            {origin && <button type="button" onClick={() =>
              (origin.isConnected ? origin : title.current)?.focus()}>返回引用处</button>}
          </div>
        </section>}
        {body !== undefined && <section className={styles.paper} aria-label="简报正文">
          <h3>简报正文</h3>
          {onBodyChange ? <>
            <p className={styles.meta}>编辑正文不会改动实验记录和已核对的数据。</p>
            <label htmlFor={draftId}>正文草稿</label>
            <textarea id={draftId} ref={draft} value={body} disabled={busy} rows={7}
                onChange={event => onBodyChange(event.currentTarget.value)} />
            {onSave && <button className={styles.primary} type="button" disabled={busy}
              onClick={() => onSave(body)}>保存简报版本</button>}
          </> : <p className={styles.body}>{body || '本版没有附加正文。'}</p>}
        </section>}
      </div>
    </div>
  </section>
}
