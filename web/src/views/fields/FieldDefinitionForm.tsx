import { useRef, useState } from 'react'
import { isFieldDefinition, type FieldDefinition, type FieldInput } from '../../../../contracts/field-definition.ts'
import styles from './record-fields.module.css'

export const roles = { planned: '计划', actual: '实际', observation: '观察', result: '结果', interpretation: '解释', hypothesis: '假设' }
export const kinds = { text: '文字', quantity: '数值', datetime: '日期时间', single: '单选', multiple: '多选', reference: '引用', table: '表格' }

function InputType({ prefix = '' }: { prefix?: string }) {
  const [kind, setKind] = useState('text')
  const [columns, change] = useState([1])
  const sequence = useRef(1)
  return <>
    <label>{prefix ? '列类型' : '字段类型'}
      <select name={prefix + 'kind'} value={kind} onChange={e => setKind(e.currentTarget.value)}>
        {Object.entries(kinds).map(([key, label]) => (!prefix || key !== 'table') &&
          <option key={key} value={key}>{label}</option>)}
      </select>
    </label>
    {kind === 'quantity' && <label>固定单位<input required maxLength={256} name={prefix + 'unit'} /></label>}
    {(kind === 'single' || kind === 'multiple') &&
      <label>可选项（每行一项）<textarea required name={prefix + 'options'} rows={4} /></label>}
    {!prefix && kind === 'table' && <>
      {columns.map((id, index) => {
        const key = 'col_' + id
        return <section key={key} aria-label={'第 ' + (index + 1) + ' 列'} className={styles.inset}>
          <input type="hidden" name="columns" value={key} />
          <label>列名<input required maxLength={256} name={key + 'label'} /></label>
          <InputType prefix={key} />
          <button type="button" disabled={columns.length === 1}
            onClick={() => change(columns.filter(item => item !== id))}>移除第 {index + 1} 列</button>
        </section>
      })}
      <button type="button" disabled={columns.length === 64} onClick={() => change([...columns, ++sequence.current])}>
        添加列
      </button>
    </>}
  </>
}

function parse(form: HTMLFormElement) {
  const data = new FormData(form)
  const read = (key: string) => String(data.get(key) ?? '').trim()
  function scalar(prefix = '') {
    const kind = read(prefix + 'kind')
    if (kind === 'quantity') return { kind, unit: read(prefix + 'unit') }
    if (kind === 'single' || kind === 'multiple') {
      return { kind, options: read(prefix + 'options').split('\n').map(s => s.trim()) }
    }
    return { kind }
  }
  const input = read('kind') === 'table' ? { kind: 'table', columns: data.getAll('columns').map(id => ({
    key: String(id), label: read(id + 'label'), input: scalar(String(id)),
  })) } : scalar()
  const timepoint = read('timepoint')
  const reference = read('reference')
  const definition = {
    label: read('label'), meaning: read('meaning'), subject: read('subject'), method: read('method'), role: read('role'),
    ...(timepoint && { timepoint }), ...(reference && { reference }), input,
  }
  return isFieldDefinition(definition) && uniqueLabels(definition.input) ? definition : undefined
}

function uniqueLabels(input: FieldInput) {
  return input.kind !== 'table' || new Set(input.columns.map(c => c.label.normalize())).size === input.columns.length
}

export function FieldDefinitionForm({ planned, submit, cancel }: {
  planned: boolean, submit: (definition: FieldDefinition) => void, cancel: () => void,
}) {
  const [invalid, setInvalid] = useState(false)
  return <form className={styles.inset} aria-label="新建字段定义" onSubmit={e => {
    e.preventDefault()
    const definition = parse(e.currentTarget)
    setInvalid(!definition)
    if (definition) submit(definition)
  }}>
    <h3>新建字段定义</h3>
    <p>定义会立即保存到本账号的字段库。取消记录编辑也会保留定义。字段值随本条记录另行保存。</p>
    <div className={styles.grid}>
      <label>字段名称<input name="label" required maxLength={256} /></label>
      <label>语义角色<select name="role" defaultValue={planned ? 'planned' : 'observation'}>
        {Object.entries(roles).map(([role, label]) => (!planned || role === 'planned') &&
          <option key={role} value={role}>{label}</option>)}
      </select></label>
      <label>含义<input name="meaning" required maxLength={256} /></label>
      <label>对象<input name="subject" required maxLength={256} /></label>
      <label>方法<input name="method" required maxLength={256} /></label>
      <label>时点（可选）<input name="timepoint" maxLength={256} /></label>
      <label>参照（可选）<input name="reference" maxLength={256} /></label>
    </div>
    <InputType />
    {invalid && <p role="alert">请检查名称、含义、对象与方法。单位、列名和选项不能为空，列名和选项不能重复。</p>}
    <div className={styles.inline}>
      <button type="submit">保存定义并添加到本条</button>
      <button type="button" onClick={cancel}>取消新建定义</button>
    </div>
  </form>
}
