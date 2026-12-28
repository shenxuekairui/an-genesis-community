import { useState, type RefObject } from 'react'
import type { AttachmentRef, HandoffPreview } from '../../../contracts/handoff-export.ts'
import { handoffDocuments } from '../../../contracts/handoff-input.ts'
import { HandoffFieldDetails, HandoffSharingNotice } from './HandoffScope.tsx'
import styles from './handoff-review.module.css'

type Props = {
  headingRef?: RefObject<HTMLHeadingElement | null>
  review: HandoffPreview
  disabled: boolean
  reselect: (next: AttachmentRef[]) => void
  confirm: (allowMissing: boolean) => void
  cancel: () => void
}
const slotKey = ({ selectionCode, version, slot }: AttachmentRef) => [selectionCode, version, slot].join('/')
const textFiles = ['README.md', 'run.md', 'template.md', 'sources.md', 'runs.csv'] as const

function DocumentPreview({ name, title, content }: { name: string, title: string, content: string }) {
  const [open, setOpen] = useState(false)
  return <details onToggle={event => setOpen(event.currentTarget.open)}>
    <summary><bdi>{name}</bdi> · {title}</summary>
    {open && <pre tabIndex={0} role="group" aria-label={name + ' 原文'}>{content}</pre>}
  </details>
}

// A new sealed preview invalidates even a pending change that happens to use
// the same display codes. Never carry missing-file consent into another one.
export function HandoffReview(props: Props) {
  const { snapshotId, preview } = props.review
  return <Review key={snapshotId + '/' + preview.token} {...props} />
}

function Review({ review, disabled, reselect, confirm, cancel, headingRef }: Props) {
  const { counts, methodVersion, preview, missing } = review
  const { workflow, stepOrders, items, totals } = preview
  const [draft, setDraft] = useState<Set<string> | null>(null)
  const [allowMissing, setAllowMissing] = useState(false)
  const documents = draft ? undefined : review.documents
  const originals = items.flatMap(item => item.status === 'included' || item.status === 'unselected' ? [item] : [])
  const selected = draft ?? new Set(originals.filter(item => item.status === 'included').map(slotKey))
  const materials = {
    'README.md': '交接说明', 'run.md': '本次经过', 'sources.md': '来源与原件',
    'template.md': methodVersion === null ? '未提供方法模板的说明' : '空白方法模板 · 第 ' + methodVersion + ' 版',
    'runs.csv': '逐次运行与读数', 'workflow.json': '工作流与关联', 'manifest.json': '文件清单与校验值',
  }
  const summary = {
    步骤: counts.steps, 记录: counts.records, 讨论: counts.discussions, 独立运行: counts.distinctRuns,
    事件: counts.events, 来源: counts.sources, 测量: counts.measurements, 分析版本: counts.analysisVersions,
  }

  function toggle(key: string) {
    const next = new Set(selected)
    if (next.has(key)) next.delete(key)
    else next.add(key)
    setAllowMissing(false)
    setDraft(next)
  }

  function refresh() {
    setAllowMissing(false)
    reselect(originals.filter(item => selected.has(slotKey(item)))
      .map(({ selectionCode, version, slot }) => ({ selectionCode, version, slot })))
  }

  return <section className={styles.review} aria-label="交接包预览">
    <h3 tabIndex={-1} ref={headingRef}>交接包预览 · {workflow.code} 第 {workflow.version} 版</h3>
    <p>数据截至 <time dateTime={workflow.asOf}>{workflow.asOf}</time>，保留原版第 {stepOrders.join('、')} 步。</p>
    <dl className={styles.summary}>
      {Object.entries(summary).map(([title, value]) => <div key={title}><dt>{title}</dt><dd>{value}</dd></div>)}
    </dl>
    <HandoffSharingNotice />
    {!!review.fields?.length && <section aria-label="包内字段与量值">
      <h4>包内字段 {review.fields.length} 项 · 附带量值 {review.fields.filter(field => field.quantity).length} 项</h4>
      <p>以下为裁剪后的包内编号。请核对每个字段的来源、判断和量值。</p>
      <ul className={styles.items}>
        {review.fields.map((field, index) => <li key={index}>
          <span><strong>{field.record} · 第 {field.version} 版</strong>
            <HandoffFieldDetails field={field} />
            {field.quantity ? <bdi>量值 {field.quantity.raw} {field.unit}
              {field.quantity.reference && ' · 参比 ' + field.quantity.reference}</bdi> : <small>此字段未附带量值</small>}
          </span>
        </li>)}
      </ul>
    </section>}
    {documents ? <section className={styles.documents} aria-label="预览包内原文">
      <h4>预览包内原文</h4>
      <p>展开文件，核对所选范围内的实际文字。若有不宜分享的内容，请返回修改范围。</p>
      {textFiles.map(name => <DocumentPreview key={name} name={name} title={materials[name]} content={documents[name]} />)}
    </section> : !draft && <p>本次预览未提供包内原文，请在原记录和来源中核对分享内容。</p>}
    <h4>{documents ? '其他包内材料' : '包内材料'}</h4>
    <ul className={styles.materials}>
      {handoffDocuments.filter(name => !documents || !(name in documents))
        .map(name => <li key={name}><bdi>{name}</bdi> · {materials[name]}</li>)}
      {totals.included > 0 && <li><bdi>files/</bdi> · {draft ? '上次预览' : '本次'}选中的完整原件</li>}
    </ul>
    <p>{draft && '上次预览的'}内容共 {review.bytes} 字节，不含清单和 ZIP 封装。</p>

    <h4>原件与外部引用</h4>
    <p>{draft && '上次预览'}已选 {totals.included} 件（{totals.includedBytes} 字节），
      未选 {totals.unselected} 件（{totals.unselectedBytes} 字节），
      缺失 {missing} 件（{totals.missingBytes} 字节），外部引用 {review.external} 处。</p>
    {originals.length > 0 && <p>默认不附带原件。勾选后将分享完整文件，请检查内容和元数据中的私人信息。</p>}
    {items.length > 0 && <ul className={styles.items}>
      {items.map(item => {
        const location = '原版 ' + item.selectionCode + ' · 第 ' + item.version + ' 版 · 包内 ' + item.code
        if (item.status === 'external') return <li key={location}>
          <span>{location}<small>仅位置引用，未附外部文件</small></span>
        </li>
        const key = slotKey(item)
        if (item.status === 'missing') return <li key={key}>
          <span>{item.name} · {location}<small>原件缺失，无法附带 · {item.bytes} 字节</small></span>
        </li>
        const checked = selected.has(key)
        const changed = checked !== (item.status === 'included')
        const name = '附带 ' + item.name + ' · ' + location
        const status = (checked ? '已选' : '未选择') + (changed ? '，待重新预览' : '') + ' · ' + item.bytes + ' 字节'
        return <li key={key}>
          <label>
            <input type="checkbox" aria-label={name} aria-description={status} disabled={disabled}
              checked={checked} onChange={() => toggle(key)} />
            <span>{name}<small>{status}</small></span>
          </label>
        </li>
      })}
    </ul>}

    {review.privateWarnings.length > 0 && <aside className={styles.warnings} aria-label="隐私与缺件提醒">
      <h4>交接前请核对</h4>
      <ul>{review.privateWarnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul>
    </aside>}
    {draft ? <p role="status">已改选原件，当前选中 {selected.size} 件。请重新预览后再确认。</p>
      : missing > 0 && <label>
        <input type="checkbox" disabled={disabled} checked={allowMissing}
          onChange={event => setAllowMissing(event.target.checked)} />
        <span>我确认在缺少 {missing} 件原件的情况下生成交接包</span>
      </label>}
    <div className={styles.actions}>
      <button type="button" disabled={disabled} onClick={() => cancel()}>返回修改范围</button>
      {draft ? <button type="button" className={styles.primary} disabled={disabled} onClick={refresh}>重新预览</button>
        : <>
          {missing > 0 && <button type="button" disabled={disabled} onClick={refresh}>补取后重新预览</button>}
          <button type="button" className={styles.primary} disabled={disabled || (missing > 0 && !allowMissing)}
            onClick={() => confirm(missing > 0 && allowMissing)}>确认生成交接包</button>
        </>}
    </div>
  </section>
}
