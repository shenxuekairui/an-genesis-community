import type { SourceCatalogPort, SourceKey, SourcePage } from '../../../contracts/source-catalog.ts'
import type { DraftInput } from '../../../contracts/drafts.ts'
import { validateExternalInput } from '../views/capture/index.ts'
import {
  canonicalDirectoryPathKey, MAX_PATH_PREVIEW_ENTRIES, normalizePathLocator, parsePastedPathLines,
  validatePathTextCharacters,
} from '../../../modules/paths/index.ts'

type Row = SourcePage['items'][number]
export type SourceChoice = {
  key: SourceKey, position: number, display: string, device?: string,
  fileId?: string, sha256?: string, bytes?: number, path?: string, missing?: boolean, capturedAt?: string
}
export type LookupLine = {
  line: number, name: string, error?: string, candidates: SourceChoice[], location?: DraftInput['external'][number]
}

function choices(row: Row): SourceChoice[] {
  const { source, sourceId, version } = row
  const key = { sourceId, version }
  if (source.kind === 'text') return []
  if (source.kind === 'external') {
    const location = normalizePathLocator(source.locator, { allowAbsolute: true })
    if (!location.ok || location.isBrowserFakePath) return []
    const device = source.details?.device ?? source.device
    return [{ key, position: 0, display: source.locator, path: location.normalized,
      ...(device && { device }), missing: !!source.details?.missing }]
  }
  return source.files.map((file, i) => ({
    key, position: i + 1, display: file.relativePath ?? file.name, fileId: row.files[i]!.fileId,
    sha256: file.sha256, bytes: file.bytes, ...(file.relativePath && { path: file.relativePath }),
    ...(file.capturedAt && { capturedAt: file.capturedAt }),
  }))
}

export function stillMatches(row: Row, choice: SourceChoice) {
  if (row.sourceId !== choice.key.sourceId || row.version !== choice.key.version) return false
  const current: SourceChoice | undefined = choices(row)[Math.max(0, choice.position - 1)]
  return !!current && current.position === choice.position && current.display === choice.display &&
    current.fileId === choice.fileId && current.sha256 === choice.sha256 && current.bytes === choice.bytes &&
    current.device === choice.device && current.path === choice.path && current.capturedAt === choice.capturedAt
}

// The pasted text stays on this screen. Only opaque cursors from this binding
// are sent to the server. Do not declare a unique match on an incomplete list.
export async function lookupPaths(text: string, catalog: SourceCatalogPort, signal: AbortSignal): Promise<LookupLine[]> {
  const { inputs } = parsePastedPathLines(text)
  if (!inputs.length || inputs.length > MAX_PATH_PREVIEW_ENTRIES) throw new RangeError('LINE_COUNT')
  const results: LookupLine[] = []
  const names = new Map<string, LookupLine[]>(), paths = new Map<string, LookupLine[]>()
  for (const input of inputs) {
    const { locator, device } = input
    const value = normalizePathLocator(locator!, { allowAbsolute: true })
    const checked = validateExternalInput({ locator: locator!, device })
    const line: LookupLine = { line: input.line!, name: value.basename, candidates: [] }
    results.push(line)
    if (!checked.ok || !value.ok || value.isBrowserFakePath || !value.basename ||
        (device && validatePathTextCharacters(device).length)) {
      line.name = ''
      line.error = checked.ok ? '路径不可用，请核对越界、占位路径或特殊字符。' : checked.error
      continue
    }
    line.location = { kind: 'external', locator: checked.locator, ...(checked.device && { device: checked.device }) }
    const byName = !value.isAbsoluteLike && value.segments.length === 1
    const index = byName ? names : paths
    const key = JSON.stringify([device ?? null, canonicalDirectoryPathKey(byName ? value.basename : value.normalized)])
    const bucket = index.get(key)
    if (bucket) bucket.push(line)
    else index.set(key, [line])
  }
  if (!names.size && !paths.size) return results
  const cursors = new Set<string>(), seen = new Set<string>()
  // A different session can add another same-name original after the shelf
  // or a previous lookup loaded. Always start a fresh cursor chain.
  let page = await catalog.list({ limit: 100 }, signal)
  for (;;) {
    signal.throwIfAborted()
    for (const row of page.items) {
      if (seen.has(row.sourceId)) throw new Error('INCONSISTENT_CATALOG')
      seen.add(row.sourceId)
      for (const choice of choices(row)) {
        function offer(index: Map<string, LookupLine[]>, value: string) {
          const folded = canonicalDirectoryPathKey(value)
          for (const device of choice.device ? [null, choice.device] : [null]) {
            const key = JSON.stringify([device, folded])
            for (const line of index.get(key) ?? []) line.candidates.push(choice)
          }
        }
        if (choice.path) offer(paths, choice.path)
        offer(names, choice.path?.split('/').at(-1) ?? choice.display)
      }
    }
    const after = page.nextCursor
    if (!after) break
    if (cursors.has(after)) throw new Error('INCONSISTENT_CATALOG')
    cursors.add(after)
    page = await catalog.list({ after, limit: 100 }, signal)
  }
  return results
}
