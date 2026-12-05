import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const tenants = [...new Set((process.env.BAO_FINANCE_TENANTS ?? 'alpha,beta').split(',').map(s => s.trim()))];
const processes = ['migrate','web-api','scan-worker','payment-worker','protected-data'];
const access = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const output = process.env.BAO_FINANCE_TOKEN_DIR;
const url = new URL(process.env.BAO_URL ?? 'http://bao:8200');
if (!output || !tenants.length || tenants.length > 50 || tenants.some(tenant => !access.test(tenant)) ||
    (url.protocol !== 'https:' && url.origin !== 'http://bao:8200') || url.username || url.password) {
  throw new Error('FINANCE_BOOTSTRAP_CONFIG_INVALID');
}
const tokenFile = process.env.BAO_FINANCE_BOOTSTRAP_TOKEN_FILE;
const stateFile = process.env.BAO_FINANCE_BOOTSTRAP_STATE_FILE;
const admin = tokenFile ? (await readFile(tokenFile, 'utf8')).trim()
  : stateFile ? JSON.parse(await readFile(stateFile, 'utf8')).root_token : null;
if (!admin) throw new Error('FINANCE_BOOTSTRAP_TOKEN_REQUIRED');

async function api(path, body) {
  const request = await fetch(new URL('/v1/' + path, url), { method: 'POST', redirect: 'error',
    headers: { 'X-Vault-Token': admin, 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(6000), body: JSON.stringify(body) });
  if (!request.ok) throw new Error('FINANCE_BOOTSTRAP_KMS_' + request.status);
  return request.status === 204 ? null : request.json();
}

await mkdir(output, { recursive: true, mode: 0o700 });
for (const tenant of tenants) {
  await api('transit/keys/finance-' + tenant, { type: 'aes256-gcm96', derived: true, exportable: false });
}
for (const process of processes) {
  const policyName = 'orderrescue-finance-' + process;
  const policy = tenants.flatMap(tenant => ['encrypt','decrypt'].map(op =>
    'path "transit/' + op + '/finance-' + tenant + '" { capabilities = ["update"] }')).join('\n');
  await api('sys/policies/acl/' + policyName, { policy });
  const file = join(output, process);
  const old = await readFile(file, 'utf8').catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (old?.trim()) continue;
  const issued = await api('auth/token/create', { policies: [policyName], ttl: '168h', no_default_policy: true });
  await writeFile(file, issued.auth.client_token + '\n', { mode: 0o644, flag: 'wx' });
}
console.log(JSON.stringify({ code: 'FINANCE_KEYS_READY', tenants: tenants.length, roles: processes.length }));
