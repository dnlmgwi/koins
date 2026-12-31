import { readFileSync } from 'node:fs'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { approverKeys, keys } from '@momo/gateway/keys'
import pg from 'pg'

// Owner commands: `setup` migrates the database and prepares the engine's login, `keys` and `approvers` manage who may call and approve.
const engine = new URL('../engine/', import.meta.url)

export async function setup(url: string, password: string, environment: string) {
  if (environment !== 'sandbox' && environment !== 'production') throw Error('PAWAPAY_ENVIRONMENT must be sandbox or production.')
  if (password.length < 16) throw Error('ENGINE_PASSWORD needs at least 16 characters.')
  const pool = new pg.Pool({ connectionString: url, max: 1 })
  try {
    await migrate(drizzle(pool), { migrationsFolder: new URL('migrations', engine).pathname })
    await pool.query('INSERT INTO installation (environment) VALUES ($1) ON CONFLICT DO NOTHING', [environment])
    const { rows: [marked] } = await pool.query('SELECT environment FROM installation')
    if (marked.environment !== environment) throw Error(`This database holds ${marked.environment} money. Use a new database for ${environment}.`)
    const { rowCount } = await pool.query("SELECT 1 FROM pg_roles WHERE rolname = 'momo_engine'")
    await pool.query(`${rowCount ? 'ALTER' : 'CREATE'} ROLE momo_engine LOGIN PASSWORD ${pg.escapeLiteral(password)}`)
    await pool.query(readFileSync(new URL('grants.sql', engine), 'utf8'))
  } finally {
    await pool.end()
  }
}

if (import.meta.main) {
  const [command, ...args] = process.argv.slice(2)
  const url = process.env.OWNER_DATABASE_URL ?? ''
  try {
    if (command === 'setup') await setup(url, process.env.ENGINE_PASSWORD ?? '', process.env.PAWAPAY_ENVIRONMENT ?? '')
    else if (command === 'keys') console.log(await keys(url, args))
    else if (command === 'approvers') console.log(await approverKeys(url, args))
    else throw Error('Use setup, keys or approvers.')
  } catch (error) {
    // Database errors can repeat the values of a query.
    console.error(error instanceof Error && !('query' in error) ? error.message : 'The database refused the command.')
    process.exitCode = 1
  }
}
