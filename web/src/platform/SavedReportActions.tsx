import { useLayoutEffect, useRef, useState } from 'react'
import type { ReportSnapshot } from '../../../contracts/report.ts'
import { isSavedReport, type SavedReport } from '../../../contracts/report-history.ts'
import { renderReportCsv, renderReportMarkdown, renderSavedMarkdown } from '../../../modules/render/document/index.ts'
import { renderReport, renderSavedReport } from '../../../modules/render/report/index.ts'
import type { ReportHistoryClient } from './report-history-client.ts'
import { printReport, type PrintResult } from './report-print.ts'
import styles from './report-desk.module.css'

function saveFile(blob: Blob, version: number, format: 'html' | 'md' | 'csv' | 'pdf') {
  const link = document.createElement('a')
  link.download = 'an-genesis-report-v' + version + '.' + format
  const url = URL.createObjectURL(blob)
  try {
    link.href = url
    link.click()
  } finally { setTimeout(() => URL.revokeObjectURL(url), 1000) }
}

export function downloadReport(report: ReportSnapshot, format: 'html' | 'md' | 'csv', saved?: SavedReport) {
  if (saved && (saved.snapshot !== report || !isSavedReport(saved))) throw new Error('INVALID_REPORT_VERSION')
  const [text, type] = format === 'html' ? [saved ? renderSavedReport(saved) : renderReport(report), 'text/html'] as const :
    format === 'md' ? [saved ? renderSavedMarkdown(saved) : renderReportMarkdown(report), 'text/markdown'] as const :
      [renderReportCsv(report), 'text/csv'] as const
  saveFile(new Blob([text], { type: type + ';charset=utf-8' }), report.version, format)
}

type SavedProps = {
  report: SavedReport, busy: boolean, signal: AbortSignal,
  client: Pick<ReportHistoryClient, 'downloadPdf'>, offline: boolean,
}

function usePdf({ report, busy, signal, client, offline }: SavedProps) {
  const job = useRef<AbortController | null>(null)
  const [state, setState] = useState<'idle' | 'loading' | 'cancelled' | 'sent' | 'failed'>('idle')
  const disabled = busy || offline || signal.aborted || !client.downloadPdf
  useLayoutEffect(() => {
    const stop = () => setState('idle')
    setState('idle')
    signal.addEventListener('abort', stop, { once: true })
    return () => {
      signal.removeEventListener('abort', stop)
      job.current?.abort()
      job.current = null
    }
  }, [report, busy, signal, client, offline])

  async function start() {
    if (job.current || disabled || signal.aborted || !client.downloadPdf) return
    const task = new AbortController()
    const life = AbortSignal.any([task.signal, signal])
    job.current = task
    setState('loading')
    try {
      if (!isSavedReport(report)) throw new Error('INVALID_REPORT_VERSION')
      // The authenticated client verifies the PDF for this immutable version.
      // No editor state, current-head lookup or locally generated PDF is used.
      const blob = await client.downloadPdf(report, life)
      if (life.aborted || job.current !== task) return
      saveFile(blob, report.version, 'pdf')
      setState('sent')
    } catch {
      if (!life.aborted && job.current === task) setState('failed')
    } finally {
      if (job.current === task) job.current = null
    }
  }

  function cancel() {
    job.current?.abort()
    job.current = null
    setState('cancelled')
  }
  const unavailable = '可使用“系统打印或另存为 PDF”，或下载 HTML 后打印。'
  return { disabled, start, cancel, loading: state === 'loading',
    message: !client.downloadPdf ? <p>当前未启用 PDF 下载。{unavailable}</p> :
      offline ? <p>联网后可下载 PDF。{unavailable}</p> :
      state === 'loading' ? <p role="status">正在准备第 {report.version} 版 PDF…</p> :
      state === 'failed' ? <p role="alert">暂时无法下载 PDF，请重试。{unavailable}</p> :
      state === 'cancelled' ? <p role="status">已取消 PDF 下载。</p> :
      state === 'sent' ? <p role="status">已发起第 {report.version} 版 PDF 下载，请查看浏览器下载记录。</p> : null }
}

export function SnapshotActions({ snapshot, signal, busy, download, saved, pdf }: {
  saved?: SavedReport
  pdf?: ReturnType<typeof usePdf>
  snapshot: ReportSnapshot
  signal: AbortSignal
  busy: boolean
  download: (report: ReportSnapshot, format: 'md' | 'csv' | 'html') => void
}) {
  const job = useRef<AbortController | null>(null)
  const [phase, setPhase] = useState<'idle' | 'preparing' | 'waiting' | PrintResult>('idle')
  const preparing = phase === 'preparing'
  const pending = preparing || phase === 'waiting'
  const fallback = saved ? '使用“下载 HTML”' : '使用“打印完整快照”下载 HTML'

  useLayoutEffect(() => {
    setPhase('idle')
    return () => {
      job.current?.abort()
      job.current = null
    }
  }, [snapshot, saved, signal, busy])

  async function start() {
    if (signal.aborted || job.current || busy) return
    const controller = new AbortController()
    job.current = controller
    const lifetime = AbortSignal.any([controller.signal, signal])
    setPhase('preparing')
    const result = await printReport(snapshot, lifetime, () => setPhase('waiting'), saved)
    if (lifetime.aborted || job.current !== controller) return
    job.current = null
    setPhase(result)
  }

  function stop() {
    job.current?.abort()
    job.current = null
    setPhase(preparing ? 'cancelled' : 'unknown')
  }

  return <div className={styles.panel} role="group" aria-label="下载简报快照">
    {saved ? <p>导出第 {saved.version} 版。PDF、HTML、Markdown 和打印包含这版的已保存正文。
      CSV 只列结构化内容。未保存的修改不会导出。</p> :
      <p>打印第 {snapshot.version} 版完整快照。如系统支持，可在打印窗口选择“另存为 PDF”。预览不直接下载 PDF。</p>}
    <div className={styles.actions}>
      {saved && pdf && <>
        <button type="button" disabled={pdf.disabled || pdf.loading} onClick={() => void pdf.start()}>下载 PDF</button>
        {pdf.loading && <button type="button" onClick={pdf.cancel}>取消 PDF 下载</button>}
      </>}
      {saved && <button type="button" disabled={busy} onClick={() => download(snapshot, 'html')}>下载 HTML</button>}
      <button type="button" disabled={busy} onClick={() => download(snapshot, 'md')}>下载 Markdown</button>
      <button type="button" disabled={busy} onClick={() => download(snapshot, 'csv')}>下载 CSV</button>
      <button type="button" disabled={busy || pending} onClick={() => void start()}>系统打印或另存为 PDF</button>
      {pending && <button type="button" onClick={stop}>{preparing ? '取消准备' : '停止等待'}</button>}
    </div>
    {saved && pdf?.message}
    {preparing && <p role="status">正在准备打印内容…</p>}
    {phase === 'waiting' && <p role="status">请在系统窗口完成或取消打印。若未弹出，可停止等待，{fallback}。</p>}
    {phase === 'cancelled' && <p role="status">已取消打印准备。</p>}
    {phase === 'dismissed' && <p role="status">是否打印或保存请以系统结果为准。</p>}
    {phase === 'unknown' && <p role="status">无法确认打印结果，请先检查系统窗口或保存位置，再决定是否重试。</p>}
    {phase === 'failed' && <p role="alert">无法打开系统打印。请重试，或{fallback} 后打印。</p>}
  </div>
}

export function SavedReportActions(props: SavedProps) {
  const { report, busy, signal } = props
  const pdf = usePdf(props)
  const [failed, setFailed] = useState(false)
  useLayoutEffect(() => setFailed(false), [report])
  return <>
    <SnapshotActions saved={report} pdf={pdf} snapshot={report.snapshot} signal={signal} busy={busy}
      download={(snapshot, format) => {
        if (signal.aborted || busy || snapshot !== report.snapshot) return
        setFailed(false)
        try { downloadReport(snapshot, format, report) } catch { setFailed(true) }
      }} />
    {failed && <p role="alert">本版文件生成失败，请核对版本后重试。</p>}
  </>
}
