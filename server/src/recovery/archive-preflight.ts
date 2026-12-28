// Internal metadata from a decoder, not an on-disk format. Directory names
// arrive without their final marker. Never decode/resolve a second time.
type Entry = { readonly path: string, readonly kind: string, readonly bytes: number }
type Limits = { maxPackedBytes: number, maxExpandedBytes: number, maxEntries: number }
type Result =
  | { ok: true, expandedBytes: number }
  | { ok: false, reason: 'FORMAT' | 'BUDGET' | 'ENTRY' | 'PATH' | 'CONFLICT' }

type Node = {
  name: string
  kind: 'implicit' | 'directory' | 'file'
  children: Map<string, Node>
}

const count = (n: number) => Number.isSafeInteger(n) && n >= 0
const deviceName = /^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9]|CONIN\$|CONOUT\$) *(?:\.|$)/u

function pathKey(name: string): string | undefined {
  // Compare conservatively across Windows and Linux. Keys never replace
  // original names. Reject aliases even for implicitly created parents.
  const key = name.normalize('NFKC').toUpperCase().normalize('NFKC')
  if (!key || /[\p{Cc}\p{Cs}\p{Cf}<>:"/\\|?*]|[.\s]$/u.test(key) || deviceName.test(key) ||
      Buffer.byteLength(name) > 255 || /~[0-9]/u.test(key)) return
  return key
}

function register(root: Node, path: string, kind: 'file' | 'directory'): 'PATH' | 'CONFLICT' | undefined {
  if (typeof path !== 'string' || path.length > 4096 || Buffer.byteLength(path) > 4096) return 'PATH'
  let node = root
  for (const name of path.split('/')) {
    const key = pathKey(name)
    if (!key) return 'PATH'
    if (node.kind === 'file') return 'CONFLICT'
    let child = node.children.get(key)
    if (!child) {
      child = { name, kind: 'implicit', children: new Map() }
      node.children.set(key, child)
    } else if (child.name !== name) return 'CONFLICT'
    node = child
  }
  if (node.kind !== 'implicit' || (kind === 'file' && node.children.size)) return 'CONFLICT'
  node.kind = kind
}

// Success covers declared sizes and names only. Before any restore, the
// staging reader must also bound actual output, match lengths and hashes,
// and verify ownership, manifest and references in isolation.
export function preflightArchive(
  format: string, packedBytes: number, entries: readonly Entry[], limits: Limits,
): Result {
  if (format !== 'eln-backup/1') return { ok: false, reason: 'FORMAT' }
  if (!limits || !count(limits.maxPackedBytes) || !count(limits.maxExpandedBytes) ||
      !count(limits.maxEntries) || !count(packedBytes) || !packedBytes ||
      packedBytes > limits.maxPackedBytes || !Array.isArray(entries) ||
      !entries.length || entries.length > limits.maxEntries) return { ok: false, reason: 'BUDGET' }

  const root: Node = { name: '', kind: 'directory', children: new Map() }
  let expandedBytes = 0
  for (const entry of entries) {
    if (!entry || (entry.kind !== 'file' && entry.kind !== 'directory') ||
        !count(entry.bytes) || (entry.kind === 'directory' && entry.bytes !== 0)) {
      return { ok: false, reason: 'ENTRY' }
    }
    if (entry.bytes > limits.maxExpandedBytes - expandedBytes) return { ok: false, reason: 'BUDGET' }
    const reason = register(root, entry.path, entry.kind)
    if (reason) return { ok: false, reason }
    expandedBytes += entry.bytes
  }
  return { ok: true, expandedBytes }
}
