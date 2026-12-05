import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { readFileSync } from 'node:fs';
import { fail, Fault } from '../shared.ts';

export const specification = JSON.parse(readFileSync(new URL('../../packages/contracts/openapi.json', import.meta.url), 'utf8'));
const ajv = new Ajv2020({ strict: false, validateFormats: true, allErrors: false });
addFormats(ajv);
const schemaKey = 'https://orderrescue.internal/schema';
ajv.addSchema({ $id: schemaKey, components: specification.components });
const qualify = value => JSON.parse(JSON.stringify(value).replaceAll('#/components/schemas/', schemaKey + '#/components/schemas/'));
const compile = schema => ajv.compile(qualify(schema));

export const operations = Object.entries(specification.paths).flatMap(([path, methods]) =>
  Object.entries(methods).filter(([method]) => ['get','post','put','delete'].includes(method)).map(([method, op]) => {
    const pathKeys = [...path.matchAll(/\{([^}]+)\}/g)].map(match => match[1]);
    const pattern = new RegExp('^' + path.replace(/\{[^}]+\}/g, '([^/]+)') + '$');
    const content = op.requestBody?.content;
    const bodyType = content ? Object.keys(content)[0] : null;
    const bodySchema = bodyType ? compile(content[bodyType].schema) : null;
    const parameters = op.parameters?.filter(parameter => parameter.in === 'query')
      .map(parameter => ({ ...parameter, check: compile(parameter.schema) })) ?? [];
    const responses = Object.fromEntries(Object.entries(op.responses).flatMap(([status, value]) => {
      const schema = value.content?.['application/json']?.schema;
      return schema ? [[status, compile(schema)]] : [];
    }));
    return { id: op.operationId, method: method.toUpperCase(), pattern, path, pathKeys, bodyType, bodySchema, parameters, responses,
      requiredBody: op.requestBody?.required };
  }));

export function findRoute(method, path) {
  for (const route of operations) {
    if (route.method !== method) continue;
    const match = route.pattern.exec(path);
    if (!match) continue;
    try {
      const params = Object.fromEntries(route.pathKeys.map((key, index) => [key, decodeURIComponent(match[index + 1])]));
      return { route, params };
    } catch { fail(404, 'OBJECT_NOT_FOUND'); }
  }
  fail(404, 'OBJECT_NOT_FOUND');
}

export async function readBody(req, type = 'application/json', required = true, max = 32768) {
  let total = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    total += chunk.length;
    if (total > max) fail(422, 'INVALID_FIELD');
    chunks.push(chunk);
  }
  if (!total && !required) return {};
  if (!total || req.headers['content-type']?.split(';')[0] !== type) fail(422, 'INVALID_FIELD');
  const body = Buffer.concat(chunks).toString('utf8');
  try {
    return type === 'application/json' ? JSON.parse(body) : Object.fromEntries(new URLSearchParams(body));
  } catch { fail(422, 'INVALID_FIELD'); }
}

export function validateInput(route, query, body) {
  if (route.bodySchema && !route.bodySchema(body)) {
    const error = route.bodySchema.errors[0];
    fail(422, 'INVALID_FIELD', error.params.missingProperty ?? error.instancePath.split('/').at(-1) ?? null);
  }
  const input = {};
  for (const parameter of route.parameters) {
    const values = query.getAll(parameter.name);
    if (!values.length && !parameter.required) continue;
    const raw = values[0];
    const value = parameter.schema.type === 'integer' && /^\d+$/.test(raw) ? Number(raw) : raw;
    if (values.length !== 1 || !parameter.check(value)) fail(422, 'INVALID_FIELD', parameter.name);
    input[parameter.name] = value;
  }
  return input;
}

export function validResponse(route, result) {
  const check = route.responses[result.status];
  if (check && !check(result.body)) throw new Error('RESPONSE_CONTRACT_VIOLATION:' + route.id + ':' + check.errors[0].instancePath);
  return result;
}

export const success = (body, status = 200, version = null) => ({
  status, body, ...(version !== null && { headers: { ETag: '"' + version + '"' } })
});

export function errorResponse(error, trace) {
  const fault = error instanceof Fault ? error : new Fault(503, 'SERVICE_UNAVAILABLE');
  if (!(error instanceof Fault)) {
    const code = error?.message?.startsWith('RESPONSE_CONTRACT_VIOLATION:') ? error.message :
      (/^[A-Z0-9_]{3,48}$/.test(error?.code ?? '') ? error.code : 'INTERNAL_ERROR');
    console.error(JSON.stringify({ trace_id: trace, code }));
  }
  return {
    status: fault.status,
    body: { code: fault.message, field: fault.field || null, trace_id: trace,
      retryable: fault.status === 503 || fault.status === 429, refresh_ref: fault.refresh }
  };
}
