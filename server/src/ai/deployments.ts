import { isProxy } from 'node:util/types'
import { Check } from '@sinclair/typebox/value'
import {
  isModelList, modelList, modelOption, renderedInputs, type ModelList, type ModelOption,
} from '../../../contracts/model-preview.ts'
import type { ModelAdapter } from './attempt.ts'

export type Deployment = { model: ModelOption, revision: string, adapter: ModelAdapter, proseAdapter?: ModelAdapter }
export type Deployments = ReturnType<typeof createDeployments>

function invalid(): never { throw new Error('INVALID_DEPLOYMENT') }

// Deployment configuration is local. Reject ambiguous inputs without executing
// accessors, iterators or serialization hooks while inspecting the configuration.
function data(value: object, key: string): unknown {
  const field = Object.getOwnPropertyDescriptor(value, key)
  if (!field?.enumerable || !Object.hasOwn(field, 'value')) invalid()
  return field.value
}

function fields(value: unknown, keys: string[], optional?: string) {
  if (!value || typeof value !== 'object' || isProxy(value) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value))) invalid()
  if (optional && Object.hasOwn(value, optional)) keys = [...keys, optional]
  if (Reflect.ownKeys(value).length !== keys.length) invalid()
  return Object.fromEntries(keys.map(key => [key, data(value, key)]))
}

function callable(value: unknown): ModelAdapter {
  if (typeof value !== 'function' || isProxy(value)) invalid()
  return value as ModelAdapter
}

// Report prose is rendered solely from the selected text of a saved version.
// A general vision capability grants no access to images on this path.
function textOnly(adapter: ModelAdapter): ModelAdapter {
  return async (input, signal) => {
    signal.throwIfAborted()
    const payload = structuredClone(input)
    if (!Check(renderedInputs, payload) || payload.context || payload.items.some(item => item.kind !== 'text')) {
      throw new Error('INVALID_INPUT')
    }
    return adapter(payload, signal)
  }
}

export function createDeployments(entries: readonly Deployment[] = []) {
  if (isProxy(entries) || !Array.isArray(entries) || entries.length > modelList.properties.items.maxItems! ||
      Reflect.ownKeys(entries).length !== entries.length + 1) invalid()
  const models: unknown[] = []
  const bindings: { revision: string, adapter: ModelAdapter, proseAdapter: ModelAdapter | undefined }[] = []
  for (let i = 0; i < entries.length; i++) {
    const entry = fields(data(entries, String(i)), ['model', 'revision', 'adapter'], 'proseAdapter')
    const { revision } = entry
    if (typeof revision !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:+-]{0,127}$/.test(revision)) invalid()
    models.push(fields(entry.model, Object.keys(modelOption.properties)))
    const proseAdapter = Object.hasOwn(entry, 'proseAdapter') ? callable(entry.proseAdapter) : undefined
    bindings.push({ revision, adapter: callable(entry.adapter), proseAdapter })
  }
  const catalog = { items: models }
  if (!isModelList(catalog)) invalid()
  const general = new Set(bindings.map(entry => entry.adapter))
  const prose: ModelList = { items: [] }
  const byId = new Map<string, Deployment>()
  for (const [index, model] of catalog.items.entries()) {
    // A surrogate pair spanning two labels is invalid when displayed separately.
    if (/[\p{Cs}]/u.test(model.name) || /[\p{Cs}]/u.test(model.service)) invalid()
    const { revision, adapter, proseAdapter } = bindings[index]!
    if (proseAdapter) {
      if (!model.text || general.has(proseAdapter)) invalid()
      prose.items.push({ ...model, vision: false })
    }
    // Keep server-only members out of JSON even on accidental serialization.
    const deployment = Object.defineProperties({ model: Object.freeze(model) }, {
      revision: { value: revision }, adapter: { value: adapter },
      ...(proseAdapter && { proseAdapter: { value: textOnly(proseAdapter) } }),
    }) as Deployment
    byId.set(model.modelId, Object.freeze(deployment))
  }
  return Object.freeze({
    list(): ModelList { return structuredClone(catalog) },
    listProse(): ModelList { return structuredClone(prose) },
    resolve(modelId: string): Deployment | undefined { return byId.get(modelId) },
  })
}
