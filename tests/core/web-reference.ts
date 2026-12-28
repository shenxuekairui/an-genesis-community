import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import type { Page } from '@playwright/test'
import type { RecordDetail, RecordReceipt, SourceRef } from '../../contracts/records.ts'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { SourcePage } from '../../contracts/source-catalog.ts'
import type { sourceFixture } from './source-fixture.ts'

// The independent fixture session shares the account, but never the browser
// cookie. All writes under test go through the compiled Web entry in Edge.
export async function reference(page: Page, fixture: Awaited<ReturnType<typeof sourceFixture>>, origin: string,
  onNextLink: (action: () => Promise<void>) => void, onNextDetail: (action: () => Promise<void>) => void) {
  const { app, alpha } = fixture
  async function request<T>(method: 'GET' | 'POST' | 'PATCH', path: string, payload?: object) {
    const result = await app.inject({
      method, url: '/api/v1/' + path,
      headers: {
        origin: fixture.origin, cookie: alpha.cookie, 'x-csrf-token': alpha.csrf,
        ...(method === 'GET' ? {} : { 'idempotency-key': randomUUID() }),
      },
      ...(payload ? { payload } : {}),
    })
    assert.equal(result.statusCode, method === 'POST' ? 201 : 200, method + ' ' + path)
    return result.json<T>()
  }
  const records = async () => (await request<{ items: RecordDetail[] }>('GET', 'records')).items
  const sources = async () => (await request<SourcePage>('GET', 'sources')).items
  const old = await request<SourceReceipt>('POST', 'sources', { kind: 'text', text: '先前的合成来源' })
  const previous = { sourceId: old.sourceId, version: old.version }
  const create = (body: string, sourceRefs: SourceRef[] = []) =>
    request<RecordReceipt>('POST', 'records', { kind: 'note', body, sourceRefs })
  const a = await create('合成目标甲', [previous])
  const b = await create('合成目标乙')
  const c = await create('合成对照丙')
  const before = await records()
  assert.equal(before.length, 3)
  const writes: string[] = []
  page.on('request', req => {
    if (req.method() !== 'GET' && req.url().startsWith(origin + '/api/v1/')) {
      writes.push(req.method() + ' ' + new URL(req.url()).pathname)
    }
  })
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const field = page.getByLabel('文字说明或粘贴内容')
  const success = page.getByText('已核验记录和全部来源，可在来源库查看。', { exact: true })
  const dialog = page.getByRole('dialog', { name: '关联已有记录' })
  async function choose() {
    await button('关联已有记录').click()
    await dialog.getByRole('checkbox', { name: /合成目标甲/ }).waitFor()
    assert.equal(await dialog.getByRole('checkbox', { checked: true }).count(), 0)
    await dialog.getByRole('checkbox', { name: /合成目标甲/ }).check()
    await dialog.getByRole('checkbox', { name: /合成目标乙/ }).check()
    await button('核对已选记录').click()
    await dialog.getByText(a.recordId, { exact: true }).waitFor()
    await dialog.getByText(b.recordId, { exact: true }).waitFor()
    assert.equal(await dialog.getByText(c.recordId, { exact: true }).count(), 0)
  }
  async function saveOffline() {
    await button('保存草稿').click()
    await page.getByTestId('workspace-status-notice').filter({ hasText: '已收到本机草稿回执' }).waitFor()
    assert(await button('关联已有记录').isDisabled())
    await page.context().setOffline(false)
    await page.getByText('已准备离线页面', { exact: true }).waitFor()
  }
  const text = '合成追加来源 · 第一次'
  const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
  await page.context().setOffline(true)
  await field.fill(text)
  await page.getByTestId('capture-files-input').setInputFiles({
    name: 'source.png', mimeType: 'image/png', buffer: image,
  })
  await page.getByText('source.png', { exact: true }).first().waitFor()
  await saveOffline()
  await choose()
  assert.equal(writes.length, 0)
  let release!: () => void
  let reached!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  const entered = new Promise<void>(resolve => { reached = resolve })
  onNextDetail(async () => { reached(); await held })
  try {
    await button('确认关联并同步').click()
    await Promise.race([entered, new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error('Missing target preflight')), 9000).unref()
    })])
    await button('取消核对').click()
    await page.getByText('已取消核对，本次未提交。').waitFor()
  } finally { release() }
  assert.equal(writes.length, 0)
  assert.equal(await field.inputValue(), text)
  await choose()
  await button('确认关联并同步').click()
  await success.waitFor()
  assert.equal(writes.filter(path => path === 'POST /api/v1/record-commands').length, 1)
  assert.equal(writes.filter(path => path.startsWith('PUT /api/v1/sources/')).length, 1)
  const all = await sources()
  assert.equal(all.length, 3)
  const note = all.find(row => row.source.kind === 'text' && row.source.text === text)
  const photo = all.find(row => row.source.kind === 'managed')
  assert(note && photo && photo.source.kind === 'managed')
  assert.deepEqual(photo.files.map(file => file.state), ['verified'])
  assert.deepEqual(photo.source.files.map(file => file.sha256), [createHash('sha256').update(image).digest('hex')])
  const added = [note, photo].map(({ sourceId, version }) => ({ sourceId, version }))
  const after = await records()
  assert.equal(after.length, 3)
  for (const row of before) {
    const next = after.find(item => item.recordId === row.recordId)
    assert(next)
    if (row.recordId === c.recordId) {
      assert.deepEqual(next, row)
      continue
    }
    assert.equal(next.body, row.body)
    assert.equal(next.version, 2)
    assert.notEqual(next.revisionId, row.revisionId)
    assert.deepEqual(next.sourceRefs, [...row.sourceRefs, ...added])
    const history = await request<{ items: { snapshot: RecordDetail }[] }>('GET', 'records/' + row.recordId + '/revisions')
    assert.deepEqual(history.items.map(item => item.snapshot), [row, next])
  }

  // Let another authenticated session edit the second target after review.
  // The entire batch must stop before even the first source is uploaded.
  const newer = '合成追加来源 · 本机第二版'
  await page.context().setOffline(true)
  await field.fill(newer)
  await saveOffline()
  await success.waitFor({ state: 'hidden' })
  await choose()
  const changed = await request<RecordReceipt>('PATCH', 'records/' + b.recordId, {
    baseVersion: 2, changes: { body: '另一会话的合成修订' },
  })
  assert.equal(changed.version, 3)
  const concurrent = await records()
  const priorWrites = [...writes]
  await button('确认关联并同步').click()
  await page.getByText(/记录版本已变化/).first().waitFor()
  assert.equal(await success.count(), 0)
  assert.equal(await field.inputValue(), newer)
  assert.deepEqual(writes, priorWrites)
  assert.deepEqual(await records(), concurrent)
  assert.deepEqual(await sources(), all)
  await page.reload()
  await button('待续传').click()
  await page.getByText('暂无待续传版本。').waitFor()
  await button('本机草稿').click()
  await page.getByRole('button', { name: /草稿 .*版本 2/ }).click()
  assert.equal(await field.inputValue(), newer)
  await page.getByText('source.png', { exact: true }).first().waitFor()

  // The target may also change after preflight, once the upload is durable.
  // Reject the whole link, even though the first target still matches.
  await button('关联已有记录').click()
  await dialog.getByRole('checkbox', { name: /合成目标甲/ }).check()
  await dialog.getByRole('checkbox', { name: /另一会话的合成修订/ }).check()
  await button('核对已选记录').click()
  let advanced = false
  onNextLink(async () => {
    const edit = await request<RecordReceipt>('PATCH', 'records/' + b.recordId, {
      baseVersion: 3, changes: { body: '合成并发修订第四版' },
    })
    advanced = edit.version === 4
  })
  await button('确认关联并同步').click()
  await page.getByText(/记录版本已变化，关联未确认/).first().waitFor()
  assert(advanced)
  assert.equal(await success.count(), 0)
  const unchanged = await records()
  assert.deepEqual(unchanged.find(row => row.recordId === a.recordId), concurrent.find(row => row.recordId === a.recordId))
  assert.equal(unchanged.find(row => row.recordId === b.recordId)?.body, '合成并发修订第四版')
  assert.equal(writes.filter(path => path === 'POST /api/v1/record-commands').length, 2)
  const received = await sources()
  const puts = writes.filter(path => path.startsWith('PUT ')).length
  await page.reload()
  await button('待续传').click()
  await button('核实并续传').click()
  const resume = page.getByRole('dialog', { name: '核实并续传' })
  for (const [id, version] of [[a.recordId, 2], [b.recordId, 3]] as const) {
    await resume.locator('small').filter({ hasText: id }).filter({ hasText: '版本 ' + version }).waitFor()
  }
  await button('确认续传').click()
  await page.getByRole('alert').filter({ hasText: /记录版本已变化/ }).waitFor()
  assert.deepEqual(await records(), unchanged)
  assert.deepEqual(await sources(), received)
  assert.equal(writes.filter(path => path.startsWith('PUT ')).length, puts)
  assert.equal(writes.filter(path => path === 'POST /api/v1/record-commands').length, 3)
}
