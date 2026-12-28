import { Ajv } from 'ajv'
import { expect, test } from 'vitest'
import {
  exampleWorkflowRestoreEvidence, isRestoreEvidence, restoreEvidence,
} from '../../../contracts/restore-snapshot.ts'
import type { WorkflowDetail } from '../../../contracts/workflows.ts'
import { workflowEvidence } from './workflow-evidence.ts'

function history(offset: number) {
  const id = (n: number) => '00000000-0000-4000-8000-' + String(n + offset).padStart(12, '0')
  const pin = (n: number, version = 1) => ({ recordId: id(n), version })
  const first: WorkflowDetail = {
    workflowId: id(7), code: 'WF-01', version: 1, title: '合成复查', question: '读数是否稳定？',
    gaps: ['缺温度'], todos: ['核对原图'],
    steps: [
      { id: id(8), order: 1, action: '查看记录', state: 'done', recordRefs: [pin(1)] },
      { id: id(9), order: 2, action: '复测', state: 'running', parameters: '−1.4 V', recordRefs: [pin(1), pin(5)] },
    ],
  }
  const second: WorkflowDetail = {
    ...first, version: 2, gaps: [], todos: ['复核'],
    steps: [
      { ...first.steps[1]!, order: 1, state: 'done', output: '已结束', recordRefs: [pin(5, 2)] },
      { ...first.steps[0]!, order: 2 },
      { id: id(10), order: 3, action: '补充说明', state: 'planned', next: '核对记录', recordRefs: [] },
    ],
  }
  return { id, first, second }
}

test('both sides reproduce the fixed workflow digests and ordered edges after renumbering', () => {
  const pair = exampleWorkflowRestoreEvidence()
  expect(isRestoreEvidence(pair)).toBe(true)
  expect(new Ajv().compile(restoreEvidence)(pair)).toBe(true)
  for (const side of ['before', 'after'] as const) {
    const { objects, links, counts, files, external } = pair[side]
    expect(counts).toEqual({
      objects: objects.length, versions: objects.flatMap(obj => obj.versions).length,
      links: links.length, files: files.length, external: external.length,
    })
    expect(pair.mapping.map(m => [m.ref, m[side]]).sort()).toEqual(
      [...objects, ...files].map(item => [item.ref, item.alias]).sort(),
    )
    const { id, first, second } = history(side === 'before' ? 0 : 100)
    const target = (n: number) => objects.find(o => o.ref === 'ref-' + n)!
    const { ref, alias, current } = target(7)
    const records = new Map([[id(1), target(1)], [id(5), target(5)]])
    const result = workflowEvidence({ workflowId: id(7), ref, alias, current }, [second, first], records)
    expect(result.object).toEqual(target(7))
    expect(result.links).toEqual(links.filter(link => link.relation === 'step'))
    const runUses = links.filter(link => link.relation === 'execution')
    expect(runUses.map(link => link.from.version)).toEqual([1, 2])
    expect(runUses.map(link => link.to.alias)).toEqual([target(6).alias, target(6).alias])
    expect(external[0]!.needsReview).toBe(side === 'after')
  }
})

test('a changed repeated pin is still representable without altering the original evidence', () => {
  const pair = exampleWorkflowRestoreEvidence()
  const pins = pair.after.links.filter(edge => edge.relation === 'step')
  expect(pins[0]!.to).toEqual(pins[1]!.to)
  pins[1]!.to.alias = pins[2]!.to.alias
  expect(pins[0]!.to).not.toEqual(pins[1]!.to)
  expect(isRestoreEvidence(pair)).toBe(true)
  expect(pair.before).toEqual(exampleWorkflowRestoreEvidence().before)
})
