import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(THIS_DIR, '..', '..', '..')
const MANIFEST_PATH = path.join(REPO_ROOT, 'android', 'app', 'src', 'main', 'AndroidManifest.xml')
const CAMERA_MAIN_DIR = path.join(
  REPO_ROOT,
  'android',
  'app',
  'src',
  'main',
  'java',
  'org',
  'angenesis',
  'eln',
  'camera',
)
const CAMERA_TEST_DIR = path.join(
  REPO_ROOT,
  'android',
  'app',
  'src',
  'test',
  'java',
  'org',
  'angenesis',
  'eln',
  'camera',
)

const ALLOWED_ANDROID_ADAPTER_FILES = new Set([
  'CameraRotationMapper.java',
  'CameraPermissionBridge.java',
  'CameraXCaptureBackend.java',
  'CameraSessionCoordinator.java',
])

const EXPECTED_TEST_FILES = [
  'CameraSessionControllerTest.java',
  'CameraSinkOutputStreamTest.java',
  'CameraXAdapterTest.java',
]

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

describe('N06 Android camera permission, privacy, minSdk-24, and JUnit policy guardrails', () => {
  it('declares only CAMERA permission with optional camera hardware and zero broad storage permissions', () => {
    const manifest = readFileSync(MANIFEST_PATH, 'utf8')
    expect(manifest).toContain('android.permission.CAMERA')

    const forbiddenPermissions = [
      'READ_EXTERNAL_STORAGE',
      'WRITE_EXTERNAL_STORAGE',
      'MANAGE_EXTERNAL_STORAGE',
      'READ_MEDIA_IMAGES',
      'READ_MEDIA_VIDEO',
      'READ_MEDIA_AUDIO',
      'READ_MEDIA_VISUAL_USER_SELECTED',
      'ACCESS_MEDIA_LOCATION',
      'RECORD_AUDIO',
    ]
    for (const perm of forbiddenPermissions) {
      expect(manifest, `Unexpected permission ${perm}`).not.toContain(perm)
    }

    const cameraFeatureMatches = Array.from(
      manifest.matchAll(/<uses-feature\b[^>]*android\.hardware\.camera[^>]*>/g),
    ).map((m) => m[0])
    expect(cameraFeatureMatches.length).toBeGreaterThanOrEqual(1)
    for (const tag of cameraFeatureMatches) {
      expect(tag, `Camera hardware feature must stay optional: ${tag}`).toContain(
        'android:required="false"',
      )
    }
  })

  it('streams captured bytes strictly to IntakeSink without MediaStore, DCIM, temp files, or external storage APIs', () => {
    const mainFiles = readJavaFiles(CAMERA_MAIN_DIR)
    expect(mainFiles.length).toBeGreaterThanOrEqual(19)

    const forbiddenApis = [
      'MediaStore',
      'DCIM',
      'getExternalStorageDirectory',
      'getExternalStoragePublicDirectory',
      'getExternalFilesDir',
      'getCacheDir',
      'getExternalCacheDir',
      'createTempFile',
      'FileOutputStream',
      'java.io.File',
      'OutputFileOptions.Builder(ContentResolver',
      'setRequireOriginal',
      'takePersistableUriPermission',
    ]

    for (const file of mainFiles) {
      const code = stripJavaComments(file.source)
      for (const api of forbiddenApis) {
        expect(code, `${file.name} must not reference ${api}`).not.toContain(api)
      }
    }

    const allMainCode = mainFiles.map((f) => stripJavaComments(f.source)).join('\n')
    expect(allMainCode).toContain('import org.angenesis.eln.intake.IntakeSink;')
    expect(allMainCode).toContain('ProcessCameraProvider')
    expect(allMainCode).toContain('ImageCapture.OutputFileOptions.Builder')
    expect(allMainCode).toContain('CameraSelector.DEFAULT_BACK_CAMERA')
  })

  it('uses zero Java 9+ runtime stdlib APIs incompatible with minSdkVersion 24', () => {
    const mainFiles = readJavaFiles(CAMERA_MAIN_DIR)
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
      { label: 'java.nio.file.', regex: /\bjava\.nio\.file\./ },
      { label: 'java.time.', regex: /\bjava\.time\./ },
    ]

    for (const file of mainFiles) {
      const code = stripJavaComments(file.source)
      for (const check of forbiddenMinSdk24Patterns) {
        expect(code, `${file.name} violates minSdk 24 rule: ${check.label}`).not.toMatch(
          check.regex,
        )
      }
    }
  })

  it('isolates android.* and androidx.* imports strictly to the 4 thin Android adapters', () => {
    const mainFiles = readJavaFiles(CAMERA_MAIN_DIR)
    for (const file of mainFiles) {
      const hasAndroidImport = /^\s*import\s+android(?:x)?\./m.test(file.source)
      if (!ALLOWED_ANDROID_ADAPTER_FILES.has(file.name)) {
        expect(
          hasAndroidImport,
          `${file.name} must remain pure JVM without android.*/androidx.* imports`,
        ).toBe(false)
      }
    }

    for (const adapterName of ALLOWED_ANDROID_ADAPTER_FILES) {
      expect(
        mainFiles.some((f) => f.name === adapterName),
        `Missing expected Android adapter ${adapterName}`,
      ).toBe(true)
    }
  })

  it('redacts filenames, receipt IDs, and SHA-256 digests in toString() across camera value types', () => {
    const mainFiles = new Map(
      readJavaFiles(CAMERA_MAIN_DIR).map((f) => [f.name, stripJavaComments(f.source)]),
    )

    const slotCode = mainFiles.get('CameraSlotState.java') ?? ''
    const slotToString = slotCode.match(/public\s+String\s+toString\s*\(\s*\)\s*\{[\s\S]*?\}/)?.[0] ?? ''
    expect(slotToString).not.toBe('')
    expect(slotToString).not.toMatch(/\+\s*(?:displayName|receipt)\b/)

    const shotCode = mainFiles.get('CameraShotResult.java') ?? ''
    const shotToString = shotCode.match(/public\s+String\s+toString\s*\(\s*\)\s*\{[\s\S]*?\}/)?.[0] ?? ''
    expect(shotToString).not.toBe('')
    expect(shotToString).not.toMatch(/\+\s*(?:receipt|errorMessage)\b/)

    const summaryCode = mainFiles.get('CameraSessionSummary.java') ?? ''
    const summaryToString =
      summaryCode.match(/public\s+String\s+toString\s*\(\s*\)\s*\{[\s\S]*?\}/)?.[0] ?? ''
    expect(summaryToString).not.toBe('')
    expect(summaryToString).not.toMatch(/\+\s*(?:slots|committedReceipts)\b(?!\.size\s*\(\s*\))/)

    const configCode = mainFiles.get('CameraCaptureConfig.java') ?? ''
    const configToString =
      configCode.match(/public\s+String\s+toString\s*\(\s*\)\s*\{[\s\S]*?\}/)?.[0] ?? ''
    expect(configToString).not.toBe('')
    expect(configToString).not.toMatch(/\+\s*filenamePrefix\b/)
  })

  it('enforces Assert-AndroidTestReports JUnit 4 hygiene on all camera test files', () => {
    const testFiles = readJavaFiles(CAMERA_TEST_DIR)
    expect(testFiles.map((f) => f.name)).toEqual(EXPECTED_TEST_FILES)

    for (const file of testFiles) {
      const expectedClassName = file.name.replace(/\.java$/, '')
      const code = stripJavaComments(file.source)
      expect(code, `${file.name} must declare public class ${expectedClassName}`).toMatch(
        new RegExp(`\\bpublic\\s+class\\s+${expectedClassName}\\b`),
      )
      expect(code, `${file.name} must not skip tests with @Ignore`).not.toMatch(/@(?:org\.junit\.)?Ignore\b/)
      expect(code, `${file.name} must not skip tests with Assume.*`).not.toMatch(/\bAssume\./)
      expect(code, `${file.name} must not use Enclosed runner`).not.toContain('Enclosed.class')
      expect(code, `${file.name} must not use JUnit 5 @Nested`).not.toContain('@Nested')
      expect(code, `${file.name} must contain at least one @Test method`).toMatch(
        /^\s*@(?:org\.junit\.)?Test\b/m,
      )
      // Raw source (including comments) must not put @Test at line start inside comments.
      const commentMatches = Array.from(file.source.matchAll(/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g))
      for (const comment of commentMatches) {
        expect(comment[0], `${file.name} comment must not start a line with @Test`).not.toMatch(
          /^\s*@(?:org\.junit\.)?Test\b/m,
        )
      }
    }
  })
})
