interface Env {
  DB: D1Database;
}

interface PingPayload {
  hwid?: unknown;
  os?: unknown;
  arch?: unknown;
  version?: unknown;
}

interface StatsData {
  totalUsers: number;
  active24h: number;
  active7d: number;
  active30d: number;
  byOs: { os: string; count: number }[];
  byVersion: { version: string; count: number }[];
}

const HWID_RE = /^[0-9a-f]{64}$/;
const SAFE_TAG_RE = /^[0-9A-Za-z._-]{1,24}$/;
const ALLOWED_OS = new Set(['macos', 'windows', 'linux']);
const ALLOWED_ARCH = new Set(['aarch64', 'arm64', 'x86_64', 'x86']);

function cleanEnum(val: unknown, allowed: Set<string>, fallback = 'other'): string {
  if (typeof val !== 'string') return fallback;
  const s = val.trim().toLowerCase();
  return allowed.has(s) ? s : fallback;
}

function cleanVersion(val: unknown): string {
  if (typeof val !== 'string') return 'unknown';
  const s = val.trim();
  return SAFE_TAG_RE.test(s) ? s : 'unknown';
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

async function queryStats(db: D1Database): Promise<StatsData> {
  const now = Math.floor(Date.now() / 1000);
  const [totals, byOs, byVersion] = await db.batch([
    db
      .prepare(
        `SELECT
           COUNT(*) AS totalUsers,
           COALESCE(SUM(CASE WHEN last_seen >= ?1 THEN 1 ELSE 0 END), 0) AS active24h,
           COALESCE(SUM(CASE WHEN last_seen >= ?2 THEN 1 ELSE 0 END), 0) AS active7d,
           COALESCE(SUM(CASE WHEN last_seen >= ?3 THEN 1 ELSE 0 END), 0) AS active30d
         FROM users`,
      )
      .bind(now - 86400, now - 7 * 86400, now - 30 * 86400),
    db.prepare(`SELECT os, COUNT(*) AS count FROM users GROUP BY os ORDER BY count DESC`),
    db.prepare(`SELECT version, COUNT(*) AS count FROM users GROUP BY version ORDER BY count DESC LIMIT 20`),
  ]);

  const row = (totals.results[0] ?? {}) as Record<string, number>;
  return {
    totalUsers: Number(row.totalUsers ?? 0),
    active24h: Number(row.active24h ?? 0),
    active7d: Number(row.active7d ?? 0),
    active30d: Number(row.active30d ?? 0),
    byOs: ((byOs.results ?? []) as { os: string; count: number }[]).map((r) => ({
      os: String(r.os),
      count: Number(r.count),
    })),
    byVersion: ((byVersion.results ?? []) as { version: string; count: number }[]).map((r) => ({
      version: String(r.version),
      count: Number(r.count),
    })),
  };
}

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function renderBars(rows: { label: string; count: number }[], total: number): string {
  if (!rows.length) {
    return `<div class="empty">Пока нет данных</div>`;
  }
  const denom = Math.max(1, total);
  return rows
    .map((r) => {
      const pct = Math.max(2, Math.round((r.count / denom) * 100));
      return `
        <div class="bar-row">
          <div class="bar-top"><span>${esc(r.label)}</span><strong>${r.count}</strong></div>
          <div class="bar-track"><i style="width:${pct}%"></i></div>
        </div>`;
    })
    .join('');
}

function renderDashboard(s: StatsData): string {
  const osHtml = renderBars(
    s.byOs.map((r) => ({ label: r.os, count: r.count })),
    s.totalUsers,
  );
  const verHtml = renderBars(
    s.byVersion.map((r) => ({ label: `v${r.version}`, count: r.count })),
    s.totalUsers,
  );

  return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Resonance · Статистика</title>
<style>
  :root { color-scheme: dark; --bg: #141218; --card: #211f26; --card2: #2b2930; --txt: #e6e0e9; --muted: #cac4d0; --acc: #d0bcff; --line: #49454f; }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--txt); padding: 32px 20px; }
  .wrap { max-width: 860px; margin: 0 auto; display: flex; flex-direction: column; gap: 20px; }
  .head { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
  h1 { margin: 0; font-size: 24px; font-weight: 600; letter-spacing: -0.01em; }
  .sub { color: var(--muted); font-size: 13px; margin-top: 4px; }
  .actions { display: flex; gap: 10px; align-items: center; }
  .btn { background: var(--card2); color: var(--txt); border: 1px solid var(--line); border-radius: 999px; padding: 8px 16px; font-size: 13px; cursor: pointer; text-decoration: none; }
  .btn:hover { border-color: var(--acc); }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 12px; }
  .stat { background: var(--card); border: 1px solid color-mix(in srgb, var(--line) 45%, transparent); border-radius: 16px; padding: 18px; }
  .stat-val { font-size: 32px; font-weight: 700; color: var(--acc); line-height: 1.1; }
  .stat-lbl { margin-top: 6px; font-size: 13px; color: var(--muted); }
  .cols { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 14px; }
  .panel { background: var(--card); border: 1px solid color-mix(in srgb, var(--line) 45%, transparent); border-radius: 16px; padding: 18px 20px; display: flex; flex-direction: column; gap: 12px; }
  .panel h2 { margin: 0; font-size: 15px; font-weight: 600; color: var(--txt); }
  .bar-row { display: flex; flex-direction: column; gap: 5px; }
  .bar-top { display: flex; justify-content: space-between; font-size: 13px; }
  .bar-track { height: 7px; border-radius: 999px; background: var(--card2); overflow: hidden; }
  .bar-track i { display: block; height: 100%; border-radius: 999px; background: var(--acc); }
  .empty { color: var(--muted); font-size: 13px; }
</style>
</head>
<body>
  <div class="wrap">
    <div class="head">
      <div>
        <h1>Resonance · Статистика установок</h1>
        <div class="sub">Только уникальные SHA-256 HWID · без IP и логов</div>
      </div>
      <div class="actions">
        <a class="btn" href="/stats">JSON</a>
        <button class="btn" onclick="location.reload()">Обновить</button>
      </div>
    </div>
    <div class="grid">
      <div class="stat"><div class="stat-val">${s.totalUsers}</div><div class="stat-lbl">Всего уникальных (HWID)</div></div>
      <div class="stat"><div class="stat-val">${s.active24h}</div><div class="stat-lbl">Активны за 24 ч</div></div>
      <div class="stat"><div class="stat-val">${s.active7d}</div><div class="stat-lbl">За 7 дней</div></div>
      <div class="stat"><div class="stat-val">${s.active30d}</div><div class="stat-lbl">За 30 дней</div></div>
    </div>
    <div class="cols">
      <section class="panel"><h2>Платформы</h2>${osHtml}</section>
      <section class="panel"><h2>Версии</h2>${verHtml}</section>
    </div>
  </div>
</body>
</html>`;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    // Deliberately ignore all IP / User-Agent / Geo headers.
    if (request.method === 'POST' && (path === '/ping' || path === '/')) {
      let body: PingPayload;
      try {
        body = (await request.json()) as PingPayload;
      } catch {
        return json({ error: 'invalid json' }, 400);
      }

      const hwid = typeof body.hwid === 'string' ? body.hwid.trim().toLowerCase() : '';
      if (!HWID_RE.test(hwid)) {
        return json({ error: 'invalid hwid' }, 400);
      }

      const os = cleanEnum(body.os, ALLOWED_OS);
      const arch = cleanEnum(body.arch, ALLOWED_ARCH);
      const version = cleanVersion(body.version);
      const now = Math.floor(Date.now() / 1000);

      await env.DB.prepare(
        `INSERT INTO users (hwid, os, arch, version, first_seen, last_seen)
         VALUES (?1, ?2, ?3, ?4, ?5, ?5)
         ON CONFLICT(hwid) DO UPDATE SET
           os = excluded.os,
           arch = excluded.arch,
           version = excluded.version,
           last_seen = excluded.last_seen`,
      )
        .bind(hwid, os, arch, version, now)
        .run();

      return new Response(null, { status: 204 });
    }

    const isRead = request.method === 'GET' || request.method === 'HEAD';

    if (isRead && path === '/stats') {
      const stats = await queryStats(env.DB);
      return request.method === 'HEAD'
        ? new Response(null, {
            status: 200,
            headers: {
              'content-type': 'application/json; charset=utf-8',
              'cache-control': 'no-store',
            },
          })
        : json(stats);
    }

    if (isRead && path === '/') {
      const stats = await queryStats(env.DB);
      return new Response(request.method === 'HEAD' ? null : renderDashboard(stats), {
        status: 200,
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
        },
      });
    }

    return json({ error: 'not found' }, 404);
  },
};
