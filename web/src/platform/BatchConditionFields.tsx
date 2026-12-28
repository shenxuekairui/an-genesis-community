import { useState } from 'react'
import { DEFAULT_TABLE_PARSE_LIMITS, normalizeHeaderKey, type RowIntentImportPlan } from '../../../modules/ingest/index.ts'
import { rowExceptionKey } from '../views/batch/batch-state.ts'
import type { BatchDraftSnapshot } from '../views/batch/types.ts'
import { conditionCells, validConditions, type ConditionDraft, type Conditions } from './batch-field-conditions.ts'
import styles from './batch-workspace.module.css'
import fields from '../views/fields/batch-fields.module.css'

const pageSize = 12
export function BatchConditionFields({ draft, plan, state, locked, change }: {
  draft: BatchDraftSnapshot, plan: RowIntentImportPlan, state: ConditionDraft, locked: boolean,
  change: (value: ConditionDraft) => void,
}) {
  const [start, setStart] = useState(0)
  const [focus, setFocus] = useState<{ row: number, header: string }>()
  const { parsed } = draft
  const { draft: edits, applied, revision, previous } = state
  const valid = validConditions(edits)
  const dirty = applied !== edits
  const done = new Set(draft.committedRowNumbers)
  const rows = plan.rows.slice(start, start + pageSize).filter(row => !done.has(row.rowNumber) && row.valid)
  const cells = conditionCells(parsed, { ...plan, rows }, edits)
  const headers = parsed.columns.map(col => normalizeHeaderKey(col.text))
  const current = focus && cells.get(focus.row)?.get(focus.header)
  const key = current && focus && rowExceptionKey(focus.row, focus.header)
  const exception = key && edits.exceptions.get(key)
  function update(group: keyof Conditions, name: string, value: string | null | undefined) {
    if (locked) return
    const next = new Map(edits[group])
    if (value === undefined) next.delete(name)
    else next.set(name, value)
    change({ ...state, draft: { ...edits, [group]: next } })
  }
  function apply(next: Conditions) {
    if (!locked) change({ applied: next, draft: next, previous: applied, revision: revision + 1 })
  }
  return <section aria-label="共同条件与单行例外" className={fields.conditions}>
    <h3>共同条件与单行例外</h3>
    <p>共同值适用于本表所有未提交的有效行，包括之后修正的行。留空沿用原值，勾选才清空。单行例外优先。</p>
    <p>按列名和值组成每行的运行正文，保留引号内的文字、零和单位。不会生成独立的结构化字段或读数。</p>
    <fieldset disabled={locked} className={fields.group}>
      <legend>共同值</legend>
      <div className={fields.controls}>
        {headers.map(header => {
          const value = edits.common.get(header)
          return <div key={header}>
            <label>{header}
              <input aria-label={'共同值 ' + header} type="text" maxLength={DEFAULT_TABLE_PARSE_LIMITS.maxCellCodePoints}
                disabled={value === null} value={value ?? ''} placeholder="沿用原值"
                onChange={e => update('common', header, e.currentTarget.value || undefined)} />
            </label>
            <label className={fields.toggle}>
              <input aria-label={'共同清空 ' + header} type="checkbox" checked={value === null}
                onChange={e => update('common', header, e.currentTarget.checked ? null : undefined)} />明确清空
            </label>
          </div>
        })}
      </div>
    </fieldset>
    <h3>条件预览</h3>
    <p>点击下方任意值可单独设为例外。只送验已勾选的行。已提交行和错误行不参与预览。</p>
    <div className={styles.scroll} role="region" tabIndex={0} aria-label="条件预览表格">
      <table aria-label="条件预览">
        <thead><tr><th scope="col">原表行号</th>
          {headers.map(header => <th scope="col" key={header}>{header}</th>)}</tr></thead>
        <tbody>{rows.map(row => <tr key={row.rowNumber}>
          <th scope="row">第 {row.rowNumber} 行<br />{row.selected ? '已选' : '未选'}</th>
          {headers.map(header => {
            const field = cells.get(row.rowNumber)!.get(header)!
            return <td key={header}>
              <button type="button" disabled={locked} className={fields.cell}
                aria-label={'第 ' + row.rowNumber + ' 行 ' + header + ' 设置例外'}
                aria-pressed={focus?.row === row.rowNumber && focus.header === header}
                onClick={() => setFocus({ row: row.rowNumber, header })}>
                <bdi>{field.clear ? '（明确清空）' : field.value || '（未填写）'}</bdi>
                {field.exception ? <small>单行例外</small> : field.changed && <small>共同修改</small>}
              </button>
            </td>
          })}
        </tr>)}</tbody>
      </table>
    </div>
    {!rows.length && <p>本页没有可调整的有效行。</p>}
    {plan.rows.length > pageSize && <div className={styles.actions}>
      <button type="button" disabled={!start} onClick={() => setStart(start - pageSize)}>上页条件</button>
      第 {start + 2} 至 {Math.min(start + pageSize, plan.rows.length) + 1} 行
      <button type="button" disabled={start + pageSize >= plan.rows.length}
        onClick={() => setStart(start + pageSize)}>下页条件</button>
    </div>}
    {focus && current && key && <fieldset className={fields.group} disabled={locked}>
      <legend>第 {focus.row} 行 · {focus.header}</legend>
      <p>原值　<bdi>{parsed.rows[focus.row - 2]![headers.indexOf(focus.header)]!.text || '（未填写）'}</bdi></p>
      <label>单行例外值
        <input type="text" key={key} maxLength={DEFAULT_TABLE_PARSE_LIMITS.maxCellCodePoints}
          value={exception ?? ''} placeholder="填写例外，删除文字后保留原值"
          onChange={e => update('exceptions', key, e.currentTarget.value)} />
      </label>
      <div className={styles.actions}>
        <button type="button" onClick={() => update('exceptions', key, '')}>仅此格保留原值</button>
        <button type="button" onClick={() => update('exceptions', key, null)}>仅此格明确清空</button>
        <button type="button" disabled={!current.exception} onClick={() => update('exceptions', key, undefined)}>取消此格例外</button>
      </div>
    </fieldset>}
    {!valid && <p role="alert">请移除条件中的无效字符或缩短内容。</p>}
    <div className={styles.actions}>
      <button type="button" disabled={locked || !dirty || !valid} onClick={() => apply(edits)}>应用共同值与例外</button>
      <button type="button" disabled={locked || !dirty} onClick={() => change({ ...state, draft: applied })}>还原未应用的修改</button>
      <button type="button" disabled={locked || dirty || !previous} onClick={() => {
        if (previous && !locked) change({ applied: previous, draft: previous, revision: revision + 1 })
      }}>撤销上次应用</button>
    </div>
    <p role="status">{dirty ? '条件尚未应用。应用或还原后可映射和预检。' :
      '已应用到本地预览。复核时请确认运行正文，只有提交后才会写入。'}</p>
  </section>
}
