import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { isFieldDefinition, type FieldVersion } from '../../../contracts/field-definition.ts'
import { confirmedQuantity, matchesFieldValue, type FieldValue } from '../../../contracts/field-value.ts'
import { isRecordBindings } from '../../../contracts/record-bindings.ts'
import { isStarterTemplate, type StarterTemplate } from '../../../contracts/record-template.ts'
import { isTemplateVersion, isWriteTemplate, type TemplatePin } from '../../../contracts/template-version.ts'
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
  extractStarterFieldDescriptors,
  getBuiltInStarterTemplate,
  listBuiltInStarterCatalog,
  listBuiltInStarterKeys,
  listBuiltInStarterTemplates,
  toBatchTemplateHint,
  validateStarterTemplate,
  type RowKind,
  type StarterBatchTemplateHint,
  type StarterFieldDescriptor,
  type StarterG11FieldBlueprint,
  type StarterTemplateKey,
} from '../../../modules/templates/index.ts'
import { validateBindings } from '../../../server/src/fields/bindings.ts'
import { defineField, isFieldHistory } from '../../../server/src/fields/versions.ts'
import { prepareInventory, type Inventory } from '../../../server/src/recovery/recovery-inventory.ts'
import { buildRestoreEvidence } from '../../../server/src/recovery/restore-evidence.ts'
import { preparePlan } from '../../../server/src/templates/plan.ts'
import { defineTemplate, isTemplateHistory, resolveTemplate } from '../../../server/src/templates/versions.ts'
import type { BatchTemplateHint } from '../../../web/src/views/batch/types.ts'
import type { FieldDefinition as G11FieldDefinition } from '../../../web/src/views/fields/types.ts'
import { reconcileRestoreEvidence } from '../../inspect/restore/index.ts'
import {
  ALL_FIELD_INPUT_KINDS,
  ALL_ROW_KINDS,
  BATCH_HINT_INVALID_TEMPLATE_IDS,
  BUILT_IN_STARTER_FACTORIES,
  CODEX_DISPLAY_CONSISTENCY_EMAIL,
  EXPECTED_BUILT_IN_STARTER_KEYS,
  EXPLICIT_ZERO_QUANTITY_STRINGS,
  NON_QUANTITATIVE_DETECTIONS,
  PROTOTYPE_POLLUTION_LOOKUP_KEYS,
  SYNTHETIC_TEST_IDS,
  ZERO_SAMPLE_STARTER_KEYS,
  assertNoInjectedPayload,
  assertPreparedPlanStrict,
  buildAllToctouMutatingTemplateCases,
  buildCodexDisplayConsistencyCases,
  buildCodexPathAndUriRegressionCases,
  buildCodexPathPositiveControlCases,
  buildHardenedHygieneBypassCases,
  buildHostileNonToctouCases,
  buildHostileThrowingPinArray,
  buildK7TemplateRestoreInventoryScenario,
  buildNoSamplePreparePlanScenario,
  buildPhysicalSampleScannerCoverageCases,
  buildPhysicalSampleScannerPositiveControlCases,
  buildRecordBindingsFromTemplateVersion,
  buildScientificPositiveControlCases,
  buildStarterContractNegativeMutationCases,
  buildStarterHygieneNegativeMutationCases,
  buildSyntheticRecordDetailForBindings,
  buildTemplateEvolutionAndRemovalScenario,
  buildToctouMutatingTemplateCase,
  buildValidFieldValueForVersion,
  collectAllStringsInTree,
  registerStarterTemplateInB01,
  runStarterContractNegativeMutationSuite,
  runStarterHygieneNegativeMutationSuite,
  scanForPhysicalSampleTerms,
  scanSerializedStarterTemplate,
  type ExpectedPreparedPlan,
  type UnsafeProposalKind,
} from './index.ts'

// Compile-time assignability assertions verifying B08 adapter outputs directly satisfy G11 view types.
type AssertBatchTemplateHintAssignable = StarterBatchTemplateHint extends BatchTemplateHint ? true : never
type AssertG11FieldBlueprintsAssignable =
  readonly StarterG11FieldBlueprint[] extends readonly G11FieldDefinition[] ? true : never

const COMPILE_TIME_BATCH_HINT_ASSIGNABLE: AssertBatchTemplateHintAssignable = true
const COMPILE_TIME_G11_FIELDS_ASSIGNABLE: AssertG11FieldBlueprintsAssignable = true

describe('B08 · 1. Strict StarterTemplate Contract, Immutability, Prototype Safety & Hygiene Validation', () => {
  it('ships all 6 built-in starter templates passing contract, JSON round-trip, hygiene audit, and validator', () => {
    expect(BUILT_IN_STARTER_TEMPLATE_KEYS).toEqual(EXPECTED_BUILT_IN_STARTER_KEYS)
    expect(listBuiltInStarterKeys()).toEqual(EXPECTED_BUILT_IN_STARTER_KEYS)

    const allTemplates = listBuiltInStarterTemplates()
    expect(allTemplates).toHaveLength(EXPECTED_BUILT_IN_STARTER_KEYS.length)
    expect(allTemplates.map((t) => t.key)).toEqual(EXPECTED_BUILT_IN_STARTER_KEYS)

    const catalog = listBuiltInStarterCatalog()
    expect(catalog).toHaveLength(EXPECTED_BUILT_IN_STARTER_KEYS.length)
    expect(catalog.map((c) => c.key)).toEqual(EXPECTED_BUILT_IN_STARTER_KEYS)

    for (const key of EXPECTED_BUILT_IN_STARTER_KEYS) {
      const viaFactory = BUILT_IN_STARTER_FACTORIES[key]()
      const viaLookup = getBuiltInStarterTemplate(key)
      expect(viaLookup).not.toBeNull()
      expect(viaLookup).toEqual(viaFactory)

      expect(isStarterTemplate(viaFactory), `${key} must satisfy isStarterTemplate`).toBe(true)

      // JSON round-trip determinism
      const serialized = JSON.stringify(viaFactory)
      const roundTripped: unknown = JSON.parse(serialized)
      expect(isStarterTemplate(roundTripped), `${key} JSON round-trip`).toBe(true)
      expect(roundTripped).toEqual(viaFactory)

      // Validator & hygiene audit
      expect(auditStarterTemplateHygiene(viaFactory), `${key} hygiene`).toEqual([])
      const validation = validateStarterTemplate(viaFactory)
      expect(validation.ok, `${key} validateStarterTemplate`).toBe(true)
      if (validation.ok) {
        expect(validation.template).toEqual(viaFactory)
      }

      // Independent regex hygiene audit: zero prohibited keys, UUIDs, emails, paths, codes, dates, AI buzzwords
      expect(scanSerializedStarterTemplate(viaFactory), `${key} independent scan`).toEqual([])

      // Catalog metadata consistency & removable flag
      const entry = catalog.find((c) => c.key === key)
      expect(entry).toBeDefined()
      if (entry) {
        expect(entry.removable).toBe(true)
        expect(entry.title).toBe(viaFactory.title)
        expect(entry.moduleCount).toBe(viaFactory.modules.length)
        const flatFields = viaFactory.modules.flatMap((s) => s.fields)
        expect(entry.fieldCount).toBe(flatFields.length)
        for (const field of flatFields) {
          expect(isFieldDefinition(field.definition)).toBe(true)
        }
      }
    }
  })

  it('guarantees fresh-tree immutability so consumer mutations never contaminate subsequent calls', () => {
    const first = createGeneralExperimentStarterTemplate()
    const mutable = first as unknown as {
      title: string
      modules: {
        label: string
        fields: {
          definition: {
            label: string
            input: {
              kind: string
              options?: string[]
              columns?: { label: string }[]
            }
          }
        }[]
      }[]
    }

    const originalTitle = first.title
    mutable.title = '被污染的标题'
    mutable.modules[0]!.label = '被污染的模块'
    mutable.modules[0]!.fields[0]!.definition.label = '被污染的字段'

    const singleField = mutable.modules
      .flatMap((m) => m.fields)
      .find((f) => f.definition.input.kind === 'single')
    expect(singleField?.definition.input.options).toBeDefined()
    singleField!.definition.input.options![0] = '被污染选项'
    singleField!.definition.input.options!.push('新增污染选项')

    const tableField = mutable.modules
      .flatMap((m) => m.fields)
      .find((f) => f.definition.input.kind === 'table')
    expect(tableField?.definition.input.columns).toBeDefined()
    tableField!.definition.input.columns![0]!.label = '被污染列'
    mutable.modules.push({ label: '额外模块', fields: [] })

    const freshViaFactory = createGeneralExperimentStarterTemplate()
    const freshViaLookup = getBuiltInStarterTemplate('general_experiment_run')
    expect(freshViaFactory.title).toBe(originalTitle)
    expect(freshViaLookup).toEqual(freshViaFactory)
    expect(JSON.stringify(freshViaFactory)).not.toContain('被污染')

    // cloneStarterTemplate also isolates caller copies cleanly
    const cloned = cloneStarterTemplate(freshViaFactory)
    expect(cloned).toEqual(freshViaFactory)
    expect(cloned).not.toBe(freshViaFactory)
    expect(cloned.modules).not.toBe(freshViaFactory.modules)
  })

  it('prevents prototype pollution and returns null for unsafe lookup keys', () => {
    for (const unsafeKey of PROTOTYPE_POLLUTION_LOOKUP_KEYS) {
      expect(getBuiltInStarterTemplate(unsafeKey), `key=${unsafeKey}`).toBeNull()
    }
  })

  it('rejects every contract negative mutation in both isStarterTemplate and validateStarterTemplate', () => {
    const base = createGeneralExperimentStarterTemplate()
    const cases = buildStarterContractNegativeMutationCases(base)
    expect(cases.length).toBeGreaterThanOrEqual(35)

    const report = runStarterContractNegativeMutationSuite(base)
    for (const outcome of report.results) {
      expect(outcome.contractRejected, `isStarterTemplate should reject ${outcome.id}`).toBe(true)
      expect(outcome.validatorThrew, `validateStarterTemplate must not throw on ${outcome.id}`).toBe(false)
      expect(outcome.validatorRejected, `validateStarterTemplate should reject ${outcome.id}`).toBe(true)
    }
    expect(report.allCaught).toBe(true)
  })

  it('rejects every synthetic hygiene decoy mutation (UUID, email, paths, E-018/L-18, calendar dates, U+034F obfuscation)', () => {
    const base = createGeneralExperimentStarterTemplate()
    const cases = buildStarterHygieneNegativeMutationCases(base)
    expect(cases.length).toBeGreaterThanOrEqual(10)

    const report = runStarterHygieneNegativeMutationSuite(base)
    for (const outcome of report.results) {
      expect(outcome.passedContractShape, `${outcome.id} should be contract-shaped so hygiene audit is proven`).toBe(true)
      expect(
        outcome.hygieneIssueCodes,
        `${outcome.id} auditStarterTemplateHygiene missing ${outcome.expectedIssueCode}`,
      ).toContain(outcome.expectedIssueCode)
      expect(
        outcome.validatorIssueCodes,
        `${outcome.id} validateStarterTemplate missing ${outcome.expectedIssueCode}`,
      ).toContain(outcome.expectedIssueCode)
      expect(outcome.validatorRejected, `${outcome.id} validateStarterTemplate must reject`).toBe(true)
    }
    expect(report.allCaught).toBe(true)
  })
})

describe('B08 · 2. All 7 Input Types Real Behavioral Integration with B01 defineField / defineTemplate / matchesFieldValue', () => {
  it('registers all 6 built-in templates through real B01 defineField -> buildCreateTemplateCommand -> defineTemplate', () => {
    for (const template of listBuiltInStarterTemplates()) {
      const bundle = registerStarterTemplateInB01(template)
      expect(isTemplateVersion(bundle.templateVersion)).toBe(true)
      expect(isTemplateHistory([bundle.templateVersion], bundle.fieldsMap)).toBe(true)
      expect(bundle.templateVersion.version).toBe(1)
      expect(bundle.templateVersion.removed).toBe(false)
      expect(bundle.templateVersion.pins).toHaveLength(bundle.fieldVersions.length)

      for (const fv of bundle.fieldVersions) {
        expect(isFieldHistory([fv])).toBe(true)
        const validValue = buildValidFieldValueForVersion(fv)
        expect(matchesFieldValue(fv, validValue), `${template.key}:${fv.definition.label}`).toBe(true)
      }
    }
  })

  it('exercises positive and negative FieldValue cases across all 7 input kinds on general_experiment_run pinned FieldVersions', () => {
    const bundle = registerStarterTemplateInB01(createGeneralExperimentStarterTemplate())
    const kindsCovered = new Set(bundle.fieldVersions.map((fv) => fv.definition.input.kind))
    for (const kind of ALL_FIELD_INPUT_KINDS) {
      expect(kindsCovered.has(kind), `general_experiment_run missing input kind: ${kind}`).toBe(true)
    }

    const byKind = (kind: (typeof ALL_FIELD_INPUT_KINDS)[number]): FieldVersion => {
      const found = bundle.fieldVersions.find((fv) => fv.definition.input.kind === kind)
      if (!found) throw new Error(`Missing FieldVersion for input kind ${kind}`)
      return found
    }

    // 1. text
    const textFv = byKind('text')
    expect(matchesFieldValue(textFv, buildValidFieldValueForVersion(textFv))).toBe(true)
    expect(
      matchesFieldValue(
        textFv,
        buildValidFieldValueForVersion(textFv, { value: { kind: 'text', raw: '多行合成描述\n含符号 ℃ 🧪' } }),
      ),
    ).toBe(true)
    for (const badRaw of ['   ', '含空字符\u0000', '孤立代理\uD800']) {
      expect(
        matchesFieldValue(textFv, buildValidFieldValueForVersion(textFv, { value: { kind: 'text', raw: badRaw } })),
      ).toBe(false)
    }
    expect(
      matchesFieldValue(
        textFv,
        buildValidFieldValueForVersion(textFv, { value: { kind: 'quantity', raw: '1.0', unit: 's' } }),
      ),
    ).toBe(false)

    // 2. quantity
    const qtyFv = byKind('quantity')
    if (qtyFv.definition.input.kind !== 'quantity') throw new Error('Expected quantity')
    const qtyUnit = qtyFv.definition.input.unit
    for (const raw of ['25.00', '0.00', '−1.40', '1.25e-4', '.5']) {
      const entry = buildValidFieldValueForVersion(qtyFv, {
        status: 'confirmed',
        disputed: false,
        detection: 'quantified',
        quantityRaw: raw,
      })
      expect(matchesFieldValue(qtyFv, entry), `quantity raw=${raw}`).toBe(true)
      expect(confirmedQuantity(qtyFv, entry)).toStrictEqual({ raw, unit: qtyUnit })
    }
    expect(
      matchesFieldValue(
        qtyFv,
        buildValidFieldValueForVersion(qtyFv, { value: { kind: 'quantity', raw: '25.0', unit: `${qtyUnit}_wrong` } }),
      ),
    ).toBe(false)
    for (const badRaw of ['NaN', '=A1', '25 °C', ' ', '1.2e']) {
      expect(
        matchesFieldValue(
          qtyFv,
          buildValidFieldValueForVersion(qtyFv, { value: { kind: 'quantity', raw: badRaw, unit: qtyUnit } }),
        ),
        `bad quantity raw=${badRaw}`,
      ).toBe(false)
    }

    // 3. datetime
    const dtFv = byKind('datetime')
    for (const raw of ['2024-02-29', '09:03', '23:59:59.001', '2026-12-24T08:15:40+08:00', '2026-12-24T00:15:40Z']) {
      expect(
        matchesFieldValue(dtFv, buildValidFieldValueForVersion(dtFv, { value: { kind: 'datetime', raw } })),
        `datetime raw=${raw}`,
      ).toBe(true)
    }
    for (const badRaw of ['2025-02-29', '24:00', '09:60', '2026-04-31T12:00:00Z', '2026-12-24T08:15:40']) {
      expect(
        matchesFieldValue(dtFv, buildValidFieldValueForVersion(dtFv, { value: { kind: 'datetime', raw: badRaw } })),
        `bad datetime raw=${badRaw}`,
      ).toBe(false)
    }

    // 4. single
    const singleFv = byKind('single')
    if (singleFv.definition.input.kind !== 'single') throw new Error('Expected single')
    const validSingleOption = singleFv.definition.input.options[0]!
    expect(
      matchesFieldValue(singleFv, buildValidFieldValueForVersion(singleFv, { value: { kind: 'single', raw: validSingleOption } })),
    ).toBe(true)
    expect(
      matchesFieldValue(
        singleFv,
        buildValidFieldValueForVersion(singleFv, { value: { kind: 'single', raw: '__SYNTHETIC_UNKNOWN_OPTION__' } }),
      ),
    ).toBe(false)
    expect(
      matchesFieldValue(
        singleFv,
        buildValidFieldValueForVersion(singleFv, { value: { kind: 'multiple', raw: [validSingleOption] } }),
      ),
    ).toBe(false)

    // 5. multiple
    const multiFv = byKind('multiple')
    if (multiFv.definition.input.kind !== 'multiple') throw new Error('Expected multiple')
    const [optA, optB] = multiFv.definition.input.options
    expect(optA).toBeDefined()
    expect(optB).toBeDefined()
    expect(
      matchesFieldValue(multiFv, buildValidFieldValueForVersion(multiFv, { value: { kind: 'multiple', raw: [optA!, optB!] } })),
    ).toBe(true)
    expect(
      matchesFieldValue(multiFv, buildValidFieldValueForVersion(multiFv, { value: { kind: 'multiple', raw: [] } })),
    ).toBe(false)
    expect(
      matchesFieldValue(multiFv, buildValidFieldValueForVersion(multiFv, { value: { kind: 'multiple', raw: [optA!, optA!] } })),
    ).toBe(false)
    expect(
      matchesFieldValue(
        multiFv,
        buildValidFieldValueForVersion(multiFv, { value: { kind: 'multiple', raw: ['__SYNTHETIC_OUTSIDE__'] } }),
      ),
    ).toBe(false)

    // 6. reference
    const refFv = byKind('reference')
    for (const refKind of ['record', 'source', 'sample', 'measurement'] as const) {
      expect(
        matchesFieldValue(
          refFv,
          buildValidFieldValueForVersion(refFv, {
            value: { kind: 'reference', raw: { kind: refKind, id: SYNTHETIC_TEST_IDS.relatedRecordId, version: 1 } },
          }),
        ),
      ).toBe(true)
    }
    expect(
      matchesFieldValue(refFv, {
        ...buildValidFieldValueForVersion(refFv),
        value: {
          kind: 'reference',
          raw: { kind: 'record', id: SYNTHETIC_TEST_IDS.relatedRecordId, version: 0 },
        },
      }),
    ).toBe(false)
    expect(
      matchesFieldValue(refFv, {
        ...buildValidFieldValueForVersion(refFv),
        value: {
          kind: 'reference',
          raw: { kind: 'record', id: SYNTHETIC_TEST_IDS.relatedRecordId, version: 1, spaceId: randomUUID() },
        },
      }),
    ).toBe(false)

    // 7. table
    const tableFv = byKind('table')
    if (tableFv.definition.input.kind !== 'table') throw new Error('Expected table')
    const validTableEntry = buildValidFieldValueForVersion(tableFv)
    expect(matchesFieldValue(tableFv, validTableEntry)).toBe(true)
    if (validTableEntry.value?.kind !== 'table') throw new Error('Expected table value')
    const firstValidRow = validTableEntry.value.rows[0]!
    const firstCell = firstValidRow[0]!

    // Partial valid row (subset of columns) passes
    expect(
      matchesFieldValue(tableFv, buildValidFieldValueForVersion(tableFv, { value: { kind: 'table', rows: [[firstCell]] } })),
    ).toBe(true)
    // Empty rows, empty row, duplicate column key in row, unknown column key all fail
    for (const badRows of [
      [],
      [[]],
      [[firstCell, firstCell]],
      [[{ key: 'unknown_col', value: { kind: 'text', raw: '合成值' } }]],
    ]) {
      expect(
        matchesFieldValue(tableFv, { ...validTableEntry, value: { kind: 'table', rows: badRows } }),
      ).toBe(false)
    }

    // Cross-cutting envelope guards: mismatched fieldVersionId, wrong role, extra spaceId
    const validQty = buildValidFieldValueForVersion(qtyFv)
    expect(matchesFieldValue(qtyFv, { ...validQty, fieldVersionId: randomUUID() })).toBe(false)
    expect(matchesFieldValue(qtyFv, { ...validQty, role: 'planned' })).toBe(false)
    expect(matchesFieldValue(qtyFv, { ...validQty, spaceId: randomUUID() })).toBe(false)
  })
})

describe('B08 · 3. Removable Templates, Historical Read After Removal & K7 Restore Reconciliation (AC05)', () => {
  it('evolves general_experiment_run (°C -> K -> removed) and keeps v1/v2 historical reads exact without unit conversion', () => {
    const scenario = buildTemplateEvolutionAndRemovalScenario()
    const { v1Template, v2Template, v3Removed, history, fieldsMap, fieldV1Celsius, fieldV2Kelvin } = scenario

    expect(v1Template.version).toBe(1)
    expect(v1Template.removed).toBe(false)
    expect(v1Template.content).toEqual(createGeneralExperimentStarterTemplate())
    expect(v2Template.version).toBe(2)
    expect(v2Template.removed).toBe(false)
    expect(v3Removed.version).toBe(3)
    expect(v3Removed.removed).toBe(true)
    expect(isTemplateHistory(history, fieldsMap)).toBe(true)

    // Historical read of v1 still resolves exact °C field definition
    const resolvedV1 = resolveTemplate(history, fieldsMap, v1Template, 'historical')
    expect(resolvedV1.version).toBe(1)
    const resolvedV1Temp = resolvedV1.fields.find((f) => f.fieldVersionId === fieldV1Celsius.fieldVersionId)
    expect(resolvedV1Temp?.definition.input).toEqual({ kind: 'quantity', unit: '°C' })

    // Historical FieldValue ('0.00' °C) still passes matchesFieldValue & confirmedQuantity WITHOUT unit conversion
    expect(matchesFieldValue(resolvedV1Temp!, scenario.historicalZeroCelsiusEntry)).toBe(true)
    expect(confirmedQuantity(resolvedV1Temp!, scenario.historicalZeroCelsiusEntry)).toStrictEqual({
      raw: '0.00',
      unit: '°C',
    })
    // And never silently matches the later v2 Kelvin revision
    expect(matchesFieldValue(fieldV2Kelvin, scenario.historicalZeroCelsiusEntry)).toBe(false)
    expect(confirmedQuantity(fieldV2Kelvin, scenario.historicalZeroCelsiusEntry)).toBeNull()

    // Historical read of v2 resolves exact K field definition
    const resolvedV2 = resolveTemplate(history, fieldsMap, v2Template, 'historical')
    expect(resolvedV2.version).toBe(2)
    const resolvedV2Temp = resolvedV2.fields.find((f) => f.fieldVersionId === fieldV2Kelvin.fieldVersionId)
    expect(resolvedV2Temp?.definition.input).toEqual({ kind: 'quantity', unit: 'K' })

    // Removed template can NEVER start new records regardless of pin version
    expect(() => resolveTemplate(history, fieldsMap, v1Template, 'create')).toThrow('STALE_PREVIEW')
    expect(() => resolveTemplate(history, fieldsMap, v2Template, 'create')).toThrow('STALE_PREVIEW')
    expect(() => resolveTemplate(history, fieldsMap, v3Removed, 'create')).toThrow('INVALID_TEMPLATE_PIN')
    expect(() => resolveTemplate(history, fieldsMap, v3Removed, 'historical')).toThrow('INVALID_TEMPLATE_PIN')

    // Neither revise nor remove can append after tombstone v3
    expect(() =>
      defineTemplate(
        v3Removed,
        {
          action: 'revise',
          templateId: v1Template.templateId,
          baseVersion: 3,
          content: v2Template.content,
          pins: v2Template.pins,
        },
        fieldsMap,
      ),
    ).toThrow('TEMPLATE_REMOVED')
    expect(() =>
      defineTemplate(
        v3Removed,
        { action: 'remove', templateId: v1Template.templateId, baseVersion: 3 },
        fieldsMap,
      ),
    ).toThrow('TEMPLATE_REMOVED')
  })

  it('removes blank_record (pins: []) end-to-end while keeping v1 historical read working and blocking new creation', () => {
    const emptyFields = new Map<string, FieldVersion>()
    const blank = createBlankStarterTemplate()
    const cmd = buildCreateTemplateCommand(blank, [])
    expect(isWriteTemplate(cmd)).toBe(true)

    const v1 = defineTemplate(null, cmd, emptyFields)
    const v2Removed = defineTemplate(
      v1,
      { action: 'remove', templateId: v1.templateId, baseVersion: 1 },
      emptyFields,
    )
    const history = [v1, v2Removed]

    expect(v1.pins).toEqual([])
    expect(v2Removed.removed).toBe(true)
    expect(isTemplateHistory(history, emptyFields)).toBe(true)

    const historical = resolveTemplate(history, emptyFields, v1, 'historical')
    expect(historical.fields).toEqual([])
    expect(historical.content.modules).toEqual([])

    expect(() => resolveTemplate(history, emptyFields, v1, 'create')).toThrow('STALE_PREVIEW')
    expect(() => resolveTemplate(history, emptyFields, v2Removed, 'create')).toThrow('INVALID_TEMPLATE_PIN')
    expect(() =>
      defineTemplate(v2Removed, { action: 'remove', templateId: v1.templateId, baseVersion: 2 }, emptyFields),
    ).toThrow('TEMPLATE_REMOVED')
  })

  it('reconciles a B08 template history (v1 + v2 removed) through K7 prepareInventory/buildRestoreEvidence and catches title/hidden/pin/removed tampering', () => {
    const k7 = buildK7TemplateRestoreInventoryScenario()
    const { mapped, plan } = prepareInventory(k7.inventory, new Map())

    const audit = (after: Inventory) =>
      reconcileRestoreEvidence(buildRestoreEvidence(plan, k7.inventory, after, []))

    const intact = audit(mapped)
    expect(intact.ok, JSON.stringify(intact.validationIssues)).toBe(true)
    expect(intact.status).toBe('reconciled')
    expect(intact.discrepancies).toEqual([])

    // Locate the remapped alternate fieldVersionId in `mapped.fields` for the pin-substitution tamper test.
    const mappedTemplateV2 = mapped.templates![1]!.snapshot
    const originalPinFieldVersionId = mappedTemplateV2.pins[0]!.fieldVersionId
    const alternateRemappedFieldVersion = mapped.fields!.find(
      (row) => row.snapshot.fieldVersionId !== originalPinFieldVersionId,
    )?.snapshot.fieldVersionId
    expect(alternateRemappedFieldVersion).toBeDefined()

    for (const change of ['title', 'hidden', 'pin', 'removed'] as const) {
      const tampered = structuredClone(mapped)
      const target = tampered.templates![1]!.snapshot
      if (change === 'title') {
        target.content.title = '被篡改的模板标题'
      } else if (change === 'hidden') {
        target.content.modules[0]!.fields[0]!.hidden = !target.content.modules[0]!.fields[0]!.hidden
      } else if (change === 'pin') {
        target.pins[0]!.fieldVersionId = alternateRemappedFieldVersion!
      } else if (change === 'removed') {
        target.removed = false
      }

      const report = audit(tampered)
      expect(report.ok, `tamper=${change} must fail reconciliation`).toBe(false)
      expect(report.status, `tamper=${change}`).toBe('discrepancy')
      expect(
        report.discrepancies.some(
          (item) =>
            item.code === 'OBJECT_VERSION_DIGEST_MISMATCH' && item.path.endsWith('.versions[1].sha256'),
        ),
        `tamper=${change} expected OBJECT_VERSION_DIGEST_MISMATCH on versions[1].sha256`,
      ).toBe(true)
    }
  })
})

describe('B08 · 4. Blank vs Explicit Zero Values & Six Non-Quantitative Detection States', () => {
  it('keeps blank_record empty with no rowKind/fields/values and returns null batch hint without fallbackRowKind', () => {
    const blank = createBlankStarterTemplate()
    expect(blank.key).toBe('blank_record')
    expect(blank.modules).toEqual([])
    expect(blank.rowKind).toBeUndefined()
    expect('rowKind' in blank).toBe(false)
    expect(extractStarterFieldDescriptors(blank)).toEqual([])
    expect(toBatchTemplateHint(blank)).toBeNull()

    for (const fallbackRowKind of ALL_ROW_KINDS) {
      const hint = toBatchTemplateHint(blank, {
        templateId: SYNTHETIC_TEST_IDS.templateHintId,
        fallbackRowKind,
      })
      expect(hint).toEqual({
        templateId: SYNTHETIC_TEST_IDS.templateHintId,
        templateName: blank.title,
        defaultRowKind: fallbackRowKind,
        suggestedCommonHeaders: [],
      })
    }
  })

  it('distinguishes explicit zero strings, pending blank, confirmed blank, non-quantitative detections, and disputed/pending zeros', () => {
    const bundle = registerStarterTemplateInB01(createGeneralExperimentStarterTemplate())
    const qtyFv = bundle.fieldVersions.find(
      (fv) =>
        fv.definition.input.kind === 'quantity' &&
        (fv.definition.role === 'actual' || fv.definition.role === 'result'),
    )
    expect(qtyFv).toBeDefined()
    if (!qtyFv || qtyFv.definition.input.kind !== 'quantity') return
    const unit = qtyFv.definition.input.unit

    // 1. Explicit zeros preserve exact verbatim string (including precision & Unicode minus)
    for (const raw of EXPLICIT_ZERO_QUANTITY_STRINGS) {
      const entry = buildValidFieldValueForVersion(qtyFv, {
        status: 'confirmed',
        disputed: false,
        quantityRaw: raw,
      })
      expect(matchesFieldValue(qtyFv, entry), `explicit zero ${raw}`).toBe(true)
      expect(confirmedQuantity(qtyFv, entry), `confirmedQuantity ${raw}`).toStrictEqual({ raw, unit })
    }

    // 2. Pending blank (status: 'pending', value: null) passes matchesFieldValue and returns confirmedQuantity === null
    const pendingBlank = buildValidFieldValueForVersion(qtyFv, {
      status: 'pending',
      disputed: false,
      value: null,
    })
    expect(matchesFieldValue(qtyFv, pendingBlank)).toBe(true)
    expect(confirmedQuantity(qtyFv, pendingBlank)).toBeNull()

    // 3. Confirmed blank (status: 'confirmed', value: null, detection: undefined) FAILS matchesFieldValue
    const confirmedBlank = buildValidFieldValueForVersion(qtyFv, {
      status: 'confirmed',
      disputed: false,
      value: null,
    })
    expect(matchesFieldValue(qtyFv, confirmedBlank)).toBe(false)
    expect(confirmedQuantity(qtyFv, confirmedBlank)).toBeNull()

    // 4. All 6 non-quantitative detection states pass ONLY with value: null and reject '0' / '0.00'
    for (const detection of NON_QUANTITATIVE_DETECTIONS) {
      const nullEntry = buildValidFieldValueForVersion(qtyFv, {
        status: 'confirmed',
        disputed: false,
        detection,
        value: null,
      })
      expect(matchesFieldValue(qtyFv, nullEntry), `detection=${detection} with null`).toBe(true)
      expect(confirmedQuantity(qtyFv, nullEntry), `detection=${detection} confirmedQuantity`).toBeNull()

      for (const zeroRaw of ['0', '0.00'] as const) {
        const zeroEntry = buildValidFieldValueForVersion(qtyFv, {
          status: 'confirmed',
          disputed: false,
          detection,
          value: { kind: 'quantity', raw: zeroRaw, unit },
        })
        expect(matchesFieldValue(qtyFv, zeroEntry), `detection=${detection} must reject ${zeroRaw}`).toBe(false)
      }
    }

    // 5. detection: 'quantified' passes with '0.00' and rejects value: null
    const quantifiedZero = buildValidFieldValueForVersion(qtyFv, {
      status: 'confirmed',
      disputed: false,
      detection: 'quantified',
      value: { kind: 'quantity', raw: '0.00', unit },
    })
    expect(matchesFieldValue(qtyFv, quantifiedZero)).toBe(true)
    expect(confirmedQuantity(qtyFv, quantifiedZero)).toStrictEqual({ raw: '0.00', unit })

    const quantifiedNull = buildValidFieldValueForVersion(qtyFv, {
      status: 'confirmed',
      disputed: false,
      detection: 'quantified',
      value: null,
    })
    expect(matchesFieldValue(qtyFv, quantifiedNull)).toBe(false)

    // 6. Disputed or pending '0.00' returns confirmedQuantity === null
    const nonConfirmedZeros: FieldValue[] = [
      buildValidFieldValueForVersion(qtyFv, {
        status: 'disputed',
        disputed: true,
        value: { kind: 'quantity', raw: '0.00', unit },
      }),
      buildValidFieldValueForVersion(qtyFv, {
        status: 'confirmed',
        disputed: true,
        value: { kind: 'quantity', raw: '0.00', unit },
      }),
      buildValidFieldValueForVersion(qtyFv, {
        status: 'pending',
        disputed: false,
        value: { kind: 'quantity', raw: '0.00', unit },
      }),
    ]
    for (const candidate of nonConfirmedZeros) {
      expect(matchesFieldValue(qtyFv, candidate)).toBe(true)
      expect(confirmedQuantity(qtyFv, candidate)).toBeNull()
    }
  })
})

describe('B08 · 5. Zero-Sample Templates & B01 preparePlan Whitelist Copy (AC13)', () => {
  it('marks computational_simulation_nosample, field_station_observation, and blank_record as requiresPhysicalSample: false with zero sample fields', () => {
    const catalog = listBuiltInStarterCatalog()
    for (const key of ZERO_SAMPLE_STARTER_KEYS) {
      const entry = catalog.find((item) => item.key === key)
      expect(entry, `catalog entry for ${key}`).toBeDefined()
      expect(entry?.requiresPhysicalSample, `${key} requiresPhysicalSample`).toBe(false)

      const template = getBuiltInStarterTemplate(key)!
      expect(scanForPhysicalSampleTerms(template), `${key} must not contain physical sample terms`).toEqual([])
    }

    // Confirm field_station_observation and computational_simulation_nosample instantiate cleanly with zero sample bindings
    for (const template of [
      createComputationalNoSampleStarterTemplate(),
      createFieldObservationStarterTemplate(),
    ]) {
      const registered = registerStarterTemplateInB01(template)
      expect(registered.fieldVersions.length).toBeGreaterThan(0)
      expect(isTemplateHistory([registered.templateVersion], registered.fieldsMap)).toBe(true)
    }
  })

  it('copies only whitelisted confirmed planned quantity/single/multiple via preparePlan, blocks all unsafe proposals, and supports structure-only copy', () => {
    const scenario = buildNoSamplePreparePlanScenario()
    const { sourceRecord, historicalFields, safeProposedIds, unsafeProposedIds } = scenario
    const pointer = {
      recordId: sourceRecord.recordId,
      revisionId: sourceRecord.revisionId,
      version: sourceRecord.version,
    }

    // 0. Non-dead-marker proof: EVERY forbiddenLeakMarker MUST genuinely exist in sourceRecord/historicalFields.
    const serializedSourceContext = JSON.stringify({ sourceRecord, historicalFields })
    expect(scenario.forbiddenLeakMarkers).toEqual(
      expect.arrayContaining([
        '-128.45',
        '42.80',
        '2026-12-20T14:25:36+08:00',
        'SYNTHETIC_HISTORICAL_TEXT_ONLY_ON_OLD_RUN',
        '0.50',
        '300.0',
        '12.50',
        SYNTHETIC_TEST_IDS.sourceId,
        SYNTHETIC_TEST_IDS.runId,
      ]),
    )
    for (const marker of scenario.forbiddenLeakMarkers) {
      expect(
        serializedSourceContext,
        `forbiddenLeakMarker ${marker} must exist in sourceRecord/historicalFields (no dead markers)`,
      ).toContain(marker)
    }

    // 1. Positive whitelist opt-in: confirmed planned '0.00' quantity, single, multiple
    const copiedWithProposals = preparePlan(sourceRecord, historicalFields, {
      ...pointer,
      fields: [
        { fieldVersionId: safeProposedIds.plannedZeroQuantityId, includeProposed: true },
        { fieldVersionId: safeProposedIds.plannedSingleId, includeProposed: true },
        { fieldVersionId: safeProposedIds.plannedMultipleId, includeProposed: true },
      ],
    })

    const expectedCopiedWithProposals: ExpectedPreparedPlan = {
      from: pointer,
      record: {
        kind: 'plan',
        execution: 'planned',
        relatedIds: [sourceRecord.recordId],
      },
      fields: [
        {
          fieldVersionId: safeProposedIds.plannedZeroQuantityId,
          proposed: {
            kind: 'quantity',
            raw: scenario.expectedProposedZeroRaw,
            unit: scenario.expectedProposedZeroUnit,
          },
        },
        {
          fieldVersionId: safeProposedIds.plannedSingleId,
          proposed: {
            kind: 'single',
            raw: scenario.expectedProposedSingleValue,
          },
        },
        {
          fieldVersionId: safeProposedIds.plannedMultipleId,
          proposed: {
            kind: 'multiple',
            raw: scenario.expectedProposedMultipleValues,
          },
        },
      ],
      forbiddenLeakMarkers: scenario.forbiddenLeakMarkers,
    }
    assertPreparedPlanStrict(copiedWithProposals, expectedCopiedWithProposals)

    // 2. Negative whitelist enforcement: every unsafe category and every non-whitelisted field throws 'UNSAFE_PROPOSAL'
    const unsafeKinds: readonly UnsafeProposalKind[] = [
      'actual',
      'result',
      'planned_text',
      'planned_datetime',
      'planned_reference',
      'planned_table',
      'disputed_planned',
      'subject_ref_planned',
    ]
    for (const kind of unsafeKinds) {
      const targetFieldVersionId = unsafeProposedIds[kind]
      expect(
        () =>
          preparePlan(sourceRecord, historicalFields, {
            ...pointer,
            fields: [{ fieldVersionId: targetFieldVersionId, includeProposed: true }],
          }),
        `includeProposed: true on ${kind} must throw UNSAFE_PROPOSAL`,
      ).toThrow('UNSAFE_PROPOSAL')
    }

    const whitelistedIds = new Set<string>([
      safeProposedIds.plannedZeroQuantityId,
      safeProposedIds.plannedSingleId,
      safeProposedIds.plannedMultipleId,
    ])
    for (const item of historicalFields) {
      if (whitelistedIds.has(item.version.fieldVersionId)) continue
      expect(
        () =>
          preparePlan(sourceRecord, historicalFields, {
            ...pointer,
            fields: [{ fieldVersionId: item.version.fieldVersionId, includeProposed: true }],
          }),
        `includeProposed: true on non-whitelisted field ${item.version.definition.label} must throw UNSAFE_PROPOSAL`,
      ).toThrow('UNSAFE_PROPOSAL')
    }

    // 3. Structure-only copy (includeProposed: false across all fields) carries ZERO historical values
    const structureOnly = preparePlan(sourceRecord, historicalFields, {
      ...pointer,
      fields: historicalFields.map((item) => ({
        fieldVersionId: item.version.fieldVersionId,
        includeProposed: false,
      })),
    })

    const expectedStructureOnly: ExpectedPreparedPlan = {
      from: pointer,
      record: {
        kind: 'plan',
        execution: 'planned',
        relatedIds: [sourceRecord.recordId],
      },
      fields: historicalFields.map((item) => ({
        fieldVersionId: item.version.fieldVersionId,
      })),
      forbiddenLeakMarkers: scenario.forbiddenLeakMarkers,
    }
    assertPreparedPlanStrict(structureOnly, expectedStructureOnly)

    // 4. Negative mutation-sensitivity assertions proving assertPreparedPlanStrict catches every tamper class
    const sourceActualField = historicalFields.find(
      (item) => item.version.fieldVersionId === unsafeProposedIds.actual,
    )
    expect(sourceActualField?.entry?.value).toBeDefined()
    const sourceActualQuantityField = historicalFields.find(
      (item) => item.version.definition.role === 'actual' && item.version.definition.input.kind === 'quantity',
    )
    expect(sourceActualQuantityField?.entry?.value).toEqual({
      kind: 'quantity',
      raw: '42.80',
      unit: expect.any(String),
    })

    // (4a) Inject source actual value onto structureOnly.fields[0] as `proposed`, `entry`, or `value`
    for (const keyName of ['proposed', 'entry', 'value'] as const) {
      const mutatedWithStarterActual = structuredClone(structureOnly) as Record<string, unknown>
      const firstSlot = (mutatedWithStarterActual.fields as Record<string, unknown>[])[0]!
      firstSlot[keyName] = structuredClone(sourceActualField!.entry!.value)
      expect(
        () => assertPreparedPlanStrict(mutatedWithStarterActual, expectedStructureOnly),
        `assertPreparedPlanStrict must reject injected actual value on structureOnly.fields[0].${keyName}`,
      ).toThrow()

      const mutatedWithActualQty = structuredClone(structureOnly) as Record<string, unknown>
      const firstQtySlot = (mutatedWithActualQty.fields as Record<string, unknown>[])[0]!
      firstQtySlot[keyName] = structuredClone(sourceActualQuantityField!.entry!.value)
      expect(
        () => assertPreparedPlanStrict(mutatedWithActualQty, expectedStructureOnly),
        `assertPreparedPlanStrict must reject injected 42.80 actual quantity on structureOnly.fields[0].${keyName}`,
      ).toThrow()
    }

    // (4b) Inject '-128.45' or '42.80' into copiedWithProposals (caught by both value equality and leak scan)
    for (const leakedNum of ['-128.45', '42.80'] as const) {
      const mutatedCopied = structuredClone(copiedWithProposals)
      const proposed = mutatedCopied.fields[0]!.proposed
      if (proposed?.kind !== 'quantity') throw new Error('Expected quantity proposal on slot 0')
      proposed.raw = leakedNum

      expect(
        () => assertPreparedPlanStrict(mutatedCopied, expectedCopiedWithProposals),
        `assertPreparedPlanStrict must reject leaked ${leakedNum} in copiedWithProposals`,
      ).toThrow()

      // Even if expected slot raw were altered to match, forbiddenLeakMarkers scan MUST still throw!
      const expectedWithAlteredRaw: ExpectedPreparedPlan = {
        ...expectedCopiedWithProposals,
        fields: expectedCopiedWithProposals.fields.map((slot, idx) =>
          idx === 0 && slot.proposed?.kind === 'quantity'
            ? { ...slot, proposed: { ...slot.proposed, raw: leakedNum } }
            : slot,
        ),
      }
      expect(
        () => assertPreparedPlanStrict(mutatedCopied, expectedWithAlteredRaw),
        `forbiddenLeakMarkers scan must independently reject leaked ${leakedNum}`,
      ).toThrow()
    }

    // (4c) Add an extra key on top-level (`samples: []`), `record` (`runId`), slot (`extra: 1`), or `proposed` (`extra: 1`)
    {
      const extraTop = { ...structuredClone(copiedWithProposals), samples: [] }
      expect(() => assertPreparedPlanStrict(extraTop, expectedCopiedWithProposals)).toThrow()

      const extraTopStructure = { ...structuredClone(structureOnly), samples: [] }
      expect(() => assertPreparedPlanStrict(extraTopStructure, expectedStructureOnly)).toThrow()

      const extraRecordKey = structuredClone(copiedWithProposals) as Record<string, unknown>
      ;(extraRecordKey.record as Record<string, unknown>).runId = SYNTHETIC_TEST_IDS.runId
      expect(() => assertPreparedPlanStrict(extraRecordKey, expectedCopiedWithProposals)).toThrow()

      const extraSlotKeyCopied = structuredClone(copiedWithProposals) as Record<string, unknown>
      ;((extraSlotKeyCopied.fields as Record<string, unknown>[])[0]!).extra = 1
      expect(() => assertPreparedPlanStrict(extraSlotKeyCopied, expectedCopiedWithProposals)).toThrow()

      const extraSlotKeyStructure = structuredClone(structureOnly) as Record<string, unknown>
      ;((extraSlotKeyStructure.fields as Record<string, unknown>[])[0]!).extra = 1
      expect(() => assertPreparedPlanStrict(extraSlotKeyStructure, expectedStructureOnly)).toThrow()

      const extraProposedKey = structuredClone(copiedWithProposals) as Record<string, unknown>
      ;(((extraProposedKey.fields as Record<string, unknown>[])[0]!).proposed as Record<string, unknown>).extra = 1
      expect(() => assertPreparedPlanStrict(extraProposedKey, expectedCopiedWithProposals)).toThrow()
    }

    // (4d) Swap slot order or substitute a wrong fieldVersionId
    {
      const swappedCopied = structuredClone(copiedWithProposals)
      swappedCopied.fields = [swappedCopied.fields[1]!, swappedCopied.fields[0]!, swappedCopied.fields[2]!]
      expect(() => assertPreparedPlanStrict(swappedCopied, expectedCopiedWithProposals)).toThrow()

      const swappedStructure = structuredClone(structureOnly)
      swappedStructure.fields = [
        swappedStructure.fields[1]!,
        swappedStructure.fields[0]!,
        ...swappedStructure.fields.slice(2),
      ]
      expect(() => assertPreparedPlanStrict(swappedStructure, expectedStructureOnly)).toThrow()

      const wrongIdCopied = structuredClone(copiedWithProposals)
      wrongIdCopied.fields[0]!.fieldVersionId = SYNTHETIC_TEST_IDS.decoyObjectId
      expect(() => assertPreparedPlanStrict(wrongIdCopied, expectedCopiedWithProposals)).toThrow()

      const wrongIdStructure = structuredClone(structureOnly)
      wrongIdStructure.fields[0]!.fieldVersionId = SYNTHETIC_TEST_IDS.decoyObjectId
      expect(() => assertPreparedPlanStrict(wrongIdStructure, expectedStructureOnly)).toThrow()
    }

    // (4e) Prototype inheritance, sparse array holes, and non-enumerable keys
    {
      // Inherited `proposed` on a structure-only slot
      const inheritedProposedPlan = structuredClone(structureOnly) as unknown as {
        fields: Record<string, unknown>[]
      }
      inheritedProposedPlan.fields[0] = Object.assign(
        Object.create({ proposed: structuredClone(sourceActualQuantityField!.entry!.value) }) as Record<
          string,
          unknown
        >,
        { fieldVersionId: structureOnly.fields[0]!.fieldVersionId },
      )
      expect(
        () => assertPreparedPlanStrict(inheritedProposedPlan, expectedStructureOnly),
        'assertPreparedPlanStrict must reject inherited proposed on slot prototype',
      ).toThrow()

      // Inherited `samples` on top-level plan prototype
      const inheritedSamplesPlan = Object.assign(
        Object.create({ samples: ['S-01'] }) as Record<string, unknown>,
        structuredClone(copiedWithProposals),
      )
      expect(
        () => assertPreparedPlanStrict(inheritedSamplesPlan, expectedCopiedWithProposals),
        'assertPreparedPlanStrict must reject inherited samples on plan prototype',
      ).toThrow()

      // Sparse `new Array(1)` hole in `record.relatedIds`
      const sparseRelatedPlan = structuredClone(copiedWithProposals) as unknown as {
        record: { relatedIds: unknown }
      }
      sparseRelatedPlan.record.relatedIds = new Array(1)
      expect(
        () => assertPreparedPlanStrict(sparseRelatedPlan, expectedCopiedWithProposals),
        'assertPreparedPlanStrict must reject sparse new Array(1) in record.relatedIds',
      ).toThrow()

      // Non-enumerable `fieldVersionId` on a slot
      const nonEnumSlotPlan = structuredClone(structureOnly) as unknown as {
        fields: Record<string, unknown>[]
      }
      const nonEnumSlot: Record<string, unknown> = {}
      Object.defineProperty(nonEnumSlot, 'fieldVersionId', {
        value: structureOnly.fields[0]!.fieldVersionId,
        enumerable: false,
        configurable: true,
      })
      nonEnumSlotPlan.fields[0] = nonEnumSlot
      expect(
        () => assertPreparedPlanStrict(nonEnumSlotPlan, expectedStructureOnly),
        'assertPreparedPlanStrict must reject non-enumerable fieldVersionId on slot',
      ).toThrow()
    }
  })
})

describe('B08 · 6. B01 + G11 + B03 Wiring Compatibility (RecordBindings, BatchTemplateHint, G11 FieldDefinitions)', () => {
  it('verifies isRecordBindings & validateBindings for every built-in template (+ optional temporary field) and rejects duplicates/mismatches', () => {
    const tempField = defineField(null, 0, {
      label: '临时补充备注',
      meaning: '单次记录附加临时字段',
      subject: '本次记录',
      method: '临时添加',
      role: 'observation',
      input: { kind: 'text' },
    })
    const syntheticRecord = buildSyntheticRecordDetailForBindings()
    const recordVersions = new Map<string, number>([[syntheticRecord.recordId, syntheticRecord.version]])

    for (const template of listBuiltInStarterTemplates()) {
      const bundle = registerStarterTemplateInB01(template)
      const baseBindings = buildRecordBindingsFromTemplateVersion(bundle.templateVersion)
      expect(isRecordBindings(baseBindings), `${template.key} base bindings`).toBe(true)

      const withTempBindings = buildRecordBindingsFromTemplateVersion(bundle.templateVersion, tempField)
      expect(isRecordBindings(withTempBindings), `${template.key} bindings + temp field`).toBe(true)

      const extendedFields = new Map(bundle.fieldsMap)
      extendedFields.set(tempField.fieldVersionId, tempField)
      const resolved = validateBindings(
        withTempBindings,
        syntheticRecord,
        extendedFields,
        bundle.templateVersion,
        recordVersions,
      )
      expect(resolved).toHaveLength(bundle.fieldVersions.length + 1)
    }

    // Negative checks on isRecordBindings: duplicate fieldVersionId, mismatched entry.fieldVersionId, empty without template
    const generalBundle = registerStarterTemplateInB01(createGeneralExperimentStarterTemplate())
    const firstFv = generalBundle.fieldVersions[0]!
    const secondFv = generalBundle.fieldVersions[1]!
    const validEntry = buildValidFieldValueForVersion(firstFv)

    expect(
      isRecordBindings({
        fields: [{ fieldVersionId: firstFv.fieldVersionId }, { fieldVersionId: firstFv.fieldVersionId }],
      }),
    ).toBe(false)
    expect(
      isRecordBindings({
        fields: [{ fieldVersionId: secondFv.fieldVersionId, entry: validEntry }],
      }),
    ).toBe(false)
    expect(isRecordBindings({ fields: [] })).toBe(false)
  })

  it('proves compile-time and runtime compatibility of toBatchTemplateHint with G11 BatchTemplateHint', () => {
    expect(COMPILE_TIME_BATCH_HINT_ASSIGNABLE).toBe(true)

    for (const template of listBuiltInStarterTemplates()) {
      const hint = toBatchTemplateHint(template, { templateId: SYNTHETIC_TEST_IDS.templateHintId })
      if (template.rowKind === undefined) {
        expect(hint).toBeNull()
        continue
      }
      expect(hint).not.toBeNull()
      if (!hint) continue

      const typedHint: BatchTemplateHint = hint satisfies BatchTemplateHint
      expect(typedHint.templateId).toBe(SYNTHETIC_TEST_IDS.templateHintId)
      expect(typedHint.templateName).toBe(template.title)
      expect(typedHint.defaultRowKind).toBe(template.rowKind)
      expect(Array.isArray(typedHint.suggestedCommonHeaders)).toBe(true)

      // Suggested common headers only include visible, compare: true, non-table fields
      const expectedHeaders = template.modules
        .filter((s) => !s.hidden)
        .flatMap((s) => s.fields)
        .filter((f) => !f.hidden && f.compare && f.definition.input.kind !== 'table')
        .map((f) => f.definition.label)
      expect(typedHint.suggestedCommonHeaders).toEqual(expectedHeaders)
    }
  })

  it('proves compile-time and runtime compatibility of buildG11FieldDraftBlueprints with G11 FieldDefinition[] (zero proposedDefault, exact order, rejects invalid pins)', () => {
    expect(COMPILE_TIME_G11_FIELDS_ASSIGNABLE).toBe(true)

    for (const template of listBuiltInStarterTemplates()) {
      const bundle = registerStarterTemplateInB01(template)
      const descriptors = extractStarterFieldDescriptors(template)
      const rawBlueprints = buildG11FieldDraftBlueprints(template, bundle.pins)
      const g11Fields: readonly G11FieldDefinition[] = rawBlueprints satisfies readonly G11FieldDefinition[]

      expect(g11Fields).toHaveLength(descriptors.length)

      g11Fields.forEach((bp, index) => {
        const descriptor = descriptors[index]!
        const pin = bundle.pins[index]!

        expect(bp.fieldKey).toBe(descriptor.key)
        expect(bp.fieldVersionId).toBe(pin.fieldVersionId)
        expect(bp.version).toBe(pin.version)
        expect(bp.label).toBe(descriptor.definition.label)
        expect(bp.kind).toBe(descriptor.definition.input.kind)
        expect(bp.meaning).toBe(descriptor.definition.meaning)
        expect(bp.subject).toBe(descriptor.definition.subject)
        expect(bp.method).toBe(descriptor.definition.method)
        expect(bp.archiveRecommended).toBe(descriptor.archivePrompt)
        expect(bp.showInComparison).toBe(descriptor.compare)
        expect(bp.hidden).toBe(descriptor.moduleHidden || descriptor.hidden)

        // Strict guarantee: ZERO proposedDefault on starter blueprints
        expect(bp.proposedDefault).toBeUndefined()
        expect('proposedDefault' in bp).toBe(false)

        if (descriptor.definition.input.kind === 'quantity') {
          expect(bp.unit).toBe(descriptor.definition.input.unit)
        } else if (
          descriptor.definition.input.kind === 'single' ||
          descriptor.definition.input.kind === 'multiple'
        ) {
          expect(bp.options).toEqual(
            descriptor.definition.input.options.map((opt) => ({ value: opt, label: opt })),
          )
        } else if (descriptor.definition.input.kind === 'table') {
          expect(bp.columns?.map((c) => c.columnKey)).toEqual(
            descriptor.definition.input.columns.map((c) => c.key),
          )
        }
      })
    }

    // Verify hidden fields stay in exact global visual order even when section.hidden is true
    const general = createGeneralExperimentStarterTemplate()
    const generalBundle = registerStarterTemplateInB01(general)
    const generalBlueprints = buildG11FieldDraftBlueprints(general, generalBundle.pins)
    const hiddenBlueprint = generalBlueprints.find((bp) => bp.hidden === true)
    expect(hiddenBlueprint).toBeDefined()
    expect(hiddenBlueprint?.fieldKey).toBe('interpretation_basis')

    // Reject misaligned, duplicate, missing, extra, self-equal, or invalid pins
    const validPins = generalBundle.pins
    const invalidPinSets: readonly { readonly id: string; readonly pins: readonly TemplatePin[] }[] = [
      { id: 'empty-pins', pins: [] },
      { id: 'missing-last-pin', pins: validPins.slice(0, -1) },
      { id: 'extra-duplicate-pin', pins: [...validPins, validPins[0]!] },
      { id: 'reversed-order-pins', pins: [...validPins].reverse() },
      {
        id: 'wrong-key-pin',
        pins: [{ ...validPins[0]!, key: 'wrong_slot_key' }, ...validPins.slice(1)],
      },
      {
        id: 'duplicate-field-id',
        pins: [{ ...validPins[0]!, fieldId: validPins[1]!.fieldId }, ...validPins.slice(1)],
      },
      {
        id: 'duplicate-field-version-id',
        pins: [
          { ...validPins[0]!, fieldVersionId: validPins[1]!.fieldVersionId },
          ...validPins.slice(1),
        ],
      },
      {
        id: 'same-field-and-version-id',
        pins: [{ ...validPins[0]!, fieldVersionId: validPins[0]!.fieldId }, ...validPins.slice(1)],
      },
      {
        id: 'zero-version-pin',
        pins: [{ ...validPins[0]!, version: 0 }, ...validPins.slice(1)],
      },
      {
        id: 'non-uuid-field-id',
        pins: [{ ...validPins[0]!, fieldId: 'not-a-uuid' }, ...validPins.slice(1)],
      },
    ]

    for (const bad of invalidPinSets) {
      expect(
        () => buildG11FieldDraftBlueprints(general, bad.pins),
        `buildG11FieldDraftBlueprints must reject ${bad.id}`,
      ).toThrow()
      expect(
        () => buildCreateTemplateCommand(general, bad.pins),
        `buildCreateTemplateCommand must reject ${bad.id}`,
      ).toThrow()
    }
  })

  it('verifies every key in BUILT_IN_STARTER_TEMPLATE_KEYS resolves consistently across catalog, lookup, and factory map', () => {
    const keys: readonly StarterTemplateKey[] = listBuiltInStarterKeys()
    const templates: readonly StarterTemplate[] = listBuiltInStarterTemplates()
    expect(keys.length).toBe(6)
    expect(templates.length).toBe(6)
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i]!
      expect(templates[i]!.key).toBe(key)
      expect(getBuiltInStarterTemplate(key)).toEqual(BUILT_IN_STARTER_FACTORIES[key]())
    }
  })
})

describe('B08 · 7. Round-2 Adversarial Hardening Regressions (Scanner Coverage, TOCTOU, Hostile Inputs, Hygiene & Hint Options)', () => {
  it('verifies scanForPhysicalSampleTerms detects physical sample terms across options, units, table columns, and underscore field keys while keeping nosample/resampling clean', () => {
    const cases = buildPhysicalSampleScannerCoverageCases()
    expect(cases).toHaveLength(10)
    for (const entry of cases) {
      const candidate = entry.buildTemplate()
      expect(isStarterTemplate(candidate), `${entry.id} must remain schema-valid`).toBe(true)
      const hits = scanForPhysicalSampleTerms(candidate)
      expect(hits.length, `${entry.id} must be caught by scanForPhysicalSampleTerms`).toBeGreaterThan(0)
      expect(
        hits.some((hit) => hit.includes(entry.expectedPathFragment)),
        `${entry.id} expected path fragment ${entry.expectedPathFragment}, got ${JSON.stringify(hits)}`,
      ).toBe(true)
    }

    const positiveControls = buildPhysicalSampleScannerPositiveControlCases()
    expect(positiveControls).toHaveLength(7)
    for (const control of positiveControls) {
      const template = control.buildTemplate()
      expect(isStarterTemplate(template), `${control.id} must remain schema-valid`).toBe(true)
      expect(scanForPhysicalSampleTerms(template), `${control.id} must stay clean`).toEqual([])
    }
  })

  it('prevents TOCTOU mutating getters on title and field.hint (flipping after reads 1..4) from leaking email/UUID/NUL across all 6 public APIs', () => {
    const base = createGeneralExperimentStarterTemplate()
    const validPins = registerStarterTemplateInB01(base).pins
    const toctouCases = buildAllToctouMutatingTemplateCases(base)
    expect(toctouCases).toHaveLength(24)

    for (const tc of toctouCases) {
      // 1. validateStarterTemplate: never throws, never leaks injected payload (raw or JSON-escaped)
      {
        const { candidate, getReadCount } = tc.buildCandidate()
        const result = validateStarterTemplate(candidate)
        expect(getReadCount(), `${tc.id}:validate single-read`).toBe(1)
        if (result.ok) {
          assertNoInjectedPayload(result.template, tc.injectedPayload, `${tc.id}:validate`)
          expect(isStarterTemplate(result.template), `${tc.id}:validate-shape`).toBe(true)
          expect(auditStarterTemplateHygiene(result.template), `${tc.id}:validate-hygiene`).toEqual([])
          expect(Object.getOwnPropertyDescriptor(result.template, 'title')?.get).toBeUndefined()
        } else {
          expect(result.issues.length, `${tc.id}:validate-issues`).toBeGreaterThan(0)
          assertNoInjectedPayload(result.issues, tc.injectedPayload, `${tc.id}:validate-issues`)
        }
      }

      // 2. cloneStarterTemplate: either clean plain snapshot (zero leak) or controlled Error
      {
        const { candidate, getReadCount } = tc.buildCandidate()
        let cloned: StarterTemplate | undefined
        let thrown: unknown
        let didThrow = false
        try {
          cloned = cloneStarterTemplate(candidate as StarterTemplate)
        } catch (err) {
          didThrow = true
          thrown = err
        }
        expect(getReadCount(), `${tc.id}:clone single-read`).toBe(1)
        if (didThrow) {
          expect(thrown, `${tc.id}:clone-err`).toBeInstanceOf(Error)
          assertNoInjectedPayload((thrown as Error).message, tc.injectedPayload, `${tc.id}:clone-err`)
        } else {
          expect(cloned, `${tc.id}:clone-defined`).toBeDefined()
          assertNoInjectedPayload(cloned, tc.injectedPayload, `${tc.id}:clone`)
          expect(isStarterTemplate(cloned), `${tc.id}:clone-shape`).toBe(true)
          expect(auditStarterTemplateHygiene(cloned!), `${tc.id}:clone-hygiene`).toEqual([])
          expect(Object.getOwnPropertyDescriptor(cloned, 'title')?.get).toBeUndefined()
        }
      }

      // 3. extractStarterFieldDescriptors: either clean descriptors (zero leak) or controlled Error
      {
        const { candidate, getReadCount } = tc.buildCandidate()
        let descriptors: readonly StarterFieldDescriptor[] | undefined
        let thrown: unknown
        let didThrow = false
        try {
          descriptors = extractStarterFieldDescriptors(candidate as StarterTemplate)
        } catch (err) {
          didThrow = true
          thrown = err
        }
        expect(getReadCount(), `${tc.id}:descriptors single-read`).toBe(1)
        if (didThrow) {
          expect(thrown, `${tc.id}:descriptors-err`).toBeInstanceOf(Error)
          assertNoInjectedPayload((thrown as Error).message, tc.injectedPayload, `${tc.id}:descriptors-err`)
        } else {
          expect(descriptors, `${tc.id}:descriptors-defined`).toBeDefined()
          assertNoInjectedPayload(descriptors, tc.injectedPayload, `${tc.id}:descriptors`)
        }
      }

      // 4. buildCreateTemplateCommand: either clean WriteTemplate (zero leak) or controlled Error
      {
        const { candidate, getReadCount } = tc.buildCandidate()
        let cmd: ReturnType<typeof buildCreateTemplateCommand> | undefined
        let thrown: unknown
        let didThrow = false
        try {
          cmd = buildCreateTemplateCommand(candidate as StarterTemplate, validPins)
        } catch (err) {
          didThrow = true
          thrown = err
        }
        expect(getReadCount(), `${tc.id}:create-cmd single-read`).toBe(1)
        if (didThrow) {
          expect(thrown, `${tc.id}:create-cmd-err`).toBeInstanceOf(Error)
          assertNoInjectedPayload((thrown as Error).message, tc.injectedPayload, `${tc.id}:create-cmd-err`)
        } else {
          expect(cmd, `${tc.id}:create-cmd-defined`).toBeDefined()
          expect(isWriteTemplate(cmd), `${tc.id}:create-cmd-shape`).toBe(true)
          assertNoInjectedPayload(cmd, tc.injectedPayload, `${tc.id}:create-cmd`)
          if (cmd?.action === 'create') {
            expect(auditStarterTemplateHygiene(cmd.content), `${tc.id}:create-cmd-hygiene`).toEqual([])
          }
        }
      }

      // 5. toBatchTemplateHint: either clean hint (zero leak) or controlled Error
      {
        const { candidate, getReadCount } = tc.buildCandidate()
        let hint: StarterBatchTemplateHint | null | undefined
        let thrown: unknown
        let didThrow = false
        try {
          hint = toBatchTemplateHint(candidate as StarterTemplate)
        } catch (err) {
          didThrow = true
          thrown = err
        }
        expect(getReadCount(), `${tc.id}:batch-hint single-read`).toBe(1)
        if (didThrow) {
          expect(thrown, `${tc.id}:batch-hint-err`).toBeInstanceOf(Error)
          assertNoInjectedPayload((thrown as Error).message, tc.injectedPayload, `${tc.id}:batch-hint-err`)
        } else if (hint !== null && hint !== undefined) {
          assertNoInjectedPayload(hint, tc.injectedPayload, `${tc.id}:batch-hint`)
        }
      }

      // 6. buildG11FieldDraftBlueprints: either clean blueprints (zero leak) or controlled Error
      {
        const { candidate, getReadCount } = tc.buildCandidate()
        let blueprints: readonly StarterG11FieldBlueprint[] | undefined
        let thrown: unknown
        let didThrow = false
        try {
          blueprints = buildG11FieldDraftBlueprints(candidate as StarterTemplate, validPins)
        } catch (err) {
          didThrow = true
          thrown = err
        }
        expect(getReadCount(), `${tc.id}:g11 single-read`).toBe(1)
        if (didThrow) {
          expect(thrown, `${tc.id}:g11-err`).toBeInstanceOf(Error)
          assertNoInjectedPayload((thrown as Error).message, tc.injectedPayload, `${tc.id}:g11-err`)
        } else {
          expect(blueprints, `${tc.id}:g11-defined`).toBeDefined()
          assertNoInjectedPayload(blueprints, tc.injectedPayload, `${tc.id}:g11`)
        }
      }
    }

    // Immediate poison on read #1 (flipAfterReads = 0) must always be rejected across all 6 APIs
    for (const payloadKind of ['email', 'uuid', 'nul'] as const) {
      const immediate = buildToctouMutatingTemplateCase('title', payloadKind, 0, base)
      expect(validateStarterTemplate(immediate.buildCandidate().candidate).ok).toBe(false)
      expect(() => cloneStarterTemplate(immediate.buildCandidate().candidate as StarterTemplate)).toThrow()
      expect(() =>
        extractStarterFieldDescriptors(immediate.buildCandidate().candidate as StarterTemplate),
      ).toThrow()
      expect(() =>
        buildCreateTemplateCommand(immediate.buildCandidate().candidate as StarterTemplate, validPins),
      ).toThrow()
      expect(() => toBatchTemplateHint(immediate.buildCandidate().candidate as StarterTemplate)).toThrow()
      expect(() =>
        buildG11FieldDraftBlueprints(immediate.buildCandidate().candidate as StarterTemplate, validPins),
      ).toThrow()
    }
  })

  it('proves assertNoInjectedPayload throws on injected raw/escaped NUL across StarterTemplate, StarterBatchTemplateHint, StarterFieldDescriptor[], StarterG11FieldBlueprint[], and cyclic graphs', () => {
    const base = createGeneralExperimentStarterTemplate()
    const validPins = registerStarterTemplateInB01(base).pins
    const cleanHint = toBatchTemplateHint(base, { templateId: SYNTHETIC_TEST_IDS.templateHintId })!
    const cleanDescriptors = extractStarterFieldDescriptors(base)
    const cleanBlueprints = buildG11FieldDraftBlueprints(base, validPins)

    const nulPayloads = ['\u0000', '合成越界\u0000载荷'] as const

    // Clean baseline outputs must pass without throwing
    for (const payload of nulPayloads) {
      expect(() => assertNoInjectedPayload(base, payload, 'clean-template')).not.toThrow()
      expect(() => assertNoInjectedPayload(cleanHint, payload, 'clean-hint')).not.toThrow()
      expect(() => assertNoInjectedPayload(cleanDescriptors, payload, 'clean-descriptors')).not.toThrow()
      expect(() => assertNoInjectedPayload(cleanBlueprints, payload, 'clean-blueprints')).not.toThrow()
    }

    for (const payload of nulPayloads) {
      // 1. StarterTemplate (both value and own key injection)
      const poisonedTpl = structuredClone(base) as unknown as {
        title: string
        modules: { fields: { hint?: string }[] }[]
      }
      poisonedTpl.title = `前导${payload}后缀`
      expect(
        () => assertNoInjectedPayload(poisonedTpl, payload, 'poisoned-template-title'),
        `StarterTemplate title with ${JSON.stringify(payload)} must throw`,
      ).toThrow()

      const poisonedTplKey: Record<string, unknown> = structuredClone(base) as unknown as Record<string, unknown>
      poisonedTplKey[`key_${payload}`] = 'ok'
      expect(
        () => assertNoInjectedPayload(poisonedTplKey, payload, 'poisoned-template-key'),
        `StarterTemplate object key with ${JSON.stringify(payload)} must throw`,
      ).toThrow()

      // 2. StarterBatchTemplateHint
      const poisonedHint = structuredClone(cleanHint) as unknown as {
        templateName: string
        suggestedCommonHeaders: string[]
      }
      poisonedHint.templateName = `批处理${payload}`
      expect(
        () => assertNoInjectedPayload(poisonedHint, payload, 'poisoned-hint'),
        `StarterBatchTemplateHint with ${JSON.stringify(payload)} must throw`,
      ).toThrow()

      // 3. StarterFieldDescriptor[]
      const poisonedDescriptors = structuredClone(cleanDescriptors) as unknown as {
        hint?: string
        definition: { label: string }
      }[]
      poisonedDescriptors[0]!.hint = `提示${payload}`
      expect(
        () => assertNoInjectedPayload(poisonedDescriptors, payload, 'poisoned-descriptors'),
        `StarterFieldDescriptor[] with ${JSON.stringify(payload)} must throw`,
      ).toThrow()

      // 4. StarterG11FieldBlueprint[]
      const poisonedBlueprints = structuredClone(cleanBlueprints) as unknown as {
        description?: string
        label: string
      }[]
      poisonedBlueprints[0]!.description = `蓝图${payload}`
      expect(
        () => assertNoInjectedPayload(poisonedBlueprints, payload, 'poisoned-blueprints'),
        `StarterG11FieldBlueprint[] with ${JSON.stringify(payload)} must throw`,
      ).toThrow()

      // 5. Cyclic object protection: collects strings safely and still catches NUL
      const cyclic: Record<string, unknown> = { nested: { note: `循环${payload}` } }
      cyclic.self = cyclic
      expect(collectAllStringsInTree(cyclic)).toContain(`循环${payload}`)
      expect(
        () => assertNoInjectedPayload(cyclic, payload, 'poisoned-cyclic'),
        `Cyclic graph with ${JSON.stringify(payload)} must throw`,
      ).toThrow()
    }
  })

  it('rejects hostile non-TOCTOU inputs (revoked Proxy, throwing Proxy/array/pin getters, 5M sparse array, Date, inherited prototypes) cleanly and fast', () => {
    const base = createGeneralExperimentStarterTemplate()
    const validPins = registerStarterTemplateInB01(base).pins
    const hostileCases = buildHostileNonToctouCases(base)
    expect(hostileCases).toHaveLength(7)

    for (const hc of hostileCases) {
      const startedAt = performance.now()
      const validation = validateStarterTemplate(hc.buildCandidate())
      const elapsedMs = performance.now() - startedAt

      expect(validation.ok, `${hc.id}:validate must reject`).toBe(false)
      if (!validation.ok) {
        expect(validation.issues.length, `${hc.id}:issues`).toBeGreaterThan(0)
      }
      if (hc.maxElapsedMs !== undefined) {
        expect(elapsedMs, `${hc.id}: must fail fast (<${hc.maxElapsedMs}ms)`).toBeLessThan(hc.maxElapsedMs)
      }

      expect(() => cloneStarterTemplate(hc.buildCandidate() as StarterTemplate), `${hc.id}:clone`).toThrow(
        'INVALID_STARTER_TEMPLATE',
      )
      expect(
        () => extractStarterFieldDescriptors(hc.buildCandidate() as StarterTemplate),
        `${hc.id}:descriptors`,
      ).toThrow('INVALID_STARTER_TEMPLATE')
      expect(
        () => buildCreateTemplateCommand(hc.buildCandidate() as StarterTemplate, validPins),
        `${hc.id}:create-cmd`,
      ).toThrow('INVALID_WRITE_TEMPLATE')
      expect(
        () => toBatchTemplateHint(hc.buildCandidate() as StarterTemplate),
        `${hc.id}:batch-hint`,
      ).toThrow('INVALID_STARTER_TEMPLATE')
      expect(
        () => buildG11FieldDraftBlueprints(hc.buildCandidate() as StarterTemplate, validPins),
        `${hc.id}:g11`,
      ).toThrow('INVALID_WRITE_TEMPLATE')
    }

    // Throwing getter on pins[0] must throw controlled INVALID_WRITE_TEMPLATE (never raw getter error)
    const hostilePins = buildHostileThrowingPinArray(validPins)
    expect(() => buildCreateTemplateCommand(base, hostilePins)).toThrow('INVALID_WRITE_TEMPLATE')
    expect(() => buildG11FieldDraftBlueprints(base, hostilePins)).toThrow('INVALID_WRITE_TEMPLATE')
  })

  it('catches all hardened hygiene bypass regressions (Unicode hyphens/minus, U+E0100, unpadded dates, .key leaks, CJK+~/, /srv/)', () => {
    const bypassCases = buildHardenedHygieneBypassCases()
    expect(bypassCases).toHaveLength(11)

    for (const bc of bypassCases) {
      const mutated = bc.buildMutatedTemplate()
      expect(isStarterTemplate(mutated), `${bc.id} must satisfy contract shape`).toBe(true)

      const hygieneCodes = auditStarterTemplateHygiene(mutated).map((issue) => issue.code)
      expect(hygieneCodes, `${bc.id} auditStarterTemplateHygiene`).toContain(bc.expectedIssueCode)

      const validation = validateStarterTemplate(mutated)
      expect(validation.ok, `${bc.id} validateStarterTemplate`).toBe(false)
      if (!validation.ok) {
        expect(
          validation.issues.map((issue) => issue.code),
          `${bc.id} validateStarterTemplate issue codes`,
        ).toContain(bc.expectedIssueCode)
      }
    }
  })

  it('accepts all scientific positive controls (SI reciprocal units, S-1/E-2 chemistry, CJK slash labels, numeric ratios) with zero false positives', () => {
    const positiveCases = buildScientificPositiveControlCases()
    expect(positiveCases).toHaveLength(14)

    for (const pc of positiveCases) {
      const template = pc.buildTemplate()
      expect(isStarterTemplate(template), `${pc.id} isStarterTemplate`).toBe(true)
      expect(auditStarterTemplateHygiene(template), `${pc.id} auditStarterTemplateHygiene`).toEqual([])
      const validation = validateStarterTemplate(template)
      expect(validation.ok, `${pc.id} validateStarterTemplate`).toBe(true)
    }
  })

  it('validates toBatchTemplateHint options strictly (rejects invalid fallbackRowKind even when template.rowKind is set, and rejects control/NUL templateId)', () => {
    const withRowKind = createGeneralExperimentStarterTemplate()
    const blank = createBlankStarterTemplate()
    const invalidRowKind = 'auto' as unknown as RowKind

    expect(withRowKind.rowKind).toBe('run')
    expect(() => toBatchTemplateHint(withRowKind, { fallbackRowKind: invalidRowKind })).toThrow('INVALID_ROW_KIND')
    expect(() => toBatchTemplateHint(blank, { fallbackRowKind: invalidRowKind })).toThrow('INVALID_ROW_KIND')

    for (const badTemplateId of BATCH_HINT_INVALID_TEMPLATE_IDS) {
      expect(
        () => toBatchTemplateHint(withRowKind, { templateId: badTemplateId }),
        `invalid templateId on general_experiment_run`,
      ).toThrow('INVALID_TEMPLATE_ID')
      expect(
        () => toBatchTemplateHint(blank, { templateId: badTemplateId, fallbackRowKind: 'reading' }),
        `invalid templateId on blank_record`,
      ).toThrow('INVALID_TEMPLATE_ID')
    }
  })

  it('rejects all 4 Codex 0c7ecc0 path/URI repros across all 5 APIs while accepting scientific unit/ratio/method positive controls', () => {
    const pathCases = buildCodexPathAndUriRegressionCases()
    expect(pathCases).toHaveLength(4)

    for (const pc of pathCases) {
      const candidate = pc.buildZeroFieldTemplate()
      expect(isStarterTemplate(candidate), `${pc.id}:isStarterTemplate`).toBe(true)

      const hygieneCodes = auditStarterTemplateHygiene(candidate).map((issue) => issue.code)
      expect(hygieneCodes, `${pc.id}:auditStarterTemplateHygiene`).toContain(pc.expectedIssueCode)

      const independentViolations = scanSerializedStarterTemplate(candidate)
      expect(
        independentViolations.some((v) => v.rule === pc.expectedIndependentRule),
        `${pc.id}:independent scanner expected ${pc.expectedIndependentRule}, got ${JSON.stringify(independentViolations)}`,
      ).toBe(true)

      const validation = validateStarterTemplate(candidate)
      expect(validation.ok, `${pc.id}:validateStarterTemplate`).toBe(false)
      if (!validation.ok) {
        expect(
          validation.issues.map((issue) => issue.code),
          `${pc.id}:validateStarterTemplate issue codes`,
        ).toContain(pc.expectedIssueCode)
      }

      expect(() => buildCreateTemplateCommand(candidate, []), `${pc.id}:buildCreateTemplateCommand`).toThrow()
      expect(() => cloneStarterTemplate(candidate), `${pc.id}:cloneStarterTemplate`).toThrow()
      expect(
        () => extractStarterFieldDescriptors(candidate),
        `${pc.id}:extractStarterFieldDescriptors`,
      ).toThrow()
      expect(() => toBatchTemplateHint(candidate), `${pc.id}:toBatchTemplateHint`).toThrow()
    }

    // Normal scientific unit, ratio, and method zero-field positive controls must pass all 5 APIs
    const zeroFieldPositives = buildCodexPathPositiveControlCases()
    expect(zeroFieldPositives).toHaveLength(4)
    for (const pos of zeroFieldPositives) {
      const template = pos.buildZeroFieldTemplate()
      expect(isStarterTemplate(template), `${pos.id}:isStarterTemplate`).toBe(true)
      expect(auditStarterTemplateHygiene(template), `${pos.id}:auditStarterTemplateHygiene`).toEqual([])
      expect(scanSerializedStarterTemplate(template), `${pos.id}:scanSerializedStarterTemplate`).toEqual([])

      const validated = validateStarterTemplate(template)
      expect(validated.ok, `${pos.id}:validateStarterTemplate`).toBe(true)

      const cmd = buildCreateTemplateCommand(template, [])
      expect(isWriteTemplate(cmd), `${pos.id}:buildCreateTemplateCommand`).toBe(true)
      expect(cloneStarterTemplate(template), `${pos.id}:cloneStarterTemplate`).toEqual(template)
      expect(extractStarterFieldDescriptors(template), `${pos.id}:extractStarterFieldDescriptors`).toEqual([])
      expect(toBatchTemplateHint(template), `${pos.id}:toBatchTemplateHint`).toEqual({
        templateName: template.title,
        defaultRowKind: 'run',
        suggestedCommonHeaders: [],
      })
    }

    // Independent scanner alignment with validate.ts: zero false positives on ratio/CJK-storage
    // and full detection of android.resource:// and /data/(user|user_de|data|local|media)/ paths
    for (const cleanTitle of ['比值 A:/1.5', '数据/storage/缓存'] as const) {
      const cleanTpl: StarterTemplate = {
        key: 'synthetic_scanner_align_clean',
        title: cleanTitle,
        rowKind: 'run',
        modules: [],
      }
      expect(scanSerializedStarterTemplate(cleanTpl), `clean independent scan: ${cleanTitle}`).toEqual([])
      expect(auditStarterTemplateHygiene(cleanTpl), `clean hygiene audit: ${cleanTitle}`).toEqual([])
      expect(validateStarterTemplate(cleanTpl).ok, `clean validate: ${cleanTitle}`).toBe(true)
    }
    for (const extraAndroidVector of [
      'android.resource://com.example.synthetic/drawable/icon',
      '/data/user/0/com.example.synthetic/files/run.db',
      '/data/user_de/0/com.example.synthetic/files/run.db',
      '/data/data/com.example.synthetic/cache/tmp.bin',
      '/data/local/tmp/synthetic.sh',
      '/data/media/0/DCIM/synthetic.jpg',
    ] as const) {
      const flaggedTpl: StarterTemplate = {
        key: 'synthetic_scanner_align_flag',
        title: `合成路径 ${extraAndroidVector}`,
        rowKind: 'run',
        modules: [],
      }
      const hits = scanSerializedStarterTemplate(flaggedTpl)
      expect(
        hits.some((v) => v.rule === 'posixPrivatePath'),
        `independent scanner must catch ${extraAndroidVector}, got ${JSON.stringify(hits)}`,
      ).toBe(true)
    }

    // Full scientific positive controls also pass clone/descriptors/hint/create-command cleanly
    for (const sci of buildScientificPositiveControlCases()) {
      const template = sci.buildTemplate()
      const registered = registerStarterTemplateInB01(template)
      expect(scanSerializedStarterTemplate(template), `${sci.id}:independent scan`).toEqual([])
      expect(validateStarterTemplate(template).ok, `${sci.id}:validate`).toBe(true)
      expect(cloneStarterTemplate(template), `${sci.id}:clone`).toEqual(template)
      expect(extractStarterFieldDescriptors(template).length, `${sci.id}:descriptors`).toBeGreaterThan(0)
      expect(toBatchTemplateHint(template), `${sci.id}:batch-hint`).not.toBeNull()
      expect(isWriteTemplate(buildCreateTemplateCommand(template, registered.pins)), `${sci.id}:cmd`).toBe(
        true,
      )
    }
  })

  it('enforces display-consistency for probe@example.invalid in run template title and field.hint across all 6 APIs with single-read counter verification and clean controls', () => {
    const base = createGeneralExperimentStarterTemplate()
    const validPins = registerStarterTemplateInB01(base).pins
    const cases = buildCodexDisplayConsistencyCases(base)
    expect(cases).toHaveLength(4)

    for (const entry of cases) {
      if (entry.mode === 'clean') {
        // 1. validateStarterTemplate
        {
          const { candidate, getReadCount } = entry.buildCandidate()
          const result = validateStarterTemplate(candidate)
          expect(result.ok, `${entry.id}:validate`).toBe(true)
          expect(getReadCount(), `${entry.id}:validate single-read`).toBe(1)
        }
        // 2. toBatchTemplateHint
        {
          const { candidate, getReadCount } = entry.buildCandidate()
          const hint = toBatchTemplateHint(candidate)
          expect(hint, `${entry.id}:batch-hint`).not.toBeNull()
          expect(hint?.defaultRowKind, `${entry.id}:batch-hint rowKind`).toBe('run')
          expect(getReadCount(), `${entry.id}:batch-hint single-read`).toBe(1)
        }
        // 3. extractStarterFieldDescriptors
        {
          const { candidate, getReadCount } = entry.buildCandidate()
          const descriptors = extractStarterFieldDescriptors(candidate)
          expect(descriptors.length, `${entry.id}:descriptors`).toBe(validPins.length)
          expect(getReadCount(), `${entry.id}:descriptors single-read`).toBe(1)
        }
        // 4. cloneStarterTemplate
        {
          const { candidate, getReadCount } = entry.buildCandidate()
          const cloned = cloneStarterTemplate(candidate)
          expect(cloned, `${entry.id}:clone`).toEqual(base)
          expect(getReadCount(), `${entry.id}:clone single-read`).toBe(1)
        }
        // 5. buildCreateTemplateCommand
        {
          const { candidate, getReadCount } = entry.buildCandidate()
          const cmd = buildCreateTemplateCommand(candidate, validPins)
          expect(isWriteTemplate(cmd), `${entry.id}:create-cmd`).toBe(true)
          expect(getReadCount(), `${entry.id}:create-cmd single-read`).toBe(1)
        }
        // 6. buildG11FieldDraftBlueprints
        {
          const { candidate, getReadCount } = entry.buildCandidate()
          const blueprints = buildG11FieldDraftBlueprints(candidate, validPins)
          expect(blueprints.length, `${entry.id}:g11`).toBe(validPins.length)
          expect(getReadCount(), `${entry.id}:g11 single-read`).toBe(1)
        }
      } else {
        // Poisoned with `probe@example.invalid`: rejected consistently across ALL 6 APIs with single read
        // 1. validateStarterTemplate
        {
          const { candidate, getReadCount } = entry.buildCandidate()
          const result = validateStarterTemplate(candidate)
          expect(result.ok, `${entry.id}:validate`).toBe(false)
          if (!result.ok) {
            expect(result.issues.map((i) => i.code), `${entry.id}:validate code`).toContain('FORBIDDEN_EMAIL')
            assertNoInjectedPayload(result.issues, CODEX_DISPLAY_CONSISTENCY_EMAIL, `${entry.id}:validate-issues`)
          }
          expect(getReadCount(), `${entry.id}:validate single-read`).toBe(1)
        }
        // 2. toBatchTemplateHint
        {
          const { candidate, getReadCount } = entry.buildCandidate()
          expect(() => toBatchTemplateHint(candidate), `${entry.id}:batch-hint`).toThrow()
          expect(getReadCount(), `${entry.id}:batch-hint single-read`).toBe(1)
        }
        // 3. extractStarterFieldDescriptors
        {
          const { candidate, getReadCount } = entry.buildCandidate()
          expect(() => extractStarterFieldDescriptors(candidate), `${entry.id}:descriptors`).toThrow()
          expect(getReadCount(), `${entry.id}:descriptors single-read`).toBe(1)
        }
        // 4. cloneStarterTemplate
        {
          const { candidate, getReadCount } = entry.buildCandidate()
          expect(() => cloneStarterTemplate(candidate), `${entry.id}:clone`).toThrow()
          expect(getReadCount(), `${entry.id}:clone single-read`).toBe(1)
        }
        // 5. buildCreateTemplateCommand
        {
          const { candidate, getReadCount } = entry.buildCandidate()
          expect(() => buildCreateTemplateCommand(candidate, validPins), `${entry.id}:create-cmd`).toThrow()
          expect(getReadCount(), `${entry.id}:create-cmd single-read`).toBe(1)
        }
        // 6. buildG11FieldDraftBlueprints
        {
          const { candidate, getReadCount } = entry.buildCandidate()
          expect(() => buildG11FieldDraftBlueprints(candidate, validPins), `${entry.id}:g11`).toThrow()
          expect(getReadCount(), `${entry.id}:g11 single-read`).toBe(1)
        }
      }
    }
  })

  it('rejects all 9 space/CJK/trailing-punctuation Windows & sdcard path repros on blank run starter while preserving kJ/mol, A:/1.5, C:/a.u., 1:2 (v/v), and mg/mL', () => {
    const nineRepros: readonly string[] = [
      'C:/My Documents/results.xlsx',
      'C:/Research Data/synthetic result.csv',
      'D:/工作 资料/实验 1.csv',
      'D:/合成 数据/记录.xlsx',
      'D:/合成 数据/记录 1.xlsx',
      'C:/synthetic results.xlsx',
      'C:/synthetic.xlsx.',
      '路径/sdcard/合成样本.jpg',
      'C:/实验 1.xlsx',
      '路径/storage/合成样本.jpg',
      '路径/storage/相册/【合成】样本.jpg',
      '路径/storage/脚本.R',
      '路径/tmp/实验 1.csv',
      '路径/tmp/实验 1.c',
      'D:/工作/【实验】1.csv',
      'C:/【合成】记录.xlsx',
      'C:/U.S. Data/results.xlsx',
      'C:/run 1.c',
      'C:/main.c.',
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
      'Ｃ：／Ｍｙ Ｄｏｃｕｍｅｎｔｓ／ｒｅｓｕｌｔｓ．ｘｌｓｘ',
      '路径/sd\u2063card/合成样本.jpg',
    ]

    for (const badTitle of nineRepros) {
      const candidate: StarterTemplate = {
        ...createBlankStarterTemplate(),
        rowKind: 'run',
        title: badTitle,
      }
      const res = validateStarterTemplate(candidate)
      expect(res.ok, `validate must reject ${badTitle}`).toBe(false)
      if (!res.ok) {
        expect(res.issues.some((i) => i.code === 'FORBIDDEN_PRIVATE_PATH')).toBe(true)
      }
      expect(auditStarterTemplateHygiene(candidate).some((i) => i.code === 'FORBIDDEN_PRIVATE_PATH')).toBe(
        true,
      )
      expect(
        scanSerializedStarterTemplate(candidate).some(
          (v) => v.rule === 'windowsPath' || v.rule === 'uncPath' || v.rule === 'posixPrivatePath',
        ),
        `independent scanner must also catch ${badTitle}`,
      ).toBe(true)
      expect(() => buildCreateTemplateCommand(candidate, [])).toThrow('INVALID_WRITE_TEMPLATE')
      expect(() => toBatchTemplateHint(candidate)).toThrow('INVALID_STARTER_TEMPLATE')
      expect(() => cloneStarterTemplate(candidate)).toThrow('INVALID_STARTER_TEMPLATE')
      expect(() => extractStarterFieldDescriptors(candidate)).toThrow('INVALID_STARTER_TEMPLATE')
    }

    const positiveControls: readonly string[] = [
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
      '温度/tmp/湿度 (R.H.)',
      '温度/tmp/湿度 相对湿度R.H.',
      '温度/tmp/湿度 25 °C/min',
      '温度/tmp/湿度/压力',
      '均值/var/标准差 (kJ/mol)',
      '方案/opt/基准 见 Fig.S1',
      '植物/root/叶片 含量 (mg/g)',
    ]

    for (const safeTitle of positiveControls) {
      const candidate: StarterTemplate = {
        ...createBlankStarterTemplate(),
        rowKind: 'run',
        title: safeTitle,
      }
      expect(validateStarterTemplate(candidate).ok, `validate must accept ${safeTitle}`).toBe(true)
      expect(auditStarterTemplateHygiene(candidate)).toEqual([])
      expect(scanSerializedStarterTemplate(candidate), `independent scanner must accept ${safeTitle}`).toEqual(
        [],
      )
      expect(buildCreateTemplateCommand(candidate, []).action).toBe('create')
      const hint = toBatchTemplateHint(candidate)
      expect(hint?.templateName).toBe(safeTitle)
      expect(hint?.defaultRowKind).toBe('run')
    }
  })
})
