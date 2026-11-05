import * as oidc from 'openid-client';
import type { Config } from '../../../packages/config/src/index.js';
import type { Flow, Identity } from '../../../packages/database/src/index.js';

export interface OidcProvider {
  start(): Promise<{ state: string; flow: Flow; url: string }>;
  complete(url: URL, state: string, flow: Flow): Promise<Identity>;
}
export function createOidcProvider(config: Config): OidcProvider {
  let discovery: Promise<oidc.Configuration> | undefined;
  const client = () =>
    (discovery ??= oidc
      .discovery(
        new URL(config.OIDC_ISSUER),
        config.OIDC_CLIENT_ID,
        config.OIDC_CLIENT_SECRET,
        undefined,
        config.NODE_ENV === 'production' ? undefined : { execute: [oidc.allowInsecureRequests] },
      )
      .catch((error) => {
        discovery = undefined;
        throw error;
      }));
  return {
    async start() {
      const c = await client();
      const verifier = oidc.randomPKCECodeVerifier();
      const state = oidc.randomState();
      const nonce = oidc.randomNonce();
      const url = oidc.buildAuthorizationUrl(c, {
        redirect_uri: `${config.PUBLIC_ORIGIN}/api/auth/callback`,
        scope: 'openid email profile',
        code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
        code_challenge_method: 'S256',
        state,
        nonce,
      });
      return { state, flow: { verifier, nonce }, url: url.href };
    },
    async complete(url, state, flow) {
      const tokens = await oidc.authorizationCodeGrant(await client(), url, {
        pkceCodeVerifier: flow.verifier,
        expectedState: state,
        expectedNonce: flow.nonce,
        idTokenExpected: true,
      });
      const claims = tokens.claims();
      if (!claims?.sub || typeof claims.email !== 'string' || claims.email_verified !== true)
        throw new Error('Verified email is required');
      return {
        issuer: config.OIDC_ISSUER,
        subject: claims.sub,
        email: claims.email,
        name: typeof claims.name === 'string' ? claims.name : claims.email,
      };
    },
  };
}
