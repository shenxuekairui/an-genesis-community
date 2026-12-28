import { isDeepStrictEqual as same } from 'node:util'
import type { Locator, Page } from '@playwright/test'
import { Check } from '@sinclair/typebox/value'
import { session, sourceReceipt, type Session } from '../../contracts/core.ts'
import { preferences, type Preferences } from '../../contracts/identity.ts'
import { recordDetail, recordReceipt, type RecordDetail } from '../../contracts/records.ts'

export const observation = '试样呈淡蓝色'
export const button = (root: Locator, name: string) => root.getByRole('button', { name, exact: true })
export const navigation = (page: Page) => page.getByRole('navigation', { name: '实验手记', exact: true })
export const desk = (page: Page) => page.getByRole('region', { name: 'AI 整理工作区', exact: true })

export function requireStep(ok: unknown): asserts ok {
  if (!ok) throw new Error('G34_ORGANIZER_CHECK')
}

// Leave time inside measure.ts's 15 s step to restore the account on failure.
export function budget(signal: AbortSignal, ms = 10_500) {
  const until = performance.now() + ms
  return () => {
    signal.throwIfAborted()
    const timeout = Math.ceil(until - performance.now())
    if (timeout <= 0) throw new Error('G34_ORGANIZER_TIMEOUT')
    return { timeout }
  }
}
export type Budget = ReturnType<typeof budget>

// Only authenticated reads on the already signed-in, origin-checked test page.
// All changes, including both preference saves, go through normal controls.
export async function read(page: Page, origin: string, path: string, left: Budget): Promise<unknown> {
  const data: unknown = await page.evaluate(async ({ origin, path, timeout }) => {
    if (location.origin !== origin) throw Error('G34_ORGANIZER_ORIGIN')
    const reply = await fetch('/api/v1/' + path, {
      mode: 'same-origin', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(timeout),
    })
    if (reply.status !== 200) throw Error('G34_ORGANIZER_READ')
    return reply.json()
  }, { origin, path, ...left() })
  left()
  return data
}

export function response(page: Page, origin: string, path: string, left: Budget, method = 'POST') {
  return page.waitForResponse(r => r.request().method() === method && r.url() === origin + '/api/v1/' + path, left())
}

// The workload has managed text/plain files, not selectable text sources.
// Add a single note with its text source once per isolated operations host.
// Further rounds reuse these exact pins, even across new browser contexts.
export async function createMaterial(page: Page, origin: string, left: Budget): Promise<RecordDetail> {
  const nav = navigation(page)
  await button(nav, '录入').click(left())
  await page.locator('[data-capture-action="manual"]').click(left())
  const editor = page.locator('[data-workspace-state="capture"]')
  const field = editor.getByLabel('文字说明或粘贴内容', { exact: true })
  requireStep(await field.inputValue(left()) === '' && (await editor.locator('header p').innerText(left())).includes('未提交'))
  await field.fill(observation, left())
  await button(editor, '保存草稿').click(left())
  await editor.getByTestId('workspace-status-notice').filter({ hasText: '已收到本机草稿回执' }).waitFor(left())
  await button(nav, '新建手记并同步').click(left())
  const [submitted, saved] = await Promise.all([
    response(page, origin, 'sources', left), response(page, origin, 'records', left),
    page.getByRole('button', { name: '确认同步', exact: true }).click(left()),
  ])
  requireStep(submitted.status() === 201 && saved.status() === 201 &&
    same(submitted.request().postDataJSON(), { kind: 'text', text: observation }))
  const source: unknown = await submitted.json(), receipt: unknown = await saved.json()
  requireStep(Check(sourceReceipt, source) && source.version === 1 && !source.files.length &&
    Check(recordReceipt, receipt) && receipt.version === 1)
  await page.getByText('已核验记录和全部来源，可在来源库查看。', { exact: true }).waitFor(left())
  const record = await read(page, origin, 'records/' + receipt.recordId, left)
  requireStep(Check(recordDetail, record) && record.recordId === receipt.recordId &&
    record.revisionId === receipt.revisionId && record.version === 1 && record.kind === 'note' &&
    record.body === observation && same(record.sourceRefs, [{ sourceId: source.sourceId, version: 1 }]))
  return record
}

export async function readPreferences(page: Page, origin: string, left: Budget) {
  const current = await read(page, origin, 'preferences', left)
  requireStep(Check(preferences, current))
  return current
}

export function settings(page: Page, origin: string, modelId: string, initial: Preferences, owner: Session) {
  const panel = desk(page).getByRole('region', { name: '模型设置', exact: true })
  const enabled = panel.getByRole('checkbox', { name: '启用 AI 整理', exact: true })
  const text = panel.getByRole('combobox', { name: '文字模型', exact: true })
  const image = panel.getByRole('combobox', { name: '图片模型', exact: true })
  const save = button(panel, '保存模型设置')
  const on = { ...initial, aiEnabled: true, textModelId: modelId, version: initial.version + 1 }
  const off = { ...initial, version: initial.version + 2 }
  let touched = false

  async function commit(expected: Preferences, left: Budget) {
    const [reply] = await Promise.all([response(page, origin, 'preferences', left, 'PATCH'), save.click(left())])
    requireStep(reply.status() === 200 && same(await reply.json(), expected))
    await enabled.and(panel.locator('input:enabled')).waitFor(left())
  }

  async function enable(left: Budget) {
    await button(navigation(page), 'AI 整理').click(left())
    await enabled.and(panel.locator('input:enabled')).waitFor(left())
    requireStep(!await enabled.isChecked(left()) && !await text.inputValue(left()) && !await image.inputValue(left()))
    touched = true
    await enabled.check(left())
    await text.selectOption(modelId, left())
    await commit(on, left)
  }

  async function restore() {
    if (!touched) return
    const left = budget(AbortSignal.timeout(3500), 3500)
    await enabled.and(panel.locator('input:enabled')).waitFor(left())
    const signedIn = await read(page, origin, 'session', left)
    requireStep(Check(session, signedIn) && signedIn.spaceId === owner.spaceId && signedIn.userId === owner.userId)
    const current = await readPreferences(page, origin, left)
    requireStep(same(current, initial) || same(current, on))
    if (await enabled.isChecked(left())) {
      if (await text.inputValue(left())) await text.selectOption('', left())
      await enabled.uncheck(left())
    }
    if (same(current, on)) await commit(off, left)
    requireStep(!await enabled.isChecked(left()) && !await text.inputValue(left()) && !await image.inputValue(left()) &&
      same(await readPreferences(page, origin, left), same(current, on) ? off : initial) &&
      same(await read(page, origin, 'session', left), owner))
  }
  return { enable, restore }
}

// The source catalog is ordered by UUID, so even a new source can be beyond
// the first 30. Wait for React to publish each page before advancing.
export async function chooseMaterial(page: Page, record: RecordDetail, context: string, left: Budget) {
  const area = desk(page)
  const refresh = button(area, '刷新来源').and(area.locator('button:enabled'))
  const more = button(area, '加载更多来源')
  const choose = area.getByRole('combobox', { name: '已保存的来源', exact: true })
  const { sourceId, version } = record.sourceRefs[0]!
  const key = sourceId + '/' + version
  await refresh.waitFor(left())
  const clear = button(area, '清空选区')
  if (await clear.isVisible()) await clear.click(left())
  while (!await choose.locator('option[value="' + key + '"]').count()) {
    requireStep(await more.isVisible())
    await more.click(left())
    await refresh.waitFor(left())
  }
  await choose.selectOption(key, left())
  requireStep(await area.getByLabel('来源原文', { exact: true }).inputValue(left()) === observation)
  await button(area, '添加全文').click(left())
  await button(area, '移除第 1 项').waitFor(left())
  await area.getByLabel('本次上下文', { exact: true }).fill(context, left())
  return { sourceId, version, locator: { kind: 'text' as const, start: 0, end: Array.from(observation).length } }
}
