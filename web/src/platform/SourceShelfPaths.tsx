import { useId, useLayoutEffect, useRef, useState } from 'react'
import type { SourceCatalogPort } from '../../../contracts/source-catalog.ts'
import { lookupPaths, type LookupLine, type SourceChoice } from './source-shelf-paths.ts'
import styles from './source-shelf.module.css'
import { SourceShelfDraft, type PathDrafts } from './SourceShelfDraft.tsx'
import { sourceReadError } from './source-read-error.ts'

type Props = {
  catalog: SourceCatalogPort,
  choose: (candidate: SourceChoice) => void, onError: (error: unknown) => void
  drafts: PathDrafts | undefined
  changes: number
}

function PathRow({ row, choose, drafts, onError }: Pick<Props, 'choose' | 'drafts' | 'onError'> & { row: LookupLine }) {
  const [selected, setSelected] = useState<SourceChoice>()
  const [staged, setStaged] = useState(false)
  const [limit, setLimit] = useState(10)
  const { line, name, candidates, error } = row
  const group = useId()
  return <fieldset className={styles.match}>
    <legend>第 {line} 行 <bdi>{name}</bdi></legend>
    {error ? <p role="alert">{error}</p> : staged ? <>
      <p>已暂存，尚未关联</p>
      <button type="button" onClick={() => setStaged(false)}>继续核对</button>
    </> : <>
      <p>{candidates.length === 0 ? '没有对应的已登记位置。可在录入页登记外部位置。'
        : candidates.length === 1 ? '找到 1 项，请核对版本和位置。' : '有 ' + candidates.length + ' 项候选，请逐项核对。'}</p>
      {candidates.slice(0, limit).map(c => <label key={c.key.sourceId + '/' + c.position}>
        <input type="radio" name={group} checked={selected === c} onChange={() => setSelected(c)} />
        <span><bdi dir="ltr">{c.display}</bdi>
          <small>来源 {c.key.sourceId} · 第 {c.key.version} 版</small>
          {c.capturedAt && <small>采集时间 <time dateTime={c.capturedAt}>{c.capturedAt}</time></small>}
          {c.fileId ? <small>文件 {c.position} · {c.bytes} 字节 · {c.fileId}<br />SHA-256 {c.sha256}</small>
            : <small>外部位置 · {c.device ?? '设备未登记'}{c.missing && ' · 已标记缺失'}</small>}
        </span>
      </label>)}
      {candidates.length > limit && <button type="button" onClick={() => setLimit(limit + 10)}>更多候选</button>}
      {!!candidates.length && <button type="button" disabled={!selected}
        onClick={() => { if (selected) choose(selected) }}>确认并打开来源</button>}
      <button type="button" onClick={() => { setSelected(undefined); setStaged(true) }}>暂存待核对</button>
    </>}
    {drafts && row.location && <SourceShelfDraft drafts={drafts} location={row.location} onError={onError} />}
  </fieldset>
}

export function SourceShelfPaths({ catalog, choose, onError, drafts, changes }: Props) {
  const [input, setInput] = useState('')
  const [results, setResults] = useState<LookupLine[]>()
  const [problem, setProblem] = useState('')
  const [busy, setBusy] = useState(false)
  const [revision, setRevision] = useState(0)
  const task = useRef<AbortController | null>(null)
  useLayoutEffect(() => () => task.current?.abort(), [])
  useLayoutEffect(() => {
    if (!changes) return
    task.current?.abort()
    task.current = null
    setBusy(false)
    setResults(undefined)
    setProblem('')
  }, [changes])
  function reset(text: string) {
    task.current?.abort()
    task.current = null
    setBusy(false)
    setInput(text)
    setProblem('')
    setResults(undefined)
  }
  async function preview() {
    if (task.current) return
    const controller = new AbortController()
    task.current = controller
    setBusy(true)
    setRevision(n => n + 1)
    setProblem('')
    setResults(undefined)
    try {
      const rows = await lookupPaths(input, catalog, controller.signal)
      if (!controller.signal.aborted) setResults(rows)
    } catch (error) {
      if (controller.signal.aborted) return
      onError(error)
      if (sourceReadError(error) === 'denied') {
        setProblem('当前账号无权读取来源列表，未采用部分结果。请核对访问权限后重新核对路径。')
      } else setProblem(error instanceof RangeError && error.message === 'LINE_COUNT' ?
        '每次请粘贴 1 至 2000 行。' : '来源列表读取不完整，未采用部分结果。请刷新后重试。')
    } finally {
      if (task.current === controller) {
        task.current = null
        setBusy(false)
      }
    }
  }
  return <details className={styles.paths}>
    <summary>粘贴路径核对原件</summary>
    <p>每行一个文件名或完整层级，可用“设备名::位置”核对已登记的外部位置。只比对来源库各条目的列表版本，不读取本机文件，也不上传粘贴内容。</p>
    <p>“暂存待核对”只在本页有效。修改输入、更新来源、重新核对、翻页或离开时清空。{drafts && '另存的独立本机草稿仍会保留。'}</p>
    <label>待核对路径<textarea rows={3} placeholder={'目录/1/fid\n目录/2/fid'} autoComplete="off"
      spellCheck={false} dir="ltr" value={input} onChange={e => reset(e.currentTarget.value)} /></label>
    <button type="button" disabled={busy || !input.trim()} onClick={() => void preview()}>
      {busy ? '正在核对…' : '核对路径'}</button>
    <button type="button" disabled={!input && !busy} onClick={() => reset('')}>清空核对</button>
    {problem && <p role="alert">{problem}</p>}
    {results?.map(row => <PathRow key={revision + '/' + row.line} row={row} choose={choose}
      drafts={drafts} onError={onError} />)}
  </details>
}
