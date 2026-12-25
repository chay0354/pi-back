'use strict';

/**
 * Disconnects "Sign in with Apple" when an account is deleted (App Store
 * guideline 5.1.1(v)). Needs three server settings made from a Sign in with
 * Apple key: APPLE_TEAM_ID, APPLE_KEY_ID and APPLE_PRIVATE_KEY (the .p8 text).
 */
function appleRevokeConfig() {
  const teamId = String(process.env.APPLE_TEAM_ID || '').trim();
  const keyId = String(process.env.APPLE_KEY_ID || '').trim();
  const privateKey = String(process.env.APPLE_PRIVATE_KEY || '')
    .replace(/\\n/g, '\n')
    .trim();
  return teamId && keyId && privateKey ? {teamId, keyId, privateKey} : null;
}

async function applePost(path, params) {
  const res = await fetch(`https://appleid.apple.com/auth/${path}`, {
    method: 'POST',
    headers: {'Content-Type': 'application/x-www-form-urlencoded'},
    body: new URLSearchParams(params).toString(),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Apple ${path} ${res.status}: ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : {};
}

/** Returns true when Apple confirmed the revocation. Never throws. */
async function revokeAppleSignIn({authorizationCode, clientId}) {
  const config = appleRevokeConfig();
  if (!config) {
    console.warn('[apple-revoke] skipped: APPLE_TEAM_ID / APPLE_KEY_ID / APPLE_PRIVATE_KEY missing');
    return false;
  }
  if (!authorizationCode || !clientId) return false;
  try {
    const {SignJWT, importPKCS8} = await import('jose');
    const key = await importPKCS8(config.privateKey, 'ES256');
    const clientSecret = await new SignJWT({})
      .setProtectedHeader({alg: 'ES256', kid: config.keyId})
      .setIssuer(config.teamId)
      .setSubject(clientId)
      .setAudience('https://appleid.apple.com')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(key);
    const tokens = await applePost('token', {
      client_id: clientId,
      client_secret: clientSecret,
      code: authorizationCode,
      grant_type: 'authorization_code',
    });
    const token = tokens.refresh_token || tokens.access_token;
    if (!token) return false;
    await applePost('revoke', {
      client_id: clientId,
      client_secret: clientSecret,
      token,
      token_type_hint: tokens.refresh_token ? 'refresh_token' : 'access_token',
    });
    return true;
  } catch (err) {
    console.warn('[apple-revoke]', err.message);
    return false;
  }
}

module.exports = {revokeAppleSignIn, appleRevokeConfig};
