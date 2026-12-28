import { Check } from '@sinclair/typebox/value'
import { id } from '../../../contracts/identity.ts'
import {
  markdownConfirmation, markdownPreview, markdownResult, markdownSelection,
  type MarkdownPreview, type MarkdownResult, type MarkdownSelection,
} from '../../../contracts/markdown-export.ts'

type Options = { method?: 'POST', body?: object, operationId?: string, signal?: AbortSignal }
type Transport = (path: string, options: Options, transfer: {
  status: 200 | 201, markdownBytes?: number,
}) => Promise<unknown>

export function markdownRequests(send: Transport, guard: () => void, error: (code: string) => Error) {
  function check(signal?: AbortSignal) {
    guard()
    signal?.throwIfAborted()
  }

  async function verify(bytes: ArrayBuffer, meta: MarkdownResult | MarkdownPreview, signal?: AbortSignal) {
    if (bytes.byteLength !== meta.bytes) throw error('INVALID_RESPONSE')
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
    check(signal)
    if (Array.from(digest, x => x.toString(16).padStart(2, '0')).join('') !== meta.sha256) {
      throw error('INVALID_RESPONSE')
    }
  }

  async function post(path: string, body: object, operationId: string, signal?: AbortSignal) {
    check(signal)
    if (!Check(id, operationId)) throw error('INVALID_INPUT')
    const result = await send(path, { method: 'POST', body, operationId, ...(signal ? { signal } : {}) }, { status: 201 })
    check(signal)
    return result
  }

  return {
    async preview(input: MarkdownSelection, operationId: string, signal?: AbortSignal) {
      check(signal)
      if (!Check(markdownSelection, input)) throw error('INVALID_INPUT')
      const view = await post('/exports/preview', input, operationId, signal)
      check(signal)
      if (!Check(markdownPreview, view)) throw error('INVALID_RESPONSE')
      await verify(new TextEncoder().encode(view.markdown).buffer, view, signal)
      check(signal)
      return view
    },
    async confirm(view: MarkdownPreview, allowMissing: boolean, operationId: string, signal?: AbortSignal) {
      check(signal)
      if (!Check(markdownPreview, view)) throw error('INVALID_INPUT')
      const input = { previewId: view.previewId, allowMissing }
      if (!Check(markdownConfirmation, input)) throw error('INVALID_INPUT')
      const expected = { ...view }
      await verify(new TextEncoder().encode(expected.markdown).buffer, expected, signal)
      const result = await post('/exports', input, operationId, signal)
      check(signal)
      if (!Check(markdownResult, result) || result.bytes !== expected.bytes || result.sha256 !== expected.sha256 ||
          result.expiresAt !== expected.expiresAt) throw error('INVALID_RESPONSE')
      return result
    },
    async save(result: MarkdownResult, signal?: AbortSignal) {
      check(signal)
      if (!Check(markdownResult, result)) throw error('INVALID_INPUT')
      const expected = { ...result }
      const bytes = await send('/exports/' + expected.resultId + '/download', signal ? { signal } : {},
        { status: 200, markdownBytes: expected.bytes })
      check(signal)
      if (!(bytes instanceof ArrayBuffer)) throw error('INVALID_RESPONSE')
      await verify(bytes, expected, signal)
      check(signal)
      const link = document.createElement('a')
      const url = URL.createObjectURL(new Blob([bytes], { type: 'text/markdown;charset=utf-8' }))
      try {
        link.download = 'an-genesis-' + expected.resultId + '.md'
        link.href = url
        link.click()
      } finally {
        setTimeout(() => URL.revokeObjectURL(url), 1000)
      }
    },
  }
}
