import { randomUUID } from 'node:crypto'
import { test, expect, type Page } from '@playwright/test'
import { exampleSession } from '../../../contracts/examples.ts'

const owner = { instanceId: 'synthetic', userId: exampleSession.userId, spaceId: exampleSession.spaceId, generation: randomUUID() }
const draftId = randomUUID()
const modules = { box: '/src/local/outbox.ts', host: '/src/platform/web-capture.tsx' }

async function mount(page: Page, name: string, first = false, session = exampleSession) {
  await page.goto('/')
  const instance = await page.evaluateHandle(async ({ name, first, account, owner, draftId, modules }) => {
    const { openOutbox } = await import(modules.box) as typeof import('../../../web/src/local/outbox.ts')
    const { mountWebCapture, openWebCapture } = await import(modules.host) as typeof import('../../../web/src/platform/web-capture.tsx')
    const db = await openOutbox(name)
    if (first && !await db.switchOwner(null, owner)) throw new Error('unexpected identity')
    const lifetime = new AbortController()
    const ui = document.createElement('main')
    document.body.replaceChildren(ui)
    const requests: string[] = []
    const receipt = { sourceId: crypto.randomUUID(), version: 1, files: [] }
    const client = { bindSources: () => ({
      assertActive() {},
      async create(_source: unknown, key: string, signal?: AbortSignal) {
        requests.push(key)
        if (requests.length === 1) await new Promise<void>((_, reject) => {
          signal!.addEventListener('abort', () => { requests.push('aborted'); reject(signal!.reason) })
        })
        return receipt
      },
      async check() { requests.push('checked'); return receipt },
      async upload(): Promise<never> { throw new Error('unexpected upload') },
    }) }
    await mountWebCapture(ui, db, owner, account, draftId, lifetime.signal, client)
    const read = async (version?: number) => {
      const row = await db.load(owner, draftId, version)
      if (!row) return null
      return { version: row.version, input: row.input, originals: await Promise.all(
        row.input.files.map(slot => row.blobs.get(slot.localFileId)!.text())) }
    }
    return { read, db, account, owner, draftId, lifetime, client, requests, openWebCapture }
  }, { modules, name, first, account: session, owner, draftId })
  await page.locator('[data-capture-action="camera"]').click()
  await expect(page.locator('[data-workspace-state="capture"]')).toHaveAttribute('data-draft-id', draftId)
  return instance
}

const body = (page: Page) => page.getByLabel('文字说明或粘贴内容')
async function save(page: Page, state = 'local') {
  await page.getByRole('button', { name: '保存草稿', exact: true }).click()
  await expect(page.locator('[data-save-state="' + state + '"]').first()).toBeVisible()
}

test('A11 saves and reopens ordered same-name originals and an external reference through IndexedDB', async ({ page }) => {
  const name = 'synthetic-' + randomUUID()
  const a = await mount(page, name, true)
  await body(page).fill('合成记录 甲')
  const files = page.getByTestId('capture-files-input')
  const attach = (value: string) => files.setInputFiles({ name: 'same.txt', mimeType: 'text/plain', buffer: Buffer.from(value) })
  await attach('B01')
  await page.getByRole('button', { name: '仅登记位置', exact: true }).click()
  await page.getByLabel('文件或目录位置（必填）').fill('synthetic/1/fid')
  await page.getByLabel('所在设备或存储名（可选）').fill('模拟仪器')
  await page.getByLabel('补充说明（可选）').fill('只登记')
  await page.getByRole('button', { name: '添加位置引用', exact: true }).click()
  await attach('B02')
  await save(page)
  const first = await a.evaluate(x => x.read())
  expect(first).toMatchObject({ version: 1, originals: ['B01', 'B02'], input: { text: '合成记录 甲',
    external: [{ kind: 'external', locator: 'synthetic/1/fid', device: '模拟仪器', details: { note: '只登记' } }] } })
  expect(new Set(first!.input.files.map(f => f.localFileId)).size).toBe(2)
  const reopened = await mount(page, name)
  await expect(body(page)).toHaveValue('合成记录 甲')
  await expect(page.getByRole('heading', { name: '待录入清单（共 3 项）' })).toBeVisible()
  await expect(page.locator('li[data-capture-item-id]')).toHaveCount(2)
  await expect(page.getByText('synthetic/1/fid', { exact: true })).toBeVisible()
  await expect(page.getByText('设备：模拟仪器 · 只登记', { exact: true })).toBeVisible()
  await body(page).fill('合成记录 乙')
  await save(page)
  await expect.poll(() => reopened.evaluate(x => x.read())).toMatchObject({ version: 2,
    originals: ['B01', 'B02'], input: { text: '合成记录 乙', external: first!.input.external } })
  expect(await reopened.evaluate(x => x.read(1))).toEqual(first)
})

test('two open workspaces retain the losing edit and the committed history', async ({ context, page }) => {
  const name = 'synthetic-' + randomUUID()
  const a = await mount(page, name, true)
  await body(page).fill('原稿')
  await save(page)
  const other = await context.newPage()
  await mount(other, name)
  await expect(body(other)).toHaveValue('原稿')
  await body(page).fill('先提交')
  await save(page)
  await expect.poll(() => a.evaluate(x => x.read())).toMatchObject({ version: 2 })
  await body(other).fill('另一页未提交')
  await save(other, 'conflict')
  await expect(body(other)).toHaveValue('另一页未提交')
  expect(await a.evaluate(x => x.read())).toMatchObject({ version: 2, input: { text: '先提交' } })
  expect(await a.evaluate(x => x.read(1))).toMatchObject({ input: { text: '原稿' } })
})

test('cancel stops the bound request, retry reuses the operation and K2 alone never proves sync', async ({ page }) => {
  const name = 'synthetic-' + randomUUID()
  const a = await mount(page, name, true)
  await body(page).fill('待传合成记录')
  await save(page)
  const retry = page.getByRole('button', { name: '重试同步', exact: true })
  await retry.click()
  await expect.poll(() => a.evaluate(x => x.requests.length)).toBe(1)
  await page.getByRole('button', { name: '取消本次发送' }).click()
  await expect(retry).toBeEnabled()
  const sent = await a.evaluate(x => x.requests)
  expect(sent[1]).toBe('aborted')
  await retry.click()
  await expect(page.locator('[data-save-state="failed"]').first()).toBeVisible()
  expect(await a.evaluate(x => x.requests)).toEqual([sent[0], 'aborted', sent[0]])
  await expect(page.locator('[data-save-state="synced"]')).toHaveCount(0)
  expect(await a.evaluate(x => x.read())).toMatchObject({ version: 1, input: { text: '待传合成记录' } })
  await mount(page, name)
  await expect(body(page)).toHaveValue('待传合成记录')
  await expect(page.locator('[data-save-state="failed"]').first()).toBeVisible()
  await expect(page.locator('[data-save-state="synced"]')).toHaveCount(0)
})

test('a fresh A11 draft cannot adopt an undisplayed base or replace an older draft', async ({ page }) => {
  const a = await mount(page, 'synthetic-' + randomUUID(), true)
  const result = await a.evaluate(async ({ db, owner, account, draftId, lifetime, openWebCapture }) => {
    const { draftPort } = await openWebCapture(db, owner, account, draftId, lifetime.signal)
    const source = { draftId, expectedVersion: 0, text: '旧稿', files: [], external: [] }
    await draftPort.save(source)
    const next = { ...source, draftId: crypto.randomUUID(), text: '另起草稿' }
    await draftPort.save(next)
    const hidden = await draftPort.save({ ...source, expectedVersion: 1, text: '覆盖' })
      .then(() => 'unexpected', e => e.message)
    const conflict = await draftPort.save({ ...source, text: '复用旧标识' })
    const saved = await draftPort.save({ ...next, expectedVersion: 1, text: '续写' })
    return { hidden, conflict, saved, previous: (await db.load(owner, draftId))?.input.text }
  })
  expect(result).toMatchObject({ hidden: 'DRAFT_BASELINE_MISMATCH', previous: '旧稿',
    conflict: { state: { state: 'conflict', baseVersion: 0, currentVersion: 1 } },
    saved: { version: 2, state: { state: 'local' } } })
})

test('opening an unrepresentable external reference fails without editing its history', async ({ page }) => {
  const a = await mount(page, 'synthetic-' + randomUUID(), true)
  const history = await a.evaluate(async ({ db, owner, account, draftId, lifetime, openWebCapture }) => {
    const input = { draftId, expectedVersion: 0, text: '', files: [],
      external: [{ kind: 'external' as const, locator: 'synthetic/a', details: { filename: 'a.raw', note: '不能丢' } }] }
    await db.save(owner, input, new Map(), account.maxFileBytes, lifetime.signal)
    const error = await openWebCapture(db, owner, account, draftId, lifetime.signal)
      .then(() => 'unexpected', e => e.message)
    return { error, original: (await db.load(owner, draftId))?.input }
  })
  expect(history).toMatchObject({ error: 'UNSUPPORTED_DRAFT',
    original: { external: [{ details: { filename: 'a.raw', note: '不能丢' } }] } })
})

test('relogin cannot lend a new network generation to an old editor, even for the same user', async ({ page }) => {
  const a = await mount(page, 'synthetic-' + randomUUID(), true)
  const result = await a.evaluate(async ({ db, owner, client, account, draftId, lifetime, openWebCapture, requests }) => {
    let generation = 1
    const scoped = { bindSources() {
      const opening = generation
      return { ...client.bindSources(), assertActive() {
        if (opening !== generation) throw new Error('STALE_SESSION')
      } }
    } }
    const { draftPort } = await openWebCapture(db, owner, account, draftId, lifetime.signal, scoped)
    const draft = { draftId, expectedVersion: 0, text: '保留', files: [], external: [] }
    await draftPort.save(draft)
    generation++
    const failure = (e: Error) => e.message
    const retry = await draftPort.retry(draftId, 1).catch(failure)
    const save = await draftPort.save({ ...draft, text: '覆盖', expectedVersion: 1 }).catch(failure)
    lifetime.abort()
    return { retry, save, requests, stored: (await db.load(owner, draftId))?.input.text }
  })
  expect(result).toEqual({ retry: 'STALE_SESSION', save: 'STALE_SESSION', requests: [], stored: '保留' })
  await expect(page.locator('[data-workspace-state]')).toHaveCount(0)
})

test('a fresh offline save interrupts a foreground transfer and preserves both revisions', async ({ page, context }) => {
  const tab = await mount(page, 'synthetic-' + randomUUID(), true)
  const port = await tab.evaluateHandle(async ({ db, owner, account, draftId, lifetime, client, openWebCapture }) => {
    const { draftPort } = await openWebCapture(db, owner, account, draftId, lifetime.signal, client, true)
    await draftPort.save({ draftId, expectedVersion: 0, text: '第一版', files: [], external: [] })
    await draftPort.retry(draftId, 1)
    return draftPort
  })
  await expect.poll(() => tab.evaluate(x => x.requests.length)).toBe(1)
  await context.setOffline(true)
  try {
    const result = await port.evaluate((api, draftId) =>
      api.save({ draftId, expectedVersion: 1, text: '断网后继续编辑', files: [], external: [] }), draftId)
    expect(result).toMatchObject({ version: 2, state: { state: 'local' } })
    expect(await tab.evaluate(x => x.requests)).toEqual([expect.any(String), 'aborted'])
    expect(await tab.evaluate(x => x.read(1))).toMatchObject({ version: 1, input: { text: '第一版' } })
    expect(await tab.evaluate(x => x.read())).toMatchObject({ version: 2, input: { text: '断网后继续编辑' } })
  } finally {
    await context.setOffline(false)
  }
})

test('a reduced threshold requires fresh consent before retrying an existing local file', async ({ page }) => {
  const name = 'synthetic-' + randomUUID()
  const first = await mount(page, name, true)
  await body(page).fill('阈值调整')
  await page.getByTestId('capture-files-input').setInputFiles({
    name: 'threshold.txt', mimeType: 'text/plain', buffer: Buffer.from('abc'),
  })
  await save(page)
  expect(await first.evaluate(x => x.read())).toMatchObject({ version: 1, originals: ['abc'] })
  const hard = await mount(page, name, false, { ...exampleSession, promptBytes: 1, maxFileBytes: 2 })
  await page.getByRole('button', { name: '重试同步', exact: true }).click()
  await expect(page.locator('[data-save-state="failed"]').first()).toBeVisible()
  expect(await hard.evaluate(x => x.requests)).toEqual([])
  const next = await mount(page, name, false, { ...exampleSession, promptBytes: 2 })
  const retry = page.getByRole('button', { name: '重试同步', exact: true })
  await retry.click()
  await expect(page.locator('[data-save-state="failed"]').first()).toBeVisible()
  expect(await next.evaluate(x => x.requests)).toEqual([])
  await page.getByRole('button', { name: '仍托管上传' }).click()
  await save(page)
  await expect.poll(() => next.evaluate(x => x.read())).toMatchObject({ version: 2, originals: ['abc'] })
  await retry.click()
  await expect.poll(() => next.evaluate(x => x.requests.length)).toBe(1)
  await page.getByRole('button', { name: '取消本次发送' }).click()
  await expect(retry).toBeEnabled()
  expect(await next.evaluate(x => x.requests[1])).toBe('aborted')
})

test('cancellation cannot override a login change while a send is pending', async ({ page }) => {
  const a = await mount(page, 'synthetic-' + randomUUID(), true)
  const editor = await a.evaluateHandle(async ({ db, owner, client, account, draftId, lifetime, openWebCapture, requests }) => {
    let stale = false
    const scoped = { bindSources() {
      return { ...client.bindSources(), assertActive() {
        if (stale) throw new Error('STALE_SESSION')
      } }
    } }
    const { draftPort } = await openWebCapture(db, owner, account, draftId, lifetime.signal, scoped)
    const states: unknown[] = []
    draftPort.subscribe(s => states.push(s.state))
    await draftPort.save({ draftId, expectedVersion: 0, text: '撤销时切换', files: [], external: [] })
    await draftPort.retry(draftId, 1)
    return { requests, async stop() {
      stale = true
      await draftPort.cancel(draftId, 1)
      return states
    } }
  })
  await expect.poll(() => editor.evaluate(x => x.requests.length)).toBe(1)
  expect(await editor.evaluate(x => x.stop())).toEqual([
    { state: 'syncing' }, { state: 'failed', code: 'STALE_SESSION', localCopy: true },
  ])
  expect(await a.evaluate(x => x.read())).toMatchObject({ version: 1, input: { text: '撤销时切换' } })
})
