import { Ajv } from 'ajv'
import { expect, test } from 'vitest'
import {
  createWorkflow, editWorkflow, workflowDetail, workflowReceipt,
  isCreateWorkflow, isEditWorkflow, isWorkflowDetail, type CreateWorkflow,
} from './workflows.ts'

const ajv = new Ajv()
const create = ajv.compile(createWorkflow)
const edit = ajv.compile(editWorkflow)
const detail = ajv.compile(workflowDetail)
const receipt = ajv.compile(workflowReceipt)
const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const pin = { recordId: id(1), version: 2 }
const first = { id: id(2), order: 1, action: '读数 🧪', state: 'done' as const, recordRefs: [pin] }
const second = {
  ...first, id: id(3), order: 2, action: '对比两版', state: 'planned' as const,
  recordRefs: [pin, { ...pin, version: 1 }], next: '核实差异',
}
const draft = { question: '读数是否稳定？', steps: [first, second] } satisfies CreateWorkflow
const ack = { workflowId: id(4), version: 3 }
const saved = { ...ack, ...draft, title: '复测', code: 'WF-01', gaps: ['缺原图'], todos: ['补图'] }

test('a question alone needs no method and steps may share a pin or compare different versions', () => {
  for (const value of [draft, { ...draft, steps: [] }]) {
    expect(create(value)).toBe(true)
    expect(isCreateWorkflow(value)).toBe(true)
  }
  expect(isCreateWorkflow({ ...draft, steps: [{ ...second, order: 1 }, { ...first, order: 2 }] })).toBe(true)
})

test('the same step identity cannot appear twice and display order must follow the array', () => {
  for (const steps of [[second, first], [first, { ...second, order: 3 }], [first, { ...second, id: first.id }]]) {
    expect(isCreateWorkflow({ ...draft, steps })).toBe(false)
    expect(isEditWorkflow({ baseVersion: 3, changes: { ...draft, steps } })).toBe(false)
    expect(isWorkflowDetail({ ...saved, steps })).toBe(false)
  }
})

test('reject blank fields, duplicate or unpinned references and injected server fields', () => {
  for (const value of [
    { ...draft, question: ' \t' }, { ...draft, gaps: [' '] }, { ...draft, todos: [''] },
    { ...draft, spaceId: id(8) }, { ...draft, distinctRunCount: 2 },
    ...[{ action: '' }, { runId: id(9) }, { state: 'unknown' }, { recordRefs: [pin, { ...pin }] },
      { recordRefs: [{ recordId: id(1) }] }, { recordRefs: [{ ...pin, version: 0 }] },
      { recordRefs: [{ ...pin, body: '伪造正文' }] }].map(change => ({ ...draft, steps: [{ ...first, ...change }] })),
  ]) {
    expect(create(value)).toBe(false)
    expect(isCreateWorkflow(value)).toBe(false)
  }
})

test('reject NUL and unpaired surrogates before storage, including in optional text', () => {
  for (const text of ['值\u0000', '值\ud800', '\udfff值']) {
    expect(isCreateWorkflow({ ...draft, question: text })).toBe(false)
    expect(isEditWorkflow({ baseVersion: 1, changes: { ...draft, steps: [{ ...first, reason: text }] } })).toBe(false)
    expect(isWorkflowDetail({ ...saved, todos: [text] })).toBe(false)
  }
})

test('edits require an explicit positive baseline and full replacement content', () => {
  const patch = { baseVersion: 3, changes: draft }
  expect(edit(patch)).toBe(true)
  expect(isEditWorkflow(patch)).toBe(true)
  for (const value of [{ changes: draft }, { ...patch, changes: { title: '改名' } }, { ...patch, version: 4 },
    ...[0, -1, 1.5, 2147483648, '3'].map(baseVersion => ({ ...patch, baseVersion }))]) {
    expect(edit(value)).toBe(false)
    expect(isEditWorkflow(value)).toBe(false)
  }
})

test('a receipt is minimal and reads carry a complete display title, code, gaps and todos', () => {
  expect(receipt(ack)).toBe(true)
  expect(receipt(saved)).toBe(false)
  expect(detail(saved)).toBe(true)
  expect(isWorkflowDetail(saved)).toBe(true)
  for (const field of ['title', 'code', 'gaps', 'todos', 'workflowId', 'version']) {
    const partial = Object.fromEntries(Object.entries(saved).filter(([key]) => key !== field))
    expect(detail(partial)).toBe(false)
    expect(isWorkflowDetail(partial)).toBe(false)
  }
})
