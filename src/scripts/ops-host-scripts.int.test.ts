// Script-level test for ops/backup-db.sh, ops/restore-db.sh and ops/check-host.sh against real Docker
// (needs `docker compose` and `age` on PATH). Uploads go to BACKUP_LOCAL_DIR; Telegram goes to a local stub.
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const run = promisify(execFile);
const OPS = resolve(import.meta.dirname, '../../ops');

let dir: string;
let appDir: string;
let telegram: Server;
let telegramUrl: string;
const alerts: string[] = [];

const compose = (...args: string[]) => run('docker', ['compose', ...args], { cwd: appDir });
const psql = (sql: string) =>
  compose('exec', '-T', 'postgres-prod', 'psql', '-U', 'appuser', '-d', 'app', '-v', 'ON_ERROR_STOP=1', '-c', sql);
const script = (name: string, env: Record<string, string> = {}, args: string[] = []) =>
  run('bash', [join(OPS, name), ...args], {
    env: { ...process.env, APP_DIR: appDir, TELEGRAM_API_BASE: telegramUrl, ...env },
  });

beforeAll(async () => {
  telegram = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString()));
    req.on('end', () => {
      alerts.push(new URLSearchParams(body).get('text') ?? '');
      res.end('{"ok":true}');
    });
  });
  await new Promise<void>((r) => telegram.listen(0, '127.0.0.1', r));
  telegramUrl = `http://127.0.0.1:${(telegram.address() as AddressInfo).port}`;

  dir = await mkdtemp(join(tmpdir(), 'wbj-ops-'));
  appDir = join(dir, 'app');
  await mkdir(appDir);
  await run('age-keygen', ['-o', join(dir, 'key.txt')]);
  const { stdout: pub } = await run('age-keygen', ['-y', join(dir, 'key.txt')]);
  await writeFile(
    join(appDir, 'compose.yml'),
    `services:
  postgres-prod:
    image: postgres:16-alpine
    environment: { POSTGRES_DB: app, POSTGRES_USER: appuser, POSTGRES_PASSWORD: pw }
    # TCP (-h 127.0.0.1): the image's init-phase temp server is socket-only, so a socket pg_isready would report
    # healthy just before the init restart and the first psql below would hit "No such file" on the socket.
    healthcheck: { test: ["CMD-SHELL", "pg_isready -h 127.0.0.1 -U appuser -d app"], interval: 1s, retries: 120 }
  crashy:
    image: postgres:16-alpine
    command: ["sh", "-c", "sleep 1; exit 1"]
    restart: on-failure:3
`,
  );
  await writeFile(
    join(appDir, '.env'),
    [
      `COMPOSE_PROJECT_NAME=wbjops${process.pid}`,
      'COMPOSE_FILE=compose.yml',
      `BACKUP_AGE_PUBLIC_KEY="${pub.trim()}"`,
      'TELEGRAM_BOT_TOKEN=test-token',
      'TELEGRAM_CHAT_ID_ALERT=-100123',
      '',
    ].join('\n'),
  );
  await compose('up', '-d', '--wait', 'postgres-prod');
  await psql(`create table guests (id int); insert into guests select generate_series(1, 3);
    create table visits (id int); insert into visits select generate_series(1, 5);`);
}, 180_000);

afterAll(async () => {
  telegram?.close();
  if (appDir) await compose('down', '-v').catch(() => {});
  if (dir) await rm(dir, { recursive: true, force: true });
});

beforeEach(() => {
  alerts.length = 0;
});

describe('ops/backup-db.sh + ops/restore-db.sh', () => {
  it('backs up encrypted and restores into a temp container with the same row counts', async () => {
    const out = join(dir, 'out');
    const { stdout } = await script('backup-db.sh', { BACKUP_LOCAL_DIR: out });
    expect(stdout).toMatch(/backup ok/);
    expect(alerts).toEqual([]);

    const [dump] = await readdir(join(out, 'db'));
    const [cfg] = await readdir(join(out, 'dr-config'));
    expect(dump).toMatch(/^wangbijib-\d{8}T\d{6}Z\.dump\.age$/);

    const restored = await script('restore-db.sh', {}, ['--identity', join(dir, 'key.txt'), join(out, 'db', dump!)]);
    expect(restored.stdout).toContain('public.guests\t3\n');
    expect(restored.stdout).toContain('public.visits\t5\n');

    const tar = await run('bash', ['-c', `age -d -i "$1" "$2" | tar -tf -`, '_', join(dir, 'key.txt'), join(out, 'dr-config', cfg!)]);
    expect(tar.stdout.split('\n').sort()).toEqual(['', '.env', 'compose.yml']);
  }, 180_000);

  it('restore exits non-zero when postgres is not ready within the wait', async () => {
    const out = join(dir, 'out');
    const [dump] = await readdir(join(out, 'db'));
    const err = (await script('restore-db.sh', { RESTORE_WAIT_SECONDS: '0' }, [
      '--identity',
      join(dir, 'key.txt'),
      join(out, 'db', dump!),
    ]).catch((e: unknown) => e)) as { code?: number; stderr?: string };
    expect(err.code).toBe(1);
    expect(err.stderr).toContain('not ready within 0s');
  }, 60_000);

  it('alerts with the failed step when pg_dump fails', async () => {
    const err = await script('backup-db.sh', { BACKUP_LOCAL_DIR: join(dir, 'out2'), PG_SERVICE: 'missing' }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(Error);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatch(/^\[서버\] DB 백업 - 실패 \(단계: pg_dump/);
  }, 60_000);

  it('refuses to upload without R2 settings', async () => {
    await expect(script('backup-db.sh')).rejects.toThrow();
    expect(alerts[0]).toMatch(/단계: config/);
  }, 60_000);
});

describe('ops/check-host.sh', () => {
  it('alerts once per disk alarm and on container restarts', async () => {
    await script('check-host.sh', { DISK_ALERT_PERCENT: '0', MEM_ALERT_PERCENT: '101' });
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatch(/디스크 사용률 \d+%/);

    await script('check-host.sh', { DISK_ALERT_PERCENT: '0', MEM_ALERT_PERCENT: '101' });
    expect(alerts).toHaveLength(1); // still in alarm: no repeat

    await compose('up', '-d', 'crashy');
    let restarts = 0;
    for (let i = 0; i < 60 && restarts === 0; i++) {
      const { stdout } = await run('docker', ['inspect', '-f', '{{.RestartCount}}', `wbjops${process.pid}-crashy-1`]);
      restarts = Number(stdout);
      if (restarts === 0) await new Promise((r) => setTimeout(r, 1000));
    }
    expect(restarts).toBeGreaterThan(0);
    await script('check-host.sh', { DISK_ALERT_PERCENT: '101', MEM_ALERT_PERCENT: '101' });
    expect(alerts).toHaveLength(2);
    expect(alerts[1]).toMatch(/컨테이너 비정상 재시작: wbjops\d+-crashy-1/);
  }, 180_000);
});
