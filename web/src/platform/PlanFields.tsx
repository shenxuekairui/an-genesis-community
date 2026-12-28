import type { FieldVersion } from '../../../contracts/field-definition.ts'
import type { FieldValue } from '../../../contracts/field-value.ts'
import type { RecordDetail } from '../../../contracts/records.ts'
import type { TemplateVersion } from '../../../contracts/template-version.ts'
import { canPropose, draftBindings, editableField, resultColumns, supported, templateRows, validQuantity,
  type Answers, type Selection } from './plan-fields.ts'
import type { PlanView } from './plan-client.ts'
import styles from './plan-desk.module.css'

import { kinds, roles } from '../views/fields/FieldDefinitionForm.tsx'
const status = { pending: '待确认', confirmed: '已确认', disputed: '有争议', rejected: '已拒绝', superseded: '已替代' }

export function Description({ field, unitInline = false }: { field: FieldVersion, unitInline?: boolean }) {
  const { definition: d } = field
  const unit = !unitInline && d.input.kind === 'quantity' ? d.input.unit : undefined
  return <div>
    <strong>{d.label}</strong>
    <small>{[roles[d.role], kinds[d.input.kind], unit, '字段第 ' + field.version + ' 版', d.subject, d.method,
      d.timepoint && '时点 ' + d.timepoint, d.reference && '参照 ' + d.reference].filter(Boolean).join(' · ')}</small>
    <small>{d.meaning}</small>
  </div>
}

function Input({ field, value, update }: {
  field: FieldVersion, value: string | string[] | undefined, update: (value: string | string[]) => void,
}) {
  const { definition: { input, label } } = field
  if (input.kind === 'datetime') return <label>日期
    <input type="date" aria-label={label} value={value ?? ''} onChange={e => update(e.currentTarget.value)} />
  </label>
  if (input.kind === 'single') return <select aria-label={label} value={value ?? ''}
    onChange={e => update(e.currentTarget.value)}>
    <option value="">未选择</option>
    {input.options.map(option => <option key={option} value={option}>{option}</option>)}
  </select>
  if (input.kind === 'multiple') {
    const chosen = Array.isArray(value) ? value : []
    return <div role="group" aria-label={label}>{input.options.map(option => <label key={option}>
      <input type="checkbox" checked={chosen.includes(option)} onChange={e =>
        update(e.currentTarget.checked ? [...chosen, option] : chosen.filter(v => v !== option))} />{option}
    </label>)}</div>
  }
  if (input.kind === 'quantity') {
    const invalid = !!value && !validQuantity(field, value)
    return <div>
      <label className={styles.line}>
        <input type="text" inputMode="decimal" aria-label={label} maxLength={256} placeholder="留空代表未填写"
          aria-invalid={invalid} value={value ?? ''} onChange={e => update(e.currentTarget.value)} />
        <span>{input.unit}</span>
      </label>
      {invalid && <small role="alert">请填写数值，单位已由模板固定。</small>}
    </div>
  }
}

export function NewFields({ template, answers, change, experiment = false }: {
  template: TemplateVersion, answers: Answers, change: (value: Answers) => void, experiment?: boolean,
}) {
  const rows = templateRows(template)
  const editable = rows.filter(row => !row.hidden && editableField(row.field, experiment))
  const readonly = rows.filter(row => row.hidden || !editableField(row.field, experiment))
  function update(key: string, value: string | string[]) {
    const next = new Map(answers)
    if (value.length) next.set(key, value)
    else next.delete(key)
    change(next)
  }
  return <>
    {experiment ? <p>按实验当时的情况填写。未填写的参数和结果保持为空，零值请明确填写 0。</p>
      : editable.length ? <p>计划参数可留空。数值按原样保存，零请填写 0 或 0.00。</p>
      : <p>这个模板没有可录入的计划参数。仍可保存名称与模板版本。</p>}
    {editable.map(({ field }) => <div className={styles.row} key={field.fieldVersionId}>
      <Description field={field} unitInline />
      {field.definition.input.kind === 'table' ? <div>
        <small>此处可录入一行文字和数值，其他列留空。</small>
        {resultColumns(field).map(column => {
          const key = field.fieldVersionId + '/' + column.key
          return <label key={key}>{column.label}
            {column.input.kind === 'quantity' && '（' + column.input.unit + '）'}
            <input type="text" aria-label={column.label} value={answers.get(key) ?? ''}
              inputMode={column.input.kind === 'quantity' ? 'decimal' : 'text'}
              maxLength={column.input.kind === 'quantity' ? 256 : 65536}
              onChange={e => update(key, e.currentTarget.value)} />
          </label>
        })}
      </div> : <Input field={field} value={answers.get(field.fieldVersionId)}
        update={value => update(field.fieldVersionId, value)} />}
    </div>)}
    {!!readonly.length && <details>
      <summary>仅保留定义的字段（{readonly.length}）</summary>
      <p>这些字段只固定版本，值保持为空。</p>
      {readonly.map(({ field }) => <div key={field.fieldVersionId} className={styles.row}>
        <Description field={field} />
      </div>)}
    </details>}
  </>
}

export function display(field: FieldVersion, entry?: FieldValue) {
  if (!entry) return '未填写'
  const { value } = entry
  const mark = entry.disputed ? '有争议' : status[entry.status]
  if (!value) return mark + ' · 未填写' + (entry.detection ? ' · ' + entry.detection : '')
  switch (value.kind) {
    case 'quantity': return mark + ' · ' + value.raw + ' ' + value.unit
    case 'multiple': return mark + ' · ' + value.raw.join('、')
    case 'table': {
      const { input } = field.definition
      if (input.kind === 'table') {
        return mark + ' · ' + value.rows.map((row, i) => (value.rows.length > 1 ? '第 ' + (i + 1) + ' 行 · ' : '') + row.map(cell => {
          const label = input.columns.find(c => c.key === cell.key)!.label
          const v = cell.value
          const text = v.kind === 'reference' ? (v.raw.kind === 'record' ? '记录' : '来源') + '第 ' + v.raw.version + ' 版 · ' + v.raw.id : v.kind === 'multiple' ? v.raw.join('、') : v.raw
          return label + ' ' + text + (v.kind === 'quantity' ? ' ' + v.unit : '')
        }).join(' · ')).join(' ｜ ')
      }
      return mark + ' · 表格 ' + value.rows.length + ' 行'
    }
    case 'reference': return mark + ' · 引用第 ' + value.raw.version + ' 版 · ' + value.raw.id
    default: return mark + ' · ' + value.raw
  }
}

export function ExperimentReview({ template, title, answers }: {
  template: TemplateVersion, title: string, answers: Answers,
}) {
  const bindings = draftBindings(template, answers, true)!
  return <section aria-label="核对已完成实验">
    <h3>确认登记一次已完成的实验</h3>
    <p>登记后将新增 1 次运行。请确认本次实验确已完成，且尚未登记。</p>
    <p>{title.trim() || '未填写实验摘要'}</p>
    {templateRows(template).map(({ field }, i) => {
      const entry = bindings.fields[i]!.entry
      return entry && <div className={styles.row} key={field.fieldVersionId}>
        <Description field={field} unitInline />
        <p>{display(field, entry)}</p>
      </div>
    })}
    <small>只保存以上填写的内容，其他字段留空。不会创建样品或附件。</small>
  </section>
}

export function recordName(record: RecordDetail) {
  const types = { experiment: '实验', plan: '计划', observation: '观察', discussion: '讨论',
    measurement: '测量', todo: '待办', note: '手记', reservation: '预约' }
  return (record.body.trim().slice(0, 60) || types[record.kind]) + ' · ' + record.recordId.slice(-8)
}

export function HistoricalFields({ view, choices, change }: {
  view: PlanView, choices: Selection, change: (next: Selection) => void,
}) {
  const { record, detail, template } = view
  const available = detail.definitions.some(supported)
  return <>
    <h3>{recordName(record)}</h3>
    <p>{template ? template.content.title + ' · 模板第 ' + template.version + ' 版' : '未绑定模板'}
      {record.execution === 'planned' && !record.runId ? ' · 尚未执行' : ''}
      {record.kind === 'experiment' && record.execution === 'ended' && record.runId &&
        ' · 已完成实验 · 运行尾号 ' + record.runId.slice(-8)}
      {' · 来源 ' + record.sourceRefs.length + ' 份'}</p>
    {record.kind === 'plan' && !template && record.relatedIds.length === 1 &&
      <small>关联记录尾号 {record.relatedIds[0]!.slice(-8)}</small>}
    {available ? <p>按此修订选择字段。新计划只关联原记录，保留选中的字段版本，可带入已确认的计划参数。
      正文、实际值、样品、文件和证据均不复制。</p>
      : <p>此版本没有可复制的计划数值或选项。</p>}
    {detail.definitions.map((field, index) => {
      const { fieldVersionId } = field
      const entry = detail.bindings!.fields[index]!.entry
      return <div key={fieldVersionId} className={styles.row}>
        <div>
          <Description field={field} unitInline={entry?.value?.kind === 'quantity'} />
          <p>{display(field, entry)}</p>
        </div>
        {supported(field) ? <select aria-label={'复制' + field.definition.label} value={choices.get(fieldVersionId) ?? ''}
          onChange={e => {
            const next = new Map(choices)
            const mode = e.currentTarget.value
            if (mode === 'blank' || mode === 'value') next.set(fieldVersionId, mode)
            else next.delete(fieldVersionId)
            change(next)
          }}>
          <option value="">不复制</option>
          <option value="blank">只保留字段，值留空</option>
          {canPropose(field, entry) && <option value="value">带入计划值</option>}
        </select> : <small>只读</small>}
      </div>
    })}
  </>
}
