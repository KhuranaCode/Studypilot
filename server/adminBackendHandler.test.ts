import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'http';
import { EventEmitter } from 'events';
import { verifyAdminAuth, resolveClientIp, handleAdminRequest } from './adminBackendHandler';

const SECRET = 'test-secret-123';

function mockReq(opts: { ip?: string; auth?: string; bootstrap?: string }): IncomingMessage {
  const headers: Record<string, string> = {};
  if (opts.auth) headers['authorization'] = opts.auth;
  if (opts.bootstrap) headers['x-admin-bootstrap-secret'] = opts.bootstrap;
  return { headers, socket: { remoteAddress: opts.ip } } as unknown as IncomingMessage;
}

describe('verifyAdminAuth', () => {
  beforeEach(() => { process.env.ADMIN_BOOTSTRAP_SECRET = SECRET; });
  afterEach(() => { delete process.env.ADMIN_BOOTSTRAP_SECRET; });

  it('accepts the configured secret via the bootstrap header from any address', () => {
    expect(verifyAdminAuth(mockReq({ ip: '203.0.113.9', bootstrap: SECRET }))).toBe(true);
  });

  it('accepts the configured secret as a Bearer token from any address', () => {
    expect(verifyAdminAuth(mockReq({ ip: '203.0.113.9', auth: `Bearer ${SECRET}` }))).toBe(true);
  });

  it('rejects a wrong secret', () => {
    expect(verifyAdminAuth(mockReq({ ip: '127.0.0.1', bootstrap: 'wrong' }))).toBe(false);
    expect(verifyAdminAuth(mockReq({ ip: '203.0.113.9', auth: 'Bearer wrong' }))).toBe(false);
  });

  it('honours the public demo token only from loopback', () => {
    const demo = 'Bearer admin-token-authenticated';
    expect(verifyAdminAuth(mockReq({ ip: '127.0.0.1', auth: demo }))).toBe(true);
    expect(verifyAdminAuth(mockReq({ ip: '::1', auth: demo }))).toBe(true);
    expect(verifyAdminAuth(mockReq({ ip: '::ffff:127.0.0.1', auth: demo }))).toBe(true);
  });

  it('refuses the public demo token from any remote address', () => {
    const demo = 'Bearer admin-token-authenticated';
    expect(verifyAdminAuth(mockReq({ ip: '203.0.113.9', auth: demo }))).toBe(false);
    expect(verifyAdminAuth(mockReq({ ip: '10.0.0.5', auth: demo }))).toBe(false);
    expect(verifyAdminAuth(mockReq({ ip: undefined, auth: demo }))).toBe(false);
  });

  it('fails closed with no configured secret - the old committed default no longer works', () => {
    delete process.env.ADMIN_BOOTSTRAP_SECRET;
    expect(
      verifyAdminAuth(mockReq({ ip: '203.0.113.9', bootstrap: 'studypilot_admin_secure_secret_2026' }))
    ).toBe(false);
    expect(
      verifyAdminAuth(mockReq({ ip: '203.0.113.9', auth: 'Bearer studypilot_admin_secure_secret_2026' }))
    ).toBe(false);
  });
});

describe('resolveClientIp', () => {
  afterEach(() => { delete process.env.TRUST_PROXY; });

  const withHeader = (ip: string | undefined, xff: string) =>
    ({ headers: { 'x-forwarded-for': xff }, socket: { remoteAddress: ip } }) as unknown as IncomingMessage;

  it('uses the socket address and ignores a caller-supplied X-Forwarded-For', () => {
    expect(resolveClientIp(withHeader('203.0.113.7', '1.2.3.4'))).toBe('203.0.113.7');
    expect(resolveClientIp(withHeader('203.0.113.7', '9.9.9.9'))).toBe('203.0.113.7');
  });

  it('reads the last hop only when a trusted proxy is configured', () => {
    process.env.TRUST_PROXY = '1';
    expect(resolveClientIp(withHeader('10.0.0.2', '198.51.100.4, 10.0.0.2'))).toBe('10.0.0.2');
    expect(resolveClientIp(withHeader('10.0.0.2', '198.51.100.4'))).toBe('198.51.100.4');
  });

  it('falls back to the socket when the header is absent and strips IPv6-mapped prefixes', () => {
    process.env.TRUST_PROXY = '1';
    expect(resolveClientIp(withHeader('::ffff:203.0.113.7', ''))).toBe('203.0.113.7');
    expect(resolveClientIp(withHeader('::ffff:203.0.113.9', '1.1.1.1, ::ffff:203.0.113.9'))).toBe('203.0.113.9');
  });
});

describe('admin rate limiting cannot be reset with a header', () => {
  const SECRET = 'bootstrap-secret-for-tests';

  beforeEach(() => { process.env.ADMIN_BOOTSTRAP_SECRET = SECRET; });
  afterEach(() => { delete process.env.ADMIN_BOOTSTRAP_SECRET; delete process.env.TRUST_PROXY; });

  function bootstrapReq(socketIp: string, xff: string): IncomingMessage {
    const req = Object.assign(new EventEmitter(), {
      method: 'POST',
      url: '/api/admin/bootstrap',
      headers: { 'x-forwarded-for': xff, 'x-admin-bootstrap-secret': 'wrong-guess' },
      socket: { remoteAddress: socketIp },
    });
    setTimeout(() => { req.emit('data', Buffer.from('{}')); req.emit('end'); }, 0);
    return req as unknown as IncomingMessage;
  }

  type CapturedResponse = ServerResponse & { body: string };
  function res(): CapturedResponse {
    const response = {
      statusCode: 0,
      body: '',
      setHeader() {},
      end(chunk?: string) { response.body = chunk || ''; },
    };
    return response as unknown as CapturedResponse;
  }

  it('locks out after five bootstrap attempts even when every request carries a new X-Forwarded-For', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      const response = res();
      await handleAdminRequest(bootstrapReq('203.0.113.55', `198.51.100.${i + 1}`), response);
      await new Promise((r) => setTimeout(r, 5));
      statuses.push(response.statusCode);
    }
    expect(statuses.slice(0, 5)).toEqual([403, 403, 403, 403, 403]);
    expect(statuses[5]).toBe(429);
  });
});
