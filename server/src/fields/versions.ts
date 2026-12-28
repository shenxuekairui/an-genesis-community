import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import {
  isFieldDefinition, isFieldVersion, type FieldDefinition, type FieldVersion,
} from '../../../contracts/field-definition.ts'

// Stable meaning is independent of display name, presentation order and
// display unit. Versioned definitions are compared without converting values.
function semantics(definition: FieldDefinition) {
  const { meaning, subject, method, role, timepoint, reference, input } = definition
  return {
    meaning, subject, method, role, timepoint, reference, kind: input.kind,
    columns: input.kind === 'table'
      ? new Map(input.columns.map(c => [c.key, c.input.kind]))
      : undefined,
  }
}

export function isFieldHistory(rows: unknown): rows is FieldVersion[] {
  if (!Array.isArray(rows) || !rows.length) return false
  const first: unknown = rows[0]
  if (!isFieldVersion(first)) return false
  const anchor = semantics(first.definition)
  const ids = new Set<string>()
  for (const [index, row] of rows.entries()) {
    if (!isFieldVersion(row) || row.fieldId !== first.fieldId || row.version !== index + 1 ||
        ids.has(row.fieldVersionId) || !isDeepStrictEqual(anchor, semantics(row.definition))) return false
    ids.add(row.fieldVersionId)
  }
  return true
}

// The host supplies the current locked head. A missing head with a nonzero
// baseline must never silently create a new field.
export function defineField(previous: FieldVersion | null, baseVersion: number, input: unknown): FieldVersion {
  if (previous !== null && !isFieldVersion(previous)) throw new Error('INVALID_FIELD_HISTORY')
  if (baseVersion !== (previous?.version ?? 0)) throw new Error('VERSION_CONFLICT')
  if (!isFieldDefinition(input)) throw new Error('INVALID_FIELD')
  if (previous && !isDeepStrictEqual(semantics(previous.definition), semantics(input))) {
    throw new Error('NEW_FIELD_REQUIRED')
  }
  const version: FieldVersion = {
    fieldId: previous?.fieldId ?? randomUUID(), fieldVersionId: randomUUID(), version: baseVersion + 1,
    definition: structuredClone(input),
  }
  if (!isFieldVersion(version)) throw new Error('INVALID_FIELD_VERSION')
  return version
}
