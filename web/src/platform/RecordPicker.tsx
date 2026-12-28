import { useLayoutEffect, useRef, useState } from 'react'
import { Dialog } from '../ui/Dialog.tsx'
import type { RecordChoice, RecordPickerPort } from './record-picker-port.ts'
import styles from './record-picker.module.css'

type Props = {
  mode?: 'review'
  port: RecordPickerPort
  version: number
  sending: boolean
  onCancelCheck?: (() => void) | undefined
  onClose: () => void
  onConfirm: (selected: readonly RecordChoice[]) => void
  onError: (error: unknown) => void
}
type Page = Awaited<ReturnType<RecordPickerPort['list']>>
const kinds: Record<string, string> = {
  experiment: '实验', observation: '观察', measurement: '测量', discussion: '讨论',
  plan: '计划', todo: '待办', note: '手记', reservation: '预约',
}

const localDate = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })

function Summary({ item }: { item: RecordChoice }) {
  const preview = Array.from(item.body.slice(0, 200))
  return <span className={styles.summary}>
    <strong>{kinds[item.kind] ?? '记录'} · 版本 {item.version}</strong>
    {item.merged && <span> · 已合并，无法关联</span>}
    <span className={styles.preview} dir="auto">
      {preview.slice(0, 96).join('') || '无正文'}{preview.length > 96 && '…'}
    </span>
    <small>修改于 <time dateTime={item.modifiedAt}>{localDate.format(new Date(item.modifiedAt))}</time></small>
    <bdi>{item.id}</bdi>
  </span>
}

export function RecordPicker(props: Props) {
  // Remount before any selection from a previous account or draft can render.
  const { port, version } = props
  const [binding, setBinding] = useState({ port, version, serial: 0 })
  if (binding.port !== port || binding.version !== version) {
    setBinding({ port, version, serial: binding.serial + 1 })
    return null
  }
  return <Picker key={binding.serial} {...props} />
}

function Picker({ port, version, sending, onClose, onConfirm, onError, onCancelCheck, mode }: Props) {
  const reviewTarget = mode === 'review'
  const limit = reviewTarget ? 1 : 10
  const [cursors, setCursors] = useState<string[]>([])
  const [page, setPage] = useState<Page>()
  const [failed, setFailed] = useState(false)
  const [selected, setSelected] = useState<readonly RecordChoice[]>([])
  const [review, setReview] = useState(false)
  const [changed, setChanged] = useState(false)
  const report = useRef(onError)
  const heading = useRef<HTMLHeadingElement>(null)
  useLayoutEffect(() => { report.current = onError }, [onError])
  useLayoutEffect(() => { heading.current?.focus() }, [review, cursors])

  useLayoutEffect(() => {
    const request = new AbortController()
    const { signal } = request
    async function load() {
      try {
        const result = await port.list(cursors.at(-1) ?? null, signal)
        if (signal.aborted) return
        if (result.nextCursor !== null && cursors.includes(result.nextCursor)) throw new Error('INVALID_CURSOR')
        // A re-read must never silently advance a previously chosen version.
        const retained = selected.filter(row => {
          const latest = result.items.find(item => item.id === row.id)
          return !latest || (!latest.merged && latest.version === row.version && latest.body === row.body &&
            latest.kind === row.kind && latest.modifiedAt === row.modifiedAt)
        })
        if (retained.length !== selected.length) {
          setChanged(true)
          setSelected(retained)
        }
        setPage(result)
      } catch (error) {
        if (signal.aborted) return
        setFailed(true)
        report.current(error)
      }
    }
    void load()
    return () => request.abort()
  }, [port, cursors])

  function navigate(next: string[]) {
    setPage(undefined)
    setFailed(false)
    setChanged(false)
    setCursors(next)
  }

  function toggle(item: RecordChoice) {
    if (sending || item.merged) return
    setSelected(rows => rows.some(row => row.id === item.id)
      ? rows.filter(row => row.id !== item.id)
      : rows.length < limit ? [...rows, item] : rows)
  }

  const next = page?.nextCursor
  const blocked = sending || !page || !selected.length
  return <Dialog open title={reviewTarget ? '选择核对记录' : '关联已有记录'} dismissible={!sending || !!onCancelCheck}
    onClose={() => { if (onCancelCheck) onCancelCheck(); else if (!sending) onClose() }}
    description={reviewTarget ? '只在本系统核对这条记录的版本和字段。模型不会收到目标记录的正文。' : `将草稿第 ${version} 版作为来源追加到所选记录，保留原有正文。确认后固定目标和版本，失败时不会自动改挂。`}
    footer={<div className={styles.controls}>
      {onCancelCheck ? <button type="button" onClick={onCancelCheck}>取消核对</button> : review
        ? <button type="button" disabled={sending} onClick={() => setReview(false)}>返回选择</button>
        : <span role="status">已选 {selected.length} / {limit}</span>}
      {review
        ? <button type="button" className={styles.primary} disabled={blocked}
            onClick={() => onConfirm(selected)}>{reviewTarget ? '用这版核对' : onCancelCheck ? '正在核对…' : sending ? '正在关联…' : '确认关联并同步'}</button>
        : <button type="button" className={styles.primary} disabled={blocked}
            onClick={() => setReview(true)}>核对已选记录</button>}
    </div>}>
    <h3 className={styles.heading} tabIndex={-1} ref={heading}>
      {review ? `请核对以下 ${selected.length} 条记录` : `选择记录 · 第 ${cursors.length + 1} 页`}
    </h3>
    {review ? <ol className={styles.items}>
      {selected.map(item => <li key={item.id}><Summary item={item} /></li>)}
    </ol> : <>
      {changed && <p role="alert">部分已选记录发生变化，已取消勾选。请重新核对。</p>}
      {failed ? <div className={styles.controls}>
        <span role="alert">暂时无法读取记录。请检查网络和登录状态。</span>
        <button type="button" disabled={sending} onClick={() => navigate([...cursors])}>重试</button>
      </div> : !page ? <p role="status">正在读取记录…</p> :
        !page.items.length ? <p role="status">本页没有记录。</p> :
        <ul className={styles.items}>
          {page.items.map(item => {
            const checked = selected.some(row => row.id === item.id)
            return <li key={item.id}>
              <label className={styles.choice}>
                <input type="checkbox" checked={checked}
                  disabled={sending || item.merged || (!checked && selected.length >= limit)}
                  onChange={() => toggle(item)} />
                <Summary item={item} />
              </label>
            </li>
          })}
        </ul>}
      {(cursors.length > 0 || next) && <nav className={styles.controls} aria-label="记录翻页">
        <button type="button" disabled={sending || !cursors.length}
          onClick={() => navigate(cursors.slice(0, -1))}>上一页</button>
        <button type="button" disabled={sending || !next}
          onClick={() => { if (next) navigate([...cursors, next]) }}>下一页</button>
      </nav>}
    </>}
  </Dialog>
}
