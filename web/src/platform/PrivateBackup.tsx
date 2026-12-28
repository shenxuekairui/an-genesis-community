import { useLayoutEffect, useRef, useState } from 'react'
import type { BackupReady } from '../../../contracts/recovery.ts'
import { summarizePending, type PendingPort, type PendingSummary } from './pending-port.ts'
import styles from './private-backup.module.css'

type Props = {
  port: {
    create(operationId: string, signal: AbortSignal): Promise<BackupReady>
    download(job: BackupReady, signal: AbortSignal): Promise<void>
  }
  transfers: PendingPort
  offline: boolean
  active?: boolean
  signal: AbortSignal
  onPending: () => void
}

function errorCode(error: unknown) {
  if (error && typeof error === 'object' && 'code' in error) return error.code
  return error instanceof Error ? error.message : error
}

function expired(code: unknown) {
  return code === 'SESSION_EXPIRED' || code === 'STALE_SESSION'
}

function failure(code: unknown, download: boolean) {
  switch (code) {
    case 'BACKUP_EMPTY': return '服务器上还没有可备份的数据。请先同步记录，再重试创建。'
    case 'QUOTA_EXCEEDED': return '服务器备份空间不足，请在空间恢复后重试。'
    case 'BACKUP_INVALID':
    case 'ATTACHMENT_MISSING': return '备份校验未通过。请保留本机原件，核实附件同步状态后再试。'
    case 'NOT_FOUND': return '这份备份已过期或不可用，请重新创建。'
    case 'OPERATION_REUSED': return '无法核实上次创建请求，请重新打开备份页面。'
    default: return download ? '下载未确认，请检查网络后重新下载。' : '创建结果未确认，请检查网络后重试创建。'
  }
}

export function PrivateBackup(props: Props) {
  const { port, transfers, signal } = props
  const [binding, setBinding] = useState({ port, transfers, signal, generation: 0 })
  if (port !== binding.port || transfers !== binding.transfers || signal !== binding.signal) {
    setBinding({ port, transfers, signal, generation: binding.generation + 1 })
    return null
  }
  return <Panel key={binding.generation} {...props} />
}

function Panel({ port, transfers, signal, offline, active = true, onPending }: Props) {
  const [pending, setPending] = useState<'checking' | 'unknown' | PendingSummary>('checking')
  const [locked, setLocked] = useState(signal.aborted)
  const [receipt, setReceipt] = useState<{ job: BackupReady, previous: boolean }>()
  const job = receipt?.job
  const [retry, setRetry] = useState<string>()
  const [busy, setBusy] = useState<'create' | 'download'>()
  const [notice, setNotice] = useState<{ text: string, error?: boolean }>()
  const current = useRef<AbortController | null>(null)

  useLayoutEffect(() => {
    if (locked) return
    if (!active) {
      // Cleanup has aborted the previous scan or transfer. Keep the job
      // and its retry key scoped to this session, never a hidden download.
      if (current.current) {
        current.current = null
        setBusy(undefined)
        setNotice({ text: '已停止等待。请核实上一次请求或检查浏览器下载列表。' })
      }
      return
    }
    setPending('checking')
    const scan = new AbortController()
    function stop() {
      scan.abort()
      current.current?.abort()
    }
    function lock() {
      stop()
      setLocked(true)
    }
    async function check() {
      try {
        const counts = await summarizePending(transfers, scan.signal)
        if (!scan.signal.aborted) setPending(counts)
      } catch (error) {
        if (scan.signal.aborted) return
        if (expired(errorCode(error))) lock()
        else setPending('unknown')
      }
    }
    signal.addEventListener('abort', lock, { once: true })
    if (signal.aborted) lock()
    else void check()
    return () => {
      signal.removeEventListener('abort', lock)
      stop()
    }
  }, [active, locked, signal, transfers])

  async function run(download?: BackupReady) {
    if (!active || current.current || signal.aborted || offline || locked) return
    const controller = new AbortController()
    current.current = controller
    setBusy(download ? 'download' : 'create')
    setNotice(undefined)
    try {
      if (download) {
        await port.download(download, controller.signal)
        if (!controller.signal.aborted) setNotice({ text: '已提交浏览器下载，请在下载列表中确认文件已保存。' })
      } else {
        const operation = retry ?? crypto.randomUUID()
        // A failed retry may retire its key. The older receipt stays older.
        setReceipt(prior => prior && { ...prior, previous: true })
        setRetry(operation)
        const ready = await port.create(operation, controller.signal)
        if (controller.signal.aborted) return
        setReceipt({ job: ready, previous: false })
        setRetry(undefined)
      }
    } catch (error) {
      if (controller.signal.aborted) return
      const code = errorCode(error)
      if (expired(code)) setLocked(true)
      else {
        if (code === 'NOT_FOUND' || code === 'OPERATION_REUSED') {
          if (download) setReceipt(undefined)
          else setRetry(undefined)
        }
        setNotice({ text: failure(code, !!download), error: true })
      }
    } finally {
      if (!controller.signal.aborted) {
        current.current = null
        setBusy(undefined)
      }
    }
  }

  function cancel() {
    current.current?.abort()
    current.current = null
    setBusy(undefined)
    setNotice({ text: busy === 'create' ? '已停止等待，可重试创建以核实同一次请求。' : '已停止下载请求，请检查浏览器下载列表。' })
  }

  if (!active) return null
  if (locked || signal.aborted) return <p role="alert">当前登录已失效，请重新登录。</p>
  return <section className={styles.panel} aria-label="私有备份">
    <h2>私有备份</h2>
    <p>仅备份当前账号已同步到服务器并通过核验的数据和原件。本机未同步的草稿和附件不包含在内。外链只保留登记信息，请另行保存原件。</p>
    <p className={styles.warning}><strong>备份包未加密。</strong> 请下载到受保护的位置并妥善保管。</p>
    <div className={styles.row}>
      <span role="status">
        {pending === 'checking' && '正在检查本机待续传项…'}
        {pending === 'unknown' && '暂时无法核实本机待续传项，请先检查同步状态。'}
        {typeof pending === 'object' && <>
          {!pending.total && '本机暂无待续传项。'}
          {pending.local > 0 && <span>有 {pending.local} 份草稿仅保存在本机。请从“本机草稿”打开后同步。</span>}
          {pending.total > pending.local && <span>本机有待续传项。
            {pending.pending > 0 && <>{pending.pending} 个版本等待确认。</>}
            {pending.partial > 0 && <>{pending.partial} 个版本已有来源回执，尚未确认完整同步。</>}
            {pending.damaged > 0 && <>{pending.damaged} 个版本待核实，请保留本机副本。</>}
            建议先检查待续传列表，再创建备份。</span>}
        </>}
      </span>
      <button type="button" disabled={!!busy} onClick={onPending}>查看待续传</button>
    </div>
    {offline && <p role="status">当前离线，联网后可创建和下载备份。</p>}
    <div className={styles.row}>
      <button type="button" className={styles.primary} disabled={offline || !!busy}
        onClick={() => void run()}>{retry && busy !== 'create' ? '重试创建' : '创建备份'}</button>
      {busy && <>
        <span role="status">{busy === 'create' ? '正在创建备份…' : '正在下载并核验备份…'}</span>
        <button type="button" onClick={cancel}>取消</button>
      </>}
    </div>
    {notice && <p role={notice.error ? 'alert' : 'status'}>{notice.text}</p>}
    {job && <div className={styles.ready}>
      <strong role="status">{receipt.previous ? '上一次创建的备份' : '备份已创建'}</strong>
      <p>{job.bytes.toLocaleString('zh-CN')} 字节 · 请在 <time dateTime={job.expiresAt}>
        {new Date(job.expiresAt).toLocaleString('zh-CN')}</time> 前下载</p>
      <p>SHA-256 <code>{job.sha256}</code></p>
      <button type="button" className={styles.primary} disabled={offline || !!busy}
        onClick={() => void run(job)}>{receipt.previous ? '下载上一次的备份' : '下载备份'}</button>
    </div>}
  </section>
}
