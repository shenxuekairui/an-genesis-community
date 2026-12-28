import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { expect, type Locator, type Page } from '@playwright/test'
import { Check } from '@sinclair/typebox/value'
import { sourceReceipt, type SourceReceipt } from '../../contracts/core.ts'
import { recordReceipt } from '../../contracts/records.ts'
import { isPinnedSource, isSourcePage } from '../../contracts/source-catalog.ts'
import { isTraceSnapshot, type TraceRef } from '../../contracts/trace.ts'

const button = (parent: Page | Locator, name: string) => parent.getByRole('button', { name, exact: true })
const key = (ref: TraceRef) => [ref.kind, ref.id, ref.version].join('/')
const filename = 'sample.txt'

// Only observe requests made by the signed-in UI. IDs come from its own receipt.
async function readOnClick(page: Page, target: Locator, path: string): Promise<unknown> {
  const [response] = await Promise.all([
    page.waitForResponse(r => r.request().method() === 'GET' && r.url().endsWith('/api/v1/' + path)),
    target.click(),
  ])
  assert.equal(response.status(), 200)
  return response.json()
}

async function syncPair(page: Page, originals: Buffer[]) {
  const files = originals.map(buffer => ({ name: filename, mimeType: 'text/plain', buffer }))
  await page.locator('[data-capture-action="file"]').click()
  await page.getByTestId('capture-files-input').setInputFiles(files)
  await page.getByText(filename, { exact: true }).first().waitFor()
  await button(page, '保存草稿').click()
  await page.getByTestId('workspace-status-notice').filter({ hasText: '已收到本机草稿回执' }).waitFor()
  await button(page, '新建手记并同步').click()
  const [source, record] = await Promise.all([
    page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/api/v1/sources')),
    page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/api/v1/records')),
    button(page, '确认同步').click(),
  ])
  assert.equal(source.status(), 201)
  assert.equal(record.status(), 201)
  const receipt: unknown = await source.json()
  assert(Check(sourceReceipt, receipt))
  assert.equal(receipt.version, 1)
  assert.equal(receipt.files.length, 2)
  assert.equal(new Set(receipt.files.map(f => f.localFileId)).size, 2)
  assert.equal(new Set(receipt.files.map(f => f.fileId)).size, 2)
  assert.deepEqual(record.request().postDataJSON().sourceRefs, [{ sourceId: receipt.sourceId, version: 1 }])
  await page.getByText('已核验记录和全部来源，可在来源库查看。', { exact: true }).waitFor()
  const note: unknown = await record.json()
  assert(Check(recordReceipt, note))
  return { receipt, record: { kind: 'record' as const, id: note.recordId, version: note.version } }
}

async function shelfAfter(page: Page, action: Locator, expected?: SourceReceipt) {
  const data = await readOnClick(page, action, 'sources?limit=20')
  assert(isSourcePage(data, { limit: 20 }))
  assert.equal(data.nextCursor, null)
  assert.deepEqual(data.items.map(row => row.sourceId), expected ? [expected.sourceId] : [])
  const shelf = page.getByRole('region', { name: '来源库' })
  await expect(shelf.getByRole('listitem')).toHaveCount(data.items.length)
  if (!expected) {
    await expect(shelf.getByText('本页暂无来源。', { exact: true })).toBeVisible()
    await expect(button(page, '查看来源追溯')).toHaveCount(0)
  } else {
    assert.equal(data.items[0]!.version, expected.version)
    assert.deepEqual(data.items[0]!.files, expected.files.map(f => ({ ...f, state: 'verified' })))
  }
  return shelf
}

async function openDetail(page: Page, shelf: Locator, expected: SourceReceipt, originals: Buffer[]) {
  const row = shelf.getByRole('button', { name: /sample\.txt.*2 份原件.*版本 1/ })
  const data = await readOnClick(page, row, 'sources/' + expected.sourceId + '?version=1')
  assert(isPinnedSource(data, { sourceId: expected.sourceId, version: 1 }))
  assert.deepEqual(data.files, expected.files.map(f => ({ ...f, state: 'verified' })))
  assert(data.source.kind === 'managed')
  const detail = page.getByRole('dialog', { name: '来源详情' })
  const rows = detail.getByRole('listitem').filter({ hasText: filename })
  await expect(rows).toHaveCount(2)
  for (const [index, original] of originals.entries()) {
    const manifest: { name: string, sha256: string, bytes: number } = data.source.files[index]!
    const sha = createHash('sha256').update(original).digest('hex')
    assert.equal(manifest.name, filename)
    assert.equal(manifest.sha256, sha)
    assert.equal(manifest.bytes, original.length)
    await expect(rows.nth(index)).toContainText(sha)
    await expect(rows.nth(index)).toContainText(original.length + ' 字节 · text/plain · 已核验')
  }
  return detail
}

async function checkTrace(detail: Locator, receipt: SourceReceipt, record: TraceRef) {
  const source: TraceRef = { kind: 'source', id: receipt.sourceId, version: receipt.version }
  const files = receipt.files.map<TraceRef>(slot => ({ kind: 'file', id: slot.fileId, version: 1 }))
  const workspace = detail.getByTestId('trace-workspace')
  const targets = workspace.getByRole('navigation', { name: '可切换追溯目标' })
  const inspector = workspace.getByTestId('trace-node-inspector')
  const upstream = workspace.getByTestId('trace-paths-section')
  const downstream = workspace.getByTestId('trace-downstream-section')

  async function load(target: Locator, root: TraceRef) {
    const path = 'trace/' + root.kind + '/' + root.id + '?version=' + root.version
    const graph = await readOnClick(detail.page(), target, path)
    assert(isTraceSnapshot(graph, root))
    assert.equal(graph.truncated, false)
    // A plain note with two files has no measurement or sample. The two
    // immutable file v1s are distinct objects, not revisions of the source.
    assert.deepEqual(graph.nodes.map(key).sort(), [record, source, ...files].map(key).sort())
    for (const node of graph.nodes) {
      if (node.kind === 'record') continue
      assert('availability' in node && node.availability === 'managed')
      if (node.kind === 'file') assert.equal(node.label, filename)
    }
    assert.deepEqual(graph.edges.map(edge => key(edge.to)).sort(), [source, ...files].map(key).sort())
    for (const edge of graph.edges) {
      if (edge.to.kind === 'source') {
        assert.deepEqual(edge.from, record)
        assert.equal(edge.role, '记录引用')
        continue
      }
      assert.deepEqual(edge.from, source)
      assert.equal(edge.role, '原件')
    }

    await expect(inspector).toContainText(key(root))
    await expect(targets.getByRole('button')).toHaveCount(3)
    await expect(targets.getByRole('button', { pressed: true }))
      .toHaveAttribute('data-testid', 'trace-target-' + key(root))
    await expect(workspace.getByTestId('trace-root-summary')).toContainText(root.kind === 'file' ? '托管文件 v1' : '来源 v1')
    await expect(workspace.getByTestId('trace-no-sample-banner')).toContainText('当前追溯链不含样品节点')
    const panel = workspace.getByTestId('trace-same-name-panel')
    await expect(panel).toContainText(filename)
    await expect(panel).toContainText('共 2 个独立节点')
    for (const file of files) {
      const member = panel.locator('code').filter({ hasText: file.id }).locator('..')
      await expect(member).toContainText('托管文件 v1')
      await expect(member).toContainText('托管原件')
      await expect(member).toContainText(key(root) === key(file) ? '在当前反向链路' : '关联对照节点')
    }

    const steps = upstream.getByRole('button')
    await expect(steps.first()).toHaveAttribute('data-trace-key', key(root))
    await expect(steps.first()).toHaveAttribute('aria-pressed', 'true')
    await expect(steps.last()).toHaveAttribute('data-trace-key', key(record))
    if (root.kind === 'file') {
      await expect(steps).toHaveCount(3)
      await expect(steps.nth(1)).toHaveAttribute('data-trace-key', key(source))
      await expect(downstream).toHaveCount(0)
    } else {
      await expect(steps).toHaveCount(2)
      const branches = downstream.locator('[data-trace-downstream-index]')
      await expect(branches).toHaveCount(2)
      for (const file of files) {
        const branch = branches.filter({ has: detail.page().locator('[data-trace-key="' + key(file) + '"]') })
        await expect(branch.getByRole('button')).toHaveCount(2)
        await expect(branch.getByRole('button').first()).toHaveAttribute('data-trace-key', key(source))
      }
    }
  }

  await load(button(detail, '查看来源追溯'), source)
  await load(button(targets, '文件 2'), files[1]!)
  // Inspecting the upstream source must not replace the active file target.
  await upstream.getByRole('button').last().click()
  await expect(inspector).toContainText(key(record))
  const origin = upstream.getByRole('button').nth(1)
  await origin.click()
  await expect(origin).toHaveAttribute('aria-pressed', 'true')
  await expect(upstream.getByRole('button').first()).toHaveAttribute('aria-pressed', 'false')
  await expect(inspector).toContainText(key(source))
  await expect(button(targets, '文件 2')).toHaveAttribute('aria-pressed', 'true')
  await load(button(targets, '文件 1'), files[0]!)
  await load(button(targets, '来源版本 1'), source)
  await button(detail, '收起追溯').click()
  await expect(workspace).toHaveCount(0)
  await button(detail, '关闭对话框').click()
  await expect(detail).toHaveCount(0)
}

export async function sourceTraceChecks(first: Page, peer: Page, other: Page) {
  assert.equal(new Set([first.context(), peer.context(), other.context()]).size, 3)
  const before = await shelfAfter(peer, button(peer, '来源库'))
  await before.locator('summary').filter({ hasText: '粘贴路径核对原件' }).click()
  await before.getByLabel('待核对路径').fill(filename)
  await button(before, '核对路径').click()
  await expect(before).toContainText('没有对应的已登记位置')
  const originals = await Promise.all(['a', 'b'].map(folder =>
    readFile(new URL('../device/slots/' + folder + '/sample.txt', import.meta.url))))
  assert(!originals[0]!.equals(originals[1]!))
  // A table stays mounted while an unrelated capture is saved and synced.
  const table = first.getByRole('textbox', { name: '原始表格' })
  await button(first, '批量预检').click()
  await table.fill('正文\n留在本页的草稿')
  await button(first, '录入').click()
  const { receipt: firstReceipt, record: firstRecord } = await syncPair(first, originals)
  await button(first, '批量预检').click()
  await expect(table).toHaveValue('正文\n留在本页的草稿')
  await button(first, '放弃草稿').click()
  await button(first, '确认放弃').click()

  // Check the empty other account, then give it its own same-name pair.
  // A permanently empty shelf or a filename-based lookup must fail.
  await shelfAfter(other, button(other, '来源库'))
  await button(other, '录入').click()
  const controls = [Buffer.from('synthetic control B1'), Buffer.from('synthetic control B2')]
  const { receipt: otherReceipt, record: otherRecord } = await syncPair(other, controls)
  assert.notEqual(firstReceipt.sourceId, otherReceipt.sourceId)
  assert.equal(new Set([...firstReceipt.files, ...otherReceipt.files].map(file => file.fileId)).size, 4)
  const otherShelf = await shelfAfter(other, button(other, '来源库'), otherReceipt)
  await checkTrace(await openDetail(other, otherShelf, otherReceipt, controls), otherReceipt, otherRecord)

  // Same open shelf, before a list refresh. Neither cached emptiness nor the
  // other user's same-name files may decide a new lookup.
  const check = await readOnClick(peer, button(before, '核对路径'), 'sources?limit=100')
  assert(isSourcePage(check, { limit: 100 }))
  assert.deepEqual(check.items.map(row => row.sourceId), [firstReceipt.sourceId])
  await expect(before.getByRole('radio')).toHaveCount(2)
  for (const { fileId } of firstReceipt.files) await expect(before).toContainText(fileId)
  for (const { fileId } of otherReceipt.files) await expect(before).not.toContainText(fileId)
  await expect(button(before, '确认并打开来源')).toBeDisabled()
  const peerShelf = await shelfAfter(peer, button(before, '刷新首页'), firstReceipt)
  await checkTrace(await openDetail(peer, peerShelf, firstReceipt, originals), firstReceipt, firstRecord)
  await externalHistory(first, peer, peerShelf, other, otherShelf, otherReceipt)
  console.log('PASS source shelf across sessions, two same-name file v1s, pinned note revisions, target selection and account isolation')
}

async function externalHistory(first: Page, peer: Page, shelf: Locator,
  other: Page, otherShelf: Locator, otherReceipt: SourceReceipt) {
  const original = { kind: 'external', locator: '合成旧目录/1/fid', device: '合成设备甲', details: { note: '合成位置说明' } }
  const moved = { kind: 'location', locator: '合成新目录/2/fid', details: { device: '合成设备乙' } }
  await first.reload()
  await first.getByText('已准备离线页面', { exact: true }).waitFor()
  await first.locator('[data-capture-action="file"]').click()
  await button(first, '仅登记位置').click()
  await first.getByLabel('文件或目录位置（必填）').fill(original.locator)
  await first.getByLabel('所在设备或存储名（可选）').fill(original.device)
  await first.getByLabel('补充说明（可选）').fill(original.details.note)
  await button(first, '添加位置引用').click()
  await button(first, '保存草稿').click()
  await first.getByTestId('workspace-status-notice').filter({ hasText: '已收到本机草稿回执' }).waitFor()
  await button(first, '新建手记并同步').click()
  const post = (page: Page, path: string) => page.waitForResponse(r =>
    r.request().method() === 'POST' && r.url().endsWith('/api/v1/' + path))
  const [source, note] = await Promise.all([post(first, 'sources'), post(first, 'records'),
    button(first, '确认同步').click()])
  const receipt: unknown = await source.json()
  const record: unknown = await note.json()
  assert(Check(sourceReceipt, receipt) && !receipt.files.length && receipt.version === 1)
  assert(Check(recordReceipt, record))
  const { sourceId } = receipt
  assert.deepEqual(source.request().postDataJSON(), original)
  assert.deepEqual(note.request().postDataJSON().sourceRefs, [{ sourceId, version: 1 }])
  await first.getByText('已核验记录和全部来源，可在来源库查看。', { exact: true }).waitFor()

  const path = 'sources/' + sourceId
  const dialog = peer.getByRole('dialog', { name: '来源详情' })
  const panel = dialog.getByRole('region', { name: '外部位置' })
  await button(shelf, '刷新首页').click()
  await shelf.getByRole('button', { name: /合成旧目录.*版本 1.*合成设备甲/ }).click()
  await expect(panel).toContainText('需在原设备打开')
  await expect(panel.getByRole('link')).toHaveCount(0)
  await button(panel, '选中位置').click()
  assert.equal(await peer.evaluate(() => window.getSelection()?.toString()), original.locator)
  async function revise(label: string, baseVersion: number, change: object) {
    const version = baseVersion + 1
    await expect(panel).toHaveCount(1)
    await expect(button(panel, label)).toBeEnabled()
    const [response, result] = await Promise.all([
      post(peer, path + '/versions'), readOnClick(peer, button(panel, label), path + '?version=' + version),
    ]).catch(async error => {
      // Report only public UI control states, never paths or request bodies.
      const controls = await panel.getByRole('button').allTextContents()
      const alerts = await panel.getByRole('alert').count()
      throw new Error('External version ' + version + ' · ' + controls.join('/') + ' · alerts ' + alerts, { cause: error })
    })
    assert.equal(response.status(), 201)
    assert.deepEqual(response.request().postDataJSON(), { baseVersion, change })
    assert.deepEqual(await response.json(), { sourceId, version, files: [] })
    assert(isPinnedSource(result, { sourceId, version }))
    await expect(dialog).toContainText('已保存并核对第 ' + version + ' 版')
    return result.source
  }
  await button(panel, '标记缺失').click()
  const absent = { ...original, details: { ...original.details, missing: true } }
  assert.deepEqual(await revise('确认标记缺失', 1, { kind: 'missing' }), absent)
  await expect(panel).toContainText('已标记缺失')
  await button(panel, '重新定位').click()
  await panel.getByLabel('新位置').fill(moved.locator)
  await panel.getByLabel('所在设备').fill(moved.details.device)
  await button(panel, '核对新位置').click()
  const updated = { ...original, locator: moved.locator, device: moved.details.device,
    details: { ...original.details, ...moved.details } }
  assert.deepEqual(await revise('确认重新定位', 2, moved), updated)
  await expect(panel).not.toContainText('已标记缺失')
  await expect(panel).toContainText(original.details.note)
  // Inspect immutable roots independently. The note only cites version one.
  for (const [version, expected] of [[3, updated], [2, absent], [1, original]] as const) {
    if (version < 3) {
      const row = await readOnClick(peer, button(dialog, '上一版来源'), path + '?version=' + version)
      assert(isPinnedSource(row, { sourceId, version }))
      assert.deepEqual(row.source, expected)
      await expect(panel).toContainText('历史版本仅供查看')
      await expect(button(panel, '重新定位')).toHaveCount(0)
    }
    await expect(panel).toContainText(expected.device)
    await expect(panel).toContainText(expected.locator)
    const graph = await readOnClick(peer, button(dialog, '查看来源追溯'), 'trace/source/' + sourceId + '?version=' + version)
    assert(isTraceSnapshot(graph, { kind: 'source', id: sourceId, version }))
    assert(!graph.truncated)
    assert(graph.nodes.some(n => n.kind === 'source' && n.id === sourceId && n.version === version &&
      n.availability === (version === 2 ? 'missing' : 'external')))
    assert.equal(graph.nodes.some(n => n.kind === 'record' && n.id === record.recordId), version === 1)
  }
  await button(dialog, '关闭对话框').click()
  await button(first, '来源库').click()
  const latest = await readOnClick(first, first.getByRole('button', { name: /合成新目录.*版本 3.*合成设备乙/ }),
    path + '?version=3')
  assert(isPinnedSource(latest, { sourceId, version: 3 }))
  assert.deepEqual(latest.source, updated)
  await shelfAfter(other, button(otherShelf, '刷新首页'), otherReceipt)
  await expect(otherShelf).not.toContainText(moved.locator)
}
