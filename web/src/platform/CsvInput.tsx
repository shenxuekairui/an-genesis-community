import { useLayoutEffect, useRef, useState } from 'react'
import { DEFAULT_TABLE_PARSE_LIMITS } from '../../../modules/ingest/index.ts'
import styles from './batch-workspace.module.css'

// This control only mounts for an empty draft. Typing into the table,
// replacing the session or switching editors invalidates a pending read.
export function CsvInput({ onRead, signal }: { onRead: (text: string) => void, signal: AbortSignal }) {
  const input = useRef<HTMLInputElement>(null)
  const active = useRef<FileReader | null>(null)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState('')
  useLayoutEffect(() => () => {
    const reader = active.current
    active.current = null
    reader?.abort()
  }, [])

  function read(file?: File) {
    if (!file || active.current || signal.aborted) return
    if (!/\.csv$/i.test(file.name)) return setProblem('请选择 .csv 文件。')
    if (file.size > DEFAULT_TABLE_PARSE_LIMITS.maxBytes) return setProblem('文件超过 2 MiB，请先拆分表格。')
    const reader = new FileReader()
    active.current = reader
    setBusy(true)
    setProblem('')
    reader.onloadend = () => {
      if (active.current !== reader || signal.aborted) return
      active.current = null
      setBusy(false)
      if (reader.error || !reader.result || typeof reader.result === 'string') {
        return setProblem('无法读取本机文件，请重新选择。')
      }
      let text: string
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(reader.result))
      } catch {
        return setProblem('文件不是有效的 UTF-8 文本，请另存为 UTF-8 CSV 再导入。')
      }
      if (!text.trim()) return setProblem('文件为空，请选择含表头和数据行的 CSV。')
      if (text.includes('\0')) return setProblem('文件含空字符，请另存为 UTF-8 CSV 再导入。')
      onRead(text)
    }
    reader.readAsArrayBuffer(file)
  }

  return <div className={styles.actions}>
    <button type="button" disabled={busy} onClick={() => input.current?.click()}>
      {busy ? '读取中…' : '导入 CSV'}
    </button>
    <input hidden type="file" aria-label="选择本机 CSV" accept=".csv,text/csv" ref={input} onChange={event => {
      const file = event.currentTarget.files?.[0]
      event.currentTarget.value = ''
      read(file)
    }} />
    <small>仅在本机解析 UTF-8 文件，最大 2 MiB。</small>
    {problem && <p role="alert">{problem}</p>}
  </div>
}
