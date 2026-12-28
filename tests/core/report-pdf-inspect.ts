import assert from 'node:assert/strict'
import { inflateSync } from 'node:zlib'

// Read the direct objects and Flate streams emitted by Edge/Skia. This is
// intentionally not a general parser for uploaded or third-party documents.
function objects(pdf: Buffer) {
  const raw = pdf.toString('latin1')
  assert.match(raw, /^%PDF-/)
  assert.match(raw, /%%EOF\s*$/)
  const dicts = new Map<number, string>()
  const streams = new Map<number, Buffer>()
  const object = /(?:^|\n)(\d+) 0 obj\s*/g
  let match: RegExpExecArray | null
  while ((match = object.exec(raw))) {
    const id = Number(match[1])
    const start = object.lastIndex
    const end = raw.indexOf('endobj', start)
    assert(end > start)
    const marker = raw.indexOf('stream', start)
    const stream = marker >= start && marker < end
    const dict = raw.slice(start, stream ? marker : end)
    dicts.set(id, dict)
    if (stream) {
      const size = Number(/\/Length\s+(\d+)/.exec(dict)?.[1])
      const offset = marker + (raw.startsWith('stream\r\n', marker) ? 8 : 7)
      assert(Number.isSafeInteger(size) && offset + size <= pdf.length)
      streams.set(id, pdf.subarray(offset, offset + size))
      object.lastIndex = offset + size
    } else object.lastIndex = end
  }
  function bytes(id: number) {
    const data = streams.get(id)
    assert(data?.length, 'Expected a nonempty PDF stream')
    return dicts.get(id)!.includes('/FlateDecode') ? inflateSync(data, { maxOutputLength: 32 * 1024 * 1024 }) : data
  }
  return { dicts, bytes }
}

function unicodeMap(data: string) {
  const width = /begincodespacerange\s*<([0-9a-f]+)>/i.exec(data)?.[1]?.length
  assert(width === 2 || width === 4, 'Missing glyph code width')
  const glyphs = new Map<number, string>()
  const decode = (hex: string) => Buffer.from(hex, 'hex').swap16().toString('utf16le')
  for (const [, block] of data.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const [, code, text] of block!.matchAll(/<([\da-f]+)>\s*<([\da-f]+)>/gi)) {
      glyphs.set(parseInt(code!, 16), decode(text!))
    }
  }
  for (const [, block] of data.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const [, low, high, target] of block!.matchAll(/<([\da-f]+)>\s*<([\da-f]+)>\s*<([\da-f]+)>/gi)) {
      const first = parseInt(low!, 16), last = parseInt(high!, 16)
      assert(last <= 65535)
      for (let i = first; i <= last; i++) glyphs.set(i, String.fromCodePoint(parseInt(target!, 16) + i - first))
    }
  }
  return (hex: string) => {
    assert.equal(hex.length % width, 0)
    let text = ''
    for (let i = 0; i < hex.length; i += width) {
      text += glyphs.get(parseInt(hex.slice(i, i + width), 16)) ?? '\uFFFD'
    }
    return text
  }
}

export function printedPages(pdf: Buffer) {
  const { dicts, bytes } = objects(pdf)
  const fonts = new Map<number, ReturnType<typeof unicodeMap>>()
  const embedded = new Set<number>()
  function font(id: number) {
    const known = fonts.get(id)
    if (known) return known
    const dict = dicts.get(id)!
    const descendant = /\/DescendantFonts\s*\[\s*(\d+) 0 R/.exec(dict)
    const face = descendant ? dicts.get(Number(descendant[1]))! : dict
    const descriptor = dicts.get(Number(/\/FontDescriptor\s+(\d+) 0 R/.exec(face)?.[1]))
    const file = /\/FontFile[23]?\s+(\d+) 0 R/.exec(descriptor ?? '')
    if (file) {
      assert(bytes(Number(file[1])).length > 100, 'Missing embedded font program')
    } else {
      // Type 3 subsets can embed individual glyph drawings instead of a font file.
      assert.match(face, /\/Subtype\s*\/Type3\b/)
      const procedures = /\/CharProcs\s*<<([\s\S]*?)>>/.exec(face)?.[1] ?? ''
      const glyphs = [...procedures.matchAll(/(\d+) 0 R/g)]
      assert(glyphs.length && glyphs.every(g => bytes(Number(g[1])).length > 0), 'Missing embedded glyphs')
    }
    embedded.add(id)
    const decode = unicodeMap(bytes(Number(/\/ToUnicode\s+(\d+) 0 R/.exec(dict)?.[1])).toString('latin1'))
    fonts.set(id, decode)
    return decode
  }
  const pages: string[] = []
  for (const page of dicts.values()) {
    if (!/\/Type\s*\/Page\b/.test(page)) continue
    const resources = new Map([...page.matchAll(/\/(F\d+)\s+(\d+) 0 R/g)].map(m => [m[1]!, Number(m[2])] as const))
    const content = bytes(Number(/\/Contents\s+(\d+) 0 R/.exec(page)?.[1])).toString('latin1')
    let decode: ReturnType<typeof unicodeMap> | undefined
    let text = ''
    for (const [, name, operand] of content.matchAll(/\/(F\d+)\s+[\d.]+\s+Tf\b|(<[\da-fA-F]+>|\[[^\]]*\])\s*T[jJ]\b/g)) {
      if (name) decode = font(resources.get(name)!)
      else {
        assert(decode)
        for (const [, hex] of operand!.matchAll(/<([\da-f]+)>/gi)) text += decode(hex!)
      }
    }
    assert(text.trim(), 'Printed page contained no readable text')
    pages.push(text.replace(/\s+/gu, ''))
  }
  assert(embedded.size > 0)
  return { pages, embedded: embedded.size }
}
