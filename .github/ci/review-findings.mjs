// Gitleaks redacts matched values. Compare exact source lines without logging their contents.
// Count matching occurrences so adding a second copy of a fixture still requires review.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

const read = path => JSON.parse(readFileSync(path, 'utf8'))
const known = read(new URL('./synthetic-findings.json', import.meta.url))
const results = read(process.argv[2])
if (!Array.isArray(results)) throw Error('Invalid scanner output')
const files = new Map()
let failures = 0
for (const finding of results) {
  const { RuleID, File, StartLine, EndLine, StartColumn, EndColumn } = finding
  const path = File.replaceAll('\\', '/').replace(/^\.\//, '')
  if (!/^(tests|web)\/[\w./-]+$/.test(path) || path.split('/').includes('..') ||
      !Number.isInteger(StartLine) || StartLine < 1 || StartLine !== EndLine) {
    console.error('Review required:', RuleID, JSON.stringify(path), StartLine)
    failures++
    continue
  }
  if (!files.has(path)) files.set(path, readFileSync(path, 'utf8').split(/\r?\n/))
  const line = files.get(path)[StartLine - 1]
  if (!line) throw Error('Invalid scanner coordinates')
  const hash = createHash('sha256').update(JSON.stringify([RuleID, path, StartColumn, EndColumn, line])).digest('hex')
  if (known[hash] > 0) known[hash]--
  else {
    console.error('Review required:', RuleID, path, StartLine)
    failures++
  }
}
console.log('Reviewed fixture matches:', results.length - failures, 'Unreviewed:', failures)
if (failures) process.exitCode = 1
