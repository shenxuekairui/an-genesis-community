// Only bootstrap the first administrator and simulate the disaster outside the UI.
import { fillPrivate } from './private-field.ts'
import assert from 'node:assert/strict'
import { createHash, randomUUID, X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, expect, type Browser, type Page } from '@playwright/test'
import type { RecordDetail } from '../../contracts/records.ts'
import type { WorkflowDetail } from '../../contracts/workflows.ts'
import { cluster } from '../../infra/local/cluster.ts'
import { bootstrap } from '../../infra/local/database.ts'
import { localTls } from '../../infra/local/tls.ts'
import { buildWebResources } from '../../infra/local/web.ts'
import { serveWeb } from '../../server/src/platform/web-resources.ts'
import { fixedHost } from '../../server/src/platform/fixed-host.ts'
import { fixedRestartProbe } from './fixed-restart.ts'
import { trialTls, testHostname } from './fixed-test-tls.ts'
import { createDeployments } from '../../server/src/ai/deployments.ts'
import { secureApi } from '../../server/src/platform/secure-api.ts'
import { transaction } from '../../server/src/platform/database.ts'
import { identityFixture } from './identity-fixture.ts'
import { directoryChecks } from './directory-live.ts'
import { fidPathChecks, runMeasurementChecks } from './run-measurements-live.ts'
import { experimentPlanChecks } from './experiment-plan-live.ts'
import { sampleTraceChecks } from './sample-trace-live.ts'
import { workflowComputationChecks, workflowMethodChecks } from './workflow-method-live.ts'
import { catalogPathChecks } from './catalog-path-live.ts'
import { observationChecks } from './observation-live.ts'
import { reconnectChecks } from './reconnect-live.ts'
import { rowIntentReadingChecks, rowIntentRunChecks, rowIntentSampleChecks } from './row-intent-live.ts'
import { fieldConflictChecks } from './field-conflict-live.ts'
import { fieldsChecks } from './fields-live.ts'
import { structuredSearchChecks } from './structured-search-live.ts'
import { planChecks } from './plan-live.ts'
import { batchChecks } from './batch-live.ts'
import { batchSubmitChecks } from './batch-submit-live.ts'
import { sourceTraceChecks } from './source-trace-live.ts'
import { starterRevisionChecks } from './starter-revision-live.ts'
import { starterChecks } from './starter-live.ts'
import { sameNameFiles } from './same-name-files.ts'
import { fourItems } from './four-items.ts'
import { parts, paper, filename, caption, reviseAndRead, checkMarkdown } from './paper-path.ts'
import { accountChecks } from './account-live.ts'
import { restoreFirstPath } from './first-path-restore.ts'

const quick = process.argv.includes('--quick')
const question = '两组颜色变化如何比较'
let original: Buffer = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const post = (page: Page, path: string) => page.waitForResponse(r =>
  new URL(r.url()).pathname === '/api/v1/' + path && r.request().method() === 'POST')
const actor = () => ({ login: 'test-' + randomUUID(), password: randomUUID() })
async function signIn(page: Page, user: { login: string, password: string }, token?: string) {
  if (token) {
    await button(page, '领取邀请').click()
    await fillPrivate(page.getByLabel('邀请码', { exact: true }), token)
  }
  await fillPrivate(page.getByLabel('账号', { exact: true }), user.login)
  await fillPrivate(page.getByLabel('密码', { exact: true }), user.password)
  const [response] = await Promise.all([post(page, token ? 'invitations/claim' : 'sessions'),
    button(page, token ? '领取邀请并登录' : '登录').click()])
  assert(response.ok())
  await page.getByText('已准备离线页面', { exact: true }).waitFor()
  await page.locator('[data-capture-action="camera"]').waitFor()
  const session = await response.json()
  assert.equal(session.aiEnabled, false)
  return session.spaceId as string
}

async function capture(page: Page, recover?: () => Promise<string>) {
  const tabs = page.getByRole('navigation', { name: '移动端主导航' })
  assert.deepEqual(await tabs.getByRole('button').allTextContents(), ['工作台', '实验库', '添加', '查找', '更多'])
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await tabs.getByText('添加').click()
  await page.context().setOffline(true)
  await page.getByText('离线 · 请先保存本机', { exact: true }).waitFor()
  await page.getByLabel('文字说明或粘贴内容').fill(caption)
  await page.getByTestId('capture-files-input').setInputFiles({ name: filename, mimeType: 'image/png', buffer: original })
  await page.getByText(filename, { exact: true }).first().waitFor()
  await button(page, '保存草稿').click()
  await page.getByTestId('workspace-status-notice').filter({ hasText: '已收到本机草稿回执' }).waitFor()
  assert((await page.reload())?.fromServiceWorker())
  await button(page, '本机草稿').click()
  await page.getByRole('button', { name: /草稿 .*版本/ }).click()
  await page.getByText(filename, { exact: true }).first().waitFor()
  assert.equal(await page.getByLabel('文字说明或粘贴内容').inputValue(), caption)
  await page.context().setOffline(false)
  await button(page, '重新验证登录').click()
  await page.getByText('已准备离线页面', { exact: true }).waitFor()
  await button(page, '本机草稿').click()
  await page.getByRole('button', { name: /草稿 .*版本/ }).click()
  await page.getByText(filename, { exact: true }).first().waitFor()
  await button(page, '新建手记并同步').click()
  if (recover) return recover()
  const [reply] = await Promise.all([post(page, 'records'), button(page, '确认同步').click()])
  assert.equal(reply.status(), 201)
  await page.getByText('已核验记录和全部来源，可在来源库查看。', { exact: true }).waitFor()
  return (await reply.json()).recordId as string
}

async function recoverPhoto(page: Page) {
  await button(page, '来源库').click()
  const [response] = await Promise.all([
    page.waitForResponse(r => /\/sources\/[0-9a-f-]{36}(\?|$)/.test(r.url())),
    page.getByRole('region', { name: '来源库' }).getByRole('button', { name: /S1-07-双瓶颜色观察/ }).click(),
  ])
  const source = await response.json()
  const [file] = await Promise.all([
    page.waitForResponse(r => /\/files\/[^/]+\/content$/.test(r.url())),
    button(page, '查看原图').click(),
  ])
  assert.equal(file.status(), 200)
  assert.deepEqual(await file.body(), original)
  const picture = page.getByRole('img', { name: filename })
  const width = await picture.evaluate(async node => {
    const image = node as HTMLImageElement
    await image.decode()
    return image.naturalWidth
  })
  assert.equal(width, quick ? 1 : 784)
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('link', { name: '下载原图', exact: true }).click(),
  ])
  const digest = createHash('sha256').update(original).digest('hex')
  try {
    assert.equal(download.suggestedFilename(), 'an-genesis-' + digest.slice(0, 12) + '.png')
    assert.deepEqual(await readFile(await download.path()), original)
  } finally { await download.delete() }
  await page.keyboard.press('Escape')
  await expect(picture).toHaveCount(0)
  return { sourceId: String(source.sourceId), fileId: String(source.files[0].fileId) }
}

async function split(page: Page, parent: string, sourceId: string) {
  await button(page, '待整理').click()
  const catalog = page.getByTestId('catalog-workspace')
  const source = catalog.getByTestId('organize-source-select')
  const note = catalog.getByLabel('来源母记录（拆分目标）')
  const option = source.getByRole('option').filter({ hasText: filename })
  await source.selectOption({ label: (await option.textContent())!.trim() })
  const entry = note.getByRole('option').filter({ hasText: caption })
  await note.selectOption({ label: (await entry.textContent())!.trim() })
  assert.equal(await source.inputValue(), sourceId + '@1')
  assert.equal(await note.inputValue(), parent)
  await button(page, '添加拆分条目').click()
  await button(page, '添加拆分条目').click()
  for (const [i, text] of parts.entries()) {
    const suffix = '（条目 #' + (i + 1) + '）'
    await catalog.getByLabel('记录类型' + suffix).selectOption(i < 2 ? 'experiment' : 'discussion')
    if (i < 2) {
      await catalog.getByLabel('执行状态' + suffix).selectOption('ended')
      await catalog.getByText('确认条目 #' + (i + 1) + ' 已实际执行（计入运行次数）').click()
    }
    await catalog.getByTestId('split-part-' + i).locator('textarea').fill(text)
  }
  await expect(catalog.getByTestId('split-total-count')).toHaveText('3')
  await expect(catalog.getByTestId('split-counted-runs')).toHaveText('2')
  const [reply] = await Promise.all([post(page, 'record-commands'), button(page, '执行拆分').click()])
  assert.equal(reply.status(), 200)
  assert.equal((await reply.json()).items.length, 4)
  await catalog.getByText(/已拆分新建 3 条记录/).first().waitFor()
  await expect(catalog.getByTestId('catalog-run-count')).toContainText('独立运行：2')
  const search = page.getByRole('searchbox', { name: '全局查找', exact: true })
  await search.fill(parts[0]!)
  await search.press('Enter')
  await catalog.locator('[data-result-id]').filter({ hasText: parts[0]! }).first().waitFor()
  await button(page, '实验库').click()
  await catalog.getByRole('button', { name: /打开详情/ }).first().click()
  await catalog.getByLabel('自由正文', { exact: true }).waitFor()
  await page.getByRole('complementary', { name: '记录列表' }).waitFor()
}

async function flow(page: Page) {
  await button(page, '工作流').click()
  await page.getByLabel('研究问题', { exact: true }).fill(question)
  for (const part of parts) await page.getByRole('checkbox', { name: new RegExp(part) }).check()
  const discussion = page.getByLabel('第 3 步状态', { exact: true })
  await expect(discussion).toHaveValue('')
  await expect(button(page, '保存工作流')).toBeDisabled()
  await discussion.selectOption('done')
  const [created] = await Promise.all([post(page, 'workflows'), button(page, '保存工作流').click()])
  assert.equal(created.status(), 201)
  await reviseAndRead(page)
  await button(page, '预览导出').click()
  await page.getByText('3 条记录 · 3 个步骤 · 2 次实验', { exact: true }).waitFor()
  const [download] = await Promise.all([page.waitForEvent('download'), button(page, '确认导出 Markdown').click()])
  assert.match(download.suggestedFilename(), /\.md$/)
  const outside = new TextDecoder('utf-8', { fatal: true }).decode(await readFile(await download.path()))
  assert(outside.includes(question))
  await checkMarkdown(outside)
  await download.delete()
  return (await created.json()).workflowId as string
}

// These are read-only cross-checks against the logged-in browser's actual cookies.
async function verify(page: Page, sourceId: string) {
  const data = await page.evaluate(async () => {
    const read = async (path: string) => {
      const result = await fetch('/api/v1/' + path, { cache: 'no-store' })
      if (!result.ok) throw new Error('Read-back failed')
      return result.json()
    }
    const records = await read('records') as { items: RecordDetail[], distinctRunCount: number }
    const list = await read('workflows')
    if (list.items.length !== 1) throw new Error('Expected one workflow')
    const initial = await read('workflows/' + list.items[0].workflowId + '?version=1') as WorkflowDetail
    return { records, initial, flow: await read('workflows/' + list.items[0].workflowId) as WorkflowDetail }
  })
  assert.equal(data.records.items.length, 4)
  assert.equal(data.records.distinctRunCount, 2)
  assert.equal(data.flow.steps.length, 3)
  assert.equal(data.flow.question, question)
  const rows = parts.map(text => data.records.items.find(r => r.body === text)!)
  assert.deepEqual(rows.map(r => r.kind), ['experiment', 'experiment', 'discussion'])
  assert.equal(new Set(rows.filter(r => r.runId).map(r => r.runId)).size, 2)
  assert(rows.every(row => row.sourceRefs.some(ref => ref.sourceId === sourceId)))
  assert(data.records.items.some(r => r.body === caption && r.sourceRefs.some(ref => ref.sourceId === sourceId)))
  const pins = rows.map(({ recordId, version }) => [{ recordId, version }])
  assert.equal(data.flow.version, 2)
  assert.equal(data.initial.version, 1)
  assert.deepEqual(data.initial.steps.map(step => step.recordRefs), pins)
  assert.deepEqual(data.flow.steps.map(step => step.recordRefs), [pins[1], pins[0], pins[2]])
  assert.deepEqual(data.flow.steps.map(step => step.id), [data.initial.steps[1]!.id, data.initial.steps[0]!.id, data.initial.steps[2]!.id])
  assert.equal(data.flow.steps[2]!.state, 'done')
  return data.flow.workflowId
}

async function run(root: string) {
  const socket = createServer().listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const address = socket.address()
  socket.close()
  await once(socket, 'close')
  assert(address && typeof address !== 'string')
  const port = address.port
  const fixed = process.argv.includes('--fixed-loopback')
  const origin = 'https://' + (fixed ? testHostname : 'localhost') + ':' + port
  const instanceId = randomUUID()
  const tls = fixed ? trialTls() : localTls('test')
  const resources = await buildWebResources()
  const key = new X509Certificate(tls.cert).publicKey.export({ type: 'spki', format: 'der' })
  const pin = createHash('sha256').update(key).digest('base64')
  const backupRoot = join(root, 'backups')
  const originals = join(root, 'originals')
  const restore = { uploadRoot: join(root, 'upload'), stagingRoot: join(root, 'staging'),
    journalRoot: join(root, 'journal'), quotaBytes: 4194304 }
  for (const dir of [backupRoot, originals, restore.uploadRoot, restore.stagingRoot, restore.journalRoot]) await mkdir(dir)
  const fixture = await identityFixture()
  const checkSpaces: string[] = []
  const metadataSpaces: string[] = []
  const { pool, limits, admin } = fixture
  const deployments = createDeployments([])
  assert.deepEqual(deployments.list().items, [])
  const settings = { pool, limits, storage: { root: originals, quotaBytes: 4194304, freeReserveBytes: 0, maxFileBytes: 1048576 }, origin,
    backup: { backupRoot, limits: { maxPackedBytes: 1048576, maxExpandedBytes: 1048576,
      maxEntries: 128, maxManifestBytes: 524288 }, quotaBytes: 4194304, restore } }
  let browser: Browser | undefined
  const errors: string[] = []
  const failures: string[] = []
  const restart = fixed ? fixedRestartProbe() : undefined
  function makeServer() {
    const app = fixed ? fixedHost({ ...settings, instanceId }, tls, resources) : secureApi({ ...settings, deployments }, tls)
    restart?.install(app)
    if (!fixed) serveWeb(app, instanceId, resources)
    app.addHook('onRequest', async req => {
      if (/^\/api\/v1\/(ai|jobs|models)\b/.test(req.url)) errors.push('Unexpected model request')
    })
    return app
  }
  let api: ReturnType<typeof secureApi> | undefined
  async function stop() {
    await api?.close()
    api = undefined
  }
  async function start() {
    await stop()
    api = makeServer()
    await api.listen({ host: '127.0.0.1', port })
    if (fixed) {
      const headers = { host: new URL(origin).host }
      const reply = await api.inject({ url: '/web-instance', headers })
      assert.equal(reply.statusCode, 200)
      assert.equal(reply.body, instanceId)
      assert.equal(reply.headers['cache-control'], 'no-store')
    }
  }
  async function invite(issuer: Page) {
    const send = button(issuer, '签发一次性邀请')
    await expect(issuer.locator('#account-invite-days')).toHaveValue('7')
    const [result] = await Promise.all([post(issuer, 'invitations'), send.click()])
    assert.equal(result.request().postDataJSON().expiresInDays, 7)
    assert.equal(result.status(), 201)
    const receipt = issuer.getByRole('region', { name: '一次性邀请令牌明文回执' })
    await expect(send).toBeEnabled()
    const value = await receipt.locator('code').innerText()
    assert(value.length === 43 && value === (await result.json()).token)
    return value
  }
  async function rejected(token: string) {
    const page = await session(1366)
    const user = actor()
    await button(page, '领取邀请').click()
    await fillPrivate(page.getByLabel('邀请码', { exact: true }), token)
    await fillPrivate(page.getByLabel('账号', { exact: true }), user.login)
    await fillPrivate(page.getByLabel('密码', { exact: true }), user.password)
    const [reply] = await Promise.all([post(page, 'invitations/claim'), button(page, '领取邀请并登录').click()])
    assert.equal(reply.status(), 400)
    await page.getByRole('alert').filter({ hasText: '邀请令牌无效' }).waitFor()
    assert(!await page.getByLabel('邀请码', { exact: true }).inputValue())
    await page.context().close()
  }
  async function session(width: number) {
    const context = await browser!.newContext({ viewport: { width, height: 900 }, acceptDownloads: true })
    context.setDefaultTimeout(10000)
    const page = await context.newPage()
    page.on('pageerror', err => errors.push(err.name))
    page.on('response', r => {
      if (r.status() >= 400) failures.push(r.status() + ' ' + new URL(r.url()).pathname.replace(/[0-9a-f-]{36}/g, ':id'))
    })
    await page.goto(origin)
    return page
  }
  try {
    await start()
    const args = ['--ignore-certificate-errors-spki-list=' + pin]
    if (fixed) args.push('--no-proxy-server', '--host-resolver-rules=MAP ' + testHostname + ' 127.0.0.1')
    browser = await chromium.launch({ channel: 'msedge', args })
    const issuer = await session(1366)
    const adminSpace = await signIn(issuer, admin)
    await button(issuer, '账号与会话').click()
    if (process.argv.includes('--accounts')) {
      await accountChecks(fixture.owner, issuer, admin, session, signIn)
      assert.deepEqual(errors, [])
      return
    }
    await issuer.context().setOffline(true)
    await issuer.getByText('离线 · 请先保存本机', { exact: true }).waitFor()
    await button(issuer, '签发一次性邀请').click()
    await issuer.getByText('请联网后签发邀请。').waitFor()
    await issuer.context().setOffline(false)
    await issuer.getByText('已准备离线页面', { exact: true }).waitFor()
    const checks = [
      ['--directory', (first: Page, peer: Page, other: Page) => directoryChecks(root, first, peer, other), []],
      ['--fid-path', fidPathChecks, []],
      ['--run-measurements', runMeasurementChecks, ['409 /api/v1/run-samples']],
      ['--experiment-plan', experimentPlanChecks, []],
      ['--plans', planChecks, []],
      ['--workflow-method', workflowMethodChecks, ['409 /api/v1/workflows/:id']],
      ['--workflow-computation', workflowComputationChecks, []],
      ['--row-runs', rowIntentRunChecks, []],
      ['--row-samples', rowIntentSampleChecks, []],
      ['--row-readings', rowIntentReadingChecks, []],
      ['--catalog-path', catalogPathChecks, []],
      ['--observation', (first: Page, peer: Page, other: Page) => observationChecks(root, first, peer, other), []],
      ['--reconnect', reconnectChecks, []],
      ['--fields', fieldsChecks, []],
      // One initial refusal and a second sequence where the preview itself becomes stale.
      ['--field-conflict', fieldConflictChecks, Array<string>(3).fill('409 /api/v1/records/:id')],
      ['--structured-search', structuredSearchChecks, []],
      ['--samples', sampleTraceChecks, ['409 /api/v1/sample-events']],
      ['--starter-revisions', starterRevisionChecks, ['409 /api/v1/record-templates']],
      ['--batch-preview', batchChecks, []],
      ['--batch-submit', batchSubmitChecks, []],
      ['--source-trace', sourceTraceChecks, []],
      ['--starters', starterChecks, ['409 /api/v1/record-templates']],
    ] as const
    const selected = checks.filter(([flag]) => process.argv.includes('--structured') || process.argv.includes(flag))
    // Respect the real invitation and claim limits (20 per minute). Count
    // completed enrollments so a slow claim cannot move into a later window.
    const enrolledAt: number[] = []
    async function enroll(page: Page, user: ReturnType<typeof actor>) {
      const prior = enrolledAt.at(-20)
      if (prior !== undefined) {
        const wait = prior + 61_000 - performance.now()
        if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait))
      }
      const space = await signIn(page, user, await invite(issuer))
      enrolledAt.push(performance.now())
      return space
    }
    for (const [flag, check, expected] of selected) {
      const first = await session(1366)
      const user = actor()
      const memberSpace = await enroll(first, user)
      assert.notEqual(memberSpace, adminSpace)
      const peer = await session(1366)
      assert.equal(await signIn(peer, user), memberSpace)
      const other = await session(1366)
      const otherSpace = await enroll(other, actor())
      assert(otherSpace && otherSpace !== memberSpace && otherSpace !== adminSpace)
      assert(!checkSpaces.includes(memberSpace) && !checkSpaces.includes(otherSpace))
      checkSpaces.push(memberSpace, otherSpace)
      if (flag === '--directory' || flag === '--source-trace' || flag === '--observation') metadataSpaces.push(memberSpace)
      const start = failures.length
      await check(first, peer, other)
      await Promise.all([first, peer, other].map(page => page.context().close()))
      assert.deepEqual(errors, [], flag)
      assert.deepEqual(failures.slice(start), expected, flag)
      console.log('PASS structured', flag)
    }
    if (selected.length) return
    if (process.argv.includes('--same-name-files')) {
      const member = await session(1366)
      const user = actor()
      const space = await signIn(member, user, await invite(issuer))
      assert.notEqual(space, adminSpace)
      const desktop = await session(1366)
      assert.equal(await signIn(desktop, user), space)
      await sameNameFiles(member, desktop)
      assert.deepEqual(errors, [])
      return
    }
    if (process.argv.includes('--four-items')) {
      const member = await session(1366)
      assert.notEqual(await signIn(member, actor(), await invite(issuer)), adminSpace)
      await fourItems(member)
      assert.deepEqual(errors, [])
      return
    }
    if (!quick) original = await paper(browser)
    const revoked = await invite(issuer)
    await button(issuer, '私有备份').click()
    await expect(issuer.locator('[data-account-state="signed-in"]')).toHaveCount(0)
    await button(issuer, '录入').click()
    await button(issuer, '账号与会话').click()
    await expect(issuer.getByRole('region', { name: '一次性邀请令牌明文回执' })).toHaveCount(0)
    await button(issuer, '撤销邀请').click()
    await button(issuer, '确认撤销邀请').press('Enter')
    await issuer.getByText(/已撤销所选邀请/).waitFor()
    await expect(issuer.getByRole('region', { name: '一次性邀请令牌明文回执' })).toHaveCount(0)
    await rejected(revoked)
    const user = actor()
    const token = await invite(issuer)
    await button(issuer, '我已保存，清除明文显示').click()
    const phone = await session(390)
    const spaceId = await signIn(phone, user, token)
    await rejected(token)
    await button(issuer, '刷新邀请状态').click()
    await expect(issuer.locator('[data-invitation-status="claimed"]')).toHaveCount(1)
    await expect(issuer.locator('[data-invitation-status="revoked"]')).toHaveCount(1)
    await phone.setViewportSize({ width: 1366, height: 900 })
    await button(phone, '账号与会话').click()
    await phone.getByText(/当前为普通成员账号/).waitFor()
    await expect(button(phone, '签发一次性邀请')).toHaveCount(0)
    await button(phone, '返回工作台').click()
    await button(phone, '来源库').click()
    await phone.getByText('本页暂无来源。').waitFor()
    await button(phone, '录入').click()
    await phone.setViewportSize({ width: 390, height: 900 })
    assert(spaceId && spaceId !== adminSpace)
    console.log('PASS 1 administrator UI, offline feedback, revoke, claim once, private empty A, no model deployments')
    const parent = await capture(phone, restart && (() => restart.recover(phone, stop, start)))
    await phone.context().close()
    console.log('PASS 2 offline save, cold reload and sync')
    if (fixed) {
      await start()
      console.log('PASS fixed synthetic origin, same instance after HTTPS host restart on loopback')
    }
    const desktop = await session(1366)
    assert.equal(await signIn(desktop, user), spaceId)
    const photo = await recoverPhoto(desktop)
    console.log('PASS 3 second session, same original bytes and decoded image')
    await split(desktop, parent, photo.sourceId)
    console.log('PASS 4 two experiments, discussion, global search and desktop list/detail')
    const id = await flow(desktop)
    assert.equal(await verify(desktop, photo.sourceId), id)
    console.log('PASS 5 two versions, reordered pins, reason, gaps, confirmed task and external UTF-8 Markdown')
    await restoreFirstPath(desktop, fixture, originals, spaceId, async () => {
      await desktop.reload()
      await desktop.getByText('已准备离线页面', { exact: true }).waitFor()
      const restored = await recoverPhoto(desktop)
      assert.notEqual(restored.fileId, photo.fileId)
      assert.notEqual(restored.sourceId, photo.sourceId)
      const newId = await verify(desktop, restored.sourceId)
      assert.notEqual(newId, id)
      await button(desktop, '工作流').click()
      await desktop.getByRole('button', { name: new RegExp(question) }).click()
      await button(desktop, '预览导出').waitFor()
      console.log('PASS 6 empty-space restore, remapped workflow pins and identical original')
      await button(desktop, '保留草稿退出').click()
      await button(desktop, '登录').waitFor()
      assert.notEqual(await signIn(desktop, actor(), await invite(issuer)), spaceId)
      await button(desktop, '来源库').click()
      await desktop.getByText('本页暂无来源。').waitFor()
      await button(desktop, '工作流').click()
      await desktop.getByText('还没有保存的工作流。').waitFor()
      const denied = await desktop.evaluate(async paths => Promise.all(paths.map(async path => {
        const response = await fetch('/api/v1/' + path, { cache: 'no-store' })
        return response.status
      })), ['files/' + restored.fileId + '/content', 'sources/' + restored.sourceId, 'workflows/' + newId])
      assert(denied.every(status => status === 403 || status === 404))
      assert.deepEqual(errors, [])
      console.log('PASS 7 B isolated after same-browser switch, no AI traffic or page errors')
    })
  } catch (cause) {
    console.error('Unexpected responses', failures, errors)
    throw cause
  } finally {
    try { await browser?.close() } finally {
      try {
        await api?.close()
        if (checkSpaces.length) await transaction(fixture.owner, async db => {
          // Only the new pair of members per check. Nonempty B tables
          // deliberately block the next test reset's downgrade migrations.
          const { rowCount } = await db.query(
            "SELECT 1 FROM users WHERE space_id=ANY($1::uuid[]) AND login ~ '^test-[0-9a-f-]{36}$'", [checkSpaces])
          assert.equal(rowCount, checkSpaces.length)
          // Only these synthetic cases own relative paths, capture times or missing markers.
          // Release the fixture in FK order before the next 022/021 downgrade.
          for (const space of metadataSpaces) {
            assert(checkSpaces.includes(space))
            for (const table of ['measurements', 'record_sources', 'record_links', 'revisions', 'records',
              'source_files', 'files', 'source_versions', 'sources']) {
              await db.query('DELETE FROM ' + table + ' WHERE space_id=$1', [space])
            }
          }
          await db.query('UPDATE revisions SET field_bindings=NULL WHERE space_id=ANY($1::uuid[]) AND field_bindings IS NOT NULL',
            [checkSpaces])
          // Release only this run's synthetic batch receipts and their deferred FK pairs.
          await db.query(`DELETE FROM operations o USING batch_groups g
            WHERE (o.space_id,o.operation_id)=(g.space_id,g.operation_id)
              AND g.space_id=ANY($1::uuid[]) AND o.route='POST /api/v1/batches'`, [checkSpaces])
          await db.query(`DELETE FROM operations o USING batch_compensations c
            WHERE (o.space_id,o.operation_id)=(c.space_id,c.operation_id)
              AND c.space_id=ANY($1::uuid[]) AND o.route='POST /api/v1/batches/undo'`, [checkSpaces])
          for (const table of ['structured_views', 'batch_compensations', 'batch_rows', 'batch_groups', 'analysis_events', 'measurements', 'run_samples',
            'template_versions', 'field_versions', 'sample_parents', 'sample_states', 'sample_events']) {
            await db.query('DELETE FROM ' + table + ' WHERE space_id=ANY($1::uuid[])', [checkSpaces])
          }
        })
      } finally { await fixture.close() }
    }
  }
}

const db = cluster('test', true)
if (!db.control('start')) throw new Error('Test cluster already in use')
try {
  await bootstrap(db)
  const root = await mkdtemp(join(tmpdir(), 'eln-first-path-'))
  try { await run(await realpath(root)) } finally { await rm(root, { recursive: true, force: true }) }
} finally { db.control('stop') }
