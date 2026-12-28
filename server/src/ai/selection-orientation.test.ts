import { crc32 } from 'node:zlib'
import sharp from 'sharp'
import { expect, test } from 'vitest'
import { selectPage } from './selection.ts'

const pixels = Buffer.from('ff000000ff000000ffffffff000000808080', 'hex')
const image = () => sharp(pixels, { raw: { width: 3, height: 2, channels: 3 } })
const corner = { kind: 'region', page: 1, x: 0, y: 0, w: 0.5, h: 0.5 } as const

test('all eight EXIF transforms crop the displayed top left corner and pin the request before awaiting', async () => {
  const expected = ['ff0000', '0000ff', '808080', 'ffffff', 'ff0000', 'ffffff', '808080', '0000ff']
  for (const [index, color] of expected.entries()) {
    const bytes = await image().withMetadata({ orientation: index + 1 }).png().toBuffer()
    const region = { ...corner, x: 0 }
    const pending = selectPage(bytes, 1, region, new AbortController().signal)
    bytes.fill(0)
    region.x = 0.5
    const png = await pending
    expect((await sharp(png).raw().toBuffer()).toString('hex')).toBe(color)
  }
})

test('never falls back to the default frame of an animated PNG', async () => {
  const png = await image().png().toBuffer()
  const uint = (n: number) => {
    const bytes = Buffer.alloc(4)
    bytes.writeUInt32BE(n)
    return bytes
  }
  const chunk = (kind: string, ...parts: Buffer[]) => {
    const data = Buffer.concat([Buffer.from(kind), ...parts])
    return Buffer.concat([uint(data.length - 4), data, uint(crc32(data))])
  }
  const frame = (n: number) => chunk('fcTL', uint(n), uint(3), uint(2), uint(0), uint(0),
    Buffer.from([0, 1, 0, 10, 0, 0]))
  const start = png.indexOf('IDAT') - 4
  const end = start + png.readUInt32BE(start) + 12
  const animated = Buffer.concat([
    png.subarray(0, 33), chunk('acTL', uint(2), uint(0)), png.subarray(33, start),
    frame(0), png.subarray(start, end), frame(1), chunk('fdAT', uint(2), png.subarray(start + 8, end - 4)),
    png.subarray(end),
  ])
  expect(await sharp(animated).raw().toBuffer()).toEqual(pixels)
  await expect(selectPage(animated, 1, corner, new AbortController().signal)).rejects.toThrow('INVALID_SELECTION')
})
