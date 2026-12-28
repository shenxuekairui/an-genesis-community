import { Check } from '@sinclair/typebox/value'
import { useId, useLayoutEffect, useRef, useState } from 'react'
import { sourceRef, type SourceRef } from '../../../contracts/records.ts'
import { SessionRequestError } from './request-error.ts'
import { originalProblem, sourceReadError } from './source-read-error.ts'
import styles from './evidence-quotes.module.css'

type Props = {
  pins: readonly SourceRef[]
  describe: (pin: SourceRef) => string
  load: (pin: SourceRef, signal: AbortSignal) => Promise<string>
  onLock: () => void
  disabled: boolean
}
type TextPin = SourceRef & { locator: { kind: 'text', start: number, end: number } }
type Result = { state: 'loading' } | { state: 'error', message: string } | { state: 'ready', quotes: string[] }

function textPin(pin: SourceRef): pin is TextPin {
  return Check(sourceRef, pin) && pin.locator?.kind === 'text' && pin.locator.start < pin.locator.end
}

export function EvidenceQuotes({ pins, disabled, ...props }: Props) {
  const selected = pins.filter(textPin)
  if (!selected.length) return null
  if (disabled) return <button type="button" disabled aria-expanded={false}>查看依据原文</button>
  // Bind the open panel to the entire ordered selection, including non-text
  // pins. A new array or callback while editing the reason is not a new scope.
  const key = JSON.stringify(pins, [
    'sourceId', 'version', 'locator', 'kind', 'start', 'end', 'page', 'x', 'y', 'w', 'h', 'sheet', 'row', 'column',
  ])
  return <Quotes key={key} {...props} pins={selected} />
}

function Quotes({ pins, describe, load, onLock }: Omit<Props, 'disabled' | 'pins'> & { pins: TextPin[] }) {
  const id = useId()
  const task = useRef<AbortController | null>(null)
  const [result, setResult] = useState<Result>()
  useLayoutEffect(() => () => task.current?.abort(), [])

  function close() {
    task.current?.abort()
    task.current = null
    setResult(undefined)
  }

  async function read() {
    if (task.current) return
    const controller = new AbortController()
    task.current = controller
    const { signal } = controller
    setResult({ state: 'loading' })
    let next = 0
    const quotes: string[] = []
    async function worker() {
      while (!signal.aborted && next < pins.length) {
        const index = next++
        const pin = pins[index]!
        const quote = await load(pin, signal)
        if (signal.aborted) return
        // Never fall back to a whole source if the requested slice is missing.
        if (typeof quote !== 'string' || !quote.trim() ||
          Array.from(quote).length !== pin.locator.end - pin.locator.start) throw new Error('INVALID_RESPONSE')
        quotes[index] = quote
      }
    }
    try {
      await Promise.all(Array.from({ length: Math.min(4, pins.length) }, worker))
      if (!signal.aborted) setResult({ state: 'ready', quotes })
    } catch (error) {
      if (signal.aborted) return
      close()
      const reason = sourceReadError(error)
      if (reason === 'locked' || (error instanceof SessionRequestError && error.kind === 'session')) {
        onLock()
        return
      }
      setResult({ state: 'error', message: reason === 'missing' || reason === 'denied'
        ? originalProblem(reason) : '未能核对全部原文，请检查连接后重试。' })
    }
  }

  return <div className={styles.panel}>
    <button type="button" aria-expanded={!!result} aria-controls={result ? id : undefined}
      onClick={result ? close : read}>{result ? '收起依据原文' : '查看依据原文'}</button>
    {result && <section id={id} role="region" aria-label="依据原文对照">
      {result.state === 'loading' && <p role="status">正在读取所选文字片段…</p>}
      {result.state === 'error' && <>
        <p role="alert">{result.message}</p>
        <button type="button" onClick={read}>重试读取原文</button>
      </>}
      {result.state === 'ready' && <div className={styles.quotes}>
        {pins.map((pin, index) => <figure key={index}>
          <figcaption>{describe(pin)}</figcaption>
          <blockquote dir="auto">{result.quotes[index]}</blockquote>
        </figure>)}
      </div>}
    </section>}
  </div>
}
