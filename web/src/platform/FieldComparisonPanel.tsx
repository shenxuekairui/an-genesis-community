import { useState } from 'react'
import { Description, display, recordName } from './PlanFields.tsx'
import type { FieldComparison } from './field-merge.ts'
import type { EditableSlot } from './record-field-client.ts'
import type { PlanView } from './plan-client.ts'
import styles from '../views/fields/record-fields.module.css'

const describe = (slot?: EditableSlot) => slot ? display(slot.field, slot.entry) : '未关联此字段'

export function FieldComparisonPanel({ comparison, latest, base, disabled, onBack, onSubmit }: {
  comparison: FieldComparison, latest: PlanView, base: PlanView, disabled: boolean,
  onBack: () => void, onSubmit: (slots: EditableSlot[] | null) => void,
}) {
  const [choices, select] = useState(new Map<string, 'local' | 'current'>())
  const result = comparison.resolve(choices)
  return <section aria-label="核对字段冲突" className={styles.inset}>
    <h3>核对字段冲突</h3>
    <p>{recordName(latest.record)} · 当前第 {latest.record.version} 版。仅列出有变化的字段。
      双方修改不同的字段会一起保留。同一字段有两种改法时，请逐项选择。</p>
    <fieldset disabled={disabled}>
      {comparison.differences.map(({ field, base: before, current, local, resolution }) => {
        const id = field.fieldId
        return <section key={id} className={styles.slot} aria-label={field.definition.label + ' · 改动'}>
          <Description field={field} />
          <p>原第 {base.record.version} 版　{describe(before)}</p>
          <p>当前值　{describe(current)}</p>
          <p>本机草稿　{describe(local)}</p>
          {resolution === 'choose' ? <div className={styles.inline} role="radiogroup"
            aria-label={field.definition.label + ' · 选择保留的值'}>
            {(['current', 'local'] as const).map(key => <label key={key} className={styles.choice}>
              <input type="radio" name={'conflict-' + id} checked={choices.get(id) === key}
                onChange={() => select(new Map(choices).set(id, key))} />
              {key === 'current' ? '采用当前' : '保留本机'}
            </label>)}
          </div> : <small>{resolution === 'current' ? '沿用当前值' : resolution === 'same' ? '双方相同' : '保留本机改动'}</small>}
        </section>
      })}
      {result && !result.changed && <p>确认后打开当前版本，不新增修订。可以在本次会话撤回选择，继续编辑草稿。</p>}
      <div className={styles.inline}>
        <button type="button" disabled={!result}
          onClick={() => result && onSubmit(result.changed ? result.slots : null)}>
          {result && !result.changed ? '确认采用当前版本' : '确认合并并保存'}
        </button>
        <button type="button" onClick={onBack}>返回修改草稿</button>
      </div>
    </fieldset>
  </section>
}
