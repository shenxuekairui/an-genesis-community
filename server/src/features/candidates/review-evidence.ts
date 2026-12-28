// The review surface accepts literal evidence only. A plausible paraphrase
// without a direct match still has a source, but no confirmed value.
export function supportedBySelections(value: string | undefined, texts: readonly string[], refCount: number) {
  if (!value || !texts.length || texts.length !== refCount) return false
  if (texts.length === 1) {
    const source = texts[0]!.trim()
    if (source === value) return true
    // A standalone numeric reading may follow a label. Preserve the exact
    // sign, magnitude and decimal places. Never drop a unit or qualifier.
    if (!/^[+−-]?\d+(?:\.\d+)?$/.test(value) || !source.endsWith(value)) return false
    const label = source.slice(0, -value.length)
    return /^[\p{L} ]+[\s:：=]$/u.test(label) && !/(?:约|近|超过|不足|至少|至多)\s*$/.test(label)
  }

  // Multi-selection summaries must cite every subject verbatim. An omitted
  // subject on a subsequent clause can only be supplied from its own selection.
  const split = (line: string) => line.split(/[，,]/u).map(part => part.trim())
  const claims = split(value)
  const groups = texts.map(split)
  const heads = groups.map(parts => parts[0]!)
  if (heads.some(head => !head || !claims.includes(head))) return false
  return claims.every(claim => {
    if (heads.includes(claim)) return true
    return groups.some(([head, ...details]) => details.some(detail => {
      if (!detail || !claim.endsWith(detail)) return false
      const subject = claim.slice(0, -detail.length)
      return subject.length > 0 && head!.startsWith(subject) &&
        heads.filter(prefix => prefix.startsWith(subject)).length === 1
    }))
  })
}
