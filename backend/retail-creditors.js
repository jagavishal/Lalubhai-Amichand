'use strict';
/* =====================================================================
   Retail Creditor List (route 'retail-creditors', Retail section)
   ---------------------------------------------------------------------
   Built 25 Nov 2026 from the meeting with Archana ji and Sachin: the shops'
   "Creditor List" Google Sheet, on which the retail payments are made.

   - Per shop (Satellite / Bopal — the retail branch list), chosen at the top
     like the Daily Report (Tally).
   - Bills come in by Excel upload: Party Name · Bill Date · Bill No · Amount
     (a minus amount — a credit note — is allowed). Everything else is worked
     out: party-wise totals and grand total, days since the bill, and Overdue
     once a bill is more than 60 days old (by how many days).
   - Settle: tick a party's bills, type the cheque number and the cheque
     signing date — they are settled and stay in the register.
   - Month-wise: the bill month filter; an upload of the same bill again is
     skipped, not doubled.
   ===================================================================== */

const RC_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS retail_creditor_bills (
     id INT AUTO_INCREMENT PRIMARY KEY,
     branch VARCHAR(64) NOT NULL,
     party VARCHAR(255) NOT NULL,
     bill_date DATE NOT NULL,
     bill_no VARCHAR(64) NOT NULL DEFAULT '',
     amount DECIMAL(14,2) NOT NULL DEFAULT 0,
     status VARCHAR(16) NOT NULL DEFAULT 'Open',
     cheque_no VARCHAR(64) NOT NULL DEFAULT '',
     cheque_date DATE DEFAULT NULL,
     settled_by VARCHAR(255) NOT NULL DEFAULT '',
     settled_at DATETIME DEFAULT NULL,
     file_name VARCHAR(255) NOT NULL DEFAULT '',
     uploaded_by VARCHAR(255) NOT NULL DEFAULT '',
     created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
     KEY idx_rcb_branch (branch, bill_date)
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  // The cheque signing date the shop plans to pay on (asked at upload, 30 Nov
  // 2026) — an open bill's Total Days / Overdue count to it, as on their sheet.
  `ALTER TABLE retail_creditor_bills ADD COLUMN IF NOT EXISTS sign_date DATE DEFAULT NULL`,
  // Each "Email for approval" send of a shop's open list, and its decision.
  `CREATE TABLE IF NOT EXISTS retail_creditor_reports (
     id INT AUTO_INCREMENT PRIMARY KEY,
     branch VARCHAR(64) NOT NULL,
     sent_by VARCHAR(255) NOT NULL DEFAULT '',
     sent_by_email VARCHAR(255) NOT NULL DEFAULT '',
     sent_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
     recipients TEXT,
     bill_count INT NOT NULL DEFAULT 0,
     total DECIMAL(14,2) NOT NULL DEFAULT 0,
     overdue_total DECIMAL(14,2) NOT NULL DEFAULT 0,
     sign_date DATE DEFAULT NULL,
     status VARCHAR(16) NOT NULL DEFAULT 'Pending',
     acted_by VARCHAR(255) NOT NULL DEFAULT '',
     acted_at DATETIME DEFAULT NULL,
     remarks VARCHAR(1000) NOT NULL DEFAULT '',
     KEY idx_rcr_branch (branch, id)
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
];

const DUE_DAYS = 60;   // "60 days se compare … more than 60 is overdue"

class UserError extends Error { constructor(m, s = 400) { super(m); this.status = s; } }
const bad = (m) => { throw new UserError(m); };
const str = (v, max = 255) => String(v ?? '').trim().slice(0, max);
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const ISO = /^\d{4}-\d{2}-\d{2}$/;

const MON = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
/* A bill date as the sheet has it — "12-11-2026", "12/11/26", "12-Nov-2026",
   "2026-11-12", an Excel serial — day first, as written in India. A date
   that only makes sense month-first ("11/25/2026") is read that way. */
function dateIn(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'number' && v > 20000 && v < 80000) {
    const d = new Date(Date.UTC(1899, 11, 30) + Math.round(v) * 86400000);
    return d.toISOString().slice(0, 10);
  }
  const s = String(v).trim();
  let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.exec(s);
  if (m) return ok(+m[1], +m[2], +m[3]);
  m = /^(\d{1,2})[-/. ]([a-z]{3})[a-z]*[-/. ,']*(\d{2,4})$/i.exec(s);
  if (m && MON[m[2].toLowerCase()]) return ok(year(m[3]), MON[m[2].toLowerCase()], +m[1]);
  m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/.exec(s);
  if (m) {
    const a = +m[1], b = +m[2], y = year(m[3]);
    if (a > 12 && b <= 12) return ok(y, b, a);
    if (b > 12 && a <= 12) return ok(y, a, b);
    return ok(y, b, a);   // day first
  }
  if (/^\d{5}(\.\d+)?$/.test(s)) return dateIn(Number(s));
  return null;
  function year(y) { y = +y; return y < 100 ? 2000 + y : y; }
  function ok(y, mo, d) {
    if (!(y > 1990 && y < 2100 && mo >= 1 && mo <= 12 && d >= 1 && d <= 31)) return null;
    const dt = new Date(Date.UTC(y, mo - 1, d));
    if (dt.getUTCMonth() !== mo - 1) return null;
    return dt.toISOString().slice(0, 10);
  }
}
const money = (v) => {
  if (v == null || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  let s = String(v).trim();
  let neg = false;
  if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
  s = s.replace(/[,₹\s]|rs\.?/gi, '');
  if (/(cr|dr)$/i.test(s)) { if (/cr$/i.test(s)) neg = !neg; s = s.replace(/(cr|dr)$/i, ''); }
  if (!/^-?\d*\.?\d+$/.test(s)) return null;
  return (neg ? -1 : 1) * Number(s);
};

/* The sheet: a header row naming Party / Bill Date / Bill No / Amount (in
   any order, anywhere in the first 15 rows). A row with no party carries the
   party above it (sheets often write the name once per group). */
/* Shop sheets are typed dd-mm-yyyy on an Excel set to month-first (US): a
   typed "07-08-2026" (7 Aug) becomes a real date of 8 July, while
   "15-08-2026" stays text as there is no month 15. So when a sheet mixes
   real-date cells with text dates, the real ones were turned around — day and
   month go back when that brings the date nearer the sheet's text dates
   (Bopal SA CR.LIST, 30 Nov 2026: "date galat le raha hai, mera format dd-mm-yyyy"). */
function unswapDates(bills) {
  const ser = bills.filter((b) => b._serial), text = bills.filter((b) => !b._serial);
  if (!ser.length || !text.length) return 0;
  const t = text.map((b) => Date.parse(b.date)).sort((a, b) => a - b);
  const mid = t[Math.floor(t.length / 2)];
  let n = 0;
  for (const b of ser) {
    const [y, m, d] = b.date.split('-').map(Number);
    if (d > 12 || d === m) continue;
    const sw = `${y}-${String(d).padStart(2, '0')}-${String(m).padStart(2, '0')}`;
    if (Math.abs(Date.parse(sw) - mid) < Math.abs(Date.parse(b.date) - mid)) { b.date = sw; n++; }
  }
  return n;
}

function parseSheet(rows) {
  rows = (Array.isArray(rows) ? rows : []).slice(0, 5000).map((r) => (Array.isArray(r) ? r : []));
  const txt = (v) => String(v ?? '').trim();
  const find = (r, re) => r.findIndex((c) => re.test(txt(c)));
  let hr = -1, col = null;
  for (let i = 0; i < Math.min(rows.length, 15); i++) {
    const r = rows[i];
    const c = { party: find(r, /party|supplier|vendor|creditor|name/i), date: find(r, /bill\s*date|inv(oice)?\s*date|^date$/i),
      no: find(r, /bill\s*no|inv(oice)?\s*no|bill\s*number|^no\.?$/i), amount: find(r, /amount|amt|value|total/i) };
    if (c.party >= 0 && c.date >= 0 && c.amount >= 0) {
      // Optional "Cheque No." + the "Date" beside it (Bopal SA CR.LIST, 27 Nov 2026):
      // a bill with a cheque number comes in already settled.
      c.chq = find(r, /cheque\s*no|chq\.?\s*no/i);
      c.chqDate = c.chq >= 0 ? r.findIndex((x, j) => j > c.chq && /date/i.test(txt(x))) : -1;
      hr = i; col = c; break;
    }
  }
  if (hr < 0) bad('Could not find the columns — the sheet needs Party Name, Bill Date, Bill No and Amount headings');
  const out = [], skipped = [];
  let party = '';
  for (let i = hr + 1; i < rows.length; i++) {
    const r = rows[i];
    const p = txt(r[col.party]);
    if (/^(sub\s*)?total|grand\s*total/i.test(p)) continue;
    if (p) party = p;
    const amount = money(r[col.amount]);
    const date = dateIn(r[col.date]);
    if (amount == null && !date) continue;           // a blank or heading row
    if (!party) { skipped.push(`Row ${i + 1}: no party`); continue; }
    if (!date) { skipped.push(`Row ${i + 1} (${party}): bill date "${txt(r[col.date])}" not read`); continue; }
    if (amount == null) { skipped.push(`Row ${i + 1} (${party}): no amount`); continue; }
    const bill = { party: party.slice(0, 255), date, no: col.no >= 0 ? txt(r[col.no]).slice(0, 64) : '', amount: round2(amount) };
    if (typeof r[col.date] === 'number' || /^\d{5}(\.\d+)?$/.test(txt(r[col.date]))) bill._serial = true;
    const chq = col.chq >= 0 ? txt(r[col.chq]).slice(0, 64) : '';
    if (chq) { bill.chequeNo = chq; bill.chequeDate = (col.chqDate >= 0 && dateIn(r[col.chqDate])) || null; }
    out.push(bill);
  }
  if (!out.length) bad('No bills found under the headings');
  const fixedDates = unswapDates(out);
  for (const b of out) delete b._serial;
  return { bills: out, skipped, fixedDates };
}

function mountRetailCreditors(app, ctx) {
  const { q, ensureSchema, requireAuth, useDb, canOpen, isAdmin, branches } = ctx;

  function route(need, fn) {
    return async (req, res) => {
      try {
        if (!useDb) return res.status(503).json({ error: 'The Creditor List needs the database' });
        await ensureSchema();
        const user = req.session.user;
        if (!(await canOpen(user))) return res.status(403).json({ error: 'You do not have access to the Creditor List' });
        const admin = await isAdmin(user);
        if (need === 'admin' && !admin) return res.status(403).json({ error: 'Only an Admin / HOD can do this' });
        req.rc = { user, admin, by: user.name || user.email || '' };
        const out = await fn(req, res);
        if (out !== undefined && !res.headersSent) res.json(out);
      } catch (e) {
        if (e instanceof UserError) return res.status(e.status).json({ error: e.message });
        console.error('[retail-creditors]', req.method, req.originalUrl, '—', e.stack || e.message);
        if (!res.headersSent) res.status(500).json({ error: 'Something went wrong on the server: ' + e.message });
      }
    };
  }
  async function branchIn(v) {
    const list = await branches();
    const b = list.find((x) => x.toLowerCase() === str(v).toLowerCase());
    if (!b) bad('Choose the shop');
    return b;
  }
  const dOut = (v) => (v instanceof Date ? `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}` : (v ? String(v).slice(0, 10) : null));
  const istToday = () => new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
  const days = (from, to) => Math.round((Date.parse(to + 'T00:00:00Z') - Date.parse(from + 'T00:00:00Z')) / 86400000);

  app.get('/api/retail-creditors/meta', requireAuth, route(null, async (req) => ({ branches: await branches(), admin: req.rc.admin, dueDays: DUE_DAYS, today: istToday() })));

  // Every bill of a shop, worked out: days, overdue, party totals.
  app.get('/api/retail-creditors/bills', requireAuth, route(null, async (req) => {
    const branch = await branchIn(req.query.branch);
    const today = istToday();
    const rows = await q('SELECT * FROM retail_creditor_bills WHERE branch = $1 ORDER BY party, bill_date, id', [branch]);
    const bills = rows.map((r) => {
      const bd = dOut(r.bill_date), cd = dOut(r.cheque_date), sd = dOut(r.sign_date);
      const settled = r.status === 'Settled';
      // Open: days till the planned cheque signing date (else today). Settled: till the cheque was signed.
      const total = days(bd, settled && cd ? cd : (sd || today));
      return { id: r.id, party: r.party, bill_date: bd, bill_no: r.bill_no, amount: Number(r.amount), status: r.status,
        total_days: total, overdue_days: total > DUE_DAYS ? total - DUE_DAYS : 0,
        cheque_no: r.cheque_no || '', cheque_date: cd, sign_date: sd, settled_by: r.settled_by || '', file_name: r.file_name || '' };
    });
    return { branch, today, dueDays: DUE_DAYS, bills };
  }));

  app.post('/api/retail-creditors/preview', requireAuth, route(null, async (req) => {
    const p = parseSheet(req.body?.sheet);
    return { count: p.bills.length, total: round2(p.bills.reduce((a, b) => a + b.amount, 0)), parties: new Set(p.bills.map((b) => b.party.toLowerCase())).size,
      from: p.bills.reduce((a, b) => (a && a < b.date ? a : b.date), null), to: p.bills.reduce((a, b) => (a && a > b.date ? a : b.date), null),
      settled: p.bills.filter((b) => b.chequeNo).length, fixedDates: p.fixedDates, skipped: p.skipped.slice(0, 30), sample: p.bills.slice(0, 8) };
  }));

  // Upload: new bills added; a bill already there (same party, date, no. and amount) is skipped.
  app.post('/api/retail-creditors/upload', requireAuth, route(null, async (req) => {
    const branch = await branchIn(req.body?.branch);
    const p = parseSheet(req.body?.sheet);
    const file = str(req.body?.file_name);
    const signDate = dateIn(req.body?.sign_date) || bad('Pick the cheque signing date');
    const have = await q('SELECT id, party, bill_date, bill_no, amount, status FROM retail_creditor_bills WHERE branch = $1', [branch]);
    const key = (party, date, no, amt) => [party.toLowerCase().replace(/\s+/g, ' '), date, String(no).toLowerCase(), round2(amt).toFixed(2)].join('|');
    const seen = new Set(have.map((r) => key(r.party, dOut(r.bill_date), r.bill_no, Number(r.amount))));
    // An open bill the sheet now shows a cheque against (next month's tab) gets settled.
    const openId = new Map(have.filter((r) => r.status === 'Open').map((r) => [key(r.party, dOut(r.bill_date), r.bill_no, Number(r.amount)), r.id]));
    let added = 0, dup = 0, settled = 0;
    for (const b of p.bills) {
      const k = key(b.party, b.date, b.no, b.amount);
      if (seen.has(k)) {
        dup++;
        if (b.chequeNo && openId.has(k)) {
          await q("UPDATE retail_creditor_bills SET status='Settled', cheque_no=$1, cheque_date=$2, settled_by=$3, settled_at=NOW() WHERE id=$4 AND status='Open'",
            [b.chequeNo, b.chequeDate || istToday(), req.rc.by, openId.get(k)]);
          openId.delete(k); settled++;
        }
        continue;
      }
      seen.add(k);
      if (b.chequeNo) {
        await q(`INSERT INTO retail_creditor_bills (branch, party, bill_date, bill_no, amount, file_name, uploaded_by, status, cheque_no, cheque_date, settled_by, settled_at)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,'Settled',$8,$9,$10,NOW())`,
          [branch, b.party, b.date, b.no, b.amount, file, req.rc.by, b.chequeNo, b.chequeDate || b.date, req.rc.by]);
      } else {
        await q('INSERT INTO retail_creditor_bills (branch, party, bill_date, bill_no, amount, file_name, uploaded_by, sign_date) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
          [branch, b.party, b.date, b.no, b.amount, file, req.rc.by, signDate]);
      }
      added++;
    }
    // One signing date for the shop's whole outstanding list, as their sheet has it.
    await q("UPDATE retail_creditor_bills SET sign_date=$1 WHERE branch=$2 AND status='Open'", [signDate, branch]);
    return { ok: true, added, duplicates: dup, settled, skipped: p.skipped };
  }));

  // Add one bill by hand (30 Nov 2026: "yha se new bill add krne ka option bhi do").
  app.post('/api/retail-creditors/bills', requireAuth, route(null, async (req) => {
    const b = req.body || {};
    const branch = await branchIn(b.branch);
    const party = str(b.party) || bad('Party is required');
    const date = dateIn(b.bill_date) || bad('Bill date is not valid');
    const amount = money(b.amount);
    if (amount == null || amount === 0) bad('Type the amount (minus for a credit note)');
    const no = str(b.bill_no, 64);
    const dup = await q('SELECT id FROM retail_creditor_bills WHERE branch=$1 AND LOWER(party)=LOWER($2) AND bill_date=$3 AND bill_no=$4 AND amount=$5 LIMIT 1',
      [branch, party, date, no, round2(amount)]);
    if (dup.length) bad('This bill is already in the list');
    await q('INSERT INTO retail_creditor_bills (branch, party, bill_date, bill_no, amount, file_name, uploaded_by, sign_date) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
      [branch, party, date, no, round2(amount), 'Added by hand', req.rc.by, dateIn(b.sign_date) || null]);
    return { ok: true };
  }));

  // Settle: cheque number + signing date on one or more bills of the shop.
  app.post('/api/retail-creditors/settle', requireAuth, route(null, async (req) => {
    const branch = await branchIn(req.body?.branch);
    const ids = (Array.isArray(req.body?.ids) ? req.body.ids : []).map(Number).filter((n) => n > 0);
    if (!ids.length) bad('Tick the bills to settle');
    const chequeNo = str(req.body?.cheque_no, 64) || bad('Type the cheque number');
    const chequeDate = dateIn(req.body?.cheque_date) || bad('Pick the cheque signing date');
    const r = await q(`UPDATE retail_creditor_bills SET status='Settled', cheque_no=$1, cheque_date=$2, settled_by=$3, settled_at=NOW()
                        WHERE branch=$4 AND status='Open' AND id IN (${ids.map((_, i) => '$' + (i + 5)).join(',')})`,
      [chequeNo, chequeDate, req.rc.by, branch, ...ids]);
    return { ok: true, settled: r.affectedRows ?? r.rowCount ?? ids.length };
  }));

  // Undo a settle (a wrong cheque entered) — Admin / HOD.
  app.post('/api/retail-creditors/unsettle', requireAuth, route('admin', async (req) => {
    const id = Number(req.body?.id);
    await q(`UPDATE retail_creditor_bills SET status='Open', cheque_no='', cheque_date=NULL, settled_by='', settled_at=NULL WHERE id=$1`, [id]);
    return { ok: true };
  }));

  // Fix or remove one bill — Admin / HOD.
  app.patch('/api/retail-creditors/bills/:id', requireAuth, route('admin', async (req) => {
    const b = req.body || {};
    const date = dateIn(b.bill_date) || bad('Bill date is not valid');
    const amount = money(b.amount);
    if (amount == null) bad('Amount is not valid');
    await q('UPDATE retail_creditor_bills SET party=$1, bill_date=$2, bill_no=$3, amount=$4, sign_date=$5 WHERE id=$6',
      [str(b.party) || bad('Party is required'), date, str(b.bill_no, 64), round2(amount), dateIn(b.sign_date) || null, Number(req.params.id)]);
    return { ok: true };
  }));
  app.delete('/api/retail-creditors/bills/:id', requireAuth, route('admin', async (req) => {
    await q('DELETE FROM retail_creditor_bills WHERE id = $1', [Number(req.params.id)]);
    return { ok: true };
  }));

  /* ── Creditor report mail for approval (Saloni ma'am, 30 Nov 2026) ──
     "Excel upload kiya party-wise, Bopal aur Satellite … ek button ki report
     email ho jaye, email id daal do, report automatically usi email id pe
     chali jaaye … email pe button de do ki email se approve kar de, nahi to
     dashboard pe bhi chalega." One mail per recipient (each with their own
     signed Approve / Reject links, like /qa-action), the open bills
     party-wise with days and overdue, and the bill list attached as Excel.
     The decision is recorded on retail_creditor_reports and shown on the
     page; an Admin can also decide it there. */
  const { getMailer, tokenFor, readToken, actionPage, appOrigin } = ctx;
  const REPORT_TO_KEY = 'retail_creditor_report_to';
  const DEFAULT_REPORT_TO = ['salonianchan@laltd.in'];
  const EMAIL = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/;
  const TOKEN_NS = 'rcr:';
  const h = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const inr = (n) => (n < 0 ? '-' : '') + '₹' + Math.abs(Number(n) || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const dmy = (iso) => (iso ? iso.split('-').reverse().join('-') : '');

  async function reportTo() {
    const r = await q(`SELECT "value" FROM app_config WHERE "key" = $1`, [REPORT_TO_KEY]);
    if (!r.length) return [...DEFAULT_REPORT_TO];
    try { const v = JSON.parse(r[0].value); return Array.isArray(v) ? v.filter((e) => EMAIL.test(e)) : []; } catch { return []; }
  }
  const reportOut = (r) => ({
    id: r.id, branch: r.branch, sent_by: r.sent_by, sent_at: r.sent_at, recipients: r.recipients, bill_count: r.bill_count,
    total: Number(r.total), overdue_total: Number(r.overdue_total), sign_date: dOut(r.sign_date), status: r.status,
    acted_by: r.acted_by || '', acted_at: r.acted_at, remarks: r.remarks || '',
  });

  // Open bills of a shop, worked out the same way as /bills, grouped by party.
  async function openReport(branch) {
    const today = istToday();
    const rows = await q("SELECT * FROM retail_creditor_bills WHERE branch = $1 AND status = 'Open' ORDER BY party, bill_date, id", [branch]);
    const bills = rows.map((r) => {
      const bd = dOut(r.bill_date), sd = dOut(r.sign_date);
      const total = days(bd, sd || today);
      return { party: r.party, bill_date: bd, bill_no: r.bill_no, amount: Number(r.amount), total_days: total, overdue_days: total > DUE_DAYS ? total - DUE_DAYS : 0, sign_date: sd };
    });
    const parties = new Map();
    for (const b of bills) {
      const p = parties.get(b.party) || { party: b.party, bills: 0, amount: 0, overdue: 0, maxDays: 0 };
      p.bills += 1; p.amount = round2(p.amount + b.amount); p.maxDays = Math.max(p.maxDays, b.total_days);
      if (b.overdue_days > 0) p.overdue = round2(p.overdue + b.amount);
      parties.set(b.party, p);
    }
    const signDate = bills.find((b) => b.sign_date)?.sign_date || today;
    return { bills, parties: [...parties.values()].sort((a, b) => a.party.localeCompare(b.party)), signDate,
      total: round2(bills.reduce((a, b) => a + b.amount, 0)), overdue: round2(bills.filter((b) => b.overdue_days > 0).reduce((a, b) => a + b.amount, 0)) };
  }

  function reportHtml(rep, r, buttons, note = '') {
    const th = (t, right) => `<th style="padding:7px 8px;background:#f1f5f9;text-align:${right ? 'right' : 'left'};font-size:12px;color:#334155;border-bottom:1px solid #e2e8f0">${t}</th>`;
    const td = (t, right, extra = '') => `<td style="padding:6px 8px;border-bottom:1px solid #eef2f7;font-size:12.5px;text-align:${right ? 'right' : 'left'};${extra}">${t}</td>`;
    const partyRows = rep.parties.map((p) => `<tr>${td(`<b>${h(p.party)}</b>`)}${td(p.bills, true)}${td(inr(p.amount), true)}${td(p.maxDays, true)}${td(p.overdue ? inr(p.overdue) : '-', true, p.overdue ? 'color:#dc2626;font-weight:bold' : '')}</tr>`).join('');
    return `<div style="font-family:Arial,sans-serif;color:#0f172a;max-width:760px">
      <h2 style="margin:0 0 4px;font-size:18px">Creditor List — ${h(r.branch)}</h2>
      <p style="margin:0 0 14px;color:#475569;font-size:13px">Open bills as on the cheque signing date <b>${dmy(rep.signDate)}</b> · sent by ${h(r.sent_by)} for approval.</p>
      <table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 14px"><tr>
        <td style="padding:10px 16px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px"><div style="font-size:11px;color:#64748b;font-weight:bold">OUTSTANDING</div><div style="font-size:18px;font-weight:bold">${inr(rep.total)}</div><div style="font-size:11px;color:#64748b">${rep.bills.length} bills · ${rep.parties.length} parties</div></td>
        <td style="width:10px"></td>
        <td style="padding:10px 16px;background:#fef2f2;border:1px solid #fecaca;border-radius:8px"><div style="font-size:11px;color:#dc2626;font-weight:bold">OVERDUE (&gt; ${DUE_DAYS} DAYS)</div><div style="font-size:18px;font-weight:bold;color:#dc2626">${inr(rep.overdue)}</div></td>
      </tr></table>
      ${note ? `<div style="margin:0 0 14px;padding:10px 14px;background:#fffbeb;border:1px solid #fde68a;border-radius:8px;font-size:13px;color:#78350f"><b>Remark from ${h(r.sent_by)}:</b><br>${h(note).replace(/\n/g, '<br>')}</div>` : ''}
      ${buttons || ''}
      <table cellpadding="0" cellspacing="0" style="border-collapse:collapse;width:100%;margin-top:8px">
        <tr>${th('Party')}${th('Bills', 1)}${th('Amount', 1)}${th('Oldest (days)', 1)}${th('Overdue', 1)}</tr>
        ${partyRows}
        <tr>${td('<b>Grand Total</b>')}${td(rep.bills.length, true)}${td(`<b>${inr(rep.total)}</b>`, true)}${td('')}${td(`<b>${inr(rep.overdue)}</b>`, true, 'color:#dc2626')}</tr>
      </table>
      <p style="color:#64748b;font-size:12px;margin-top:12px">Bill-wise list (bill date, bill no., days, overdue) is attached as Excel.
        <a href="${h(appOrigin)}/#retail-creditors">Open the Creditor List in the ERP</a></p>
      <p style="color:#94a3b8;font-size:11px;margin-top:18px">Automated mail from the Lallubhai Amichand ERP — Retail Creditor List.</p>
    </div>`;
  }
  function mailButtons(list) {
    const btn = ([label, colour, href]) => `<td style="padding:0 8px 8px 0"><table role="presentation" cellpadding="0" cellspacing="0"><tr><td style="background:${colour};border-radius:6px">
      <a href="${h(href)}" style="display:inline-block;padding:10px 18px;font-family:Arial,sans-serif;font-size:13.5px;font-weight:bold;color:#ffffff;text-decoration:none">${h(label)}</a></td></tr></table></td>`;
    return `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:6px 0 10px"><tr>${list.map(btn).join('')}</tr></table>`;
  }
  function billsXlsx(rep, branch) {
    const XLSX = require('xlsx');
    const aoa = [['Party Name', 'Bill Date', 'Bill No', 'Amount', 'Total Days', 'Overdue Days']];
    let last = null;
    for (const b of rep.bills) {
      if (last && last !== b.party) aoa.push([]);
      aoa.push([b.party, dmy(b.bill_date), b.bill_no, b.amount, b.total_days, b.overdue_days || '']);
      last = b.party;
    }
    aoa.push([], ['Grand Total', '', '', rep.total, '', ''], ['Overdue Total', '', '', rep.overdue, '', '']);
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    ws['!cols'] = [{ wch: 38 }, { wch: 12 }, { wch: 14 }, { wch: 14 }, { wch: 11 }, { wch: 13 }];
    XLSX.utils.book_append_sheet(wb, ws, branch.slice(0, 28) || 'Creditors');
    return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  }

  app.get('/api/retail-creditors/report-settings', requireAuth, route(null, async (req) => {
    const branch = req.query.branch ? await branchIn(req.query.branch) : null;
    const reports = (await q(`SELECT * FROM retail_creditor_reports ${branch ? 'WHERE branch = $1' : ''} ORDER BY id DESC LIMIT 20`, branch ? [branch] : [])).map(reportOut);
    return { to: await reportTo(), reports };
  }));
  // Clear a branch's approval-mail history (with its bills cleared, 22 Dec 2026).
  app.delete('/api/retail-creditors/reports', requireAuth, route('admin', async (req) => {
    const branch = await branchIn(req.query.branch);
    const n = (await q('SELECT COUNT(*) AS n FROM retail_creditor_reports WHERE branch = $1', [branch]))[0].n;
    await q('DELETE FROM retail_creditor_reports WHERE branch = $1', [branch]);
    return { ok: true, deleted: Number(n) };
  }));
  app.post('/api/retail-creditors/report-settings', requireAuth, route('admin', async (req) => {
    const raw = Array.isArray(req.body?.to) ? req.body.to : String(req.body?.to || '').split(/[\s,;]+/);
    const to = [...new Set(raw.map((e) => str(e).toLowerCase()).filter(Boolean))];
    const badOne = to.find((e) => !EMAIL.test(e));
    if (badOne) bad(`"${badOne}" is not an email address`);
    const json = JSON.stringify(to);
    await q(`INSERT INTO app_config ("key","value") VALUES ($1,$2) ON CONFLICT ("key") DO UPDATE SET "value"=$3`, [REPORT_TO_KEY, json, json]);
    return { ok: true, to };
  }));

  app.post('/api/retail-creditors/report', requireAuth, route(null, async (req) => {
    const branch = await branchIn(req.body?.branch);
    // Saloni Ma'am always gets it, on top of the list (Sushil ji, 4 Dec 2026).
    const to = [...new Set([...(await reportTo()), ...DEFAULT_REPORT_TO].map((e) => e.toLowerCase()))];
    const note = str(req.body?.remark, 1000);
    const rep = await openReport(branch);
    if (!rep.bills.length) bad(`${branch} has no open bills to report`);
    const mailer = getMailer();
    if (!mailer) bad('Email is not configured on this server');
    const ins = await q(`INSERT INTO retail_creditor_reports (branch, sent_by, sent_by_email, recipients, bill_count, total, overdue_total, sign_date)
                         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [branch, req.rc.by, str(req.rc.user.email), to.join(', '), rep.bills.length, rep.total, rep.overdue, rep.signDate]);
    const id = ins.insertId ?? (await q('SELECT MAX(id) AS id FROM retail_creditor_reports WHERE branch = $1', [branch]))[0].id;
    const r = { id, branch, sent_by: req.rc.by };
    const xlsx = billsXlsx(rep, branch);
    const fileName = `Creditor List ${branch} ${dmy(rep.signDate)}.xlsx`;
    const failed = [];
    for (const email of to) {
      const url = (d) => `${appOrigin}/rc-action?t=${encodeURIComponent(tokenFor(TOKEN_NS + id, d, email))}`;
      try {
        await mailer.sendMail({
          from: `"Retail Creditor List" <${process.env.SMTP_USER}>`, to: email,
          subject: `Creditor List for approval — ${branch} — ${inr(rep.total)} (overdue ${inr(rep.overdue)})`,
          html: reportHtml(rep, r, mailButtons([['Approve', '#16a34a', url('approve')], ['Reject', '#dc2626', url('reject')]]), note),
          attachments: [{ filename: fileName, content: xlsx }],
        });
      } catch (e) { console.error('[retail-creditors] report mail to', email, 'failed:', e.message); failed.push(email); }
    }
    if (failed.length === to.length) {
      await q('DELETE FROM retail_creditor_reports WHERE id = $1', [id]);
      bad('The mail could not be sent: ' + failed.join(', '));
    }
    console.log('[retail-creditors] report', id, branch, 'mailed to', to.join(', '), failed.length ? '| failed: ' + failed.join(', ') : '');
    return { ok: true, id, to, failed };
  }));

  async function decide(id, decision, remarks, by) {
    const row = (await q('SELECT * FROM retail_creditor_reports WHERE id = $1', [id]))[0];
    if (!row) bad('That report no longer exists');
    if (row.status !== 'Pending') return reportOut(row);
    if (decision === 'reject' && !remarks) bad('Write why it is rejected');
    const status = decision === 'approve' ? 'Approved' : 'Rejected';
    await q("UPDATE retail_creditor_reports SET status=$1, acted_by=$2, acted_at=NOW(), remarks=$3 WHERE id=$4 AND status='Pending'", [status, by, remarks, id]);
    const after = reportOut((await q('SELECT * FROM retail_creditor_reports WHERE id = $1', [id]))[0]);
    // Tell whoever sent it.
    const mailer = getMailer();
    if (mailer && row.sent_by_email && EMAIL.test(row.sent_by_email)) {
      mailer.sendMail({
        from: `"Retail Creditor List" <${process.env.SMTP_USER}>`, to: row.sent_by_email,
        subject: `Creditor List ${status} — ${after.branch} — ${inr(after.total)}`,
        html: `<div style="font-family:Arial,sans-serif;font-size:14px;color:#0f172a">
          <p>The Creditor List for <b>${h(after.branch)}</b> (${after.bill_count} bills, ${inr(after.total)}, overdue ${inr(after.overdue_total)}) sent on ${h(new Date(after.sent_at).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata' }))}
          was <b style="color:${status === 'Approved' ? '#16a34a' : '#dc2626'}">${status}</b> by ${h(by)}.</p>
          ${remarks ? `<p>Remarks: ${h(remarks)}</p>` : ''}
          <p><a href="${h(appOrigin)}/#retail-creditors">Open the Creditor List</a></p></div>`,
      }).catch((e) => console.error('[retail-creditors] decision mail failed:', e.message));
    }
    return after;
  }

  // An Admin decides from the page.
  app.post('/api/retail-creditors/reports/:id/decide', requireAuth, route('admin', async (req) => {
    const decision = req.body?.decision === 'approve' ? 'approve' : req.body?.decision === 'reject' ? 'reject' : bad('Approve or reject?');
    return decide(Number(req.params.id), decision, str(req.body?.remarks, 1000), req.rc.by);
  }));

  /* From the mail: the signed token (report + decision + recipient) is the
     authorisation, like /qa-action. GET shows a confirm page (mail scanners
     follow links); the POST decides. */
  function forToken(token) {
    const claim = readToken(token);
    if (!claim || !String(claim.id).startsWith(TOKEN_NS) || !/^(approve|reject)$/.test(claim.decision)) return null;
    return { claim, id: Number(String(claim.id).slice(TOKEN_NS.length)) };
  }
  const failPage = (lead) => actionPage({ title: 'Link not usable', tone: 'bad', lead: h(lead) });
  const rowsOf = (r) => [['Shop', r.branch], ['Bills', String(r.bill_count)], ['Outstanding', inr(r.total)], ['Overdue', inr(r.overdue_total)], ['Sent by', r.sent_by]];
  function formPage(r, t, claim, error = '') {
    const reject = claim.decision === 'reject';
    const other = `<a href="/rc-action?t=${encodeURIComponent(tokenFor(TOKEN_NS + r.id, reject ? 'approve' : 'reject', claim.email))}">${reject ? 'Approve instead' : 'Reject instead'}</a>`;
    return actionPage({
      title: reject ? 'Reject this Creditor List?' : 'Approve this Creditor List?', tone: reject ? 'bad' : 'good',
      lead: `${reject ? 'Rejecting' : 'Approving'} the open bills of <b>${h(r.branch)}</b> — ${h(r.sent_by)} will be emailed.`,
      rows: rowsOf(r),
      form: `<form method="POST" action="/rc-action"><input type="hidden" name="t" value="${h(t)}">
        ${error ? `<p style="color:#dc2626;font-weight:600;">${h(error)}</p>` : ''}
        <textarea name="remarks" rows="3" placeholder="${reject ? 'Reason (required)' : 'Remarks (optional)'}" style="width:100%;box-sizing:border-box;padding:10px;border:1.5px solid #e2e8f0;border-radius:8px;font:inherit;font-size:14px;margin:0 0 14px;"></textarea>
        <button type="submit">${reject ? 'Yes, reject' : 'Yes, approve'}</button></form>`,
      note: `${other} · <a href="${h(appOrigin)}/#retail-creditors">Open in the ERP</a>`,
    });
  }
  const donePage = (r) => actionPage({ title: 'Already ' + r.status.toLowerCase(), tone: 'plain',
    lead: `This Creditor List is already <b>${h(r.status)}</b>${r.acted_by ? ' by ' + h(r.acted_by) : ''}. Nothing more to do.`, rows: rowsOf(r) });

  app.get('/rc-action', async (req, res) => {
    try {
      if (!useDb) return res.status(503).send(failPage('The Creditor List needs the database.'));
      await ensureSchema();
      const t = forToken(req.query.t);
      if (!t) return res.status(400).send(failPage('This link is not valid. Open the Creditor List in the ERP instead.'));
      const row = (await q('SELECT * FROM retail_creditor_reports WHERE id = $1', [t.id]))[0];
      if (!row) return res.status(404).send(failPage('That report no longer exists.'));
      const r = reportOut(row);
      if (r.status !== 'Pending') return res.send(donePage(r));
      res.send(formPage(r, String(req.query.t), t.claim));
    } catch (e) { res.status(500).send(actionPage({ title: 'Something went wrong', tone: 'bad', lead: h(e.message) })); }
  });
  app.post('/rc-action', async (req, res) => {
    const token = String(req.body?.t || '');
    try {
      if (!useDb) return res.status(503).send(failPage('The Creditor List needs the database.'));
      await ensureSchema();
      const t = forToken(token);
      if (!t) return res.status(400).send(failPage('This link is not valid. Open the Creditor List in the ERP instead.'));
      const row = (await q('SELECT * FROM retail_creditor_reports WHERE id = $1', [t.id]))[0];
      if (!row) return res.status(404).send(failPage('That report no longer exists.'));
      if (row.status !== 'Pending') return res.send(donePage(reportOut(row)));
      let after;
      try { after = await decide(t.id, t.claim.decision, str(req.body?.remarks, 1000), t.claim.email); }
      catch (e) { if (e instanceof UserError) return res.status(400).send(formPage(reportOut(row), token, t.claim, e.message)); throw e; }
      res.send(actionPage({ title: after.status, tone: after.status === 'Approved' ? 'good' : 'bad',
        lead: `The Creditor List of <b>${h(after.branch)}</b> is <b>${h(after.status)}</b>. ${h(after.sent_by)} has been emailed.`, rows: rowsOf(after), note: 'You can close this tab.' }));
    } catch (e) { res.status(500).send(actionPage({ title: 'Could not record the decision', tone: 'bad', lead: h(e.message) })); }
  });

  return {};
}

module.exports = { RC_SCHEMA, mountRetailCreditors, parseSheet, dateIn };
