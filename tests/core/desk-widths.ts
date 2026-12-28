import type { Locator, Page } from '@playwright/test'

// Called after the report draft or the review form has appeared. Keep all
// document content in the page; diagnostics contain only roles and ordinals.
export async function checkDeskWidths(page: Page, region: Locator, label: string) {
  const original = page.viewportSize() ?? await page.evaluate(() => ({ width: innerWidth, height: innerHeight }))
  try {
    for (const width of [360, 390, 768, 1366]) {
      const at = label + ' · ' + width + 'px'
      let issues: string[]
      try {
        await page.setViewportSize({ ...original, width })
        await region.waitFor({ state: 'visible' })
        issues = await region.evaluate(async root => {
          await document.fonts.ready
          await new Promise<void>(ready => requestAnimationFrame(() => requestAnimationFrame(() => ready())))
          const errors = new Set<string>()
          const viewport = document.documentElement
          const frame = root.getBoundingClientRect()
          const extra = (node: Element) => node.scrollWidth > node.clientWidth + 1
          if (extra(viewport) || document.body.scrollWidth > viewport.clientWidth + 1) errors.add('page overflow')
          if (!root.isConnected || !frame.width || !frame.height) errors.add('region missing')
          if (extra(root) || frame.left < -1 || frame.right > viewport.clientWidth + 1) errors.add('region overflow')

          const visible = (el: Element) => el.getClientRects().length > 0 && getComputedStyle(el).visibility === 'visible'
          const outside = (r: DOMRect, parent: DOMRect) => r.left < parent.left - 1 || r.right > parent.right + 1
          const scrolls = (el: Element) => extra(el) && ['auto', 'scroll'].includes(getComputedStyle(el).overflowX)
          // An independently scrolling table may extend past the viewport.
          // Its scroll container must still fit inside the desk.
          function tableScroller(el: Element) {
            const table = el.closest('table')
            if (!table) return false
            for (let p: Element | null = table; p && p !== root; p = p.parentElement) {
              if (scrolls(p)) {
                if (outside(p.getBoundingClientRect(), frame)) errors.add('table container overflow')
                return true
              }
            }
            return false
          }

          for (const [i, block] of root.querySelectorAll('section[aria-label], p, pre, figcaption, textarea').entries()) {
            if (!visible(block) || tableScroller(block)) continue
            const table = scrolls(block) && block.querySelector('table')
            if ((!table && extra(block)) || outside(block.getBoundingClientRect(), frame)) errors.add('body#' + i + ' overflow')
          }

          const boxes: { owner: Element, tag: string, box: DOMRect }[] = []
          function measure(el: Element, tag: string, box: DOMRect, text = false) {
            if (!box.width || !box.height) { errors.add(tag + ' empty'); return }
            if (outside(box, frame)) errors.add(tag + ' outside')
            for (let p: Element | null = text ? el : el.parentElement; p && root.contains(p); p = p.parentElement) {
              const style = getComputedStyle(p)
              const bounds = p.getBoundingClientRect()
              if (['hidden', 'clip'].includes(style.overflowX) && outside(box, bounds)) errors.add(tag + ' clipped-x')
              if (['hidden', 'clip'].includes(style.overflowY) &&
                  (box.top < bounds.top - 1 || box.bottom > bounds.bottom + 1)) errors.add(tag + ' clipped-y')
            }
            for (const prior of boxes) {
              if (prior.owner === el) continue
              const a = prior.box
              if (Math.min(box.right, a.right) - Math.max(box.left, a.left) > 1 &&
                  Math.min(box.bottom, a.bottom) - Math.max(box.top, a.top) > 1) {
                errors.add(prior.tag + ' overlaps ' + tag)
              }
            }
            boxes.push({ owner: el, tag, box })
          }

          const controls = root.querySelectorAll('button, summary, select, textarea, input:not([type=hidden])')
          let buttons = 0, fields = 0, labels = 0
          for (const [i, el] of controls.entries()) {
            if (!visible(el) || tableScroller(el)) continue
            const tag = el.localName + '#' + i
            measure(el, tag, el.getBoundingClientRect())
            if (el.matches('button')) buttons++
            if (el.matches('select, textarea')) fields++
            // Multiline editors intentionally allow vertical scrolling.
            if (el.matches('button, summary') && (extra(el) || el.scrollHeight > el.clientHeight + 1)) {
              errors.add(tag + ' clipped text')
            }
          }
          // A label often wraps its own control. Compare its actual text
          // fragments, never its enclosing box, to adjacent tap targets.
          const range = document.createRange()
          for (const [i, el] of root.querySelectorAll('label, h2, h3, h4, [role=status]').entries()) {
            if (!visible(el) || tableScroller(el)) continue
            for (const child of el.childNodes) {
              if (child.nodeType !== Node.TEXT_NODE || !child.nodeValue?.trim()) continue
              range.selectNodeContents(child)
              for (const part of range.getClientRects()) {
                if (!part.width || !part.height) continue
                if (el.matches('label')) labels++
                const tag = el.localName + '#' + i
                if (outside(part, el.getBoundingClientRect())) errors.add(tag + ' text overflow')
                measure(el, tag, part, true)
              }
            }
          }
          if (!buttons || !fields || !labels) errors.add('missing actions or labelled fields')
          return [...errors]
        })
      } catch {
        throw new Error(at + ' · unable to measure visible desk')
      }
      if (issues.length) throw new Error(at + ' · ' + issues.join(', '))
    }
  } finally {
    await page.setViewportSize(original)
  }
}
