import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const engine = process.env.CONTAINER_ENGINE ?? 'docker';
const name = 'orderrescue-backend-test-' + randomBytes(5).toString('hex');
const image = 'postgres:17.9-alpine@sha256:c7526c0f6c3f30260a563d7bcf8ad778effac59a44f8ffa86678c35418338609';
const password = () => randomBytes(24).toString('hex');
const env = { ...process.env, POSTGRES_PASSWORD: password() };
const variables = Object.fromEntries(['idp','migrator','web','scan','payment','protected','archive','verify']
  .map(role => [role, password()]));
const users = Object.fromEntries(Object.keys(variables).map(key => [key, 'or_' + (key === 'verify' ? 'archive_verify' : key)]));
const docker = (args, input) => spawnSync(engine, args, { env, input, encoding: 'utf8' });
let started = false;
try {
  const initialized = docker(['run','--rm','-d','--name',name,'-p','127.0.0.1::5432','-e','POSTGRES_PASSWORD',
    '-e','POSTGRES_DB=orderrescue',image]);
  if (initialized.status !== 0) throw new Error('POSTGRES_CONTAINER_START_FAILED');
  started = true;
  let ready = false;
  for (let attempt = 0; attempt < 50; attempt++) {
    if (docker(['exec',name,'pg_isready','-h','127.0.0.1','-U','postgres','-d','orderrescue']).status === 0) {
      ready = true; break;
    }
    await delay(500);
  }
  if (!ready) throw new Error('POSTGRES_START_TIMEOUT');
  const sql = await readFile(process.env.ORDERRESCUE_INFRA_SQL ??
    new URL('../../deploy/infra/postgres/database.sql', import.meta.url), 'utf8');
  const psql = Object.entries(variables).flatMap(([key, value]) => ['-v', key + '=' + value]);
  const applied = docker(['exec','-i',name,'psql','-U','postgres','-d','orderrescue','-v','ON_ERROR_STOP=1',...psql], sql);
  if (applied.status !== 0) throw new Error('INFRA_SCHEMA_INIT_FAILED');
  const port = docker(['port',name,'5432/tcp']).stdout.trim().split(':').at(-1);
  const credentials = Object.fromEntries(Object.entries(users).map(([role, user]) =>
    [role, 'postgresql://' + user + ':' + variables[role] + '@127.0.0.1:' + port + '/orderrescue']));
  const checks = spawnSync(process.execPath, ['--test','tests/integration/backend.test.ts'], {
    env: { ...process.env, ORDERRESCUE_TEST_DATABASES: JSON.stringify(credentials) }, stdio: 'inherit'
  });
  process.exitCode = checks.status ?? 1;
  if (process.exitCode === 0) {
    const snapshot = docker(['exec',name,'pg_dump','-U','postgres','-d','orderrescue','--data-only','--schema=orderrescue_app']);
    if (snapshot.status !== 0 || !snapshot.stdout.includes('COPY orderrescue_app.fiscal_recipe')) {
      throw new Error('LOGICAL_DUMP_CHECK_FAILED');
    }
    if (/\t123456789\t|fiscal-marker@example\.test|"amount_minor"|"manager_limit_minor"/.test(snapshot.stdout)) {
      throw new Error('CLEAR_FINANCIAL_DATA_IN_DUMP');
    }
    console.log(JSON.stringify({ code: 'LOGICAL_DUMP_FINANCIAL_FIELDS_ENCRYPTED' }));
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  if (started) docker(['stop',name]);
}
