import { Check, Equal } from '@sinclair/typebox/value'
import { isFieldVersion, type FieldVersion, type WriteField } from '../../../contracts/field-definition.ts'
import { id } from '../../../contracts/identity.ts'
import { isTemplatePage } from '../../../contracts/template-catalog.ts'
import { isTemplateVersion, type TemplateVersion, type WriteTemplate } from '../../../contracts/template-version.ts'
import type { InstallStarter } from '../../../contracts/starter-install.ts'

export type TemplateChanges = { title?: string, key?: string, label?: string, unit?: string }
type Write = { method: 'POST', body: InstallStarter | WriteTemplate | WriteField, operationId: string }
type Transport = (path: string, request: { signal: AbortSignal } & ({ method: 'GET' } | Write),
  status: 200 | 201) => Promise<unknown>

const path = '/record-templates'

// Traverse the private JSON snapshot, never array methods or getters on the
// caller's copy. A deleted slot must not be skipped as it would be by every().
function unchanged(original: unknown, current: unknown): boolean {
  if (original === null || typeof original !== 'object') return original === current
  if (!current || typeof current !== 'object' || Array.isArray(original) !== Array.isArray(current)) return false
  const keys = Reflect.ownKeys(original)
  if (keys.length !== Reflect.ownKeys(current).length) return false
  for (const key of keys) {
    const field = Object.getOwnPropertyDescriptor(current, key)
    const saved = Object.getOwnPropertyDescriptor(original, key)!
    if (!field || !('value' in field) || field.enumerable !== saved.enumerable ||
        !unchanged(saved.value, field.value)) return false
  }
  return true
}

export function starterClient(
  transport: Transport, guard: () => void, lifetime: AbortSignal, error: (code: string) => Error,
) {
  const issued = new WeakMap<TemplateVersion, TemplateVersion>()
  const cursors = { live: new Set<string>(), all: new Set<string>() }
  function active(signal?: AbortSignal) {
    guard()
    lifetime.throwIfAborted()
    signal?.throwIfAborted()
  }
  async function request(url: string, options: { method: 'GET' } | Write, signal?: AbortSignal) {
    active(signal)
    const combined = signal ? AbortSignal.any([lifetime, signal]) : lifetime
    try {
      return await transport(url, { ...options, signal: combined }, options.method === 'GET' ? 200 : 201)
    } finally {
      active(signal)
    }
  }
  function remember(value: TemplateVersion) {
    issued.set(value, structuredClone(value))
    return value
  }
  return {
    async install(key: string, operationId: string, signal?: AbortSignal) {
      active(signal)
      if (typeof key !== 'string' || !Check(id, operationId)) throw error('INVALID_INPUT')
      // Keep the starter catalog out of the initial notebook download.
      const { getBuiltInStarterTemplate } = await import('../../../modules/templates/catalog.ts')
      active(signal)
      const expected = getBuiltInStarterTemplate(key)
      if (!expected) throw error('INVALID_INPUT')
      const result = await request(path + '/starters', { method: 'POST', body: { key }, operationId }, signal)
      active(signal)
      if (!isTemplateVersion(result) || result.version !== 1 || result.removed ||
          result.pins.some(pin => pin.version !== 1) || !Equal(result.content, expected)) {
        throw error('INVALID_RESPONSE')
      }
      return remember(result)
    },
    async read(templateId: string, version?: number, signal?: AbortSignal) {
      active(signal)
      if (!Check(id, templateId) || version !== undefined &&
          (!Number.isInteger(version) || version < 1 || version > 2147483647)) throw error('INVALID_INPUT')
      const url = path + '/' + templateId + (version === undefined ? '' : '?version=' + version)
      const result = await request(url, { method: 'GET' }, signal)
      active(signal)
      if (!isTemplateVersion(result) || result.templateId !== templateId ||
          version !== undefined && result.version !== version) throw error('INVALID_RESPONSE')
      return remember(result)
    },
    async remove(template: TemplateVersion, operationId: string, signal?: AbortSignal) {
      active(signal)
      const original = issued.get(template)
      if (!original || original.removed || !Check(id, operationId) || !unchanged(original, template)) {
        throw error('INVALID_INPUT')
      }
      const body = { action: 'remove' as const, templateId: original.templateId, baseVersion: original.version }
      const result = await request(path, { method: 'POST', body, operationId }, signal)
      active(signal)
      if (!isTemplateVersion(result) ||
          !Equal(result, { ...original, version: original.version + 1, removed: true })) {
        throw error('INVALID_RESPONSE')
      }
      return remember(result)
    },
    // Check the head before allocating any new field versions. Review and
    // commit are separate so the user sees any newer field before writing.
    async prepareRevision(template: TemplateVersion, changes: TemplateChanges, signal?: AbortSignal) {
      active(signal)
      const original = issued.get(template)
      if (!original || original.removed || !unchanged(original, template)) throw error('INVALID_INPUT')
      const next = structuredClone(original)
      next.version++
      const { title, key, label, unit } = changes
      if (title !== undefined) next.content.title = title
      const index = next.pins.findIndex(pin => pin.key === key)
      const slot = next.content.modules.flatMap(section => section.fields)[index]
      const prior = original.content.modules.flatMap(section => section.fields)[index]
      const pin = next.pins[index]
      if (label !== undefined || unit !== undefined) {
        if (!slot || !pin || pin.key !== slot.key) throw error('INVALID_INPUT')
        if (label !== undefined) slot.definition.label = label
        if (unit !== undefined) {
          if (slot.definition.input.kind !== 'quantity') throw error('INVALID_INPUT')
          slot.definition.input.unit = unit
        }
      }
      if (!isTemplateVersion(next) || Equal(next.content, original.content)) throw error('INVALID_INPUT')
      const head = await request(path + '/' + original.templateId, { method: 'GET' }, signal)
      active(signal)
      if (!isTemplateVersion(head) || head.templateId !== original.templateId) throw error('INVALID_RESPONSE')
      if (!Equal(head, original)) throw error('VERSION_CONFLICT')
      let fieldWrite: Write | undefined
      let fieldHead: FieldVersion | undefined
      if (slot && pin && prior && !Equal(slot.definition, prior.definition)) {
        const latest = await request('/field-definitions/' + pin.fieldId, { method: 'GET' }, signal)
        active(signal)
        if (!isFieldVersion(latest) || latest.fieldId !== pin.fieldId || latest.version < pin.version ||
            (latest.version === pin.version && (latest.fieldVersionId !== pin.fieldVersionId ||
              !Equal(latest.definition, prior.definition)))) throw error('INVALID_RESPONSE')
        const target = structuredClone(latest.definition)
        target.label = slot.definition.label
        if (target.input.kind === 'quantity' && slot.definition.input.kind === 'quantity') {
          target.input.unit = slot.definition.input.unit
        }
        if (!Equal(target, slot.definition)) throw error('FIELD_CONFLICT')
        fieldHead = latest
        if (Equal(latest.definition, target)) {
          // A previous field save may have succeeded before a template conflict.
          pin.fieldVersionId = latest.fieldVersionId
          pin.version = latest.version
        } else {
          fieldWrite = { method: 'POST', operationId: crypto.randomUUID(),
            body: { fieldId: pin.fieldId, baseVersion: latest.version, definition: target } }
        }
      }
      const operationId = crypto.randomUUID()
      let fieldWritten = false
      return {
        latestField: fieldHead && structuredClone(fieldHead),
        get fieldWritten() { return fieldWritten },
        async save(writeSignal?: AbortSignal) {
          active(writeSignal)
          // Both commands have immutable, independent replay keys. Never
          // repeat an acknowledged field write after a lost template receipt.
          if (fieldWrite && !fieldWritten && pin && slot && fieldHead) {
            const saved = await request('/field-definitions', fieldWrite, writeSignal)
            active(writeSignal)
            if (!isFieldVersion(saved) || saved.fieldId !== pin.fieldId ||
                saved.version !== fieldHead.version + 1 || saved.fieldVersionId === fieldHead.fieldVersionId ||
                !Equal(saved.definition, slot.definition)) throw error('INVALID_RESPONSE')
            pin.version = saved.version
            pin.fieldVersionId = saved.fieldVersionId
            fieldWritten = true
          }
          if (!isTemplateVersion(next)) throw error('INVALID_RESPONSE')
          const body: WriteTemplate = { action: 'revise', templateId: next.templateId, baseVersion: original.version,
            content: next.content, pins: next.pins }
          const result = await request(path, { method: 'POST', operationId, body }, writeSignal)
          active(writeSignal)
          if (!isTemplateVersion(result) || !Equal(result, next)) throw error('INVALID_RESPONSE')
          return remember(result)
        },
      }
    },
    async list(after?: string, signal?: AbortSignal, includeRemoved = false) {
      active(signal)
      const allowed = includeRemoved ? cursors.all : cursors.live
      if (after !== undefined && !allowed.has(after)) throw error('INVALID_INPUT')
      const query = new URLSearchParams()
      if (includeRemoved) query.set('includeRemoved', 'true')
      if (after !== undefined) query.set('after', after)
      const url = path + (query.size ? '?' + query : '')
      const page = await request(url, { method: 'GET' }, signal)
      active(signal)
      if (!isTemplatePage(page) || page.items.some(row => (!includeRemoved && row.removed) || after !== undefined && row.templateId <= after)) {
        throw error('INVALID_RESPONSE')
      }
      if (page.next !== null) allowed.add(page.next)
      return page
    },
  }
}
