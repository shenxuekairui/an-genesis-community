import { useLayoutEffect, useRef, useState } from 'react'
import { isPinnedSource } from '../../../contracts/source-catalog.ts'
import { countCodePoints, mapDomOffsetToRawOffset } from '../views/quick-note/quick-note-state.ts'
import { SessionRequestError } from './request-error.ts'
import { restorePosition, SelectableText, textPosition } from './SelectableText.tsx'
import type { SourceRead } from './source-location-client.ts'
import { sourceReadError } from './source-read-error.ts'
import styles from './source-retelling.module.css'

type Command = { save(signal: AbortSignal): Promise<SourceRead> }
type Props = {
  offline?: boolean
  detail: SourceRead
  prepare: (detail: SourceRead, text: string, start: number, end: number) => Command
  onSaved: (row: SourceRead) => void
  onLock: () => void
  editing?: (active: boolean) => void
}
type Phase = 'closed' | 'paused' | 'edit' | 'review' | 'saving' | 'retry' | 'saved' | 'locked'
type Selection = { start: number, end: number, quote: string }

// Some source clients expose the write receipt separately from their read-back.
function received(command: Command | undefined) {
  return command && 'received' in command && command.received === true
}

function selected(raw: string, area: HTMLTextAreaElement): Selection | undefined {
  const { selectionStart: from, selectionEnd: to, value } = area
  if (from >= to || value !== raw.replace(/\r\n?/g, '\n') ||
      [from, to].some(at => at > 0 && value.codePointAt(at - 1)! > 0xffff)) return
  // DOM offsets count UTF-16 after newline normalization. The parent pins the
  // original code points, including both members of a CRLF.
  const left = mapDomOffsetToRawOffset(raw, from)
  const quote = raw.slice(left, mapDomOffsetToRawOffset(raw, to))
  if (!quote.trim()) return
  const start = countCodePoints(raw.slice(0, left))
  return { quote, start, end: start + countCodePoints(quote) }
}

function matches(row: SourceRead, original: SourceRead, text: string, selection: Selection) {
  if (row.sourceId === original.sourceId || !isPinnedSource(row, { sourceId: row.sourceId, version: 1 }) ||
      row.source.kind !== 'text' || row.source.text !== text) return false
  const parent = row.source.derivedFrom
  return parent?.sourceId === original.sourceId && parent.version === original.version &&
    parent.locator.kind === 'text' && parent.locator.start === selection.start && parent.locator.end === selection.end
}

export function SourceRetelling(props: Props) {
  const { source, sourceId, version } = props.detail
  if (source.kind !== 'text') return null
  return <Editor key={sourceId + '/' + version} {...props} raw={source.text} />
}

function Editor({ detail, raw, prepare, onSaved, onLock, editing, offline = false }: Props & { raw: string }) {
  const [phase, setPhase] = useState<Phase>('closed')
  const [text, setText] = useState('')
  const [selection, setSelection] = useState<Selection>()
  const [error, setError] = useState('')
  const [pending, setPending] = useState<Command>()
  const request = useRef<AbortController | null>(null)
  const original = useRef<HTMLTextAreaElement>(null)
  const draft = useRef<HTMLTextAreaElement>(null)
  const mark = useRef<ReturnType<typeof textPosition> | null>(null)
  const focus = useRef<HTMLHeadingElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const active = phase === 'edit' || phase === 'review' || phase === 'saving' || phase === 'retry'

  useLayoutEffect(() => () => request.current?.abort(), [])
  useLayoutEffect(() => {
    if (!active) return
    editing?.(true)
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = true }
    window.addEventListener('beforeunload', warn)
    return () => {
      window.removeEventListener('beforeunload', warn)
      editing?.(false)
    }
  }, [active, editing])

  useLayoutEffect(() => {
    if (phase === 'edit' && original.current) {
      const area = original.current
      area.focus()
      if (mark.current) restorePosition(area, mark.current)
    } else if (phase === 'paused') trigger.current?.focus()
    else if (phase === 'review' || phase === 'retry' || phase === 'saved') focus.current?.focus()
  }, [phase])

  function remember() {
    const area = original.current
    if (area) mark.current = textPosition(area)
  }

  function preview() {
    const area = original.current
    if (!area) return
    const range = selected(raw, area)
    if (!range) {
      setError('请在原文中选中一段完整的文字，不能只选空白或半个字符。')
      area.focus()
      return
    }
    if (!text.trim() || /[\u0000\uD800-\uDFFF]/u.test(text)) {
      setError('请填写整理后的文字，并检查是否有不完整的字符。')
      draft.current?.focus()
      return
    }
    remember()
    setSelection(range)
    setError('')
    setPhase('review')
  }

  async function save() {
    if (offline || !navigator.onLine || !selection || request.current || (phase !== 'review' && phase !== 'retry')) return
    const controller = new AbortController()
    request.current = controller
    setPhase('saving')
    let command = pending
    let saved: SourceRead
    try {
      command ??= prepare(detail, text, selection.start, selection.end)
      setPending(command)
      saved = await command.save(controller.signal)
      if (controller.signal.aborted) return
      if (!matches(saved, detail, text, selection)) throw new Error('INVALID_RESPONSE')
    } catch (cause) {
      if (controller.signal.aborted) return
      if (sourceReadError(cause) === 'locked') {
        setPhase('locked')
        onLock()
      } else if (!command || (!pending && !received(command) && cause instanceof SessionRequestError &&
          cause.written === false && cause.code !== 'OPERATION_REUSED')) {
        setPending(undefined)
        setError(cause instanceof SessionRequestError && ['VERSION_CONFLICT', 'STALE_PREVIEW'].includes(cause.code)
          ? '来源版本已变化，未保存。请保留所需文字，取消整理后刷新来源库。'
          : '未能新建来源，请核对原文版本、选区和整理后的文字。')
        setPhase('edit')
      } else {
        // A refusal on retry does not settle an earlier ambiguous write.
        setPhase('retry')
      }
      return
    } finally {
      if (request.current === controller) request.current = null
    }
    setPending(undefined)
    setPhase('saved')
    onSaved(saved)
  }

  function close() {
    remember()
    setError('')
    setPhase('paused')
  }

  function stopWaiting() {
    request.current?.abort()
    request.current = null
    setPhase('retry')
  }

  if (phase === 'locked') return null
  return <section className={styles.editor} aria-label="人工整理">
    {phase === 'saved' ? <h4 ref={focus} tabIndex={-1} role="status">已新建文字来源，原文未修改。</h4> :
      phase === 'closed' || phase === 'paused' ? <>
        <button type="button" ref={trigger} onClick={() => setPhase(pending ? 'retry' : 'edit')}>
          {pending ? '继续核对保存结果' : phase === 'paused' ? '继续整理' : '整理为新来源'}
        </button>
        {pending ? <small role="alert">可能已保存。关闭详情后将无法原样重试，请先核对来源库。</small> :
          phase === 'paused' && <small role="status">未提交，关闭详情后不保留输入。</small>}
      </> : <>
        <p>手动整理为新的文字来源，仅作引用，不算独立证据。原文不变，不调用 AI，也不会自动关联记录或导出。</p>
        {phase === 'edit' ? <>
          <label>选择原文片段
            <SelectableText ref={original} value={raw} rows={4} />
          </label>
          <small>在第 {detail.version} 版原文中拖选、长按选取，或按住 Shift 用方向键选择。</small>
          <label>整理后的文字
            <textarea ref={draft} rows={3} value={text} dir="auto" autoComplete="off" spellCheck={false}
              onChange={event => setText(event.currentTarget.value)} />
          </label>
          {error && <p role="alert">{error}</p>}
          <div className={styles.actions}>
            <button type="button" className={styles.primary} onClick={preview}>预览整理</button>
            <button type="button" onClick={close}>取消整理</button>
          </div>
        </> : selection && <>
          <h4 tabIndex={-1} ref={focus}>核对引用与新来源</h4>
          <small>固定引用第 {detail.version} 版的第 {selection.start + 1} 至 {selection.end} 个字符（按 Unicode 码点）</small>
          <pre tabIndex={0} dir="auto" role="group" aria-label="引用片段">{selection.quote}</pre>
          <strong>整理后的文字</strong>
          <pre tabIndex={0} dir="auto" role="group" aria-label="新来源正文">{text}</pre>
          {offline && phase !== 'saving' && <p role="status">当前离线，请保留此页，联网后再确认或重试。</p>}
          {phase === 'saving' ? <>
            <p role="status">正在保存并核对新来源…</p>
            <button type="button" onClick={stopWaiting}>停止等待</button>
          </> :
            phase === 'retry' ? <>
              <p role="alert">{received(pending) ? '已收到保存回执，尚未核对新来源。请用原请求重试。' :
                '保存结果未确认，可能已保存。请用原请求重试，不要另建一份。'}</p>
              <div className={styles.actions}>
                <button type="button" className={styles.primary} disabled={offline} onClick={save}>用原请求重试</button>
                <button type="button" onClick={close}>暂时收起</button>
              </div>
            </> :
              <div className={styles.actions}>
                <button type="button" className={styles.primary} disabled={offline} onClick={save}>确认新建文字来源</button>
                <button type="button" onClick={() => setPhase('edit')}>返回修改</button>
                <button type="button" onClick={close}>取消整理</button>
              </div>}
        </>}
      </>}
  </section>
}
