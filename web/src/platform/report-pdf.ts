import type { ReportReceipt } from '../../../contracts/report-history.ts'
import { SessionRequestError } from './request-error.ts'

const invalid = () => new SessionRequestError('INVALID_RESPONSE')

export async function readReportPdf(response: Response, pin: ReportReceipt, signal: AbortSignal) {
  const headers = response.headers
  const length = headers.get('Content-Length')
  if (response.status !== 200 || !response.body || headers.has('Content-Range') ||
      !length || !/^[1-9]\d{0,7}$/.test(length) || Number(length) > 16 * 1024 * 1024 ||
      headers.get('X-Report-Id') !== pin.reportId || headers.get('X-Report-Version') !== String(pin.version) ||
      headers.get('Content-Type') !== 'application/pdf' ||
      headers.get('Content-Disposition') !== 'attachment; filename="an-genesis-report-v' + pin.version + '.pdf"') {
    void response.body?.cancel().catch(() => {})
    throw invalid()
  }
  const reader = response.body.getReader()
  const stop = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', stop, { once: true })
  try {
    signal.throwIfAborted()
    const bytes = new Uint8Array(Number(length))
    let offset = 0
    for (;;) {
      const chunk = await reader.read()
      signal.throwIfAborted()
      if (chunk.done) break
      if (offset + chunk.value.length > bytes.length) throw invalid()
      bytes.set(chunk.value, offset)
      offset += chunk.value.length
    }
    const text = new TextDecoder()
    if (offset !== bytes.length || text.decode(bytes.subarray(0, 5)) !== '%PDF-' ||
        !/%%EOF\s*$/.test(text.decode(bytes.subarray(-64)))) throw invalid()
    return new Blob([bytes], { type: 'application/pdf' })
  } catch (error) {
    stop()
    throw error
  } finally {
    signal.removeEventListener('abort', stop)
    reader.releaseLock()
  }
}
