import { useLayoutEffect, useRef, useState } from 'react'
import { Check } from '@sinclair/typebox/value'
import {
  restoreCompleted, restoreValidated, type RestoreCompleted, type RestoreValidated,
} from '../../../contracts/recovery.ts'
import {
  buildRestoreValidationSignature, evaluateRestorePackageMatch, evaluateRestorePreflight, mapRecoveryError,
} from '../views/recovery/recovery-state.ts'
import styles from './private-backup.module.css'

type Props = {
  port: {
    validate(file: File, key: string, signal: AbortSignal): Promise<RestoreValidated>
    confirm(validation: RestoreValidated, key: string, signal: AbortSignal): Promise<RestoreCompleted>
  }
  signal: AbortSignal
  offline: boolean
}
type Ticket = { value: RestoreValidated, signature: string, expiresAt: string }
type Step =
  | { phase: 'select', error?: string }
  | { phase: 'checking' }
  | { phase: 'ready', ticket: Ticket, checked: boolean }
  | { phase: 'sending' | 'unknown', ticket: Ticket, key: string }
  | { phase: 'done', result: RestoreCompleted }

const refused = new Set(['INVALID_INPUT', 'OPERATION_REUSED', 'NOT_FOUND', 'TARGET_NOT_EMPTY',
  'BACKUP_INVALID', 'QUOTA_EXCEEDED', 'FILE_TOO_LARGE'])
const expired = '预检已过期，请重新预检备份。'

// Reject unrecognized package versions before uploading a private file.
// Only the service can verify integrity, ownership and the empty target.
async function checkHeader(file: File, signal: AbortSignal) {
  const expected = restoreValidated.properties.formatVersion.const + '\n'
  const reader = new FileReader()
  const stop = () => reader.abort()
  signal.addEventListener('abort', stop, { once: true })
  try {
    const bytes = await new Promise<ArrayBuffer>((resolve, reject) => {
      reader.onloadend = () => {
        if (reader.result instanceof ArrayBuffer) resolve(reader.result)
        else reject(new Error('BACKUP_INVALID'))
      }
      reader.readAsArrayBuffer(file.slice(0, expected.length + 4))
    })
    signal.throwIfAborted()
    const header = String.fromCharCode(...new Uint8Array(bytes.slice(0, expected.length)))
    if (header !== expected) {
      if (header.startsWith('eln-handoff/')) throw new Error('HANDOFF_PACKAGE_REJECTED')
      if (header.startsWith('eln-method/')) throw new Error('METHOD_PACKAGE_REJECTED')
      // The product also exports a method as a ZIP. Do not guess its contents or unzip it.
      if (header.startsWith('PK\x03\x04')) throw new Error('ZIP_PACKAGE_REJECTED')
      throw new Error(header.startsWith('eln-backup/') ? 'FORMAT_UNSUPPORTED' : 'BACKUP_INVALID')
    }
    // K7 places the manifest length (big endian) after the version line
    // and the 32-byte checksum after all contents. Reject impossible sizes.
    if (bytes.byteLength < expected.length + 4) throw new Error('BACKUP_INVALID')
    const length = new DataView(bytes).getUint32(expected.length)
    if (!length || length > file.size - bytes.byteLength - 32) throw new Error('BACKUP_INVALID')
  } finally {
    signal.removeEventListener('abort', stop)
  }
}

function valid(value: RestoreValidated, file: File) {
  return Check(restoreValidated, value) && evaluateRestorePreflight(value).canRestore &&
    evaluateRestorePackageMatch(value, file).matches &&
    value.externalCount === value.counts.external && value.warnings.length === Number(value.externalCount > 0)
}

function matches(result: RestoreCompleted, ticket: Ticket) {
  const expected = ticket.value.counts
  return Check(restoreCompleted, result) && result.verifiedFiles === expected.files &&
    result.externalToCheck === expected.external &&
    (Object.keys(expected) as (keyof typeof expected)[]).every(key => expected[key] === result.counts[key])
}

function Summary({ counts }: { counts: RestoreValidated['counts'] }) {
  return <p>{counts.objects} 个对象 · {counts.versions} 个版本 · {counts.files} 份原件 · {counts.links} 个关联 · {counts.external} 个外链待复核</p>
}

export function PrivateRestore(props: Props) {
  const { port, signal } = props
  const [binding, setBinding] = useState({ port, signal, generation: 0 })
  if (port !== binding.port || signal !== binding.signal) {
    setBinding({ port, signal, generation: binding.generation + 1 })
    return null
  }
  return <Panel key={binding.generation} {...props} />
}

function Panel({ port, signal, offline }: Props) {
  const [locked, setLocked] = useState(signal.aborted)
  const [file, setFile] = useState<File>()
  const [step, setStep] = useState<Step>({ phase: 'select' })
  const active = useRef<AbortController | null>(null)
  const input = useRef<HTMLInputElement>(null)
  const submitted = step.phase === 'sending' || step.phase === 'unknown'

  function stop() {
    active.current?.abort()
    active.current = null
  }

  useLayoutEffect(() => {
    function lock() {
      stop()
      setLocked(true)
    }
    signal.addEventListener('abort', lock, { once: true })
    if (signal.aborted) lock()
    return () => {
      signal.removeEventListener('abort', lock)
      stop()
    }
  }, [signal])

  useLayoutEffect(() => {
    if (!offline) return
    stop()
    setStep(prev => {
      if (prev.phase === 'sending') return { ...prev, phase: 'unknown' }
      if (prev.phase === 'checking' || prev.phase === 'ready') return { phase: 'select' }
      return prev
    })
  }, [offline])

  useLayoutEffect(() => {
    if (step.phase !== 'ready') return
    const remaining = Date.parse(step.ticket.expiresAt) - Date.now()
    if (remaining > 2_147_483_647) return
    const timer = window.setTimeout(() => {
      setStep(prev => prev === step ? { phase: 'select', error: expired } : prev)
    }, remaining)
    return () => window.clearTimeout(timer)
  }, [step])

  function reject(error: unknown, attempt?: Extract<Step, { key: string }>) {
    const { code, message } = mapRecoveryError(error)
    if (code === 'SESSION_EXPIRED' || code === 'STALE_SESSION' ||
        (error && typeof error === 'object' && 'status' in error && error.status === 401)) {
      setLocked(true)
    } else if (!attempt && code === 'NOT_FOUND') {
      setStep({ phase: 'select', error: '无法核对这份备份包的归属或完整性。请确认已登录原账号，并选择原始备份包。' })
    } else if (attempt && !refused.has(code)) {
      setStep({ ...attempt, phase: 'unknown' })
    } else {
      setStep({ phase: 'select', error: message })
    }
  }

  async function validate() {
    if (!file || active.current || signal.aborted || locked || offline || submitted || step.phase === 'done') return
    const controller = new AbortController()
    active.current = controller
    setStep({ phase: 'checking' })
    try {
      await checkHeader(file, controller.signal)
      if (controller.signal.aborted) return
      const value = await port.validate(file, crypto.randomUUID(), controller.signal)
      if (controller.signal.aborted) return
      if (!valid(value, file)) throw new Error('BACKUP_INVALID')
      if (!(Date.parse(value.expiresAt) > Date.now())) {
        setStep({ phase: 'select', error: expired })
        return
      }
      const ticket = { value, signature: buildRestoreValidationSignature(value), expiresAt: value.expiresAt }
      setStep({ phase: 'ready', ticket, checked: false })
    } catch (error) {
      if (!controller.signal.aborted) reject(error)
    } finally {
      if (active.current === controller) active.current = null
    }
  }

  async function confirm() {
    if (active.current || signal.aborted || locked || offline ||
        (step.phase !== 'unknown' && !(step.phase === 'ready' && step.checked))) return
    const { ticket } = step
    // Reconciliation must replay only the original request. A committed
    // receipt may still be available after the preflight has expired.
    if (!file || (step.phase === 'ready' && file !== input.current?.files?.[0]) || !valid(ticket.value, file) ||
        ticket.signature !== buildRestoreValidationSignature(ticket.value) || ticket.expiresAt !== ticket.value.expiresAt) {
      if (step.phase === 'ready') setStep({ phase: 'select', error: '文件或预检回执已变化，请重新预检。' })
      return
    }
    if (step.phase === 'ready' && Date.parse(ticket.expiresAt) <= Date.now()) {
      setStep({ phase: 'select', error: expired })
      return
    }
    const key = step.phase === 'unknown' ? step.key : crypto.randomUUID()
    const attempt = { phase: 'sending' as const, ticket, key }
    const controller = new AbortController()
    active.current = controller
    setStep(attempt)
    try {
      const result = await port.confirm(ticket.value, key, controller.signal)
      if (controller.signal.aborted) return
      if (!matches(result, ticket)) throw new Error('INVALID_RESPONSE')
      setStep({ phase: 'done', result })
    } catch (error) {
      if (!controller.signal.aborted) reject(error, attempt)
    } finally {
      if (active.current === controller) active.current = null
    }
  }

  if (locked || signal.aborted) return <p role="alert">当前登录已失效。请重新登录原账号，核对恢复结果后再操作。</p>
  return <section className={styles.panel} aria-label="私有恢复">
    <h2>恢复私有备份</h2>
    <p>仅可恢复到同一账号的空空间，不会覆盖已有记录。备份只包含创建时已同步的数据及核验过的原件，不含本机未同步草稿和附件。</p>
    <p className={styles.warning}>外链仅恢复登记信息，请另行核对原件。请保留备份包，恢复完成前不要关闭或刷新页面。</p>
    {step.phase === 'done' ? <div className={styles.ready} role="status">
      <strong>恢复完成，已核验原件和关联。</strong>
      <Summary counts={step.result.counts} />
      <p>请刷新页面查看恢复的记录，并复核外链。</p>
    </div> : <>
      {offline && <p role="status">当前离线。{submitted ? '联网后请核实恢复结果。' : '联网后请重新预检。'}</p>}
      <label>选择私有备份包
        <input type="file" ref={input} style={{ display: 'block', maxWidth: '100%', minHeight: 44 }}
          accept=".elnbackup" disabled={submitted}
          onChange={event => {
            if (submitted) return
            stop()
            setFile(event.currentTarget.files?.[0])
            setStep({ phase: 'select' })
          }} />
      </label>
      {!submitted && <div className={styles.row}>
        <button className={styles.primary} type="button" disabled={offline || !file || step.phase === 'checking'}
          onClick={() => void validate()}>预检备份</button>
        {step.phase === 'checking' && <>
          <span role="status">正在预检备份包，尚未恢复。</span>
          <button type="button" onClick={() => { stop(); setStep({ phase: 'select' }) }}>取消预检</button>
        </>}
      </div>}
      {step.phase === 'select' && step.error && <p role="alert">{step.error}</p>}
      {step.phase === 'ready' && <div className={styles.ready}>
        <strong role="status">预检通过，目标空间为空。</strong>
        <Summary counts={step.ticket.value.counts} />
        <p>请在 <time dateTime={step.ticket.expiresAt}>{new Date(step.ticket.expiresAt).toLocaleString('zh-CN')}</time> 前确认。</p>
        <label className={styles.row}>
          <input type="checkbox" checked={step.checked}
            onChange={event => setStep({ ...step, checked: event.currentTarget.checked })} />
          <span>我已核对当前账号和备份包，确认目标为空空间，同意恢复。</span>
        </label>
        <button className={styles.primary} type="button" disabled={!step.checked || offline}
          onClick={() => void confirm()}>确认恢复</button>
      </div>}
      {step.phase === 'sending' && <p role="status">正在提交并核实恢复结果，请勿重复操作。</p>}
      {step.phase === 'unknown' && <>
        <p role="alert">恢复结果尚未确认。请按原请求核实，服务器会返回已有结果或继续执行这次恢复。请勿更换备份包。</p>
        <button className={styles.primary} type="button" disabled={offline}
          onClick={() => void confirm()}>核实恢复结果</button>
      </>}
    </>}
  </section>
}
