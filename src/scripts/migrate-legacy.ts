// Usage: pnpm migrate:legacy --dry-run|--apply [--krw-per-usd <n>]   (prod: docker compose run --rm migration ...)
// Reads $LEGACY_CSV_DIR/<sheet>.csv (default seed/legacy), prints the JSON reconciliation report (data-model.md 8).
// --dry-run runs every insert in one transaction and rolls it back; --apply commits. Re-running is safe.
// --krw-per-usd converts deposit_amount >= 1000 (KRW) to USD; --apply refuses KRW suspects without it (data-model.md 8.3).
import { createDb } from '../infra/db/client.js';
import { runLegacyMigration } from './migrate-legacy-lib.js';

const args = process.argv.slice(2);
const apply = args.includes('--apply');
if (apply === args.includes('--dry-run')) {
  console.error('usage: migrate-legacy --dry-run|--apply');
  process.exit(1);
}
const rateAt = args.indexOf('--krw-per-usd');
const krwPerUsd = rateAt === -1 ? undefined : Number(args[rateAt + 1]);
if (krwPerUsd !== undefined && !(Number.isFinite(krwPerUsd) && krwPerUsd > 0)) {
  console.error('--krw-per-usd must be a positive number');
  process.exit(1);
}
const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is required');
const dir = process.env.LEGACY_CSV_DIR || 'seed/legacy';

const { db, close } = createDb(url);
try {
  const report = await runLegacyMigration(db, { dir, apply, krwPerUsd });
  console.log(JSON.stringify(report, null, 2));
  const rejected = Object.values(report.sheets).reduce((n, s) => n + s.rejected.length, 0);
  console.error(`${report.mode}: ${dir}, rejected rows ${rejected}${apply ? '' : ' (rolled back, nothing written)'}`);
} finally {
  await close();
}
