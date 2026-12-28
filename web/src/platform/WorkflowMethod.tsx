import { useRef, useState } from 'react'
import { renderTemplate, type TemplateSnapshot } from '../../../modules/render/template/index.ts'
import { exportableMethod } from '../../../contracts/workflow-method.ts'
import type { TemplatePage } from '../../../contracts/template-catalog.ts'
import { MethodView } from '../views/method/index.ts'
import type { WorkflowPage, workflowClient } from './workflow-client.ts'
import { extractionSource, selectedExperiments, type MethodOptions } from './workflow-method.ts'
import styles from './workflow-desk.module.css'

type Props = {
  page: WorkflowPage, port: ReturnType<typeof workflowClient> | undefined, canEdit: boolean
  extracting: boolean, onExtract: (open: boolean) => void, onBusy: (label: string) => void
  remember: (page: WorkflowPage, open: boolean) => void
}

export function WorkflowMethod({ page, port, extracting, onExtract, onBusy, canEdit, remember }: Props) {
  const { method, steps } = page.detail
  const template = method?.kind === 'template' ? method.snapshot : undefined
  const [options, setOptions] = useState<MethodOptions[]>([])
  const [catalog, setCatalog] = useState<TemplatePage['items']>()
  const [pending, setPending] = useState(false)
  const [message, setMessage] = useState('')
  const [groups, setGroups] = useState('1')
  const running = useRef(false)
  const keys = useRef(new Map<string, string>())
  const saved = useRef(new Map<string, WorkflowPage>())
  function key(fingerprint: string) {
    if (!keys.current.has(fingerprint)) keys.current.set(fingerprint, crypto.randomUUID())
    return keys.current.get(fingerprint)!
  }
  async function perform(label: string, work: (service: NonNullable<Props['port']>) => Promise<void>) {
    if (!port || running.current) throw new Error('BUSY')
    running.current = true
    setPending(true)
    setMessage('')
    onBusy(label)
    try { await work(port) }
    catch (cause) {
      setMessage('操作未完成。请检查连接、方法版本和手写内容，保留当前输入重试。')
      throw cause
    } finally {
      running.current = false
      setPending(false)
      onBusy('')
    }
  }
  function action(label: string, work: (service: NonNullable<Props['port']>) => Promise<void>) {
    void perform(label, work).catch(() => {})
  }
  function update(i: number, changes: MethodOptions) {
    setOptions(rows => steps.map((_, n) => n === i ? { ...rows[n], ...changes } : rows[n] ?? {}))
  }
  async function finish(snapshot: TemplateSnapshot, offsets: readonly number[], plan?: { groups: number, operation: string }) {
    if (plan && plan.groups * snapshot.steps.length > 256) {
      const max = Math.floor(256 / snapshot.steps.length)
      setMessage('新计划最多 256 步。按当前步骤最多可建 ' + max + ' 组，请减少组数或步骤。本次未保存方法。')
      throw new Error('PLAN_TOO_LARGE')
    }
    if (!exportableMethod(snapshot)) {
      setMessage('方法含历史值、编号或路径等内容，请修改后重试。')
      throw new Error('INVALID_INPUT')
    }
    await perform('保存方法版本', async service => {
      const experiments = selectedExperiments(method, options, offsets)
      const fingerprint = JSON.stringify([snapshot, experiments])
      let result = saved.current.get(fingerprint)
      if (!result) {
        result = await service.saveMethod(page, snapshot, experiments, key('save' + fingerprint))
        saved.current.set(fingerprint, result)
        remember(result, false)
      }
      if (plan) {
        const next = await service.startPlan(result, plan.groups, key('plan' + plan.operation))
        remember(next, true)
      } else {
        await service.downloadMethod(result)
        remember(result, true)
      }
    })
  }
  if (!steps.length) return null
  const disabled = !port || pending
  const count = Number(groups)
  const groupLimit = Math.min(20, Math.floor(256 / steps.length))
  const source = extracting ? extractionSource(page, options) : undefined
  return <section className={styles.method} aria-label="方法与复用">
    {message && <p role="alert">{message}</p>}
    {method?.kind === 'plan' && <>
      <p>固定方法 {method.code} · 第 {method.snapshot.version} 版 · {method.groups} 组</p>
      {!extracting && <details><summary>查看固定的方法、参数与拟定条件</summary>
        <pre>{renderTemplate(method.snapshot)}</pre>
      </details>}
    </>}
    {!extracting && <div className={styles.controls}>
      <button type="button" className={styles.secondary} disabled={disabled || !canEdit}
        onClick={() => onExtract(true)}>{template ? '修订方法模板' : '提取方法'}</button>
      {template && <>
        <button type="button" className={styles.secondary} disabled={disabled}
          onClick={() => action('下载方法', service => service.downloadMethod(page))}>下载仅方法模板</button>
        <button type="button" className={styles.secondary} disabled={disabled}
          onClick={() => action('生成方法模板包', service => service.downloadMethod(page, 'package'))}>下载方法模板包</button>
        <small>第 {template.version} 版 · ZIP 内含说明、方法正文、必要定义和清单，不含执行记录与附件。</small>
        <label>新计划组数<input type="number" className={styles.input} min="1" max={groupLimit} value={groups}
          onChange={e => setGroups(e.target.value)} /></label>
        {Number.isInteger(count) && count >= 1 && count <= groupLimit && <small role="status">
          共 {count * template.steps.length} 步，各组独立复制依赖，组间无依赖。
        </small>}
        {count > groupLimit && <p role="alert">按当前步骤最多可建 {groupLimit} 组，请减少组数或步骤。</p>}
        <button type="button" className={styles.primary} disabled={disabled || !Number.isInteger(count) ||
          count < 1 || count > groupLimit}
          onClick={() => action('创建新计划', async service => {
            const result = await service.startPlan(page, count, key('existing/' + count))
            remember(result, true)
          })}>按此版本新建计划</button>
      </>}
    </div>}
    {template && !extracting && <pre>{renderTemplate(template)}</pre>}
    {source && <>
      <div className={styles.controls}>
        <button type="button" disabled={pending} className={styles.secondary}
          onClick={() => { setOptions([]); setMessage(''); onExtract(false) }}>取消提取</button>
        <button type="button" disabled={disabled} className={styles.secondary}
          onClick={() => action('读取实验模板', async service => {
            const library = service.templates()
            const rows: TemplatePage['items'] = []
            let cursor: string | undefined
            do {
              const result = await library.list(cursor)
              rows.push(...result.items)
              cursor = result.next ?? undefined
            } while (cursor)
            setCatalog(rows)
          })}>选择实验模板</button>
      </div>
      <p>仅复用结构。请把操作改写为通用方法，核对角色、规则和条件，清除私人信息。
        导出或生成计划时会先保存方法版本。每份计划最多 256 步。</p>
      {catalog && !catalog.length && <p>暂无可用的实验模板。</p>}
      <details>
        <summary>通用角色、判断规则、参数与实验模板</summary>
        <p>执行记录中的输入和产出角色已清空。请按需填写通用角色，多个角色用顿号分隔。</p>
        <fieldset disabled={pending}>
          {steps.map((s, i) => <div key={s.id} className={styles.step}>
            <strong>第 {i + 1} 步</strong>
            {(['inputs', 'outputs'] as const).map(field => {
              const label = field === 'inputs' ? '通用输入角色' : '通用产出角色'
              return <label key={field}>{label}
                <input className={styles.input} aria-label={'第 ' + (i + 1) + ' 步' + label}
                  value={options[i]?.[field] ?? template?.steps[i]?.[field].join('、') ?? ''}
                  onChange={e => update(i, { [field]: e.target.value })} />
              </label>
            })}
            <label>通用规则<input className={styles.input} value={options[i]?.rule ?? template?.steps[i]?.rule ?? ''}
              onChange={e => update(i, { rule: e.target.value })} /></label>
            {catalog && <label>固定实验模板<select className={styles.input} value={options[i]?.experiment?.templateId ?? ''}
              onChange={e => {
                const target = catalog.find(row => row.templateId === e.target.value)
                if (!target) {
                  setOptions(rows => rows.map((row, n) => {
                    if (n !== i) return row
                    const { experiment: _, ...rest } = row
                    return rest
                  }))
                } else action('读取实验定义', async service => {
                  update(i, { experiment: await service.templates().read(target.templateId, target.version) })
                })
              }}>
              <option value="">未另选</option>
              {catalog.map(row => <option value={row.templateId} key={row.templateId}>
                {row.title} · 第 {row.version} 版 · 尾号 {row.templateId.slice(-8)}
              </option>)}
            </select></label>}
            {!source.steps[i]!.experiment && <>
              <label>新增参数名称<input className={styles.input} value={options[i]?.field ?? ''}
                onChange={e => update(i, { field: e.target.value })} /></label>
              <label>拟定条件候选<input className={styles.input} value={options[i]?.proposed ?? ''}
                onChange={e => update(i, { proposed: e.target.value })} /></label>
            </>}
          </div>)}
        </fieldset>
      </details>
      <MethodView source={source} contextKey={page.workflowId} offline={!port} planStepLimit={256}
        onExportMethodTemplate={({ snapshot }, offsets) => finish(snapshot, offsets)}
        onCreatePlanFromMethod={({ snapshot, groupCount, clientOperationId }, offsets) =>
          finish(snapshot, offsets, { groups: groupCount, operation: clientOperationId })} />
    </>}
  </section>
}
