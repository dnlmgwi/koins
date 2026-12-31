import { globSync, readFileSync } from 'node:fs'
import { dirname, resolve, sep } from 'node:path'
import { parse } from '@babel/parser'
import { traverseFast } from '@babel/types'
import * as fc from 'fast-check'
import { expect, test } from 'vitest'

// Each edge names a public entry point, including runtime schema dependencies.
const graph = [
  { dir: 'contracts', imports: ['zod'] },
  { dir: 'core', imports: ['@momo/contracts/ports', '@momo/contracts', '@momo/contracts/primitives', 'zod'] },
  { dir: 'sdk', imports: ['@momo/contracts', '@momo/contracts/primitives'] },
  { dir: 'adapters/pawapay', imports: ['@momo/core', '@momo/core/fees', '@momo/contracts/primitives', 'zod'] },
]

function edges(source: string, file: string, root: string) {
  const ast = parse(source, {
    sourceType: 'module',
    plugins: [['typescript', { dts: file.endsWith('.d.ts') }]],
  })
  const external = new Set<string>()
  traverseFast(ast, node => {
    if (node.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'require') {
      throw Error(`Use ESM imports in ${file}`)
    }
    if (node.type === 'TSExternalModuleReference') throw Error(`Use ESM imports in ${file}`)
    if (node.type !== 'ImportDeclaration' && node.type !== 'ExportNamedDeclaration' &&
        node.type !== 'ExportAllDeclaration' && node.type !== 'ImportExpression' &&
        node.type !== 'TSImportType') return
    const target = node.source
    if (!target) return
    if (target.type !== 'StringLiteral') throw Error(`Nonliteral import in ${file}`)
    if (target.value.endsWith('.js')) throw Error(`Remove .js suffix in ${file}: ${target.value}`)
    if (!target.value.startsWith('.')) {
      external.add(target.value)
    } else if (!resolve(dirname(file), target.value).startsWith(root + sep)) {
      throw Error(`Relative import escapes package in ${file}: ${target.value}`)
    }
  })
  return external
}

test('each package has an explicit boundary', () => {
  const manifests = globSync(['*/package.json', 'adapters/*/package.json'], { cwd: 'packages' })
  expect(new Set(manifests.map(path => dirname(path)))).toEqual(new Set(graph.map(({ dir }) => dir)))
})

test('examples and checks use extensionless imports', () => {
  for (const file of globSync('{apps,examples,checks}/**/*.{ts,mts,js,mjs}', { exclude: ['**/node_modules/**'] })) {
    edges(readFileSync(file, 'utf8'), file, resolve('.'))
  }
  for (const source of ["export * from './bad.js'", "import type { Bad } from './bad.js'"]) {
    expect(() => edges(source, 'example.ts', resolve('.'))).toThrow('Remove .js suffix')
  }
})

test.each(graph)('$dir imports only its declared workspace entry points', ({ dir, imports }) => {
  const root = resolve('packages', dir)
  const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))
  expect(manifest.private).toBe(true)
  expect(manifest.name).toBe(`@momo/${dir.split('/').at(-1)}`)
  const deps = imports.map(name => name === 'zod' ? ['zod', expect.stringMatching(/^\^4\./)] : [name.split('/').slice(0, 2).join('/'), 'workspace:*'])
  expect({ ...manifest.optionalDependencies, ...manifest.peerDependencies, ...manifest.dependencies })
    .toEqual(Object.fromEntries(deps))
  const actual = new Set<string>()
  for (const path of globSync('**/*.{ts,tsx,mts,cts,js,mjs,cjs}', { cwd: root, exclude: ['**/node_modules/**', '**/dist/**'] })) {
    const file = resolve(root, path)
    for (const target of edges(readFileSync(file, 'utf8'), file, root)) {
      if (target === manifest.name || target.startsWith(`${manifest.name}/`)) {
        const subpath = `.${target.slice(manifest.name.length)}`
        expect(Object.hasOwn(manifest.exports, subpath)).toBe(true)
        continue
      }
      actual.add(target)
    }
  }
  expect(actual).toEqual(new Set(imports))
})

test('only the engine touches the runtime, and it names no provider', () => {
  const root = resolve('apps/engine')
  const actual = globSync('*.ts', { cwd: root }).filter(path => path !== 'drizzle.config.ts').flatMap(path => [...edges(readFileSync(resolve(root, path), 'utf8'), resolve(root, path), root)])
  expect(new Set(actual)).toEqual(new Set(['cloudflare:workers', '@momo/engine/approvals', 'zod', '@momo/contracts', '@momo/contracts/ports', '@momo/contracts/primitives',
    '@momo/core/coordinator', '@momo/core/identity', '@momo/core/ledger', '@momo/engine/storage', '@momo/engine/schema',
    'drizzle-orm', 'drizzle-orm/pg-core', 'drizzle-orm/node-postgres', 'pg']))
})

test('nested modules cannot bypass public exports via relative paths', () => {
  const root = resolve('packages/core')
  fc.assert(fc.property(fc.integer({ min: 0, max: 16 }), depth => {
    const file = resolve(root, 'src/'.repeat(depth), 'file.ts')
    const prefix = '../'.repeat(depth)
    expect(edges(`import './${prefix}local'`, file, root).size).toBe(0)
    const outside = `${prefix}../contracts/index`
    expect(() => edges(`export type * from '${outside}'`, file, root)).toThrow('escapes package')
    expect(() => edges(`import('${outside}')`, file, root)).toThrow('escapes package')
  }), { seed: 101, numRuns: 40 })
})
