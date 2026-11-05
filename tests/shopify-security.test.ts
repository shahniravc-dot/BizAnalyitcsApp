import { createHmac, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  openLocalToken,
  sealLocalToken,
  shopDomain,
  verifyWebhook,
} from '../packages/connectors/src/shopify/security.js';

describe('Shopify connector trust boundaries', () => {
  it('permits canonical store hosts and rejects alternate destinations', () => {
    expect(shopDomain('Art-Studio.myshopify.com')).toBe('art-studio.myshopify.com');
    for (const value of [
      'localhost',
      'https://art.myshopify.com',
      'art.myshopify.com.evil.test',
      'art.myshopify.com:443',
      'art.myshopify.com/path',
      'user@art.myshopify.com',
      '-art.myshopify.com',
      'art..myshopify.com',
    ])
      expect(() => shopDomain(value)).toThrow();
  });
  it('authenticates the original bytes and rejects modified or malformed signatures', () => {
    const body = Buffer.from('{ "id": 123 }');
    const signature = createHmac('sha256', 'test-secret').update(body).digest('base64');
    expect(verifyWebhook(body, signature, 'test-secret')).toBe(true);
    expect(verifyWebhook(Buffer.from('{"id":123}'), signature, 'test-secret')).toBe(false);
    expect(verifyWebhook(body, signature, 'wrong-secret')).toBe(false);
    for (const invalid of ['', 'invalid', signature + 'extra'])
      expect(verifyWebhook(body, invalid, 'test-secret')).toBe(false);
  });
  it('encrypts credentials with unique nonces and binds ownership', () => {
    const key = randomBytes(32);
    const envelope = sealLocalToken('private-token', key, 'tenant-a', 'connection-a');
    expect(JSON.stringify(envelope)).not.toContain('private-token');
    expect(openLocalToken(envelope, key, 'tenant-a', 'connection-a')).toBe('private-token');
    expect(sealLocalToken('private-token', key, 'tenant-a', 'connection-a').iv).not.toBe(
      envelope.iv,
    );
    expect(() => openLocalToken(envelope, key, 'tenant-b', 'connection-a')).toThrow();
    expect(() => openLocalToken(envelope, key, 'tenant-a', 'connection-b')).toThrow();
    expect(() => openLocalToken(envelope, randomBytes(32), 'tenant-a', 'connection-a')).toThrow();
    expect(() =>
      openLocalToken(
        { ...envelope, ciphertext: Buffer.from('tampered').toString('base64') },
        key,
        'tenant-a',
        'connection-a',
      ),
    ).toThrow();
  });
});
