import { useId, useLayoutEffect, useRef, useState } from 'react'
import { Equal } from '@sinclair/typebox/value'
import { renderedInputs } from '../../../contracts/model-preview.ts'
import type { SavedReport } from '../../../contracts/report-history.ts'
import { SelectableText } from './SelectableText.tsx'
import {
  markReportProse, reportProseSelection, type ReportProseMark, type ReportProseSelection,
} from './report-prose-selection.ts'
import styles from './ReportProsePicker.module.css'

type Props = {
  head: SavedReport
  draft: string
  available: boolean
  onSelection: (value: ReportProseSelection | undefined) => void
}
type Choice = { mark: ReportProseMark, cuts: number[], editing: number | null }
const limit = renderedInputs.properties.items.maxItems!

export function ReportProsePicker({ head, draft, available, onSelection }: Props) {
  const [opened, setOpened] = useState<SavedReport>()
  const trigger = useRef<HTMLButtonElement>(null)
  const id = useId()
  const reason = draft !== head.body ? '正文有未保存的修改，请先保存或放弃修改。'
    : !head.body.trim() ? '请先编辑并保存简报正文。' : ''
  const disabled = !available || !!reason
  const open = !!opened && !disabled && (opened === head || Equal(opened, head))
  // Never paint or revive an old passage on an edition or availability change.
  useLayoutEffect(() => {
    if (opened && !open) setOpened(undefined)
  }, [open, opened])

  function close() {
    setOpened(undefined)
    trigger.current?.focus()
  }

  return <div className={styles.picker} onKeyDown={event => {
    if (open && event.key === 'Escape') {
      event.stopPropagation()
      event.preventDefault()
      close()
    }
  }}>
    <button type="button" ref={trigger} disabled={disabled} aria-expanded={open}
      aria-controls={open ? id : undefined} aria-describedby={reason ? id + '-why' : undefined}
      onClick={() => open ? close() : setOpened(head)}>选择整理范围</button>
    {reason && <p id={id + '-why'}>{reason}</p>}
    {open && <section className={styles.panel} id={id} aria-label="简报正文选区">
      <Passage head={head} draft={draft} onSelection={onSelection} close={close} />
    </section>}
  </div>
}

// A cut is always an absolute UTF-16 position in the original textarea.
// Keep the trimmed group's true start even if identical sentences repeat.
function groups({ mark, cuts }: Choice) {
  const bounds = [mark.selectionStart, ...cuts, mark.selectionEnd]
  return bounds.slice(1).map((end, i) => {
    const part = mark.text.slice(bounds[i]! - mark.selectionStart, end - mark.selectionStart).trimStart()
    return { start: end - part.length, text: part.trimEnd() }
  })
}

function Passage({ head, draft, onSelection, close }: Omit<Props, 'available'> & { close: () => void }) {
  const [choice, setChoice] = useState<Choice>()
  const [problem, setProblem] = useState('')
  const [confirmed, setConfirmed] = useState(false)
  const field = useRef<HTMLTextAreaElement>(null)
  const summary = useRef<HTMLParagraphElement>(null)
  const notify = useRef(onSelection)
  const issued = useRef(false)
  const hint = useId()
  const rows = choice ? groups(choice) : []

  // A host may replace its inline callback after every render. Invalidate
  // only a range actually handed off, never on mere callback replacement.
  useLayoutEffect(() => { notify.current = onSelection }, [onSelection])
  function invalidate() {
    if (!issued.current) return
    issued.current = false
    notify.current(undefined)
  }
  useLayoutEffect(() => invalidate, [])

  useLayoutEffect(() => {
    if (field.current) {
      field.current.focus()
      field.current.setSelectionRange(0, 0)
    } else summary.current?.focus()
  }, [choice, confirmed])

  function change(next?: Choice) {
    invalidate()
    setConfirmed(false)
    setProblem('')
    setChoice(next)
  }

  function choose() {
    if (!field.current) return
    const result = markReportProse(head, draft, field.current)
    if (!result.ok) return setProblem(result.reason)
    change({ mark: result.value, cuts: [], editing: 0 })
  }

  function split(index: number) {
    const area = field.current, row = rows[index]
    if (!choice || !area || !row || choice.editing !== index) return
    // Long-press selection on touch devices and a keyboard caret both work.
    const offset = area.selectionEnd
    if (area.value !== row.text || offset <= 0 || offset >= row.text.length) {
      return setProblem('请在两句之间放置光标，或选中文字到要分开的句末。')
    }
    const cuts = [...choice.cuts, row.start + offset].sort((a, b) => a - b)
    const result = reportProseSelection(head, draft, choice.mark, cuts)
    if (!result.ok) return setProblem(result.reason)
    change({ ...choice, cuts, editing: null })
  }

  function merge(index: number) {
    if (!choice) return
    const cuts = choice.cuts.filter((_, i) => i !== index)
    change({ ...choice, cuts, editing: cuts.length ? null : 0 })
  }

  function confirm() {
    if (!choice || choice.editing !== null || issued.current) return
    const result = reportProseSelection(head, draft, choice.mark, choice.cuts)
    if (!result.ok) return setProblem(result.reason)
    issued.current = true
    setConfirmed(true)
    onSelection(result.value)
  }

  return <>
    <h3>第 {head.version} 版 · 选择整理原句</h3>
    {!choice ? <>
      <p id={hint}>请连续选取至少两句完整的正文。可按住 Shift 用方向键选择，手机上可长按选取。</p>
      <SelectableText ref={field} rows={7} aria-label="已保存的简报正文"
        aria-describedby={hint} value={head.body} />
    </> : <>
      <p ref={summary} tabIndex={-1} role="status">
        {confirmed ? '已核对 ' + rows.length + ' 组原句，发送前还需另行确认。'
          : choice.editing !== null ? '请把所选原文分成 2 至 ' + limit + ' 组。'
          : '共 ' + rows.length + ' 组，请按原文顺序核对。' + (rows.length === limit ? '已达分组上限。' : '')}
      </p>
      <ol className={styles.groups} aria-label="句群原文预览" tabIndex={0}>
        {rows.map((row, i) => <li key={row.start}>
          <strong>第 {i + 1} 组</strong>
          {choice.editing === i ? <>
            <p id={hint}>用方向键或点按将光标放在句末标点之后，也可以选中文字到该位置。请把引文留在对应句中。</p>
            <SelectableText ref={field} rows={5}
              value={row.text} aria-describedby={hint}
              aria-label={'第 ' + (i + 1) + ' 组原文'} />
            <div className={styles.actions}>
              {!!choice.cuts.length && <button type="button" onClick={() => change({ ...choice, editing: null })}>
                保持原分组</button>}
              <button type="button" onClick={() => split(i)}>在此分组</button>
            </div>
          </> : <>
            <div dir="auto" translate="no" className={styles.prose}>{row.text}</div>
            {!confirmed && choice.editing === null && <div className={styles.actions}>
              {rows.length < limit && <button type="button" aria-label={'继续拆分第 ' + (i + 1) + ' 组'}
                onClick={() => change({ ...choice, editing: i })}>继续拆分</button>}
              {i < rows.length - 1 && <button type="button" aria-label={'第 ' + (i + 1) + ' 组与下一组合并'}
                onClick={() => merge(i)}>与下一组合并</button>}
            </div>}
          </>}
        </li>)}
      </ol>
    </>}
    {problem && <p role="alert">{problem}</p>}
    {!confirmed && <p>这里只核对范围，不会发送内容或修改正文。</p>}
    <div className={styles.actions}>
      <button type="button" onClick={close}>取消选择</button>
      {choice && <button type="button" onClick={() => change()}>重新选段</button>}
      {!choice && <button type="button" className={styles.primary} onClick={choose}>使用所选原文</button>}
      {choice && confirmed && <button type="button" onClick={() => change(choice)}>调整分组</button>}
      {choice && !confirmed && choice.editing === null &&
        <button type="button" className={styles.primary} onClick={confirm}>确认范围，进入下一步</button>}
    </div>
  </>
}
