import type { Env } from '../../config/env.js';
import type { OAuthProvider } from '../../infra/db/schema/admin.js';
import { ExternalServiceError, UnauthorizedError } from '../../infra/http/errors.js';
import type { OAuthPort, OAuthUserProfile } from '../../ports/oauth.port.js';

interface ProviderConfig {
  clientId?: string;
  clientSecret?: string;
  redirectUri?: string;
}

export class HttpOAuthAdapter implements OAuthPort {
  private readonly cfg: Record<OAuthProvider, ProviderConfig>;

  constructor(env: Pick<
    Env,
    | 'GOOGLE_CLIENT_ID'
    | 'GOOGLE_CLIENT_SECRET'
    | 'GOOGLE_REDIRECT_URI'
    | 'KAKAO_CLIENT_ID'
    | 'KAKAO_CLIENT_SECRET'
    | 'KAKAO_REDIRECT_URI'
  >) {
    this.cfg = {
      google: {
        ...(env.GOOGLE_CLIENT_ID ? { clientId: env.GOOGLE_CLIENT_ID } : {}),
        ...(env.GOOGLE_CLIENT_SECRET ? { clientSecret: env.GOOGLE_CLIENT_SECRET } : {}),
        ...(env.GOOGLE_REDIRECT_URI ? { redirectUri: env.GOOGLE_REDIRECT_URI } : {}),
      },
      kakao: {
        ...(env.KAKAO_CLIENT_ID ? { clientId: env.KAKAO_CLIENT_ID } : {}),
        ...(env.KAKAO_CLIENT_SECRET ? { clientSecret: env.KAKAO_CLIENT_SECRET } : {}),
        ...(env.KAKAO_REDIRECT_URI ? { redirectUri: env.KAKAO_REDIRECT_URI } : {}),
      },
    };
  }

  isConfigured(provider: OAuthProvider): boolean {
    const c = this.cfg[provider];
    return Boolean(c.clientId && c.redirectUri && (provider === 'kakao' || c.clientSecret));
  }

  getAllowedRedirectUri(provider: OAuthProvider): string | undefined {
    return this.cfg[provider].redirectUri;
  }

  buildAuthorizeUrl(provider: OAuthProvider, redirectUri: string, state: string): string {
    const c = this.cfg[provider];
    if (!c.clientId) {
      throw new ExternalServiceError('OAUTH_NOT_CONFIGURED', `${provider} OAuth is not configured.`);
    }
    if (provider === 'google') {
      const params = new URLSearchParams({
        client_id: c.clientId,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: 'openid email profile',
        state,
        prompt: 'select_account',
      });
      return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
    }
    const params = new URLSearchParams({
      client_id: c.clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      state,
    });
    return `https://kauth.kakao.com/oauth/authorize?${params.toString()}`;
  }

  async exchangeCode(
    provider: OAuthProvider,
    code: string,
    redirectUri: string,
  ): Promise<OAuthUserProfile> {
    const c = this.cfg[provider];
    if (!c.clientId) {
      throw new ExternalServiceError('OAUTH_NOT_CONFIGURED', `${provider} OAuth is not configured.`);
    }
    return provider === 'google'
      ? this.exchangeGoogle(c, code, redirectUri)
      : this.exchangeKakao(c, code, redirectUri);
  }

  private async exchangeGoogle(
    c: ProviderConfig,
    code: string,
    redirectUri: string,
  ): Promise<OAuthUserProfile> {
    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        client_id: c.clientId!,
        ...(c.clientSecret ? { client_secret: c.clientSecret } : {}),
      }),
    });
    if (!tokenRes.ok) {
      throw new UnauthorizedError('Google authorization failed.', 'OAUTH_EXCHANGE_FAILED');
    }
    const tokenJson = (await tokenRes.json()) as { access_token?: string };
    if (!tokenJson.access_token) {
      throw new UnauthorizedError('Google authorization failed.', 'OAUTH_EXCHANGE_FAILED');
    }

    const userRes = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
      headers: { Authorization: `Bearer ${tokenJson.access_token}` },
    });
    if (!userRes.ok) {
      throw new ExternalServiceError('OAUTH_USERINFO_FAILED', 'Failed to fetch Google user profile.');
    }
    const profile = (await userRes.json()) as {
      sub?: string;
      email?: string;
      email_verified?: boolean;
      name?: string;
    };
    if (!profile.sub) {
      throw new UnauthorizedError('Google profile missing subject.', 'OAUTH_EXCHANGE_FAILED');
    }
    const email = profile.email ? profile.email.trim().toLowerCase() : null;
    return {
      provider: 'google',
      providerUserId: String(profile.sub),
      email,
      emailVerified: Boolean(email && profile.email_verified === true),
      name: profile.name?.trim() || email || 'Google User',
    };
  }

  private async exchangeKakao(
    c: ProviderConfig,
    code: string,
    redirectUri: string,
  ): Promise<OAuthUserProfile> {
    const tokenRes = await fetch('https://kauth.kakao.com/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        client_id: c.clientId!,
        ...(c.clientSecret ? { client_secret: c.clientSecret } : {}),
      }),
    });
    if (!tokenRes.ok) {
      throw new UnauthorizedError('Kakao authorization failed.', 'OAUTH_EXCHANGE_FAILED');
    }
    const tokenJson = (await tokenRes.json()) as { access_token?: string };
    if (!tokenJson.access_token) {
      throw new UnauthorizedError('Kakao authorization failed.', 'OAUTH_EXCHANGE_FAILED');
    }

    const userRes = await fetch('https://kapi.kakao.com/v2/user/me', {
      headers: { Authorization: `Bearer ${tokenJson.access_token}` },
    });
    if (!userRes.ok) {
      throw new ExternalServiceError('OAUTH_USERINFO_FAILED', 'Failed to fetch Kakao user profile.');
    }
    const data = (await userRes.json()) as {
      id?: number | string;
      kakao_account?: {
        email?: string;
        is_email_valid?: boolean;
        is_email_verified?: boolean;
        profile?: { nickname?: string };
      };
      properties?: { nickname?: string };
    };
    if (!data.id) {
      throw new UnauthorizedError('Kakao profile missing id.', 'OAUTH_EXCHANGE_FAILED');
    }
    const acc = data.kakao_account;
    const rawEmail = acc?.email?.trim().toLowerCase() || null;
    const emailVerified = Boolean(
      rawEmail && acc?.is_email_verified === true && acc?.is_email_valid === true,
    );
    const name =
      acc?.profile?.nickname?.trim() ||
      data.properties?.nickname?.trim() ||
      rawEmail ||
      `Kakao ${data.id}`;

    return {
      provider: 'kakao',
      providerUserId: String(data.id),
      email: rawEmail,
      emailVerified,
      name,
    };
  }
}

export class FakeOAuthAdapter implements OAuthPort {
  private readonly profiles = new Map<string, OAuthUserProfile>();
  private readonly redirectUris: Record<OAuthProvider, string>;

  constructor(
    redirectUris: Partial<Record<OAuthProvider, string>> = {},
    initialProfiles: Record<string, OAuthUserProfile> = {},
  ) {
    this.redirectUris = {
      google: redirectUris.google ?? 'http://localhost:5174/auth/callback/google',
      kakao: redirectUris.kakao ?? 'http://localhost:5174/auth/callback/kakao',
    };
    for (const [code, profile] of Object.entries(initialProfiles)) {
      this.profiles.set(code, profile);
    }
  }

  registerCode(code: string, profile: OAuthUserProfile): void {
    this.profiles.set(code, profile);
  }

  isConfigured(): boolean {
    return true;
  }

  getAllowedRedirectUri(provider: OAuthProvider): string {
    return this.redirectUris[provider];
  }

  buildAuthorizeUrl(provider: OAuthProvider, redirectUri: string, state: string): string {
    const base =
      provider === 'google'
        ? 'https://accounts.google.com/o/oauth2/v2/auth'
        : 'https://kauth.kakao.com/oauth/authorize';
    const params = new URLSearchParams({
      client_id: `fake-${provider}-client`,
      redirect_uri: redirectUri,
      response_type: 'code',
      state,
    });
    return `${base}?${params.toString()}`;
  }

  async exchangeCode(provider: OAuthProvider, code: string): Promise<OAuthUserProfile> {
    const profile = this.profiles.get(code);
    if (!profile || profile.provider !== provider) {
      throw new UnauthorizedError('Invalid authorization code.', 'OAUTH_EXCHANGE_FAILED');
    }
    return profile;
  }
}
