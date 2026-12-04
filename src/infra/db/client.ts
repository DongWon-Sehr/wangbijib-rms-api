import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from './schema/index.js';

export function createDb(url: string) {
  const sql = postgres(url, { max: 10, onnotice: () => {} });
  const db = drizzle(sql, { schema, casing: 'snake_case' });
  return {
    db,
    ping: async () => {
      await sql`select 1`;
      return true;
    },
    close: () => sql.end({ timeout: 5 }),
  };
}

export type Db = ReturnType<typeof createDb>['db'];
