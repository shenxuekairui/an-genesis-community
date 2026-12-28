import { expect, type Locator, type Page } from '@playwright/test'

const original = '通用实验记录'
const revised = '合成恒温实验'
const renamed = '合成恒温实验复核版'
const button = (root: Page | Locator, name: string) => root.getByRole('button', { name, exact: true })
const panel = (page: Page) => page.getByRole('region', { name: '记录模板', exact: true })
const editor = (page: Page) => page.getByRole('region', { name: '修订记录模板', exact: true })
const dialog = (page: Page) => page.getByRole('dialog')
const input = (page: Page, name: string) => editor(page).getByRole('textbox', { name, exact: true })

async function open(page: Page) {
  await button(page.getByRole('navigation', { name: '实验手记' }), '记录模板').click()
  await expect(button(panel(page), '刷新列表')).toBeEnabled()
}

async function viewCopy(page: Page, title: string, removed = false) {
  const prefix = removed ? '查看已移除模板「' : '查看已安装模板「'
  await button(panel(page), prefix + title + '」').click()
  await expect(dialog(page)).toHaveAccessibleName(removed ? '已移除模板' : '已安装模板')
}

async function edit(page: Page) {
  await viewCopy(page, original)
  await button(dialog(page), '修订模板').click()
  await expect(input(page, '模板名称')).toHaveValue(original)
  await expect(input(page, '字段显示名称')).toHaveValue('实际控制温度')
  await expect(input(page, '显示单位')).toHaveValue('°C')
}

async function review(page: Page, title: string, version: number) {
  await button(editor(page), '核对修改').click()
  await expect(editor(page).getByText('将保存「' + title + '」第 ' + version + ' 版')).toBeVisible()
}

async function confirm(page: Page, title: string, version: number) {
  await button(editor(page), '确认保存新版').click()
  await expect(panel(page).getByRole('status')).toHaveText('已保存「' + title + '」第 ' + version + ' 版。')
  await expect(button(panel(page), '查看已安装模板「' + title + '」')).toBeEnabled()
}

async function snapshot(page: Page, title: string, version: number) {
  const view = dialog(page)
  await expect(view.getByRole('heading', { name: title, exact: true })).toBeVisible()
  await expect(view.getByText(new RegExp('^第 ' + version + ' 版 · 副本尾号 [a-f0-9]{8}$'))).toBeVisible()
  await view.getByText('执行与观察 · 3 个字段', { exact: true }).click()
  const field = view.locator('details[open] > div').filter({ hasText: version === 1 ? '实际控制温度' : '恒温读数' })
  await expect(field).toBeVisible()
  await expect(field.getByText('实际 · 数值 · ' + (version === 1 ? '°C' : 'K'), { exact: true })).toBeVisible()
  if (version < 3) {
    await expect(view).toHaveAccessibleName('历史版本')
    await expect(button(view, '修订模板')).toHaveCount(0)
    await expect(button(view, '移除模板')).toHaveCount(0)
  }
}

// Fresh signed-in sessions, no direct API calls. The second editor reviews v1
// before the first commits, so the stale write must be rejected at save time.
export async function starterRevisionChecks(first: Page, peer: Page, other: Page) {
  await open(first)
  await button(panel(first), '查看内置模板「' + original + '」').click()
  await button(dialog(first), '安装副本').click()
  await expect(panel(first).getByRole('status')).toHaveText('已安装「通用实验记录」，当前为第 1 版。')
  await open(peer)
  await edit(peer)
  await input(peer, '模板名称').fill(renamed)
  await review(peer, renamed, 2)

  await edit(first)
  await input(first, '模板名称').fill(revised)
  await input(first, '字段显示名称').fill('恒温读数')
  await input(first, '显示单位').fill('K')
  await review(first, revised, 2)
  await expect(editor(first).getByRole('region', { name: '确认修订' })).toContainText('实际控制温度（°C）')
  await confirm(first, revised, 2)

  await button(editor(peer), '确认保存新版').click()
  await expect(editor(peer).getByRole('alert')).toContainText('版本已变化，修改仍在')
  await expect(input(peer, '模板名称')).toHaveValue(renamed)
  await button(editor(peer), '对照最新版本').click()
  await expect(editor(peer).getByRole('region', { name: '最新版本' })).toContainText('恒温读数（K）')
  await button(editor(peer), '在新版上继续编辑').click()
  await expect(input(peer, '模板名称')).toHaveValue(renamed)
  await expect(input(peer, '字段显示名称')).toHaveValue('恒温读数')
  await expect(input(peer, '显示单位')).toHaveValue('K')
  await review(peer, renamed, 3)
  await confirm(peer, renamed, 3)
  console.log('PASS starters: revised field label and unit, stale editor kept only the intended title change')

  await open(other)
  await expect(panel(other).getByText(/这里还没有可用的模板/)).toBeVisible()
  await button(panel(first), '刷新列表').click()
  await viewCopy(first, renamed)
  await snapshot(first, renamed, 3)
  await button(dialog(first), '上一版').click()
  await snapshot(first, revised, 2)
  await button(dialog(first), '上一版').click()
  await snapshot(first, original, 1)
  await expect(button(dialog(first), '上一版')).toBeDisabled()
  await button(dialog(first), '下一版').click()
  await snapshot(first, revised, 2)
  await button(dialog(first), '下一版').click()
  await button(dialog(first), '移除模板').click()
  await button(dialog(first), '确认移除').click()
  await expect(panel(first).getByRole('status')).toContainText('已移除「' + renamed + '」')

  await button(panel(peer), '显示已移除模板').click()
  await viewCopy(peer, renamed, true)
  await expect(dialog(peer).getByText(/^第 4 版 · 副本尾号 [a-f0-9]{8} · 已移除$/)).toBeVisible()
  await expect(button(dialog(peer), '修订模板')).toHaveCount(0)
  for (const [title, version] of [[renamed, 3], [revised, 2], [original, 1]] as const) {
    await button(dialog(peer), '上一版').click()
    await snapshot(peer, title, version)
  }
  await button(dialog(peer), '关闭').click()
  await button(panel(other), '显示已移除模板').click()
  await expect(button(panel(other), '仅看可用模板')).toBeEnabled()
  await expect(panel(other).getByRole('region', { name: '已安装模板' }).getByRole('listitem')).toHaveCount(0)
  console.log('PASS starters: read-only versions 1–3 survive removal, original units and account isolation retained')
}
