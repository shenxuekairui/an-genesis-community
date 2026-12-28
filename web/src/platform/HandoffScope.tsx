import type { RefObject } from 'react'
import type { FieldGrant, HandoffChoices, HandoffFieldChoice, HandoffSelection } from '../../../contracts/handoff-export.ts'
import type { HandoffField } from '../../../contracts/handoff-input.ts'
import { allowsQuantity, fieldKey } from './handoff-requests.ts'
import styles from './handoff-scope.module.css'

type Props = {
  headingRef?: RefObject<HTMLHeadingElement | null>
  choices: HandoffChoices
  selection: HandoffSelection
  change: (next: HandoffSelection) => void
  disabled: boolean
}
type Ref = { code: string, version: number }
const states = { planned: '计划中', running: '进行中', done: '已完成', skipped: '已跳过', aborted: '已中止' }
const kinds = {
  note: '手记', observation: '观察', measurement: '测量', experiment: '实验', return: '回传',
  discussion: '讨论', plan: '计划', todo: '待办', reservation: '预约',
}
const sourceKinds = { text: '文字', managed: '托管文件', external: '外部引用' }
const key = (ref: Ref) => ref.code + '/' + ref.version
const label = (ref: Ref) => ref.code + ' · 第 ' + ref.version + ' 版'
const judgments = {
  dispute: '提出争议', uphold: '复核维持原值', 'undo-dispute': '已撤销争议', 'undo-uphold': '已撤销维持原值',
}
const detections = {
  unrecorded: '未记录', pending: '待确认', received: '已接收', failed: '失败',
  not_detected: '未检出', below_loq: '低于定量限', quantified: '已定量',
}

export function HandoffSharingNotice() {
  return <p className={styles.notice}>
    <strong>“分享字段”和“附带量值”只控制结构化字段。</strong>
    即使不勾选，记录正文或来源摘录仍可能含有数值，所选步骤、测量和分析结果也可能包含判断或原始量值。
  </p>
}

export function HandoffFieldDetails({ field }: { field: Omit<HandoffField, 'quantity'> }) {
  return <>
    <small>{field.role === 'actual' ? '实测' : '结果'} · {field.status === 'confirmed' ? '已确认' : '有争议'}
      {field.detection && ' · ' + detections[field.detection]}{field.unit && ' · 单位 ' + field.unit}</small>
    <small>{field.judgment ? judgments[field.judgment] : '未附复核判断'}</small>
    <small>{field.sources.length ? '来源 ' + field.sources.map(ref =>
      label(ref) + ' · 记录依据第 ' + ref.position + ' 项').join('、') : '未附字段来源'}</small>
  </>
}

// A step with no pins is valid. A step whose pins were all private is
// removed by the server. Never use the renumbered preview for a new choice.
function stepScope(choices: HandoffChoices, selection: HandoffSelection) {
  const dropped = new Set(selection.excludeRefs ?? choices.discussions)
  const selected = new Set(selection.steps ?? choices.steps.map(step => step.order))
  const omitted = new Set(choices.steps.filter(step => step.records.length &&
    step.records.every(code => dropped.has(code))).map(step => step.order))
  const kept = choices.steps.filter(step => selected.has(step.order) && !omitted.has(step.order))
  return { dropped, selected, omitted, kept }
}

export function hasHandoffStep(choices: HandoffChoices, selection: HandoffSelection) {
  return choices.workflow.version === selection.version && stepScope(choices, selection).kept.length > 0
}

function fieldOptions(choices: HandoffChoices, selection: HandoffSelection) {
  const { kept, dropped } = stepScope(choices, selection)
  const used = new Set(kept.flatMap(step => step.records).filter(code => !dropped.has(code)))
  const versions = new Map(choices.records.map(row => [row.code, row.version]))
  const excluded = new Set(selection.excludeSources?.map(key))
  return (choices.fields ?? []).filter(field => used.has(field.record) && versions.get(field.record) === field.version &&
    field.sources.every(ref => !excluded.has(key(ref))))
}

export function HandoffScope({ choices, selection, change: apply, disabled, headingRef }: Props) {
  const { workflow, steps, records, methodVersion } = choices
  if (workflow.version !== selection.version) return <p role="alert">工作流版本已变化，请重新选择交接范围。</p>
  const { dropped, selected, omitted, kept } = stepScope(choices, selection)
  const byCode = new Map(records.map(record => [record.code, record]))
  const used = new Set(kept.flatMap(step => step.records).filter(code => !dropped.has(code)))
  const excludedEvents = selection.excludeEvents ?? []
  const excludedSources = selection.excludeSources ?? []
  const hiddenEvents = new Set(excludedEvents.map(event => event.record + '/' + event.order))
  const hiddenSources = new Set(excludedSources.map(key))
  const visibleSources = new Set<string>()
  const events = records.flatMap(record => {
    const active = used.has(record.code)
    if (active) for (const ref of record.sources) visibleSources.add(key(ref))
    return record.events.flatMap(event => {
      const id = record.code + '/' + event.order
      const excluded = hiddenEvents.has(id)
      if (active && !excluded) for (const ref of event.sources) visibleSources.add(key(ref))
      return active || excluded ? [{ id, record, event, excluded, active }] : []
    })
  })
  const sources = choices.sources.filter(ref => visibleSources.has(key(ref)) || hiddenSources.has(key(ref)))
  const fields = fieldOptions(choices, selection)
  const grants = new Map(selection.fields?.map(field => [fieldKey(field), field]))

  // Keep only current pins, in the full menu's order. Re-adding a step or
  // source never restores a previous opt-in for the field or its value.
  function change(next: HandoffSelection, requested = grants) {
    const retained: FieldGrant[] = []
    if (requested.size) for (const field of fieldOptions(choices, next)) {
      const grant = requested.get(fieldKey(field))
      if (!grant) continue
      const { record, version, slot } = field
      retained.push({ record, version, slot, quantity: grant.quantity && allowsQuantity(field) })
    }
    if (retained.length) next.fields = retained
    else delete next.fields
    apply(next)
  }

  function toggleField(field: HandoffFieldChoice, quantity: boolean) {
    const requested = new Map(grants)
    const id = fieldKey(field), grant = requested.get(id)
    if (quantity) {
      if (!grant || !allowsQuantity(field)) return
      requested.set(id, { ...grant, quantity: !grant.quantity })
    } else if (grant) requested.delete(id)
    else requested.set(id, { record: field.record, version: field.version, slot: field.slot, quantity: false })
    change({ ...selection }, requested)
  }

  function toggleStep(order: number) {
    const next = steps.map(step => step.order).filter(n => n === order ? !selected.has(n) : selected.has(n))
    if (next.length) change({ ...selection, steps: next })
  }

  function toggleDiscussion(code: string) {
    // Omission excludes every discussion. Only an explicit opt-in can send [].
    const excludeRefs = choices.discussions.filter(item => item === code ? !dropped.has(item) : dropped.has(item))
    change({ ...selection, excludeRefs })
  }

  function toggleMethod(version: number) {
    const next = { ...selection }
    if (next.methodVersion === version) delete next.methodVersion
    else next.methodVersion = version
    change(next)
  }

  return <section className={styles.scope} aria-label="交接范围">
    <h3 tabIndex={-1} ref={headingRef}>交接范围 · <span>{workflow.code} · 第 {workflow.version} 版</span></h3>
    <p>截止 <time dateTime={workflow.asOf}>{workflow.asOf}</time>。下列编号来自完整版本，裁剪后包内会重新编号。</p>
    <HandoffSharingNotice />
    <fieldset disabled={disabled}>
      <legend>保留步骤</legend>
      <p>至少保留一步。记录随所选步骤保留，移除所有引用它的步骤后才会排除该记录。</p>
      <div className={styles.grid}>
        {steps.map(step => {
          const last = selected.has(step.order) && (selected.size === 1 ||
            (kept.length === 1 && !omitted.has(step.order)))
          return <label key={step.order}>
            <input type="checkbox" checked={selected.has(step.order)} disabled={disabled || last}
              onChange={() => toggleStep(step.order)} />
            <span>第 {step.order} 步 · {states[step.state]}
              {step.records.map(code => {
                const record = byCode.get(code)!
                return <small key={code}>{kinds[record.kind]} {label(record)}
                  {dropped.has(code) ? ' · 已排除' : record.sources.length > 0 &&
                    ' · 来源 ' + [...new Set(record.sources.map(label))].join('、')}</small>
              })}
              {omitted.has(step.order) && <small>仅含未选讨论，此步不入包</small>}
            </span>
          </label>
        })}
      </div>
    </fieldset>
    {choices.discussions.length > 0 && <fieldset disabled={disabled}>
      <legend>讨论</legend>
      <p>默认不含讨论。勾选后，所选步骤中引用的讨论会随包分享。同一讨论的多个版本须一起核对。</p>
      <div className={styles.grid}>
        {choices.discussions.map(code => <label key={code}>
          <input type="checkbox" disabled={disabled} checked={!dropped.has(code)} onChange={() => toggleDiscussion(code)} />
          <span>包含讨论 {label(byCode.get(code)!)}</span>
        </label>)}
      </div>
    </fieldset>}
    {kept.length === 0 && <p role="alert">没有可交接的步骤。请选取其他步骤，或核对后勾选对应讨论。</p>}
    {events.length > 0 && <fieldset disabled={disabled}>
      <legend>排除事件</legend>
      <p>同一事件也会从其他记录版本中排除。仅由该事件引用的来源会一并移除。</p>
      <div className={styles.grid}>
        {events.map(({ id, record, event, excluded, active }) => <label key={id}>
          <input type="checkbox" disabled={disabled} checked={excluded} onChange={() => change({ ...selection,
            excludeEvents: excluded ? excludedEvents.filter(e => e.record !== record.code || e.order !== event.order)
              : [...excludedEvents, { record: record.code, order: event.order }],
          })} />
          <span>排除 {record.code} 的事件 {event.order} · {kinds[event.kind]}
            <small>记录第 {record.version} 版{!active && ' · 记录已移出范围'}</small>
            {event.sources.length > 0 && <small>来源 {event.sources.map(label).join('、')}</small>}
          </span>
        </label>)}
      </div>
    </fieldset>}
    {sources.length > 0 && <fieldset disabled={disabled}>
      <legend>排除来源</legend>
      <p>将从所有引用处排除此版来源，关联的测量和分析也可能移除。是否附带原件另行选择。</p>
      <div className={styles.grid}>
        {sources.map(ref => <label key={key(ref)}>
          <input type="checkbox" disabled={disabled} checked={hiddenSources.has(key(ref))} onChange={() => change({ ...selection,
            excludeSources: hiddenSources.has(key(ref)) ? excludedSources.filter(item => key(item) !== key(ref))
              : [...excludedSources, { code: ref.code, version: ref.version }],
          })} />
          <span>排除来源 {label(ref)}
            <small>{sourceKinds[ref.kind]}{ref.kind === 'managed' && ' · ' + ref.files + ' 件'}
              {!visibleSources.has(key(ref)) && ' · 已无引用'}</small>
          </span>
        </label>)}
      </div>
    </fieldset>}
    {!!choices.fields?.length && <fieldset disabled={disabled}>
      <legend>字段与量值</legend>
      <p>默认不分享字段。勾选字段后可单独选择量值。排除记录或对应来源会取消关联选择。</p>
      {!fields.length && <p>当前范围没有可分享的字段。</p>}
      <div className={styles.grid}>
        {fields.map(field => {
          const id = fieldKey(field), grant = grants.get(id)
          const name = field.record + ' · 第 ' + field.version + ' 版 · 槽位 ' + field.slot
          return <div key={id} className={styles.field}>
            <label>
              <input type="checkbox" disabled={disabled} checked={!!grant} aria-label={'分享字段 ' + name}
                onChange={() => toggleField(field, false)} />
              <span>分享字段 {name}<HandoffFieldDetails field={field} />
                {!allowsQuantity(field) && <small>此字段不可附带量值</small>}
              </span>
            </label>
            {allowsQuantity(field) && <label>
              <input type="checkbox" disabled={disabled || !grant} checked={!!grant?.quantity}
                aria-label={'附带量值 ' + name} onChange={() => toggleField(field, true)} />
              <span>附带量值<small>分享原始数值和可公开的参比，请在预览中核对。</small></span>
            </label>}
          </div>
        })}
      </div>
    </fieldset>}
    {methodVersion !== null && <label>
      <input type="checkbox" disabled={disabled} checked={selection.methodVersion === methodVersion}
        onChange={() => toggleMethod(methodVersion)} />
      <span>附带空白方法模板 · 第 {methodVersion} 版<small>包含完整方法，不随步骤裁剪。</small></span>
    </label>}
  </section>
}
