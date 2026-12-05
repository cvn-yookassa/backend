import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { makeServer } from './api/server.ts';
import { configuredBox, financeKeys, fiscalOpenKeys, integrationSettings, seedKeys } from './integrations.ts';
import { withFinanceKeys } from './finance.ts';
import { importFiscal } from './fiscal.ts';
import { fiscalServer } from './fiscal-rpc.ts';
import { migrate, openPool, realClock } from './shared.ts';
import { executionTick } from './workers/executor.ts';
import { scanTick } from './workers/scan.ts';
import { receiptTick } from './workers/receipts.ts';
import { seed } from './orders.ts';

const role = process.argv[2] ?? 'web-api';
const pool = await openPool();
let stopping = false;
let server;
const stop = () => {
  stopping = true;
  if (server) server.close();
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);

try {
  const clock = realClock;
  const money = await financeKeys();
  if (money) withFinanceKeys(pool, money);
  else if (role !== 'migrate') throw new Error('FINANCE_KEYS_REQUIRED');
  if (role === 'migrate') {
    await migrate(pool);
    console.log(JSON.stringify({ code: 'MIGRATIONS_APPLIED' }));
  } else if (role === 'seed') {
    if (process.env.PAYMENT_MODE !== 'test' || !process.env.DEMO_MEMBERS_FILE) throw new Error('DEMO_SEED_CONFIG_REQUIRED');
    const members = JSON.parse(await readFile(process.env.DEMO_MEMBERS_FILE, 'utf8'));
    if (!Array.isArray(members) || !members.length || !members.every(member => typeof member.issuer === 'string' &&
        typeof member.sub === 'string' && member.sub && typeof member.roles === 'object' && member.roles &&
        Object.entries(member.roles).every(([tenant, access]) => ['alpha','beta'].includes(tenant) &&
        ['owner','manager','viewer'].includes(access)))) throw new Error('DEMO_MEMBERS_INVALID');
    const seedAt = process.env.DEMO_SEED_AT;
    await seed(pool, { clock: seedAt ? () => new Date(seedAt) : clock, members, keys: await seedKeys() });
    console.log(JSON.stringify({ code: 'DEMO_SEED_APPLIED' }));
  } else if (role === 'import-fiscal') {
    const file = process.env.FISCAL_INPUT_FILE;
    if (!file) throw new Error('FISCAL_INPUT_FILE_REQUIRED');
    await importFiscal(pool, await seedKeys(), JSON.parse(await readFile(file, 'utf8')));
    console.log(JSON.stringify({ code: 'FISCAL_INPUT_IMPORTED' }));
  } else if (role === 'web-api') {
    const integrations = await integrationSettings(role, pool, clock);
    server = await makeServer(pool, { origin: process.env.PUBLIC_ORIGIN, clock, integrations,
      box: await configuredBox('APP_CANDIDATE_KEY') });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(Number(process.env.PORT ?? 3000), '0.0.0.0', () => {
        console.log(JSON.stringify({ code: 'WEB_API_LISTENING' }));
      });
      server.once('close', resolve);
    });
  } else if (['scan-worker','payment-worker','protected-data'].includes(role)) {
    if (process.env.PAYMENT_MODE !== 'test') throw new Error('PAYMENT_MODE_TEST_REQUIRED');
    const integrations = await integrationSettings(role, pool, clock);
    const settings = { pool, integrations, clock, box: await configuredBox('APP_CANDIDATE_KEY'),
      linkBox: await configuredBox('APP_LINK_KEY') };
    if (role === 'protected-data') {
      const box = await configuredBox('APP_FISCAL_TRANSPORT_KEY');
      if (box) {
        const keys = await fiscalOpenKeys();
        if (!keys) throw new Error('FISCAL_OPEN_KEYS_REQUIRED');
        server = fiscalServer(pool, keys, box, clock);
        server.listen(3002, '0.0.0.0');
      }
    }
    while (!stopping) {
      try {
        const handled = role === 'scan-worker' ? await scanTick(settings) + await receiptTick(settings) :
          await executionTick(settings, role === 'protected-data' ? 'DELIVERY' : 'PAYMENT');
        if (!handled) await delay(500);
      } catch (error) {
        const code = /^[A-Z0-9_]{3,48}$/.test(error?.code ?? '') ? error.code : 'WORKER_ERROR';
        console.error(JSON.stringify({ code, process: role }));
        await delay(1000);
      }
    }
  } else throw new Error('PROCESS_UNSUPPORTED');
} catch (error) {
  const code = /^[A-Z0-9_]{3,64}$/.test(error?.message ?? '') ? error.message :
    (/^[A-Z0-9_]{3,48}$/.test(error?.code ?? '') ? error.code : 'STARTUP_ERROR');
  console.error(JSON.stringify({ code, process: role }));
  process.exitCode = 1;
} finally {
  await pool.end();
}
