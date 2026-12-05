// Cycle encrypted-backup store (Cloudflare Worker + D1).
//
// Holds only ciphertext it cannot read. A client proves ownership of a locker
// with a 256-bit bearer token derived on the phone from the recovery code; the
// locker id is SHA-256(token), so the database never contains anything that
// opens a locker. One row per UTC day a locker was written, newest KEEP_DAYS kept.

const ALLOWED_ORIGINS = new Set([
  'https://tobycoad.github.io',
  'http://localhost:5610'
]);
const MAX_BYTES = 512 * 1024;
const KEEP_DAYS = 7;
const MAX_ROWS = 50000;
const WRITES_PER_MINUTE = 20;
const MAGIC = [0x43, 0x59, 0x42, 0x31]; // "CYB1"

let schemaReady = null;
function ensureSchema(env) {
  if (!schemaReady) {
    schemaReady = env.DB.prepare(
      'CREATE TABLE IF NOT EXISTS backups (' +
      'id TEXT NOT NULL, day TEXT NOT NULL, data BLOB NOT NULL, ' +
      'bytes INTEGER NOT NULL, updated_at INTEGER NOT NULL, ' +
      'PRIMARY KEY (id, day))'
    ).run().catch((err) => { schemaReady = null; throw err; });
  }
  return schemaReady;
}

async function sha256Hex(str) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Best-effort write throttle. Per isolate, so it is a speed bump, not a wall.
const hits = new Map();
function throttled(ip) {
  const now = Date.now();
  if (hits.size > 5000) hits.clear();
  const h = hits.get(ip);
  if (!h || now - h.start > 60000) {
    hits.set(ip, { start: now, count: 1 });
    return false;
  }
  h.count += 1;
  return h.count > WRITES_PER_MINUTE;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin') || '';
    const allowed = ALLOWED_ORIGINS.has(origin);
    const base = { 'Cache-Control': 'no-store' };
    if (allowed) {
      Object.assign(base, {
        'Access-Control-Allow-Origin': origin,
        'Access-Control-Allow-Methods': 'GET, PUT, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type',
        'Access-Control-Expose-Headers': 'X-Backup-Day, X-Backup-Updated',
        'Access-Control-Max-Age': '86400',
        'Vary': 'Origin'
      });
    }
    const json = (status, body) => new Response(JSON.stringify(body), {
      status,
      headers: Object.assign({ 'Content-Type': 'application/json' }, base)
    });

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: allowed ? 204 : 403, headers: base });
    }
    if (url.pathname === '/') {
      return new Response('cycle-backup ok', { headers: base });
    }
    if (!allowed) return json(403, { error: 'origin' });

    const route = /^\/v1\/backup(?:\/(latest|\d{4}-\d{2}-\d{2}))?$/.exec(url.pathname);
    if (!route) return json(404, { error: 'route' });
    const which = route[1] || null;

    const auth = /^Bearer ([0-9a-f]{64})$/.exec(request.headers.get('Authorization') || '');
    if (!auth) return json(401, { error: 'auth' });
    const id = await sha256Hex(auth[1]);

    await ensureSchema(env);
    const method = request.method;

    if (method === 'GET' && !which) {
      const rows = await env.DB.prepare(
        'SELECT day, bytes, updated_at FROM backups WHERE id = ?1 ORDER BY day DESC'
      ).bind(id).all();
      return json(200, {
        backups: (rows.results || []).map((r) => ({
          day: r.day, bytes: r.bytes, updatedAt: r.updated_at
        }))
      });
    }

    if (method === 'GET' && which) {
      const row = which === 'latest'
        ? await env.DB.prepare(
            'SELECT day, data, updated_at FROM backups WHERE id = ?1 ORDER BY day DESC LIMIT 1'
          ).bind(id).first()
        : await env.DB.prepare(
            'SELECT day, data, updated_at FROM backups WHERE id = ?1 AND day = ?2'
          ).bind(id, which).first();
      if (!row) return json(404, { error: 'notfound' });
      return new Response(new Uint8Array(row.data), {
        headers: Object.assign({
          'Content-Type': 'application/octet-stream',
          'X-Backup-Day': row.day,
          'X-Backup-Updated': String(row.updated_at)
        }, base)
      });
    }

    if (method === 'PUT' && !which) {
      if (throttled(request.headers.get('CF-Connecting-IP') || 'unknown')) {
        return json(429, { error: 'slow down' });
      }
      if (Number(request.headers.get('Content-Length') || 0) > MAX_BYTES) {
        return json(413, { error: 'too large' });
      }
      const body = new Uint8Array(await request.arrayBuffer());
      if (body.byteLength > MAX_BYTES) return json(413, { error: 'too large' });
      if (body.byteLength < 34 || MAGIC.some((b, i) => body[i] !== b)) {
        return json(400, { error: 'format' });
      }

      const existing = await env.DB.prepare(
        'SELECT 1 AS one FROM backups WHERE id = ?1 LIMIT 1'
      ).bind(id).first();
      if (!existing) {
        const total = await env.DB.prepare('SELECT COUNT(*) AS n FROM backups').first();
        if (total && total.n >= MAX_ROWS) return json(507, { error: 'full' });
      }

      const now = Date.now();
      const day = new Date(now).toISOString().slice(0, 10);
      await env.DB.batch([
        env.DB.prepare(
          'INSERT INTO backups (id, day, data, bytes, updated_at) VALUES (?1, ?2, ?3, ?4, ?5) ' +
          'ON CONFLICT(id, day) DO UPDATE SET data = excluded.data, ' +
          'bytes = excluded.bytes, updated_at = excluded.updated_at'
        ).bind(id, day, body.buffer, body.byteLength, now),
        env.DB.prepare(
          'DELETE FROM backups WHERE id = ?1 AND day NOT IN ' +
          '(SELECT day FROM backups WHERE id = ?1 ORDER BY day DESC LIMIT ?2)'
        ).bind(id, KEEP_DAYS)
      ]);
      return json(200, { day, updatedAt: now });
    }

    if (method === 'DELETE' && !which) {
      await env.DB.prepare('DELETE FROM backups WHERE id = ?1').bind(id).run();
      return json(200, { deleted: true });
    }

    return json(405, { error: 'method' });
  }
};
