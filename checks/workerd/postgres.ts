import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const load = createRequire(createRequire(import.meta.url).resolve('embedded-postgres'))
const binaries: { initdb: string; postgres: string } = load(`@embedded-postgres/${process.platform}-${process.arch}`)

const freePort = () => new Promise<number>(done => {
  const probe = createServer().listen(0, '127.0.0.1', () => {
    const address = probe.address()
    probe.close(() => done(typeof address === 'object' && address ? address.port : 0))
  })
})

/** A real PostgreSQL server. Forcing writes to disk only matters for power loss, so only the benchmark pays for it. */
export async function startPostgres(fsync = false) {
  const data = mkdtempSync(join(tmpdir(), 'momo-postgres-'))
  const port = await freePort()
  execFileSync(binaries.initdb, ['-D', data, '-U', 'postgres', '-A', 'trust', '-E', 'UTF8', '--locale=C', '--no-sync'], { stdio: 'ignore' })
  let child: ChildProcess
  let stopped: Promise<unknown>
  const server = {
    url: (database: string, user = 'postgres') => `postgres://${user}@127.0.0.1:${port}/${database}`,
    async start() {
      child = spawn(binaries.postgres, ['-D', data, '-p', `${port}`, '-h', '127.0.0.1', '-k', '', '-c', 'max_connections=200', '-c', 'max_files_per_process=100', '-c', 'io_method=sync', '-c', `fsync=${fsync ? 'on' : 'off'}`], { stdio: ['ignore', 'ignore', 'pipe'] })
      process.once('exit', () => { child.kill('SIGQUIT') })
      let log = ''
      stopped = new Promise(done => child.once('exit', done))
      await new Promise<void>((done, fail) => {
        child.stderr?.on('data', chunk => { log += chunk; if (log.includes('ready to accept connections')) done() })
        child.once('exit', status => fail(Error(`postgres exited ${status}: ${log}`)))
      })
    },
    /** Every backend dies at once, as in a crash. The next start replays the log. */
    async kill() { child.kill('SIGQUIT'); await stopped },
    async destroy() { await server.kill(); rmSync(data, { recursive: true, force: true }) },
  }
  await server.start()
  return server
}
export type Postgres = Awaited<ReturnType<typeof startPostgres>>
