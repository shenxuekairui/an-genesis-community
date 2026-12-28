import sharp from 'sharp'
import { expect, test } from 'vitest'
import { inspectOutbound } from './index.ts'
import { excerpt as text, prepare } from './fixture.ts'

async function sample() {
  const f = await prepare(['region', 'text'])
  expect(await f.dispatch()).toMatchObject({ status: 'succeeded' })
  const [url, init] = f.calls[0]!
  const raw = String(init!.body)
  const audit = (body: string, preview = f.preview) =>
    inspectOutbound(f.expected, preview, [url, { ...init, body }])
  expect((await audit(raw)).ok).toBe(true)
  return { ...f, url, init, raw, audit }
}

test('a single adjacent pixel, metadata, a hidden pixel, a PNG trailer or the other page all fail', async () => {
  const f = await sample()
  const selected = f.preview.renderedInputs.items[0]!
  if (selected.kind !== 'image') throw new Error('MISSING_IMAGE')
  const clean = Buffer.from(selected.pngBase64, 'base64')
  const { data, info } = await sharp(clean).raw().toBuffer({ resolveWithObject: true })
  expect([info.width, info.height, info.channels]).toEqual([5, 4, 3])
  const adjacent = Buffer.from(data)
  adjacent.set([243, 2, 2], 0)
  const unmasked = Buffer.from(data)
  unmasked.set([24, 53, 34], 3 * (5 + 1))
  const encode = (bytes: Buffer) => sharp(bytes, { raw: { width: 5, height: 4, channels: 3 } }).png().toBuffer()
  const tagged = await sharp(clean).withExif({ IFD0: { ImageDescription: 'OFF_SCOPE_EXIF' } }).png().toBuffer()
  expect((await sharp(tagged).metadata()).exif?.includes('OFF_SCOPE_EXIF')).toBe(true)
  expect(await sharp(tagged).raw().toBuffer()).toEqual(data)
  for (const png of [await encode(adjacent), await encode(unmasked), tagged,
    Buffer.concat([clean, f.materials.region]), f.materials.page]) {
    const altered = f.raw.replace(selected.pngBase64, png.toString('base64'))
    expect((await f.audit(altered)).issues).toEqual(['request:0'])
    const forged = structuredClone(f.preview)
    forged.renderedInputs.items[0] = { kind: 'image', pngBase64: png.toString('base64') }
    expect((await f.audit(f.raw, forged)).issues).toEqual(['preview:0'])
    expect((await f.audit(altered, forged)).issues).toEqual(['preview:0', 'request:0'])
  }
})

test('the context, indices, instruction, canonical envelope and literal excerpt are all pinned', async () => {
  const { raw, audit, preview } = await sample()
  const marker = JSON.stringify(JSON.stringify({ index: 0, image: true }))
  const wrong = JSON.stringify(JSON.stringify({ index: 1, image: true }))
  const textBlock = JSON.stringify({ type: 'text', text: JSON.stringify({ index: 1, text }) })
  for (const [altered, issue] of [
    [raw.replace('合成上下文', '合成上下文和个人置顶'), 'context'],
    [raw.replace('只记录', '左界只记录'), 'request:1'],
    [raw.replace(marker, wrong), 'request:0'],
    [raw.replace('只提取实验材料', '附加指令'), 'instruction'],
    [raw.replace(textBlock, textBlock + ',' + textBlock), 'block-count'],
    [raw.replace('{"model"', '{"model":"OFF_SCOPE","model"'), 'envelope'],
    [raw.replace('{"model"', '{"target":"' + preview.previewId + '","model"'), 'envelope'],
    [raw.replace('deepseek-flash', 'gpt-5.4-mini'), 'envelope'],
    [raw.replace('data:image/png;base64,', 'file:other/'), 'request:0'],
    [raw.slice(0, -1), 'envelope'],
  ] as const) {
    const result = await audit(altered)
    expect(result.ok).toBe(false)
    expect(result.issues).toContain(issue)
    expect(JSON.stringify(result)).not.toContain(preview.previewId)
  }
  const forged = structuredClone(preview)
  forged.renderedInputs.context += '和个人置顶'
  forged.renderedInputs.items[1] = { kind: 'text', text: text + '右界' }
  const altered = raw.replace('合成上下文', '合成上下文和个人置顶').replace('整页”  ', '整页”  右界')
  expect((await audit(altered, forged)).issues).toEqual(['preview', 'context', 'preview:1', 'request:1'])
})

test('unapproved endpoint, referrer, headers and redirect policy cannot pass with a valid body', async () => {
  const { expected, preview, url, init } = await sample()
  const other = 'https://invalid.example/'
  const audit = (target: string, change: RequestInit) => inspectOutbound(expected, preview, [target, { ...init, ...change }])
  expect((await audit(other, {})).issues).toEqual(['transport'])
  for (const change of [{ referrer: other }, { redirect: 'follow' }, { credentials: 'include' },
    { headers: { ...init!.headers, 'X-Private': 'UNSELECTED' } }] as const) {
    expect((await audit(String(url), change)).issues).toEqual(['transport'])
  }
})
