import { fail, first } from './shared.ts';

const conditions = new Map([
  ['refund_requested', 'order'], ['refund_approved', 'audit'], ['warehouse_available', 'warehouse_available']
]);
const registry = {
  start: ['start'], read: ['order','audit','warehouse_available'],
  condition: [...conditions.keys()], response: ['refund_preview','order_status','manual_review','refund_status']
};
const readBits = new Map(registry.read.map((name, index) => [name, 1 << index]));

export const catalog = warehouse => Object.entries(registry).flatMap(([kind, names]) => names
  .filter(name => warehouse || name !== 'warehouse_available').map(ref => ({ kind, ref })));

export const defaultGraph = {
  version: 1, entry: 'start',
  nodes: [
    { id: 'start', kind: 'start', ref: 'start' }, { id: 'order', kind: 'read', ref: 'order' },
    { id: 'request', kind: 'condition', ref: 'refund_requested' },
    { id: 'refund', kind: 'response', ref: 'refund_preview' }, { id: 'status', kind: 'response', ref: 'order_status' }
  ],
  edges: [
    { from: 'start', port: 'next', to: 'order' }, { from: 'order', port: 'next', to: 'request' },
    { from: 'request', port: 'yes', to: 'refund' }, { from: 'request', port: 'no', to: 'status' }
  ]
};

export function validateGraph(graph, warehouse, layout = []) {
  const invalid = () => fail(422, 'INVALID_GRAPH', 'definition');
  if (graph.version !== 1 || graph.nodes.length > 24 || graph.edges.length > 48) invalid();
  const nodes = new Map(graph.nodes.map(node => [node.id, node]));
  if (nodes.size !== graph.nodes.length || nodes.get(graph.entry)?.kind !== 'start' ||
      graph.nodes.filter(node => node.kind === 'start').length !== 1) invalid();
  if (new Set(layout.map(item => item.node_id)).size !== layout.length ||
      layout.some(item => !nodes.has(item.node_id))) invalid();
  const ports = new Map();
  for (const edge of graph.edges) {
    if (!nodes.has(edge.from) || !nodes.has(edge.to) || nodes.get(edge.to).kind === 'start') invalid();
    const out = ports.get(edge.from) ?? new Map();
    if (out.has(edge.port)) invalid();
    out.set(edge.port, edge.to);
    ports.set(edge.from, out);
  }
  for (const node of graph.nodes) {
    if (!registry[node.kind]?.includes(node.ref) || (!warehouse && node.ref === 'warehouse_available')) invalid();
    const out = ports.get(node.id) ?? new Map();
    const expected = node.kind === 'condition' ? ['yes','no'] : node.kind === 'response' ? [] : ['next'];
    if (out.size !== expected.length || expected.some(port => !out.has(port))) invalid();
  }

  const visiting = new Set();
  const reachable = new Set();
  const checked = new Set();
  function visit(id, reads) {
    if (visiting.has(id)) invalid();
    const key = id + ':' + reads;
    if (checked.has(key)) return;
    visiting.add(id);
    reachable.add(id);
    const node = nodes.get(id);
    if (node.kind === 'condition' && !(reads & readBits.get(conditions.get(node.ref)))) invalid();
    if (node.kind === 'response' && !(reads & readBits.get('order'))) invalid();
    if (node.kind === 'response' && node.ref === 'refund_status' && !(reads & readBits.get('audit'))) invalid();
    if (node.kind === 'read') reads |= readBits.get(node.ref);
    for (const next of ports.get(id)?.values() ?? []) visit(next, reads);
    visiting.delete(id);
    checked.add(key);
  }
  visit(graph.entry, 0);
  if (reachable.size !== nodes.size) invalid();
}

export async function executeGraph(graph, read) {
  const path = [];
  const facts = {};
  let id = graph.entry;
  while (id && path.length < 24) {
    const node = graph.nodes.find(item => item.id === id);
    if (!node) break;
    path.push(id);
    if (node.kind === 'response') return { path, outcome_code: node.ref };
    if (node.kind === 'read') {
      const observed = await read(node.ref);
      if (observed === null) break;
      Object.assign(facts, observed);
    }
    const value = facts[node.ref];
    if (node.kind === 'condition' && typeof value !== 'boolean') break;
    const port = node.kind === 'condition' ? (value ? 'yes' : 'no') : 'next';
    id = graph.edges.find(edge => edge.from === id && edge.port === port)?.to;
  }
  return { path, outcome_code: 'manual_review' };
}

export async function refundApproved(tx, orderId, beforeSeq) {
  const row = await first(tx, `SELECT e.seq FROM audit_event e JOIN action_intent i
    ON (i.tenant_id,i.id)=(e.tenant_id,e.intent_id) JOIN refund_request r
    ON (r.tenant_id,r.id)=(i.tenant_id,i.refund_request_id)
    WHERE i.order_id=$1 AND r.active AND e.refund_request_id=r.id AND e.event_code='intent.approved'
      AND e.seq<$2 AND i.state NOT IN ('REJECTED','EXPIRED','STALE','FAILED')
      AND r.id=(SELECT id FROM refund_request WHERE order_id=$1 AND active ORDER BY version DESC,id DESC LIMIT 1)
    ORDER BY e.seq DESC LIMIT 1`, [orderId, beforeSeq]);
  return Boolean(row);
}
