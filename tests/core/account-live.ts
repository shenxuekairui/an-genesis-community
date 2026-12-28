import { fillPrivate } from './private-field.ts'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { expect, type Page } from '@playwright/test'
import type { Pool } from 'pg'
import { issueReset } from '../../server/src/identity/admin.ts'
import type { Credentials } from '../../contracts/identity.ts'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const loginPage = (page: Page) => button(page, '登录').waitFor()

export async function accountChecks(owner: Pool, issuer: Page, admin: Credentials,
  session: (width: number) => Promise<Page>, signIn: (page: Page, user: Credentials) => Promise<string>) {
  const other = await session(1366)
  await signIn(other, admin)
  await button(issuer, '刷新会话列表').click()
  await expect(issuer.locator('[data-session-current=true]')).toHaveCount(1)
  await button(issuer, '撤销会话').click()
  await button(issuer, '确认撤销会话').press('Enter')
  await expect(button(issuer, '撤销会话')).toHaveCount(0)
  await other.reload()
  await loginPage(other)
  await signIn(other, admin)
  console.log('PASS account: list, revoke peer, current session retained')

  const changed = { login: admin.login, password: randomUUID() }
  const change = async (old: string) => {
    await fillPrivate(issuer.locator('#account-change-old-password'), old)
    await fillPrivate(issuer.locator('#account-change-new-password'), changed.password)
    await button(issuer, '修改口令').click()
    await button(issuer, '确认修改口令并使全部会话失效').click()
  }
  const peer = await issuer.context().newPage()
  await peer.goto(issuer.url())
  await button(peer, '账号与会话').waitFor()
  await change(admin.password)
  await issuer.getByText(/请先保存编辑并关闭本浏览器/).waitFor()
  await peer.close()
  console.log('PASS account: password change blocked while another local tab can still edit')
  await change(randomUUID())
  await issuer.getByText(/当前口令核验未通过/).waitFor()
  await change(admin.password)
  await loginPage(issuer)
  await issuer.getByText(/口令已修改，请使用新口令/).waitFor()
  await other.reload()
  await loginPage(other)
  await signIn(other, changed)
  console.log('PASS account: rejected wrong password, confirmed change, old sessions invalidated')

  // The deployment operator issues a one-time code through the same operation as infra/local/account.
  const code = await issueReset(owner, admin.login)
  const next = { login: admin.login, password: randomUUID() }
  async function reset() {
    await button(issuer, '使用重置码').click()
    await fillPrivate(issuer.getByLabel('重置码', { exact: true }), code)
    await fillPrivate(issuer.getByLabel('新口令', { exact: true }), next.password)
    await button(issuer, '确认重置口令').click()
  }
  await reset()
  await issuer.getByText(/口令已重置，原会话已失效/).waitFor()
  await other.reload()
  await loginPage(other)
  await reset()
  await issuer.getByRole('alert').filter({ hasText: '重置令牌无效' }).waitFor()
  await button(issuer, '返回登录').click()
  // Lose only the reply to the first committed preferences write.
  await issuer.evaluate(() => {
    const original = window.fetch.bind(window)
    let drop = true
    window.fetch = async (input, init) => {
      const reply = await original(input, init)
      if (drop && reply.ok && init?.method === 'PATCH' && new URL(reply.url).pathname === '/api/v1/preferences') {
        drop = false
        window.fetch = original
        await reply.arrayBuffer()
        throw new TypeError('Network interrupted')
      }
      return reply
    }
  })
  await signIn(issuer, next)
  console.log('PASS account: reset from login, old cookie denied, single use')

  await button(issuer, '首页设置').click()
  await issuer.getByLabel('默认首页').selectOption('library')
  await button(issuer, '首页设置').click()
  await issuer.getByText(/请先保存或放弃首页修改/).waitFor()
  await expect(button(issuer, '重新读取设置')).toBeDisabled()
  await button(issuer, '保留草稿退出').click()
  await expect(issuer.getByLabel('默认首页')).toHaveValue('library')
  await button(issuer, '放弃首页修改').click()
  await expect(issuer.getByLabel('默认首页')).toHaveValue('workbench')
  await issuer.getByLabel('默认首页').selectOption('library')
  await issuer.getByLabel('固定每日记录').check()
  const saveHome = async (label: string) => {
    const [reply] = await Promise.all([
      issuer.waitForResponse(r => r.request().method() === 'PATCH' && new URL(r.url()).pathname === '/api/v1/preferences'),
      button(issuer, label).click(),
    ])
    assert.equal(reply.status(), 200)
    return reply.request()
  }
  const lost = await saveHome('保存首页设置')
  const replay = await saveHome('重试保存首页设置')
  const key = lost.headers()['idempotency-key']
  assert(key && key === replay.headers()['idempotency-key'])
  assert(replay.postData() === lost.postData())
  console.log('PASS account: real preferences reply lost, same operation and payload replayed')
  await issuer.getByText(/下次登录时打开所选首页/).waitFor()
  await issuer.reload()
  await issuer.getByTestId('catalog-workspace').waitFor()
  await button(issuer, '打开每日记录').waitFor()
  await button(issuer, '首页设置').click()
  await issuer.getByLabel('默认首页').selectOption('workbench')
  await button(issuer, '保存首页设置').click()
  await issuer.getByText(/下次登录时打开所选首页/).waitFor()
  console.log('PASS account: home and pin persisted across reload')

  await button(issuer, '录入').click()
  await issuer.locator('[data-capture-action="camera"]').click()
  const body = '仅本机保留的合成草稿'
  await issuer.getByLabel('文字说明或粘贴内容').fill(body)
  await button(issuer, '保存草稿').click()
  await issuer.getByText(/有 1 项未同步。退出时默认保留，清空需另行确认/).waitFor()
  await button(issuer, '保留草稿退出').click()
  await loginPage(issuer)
  await signIn(issuer, next)
  await button(issuer, '本机草稿').click()
  await expect(issuer.getByRole('button', { name: /草稿 .*版本/ })).toHaveCount(1)
  await button(issuer, '录入').click()
  await button(issuer, '账号与会话').click()
  const section = issuer.locator('[data-account-state="signed-in"]')
  await section.getByRole('button', { name: /退出登录.*未同步 1 项/ }).click()
  await button(issuer, '清空本机未传项并退出').click()
  await button(issuer, '返回上一步').click()
  await button(issuer, '清空本机未传项并退出').click()
  await button(issuer, '确认清空并退出').press('Enter')
  await loginPage(issuer)
  await issuer.getByText(/本机未传项已清除/).waitFor()
  await signIn(issuer, next)
  await button(issuer, '本机草稿').click()
  await issuer.getByText('当前账号在此浏览器还没有草稿。').waitFor()
  assert.equal(await issuer.getByRole('button', { name: /草稿 .*版本/ }).count(), 0)
  console.log('PASS account: keep, relogin, back out, confirm scoped clear, relogin')
}
