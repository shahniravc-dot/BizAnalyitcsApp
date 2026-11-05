import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';

/** Only canonical Shopify hosts may be used for outbound connector requests. */
export function shopDomain(value: string): string {
  const shop = value.toLowerCase();
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/.test(shop))
    throw new Error('Enter a canonical .myshopify.com domain');
  return shop;
}

/** Verify bytes before JSON parsing; headers alone never identify a tenant. */
export function verifyWebhook(body: Buffer, signature: string, clientSecret: string): boolean {
  if (!clientSecret || !/^[A-Za-z0-9+/]{43}=$/.test(signature)) return false;
  const expected = createHmac('sha256', clientSecret).update(body).digest();
  const actual = Buffer.from(signature, 'base64');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export interface CredentialEnvelope {
  version: 1;
  iv: string;
  tag: string;
  ciphertext: string;
}

function context(tenant: string, connection: string): Buffer {
  if (!tenant || !connection) throw new Error('Credential ownership is required');
  return Buffer.from(JSON.stringify(['shopify', tenant, connection]));
}

/** Local development envelope only. Production requires a KMS-backed key provider. */
export function sealLocalToken(
  token: string,
  key: Buffer,
  tenant: string,
  connection: string,
): CredentialEnvelope {
  if (key.length !== 32 || !token) throw new Error('A token and 256-bit key are required');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(context(tenant, connection));
  const ciphertext = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  return {
    version: 1,
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  };
}

export function openLocalToken(
  envelope: CredentialEnvelope,
  key: Buffer,
  tenant: string,
  connection: string,
): string {
  if (envelope.version !== 1 || key.length !== 32)
    throw new Error('Unsupported credential envelope');
  const iv = Buffer.from(envelope.iv, 'base64');
  const tag = Buffer.from(envelope.tag, 'base64');
  if (iv.length !== 12 || tag.length !== 16) throw new Error('Invalid credential envelope');
  const cipher = createDecipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(context(tenant, connection));
  cipher.setAuthTag(tag);
  return Buffer.concat([
    cipher.update(Buffer.from(envelope.ciphertext, 'base64')),
    cipher.final(),
  ]).toString('utf8');
}
