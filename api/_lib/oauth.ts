/**
 * OAuth 2.1 token validation for the MCP Resource Server.
 *
 * The remote MCP server is an OAuth Resource Server (MCP auth spec, rev
 * 2025-11-25); Auth0 is the Authorization Server. A Claude client that went
 * through the OAuth flow sends an Auth0-issued JWT access token. We verify it
 * against Auth0's JWKS and, crucially, check the token `aud` matches THIS server
 * (RFC 8707 resource-indicator binding) so a token minted for something else is
 * rejected.
 *
 * OAuth is active only when BOTH AUTH0_ISSUER and MCP_AUDIENCE are configured.
 * Until then the server behaves exactly as before (Bearer header = raw API key),
 * so the code can ship ahead of the Auth0 tenant setup.
 */
import { createRemoteJWKSet, jwtVerify } from "jose";

export interface OAuthConfig {
  issuer: string;
  audience: string;
}

export function oauthConfig(): OAuthConfig | null {
  const issuer = process.env.AUTH0_ISSUER;
  const audience = process.env.MCP_AUDIENCE;
  return issuer && audience ? { issuer, audience } : null;
}

// One JWKS set per warm lambda; keyed by issuer so a config change re-fetches.
let cachedIssuer: string | null = null;
let cachedJwks: ReturnType<typeof createRemoteJWKSet> | null = null;

function jwksFor(issuer: string) {
  if (!cachedJwks || cachedIssuer !== issuer) {
    const base = issuer.replace(/\/+$/, "");
    cachedJwks = createRemoteJWKSet(new URL(`${base}/.well-known/jwks.json`));
    cachedIssuer = issuer;
  }
  return cachedJwks;
}

/** A raw ScrapeUnblocker key is a single opaque string; a JWT has three
 * dot-separated segments. This lets the Bearer header carry either. */
export function looksLikeJwt(token: string): boolean {
  return token.split(".").length === 3;
}

export interface VerifiedToken {
  sub?: string;
  /** Set only when the token also says the address is verified. */
  email?: string;
  /** The token names an address but does not say it is verified. */
  unverifiedEmail?: boolean;
}

/**
 * The email a token vouches for. Anyone can sign up with a password under someone else's
 * address, and the key is looked up by address, so an address counts only when the token
 * carries `true` in the matching verified claim: `<MCP_EMAIL_CLAIM>_verified` (or
 * MCP_EMAIL_VERIFIED_CLAIM) next to the namespaced claim, `email_verified` next to `email`.
 */
export function emailFromClaims(
  payload: Record<string, unknown>,
  emailClaim: string | undefined = process.env.MCP_EMAIL_CLAIM,
  verifiedClaim: string | undefined = process.env.MCP_EMAIL_VERIFIED_CLAIM,
): { email?: string; unverifiedEmail?: boolean } {
  let email: unknown;
  let verified: unknown;
  if (emailClaim && typeof payload[emailClaim] === "string" && payload[emailClaim]) {
    email = payload[emailClaim];
    verified = payload[verifiedClaim || `${emailClaim}_verified`];
  } else if (typeof payload.email === "string" && payload.email) {
    email = payload.email;
    verified = payload.email_verified;
  }
  if (typeof email !== "string") return {};
  return verified === true ? { email } : { unverifiedEmail: true };
}

/**
 * Verify an Auth0 access token and pull the user's verified email (emailFromClaims).
 * Returns null on any failure (bad signature, wrong issuer/audience, expired, no
 * OAuth configured).
 */
export async function verifyAccessToken(token: string): Promise<VerifiedToken | null> {
  const cfg = oauthConfig();
  if (!cfg) return null;
  try {
    const { payload } = await jwtVerify(token, jwksFor(cfg.issuer), {
      issuer: cfg.issuer,
      audience: cfg.audience,
    });
    return {
      sub: typeof payload.sub === "string" ? payload.sub : undefined,
      ...emailFromClaims(payload),
    };
  } catch {
    return null;
  }
}

/** RFC 6750 WWW-Authenticate value pointing Claude at our protected-resource
 * metadata so it can discover the Authorization Server. */
export function wwwAuthenticate(resourceMetadataUrl: string, error?: string): string {
  const parts = [`Bearer resource_metadata="${resourceMetadataUrl}"`];
  if (error) parts.push(`error="${error}"`);
  parts.push(`scope="mcp:use"`);
  return parts.join(", ");
}
