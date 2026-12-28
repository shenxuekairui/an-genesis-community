import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import type { Locator, Page, Request } from '@playwright/test'
import { Check } from '@sinclair/typebox/value'
import { session } from '../../contracts/core.ts'
import {
  backupReady, restoreCompleted, restoreStartRequest, restoreValidated, type BackupReady, type RestoreCompleted,
} from '../../contracts/recovery.ts'
import { maxBackupBytes } from '../../contracts/restore-upload.ts'
import { fillPrivate } from './private-field.ts'

// The cold host owns the isolated origin, empty browser context and synthetic
// package. Observe the actual page requests without intercepting or replaying them.
export async function restoreInWeb(page: Page, origin: string, user: { login: string, password: string },
  backupPath: string, job: BackupReady, spaceId: string): Promise<RestoreCompleted> {
  let stage = '检查隔离入口'
  const api = origin + '/api/v1/'
  const calls: string[] = []
  function observe(request: Request) {
    const url = request.url()
    if (url.startsWith(api + 'backups') || url.startsWith(api + 'restores')) {
      calls.push(url === api + 'restores/validate' ? 'validate' : url === api + 'restores' ? 'restore' : 'unexpected')
    }
  }

  async function post(button: Locator, path: string, status: number) {
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url() === api + path && r.request().method() === 'POST'),
      button.click(),
    ])
    if (response.status() !== status) {
      stage += '（HTTP ' + response.status() + '）'
      throw new Error()
    }
    assert.equal(response.headers()['cache-control'], 'no-store')
    return response
  }

  page.on('request', observe)
  try {
    const target = new URL(origin)
    assert(origin === target.origin && target.protocol === 'https:')
    assert(['localhost', '127.0.0.1', '[::1]'].includes(target.hostname) || target.hostname.endsWith('.test'))
    assert(Check(backupReady, job) && job.bytes <= maxBackupBytes)
    await page.goto(origin)
    assert.equal(new URL(page.url()).origin, origin)
    stage = '普通成员登录并核对 AI 关闭'
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    await fillPrivate(page.getByLabel('账号', { exact: true }), user.login)
    await fillPrivate(page.getByLabel('密码', { exact: true }), user.password)
    const signed: unknown = await (await post(button('登录'), 'sessions', 200)).json()
    assert(Check(session, signed) && signed.spaceId === spaceId && !signed.canInvite && !signed.aiEnabled)
    await page.getByText('已准备离线页面', { exact: true }).waitFor()

    stage = '核对并选择指定备份'
    await button('私有备份').click()
    const panel = page.getByRole('region', { name: '私有恢复', exact: true })
    const confirm = panel.getByRole('button', { name: '确认恢复', exact: true })
    const validate = panel.getByRole('button', { name: '预检备份', exact: true })
    assert(await validate.isDisabled())
    const file = await lstat(backupPath)
    assert(file.isFile() && file.size === job.bytes)
    // Select exactly the bytes checked here, without exposing the host path.
    const buffer = await readFile(backupPath)
    assert(buffer.length === job.bytes && createHash('sha256').update(buffer).digest('hex') === job.sha256)
    await panel.getByLabel('选择私有备份包', { exact: true }).setInputFiles({
      name: 'synthetic.elnbackup', mimeType: 'application/octet-stream', buffer,
    })
    assert.equal(await confirm.count(), 0)
    assert.deepEqual(calls, [])

    stage = '核对空空间预检和原件、外链数量'
    const validation = await post(validate, 'restores/validate', 201)
    assert(await validation.request().headerValue('x-backup-sha256') === job.sha256)
    const ticket: unknown = await validation.json()
    assert(Check(restoreValidated, ticket) && ticket.packageBytes === job.bytes)
    const { objects, versions, files, links, external } = ticket.counts
    assert(files === 1 && external === 1 && ticket.externalCount === 1)
    assert.deepEqual(ticket.warnings, ['EXTERNAL_FILES_NEED_REVIEW'])
    const summary = objects + ' 个对象 · ' + versions + ' 个版本 · ' + files + ' 份原件 · ' +
      links + ' 个关联 · ' + external + ' 个外链待复核'
    await panel.getByText('预检通过，目标空间为空。', { exact: true }).waitFor()
    await panel.getByText(summary, { exact: true }).waitFor()
    const consent = panel.getByRole('checkbox', { name: /确认目标为空空间/ })
    assert.equal(await consent.isChecked(), false)
    assert(await confirm.isDisabled())
    await consent.check()
    assert(await consent.isChecked())
    assert.deepEqual(calls, ['validate'])

    stage = '明确确认并核对同一预检回执'
    const response = await post(confirm, 'restores', 201)
    const command: unknown = response.request().postDataJSON()
    assert(Check(restoreStartRequest, command) && command.validationId === ticket.validationId)
    const result: unknown = await response.json()
    assert(Check(restoreCompleted, result))
    assert.deepEqual(result.counts, ticket.counts)
    assert(result.verifiedFiles === 1 && result.externalToCheck === 1 && result.remapped === objects + files)
    stage = '核对恢复完成页面'
    await panel.getByText('恢复完成，已核验原件和关联。', { exact: true }).waitFor()
    await panel.getByRole('status').getByText(summary, { exact: true }).waitFor()
    assert.deepEqual(calls, ['validate', 'restore'])
    return result
  } catch {
    // Browser diagnostics and file errors can include values or local paths.
    throw new Error('AC31 网页冷恢复未通过，阶段为' + stage)
  } finally {
    page.off('request', observe)
  }
}
