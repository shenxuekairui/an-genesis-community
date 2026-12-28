import assert from 'node:assert/strict'
import type { Page } from '@playwright/test'
import { Check } from '@sinclair/typebox/value'
import { session } from '../../contracts/core.ts'
import { id } from '../../contracts/identity.ts'
import { backupReady, restoreValidated, type BackupReady } from '../../contracts/recovery.ts'
import { maxBackupBytes } from '../../contracts/restore-upload.ts'
import { digest } from './cold-pair-port.ts'
import { fillPrivate } from './private-field.ts'

// Pause delivery to the session client only after Edge has read the real 201.
// Leave the request, AbortSignal, response bytes and parsed value untouched.
function holdFirstResult(page: Page, endpoint: string) {
  return page.evaluateHandle(url => {
    const read = Response.prototype.json
    let held = false
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    Response.prototype.json = async function (this: Response) {
      if (this.url !== url || this.status !== 201) return read.call(this)
      Response.prototype.json = read
      const result = await read.call(this)
      held = true
      await gate
      return result
    }
    return { held: () => held, release }
  }, endpoint)
}

export async function cancelInWeb(page: Page, origin: string, user: { login: string, password: string },
  buffer: Buffer, job: BackupReady, spaceId: string) {
  const api = origin + '/api/v1/'
  const endpoint = api + 'restores/validate'
  let stage = '检查隔离入口'
  try {
    const target = new URL(origin)
    assert(origin === target.origin && target.protocol === 'https:' && target.hostname === 'localhost')
    assert(Check(backupReady, job) && job.bytes <= maxBackupBytes)
    assert(buffer.length === job.bytes && digest(buffer) === job.sha256)

    // Keep the guard in force until the isolated host closes this page.
    const calls: string[] = []
    page.on('request', request => {
      const url = request.url()
      if (url.startsWith(api + 'restores') || url.startsWith(api + 'backups')) {
        calls.push(url === endpoint && request.method() === 'POST' ? 'validate' : 'unexpected')
      }
    })
    await page.route(url => url.origin === origin && url.pathname.startsWith('/api/v1/restores') &&
      url.href !== endpoint, route => route.abort('blockedbyclient'))

    stage = '普通成员登录并核对 AI 关闭'
    await page.goto(origin)
    assert(new URL(page.url()).origin === origin)
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    await fillPrivate(page.getByLabel('账号', { exact: true }), user.login)
    await fillPrivate(page.getByLabel('密码', { exact: true }), user.password)
    const [login] = await Promise.all([
      page.waitForResponse(r => r.url() === api + 'sessions' && r.request().method() === 'POST'),
      button('登录').click(),
    ])
    assert(login.status() === 200 && login.headers()['cache-control'] === 'no-store')
    const signed: unknown = await login.json()
    assert(Check(session, signed) && signed.spaceId === spaceId && !signed.canInvite && !signed.aiEnabled)
    await page.getByText('已准备离线页面', { exact: true }).waitFor()

    stage = '选择同账号签发的私有备份'
    await button('私有备份').click()
    const panel = page.getByRole('region', { name: '私有恢复', exact: true })
    const file = panel.getByLabel('选择私有备份包', { exact: true })
    const validate = panel.getByRole('button', { name: '预检备份', exact: true })
    const cancel = panel.getByRole('button', { name: '取消预检', exact: true })
    const confirm = panel.getByRole('button', { name: '确认恢复', exact: true })
    const consent = panel.getByRole('checkbox', { name: /确认目标为空空间/ })
    const ready = panel.getByText('预检通过，目标空间为空。', { exact: true })
    assert(await validate.isDisabled())
    await file.setInputFiles({ name: 'synthetic.elnbackup', mimeType: 'application/octet-stream', buffer })
    assert.deepEqual(calls, [])

    async function preflight() {
      const [response] = await Promise.all([
        page.waitForResponse(r => r.url() === endpoint && r.request().method() === 'POST'),
        validate.click(),
      ])
      assert(response.status() === 201 && response.headers()['cache-control'] === 'no-store')
      assert(await response.request().headerValue('x-backup-sha256') === job.sha256)
      const key = await response.request().headerValue('idempotency-key')
      assert(Check(id, key))
      const ticket: unknown = await response.json()
      assert(Check(restoreValidated, ticket) && ticket.packageBytes === job.bytes)
      assert(ticket.counts.files === 1 && ticket.counts.external === 1 && ticket.externalCount === 1)
      assert.deepEqual(ticket.warnings, ['EXTERNAL_FILES_NEED_REVIEW'])
      return { key, ticket }
    }

    async function selecting() {
      assert(await file.isEnabled() && await validate.isEnabled())
      assert.equal(await cancel.count(), 0)
      assert.equal(await panel.getByRole('alert').count(), 0)
      assert.equal(await ready.count(), 0)
      assert.equal(await consent.count(), 0)
      assert.equal(await confirm.count(), 0)
      assert.deepEqual(calls, ['validate'])
    }

    stage = '首次预检已签发，页面仍在等待'
    const gate = await holdFirstResult(page, endpoint)
    const first = await preflight()
    await page.waitForFunction(handle => handle.held(), gate)
    await panel.getByText('正在预检备份包，尚未恢复。', { exact: true }).waitFor()
    assert(await validate.isDisabled())
    assert.equal(await confirm.count(), 0)

    stage = '前台取消预检并回到选择页'
    await cancel.click()
    await selecting()
    stage = '放行迟到回执后仍无确认入口'
    await gate.evaluate(handle => {
      handle.release()
      return new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
    })
    await gate.dispose()
    await selecting()

    stage = '同包重新预检须重新确认'
    const next = await preflight()
    assert(next.key !== first.key && next.ticket.validationId !== first.ticket.validationId)
    assert.deepEqual(next.ticket.counts, first.ticket.counts)
    await ready.waitFor()
    assert(await panel.locator('time').getAttribute('datetime') === next.ticket.expiresAt)
    assert(await consent.isVisible() && !await consent.isChecked())
    assert(await confirm.isVisible() && await confirm.isDisabled())
    assert.deepEqual(calls, ['validate', 'validate'])
  } catch {
    throw new Error('Windows 私有备份取消演练未通过，阶段为' + stage)
  }
}
