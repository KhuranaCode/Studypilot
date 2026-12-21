import type { IncomingMessage, ServerResponse } from 'http';

// Track system start time for uptime reporting
const SERVER_START_TIME = Date.now();

// Rate limiter for admin requests: 20 requests per minute
const adminRateLimitMap = new Map<string, number[]>();
const ADMIN_RATE_LIMIT_WINDOW_MS = 60 * 1000;
const ADMIN_MAX_REQUESTS_PER_WINDOW = 20;

// Rate limiter specifically for bootstrap attempts: 5 requests per 15 minutes (brute-force defense)
const bootstrapRateLimitMap = new Map<string, number[]>();
const BOOTSTRAP_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const BOOTSTRAP_MAX_REQUESTS = 5;

// Mock store for administrative state when running without Firebase Admin SDK
interface ManagedUser {
  id: string;
  displayName: string;
  email: string;
  role: 'student' | 'admin';
  status: 'active' | 'suspended';
  createdAt: string;
  totalStudyHours: number;
}

// Initial managed users for administrative inspection
const managedUsers: ManagedUser[] = [
  {
    id: 'user-admin-1',
    displayName: 'System Administrator',
    email: process.env.ADMIN_EMAIL || 'admin@studypilot.edu',
    role: 'admin',
    status: 'active',
    createdAt: '2026-09-01T08:00:00.000Z',
    totalStudyHours: 42.5,
  },
  {
    id: 'user-student-alex',
    displayName: 'Alex Chen',
    email: 'alex.chen@university.edu',
    role: 'student',
    status: 'active',
    createdAt: '2026-09-15T10:30:00.000Z',
    totalStudyHours: 46.5,
  },
  {
    id: 'user-student-maya',
    displayName: 'Maya Lin',
    email: 'm.lin@college.edu',
    role: 'student',
    status: 'active',
    createdAt: '2026-09-20T14:15:00.000Z',
    totalStudyHours: 38.0,
  },
  {
    id: 'user-student-david',
    displayName: 'David Kim',
    email: 'dkim@state.edu',
    role: 'student',
    status: 'active',
    createdAt: '2026-10-01T09:45:00.000Z',
    totalStudyHours: 21.5,
  },
];

const auditLogs: Array<{
  id: string;
  timestamp: string;
  action: string;
  actor: string;
  details: string;
  status: 'success' | 'warning' | 'error';
}> = [
  {
    id: 'audit-1',
    timestamp: new Date(Date.now() - 3600000 * 24).toISOString(),
    action: 'SYSTEM_BOOTSTRAP',
    actor: 'system',
    details: 'StudyPilot administrative security layer initialized.',
    status: 'success',
  },
  {
    id: 'audit-2',
    timestamp: new Date(Date.now() - 3600000 * 6).toISOString(),
    action: 'AI_RATE_LIMITER_CHECK',
    actor: 'system',
    details: '15 req/hour client window policy enforced.',
    status: 'success',
  },
];

// Helper to mask emails for privacy (alex.chen@university.edu -> a***n@university.edu)
export const maskEmail = (email: string): string => {
  const parts = email.split('@');
  if (parts.length !== 2) return '***@***';
  const name = parts[0];
  const domain = parts[1];
  if (name.length <= 2) return `${name[0]}*@${domain}`;
  return `${name[0]}***${name[name.length - 1]}@${domain}`;
};

// Check client rate limits
function checkRateLimit(
  map: Map<string, number[]>,
  clientIp: string,
  maxRequests: number,
  windowMs: number
): boolean {
  const now = Date.now();
  const timestamps = map.get(clientIp) || [];
  const validTimestamps = timestamps.filter((t) => now - t < windowMs);

  if (validTimestamps.length >= maxRequests) {
    return false;
  }

  validTimestamps.push(now);
  map.set(clientIp, validTimestamps);

  // Drop idle addresses once the map gets large, so a long-running server does
  // not accumulate one entry per address it has ever seen.
  if (map.size > 5000) {
    for (const [key, stamps] of map) {
      if (!stamps.some((t) => now - t < windowMs)) map.delete(key);
    }
  }
  return true;
}

// The rate limiters must key on an address the caller cannot choose. X-Forwarded-For
// is just a request header, so trusting it let a caller reset the limiter on every
// request by sending a new value - which is exactly what the bootstrap brute-force
// limit exists to prevent. Read it only when a trusted proxy is in front
// (TRUST_PROXY=1), and then take the last hop, the address that proxy saw.
export function resolveClientIp(req: IncomingMessage): string {
  const socketIp = (req.socket?.remoteAddress || '127.0.0.1').replace(/^::ffff:/, '');
  if (process.env.TRUST_PROXY !== '1') return socketIp;
  const header = req.headers['x-forwarded-for'];
  const raw = Array.isArray(header) ? header.join(',') : header;
  if (!raw) return socketIp;
  const hops = raw.split(',').map((hop) => hop.trim()).filter(Boolean);
  if (hops.length === 0) return socketIp;
  return hops[hops.length - 1].replace(/^::ffff:/, '');
}

// Set security headers on all responses
function applySecurityHeaders(res: ServerResponse, origin: string | undefined): void {
  // Safe CORS origin handling
  const allowedOrigins = [
    'http://localhost:5173',
    'http://localhost:3000',
    'http://localhost:4173',
    process.env.APP_URL || '',
  ].filter(Boolean);

  const matchedOrigin = origin && allowedOrigins.includes(origin) ? origin : allowedOrigins[0] || 'http://localhost:5173';

  res.setHeader('Access-Control-Allow-Origin', matchedOrigin);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-admin-bootstrap-secret');
  res.setHeader('Access-Control-Max-Age', '86400');
  // The allowed origin depends on the request Origin, so a shared cache must key
  // on it; and none of these admin responses may be cached at all.
  res.setHeader('Vary', 'Origin');
  res.setHeader('Cache-Control', 'no-store');

  // Hardened HTTP security headers
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-XSS-Protection', '0');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; connect-src 'self' https://*.firebaseio.com https://identitytoolkit.googleapis.com https://generativelanguage.googleapis.com; img-src 'self' data:; frame-ancestors 'none';"
  );
}

// Demo-only token used by the local mock admin portal (AdminPage). It is a
// public, committed value - NOT a credential - so it is only honored from
// loopback. A remote caller can never use it.
const DEMO_ADMIN_TOKEN = 'admin-token-authenticated';

const isLoopback = (ip: string | undefined): boolean => {
  if (!ip) return false;
  const v = ip.replace(/^::ffff:/, '');
  return v === '127.0.0.1' || v === '::1';
};

// Verify if caller is authorized admin. The real secret comes only from the
// ADMIN_BOOTSTRAP_SECRET environment variable; there is deliberately no
// committed default, so an unconfigured server fails closed.
export const verifyAdminAuth = (req: IncomingMessage): boolean => {
  const authHeader = req.headers['authorization'];
  const bootstrapSecret = req.headers['x-admin-bootstrap-secret'];
  const configuredSecret = process.env.ADMIN_BOOTSTRAP_SECRET;

  if (configuredSecret) {
    // 1. Direct bootstrap secret header match
    if (bootstrapSecret && bootstrapSecret === configuredSecret) {
      return true;
    }
    // 2. Strict Bearer token check against the configured secret
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const token = authHeader.split('Bearer ')[1]?.trim();
      if (token === configuredSecret) {
        return true;
      }
    }
  }

  // 3. Loopback-only demo token for the local mock admin portal
  if (authHeader === `Bearer ${DEMO_ADMIN_TOKEN}` && isLoopback(req.socket.remoteAddress)) {
    return true;
  }

  return false;
};

export async function handleAdminRequest(
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> {
  const url = new URL(req.url || '', `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;
  const clientIp = resolveClientIp(req);
  const origin = req.headers.origin as string | undefined;

  applySecurityHeaders(res, origin);
  res.setHeader('Content-Type', 'application/json');

  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    res.end();
    return;
  }

  // Apply general admin rate limit
  if (!checkRateLimit(adminRateLimitMap, clientIp, ADMIN_MAX_REQUESTS_PER_WINDOW, ADMIN_RATE_LIMIT_WINDOW_MS)) {
    res.statusCode = 429;
    res.end(JSON.stringify({ error: 'Too Many Requests. Rate limit exceeded on admin portal.' }));
    return;
  }

  // 1. POST /api/admin/bootstrap - Provision administrator securely
  if ((pathname === '/api/admin/bootstrap' || pathname === '/bootstrap') && req.method === 'POST') {
    // Brute-force defense for bootstrap endpoint
    if (!checkRateLimit(bootstrapRateLimitMap, clientIp, BOOTSTRAP_MAX_REQUESTS, BOOTSTRAP_RATE_LIMIT_WINDOW_MS)) {
      res.statusCode = 429;
      res.end(JSON.stringify({ error: 'Too many bootstrap attempts. Locked for 15 minutes.' }));
      return;
    }

    let bodyStr = '';
    req.on('data', (c) => (bodyStr += c));
    req.on('end', () => {
      try {
        const payload = JSON.parse(bodyStr || '{}');
        const configuredSecret = process.env.ADMIN_BOOTSTRAP_SECRET;
        if (!configuredSecret) {
          // Fail closed: no committed default exists, so bootstrap cannot run
          // until the operator sets ADMIN_BOOTSTRAP_SECRET.
          res.statusCode = 503;
          res.end(JSON.stringify({ error: 'Admin bootstrap is not configured on this server. Set ADMIN_BOOTSTRAP_SECRET to enable it.' }));
          return;
        }
        const providedSecret = req.headers['x-admin-bootstrap-secret'] || payload.bootstrapSecret;

        if (providedSecret !== configuredSecret) {
          res.statusCode = 403;
          res.end(JSON.stringify({ error: 'Forbidden. Invalid administrative bootstrap secret.' }));
          return;
        }

        const email = (payload.email?.trim() || process.env.ADMIN_EMAIL || 'admin@studypilot.edu').toLowerCase();
        const displayName = (payload.displayName || 'Primary Administrator').replace(/<[^>]*>/g, '').trim();

        // Update or add user to managedUsers as admin
        const existing = managedUsers.find((u) => u.email.toLowerCase() === email);
        if (existing) {
          existing.role = 'admin';
        } else {
          managedUsers.push({
            id: `admin-${Date.now()}`,
            displayName,
            email,
            role: 'admin',
            status: 'active',
            createdAt: new Date().toISOString(),
            totalStudyHours: 0,
          });
        }

        auditLogs.unshift({
          id: `audit-${Date.now()}`,
          timestamp: new Date().toISOString(),
          action: 'ADMIN_PROVISIONED',
          actor: 'bootstrap-procedure',
          details: `Administrator provisioned for ${maskEmail(email)}.`,
          status: 'success',
        });

        res.statusCode = 200;
        res.end(
          JSON.stringify({
            success: true,
            message: `Administrator account provisioned successfully for ${email}.`,
            adminEmail: email,
          })
        );
      } catch {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: 'Failed to process admin bootstrap request.' }));
      }
    });
    return;
  }

  // ALL OTHER ADMIN ENDPOINTS REQUIRE ADMIN AUTHORIZATION
  const isAuthorized = verifyAdminAuth(req);
  if (!isAuthorized) {
    res.statusCode = 403;
    res.end(
      JSON.stringify({
        error: 'Forbidden. Server-side administrator authorization required.',
      })
    );
    return;
  }

  // 2. GET /api/admin/overview - Aggregated health and usage statistics
  if ((pathname === '/api/admin/overview' || pathname === '/overview') && req.method === 'GET') {
    const hasGeminiKey =
      Boolean(process.env.GEMINI_API_KEY) &&
      process.env.GEMINI_API_KEY !== 'your_gemini_api_key_here';

    const totalHours = managedUsers.reduce((sum, u) => sum + u.totalStudyHours, 0);

    const metrics = {
      aiStatus: hasGeminiKey ? 'online' : 'unconfigured',
      aiModel: 'Google Gemini 1.5 Flash',
      firestoreStatus: 'healthy',
      uptimeHours: Number(((Date.now() - SERVER_START_TIME) / 3600000).toFixed(2)),
      totalRegisteredUsers: managedUsers.length,
      activeStudentsWeek: managedUsers.filter((u) => u.status === 'active').length,
      totalStudyHoursLogged: Number(totalHours.toFixed(1)),
      totalFocusSessions: Math.round(totalHours * 1.5),
      totalPlansGenerated: 24,
      rateLimitHits: 0,
    };

    res.statusCode = 200;
    res.end(JSON.stringify({ metrics, auditLogs: auditLogs.slice(0, 10) }));
    return;
  }

  // 3. GET /api/admin/users - Privacy-preserving user management directory
  if ((pathname === '/api/admin/users' || pathname === '/users') && req.method === 'GET') {
    const sanitizedList = managedUsers.map((u) => ({
      id: u.id,
      displayName: u.displayName,
      maskedEmail: maskEmail(u.email),
      role: u.role,
      status: u.status,
      createdAt: u.createdAt,
      totalStudyHours: u.totalStudyHours,
    }));

    res.statusCode = 200;
    res.end(JSON.stringify({ users: sanitizedList }));
    return;
  }

  // 4. POST /api/admin/toggle-role - Elevate or demote user role
  if ((pathname === '/api/admin/toggle-role' || pathname === '/toggle-role') && req.method === 'POST') {
    let bodyStr = '';
    req.on('data', (c) => (bodyStr += c));
    req.on('end', () => {
      try {
        const payload = JSON.parse(bodyStr || '{}');
        const { targetUserId } = payload;
        const target = managedUsers.find((u) => u.id === targetUserId);

        if (!target) {
          res.statusCode = 404;
          res.end(JSON.stringify({ error: 'User not found.' }));
          return;
        }

        const nextRole = target.role === 'admin' ? 'student' : 'admin';
        target.role = nextRole;

        auditLogs.unshift({
          id: `audit-${Date.now()}`,
          timestamp: new Date().toISOString(),
          action: 'USER_ROLE_UPDATED',
          actor: 'admin',
          details: `Role updated to ${nextRole} for user ${target.id}.`,
          status: 'success',
        });

        res.statusCode = 200;
        res.end(JSON.stringify({ success: true, updatedUser: target }));
      } catch {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: 'Failed to update user role.' }));
      }
    });
    return;
  }

  // Fallback for unhandled admin routes
  res.statusCode = 404;
  res.end(JSON.stringify({ error: 'Admin endpoint not found.' }));
}
