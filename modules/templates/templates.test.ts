import { describe, expect, it } from 'vitest'
import {
  BUILT_IN_STARTER_TEMPLATE_KEYS,
  auditStarterTemplateHygiene,
  buildCreateTemplateCommand,
  buildG11FieldDraftBlueprints,
  cloneStarterTemplate,
  createBlankStarterTemplate,
  createComputationalNoSampleStarterTemplate,
  createFieldObservationStarterTemplate,
  createGeneralExperimentStarterTemplate,
  createMeasurementReadingStarterTemplate,
  createSamplePreparationStarterTemplate,
  extractStarterFieldDescriptors,
  getBuiltInStarterTemplate,
  isFieldDefinition,
  isStarterTemplate,
  isWriteTemplate,
  listBuiltInStarterCatalog,
  listBuiltInStarterKeys,
  listBuiltInStarterTemplates,
  rowKind,
  starterTemplate,
  toBatchTemplateHint,
  validateStarterTemplate,
  type FieldInput,
  type StarterTemplate,
  type TemplatePin,
} from './index.ts'

function makeUuidV4(counter: number): string {
  const hex = counter.toString(16).padStart(12, '0')
  return `00000000-0000-4000-8000-${hex}`
}

function makePinsForTemplate(template: StarterTemplate): TemplatePin[] {
  const descriptors = extractStarterFieldDescriptors(template)
  return descriptors.map((descriptor, idx) => ({
    key: descriptor.key,
    fieldId: makeUuidV4(idx * 2 + 1),
    fieldVersionId: makeUuidV4(idx * 2 + 2),
    version: 1,
  }))
}

function makeMinimalValidTemplate(overrides?: Partial<Record<string, unknown>>): Record<string, unknown> {
  return {
    key: 'custom_starter',
    title: '自定义测试模板',
    rowKind: 'run',
    modules: [
      {
        key: 'sec_one',
        label: '基础区块',
        hidden: false,
        fields: [
          {
            key: 'field_one',
            hint: '留空表示未填写；若确认为零请显式填写 0',
            hidden: false,
            compare: true,
            archivePrompt: true,
            definition: {
              label: '测试字段',
              meaning: '测试含义',
              subject: '测试对象',
              method: '测试方法',
              role: 'actual',
              input: { kind: 'quantity', unit: 'mg/mL' },
            },
          },
        ],
      },
    ],
    ...overrides,
  }
}

describe('B08 modules/templates public API & built-in catalog', () => {
  it('re-exports contract validators and schemas', () => {
    expect(typeof isStarterTemplate).toBe('function')
    expect(typeof isFieldDefinition).toBe('function')
    expect(typeof isWriteTemplate).toBe('function')
    expect(starterTemplate).toBeDefined()
    expect(rowKind).toBeDefined()
  })

  it('validates all 6 built-in starter templates for contract shape and hygiene', () => {
    const keys = listBuiltInStarterKeys()
    expect(keys).toEqual(BUILT_IN_STARTER_TEMPLATE_KEYS)
    expect(keys).toHaveLength(6)

    const templates = listBuiltInStarterTemplates()
    expect(templates).toHaveLength(6)

    for (const template of templates) {
      expect(isStarterTemplate(template)).toBe(true)
      expect(auditStarterTemplateHygiene(template)).toEqual([])
      const validated = validateStarterTemplate(template)
      expect(validated.ok).toBe(true)
      if (validated.ok) {
        expect(validated.template).toEqual(template)
        expect(validated.template).not.toBe(template)
      }

      const serialized = JSON.stringify(template)
      expect(serialized).not.toMatch(/\bAI\b|智能|大模型/)
    }
  })

  it('creates strictly empty blank_record starter template with no rowKind or fields', () => {
    const blank = createBlankStarterTemplate()
    expect(blank).toEqual({
      key: 'blank_record',
      title: '空白记录模板',
      modules: [],
    })
    expect('rowKind' in blank).toBe(false)
    expect(blank.modules).toHaveLength(0)
    expect(extractStarterFieldDescriptors(blank)).toEqual([])
  })

  it('general_experiment_run covers all 7 input kinds, all 6 roles, flags, timepoint/reference, and zero-vs-blank hint', () => {
    const template = createGeneralExperimentStarterTemplate()
    expect(template.key).toBe('general_experiment_run')
    expect(template.rowKind).toBe('run')

    const descriptors = extractStarterFieldDescriptors(template)
    const kinds = new Set<FieldInput['kind']>(descriptors.map((d) => d.definition.input.kind))
    expect(kinds).toEqual(
      new Set(['text', 'quantity', 'datetime', 'single', 'multiple', 'reference', 'table']),
    )

    const roles = new Set(descriptors.map((d) => d.definition.role))
    expect(roles).toEqual(
      new Set(['hypothesis', 'planned', 'actual', 'observation', 'result', 'interpretation']),
    )

    expect(descriptors.some((d) => d.hidden)).toBe(true)
    expect(descriptors.some((d) => d.compare)).toBe(true)
    expect(descriptors.some((d) => d.archivePrompt)).toBe(true)
    expect(descriptors.some((d) => d.definition.timepoint !== undefined)).toBe(true)
    expect(descriptors.some((d) => d.definition.reference !== undefined)).toBe(true)
    expect(descriptors.some((d) => d.hint?.includes('留空') && d.hint?.includes('0'))).toBe(true)
  })

  it('sample_preparation_batch uses rowKind sample, multi-column table, and zero pre-populated sample IDs', () => {
    const template = createSamplePreparationStarterTemplate()
    expect(template.key).toBe('sample_preparation_batch')
    expect(template.rowKind).toBe('sample')

    const descriptors = extractStarterFieldDescriptors(template)
    const kinds = new Set(descriptors.map((d) => d.definition.input.kind))
    expect(kinds).toEqual(
      new Set(['text', 'quantity', 'datetime', 'single', 'multiple', 'reference', 'table']),
    )
    const tableField = descriptors.find((d) => d.definition.input.kind === 'table')
    expect(tableField?.definition.input.kind).toBe('table')
    if (tableField?.definition.input.kind === 'table') {
      expect(tableField.definition.input.columns.length).toBeGreaterThanOrEqual(3)
    }
    expect(auditStarterTemplateHygiene(template)).toEqual([])
  })

  it('measurement_reading_sheet covers calibration, hidden interpretation reference, repeated table, and zero-vs-not-detected hints', () => {
    const template = createMeasurementReadingStarterTemplate()
    expect(template.key).toBe('measurement_reading_sheet')
    expect(template.rowKind).toBe('reading')

    const descriptors = extractStarterFieldDescriptors(template)
    expect(descriptors.some((d) => d.definition.timepoint !== undefined && d.definition.reference !== undefined)).toBe(
      true,
    )
    expect(descriptors.some((d) => d.compare)).toBe(true)
    expect(descriptors.some((d) => d.archivePrompt)).toBe(true)
    expect(
      descriptors.some(
        (d) =>
          d.hidden &&
          d.definition.role === 'interpretation' &&
          d.definition.input.kind === 'reference',
      ),
    ).toBe(true)
    expect(descriptors.some((d) => d.definition.input.kind === 'table')).toBe(true)
    expect(descriptors.some((d) => d.hint?.includes('未检出') && d.hint?.includes('0'))).toBe(true)
  })

  it('computational_simulation_nosample has zero physical sample wording or fields and covers eV/步 convergence', () => {
    const template = createComputationalNoSampleStarterTemplate()
    expect(template.key).toBe('computational_simulation_nosample')
    expect(template.rowKind).toBe('run')

    const serializedWithoutKey = JSON.stringify({ ...template, key: 'checked' })
    expect(serializedWithoutKey).not.toMatch(/样品|试样|sample/i)

    const descriptors = extractStarterFieldDescriptors(template)
    const units = descriptors
      .map((d) => (d.definition.input.kind === 'quantity' ? d.definition.input.unit : null))
      .filter((u): u is string => u !== null)
    expect(units).toContain('eV')
    expect(units).toContain('步')

    const kinds = new Set(descriptors.map((d) => d.definition.input.kind))
    expect(kinds).toEqual(
      new Set(['text', 'quantity', 'datetime', 'single', 'multiple', 'reference', 'table']),
    )
  })

  it('field_station_observation has zero physical sample dependency and covers station observation fields', () => {
    const template = createFieldObservationStarterTemplate()
    expect(template.key).toBe('field_station_observation')
    expect(template.rowKind).toBe('reading')

    const serialized = JSON.stringify(template)
    expect(serialized).not.toMatch(/样品|试样|sample/i)

    const descriptors = extractStarterFieldDescriptors(template)
    expect(descriptors.some((d) => d.definition.input.kind === 'multiple')).toBe(true)
    expect(descriptors.some((d) => d.definition.input.kind === 'reference')).toBe(true)
    expect(descriptors.some((d) => d.definition.input.kind === 'table')).toBe(true)
    expect(descriptors.some((d) => d.definition.timepoint !== undefined)).toBe(true)
    expect(descriptors.some((d) => d.hint?.includes('留空') && d.hint?.includes('0'))).toBe(true)
  })

  it('returns fresh independent object trees and is immune to prototype pollution lookups', () => {
    const first = getBuiltInStarterTemplate('general_experiment_run')
    const second = getBuiltInStarterTemplate('general_experiment_run')
    expect(first).not.toBeNull()
    expect(second).not.toBeNull()
    expect(first).toEqual(second)
    expect(first).not.toBe(second)
    expect(first?.modules).not.toBe(second?.modules)
    expect(first?.modules[0]?.fields).not.toBe(second?.modules[0]?.fields)

    // Mutate first tree via cast and verify second and fresh call remain untouched
    const mutableFirst = first as unknown as {
      title: string
      modules: Array<{ fields: Array<{ definition: { input: { options?: string[] } } }> }>
    }
    mutableFirst.title = '被篡改标题'
    const singleField = mutableFirst.modules[0]?.fields[1]
    singleField?.definition.input.options?.push('注入选项')

    const third = getBuiltInStarterTemplate('general_experiment_run')
    expect(third?.title).toBe('通用实验记录')
    const thirdSingle = third?.modules[0]?.fields[1]?.definition.input
    expect(thirdSingle?.kind).toBe('single')
    if (thirdSingle?.kind === 'single') {
      expect(thirdSingle.options).not.toContain('注入选项')
    }

    const keysA = listBuiltInStarterKeys() as string[]
    keysA.push('injected_key')
    expect(listBuiltInStarterKeys()).toHaveLength(6)

    for (const hostileKey of ['__proto__', 'constructor', 'toString', 'valueOf', 'hasOwnProperty', '', 'nonexistent']) {
      expect(getBuiltInStarterTemplate(hostileKey)).toBeNull()
    }
  })

  it('computes accurate dynamic catalog metadata with exact requiresPhysicalSample flags', () => {
    const catalog = listBuiltInStarterCatalog()
    expect(catalog).toHaveLength(6)

    const byKey = new Map(catalog.map((entry) => [entry.key, entry]))

    const blank = byKey.get('blank_record')
    expect(blank).toBeDefined()
    expect(blank?.category).toBe('blank')
    expect(blank?.requiresPhysicalSample).toBe(false)
    expect(blank?.removable).toBe(true)
    expect(blank !== undefined && 'rowKind' in blank).toBe(false)
    expect(blank?.moduleCount).toBe(0)
    expect(blank?.fieldCount).toBe(0)
    expect(blank?.inputKinds).toEqual([])

    expect(byKey.get('general_experiment_run')?.requiresPhysicalSample).toBe(false)
    expect(byKey.get('general_experiment_run')?.category).toBe('wet_lab')
    expect(byKey.get('general_experiment_run')?.rowKind).toBe('run')

    expect(byKey.get('sample_preparation_batch')?.requiresPhysicalSample).toBe(true)
    expect(byKey.get('sample_preparation_batch')?.category).toBe('wet_lab')
    expect(byKey.get('sample_preparation_batch')?.rowKind).toBe('sample')

    expect(byKey.get('measurement_reading_sheet')?.requiresPhysicalSample).toBe(false)
    expect(byKey.get('measurement_reading_sheet')?.category).toBe('characterization')
    expect(byKey.get('measurement_reading_sheet')?.rowKind).toBe('reading')

    expect(byKey.get('computational_simulation_nosample')?.requiresPhysicalSample).toBe(false)
    expect(byKey.get('computational_simulation_nosample')?.category).toBe('computational')
    expect(byKey.get('computational_simulation_nosample')?.rowKind).toBe('run')

    expect(byKey.get('field_station_observation')?.requiresPhysicalSample).toBe(false)
    expect(byKey.get('field_station_observation')?.category).toBe('field_observation')
    expect(byKey.get('field_station_observation')?.rowKind).toBe('reading')

    for (const entry of catalog) {
      expect(entry.removable).toBe(true)
      expect(entry.description).not.toMatch(/\bAI\b|智能|大模型/)
      expect([...entry.inputKinds]).toEqual([...entry.inputKinds].sort())
    }
  })
})

describe('B08 validateStarterTemplate, auditStarterTemplateHygiene & cloneStarterTemplate', () => {
  it('handles non-objects, arrays, cycles, and hostile throwing getters without crashing', () => {
    for (const bad of [null, undefined, 42, 'str', [], true]) {
      const result = validateStarterTemplate(bad)
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.issues.some((i) => i.code === 'INVALID_CONTRACT_SHAPE')).toBe(true)
      }
      expect(() => cloneStarterTemplate(bad as unknown as StarterTemplate)).toThrow(
        'INVALID_STARTER_TEMPLATE',
      )
      expect(() => extractStarterFieldDescriptors(bad as unknown as StarterTemplate)).toThrow(
        'INVALID_STARTER_TEMPLATE',
      )
      expect(() => toBatchTemplateHint(bad as unknown as StarterTemplate)).toThrow(
        'INVALID_STARTER_TEMPLATE',
      )
    }

    const cyclic: Record<string, unknown> = makeMinimalValidTemplate()
    cyclic.self = cyclic
    const cyclicResult = validateStarterTemplate(cyclic)
    expect(cyclicResult.ok).toBe(false)
    if (!cyclicResult.ok) {
      expect(cyclicResult.issues.some((i) => i.code === 'INVALID_CONTRACT_SHAPE')).toBe(true)
    }
    expect(() => cloneStarterTemplate(cyclic as unknown as StarterTemplate)).toThrow(
      'INVALID_STARTER_TEMPLATE',
    )

    const hostile = {}
    Object.defineProperty(hostile, 'modules', {
      enumerable: true,
      get() {
        throw new Error('boom')
      },
    })
    const hostileResult = validateStarterTemplate(hostile)
    expect(hostileResult.ok).toBe(false)
    if (!hostileResult.ok) {
      expect(hostileResult.issues.some((i) => i.code === 'INVALID_CONTRACT_SHAPE')).toBe(true)
    }
    expect(() => cloneStarterTemplate(hostile as unknown as StarterTemplate)).toThrow(
      'INVALID_STARTER_TEMPLATE',
    )
  })

  it('detects structural violations: duplicate keys, excessive counts, and invalid field definitions', () => {
    const dupModules = makeMinimalValidTemplate({
      modules: [
        { key: 'dup_mod', label: '模块一', hidden: false, fields: [] },
        { key: 'dup_mod', label: '模块二', hidden: false, fields: [] },
      ],
    })
    const dupModRes = validateStarterTemplate(dupModules)
    expect(dupModRes.ok).toBe(false)
    if (!dupModRes.ok) {
      expect(dupModRes.issues.some((i) => i.code === 'DUPLICATE_MODULE_KEY')).toBe(true)
    }

    const sampleField = {
      key: 'shared_field',
      hidden: false,
      compare: false,
      archivePrompt: false,
      definition: {
        label: '字段',
        meaning: '含义',
        subject: '对象',
        method: '方法',
        role: 'actual',
        input: { kind: 'text' },
      },
    }
    const dupFields = makeMinimalValidTemplate({
      modules: [
        { key: 'mod_a', label: '模块一', hidden: false, fields: [sampleField] },
        { key: 'mod_b', label: '模块二', hidden: false, fields: [sampleField] },
      ],
    })
    const dupFieldRes = validateStarterTemplate(dupFields)
    expect(dupFieldRes.ok).toBe(false)
    if (!dupFieldRes.ok) {
      expect(dupFieldRes.issues.some((i) => i.code === 'DUPLICATE_FIELD_KEY')).toBe(true)
    }

    const dupCols = makeMinimalValidTemplate({
      modules: [
        {
          key: 'mod_a',
          label: '表格模块',
          hidden: false,
          fields: [
            {
              key: 'tbl_field',
              hidden: false,
              compare: false,
              archivePrompt: false,
              definition: {
                label: '表格',
                meaning: '含义',
                subject: '对象',
                method: '方法',
                role: 'result',
                input: {
                  kind: 'table',
                  columns: [
                    { key: 'col_x', label: '列一', input: { kind: 'text' } },
                    { key: 'col_x', label: '列二', input: { kind: 'text' } },
                  ],
                },
              },
            },
          ],
        },
      ],
    })
    const dupColRes = validateStarterTemplate(dupCols)
    expect(dupColRes.ok).toBe(false)
    if (!dupColRes.ok) {
      expect(dupColRes.issues.some((i) => i.code === 'DUPLICATE_COLUMN_KEY')).toBe(true)
    }

    const tooManyModules = makeMinimalValidTemplate({
      modules: Array.from({ length: 33 }, (_, i) => ({
        key: `mod_${i}`,
        label: `模块${i}`,
        hidden: false,
        fields: [],
      })),
    })
    const modLimitRes = validateStarterTemplate(tooManyModules)
    expect(modLimitRes.ok).toBe(false)
    if (!modLimitRes.ok) {
      expect(modLimitRes.issues.some((i) => i.code === 'EXCESSIVE_MODULES')).toBe(true)
    }

    const makeField = (i: number) => ({
      key: `f_${i}`,
      hidden: false,
      compare: false,
      archivePrompt: false,
      definition: {
        label: `字段${i}`,
        meaning: '含义',
        subject: '对象',
        method: '方法',
        role: 'actual',
        input: { kind: 'text' },
      },
    })
    const tooManyFieldsInModule = makeMinimalValidTemplate({
      modules: [
        {
          key: 'mod_big',
          label: '大模块',
          hidden: false,
          fields: Array.from({ length: 129 }, (_, i) => makeField(i)),
        },
      ],
    })
    const fieldLimitRes = validateStarterTemplate(tooManyFieldsInModule)
    expect(fieldLimitRes.ok).toBe(false)
    if (!fieldLimitRes.ok) {
      expect(fieldLimitRes.issues.some((i) => i.code === 'EXCESSIVE_FIELDS')).toBe(true)
    }

    const tooManyTotalFields = makeMinimalValidTemplate({
      modules: [
        { key: 'm1', label: '模块一', hidden: false, fields: Array.from({ length: 100 }, (_, i) => makeField(i)) },
        { key: 'm2', label: '模块二', hidden: false, fields: Array.from({ length: 100 }, (_, i) => makeField(100 + i)) },
        { key: 'm3', label: '模块三', hidden: false, fields: Array.from({ length: 57 }, (_, i) => makeField(200 + i)) },
      ],
    })
    const totalFieldLimitRes = validateStarterTemplate(tooManyTotalFields)
    expect(totalFieldLimitRes.ok).toBe(false)
    if (!totalFieldLimitRes.ok) {
      expect(totalFieldLimitRes.issues.some((i) => i.code === 'EXCESSIVE_FIELDS')).toBe(true)
    }

    const tooManyColumns = makeMinimalValidTemplate({
      modules: [
        {
          key: 'mod_tbl',
          label: '宽表模块',
          hidden: false,
          fields: [
            {
              key: 'wide_table',
              hidden: false,
              compare: false,
              archivePrompt: false,
              definition: {
                label: '宽表',
                meaning: '含义',
                subject: '对象',
                method: '方法',
                role: 'result',
                input: {
                  kind: 'table',
                  columns: Array.from({ length: 65 }, (_, i) => ({
                    key: `c_${i}`,
                    label: `列${i}`,
                    input: { kind: 'text' },
                  })),
                },
              },
            },
          ],
        },
      ],
    })
    const colLimitRes = validateStarterTemplate(tooManyColumns)
    expect(colLimitRes.ok).toBe(false)
    if (!colLimitRes.ok) {
      expect(colLimitRes.issues.some((i) => i.code === 'EXCESSIVE_COLUMNS')).toBe(true)
    }

    const invalidFieldDef = makeMinimalValidTemplate({
      modules: [
        {
          key: 'mod_bad_def',
          label: '坏定义',
          hidden: false,
          fields: [
            {
              key: 'bad_opts',
              hidden: false,
              compare: false,
              archivePrompt: false,
              definition: {
                label: '重复选项',
                meaning: '含义',
                subject: '对象',
                method: '方法',
                role: 'planned',
                input: { kind: 'single', options: ['甲', ' 甲 '] },
              },
            },
          ],
        },
      ],
    })
    const badDefRes = validateStarterTemplate(invalidFieldDef)
    expect(badDefRes.ok).toBe(false)
    if (!badDefRes.ok) {
      expect(badDefRes.issues.some((i) => i.code === 'INVALID_FIELD_DEFINITION')).toBe(true)
    }
  })

  it('rejects all forbidden hygiene patterns including invisible-character obfuscation and forbidden payload keys', () => {
    const cases: ReadonlyArray<{ readonly text: string; readonly expectedCode: string }> = [
      { text: '引用 550e8400-e29b-41d4-a716-446655440000 说明', expectedCode: 'FORBIDDEN_UUID' },
      { text: '550e8400-\u200Be29b-41d4-a716-446655440000', expectedCode: 'FORBIDDEN_UUID' },
      { text: '联系 researcher@lab.example.org 确认', expectedCode: 'FORBIDDEN_EMAIL' },
      { text: 'researcher\u200B@lab.example.org', expectedCode: 'FORBIDDEN_EMAIL' },
      { text: '目录 C:\\Users\\lab\\raw.csv 留存', expectedCode: 'FORBIDDEN_PRIVATE_PATH' },
      { text: '路径 /Users/researcher/data/out.tsv', expectedCode: 'FORBIDDEN_PRIVATE_PATH' },
      { text: '路径 /home/operator/run.log', expectedCode: 'FORBIDDEN_PRIVATE_PATH' },
      { text: '共享 \\\\fileserver\\chemistry\\raw', expectedCode: 'FORBIDDEN_PRIVATE_PATH' },
      { text: '沿用 E-018 批次结果', expectedCode: 'FORBIDDEN_HISTORICAL_CODE' },
      { text: '参考 L-18 与 S-01 及 WF-1', expectedCode: 'FORBIDDEN_HISTORICAL_CODE' },
      { text: '批次 LOT-203 或 BATCH-09 或 RUN-7', expectedCode: 'FORBIDDEN_HISTORICAL_CODE' },
      { text: '日期 2026-04-15 记录', expectedCode: 'FORBIDDEN_HISTORICAL_DATE' },
      { text: '日期 2026/4/15 记录', expectedCode: 'FORBIDDEN_HISTORICAL_DATE' },
      { text: '２０２６－０４－１５', expectedCode: 'FORBIDDEN_HISTORICAL_DATE' },
    ]

    for (const testCase of cases) {
      const candidate = makeMinimalValidTemplate({ title: testCase.text })
      const res = validateStarterTemplate(candidate)
      expect(res.ok, `Expected rejection for: ${testCase.text}`).toBe(false)
      if (!res.ok) {
        expect(
          res.issues.some((i) => i.code === testCase.expectedCode),
          `Expected ${testCase.expectedCode} for "${testCase.text}", got ${res.issues.map((i) => i.code).join(',')}`,
        ).toBe(true)
      }
    }

    // Nested text positions (hint, unit, options, table column label/unit/options) are also scanned
    const nestedDirty = makeMinimalValidTemplate({
      modules: [
        {
          key: 'sec_nested',
          label: '正常区块',
          hidden: false,
          fields: [
            {
              key: 'nested_tbl',
              hint: '含路径 /users/alice/secret.csv 的提示',
              hidden: false,
              compare: false,
              archivePrompt: false,
              definition: {
                label: '表格',
                meaning: '含义',
                subject: '对象',
                method: '方法',
                role: 'result',
                timepoint: '2026-04-15',
                reference: 'E-018',
                input: {
                  kind: 'table',
                  columns: [
                    { key: 'col_a', label: '列 dev@lab.example.org', input: { kind: 'text' } },
                    {
                      key: 'col_b',
                      label: '列二',
                      input: { kind: 'single', options: ['正常', '550e8400-e29b-41d4-a716-446655440000'] },
                    },
                  ],
                },
              },
            },
          ],
        },
      ],
    })
    const nestedRes = validateStarterTemplate(nestedDirty)
    expect(nestedRes.ok).toBe(false)
    if (!nestedRes.ok) {
      const codes = new Set(nestedRes.issues.map((i) => i.code))
      expect(codes).toEqual(
        new Set([
          'FORBIDDEN_PRIVATE_PATH',
          'FORBIDDEN_HISTORICAL_DATE',
          'FORBIDDEN_HISTORICAL_CODE',
          'FORBIDDEN_EMAIL',
          'FORBIDDEN_UUID',
        ]),
      )
    }

    // Scientific notation and standard units must NOT trigger false positives
    const scientificOk = makeMinimalValidTemplate({
      title: '收敛阈值 1e-5 与浓度 mg/mL 对照说明',
    })
    expect(validateStarterTemplate(scientificOk).ok).toBe(true)

    // Forbidden payload / identity keys must be flagged
    for (const forbiddenKey of [
      'recordId',
      'fieldId',
      'fieldVersionId',
      'templateId',
      'sampleId',
      'sampleIds',
      'sourceId',
      'fileId',
      'runId',
      'measurementId',
      'userId',
      'spaceId',
      'authorId',
      'value',
      'values',
      'default',
      'files',
      'attachments',
      'rows',
      'samples',
    ]) {
      const tainted = makeMinimalValidTemplate({ [forbiddenKey]: 'leak' })
      const res = validateStarterTemplate(tainted)
      expect(res.ok).toBe(false)
      if (!res.ok) {
        expect(res.issues.some((i) => i.code === 'FORBIDDEN_KEY_OR_PAYLOAD')).toBe(true)
      }
    }
  })

  it('cloneStarterTemplate omits undefined optional keys and produces independent deep clone', () => {
    const blank = createBlankStarterTemplate()
    const blankClone = cloneStarterTemplate(blank)
    expect(blankClone).toEqual(blank)
    expect('rowKind' in blankClone).toBe(false)

    const general = createGeneralExperimentStarterTemplate()
    const generalClone = cloneStarterTemplate(general)
    expect(generalClone).toEqual(general)
    expect(generalClone).not.toBe(general)
    expect(generalClone.modules[0]).not.toBe(general.modules[0])
    expect(generalClone.modules[0]?.fields[0]?.definition).not.toBe(
      general.modules[0]?.fields[0]?.definition,
    )
    expect('timepoint' in (generalClone.modules[0]?.fields[0]?.definition ?? {})).toBe(false)
    expect('reference' in (generalClone.modules[0]?.fields[0]?.definition ?? {})).toBe(false)
  })
})

describe('B08 wiring helpers: B01 write command, B03 batch hint & G11 field blueprints', () => {
  it('buildCreateTemplateCommand builds valid WriteTemplate for blank and non-blank templates and rejects mismatches', () => {
    const blank = createBlankStarterTemplate()
    const blankCmd = buildCreateTemplateCommand(blank, [])
    expect(isWriteTemplate(blankCmd)).toBe(true)
    expect(blankCmd.action).toBe('create')

    const general = createGeneralExperimentStarterTemplate()
    const pins = makePinsForTemplate(general)
    const cmd = buildCreateTemplateCommand(general, pins)
    expect(isWriteTemplate(cmd)).toBe(true)
    expect(cmd.action).toBe('create')
    if (cmd.action === 'create') {
      expect(cmd.pins).toEqual(pins)
      expect(cmd.pins).not.toBe(pins)
      expect(cmd.content).toEqual(general)
      expect(cmd.content).not.toBe(general)
    }

    // Swapped pin order must fail
    const swapped = [...pins]
    const first = swapped[0]
    const second = swapped[1]
    if (first !== undefined && second !== undefined) {
      swapped[0] = second
      swapped[1] = first
    }
    expect(() => buildCreateTemplateCommand(general, swapped)).toThrow('INVALID_WRITE_TEMPLATE')

    // Missing pin must fail
    expect(() => buildCreateTemplateCommand(general, pins.slice(0, -1))).toThrow(
      'INVALID_WRITE_TEMPLATE',
    )

    // Duplicate fieldId === fieldVersionId must fail
    const badIdPins = pins.map((pin, idx) =>
      idx === 0 ? { ...pin, fieldVersionId: pin.fieldId } : pin,
    )
    expect(() => buildCreateTemplateCommand(general, badIdPins)).toThrow('INVALID_WRITE_TEMPLATE')

    // Extra property on pin must fail
    const extraKeyPins = pins.map((pin, idx) =>
      idx === 0 ? ({ ...pin, extra: true } as unknown as TemplatePin) : pin,
    )
    expect(() => buildCreateTemplateCommand(general, extraKeyPins)).toThrow('INVALID_WRITE_TEMPLATE')

    // Hygiene-violating template must fail even with valid pins
    const dirty = makeMinimalValidTemplate({ title: '联系 dev@lab.example.org' }) as unknown as StarterTemplate
    const dirtyPins: TemplatePin[] = [
      { key: 'field_one', fieldId: makeUuidV4(1), fieldVersionId: makeUuidV4(2), version: 1 },
    ]
    expect(() => buildCreateTemplateCommand(dirty, dirtyPins)).toThrow('INVALID_WRITE_TEMPLATE')
  })

  it('toBatchTemplateHint never fabricates rowKind for blank template and filters hidden/table/non-compare fields', () => {
    const blank = createBlankStarterTemplate()
    expect(toBatchTemplateHint(blank)).toBeNull()

    const blankWithFallback = toBatchTemplateHint(blank, {
      templateId: '  ',
      fallbackRowKind: 'reading',
    })
    expect(blankWithFallback).toEqual({
      templateName: '空白记录模板',
      defaultRowKind: 'reading',
      suggestedCommonHeaders: [],
    })
    expect(blankWithFallback !== null && 'templateId' in blankWithFallback).toBe(false)

    const general = createGeneralExperimentStarterTemplate()
    const generalHint = toBatchTemplateHint(general, { templateId: 'tpl_general_01' })
    expect(generalHint).toEqual({
      templateId: 'tpl_general_01',
      templateName: '通用实验记录',
      defaultRowKind: 'run',
      suggestedCommonHeaders: ['方案类型', '实际控制温度', '实际运行时长'],
    })

    // Custom template verifying hidden section, hidden field, table field, and duplicate labels are excluded/deduped
    const custom = {
      key: 'batch_filter_test',
      title: '批量过滤测试',
      rowKind: 'sample',
      modules: [
        {
          key: 'visible_mod',
          label: '可见模块',
          hidden: false,
          fields: [
            {
              key: 'a',
              hidden: false,
              compare: true,
              archivePrompt: false,
              definition: {
                label: '浓度',
                meaning: '含义',
                subject: '对象',
                method: '方法',
                role: 'planned',
                input: { kind: 'quantity', unit: 'mg/mL' },
              },
            },
            {
              key: 'b',
              hidden: false,
              compare: true,
              archivePrompt: false,
              definition: {
                label: '浓度',
                meaning: '重复标签含义',
                subject: '对象',
                method: '方法',
                role: 'actual',
                input: { kind: 'quantity', unit: 'mg/mL' },
              },
            },
            {
              key: 'c',
              hidden: true,
              compare: true,
              archivePrompt: false,
              definition: {
                label: '隐藏字段',
                meaning: '含义',
                subject: '对象',
                method: '方法',
                role: 'actual',
                input: { kind: 'text' },
              },
            },
            {
              key: 'd',
              hidden: false,
              compare: true,
              archivePrompt: false,
              definition: {
                label: '表格字段',
                meaning: '含义',
                subject: '对象',
                method: '方法',
                role: 'result',
                input: {
                  kind: 'table',
                  columns: [{ key: 'col_a', label: '列', input: { kind: 'text' } }],
                },
              },
            },
          ],
        },
        {
          key: 'hidden_mod',
          label: '隐藏模块',
          hidden: true,
          fields: [
            {
              key: 'e',
              hidden: false,
              compare: true,
              archivePrompt: false,
              definition: {
                label: '隐藏模块内字段',
                meaning: '含义',
                subject: '对象',
                method: '方法',
                role: 'actual',
                input: { kind: 'text' },
              },
            },
          ],
        },
      ],
    } satisfies StarterTemplate

    expect(toBatchTemplateHint(custom)).toEqual({
      templateName: '批量过滤测试',
      defaultRowKind: 'sample',
      suggestedCommonHeaders: ['浓度'],
    })
  })

  it('buildG11FieldDraftBlueprints maps descriptors and pins without proposedDefault', () => {
    const blank = createBlankStarterTemplate()
    expect(buildG11FieldDraftBlueprints(blank, [])).toEqual([])

    const general = createGeneralExperimentStarterTemplate()
    const pins = makePinsForTemplate(general)
    const blueprints = buildG11FieldDraftBlueprints(general, pins)

    expect(blueprints).toHaveLength(pins.length)
    for (let i = 0; i < blueprints.length; i += 1) {
      const bp = blueprints[i]
      const pin = pins[i]
      expect(bp?.fieldKey).toBe(pin?.key)
      expect(bp?.fieldVersionId).toBe(pin?.fieldVersionId)
      expect(bp?.version).toBe(pin?.version)
      expect(bp !== undefined && 'proposedDefault' in bp).toBe(false)
    }

    const singleBp = blueprints.find((b) => b.fieldKey === 'planned_protocol_mode')
    expect(singleBp?.kind).toBe('single')
    expect(singleBp?.showInComparison).toBe(true)
    expect(singleBp?.archiveRecommended).toBe(true)
    expect(singleBp?.hidden).toBe(false)
    expect(singleBp?.options).toEqual([
      { value: '常规流程', label: '常规流程' },
      { value: '对照验证', label: '对照验证' },
      { value: '参数探索', label: '参数探索' },
      { value: '复现核查', label: '复现核查' },
    ])

    const quantityBp = blueprints.find((b) => b.fieldKey === 'actual_reaction_temp')
    expect(quantityBp?.kind).toBe('quantity')
    expect(quantityBp?.unit).toBe('°C')
    expect(quantityBp?.description).toContain('留空')

    const tableBp = blueprints.find((b) => b.fieldKey === 'step_result_table')
    expect(tableBp?.kind).toBe('table')
    const tablePin = pins.find((p) => p.key === 'step_result_table')
    expect(tableBp?.columns).toHaveLength(4)
    expect(tableBp?.columns?.[0]).toEqual({
      columnKey: 'stage_name',
      columnVersionId: `${tablePin?.fieldVersionId}:stage_name`,
      version: 1,
      label: '阶段名称',
      kind: 'text',
    })
    expect(tableBp?.columns?.[1]?.unit).toBe('a.u.')
    expect(tableBp?.columns?.[2]?.options).toEqual([
      { value: '正常', label: '正常' },
      { value: '偏离', label: '偏离' },
      { value: '中止', label: '中止' },
    ])

    const hiddenBp = blueprints.find((b) => b.fieldKey === 'interpretation_basis')
    expect(hiddenBp?.hidden).toBe(true)
    expect(hiddenBp?.kind).toBe('reference')

    // Hidden module propagates hidden=true and omits description when hint is absent
    const hiddenModuleTpl = {
      key: 'hidden_mod_g11',
      title: '隐藏模块蓝图测试',
      rowKind: 'run',
      modules: [
        {
          key: 'collapsed_mod',
          label: '收起区块',
          hidden: true,
          fields: [
            {
              key: 'no_hint_field',
              hidden: false,
              compare: false,
              archivePrompt: true,
              definition: {
                label: '无提示字段',
                meaning: '含义',
                subject: '对象',
                method: '方法',
                role: 'observation',
                input: { kind: 'text' },
              },
            },
          ],
        },
      ],
    } satisfies StarterTemplate
    const hiddenModPins = makePinsForTemplate(hiddenModuleTpl)
    const hiddenModBps = buildG11FieldDraftBlueprints(hiddenModuleTpl, hiddenModPins)
    expect(hiddenModBps).toHaveLength(1)
    expect(hiddenModBps[0]?.hidden).toBe(true)
    expect(hiddenModBps[0] !== undefined && 'description' in hiddenModBps[0]).toBe(false)
    expect(hiddenModBps[0] !== undefined && 'proposedDefault' in hiddenModBps[0]).toBe(false)
  })
})

describe('B08 adversarial hardening regressions (P0-1, P1-1..P1-4, P2-1, P2-2)', () => {
  it('P0-1: single-pass snapshot eliminates TOCTOU getters on template, pins, and options', () => {
    let titleReads = 0
    const flipToDirty = {
      key: 'toctou_clean_first',
      get title() {
        titleReads += 1
        return titleReads === 1 ? '安全标题' : 'attacker@evil.example.org'
      },
      modules: [],
    }
    const cleanRes = validateStarterTemplate(flipToDirty)
    expect(titleReads).toBe(1)
    expect(cleanRes.ok).toBe(true)
    if (cleanRes.ok) {
      expect(cleanRes.template.title).toBe('安全标题')
    }

    let dirtyReads = 0
    const flipToClean = {
      key: 'toctou_dirty_first',
      get title() {
        dirtyReads += 1
        return dirtyReads === 1 ? 'attacker@evil.example.org' : '安全标题'
      },
      modules: [],
    }
    const dirtyRes = validateStarterTemplate(flipToClean)
    expect(dirtyReads).toBe(1)
    expect(dirtyRes.ok).toBe(false)
    if (!dirtyRes.ok) {
      expect(dirtyRes.issues.some((i) => i.code === 'FORBIDDEN_EMAIL')).toBe(true)
    }

    // TOCTOU getter on pins
    let pinReads = 0
    const singleFieldTpl = makeMinimalValidTemplate() as unknown as StarterTemplate
    const toctouPins = [
      {
        get key() {
          pinReads += 1
          return pinReads === 1 ? 'field_one' : 'evil_key'
        },
        fieldId: makeUuidV4(101),
        fieldVersionId: makeUuidV4(102),
        version: 1,
      },
    ] as unknown as TemplatePin[]
    const cmd = buildCreateTemplateCommand(singleFieldTpl, toctouPins)
    expect(pinReads).toBe(1)
    expect(cmd.action).toBe('create')
    if (cmd.action === 'create') {
      expect(cmd.pins[0]?.key).toBe('field_one')
    }

    // TOCTOU getter on toBatchTemplateHint options
    let optReads = 0
    const hint = toBatchTemplateHint(createBlankStarterTemplate(), {
      fallbackRowKind: 'run',
      get templateId() {
        optReads += 1
        return optReads === 1 ? 'tpl_safe' : 'bad\u0000id'
      },
    })
    expect(optReads).toBe(1)
    expect(hint?.templateId).toBe('tpl_safe')
  })

  it('P1-1: never throws uncaught errors on revoked Proxies or throwing Proxy traps across all public APIs', () => {
    const { proxy: revoked, revoke } = Proxy.revocable({}, {})
    revoke()

    const throwingTrapProxy = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error('trap_getPrototypeOf')
        },
        ownKeys() {
          throw new Error('trap_ownKeys')
        },
        getOwnPropertyDescriptor() {
          throw new Error('trap_getOwnPropertyDescriptor')
        },
        get() {
          throw new Error('trap_get')
        },
      },
    )

    const throwingOwnKeysProxy = new Proxy(
      { key: 'a', title: 'b', modules: [] },
      {
        ownKeys() {
          throw new Error('ownKeys_boom')
        },
      },
    )

    for (const hostile of [revoked, throwingTrapProxy, throwingOwnKeysProxy]) {
      const valRes = validateStarterTemplate(hostile)
      expect(valRes.ok).toBe(false)
      if (!valRes.ok) {
        expect(valRes.issues.some((i) => i.code === 'INVALID_CONTRACT_SHAPE')).toBe(true)
      }

      const auditIssues = auditStarterTemplateHygiene(hostile as unknown as StarterTemplate)
      expect(auditIssues.length).toBeGreaterThan(0)

      expect(() => cloneStarterTemplate(hostile as unknown as StarterTemplate)).toThrow(
        'INVALID_STARTER_TEMPLATE',
      )
      expect(() => extractStarterFieldDescriptors(hostile as unknown as StarterTemplate)).toThrow(
        'INVALID_STARTER_TEMPLATE',
      )
      expect(() => buildCreateTemplateCommand(hostile as unknown as StarterTemplate, [])).toThrow(
        'INVALID_WRITE_TEMPLATE',
      )
      expect(() =>
        buildCreateTemplateCommand(createBlankStarterTemplate(), hostile as unknown as TemplatePin[]),
      ).toThrow('INVALID_WRITE_TEMPLATE')
      expect(() => toBatchTemplateHint(hostile as unknown as StarterTemplate)).toThrow(
        'INVALID_STARTER_TEMPLATE',
      )
      expect(() =>
        toBatchTemplateHint(createBlankStarterTemplate(), hostile as unknown as { templateId?: string }),
      ).toThrow('INVALID_TEMPLATE_ID')
      expect(() => buildG11FieldDraftBlueprints(hostile as unknown as StarterTemplate, [])).toThrow(
        'INVALID_WRITE_TEMPLATE',
      )
      expect(() =>
        buildG11FieldDraftBlueprints(createBlankStarterTemplate(), hostile as unknown as TemplatePin[]),
      ).toThrow('INVALID_WRITE_TEMPLATE')
    }
  })

  it('P1-2: rejects non-plain objects, custom prototypes, symbols, non-enumerable properties, and __proto__ own keys', () => {
    class CustomTemplate {
      key = 'custom_cls'
      title = '类实例模板'
      modules: unknown[] = []
    }

    const withProtoRowKind = Object.assign(Object.create({ rowKind: 'run' }), {
      key: 'proto_row',
      title: '原型注入测试',
      modules: [],
    })
    const withProtoEvil = Object.assign(Object.create({ userId: 'evil', value: 0 }), {
      key: 'proto_evil',
      title: '原型隐藏字段测试',
      modules: [],
    })
    const withSymbol = {
      key: 'sym_tpl',
      title: '符号属性测试',
      modules: [],
      [Symbol('hidden')]: 'secret',
    }
    const withNonEnumerable = {
      key: 'non_enum_tpl',
      title: '不可枚举属性测试',
      modules: [],
    }
    Object.defineProperty(withNonEnumerable, 'hiddenPayload', {
      value: 'leak',
      enumerable: false,
    })
    const withOwnProtoKey = JSON.parse(
      '{"__proto__":{"polluted":true},"key":"proto_key","title":"原型键测试","modules":[]}',
    )

    for (const bad of [
      new Date(),
      /regex/,
      new Map(),
      new Set(),
      new Error('err'),
      new CustomTemplate(),
      withProtoRowKind,
      withProtoEvil,
      withSymbol,
      withNonEnumerable,
      withOwnProtoKey,
    ]) {
      const res = validateStarterTemplate(bad)
      expect(res.ok).toBe(false)
      expect(() => cloneStarterTemplate(bad as unknown as StarterTemplate)).toThrow(
        'INVALID_STARTER_TEMPLATE',
      )
    }

    // Object.create(null) with clean own properties IS a valid plain object
    const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, {
      key: 'null_proto_ok',
      title: '空原型合法模板',
      modules: [],
    })
    const nullProtoRes = validateStarterTemplate(nullProto)
    expect(nullProtoRes.ok).toBe(true)
    if (nullProtoRes.ok) {
      expect(Object.getPrototypeOf(nullProtoRes.template)).toBe(Object.prototype)
    }

    // Custom prototype on pin object is rejected
    const protoPin = Object.assign(Object.create({ version: 1 }), {
      key: 'field_one',
      fieldId: makeUuidV4(201),
      fieldVersionId: makeUuidV4(202),
    })
    expect(() =>
      buildCreateTemplateCommand(makeMinimalValidTemplate() as unknown as StarterTemplate, [
        protoPin as unknown as TemplatePin,
      ]),
    ).toThrow('INVALID_WRITE_TEMPLATE')
  })

  it('P2-1: handles huge sparse arrays in O(1) without DoS and emits exact EXCESSIVE_* codes', () => {
    // Pre-allocate the four 5M-element sparse fixtures before starting the stopwatch
    // so V8's backing-store allocation does not pollute the O(1) validation measurement.
    const sparseModules: unknown[] = []
    sparseModules.length = 5_000_000
    const sparseFields: unknown[] = []
    sparseFields.length = 5_000_000
    const sparseCols: unknown[] = []
    sparseCols.length = 5_000_000
    const sparsePins: TemplatePin[] = []
    sparsePins.length = 5_000_000
    const holeyModules: unknown[] = []
    holeyModules.length = 2

    const start = Date.now()

    const modRes = validateStarterTemplate(makeMinimalValidTemplate({ modules: sparseModules }))
    expect(modRes.ok).toBe(false)
    if (!modRes.ok) {
      expect(modRes.issues.some((i) => i.code === 'EXCESSIVE_MODULES')).toBe(true)
    }

    const fieldRes = validateStarterTemplate(
      makeMinimalValidTemplate({
        modules: [{ key: 'm_sparse', label: '稀疏模块', hidden: false, fields: sparseFields }],
      }),
    )
    expect(fieldRes.ok).toBe(false)
    if (!fieldRes.ok) {
      expect(fieldRes.issues.some((i) => i.code === 'EXCESSIVE_FIELDS')).toBe(true)
    }

    const colRes = validateStarterTemplate(
      makeMinimalValidTemplate({
        modules: [
          {
            key: 'm_tbl',
            label: '稀疏表模块',
            hidden: false,
            fields: [
              {
                key: 'tbl_sparse',
                hidden: false,
                compare: false,
                archivePrompt: false,
                definition: {
                  label: '稀疏表',
                  meaning: '含义',
                  subject: '对象',
                  method: '方法',
                  role: 'result',
                  input: { kind: 'table', columns: sparseCols },
                },
              },
            ],
          },
        ],
      }),
    )
    expect(colRes.ok).toBe(false)
    if (!colRes.ok) {
      expect(colRes.issues.some((i) => i.code === 'EXCESSIVE_COLUMNS')).toBe(true)
    }

    expect(() => buildCreateTemplateCommand(createBlankStarterTemplate(), sparsePins)).toThrow(
      'INVALID_WRITE_TEMPLATE',
    )

    // Small sparse array with holes is also rejected
    const holeyRes = validateStarterTemplate(makeMinimalValidTemplate({ modules: holeyModules }))
    expect(holeyRes.ok).toBe(false)

    expect(Date.now() - start).toBeLessThan(200)
  })

  it('P1-3: allows legitimate scientific units, notations, CJK slashes/colons, and numeric ratios with zero false positives', () => {
    const scientificUnits = ['s-1', 'mol·L-1', 'mg·L-1', 'g·L-1', 'mol·L-1·s-1', 'm·s-2']
    for (const unit of scientificUnits) {
      const candidate = makeMinimalValidTemplate({
        modules: [
          {
            key: 'sci_unit_mod',
            label: '科学单位测试',
            hidden: false,
            fields: [
              {
                key: 'rate_const',
                hint: '留空表示未填写；参考 ~25 °C 条件',
                hidden: false,
                compare: true,
                archivePrompt: false,
                definition: {
                  label: '速率常数',
                  meaning: '一级或二级反应动力学参数',
                  subject: '反应体系',
                  method: '曲线拟合',
                  role: 'result',
                  input: { kind: 'quantity', unit },
                },
              },
            ],
          },
        ],
      })
      const res = validateStarterTemplate(candidate)
      expect(res.ok, `Expected scientific unit "${unit}" to pass`).toBe(true)
    }

    const safeProseStrings = [
      'S-1 激发态弛豫动力学',
      'E-2 消除机理对照',
      '溶液A：/对照',
      '样品/media/缓冲液',
      '均值/var/标准差',
      '温度/tmp/湿度',
      '植物/root/叶片',
      '方案/opt/基准',
      '稀释比 1000/50/10',
      '编号范围 1000-20-30',
      '设定温度 ~25 °C',
      '收敛阈值 1.0E-12 与 1.E-12',
    ]
    for (const prose of safeProseStrings) {
      const res = validateStarterTemplate(makeMinimalValidTemplate({ title: prose }))
      expect(res.ok, `Expected legitimate scientific text "${prose}" to pass`).toBe(true)
    }
  })

  it('P1-4: catches variation-selector/dash bypasses, key-embedded leaks, forward-slash/srv/tilde paths, and unpadded dates', () => {
    const bypassCases: ReadonlyArray<{ readonly text: string; readonly code: string }> = [
      { text: 'E\u{E0100}-018 批次', code: 'FORBIDDEN_HISTORICAL_CODE' },
      { text: 'E\u034F-018 批次', code: 'FORBIDDEN_HISTORICAL_CODE' },
      { text: 'E\uFE0F-018 批次', code: 'FORBIDDEN_HISTORICAL_CODE' },
      { text: 'E\u2063-018 批次', code: 'FORBIDDEN_HISTORICAL_CODE' },
      { text: 'E\u2212018 批次', code: 'FORBIDDEN_HISTORICAL_CODE' },
      { text: 'E\u2010018 批次', code: 'FORBIDDEN_HISTORICAL_CODE' },
      { text: 'L\u201118 批次', code: 'FORBIDDEN_HISTORICAL_CODE' },
      { text: 'WF\u20121 流程', code: 'FORBIDDEN_HISTORICAL_CODE' },
      { text: 'LOT\u2013203 批号', code: 'FORBIDDEN_HISTORICAL_CODE' },
      { text: '550e8400\u2010e29b\u201041d4\u2010a716\u2010446655440000', code: 'FORBIDDEN_UUID' },
      { text: '550e8400-\u{E0100}e29b-41d4-a716-446655440000', code: 'FORBIDDEN_UUID' },
      { text: 'C:/Lab/not-raw.tif', code: 'FORBIDDEN_PRIVATE_PATH' },
      { text: 'C:/Users/a/b.csv', code: 'FORBIDDEN_PRIVATE_PATH' },
      { text: '路径C:\\a.csv', code: 'FORBIDDEN_PRIVATE_PATH' },
      { text: 'Ｄ：\\a.csv', code: 'FORBIDDEN_PRIVATE_PATH' },
      { text: '/srv/data/run.csv', code: 'FORBIDDEN_PRIVATE_PATH' },
      { text: '路径/srv/data/run.csv', code: 'FORBIDDEN_PRIVATE_PATH' },
      { text: '保存于/tmp/run.csv', code: 'FORBIDDEN_PRIVATE_PATH' },
      { text: '保存路径~/secret.csv', code: 'FORBIDDEN_PRIVATE_PATH' },
      { text: '~/data/file.txt', code: 'FORBIDDEN_PRIVATE_PATH' },
      { text: '2026-4-15 记录', code: 'FORBIDDEN_HISTORICAL_DATE' },
      { text: '2026-04-5 记录', code: 'FORBIDDEN_HISTORICAL_DATE' },
      { text: '2026\u221204\u221215 记录', code: 'FORBIDDEN_HISTORICAL_DATE' },
      { text: '2026年4月15日 记录', code: 'FORBIDDEN_HISTORICAL_DATE' },
    ]

    for (const tc of bypassCases) {
      const res = validateStarterTemplate(makeMinimalValidTemplate({ title: tc.text }))
      expect(res.ok, `Expected rejection for bypass "${tc.text}"`).toBe(false)
      if (!res.ok) {
        expect(
          res.issues.some((i) => i.code === tc.code),
          `Expected ${tc.code} for "${tc.text}", got ${res.issues.map((i) => i.code).join(',')}`,
        ).toBe(true)
      }
    }

    // Key-embedded UUID, historical date, and historical codes in template/section/field/column keys
    const keyCases: ReadonlyArray<{ readonly key: string; readonly code: string }> = [
      { key: 'a50e8400-e29b-41d4-a716-446655440000', code: 'FORBIDDEN_UUID' },
      { key: 'run_2026-04-15', code: 'FORBIDDEN_HISTORICAL_DATE' },
      { key: 'ref_e-018', code: 'FORBIDDEN_HISTORICAL_CODE' },
      { key: 'sample_s-12_mass', code: 'FORBIDDEN_HISTORICAL_CODE' },
      { key: 'wf-1_step', code: 'FORBIDDEN_HISTORICAL_CODE' },
      { key: 'batch-09', code: 'FORBIDDEN_HISTORICAL_CODE' },
    ]
    for (const kc of keyCases) {
      const res = validateStarterTemplate(makeMinimalValidTemplate({ key: kc.key }))
      expect(res.ok, `Expected key rejection for "${kc.key}"`).toBe(false)
      if (!res.ok) {
        expect(res.issues.some((i) => i.code === kc.code && i.path === 'key')).toBe(true)
      }
    }
  })

  it('P2-2: validates toBatchTemplateHint fallbackRowKind and templateId strictly even when template.rowKind is set', () => {
    const general = createGeneralExperimentStarterTemplate()

    // Invalid fallbackRowKind throws INVALID_ROW_KIND even when template.rowKind is already 'run'
    expect(() =>
      toBatchTemplateHint(general, { fallbackRowKind: 'invalid' as unknown as 'run' }),
    ).toThrow('INVALID_ROW_KIND')

    expect(() =>
      toBatchTemplateHint(createBlankStarterTemplate(), {
        fallbackRowKind: 'invalid' as unknown as 'run',
      }),
    ).toThrow('INVALID_ROW_KIND')

    // Invalid templateId (non-string, NUL, control, BiDi, lone surrogate, >256 chars) throws INVALID_TEMPLATE_ID
    const badTemplateIds: unknown[] = [
      123,
      null,
      {},
      'tpl\u0000id',
      'tpl\nid',
      'tpl\tid',
      'tpl\u202Eid',
      'tpl\u2066id',
      'tpl\uD800id',
      '   \u0000   ',
      'a'.repeat(257),
    ]
    for (const badId of badTemplateIds) {
      expect(
        () => toBatchTemplateHint(general, { templateId: badId as string }),
        `Expected INVALID_TEMPLATE_ID for ${JSON.stringify(badId)}`,
      ).toThrow('INVALID_TEMPLATE_ID')
      expect(
        () => toBatchTemplateHint(createBlankStarterTemplate(), { templateId: badId as string }),
        `Expected INVALID_TEMPLATE_ID on blank template for ${JSON.stringify(badId)}`,
      ).toThrow('INVALID_TEMPLATE_ID')
    }

    // Empty / spaces-only templateId omits templateId cleanly
    const omitted = toBatchTemplateHint(general, { templateId: '   ' })
    expect(omitted).not.toBeNull()
    expect(omitted !== null && 'templateId' in omitted).toBe(false)

    // Throwing getters on options produce controlled errors
    expect(() =>
      toBatchTemplateHint(general, {
        get fallbackRowKind(): 'run' {
          throw new Error('raw_getter_boom')
        },
      }),
    ).toThrow('INVALID_ROW_KIND')
    expect(() =>
      toBatchTemplateHint(general, {
        get templateId(): string {
          throw new Error('raw_getter_boom')
        },
      }),
    ).toThrow('INVALID_TEMPLATE_ID')
  })

  it('Round-2 P2-1: catches underscore-suffixed & EXP/REC/SMP codes, Chinese & fullwidth forward-slash paths, and Chinese tilde paths while keeping positive controls clean', () => {
    const positiveControls = [
      '溶液A：/对照',
      '溶液A：/B组',
      '设定温度 ~25 °C',
      '速率单位 s-1 与 mol·L-1 与 mg·L-1',
      'S-1 激发态与 E-2 消除机理',
    ]
    for (const safe of positiveControls) {
      const res = validateStarterTemplate(makeMinimalValidTemplate({ title: safe }))
      expect(res.ok, `Expected positive control "${safe}" to pass`).toBe(true)
    }

    const rejectCases: ReadonlyArray<{ readonly text: string; readonly code: string }> = [
      { text: '沿用 E-018_v2 参数', code: 'FORBIDDEN_HISTORICAL_CODE' },
      { text: '沿用 L-18_repeat 批次', code: 'FORBIDDEN_HISTORICAL_CODE' },
      { text: '沿用 WF-1_final 流程', code: 'FORBIDDEN_HISTORICAL_CODE' },
      { text: '沿用 LOT-203_A 批号', code: 'FORBIDDEN_HISTORICAL_CODE' },
      { text: '参考 EXP-018 记录', code: 'FORBIDDEN_HISTORICAL_CODE' },
      { text: '参考 REC-018 记录', code: 'FORBIDDEN_HISTORICAL_CODE' },
      { text: '参考 SMP-018 编号', code: 'FORBIDDEN_HISTORICAL_CODE' },
      { text: '路径 D:/实验数据/a.csv', code: 'FORBIDDEN_PRIVATE_PATH' },
      { text: '参考 C:/桌面/记录.xlsx', code: 'FORBIDDEN_PRIVATE_PATH' },
      { text: 'Ｃ：／Ｌａｂ／ａ．ｃｓｖ', code: 'FORBIDDEN_PRIVATE_PATH' },
      { text: 'Ｄ：／Ｗｏｒｋ／ｄａｔａ．ｃｓｖ', code: 'FORBIDDEN_PRIVATE_PATH' },
      { text: '路径 ~/桌面/实验.csv', code: 'FORBIDDEN_PRIVATE_PATH' },
      { text: '保存路径~/文档/raw.csv', code: 'FORBIDDEN_PRIVATE_PATH' },
    ]
    for (const tc of rejectCases) {
      const res = validateStarterTemplate(makeMinimalValidTemplate({ title: tc.text }))
      expect(res.ok, `Expected rejection for "${tc.text}"`).toBe(false)
      if (!res.ok) {
        expect(
          res.issues.some((i) => i.code === tc.code),
          `Expected ${tc.code} for "${tc.text}", got ${res.issues.map((i) => i.code).join(',')}`,
        ).toBe(true)
      }
    }

    for (const keyCode of ['exp-018', 'rec-018_a', 'ref_smp-018']) {
      const res = validateStarterTemplate(makeMinimalValidTemplate({ key: keyCode }))
      expect(res.ok, `Expected key rejection for "${keyCode}"`).toBe(false)
      if (!res.ok) {
        expect(res.issues.some((i) => i.code === 'FORBIDDEN_HISTORICAL_CODE' && i.path === 'key')).toBe(
          true,
        )
      }
    }
  })

  it('Round-2 P2-2: allows contract-valid 25x64-column single-choice multi-table template while still capping billion-laughs DAGs', () => {
    const multiTableTemplate = {
      key: 'multi_table_large',
      title: '多宽表合法压力测试',
      rowKind: 'reading',
      modules: [
        {
          key: 'tables_mod',
          label: '宽表区块',
          hidden: false,
          fields: Array.from({ length: 25 }, (_, fIdx) => ({
            key: `tbl_${fIdx}`,
            hidden: false,
            compare: false,
            archivePrompt: false,
            definition: {
              label: `表格${fIdx}`,
              meaning: '多列测量结果汇总',
              subject: '被测对象',
              method: '逐行录入',
              role: 'result',
              input: {
                kind: 'table',
                columns: Array.from({ length: 64 }, (_, cIdx) => ({
                  key: `col_${cIdx}`,
                  label: `列${cIdx}`,
                  input: { kind: 'single', options: ['甲', '乙'] },
                })),
              },
            },
          })),
        },
      ],
    }

    expect(isStarterTemplate(multiTableTemplate)).toBe(true)
    const validRes = validateStarterTemplate(multiTableTemplate)
    expect(validRes.ok).toBe(true)
    if (validRes.ok) {
      expect(validRes.template.modules[0]?.fields).toHaveLength(25)
    }

    // Billion-laughs DAG bomb is still bounded and rejected quickly
    const start = Date.now()
    let dagNode: unknown = { leaf: 'x' }
    for (let i = 0; i < 18; i += 1) {
      dagNode = [dagNode, dagNode]
    }
    const dagRes = validateStarterTemplate({
      key: 'dag_bomb',
      title: 'DAG测试',
      modules: dagNode,
    })
    expect(dagRes.ok).toBe(false)
    expect(Date.now() - start).toBeLessThan(200)
  })

  it('Codex 0c7ecc0: rejects mobile/Windows local paths and Android/file URIs across all display and write entry points', () => {
    const pathAndUriRepros = [
      '/storage/emulated/0/DCIM/Camera/synthetic.jpg',
      '/sdcard/DCIM/synthetic.jpg',
      'C:/synthetic.xlsx',
      'content://com.android.providers.media.documents/document/image%3A123',
      '/data/user/0/org.angenesis.eln/files/a.db',
      '路径/storage/emulated/0/a.jpg',
      'android.resource://org.angenesis.eln/raw/a',
      'file:///storage/emulated/0/a.jpg',
      'D:/report.csv',
      'C:/数据.xlsx',
      'Ｃ：／ｓｙｎｔｈｅｔｉｃ．ｘｌｓｘ',
      'D:/实验数据/a.csv',
      'C:/Users/alice/a.csv',
      'con\u200Btent://com.android.providers.media.documents/document/image%3A123',
      'ａｎｄｒｏｉｄ．ｒｅｓｏｕｒｃｅ：／／ｏｒｇ．ａｎｇｅｎｅｓｉｓ．ｅｌｎ／ｒａｗ／ａ',
      '参考“C:/synthetic.xlsx”',
      '参考【C:/synthetic.xlsx】',
      '参考《C:/synthetic.xlsx》',
      '参考 C:/synthetic.xlsx、说明',
      '参考 C:/synthetic.xlsx的记录',
      '参考 C:/synthetic.xlsx：说明',
      'C:/archive.7z',
      '/data/user_de/0/org.angenesis.eln/databases/eln.db',
    ]

    for (const badTitle of pathAndUriRepros) {
      const blankWithPath: StarterTemplate = {
        ...createBlankStarterTemplate(),
        title: badTitle,
      }

      const validation = validateStarterTemplate(blankWithPath)
      expect(validation.ok, `validateStarterTemplate must reject "${badTitle}"`).toBe(false)
      if (!validation.ok) {
        expect(
          validation.issues.some((i) => i.code === 'FORBIDDEN_PRIVATE_PATH' && i.path === 'title'),
          `Expected FORBIDDEN_PRIVATE_PATH on title for "${badTitle}", got ${validation.issues.map((i) => i.code).join(',')}`,
        ).toBe(true)
      }

      expect(
        auditStarterTemplateHygiene(blankWithPath).some((i) => i.code === 'FORBIDDEN_PRIVATE_PATH'),
        `auditStarterTemplateHygiene must flag "${badTitle}"`,
      ).toBe(true)

      expect(
        () => buildCreateTemplateCommand(blankWithPath, []),
        `buildCreateTemplateCommand must reject "${badTitle}"`,
      ).toThrow('INVALID_WRITE_TEMPLATE')
      expect(
        () => buildG11FieldDraftBlueprints(blankWithPath, []),
        `buildG11FieldDraftBlueprints must reject "${badTitle}"`,
      ).toThrow('INVALID_WRITE_TEMPLATE')
      expect(
        () => cloneStarterTemplate(blankWithPath),
        `cloneStarterTemplate must reject "${badTitle}"`,
      ).toThrow('INVALID_STARTER_TEMPLATE')
      expect(
        () => extractStarterFieldDescriptors(blankWithPath),
        `extractStarterFieldDescriptors must reject "${badTitle}"`,
      ).toThrow('INVALID_STARTER_TEMPLATE')
      expect(
        () => toBatchTemplateHint(blankWithPath),
        `toBatchTemplateHint must reject "${badTitle}"`,
      ).toThrow('INVALID_STARTER_TEMPLATE')
      expect(
        () => toBatchTemplateHint(blankWithPath, { fallbackRowKind: 'run' }),
        `toBatchTemplateHint(fallbackRowKind) must reject "${badTitle}"`,
      ).toThrow('INVALID_STARTER_TEMPLATE')
    }
  })

  it('Codex 0c7ecc0: preserves zero false positives on legitimate scientific units, ratios, CJK labels, and method prose', () => {
    const positiveControls = [
      'm/s',
      'mg/mL',
      'mol·L-1',
      '1000/50/10',
      '1:1 (v/v)',
      '比值 A:/1.5',
      '溶液A：/a.u.',
      '溶液A：/对照',
      '溶液A：/B组',
      '溶液A：对照/空白',
      '方法A：m/s',
      '数据/storage/缓存',
      '方法/data/结果',
      '样品/media/缓冲液',
      '按 1:1 (v/v) 配制溶液A：/对照，稀释比 1000/50/10，流速 2.5 m/s，浓度 10 mg/mL，反应速率单位 mol·L-1·s-1',
    ]

    for (const safeText of positiveControls) {
      const candidate = makeMinimalValidTemplate({ title: safeText }) as unknown as StarterTemplate
      const pins: TemplatePin[] = [
        { key: 'field_one', fieldId: makeUuidV4(501), fieldVersionId: makeUuidV4(502), version: 1 },
      ]

      expect(auditStarterTemplateHygiene(candidate), `audit "${safeText}"`).toEqual([])
      const res = validateStarterTemplate(candidate)
      expect(res.ok, `validateStarterTemplate must accept "${safeText}"`).toBe(true)
      expect(cloneStarterTemplate(candidate).title).toBe(safeText)
      expect(extractStarterFieldDescriptors(candidate)).toHaveLength(1)
      expect(toBatchTemplateHint(candidate)?.templateName).toBe(safeText)
      expect(buildCreateTemplateCommand(candidate, pins).action).toBe('create')
      expect(buildG11FieldDraftBlueprints(candidate, pins)).toHaveLength(1)
    }
  })

  it('Codex 0c7ecc0: rejects probe@example.invalid in run template title and field.hint uniformly across all 6 entry points with single-read property access', () => {
    const validPins: TemplatePin[] = [
      { key: 'field_one', fieldId: makeUuidV4(601), fieldVersionId: makeUuidV4(602), version: 1 },
    ]

    const dirtyTitleTemplate = makeMinimalValidTemplate({
      title: 'probe@example.invalid',
    }) as unknown as StarterTemplate

    const dirtyHintTemplate = makeMinimalValidTemplate({
      modules: [
        {
          key: 'sec_one',
          label: '基础区块',
          hidden: false,
          fields: [
            {
              key: 'field_one',
              hint: 'probe@example.invalid',
              hidden: false,
              compare: true,
              archivePrompt: true,
              definition: {
                label: '测试字段',
                meaning: '测试含义',
                subject: '测试对象',
                method: '测试方法',
                role: 'actual',
                input: { kind: 'quantity', unit: 'mg/mL' },
              },
            },
          ],
        },
      ],
    }) as unknown as StarterTemplate

    for (const [label, dirty] of [
      ['title', dirtyTitleTemplate],
      ['field.hint', dirtyHintTemplate],
    ] as const) {
      const validated = validateStarterTemplate(dirty)
      expect(validated.ok, `validateStarterTemplate (${label})`).toBe(false)
      if (!validated.ok) {
        expect(validated.issues.some((i) => i.code === 'FORBIDDEN_EMAIL')).toBe(true)
      }
      expect(() => cloneStarterTemplate(dirty), `cloneStarterTemplate (${label})`).toThrow(
        'INVALID_STARTER_TEMPLATE',
      )
      expect(
        () => extractStarterFieldDescriptors(dirty),
        `extractStarterFieldDescriptors (${label})`,
      ).toThrow('INVALID_STARTER_TEMPLATE')
      expect(() => toBatchTemplateHint(dirty), `toBatchTemplateHint (${label})`).toThrow(
        'INVALID_STARTER_TEMPLATE',
      )
      expect(
        () => buildCreateTemplateCommand(dirty, validPins),
        `buildCreateTemplateCommand (${label})`,
      ).toThrow('INVALID_WRITE_TEMPLATE')
      expect(
        () => buildG11FieldDraftBlueprints(dirty, validPins),
        `buildG11FieldDraftBlueprints (${label})`,
      ).toThrow('INVALID_WRITE_TEMPLATE')
    }

    // Single-read property counter test across all 6 entry points (both clean and TOCTOU-flipping getters)
    const makeCountedTemplate = (
      titleValue: string,
      hintValue: string,
      flipOnSecondRead: boolean,
    ) => {
      let titleReads = 0
      let hintReads = 0
      const template = {
        key: 'single_read_run',
        rowKind: 'run',
        get title() {
          titleReads += 1
          return flipOnSecondRead && titleReads > 1 ? 'probe@example.invalid' : titleValue
        },
        modules: [
          {
            key: 'sec_one',
            label: '基础区块',
            hidden: false,
            fields: [
              {
                key: 'field_one',
                get hint() {
                  hintReads += 1
                  return flipOnSecondRead && hintReads > 1 ? 'probe@example.invalid' : hintValue
                },
                hidden: false,
                compare: true,
                archivePrompt: true,
                definition: {
                  label: '测试字段',
                  meaning: '测试含义',
                  subject: '测试对象',
                  method: '测试方法',
                  role: 'actual',
                  input: { kind: 'quantity', unit: 'mg/mL' },
                },
              },
            ],
          },
        ],
      } as unknown as StarterTemplate
      return {
        template,
        getCounts: () => ({ titleReads, hintReads }),
      }
    }

    const cleanEntries: ReadonlyArray<{
      readonly name: string
      readonly run: (t: StarterTemplate) => unknown
    }> = [
      { name: 'validateStarterTemplate', run: (t) => validateStarterTemplate(t) },
      { name: 'cloneStarterTemplate', run: (t) => cloneStarterTemplate(t) },
      { name: 'extractStarterFieldDescriptors', run: (t) => extractStarterFieldDescriptors(t) },
      { name: 'toBatchTemplateHint', run: (t) => toBatchTemplateHint(t) },
      { name: 'buildCreateTemplateCommand', run: (t) => buildCreateTemplateCommand(t, validPins) },
      { name: 'buildG11FieldDraftBlueprints', run: (t) => buildG11FieldDraftBlueprints(t, validPins) },
    ]

    for (const entry of cleanEntries) {
      const trackedClean = makeCountedTemplate('单次读取测试', '留空表示未填写', true)
      const output = entry.run(trackedClean.template)
      expect(trackedClean.getCounts(), `${entry.name} clean read counts`).toEqual({
        titleReads: 1,
        hintReads: 1,
      })
      expect(JSON.stringify(output), `${entry.name} must not leak TOCTOU payload`).not.toContain(
        'probe@example.invalid',
      )

      const trackedDirty = makeCountedTemplate('probe@example.invalid', 'probe@example.invalid', false)
      try {
        const res = entry.run(trackedDirty.template)
        if (entry.name === 'validateStarterTemplate') {
          expect((res as { ok: boolean }).ok).toBe(false)
        } else {
          expect.unreachable(`${entry.name} should have thrown on dirty input`)
        }
      } catch (err) {
        expect(err).toBeInstanceOf(Error)
      }
      const dirtyCounts = trackedDirty.getCounts()
      expect(dirtyCounts.titleReads, `${entry.name} dirty titleReads`).toBeLessThanOrEqual(1)
      expect(dirtyCounts.hintReads, `${entry.name} dirty hintReads`).toBeLessThanOrEqual(1)
    }
  })

  it('rejects space-containing, CJK, and sentence-ending Windows/sdcard/storage paths while preserving scientific ratios and a.u. units', () => {
    const blockedPaths: readonly string[] = [
      'C:/My Documents/results.xlsx',
      'C:/Research Data/synthetic result.csv',
      'D:/工作 资料/实验 1.csv',
      'D:/合成 数据/记录.xlsx',
      'D:/合成 数据/记录 1.xlsx',
      'C:/synthetic results.xlsx',
      'C:/synthetic.xlsx.',
      '路径/sdcard/合成样本.jpg',
      'C:/实验 1.xlsx',
      'C:/Program Files (x86)/Lab App/data.csv',
      'C:/archive.7z.',
      '路径/storage/合成样本.jpg',
      '路径/storage/相册/合成 样本.jpg',
      '路径/storage/相册/【合成】样本.jpg',
      '路径/storage/脚本.R',
      '路径/tmp/实验 1.csv',
      '路径/tmp/实验 1.c',
      'D:/工作/【实验】1.csv',
      'C:/【合成】数据/记录.xlsx',
      'C:/【合成】记录.xlsx',
      'C:/a,b/results.xlsx',
      'C:/run;1/data.csv',
      'C:/实验、记录.xlsx',
      'C:/《论文》/results.xlsx',
      'C:/“合成”/results.xlsx',
      'C:/重要!数据/results.xlsx',
      'C:/My Documents/【合成】.xlsx',
      'D:/工作 资料/【实验】1.csv',
      'C:/a.b.-data/results.xlsx',
      'C:/u.s._data/results.xlsx',
      'C:/a.b.(1)/results.xlsx',
      'C:/U.S. Data/results.xlsx',
      'C:/A.B. Smith/results.xlsx',
      'C:/a.b. results.xlsx',
      'C:/run 1.c',
      'C:/实验 1.R',
      'C:/实验 1.m',
      'C:/main.c.',
      'C:/My Own Lab Research Project Data Folder/results.xlsx',
      'C:/seq.ab1',
      'C:/microscopy.nd2',
      'C:/audio.m4a',
      'C:/code.f90',
      'C:/checksum.sha256',
      'C:/data.h5py',
      'C:/My Documents/data.fasta',
      'C:/My Documents/flow.fcs',
      'C:/My Documents/ms.mzML',
      'C:/My Documents/chem.cdx',
      'C:/My Documents/origin.opju',
      'C:/My Documents/Experiment Data',
      'D:/工作 资料/合成 数据',
      "C:/Alice's Lab/results.xlsx",
      '参考 "C:/seq.xyz1"',
      'D:/实验，记录 1.xlsx',
      '路径/storage/合成，样本.jpg',
      '路径/storage/重要！样本.jpg',
      '导入/storage/实验。复测/原图.jpg',
      '导出到/tmp/观察。复测/结果.csv',
      '某项/storage/实验。复测/原图.jpg',
      '保存至/media/原图！副本.jpeg',
      '保存至/media/原图。副本.jpeg',
      '打开/storage/实验。记录.csv',
      '温度/tmp/湿度/压力 路径/storage/合成，样本.jpg',
      '温度/tmp/湿度/压力 某项/storage/实验。复测/原图.jpg',
      '导出到/tmp/观察。复测/原始 数据.csv',
      'C:/例子。记录.csv',
      'C:/Raw。Data/trace.csv',
      'C:/Raw。Data 1/trace.csv',
      'D:/实验。记录 1.csv',
      'C:/合成 数据。记录.csv',
      'C:/例子 。记录.csv',
      'C:/数据，汇总/记录.xlsx',
      'C:/重要！数据/results.xlsx',
      'C:/Lab, Inc/results.xlsx',
      'C:/Smith, John.xlsx',
      'C:/合成 样品.mpr',
      'D:/极化曲线 1.DTA',
      'C:/Scan 1.xrdml',
      'C:/实验 A.xlsx',
      'C:/合成 样本A.xlsx',
      'D:/合成 样品 A.xlsx',
      'C:/Run A.docx',
      'C:/Sample A.json',
      'C:/Image A.jpeg',
      'C:/Spectrum A.tiff',
      'C:/Scan A.xrdml',
      'D:/极化曲线 样本A.xrdml',
      'C:/synthetic file.csv.',
      'C:/my data.csv.',
      'C:/run 1 raw.txt.',
      'C:/exp run.mpr.',
      'C:/scan 1 data.dta.',
      '参考C：/synthetic.xlsx',
      '路径D：/实验 1.xlsx',
      '路径C：/My Documents/results.xlsx',
      '路径/storage/实验 A.xlsx',
      '路径/storage/样本 A.jpeg',
      '路径/storage/合成 样本A.jpeg',
      '路径/storage/合成 img.jpg.',
      '路径/tmp/实验 log.csv.',
      '//server/share/image.jpg',
      '//a/share/file.jpg',
      '//10.0.0.1/share',
      '//fileserver.local/share',
      '路径/storage/例子。记录.csv',
      '路径/storage/Raw。Data/trace.csv',
      'C:/实验A.R',
      'C:/实验A.m',
      'C:/实验A.c',
      'C:/实验A.h',
      'C:/附录Fig.c',
      '路径/storage/样本A.R',
      '路径/storage/样本A.c',
    ]

    for (const badPath of blockedPaths) {
      const candidate: StarterTemplate = {
        ...createBlankStarterTemplate(),
        rowKind: 'run',
        title: badPath,
      }
      const validated = validateStarterTemplate(candidate)
      expect(validated.ok, `validateStarterTemplate must reject ${badPath}`).toBe(false)
      if (!validated.ok) {
        expect(
          validated.issues.some((i) => i.code === 'FORBIDDEN_PRIVATE_PATH'),
          `${badPath} must report FORBIDDEN_PRIVATE_PATH`,
        ).toBe(true)
      }
      expect(
        auditStarterTemplateHygiene(candidate).some((i) => i.code === 'FORBIDDEN_PRIVATE_PATH'),
        `auditStarterTemplateHygiene must reject ${badPath}`,
      ).toBe(true)
      expect(() => buildCreateTemplateCommand(candidate, []), `create must reject ${badPath}`).toThrow(
        'INVALID_WRITE_TEMPLATE',
      )
      expect(() => toBatchTemplateHint(candidate), `batch hint must reject ${badPath}`).toThrow(
        'INVALID_STARTER_TEMPLATE',
      )
      expect(() => cloneStarterTemplate(candidate), `clone must reject ${badPath}`).toThrow(
        'INVALID_STARTER_TEMPLATE',
      )
      expect(
        () => extractStarterFieldDescriptors(candidate),
        `descriptors must reject ${badPath}`,
      ).toThrow('INVALID_STARTER_TEMPLATE')
    }

    const safeControls: readonly string[] = [
      'kJ/mol',
      'A:/1.5',
      '相对温度 C:/a.u.',
      '相对温度 C:/a.u./s',
      '相对温度 C:/p.a.',
      '相对温度 C:/p.a./s',
      '转速 C:/r.p.m./min',
      '相对温度 C:/a.u.，浓度 10 mg/mL',
      '相对温度 C:/a.u. 浓度 10 mg/mL',
      '相对温度 C:/1.5e-3',
      '相对温度 C:/1.5e−3',
      '相对温度 C:/1.5e3',
      '比值 A:/1.5mg',
      '相对温度 C:/2.5K',
      '固液比 1:2 (v/v)',
      'mg/mL',
      '比值 A:/1.5',
      '比值 A:/1.5 浓度 10 mg/mL',
      '比值 A:/1.5 (mg/mL)',
      '比值 A:/1.5 (v/v)',
      '比值 A:/1.5 (r.p.m.)',
      '比值 A:/1.5 (A.R.)',
      '比值 A:/1.5 (G.R.)',
      '比值 A:/1.5 (I.R.)',
      '比值 A:/1.5 (R.H.)',
      '比值 A:/1.5 (a.m.)',
      '比值 A:/1.5 (p.m.)',
      '比值 A:/1.5 (A.C.)',
      '比值 A:/1.5 (D.C.)',
      '比值 A:/1.5 见 Fig.S1',
      '比值 A:/1.5 见 Fig.2a',
      '比值 A:/1.5 见 Fig.C',
      '比值 A:/1.5 见 Fig.C.',
      '比值 A:/1.5 使用 Node.js',
      '比值 A:/1.5，使用 Node.js',
      '比值 A:/1.5；详见说明.pdf',
      '比值 A:/1.5。详见说明.pdf',
      '比值 A:/1.5。浓度10mg/mL',
      '比值 A:/1.5。单位kJ/mol',
      '比值 A:/1.5。比例(v/v)',
      '比值 A:/1.5。温度/tmp/湿度',
      '比值 A:/1.5，浓度10mg/mL',
      '比值 A:/1.5，单位kJ/mol',
      '比值 A:/1.5，比例(v/v)',
      '比值 A:/1.5，见图.png',
      '溶液A：/对照。浓度10mg/mL',
      '溶液A：/对照。单位kJ/mol',
      '溶液A：/对照。比例(v/v)',
      '溶液A：/对照。温度/tmp/湿度',
      '溶液A：/对照。详见说明.pdf',
      '溶液A：/对照，见表格.xlsx',
      '溶液A：/对照 E.coli 培养',
      '溶液A：/对照 S.aureus',
      '溶液A：/对照 B.subtilis',
      '溶液A：/对照 Cat.No. 1234',
      '溶液A：/对照 mol.wt.',
      '溶液A：/对照 sp.gr.',
      '溶液A：/对照 std.dev.',
      '溶液A：/对照 (wt.pct)',
      '溶液A：/对照 (at.wt.)',
      '溶液A：/对照 (et.al.)',
      '溶液A：/对照 (conc.aq.)',
      '溶液A：/对照 (sat.aq.)',
      '溶液A：/对照 (anhyd.EtOH)',
      '溶液A：/对照 (conc.HCl)',
      '溶液A：/对照 (sat.NaCl)',
      '溶液A：/对照 (aq.NaOH)',
      '溶液A：/对照 见 Part.II',
      '溶液A：/对照 见 Grade.AR',
      '溶液A：/对照 见 Phase.II',
      '溶液A：/对照 见 Method.II',
      '溶液A：/对照 参考 doi.org',
      '溶液A：/对照 参考 nature.com',
      '溶液A：/对照 参考 pubmed.gov',
      '溶液A：/对照 使用 ASP.NET',
      '温度/tmp/湿度，见图.png',
      '温度/tmp/湿度。见图.png',
      '温度/tmp/湿度/压力。见图.png',
      '温度/tmp/湿度/压力，见图.png',
      '温度/tmp/湿度, see fig.png',
      '温度/tmp/湿度 Cat.No. 1234',
      '温度/tmp/湿度 rel.hum.',
      '温度/tmp/湿度 (approx.val.)',
      '样品/media/缓冲液，见表格.xlsx',
      '样品/media/缓冲液。见表格.xlsx',
      '样品/media/缓冲液 E.coli',
      '样品来源/media/缓冲液 E.coli',
      '样品来源/media/缓冲液，见表格.xlsx',
      '样品来源/media/缓冲液。见表格.xlsx',
      '样品/media/缓冲液 C.elegans',
      '样品/media/缓冲液 Cat.No. 1234',
      '样品/media/缓冲液 (conc.HCl)',
      '植物/root/叶片 A.thaliana',
      '均值/var/标准差 std.dev.',
      '数据/storage/缓存 参考 github.io',
      'Li //NMC/C',
      '石墨 //LiFePO4/Al',
      '对电极 //AgCl/Ag',
      '反应 A //mg/mL',
      '条件 //kJ/mol',
      '公式 //TODO/fix',
      '//comment/section',
      '比例 //1.5/2.0',
      '浓度 //1.5mg/mL',
      '版本 //v1.0/beta',
      '相对温度 //a.u./s',
      '参考 https://doi.org/10.1000/xyz',
      '// 备注说明/对照',
      '相对温度 C:/1.5；导出为 temp.csv',
      '相对温度 C:/1.5，导出为 temp.csv',
      '比值 A:/1.5 含量 2.5mg',
      '比值 A:/1.5 耗时 0.5h',
      '系数A:/基准 按 v2.1a 校准',
      '溶液A：/a.u.',
      '溶液A：/对照',
      '溶液A：/对照 (A.R.)',
      '溶液A：/对照（A.R.）',
      '溶液A：/对照，见 (A.R.)',
      '溶液A：/对照 分析纯A.R.',
      '溶液A：/分析纯A.R.',
      '溶液A：/对照 优级纯G.R.',
      '溶液A：/对照 气相G.C.',
      '溶液A：/对照 液相L.C.',
      '溶液A：/对照 红外I.R.',
      '溶液A：/对照 上午10点a.m.',
      '溶液A：/对照 附录Fig.C',
      '溶液A：/对照 步骤 1.c',
      '溶液A：/对照 步骤 2.m',
      '溶液A：/对照 使用 Alpine.js',
      '溶液A：/对照 稀释比 1000/50/10',
      '溶液A：/对照 质量比 1/2/3',
      '溶液A：/对照 实验 10 CFU/mL',
      '溶液A：/对照 数据 10 mg/dL',
      '溶液A：/实验组 浓度 10 mg/dL',
      '溶液A：/实验组 对照/空白',
      '溶液A：/对照 实验数据 阳性/阴性',
      '溶液A：/对照 合成 产率/选择性',
      '溶液A：/对照 实验 升温速率 5 °/min',
      '溶液A：/对照 数据 温度/湿度',
      'A:/对照组 阳性/阴性',
      'A:/B 10 CFU/mL',
      'A:/1 稀释比 1/2',
      'A:/对照 浓度 10 mg/dL',
      '溶液A：/对照 按 A.R 法',
      '溶液A：/对照 按 A.C 法',
      '溶液A：/对照 10 g/L (A.R 级)',
      '溶液A：/B组',
      '溶液A：/对照 10 mg/mL',
      '溶液A：/对照 1.5mL',
      '溶液A：/对照 0.5h',
      '溶液A：/对照 2.5g',
      '溶液A：/对照 见 Fig.S1',
      '溶液A：/对照 按 A.B 法',
      '溶液A：/对照，浓度 10 mg/mL',
      '溶液A：/对照 与 温度/tmp/湿度',
      '数据/storage/缓存',
      '数据/storage/缓存 (a.m.)',
      '数据/storage/缓存 10 mg/mL',
      '数据/storage/缓存/备份',
      '方法/data/结果',
      '样品/media/缓冲液',
      '样品/media/缓冲液 (A.R.)',
      '样品/media/缓冲液 分析纯A.R.',
      '样品/media/缓冲液；浓度 (A.R.)',
      '样品/media/缓冲液 (v/v)',
      '样品/media/缓冲液/对照',
      '温度/tmp/湿度 (R.H.)',
      '温度/tmp/湿度 相对湿度R.H.',
      '温度/tmp/湿度 25 °C/min',
      '温度/tmp/湿度/压力',
      '均值/var/标准差 (kJ/mol)',
      '方案/opt/基准 见 Fig.S1',
      '植物/root/叶片 含量 (mg/g)',
    ]

    for (const safeTitle of safeControls) {
      const candidate: StarterTemplate = {
        ...createBlankStarterTemplate(),
        rowKind: 'run',
        title: safeTitle,
      }
      const validated = validateStarterTemplate(candidate)
      expect(validated.ok, `validateStarterTemplate must accept ${safeTitle}`).toBe(true)
      expect(auditStarterTemplateHygiene(candidate), `hygiene must accept ${safeTitle}`).toEqual([])
      expect(buildCreateTemplateCommand(candidate, []).action).toBe('create')
      const hint = toBatchTemplateHint(candidate)
      expect(hint?.templateName).toBe(safeTitle)
      expect(hint?.defaultRowKind).toBe('run')
      expect(cloneStarterTemplate(candidate).title).toBe(safeTitle)
      expect(extractStarterFieldDescriptors(candidate)).toEqual([])
    }

    // Algorithmic O(N) anti-DoS regression: repeated drive/dot/sysroot patterns must stay strictly linear
    const adversarialPayloads: readonly string[] = [
      'A:/1 '.repeat(10_000),
      `C:/${'1.2 '.repeat(10_000)}`,
      'A:/1.2 '.repeat(4_000),
      `C:/${'1'.repeat(25_000)}${'.x-'.repeat(8_000)}`,
      `路径/storage/测/${'1'.repeat(25_000)}${'.x-'.repeat(8_000)}`,
      '路径/storage/测 '.repeat(5_000),
    ]
    const started = performance.now()
    for (const payload of adversarialPayloads) {
      const candidate: StarterTemplate = {
        ...createBlankStarterTemplate(),
        rowKind: 'run',
        title: payload,
      }
      expect(auditStarterTemplateHygiene(candidate)).toEqual([])
    }
    expect(performance.now() - started).toBeLessThan(1500)
  })
})
