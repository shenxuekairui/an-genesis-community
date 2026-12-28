import { useLayoutEffect, useRef, useState } from 'react'
import { locationProblem, type LocationCatalog, type LocationChange, type SourceRead } from './source-location-client.ts'
import { SessionRequestError } from './request-error.ts'
import { sourceReadError } from './source-read-error.ts'
import styles from './SourceShelfLocation.module.css'

type Prepare = LocationCatalog['prepareLocation']
type Attempt = ReturnType<Prepare>
type Props = {
  detail: SourceRead, prepare: Prepare | undefined, historical: boolean,
  editing: (active: boolean) => void, changed: (saved: SourceRead) => void, onLock: () => void
}

export function SourceShelfLocation({ detail, prepare, historical, editing, changed, onLock }: Props) {
  const { source } = detail
  const text = useRef<HTMLElement>(null)
  function selectPosition() {
    const selection = window.getSelection()
    if (!selection || !text.current) return
    const range = document.createRange()
    range.selectNodeContents(text.current)
    selection.removeAllRanges()
    selection.addRange(range)
  }
  if (source.kind !== 'external') return null
  const device = source.details?.device ?? source.device
  return <section className={styles.location} aria-label="外部位置">
    <p>只记录外部位置，未托管原件</p>
    <p><strong>{source.details?.missing && '已标记缺失 · '}需在原设备打开</strong></p>
    <p>登记设备　<bdi>{device ?? '未登记'}</bdi></p>
    <code dir="ltr" ref={text}>{source.locator}</code>
    <button type="button" onClick={selectPosition}>选中位置</button>
    <small>选中位置后可手动复制。本页不会打开或检查该路径。</small>
    {source.details?.filename && <p>文件名　<bdi>{source.details.filename}</bdi></p>}
    <p>上次核对　{source.details?.checkedAt ?? '未登记'}</p>
    {source.details?.note && <p><bdi>{source.details.note}</bdi></p>}
    {historical ? <p>历史版本仅供查看。要修改位置，请回到列表版本。</p> :
      prepare && <LocationEditor detail={detail} prepare={prepare} editing={editing} changed={changed} onLock={onLock} />}
  </section>
}

function LocationEditor({ detail, prepare, editing, changed, onLock }: Omit<Props, 'historical' | 'prepare'> & {
  prepare: Prepare
}) {
  const { source } = detail
  const [mode, setMode] = useState<LocationChange['kind']>()
  const [locator, setLocator] = useState('')
  const [device, setDevice] = useState('')
  const [filename, setFilename] = useState('')
  const [review, setReview] = useState(false)
  const [pending, setPending] = useState<Attempt>()
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState('')
  const [stop, setStop] = useState(false)
  const request = useRef<AbortController | null>(null)
  useLayoutEffect(() => () => request.current?.abort(), [])
  useLayoutEffect(() => {
    if (!mode) return
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = true }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [mode])
  if (source.kind !== 'external') return null
  const originalDevice = source.details?.device ?? source.device ?? ''
  const originalName = source.details?.filename ?? ''
  const originalLocator = source.locator

  function begin(action?: LocationChange['kind']) {
    setMode(action)
    setLocator(originalLocator)
    setDevice(originalDevice)
    setFilename(originalName)
    setReview(action === 'missing')
    setPending(undefined)
    setProblem('')
    setStop(false)
    editing(!!action)
  }

  if (!mode) return <div>
    {!source.details?.missing && <button type="button" onClick={() => begin('missing')}>标记缺失</button>}
    <button type="button" onClick={() => begin('location')}>重新定位</button>
  </div>

  const details = { ...(device !== originalDevice && { device }), ...(filename !== originalName && { filename }) }
  const change: LocationChange = mode === 'missing' ? { kind: 'missing' } :
    { kind: 'location', locator, ...(Object.keys(details).length && { details }) }
  const invalid = locationProblem(source, change)

  async function submit() {
    if (!review || invalid || request.current) return
    const controller = new AbortController()
    request.current = controller
    setProblem('')
    setBusy(true)
    setStop(false)
    let attempt = pending
    try {
      attempt ??= prepare(detail, change)
      setPending(attempt)
      const saved = await attempt.save(controller.signal)
      if (!controller.signal.aborted) changed(saved)
    } catch (error) {
      if (controller.signal.aborted) return
      const reason = sourceReadError(error)
      if (reason === 'locked') { onLock(); return }
      if (!attempt) { setProblem('请核对输入并重新打开来源。'); return }
      if (attempt.received) return
      // A later refusal cannot settle a prior ambiguous write. Keep its exact key.
      if (!pending && error instanceof SessionRequestError && error.written === false) {
        setPending(undefined)
        setProblem(error.code === 'VERSION_CONFLICT' ? '来源版本已变化，未保存。请保留所需输入，取消编辑后刷新首页核对。'
          : reason === 'denied' ? '当前账号无权修改来源，输入已保留。'
          : '服务未接受修改，请核对位置和来源版本。')
      }
    } finally {
      if (request.current === controller) {
        request.current = null
        setBusy(false)
      }
    }
  }

  return <fieldset>
    <legend>{mode === 'missing' ? '标记外部原件缺失' : '重新定位外部原件'}</legend>
    {mode === 'location' && <>
      <label>新位置<textarea rows={2} value={locator} dir="ltr" autoComplete="off" spellCheck={false}
        readOnly={review} onChange={event => setLocator(event.currentTarget.value)} /></label>
      <label>所在设备<input value={device} autoComplete="off" readOnly={review}
        onChange={event => setDevice(event.currentTarget.value)} /></label>
      {originalName && <label>文件名<input value={filename} autoComplete="off" readOnly={review}
        onChange={event => setFilename(event.currentTarget.value)} /></label>}
      <p>请自行核对设备和位置。新版本会移除缺失标记和旧核验时间。</p>
    </>}
    <p>基于第 {detail.version} 版新增一个版本，历史位置和已有记录的引用保持不变。</p>
    {invalid && <p role="alert">{invalid}</p>}
    {problem && <p role="alert">{problem}</p>}
    {busy ? <>
      <p role="status">正在保存并核对新版本…</p>
      <button type="button" onClick={() => request.current?.abort()}>停止等待</button>
    </> : pending ? <>
      <p role="alert">{pending.received ? '已收到保存回执，尚未核对新版本。请重新读取，无需再次提交。'
        : '保存结果未确认。原请求已保留在本页，可原样重试。'}</p>
      <button type="button" onClick={() => void submit()}>{pending.received ? '重新读取新版本' : '原样重试保存'}</button>
      <label><input type="checkbox" checked={stop} onChange={event => setStop(event.currentTarget.checked)} />
        我了解保存可能已生效，结束后将丢弃本页请求，需刷新首页核对
      </label>
      <button type="button" disabled={!stop} onClick={() => begin()}>结束核对</button>
    </> : <>
      {review ? <>
        <button type="button" disabled={!!invalid || !!problem} onClick={() => void submit()}>
          {mode === 'missing' ? '确认标记缺失' : '确认重新定位'}</button>
        {mode === 'location' && <button type="button" onClick={() => {
          setReview(false)
          setProblem('')
        }}>返回修改</button>}
      </> : <button type="button" disabled={!!invalid} onClick={() => setReview(true)}>核对新位置</button>}
      <button type="button" onClick={() => begin()}>取消编辑</button>
    </>}
  </fieldset>
}
