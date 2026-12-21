'use strict';
/* =====================================================================
   Tally Data (tab "Tally Data" on Daily Report (As per Tally), route
   'retail-sales') — Dec 2026, the simple redo of the removed auto-feed.
   ---------------------------------------------------------------------
   The computer that runs Tally fetches it itself; the ERP only receives.

   1. Admin presses "Download setup" → tally-setup.cmd, filled with this
      server's address and the key.
   2. Double-click it once on the Tally computer: it saves the agent in
      %LOCALAPPDATA%\ERP-Tally and adds the Windows task "ERP Tally
      Fetch" (every 15 minutes and at logon, hidden).
   3. Each run: the agent asks Tally on localhost:9000 which companies are
      open, reads each one's Day Book (read only — Tally's own report, it
      changes nothing in Tally) and posts the lines here.

   Lines are stored as Tally gives them (tally_daybook), one row per
   ledger line of a voucher; a push replaces that company's lines for the
   dates it covers. Nothing here writes into retail_daily — the Daily
   Entry stays hand-entered.

   app_config: tally_feed_key (the agent's key), tally_feed_status (last
   run per computer and company), tally_feed_backfill (days asked for
   once by "Fetch older days").
   ===================================================================== */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const TF_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS tally_daybook (
     id INT AUTO_INCREMENT PRIMARY KEY,
     company VARCHAR(200) NOT NULL,
     day DATE NOT NULL,
     vtype VARCHAR(100) NOT NULL DEFAULT '',
     vno VARCHAR(100) NOT NULL DEFAULT '',
     party VARCHAR(255) NOT NULL DEFAULT '',
     ledger VARCHAR(255) NOT NULL DEFAULT '',
     debit DECIMAL(15,2) NOT NULL DEFAULT 0,
     credit DECIMAL(15,2) NOT NULL DEFAULT 0,
     narration VARCHAR(500) NOT NULL DEFAULT ''
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE INDEX idx_tally_daybook_day ON tally_daybook (company, day)`,
];

const K_KEY = 'tally_feed_key', K_STATUS = 'tally_feed_status', K_BACKFILL = 'tally_feed_backfill';
const ISO_RE = /^\d{4}-\d{2}-\d{2}$/;
const DEFAULT_DAYS = 7;
const istToday = () => new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);
const addDays = (iso, n) => { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const dOut = (v) => (v instanceof Date
  ? `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`
  : String(v || '').slice(0, 10));
const money = (v) => { const n = Number(v); return Number.isFinite(n) ? Math.round(Math.abs(n) * 100) / 100 : 0; };
const str = (v, max) => String(v == null ? '' : v).trim().slice(0, max);

class UserError extends Error { constructor(m, s = 400) { super(m); this.status = s; } }
const bad = (m, s) => { throw new UserError(m, s); };

function mountTallyFeed(app, ctx) {
  const { q, ensureSchema, requireAuth, useDb, canOpen, isAdmin } = ctx;

  async function readJson(key, def) {
    try {
      const rows = await q(`SELECT "value" FROM app_config WHERE "key" = $1`, [key]);
      if (rows.length && rows[0].value) return JSON.parse(rows[0].value);
    } catch (e) { if (!(e instanceof SyntaxError)) throw e; }
    return def;
  }
  async function writeJson(key, v) {
    const json = JSON.stringify(v);
    await q(`INSERT INTO app_config ("key","value") VALUES ($1,$2) ON CONFLICT ("key") DO UPDATE SET "value"=$3`, [key, json, json]);
  }
  const getKey = async () => String((await readJson(K_KEY, '')) || '');
  async function keyOk(req) {
    const want = await getKey();
    const got = String(req.headers['x-sync-key'] || '');
    if (want.length < 16 || !got) return false;
    const a = Buffer.from(want), b = Buffer.from(got);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  // Logged-in routes (the page's own users; setup is Admin / HOD).
  function route(need, fn) {
    return async (req, res) => {
      try {
        if (!useDb) return res.status(503).json({ error: 'Tally Data needs the database — not available in local JSON mode' });
        await ensureSchema();
        const user = req.session.user;
        if (!(await canOpen(user))) return res.status(403).json({ error: 'You do not have access to Daily Report (As per Tally)' });
        const admin = await isAdmin(user);
        if (need === 'admin' && !admin) return res.status(403).json({ error: 'Only an Admin / HOD can do this' });
        req.tf = { admin };
        const out = await fn(req, res);
        if (out !== undefined && !res.headersSent) res.json(out);
      } catch (e) {
        if (e instanceof UserError) return res.status(e.status).json({ error: e.message });
        console.error('[tally-feed]', req.method, req.originalUrl, '—', e.stack || e.message);
        if (!res.headersSent) res.status(500).json({ error: 'Something went wrong on the server: ' + e.message });
      }
    };
  }
  // The agent's routes (no login on the Tally computer: the x-sync-key header).
  function agentRoute(fn) {
    return async (req, res) => {
      try {
        if (!useDb) return res.status(503).json({ error: 'No database' });
        if (!(await keyOk(req))) return res.status(401).json({ error: 'Wrong key — download the setup again from the ERP' });
        await ensureSchema();
        const out = await fn(req, res);
        if (out !== undefined && !res.headersSent) res.json(out);
      } catch (e) {
        if (e instanceof UserError) return res.status(e.status).json({ error: e.message });
        console.error('[tally-feed agent]', req.originalUrl, '—', e.stack || e.message);
        if (!res.headersSent) res.status(500).json({ error: e.message });
      }
    };
  }

  const origin = (req) => `${req.headers['x-forwarded-proto'] || req.protocol}://${req.headers['x-forwarded-host'] || req.get('host')}`.replace(/['"`\s]/g, '');
  const toolFile = (name) => fs.readFileSync(path.join(__dirname, '..', 'tools', 'tally-feed', name), 'utf8');
  // Windows files: CRLF; the .ps1 with a BOM so PowerShell 5 reads it as UTF-8.
  function sendFile(res, name, text, bom) {
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
    res.setHeader('Cache-Control', 'no-store');
    const body = Buffer.from(text.replace(/\r?\n/g, '\r\n'), 'utf8');
    res.send(bom ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), body]) : body);
  }

  async function saveStatus(pc, patch) {
    const st = await readJson(K_STATUS, {});
    const pcs = st.pcs || {};
    pcs[pc] = { ...(pcs[pc] || {}), ...patch, at: new Date().toISOString() };
    await writeJson(K_STATUS, { ...st, pcs });
  }

  /* ── Page ─────────────────────────────────────────────────────────── */

  app.get('/api/tally-feed', requireAuth, route(null, async (req) => {
    const st = await readJson(K_STATUS, {});
    const companies = (await q('SELECT company, MIN(day) AS first, MAX(day) AS last, COUNT(*) AS n FROM tally_daybook GROUP BY company ORDER BY company'))
      .map((r) => ({ company: r.company, first: dOut(r.first), last: dOut(r.last), lines: Number(r.n) }));
    return {
      admin: req.tf.admin,
      hasKey: req.tf.admin ? !!(await getKey()) : undefined,
      backfill: req.tf.admin ? await readJson(K_BACKFILL, 0) : undefined,
      pcs: st.pcs || {},
      companies,
    };
  }));

  app.get('/api/tally-feed/lines', requireAuth, route(null, async (req) => {
    const company = str(req.query.company, 200);
    const from = String(req.query.from || ''), to = String(req.query.to || '');
    if (!company) bad('Choose the company');
    if (!ISO_RE.test(from) || !ISO_RE.test(to) || from > to) bad('Choose the dates');
    if (addDays(from, 92) < to) bad('At most 3 months at a time');
    const rows = await q('SELECT day, vtype, vno, party, ledger, debit, credit, narration FROM tally_daybook WHERE company = $1 AND day >= $2 AND day <= $3 ORDER BY day, id',
      [company, from, to]);
    return { lines: rows.map((r) => ({ ...r, day: dOut(r.day), debit: Number(r.debit), credit: Number(r.credit) })) };
  }));

  // The one file the admin downloads and double-clicks on the Tally computer.
  app.get('/api/tally-feed/setup.cmd', requireAuth, route('admin', async (req, res) => {
    let key = await getKey();
    if (!key) { key = crypto.randomBytes(24).toString('hex'); await writeJson(K_KEY, key); }
    const text = toolFile('setup.cmd').replace('__ERP_URL__', origin(req)).replace('__SYNC_KEY__', key);
    sendFile(res, 'tally-setup.cmd', text, false);
  }));

  // A new key: every computer set up with the old one stops until set up again.
  app.post('/api/tally-feed/key', requireAuth, route('admin', async () => {
    await writeJson(K_KEY, crypto.randomBytes(24).toString('hex'));
    return { ok: true };
  }));

  // "Fetch older days": the next run of each agent reads this many days once.
  app.post('/api/tally-feed/backfill', requireAuth, route('admin', async (req) => {
    const days = Math.round(Number(req.body?.days) || 0);
    if (days < 1 || days > 400) bad('Write a number of days from 1 to 400');
    await writeJson(K_BACKFILL, days);
    return { ok: true, days };
  }));

  /* ── Agent (x-sync-key) ───────────────────────────────────────────── */

  app.get('/api/tally-feed/agent.ps1', agentRoute(async (req, res) => {
    sendFile(res, 'agent.ps1', toolFile('agent.ps1'), true);
  }));

  // How many days to read this run.
  app.get('/api/tally-feed/plan', agentRoute(async () => {
    const back = Number(await readJson(K_BACKFILL, 0)) || 0;
    return { days: Math.max(DEFAULT_DAYS, Math.min(back, 400)), today: istToday() };
  }));

  // One company, one date window: its Day Book lines. Or just a status /
  // error ({ pc, error }) when Tally did not answer.
  app.post('/api/tally-feed/push', agentRoute(async (req) => {
    const b = req.body || {};
    const pc = str(b.pc, 100) || 'Tally PC';
    const open = Array.isArray(b.companies) ? b.companies.map((c) => str(c, 200)).filter(Boolean).slice(0, 50) : undefined;
    if (!b.company) {
      await saveStatus(pc, { error: str(b.error, 500), ...(open ? { open } : {}) });
      return { ok: true };
    }
    const company = str(b.company, 200);
    const from = String(b.from || ''), to = String(b.to || '');
    if (!ISO_RE.test(from) || !ISO_RE.test(to) || from > to) bad('from / to are needed');
    if (addDays(from, 31) < to) bad('At most 31 days per push');
    const lines = (Array.isArray(b.lines) ? b.lines : []).filter((l) => l && ISO_RE.test(l.day) && l.day >= from && l.day <= to);
    if (lines.length > 50000) bad('Too many lines in one push');

    await q('DELETE FROM tally_daybook WHERE company = $1 AND day >= $2 AND day <= $3', [company, from, to]);
    for (let i = 0; i < lines.length; i += 200) {
      const part = lines.slice(i, i + 200);
      const vals = [], ph = [];
      part.forEach((l, j) => {
        const o = j * 9;
        ph.push(`($${o + 1},$${o + 2},$${o + 3},$${o + 4},$${o + 5},$${o + 6},$${o + 7},$${o + 8},$${o + 9})`);
        vals.push(company, l.day, str(l.vtype, 100), str(l.vno, 100), str(l.party, 255), str(l.ledger, 255), money(l.debit), money(l.credit), str(l.narration, 500));
      });
      await q(`INSERT INTO tally_daybook (company, day, vtype, vno, party, ledger, debit, credit, narration) VALUES ${ph.join(',')}`, vals);
    }

    const vouchers = new Set(lines.map((l) => `${l.day}|${l.vtype}|${l.vno}`)).size;
    const st = await readJson(K_STATUS, {});
    const pcs = st.pcs || {};
    const cur = pcs[pc] || {};
    pcs[pc] = { ...cur, at: new Date().toISOString(), error: '', ...(open ? { open } : {}),
      companies: { ...(cur.companies || {}), [company]: { at: new Date().toISOString(), from, to, vouchers, lines: lines.length } } };
    await writeJson(K_STATUS, { ...st, pcs });

    // A backfill is done once a push reaches back that far.
    const back = Number(await readJson(K_BACKFILL, 0)) || 0;
    if (back && from <= addDays(istToday(), -(back - 1))) await writeJson(K_BACKFILL, 0);
    return { ok: true, vouchers, lines: lines.length };
  }));
}

module.exports = { TF_SCHEMA, mountTallyFeed };
