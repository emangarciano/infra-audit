const algorithm = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' };
let keySet;

async function findKey(issuer, kid) {
  const now = Date.now();
  if (!keySet || keySet.issuer !== issuer || keySet.expires <= now) {
    const response = await fetch(new URL('/cdn-cgi/access/certs', issuer), {
      cf: { cacheEverything: true, cacheTtl: 60 },
    });
    if (!response.ok) return null;
    const { keys } = await response.json();
    if (!Array.isArray(keys)) return null;
    keySet = { issuer, keys, expires: now + 60_000 };
  }
  return keySet.keys.find((key) => key.kid === kid && key.kty === 'RSA' && key.alg === 'RS256');
}

export async function verifyAccess(request, issuer, audience, report = () => {}) {
  const cookie = request.headers.get('cookie')?.split(';').map((value) => value.trim())
    .find((value) => value.startsWith('CF_Authorization='));
  const token = request.headers.get('cf-access-jwt-assertion') ?? cookie?.slice('CF_Authorization='.length);
  if (!issuer || !audience || !token || token.length > 16384) { report('missing'); return false; }
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some((part) => !/^[A-Za-z0-9_-]+$/.test(part))) { report('format'); return false; }
  const [headerSegment, payloadSegment, signature] = parts;
  try {
    const header = JSON.parse(Buffer.from(headerSegment, 'base64url'));
    const payload = JSON.parse(Buffer.from(payloadSegment, 'base64url'));
    const now = Date.now() / 1000;
    if (header.alg !== 'RS256' || typeof header.kid !== 'string' ||
        !Number.isFinite(payload.exp) || payload.exp <= now ||
        (payload.nbf !== undefined && (!Number.isFinite(payload.nbf) || payload.nbf > now))) { report('claims'); return false; }
    if(payload.iss !== issuer) { report('issuer'); return false; }
    const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!audiences.includes(audience)) { report('audience'); return false; }
    const jwk = await findKey(issuer, header.kid);
    if (!jwk) { report('key'); return false; }
    const key = await crypto.subtle.importKey('jwk', jwk, algorithm, false, ['verify']);
    const verified = await crypto.subtle.verify(algorithm, key, Buffer.from(signature, 'base64url'),
      Buffer.from(headerSegment + '.' + payloadSegment));
    if (!verified) report('signature');
    return verified;
  } catch {
    report('verification-error');
    return false;
  }
}
