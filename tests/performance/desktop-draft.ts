import type { Locator, Page, Route } from '@playwright/test'
import type { OperationDriver } from './measure.ts'

const button = (root: Locator, name: string) => root.getByRole('button', { name, exact: true })
const notice = '已收到本机草稿回执'
const capture = '[data-workspace-state="capture"]'

function budget(signal: AbortSignal) {
  const deadline = performance.now() + 15_000
  return () => {
    signal.throwIfAborted()
    return { timeout: Math.max(1, Math.ceil(deadline - performance.now())) }
  }
}
type Budget = ReturnType<typeof budget>

function focused(control: Locator, remaining: Budget) {
  return control.evaluate(el => document.hasFocus() && document.activeElement === el, undefined, remaining())
}

// The list is ordered by draft ID, not by save time. Do not assume the
// current round owns the first row or even that it is on the first page.
async function openSaved(list: Locator, draftId: string, remaining: Budget) {
  const exact = list.getByRole('button', { name: new RegExp('^草稿\\s*' + draftId + '\\s*版本\\s*1$') })
  const next = button(list, '下一页')
  for (;;) {
    await button(list, '刷新首页').and(list.locator('button:enabled')).waitFor(remaining())
    if (await exact.isVisible()) {
      await exact.click(remaining())
      return true
    }
    if (!await next.isVisible() || !await next.isEnabled(remaining())) return false
    await next.click(remaining())
  }
}

// The host owns this fresh foreground page. Transfers and the local adapter
// run outside it. Never call sync, replace a dirty draft, or repair lost focus.
export async function prepareDraft(page: Page, marker: string, active: () => boolean,
  signal: AbortSignal, mark: (name: string) => void = () => {},
  mode: 'new' | 'already-open' = 'new'): ReturnType<OperationDriver['prepare']> {
  const prepare = budget(signal)
  if (!marker.trim() || /[\p{Cc}\p{Cs}]/u.test(marker)) throw new Error('G34_DRAFT_MARKER')
  const nav = page.getByRole('navigation', { name: '实验手记', exact: true })
  const home = button(nav, '录入')
  const local = button(nav, '本机草稿')
  const list = page.getByRole('region', { name: '本机草稿', exact: true })
  if (mode === 'new') {
    await home.click(prepare())
    await page.locator('[data-capture-action="manual"]').click(prepare())
  }
  const editor = page.locator(capture)
  const text = editor.getByLabel('文字说明或粘贴内容', { exact: true })
  const receipt = editor.getByTestId('workspace-status-notice').filter({ hasText: notice })
  const draftId = await editor.getAttribute('data-draft-id', prepare())
  if (!draftId || !/^[0-9a-f-]{36}$/i.test(draftId) || await text.inputValue(prepare()) !== '' ||
      !(await editor.locator('header p').innerText(prepare())).includes('未提交')) {
    throw new Error('G34_DRAFT_NOT_EMPTY')
  }
  await text.click(prepare())
  const initial = await editor.elementHandle(prepare())
  const identity = (remaining: Budget) => editor.getAttribute('data-draft-id', remaining())
  const intact = async (remaining: Budget) => await identity(remaining) === draftId &&
    await text.inputValue(remaining()) === marker
  const inputFocus = (remaining: Budget) => text.evaluate(el =>
    el instanceof HTMLTextAreaElement && document.hasFocus() && document.activeElement === el &&
    el.selectionStart === el.value.length && el.selectionEnd === el.value.length, undefined, remaining())

  // The local-only path needs no writes. Block accidental submissions on the
  // foreground page without intercepting the background pages' actual traffic.
  let blocked = false
  const guard = async (route: Route) => {
    const req = route.request()
    // Returning to home remounts PinnedSearchViews. Its read-only lookup
    // uses POST. Allow exactly this empty synthetic catalog's pinned query.
    const pinned = req.method() === 'POST' &&
      req.url() === new URL('/api/v1/search/views/list', page.url()).href &&
      req.postData() === JSON.stringify({ pinnedOnly: true })
    if (pinned || (['GET', 'HEAD'].includes(req.method()) && !req.url().includes(encodeURIComponent(marker)))) {
      return route.fallback()
    }
    blocked = true
    return route.abort('blockedbyclient')
  }
  await page.route('**/*', guard)
  let step = 0
  const order = ['input', 'switch', 'save']
  return async (action, actionSignal) => {
    const remaining = budget(actionSignal)
    let keep = false
    try {
      remaining()
      if (order[step++] !== action) throw new Error('G34_DRAFT_SEQUENCE')
      const before = active()
      let focusIntact = action === 'save' ? await focused(home, remaining) : await inputFocus(remaining)
      let textIntact = action === 'input' ? await identity(remaining) === draftId &&
        await text.inputValue(remaining()) === '' : await intact(remaining)
      let saved = false
      if (before && focusIntact && textIntact) {
        if (action === 'input') {
          actionSignal.throwIfAborted()
          await page.keyboard.type(marker)
          focusIntact = await inputFocus(remaining)
          textIntact = await intact(remaining)
        } else if (action === 'switch') {
          mark('open-local')
          await local.click(remaining())
          mark('show-list')
          await list.waitFor(remaining())
          mark('hide-editor')
          await editor.waitFor({ ...remaining(), state: 'hidden' })
          mark('local-focus')
          const away = await focused(local, remaining)
          mark('return-home')
          await home.click(remaining())
          mark('show-editor')
          await text.waitFor(remaining())
          mark('check-switch')
          focusIntact = away && await focused(home, remaining)
          mark('check-editor-identity')
          const connected = await initial.evaluate(node => node.isConnected)
          mark('check-editor-text')
          textIntact = connected && await intact(remaining)
        } else {
          mark('save-draft')
          await button(editor, '保存草稿').click(remaining())
          mark('wait-receipt')
          await receipt.or(editor.getByTestId('workspace-action-error')).first().waitFor(remaining())
          textIntact = await intact(remaining)
          // Check before leaving the editor. A later navigation click or the
          // reopened heading must never hide a focus loss during the save.
          focusIntact = await editor.evaluate(node => {
            const target = document.activeElement
            return document.hasFocus() && !!target && node.contains(target) &&
              (target.matches('textarea, h1, [data-testid="workspace-status-notice"]') ||
                (target.matches('button:enabled') && target.textContent?.trim() === '保存草稿'))
          }, undefined, remaining())
          if (!focusIntact) mark('save-focus-lost')
          if (textIntact && await receipt.isVisible()) {
            if (focusIntact) mark('reopen-list')
            await local.click(remaining())
            await list.waitFor(remaining())
            if (await openSaved(list, draftId, remaining)) {
              if (focusIntact) mark('reopen-draft')
              await text.waitFor(remaining())
              const replaced = await initial.evaluate(node => !node.isConnected)
              const version = await editor.locator('header p').innerText(remaining())
              textIntact = await intact(remaining)
              // A fresh editor renders the persisted SaveStatus. The transient
              // acknowledgment belongs to the original editor only.
              saved = replaced && textIntact && /· v1$/.test(version.trim()) &&
                await editor.locator('[data-save-state="local"]').isVisible()
              const reopenedFocus = await focused(editor.locator('header h1'), remaining)
              if (!reopenedFocus) mark(focusIntact ? 'open-focus-lost' : 'both-focus-lost')
              focusIntact = focusIntact && reopenedFocus
            }
          }
        }
      }
      const after = active()
      actionSignal.throwIfAborted()
      if (blocked) throw new Error('G34_DRAFT_NETWORK_WRITE')
      keep = action !== 'save' && before && after && focusIntact && textIntact
      return { active: before && after, focusIntact, textIntact, saved }
    } catch (error) {
      const kind = error instanceof Error ? error.message : ''
      const source = error instanceof Error ? error.stack?.match(/desktop-draft\.ts:(\d+):/)?.[1] : null
      const cause = kind.includes('strict mode') ? 'strict' : /timed? ?out/i.test(kind) ? 'timeout' :
        kind.includes('detached') ? 'detached' : kind.includes('closed') ? 'closed' : 'other'
      mark('draft-' + (source ?? 'unknown') + '-' + cause)
      throw error
    } finally {
      if (!keep) {
        await page.unroute('**/*', guard)
        await initial.dispose()
      }
    }
  }
}
