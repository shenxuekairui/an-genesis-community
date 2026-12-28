import assert from 'node:assert/strict'
import type { Page } from '@playwright/test'

// Measure the installed-app shell, not the desktop or the stand-alone component gallery.
export async function handsetLayout(page: Page, view: 'login' | 'home' | 'drafts' | 'note' | 'pending' | 'history') {
  const original = page.viewportSize()!
  const sizes = [[320, 680, 16], [360, 800, 16], [390, 844, 16], [412, 892, 16], [320, 680, 21]] as const
  for (const [width, height, font] of sizes) {
    await page.setViewportSize({ width, height })
    const sheet = font === 16 ? undefined : await page.addStyleTag({ content: 'html, body {font-size: 21px !important}' })
    try {
      if (view === 'pending') {
        await page.getByRole('group', { name: '本机草稿 1' }).evaluate(el => el.scrollIntoView({ block: 'nearest' }))
      }
      if (view === 'history') {
        await page.getByRole('region', { name: '发送记录' }).evaluate(el => el.scrollIntoView({ block: 'start' }))
      }
      const failures = await page.evaluate(view => {
        const errors: string[] = []
        const host = document.getElementById('root')!.firstElementChild!
        if (host.scrollWidth > innerWidth || document.documentElement.scrollWidth > innerWidth) errors.push('page overflow')
        // Opaque sRGB palette. Check both gradient ends and the paper outside the control.
        const paper = getComputedStyle(host).getPropertyValue('--journal-paper').trim()
        function luminance(color: string) {
          const rgb = color.startsWith('#')
            ? color.slice(1).match(/../g)?.map(hex => parseInt(hex, 16))
            : color.match(/^rgb\((\d+), (\d+), (\d+)\)$/)?.slice(1).map(Number)
          if (rgb?.length !== 3) throw Error('Expected opaque sRGB, got ' + color)
          const linear = (v: number) => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4
          return .2126 * linear(rgb[0]! / 255) + .7152 * linear(rgb[1]! / 255) + .0722 * linear(rgb[2]! / 255)
        }
        function contrast(fg: string, bg: string) {
          const a = luminance(fg), b = luminance(bg)
          return (Math.max(a, b) + .05) / (Math.min(a, b) + .05)
        }

        for (const element of document.querySelectorAll('button, summary, select')) {
          const box = element.getBoundingClientRect()
          if (!box.width || !box.height || element.closest('[hidden]')) continue
          const name = (element.textContent || element.getAttribute('aria-label'))?.trim()
          if (box.width < 47.99 || box.height < 47.99) errors.push('small target ' + name + ' ' + box.width + ' × ' + box.height)
          const style = getComputedStyle(element)
          const toolbar = element.closest('[role="toolbar"]')
          const surface = toolbar ? getComputedStyle(toolbar) : style
          const stops = surface.backgroundImage.match(/rgb\([^)]+\)/g) ?? []
          const backgrounds = [paper, ...stops]
          if (surface.backgroundColor !== 'rgba(0, 0, 0, 0)') backgrounds.push(surface.backgroundColor)
          const check = (color: string, minimum: number, part: string) => {
            const ratio = Math.min(...backgrounds.map(bg => contrast(color, bg)))
            if (ratio < minimum) errors.push(part + ' contrast ' + ratio.toFixed(2) + ' ' + name)
          }
          if (!element.matches(':disabled')) {
            check(style.color, 4.5, 'text')
            if (element.matches('[data-notebook-tab]')) {
              if (element.hasAttribute('aria-current')) {
                const marker = getComputedStyle(element, '::before')
                if (parseFloat(marker.height) < 2 || marker.content === 'none') errors.push('missing current marker')
                check(marker.backgroundColor, 3, 'current marker')
              }
            } else if (element.matches('[data-notebook-draft]')) {
              const arrow = getComputedStyle(element, '::after')
              if (arrow.content === 'none' || !parseFloat(arrow.borderRightWidth)) errors.push('missing draft chevron')
              check(arrow.borderRightColor, 3, 'draft chevron')
            } else if (element.matches('[role="tab"]')) {
              if (element.matches('[aria-selected="true"]')) {
                if (parseFloat(style.borderBottomWidth) < 2) errors.push('missing selected tab marker')
                check(style.borderBottomColor, 3, 'selected tab')
              }
            } else if (element.matches('button, select')) {
              const outlined = parseFloat(surface.borderTopWidth) >= 1 && surface.borderTopStyle !== 'none'
              if (outlined) check(surface.borderTopColor, 3, 'edge')
              else if (!style.textDecorationLine.includes('underline')) errors.push('missing action cue ' + name)
              if (toolbar && element.previousElementSibling) {
                const divider = getComputedStyle(element, '::before')
                if (!parseFloat(divider.borderInlineStartWidth)) errors.push('missing toolbar divider ' + name)
                check(divider.borderInlineStartColor, 3, 'toolbar divider')
              }
            }
          }
          if (element.matches('button') && box.width > innerWidth * .45 &&
              style.backgroundColor !== 'rgba(0, 0, 0, 0)') errors.push('solid action ' + name)
          if (box.left < -1 || box.right > innerWidth + 1 || element.scrollWidth > element.clientWidth + 1 ||
              element.scrollHeight > element.clientHeight + 1) errors.push('clipped ' + name)
        }
        if (view === 'drafts' || view === 'pending') {
          const row = document.querySelector('[data-notebook-draft]')!
          const from = row.getBoundingClientRect()
          const to = row.parentElement!.querySelector('button[aria-haspopup="dialog"]')!.getBoundingClientRect()
          if (Math.max(to.left - from.right, to.top - from.bottom) < 7.99) errors.push('no gap before send')
        }
        if (view === 'pending') {
          const group = document.querySelector('[role="group"][aria-label="本机草稿 1"]')!
          const buttons = Array.from(group.querySelectorAll('button'), item => item.getBoundingClientRect())
          const message = group.querySelector('[role="status"]')!.getBoundingClientRect()
          if (buttons.length !== 2 || buttons.some(box => box.width < 112 || box.height < 48 ||
              box.height > 140 || box.bottom > message.top + 1)) errors.push('crowded draft actions')
          if (message.width < group.clientWidth * 0.8) errors.push('squeezed queue status')
        }
        return errors
      }, view)
      assert.deepEqual(failures, [], view + ' at ' + width + 'px / font ' + font + 'px ' + failures.join(', '))
      if (process.argv.includes('--preview')) {
        const suffix = font === 16 ? '' : '-large'
        await page.screenshot({ path: '.local/handset-preview/' + view + '-' + width + suffix + '.png', animations: 'disabled' })
      }
    } finally { await sheet?.evaluate(element => element.parentNode?.removeChild(element)) }
  }
  if (view === 'note') {
    await page.setViewportSize({ width: 360, height: 400 })
    await page.getByRole('button', { name: '粘贴剪贴板' }).scrollIntoViewIfNeeded()
    const rect = await page.getByTestId('mobile-capture-save-btn').boundingBox()
    assert(rect && rect.y >= -1 && rect.y + rect.height <= 400, 'Save is offscreen in a short viewport')
    await page.getByRole('heading', { name: '快记' }).evaluate(el => el.closest('[data-mobile-capture-view]')?.scrollIntoView())
  }
  await page.setViewportSize(original)
  console.log('PASS handset layout', view, '320/360/390/412 and 320 enlarged')
}
