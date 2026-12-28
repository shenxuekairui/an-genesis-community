import { useLayoutEffect, useRef, useState } from 'react'
import { Check } from '@sinclair/typebox/value'
import { recordReceipt, type RecordReceipt } from '../../../contracts/records.ts'
import type { ModelPreview } from '../../../contracts/model-preview.ts'
import type { AiReport } from './photo-ai-types.ts'
import styles from './desktop-photo-drafts.module.css'

export type DesktopPhotoDraftOption = {
  label: string
  report: AiReport
  save: (report: AiReport, signal: AbortSignal) => Promise<RecordReceipt>
}
type Props = { options: readonly DesktopPhotoDraftOption[], preview: ModelPreview, active: boolean, signal: AbortSignal }
type Row = DesktopPhotoDraftOption & {
  showEmpty?: boolean
  checked: boolean, state: 'edit' | 'invalid' | 'unknown' | 'saved', receipt?: RecordReceipt
}
const labels = {
  purpose: '实验目的', materials: '材料', plan: '实验计划', procedure: '实验步骤',
  observation: '观察', result: '结果', interpretation: '解释', todo: '待办',
} satisfies Record<keyof AiReport['sections'], string>

export function DesktopPhotoDrafts(props: Props) {
  const { options, signal, preview } = props
  const [scope, setScope] = useState({ signal, preview, serial: 0 })
  if (signal !== scope.signal || preview !== scope.preview) {
    setScope({ signal, preview, serial: scope.serial + 1 })
    return null
  }
  return options.length && !signal.aborted ? <Session key={scope.serial} {...props} /> : null
}

function Session({ options, preview, active, signal }: Props) {
  const [open, setOpen] = useState(false)
  const [retired, setRetired] = useState(false)
  const [selected, select] = useState(0)
  // Each save closure owns one idempotency key. Keep it together with its
  // exact request even when the user switches drafts or collapses the panel.
  const [rows, setRows] = useState<Row[]>(() => options.map(o => ({ ...o, checked: false, state: 'edit' })))
  const [loading, setLoading] = useState(false)
  const request = useRef<AbortController | null>(null)
  const [loaded, setLoaded] = useState(new Set<number>())
  const [failed, setFailed] = useState(false)
  const [zoom, setZoom] = useState<number>()
  const items = preview.renderedInputs.items
  const images = items.filter(item => item.kind === 'image').length
  const ready = images > 0 && !failed && loaded.size === images
  const row = rows[selected]!
  const { report, state } = row
  const keys = Object.keys(labels) as (keyof typeof labels)[]
  const optional = keys.filter(key => !options[selected]?.report.sections[key])
  const locked = state === 'unknown' || state === 'saved' || loading || !active
  const empty = ![report.body, ...Object.values(report.sections)].some(text => text.trim())
  const risk = rows.some((r, i) => (i === 0) !== (selected === 0) && (r.state === 'unknown' || r.state === 'saved'))

  useLayoutEffect(() => {
    const retire = () => setRetired(true)
    signal.addEventListener('abort', retire, { once: true })
    return () => {
      signal.removeEventListener('abort', retire)
      request.current?.abort()
    }
  }, [signal])

  function update(patch: Partial<Row>) {
    const submitted = patch.state === 'saved' || patch.state === 'unknown'
    setRows(old => old.map((r, i) => {
      if (i === selected) return { ...r, ...patch }
      // A new overlapping submission changes what the user is agreeing to.
      return submitted && (i === 0) !== (selected === 0) ? { ...r, checked: false } : r
    }))
  }

  function edit(value: string, key?: keyof AiReport['sections']) {
    if (locked) return
    const sections = { ...report.sections }
    if (key && value) sections[key] = value
    else if (key) delete sections[key]
    update({ report: { ...report, body: key ? report.body : value, sections }, checked: false, state: 'edit' })
  }

  async function save() {
    if (!active || signal.aborted || request.current || state === 'saved' ||
        (state !== 'unknown' && (!row.checked || !ready || empty))) return
    const controller = new AbortController()
    const life = AbortSignal.any([controller.signal, signal])
    request.current = controller
    setLoading(true)
    try {
      const receipt = await row.save(report, life)
      if (life.aborted) return
      if (!Check(recordReceipt, receipt) || receipt.runId || receipt.version !== 1) throw new Error('SAVE_UNCONFIRMED')
      update({ state: 'saved', receipt })
    } catch (error) {
      if (life.aborted) return
      const invalid = state !== 'unknown' && error instanceof Error && error.message === 'INVALID_INPUT'
      update({ checked: false, state: invalid ? 'invalid' : 'unknown' })
    } finally {
      request.current = null
      if (!life.aborted) setLoading(false)
    }
  }

  if (retired || signal.aborted) return null
  return <section className={styles.panel} aria-label="照片实验草稿">
    <button type="button" aria-expanded={open} disabled={!active && !open}
      onClick={() => { setOpen(!open); setLoaded(new Set()); setFailed(false); setZoom(undefined) }}>{open ? '收起实验草稿' : '核对实验草稿'}</button>
    {open && <>
      {rows.length > 1 && <>
        <div role="group" aria-label="切换实验草稿" className={styles.choices}>
          {rows.map((r, i) => <button type="button" key={i} aria-pressed={i === selected} aria-label={r.label}
            disabled={loading} onClick={() => select(i)}>
            {r.label}{r.state === 'saved' ? ' · 已保存' : r.state === 'unknown' ? ' · 待查回执' : ''}
          </button>)}
        </div>
        <p className={risk ? styles.warning : undefined}>{risk ? '另一种整理方式已提交。' : ''}
          合并稿与分组稿使用同一批材料，同时保存可能重复记录。</p>
      </>}
      <div className={styles.columns}>
        <aside aria-label="原图与转写" className={styles.source} tabIndex={0}>
          {items.map((item, i) => item.kind === 'text' ? <pre key={i}>{item.text}</pre> :
            <figure key={i}>
              <button type="button" aria-expanded={zoom === i} onClick={() => setZoom(zoom === i ? undefined : i)}>
                {zoom === i ? '还原' : '放大'}原图 {i + 1}
              </button>
              <div className={styles.image} tabIndex={0}>
                <img className={zoom === i ? styles.zoom : undefined} alt={'原图 ' + (i + 1)}
                  src={'data:image/png;base64,' + item.pngBase64}
                  onLoad={e => {
                    if (e.currentTarget.naturalWidth && e.currentTarget.naturalHeight) setLoaded(set => new Set(set).add(i))
                    else setFailed(true)
                  }} onError={() => setFailed(true)} />
              </div>
            </figure>)}
          {(!images || failed) && <p role="alert">原图未能显示，请收起后重新打开核对。</p>}
          <h4>转写对照</h4>
          <pre>{report.transcript || '没有可读文字'}</pre>
        </aside>
        <div className={styles.editor}>
          <h4>{row.label}</h4>
          {!!report.warnings.length && <div className={styles.guidance}>
            {report.warnings.map((warning, i) => <p key={i}>{warning}</p>)}
          </div>}
          <label>正文<textarea rows={3} value={report.body} readOnly={locked}
            onChange={e => edit(e.currentTarget.value)} /></label>
          {keys.filter(key => row.showEmpty || report.sections[key] || !optional.includes(key)).map(key =>
            <label key={key}>{labels[key]}
              <textarea rows={report.sections[key] ? 3 : 2} value={report.sections[key] ?? ''} readOnly={locked}
                onChange={e => edit(e.currentTarget.value, key)} />
            </label>)}
          {!locked && optional.some(key => !report.sections[key]) &&
            <button className={styles.more} type="button" aria-expanded={!!row.showEmpty}
              onClick={() => update({ showEmpty: !row.showEmpty })}>
              {row.showEmpty ? '收起空白项' : '补充其他栏目'}
            </button>}
          {row.receipt ? <p role="status">已保存为未执行草稿 · 记录号 {row.receipt.recordId}</p> : <>
            {state === 'unknown' ? <p role="alert">保存结果尚未确认，内容已锁定。请沿用原请求核对，避免重复创建。</p> :
              <label className={styles.check}>
                <input type="checkbox" checked={row.checked} disabled={locked || !ready || empty}
                  onChange={e => update({ checked: e.currentTarget.checked })} />
                我已对照原图核对本稿，保存后仍为未执行状态
              </label>}
            {state === 'invalid' && <p role="alert">请检查内容与长度，修改后重新核对。</p>}
            {!active && <p role="status">恢复连接后可继续核对。</p>}
            <button type="button" className={styles.save} disabled={loading || !active ||
              (state !== 'unknown' && (!row.checked || !ready || empty))} onClick={() => void save()}>
              {loading ? '正在核对回执…' : state === 'unknown' ? '核对本次保存' : '确认保存为实验草稿'}
            </button>
          </>}
        </div>
      </div>
    </>}
  </section>
}
