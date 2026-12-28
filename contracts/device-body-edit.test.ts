import { randomUUID } from 'node:crypto'
import { Check } from '@sinclair/typebox/value'
import { expect, test } from 'vitest'
import { bodyEditRequest, bodyEditStatus, bodyEditReceipt } from './device-body-edit.ts'

const base = { body: '手机修改合成记录', baseVersion: 2, baseRevisionId: randomUUID() }
const target = { operationId: randomUUID(), recordId: randomUUID() }

test('only the confirmed operation and exact revision select the body edit', () => {
  const request = { generation: randomUUID(), operationId: target.operationId, ...base }
  expect(Check(bodyEditRequest, request)).toBe(true)
  for (const extra of [{ baseVersion: 0 }, { baseVersion: 2147483647 }, { baseRevisionId: null },
    { key: randomUUID() }, { recordId: target.recordId }, { sourceRefs: [] }, { url: 'ignored' }]) {
    expect(Check(bodyEditRequest, { ...request, ...extra })).toBe(false)
  }
})

test('local evidence and the server receipt have separate shapes', () => {
  expect(Check(bodyEditStatus, { ...target, change: null })).toBe(true)
  for (const state of ['pending', 'conflict', 'confirmed', 'rejected']) {
    const value = { ...target, change: { ...base, state } }
    expect(Check(bodyEditStatus, value)).toBe(true)
    expect(Check(bodyEditReceipt, value)).toBe(false)
  }
  expect(Check(bodyEditStatus, { ...target, change: { ...base, state: 'sent' } })).toBe(false)
  const receipt = { ...target, version: 3, revisionId: randomUUID() }
  expect(Check(bodyEditReceipt, receipt)).toBe(true)
  expect(Check(bodyEditReceipt, { ...receipt, body: base.body })).toBe(false)
})
