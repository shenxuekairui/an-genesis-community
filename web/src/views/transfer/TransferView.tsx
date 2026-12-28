import { useId } from 'react'
import { isHandoffInput } from '../../../../contracts/handoff-input.ts'
import {
  attachments, discussionCodes, requestFor, slotKey, startTransfer,
  type TransferScope, type TransferSelection, type TransferViewProps,
} from './selection.ts'
import { Review } from './Review.tsx'
import styles from './transfer.module.css'

const scopes = [
  ['process', '本次经过', '实际步骤、修改依据与缺项'],
  ['method', '仅方法模板', '空白方法和必要定义'],
  ['handoff', '完整交接包', '经过、数据表、来源与自选原件'],
] as const

function HandoffOptions({ input, selection, onChange }: Pick<TransferViewProps, 'input' | 'onChange'> & {
  selection: TransferSelection
}) {
  const discussions = discussionCodes(input)
  const files = attachments(input)
  const chosen = new Set(selection.files.map(slotKey))
  const external = input.sources.filter(source => source.kind === 'external')
  return <>
    <fieldset className={styles.section}>
      <legend>方法与讨论</legend>
      {input.method ? <label className={styles.choice}>
        <input type="checkbox" checked={selection.includeMethod}
          onChange={event => onChange({ ...selection, includeMethod: event.target.checked })} />
        <span>附上方法模板「{input.method.title}」第 {input.method.version} 版</span>
      </label> : <p>未提供方法模板，包内会说明。</p>}
      {discussions.length > 0 && <>
        <p>讨论默认排除。请确认内容可以交给接收人后再勾选。</p>
        {discussions.map(code => <label className={styles.choice} key={code}>
          <input type="checkbox" checked={!selection.excludeRefs.includes(code)}
            onChange={event => onChange({ ...selection, excludeRefs: event.target.checked
              ? selection.excludeRefs.filter(ref => ref !== code) : [...selection.excludeRefs, code] })} />
          <span>包含讨论 {code}</span>
        </label>)}
      </>}
    </fieldset>
    <fieldset className={styles.section}>
      <legend>托管原件 · 已选 {selection.files.length} / {files.length}</legend>
      {files.length === 0 ? <p>没有托管原件。</p> :
        <p>按来源、版本和原顺序区分同名文件。整份原件可能含有私人信息。</p>}
      {files.map(file => {
        const key = slotKey(file.ref)
        const checked = chosen.has(key)
        return <label key={key} className={styles.choice}>
          <input type="checkbox" checked={checked} onChange={event => onChange({
            ...selection, files: event.target.checked ? [...selection.files, file.ref]
              : selection.files.filter(item => slotKey(item) !== key),
          })} />
          <span><bdi>{file.name}</bdi>
            <small>{file.ref.code} · 第 {file.ref.version} 版 · 第 {file.ref.slot} 份
              {file.bytes !== undefined && ' · ' + file.bytes + ' 字节'}</small>
            {file.status === 'missing' && <strong className={styles.warning}>缺失，预览时可重查。 </strong>}
            {checked ? '已选，待核验' : '未选择'}
          </span>
        </label>
      })}
      {external.length > 0 && <p>外部位置仅保留引用，不含原始数据。
        {external.map(source => <small key={source.code + '/' + source.version}>
          {source.code} · 第 {source.version} 版
        </small>)}
      </p>}
    </fieldset>
  </>
}

export function TransferView(props: TransferViewProps) {
  const name = useId()
  const { contextKey, input, onChange, selection, disabled = false } = props
  if (!contextKey.trim() || !isHandoffInput(input)) {
    return <p role="alert">无法核对交接版本或来源，请重新加载。</p>
  }
  const initial = startTransfer(contextKey, input)
  const stale = selection !== null && selection.binding !== initial.binding
  const current = stale || !selection ? initial : selection
  const request = requestFor(input, current)
  const { process: flow, method } = input
  function changeScope(scope: TransferScope) {
    onChange(startTransfer(contextKey, input, scope))
  }
  return <section aria-label="工作流导出" className={styles.root}>
    <fieldset className={styles.options} disabled={disabled}>
      <legend>导出范围</legend>
      <div className={styles.scopes}>
        {scopes.map(([scope, title, subtitle]) => <label key={scope} className={styles.choice}>
          <input type="radio" name={name} aria-label={title} checked={current.scope === scope}
            disabled={scope === 'method' && !method} onChange={() => changeScope(scope)} />
          <span><strong>{title}</strong><small>{scope === 'method' && !method ? '此版本没有方法模板' : subtitle}</small></span>
        </label>)}
      </div>
      {current.scope === 'method' ? method && <div className={styles.section}>
        <strong>{method.title} · 第 {method.version} 版</strong>
        <p>{method.steps.length} 步，未执行。仅含说明、方法与必要定义、清单。不含历史记录、实测值、讨论和原件。</p>
      </div> : <div className={styles.section}>
        <strong>{flow.title} · {flow.code} · 第 {flow.version} 版</strong>
        <small>数据截止 <time dateTime={flow.asOf}>{flow.asOf}</time></small>
        {current.scope === 'process' && <p>导出 Markdown，不附原件。正文、依据和讨论中可能含私人信息。</p>}
      </div>}
      {current.scope === 'handoff' && <HandoffOptions input={input} selection={current} onChange={onChange} />}
    </fieldset>
    {stale && <p role="status">账号或版本已变更，请重新选择导出范围。</p>}
    {request && !stale ? <Review key={JSON.stringify([initial.binding, request, disabled])}
      {...props} request={request} /> : <div className={styles.actions}>
      {!stale && <p role="alert">所选范围与当前版本不符。</p>}
      <button type="button" disabled={disabled} onClick={() => changeScope('process')}>重置范围</button>
    </div>}
  </section>
}
