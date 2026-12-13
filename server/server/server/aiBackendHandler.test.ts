import { describe, it, expect } from 'vitest';
import { generateKeyPairSync, createSign } from 'crypto';
import { verifyFirebaseIdToken, type SigningKey } from './aiBackendHandler';

// These tests cover the check that stands between an anonymous caller and the
// owner's paid Gemini quota. They sign real tokens with a throwaway RSA key, so
// they exercise the same code path a Firebase ID token takes.

const PROJECT_ID = 'studypilot-test';

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const publicJwk = publicKey.export({ format: 'jwk' }) as { kty: string; n: string; e: string };
const SIGNING_KEY: SigningKey = { kid: 'test-kid', kty: 'RSA', n: publicJwk.n, e: publicJwk.e };
const OTHER = generateKeyPairSync('rsa', { modulusLength: 2048 });

const b64url = (value: Buffer | string): string => Buffer.from(value).toString('base64url');
const getKeys = async (): Promise<SigningKey[]> => [SIGNING_KEY];

interface Claims {
  sub?: string;
  aud?: string;
  iss?: string;
  iat?: number;
  exp?: number;
  [key: string]: unknown;
}

function sign(header: Record<string, unknown>, payload: Claims, key = privateKey): string {
  const signingInput = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const signer = createSign('RSA-SHA256');
  signer.update(signingInput);
  return `${signingInput}.${signer.sign(key).toString('base64url')}`;
}

function makeToken(claims: Claims = {}, headerExtra: Record<string, unknown> = {}, key = privateKey): string {
  const now = Math.floor(Date.now() / 1000);
  return sign(
    { alg: 'RS256', kid: 'test-kid', typ: 'JWT', ...headerExtra },
    {
      sub: 'uid-123',
      aud: PROJECT_ID,
      iss: `https://securetoken.google.com/${PROJECT_ID}`,
      iat: now - 10,
      exp: now + 3600,
      ...claims,
    },
    key
  );
}

describe('verifyFirebaseIdToken', () => {
  it('accepts a correctly signed token and returns the account id', async () => {
    const result = await verifyFirebaseIdToken(makeToken(), PROJECT_ID, getKeys);
    expect(result).toEqual({ ok: true, uid: 'uid-123' });
  });

  it('rejects a payload edited after signing', async () => {
    const token = makeToken();
    const [rawHeader, , rawSignature] = token.split('.');
    const forgedPayload = b64url(
      JSON.stringify({
        sub: 'someone-else',
        aud: PROJECT_ID,
        iss: `https://securetoken.google.com/${PROJECT_ID}`,
        iat: Math.floor(Date.now() / 1000) - 10,
        exp: Math.floor(Date.now() / 1000) + 3600,
      })
    );
    const result = await verifyFirebaseIdToken(`${rawHeader}.${forgedPayload}.${rawSignature}`, PROJECT_ID, getKeys);
    expect(result).toEqual({ ok: false, reason: 'bad signature' });
  });

  it('rejects a token signed by a different key', async () => {
    const result = await verifyFirebaseIdToken(makeToken({}, {}, OTHER.privateKey), PROJECT_ID, getKeys);
    expect(result).toEqual({ ok: false, reason: 'bad signature' });
  });

  it('rejects a token minted for another project', async () => {
    const result = await verifyFirebaseIdToken(makeToken({ aud: 'someone-elses-app' }), PROJECT_ID, getKeys);
    expect(result).toEqual({ ok: false, reason: 'wrong audience' });
  });

  it('rejects a token whose issuer is not this project', async () => {
    const result = await verifyFirebaseIdToken(
      makeToken({ iss: 'https://securetoken.google.com/someone-elses-app' }),
      PROJECT_ID,
      getKeys
    );
    expect(result).toEqual({ ok: false, reason: 'wrong issuer' });
  });

  it('rejects an expired token', async () => {
    const now = Math.floor(Date.now() / 1000);
    const result = await verifyFirebaseIdToken(makeToken({ iat: now - 7200, exp: now - 60 }), PROJECT_ID, getKeys);
    expect(result).toEqual({ ok: false, reason: 'token expired' });
  });

  it('rejects an unsigned token', async () => {
    const unsigned = `${b64url(JSON.stringify({ alg: 'none', kid: 'test-kid' }))}.${b64url(JSON.stringify({ sub: 'uid-123' }))}.`;
    const result = await verifyFirebaseIdToken(unsigned, PROJECT_ID, getKeys);
    expect(result.ok).toBe(false);
  });

  it('rejects a token with an unknown key id', async () => {
    const result = await verifyFirebaseIdToken(makeToken({}, { kid: 'not-a-real-kid' }), PROJECT_ID, getKeys);
    expect(result).toEqual({ ok: false, reason: 'unknown signing key' });
  });

  it('rejects a token with no subject', async () => {
    const result = await verifyFirebaseIdToken(makeToken({ sub: '' }), PROJECT_ID, getKeys);
    expect(result).toEqual({ ok: false, reason: 'missing subject' });
  });

  it('rejects garbage and short tokens', async () => {
    expect((await verifyFirebaseIdToken('abc', PROJECT_ID, getKeys)).ok).toBe(false);
    expect((await verifyFirebaseIdToken('a.b.c', PROJECT_ID, getKeys)).ok).toBe(false);
    expect((await verifyFirebaseIdToken('', PROJECT_ID, getKeys)).ok).toBe(false);
  });
});
