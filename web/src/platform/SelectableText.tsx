import { useCallback, useLayoutEffect, useMemo, useRef, type RefObject, type SyntheticEvent } from 'react'

type Props = {
  ref: RefObject<HTMLTextAreaElement | null>
  value: string
  rows: number
  'aria-label'?: string
  'aria-describedby'?: string
}

export function textPosition(area: HTMLTextAreaElement) {
  return {
    start: area.selectionStart, end: area.selectionEnd, direction: area.selectionDirection,
    top: area.scrollTop, left: area.scrollLeft,
  }
}

export function restorePosition(area: HTMLTextAreaElement, saved: ReturnType<typeof textPosition>) {
  area.setSelectionRange(saved.start, saved.end, saved.direction)
  area.scrollTop = saved.top
  area.scrollLeft = saved.left
}

function prevent(event: SyntheticEvent) { event.preventDefault() }

// Native readonly suppresses the caret and Shift+Arrow in Edge. Keep the
// native selection, but never feed a DOM edit back into the supplied text.
export function SelectableText({ ref, value, rows, 'aria-label': label, 'aria-describedby': hint }: Props) {
  // Comparing raw CRLF with textarea.value would reset the selection on render.
  const display = useMemo(() => value.replace(/\r\n?/g, '\n'), [value])
  const last = useRef<ReturnType<typeof textPosition> | null>(null)

  // Composition and replacement input may not have a cancelable beforeinput.
  const restore = useCallback((area: HTMLTextAreaElement) => {
    if (area.value === display) return
    const saved = last.current
    area.value = display
    if (saved) restorePosition(area, saved)
  }, [display])

  useLayoutEffect(() => {
    const area = ref.current
    if (!area) return
    const remember = () => {
      if (area.value === display) last.current = textPosition(area)
    }
    function block(event: Event) {
      remember()
      event.preventDefault()
    }
    const rollback = () => restore(area)
    last.current = textPosition(area)
    area.addEventListener('beforeinput', block)
    area.addEventListener('input', rollback)
    area.addEventListener('select', remember)
    area.addEventListener('selectionchange', remember)
    return () => {
      area.removeEventListener('beforeinput', block)
      area.removeEventListener('input', rollback)
      area.removeEventListener('select', remember)
      area.removeEventListener('selectionchange', remember)
    }
  }, [ref, display, restore])

  return <textarea ref={ref} value={display} rows={rows} dir="auto" translate="no"
    aria-label={label} aria-describedby={hint} aria-readonly="true" inputMode="none"
    autoComplete="off" spellCheck={false} onChange={event => restore(event.currentTarget)}
    onCut={prevent} onPaste={prevent} onDragStart={prevent} onDrop={prevent} />
}
