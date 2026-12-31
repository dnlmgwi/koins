import { defineConfig } from 'drizzle-kit'

// Paths are relative to the repository root. Use a role that owns the tables. The engine should run as another.
export default defineConfig({
  dialect: 'postgresql',
  schema: './apps/engine/schema.ts',
  out: './apps/engine/migrations',
  casing: 'snake_case',
  dbCredentials: { url: process.env.DATABASE_URL ?? '' },
})
