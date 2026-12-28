import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { isFieldVersion, type FieldVersion } from '../../../contracts/field-definition.ts'
import {
  isTemplateVersion, isWriteTemplate, type TemplateVersion,
} from '../../../contracts/template-version.ts'

// The host supplies the locked space's verified field history by version ID.
// Never accept a client-provided field dictionary or resolve by label.
type Fields = ReadonlyMap<string, FieldVersion>

function matchesLayout(row: TemplateVersion, fields: Fields) {
  const slots = row.content.modules.flatMap(section => section.fields)
  return row.pins.every((pin, index) => {
    const exact = fields.get(pin.fieldVersionId)
    return isFieldVersion(exact) && pin.fieldId === exact.fieldId &&
      pin.fieldVersionId === exact.fieldVersionId && pin.version === exact.version &&
      isDeepStrictEqual(slots[index]!.definition, exact.definition)
  })
}

export function isTemplateHistory(rows: unknown, fields: Fields): rows is TemplateVersion[] {
  if (!Array.isArray(rows) || !rows.length) return false
  let previous: TemplateVersion | undefined
  for (const [index, row] of rows.entries()) {
    if (!isTemplateVersion(row) || row.version !== index + 1 || !matchesLayout(row, fields)) return false
    if (previous) {
      if (previous.templateId !== row.templateId || previous.removed) return false
      if (row.removed && (!isDeepStrictEqual(previous.content, row.content) ||
        !isDeepStrictEqual(previous.pins, row.pins))) return false
    }
    previous = row
  }
  return true
}

export function defineTemplate(head: TemplateVersion | null, input: unknown, fields: Fields): TemplateVersion {
  if (!isWriteTemplate(input)) throw new Error('INVALID_TEMPLATE')
  if (head && (!isTemplateVersion(head) || !matchesLayout(head, fields))) throw new Error('INVALID_TEMPLATE_HISTORY')
  if (input.action === 'create') {
    if (head) throw new Error('VERSION_CONFLICT')
  } else {
    if (!head || head.templateId !== input.templateId || head.version !== input.baseVersion) {
      throw new Error('VERSION_CONFLICT')
    }
    if (head.removed) throw new Error('TEMPLATE_REMOVED')
  }
  const { content, pins } = input.action === 'remove' ? head! : input
  const next = {
    templateId: head?.templateId ?? randomUUID(), version: (head?.version ?? 0) + 1,
    removed: input.action === 'remove', content: structuredClone(content), pins: structuredClone(pins),
  }
  if (!isTemplateVersion(next) || !matchesLayout(next, fields)) throw new Error('INVALID_TEMPLATE')
  return next
}

// A saved revision may resolve a historical pin indefinitely. New writes
// must recheck the preview against the current head inside the account lock.
export function resolveTemplate(history: unknown, fields: Fields, pin: Pick<TemplateVersion, 'templateId' | 'version'>,
  mode: 'historical' | 'create') {
  if (!isTemplateHistory(history, fields)) throw new Error('INVALID_TEMPLATE_HISTORY')
  const row = history[pin.version - 1]
  if (!row || row.templateId !== pin.templateId || row.version !== pin.version || row.removed) {
    throw new Error('INVALID_TEMPLATE_PIN')
  }
  if (mode !== 'historical' && (mode !== 'create' || row !== history.at(-1))) throw new Error('STALE_PREVIEW')
  return structuredClone({ templateId: row.templateId, version: row.version, content: row.content,
    fields: row.pins.map(ref => fields.get(ref.fieldVersionId)!) })
}
