import type { OAuthProvider } from '../infra/db/schema/admin.js';

export interface OAuthUserProfile {
  provider: OAuthProvider;
  providerUserId: string;
  email: string | null;
  emailVerified: boolean;
  name: string;
}

export interface OAuthPort {
  isConfigured(provider: OAuthProvider): boolean;
  getAllowedRedirectUri(provider: OAuthProvider): string | undefined;
  buildAuthorizeUrl(provider: OAuthProvider, redirectUri: string, state: string): string;
  exchangeCode(provider: OAuthProvider, code: string, redirectUri: string): Promise<OAuthUserProfile>;
}
