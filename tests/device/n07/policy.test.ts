import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(THIS_DIR, '..', '..', '..')
const MANIFEST_PATH = path.join(REPO_ROOT, 'android', 'app', 'src', 'main', 'AndroidManifest.xml')
const PICKER_MAIN_DIR = path.join(
  REPO_ROOT,
  'android',
  'app',
  'src',
  'main',
  'java',
  'org',
  'angenesis',
  'eln',
  'picker',
)
const PICKER_TEST_DIR = path.join(
  REPO_ROOT,
  'android',
  'app',
  'src',
  'test',
  'java',
  'org',
  'angenesis',
  'eln',
  'picker',
)

const ALLOWED_ANDROID_ADAPTER_FILES = new Set([
  'PickerCapabilities.java',
  'PickerResult.java',
  'PickerIntents.java',
  'ContentResolverUriSourceResolver.java',
])

function readJavaFiles(dir: string): Array<{ name: string, source: string }> {
  return readdirSync(dir)
    .filter((name) => name.endsWith('.java'))
    .sort()
    .map((name) => ({
      name,
      source: readFileSync(path.join(dir, name), 'utf8'),
    }))
}

function stripJavaComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\r\n]*/g, '')
}

describe('N07 Android picker permission, privacy, and minSdk-24 static policy guardrails', () => {
  it('declares zero broad storage or media permissions in AndroidManifest.xml', () => {
    const manifest = readFileSync(MANIFEST_PATH, 'utf8')
    const forbiddenPermissions = [
      'READ_EXTERNAL_STORAGE',
      'WRITE_EXTERNAL_STORAGE',
      'MANAGE_EXTERNAL_STORAGE',
      'READ_MEDIA_IMAGES',
      'READ_MEDIA_VIDEO',
      'READ_MEDIA_AUDIO',
      'READ_MEDIA_VISUAL_USER_SELECTED',
      'ACCESS_MEDIA_LOCATION',
    ]
    for (const perm of forbiddenPermissions) {
      expect(manifest, `Unexpected broad permission ${perm}`).not.toContain(perm)
    }
  })

  it('never uses persistable URI grants, write grants, or broad external-storage APIs in picker sources', () => {
    const mainFiles = readJavaFiles(PICKER_MAIN_DIR)
    expect(mainFiles.length).toBeGreaterThanOrEqual(18)

    const forbiddenApis = [
      'takePersistableUriPermission',
      'FLAG_GRANT_PERSISTABLE_URI_PERMISSION',
      'FLAG_GRANT_WRITE_URI_PERMISSION',
      'setRequireOriginal',
      'getExternalStorageDirectory',
      'getExternalStoragePublicDirectory',
    ]

    for (const file of mainFiles) {
      const code = stripJavaComments(file.source)
      for (const api of forbiddenApis) {
        expect(code, `${file.name} must not call ${api}`).not.toContain(api)
      }
    }
  })

  it('uses zero Java 9+ runtime stdlib APIs incompatible with minSdkVersion 24 without coreLibraryDesugaring', () => {
    const mainFiles = readJavaFiles(PICKER_MAIN_DIR)
    const forbiddenMinSdk24Patterns: Array<{ label: string, regex: RegExp }> = [
      { label: 'List.of(', regex: /\bList\.of\s*\(/ },
      { label: 'Set.of(', regex: /\bSet\.of\s*\(/ },
      { label: 'Map.of(', regex: /\bMap\.of\s*\(/ },
      { label: 'List.copyOf(', regex: /\bList\.copyOf\s*\(/ },
      { label: '.isBlank(', regex: /\.isBlank\s*\(/ },
      { label: '.strip(', regex: /\.strip\s*\(/ },
      { label: '.transferTo(', regex: /\.transferTo\s*\(/ },
      { label: '.readAllBytes(', regex: /\.readAllBytes\s*\(/ },
      { label: 'Objects.requireNonNullElse(', regex: /\bObjects\.requireNonNullElse\s*\(/ },
      { label: 'PickVisualMediaRequest.Builder.setMaxItems', regex: /\.setMaxItems\s*\(/ },
    ]

    for (const file of mainFiles) {
      const code = stripJavaComments(file.source)
      for (const check of forbiddenMinSdk24Patterns) {
        expect(code, `${file.name} violates minSdk 24 rule: ${check.label}`).not.toMatch(check.regex)
      }
    }
  })

  it('isolates android.* imports strictly to the 4 thin adapters and wires IntakeSink, Photo Picker, and SAF', () => {
    const mainFiles = readJavaFiles(PICKER_MAIN_DIR)
    const allMainCode = mainFiles.map((f) => stripJavaComments(f.source)).join('\n')

    for (const file of mainFiles) {
      const hasAndroidImport = /^\s*import\s+android(?:x)?\./m.test(file.source)
      if (!ALLOWED_ANDROID_ADAPTER_FILES.has(file.name)) {
        expect(hasAndroidImport, `${file.name} must remain pure JVM without android.* imports`).toBe(false)
      }
    }

    expect(allMainCode).toContain('import org.angenesis.eln.intake.IntakeSink;')
    expect(allMainCode).toContain('PickMultipleVisualMedia')
    expect(allMainCode).toContain('OpenMultipleDocuments')
    expect(allMainCode).toContain('CATEGORY_OPENABLE')
    expect(allMainCode).toContain('FLAG_GRANT_READ_URI_PERMISSION')

    const testFiles = readJavaFiles(PICKER_TEST_DIR)
    expect(testFiles.map((f) => f.name)).toEqual([
      'PickerIntentsTest.java',
      'PickerStreamImporterTest.java',
    ])
    for (const file of testFiles) {
      expect(/^\s*import\s+android(?:x)?\./m.test(file.source), `${file.name} must not import android.*`).toBe(false)
    }
  })

  it('redacts raw URIs/metadata in toString() and separates SocketTimeoutException from cancellation', () => {
    const mainFiles = new Map(readJavaFiles(PICKER_MAIN_DIR).map((f) => [f.name, stripJavaComments(f.source)]))

    const pickerResultCode = mainFiles.get('PickerResult.java') ?? ''
    const pickerResultToString = pickerResultCode.match(/public\s+String\s+toString\s*\(\s*\)\s*\{[\s\S]*?\}/)?.[0] ?? ''
    expect(pickerResultToString, 'PickerResult must override toString()').not.toBe('')
    expect(pickerResultToString).toContain('itemCount=')
    expect(pickerResultToString).toContain('invalidItemCount=')
    expect(pickerResultToString).not.toMatch(/uris\s*(?:=|\+|\.toString\s*\()/)

    const metadataCode = mainFiles.get('UriSourceMetadata.java') ?? ''
    const metadataToString = metadataCode.match(/public\s+String\s+toString\s*\(\s*\)\s*\{[\s\S]*?\}/)?.[0] ?? ''
    expect(metadataToString, 'UriSourceMetadata must override toString()').not.toBe('')
    expect(metadataToString).toContain('hasDisplayName=')
    expect(metadataToString).not.toMatch(/\+\s*(?:displayName|mediaType)\b/)

    const resolverCode = mainFiles.get('ContentResolverUriSourceResolver.java') ?? ''
    expect(resolverCode).toContain('PickerOperationCanceledIOException')
    expect(resolverCode).not.toContain('InterruptedIOException')

    const importerCode = mainFiles.get('PickerStreamImporter.java') ?? ''
    expect(importerCode).toContain('SocketTimeoutException')
    expect(importerCode).toContain('PickerOperationCanceledIOException')
    expect(importerCode).toContain('MAX_CONSECUTIVE_ZERO_READS')
  })
})
