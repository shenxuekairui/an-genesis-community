import { useEffectEvent, useLayoutEffect, useRef, useState, type FormEvent } from 'react'
import type { RecordDetail } from '../../../contracts/records.ts'
import type { SampleUsePage } from '../../../contracts/run-samples.ts'
import {
  isMeasurementCommand, usableLabel, validReading, type Measurement, type MeasurementCommand, type Reading,
} from '../../../contracts/measurements.ts'
import styles from './measurement-panel.module.css'

type Props = {
  record: RecordDetail
  uses: SampleUsePage['items']
  measurements: Measurement[]
  disabled: boolean
  onDirty: (dirty: boolean) => void
  onSave: (command: MeasurementCommand) => void
}
type Asset = MeasurementCommand['assets'][number]
const roles: Record<Asset['role'], string> = { original: '原件', configuration: '配置', station: '站点' }
const statuses: Record<Reading['status'], string> = {
  quantified: '定量', unrecorded: '未记录', pending: '待测', received: '已收到', failed: '失败',
  not_detected: '未检出', below_loq: '低于定量限',
}
const sourceKey = (source: { sourceId: string, version: number }) => source.sourceId + '/' + source.version
const assetKey = (asset: Asset) => asset.role + '/' + sourceKey(asset)
const blank = (key: number) => ({ key, label: '', status: 'quantified', timepoint: '', raw: '', unit: '' })
type Row = ReturnType<typeof blank>

function History({ measurements, uses }: Pick<Props, 'measurements' | 'uses'>) {
  return <section aria-label="测量历史">
    <h4>测量历史</h4>
    {!measurements.length && <p>暂无测量。</p>}
    {measurements.map(({ measurementId, record, label, sample, assets, readings }) => {
      const bound = sample && uses.find(({ use }) => use.eventId === sample.useEventId &&
        use.sample.sampleId === sample.sampleId && use.sample.version === sample.version)
      return <article key={measurementId} className={styles.entry}>
        <h5><bdi>{label}</bdi></h5>
        <small>测量 {measurementId}</small>
        <small>记录 {record.recordId} · 第 {record.version} 版 · 修订 {record.revisionId}</small>
        <small>{record.runId ? '运行 ' + record.runId : '未关联运行'}</small>
        {sample ? <>
          <p>样品 {sample.sampleId} · 第 {sample.version} 版</p>
          {bound && <p>{bound.use.role === 'input' ? '输入' : '产出'} · <bdi>{bound.state.label}</bdi> · <bdi>{bound.state.state}</bdi></p>}
          {sample.useEventId && <small>绑定事件 {sample.useEventId}</small>}
        </> : <p>无样品</p>}
        {assets.map(asset => <p key={assetKey(asset)}>{roles[asset.role]} {asset.sourceId} · 第 {asset.version} 版</p>)}
        {readings.length ? <ul>{readings.map((reading, i) => <li key={i}>
          <bdi>{reading.label}</bdi> · {statuses[reading.status]}
          {reading.status === 'quantified' && <> · <bdi>{reading.raw}</bdi> <bdi>{reading.unit}</bdi></>}
          {reading.timepoint && <> · 时间点 <bdi>{reading.timepoint}</bdi></>}
        </li>)}</ul> : <p>仅登记来源，未录入读数。</p>}
      </article>
    })}
  </section>
}

export function MeasurementPanel(props: Props) {
  const { record, uses, measurements } = props
  const { recordId, revisionId, version, runId } = record
  const eligible = record.kind === 'measurement' || record.kind === 'observation' ||
    (!!runId && (record.kind === 'experiment' || record.kind === 'plan'))
  const snapshots = uses.filter(({ use, state }) => use.run.recordId === recordId && use.run.runId === runId &&
    (use.run.version < version || (use.run.version === version && use.run.revisionId === revisionId)) &&
    use.sample.sampleId === state.sampleId && use.sample.version === state.version && !state.consumed)
  return <section aria-label="测量与读数" className={styles.panel}>
    <h3>测量与读数</h3>
    <p>重测请再登记一条测量。每次保存都保留原有读数，运行次数不变。重跑需另行登记实验。</p>
    <History measurements={measurements.filter(m => m.record.recordId === recordId)} uses={snapshots} />
    {eligible ? <Editor key={[recordId, revisionId, version, runId].join('/')} {...props} uses={snapshots} />
      : <p>请选择已有运行的实验、已执行计划、测量或观察记录。</p>}
  </section>
}

function Editor({ record, uses, disabled, onDirty, onSave }: Omit<Props, 'measurements'>) {
  const [label, setLabel] = useState('')
  const [eventId, setEventId] = useState('')
  const [assets, setAssets] = useState<Asset[]>([])
  const [rows, setRows] = useState(() => [blank(0)])
  const [problem, setProblem] = useState('')
  const nextKey = useRef(1)
  const dirty = !!(label || eventId || assets.length || rows.length !== 1 ||
    rows.some(r => r.label || r.raw || r.unit || r.timepoint || r.status !== 'quantified'))
  const report = useEffectEvent(onDirty)
  useLayoutEffect(() => {
    report(dirty)
    return () => { if (dirty) report(false) }
  }, [dirty])

  const sources = new Map(record.sourceRefs.map(source => [sourceKey(source), source]))
  const binding = uses.find(({ use }) => use.eventId === eventId)
  function discard() {
    if (disabled) return
    setLabel('')
    setEventId('')
    setAssets([])
    setRows([blank(nextKey.current++)])
    setProblem('')
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (disabled) return
    if (!usableLabel(label) || label.length > 256) return setProblem('请填写有效的测量名称，最多 256 个字符。')
    if (!binding && eventId !== 'none') return setProblem('请选择本次运行绑定的样品，或明确选择无样品。')
    if (assets.some(asset => !sources.has(sourceKey(asset)))) return setProblem('来源版本已变化，请放弃草稿并重新选择。')
    if (assets.length > 128) return setProblem('每次最多关联 128 项来源。')
    if (!rows.length && !assets.length) return setProblem('请至少添加一条读数或选择一项来源。')
    const readings: Reading[] = []
    for (const [index, row] of rows.entries()) {
      const reading = {
        label: row.label, status: row.status, ...(row.timepoint && { timepoint: row.timepoint }),
        ...(row.status === 'quantified' && { raw: row.raw, unit: row.unit }),
      }
      if (!validReading(reading)) return setProblem('请核对第 ' + (index + 1) +
        ' 条读数的名称和时间点。定量时须填写十进制数值和单位，数值中不能有空格，各项最多 256 个字符。')
      readings.push(reading)
    }
    const { recordId, revisionId, version, runId } = record
    const command = {
      record: { recordId, revisionId, version, ...(runId && { runId }) }, label,
      ...(binding && { sample: { ...binding.use.sample, useEventId: binding.use.eventId } }),
      assets, readings,
    }
    if (!isMeasurementCommand(command)) return setProblem('测量信息无效，请核对样品和来源版本。')
    setProblem('')
    onSave(command)
  }

  return <form aria-label="登记测量" autoComplete="off" onSubmit={save} onChange={() => setProblem('')}>
    <fieldset disabled={disabled}>
      <legend>登记测量</legend>
      <small>记录 {record.recordId} · 第 {record.version} 版</small>
      {record.runId && <small>运行 {record.runId}</small>}
      <label>测量名称<input value={label} onChange={e => setLabel(e.target.value)} /></label>
      <label>测量样品<select value={eventId} onChange={e => setEventId(e.target.value)}>
        <option value="">请选择</option>
        <option value="none">无样品</option>
        {uses.map(({ use, state }) => <option key={use.eventId} value={use.eventId}>
          {use.role === 'input' ? '输入' : '产出'} · {state.label} · 第 {state.version} 版 · {state.sampleId}
        </option>)}
      </select></label>
      {binding && <div>
        <p>当时状态 · <bdi>{binding.state.state}</bdi></p>
        <small>样品 {binding.state.sampleId} · 第 {binding.state.version} 版 · 绑定事件 {binding.use.eventId}</small>
      </div>}
      {sources.size > 0 && <p>可勾选当前记录引用的来源及用途。只登记来源时，请移除空白读数。</p>}
      {Array.from(sources, ([key, { sourceId, version }]) => <fieldset key={key} className={styles.source}>
        <legend>来源 {sourceId} · 第 {version} 版</legend>
        {(Object.keys(roles) as Asset['role'][]).map(role => {
          const asset = { sourceId, version, role }
          const matches = (item: Asset) => assetKey(item) === assetKey(asset)
          return <label key={role}><input type="checkbox" checked={assets.some(matches)}
            onChange={e => setAssets(e.target.checked ? [...assets, asset] : assets.filter(item => !matches(item)))} />
            {roles[role]}</label>
        })}
      </fieldset>)}
      {rows.map((row, i) => {
        function edit(change: Partial<Row>) {
          setRows(rows.map(item => item.key === row.key ? { ...item, ...change } : item))
        }
        return <fieldset className={styles.reading} key={row.key}>
          <legend>读数 {i + 1}</legend>
          <div className={styles.fields}>
            <label>读数名称<input value={row.label} onChange={e => edit({ label: e.target.value })} /></label>
            <label>读数状态<select value={row.status} onChange={e => edit({ status: e.target.value })}>
              {Object.entries(statuses).map(([code, name]) => <option key={code} value={code}>{name}</option>)}
            </select></label>
            {row.status === 'quantified' && <>
              <label>原始数值<input type="text" value={row.raw} placeholder="如 −0.00 或 +1.00e-4"
                onChange={e => edit({ raw: e.target.value })} /></label>
              <label>单位<input value={row.unit} onChange={e => edit({ unit: e.target.value })} /></label>
            </>}
            <label>时间点<input value={row.timepoint} placeholder="选填，如 30 min"
              onChange={e => edit({ timepoint: e.target.value })} /></label>
          </div>
          {row.status !== 'quantified' && <p>此状态不保存数值和单位。</p>}
          <button type="button" onClick={() => { setProblem(''); setRows(rows.filter(item => item.key !== row.key)) }}>
            移除读数
          </button>
        </fieldset>
      })}
      <div className={styles.actions}>
        <button type="button" disabled={rows.length >= 256} onClick={() => {
          setProblem('')
          setRows([...rows, blank(nextKey.current++)])
        }}>添加读数</button>
        <button type="submit" className={styles.save}>保存测量</button>
        {dirty && <button type="button" onClick={discard}>放弃测量草稿</button>}
      </div>
      {problem && <p role="alert">{problem}</p>}
    </fieldset>
  </form>
}
