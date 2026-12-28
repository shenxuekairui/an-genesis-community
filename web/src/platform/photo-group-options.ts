import type { AiReport } from './photo-ai-types.ts'

const PAGE_ONE_PREFIX = '图 1 · '
const FALLBACK_TITLE = '照片实验记录 · 图 1'
const SINGLE_DRAFT_WARNING = '本次将保存一份草稿。若需分开记录，请按组核对，分别建稿。'
const GROUP_HEADING_RE = /^(?:\d{1,3}[.、]?\s*)?(?:实验|试验|样品|组别)\s*[/：:]\s*\S/u
const UNSAFE_TEXT_RE = /[\p{Bidi_Control}\p{Cc}]/u
const MAX_GROUP_COUNT = 8
const MAX_HEADING_LENGTH = 60
const MAX_DRAFT_BYTES = 56 * 1024

const OMITTED_SECTION_LABELS = [
  ['purpose', '实验目的'],
  ['materials', '材料'],
  ['plan', '实验计划'],
  ['procedure', '实验步骤'],
  ['result', '结果'],
  ['interpretation', '解释'],
  ['todo', '待办'],
] as const

const encoder = new TextEncoder()

function isSinglePageTag(tag: string | undefined): boolean {
  return tag === undefined || tag.trim() === '1'
}

function isSinglePageLine(line: string): boolean {
  const sourceTag = /^图\s*([\d、,，\s]+?)\s*·/u.exec(line)?.[1]
  const fallbackTag = /^照片实验记录\s*·\s*图\s*([\d、,，\s]+)/u.exec(line)?.[1]
  return isSinglePageTag(sourceTag) && isSinglePageTag(fallbackTag)
}

function isSinglePageWarning(warning: string): boolean {
  const sourceTag = /^图\s*([\d、,，\s]+?)\s*(?:有建议未填入|·)/u.exec(warning)?.[1]
  return isSinglePageTag(sourceTag)
}

function isValidHeading(heading: string): boolean {
  return (
    heading.length > 0 &&
    heading.length <= MAX_HEADING_LENGTH &&
    heading === heading.trim() &&
    !heading.includes('讨论') &&
    !UNSAFE_TEXT_RE.test(heading) &&
    GROUP_HEADING_RE.test(heading)
  )
}

function parseGroup(line: string): { heading: string, key: string, line: string } | null {
  if (!line.startsWith(PAGE_ONE_PREFIX)) return null
  const rest = line.slice(PAGE_ONE_PREFIX.length)
  const sep = rest.indexOf(' · ')
  if (sep < 0) return null
  const heading = rest.slice(0, sep)
  const text = rest.slice(sep + 3)
  if (!isValidHeading(heading) || !text.trim()) return null
  // Reject lines where another group heading appears as a separate delimited segment.
  if (text.split(' · ').some(part => isValidHeading(part.trim()))) return null
  return { heading, key: heading.replace(/\s+/g, ''), line }
}

function splitBody(body: string): { title: string, context: string[] } | null {
  const lines = body.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  if (!lines.every(isSinglePageLine)) return null
  const first = lines[0]
  if (!first) return { title: FALLBACK_TITLE, context: [] }
  if (first.startsWith(PAGE_ONE_PREFIX)) return { title: FALLBACK_TITLE, context: lines }
  if (UNSAFE_TEXT_RE.test(first)) return null
  return { title: first, context: lines.slice(1) }
}

export function photoGroupOptions(report: AiReport): { label: string, report: AiReport }[] {
  const observation = report.sections.observation
  if (!observation?.trim()) return []
  if (!report.warnings.every(isSinglePageWarning)) return []
  const bodyMeta = splitBody(report.body)
  if (!bodyMeta) return []

  const omittedLabels: string[] = []
  for (const [key, label] of OMITTED_SECTION_LABELS) {
    const value = report.sections[key]
    if (!value?.trim()) continue
    if (!value.split(/\r?\n/).every(isSinglePageLine)) return []
    omittedLabels.push(label)
  }

  const lines = observation.split(/\r?\n/)
  if (lines.length < 2 || lines.length > MAX_GROUP_COUNT) return []

  const groups: { heading: string, key: string, line: string }[] = []
  const seen = new Set<string>()
  for (const line of lines) {
    const parsed = parseGroup(line)
    if (!parsed || seen.has(parsed.key)) return []
    seen.add(parsed.key)
    groups.push(parsed)
  }

  const baseWarnings = report.warnings.filter(w => w !== SINGLE_DRAFT_WARNING)
  const options: { label: string, report: AiReport }[] = []

  for (const group of groups) {
    const bodyLines = [`${bodyMeta.title} · ${group.heading}`]
    if (bodyMeta.context.length) {
      bodyLines.push('共同说明', ...bodyMeta.context)
    }
    const body = bodyLines.join('\n')
    const sections: AiReport['sections'] = { observation: group.line }
    if (encoder.encode(JSON.stringify({ body, sections })).length > MAX_DRAFT_BYTES) return []

    const warnings = [...baseWarnings]
    warnings.push('只保留本组观察，不会自动保存。')
    if (bodyMeta.context.length) {
      warnings.push('请核对共同说明和缺项是否适用于本组。')
    }
    if (omittedLabels.length) {
      warnings.push(`已省略未分派或共同字段：${omittedLabels.join('、')}。`)
    }

    options.push({
      label: group.heading,
      report: { transcript: report.transcript, body, sections, warnings },
    })
  }

  return options
}
