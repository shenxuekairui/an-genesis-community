import assert from 'node:assert/strict'
import { expect, type Page } from '@playwright/test'
import type { ReverseTraceProjection } from '../../web/src/features/trace/types.ts'
import type { SampleState } from '../../contracts/samples.ts'
import { sampleChecks } from './samples-live.ts'

const key = (row: SampleState) => 'sample/' + row.sampleId + '/' + row.version

export async function sampleTraceChecks(first: Page, peer: Page, other: Page) {
  const { merged, parent, branches } = await sampleChecks(first, peer, other)
  const path = '/api/v1/reverse-trace/sample/' + merged.sampleId + '?version=' + merged.version
  const [result] = await Promise.all([
    first.waitForResponse(r => r.request().method() === 'GET' && r.url().endsWith(path)),
    first.getByRole('button', { name: '查看样品追溯', exact: true }).click(),
  ])
  assert.equal(result.status(), 200)
  assert.equal(result.headers()['cache-control'], 'no-store')
  const graph: ReverseTraceProjection = await result.json()
  assert.equal(graph.rootKey, key(merged))
  assert.equal(graph.truncated, false)
  assert.equal(graph.paths.length, 2)
  assert.deepEqual(graph.paths.map(p => p.steps[1]!.key).sort(), branches.map(key).sort())
  for (const branch of graph.paths) {
    assert.equal(branch.steps[0]!.key, key(merged))
    assert.equal(branch.steps[2]!.key, key(parent))
    assert.equal(branch.steps[2]!.state, parent.state)
    assert.equal(branch.steps[1]!.edgeRoleFromPrev, '合批')
    assert.equal(branch.steps[2]!.edgeRoleFromPrev, '分装')
  }
  const modal = first.getByRole('dialog', { name: '样品追溯', exact: true })
  await expect(modal.getByTestId('trace-node-inspector')).toContainText(key(merged))
  for (const row of [merged, ...branches, parent]) {
    const card = modal.getByTestId('trace-sample-' + row.sampleId + '-v' + row.version)
    await expect(card).toHaveAttribute('data-on-reverse-path', 'true')
    await expect(card).toContainText(row.state)
  }
  await expect(modal.getByTestId('trace-sample-' + parent.sampleId + '-v3'))
    .toHaveAttribute('data-on-reverse-path', 'false')
  await modal.getByRole('button', { name: '关闭对话框' }).click()
  await expect(modal).toHaveCount(0)
  // The peer is on the parent's current v3. Starting a new trace from
  // the historical panel must pin v2, not silently switch back to v3.
  const history = peer.getByRole('region', { name: '历史版本', exact: true })
  const timeline = history.getByRole('region', { name: '状态时间线' })
  await timeline.getByRole('button', { name: '加载状态时间线' }).click()
  await expect(timeline.getByRole('button')).toHaveCount(2)
  await timeline.getByRole('button', { name: /^第 2 版/ }).click()
  await expect(history).toContainText(parent.eventId)
  await expect(history.getByLabel('版本号')).toHaveValue('2')
  await timeline.getByRole('button', { name: /^第 1 版/ }).click()
  await expect(history).not.toContainText(parent.eventId)
  await expect(peer.getByRole('region', { name: '当前样品' })).toContainText('第 3 版')
  await history.getByRole('button', { name: '收起历史状态' }).click()
  await history.getByLabel('版本号').fill(String(parent.version))
  await history.getByRole('button', { name: '读取历史版本' }).click()
  const oldPath = '/api/v1/reverse-trace/sample/' + parent.sampleId + '?version=' + parent.version
  const [old] = await Promise.all([
    peer.waitForResponse(r => r.request().method() === 'GET' && r.url().endsWith(oldPath)),
    history.getByRole('button', { name: '查看样品追溯', exact: true }).click(),
  ])
  assert.equal(old.status(), 200)
  assert.equal((await old.json()).rootKey, key(parent))
  const prior = peer.getByRole('dialog', { name: '样品追溯', exact: true })
  await expect(prior.getByTestId('trace-node-inspector')).toContainText(key(parent))
  await expect(prior.getByTestId('trace-node-inspector')).toContainText(parent.state)
  await prior.getByRole('button', { name: '关闭对话框' }).click()
  console.log('PASS samples: version conflict, split and merge, two reverse paths to v2, v3 excluded from historical inputs')
}
