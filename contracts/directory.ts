import type { CreateSource } from './core.ts'

type Entry = Extract<CreateSource, { kind: 'managed' }>['files'][number]
const reserved = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$)(?:[ .]|$)/iu

// Validate the civil time separately. Parsing a timestamp directly can
// silently normalize February 30 or 24:00 on the receiving device.
export function validCaptureTime(value: string) {
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/u.test(value)) return false
  const civil = value.slice(0, 19)
  return Number.isFinite(Date.parse(value)) && new Date(civil + 'Z').toISOString().slice(0, 19) === civil
}

// Display metadata only. Never join a supplied name to a storage root.
// Legacy flat manifests can have duplicate names. Directory imports use
// a complete, case-insensitively unique set of explicit relative paths.
export function validDirectory(files: readonly Pick<Entry, 'name' | 'relativePath' | 'capturedAt'>[]) {
  for (const entry of files) {
    if (!entry || (entry.capturedAt !== undefined && !validCaptureTime(entry.capturedAt))) return false
  }
  if (!files.some(f => f.relativePath !== undefined)) return true
  const directories = new Set<string>()
  const leaves = new Set<string>()
  for (const { relativePath, name } of files) {
    if (!relativePath || relativePath.length > 4096) return false
    const parts = relativePath.split('/')
    if (parts.length > 128 || parts.at(-1) !== name) return false
    let path = ''
    for (const part of parts) {
      if (!part || part.length > 255 || part.trim() !== part || part.endsWith('.') || reserved.test(part) ||
          /[\\:*?"<>|\p{Cc}\p{Cs}\u2028-\u202e\u2066-\u2069]/u.test(part) || !/[^\s\p{Cf}]/u.test(part)) return false
      if (path) directories.add(path)
      path += '/' + part.normalize('NFC').toUpperCase().normalize('NFC')
      if (leaves.has(path)) return false
    }
    if (directories.has(path)) return false
    leaves.add(path)
  }
  return true
}
