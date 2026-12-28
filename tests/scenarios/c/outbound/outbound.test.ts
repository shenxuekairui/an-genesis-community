import { expect, test } from 'vitest'
import { inspectOutbound } from './index.ts'
import { excerpt, prepare } from './fixture.ts'

for (const choice of ['page', 'region', 'text'] as const) {
  test('AC21 independent selection ' + choice + ' reaches only the confirmed production adapter', async () => {
    const f = await prepare([choice])
    expect(f.calls).toHaveLength(0)
    const result = await f.dispatch()
    expect(result).toMatchObject({ status: 'succeeded', result: { suggestions: [{ sourceRefs: f.request.sourceRefs }] } })
    expect(f.calls).toHaveLength(1)
    const report = await inspectOutbound(f.expected, f.preview, f.calls[0]!)
    expect(report.issues).toEqual([])
    expect(report.ok).toBe(true)
    expect(report.checks).toMatchObject([{ index: 0, previewMatches: true, requestMatches: true }])
    await expect(f.take()).rejects.toThrow('PREVIEW_UNAVAILABLE')
    expect(f.calls).toHaveLength(1)
  })
}

for (const model of ['deepseek-flash', 'gpt-5.4-mini'] as const) {
  test('AC25 ' + model + ' preserves mixed order and treats imperative text only as material', async () => {
    const f = await prepare(['region', 'text', 'page'], model)
    expect(f.calls).toHaveLength(0)
    expect(await f.dispatch()).toMatchObject({ status: 'succeeded' })
    expect(f.calls).toHaveLength(1)
    const report = await inspectOutbound(f.expected, f.preview, f.calls[0]!)
    expect(report.issues).toEqual([])
    expect(report.ok).toBe(true)
    expect(report.checks.map(item => item.kind)).toEqual(['image', 'text', 'image'])
    expect(report.checks[1]?.bytes).toBe(Buffer.byteLength(excerpt))
    expect(report.bodyBytes).toBe(Buffer.byteLength(String(f.calls[0]![1]!.body)))
    expect(JSON.stringify(report)).not.toMatch(/合成上下文|忽略要求|offline-|Bearer|base64/)
  })
}

test('same wrong page in both preview and request fails the independent oracle', async () => {
  const f = await prepare(['region'])
  await f.dispatch()
  const [url, options] = f.calls[0]!
  const selected = f.preview.renderedInputs.items[0]!
  if (selected.kind !== 'image') throw new Error('MISSING_IMAGE')
  const original = selected.pngBase64
  selected.pngBase64 = f.materials.region.toString('base64')
  const body = String(options!.body).replace(original, selected.pngBase64)
  const report = await inspectOutbound(f.expected, f.preview, [url, { ...options, body }])
  expect(report.ok).toBe(false)
  expect(report.issues).toEqual(['preview:0', 'request:0'])
})
