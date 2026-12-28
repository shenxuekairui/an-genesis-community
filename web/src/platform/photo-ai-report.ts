import type { ModelSuggestion, ModelSuggestions } from '../../../contracts/model-suggestions.ts'
import type { AiReport } from './photo-ai-types.ts'

type Section = keyof AiReport['sections']
const roles: Partial<Record<ModelSuggestion['role'], [Section, string]>> = {
  operation: ['procedure', ''], duration: ['procedure', '时长'], timepoint: ['procedure', '时点'],
  observation: ['observation', ''], result: ['result', ''], plan: ['plan', ''],
  hypothesis: ['interpretation', '假设'], interpretation: ['interpretation', '解释'],
}

// Use only literal excerpts for the editable proposal. The model's own transcript
// can rule an excerpt out, but cannot attest to correctness or field provenance.
function excerpt(transcript: string, value: string, role: ModelSuggestion['role']) {
  if (role !== 'plan' && /^(?:计划|拟于|打算|下次|将要|待办|预计|待测|准备于|\bplan(?:ned)?\b)/i.test(value.trim())) return false
  let start = transcript.indexOf(value)
  if (start < 0) return false
  let hits = 0
  do {
    if (++hits > 32) return false // Too many occurrences to disambiguate safely.
    const before = transcript.slice(Math.max(0, start - 80), start)
    const after = transcript.slice(start + value.length, start + value.length + 16)
    // Do not copy a substring that drops a sign, boundary, denial or future intent.
    if ((/^[\d.]/.test(value) && /(?:[\d.]|[+−–<>±≈≤≥-]\s*)$/.test(before)) ||
        (/\d$/.test(value) && /^([.\d]|\s*[%°μµa-zA-Z])/.test(after)) ||
        /(?:未|不|无|没|否认|可能|疑似|\bnot\b|\bno\b)[^，。；\n,;]*$/i.test(before)) return false
    if (role !== 'plan' && /(?:计划|拟于|打算|下次|将要|待办|预计|待测|准备于|\bplan(?:ned)?\b)[^，。；\n,;]*$/i.test(before)) return false
    start = transcript.indexOf(value, start + value.length)
  } while (start >= 0)
  return true
}

// A transcript is flat. Only use an adjacent heading when there is one
// selected page and the entire matching line occurs exactly once.
function outline(lines: string[], suggestions: ModelSuggestion[]) {
  const uncertain = suggestions.filter(s => s.uncertain && s.value).map(s => s.value!)
  const usable = (s: string) => !uncertain.some(v => s.includes(v) || v.includes(s)) &&
    !/[\p{Bidi_Control}\p{Cc}]/u.test(s)
  const question = lines.slice(0, 5).findIndex(s =>
    s.length <= 80 && /(?:如何|是否|怎样|有何|为何|[?？]$)/u.test(s) && usable(s))
  const above = lines[question - 1] ?? ''
  const title = above.length <= 48 && usable(above) &&
    /^[\p{L}\p{N}（）()· \-]+(?:观察|实验|试验|记录|测定|比较|分析|检测|测量|测试|对比|对照表|记录表)$/u.test(above) ? above : ''
  const missing = lines.filter(s => /^(?:缺项|缺失项)[：:\s]+\S/u.test(s) && s.length <= 200 && usable(s))

  // An explicit recording instruction is context, never an executed step.
  // Keep its literal line even if the provider paraphrases it or omits a candidate.
  const requirements = lines.filter(s => s.length <= 200 && usable(s) &&
    /(?:分别|独立|分开)(?:实验)?记录/u.test(s) && /(?:保留|要求|请|分别|需要|应当|须)/u.test(s))
  function locate(value: string) {
    const index = lines.findIndex(line => line.includes(value))
    if (index < 0 || lines.some((line, i) => i !== index && line.includes(value))) return
    const line = lines[index]!
    const header = lines[index - 1] ?? ''
    if (!usable(line)) return
    const label = /^(缺项|缺失项|行动|待办|后续行动|讨论|计划|目的|实验目的)[：:\s]+/u.exec(line)?.[1]
    const group = header.length <= 60 && usable(header) &&
      /^(?:\d{1,3}[.、]?\s*)?(?:实验|试验|讨论|样品|组别)\s*[/：:]\s*\S/u.test(header) ? header : ''
    return { label, group, line, question: index === question }
  }
  return { title, purpose: lines[question], locate, missing, requirements }
}

export function organizePhotoReport({ suggestions, transcript }: ModelSuggestions, inputCount = 1): AiReport {
  const sections: AiReport['sections'] = {}
  const warnings = ['AI 整理草稿。请对照原图核对数值、单位、否定词和各组归属。']
  const page = inputCount === 1 && suggestions.every(s => s.sourceRefs.every(r =>
    r.locator.kind === 'page' && r.locator.page === 1))
    ? outline(transcript.split(/\r?\n/).map(s => s.trim()).filter(Boolean), suggestions) : undefined
  const notes: string[] = []
  const observations: { group: string, text: string }[] = []
  const groups = new Set<string>()
  const times: { line: string, value: string }[] = []
  const skipped = new Set<number>()
  const seen = new Set<string>()
  const pageNumbers = new Set<number>()
  let repeated = false
  for (const suggestion of suggestions) {
    const { role, sourceRefs, uncertain, value } = suggestion
    const field = roles[role]
    const pages = [...new Set(sourceRefs.flatMap(({ locator }) => locator.kind === 'page' ? [locator.page] : []))]
    if (!field || uncertain || !value?.trim() || !pages.length || sourceRefs.some(r => r.locator.kind !== 'page') ||
        !excerpt(transcript, value, role)) {
      for (const page of pages) skipped.add(page)
      continue
    }
    for (const page of pages) pageNumbers.add(page)
    let [section, label] = field
    const key = role + '/' + value
    if (seen.has(key)) repeated = true
    seen.add(key)
    const source = '图 ' + pages.join('、') + ' · '
    const location = page?.locate(value)
    const tag = location?.label
    const group = location?.group
    if (tag === '缺项' || tag === '缺失项') {
      if (location && !page?.missing.includes(location.line)) notes.push(source + location.line)
      continue
    }
    if (location?.question) {
      if (page?.purpose) sections.purpose = source + page.purpose
      continue
    }
    if (location && page?.requirements.includes(location.line)) continue
    if (role === 'plan' && /(?:分别|独立|分开)(?:实验)?记录/u.test(value)) {
      notes.push(source + '记录要求 · ' + value)
      continue
    }
    if (tag === '行动' || tag === '待办' || tag === '后续行动') { section = 'todo'; label = '' }
    if (tag === '计划') { section = 'plan'; label = '' }
    if (tag === '目的' || tag === '实验目的') { section = 'purpose'; label = '' }
    if (tag === '讨论' || group?.includes('讨论')) { section = 'interpretation'; label = group ? '' : '讨论' }
    const text = group && section === 'observation' && location.line.length <= 240 ? location.line : value
    if (section === 'observation' && group) {
      groups.add(group)
      observations.push({ group, text })
    }
    const line = source + (group ? group + ' · ' : '') + (label ? label + ' ' : '') + text
    if ((role === 'timepoint' || role === 'duration') && section === 'procedure' && !group && page) {
      times.push({ line, value })
      continue
    }
    sections[section] = sections[section] ? sections[section] + '\n' + line : line
  }

  // Avoid a single detached time implying one shared measurement when
  // the complete observations already carry it separately for each group.
  let checkTime = false
  for (const { line, value } of times) {
    const inGroups = new Set(observations.filter(s => s.text.includes(value)).map(s => s.group))
    if (inGroups.size > 1 && times.filter(t => t.value === value).length === 1) continue
    if (groups.size > 1) checkTime = true
    sections.procedure = sections.procedure ? sections.procedure + '\n' + line : line
  }
  if (checkTime) warnings.push('部分时间没有明确归属，请对照原图确认对应组别。')
  if (page && pageNumbers.size) for (const line of page.requirements) notes.push('图 1 · 记录要求 · ' + line)
  if (page && pageNumbers.size) for (const line of page.missing) notes.push('图 1 · ' + line)
  if (groups.size > 1 || notes.some(s => s.includes('记录要求'))) {
    warnings.push('本次将保存一份草稿。若需分开记录，请按组核对，分别建稿。')
  }
  if (skipped.size) warnings.push('图 ' + [...skipped].join('、') + ' 有建议未填入。请从转写定位，对照原图补充。')
  if (repeated) warnings.push('相同内容已逐条保留，请核对每条的实验归属。')
  const structured = Object.keys(sections).length > 0 || notes.length > 0
  const fallback = '照片实验记录 · 图 ' + [...pageNumbers].sort((a, b) => a - b).join('、')
  let body = structured ? [page?.title || fallback, ...notes].join('\n') : ''
  if (structured && page?.purpose && !sections.purpose) sections.purpose = '图 1 · ' + page.purpose
  if (!structured) {
    warnings.push('没有可直接分节的内容，请核对原图后手动填写。')
    if (!suggestions.length && transcript.trim()) body = '待核对转写\n' + transcript
  }
  // Reserve room for the experiment envelope and references inside the 64 KiB
  // command limit. Never silently drop individual rows or truncate a number.
  if (new TextEncoder().encode(JSON.stringify({ body, sections })).length > 56 * 1024) {
    return { transcript, body: '', sections: {}, warnings: [warnings[0]!,
      '整理结果过长，未自动填入。完整转写已保留，请核对后摘录到记录中。'] }
  }
  return { transcript, body, sections, warnings }
}
