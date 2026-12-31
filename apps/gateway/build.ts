import { builtinModules } from 'node:module'
import { build } from 'esbuild'

/** Bundle a worker for workerd. pg is CommonJS, and asks for Node's modules through require. */
export const bundle = (entry: string, outfile: string, define: Record<string, string> = {}) => build({
  entryPoints: [entry], outfile, define, bundle: true, format: 'esm', target: 'es2024', logLevel: 'error',
  conditions: ['workerd'], external: ['cloudflare:*', 'node:*', ...builtinModules],
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire('/')" },
})

if (import.meta.main) await bundle('apps/gateway/worker.ts', 'apps/gateway/dist/worker.js')
