// Run from repository root. Structural reachability is an upper bound, never proof of a mount.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { posix } from 'node:path'
import ts from 'typescript'

const roots = { apk: 'web/src/main.tsx', web: 'web/src/platform/web-main.tsx', api: 'infra/local/secure.ts' }
const includeTypes = process.argv.includes('--types')
const files = execFileSync('git', ['ls-files', '-z', '-co', '--exclude-standard', '--',
  'web/src', 'server/src', 'modules', 'contracts', 'infra/local'], { encoding: 'utf8' })
  .split('\0').filter(f => /\.tsx?$/.test(f) && !/\.(?:test|spec|d)\.tsx?$|\/(?:tests?|__tests__)\//.test(f))
const graph = new Map()
const byRoot = {}
for (const file of files) {
  const source = readFileSync(file, 'utf8')
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest)
  const imports = new Set()
  function visit(node) {
    let spec
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const clause = ts.isImportDeclaration(node) ? node.importClause : node
      const names = ts.isImportDeclaration(node) ? clause?.namedBindings : node.exportClause
      if (!includeTypes && (clause?.isTypeOnly || (!clause?.name && names?.elements?.length &&
          names.elements.every(element => element.isTypeOnly)))) return
      spec = node.moduleSpecifier
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      spec = node.arguments[0]
    } else if (includeTypes && ts.isImportTypeNode(node)) spec = node.argument.literal
    if (spec && ts.isStringLiteralLike(spec) && spec.text.startsWith('.')) {
      const path = posix.join(posix.dirname(file), spec.text)
      const target = [path, path + '.ts', path + '.tsx', path + '/index.ts', path + '/index.tsx']
        .find(candidate => files.includes(candidate))
      if (target) imports.add(target)
      else if (/\.tsx?$/.test(path)) throw new Error(file + ' → ' + path)
    }
    ts.forEachChild(node, visit)
  }
  visit(ast)
  graph.set(file, { imports, lines: source.split('\n').length - Number(source.endsWith('\n')) })
}
for (const [entry, root] of Object.entries(roots)) {
  const seen = new Set([root])
  for (const file of seen) for (const dep of graph.get(file).imports) seen.add(dep)
  byRoot[entry] = seen
}
const rows = files.map(file => ({ file, lines: graph.get(file).lines,
  entries: Object.keys(roots).filter(key => byRoot[key].has(file)) }))
const missing = rows.filter(r => !r.entries.length)
const counts = list => ({ files: list.length, lines: list.reduce((n, row) => n + row.lines, 0) })
const summary = { roots, includeTypes, total: counts(rows), unreachable: counts(missing),
  withoutHarness: counts(missing.filter(r => !/\/harness\.tsx?$/.test(r.file))) }
if (process.argv.includes('--json')) console.log(JSON.stringify({ summary, rows }, null, 2))
else {
  console.log(summary)
  for (const r of process.argv.includes('--all') ? rows : missing) {
    console.log(r.entries.join(',') || '-', r.lines, r.file)
  }
}
