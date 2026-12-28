import type { RenderedInputs } from '../../../contracts/model-preview.ts'

export const deepSeekModelId = 'deepseek-flash'

// https://api-docs.deepseek.com/zh-cn/guides/vision/
// Only inspect the IHDR of PNGs produced by selectPage. The limit applies
// to each rendered selection, not the source page or the number of texts.
// Reject before issuing a ticket, and again at dispatch. Never resize it.
export function withinImageLimits(modelId: string, input: RenderedInputs) {
  if (modelId !== deepSeekModelId) return true
  const images = input.items.filter(item => item.kind === 'image')
  const maxSide = images.length >= 15 ? 4096 : 8192
  return images.every(image => {
    const header = Buffer.from(image.pngBase64.slice(0, 32), 'base64')
    if (header.length !== 24 || header.toString('ascii', 12, 16) !== 'IHDR') return false
    const width = header.readUInt32BE(16), height = header.readUInt32BE(20)
    return width > 0 && height > 0 && width <= maxSide && height <= maxSide
  })
}
