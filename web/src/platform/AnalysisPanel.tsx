import { useLayoutEffect, useRef, useState } from 'react'
import { Equal } from '@sinclair/typebox/value'
import { isAnalysisCommand, isAnalysisEvent, type AnalysisCommand, type AnalysisEvent,
  type AnalysisHistory } from '../../../contracts/analyses.ts'
import { isMeasurement, validReading, type Measurement, type Reading } from '../../../contracts/measurements.ts'
import type { RecordDetail } from '../../../contracts/records.ts'
import styles from './analysis-panel.module.css'

type Props = {
  record: RecordDetail, measurements: Measurement[], histories: AnalysisHistory[], disabled: boolean,
  onDirty: (dirty: boolean) => void, onSave: (command: AnalysisCommand) => void,
}
type Revision = Extract<AnalysisEvent, { action: 'revise' }>
type Inputs = Revision['inputs']
type Row = { label: string, timepoint: string, status: Reading['status'], raw: string, unit: string }
type Draft = {
  action: 'revise', source?: AnalysisHistory, inputs: Inputs, label: string, body: string, rows: Row[],
} | {
  action: 'select', source: AnalysisHistory, version: string, reason: string,
}

const status = {
  quantified: '已定量', unrecorded: '未记录', pending: '待测', received: '已收到', failed: '失败',
  not_detected: '未检出', below_loq: '低于定量限',
}
const roles = { original: '原始数据', configuration: '配置', station: '站点' }

function editRow(reading?: Reading): Row {
  return {
    label: reading?.label ?? '', timepoint: reading?.timepoint ?? '', status: reading?.status ?? 'quantified',
    raw: reading?.status === 'quantified' ? reading.raw : '', unit: reading?.status === 'quantified' ? reading.unit : '',
  }
}

function readingOf(row: Row) {
  const { label, timepoint, status, raw, unit } = row
  if (status !== 'quantified' && (raw || unit)) return
  const value = { label, status, ...(timepoint && { timepoint }), ...(status === 'quantified' && { raw, unit }) }
  if (validReading(value)) return value
}

function build(draft: Draft): AnalysisCommand | undefined {
  const { source } = draft
  const base = source ? { analysisId: source.analysisId, baseSequence: source.sequence } : { baseSequence: 0 }
  const command = draft.action === 'select'
    ? { ...base, action: 'select', version: Number(draft.version), reason: draft.reason }
    : { ...base, action: 'revise', inputs: draft.inputs, label: draft.label, body: draft.body,
      readings: draft.rows.map(readingOf) }
  if (draft.action === 'select' && Number(draft.version) > draft.source.latestVersion) return
  if (isAnalysisCommand(command)) return command
}

// Histories may span several 100-event pages. A selection advances sequence
// but not version, and every revision keeps the original ordered input pins.
function checkedHistory(history: AnalysisHistory, record: RecordDetail, measurements: Map<string, Measurement>) {
  if (history.next !== null || !history.items.length || history.sequence !== history.items.length) return
  const revisions: Revision[] = []
  let selected: number | null = null
  for (const [i, event] of history.items.entries()) {
    if (!isAnalysisEvent(event) || event.analysisId !== history.analysisId || event.sequence !== i + 1) return
    if (event.action === 'revise') {
      if (event.version !== revisions.length + 1 || (i && !Equal(event.inputs, revisions[0]?.inputs))) return
      revisions.push(event)
    } else {
      if (event.version > revisions.length) return
      selected = event.version
    }
  }
  const first = revisions[0]
  if (!first || history.latestVersion !== revisions.length || history.selectedVersion !== selected) return
  if (!first.inputs.runs.some(r => r.recordId === record.recordId && r.runId === record.runId) &&
      !first.inputs.measurementIds.some(id => measurements.has(id))) return
  return revisions
}

function Readings({ rows }: { rows: Reading[] }) {
  return rows.length ? <ul>{rows.map((r, index) => <li key={index}>
    {r.label}{r.timepoint && ' · ' + r.timepoint} · {r.status === 'quantified' ? r.raw + ' ' + r.unit : status[r.status]}
  </li>)}</ul> : <small>无读数</small>
}

function MeasurementInfo({ item }: { item: Measurement }) {
  return <>
    <small>测量标识 {item.measurementId} · 记录第 {item.record.version} 版 · 修订 {item.record.revisionId}</small>
    {item.record.runId && <small>运行 {item.record.runId}</small>}
    {item.sample && <small>样品 {item.sample.sampleId} · 第 {item.sample.version} 版
      {item.sample.useEventId && ' · 使用事件 ' + item.sample.useEventId}</small>}
    {item.assets.map(asset => <small key={[asset.role, asset.sourceId, asset.version].join('/')}>
      {roles[asset.role]} · 来源 {asset.sourceId} · 第 {asset.version} 版
    </small>)}
    <Readings rows={item.readings} />
  </>
}

function PinnedInputs({ inputs, measurements }: { inputs: Inputs, measurements: Map<string, Measurement> }) {
  return <details>
    <summary>固定输入 · {inputs.runs.length} 次运行 · {inputs.measurementIds.length} 项测量</summary>
    {inputs.runs.map(pin => <p key={pin.runId}>运行 {pin.runId}
      <small>记录 {pin.recordId} · 第 {pin.version} 版 · 修订 {pin.revisionId}</small>
    </p>)}
    {inputs.measurementIds.map(id => {
      const item = measurements.get(id)
      return item ? <div key={id}><strong>{item.label}</strong><MeasurementInfo item={item} /></div>
        : <p key={id}>测量 {id} · 本页没有该测量的详情，修订时仍保留此输入。</p>
    })}
  </details>
}

function Revise({ draft, record, measurements, change }: {
  draft: Extract<Draft, { action: 'revise' }>, record: RecordDetail,
  measurements: Map<string, Measurement>, change: (next: Draft) => void,
}) {
  const { inputs, rows, source } = draft
  const { recordId, revisionId, version, runId } = record
  function update(index: number, patch: Partial<Row>) {
    change({ ...draft, rows: rows.map((row, i) => i === index ? { ...row, ...patch } : row) })
  }
  return <>
    {source ? <>
      <p>以第 {source.latestVersion} 版为基础追加修订。保留首版输入，当前采用版本不变。</p>
      <PinnedInputs inputs={inputs} measurements={measurements} />
    </> : <>
      <p>至少选一项输入。保存后，后续版本沿用这些输入。</p>
      {runId && <div>
        <label><input type="checkbox" checked={!!inputs.runs.length} onChange={e => change({
          ...draft, inputs: { ...inputs, runs: e.currentTarget.checked ? [{ recordId, revisionId, version, runId }] : [] },
        })} /> 纳入当前运行</label>
        <small>{runId} · 记录第 {version} 版 · 修订 {revisionId}</small>
      </div>}
      {Array.from(measurements.values(), (item, index) => {
        const id = item.measurementId
        const checked = inputs.measurementIds.includes(id)
        return <div key={id} className={styles.entry}>
          <label><input type="checkbox" checked={checked} disabled={!checked && inputs.measurementIds.length >= 64}
            onChange={e => change({ ...draft, inputs: { ...inputs, measurementIds: e.currentTarget.checked
              ? [...inputs.measurementIds, id] : inputs.measurementIds.filter(value => value !== id) } })} />
            {' 纳入测量 ' + (index + 1) + ' · ' + item.label}
          </label>
          <MeasurementInfo item={item} />
        </div>
      })}
      {inputs.measurementIds.length === 64 && <p>一次最多纳入 64 项测量。</p>}
    </>}
    <label>分析名称<input value={draft.label} maxLength={256} onChange={e => change({ ...draft, label: e.currentTarget.value })} /></label>
    <label>分析正文<textarea rows={4} maxLength={65536} value={draft.body}
      onChange={e => change({ ...draft, body: e.currentTarget.value })} /></label>
    {rows.map((row, index) => {
      const name = '分析读数 ' + (index + 1)
      const leftover = row.status !== 'quantified' && !!(row.raw || row.unit)
      return <div key={index} className={styles.entry} role="group" aria-label={name}>
        <strong>{name}</strong>
        <div className={styles.grid}>
          <label>名称<input aria-label={name + ' 名称'} value={row.label} maxLength={256}
            onChange={e => update(index, { label: e.currentTarget.value })} /></label>
          <label>时点（可选）<input aria-label={name + ' 时点'} value={row.timepoint} maxLength={256}
            onChange={e => update(index, { timepoint: e.currentTarget.value })} /></label>
          <label>状态<select aria-label={name + ' 状态'} value={row.status}
            onChange={e => update(index, { status: e.currentTarget.value as Row['status'] })}>
            {Object.entries(status).map(([key, text]) => <option key={key} value={key}>{text}</option>)}
          </select></label>
          {(row.status === 'quantified' || leftover) && <>
            <label>数值<input aria-label={name + ' 数值'} value={row.raw} inputMode="decimal" maxLength={256}
              onChange={e => update(index, { raw: e.currentTarget.value })} /></label>
            <label>单位<input aria-label={name + ' 单位'} value={row.unit} maxLength={256}
              onChange={e => update(index, { unit: e.currentTarget.value })} /></label>
          </>}
        </div>
        {leftover ? <p role="alert">非定量状态不保存数值和单位。请手动清空这两项，或恢复已定量。</p>
          : !readingOf(row) && <small>请填写名称，已定量读数还需要有效的数值和单位。</small>}
        <button type="button" onClick={() => change({ ...draft, rows: rows.filter((_, i) => i !== index) })}>
          移除{name}
        </button>
      </div>
    })}
    <button type="button" disabled={rows.length >= 256} onClick={() =>
      change({ ...draft, rows: [...rows, editRow()] })}>添加分析读数</button>
  </>
}

export function AnalysisPanel(props: Props) {
  return <Panel key={props.record.recordId} {...props} />
}

function Panel({ record, measurements, histories, disabled, onDirty, onSave }: Props) {
  const [draft, setDraft] = useState<Draft>()
  const dirty = !!draft
  const notify = useRef(onDirty)
  const editor = useRef<HTMLHeadingElement>(null)
  const revision = useRef(record.revisionId)
  useLayoutEffect(() => { notify.current = onDirty })
  useLayoutEffect(() => {
    if (!dirty) return
    notify.current(true)
    editor.current?.focus()
    return () => notify.current(false)
  }, [dirty])

  const local = new Map<string, Measurement>()
  for (const item of measurements) {
    if (isMeasurement(item) && item.record.recordId === record.recordId && item.record.version <= record.version &&
        (item.record.version !== record.version || item.record.revisionId === record.revisionId) &&
        item.record.runId === record.runId) local.set(item.measurementId, item)
  }
  const badList = local.size !== measurements.length
  const groups = histories.map(source => ({
    source, revisions: checkedHistory(source, record, local),
  }))
  const duplicate = new Set(histories.map(h => h.analysisId)).size !== histories.length
  const source = draft?.source
  const target = source && groups.find(g => g.source.analysisId === source.analysisId)
  const stale = draft && (revision.current !== record.revisionId || (source
    ? !target?.revisions || !Equal(target.source, source)
    : draft.action === 'revise' && draft.inputs.measurementIds.some(id => !local.has(id))))
  const command = draft && !stale && !badList && !duplicate ? build(draft) : undefined
  const locked = disabled || dirty || duplicate || badList

  function begin(value: Draft) {
    if (locked) return
    revision.current = record.revisionId
    setDraft(structuredClone(value))
  }

  return <section className={styles.panel} aria-label="分析与再分析">
    <div className={styles.line}>
      <h3>分析与再分析</h3>
      <button type="button" disabled={locked || (!record.runId && !local.size)} onClick={() => begin({
        action: 'revise', label: '', body: '', rows: [], inputs: { measurementIds: [], runs: [] },
      })}>新建分析</button>
    </div>
    {badList || duplicate ? <p role="alert">测量或分析列表存在重复或无法核对的记录，请重新读取。</p>
      : !record.runId && !local.size && <p>需要当前运行或至少一项测量才能新建分析。</p>}
    {draft && <fieldset disabled={disabled} className={styles.editor}>
      <h4 tabIndex={-1} ref={editor}>{draft.action === 'select' ? '选择采用版本' : source ? '追加修订' : '新建分析'}</h4>
      {source && <small>分析 {source.analysisId} · 基于事件 {source.sequence}</small>}
      {stale && <p role="alert">记录或分析版本已变化，请保留需要的内容，放弃编辑后重新核对。</p>}
      {draft.action === 'select' ? <>
        <label>采用版本<select aria-label="采用版本" value={draft.version}
          onChange={e => setDraft({ ...draft, version: e.currentTarget.value })}>
          <option value="">请选择版本</option>
          {draft.source.items.map(item => item.action === 'revise' &&
            <option key={item.version} value={item.version}>第 {item.version} 版 · {item.label}</option>)}
        </select></label>
        <label>采用理由<textarea rows={2} maxLength={1024} value={draft.reason}
          onChange={e => setDraft({ ...draft, reason: e.currentTarget.value })} /></label>
        {!command && <small>请选择已有版本并填写单行理由。</small>}
      </> : <>
        <Revise draft={draft} record={record} measurements={local} change={setDraft} />
        {!command && <small>请核对输入和名称，填写正文或至少一项完整读数。</small>}
      </>}
      <div className={styles.line}>
        <button type="button" className={styles.primary} disabled={!command}
          onClick={() => { if (!disabled && command) onSave(structuredClone(command)) }}>
          {draft.action === 'select' ? '确认采用' : source ? '保存新版本' : '保存分析'}
        </button>
        <button type="button" onClick={() => setDraft(undefined)}>放弃编辑</button>
      </div>
    </fieldset>}
    {!histories.length && <p>这条记录暂无分析。</p>}
    {!duplicate && groups.map(({ source: history, revisions }, index) => {
      const latest = revisions?.at(-1)
      if (!latest) return <p key={history.analysisId} role="alert">分析 {index + 1} 的历史不完整或输入不匹配，请重新读取。</p>
      const title = '分析 ' + (index + 1) + ' · ' + latest.label
      return <article key={history.analysisId} aria-label={title} className={styles.entry}>
        <h4>{title}</h4>
        <small>分析标识 {history.analysisId}</small>
        <p>最新第 {history.latestVersion} 版 · {history.selectedVersion ? '采用第 ' + history.selectedVersion + ' 版' : '未采用'}</p>
        <PinnedInputs inputs={latest.inputs} measurements={local} />
        <div className={styles.line}>
          <button type="button" disabled={locked} onClick={() => begin({ action: 'revise', source: history,
            inputs: latest.inputs, label: latest.label, body: latest.body, rows: latest.readings.map(editRow) })}>追加修订</button>
          <button type="button" disabled={locked} onClick={() => begin({ action: 'select', source: history,
            version: '', reason: '' })}>选择采用版本</button>
        </div>
        <ol>{history.items.map(event => <li key={event.sequence}>
          {event.action === 'select' ? <p>采用第 {event.version} 版 · 理由 {event.reason}</p> : <>
            <strong>第 {event.version} 版 · {event.label}</strong>
            {event.body && <p className={styles.body}>{event.body}</p>}
            <Readings rows={event.readings} />
          </>}
        </li>)}</ol>
      </article>
    })}
  </section>
}
