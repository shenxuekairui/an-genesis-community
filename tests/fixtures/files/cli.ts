import { realpathSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { OVERSIZED_PRESETS } from './catalog.ts'
import { generateFileCorpus, verifyCorpusOnDisk } from './generator.ts'
import { DEFAULT_CORPUS_SEED, type OversizedPreset } from './types.ts'

const VALID_PRESETS = new Set<string>(OVERSIZED_PRESETS.map((p) => p.preset))

const USAGE_TEXT = [
  'AN Genesis A14 · Reproducible File Fixture Generator',
  'Usage:',
  '  node tests/fixtures/files/cli.ts generate --out <dir> [--seed <seed>] [--oversized <p1,p2>] [--allow-non-empty] [--json]',
  '  node tests/fixtures/files/cli.ts verify --dir <dir> [--json]',
  '  node tests/fixtures/files/cli.ts list-presets [--json]',
].join('\n')

function preScanJsonFlag(argv: readonly string[]): boolean {
  for (const token of argv) {
    if (token === '--') break
    if (token === '--json') return true
  }
  return false
}

export async function runCli(argv: readonly string[]): Promise<number> {
  const jsonOutput = preScanJsonFlag(argv)
  const writeResult = (payload: unknown, humanText: string, exitCode: number): number => {
    if (jsonOutput) {
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
    } else if (exitCode === 0) {
      process.stdout.write(`${humanText}\n`)
    } else {
      process.stderr.write(`${humanText}\n`)
    }
    return exitCode
  }

  const [command, ...rest] = argv
  if (!command) {
    return writeResult({ ok: false, error: 'Missing command' }, USAGE_TEXT, 2)
  }
  if (command === '--help' || command === '-h') {
    return writeResult({ ok: true, usage: USAGE_TEXT }, USAGE_TEXT, 0)
  }
  if (command !== 'generate' && command !== 'verify' && command !== 'list-presets') {
    return writeResult({ ok: false, error: `Unknown command: ${command}` }, `错误：未知命令 ${command}`, 2)
  }

  let outDir: string | undefined
  let verifyDir: string | undefined
  let seed: string | undefined
  let allowNonEmpty = false
  let oversizedRaw: string | undefined
  let seenJson = false
  let seenAllowNonEmpty = false

  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i]
    if (token === '--') {
      if (i + 1 < rest.length) {
        return writeResult(
          { ok: false, error: `Unexpected positional arguments after "--": ${rest.slice(i + 1).join(' ')}` },
          `错误："--" 后不接受多余位置参数`,
          2,
        )
      }
      break
    }
    if (token === '--json') {
      if (seenJson) {
        return writeResult({ ok: false, error: 'Duplicate flag: --json' }, '错误：重复参数 --json', 2)
      }
      seenJson = true
      continue
    }
    if (token === '--help' || token === '-h') {
      return writeResult({ ok: true, usage: USAGE_TEXT }, USAGE_TEXT, 0)
    }

    if (command === 'generate') {
      if (token === '--out') {
        const value = rest[i + 1]
        if (outDir !== undefined) {
          return writeResult({ ok: false, error: 'Duplicate flag: --out' }, '错误：重复参数 --out', 2)
        }
        if (!value || value.startsWith('--')) {
          return writeResult({ ok: false, error: 'Missing value for --out' }, '错误：--out 缺少目录值', 2)
        }
        outDir = value
        i += 1
      } else if (token === '--seed') {
        const value = rest[i + 1]
        if (seed !== undefined) {
          return writeResult({ ok: false, error: 'Duplicate flag: --seed' }, '错误：重复参数 --seed', 2)
        }
        if (!value || value.startsWith('--')) {
          return writeResult({ ok: false, error: 'Missing value for --seed' }, '错误：--seed 缺少种子值', 2)
        }
        seed = value
        i += 1
      } else if (token === '--oversized') {
        const value = rest[i + 1]
        if (oversizedRaw !== undefined) {
          return writeResult({ ok: false, error: 'Duplicate flag: --oversized' }, '错误：重复参数 --oversized', 2)
        }
        if (!value || value.startsWith('--')) {
          return writeResult({ ok: false, error: 'Missing value for --oversized' }, '错误：--oversized 缺少预设名', 2)
        }
        oversizedRaw = value
        i += 1
      } else if (token === '--allow-non-empty') {
        if (seenAllowNonEmpty) {
          return writeResult(
            { ok: false, error: 'Duplicate flag: --allow-non-empty' },
            '错误：重复参数 --allow-non-empty',
            2,
          )
        }
        seenAllowNonEmpty = true
        allowNonEmpty = true
      } else {
        return writeResult(
          { ok: false, error: `Disallowed or unknown argument for generate: ${token}` },
          `错误：generate 不支持参数 ${token}`,
          2,
        )
      }
    } else if (command === 'verify') {
      if (token === '--dir') {
        const value = rest[i + 1]
        if (verifyDir !== undefined) {
          return writeResult({ ok: false, error: 'Duplicate flag: --dir' }, '错误：重复参数 --dir', 2)
        }
        if (!value || value.startsWith('--')) {
          return writeResult({ ok: false, error: 'Missing value for --dir' }, '错误：--dir 缺少目录值', 2)
        }
        verifyDir = value
        i += 1
      } else {
        return writeResult(
          { ok: false, error: `Disallowed or unknown argument for verify: ${token}` },
          `错误：verify 不支持参数 ${token}`,
          2,
        )
      }
    } else {
      return writeResult(
        { ok: false, error: `Disallowed or unknown argument for list-presets: ${token}` },
        `错误：list-presets 不支持参数 ${token}`,
        2,
      )
    }
  }

  if (command === 'list-presets') {
    return writeResult(
      { ok: true, presets: OVERSIZED_PRESETS },
      OVERSIZED_PRESETS.map((p) => `${p.preset}\t${p.bytes} B\t${p.name}`).join('\n'),
      0,
    )
  }

  if (command === 'generate') {
    if (!outDir) {
      return writeResult({ ok: false, error: 'Missing --out <dir>' }, '错误：generate 需要 --out <dir>', 2)
    }
    const includeOversized: OversizedPreset[] = []
    if (oversizedRaw !== undefined) {
      const seenPresets = new Set<string>()
      const parts = oversizedRaw.split(',')
      for (const rawPart of parts) {
        const trimmed = rawPart.trim()
        if (trimmed.length === 0) {
          return writeResult(
            { ok: false, error: `Empty preset segment in --oversized: "${oversizedRaw}"` },
            `错误：--oversized 存在空预设项 "${oversizedRaw}"`,
            2,
          )
        }
        if (!VALID_PRESETS.has(trimmed)) {
          return writeResult(
            { ok: false, error: `Unknown oversized preset: ${trimmed}` },
            `错误：未知超大样本预设 ${trimmed}`,
            2,
          )
        }
        if (seenPresets.has(trimmed)) {
          return writeResult(
            { ok: false, error: `Duplicate oversized preset: ${trimmed}` },
            `错误：--oversized 包含重复预设 ${trimmed}`,
            2,
          )
        }
        seenPresets.add(trimmed)
        includeOversized.push(trimmed as OversizedPreset)
      }
    }

    try {
      const res = await generateFileCorpus({
        outDir,
        seed: seed ?? DEFAULT_CORPUS_SEED,
        includeOversized,
        allowNonEmpty,
      })
      return writeResult(
        {
          ok: true,
          outDir: res.outDir,
          manifestPath: res.manifestPath,
          seed: res.manifest.seed,
          totalFiles: res.manifest.totalFiles,
          totalBytes: res.manifest.totalBytes,
          containsOversized: res.manifest.containsOversized,
          corpusDigest: res.manifest.corpusDigest,
        },
        `已生成 A14 文件测试集：${res.manifest.totalFiles} 个文件，总计 ${res.manifest.totalBytes} B，清单摘要 ${res.manifest.corpusDigest}`,
        0,
      )
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return writeResult({ ok: false, error: msg }, `生成失败：${msg}`, 1)
    }
  }

  // command === 'verify'
  if (!verifyDir) {
    return writeResult({ ok: false, error: 'Missing --dir <dir>' }, '错误：verify 需要 --dir <dir>', 2)
  }
  try {
    const res = await verifyCorpusOnDisk(verifyDir)
    const exitCode = res.ok ? 0 : 1
    return writeResult(
      res,
      res.ok
        ? `校验通过：已核对 ${res.checkedFiles} 个文件与 ${res.checkedExternalCases} 项外链用例，0 处差异。`
        : `校验失败：发现 ${res.issues.length} 处问题：\n${res.issues.map((i) => `- [${i.code}] ${i.path ?? ''}: ${i.detail}`).join('\n')}`,
      exitCode,
    )
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return writeResult({ ok: false, error: msg }, `校验异常：${msg}`, 1)
  }
}

function isMainEntry(): boolean {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    const selfPath = realpathSync.native(fileURLToPath(import.meta.url))
    const argPath = realpathSync.native(path.resolve(entry))
    if (process.platform === 'win32') {
      return selfPath.toLowerCase() === argPath.toLowerCase()
    }
    return selfPath === argPath
  } catch {
    return false
  }
}

if (isMainEntry()) {
  runCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code
    },
    (err) => {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`)
      process.exitCode = 1
    },
  )
}
