import type { ReportSnapshot } from '../../../contracts/report.ts'
import type { SavedReport } from '../../../contracts/report-history.ts'
import { renderReport, renderSavedReport } from '../../../modules/render/report/index.ts'

// afterprint also fires on cancellation, and some mobile browsers never send it.
export type PrintResult = 'dismissed' | 'unknown' | 'failed' | 'cancelled'

export function printReport(snapshot: ReportSnapshot, signal: AbortSignal, onDialog: () => void,
  saved?: SavedReport): Promise<PrintResult> {
  return new Promise(resolve => {
    const frame = document.createElement('iframe')
    let target: Window | null = null
    let timeout: number | undefined
    let done = false

    function finish(result: PrintResult) {
      if (done) return
      done = true
      window.clearTimeout(timeout)
      signal.removeEventListener('abort', cancel)
      target?.removeEventListener('afterprint', dismissed)
      frame.onload = frame.onerror = null
      frame.remove()
      resolve(result)
    }
    const cancel = () => finish('cancelled')
    const dismissed = () => finish('dismissed')
    const failed = () => finish('failed')

    async function loaded() {
      try {
        const content = frame.contentDocument
        // An initial about:blank load is not the report.
        if (!content?.querySelector('main > header time')) return
        frame.onload = null
        await content.fonts?.ready
        if (done || signal.aborted) return
        const win = frame.contentWindow
        if (!win || content !== frame.contentDocument || !frame.isConnected ||
          content.querySelector('main > header time')?.textContent !== snapshot.asOf ||
          typeof win.print !== 'function') return failed()

        target = win
        win.addEventListener('afterprint', dismissed)
        window.clearTimeout(timeout)
        timeout = window.setTimeout(() => finish('unknown'), 120_000)
        onDialog()
        // Returning from print() does not mean that the dialog has closed.
        win.print()
      } catch { failed() }
    }

    if (signal.aborted) return cancel()
    try {
      if (!('srcdoc' in frame)) return failed()
      signal.addEventListener('abort', cancel, { once: true })
      frame.title = '简报打印版'
      frame.tabIndex = -1
      frame.setAttribute('aria-hidden', 'true')
      // Same-origin access is only for printing. No scripts or external
      // resources: use the exact escaped, CSP-constrained offline document.
      frame.setAttribute('sandbox', 'allow-same-origin allow-modals')
      frame.referrerPolicy = 'no-referrer'
      frame.style.cssText = 'position:fixed;left:-10000px;top:0;width:800px;height:1000px;border:0;pointer-events:none'
      frame.onload = loaded
      frame.onerror = failed
      if (saved && saved.snapshot !== snapshot) return failed()
      frame.srcdoc = saved ? renderSavedReport(saved) : renderReport(snapshot)
      timeout = window.setTimeout(failed, 15_000)
      document.body.append(frame)
    } catch { failed() }
  })
}
