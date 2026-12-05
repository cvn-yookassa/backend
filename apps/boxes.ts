import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export function makeBox(key: Uint8Array) {
  if (key.length !== 32) throw new Error('ENCRYPTION_KEY_INVALID');
  return {
    seal(context: string, value: unknown) {
      const nonce = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, nonce);
      cipher.setAAD(Buffer.from(context));
      const data = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
      return { nonce: nonce.toString('base64url'), tag: cipher.getAuthTag().toString('base64url'),
        data: data.toString('base64url') };
    },
    open(context, { nonce, tag, data }) {
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(nonce, 'base64url'));
      decipher.setAAD(Buffer.from(context));
      decipher.setAuthTag(Buffer.from(tag, 'base64url'));
      return JSON.parse(Buffer.concat([decipher.update(Buffer.from(data, 'base64url')), decipher.final()]).toString('utf8'));
    }
  };
}

export async function sealEnvelope(keys, tenant, context, value) {
  const dek = randomBytes(32);
  try {
    const wrapped = await keys.wrap(tenant, context, dek);
    return { ...makeBox(dek).seal(context, value), version: wrapped.key_version,
      wrapped: Buffer.from(wrapped.wrapped_dek).toString('base64url') };
  } finally { dek.fill(0); }
}

export async function openEnvelope(keys, tenant, context, envelope) {
  const dek = await keys.unwrap(tenant, context, envelope.version, Buffer.from(envelope.wrapped, 'base64url'));
  try { return makeBox(dek).open(context, envelope); }
  finally { dek.fill(0); }
}
