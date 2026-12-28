import { useRef, useState } from 'react'
import type { FieldInput } from '../../../../contracts/field-definition.ts'
import type { FieldValue } from '../../../../contracts/field-value.ts'
import type { RecordDetail } from '../../../../contracts/records.ts'
import styles from './record-fields.module.css'

export type Value = NonNullable<FieldValue['value']>
type Table = Extract<Value, { kind: 'table' }>
type Scalar = Exclude<Value, Table>
type ScalarInput = Exclude<FieldInput, { kind: 'table' }>
type Reference = Extract<Value, { kind: 'reference' }>

type Context = { label: string, record: Pick<RecordDetail, 'sourceRefs' | 'relatedIds'> }

function ReferenceInput({ label, record, value, update }: Context & {
  value: Reference | undefined, update: (next: Reference) => void,
}) {
  const refs = new Map<string, Reference['raw']>()
  for (const { sourceId: id, version } of record.sourceRefs) refs.set('source/' + id + '/' + version, { kind: 'source', id, version })
  for (const id of record.relatedIds) refs.set('record/' + id, { kind: 'record', id, version: 1 })
  const pin = value?.raw
  const key = pin ? pin.kind + '/' + pin.id + (pin.kind === 'source' ? '/' + pin.version : '') : ''
  if (!refs.size) return <small>请先为记录关联来源或其他记录，再选取引用。</small>
  return <>
    <select aria-label={label} value={key} onChange={e => {
      const raw = refs.get(e.currentTarget.value)
      if (raw) update({ kind: 'reference', raw })
    }}>
      <option value="" disabled>选择已关联的引用</option>
      {[...refs].map(([id, ref]) => <option key={id} value={id}>
        {ref.kind === 'source' ? '来源 第 ' + ref.version + ' 版' : '记录'} · {ref.id}
      </option>)}
    </select>
    {pin?.kind === 'record' && <label>引用记录版本
      <input aria-label={label + '引用记录版本'} type="number" min="1" max="2147483647" step="1"
        value={pin.version || ''} onChange={e => update({ kind: 'reference',
          raw: { ...pin, version: Number(e.currentTarget.value) } })} />
    </label>}
  </>
}

function ScalarEditor({ label, record, input, value, update }: Context & {
  input: ScalarInput, value: Scalar | undefined, update: (value: Scalar) => void,
}) {
  const text = typeof value?.raw === 'string' ? value.raw : ''
  switch (input.kind) {
    case 'reference': return <ReferenceInput label={label} record={record}
      value={value?.kind === 'reference' ? value : undefined} update={update} />
    case 'text': return <textarea aria-label={label} rows={2} maxLength={65536} value={text}
      onChange={e => update({ kind: 'text', raw: e.currentTarget.value })} />
    case 'quantity': return <div className={styles.inline}>
      <input aria-label={label} maxLength={256} type="text" value={text}
        onChange={e => update({ kind: 'quantity', raw: e.currentTarget.value, unit: input.unit })} />
      <span>{input.unit}</span>
    </div>
    case 'datetime': return <>
      <input aria-label={label} type="text" maxLength={48} value={text} placeholder="YYYY-MM-DD"
        onChange={e => update({ kind: 'datetime', raw: e.currentTarget.value })} />
      <small>日期、时间或带时区的时间，如 2026-12-27、14:30 或 2026-12-27T14:30:05+08:00</small>
    </>
    case 'single': return <select aria-label={label} value={text}
      onChange={e => update({ kind: 'single', raw: e.currentTarget.value })}>
      <option value="" disabled>未选择</option>
      {input.options.map(option => <option key={option} value={option}>{option}</option>)}
    </select>
    case 'multiple': {
      const selected = value?.kind === 'multiple' ? value.raw : []
      return <div role="group" aria-label={label}>{input.options.map(option => <label key={option}>
        <input type="checkbox" checked={selected.includes(option)} onChange={e =>
          update({ kind: 'multiple', raw: e.currentTarget.checked ? [...selected, option] : selected.filter(v => v !== option) })} />
        {option}
      </label>)}</div>
    }
  }
}

function TableEditor({ label, record, input, rows, update }: Context & {
  input: Extract<FieldInput, { kind: 'table' }>, rows: Table['rows'], update: (value: Table) => void,
}) {
  const [keys, setKeys] = useState(() => rows.map((_, index) => index))
  const sequence = useRef(rows.length)
  function setCell(index: number, key: string, value?: Scalar) {
    const row = rows[index]!.slice()
    const column = row.findIndex(cell => cell.key === key)
    if (value) row.splice(column < 0 ? row.length : column, column < 0 ? 0 : 1, { key, value })
    else if (column >= 0) row.splice(column, 1)
    update({ kind: 'table', rows: rows.map((old, i) => i === index ? row : old) })
  }
  return <>
    {rows.map((row, index) => {
      const name = label + '第 ' + (index + 1) + ' 行'
      return <section key={keys[index]} className={styles.inset} aria-label={name}>
        <strong>第 {index + 1} 行</strong>
        {input.columns.map(column => {
          const value = row.find(cell => cell.key === column.key)?.value
          const cellLabel = name + column.label
          return <div key={column.key} className={styles.cell}>
            <span>{column.label}</span>
            <ScalarEditor record={record} label={cellLabel} input={column.input} value={value}
              update={next => setCell(index, column.key, next)} />
            {value && <button type="button" aria-label={'清空' + cellLabel}
              onClick={() => setCell(index, column.key)}>清空格</button>}
          </div>
        })}
        <button type="button" aria-label={'移除' + name} onClick={() => {
          setKeys(keys.filter((_, i) => i !== index))
          update({ kind: 'table', rows: rows.filter((_, i) => i !== index) })
        }}>移除此行</button>
      </section>
    })}
    <button type="button" disabled={rows.length >= 1000} aria-label={label + '添加一行'}
      onClick={() => {
        setKeys([...keys, sequence.current++])
        update({ kind: 'table', rows: [...rows, []] })
      }}>添加一行</button>
  </>
}

export function FieldValueEditor({ input, value, update, ...context }: Context & {
  input: FieldInput, value: Value | null | undefined, update: (value: Value) => void,
}) {
  if (input.kind === 'table') return <TableEditor {...context} input={input}
    rows={value?.kind === 'table' ? value.rows : []} update={update} />
  return <ScalarEditor {...context} input={input} value={value && value.kind !== 'table' ? value : undefined} update={update} />
}
