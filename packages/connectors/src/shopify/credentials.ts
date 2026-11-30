import { KMSClient, GenerateDataKeyCommand, DecryptCommand } from '@aws-sdk/client-kms';
import type { Config } from '../../../config/src/index.js';
import { openLocalToken, sealLocalToken } from './security.js';
import type { CredentialEnvelope } from './security.js';

export interface KmsEnvelope {
  version: 2;
  keyId: string;
  encryptedKey: string;
  payload: CredentialEnvelope;
}
export type ShopifyCredential = CredentialEnvelope | KmsEnvelope;
const kms = new KMSClient({});
function ownership(tenant: string, connection: string) {
  return { provider: 'shopify', tenant, connection };
}
export function credentialProviderAvailable(config: Config) {
  return (
    !!config.SHOPIFY_KMS_KEY_ID || (config.NODE_ENV !== 'production' && !!config.SHOPIFY_TOKEN_KEY)
  );
}
export async function sealCredential(
  config: Config,
  value: string,
  tenant: string,
  connection: string,
): Promise<ShopifyCredential> {
  if (config.SHOPIFY_KMS_KEY_ID) {
    const result = await kms.send(
      new GenerateDataKeyCommand({
        KeyId: config.SHOPIFY_KMS_KEY_ID,
        KeySpec: 'AES_256',
        EncryptionContext: ownership(tenant, connection),
      }),
    );
    if (!result.Plaintext || !result.CiphertextBlob) throw new Error('KMS data key unavailable');
    const key = Buffer.from(result.Plaintext);
    try {
      return {
        version: 2,
        keyId: config.SHOPIFY_KMS_KEY_ID,
        encryptedKey: Buffer.from(result.CiphertextBlob).toString('base64'),
        payload: sealLocalToken(value, key, tenant, connection),
      };
    } finally {
      key.fill(0);
      result.Plaintext.fill(0);
    }
  }
  if (config.NODE_ENV === 'production' || !config.SHOPIFY_TOKEN_KEY)
    throw new Error('Credential provider unavailable');
  return sealLocalToken(value, Buffer.from(config.SHOPIFY_TOKEN_KEY, 'hex'), tenant, connection);
}
export async function openCredential(
  config: Config,
  envelope: ShopifyCredential,
  tenant: string,
  connection: string,
): Promise<string> {
  if (envelope.version === 2) {
    if (!config.SHOPIFY_KMS_KEY_ID || envelope.keyId !== config.SHOPIFY_KMS_KEY_ID)
      throw new Error('Credential key mismatch');
    const result = await kms.send(
      new DecryptCommand({
        KeyId: config.SHOPIFY_KMS_KEY_ID,
        CiphertextBlob: Buffer.from(envelope.encryptedKey, 'base64'),
        EncryptionContext: ownership(tenant, connection),
      }),
    );
    if (!result.Plaintext) throw new Error('KMS data key unavailable');
    const key = Buffer.from(result.Plaintext);
    try {
      return openLocalToken(envelope.payload, key, tenant, connection);
    } finally {
      key.fill(0);
      result.Plaintext.fill(0);
    }
  }
  if (config.NODE_ENV === 'production' || !config.SHOPIFY_TOKEN_KEY)
    throw new Error('Local credentials are unavailable');
  return openLocalToken(envelope, Buffer.from(config.SHOPIFY_TOKEN_KEY, 'hex'), tenant, connection);
}
