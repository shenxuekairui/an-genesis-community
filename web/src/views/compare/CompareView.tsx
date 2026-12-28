import { useMemo, useRef, type ReactNode } from 'react'
import { describeResult, insufficient, type ReportGroup } from '../../../../modules/render/report/presentation.ts'
import { comparisonPage, filters, type ComparisonState, type ReportFilter } from './comparison.ts'
import styles from './compare.module.css'

type Props = Readonly<{
  groups: readonly ReportGroup[]
  state: ComparisonState
  onChange: (state: ComparisonState) => void
  references: (codes: readonly string[]) => ReactNode
}>

export function CompareView({ groups, state, onChange, references }: Props) {
  const { filter, showCommon, page: selected } = state
  const { sections, page, pages, hasCommon, firstCommonPage } = useMemo(
    () => comparisonPage(groups, { filter, showCommon, page: selected }), [groups, filter, showCommon, selected])
  const heading = useRef<HTMLHeadingElement>(null)
  function turn(next: number) {
    onChange({ filter, showCommon, page: next })
    heading.current?.focus()
  }
  return <section className={styles.compare} aria-label="条件与结果比较">
    <h3 tabIndex={-1} ref={heading}>条件与结果比较</h3>
    {!groups.length ? <p>{insufficient}</p> : <>
      <div className={styles.tools}>
        <label>按状态筛选
          <select value={filter} onChange={event =>
            onChange({ filter: event.currentTarget.value as ReportFilter, showCommon, page: 1 })}>
            {Object.entries(filters).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
          </select>
        </label>
        {hasCommon && filter === 'all' && <button type="button" aria-expanded={showCommon}
          onClick={() => onChange({ filter, page: showCommon ? 1 : firstCommonPage, showCommon: !showCommon })}>
          {showCommon ? '收起共同条件' : '展开共同条件'}
        </button>}
      </div>
      <p role="status" className={styles.hint}>
        {!sections.length ? filter === 'all' ? '只有共同条件，展开后可逐条核对。' : '此状态下没有记录。'
          : filter !== 'all' ? '已在全部条件和结果中筛选。' : '优先显示差异、缺项和排除原因。'}
        {pages > 1 && ' 第 ' + page + ' 页，共 ' + pages + ' 页。'}
      </p>
      {sections.map(({ group, index, common, rows }) => <table key={index}>
        <caption>
          {common && <small>共同条件</small>}
          <strong>{group.metric}</strong>
          <span>{group.context}{group.unit && ' · 单位 ' + group.unit}</span>
        </caption>
        <thead><tr><th scope="col">对象</th><th scope="col">记录值或状态</th><th scope="col">依据</th></tr></thead>
        <tbody>{rows.map(({ subject, result, refs }, i) => {
          const { main, detail, original } = describeResult(result, group.unit)
          return <tr key={i}>
            <th scope="row">{subject}</th>
            <td><strong className={result.state === 'quantified' ? styles.confirmed : styles.unresolved}>{main}</strong>
              {detail && <span>{detail}</span>}
              {original && <span>原始表达　{original}</span>}
            </td>
            <td>{references(refs)}</td>
          </tr>
        })}</tbody>
      </table>)}
      {pages > 1 && <nav className={styles.tools} aria-label="比较分页">
        <button type="button" disabled={page === 1} onClick={() => turn(page - 1)}>上一页</button>
        <span>第 {page} / {pages} 页</span>
        <button type="button" disabled={page === pages} onClick={() => turn(page + 1)}>下一页</button>
      </nav>}
    </>}
  </section>
}
