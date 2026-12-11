'use strict';
/* =====================================================================
   Tally → ERP helpers (Dec 2026: "Daily Report (As per Tally) — iska pura
   data Tally se aayega").

   TallyPrime answers XML over HTTP (F1 Help → Settings → Connectivity →
   "TallyPrime acts as" Server / Both, port 9000). We ask it for four
   collections — Groups, Ledgers, Voucher Types and the Vouchers of a date
   range — and turn the vouchers into the Daily Report's day figures.

   Everything here is pure (no DB, no network except tallyPost), so it can
   be tested on saved Tally replies: see scripts/test-tally.js.

   The XML either comes from the small agent on the Tally computer
   (tools/tally-sync/tally-sync.ps1 → POST /api/retail-sales/tally/push) or
   the ERP fetches it itself when Tally's port is reachable (pull mode).
   ===================================================================== */

/* ── A small XML reader — Tally's replies are plain elements, no
   namespaces; enough for that. Returns { name, attrs, children, text }. */
function parseXml(src) {
  const s = String(src || '')
    .replace(/^﻿/, '')
    .replace(/<\?[\s\S]*?\?>/g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    // Tally writes control characters as &#4; etc. — not legal XML, drop them.
    .replace(/&#(?:x0*[0-8bcef]|x0*1[0-9a-f]|0*(?:[0-8]|1[124-9]|2[0-9]|3[01]));/gi, '');
  const root = { name: '#root', attrs: {}, children: [], text: '' };
  const stack = [root];
  const re = /<!\[CDATA\[([\s\S]*?)\]\]>|<(\/?)([A-Za-z_][\w.:-]*)((?:\s+[^\s=>/]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
  let m;
  while ((m = re.exec(s))) {
    const top = stack[stack.length - 1];
    if (m[1] != null) { top.text += m[1]; continue; }
    if (m[6] != null) { top.text += decode(m[6]); continue; }
    const [, , close, name, rawAttrs, selfClose] = m;
    if (close) {
      // Close up to the matching open tag (forgiving of a stray one).
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].name === name) { stack.length = i; break; }
      }
      continue;
    }
    const attrs = {};
    const ar = /([^\s=>/]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
    let a;
    while ((a = ar.exec(rawAttrs || ''))) attrs[a[1].toUpperCase()] = decode(a[2] != null ? a[2] : a[3]);
    const node = { name: name.toUpperCase(), attrs, children: [], text: '' };
    top.children.push(node);
    if (!selfClose) stack.push(node);
  }
  return root;
}
function decode(t) {
  return String(t)
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}
// Every element called `name` anywhere below `node` (not inside another one of the same name).
function findAll(node, name, out = []) {
  for (const c of node.children) {
    if (c.name === name) out.push(c);
    else findAll(c, name, out);
  }
  return out;
}
const child = (node, name) => node.children.find((c) => c.name === name) || null;
const textOf = (node, name) => { const c = child(node, name); return c ? c.text.trim() : ''; };
const nameOf = (node) => (node.attrs.NAME || textOf(node, 'NAME') || '').trim();
const yes = (v) => /^yes$/i.test(String(v || '').trim());
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
// "-1,180.00" / "1180" / "-1180.00 Dr" → number. Tally: negative = debit.
function amountOf(v) {
  const s = String(v || '').replace(/,/g, '').trim();
  const m = /-?\d+(?:\.\d+)?/.exec(s);
  return m ? Number(m[0]) : 0;
}
function tallyDate(v) {
  const s = String(v || '').trim();
  let m = /^(\d{4})(\d{2})(\d{2})$/.exec(s);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = /^(\d{1,2})-([A-Za-z]{3})-(\d{2,4})$/.exec(s);
  if (m) {
    const mon = 'janfebmaraprmayjunjulaugsepoctnovdec'.indexOf(m[2].toLowerCase()) / 3 + 1;
    if (mon < 1) return null;
    const y = m[3].length === 2 ? `20${m[3]}` : m[3];
    return `${y}-${String(mon).padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  }
  return null;
}

/* ── Requests ─────────────────────────────────────────────────────── */

const xmlEsc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
// Tally's own date words: 11-Dec-2026 (the plain 20261211 form is ignored
// by some releases, which then send the whole year).
const MONS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const ymd = (iso) => { const [y, m, d] = iso.split('-'); return `${Number(d)}-${MONS[Number(m) - 1]}-${y}`; };

function envelope(id, type, fetch, { company, from, to, filter } = {}) {
  const vars = ['<SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>'];
  if (company) vars.push(`<SVCURRENTCOMPANY>${xmlEsc(company)}</SVCURRENTCOMPANY>`);
  if (from) vars.push(`<SVFROMDATE TYPE="Date">${ymd(from)}</SVFROMDATE>`);
  if (to) vars.push(`<SVTODATE TYPE="Date">${ymd(to)}</SVTODATE>`);
  return `<ENVELOPE><HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Collection</TYPE><ID>${id}</ID></HEADER>`
    + `<BODY><DESC><STATICVARIABLES>${vars.join('')}</STATICVARIABLES><TDL><TDLMESSAGE>`
    + `<COLLECTION NAME="${id}" ISMODIFY="No"><TYPE>${type}</TYPE><FETCH>${fetch}</FETCH>${filter ? `<FILTER>${id}Filter</FILTER>` : ''}</COLLECTION>`
    + (filter ? `<SYSTEM TYPE="Formulae" NAME="${id}Filter">${xmlEsc(filter)}</SYSTEM>` : '')
    + '</TDLMESSAGE></TDL></DESC></BODY></ENVELOPE>';
}

// The requests, by key. The agent asks the ERP for these, so a change to a
// request never needs a new agent on the Tally computer.
function requests(company, from, to) {
  return {
    groups: envelope('ErpGroups', 'Group', 'Name, Parent, ReservedName', { company }),
    ledgers: envelope('ErpLedgers', 'Ledger', 'Name, Parent', { company }),
    vtypes: envelope('ErpVchTypes', 'VoucherType', 'Name, Parent, ReservedName', { company }),
    vouchers: envelope('ErpVouchers', 'Voucher',
      'Date, VoucherTypeName, VoucherNumber, PartyLedgerName, IsCancelled, IsOptional, IsDeleted, '
      + 'AllLedgerEntries.LedgerName, AllLedgerEntries.Amount, LedgerEntries.LedgerName, LedgerEntries.Amount',
      // The dates written into the filter too, so it holds whatever Tally
      // makes of the period variables.
      { company, from, to, filter: `$Date >= $$Date:"${ymd(from)}" AND $Date <= $$Date:"${ymd(to)}"` }),
  };
}
const companiesRequest = () => envelope('ErpCompanies', 'Company', 'Name');

/* ── Replies → plain lists ────────────────────────────────────────── */

function tallyError(root) {
  const line = findAll(root, 'LINEERROR')[0];
  return line ? line.text.trim() : '';
}

function parseCompanies(xml) {
  return [...new Set(findAll(parseXml(xml), 'COMPANY').map(nameOf).filter(Boolean))];
}

function parseMasters({ groups, ledgers, vtypes }) {
  const g = findAll(parseXml(groups), 'GROUP').map((n) => ({ name: nameOf(n), parent: textOf(n, 'PARENT'), reserved: n.attrs.RESERVEDNAME || textOf(n, 'RESERVEDNAME') }));
  const l = findAll(parseXml(ledgers), 'LEDGER').map((n) => ({ name: nameOf(n), parent: textOf(n, 'PARENT') }));
  const v = findAll(parseXml(vtypes), 'VOUCHERTYPE').map((n) => ({ name: nameOf(n), parent: textOf(n, 'PARENT'), reserved: n.attrs.RESERVEDNAME || textOf(n, 'RESERVEDNAME') }));
  // A group's primary (reserved) group: walk up the parents.
  const gBy = new Map(g.map((x) => [x.name.toLowerCase(), x]));
  const primary = (name) => {
    let cur = String(name || '').toLowerCase();
    for (let i = 0; i < 30 && cur; i++) {
      const x = gBy.get(cur);
      if (!x) return cur;
      if (x.reserved) return x.reserved.toLowerCase();
      if (!x.parent || x.parent.toLowerCase() === cur || /primary/i.test(x.parent)) return cur;
      cur = x.parent.toLowerCase();
    }
    return cur;
  };
  const kindOf = (p) => (p === 'sundry debtors' ? 'debtor' : p === 'cash-in-hand' ? 'cash' : (p === 'bank accounts' || p === 'bank od a/c') ? 'bank' : 'other');
  const ledgerList = l.filter((x) => x.name).map((x) => ({ name: x.name, parent: x.parent, kind: kindOf(primary(x.parent)) }));
  // A voucher type's base type (Sales / Receipt / …): walk up the parents.
  const vBy = new Map(v.map((x) => [x.name.toLowerCase(), x]));
  const BASE = ['sales', 'credit note', 'receipt', 'payment', 'contra', 'journal', 'purchase', 'debit note', 'memorandum',
    'reversing journal', 'delivery note', 'receipt note', 'rejections in', 'rejections out', 'stock journal', 'physical stock', 'sales order', 'purchase order', 'material in', 'material out', 'job work in order', 'job work out order', 'attendance', 'payroll'];
  const baseOf = (name) => {
    let cur = String(name || '').toLowerCase();
    for (let i = 0; i < 30 && cur; i++) {
      const x = vBy.get(cur);
      if (x && x.reserved && BASE.includes(x.reserved.toLowerCase())) return x.reserved.toLowerCase();
      if (BASE.includes(cur) && (!x || !x.parent || x.parent.toLowerCase() === cur)) return cur;
      if (!x || !x.parent || x.parent.toLowerCase() === cur) return BASE.includes(cur) ? cur : '';
      cur = x.parent.toLowerCase();
    }
    return '';
  };
  const vtypeBase = Object.fromEntries(v.filter((x) => x.name).map((x) => [x.name, baseOf(x.name)]));
  return { ledgers: ledgerList, vtypeBase };
}

function parseVouchers(xml) {
  const root = parseXml(xml);
  const err = tallyError(root);
  if (err) throw new Error('Tally: ' + err);
  const out = [];
  for (const v of findAll(root, 'VOUCHER')) {
    if (yes(textOf(v, 'ISCANCELLED')) || yes(textOf(v, 'ISOPTIONAL')) || yes(textOf(v, 'ISDELETED'))) continue;
    const day = tallyDate(textOf(v, 'DATE'));
    if (!day) continue;
    // ALLLEDGERENTRIES when Tally sends them, else LEDGERENTRIES (invoice
    // mode) — never both, or the voucher counts twice.
    let lists = v.children.filter((c) => c.name === 'ALLLEDGERENTRIES.LIST');
    if (!lists.some((c) => textOf(c, 'LEDGERNAME'))) lists = v.children.filter((c) => c.name === 'LEDGERENTRIES.LIST');
    const entries = lists.map((c) => ({ ledger: textOf(c, 'LEDGERNAME'), dr: r2(-amountOf(textOf(c, 'AMOUNT'))) }))
      .filter((e) => e.ledger && e.dr);
    if (!entries.length) continue;
    out.push({
      day, type: textOf(v, 'VOUCHERTYPENAME') || v.attrs.VCHTYPE || '', number: textOf(v, 'VOUCHERNUMBER'),
      party: textOf(v, 'PARTYLEDGERNAME'), entries,
    });
  }
  return out;
}

/* ── Branch settings: which ledgers are what ──────────────────────────
   cfg: { cash:[], card:[], upi:[], bank:[], voucherTypes:[], cardDirect,
   upiDirect }. A blank cash / bank list falls back to Tally's own groups
   (Cash-in-Hand / Bank Accounts). Card and UPI must be named. */
const listOf = (v) => (Array.isArray(v) ? v : String(v || '').split(/[\n,]/)).map((x) => String(x).trim()).filter(Boolean);

function roleMap(cfg, ledgers) {
  const roles = new Map();
  const set = (names, role) => { for (const n of listOf(names)) roles.set(n.toLowerCase(), role); };
  for (const l of ledgers || []) if (l.kind === 'debtor') roles.set(l.name.toLowerCase(), 'party');
  if (!listOf(cfg.cash).length) for (const l of ledgers || []) if (l.kind === 'cash') roles.set(l.name.toLowerCase(), 'cash');
  if (!listOf(cfg.bank).length) for (const l of ledgers || []) if (l.kind === 'bank') roles.set(l.name.toLowerCase(), 'bank');
  set(cfg.bank, 'bank'); set(cfg.cash, 'cash'); set(cfg.upi, 'upi'); set(cfg.card, 'card');
  return roles;
}

// Suggest the lists from the ledger names (Settings → "Fill from Tally").
function guessRoles(ledgers) {
  const out = { cash: [], card: [], upi: [], bank: [] };
  for (const l of ledgers || []) {
    const n = l.name.toLowerCase();
    if (/\b(card|swipe|edc|pos machine|credit card|debit card|pine ?labs|mswipe)\b/.test(n)) out.card.push(l.name);
    else if (/\b(upi|paytm|gpay|google pay|phone ?pe|bhim|qr|razorpay)\b/.test(n)) out.upi.push(l.name);
    else if (l.kind === 'cash') out.cash.push(l.name);
    else if (l.kind === 'bank') out.bank.push(l.name);
  }
  return out;
}

/* ── Vouchers → day figures ───────────────────────────────────────────
   Per voucher, by its base type:
   - Sales: the voucher's debit side is how the customer paid — cash /
     card / UPI ledger → that sale; a Sundry Debtor → credit sale to that
     party. Tally sales = the whole debit side (bill value).
   - Credit Note (sales return): cash given back → Return; a party
     credited → that party's credit comes down.
   - Everything else (Receipt, Payment, Contra, Journal, cash Purchase…):
     cash debited → cash received; cash credited → deposited in bank (up to
     what a bank ledger got in the same voucher) or else cash expense; a
     card / UPI ledger credited against a bank → money reached the bank (the
     bank's share, so the charge shows as the gap); a Sundry Debtor credited
     → money came back from that party (and, if in cash, also cash received
     — it is in the drawer); a debtor debited → added to the party's credit.
   Returns Map day → { fields, credit: [{ party, sale, received, note }], vouchers }. */
function buildDays(vouchers, { cfg = {}, ledgers = [], vtypeBase = {}, filterOwn = false, knownParties = [] } = {}) {
  const roles = roleMap(cfg, ledgers);
  // Credit parties the ERP already has (some are kept outside Sundry Debtors).
  for (const p of knownParties) if (p && !roles.has(String(p).toLowerCase())) roles.set(String(p).toLowerCase(), 'party');
  const roleOf = (name) => roles.get(String(name).toLowerCase()) || 'other';
  const ownTypes = new Set(listOf(cfg.voucherTypes).map((x) => x.toLowerCase()));
  // Ledgers that only this branch uses (for a company shared by branches).
  const own = new Set([...listOf(cfg.cash), ...listOf(cfg.card), ...listOf(cfg.upi)].map((x) => x.toLowerCase()));
  const baseBy = new Map(Object.entries(vtypeBase).map(([k, b]) => [k.toLowerCase(), b]));
  const baseOf = (t) => {
    const k = String(t || '').toLowerCase();
    if (baseBy.has(k) && baseBy.get(k)) return baseBy.get(k);
    // Unknown type: guess from the name.
    if (/credit note|sales return/.test(k)) return 'credit note';
    if (/sales|pos|invoice/.test(k)) return 'sales';
    if (/receipt/.test(k)) return 'receipt';
    if (/payment/.test(k)) return 'payment';
    if (/contra/.test(k)) return 'contra';
    if (/journal/.test(k)) return 'journal';
    return k;
  };
  const days = new Map();
  const dayOf = (d) => {
    if (!days.has(d)) {
      days.set(d, { fields: { tally_sales: 0, card_sales: 0, card_received: 0, upi_sales: 0, upi_received: 0, cash_sales: 0, cash_received: 0, sales_return: 0, cash_expense: 0, cash_deposit: 0 },
        credit: new Map(), vouchers: 0, sales: 0 });
    }
    return days.get(d);
  };
  const credit = (D, party, sale, received, note) => {
    const k = party.toLowerCase() + '|' + note;
    const c = D.credit.get(k) || { party, sale: 0, received: 0, note };
    c.sale = r2(c.sale + sale); c.received = r2(c.received + received);
    D.credit.set(k, c);
  };
  let skipped = 0;
  for (const v of vouchers) {
    if (filterOwn && !ownTypes.has(String(v.type).toLowerCase()) && !v.entries.some((e) => own.has(e.ledger.toLowerCase()))) { skipped++; continue; }
    const base = baseOf(v.type);
    if (['purchase order', 'sales order', 'memorandum', 'delivery note', 'receipt note', 'stock journal', 'physical stock', 'material in', 'material out', 'attendance', 'payroll', 'reversing journal', 'job work in order', 'job work out order'].includes(base)) continue;
    const by = { cash: 0, card: 0, upi: 0, bank: 0 };
    const parties = new Map();
    let debits = 0;
    for (const e of v.entries) {
      let role = roleOf(e.ledger);
      if (e.dr > 0) debits += e.dr;
      // On a sales bill the debit side is the customer: a ledger that is not
      // cash / card / UPI / bank (a party kept outside Sundry Debtors) is a
      // credit sale to it — round-off and discount lines aside.
      if (role === 'other' && baseOf(v.type) === 'sales' && e.dr >= 1 && !/round|discount|rebate|rounding/i.test(e.ledger)) role = 'party';
      if (role === 'party') parties.set(e.ledger, r2((parties.get(e.ledger) || 0) + e.dr));
      else if (role in by) by[role] = r2(by[role] + e.dr);
    }
    if (!(debits || by.cash || parties.size)) continue;
    const D = dayOf(v.day);
    const f = D.fields;
    D.vouchers++;
    if (base === 'sales') {
      D.sales++;
      f.tally_sales = r2(f.tally_sales + debits);
      f.cash_sales = r2(f.cash_sales + Math.max(by.cash, 0));
      f.card_sales = r2(f.card_sales + Math.max(by.card, 0));
      f.upi_sales = r2(f.upi_sales + Math.max(by.upi, 0));
      if (cfg.cardDirect) f.card_received = r2(f.card_received + Math.max(by.card, 0));
      if (cfg.upiDirect) f.upi_received = r2(f.upi_received + Math.max(by.upi, 0));
      for (const [p, n] of parties) { if (n > 0) credit(D, p, n, 0, ''); else if (n < 0) credit(D, p, 0, -n, ''); }
      continue;
    }
    if (base === 'credit note') {
      f.sales_return = r2(f.sales_return + Math.max(-by.cash, 0));
      for (const [p, n] of parties) { if (n < 0) credit(D, p, 0, -n, 'Sales return'); else if (n > 0) credit(D, p, n, 0, 'Sales return'); }
      continue;
    }
    // Receipt / Payment / Contra / Journal / cash Purchase …
    let bankIn = Math.max(by.bank, 0);
    if (by.cash > 0) f.cash_received = r2(f.cash_received + by.cash);
    if (by.cash < 0) {
      const out = -by.cash;
      const dep = Math.min(out, bankIn);
      bankIn = r2(bankIn - dep);
      f.cash_deposit = r2(f.cash_deposit + dep);
      f.cash_expense = r2(f.cash_expense + out - dep);
    }
    const cc = cfg.cardDirect ? 0 : Math.max(-by.card, 0);
    const uc = cfg.upiDirect ? 0 : Math.max(-by.upi, 0);
    if ((cc || uc) && bankIn > 0) {
      const settled = Math.min(cc + uc, bankIn);
      const cardPart = r2(settled * cc / (cc + uc));
      f.card_received = r2(f.card_received + cardPart);
      f.upi_received = r2(f.upi_received + r2(settled - cardPart));
    }
    const label = v.type && !/^(receipt|journal)$/i.test(v.type) ? v.type : '';
    for (const [p, n] of parties) { if (n < 0) credit(D, p, 0, -n, label); else if (n > 0) credit(D, p, n, 0, label || 'Debit'); }
  }
  const out = new Map();
  for (const [d, D] of [...days.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    out.set(d, { fields: { ...D.fields, tally_sales: D.sales ? D.fields.tally_sales : null }, credit: [...D.credit.values()], vouchers: D.vouchers });
  }
  return { days: out, skipped };
}

/* ── Pull mode: post a request to Tally ourselves ─────────────────── */
function tallyPost(url, xml, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch { return reject(new Error('The Tally address is not a valid URL')); }
    const lib = u.protocol === 'https:' ? require('https') : require('http');
    const body = Buffer.from(xml, 'utf8');
    const req = lib.request(u, { method: 'POST', headers: { 'Content-Type': 'text/xml; charset=utf-8', 'Content-Length': body.length }, timeout: timeoutMs }, (res) => {
      const parts = [];
      res.on('data', (c) => parts.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(parts);
        // Tally may answer in UTF-16 (with a BOM, or every other byte 0).
        const utf16 = (buf[0] === 0xff && buf[1] === 0xfe) || (buf.length > 3 && buf[1] === 0 && buf[3] === 0);
        if (res.statusCode >= 400) return reject(new Error(`Tally answered HTTP ${res.statusCode}`));
        resolve(utf16 ? buf.toString('utf16le') : buf.toString('utf8'));
      });
    });
    req.on('timeout', () => req.destroy(new Error('Tally did not answer in time — is it open, with the company loaded?')));
    req.on('error', reject);
    req.end(body);
  });
}

module.exports = { parseXml, parseCompanies, parseMasters, parseVouchers, buildDays, roleMap, guessRoles, requests, companiesRequest, tallyPost, tallyDate, listOf };
