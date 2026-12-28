import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { Check } from '@sinclair/typebox/value'
import sharp from 'sharp'
import { modelPreview } from '../../../../contracts/model-preview.ts'

// Independent pins for the two reviewed JSON-1 deployments at cb3d314.
// The transport is a test double and accepts only these literal dummy labels.
const instructionHash = '99fef904ca5a19a5c7e14aff9576f081c1a8611c0d667d0cb6bd1bdc2b4cd725'
const policies = {
  'deepseek-flash': {
    url: 'https://api.deepseek.com/chat/completions', label: 'offline-primary',
    options: { thinking: { type: 'disabled' }, max_tokens: 4096 },
  },
  'gpt-5.4-mini': {
    url: 'https://api.openai.com/v1/chat/completions', label: 'offline-comparison',
    options: { reasoning_effort: 'none', max_completion_tokens: 4096, store: false },
  },
}

export type ExpectedOutbound = Readonly<{
  modelId: keyof typeof policies
  context: string
  items: readonly (
    | { kind: 'text', text: string }
    | { kind: 'image', width: number, height: number, rgb: Uint8Array }
  )[]
}>

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function decode(body: string) {
  try {
    const value: unknown = JSON.parse(body)
    if (!object(value) || !Array.isArray(value.messages)) return
    const [system, user] = value.messages as unknown[]
    if (!object(system) || typeof system.content !== 'string' || !object(user) || !Array.isArray(user.content)) return
    return { prompt: system.content, blocks: user.content as unknown[] }
  } catch { return }
}

const textBlock = (item: object) => ({ type: 'text', text: JSON.stringify(item) })

// Construct a clean PNG only from the independently marked, already oriented
// RGB rectangle. Exact bytes exclude metadata, trailers and hidden channels,
// even if the preview and the request were both changed in the same way.
async function reference(item: ExpectedOutbound['items'][number], index: number) {
  if (item.kind === 'text') {
    return {
      bytes: Buffer.byteLength(item.text), view: { kind: 'text', text: item.text },
      blocks: [textBlock({ index, text: item.text })],
    }
  }
  const { width, height, rgb } = item
  if (rgb.byteLength !== width * height * 3) throw new Error('INVALID_G23_RGB')
  const png = await sharp(Buffer.from(rgb), { raw: { width, height, channels: 3 } }).png().toBuffer()
  const pngBase64 = png.toString('base64')
  return {
    bytes: png.length, view: { kind: 'image', pngBase64 },
    blocks: [textBlock({ index, image: true }),
      { type: 'image_url', image_url: { url: 'data:image/png;base64,' + pngBase64 } }],
  }
}

/** Audit one synthetic fetch invocation. Never return prompts, headers, IDs or raw materials. */
export async function inspectOutbound(expected: ExpectedOutbound, preview: unknown, call: Parameters<typeof fetch>) {
  const issues: string[] = []
  const { modelId, context, items } = expected
  const policy = policies[modelId]
  const rendered = Check(modelPreview, preview) && preview.modelId === modelId ? preview.renderedInputs : null
  if (!rendered || rendered.context !== context || rendered.items.length !== items.length) issues.push('preview')

  const [url, init] = call
  const { body, signal, ...options } = init ?? {}
  if (url !== policy.url || !(signal instanceof AbortSignal) || !isDeepStrictEqual(options, {
    method: 'POST', redirect: 'error', cache: 'no-store', credentials: 'omit',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + policy.label },
  })) issues.push('transport')

  const raw = typeof body === 'string' ? body : ''
  const wire = decode(raw)
  const blocks = wire?.blocks ?? []
  if (!wire || createHash('sha256').update(wire.prompt).digest('hex') !== instructionHash) issues.push('instruction')
  // The provider takes a canonical JSON string. Compare all bytes including
  // unused properties and duplicate keys that a JSON-only check could miss.
  if (!wire || raw !== JSON.stringify({
    model: modelId, stream: false, ...policy.options, response_format: { type: 'json_object' },
    messages: [{ role: 'system', content: wire.prompt }, { role: 'user', content: blocks }],
  })) issues.push('envelope')

  if (context && !isDeepStrictEqual(blocks[0], textBlock({ context }))) issues.push('context')
  let cursor = context ? 1 : 0
  const checks = []
  for (const [index, item] of items.entries()) {
    const ref = await reference(item, index)
    const previewMatches = isDeepStrictEqual(rendered?.items[index], ref.view)
    const requestMatches = isDeepStrictEqual(blocks.slice(cursor, cursor + ref.blocks.length), ref.blocks)
    if (!previewMatches) issues.push('preview:' + index)
    if (!requestMatches) issues.push('request:' + index)
    checks.push({ index, kind: item.kind, bytes: ref.bytes, previewMatches, requestMatches })
    cursor += ref.blocks.length
  }
  if (cursor !== blocks.length) issues.push('block-count')
  return { ok: !issues.length, issues, bodyBytes: Buffer.byteLength(raw), checks }
}
