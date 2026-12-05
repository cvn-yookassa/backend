import { readFile, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { normalizeOrders } from './orders.ts';

const csvFields = ['order_ref','amount_minor','store_state','payment_state','reservation','refund_minor',
  'created_at','version','provider_payment_ref','refund_request_ref','refund_request_version'];
const safeRef = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const asPreset = preset => ({ alpha: 'alpha_json', beta: 'beta_csv' })[preset] ?? preset;

function parseSnapshots(preset, raw) {
  if (preset === 'alpha_json') return JSON.parse(raw);
  if (preset !== 'beta_csv') throw new Error('ORDER_PRESET_INVALID');
  const [header, ...lines] = raw.trimEnd().split(/\r?\n/);
  if (header !== csvFields.join(',')) throw new Error('ORDER_EXPORT_COLUMNS_INVALID');
  return lines.map(line => {
    const cells = line.split(',');
    if (cells.length !== csvFields.length) throw new Error('ORDER_EXPORT_ROW_INVALID');
    return Object.fromEntries(csvFields.map((key, index) => [key, cells[index]]));
  });
}

export function fileOrderSource(bindings) {
  const sources = new Map(bindings.map(item => [item.tenant_ref + ':' + item.source_ref, item]));
  async function load(tenant, input) {
    const preset = asPreset(input.preset);
    const binding = sources.get(tenant + ':' + input.source_ref);
    if (!binding || asPreset(binding.preset) !== preset || !isAbsolute(binding.file) ||
        !safeRef.test(binding.connection_ref)) throw new Error('ORDER_SOURCE_UNAVAILABLE');
    const info = await stat(binding.file);
    if (!info.isFile() || info.size > 2 * 1024 * 1024) throw new Error('ORDER_EXPORT_LIMIT');
    const raw = await readFile(binding.file, 'utf8');
    const rows = normalizeOrders('alpha_json', parseSnapshots(preset, raw));
    return rows.map(row => {
      const version = Number(row.version);
      const refundVersion = row.refund_minor ? Number(row.refund_request_version) : null;
      const created = new Date(row.created_at);
      if (!Number.isInteger(version) || version < 1 || version > 2147483647 ||
          !/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(row.created_at) || !Number.isFinite(+created) ||
          !safeRef.test(row.provider_payment_ref) || (row.refund_minor &&
          (!safeRef.test(row.refund_request_ref) || !Number.isInteger(refundVersion) || refundVersion < 1 || refundVersion > 2147483647))) {
        throw new Error('ORDER_EXPORT_ROW_INVALID');
      }
      return { ...row, version, refund_request_version: refundVersion, created_at: created.toISOString(),
        connection_ref: binding.connection_ref };
    });
  }
  return {
    readOrders: async (tenant, input) => load(tenant, input),
    async check(tenant, input) {
      try { await load(tenant, input); return { mapping_errors: [] }; }
      catch (error) {
        return { mapping_errors: [/^ORDER_[A-Z_]+$/.test(error.message) ? error.message : 'ORDER_SOURCE_UNAVAILABLE'] };
      }
    },
    async freshOrder(ctx, intent, order, profile) {
      if (!profile) return false;
      const current = (await load(ctx.tenant, { source_ref: profile.source_ref, preset: profile.settings.preset }))
        .find(item => item.order_ref === order.order_ref);
      return Boolean(current && current.version === intent.order_version && current.amount_minor === order.amount_minor &&
        current.reservation === order.reservation && current.store_state === order.store_state &&
        (intent.type !== 'REFUND' || (current.refund_request_ref === intent.refund_request_id &&
          current.refund_request_version === intent.refund_request_version && current.refund_minor === intent.preview.amount_minor)));
    }
  };
}
