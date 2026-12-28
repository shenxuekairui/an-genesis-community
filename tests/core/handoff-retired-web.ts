// node tests/core/handoff-retired-web.ts — exclusive synthetic PG host and mounted Web in Edge.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { expect, type Locator, type Page } from '@playwright/test'
import { Check } from '@sinclair/typebox/value'
import { handoffChoices, handoffPreview, handoffResult, type HandoffResult } from '../../contracts/handoff-export.ts'
import { id } from '../../contracts/identity.ts'
import { trashEntry } from '../../contracts/trash.ts'
import { matchesTrashPreview } from '../../contracts/trash-preview.ts'
import { withHandoffDesk } from './handoff-web-fixture.ts'

const button = (root: Page | Locator, name: string) => root.getByRole('button', { name, exact: true })
const region = (root: Page | Locator, name: string) => root.getByRole('region', { name, exact: true })
const endpoint = '/api/v1/handoffs'
const excerpt = '私密摘录'

await withHandoffDesk(async (page, data, peer, track) => {
  const { target, retired, retainedStep } = data
  const desk = region(page, '工作流')
  const panel = region(desk, '完整交接包')
  const scope = region(panel, '交接范围')
  const history = region(panel, '近 24 小时的交接包')
  const review = region(panel, '交接包预览')
  const documents = region(review, '预览包内原文')
  const discussion = scope.getByRole('checkbox', { name: /^包含讨论 R-/ })
  const confirm = button(review, '确认生成交接包')
  const oldDownload = button(history, '下载历史 ZIP 1')
  const refresh = button(history, '刷新历史')
  const reread = button(panel, '重新读取交接范围')
  const requests: string[] = []
  page.on('request', request => {
    const path = new URL(request.url()).pathname
    if (path === endpoint || path.startsWith(endpoint + '/')) requests.push(request.method() + ' ' + path)
  })
  function response(suffix: string) {
    const url = new URL(endpoint + suffix, page.url()).href
    return page.waitForResponse(reply => reply.request().method() === 'POST' && reply.url() === url)
  }

  async function read(control: Locator, items: HandoffResult[]) {
    const [choices, list] = await Promise.all([response('/choices'), response('/history'), control.click()])
    for (const reply of [choices, list]) {
      assert.equal(reply.status(), 200)
      assert.deepEqual(reply.request().postDataJSON(), target)
    }
    const menu: unknown = await choices.json()
    assert(Check(handoffChoices, menu))
    assert.deepEqual(menu.workflow, data.stamp)
    assert.equal(menu.discussions.length, 1)
    assert.deepEqual(await list.json(), { items })
    await expect(discussion).toBeVisible()
    await expect(discussion).not.toBeChecked()
    await expect(button(panel, '预览交接包')).toBeEnabled()
    await expect(history.getByRole('listitem')).toHaveCount(items.length)
  }

  async function preview(includeDiscussion: boolean) {
    const [reply] = await Promise.all([response('/preview'), button(panel, '预览交接包').click()])
    assert.equal(reply.status(), 200)
    const operation = reply.headers()['x-handoff-operation']
    assert(Check(id, operation))
    const selection = includeDiscussion ? { ...target, excludeRefs: [] } : target
    assert.deepEqual(reply.request().postDataJSON(), { selection, selected: [], includeDocuments: true })
    const view: unknown = await reply.json()
    assert(Check(handoffPreview, view))
    assert.deepEqual(view.preview.workflow, data.stamp)
    assert.equal(view.counts.discussions, Number(includeDiscussion))
    assert(view.documents)
    assert(view.documents['run.md'].includes(data.body))
    assert(view.documents['sources.md'].includes(excerpt))
    await expect(confirm).toBeEnabled()
    return { operation, view, files: view.documents }
  }

  // Use the fixture's separate authenticated session in the same synthetic
  // space. Only the signed-in browser issues handoff requests.
  async function change(path: string, payload: object, status: number) {
    const method = path.startsWith('/workflows/') ? 'PATCH' : 'POST'
    const operation = path === '/trash/preview' ? undefined : randomUUID()
    if (operation) track(operation)
    const reply = await peer.app.inject({
      method, url: '/api/v1' + path, payload,
      headers: { origin: peer.origin, cookie: peer.alpha.cookie, 'x-csrf-token': peer.alpha.csrf,
        ...(operation && { 'idempotency-key': operation }) },
    })
    assert.equal(reply.statusCode, status, method + ' ' + path)
    return reply.json<unknown>()
  }

  await button(page, '工作流').click()
  await expect(button(desk, '刷新列表')).toBeEnabled()
  await desk.getByRole('complementary', { name: '已保存的工作流' })
    .getByRole('button', { name: new RegExp(data.title) }).click()
  await expect(button(desk, '修订工作流')).toBeEnabled()
  await read(button(desk, '完整交接包'), [])
  const first = await preview(false)
  const [built] = await Promise.all([response(''), confirm.click()])
  assert.equal(built.status(), 201)
  assert.equal(built.request().headers()['idempotency-key'], first.operation)
  assert.deepEqual(built.request().postDataJSON(), { selection: target, selected: [],
    preview: first.view.preview.token, confirmed: true, allowMissing: false })
  const saved: unknown = await built.json()
  assert(Check(handoffResult, saved))
  assert.equal(saved.snapshotId, first.view.snapshotId)
  await expect(button(panel, '下载 ZIP')).toBeEnabled()
  const [prior] = await Promise.all([response('/history'), refresh.click()])
  assert.equal(prior.status(), 200)
  assert.deepEqual(prior.request().postDataJSON(), target)
  assert.deepEqual(await prior.json(), { items: [saved] })

  await button(panel, '再次生成').click()
  await discussion.check()
  await expect(discussion).toBeChecked()
  const second = await preview(true)
  assert.notEqual(second.view.snapshotId, saved.snapshotId)
  assert.notEqual(second.operation, first.operation)
  for (const name of ['run.md', 'sources.md'] as const) {
    await documents.locator('summary').filter({ hasText: name }).click()
    const content = documents.getByRole('group', { name: name + ' 原文', exact: true })
    await expect(content).toBeVisible()
    assert.equal(await content.textContent(), second.files[name])
  }
  await expect(history).toContainText(saved.sha256)
  await expect(oldDownload).toBeEnabled()
  await expect(confirm).toBeEnabled()
  const before = requests.length

  // Version 2 no longer pins the note. The Web page deliberately remains
  // on v1, with its unconfirmed review and previously generated ZIP.
  const next = await change('/workflows/' + target.workflowId, {
    baseVersion: target.version, changes: { question: '仅保留讨论步骤', steps: [retainedStep] },
  }, 200)
  assert.deepEqual(next, { workflowId: target.workflowId, version: 2 })
  const record = { kind: 'record' as const, id: retired.recordId, version: retired.version }
  const impact = await change('/trash/preview', record, 200)
  assert(matchesTrashPreview(record, impact))
  assert.equal(impact.counts.activeWorkflows, 0)
  assert.equal(impact.counts.historicalWorkflows, 1)
  const moved = await change('/trash', { preview: impact, confirm: true }, 201)
  assert(Check(trashEntry, moved))
  const denied = await (async () => {
    try {
      assert.deepEqual(moved.target, record)
      await expect(documents).toContainText(excerpt)
      await expect(oldDownload).toBeEnabled()
      await expect(confirm).toBeEnabled()
      const [reply] = await Promise.all([response('/history'), refresh.click()])
      assert.equal(reply.status(), 404)
      assert.deepEqual(reply.request().postDataJSON(), target)
      assert.equal(reply.headers()['cache-control'], 'no-store')
      assert.equal(reply.headers()['x-handoff-operation'], undefined)
      const problem = await reply.json()
      assert.equal(problem.error.code, 'NOT_FOUND')
      assert.equal(problem.error.retryable, false)
      for (const text of [excerpt, data.body, saved.sha256, saved.snapshotId, second.view.preview.token]) {
        assert(!JSON.stringify(problem).includes(text))
      }
      await expect(panel.getByRole('alert')).toContainText('当前版本已不可访问')
      await expect(reread).toBeEnabled()
      await expect(review).toHaveCount(0)
      await expect(scope).toHaveCount(0)
      await expect(history.getByRole('listitem')).toHaveCount(0)
      await expect(panel.locator('pre, input[type="checkbox"]')).toHaveCount(0)
      const text = await panel.textContent()
      assert(text)
      for (const value of [data.body, excerpt, saved.sha256, saved.snapshotId, second.view.preview.token]) {
        assert(!text.includes(value), 'Stale handoff content after denial')
      }
      // The persistent explanation also says “再次生成”. Inspect actual
      // controls (even hidden ones), independently of the help copy.
      await expect(panel.locator('button')).toHaveText(['收起交接包', '重新读取交接范围', '刷新历史'])
      assert.deepEqual(requests.slice(before), ['POST ' + endpoint + '/history'])
      return reply
    } finally {
      const restored = await change('/trash/' + moved.trashId + '/restore', { confirm: true }, 200)
      assert.deepEqual(restored, { trashId: moved.trashId, target: record, restored: true })
    }
  })()

  // Reauthorization needs a new user read and must not revive opt-in or a
  // preview token. The only persisted ZIP is still the original v1 receipt.
  await expect(reread).toBeEnabled()
  await expect(oldDownload).toHaveCount(0)
  await read(reread, [saved])
  await expect(oldDownload).toBeEnabled()
  await expect(history).toContainText(saved.sha256)
  await expect(review).toHaveCount(0)
  assert.deepEqual(requests.slice(before + 1).sort(), ['POST ' + endpoint + '/choices', 'POST ' + endpoint + '/history'])
  assert.equal(requests.filter(row => row === 'POST ' + endpoint).length, 1)
  const { rows } = await peer.owner.query(`SELECT snapshot_id,operation_id,version,sha256 FROM handoff_exports
    WHERE space_id=$1 AND workflow_id=$2`, [peer.alpha.spaceId, target.workflowId])
  assert.deepEqual(rows, [{ snapshot_id: saved.snapshotId, operation_id: first.operation, version: 1, sha256: saved.sha256 }])
  return denied
})
console.log('PASS D03 synthetic Web — historical pin retired, history denied, old review cleared and original receipt restored')
