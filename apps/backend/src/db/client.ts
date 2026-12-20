import { Kysely, PostgresDialect } from 'kysely';
import { Pool } from 'pg';
import { env } from '../config/env';
import { logger } from '../utils/logger';
import type { Database } from './types';

const pool = new Pool({
  connectionString: env.DATABASE_URL,
  max: 10,
  idleTimeoutMillis: 30000,
  // Fail fast instead of hanging forever when the database is paused/unreachable (Supabase's
  // free tier pauses idle projects) - a bounded error is recoverable, an endless hang is not.
  connectionTimeoutMillis: 8000,
  query_timeout: 20000,
  keepAlive: true,
});

pool.on('error', (err) => {
  // eslint-disable-next-line no-console
  console.error('Unexpected idle Postgres client error', err);
});

export const db = new Kysely<Database>({
  dialect: new PostgresDialect({ pool }),
});

export async function checkDatabaseConnection(): Promise<boolean> {
  try {
    await db.selectFrom('ecosystem_types').select('id').limit(1).execute();
    return true;
  } catch (err) {
    // Without this the health endpoint only ever said "503" and the reason (paused Supabase
    // project, bad credentials, unmigrated schema...) was invisible in the host's logs.
    logger.error({ err: err instanceof Error ? err.message : String(err) }, 'Database health check failed');
    return false;
  }
}

export async function closeDatabaseConnection(): Promise<void> {
  await db.destroy();
}
