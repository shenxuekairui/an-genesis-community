import { FOLDER_KIND_LABELS } from '../../views/library/library-state.ts'
import { useState } from 'react'
import type { Folder } from '../../../../contracts/catalog.ts'
import { validCriteria, type StructuredCriteria } from '../../../../contracts/structured-search.ts'
import { formatFindExecution } from '../../views/find/find-state.ts'
import { detectionLabels } from './criteria.ts'
import styles from './search.module.css'

export const folderLabel = (item: Folder) => FOLDER_KIND_LABELS[item.kind] + ' · ' + item.label

export function CriteriaForm({ criteria, folders, onApply }: {
  criteria: StructuredCriteria, folders: readonly Folder[], onApply: (criteria: StructuredCriteria) => void,
}) {
  const [error, setError] = useState('')
  const { field } = criteria
  return <details className={styles.editor}>
    <summary>设置字段、范围和样品</summary>
    <form className={styles.grid} onSubmit={event => {
      event.preventDefault()
      const form = event.currentTarget
      const data = new FormData(form)
      const get = (name: string) => String(data.get(name) ?? '').trim()
      const label = get('label')
      const unit = get('unit')
      const min = get('min')
      const max = get('max')
      const detection = get('detection')
      const minExclusive = data.has('minExclusive')
      const maxExclusive = data.has('maxExclusive')
      const next = {
        ...(get('keyword') && { keyword: get('keyword') }),
        ...(get('execution') && { execution: get('execution') }),
        ...(get('sample') && { sample: get('sample') }),
        ...(get('folder') && { folderId: get('folder') }),
        ...(label && { field: { label, ...(unit && { unit }), ...(min && { min }), ...(max && { max }),
          ...(minExclusive && { minExclusive }), ...(maxExclusive && { maxExclusive }),
          ...(detection !== 'quantified' && { detection }) } }),
      }
      if (!label && (min || max || unit || minExclusive || maxExclusive || detection !== 'quantified')) {
        setError('请填写要查找的字段名。')
      } else if (!validCriteria(next)) {
        setError('请检查数值和范围。上下限须使用原单位，非定量状态请清空数值范围。')
      } else {
        setError('')
        form.closest('details')?.removeAttribute('open')
        onApply(next)
      }
    }}>
      <label>记录关键词<input name="keyword" defaultValue={criteria.keyword} maxLength={256} /></label>
      <label>字段名<input name="label" defaultValue={field?.label} maxLength={256} /></label>
      <label>原单位<input name="unit" defaultValue={field?.unit} maxLength={256} /></label>
      <label>检测状态<select name="detection" defaultValue={field?.detection ?? 'quantified'}>
        {Object.entries(detectionLabels).map(([value, text]) => <option key={value} value={value}>{text}</option>)}
      </select></label>
      <div><label>下限<input name="min" defaultValue={field?.min} maxLength={256} /></label>
        <label><input type="checkbox" name="minExclusive" defaultChecked={field?.minExclusive} />不含下限</label></div>
      <div><label>上限<input name="max" defaultValue={field?.max} maxLength={256} /></label>
        <label><input type="checkbox" name="maxExclusive" defaultChecked={field?.maxExclusive} />不含上限</label></div>
      <label>样品名称<input name="sample" defaultValue={criteria.sample} maxLength={256} /></label>
      <label>执行状态<select name="execution" defaultValue={criteria.execution ?? ''}>
        <option value="">不限</option>
        {(['draft', 'planned', 'running', 'ended', 'aborted', 'cancelled'] as const).map(state =>
          <option key={state} value={state}>{formatFindExecution(state)}</option>)}
      </select></label>
      <label>课题、系列或目录<select name="folder" defaultValue={criteria.folderId ?? ''}>
        <option value="">不限</option>
        {criteria.folderId && !folders.some(f => f.id === criteria.folderId) &&
          <option value={criteria.folderId}>原目录不可用</option>}
        {folders.map(f => <option key={f.id} value={f.id}>{folderLabel(f)}</option>)}
      </select></label>
      <p>等值查询请填相同的上下限。单位区分大小写，不换算。</p>
      <button type="submit" className={styles.primary}>查询全库</button>
      {error && <p role="alert">{error}</p>}
    </form>
  </details>
}
