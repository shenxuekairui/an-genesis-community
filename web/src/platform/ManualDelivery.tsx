import { useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { DeliveryStatus } from './delivery-history.ts'
import type { Session } from '../../../contracts/core.ts'
import { Dialog } from '../ui/Dialog.tsx'
import { JournalIcon } from '../ui/JournalIcon.tsx'
import { PartialPendingIcon, SyncedCheckIcon } from '../ui/Icons.tsx'
import type { openDeviceDrafts } from './device-drafts.ts'
import { enqueueDelivery, previewDelivery, sendDelivery, type RetryTarget } from './manual-delivery.ts'
import styles from './manual-delivery.module.css'

type Props = {
  draftId: string, index: number, offline?: boolean, store: Awaited<ReturnType<typeof openDeviceDrafts>>,
  retry?: { target: RetryTarget, onConfirmed: () => void, onFailed: (reason: string) => void },
  paused?: boolean, receipts?: readonly DeliveryStatus[] | undefined,
  session: Session, signal: AbortSignal, disabled: boolean, onExpired: () => void, onSettled?: () => void, onBusyChange?: (value: boolean) => void,
}
type Preview = Awaited<ReturnType<typeof previewDelivery>>
type Phase = 'closed' | 'reading' | 'ready' | 'sending'

function message(code: unknown, sending: boolean, offline = false) {
  switch (code) {
    case 'ALREADY_CONFIRMED': return '此版本已有回执，请刷新发送记录核对。'
    case 'MANUAL_REQUIRED': return '发送已暂停，请重新在线核验账号后手动处理。'
    case 'DRAFT_PENDING': return '这份草稿有未完成的保存，请先打开草稿核对。'
    case 'MISSING_ORIGINAL': return '原件缺失或校验失败，无法发送。请先找回原件。'
    case 'CONSENT_REQUIRED': return '需要确认大文件，请重新核对附件。'
    case 'FILE_TOO_LARGE': return '原件超过当前账号的文件大小上限，无法发送。'
    case 'COMMAND_TOO_LARGE': return '正文或附件清单过长，请拆分后发送。'
    case 'DELIVERY_BUSY': return '正在发送或等待重试，请稍后再核对。'
    case 'VERSION_CONFLICT': return '草稿版本已变化，请刷新列表并重新核对。'
    default:
      if (!sending) return '无法读取已保存的版本，请稍后重试。'
      return offline ? '未确认加入待发，请刷新发送记录核对。' : '尚未收到完整确认。请检查连接，稍后重试同一版本。'
  }
}

export function ManualDelivery(props: Props) {
  const { draftId, session, store, signal } = props
  // Replace the entire dialog and its consent before exposing another login or policy.
  const target = props.retry?.target
  const key = [draftId, session.userId, session.spaceId, session.promptBytes, session.maxFileBytes, !!props.offline,
    target?.draftId, target?.operationId, target?.version].join('/')
  const [binding, setBinding] = useState({ key, store, signal, serial: 0 })
  if (binding.key !== key || binding.store !== store || binding.signal !== signal) {
    setBinding({ key, store, signal, serial: binding.serial + 1 })
    return null
  }
  return <Send key={binding.serial} {...props} />
}

function Send({ draftId, index, session, store, signal, receipts, disabled, paused = false, offline = false, retry, onExpired, onSettled, onBusyChange }: Props) {
  const [phase, setPhase] = useState<Phase>()
  const [preview, setPreview] = useState<Preview>()
  const [consent, setConsent] = useState(false)
  const [notice, setNotice] = useState('')
  const [outcome, setOutcome] = useState<
    { state: 'confirmed', version: number, id: string } | { state: 'queued', version: number, operationId: string }
  >()
  // A background send can settle while the offline notebook remains open.
  // Match the immutable operation, never just the current draft or list index.
  useLayoutEffect(() => {
    if (signal.aborted || outcome?.state !== 'queued') return
    const match = receipts?.find(row => row.state === 'confirmed' && row.draftId === draftId &&
      row.operationId === outcome.operationId && row.version === outcome.version)
    if (match?.recordId) setOutcome({ state: 'confirmed', version: outcome.version, id: match.recordId })
  }, [draftId, outcome, receipts, signal])
  const [locked, setLocked] = useState(false)
  const open = !!phase && phase !== 'closed'
  const sending = phase === 'sending'
  const tooLarge = preview?.files.some(file => file.bytes > session.maxFileBytes)
  const large = preview?.files.some(file => file.bytes > session.promptBytes)
  const blocked = paused || disabled || phase !== 'ready' || tooLarge || (large && !consent)
  const attempt = useRef<AbortController | null>(null)
  const dispatch = useRef(false)
  const mounted = useRef(false)
  const button = useRef<HTMLButtonElement>(null)
  const expire = useRef(onExpired)

  useLayoutEffect(() => { expire.current = onExpired }, [onExpired])
  useLayoutEffect(() => {
    mounted.current = true
    function lock() {
      attempt.current?.abort()
      setLocked(true)
    }
    signal.addEventListener('abort', lock, { once: true })
    return () => {
      mounted.current = false
      signal.removeEventListener('abort', lock)
      attempt.current?.abort()
    }
  }, [signal])

  function close() {
    if (paused || sending || dispatch.current) return
    attempt.current?.abort()
    attempt.current = null
    reset()
  }

  function reset() {
    setPreview(undefined)
    setConsent(false)
    setPhase('closed')
  }

  useLayoutEffect(() => {
    if (!open || signal.aborted || locked) return
    function back(event: Event) {
      event.preventDefault()
      event.stopImmediatePropagation()
      close()
    }
    window.addEventListener('eln-device-back', back, true)
    return () => window.removeEventListener('eln-device-back', back, true)
  })

  async function run(row?: Preview) {
    if (paused || disabled || locked || signal.aborted || attempt.current || (row ? blocked : open) || (retry && offline)) return
    const controller = new AbortController()
    const request = controller.signal
    const release = () => onBusyChange?.(false)
    attempt.current = controller
    dispatch.current = !!row
    setNotice('')
    setOutcome(undefined)
    setPhase(row ? 'sending' : 'reading')
    try {
      if (!row) {
        const current = await previewDelivery(store, draftId, request, retry?.target)
        if (request.aborted) return
        setPreview(current)
        setPhase('ready')
      } else {
        // Rebinding or revocation can retire this dialog before native delivery
        // settles. Release this attempt once, never a later attempt's lock.
        request.addEventListener('abort', release, { once: true })
        onBusyChange?.(true)
        if (request.aborted) return
        const result = offline
          ? await enqueueDelivery(store, row, !!large && consent, request)
          : await sendDelivery(store, row, !!large && consent, request)
        if (request.aborted) return
        reset()
        if (retry && 'recordId' in result) {
          retry.onConfirmed()
          return
        }
        setOutcome('recordId' in result ? { state: 'confirmed', version: row.version, id: result.recordId }
          : { ...result, operationId: row.operationId })
      }
    } catch (error) {
      if (!mounted.current || signal.aborted) return
      const code = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code
        : error instanceof Error ? error.message : error
      if (code === 'SESSION_EXPIRED' || code === 'STALE_SESSION' || code === 'POLICY_CHANGED') {
        attempt.current?.abort()
        setLocked(true)
        expire.current()
      } else if (!request.aborted) {
        reset()
        const reason = retry && code === 'VERSION_CONFLICT' ? '待发记录已变化，请刷新发送状态后核对。' : message(code, !!row, offline)
        // The background sender may already have settled this operation
        // before its preview opened. Retire the stale action in that case.
        if (retry && (row || code === 'VERSION_CONFLICT')) retry.onFailed(reason)
        else setNotice(reason)
      }
    } finally {
      if (row) {
        request.removeEventListener('abort', release)
        if (!request.aborted) release()
      }
      if (attempt.current === controller) {
        dispatch.current = false
        attempt.current = null
        if (row && !signal.aborted && mounted.current) onSettled?.()
      }
    }
  }

  if (locked || signal.aborted) return null
  const action = offline ? '加入待发' : preview?.replay ? '重试此版本' : '确认发送'
  const progress = offline ? '正在加入待发…' : '正在发送…'
  return <div className={styles.action + (retry ? '' : ' ' + styles.draftAction)}>
    <button type="button" ref={button} className={styles.trigger} disabled={paused || disabled || open}
      aria-label={retry ? undefined : (offline ? '安排发送草稿 ' : '发送草稿 ') + index}
      aria-haspopup="dialog" onClick={() => void run()}>
      {retry ? '核对并重试' : <>
        <JournalIcon name="send" size={19} />{offline ? '安排发送' : '发送'}
      </>}
    </button>
    {notice && <p role="alert">{notice}</p>}
    {outcome?.state === 'confirmed' && <div role="status" className={styles.confirmed}>
      <strong><SyncedCheckIcon size={19} />第 {outcome.version} 版已发送</strong>
      <label>记录 ID<input readOnly value={outcome.id} onFocus={e => e.currentTarget.select()} /></label>
    </div>}
    {outcome?.state === 'queued' && <div role="status" className={styles.queued}>
      <strong><PartialPendingIcon size={19} />第 {outcome.version} 版已加入待发</strong>
      <p>尚未确认送达，请查看发送记录。</p>
    </div>}
    {phase && createPortal(<Dialog open={open && !paused} title={offline ? '安排联网发送' : '发送到电脑'} returnFocusTo={button.current}
      dismissible={!sending} onClose={close} footer={preview && <button type="button" className={styles.confirm}
        disabled={blocked} onClick={() => void run(preview)}>{sending ? progress : action}</button>}>
      {phase === 'reading' && <div role="status">正在核对本机草稿…</div>}
      {preview && <div className={styles.preview}>
        <strong>草稿 {index} · 第 {preview.version} 版</strong>
        {offline && <p>加入待发只保存发送安排。联网后自动核验本账号授权，通过后才会发送。</p>}
        {preview.replay ? <p role="alert">尚未收到确认。用原编号重试此版本，不发送后续修改。</p>
          : <p>此版本将作为新笔记发送，本机原件保留。中断后，联网且核验通过会自动重试。</p>}
        {preview.olderPending && <p role="alert">还有更早的未完成保存，仍保留在本机。本次仅发送上方标明的已保存版本。</p>}
        <div className={styles.body}>{preview.text || '无正文'}</div>
        {preview.files.length > 0 && <ol>{preview.files.map(file =>
          <li key={file.localFileId}><bdi>{file.name}</bdi> · {file.bytes} 字节
            {file.bytes > session.maxFileBytes ? '（超限）' : file.bytes > session.promptBytes ? '（大文件）' : ''}
          </li>)}</ol>}
        {tooLarge ? <p role="alert">{message('FILE_TOO_LARGE', false)}</p> : large &&
          <label><input type="checkbox" disabled={paused || disabled || sending} checked={consent}
            onChange={event => { if (!paused && !disabled && !sending) setConsent(event.currentTarget.checked) }} />同意发送大文件</label>}
        {sending && <div role="status">{offline ? '正在保存待发安排。' : '正在核对电脑端回执，请等待确认。'}</div>}
      </div>}
    </Dialog>, document.body)}
  </div>
}
