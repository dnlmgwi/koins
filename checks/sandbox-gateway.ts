import { execFileSync, spawn } from 'node:child_process'
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startPostgres } from './workerd/postgres'

// Runs the deployed gateway against pawaPay's real sandbox, on 127.0.0.1:8080, with a throwaway database.
// PUBLIC_URL is the tunnel's address. It sends no payment by itself. The test API key is written to KEY_FILE.
//   pnpm sandbox:gateway
const { PUBLIC_URL = '', KEY_FILE = '', PAWAPAY_TOKEN = '' } = process.env
if (!PUBLIC_URL.startsWith('https://') || !KEY_FILE || !PAWAPAY_TOKEN) throw Error('Set PUBLIC_URL, KEY_FILE and PAWAPAY_TOKEN.')

const PAWAPAY_ENVIRONMENT = 'sandbox'
const server = await startPostgres(true)
const dir = mkdtempSync(join(tmpdir(), 'momo-sandbox-'))
const admin = (...args: string[]) => execFileSync(process.execPath, ['apps/gateway/admin.ts', ...args], {
  env: { PATH: process.env.PATH, OWNER_DATABASE_URL: server.url('postgres'), ENGINE_PASSWORD: 'local-throwaway-only', PAWAPAY_ENVIRONMENT }, encoding: 'utf8',
}).trim()
admin('setup')
writeFileSync(KEY_FILE, admin('keys', 'create', '--app', 'tili', '--name', 'sandbox', '--days', '1', '--allow', 'read,collection,payout,wallet.manage,beneficiary.manage'), { mode: 0o600 })

execFileSync(process.execPath, ['apps/gateway/build.ts'])
copyFileSync('apps/gateway/dist/worker.js', join(dir, 'worker.js'))
copyFileSync('apps/gateway/momo.capnp', join(dir, 'momo.capnp'))
const gateway = spawn(createRequire(import.meta.url)('workerd').default, ['serve', join(dir, 'momo.capnp'), '--directory-path', `disk=${dir}`,
  '--socket-addr', 'http=127.0.0.1:8080', '--socket-addr', 'internal=127.0.0.1:8081'], {
  env: { DATABASE_URL: server.url('postgres', 'momo_engine'), PAWAPAY_TOKEN, PAWAPAY_ENVIRONMENT, PUBLIC_URL, PAUSED: 'false' }, stdio: 'inherit',
})
async function stop() {
  gateway.kill('SIGKILL')
  await server.destroy()
  rmSync(dir, { recursive: true, force: true })
  rmSync(KEY_FILE, { force: true })
  process.exit()
}
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, stop)
gateway.once('exit', stop)
console.log('Gateway starting on http://127.0.0.1:8080')
