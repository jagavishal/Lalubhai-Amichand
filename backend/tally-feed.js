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
   dates it covers.

   Register (22 Dec 2026, "exp or received ka data nhi aa rha"): each push
   also fills retail_daily / retail_credit for the branch whose name is in
   the company name (Satellite, Bopal) — see dayFigures() for which Tally
   entry goes to which column. A day saved by hand in the ERP (source
   'erp') or imported from the sheet ('sheet') is overwritten too: since
   28 Dec 2026 (Jayesh sir) every figure of a day Tally has read comes from
   Tally only, and the Daily Entry form refuses those days. Cash expense =
   Tally's cash payments only (Freight Outward, Staff …) — no longer the
   Retail Dashboard's expense tracker.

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
const DEFAULT_DAYS = 35;   // accounts book card/UPI receipts days later; re-read a month so they land
const istToday = () => new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);
const addDays = (iso, n) => { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const dOut = (v) => (v instanceof Date
  ? `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`
  : String(v || '').slice(0, 10));
const money = (v) => { const n = Number(v); return Number.isFinite(n) ? Math.round(Math.abs(n) * 100) / 100 : 0; };
const str = (v, max) => String(v == null ? '' : v).trim().slice(0, max);
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/* ── Tally vouchers → the Register's columns ────────────────────────────
   Ledger roles by name, as the two shops' books have them (Dec 2026):
   Satellite: Cash, Paytm, Credit Card Receivable, H.D.F.C. Bank-0300…,
   Paytm Charges (Card/UPI); Bopal: Cash, HDFC POS (UPI), HDFC POS (CARD),
   HDFC-5020…, HDFC Bank Charges (Card). */
const ROLE = (name) => {
  const n = String(name || '').trim();
  if (/^cash$/i.test(n)) return 'cash';
  if (/round\s*off/i.test(n)) return 'round';
  if (/charge/i.test(n)) return 'other';
  if (/credit card|\(card\)|card receivable/i.test(n)) return 'card';
  if (/paytm|\bupi\b|\(upi\)/i.test(n)) return 'upi';
  if (/\d{8,}/.test(n) || /^(hdfc|h\.d\.f\.c\.?)\s*bank$/i.test(n)) return 'bank';
  if (/^(c|s|i)gst\b|^(input|output)\b.*gst|^cgst|^sgst|^igst/i.test(n)) return 'tax';
  return 'other';
};
const isSalesLedger = (n) => /^sales(\s+a\/c)?$/i.test(String(n || '').trim());
const isReturnLedger = (n) => /^sales\s+return/i.test(String(n || '').trim());

// Push lines (in voucher order) → vouchers. vk = Tally's voucher id when
// the agent sends it; otherwise consecutive lines of the same voucher.
function toVouchers(lines) {
  const out = [];
  let cur = null, curKey = null;
  for (const l of lines) {
    const k = l.vk ? `k:${l.vk}` : `${l.day}|${l.vtype}|${l.vno}|${l.party}|${l.narration}`;
    if (!cur || k !== curKey) { cur = { day: l.day, vtype: l.vtype, party: l.party, legs: [] }; curKey = k; out.push(cur); }
    cur.legs.push({ ledger: l.ledger, role: ROLE(l.ledger), dr: money(l.debit), cr: money(l.credit) });
  }
  return out;
}

// Vouchers of one company → Map day → { f: column values, credit: Map party → { sale, received }, cashPay }.
function dayFigures(vouchers, knownParties) {
  const days = new Map();
  const D = (d) => {
    if (!days.has(d)) days.set(d, { f: { tally_sales: 0, card_sales: 0, card_received: 0, upi_sales: 0, upi_received: 0, cash_sales: 0, cash_received: 0, sales_return: 0, cash_expense: 0, cash_deposit: 0, purchases: 0, purchase_return: 0, branch_out: 0, branch_in: 0 }, credit: new Map(), vouchers: 0 });
    return days.get(d);
  };
  const credit = (x, party, k, amt) => { const c = x.credit.get(party) || { sale: 0, received: 0 }; c[k] = r2(c[k] + amt); x.credit.set(party, c); };
  const parties = new Set(knownParties);
  // Credit customers = the parties debited in sale vouchers.
  for (const v of vouchers) if (v.legs.some((g) => g.cr && isSalesLedger(g.ledger))) for (const g of v.legs) if (g.dr && g.role === 'other') parties.add(g.ledger);
  for (const v of vouchers) {
    const x = D(v.day); x.vouchers++;
    const sum = (role, side) => r2(v.legs.filter((g) => g.role === role).reduce((a, g) => a + g[side], 0));
    // Goods moved between the shops (29 Dec 2026): Satellite books a "Sale" to Bopal on
    // "Branch Transfer - Sales", Bopal a "Purchase" on "Branch Transfer- Purchase". Own columns —
    // not a customer sale, not a supplier purchase.
    const isTransfer = (g) => /branch\s*transfer/i.test(g.ledger);
    const nonRound = (side) => r2(v.legs.filter((g) => g.role !== 'round').reduce((a, g) => a + g[side], 0));
    if (v.legs.some((g) => g.cr && isTransfer(g)) && !v.legs.some((g) => g.cr && isSalesLedger(g.ledger))) {
      x.f.branch_out = r2(x.f.branch_out + nonRound('dr'));
      if (!v.legs.some((g) => g.role === 'cash' || g.role === 'bank')) continue;
    } else if (v.legs.some((g) => g.dr && isTransfer(g))) {
      x.f.branch_in = r2(x.f.branch_in + nonRound('cr'));
      if (!v.legs.some((g) => g.role === 'cash' || g.role === 'bank')) continue;
    }
    if (v.legs.some((g) => g.cr && isSalesLedger(g.ledger))) {             // a sale
      x.f.tally_sales = r2(x.f.tally_sales + v.legs.filter((g) => g.role !== 'round').reduce((a, g) => a + g.cr, 0));
      x.f.cash_sales = r2(x.f.cash_sales + sum('cash', 'dr'));
      x.f.card_sales = r2(x.f.card_sales + sum('card', 'dr'));
      x.f.upi_sales = r2(x.f.upi_sales + sum('upi', 'dr'));
      for (const g of v.legs) if (g.dr && g.role === 'other') credit(x, g.ledger, 'sale', g.dr);
      continue;
    }
    if (v.legs.some((g) => g.dr && isReturnLedger(g.ledger))) {           // a sales return
      x.f.sales_return = r2(x.f.sales_return + sum('cash', 'cr'));
      continue;
    }
    // Purchases (Saloni ma'am, 28 Dec 2026): the bill total = the supplier's leg (GST included,
    // as sales are); a Debit Note (goods sent back) = purchase return. A purchase paid in cash
    // still goes on below, so the cash it took leaves the cash balance.
    const isPurLedger = (g) => /purchase/i.test(g.ledger);
    const partyAmt = (side) => r2(v.legs.filter((g) => g.role !== 'round' && g.role !== 'tax' && !isPurLedger(g)).reduce((a, g) => a + g[side], 0));
    const otherSide = (side) => r2(v.legs.filter((g) => g.role !== 'round').reduce((a, g) => a + g[side], 0));
    if (/debit\s*note/i.test(v.vtype || '') || v.legs.some((g) => g.cr && isPurLedger(g))) {
      x.f.purchase_return = r2(x.f.purchase_return + (partyAmt('dr') || otherSide('dr')));
      continue;
    }
    if (/purchase/i.test(v.vtype || '') || v.legs.some((g) => g.dr && isPurLedger(g))) {
      x.f.purchases = r2(x.f.purchases + (partyAmt('cr') || otherSide('cr')));
      if (!v.legs.some((g) => g.role === 'cash' || g.role === 'bank')) continue;
    }
    const cardCr = sum('card', 'cr'), upiCr = sum('upi', 'cr'), bankDr = sum('bank', 'dr');
    if ((cardCr || upiCr) && bankDr) {                                     // card / UPI money reaching the bank (net of charges)
      // One receipt can also carry a credit party's payment (Satellite 5 Nov 2026: card 22,781 +
      // Kovax 5,800 in one Hdfc Receipt) — that part is the party's, not card money.
      let partyCr = 0;
      for (const g of v.legs) if (g.cr && parties.has(g.ledger)) { credit(x, g.ledger, 'received', g.cr); partyCr = r2(partyCr + g.cr); }
      const net = Math.max(0, r2(bankDr - partyCr));
      const share = cardCr / (cardCr + upiCr);
      x.f.card_received = r2(x.f.card_received + net * share);
      x.f.upi_received = r2(x.f.upi_received + net * (1 - share));
      continue;
    }
    const cashDr = sum('cash', 'dr'), cashCr = sum('cash', 'cr');
    if (cashCr && sum('bank', 'dr') >= cashCr - 0.01) { x.f.cash_deposit = r2(x.f.cash_deposit + cashCr); continue; }   // contra: cash into bank
    if (cashDr) {                                                          // cash coming in: party, H.O., bank withdrawal
      x.f.cash_received = r2(x.f.cash_received + cashDr);
      for (const g of v.legs) if (g.cr && parties.has(g.ledger)) credit(x, g.ledger, 'received', g.cr);
      continue;
    }
    if (cashCr) { x.f.cash_expense = r2(x.f.cash_expense + cashCr); continue; }   // cash paid out
    if (bankDr) for (const g of v.legs) if (g.cr && parties.has(g.ledger)) credit(x, g.ledger, 'received', g.cr);   // party paid into the bank
  }
  return days;
}

class UserError extends Error { constructor(m, s = 400) { super(m); this.status = s; } }
const bad = (m, s) => { throw new UserError(m, s); };

function mountTallyFeed(app, ctx) {
  const { q, ensureSchema, requireAuth, useDb, canOpen, isAdmin, branches } = ctx;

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

  // The branch a Tally company belongs to: its name inside the company name.
  async function branchOf(company) {
    const list = (await branches()) || [];
    const c = company.toLowerCase();
    return list.find((b) => c.includes(String(b).toLowerCase())) || null;
  }

  // One push → the branch's Register days from..to.
  async function fillRegister(company, from, to, lines) {
    const branch = await branchOf(company);
    if (!branch) return null;
    const known = (await q(`SELECT DISTINCT party FROM retail_credit WHERE branch = $1 AND party <> ''`, [branch])).map((r) => r.party);
    const days = dayFigures(toVouchers(lines), known);
    const kept = new Map((await q('SELECT day, source FROM retail_daily WHERE branch = $1 AND day >= $2 AND day <= $3', [branch, from, to])).map((r) => [dOut(r.day), r.source]));
    let filled = 0, replaced = 0;
    for (let d = from; d <= to; d = addDays(d, 1)) {
      const src = kept.get(d);
      const x = days.get(d);
      // Tally owns the day (Jayesh sir, 28 Dec 2026: "jo bhi data hai vo sab Tally se hi aana chahiye"):
      // whatever was typed or imported for it goes. Credit settlements made on the Credit Sale tab stay.
      await q(`DELETE FROM retail_credit WHERE branch = $1 AND day = $2 AND (note IS NULL OR note NOT LIKE 'Settled%')`, [branch, d]);
      if (!x) { if (src) await q('DELETE FROM retail_daily WHERE branch = $1 AND day = $2', [branch, d]); continue; }
      if (src && src !== 'tally') replaced++;
      const f = { ...x.f };
      const note = `Tally: ${x.vouchers} voucher${x.vouchers === 1 ? '' : 's'}`;
      if (!f.tally_sales) f.tally_sales = null;
      const keys = Object.keys(f), vals = keys.map((k) => f[k]);
      const ph = keys.map((_, i) => `$${i + 3}`).join(',');
      const set = keys.map((k, i) => `${k}=$${keys.length + 4 + i}`).join(', ');
      await q(`INSERT INTO retail_daily (branch, day, ${keys.join(', ')}, note, source, updated_by, updated_at) VALUES ($1,$2,${ph},$${keys.length + 3},'tally','Tally',NOW())
               ON CONFLICT (branch, day) DO UPDATE SET ${set}, note=$${keys.length * 2 + 4}, source='tally', updated_by='Tally', updated_at=NOW()`,
        [branch, d, ...vals, note, ...vals, note]);
      for (const [party, c] of x.credit) {
        await q(`INSERT INTO retail_credit (branch, day, party, sale, received, note, source) VALUES ($1,$2,$3,$4,$5,'','tally')`, [branch, d, party.slice(0, 255), c.sale, c.received]);
      }
      filled++;
    }
    return { branch, filled, replaced };
  }

  /* ── Page ─────────────────────────────────────────────────────────── */

  app.get('/api/tally-feed', requireAuth, route(null, async (req) => {
    const st = await readJson(K_STATUS, {});
    const companies = (await q('SELECT company, MIN(day) AS first, MAX(day) AS last, COUNT(*) AS n FROM tally_daybook GROUP BY company ORDER BY company'))
      .map((r) => ({ company: r.company, first: dOut(r.first), last: dOut(r.last), lines: Number(r.n) }));
    return {
      admin: req.tf.admin,
      hasKey: !!(await getKey()),
      backfill: await readJson(K_BACKFILL, 0),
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

  // The one file anyone with the page (e.g. Shravan, 22 Dec 2026) downloads and double-clicks on the Tally computer.
  app.get('/api/tally-feed/setup.cmd', requireAuth, route(null, async (req, res) => {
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
  app.post('/api/tally-feed/backfill', requireAuth, route(null, async (req) => {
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
    let register = null;
    try { register = await fillRegister(company, from, to, lines); } catch (e) { console.error('[tally-feed] register', company, e.message); register = { error: e.message }; }
    const st = await readJson(K_STATUS, {});
    const pcs = st.pcs || {};
    const cur = pcs[pc] || {};
    pcs[pc] = { ...cur, at: new Date().toISOString(), error: '', ...(open ? { open } : {}),
      companies: { ...(cur.companies || {}), [company]: { at: new Date().toISOString(), from, to, vouchers, lines: lines.length, register } } };
    await writeJson(K_STATUS, { ...st, pcs });

    // A backfill is done once a push reaches back that far.
    const back = Number(await readJson(K_BACKFILL, 0)) || 0;
    if (back && from <= addDays(istToday(), -(back - 1))) await writeJson(K_BACKFILL, 0);
    return { ok: true, vouchers, lines: lines.length };
  }));
}

module.exports = { TF_SCHEMA, mountTallyFeed, dayFigures, toVouchers, ROLE };
