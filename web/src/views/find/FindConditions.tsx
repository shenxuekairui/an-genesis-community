import { useId, useState } from 'react'
import { areFindFiltersEqual, formatFindItemKind, removeAutoParsedFilters } from './find-state.ts'
import type { FindFilters, FindItemKind, FindMode } from './types.ts'
import styles from './find.module.css'

const kinds: FindItemKind[] = ['experiment', 'observation', 'measurement', 'discussion', 'plan',
  'todo', 'note', 'reservation', 'source', 'file', 'unfiled_source']
type Criteria = { mode: FindMode, kind: FindItemKind | '' | 'multiple', from: string, to: string }

function criteria(filters: FindFilters, mode: FindMode): Criteria {
  const selected = filters.kinds ?? []
  return { mode, kind: selected.length > 1 ? 'multiple' : selected[0] ?? '',
    from: filters.dateFrom ?? '', to: filters.dateTo ?? '' }
}

function apply(input: Criteria, filters: FindFilters) {
  const result = removeAutoParsedFilters(filters)
  if (input.kind !== 'multiple') {
    if (input.kind) result.kinds = [input.kind]
    else delete result.kinds
  }
  if (input.from) result.dateFrom = input.from
  else delete result.dateFrom
  if (input.to) result.dateTo = input.to
  else delete result.dateTo
  return result
}

function dateValid(date: string) {
  if (!date) return true
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date.startsWith('0000-')) return false
  const parsed = new Date(date + 'T00:00:00Z')
  return Number.isFinite(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === date
}

// The committed filters remain authoritative for results, pagination and
// saved searches. Only the normal search submission consumes pending edits.
export function useFindConditions(enabled: boolean, identity: string, filters: FindFilters, mode: FindMode) {
  const area = useId()
  const [open, setOpen] = useState(false)
  const [base, setBase] = useState({ identity, filters, mode, enabled })
  const [draft, setDraft] = useState<Criteria>()
  if (base.identity !== identity || base.mode !== mode || base.enabled !== enabled ||
      !areFindFiltersEqual(base.filters, filters)) {
    if (base.identity !== identity || !enabled) setOpen(false)
    setBase({ identity, filters, mode, enabled })
    setDraft(undefined)
  }
  const initial = criteria(filters, mode)
  const pending = draft ?? initial
  const dirty = enabled && !!draft && (pending.kind !== initial.kind || pending.mode !== initial.mode ||
    pending.from !== initial.from || pending.to !== initial.to)
  const problem = !dirty ? '' : (!dateValid(pending.from) || !dateValid(pending.to)) ? '请填写有效日期。' :
    pending.from && pending.to && pending.from > pending.to ? '起始日期不能晚于结束日期。' : ''
  function update(patch: Partial<Criteria>) { setDraft({ ...pending, ...patch }) }
  function controls(busy: boolean) {
    if (!enabled) return null
    return <>
      <div className={styles.conditionActions}>
        <button type="button" className={styles.secondaryBtn} aria-expanded={open} aria-controls={area}
          onClick={() => setOpen(value => !value)}>更多查找条件</button>
        {dirty && <button type="button" className={styles.ghostBtn} onClick={() => setDraft(undefined)}>撤回条件修改</button>}
      </div>
      <section id={area} hidden={!open} aria-label="更多查找条件">
        <div className={styles.conditions}>
          <label>匹配方式
            <select value={pending.mode} disabled={busy} onChange={e => update({ mode: e.currentTarget.value as FindMode })}>
              <option value="smart">智能识别</option><option value="literal">按原话检索</option>
            </select>
          </label>
          <label>查找类型
            <select value={pending.kind} disabled={busy} onChange={e => update({ kind: e.currentTarget.value as Criteria['kind'] })}>
              <option value="">全部类型</option>
              {initial.kind === 'multiple' && <option value="multiple">保留已选的多种类型</option>}
              {kinds.map(kind => <option key={kind} value={kind}>{formatFindItemKind(kind)}</option>)}
            </select>
          </label>
          <label>起始日期
            <input type="date" value={pending.from} disabled={busy} onChange={e => update({ from: e.currentTarget.value })} />
          </label>
          <label>结束日期
            <input type="date" value={pending.to} disabled={busy} onChange={e => update({ to: e.currentTarget.value })} />
          </label>
        </div>
      </section>
      {problem ? <p role="alert" className={styles.fieldError}>{problem}</p> :
        dirty && <p className={styles.fieldHint}>条件已修改。点击「查找」应用后，可继续筛选或保存智能视图。</p>}
    </>
  }
  return { controls, dirty, problem, mode: dirty ? pending.mode : mode, filters: dirty ? apply(pending, filters) : filters }
}
