import { expect, type Locator, type Page } from '@playwright/test'

const general = '通用实验记录'
const blank = '空白记录模板'
const button = (root: Page | Locator, name: string) => root.getByRole('button', { name, exact: true })
const panel = (page: Page) => page.getByRole('region', { name: '记录模板', exact: true })
const installed = (page: Page) => panel(page).getByRole('region', { name: '已安装模板', exact: true })
const catalog = (page: Page) => panel(page).getByRole('region', { name: '内置模板', exact: true })
const dialog = (page: Page) => page.getByRole('dialog')

async function open(page: Page) {
  const nav = page.getByRole('navigation', { name: '实验手记', exact: true })
  await button(nav, '记录模板').click()
  await expect(panel(page)).toBeVisible()
  await expect(button(installed(page), '刷新列表')).toBeEnabled()
  await expect(catalog(page).getByRole('listitem')).toHaveCount(6)
}

async function empty(page: Page) {
  await expect(installed(page).getByText('这里还没有可用的模板。可从下方查看并安装内置模板。')).toBeVisible()
  await expect(installed(page).getByRole('listitem')).toHaveCount(0)
}

async function preview(page: Page, title: string) {
  await button(catalog(page), '查看内置模板「' + title + '」').click()
  const view = dialog(page)
  await expect(view).toHaveAccessibleName('内置模板预览')
  await expect(view.getByRole('heading', { name: title, exact: true })).toBeVisible()
  await expect(view.getByText('每次安装都会创建一份新的独立副本。')).toBeVisible()
  return view
}

async function blankPreview(page: Page) {
  await expect(dialog(page).getByText('空白模板，没有预设模块或字段。')).toBeVisible()
  await expect(dialog(page).locator('details')).toHaveCount(0)
}

async function experimentStructure(view: Locator) {
  await expect(view.getByText('批量录入时，每行代表一次运行。')).toBeVisible()
  for (const section of ['方案与假设 · 3 个字段', '执行与观察 · 3 个字段', '结果与解释 · 2 个字段']) {
    await view.getByText(section, { exact: true }).click()
  }
  const fields = view.locator('details[open] > div')
  await expect(fields).toHaveCount(8)
  for (const [label, description, hint] of [
    ['实验假设', '假设 · 文本', '留空表示暂未填写'],
    ['方案类型', '计划 · 单选 · 常规流程、对照验证、参数探索、复现核查', '不预设默认选项'],
    ['计划开始时间', '计划 · 日期时间', '留空表示未排期'],
    ['实际控制温度', '实际 · 数值 · °C', '若确认为零请显式填写 0 或 0.00'],
    ['实际运行时长', '实际 · 数值 · min', '留空表示未填写'],
    ['过程观察标记', '观察 · 多选 · 读数平稳、出现波动、外观变化、过程暂停、需复核', '未观察到则保持不选'],
    ['阶段结果汇总表', '结果 · 重复表格 · 阶段名称（文本）、主指标读数（数值 · a.u.）', '未测单元格留空'],
    ['结论解释依据', '解释 · 引用', '默认隐藏'],
  ] as const) {
    const field = fields.filter({ hasText: label })
    await expect(field).toBeVisible()
    await expect(field).toContainText(description)
    await expect(field).toContainText(hint)
  }
}

async function checkCatalog(page: Page) {
  await preview(page, blank)
  await blankPreview(page)
  await button(dialog(page), '关闭').click()
  for (const [title, row, section, field] of [
    ['样品制备与分装', '一个样品', '制备设定', '计划 · 数值 · mg/mL'],
    ['仪器测量与读数', '一条读数', '读数与质控', '结果 · 数值 · mV'],
    ['计算模拟与数值求解', '一次运行', '收敛与结果汇总', '结果 · 数值 · eV'],
    ['台站与野外环境观测', '一条读数', '定量读数与记录表', '结果 · 数值 · mm'],
  ] as const) {
    const view = await preview(page, title)
    await expect(view.getByText('批量录入时，每行代表' + row + '。')).toBeVisible()
    await view.locator('summary').filter({ hasText: section }).click()
    await expect(view.getByText(field, { exact: true })).toBeVisible()
    await button(view, '关闭').click()
  }
  await empty(page)
  await experimentStructure(await preview(page, general))
}

async function install(page: Page, title: string) {
  await button(dialog(page), '安装副本').click()
  await expect(panel(page).getByRole('status')).toHaveText('已安装「' + title + '」，当前为第 1 版。')
  const list = installed(page)
  await expect(list.getByRole('listitem')).toHaveCount(1)
  await expect(button(list, '查看已安装模板「' + title + '」')).toBeEnabled()
  return list.getByText(/^第 1 版 · 副本尾号 [a-f0-9]{8}$/).innerText()
}

async function readCopy(page: Page, title: string, stamp: string) {
  const list = installed(page)
  await expect(button(list, '刷新列表')).toBeEnabled()
  await expect(panel(page).getByRole('alert')).toHaveCount(0)
  await expect(list.getByRole('listitem')).toHaveCount(1)
  await expect(list.getByText(stamp, { exact: true })).toBeVisible()
  await button(list, '查看已安装模板「' + title + '」').click()
  const view = dialog(page)
  await expect(view).toHaveAccessibleName('已安装模板')
  await expect(view.getByRole('heading', { name: title, exact: true })).toBeVisible()
  await expect(view.getByText(stamp, { exact: true })).toBeVisible()
}

async function reviewRemoval(page: Page) {
  const view = dialog(page)
  await button(view, '移除模板').click()
  await expect(view).toHaveAccessibleName('确认移除模板？')
  await expect(view.getByText('移除后，该副本将从可用列表中隐藏。历史记录和模板版本仍保留。')).toBeVisible()
}

// Three independent signed-in Web sessions. Only the installed list and current
// version are exposed here. The removal notice alone cannot prove history.
export async function starterChecks(first: Page, peer: Page, other: Page) {
  await open(first)
  await empty(first)
  await checkCatalog(first)
  const experiment = await install(first, general)
  await open(peer)
  await readCopy(peer, general, experiment)
  await experimentStructure(dialog(peer))
  console.log('PASS starters: six built-in previews, seven field kinds, independent version 1 read')

  await open(other)
  await empty(other)
  await preview(other, blank)
  const independent = await install(other, blank)
  await button(installed(first), '刷新列表').click()
  await readCopy(first, general, experiment)
  await reviewRemoval(first)
  await button(dialog(first), '取消').click()
  await expect(dialog(first)).toHaveAccessibleName('已安装模板')
  await reviewRemoval(first)
  await button(dialog(first), '确认移除').click()
  await expect(panel(first).getByRole('status')).toContainText('已移除「通用实验记录」。')
  await empty(first)

  // The peer still holds the exact pre-removal version, so its write must conflict.
  await reviewRemoval(peer)
  await button(dialog(peer), '确认移除').click()
  await expect(panel(peer).getByRole('alert')).toHaveText('模板版本已变化，请刷新列表并重新核对。')
  await button(installed(peer), '刷新列表').click()
  await empty(peer)
  await expect(panel(peer).getByRole('alert')).toHaveCount(0)

  await other.reload()
  await other.getByText('已准备离线页面', { exact: true }).waitFor()
  await open(other)
  await readCopy(other, blank, independent)
  await blankPreview(other)
  await button(dialog(other), '关闭').click()
  console.log('PASS starters: cancel, confirmed removal, stale peer conflict, independent account keeps its blank copy')
}
