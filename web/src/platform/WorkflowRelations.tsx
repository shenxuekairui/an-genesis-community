import { useState } from 'react'
import { detectStepDependencyCycle } from '../views/workflow/index.ts'
import type { DraftStep } from './workflow-draft.ts'
import type { DraftRelation } from './workflow-graph.ts'
import styles from './workflow-desk.module.css'

export function WorkflowRelations({ step, index, steps, update }: {
  step: DraftStep, index: number, steps: DraftStep[], update: (relation: DraftRelation) => void
}) {
  const [cycle, setCycle] = useState(false)
  const row = step.relation ?? { deps: [] }
  const name = '第 ' + (index + 1) + ' 步'
  function toggle(id: string, checked: boolean) {
    const deps = checked ? [...row.deps, id] : row.deps.filter(d => d !== id)
    const graph = steps.map(s => {
      const parents = step.id === s.id ? deps : s.relation?.deps ?? []
      return { stepId: s.id, dependsOnIds: [...new Set([...parents, ...(s.relation?.retry ? [s.relation.retry] : [])])] }
    })
    const blocked = checked && detectStepDependencyCycle(steps.map(s => s.id), graph).hasCycle
    setCycle(blocked)
    if (!blocked) update({ ...row, deps })
  }
  return <>
    {row.retry && <strong>重做自第 {steps.findIndex(s => s.id === row.retry) + 1} 步，未继承旧记录与实测值。</strong>}
    <details>
      <summary>{name}前置与角色 · {row.deps.length > 1 ? '汇合' : row.deps.length ? '有前置' : '无前置'}</summary>
      <p>并行步骤可选择相同前置项。汇合时勾选多个前置步骤。</p>
      {steps.map((s, n) => s !== step && <label className={styles.confirm} key={s.id}>
        <input type="checkbox" aria-label={name + '依赖第 ' + (n + 1) + ' 步'} checked={row.deps.includes(s.id)}
          onChange={e => toggle(s.id, e.target.checked)} />第 {n + 1} 步 · {s.action || '待填写'}
      </label>)}
      {cycle && <p role="alert">这条关系会形成循环，已保留原依赖。</p>}
      <label className={styles.confirm}><input type="checkbox" checked={row.optional ?? false}
        onChange={e => update({ ...row, optional: e.target.checked })} />可选步骤</label>
      {(['inputs', 'outputs'] as const).map(field => <label key={field}>{field === 'inputs' ? '输入角色' : '产出角色'}
        <input value={row[field] ?? ''} className={styles.input} placeholder="多个角色用顿号分隔"
          onChange={e => update({ ...row, [field]: e.target.value })} />
      </label>)}
    </details>
  </>
}
