// Run from the project root with node tests/core/backup-live.ts.
import assert from 'node:assert/strict'
import { createHash, randomUUID, X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, unlink } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, type Browser } from '@playwright/test'
import { Check } from '@sinclair/typebox/value'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { SourceDetail } from '../../contracts/sources.ts'
import { clearSynthetic } from './restore-fixture.ts'
import type { RecordDetail, RecordReceipt } from '../../contracts/records.ts'
import { backupReady, restoreCompleted, restoreValidated, type BackupReady } from '../../contracts/recovery.ts'
import { cluster } from '../../infra/local/cluster.ts'
import { bootstrap } from '../../infra/local/database.ts'
import { localTls } from '../../infra/local/tls.ts'
import { attachWeb } from '../../infra/local/web.ts'
import { secureApi } from '../../server/src/platform/secure-api.ts'
import { decodePackage } from '../../server/src/recovery/private-package.ts'
import { assertLocalExcluded, refuseInvalid, resumePartial, saveLocal } from './backup-live-checks.ts'
import { checkRestoredCopy, checkWebCopy } from './backup-portability.ts'
import { sourceFixture } from './source-fixture.ts'

const packageLimits = { maxPackedBytes: 1048576, maxExpandedBytes: 1048576, maxEntries: 32, maxManifestBytes: 65536 }
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

async function endpoint() {
  const socket = createServer().listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const address = socket.address()
  socket.close()
  await once(socket, 'close')
  assert(address && typeof address !== 'string')
  return { port: address.port, origin: 'https://localhost:' + address.port }
}

async function run(root: string) {
  const { port, origin } = await endpoint()
  const tls = localTls('test')
  const key = new X509Certificate(tls.cert).publicKey.export({ type: 'spki', format: 'der' })
  const pin = createHash('sha256').update(key).digest('base64')
  const backupRoot = join(root, 'backups')
  const originals = join(root, 'originals')
  const restore = { uploadRoot: join(root, 'upload'), stagingRoot: join(root, 'staging'),
    journalRoot: join(root, 'journal'), quotaBytes: 4194304 }
  for (const dir of [backupRoot, originals, restore.uploadRoot, restore.stagingRoot, restore.journalRoot]) await mkdir(dir)
  const keys: string[] = []
  const trashKeys: string[] = []
  const fixture = await sourceFixture()
  const { pool, limits, admin, alpha, beta } = fixture
  const storage = { ...fixture.storage, root: originals }
  const api = secureApi({ pool, limits, storage, origin,
    backup: { backupRoot, limits: packageLimits, quotaBytes: 4194304, restore } }, tls)
  let browser: Browser | undefined
  try {
    await attachWeb(api, randomUUID())
    await api.listen({ host: '127.0.0.1', port })
    async function seed(path: string, payload: object, actor = alpha) {
      const upload = Buffer.isBuffer(payload)
      const patch = path.startsWith('records/')
      const key = randomUUID()
      if (actor === alpha) keys.push(key)
      const reply = await api.inject({
        method: upload ? 'PUT' : patch ? 'PATCH' : 'POST', url: '/api/v1/' + path, payload,
        headers: { origin, cookie: actor.cookie, 'x-csrf-token': actor.csrf, 'idempotency-key': key,
          ...(upload ? { 'content-type': 'application/octet-stream' } : {}) },
      })
      assert.equal(reply.statusCode, upload || patch ? 200 : 201)
      return reply
    }
    const data = Buffer.from([0, 255, 128, 65, 10, 0, 13, 7])
    const file = { localFileId: randomUUID(), name: '合成原件.bin', mediaType: 'application/octet-stream',
      bytes: data.length, sha256: digest(data) }
    const managed = (await seed('sources', { kind: 'managed', files: [file] })).json<SourceReceipt>()
    const fileId = managed.files[0]!.fileId
    await seed('sources/' + managed.sourceId + '/files/' + fileId, data)
    const text = { kind: 'text', text: '合成原始文字 🧪\n第二行' }
    const source = (await seed('sources', text)).json<SourceReceipt>()
    const reference = { kind: 'external', locator: '合成目录/待复核.csv', details: { device: '合成仪器甲' } }
    const external = (await seed('sources', reference)).json<SourceReceipt>()
    const sourceRefs = [managed, source, external].map(({ sourceId, version }) => ({ sourceId, version }))
    const draft = '合成备份初稿'
    const body = '合成备份正文'
    const firstNote = (await seed('records', { kind: 'note', body: draft, sourceRefs })).json<RecordReceipt>()
    const note = (await seed('records/' + firstNote.recordId, {
      baseVersion: 1, changes: { body }, reason: '合成校对',
    })).json<RecordReceipt>()
    assert.equal(note.recordId, firstNote.recordId)
    assert.equal(note.version, 2)
    // Both revisions retain the original registration. Flagging the link later
    // creates another version without ever opening the external location.
    const missing = (await seed('sources/' + external.sourceId + '/versions', {
      baseVersion: 1, change: { kind: 'missing' },
    })).json<SourceReceipt>()
    assert.equal(missing.sourceId, external.sourceId)
    assert.equal(missing.version, 2)
    const marked = { ...reference, details: { ...reference.details, missing: true } }
    const other = 'OTHER_SPACE_' + randomUUID()
    await seed('sources', { kind: 'text', text: other }, beta)

    browser = await chromium.launch({ channel: 'msedge', args: ['--ignore-certificate-errors-spki-list=' + pin] })
    const context = await browser.newContext({ viewport: { width: 1366, height: 900 }, acceptDownloads: true })
    context.setDefaultTimeout(12000)
    const page = await context.newPage()
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.name))
    // Let the real server commit and finish the first response. Hide only that receipt from the client.
    await page.addInitScript(() => {
      const original = window.fetch.bind(window)
      let seenBackups = 0
      const drop = new Set(['/api/v1/backups', '/api/v1/restores', '/api/v1/trash', 'undo', 'purge'])
      window.fetch = async (input, init) => {
        const response = await original(input, init)
        const path = new URL(response.url).pathname
        // Hide a second real creation receipt only after a previous backup exists.
        const lostNext = path === '/api/v1/backups' && response.status === 201 && ++seenBackups === 3
        if (lostNext || (response.status === 201 && drop.delete(path)) ||
            (response.status === 200 && path.startsWith('/api/v1/trash/') &&
              ((path.endsWith('/restore') && drop.delete('undo')) || (path.endsWith('/purge') && drop.delete('purge'))))) {
          await response.arrayBuffer()
          throw new TypeError('Failed to fetch')
        }
        return response
      }
    })
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    await page.goto(origin)
    await page.getByLabel('账号', { exact: true }).fill(admin.login)
    await page.getByLabel('密码', { exact: true }).fill(admin.password)
    await button('登录').click()
    await page.getByText('已准备离线页面', { exact: true }).waitFor()
    await saveLocal(page)
    await button('回收站').click()
    await page.getByText('回收站为空。', { exact: true }).waitFor()
    await button('来源').click()
    const bin = page.getByRole('region', { name: '回收站' })
    await bin.getByRole('button', { name: '查看影响' }).first().click()
    await page.getByText('请先处理当前引用，再查看影响。').waitFor()
    assert.equal(await button('确认移入回收站').count(), 0)
    await button('取消').click()
    await button('记录').click()
    await bin.getByText(body, { exact: true }).waitFor()
    await button('查看影响').click()
    await button('取消').click()
    async function applyTrash(label: string, status: number) {
      const [response] = await Promise.all([
        page.waitForResponse(r => r.url().startsWith(origin + '/api/v1/trash') &&
          !r.url().endsWith('/preview') && r.request().method() === 'POST'),
        button(label).click(),
      ])
      assert.equal(response.status(), status)
      const key = await response.request().headerValue('idempotency-key')
      assert(key)
      return { key, data: await response.json() }
    }
    await button('查看影响').click()
    const moved = await applyTrash('确认移入回收站', 201)
    trashKeys.push(moved.key)
    assert.equal(moved.data.target.id, note.recordId)
    await button('重试移入').waitFor()
    await button('录入').click()
    await button('回收站').click()
    assert.deepEqual(await applyTrash('重试移入', 201), moved)
    await page.getByText('已移入回收站。', { exact: true }).waitFor()
    await button('已回收').click()
    await bin.getByText(body + ' · ' + note.recordId.slice(0, 8), { exact: true }).waitFor()
    const [protection] = await Promise.all([
      page.waitForResponse(r => r.url() === origin + '/api/v1/trash/' + moved.data.trashId + '/holds'),
      button('查看保护原因').click(),
    ])
    assert.equal(protection.status(), 200)
    assert.equal(protection.request().method(), 'GET')
    assert.equal(protection.headers()['cache-control'], 'no-store')
    assert.deepEqual((await protection.json()).target, moved.data.target)
    await bin.getByText('仅供查看，不能永久删除。已有备份和导出文件不受影响。', { exact: true }).waitFor()
    await button('收起保护原因').click()
    await button('还原').click()
    const undone = await applyTrash('确认还原', 200)
    trashKeys.push(undone.key)
    assert.equal(undone.data.trashId, moved.data.trashId)
    await button('重试还原').waitFor()
    await button('待续传').click()
    await button('回收站').click()
    assert.deepEqual(await applyTrash('重试还原', 200), undone)
    await page.getByText('回收站为空。', { exact: true }).waitFor()
    await button('记录').click()
    await bin.getByText(body, { exact: true }).waitFor()
    console.log('PASS Edge protects live sources and replays both lost trash receipts after tab changes')
    await button('私有备份').click()
    const endpoint = origin + '/api/v1/backups'
    async function create(label: string) {
      const [response] = await Promise.all([
        page.waitForResponse(r => r.url() === endpoint && r.request().method() === 'POST'),
        button(label).click(),
      ])
      assert.equal(response.status(), 201)
      const job: BackupReady = await response.json()
      assert(Check(backupReady, job))
      const headers = response.request().headers()
      const operation = headers['idempotency-key']
      const csrf = headers['x-csrf-token']
      assert(operation && csrf)
      return { job, operation, csrf }
    }
    const first = await create('创建备份')
    await page.getByRole('alert').filter({ hasText: '重试创建' }).waitFor()
    assert.equal(await button('下载备份').count(), 0)
    await button('查看待续传').click()
    await button('私有备份').click()
    assert.equal(await button('重试创建').count(), 1, 'switching tabs must retain the unknown backup operation')
    const { job, operation, csrf } = await create('重试创建')
    assert(operation === first.operation)
    assert.deepEqual(job, first.job)
    const files = await readdir(join(backupRoot, alpha.spaceId))
    assert.equal(files.length, 1)
    await page.getByText(job.sha256, { exact: true }).waitFor()
    await button('录入').click()
    await button('私有备份').click()
    assert.equal(await button('下载备份').count(), 1, 'the verified download remains available after navigation')
    const [download, response] = await Promise.all([
      page.waitForEvent('download'),
      page.waitForResponse(endpoint + '/' + job.jobId + '/download'),
      button('下载备份').click(),
    ])
    assert.equal(response.status(), 200)
    assert.equal(response.headers()['cache-control'], 'no-store')
    assert.equal(Number(response.headers()['content-length']), job.bytes)
    assert.equal(download.suggestedFilename(), 'an-genesis-' + job.jobId + '.elnbackup')
    const downloaded = join(root, download.suggestedFilename())
    await download.saveAs(downloaded)
    const bytes = await readFile(downloaded)
    await download.delete()
    assert.equal(bytes.length, job.bytes)
    assert.equal(digest(bytes), job.sha256)
    assertLocalExcluded(bytes)
    const checkedCopy = await checkWebCopy(downloaded, first.job, bytes)
    async function rejectOtherSpace(path: string) {
      const result = await api.inject({ method: 'GET', url: '/api/v1/' + path, headers: { origin, cookie: beta.cookie } })
      assert.equal(result.statusCode, 404)
    }
    await rejectOtherSpace('backups/' + job.jobId + '/download')
    async function* chunks() {
      for (let p = 0; p < bytes.length; p += 31) yield bytes.subarray(p, p + 31)
    }
    const decoded = await decodePackage(chunks(), packageLimits, new AbortController().signal)
    assert.equal(decoded.bytes, job.bytes)
    assert.equal(decoded.sha256, job.sha256)
    const { records, sources } = decoded.inventory
    assert.equal(records.heads.length, 1)
    assert.equal(records.heads[0]!.recordId, note.recordId)
    assert.equal(records.heads[0]!.body, body)
    assert.deepEqual(records.heads[0]!.sourceRefs, sourceRefs)
    assert.deepEqual(records.revisions.map(r => [r.snapshot.version, r.snapshot.body, r.snapshot.sourceRefs]),
      [[1, draft, sourceRefs], [2, body, sourceRefs]])
    assert.equal(sources.versions.length, 4)
    const content = (id: string, version = 1) =>
      sources.versions.find(row => row.detail.sourceId === id && row.detail.version === version)?.detail.source
    assert.deepEqual(content(external.sourceId), reference)
    assert.deepEqual(content(external.sourceId, 2), marked)
    assert.deepEqual(content(source.sourceId), text)
    assert.deepEqual(content(managed.sourceId), { kind: 'managed', files: [file] })
    assert.equal(sources.files.length, 1)
    assert.equal(sources.files[0]!.fileId, fileId)
    assert.deepEqual(bytes.subarray(bytes.length - 32 - data.length, -32), data)
    const cookies = await context.cookies(origin)
    assert(cookies.length)
    for (const marker of [other, admin.login, admin.password, files[0]!, root, alpha.spaceId, beta.spaceId,
      alpha.csrf, alpha.cookie.split('=')[1]!, operation, first.csrf, csrf, ...cookies.map(c => c.value)]) {
      assert(!bytes.includes(marker), 'Unexpected private metadata in Edge download')
    }
    console.log('PASS Edge replays the lost backup receipt and downloads one verified, account-isolated package')
    const next = await create('创建备份')
    assert.notEqual(next.operation, operation)
    await button('重试创建').waitFor()
    // Advance expiry for the new package only. The user action and both
    // idempotent requests run through the mounted client and real server.
    const expired = await fixture.owner.query(`UPDATE private_backups
      SET created_at=created_at-interval '48 hours', expires_at=expires_at-interval '48 hours'
      WHERE current_database()='eln_test' AND space_id=$1 AND job_id=$2
      RETURNING expires_at < clock_timestamp() AS expired`, [alpha.spaceId, next.job.jobId])
    assert.deepEqual(expired.rows, [{ expired: true }])
    const [gone] = await Promise.all([
      page.waitForResponse(r => r.url() === endpoint && r.request().method() === 'POST'),
      button('重试创建').click(),
    ])
    assert.equal(gone.status(), 404)
    assert(gone.request().headers()['idempotency-key'] === next.operation)
    await page.getByRole('alert').filter({ hasText: '备份已过期或不可用' }).waitFor()
    await page.getByText('上一次创建的备份', { exact: true }).waitFor()
    assert.equal(await page.getByText('备份已创建', { exact: true }).count(), 0)
    assert.equal(await button('下载上一次的备份').count(), 1)
    assert.equal(await page.getByText(job.sha256, { exact: true }).count(), 1)
    console.log('PASS Edge expired retry leaves only the explicitly labelled previous backup')
    await refuseInvalid(page, bytes)
    console.log('PASS Edge rejects future versions locally and withholds restoration for changed package bytes')
    await page.getByLabel('选择私有备份包').setInputFiles({
      name: download.suggestedFilename(), mimeType: 'application/octet-stream', buffer: bytes,
    })
    async function post(label: string, suffix: string, status: number) {
      const [res] = await Promise.all([
        page.waitForResponse(r => r.url() === origin + '/api/v1/restores' + suffix && r.request().method() === 'POST'),
        button(label).click(),
      ])
      assert.equal(res.status(), status)
      const key = res.request().headers()['idempotency-key']
      assert(key)
      return { key, receipt: await res.json() as unknown }
    }
    const blocked = await post('预检备份', '/validate', 409)
    assert.equal((blocked.receipt as { error: { code: string } }).error.code, 'TARGET_NOT_EMPTY')
    await page.getByRole('alert').filter({ hasText: '目标空间并非空空间' }).waitFor()
    assert.equal(await button('确认恢复').count(), 0)
    // Simulate loss only inside this fresh test database and disposable file roots.
    const copy = join(backupRoot, alpha.spaceId, files[0]!)
    assert.equal(await realpath(copy), copy)
    assert.deepEqual(await readFile(copy), bytes)
    assert.deepEqual(await readFile(join(originals, alpha.spaceId, fileId)), data)
    assert.equal(keys.length, 7)
    assert.equal(trashKeys.length, 2)
    assert.equal(new Set([...keys, ...trashKeys]).size, 9)
    await clearSynthetic({ ...fixture, root: originals }, [...keys, ...trashKeys])
    const directory = join(backupRoot, alpha.spaceId)
    const extra = (await readdir(directory)).filter(name => name !== files[0])
    assert.equal(extra.length, 1)
    const expiredCopy = join(directory, extra[0]!)
    assert.equal(await realpath(expiredCopy), expiredCopy)
    const expiredBytes = await readFile(expiredCopy)
    assert.equal(expiredBytes.length, next.job.bytes)
    assert.equal(digest(expiredBytes), next.job.sha256)
    await unlink(expiredCopy)
    await unlink(copy)
    assert.deepEqual(await readdir(join(originals, alpha.spaceId)), [])
    assert.deepEqual(await readdir(join(backupRoot, alpha.spaceId)), [])
    const checked = await post('预检备份', '/validate', 201)
    assert(Check(restoreValidated, checked.receipt))
    assert.equal(checked.receipt.packageBytes, bytes.length)
    assert.equal(checked.receipt.externalCount, checkedCopy.externalToCheck)
    assert.deepEqual(checked.receipt.warnings, checkedCopy.warnings)
    const externalWarning = page.getByRole('region', { name: '私有恢复' }).getByText(/2 个外链待复核/)
    await page.getByText('预检通过，目标空间为空。', { exact: true }).waitFor()
    await externalWarning.waitFor()
    assert(await button('确认恢复').isDisabled())
    await page.getByLabel(/确认目标为空空间/).check()
    const lost = await post('确认恢复', '', 201)
    assert(Check(restoreCompleted, lost.receipt))
    assert.deepEqual(lost.receipt.counts, checked.receipt.counts)
    await button('核实恢复结果').waitFor()
    await button('录入').click()
    await button('私有备份').click()
    const replay = await post('核实恢复结果', '', 201)
    assert.deepEqual(replay, lost)
    await page.getByText('恢复完成，已核验原件和关联。', { exact: true }).waitFor()
    await externalWarning.waitFor()
    async function read(path: string) {
      const result = await api.inject({ method: 'GET', url: '/api/v1/' + path, headers: { origin, cookie: alpha.cookie } })
      assert.equal(result.statusCode, 200)
      return result
    }
    const { items } = (await read('records')).json<{ items: RecordDetail[] }>()
    assert.equal(items.length, 1)
    const restored = items[0]!
    assert.notEqual(restored.recordId, note.recordId)
    assert.equal(restored.version, 2)
    assert.equal(restored.body, body)
    assert.deepEqual(restored.sourceRefs.map(ref => ref.version), [1, 1, 1])
    const history = (await read('records/' + restored.recordId + '/revisions'))
      .json<{ items: { version: number, snapshot: RecordDetail }[] }>()
    assert.deepEqual(history.items.map(r => [r.version, r.snapshot.body, r.snapshot.sourceRefs]),
      [[1, draft, restored.sourceRefs], [2, body, restored.sourceRefs]])
    const [binary, plain, pinned] = await Promise.all(restored.sourceRefs.map(async ref =>
      (await read('sources/' + ref.sourceId + '?version=' + ref.version)).json<SourceDetail>()))
    assert.deepEqual(plain!.source, text)
    assert.notEqual(pinned!.sourceId, external.sourceId)
    assert.deepEqual(pinned!.source, reference)
    assert.deepEqual(pinned!.files, [])
    const latest = (await read('sources/' + pinned!.sourceId)).json<SourceDetail>()
    assert.equal(latest.version, 2)
    assert.equal(latest.parentVersion, 1)
    assert.deepEqual(latest.source, marked)
    assert.deepEqual(latest.files, [])
    const restoredId = binary!.files[0]!.fileId
    assert.notEqual(restoredId, fileId)
    assert.deepEqual((await read('files/' + restoredId + '/content')).rawPayload, data)
    await rejectOtherSpace('records/' + restored.recordId)
    await rejectOtherSpace('sources/' + pinned!.sourceId + '?version=1')
    await rejectOtherSpace('files/' + restoredId + '/content')
    await checkRestoredCopy(fixture, originals, downloaded, first.job, decoded.inventory, lost.receipt, checkedCopy)
    console.log('PASS D07 issued Web copy and committed A13 readback agree; both external versions need review')
    assert.deepEqual(errors, [])
    console.log('PASS Edge refuses overwrite, restores from download, replays lost confirmation, reads exact data')

    await page.setViewportSize({ width: 390, height: 800 })
    await button('回收站').click()
    await button('记录').click()
    await bin.getByText(body, { exact: true }).waitFor()
    await button('查看影响').click()
    const recycled = await applyTrash('确认移入回收站', 201)
    trashKeys.push(recycled.key)
    assert.equal(recycled.data.target.id, restored.recordId)
    await page.getByText('已移入回收站。', { exact: true }).waitFor()
    await button('已回收').click()
    await button('核对清除影响').click()
    await button('继续核对').click()
    assert(await button('确认永久清除').isDisabled())
    await page.getByLabel(/我已了解永久删除无法恢复/).check()
    await button('取消').click()
    assert.equal((await read('trash')).json().items.length, 1)
    await button('核对清除影响').click()
    await button('继续核对').click()
    assert(await button('确认永久清除').isDisabled())
    await page.getByLabel(/我已了解永久删除无法恢复/).check()
    const purged = await applyTrash('确认永久清除', 200)
    trashKeys.push(purged.key)
    assert.deepEqual(purged.data, { trashId: recycled.data.trashId, target: recycled.data.target, purged: true })
    await button('重试原永久清除请求').waitFor()
    await button('录入').click()
    await button('回收站').click()
    assert.deepEqual(await applyTrash('重试原永久清除请求', 200), purged)
    await page.getByText('回收站为空。', { exact: true }).waitFor()
    assert.deepEqual((await read('records')).json().items, [])
    assert.deepEqual((await read('files/' + restoredId + '/content')).rawPayload, data)
    assert.deepEqual((await read('sources/' + plain!.sourceId)).json().source, text)
    assert.deepEqual((await read('sources/' + pinned!.sourceId)).json().source, marked)
    assert.deepEqual(errors, [])
    console.log('PASS Edge cancels then confirms a restored record purge, replays the lost receipt and retains all three sources')

    await page.setViewportSize({ width: 1366, height: 900 })
    const resumed = await resumePartial(page, storage, keys)
    const sent = (await read('records')).json<{ items: RecordDetail[] }>().items
    assert.equal(sent.length, 1)
    assert.equal(sent[0]!.recordId, resumed.id)
    assert.equal(sent[0]!.body, resumed.draft)
    assert.equal(sent[0]!.sourceRefs.length, 2)
    const refs = await Promise.all(sent[0]!.sourceRefs.map(async ref =>
      (await read('sources/' + ref.sourceId)).json<SourceDetail>()))
    const uploaded = refs.find(detail => detail.source.kind === 'managed')!.files[0]!
    assert.deepEqual((await read('files/' + uploaded.fileId + '/content')).rawPayload, resumed.payload)
    assert.deepEqual(errors, [])
    console.log('PASS Edge excludes the unsent draft, reports partial upload and retries to one complete record')
  } finally {
    try { await browser?.close() } finally {
      try { await api.close() } finally {
        try {
          await fixture.owner.query('DELETE FROM trash_entries WHERE space_id=$1', [fixture.alpha.spaceId])
          await clearSynthetic({ ...fixture, root: originals }, [...keys, ...trashKeys])
        } finally { await fixture.close() }
      }
    }
  }
}

const db = cluster('test', true)
if (!db.control('start')) throw new Error('Test cluster already in use')
try {
  await bootstrap(db)
  const root = await mkdtemp(join(tmpdir(), 'eln-backup-live-'))
  try { await run(await realpath(root)) } finally { await rm(root, { recursive: true, force: true }) }
} finally { db.control('stop') }
