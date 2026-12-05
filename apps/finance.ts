import { openEnvelope, sealEnvelope } from './boxes.ts';

const pools = new WeakMap();
const clients = new WeakMap();

export function withFinanceKeys(pool, keys) {
  pools.set(pool, keys);
  return pool;
}

export function assignFinanceKeys(pool, tx) {
  const keys = pools.get(pool);
  if (keys) clients.set(tx, keys);
  return () => clients.delete(tx);
}

const fields = {
  order: ['order_snapshot','amount_minor','amount_box',['id']],
  payment: ['payment_attempt','amount_minor','amount_box',['id']],
  refundRequest: ['refund_request','amount_minor','amount_box',['id']],
  refund: ['refund_record','amount_minor','amount_box',['id']],
  preview: ['action_intent','preview','preview_box',['id']],
  facts: ['case_record','facts','facts_box',['id']],
  runSettings: ['scan_run','settings','settings_box',['id']],
  runCase: ['run_case','snapshot','snapshot_box',['run_id','case_id']],
  dedup: ['request_dedup','response','response_box',['member_id','route','key_hash']],
  profile: ['config','value','value_box',['key']]
};

function context(kind, identifiers) {
  const [table, _legacy, column, keys] = fields[kind];
  if (identifiers.length !== keys.length || identifiers.some(id => typeof id !== 'string' || id.length === 0)) {
    throw new Error('FINANCIAL_CONTEXT_INVALID');
  }
  return JSON.stringify(['orderrescue.financial.v1', table, column, ...identifiers]);
}

function keyService(tx) {
  const keys = clients.get(tx);
  if (!keys) throw new Error('FINANCE_KEYS_REQUIRED');
  return keys;
}

export async function sealFinancial(tx, kind, tenant, identifiers, value) {
  return Buffer.from(JSON.stringify(await sealEnvelope(keyService(tx), tenant, context(kind, identifiers), value)));
}

export async function openFinancial(tx, kind, tenant, identifiers, encrypted) {
  if (!Buffer.isBuffer(encrypted)) throw new Error('FINANCIAL_ENVELOPE_REQUIRED');
  return openEnvelope(keyService(tx), tenant, context(kind, identifiers), JSON.parse(encrypted.toString('utf8')));
}

export function sealAmount(tx, kind, tenant, id, amount, currency = 'RUB') {
  if (!Number.isSafeInteger(amount) || amount <= 0 || currency !== 'RUB') throw new Error('FINANCIAL_AMOUNT_INVALID');
  return sealFinancial(tx, kind, tenant, [id], { amount_minor: amount, currency });
}

export async function openAmount(tx, kind, row) {
  if (!row) return row;
  const money = await openFinancial(tx, kind, row.tenant_id, [row.id], row.amount_box);
  if (!Number.isSafeInteger(money.amount_minor) || money.amount_minor <= 0 ||
      money.currency !== 'RUB' || (row.currency && money.currency !== row.currency)) throw new Error('FINANCIAL_AMOUNT_INVALID');
  return { ...row, amount_minor: money.amount_minor };
}

export async function decodeField(tx, kind, row) {
  if (!row) return row;
  const [_table, legacy, column, keys] = fields[kind];
  const value = await openFinancial(tx, kind, row.tenant_id, keys.map(key => row[key]), row[column]);
  return { ...row, [legacy]: value };
}

export async function backfillFinancial(tx, setTenant) {
  const shops = (await tx.query('SELECT id FROM tenant ORDER BY id')).rows;
  for (const { id: tenant } of shops) {
    await setTenant(tx, tenant);
    for (const [kind, [table, old, target, keys]] of Object.entries(fields)) {
      const where = kind === 'profile' ? "AND key='profile'" : '';
      for (;;) {
        const { rows } = await tx.query(`SELECT * FROM ${table} WHERE ${target} IS NULL ${where}
          ORDER BY ${keys.join(',')} LIMIT 100`);
        if (!rows.length) break;
        for (const row of rows) {
          const ids = keys.map(key => row[key]);
          const ciphertext = old === 'amount_minor'
            ? await sealAmount(tx, kind, tenant, ids[0], row[old], row.currency)
            : await sealFinancial(tx, kind, tenant, ids, row[old]);
          await tx.query(`UPDATE ${table} SET ${target}=$1 WHERE tenant_id=$2 AND
            ${keys.map((key, index) => key + '=$' + (index + 3)).join(' AND ')}`, [ciphertext, tenant, ...ids]);
        }
      }
    }
  }
  await setTenant(tx, '');
}
