import '@shopify/shopify-api/adapters/web-api';
import { ApiVersion, shopifyApi } from '@shopify/shopify-api';
import type { Config } from '../../../config/src/index.js';
import { shopDomain } from './security.js';
import { credentialProviderAvailable } from './credentials.js';

export const shopifyScopes = [
  'read_orders',
  'read_products',
  'read_customers',
  'read_inventory',
  'read_locations',
];
export function createShopifyAuth(config: Config) {
  if (
    !config.SHOPIFY_CLIENT_ID ||
    !config.SHOPIFY_CLIENT_SECRET ||
    !credentialProviderAvailable(config)
  )
    return undefined;
  if (!config.PUBLIC_ORIGIN.startsWith('https://')) return undefined;
  const origin = new URL(config.PUBLIC_ORIGIN);
  const scopes = config.SHOPIFY_SCOPES?.split(',') ?? shopifyScopes;
  const shopify = shopifyApi({
    apiKey: config.SHOPIFY_CLIENT_ID,
    apiSecretKey: config.SHOPIFY_CLIENT_SECRET,
    hostName: origin.host,
    hostScheme: 'https',
    isEmbeddedApp: false,
    apiVersion: ApiVersion.October26,
    scopes,
    logger: { log: () => {} },
  });
  return {
    requestedScopes: scopes,
    async begin(shop: string, request: Request) {
      const response: Response = await shopify.auth.begin({
        shop: shopDomain(shop),
        callbackPath: '/api/shopify/callback',
        isOnline: false,
        rawRequest: request,
      });
      const url = response.headers.get('location');
      if (!url) throw new Error('Shopify authorization could not start');
      const state = new URL(url).searchParams.get('state');
      if (!state) throw new Error('Shopify authorization state missing');
      return { url, state, cookies: response.headers.getSetCookie() };
    },
    async complete(request: Request) {
      const result = await shopify.auth.callback<Headers>({ rawRequest: request, expiring: false });
      if (!result.session.accessToken || result.session.isOnline)
        throw new Error('An offline Shopify credential is required');
      return {
        shop: shopDomain(result.session.shop),
        token: result.session.accessToken,
        scopes: (result.session.scope ?? '')
          .split(',')
          .map((scope) => scope.trim())
          .filter(Boolean),
        cookies: result.headers.getSetCookie(),
      };
    },
  };
}
