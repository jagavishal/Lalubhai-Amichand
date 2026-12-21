'use strict';
/* =====================================================================
   Trading PO & PI Approval (route 'trading-docs', Trading Department)
   ---------------------------------------------------------------------
   Two documents of the Trading Division, built from the formats the
   department sent on 1 Dec 2026:

     PO  — "Requisition Extrusion" to Hindalco (Purchase order format.xlsx):
           plant, month, Section No. / Size / Alloy / Cut Length / Packing /
           Qty (MT) / Remarks, numbered "Requisition No. 03/26-27".
     PI  — "PROFORMA INVOICE" to a buyer (Proforma Format.pdf): party, place,
           Description / Qty / Rate / Amount, Freight, SGST+CGST 9% or
           IGST 18%, delivery from Bhiwandi Godown, HDFC bank details.

   Both walk the same flow:

     Create ─► Pending Approval        (mail to Suresh with Approve / Reject)
             ─► Pending Final Approval (mail to Brinda Ma'am with Approve / Reject)
             ─► Approved               (signed PDF mailed to the creator + Suresh)
     Either approver may Reject (reason required) → the creator edits and
     resubmits, which starts again at Suresh.

   Digital signature: each approver keeps a signature image (drawn on the
   page or uploaded; an Admin can set it for them). Approving copies that
   image onto the document — snapshotted, so changing a signature later
   never alters an approved document. The PDF carries both signatures with
   name + IST date-time, and once fully approved a verification code (HMAC
   over the document's content hash and both approvals) with a public
   /tdoc-verify link that confirms the copy is genuine. Any edit after
   approval is impossible; an edit before it changes the content hash.

   Who is who:
   - Page users: anyone with "PO & PI Approval" in Users → Access (Admin/HOD
     by default). They create, edit their rejected ones, and see all.
   - Level 1 approvers: app_config tdoc_l1 (default: the Suresh … Shah login).
   - Final approvers:   app_config tdoc_l2 (default: the Brinda login).
   - Extra mail IDs:    app_config tdoc_cc_emails — copied on the final mail.
   Approvers act from the mail without logging in (/tdoc-action), or here.
   ===================================================================== */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const TDOC_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS tdoc_docs (
     id VARCHAR(16) PRIMARY KEY,
     kind VARCHAR(4) NOT NULL,
     fy VARCHAR(8) NOT NULL,
     seq INT NOT NULL,
     doc_date VARCHAR(10) NOT NULL,
     party VARCHAR(255) NOT NULL DEFAULT '',
     place VARCHAR(255) NOT NULL DEFAULT '',
     plant VARCHAR(128) NOT NULL DEFAULT '',
     month_label VARCHAR(64) NOT NULL DEFAULT '',
     gst_mode VARCHAR(8) NOT NULL DEFAULT 'intra',
     freight DECIMAL(14,2) NOT NULL DEFAULT 0,
     delivery_from VARCHAR(255) NOT NULL DEFAULT '',
     items TEXT,
     totals TEXT,
     remarks TEXT,
     status VARCHAR(32) NOT NULL DEFAULT 'Pending Approval',
     content_hash VARCHAR(64) NOT NULL DEFAULT '',
     l1_by_id VARCHAR(16) DEFAULT NULL,
     l1_by_name VARCHAR(255) DEFAULT '',
     l1_at VARCHAR(32) DEFAULT NULL,
     l1_remarks TEXT,
     l1_sig MEDIUMTEXT,
     l2_by_id VARCHAR(16) DEFAULT NULL,
     l2_by_name VARCHAR(255) DEFAULT '',
     l2_at VARCHAR(32) DEFAULT NULL,
     l2_remarks TEXT,
     l2_sig MEDIUMTEXT,
     rejected_by VARCHAR(255) DEFAULT '',
     rejected_at VARCHAR(32) DEFAULT NULL,
     reject_reason TEXT,
     created_by_id VARCHAR(16) DEFAULT NULL,
     created_by_name VARCHAR(255) DEFAULT '',
     created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
     updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE UNIQUE INDEX uq_tdoc_no ON tdoc_docs (kind, fy, seq)`,
  `CREATE INDEX idx_tdoc_status ON tdoc_docs (status)`,
  `CREATE TABLE IF NOT EXISTS tdoc_log (
     id INT AUTO_INCREMENT PRIMARY KEY,
     doc_id VARCHAR(16) NOT NULL,
     action VARCHAR(40) NOT NULL,
     note TEXT,
     by_id VARCHAR(16) DEFAULT NULL,
     by_name VARCHAR(255) DEFAULT '',
     created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE INDEX idx_tdoc_log_doc ON tdoc_log (doc_id)`,
  `CREATE TABLE IF NOT EXISTS tdoc_signatures (
     user_id VARCHAR(16) PRIMARY KEY,
     image MEDIUMTEXT NOT NULL,
     updated_by VARCHAR(255) DEFAULT '',
     updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
];

const KINDS = { PO: 'PO', PI: 'PI' };
const KIND_LABEL = { PO: 'Purchase Order (Requisition)', PI: 'Proforma Invoice' };
const S = { L1: 'Pending Approval', L2: 'Pending Final Approval', DONE: 'Approved', REJECTED: 'Rejected' };
const STATUSES = Object.values(S);
const TOKEN_NS = 'tdoc:';
const CFG = { l1: 'tdoc_l1', l2: 'tdoc_l2', cc: 'tdoc_cc_emails' };
const L1_SKIP = 'No first approver set';
const PAGE = 'trading-docs';
const PLANTS = ['Renukoot', 'Hirakud', 'Taloja', 'Alupuram', 'Silvassa', 'Kollur'];
const UNITS = ['Kg', 'MT', 'Nos', 'Mtr', 'Pcs'];
const GST = { SGST: 9, CGST: 9, IGST: 18 };
const MAX_ROWS = { PO: 40, PI: 25 };
const SIG_BYTES = 400 * 1024;

// Fixed text of the two formats.
const CO = {
  name: 'LALLUBHAI AMICHAND LIMITED',
  short: 'LALLUBHAI AMICHAND LTD',
  division: '(Trading Division)',
  office: ['Office: 225/227, Dun Appartment, J. Dadaji Road,', 'Tardeo, Mumbai - 400007'],
  dealer: 'Dealer Of Hindalco Industries Limited',
  bank: ['Lallubhai Amichand Ltd', 'Bank Name : HDFC BANK', 'Branch : Tardeo', 'A/c No. 05442560001146', 'IFSC: HDFC0000544'],
};
const DEFAULT_DELIVERY = 'Bhiwandi Godown';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}$/;

/* ── Small helpers ─────────────────────────────────────────────────── */

class UserError extends Error {
  constructor(msg, status = 400) { super(msg); this.status = status; }
}
const bad = (msg) => { throw new UserError(msg); };
const str = (v, max = 255) => String(v ?? '').trim().slice(0, max);
const round2 = (n) => Math.round(n * 100) / 100;
const round3 = (n) => Math.round(n * 1000) / 1000;
const parseJson = (raw, dflt) => { try { const d = typeof raw === 'string' ? JSON.parse(raw) : raw; return d ?? dflt; } catch { return dflt; } };
const escHtml = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const tsOut = (v) => (v instanceof Date ? v.toISOString() : v || null);
const fmtDate = (iso) => { if (!iso) return ''; const [y, m, d] = String(iso).slice(0, 10).split('-'); return `${d}/${m}/${y}`; };
const fmtNum = (n, dp = 2) => Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: dp, maximumFractionDigits: dp });
const fmtQty = (n) => Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 3 });
const inr = (n) => '₹' + fmtNum(n);

function num(v, label, { required = true, dp = 2, min = 0 } = {}) {
  if (v === '' || v == null) { if (required) bad(`${label} is required`); return 0; }
  const n = Number(String(v).replace(/[,₹\s]/g, ''));
  if (!Number.isFinite(n) || n < min) bad(`${label} must be a number${min === 0 ? ' (0 or more)' : ''}`);
  return dp === 3 ? round3(n) : round2(n);
}
function dateIn(v, label) {
  const s = str(v, 10);
  if (!s) bad(`${label} is required`);
  if (!ISO_RE.test(s) || isNaN(new Date(s + 'T00:00:00Z').getTime())) bad(`${label} is not a valid date`);
  return s;
}
// Indian financial year of a date: 2026-12-01 → '26-27', 2027-02-10 → '26-27'.
function fyOf(iso) {
  const [y, m] = String(iso).split('-').map(Number);
  const start = m >= 4 ? y : y - 1;
  return `${String(start % 100).padStart(2, '0')}-${String((start + 1) % 100).padStart(2, '0')}`;
}
const docNo = (d) => `${String(d.seq).padStart(2, '0')}/${d.fy}`;
const docTitle = (d) => `${d.kind === 'PO' ? 'PO / Requisition' : 'PI'} No. ${docNo(d)}`;
function istStamp(iso) {
  if (!iso) return '';
  const t = new Date(new Date(iso).getTime() + 330 * 60000);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(t.getUTCDate())}/${p(t.getUTCMonth() + 1)}/${t.getUTCFullYear()} ${p(t.getUTCHours())}:${p(t.getUTCMinutes())} IST`;
}

// Rupees in words, Indian grouping (lakh / crore).
function inWords(amount) {
  const ones = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve',
    'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
  const tens = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];
  const two = (n) => (n < 20 ? ones[n] : `${tens[Math.floor(n / 10)]}${n % 10 ? ' ' + ones[n % 10] : ''}`);
  const three = (n) => `${n >= 100 ? ones[Math.floor(n / 100)] + ' Hundred' + (n % 100 ? ' ' : '') : ''}${n % 100 ? two(n % 100) : ''}`;
  const words = (n) => {
    if (!n) return 'Zero';
    const parts = [];
    const crore = Math.floor(n / 1e7); n %= 1e7;
    const lakh = Math.floor(n / 1e5); n %= 1e5;
    const thousand = Math.floor(n / 1e3); n %= 1e3;
    if (crore) parts.push(`${words(crore)} Crore`);
    if (lakh) parts.push(`${two(lakh)} Lakh`);
    if (thousand) parts.push(`${two(thousand)} Thousand`);
    if (n) parts.push(three(n));
    return parts.join(' ');
  };
  const rupees = Math.floor(Math.round(amount * 100) / 100);
  const paise = Math.round((amount - rupees) * 100);
  return `Rupees ${words(rupees)}${paise ? ` and ${two(paise)} Paise` : ''} Only`;
}

function parseDataUrl(dataUrl) {
  const m = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(String(dataUrl || ''));
  if (!m || !m[2]) return null;
  return { mimeType: (m[1] || '').toLowerCase(), buffer: Buffer.from(m[3], 'base64') };
}

/* ── The document's printed content ────────────────────────────────── */

// What gets printed — and so what the approvals vouch for. Anything that
// changes these changes content_hash.
function printable(d) {
  return {
    kind: d.kind, fy: d.fy, seq: d.seq, doc_date: d.doc_date, party: d.party, place: d.place,
    plant: d.plant, month_label: d.month_label, gst_mode: d.gst_mode, freight: d.freight,
    delivery_from: d.delivery_from, items: d.items, remarks: d.remarks,
  };
}
const contentHash = (d) => crypto.createHash('sha256').update(JSON.stringify(printable(d))).digest('hex');

function piTotals(items, freight, gstMode) {
  const sub = round2(items.reduce((a, x) => a + x.amount, 0));
  const taxable = round2(sub + freight);
  const intra = gstMode === 'intra';
  const sgst = intra ? round2(taxable * GST.SGST / 100) : 0;
  const cgst = intra ? round2(taxable * GST.CGST / 100) : 0;
  const igst = intra ? 0 : round2(taxable * GST.IGST / 100);
  // Round off to whole rupees (Sushil ji, 3 Dec 2026: "point nahi chahiye") —
  // 50 paise or more goes up, less goes down; the difference is printed.
  const exact = round2(taxable + sgst + cgst + igst);
  const grand = Math.round(exact);
  return { sub, freight, taxable, sgst, cgst, igst, round_off: round2(grand - exact), grand };
}

/* ── PDF ───────────────────────────────────────────────────────────── */

const A4 = [595.28, 841.89];
// The standard fonts are WinAnsi only.
const win = (s) => String(s ?? '')
  .replace(/₹/g, 'Rs.').replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, '-').replace(/…/g, '...')
  .replace(/[^\x20-\x7E\xA0-\xFF]/g, '?');

async function renderPdf(d, { verifyUrl = '', code = '', logo = null } = {}) {
  const { PDFDocument, StandardFonts, rgb, degrees } = require('pdf-lib');
  const pdf = await PDFDocument.create();
  pdf.setTitle(`${KIND_LABEL[d.kind]} ${docNo(d)}`);
  pdf.setAuthor(CO.name);
  pdf.setCreator('LALTD ERP');
  const F = {
    r: await pdf.embedFont(StandardFonts.TimesRoman),
    b: await pdf.embedFont(StandardFonts.TimesRomanBold),
    i: await pdf.embedFont(StandardFonts.TimesRomanItalic),
    bi: await pdf.embedFont(StandardFonts.TimesRomanBoldItalic),
    h: await pdf.embedFont(StandardFonts.Helvetica),
  };
  const black = rgb(0, 0, 0);
  const grey = rgb(0.42, 0.45, 0.5);
  const [W, H] = A4;
  const BOTTOM = 790;            // lowest y (from the top) content may reach
  let page = pdf.addPage(A4);
  const pages = [page];
  const newPage = () => { page = pdf.addPage(A4); pages.push(page); return 50; };

  // Coordinates are measured from the TOP of the page (as the formats are read).
  const text = (s, x, y, { f = F.r, size = 11, align = 'left', w = 0, color = black } = {}) => {
    const t = win(s);
    const tw = f.widthOfTextAtSize(t, size);
    const tx = align === 'center' ? x + (w - tw) / 2 : align === 'right' ? x + w - tw : x;
    page.drawText(t, { x: tx, y: H - y, size, font: f, color });
    return tw;
  };
  const line = (x1, y1, x2, y2, t = 0.8, color = black) => page.drawLine({ start: { x: x1, y: H - y1 }, end: { x: x2, y: H - y2 }, thickness: t, color });
  const wrap = (s, f, size, maxW) => {
    const out = [];
    for (const para of win(s).split(/\r?\n/)) {
      let cur = '';
      for (const word of para.split(/\s+/).filter(Boolean)) {
        const next = cur ? cur + ' ' + word : word;
        if (f.widthOfTextAtSize(next, size) <= maxW) { cur = next; continue; }
        if (cur) out.push(cur);
        // A single word wider than the column is cut.
        let wd = word;
        while (f.widthOfTextAtSize(wd, size) > maxW && wd.length > 1) {
          let k = wd.length - 1;
          while (k > 1 && f.widthOfTextAtSize(wd.slice(0, k), size) > maxW) k--;
          out.push(wd.slice(0, k)); wd = wd.slice(k);
        }
        cur = wd;
      }
      out.push(cur);
    }
    return out.length ? out : [''];
  };
  // Fit one line into a width by shrinking the font (down to 7pt), then cutting.
  const fit = (s, f, size, maxW) => {
    let t = win(s), sz = size;
    while (sz > 7 && f.widthOfTextAtSize(t, sz) > maxW) sz -= 0.5;
    while (t.length > 1 && f.widthOfTextAtSize(t, sz) > maxW) t = t.slice(0, -1);
    return { t, sz };
  };

  async function embedSig(dataUrl) {
    const p = parseDataUrl(dataUrl);
    if (!p) return null;
    try {
      if (p.mimeType === 'image/png') return await pdf.embedPng(p.buffer);
      if (p.mimeType === 'image/jpeg' || p.mimeType === 'image/jpg') return await pdf.embedJpg(p.buffer);
    } catch { /* unreadable image → typed signature */ }
    return null;
  }

  // Two signature slots side by side: Level 1 (left) and Final (right).
  const SIG_H = 112;
  async function signatures(y, L, R) {
    const slotW = 205;
    // Step 1 is left out when it was skipped, and also on a preview/draft
    // while no Level-1 approver is set (Janhavi ji, 21 Dec 2026: only Brinda
    // ma'am signs today). A lone signature sits on the left, right under the
    // "For LALLUBHAI AMICHAND …" line it signs for.
    const noL1 = !d.l1_by_name && (d.l1_remarks === L1_SKIP || !String(d.waitL1 || '').trim());
    const slots = [
      { x: L, by: d.l1_by_name, at: d.l1_at, sig: d.l1_sig, caption: 'Approved by', wait: d.waitL1 },
      { x: R - slotW, by: d.l2_by_name, at: d.l2_at, sig: d.l2_sig, caption: 'Final Approval', wait: d.waitL2 },
    ].filter((s, i) => i || !noL1);
    if (slots.length === 1) slots[0].x = L;
    for (const s of slots) {
      const boxTop = y;
      if (s.by && s.at) {
        const img = await embedSig(s.sig);
        if (img) {
          const scale = Math.min(150 / img.width, 46 / img.height);
          const iw = img.width * scale, ih = img.height * scale;
          page.drawImage(img, { x: s.x, y: H - (boxTop + 48), width: iw, height: ih });
        } else {
          text(s.by, s.x, boxTop + 34, { f: F.bi, size: 17, color: rgb(0.05, 0.16, 0.45) });
        }
        line(s.x, boxTop + 52, s.x + slotW - 20, boxTop + 52, 0.6);
        text(s.by, s.x, boxTop + 66, { f: F.b, size: 11 });
        text(`${s.caption} (digitally signed)`, s.x, boxTop + 78, { f: F.i, size: 8.5, color: grey });
        text(istStamp(s.at), s.x, boxTop + 89, { f: F.r, size: 8.5, color: grey });
      } else {
        page.drawRectangle({ x: s.x, y: H - (boxTop + 52), width: slotW - 20, height: 50, borderColor: rgb(0.75, 0.78, 0.82), borderWidth: 0.7, borderDashArray: [3, 3] });
        text('Pending signature', s.x, boxTop + 31, { f: F.i, size: 9, color: grey, align: 'center', w: slotW - 20 });
        text(s.wait || '', s.x, boxTop + 66, { f: F.b, size: 11 });
        text(s.caption, s.x, boxTop + 78, { f: F.i, size: 8.5, color: grey });
      }
    }
    return y + 100;
  }

  let y;
  if (d.kind === 'PI') {
    const L = 72, R = 523;
    // Header block (centred), as in Proforma Format.pdf.
    y = 56;
    const tw = text('PROFORMA INVOICE', 0, y, { f: F.b, size: 12, align: 'center', w: W });
    line((W - tw) / 2, y + 2, (W + tw) / 2, y + 2, 0.8);
    text(CO.name, 0, y += 15, { f: F.b, size: 12, align: 'center', w: W });
    text(CO.division, 0, y += 15, { size: 11, align: 'center', w: W });
    for (const o of CO.office) text(o, 0, y += 15, { size: 11, align: 'center', w: W });
    text(CO.dealer, 0, y += 15, { f: F.b, size: 11, align: 'center', w: W });
    y += 30;
    text(`PI No.: ${docNo(d)}`, L, y, { f: F.b, size: 11 });
    text(`Date: ${fmtDate(d.doc_date)}`, L, y, { size: 11, align: 'right', w: R - L });
    text('PROFORMA', 0, y += 20, { f: F.b, size: 12, align: 'center', w: W });
    y += 26;
    const lw = F.b.widthOfTextAtSize('Party Name : ', 11);
    text('Party Name : ', L, y, { f: F.b, size: 11 });
    const pLines = wrap(d.party, F.b, 11, R - L - lw);
    pLines.forEach((t, k) => text(t, L + lw, y + k * 13, { f: F.b, size: 11 }));
    y += (pLines.length - 1) * 13;
    text('Place : ', L, y += 15, { f: F.b, size: 11 });
    text(d.place || '', L + F.b.widthOfTextAtSize('Place : ', 11), y, { size: 11 });
    y += 14;

    // Table: Description | Qty | Rate | amount.
    const C = [L, L + 185, L + 245, L + 340, R];
    const head = (top) => {
      line(C[0], top, C[4], top);
      ['Description of Goods', 'Qty', 'Rate', 'Amount'].forEach((h, k) => text(h, C[k] + 5, top + 13, { f: F.b, size: 11 }));
      line(C[0], top + 18, C[4], top + 18);
      return top + 18;
    };
    const TOTALS_H = 7 * 16;
    const FOOT_H = 30 + 16 + 30 + 18 + SIG_H + 70;
    let segTop = y;
    y = head(y) + 6;
    const closeCols = (bottom, cols = C) => cols.forEach((x) => line(x, segTop, x, bottom));
    const minBody = segTop + 18 + 150;
    for (const it of d.items) {
      const dl = wrap(it.description, F.r, 10.5, C[1] - C[0] - 10);
      const rowH = Math.max(dl.length * 12.5 + 8, 30);
      if (y + rowH > BOTTOM) {                        // continue on a new page
        line(C[0], y, C[4], y); closeCols(y);
        text('continued…', C[0], y + 12, { f: F.i, size: 9, color: grey });
        segTop = newPage();
        y = head(segTop) + 6;
      }
      dl.forEach((t, k) => text(t, C[0] + 5, y + 12 + k * 12.5, { size: 10.5 }));
      text(fmtQty(it.qty), C[1] + 5, y + 12, { f: F.b, size: 10.5 });
      if (it.unit) text(it.unit, C[1] + 5, y + 24, { size: 8.5, color: grey });
      text(`${fmtNum(it.rate)}/-`, C[2] + 5, y + 12, { f: F.b, size: 10.5 });
      text(fmtNum(it.amount), C[3], y + 12, { size: 10.5, align: 'right', w: C[4] - C[3] - 6 });
      y += rowH;
    }
    // On a one-page invoice keep the format's tall item box.
    if (pages.length === 1) y = Math.max(y, Math.min(minBody, BOTTOM - TOTALS_H));
    if (y + TOTALS_H > BOTTOM) {
      line(C[0], y, C[4], y); closeCols(y);
      segTop = newPage(); y = segTop; line(C[0], y, C[4], y);
    }
    // Totals in the Rate/Amount columns; Description and Qty run down beside them.
    const t = d.totals;
    const rows = [
      ['TOTAL', fmtNum(t.sub)], ['Freight', t.freight ? fmtNum(t.freight) : '-'], ['TOTAL', fmtNum(t.taxable)],
      [`SGST ${GST.SGST}%`, d.gst_mode === 'intra' ? fmtNum(t.sgst) : '-'], [`CGST ${GST.CGST}%`, d.gst_mode === 'intra' ? fmtNum(t.cgst) : '-'],
      [`IGST ${GST.IGST}%`, d.gst_mode === 'inter' ? fmtNum(t.igst) : '-'],
      ...(t.round_off ? [['Round Off', (t.round_off > 0 ? '+' : '') + fmtNum(t.round_off)]] : []),
      ['TOTAL', fmtNum(t.grand)],
    ];
    rows.forEach(([k, v], n) => {
      line(C[2], y, C[4], y);
      const last = n === rows.length - 1;
      text(k, C[2] + 5, y + 12, { f: F.b, size: 11 });
      text(v, C[3], y + 12, { f: last ? F.b : F.r, size: 11, align: 'right', w: C[4] - C[3] - 6 });
      y += 16;
    });
    line(C[0], y, C[4], y);
    closeCols(y);

    if (y + FOOT_H > BOTTOM + 30) y = newPage();
    const words = wrap(`Amount in words: ${inWords(t.grand)}`, F.i, 9.5, R - L);
    words.forEach((w, k) => text(w, L, y + 13 + k * 11, { f: F.i, size: 9.5 }));
    y += 13 + (words.length - 1) * 11;
    text('E & O.E', L, y += 17, { f: F.b, size: 11 });
    text(`Delivery From ${d.delivery_from || DEFAULT_DELIVERY}`, L, y += 22, { size: 11 });
    if (d.remarks) {
      for (const r of wrap(d.remarks, F.r, 10, R - L).slice(0, 4)) text(r, L, y += 13, { size: 10 });
    }
    text(`For ${CO.name}`, L, y += 30, { f: F.b, size: 11 });
    y = await signatures(y + 8, L, R);
    CO.bank.forEach((b, k) => text(b, L, y + 10 + k * 13.5, { size: 10.5 }));
    y += 10 + CO.bank.length * 13.5;
  } else {
    // PO — "Requisition Extrusion", as in Purchase order format.xlsx.
    const L = 58, R = 537;
    const C = [L, L + 62, L + 160, L + 228, L + 290, L + 352, L + 410, R];
    if (logo) {
      try {
        const img = await pdf.embedPng(logo);
        page.drawImage(img, { x: L, y: H - 92, width: 56, height: 56 });
      } catch { /* no logo */ }
    }
    y = 62;
    text('Requisition Extrusion', 0, y, { f: F.b, size: 15, align: 'center', w: W });
    y = 104;
    // Info grid, three rows like A5:G7.
    const rowH = 20;
    const grid = [
      [[0, 5, `Name of the Party : ${CO.name} ${CO.division}`, F.b], [5, 7, `Date: ${fmtDate(d.doc_date)}`, F.b]],
      [[0, 2, 'Requisition for the month', F.r], [2, 5, d.month_label, F.b], [5, 7, '', F.r]],
      [[0, 1, 'Plant Name', F.r], [1, 4, d.plant, F.b], [4, 7, `Requisition No. ${docNo(d)}`, F.b]],
    ];
    line(C[0], y, C[7], y);
    for (const r of grid) {
      for (const [a, b, s, f] of r) {
        const { t, sz } = fit(s, f, 10.5, C[b] - C[a] - 8);
        text(t, C[a] + 4, y + 14, { f, size: sz });
        line(C[a], y, C[a], y + rowH);
      }
      line(C[7], y, C[7], y + rowH);
      y += rowH;
      line(C[0], y, C[7], y);
    }
    y += 14;
    const heads = ['Section No.', 'Part ID / Size in mm', 'Alloy/Temp', 'Cut Length', 'Packing', 'Qty (MT)', 'Remarks'];
    const head = (top) => {
      line(C[0], top, C[7], top);
      heads.forEach((h, k) => {
        const ls = wrap(h, F.b, 10, C[k + 1] - C[k] - 6);
        ls.forEach((t, n) => text(t, C[k], top + 13 + n * 11, { f: F.b, size: 10, align: 'center', w: C[k + 1] - C[k] }));
      });
      line(C[0], top + 28, C[7], top + 28);
      return top + 28;
    };
    let segTop = y;
    y = head(y);
    const closeCols = (bottom) => C.forEach((x) => line(x, segTop, x, bottom));
    const rows = d.items.slice();
    const pad = Math.max(0, 8 - rows.length);           // the format's blank lines
    for (let n = 0; n < rows.length + pad; n++) {
      const it = rows[n];
      const cells = it ? [it.section, it.size, it.alloy, it.cut_length, it.packing, fmtQty(it.qty), it.remarks] : [];
      const wrapped = cells.map((c, k) => (k === 1 || k === 6 ? wrap(c, F.r, 10, C[k + 1] - C[k] - 6).slice(0, 3) : [fit(c, F.r, 10, C[k + 1] - C[k] - 6)]));
      const h = Math.max(18, ...wrapped.map((w) => w.length * 11.5 + 6));
      if (y + h > BOTTOM) {
        closeCols(y);
        segTop = newPage();
        y = head(segTop);
      }
      wrapped.forEach((w, k) => w.forEach((ln, m) => {
        const o = typeof ln === 'string' ? { t: ln, sz: 10 } : ln;
        text(o.t, C[k], y + 12.5 + m * 11.5, { size: o.sz, align: 'center', w: C[k + 1] - C[k], f: k === 5 ? F.b : F.r });
      }));
      y += h;
      line(C[0], y, C[7], y, 0.5);
    }
    if (y + 20 > BOTTOM) { closeCols(y); segTop = newPage(); y = segTop; line(C[0], y, C[7], y); }
    const total = round3(d.items.reduce((a, x) => a + x.qty, 0));
    text('Total', C[4], y + 13.5, { f: F.b, size: 10.5, align: 'center', w: C[5] - C[4] });
    text(fmtQty(total), C[5], y + 13.5, { f: F.b, size: 10.5, align: 'center', w: C[6] - C[5] });
    y += 20;
    line(C[0], y, C[7], y);
    closeCols(y);
    if (y + 40 + SIG_H > BOTTOM + 30) y = newPage();
    if (d.remarks) {
      for (const r of wrap(`Note: ${d.remarks}`, F.r, 10, R - L).slice(0, 4)) text(r, L, y += 14, { size: 10 });
    }
    text(`For ${CO.short}`, L, y += 28, { f: F.b, size: 11 });
    y = await signatures(y + 8, L, R);
  }

  // Every page: draft watermark until final approval, verification line after.
  pages.forEach((p, n) => {
    page = p;
    if (d.status !== S.DONE) {
      const label = d.status === S.REJECTED ? 'REJECTED' : 'DRAFT - PENDING APPROVAL';
      const size = d.status === S.REJECTED ? 90 : 44;
      const w = F.b.widthOfTextAtSize(label, size);
      p.drawText(label, {
        x: W / 2 - (w / 2) * Math.cos(Math.PI / 5), y: H / 2 - (w / 2) * Math.sin(Math.PI / 5),
        size, font: F.b, color: rgb(0.86, 0.15, 0.15), opacity: 0.13, rotate: degrees(36),
      });
    }
    const foot = d.status === S.DONE && code
      ? `Digitally approved via LALTD ERP  |  Verification code ${code}${verifyUrl ? '  |  Verify: ' + verifyUrl : ''}`
      : `${d.status} - not valid until final approval`;
    const { t, sz } = fit(foot, F.h, 7, W - 80);
    page.drawText(t, { x: 40, y: 22, size: sz, font: F.h, color: grey });
    if (pages.length > 1) page.drawText(`Page ${n + 1} of ${pages.length}`, { x: W - 90, y: 22, size: 7, font: F.h, color: grey });
  });
  return Buffer.from(await pdf.save());
}

/* ── Mail shell ────────────────────────────────────────────────────── */

function mailHtml({ heading, colour = '#0150AA', lead, rows = [], extraHtml = '', actions = '', footer, link }) {
  const cells = rows
    .filter(([, v]) => v !== undefined && v !== null && String(v) !== '')
    .map(([k, v]) => `<tr>
        <td style="padding:8px;background:#f8fafc;font-weight:600;color:#374151;width:170px;border-bottom:1px solid #eef2f7">${escHtml(k)}</td>
        <td style="padding:8px;color:#374151;border-bottom:1px solid #eef2f7">${v}</td>
      </tr>`).join('');
  return `
    <div style="font-family:Arial,sans-serif;max-width:640px;padding:24px;border:1px solid #e2e8f0;border-radius:8px">
      <h2 style="color:${colour};margin:0 0 16px;font-size:19px">${heading}</h2>
      <p style="color:#374151">${lead}</p>
      ${cells ? `<table style="width:100%;border-collapse:collapse;margin:16px 0">${cells}</table>` : ''}
      ${extraHtml}
      ${actions}
      ${footer ? `<p style="color:#374151">${footer}</p>` : ''}
      ${link ? `<p><a href="${escHtml(link)}" style="display:inline-block;background:#0150AA;color:#fff;padding:9px 18px;border-radius:6px;text-decoration:none;font-weight:600">Open in ERP</a></p>` : ''}
      <p style="color:#94a3b8;font-size:12px;margin-top:24px">This is an automated notification from the Lallubhai Amichand ERP — Trading PO &amp; PI Approval.</p>
    </div>`;
}
function mailButtons(list) {
  const btn = ([label, colour, href]) => `<td style="padding:0 8px 8px 0">
      <table role="presentation" cellpadding="0" cellspacing="0" style="border-collapse:separate">
        <tr><td style="background:${colour};border-radius:6px">
          <a href="${escHtml(href)}" style="display:inline-block;padding:10px 18px;font-family:Arial,sans-serif;
             font-size:13.5px;font-weight:bold;color:#ffffff;text-decoration:none">${escHtml(label)}</a>
        </td></tr>
      </table>
    </td>`;
  return `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:16px 0 6px"><tr>${list.map(btn).join('')}</tr></table>`;
}
function itemsTableHtml(d) {
  const th = (h, r) => `<th style="padding:6px;background:#f1f5f9;text-align:${r ? 'right' : 'left'};font-size:12px;color:#334155">${h}</th>`;
  const td = (v, r, b) => `<td style="padding:6px;border-bottom:1px solid #eef2f7;font-size:12.5px;${r ? 'text-align:right;' : ''}${b ? 'font-weight:bold;' : ''}">${v}</td>`;
  if (d.kind === 'PO') {
    const rows = d.items.map((x) => `<tr>${[x.section, x.size, x.alloy, x.cut_length, x.packing].map((v) => td(escHtml(v))).join('')}${td(fmtQty(x.qty), true, true)}${td(escHtml(x.remarks))}</tr>`).join('');
    const total = round3(d.items.reduce((a, x) => a + x.qty, 0));
    return `<table style="width:100%;border-collapse:collapse;border:1px solid #e2e8f0;margin:4px 0 14px"><tr>${['Section No.', 'Size (mm)', 'Alloy/Temp', 'Cut Length', 'Packing'].map((h) => th(h)).join('')}${th('Qty (MT)', true)}${th('Remarks')}</tr>${rows}
      <tr><td colspan="5" style="padding:6px;text-align:right;font-weight:bold;font-size:12.5px">Total</td>${td(fmtQty(total), true, true)}<td></td></tr></table>`;
  }
  const rows = d.items.map((x) => `<tr>${td(escHtml(x.description).replace(/\n/g, '<br>'))}${td(`${fmtQty(x.qty)} ${escHtml(x.unit)}`, true)}${td(inr(x.rate), true)}${td(inr(x.amount), true, true)}</tr>`).join('');
  const t = d.totals;
  const tot = [['Sub Total', t.sub], ['Freight', t.freight], ...(d.gst_mode === 'intra' ? [['SGST 9%', t.sgst], ['CGST 9%', t.cgst]] : [['IGST 18%', t.igst]]), ...(t.round_off ? [['Round Off', t.round_off]] : []), ['Grand Total', t.grand]]
    .map(([k, v], n, a) => `<tr><td colspan="3" style="padding:5px 6px;text-align:right;font-size:12.5px;${n === a.length - 1 ? 'font-weight:bold;' : ''}">${k}</td>${td(inr(v), true, n === a.length - 1)}</tr>`).join('');
  return `<table style="width:100%;border-collapse:collapse;border:1px solid #e2e8f0;margin:4px 0 14px"><tr>${th('Description')}${th('Qty', true)}${th('Rate', true)}${th('Amount', true)}</tr>${rows}${tot}</table>`;
}

/* ===================================================================== */

function mountTradingDocs(app, ctx) {
  const {
    q, pool, ensureSchema, requireAuth, withSeqId, getMailer, notifyAddressFor,
    istToday, appOrigin, useDb, tokenFor, readToken, actionPage, canOpenPage, isAdminUser, secret,
  } = ctx;

  const today = () => istToday().iso;
  const pageLink = () => `${appOrigin}/#${PAGE}`;
  let logoBuf = null;
  try { logoBuf = fs.readFileSync(path.join(__dirname, 'templates', 'la-logo-small.png')); } catch { /* optional */ }

  /* ── Settings ──────────────────────────────────────────────────── */

  async function readCfg(name) {
    try {
      const rows = await q(`SELECT "value" FROM app_config WHERE "key" = $1`, [CFG[name]]);
      if (rows.length) return JSON.parse(rows[0].value);
    } catch (e) {
      if (!(e instanceof SyntaxError)) console.error('[tdoc] could not read setting', name, '—', e.message);
    }
    return null;
  }
  async function writeCfg(name, value) {
    const json = JSON.stringify(value);
    await q(`INSERT INTO app_config ("key","value") VALUES ($1,$2) ON CONFLICT ("key") DO UPDATE SET "value"=$3`, [CFG[name], json, json]);
  }
  async function activeUsers() {
    const rows = await q(`SELECT id, name, email, department, roles, active FROM users ORDER BY name`);
    return rows.filter((u) => Number(u.active ?? 1) !== 0);
  }
  async function settings() {
    const [l1, l2, cc, users] = await Promise.all([readCfg('l1'), readCfg('l2'), readCfg('cc'), activeUsers()]);
    const live = new Set(users.map((u) => u.id));
    const ids = (list) => (Array.isArray(list) ? list.map(String).filter((id) => live.has(id)) : null);
    const nm = (u) => String(u.name || '').toLowerCase();
    // Defaults by name until an Admin saves Settings: Suresh (K) Shah → Brinda.
    const sureshes = users.filter((u) => /\bsuresh\b/.test(nm(u)) && /\bshah\b/.test(nm(u)));
    const brindas = users.filter((u) => /\bbrinda\b/.test(nm(u)));
    return {
      l1: ids(l1) ?? sureshes.slice(0, 1).map((u) => u.id),
      l2: ids(l2) ?? (brindas.find((u) => /kapur/.test(nm(u))) ? [brindas.find((u) => /kapur/.test(nm(u)))] : brindas.slice(0, 1)).map((u) => u.id),
      cc: Array.isArray(cc) ? cc.filter((e) => EMAIL_RE.test(e)) : [],
      l1Set: Array.isArray(l1), l2Set: Array.isArray(l2),
      users,
    };
  }
  const namesOf = (cfg, ids) => ids.map((id) => cfg.users.find((u) => u.id === id)?.name).filter(Boolean);

  /* ── Who is asking ─────────────────────────────────────────────── */

  function route(need, fn) {
    return async (req, res) => {
      try {
        if (!useDb) return res.status(503).json({ error: 'PO & PI Approval needs the database — it is not available in local JSON mode' });
        await ensureSchema();
        const user = req.session.user;
        if (!user) return res.status(401).json({ error: 'Please log in again' });
        const cfg = await settings();
        const me = {
          user, cfg, by: user.name || user.email || '',
          page: await canOpenPage(user),
          l1: cfg.l1.includes(user.id),
          l2: cfg.l2.includes(user.id),
        };
        me.settings = !!user.isSuperAdmin || (me.page && isAdminUser(user));
        if (!me.page && !me.l1 && !me.l2) return res.status(403).json({ error: 'You do not have access to PO & PI Approval — ask an Admin to give it from Users → Access' });
        if (need === 'page' && !me.page) return res.status(403).json({ error: 'Only the Trading team can do this' });
        if (need === 'settings' && !me.settings) return res.status(403).json({ error: 'Only an Admin/HOD can change these settings' });
        req.td = me;
        const out = await fn(req, res);
        if (out !== undefined && !res.headersSent) res.json(out);
      } catch (e) {
        if (e instanceof UserError) return res.status(e.status).json({ error: e.message });
        console.error('[tdoc]', req.method, req.originalUrl, '—', e.stack || e.message);
        if (!res.headersSent) res.status(500).json({ error: 'Something went wrong on the server: ' + e.message });
      }
    };
  }

  async function logStep(id, action, note, by) {
    await q(`INSERT INTO tdoc_log (doc_id, action, note, by_id, by_name) VALUES ($1,$2,$3,$4,$5)`,
      [id, action, String(note || '').slice(0, 4000), by?.id || null, by?.name || 'System']);
  }
  const actor = (me) => ({ id: me.user.id, name: me.by });

  /* ── Row shape ─────────────────────────────────────────────────── */

  function docOut(r, { sigs = false } = {}) {
    const d = {
      id: r.id, kind: r.kind, fy: r.fy, seq: Number(r.seq), doc_date: r.doc_date, party: r.party || '', place: r.place || '',
      plant: r.plant || '', month_label: r.month_label || '', gst_mode: r.gst_mode || 'intra', freight: Number(r.freight || 0),
      delivery_from: r.delivery_from || '', items: parseJson(r.items, []), totals: parseJson(r.totals, {}), remarks: r.remarks || '',
      status: r.status, content_hash: r.content_hash || '',
      l1_by_id: r.l1_by_id || null, l1_by_name: r.l1_by_name || '', l1_at: r.l1_at || null, l1_remarks: r.l1_remarks || '',
      l2_by_id: r.l2_by_id || null, l2_by_name: r.l2_by_name || '', l2_at: r.l2_at || null, l2_remarks: r.l2_remarks || '',
      rejected_by: r.rejected_by || '', rejected_at: r.rejected_at || null, reject_reason: r.reject_reason || '',
      created_by_id: r.created_by_id || null, created_by_name: r.created_by_name || '',
      created_at: tsOut(r.created_at), updated_at: tsOut(r.updated_at),
    };
    d.no = docNo(d);
    if (d.kind === 'PO') d.total_qty = round3(d.items.reduce((a, x) => a + Number(x.qty || 0), 0));
    if (sigs) { d.l1_sig = r.l1_sig || ''; d.l2_sig = r.l2_sig || ''; }
    return d;
  }

  function rights(d, me) {
    const mine = d.created_by_id === me.user.id;
    return {
      approve1: d.status === S.L1 && me.l1,
      approve2: d.status === S.L2 && me.l2,
      edit: me.page && (d.status === S.L1 || d.status === S.REJECTED) && (mine || me.settings),
      resend: me.page && (d.status === S.L1 || d.status === S.L2),
      del: !!me.user.isSuperAdmin || (me.page && d.status !== S.DONE && (mine || me.settings)),
    };
  }

  async function loadDoc(id, { sigs = false } = {}) {
    const row = (await q('SELECT * FROM tdoc_docs WHERE id = $1', [id]))[0];
    if (!row) throw new UserError('Document not found', 404);
    return docOut(row, { sigs });
  }

  // HMAC over the content and both approvals: what the verify page checks.
  const verifyCode = (d) => crypto.createHmac('sha256', secret)
    .update(`tdoc|${d.id}|${d.content_hash}|${d.l1_by_name}|${d.l1_at}|${d.l2_by_name}|${d.l2_at}`)
    .digest('hex').slice(0, 12).toUpperCase();
  const verifyUrl = (d) => `${appOrigin}/tdoc-verify?id=${encodeURIComponent(d.id)}&c=${verifyCode(d)}`;

  async function pdfFor(d) {
    const cfg = await settings();
    const full = d.l1_sig === undefined ? await loadDoc(d.id, { sigs: true }) : d;
    full.waitL1 = namesOf(cfg, cfg.l1).join(' / ');
    full.waitL2 = namesOf(cfg, cfg.l2).join(' / ');
    const done = full.status === S.DONE;
    return renderPdf(full, { logo: logoBuf, code: done ? verifyCode(full) : '', verifyUrl: done ? verifyUrl(full) : '' });
  }
  const pdfName = (d) => `${d.kind}-${docNo(d).replace('/', '-')}${d.kind === 'PI' && d.party ? '-' + d.party.replace(/[^\w]+/g, '-').slice(0, 30) : ''}.pdf`;

  /* ── Signatures ────────────────────────────────────────────────── */

  async function signatureOf(userId) {
    const r = (await q('SELECT image FROM tdoc_signatures WHERE user_id = $1', [userId]))[0];
    return r?.image || '';
  }
  function checkSig(image) {
    const p = parseDataUrl(image);
    if (!p || !['image/png', 'image/jpeg'].includes(p.mimeType)) bad('The signature must be a PNG or JPG image');
    if (p.buffer.length > SIG_BYTES) bad('The signature image must be under 400 KB — crop it or draw it instead');
    if (p.buffer.length < 200) bad('The signature looks empty — draw it again');
    return image;
  }

  /* ── Mail ──────────────────────────────────────────────────────── */

  async function addressOf(userId) {
    if (!userId) return '';
    const u = (await q('SELECT id, email, active FROM users WHERE id = $1', [userId]))[0];
    if (!u || Number(u.active ?? 1) === 0) return '';
    const e = await notifyAddressFor(u.id, u.email);
    return e && EMAIL_RE.test(e) ? e : '';
  }
  async function approversWithMail(cfg, ids) {
    const out = [];
    for (const id of ids) {
      const email = await addressOf(id);
      const u = cfg.users.find((x) => x.id === id);
      if (email) out.push({ id, name: u?.name || email, email });
    }
    return out;
  }
  const uniq = (list) => {
    const seen = new Set();
    return list.filter((e) => { const k = String(e || '').toLowerCase(); if (!k || seen.has(k)) return false; seen.add(k); return true; });
  };

  function summaryRows(d) {
    const rows = [['Document', `<b>${escHtml(KIND_LABEL[d.kind])} — No. ${escHtml(d.no)}</b>`], ['Date', fmtDate(d.doc_date)]];
    if (d.kind === 'PO') rows.push(['Plant', escHtml(d.plant)], ['For the Month', escHtml(d.month_label)], ['Total Qty', `<b>${fmtQty(d.total_qty)} MT</b>`]);
    else rows.push(['Party', `<b>${escHtml(d.party)}</b>`], ['Place', escHtml(d.place)], ['GST', d.gst_mode === 'intra' ? 'SGST 9% + CGST 9%' : 'IGST 18%'], ['Grand Total', `<b>${inr(d.totals.grand)}</b>`]);
    rows.push(['Created By', escHtml(d.created_by_name)]);
    if (d.l1_by_name) rows.push(['Approved By', `${escHtml(d.l1_by_name)} — ${escHtml(istStamp(d.l1_at))}${d.l1_remarks ? '<br><i>' + escHtml(d.l1_remarks) + '</i>' : ''}`]);
    if (d.l2_by_name) rows.push(['Final Approval', `${escHtml(d.l2_by_name)} — ${escHtml(istStamp(d.l2_at))}${d.l2_remarks ? '<br><i>' + escHtml(d.l2_remarks) + '</i>' : ''}`]);
    if (d.remarks) rows.push(['Remarks', escHtml(d.remarks).replace(/\n/g, '<br>')]);
    return rows;
  }

  async function send(mailer, msg, tag) {
    await mailer.sendMail({ from: `"Trading Approvals" <${process.env.SMTP_USER}>`, ...msg });
    console.log('[tdoc]', tag, 'mailed to', msg.to, msg.cc ? '| cc: ' + msg.cc : '');
  }

  async function mailApprovers(mailer, d, level) {
    const cfg = await settings();
    const list = await approversWithMail(cfg, level === 1 ? cfg.l1 : cfg.l2);
    if (!list.length) return console.log('[tdoc] no approver address for level', level, '—', d.id);
    const pdf = await pdfFor(d);
    const label = KIND_LABEL[d.kind];
    for (const a of list) {
      const url = (decision) => `${appOrigin}/tdoc-action?t=${encodeURIComponent(tokenFor(TOKEN_NS + d.id, decision + level, a.email))}`;
      await send(mailer, {
        to: a.email,
        subject: `${level === 1 ? 'Approval' : 'Final approval'} needed: ${d.kind} No. ${d.no}${d.kind === 'PI' ? ' — ' + d.party + ' ' + inr(d.totals.grand) : ' — ' + d.plant + ' ' + fmtQty(d.total_qty) + ' MT'}`,
        attachments: [{ filename: pdfName(d), content: pdf, contentType: 'application/pdf' }],
        html: mailHtml({
          heading: `${label} — ${level === 1 ? 'Your Approval Needed' : 'Final Approval Needed'}`,
          lead: level === 1
            ? `Hi <b>${escHtml(a.name)}</b>, <b>${escHtml(d.created_by_name)}</b> has created ${d.kind} No. <b>${escHtml(d.no)}</b>. Please check and approve or reject.`
            : d.l1_by_name
              ? `Hi <b>${escHtml(a.name)}</b>, ${d.kind} No. <b>${escHtml(d.no)}</b> has been approved by <b>${escHtml(d.l1_by_name)}</b> and now needs your final approval.`
              : `Hi <b>${escHtml(a.name)}</b>, <b>${escHtml(d.created_by_name)}</b> has created ${d.kind} No. <b>${escHtml(d.no)}</b>. It needs your final approval.`,
          rows: summaryRows(d), extraHtml: itemsTableHtml(d),
          actions: mailButtons([['Approve & Sign', '#16a34a', url('approve')], ['Reject', '#dc2626', url('reject')]]),
          footer: 'Each button opens a confirm page — no login needed. Approving puts your digital signature on the document. The draft PDF is attached.',
          link: pageLink(),
        }),
      }, `L${level} → ${a.name}`);
    }
  }

  // Fire-and-forget: a mail problem must never fail the step that caused it.
  function notify(id, stage) {
    (async () => {
      const mailer = getMailer();
      if (!mailer) { console.log('[tdoc] mail not sent (no SMTP) —', stage, id); return; }
      const d = await loadDoc(id, { sigs: true });
      if (stage === 'submitted') return mailApprovers(mailer, d, 1);
      if (stage === 'l1') return mailApprovers(mailer, d, 2);
      const creator = await addressOf(d.created_by_id);
      const l1 = await addressOf(d.l1_by_id);
      if (stage === 'final') {
        const cfg = await settings();
        const to = uniq([creator, l1]);
        const cc = uniq(cfg.cc).filter((e) => !to.some((t) => t.toLowerCase() === e.toLowerCase()));
        if (!to.length && !cc.length) return;
        await send(mailer, {
          to: (to.length ? to : cc).join(', '), ...(to.length && cc.length ? { cc: cc.join(', ') } : {}),
          subject: `Approved: ${d.kind} No. ${d.no}${d.kind === 'PI' ? ' — ' + d.party : ' — ' + d.plant}`,
          attachments: [{ filename: pdfName(d), content: await pdfFor(d), contentType: 'application/pdf' }],
          html: mailHtml({
            heading: `${KIND_LABEL[d.kind]} Approved`, colour: '#16a34a',
            lead: `${d.kind} No. <b>${escHtml(d.no)}</b> has been finally approved by <b>${escHtml(d.l2_by_name)}</b>. The digitally signed PDF is attached.`,
            rows: [...summaryRows(d), ['Verification', `<a href="${escHtml(verifyUrl(d))}">${escHtml(verifyCode(d))}</a>`]],
            extraHtml: itemsTableHtml(d), link: pageLink(),
          }),
        }, 'final');
        return;
      }
      if (stage === 'rejected') {
        const to = uniq([creator]);
        const cc = d.l1_by_id && d.rejected_by !== d.l1_by_name ? uniq([l1]).filter((e) => !to.includes(e)) : [];
        if (!to.length) return console.log('[tdoc] no address for the creator of', id);
        await send(mailer, {
          to: to.join(', '), ...(cc.length ? { cc: cc.join(', ') } : {}),
          subject: `Rejected: ${d.kind} No. ${d.no}${d.kind === 'PI' ? ' — ' + d.party : ''}`,
          html: mailHtml({
            heading: `${KIND_LABEL[d.kind]} Rejected`, colour: '#dc2626',
            lead: `<b>${escHtml(d.rejected_by)}</b> has rejected ${d.kind} No. <b>${escHtml(d.no)}</b>. Correct it in the ERP and resubmit.`,
            rows: [['Reason', `<b>${escHtml(d.reject_reason).replace(/\n/g, '<br>')}</b>`], ...summaryRows(d)],
            link: pageLink(),
          }),
        }, 'rejected');
      }
    })().catch((e) => console.error('[tdoc] mail', stage, id, '—', e.message));
  }

  /* ── Reads ─────────────────────────────────────────────────────── */

  async function nextSeq(kind, fy) {
    const r = (await q('SELECT MAX(seq) AS m FROM tdoc_docs WHERE kind = $1 AND fy = $2', [kind, fy]))[0];
    return Number(r?.m || 0) + 1;
  }

  app.get('/api/trading-docs/data', requireAuth, route(null, async (req) => {
    const me = req.td;
    const rows = await q(`SELECT id, kind, fy, seq, doc_date, party, place, plant, month_label, gst_mode, freight, delivery_from, items, totals, remarks, status,
      content_hash, l1_by_id, l1_by_name, l1_at, l1_remarks, l2_by_id, l2_by_name, l2_at, l2_remarks, rejected_by, rejected_at, reject_reason,
      created_by_id, created_by_name, created_at, updated_at FROM tdoc_docs ORDER BY created_at DESC, id DESC`);
    const docs = rows.map((r) => docOut(r)).map((d) => ({ ...d, can: rights(d, me) }));
    const fy = fyOf(today());
    const byId = new Map(me.cfg.users.map((u) => [u.id, u]));
    const out = {
      today: today(), fy,
      me: { id: me.user.id, name: me.user.name, page: me.page, l1: me.l1, l2: me.l2, settings: me.settings, hasSignature: !!(me.l1 || me.l2) && !!(await signatureOf(me.user.id)) },
      docs,
      next: { PO: await nextSeq('PO', fy), PI: await nextSeq('PI', fy) },
      lists: { STATUSES, PLANTS, UNITS, KIND_LABEL },
      approvers: { l1: namesOf(me.cfg, me.cfg.l1), l2: namesOf(me.cfg, me.cfg.l2) },
      parties: [...new Map(rows.filter((r) => r.kind === 'PI' && r.party).map((r) => [r.party.toLowerCase(), { party: r.party, place: r.place || '', gst_mode: r.gst_mode }])).values()].slice(0, 400),
    };
    if (me.settings) {
      const sigRows = await q('SELECT user_id FROM tdoc_signatures');
      const has = new Set(sigRows.map((r) => r.user_id));
      const noPage = [];
      for (const id of [...new Set([...me.cfg.l1, ...me.cfg.l2])]) {
        const u = byId.get(id);
        if (u && !(await canOpenPage({ id: u.id, email: u.email, roles: u.roles }))) noPage.push(u.name);
      }
      out.settings = {
        l1: me.cfg.l1, l2: me.cfg.l2, cc: me.cfg.cc, l1Set: me.cfg.l1Set, l2Set: me.cfg.l2Set, noPage,
        signatures: [...new Set([...me.cfg.l1, ...me.cfg.l2])].map((id) => ({ id, name: byId.get(id)?.name || id, has: has.has(id) })),
      };
      out.users = me.cfg.users.map((u) => ({ id: u.id, name: u.name, department: u.department || '' }));
    }
    return out;
  }));

  app.get('/api/trading-docs/documents/:id', requireAuth, route(null, async (req) => {
    const d = await loadDoc(req.params.id);
    const log = (await q('SELECT * FROM tdoc_log WHERE doc_id = $1 ORDER BY id', [d.id]))
      .map((n) => ({ action: n.action, note: n.note || '', by: n.by_name || '', at: tsOut(n.created_at) }));
    return { doc: { ...d, can: rights(d, req.td), verify: d.status === S.DONE ? { code: verifyCode(d), url: verifyUrl(d) } : null }, log };
  }));

  app.get('/api/trading-docs/documents/:id/pdf', requireAuth, route(null, async (req, res) => {
    const d = await loadDoc(req.params.id, { sigs: true });
    const buf = await pdfFor(d);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `${req.query.download ? 'attachment' : 'inline'}; filename="${pdfName(d)}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.end(buf);
  }));

  /* ── Create / edit ─────────────────────────────────────────────── */

  // Validate a form body into the printed fields + totals.
  async function fromBody(kind, b, selfId = null) {
    if (!KINDS[kind]) bad('Choose PO or PI');
    const doc_date = dateIn(b.doc_date, 'Date');
    const fy = fyOf(doc_date);
    let seq = b.seq === '' || b.seq == null ? null : Number(b.seq);
    if (seq != null && !(Number.isInteger(seq) && seq > 0 && seq < 100000)) bad('The number must be a whole number like 3');
    if (seq == null) seq = await nextSeq(kind, fy);
    const clash = (await q('SELECT id FROM tdoc_docs WHERE kind = $1 AND fy = $2 AND seq = $3', [kind, fy, seq]))
      .find((r) => r.id !== selfId);
    if (clash) bad(`${kind} No. ${String(seq).padStart(2, '0')}/${fy} is already used (${clash.id}) — next free is ${await nextSeq(kind, fy)}`);
    const d = { kind, fy, seq, doc_date, remarks: str(b.remarks, 1000), party: '', place: '', plant: '', month_label: '', gst_mode: 'intra', freight: 0, delivery_from: '' };
    const list = (Array.isArray(b.items) ? b.items : []).slice(0, 200);
    if (kind === 'PO') {
      d.plant = str(b.plant, 128) || bad('Plant name is required');
      d.month_label = str(b.month_label, 64) || bad('Write the month this requisition is for');
      d.items = list.map((x, i) => ({
        section: str(x?.section, 40), size: str(x?.size, 80), alloy: str(x?.alloy, 40), cut_length: str(x?.cut_length, 40),
        packing: str(x?.packing, 40), qty: num(x?.qty, `Row ${i + 1}: Qty (MT)`, { required: false, dp: 3 }), remarks: str(x?.remarks, 120),
      })).filter((x) => x.section || x.size || x.qty);
      d.items.forEach((x, i) => {
        if (!x.section && !x.size) bad(`Row ${i + 1}: enter the Section No. or the size`);
        if (!(x.qty > 0)) bad(`Row ${i + 1}: enter the quantity in MT`);
      });
      d.totals = { qty: round3(d.items.reduce((a, x) => a + x.qty, 0)) };
    } else {
      d.party = str(b.party) || bad('Party name is required');
      d.place = str(b.place, 255);
      d.gst_mode = b.gst_mode === 'inter' ? 'inter' : 'intra';
      d.freight = num(b.freight, 'Freight', { required: false });
      d.delivery_from = str(b.delivery_from, 255) || DEFAULT_DELIVERY;
      d.items = list.map((x, i) => {
        const qty = num(x?.qty, `Line ${i + 1}: Qty`, { required: false, dp: 3 });
        const rate = num(x?.rate, `Line ${i + 1}: Rate`, { required: false });
        return { section: str(x?.section, 40), description: str(x?.description, 600), qty, unit: UNITS.includes(x?.unit) ? x.unit : str(x?.unit, 12), rate, amount: round2(qty * rate) };
      }).filter((x) => x.description || x.qty || x.rate);
      d.items.forEach((x, i) => {
        if (!x.description) bad(`Line ${i + 1}: describe the goods`);
        if (!(x.qty > 0)) bad(`Line ${i + 1}: enter the quantity`);
        if (!(x.rate > 0)) bad(`Line ${i + 1}: enter the rate`);
      });
      d.totals = piTotals(d.items, d.freight, d.gst_mode);
    }
    if (!d.items.length) bad(kind === 'PO' ? 'Add at least one section row' : 'Add at least one item');
    if (d.items.length > MAX_ROWS[kind]) bad(`At most ${MAX_ROWS[kind]} rows on one document`);
    d.content_hash = contentHash(d);
    return d;
  }

  const kindOf = (b) => (String(b?.kind || '').toUpperCase() === 'PI' ? 'PI' : String(b?.kind || '').toUpperCase() === 'PO' ? 'PO' : bad('Choose PO or PI'));

  // The PDF of a form that is not saved yet.
  app.post('/api/trading-docs/preview', requireAuth, route('page', async (req, res) => {
    const b = req.body || {};
    const d = await fromBody(kindOf(b), b, b.id || '__preview__');
    Object.assign(d, { id: 'PREVIEW', status: S.L1, l1_by_name: '', l2_by_name: '', l1_sig: '', l2_sig: '' });
    const buf = await pdfFor(d);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Cache-Control', 'no-store');
    res.end(buf);
  }));

  // A Level-1 approver creating (or resubmitting) their own document has, by
  // doing so, approved it — it goes straight to the final approver with their
  // signature, instead of asking them to approve what they just wrote.
  async function selfApprove(id, me) {
    if (!me.l1) return false;
    const sig = await signatureOf(me.user.id);
    const r = await pool.query(
      `UPDATE tdoc_docs SET status=$1, l1_by_id=$2, l1_by_name=$3, l1_at=$4, l1_remarks=$5, l1_sig=$6, updated_at=NOW() WHERE id=$7 AND status=$8`,
      [S.L2, me.user.id, me.by, new Date().toISOString(), 'Created by the approver', sig, id, S.L1]);
    if (!r.rowCount) return false;
    await logStep(id, 'Approved', 'Own document — approved on creation', actor(me));
    return true;
  }

  // No Level-1 approver in Settings (Suresh bhai has no login yet, Dec 2026):
  // the document skips step 1 and goes straight to the final approver. The
  // marker in l1_remarks lets the PDF, mails and the page leave step 1 out.
  async function skipL1(id, me) {
    if (me.cfg.l1.length) return false;
    const r = await pool.query(`UPDATE tdoc_docs SET status=$1, l1_remarks=$2, updated_at=NOW() WHERE id=$3 AND status=$4`, [S.L2, L1_SKIP, id, S.L1]);
    if (!r.rowCount) return false;
    await logStep(id, 'Sent for final approval', 'No first approver is set — sent straight to final approval', actor(me));
    return true;
  }

  async function requireApprovers(cfg) {
    if (!cfg.l2.length) bad('No final approver is set — an Admin must pick them in Settings first');
  }

  app.post('/api/trading-docs/documents', requireAuth, route('page', async (req) => {
    const me = req.td;
    await requireApprovers(me.cfg);
    const b = req.body || {};
    const kind = kindOf(b);
    const d = await fromBody(kind, b);
    const id = await withSeqId('tdoc_docs', kind === 'PO' ? 'TPO' : 'TPI', 4, (newId) => q(
      `INSERT INTO tdoc_docs (id, kind, fy, seq, doc_date, party, place, plant, month_label, gst_mode, freight, delivery_from, items, totals, remarks,
         status, content_hash, created_by_id, created_by_name)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`,
      [newId, kind, d.fy, d.seq, d.doc_date, d.party, d.place, d.plant, d.month_label, d.gst_mode, d.freight, d.delivery_from,
        JSON.stringify(d.items), JSON.stringify(d.totals), d.remarks, S.L1, d.content_hash, me.user.id, me.by]));
    await logStep(id, 'Created', `${kind} No. ${docNo(d)} · ${kind === 'PI' ? `${d.party} · ${inr(d.totals.grand)}` : `${d.plant} · ${fmtQty(d.totals.qty)} MT`}`, actor(me));
    const skipped = (await skipL1(id, me)) || (await selfApprove(id, me));
    notify(id, skipped ? 'l1' : 'submitted');
    return { id, no: docNo(d), status: skipped ? S.L2 : S.L1 };
  }));

  app.post('/api/trading-docs/documents/:id/update', requireAuth, route('page', async (req) => {
    const me = req.td;
    const cur = await loadDoc(req.params.id);
    if (!rights(cur, me).edit) bad(cur.status === S.L1 || cur.status === S.REJECTED ? 'Only the creator or an Admin can edit this' : `It is ${cur.status} — it can no longer be edited`);
    await requireApprovers(me.cfg);
    const b = req.body || {};
    const d = await fromBody(cur.kind, b, cur.id);
    // Saving always (re)starts at Level 1 and clears any earlier decision.
    const r = await pool.query(
      `UPDATE tdoc_docs SET fy=$1, seq=$2, doc_date=$3, party=$4, place=$5, plant=$6, month_label=$7, gst_mode=$8, freight=$9, delivery_from=$10,
         items=$11, totals=$12, remarks=$13, content_hash=$14, status=$15,
         l1_by_id=NULL, l1_by_name='', l1_at=NULL, l1_remarks=NULL, l1_sig=NULL, l2_by_id=NULL, l2_by_name='', l2_at=NULL, l2_remarks=NULL, l2_sig=NULL,
         updated_at=NOW()
       WHERE id=$16 AND status=$17`,
      [d.fy, d.seq, d.doc_date, d.party, d.place, d.plant, d.month_label, d.gst_mode, d.freight, d.delivery_from,
        JSON.stringify(d.items), JSON.stringify(d.totals), d.remarks, d.content_hash, S.L1, cur.id, cur.status]);
    if (!r.rowCount) bad('It was just changed by someone else — reload');
    const resub = cur.status === S.REJECTED;
    await logStep(cur.id, resub ? 'Resubmitted' : 'Edited', str(b.note, 1000) || (resub ? 'Corrected after rejection' : ''), actor(me));
    const skipped = (await skipL1(cur.id, me)) || (await selfApprove(cur.id, me));
    notify(cur.id, skipped ? 'l1' : 'submitted');
    return { ok: true, status: skipped ? S.L2 : S.L1 };
  }));

  /* ── Approve / reject ──────────────────────────────────────────── */

  // One decision, from the app or the mail. level 1 or 2.
  async function decide(d, level, approve, remarks, by) {
    const want = level === 1 ? S.L1 : S.L2;
    if (d.status !== want) bad(`It is already ${d.status}`);
    const at = new Date().toISOString();
    if (!approve) {
      if (!remarks) bad('Give the reason for rejecting');
      const r = await pool.query(`UPDATE tdoc_docs SET status=$1, rejected_by=$2, rejected_at=$3, reject_reason=$4, updated_at=NOW() WHERE id=$5 AND status=$6`,
        [S.REJECTED, by.name, at, remarks, d.id, want]);
      if (!r.rowCount) bad('This was just decided — reload');
      await logStep(d.id, level === 1 ? 'Rejected' : 'Rejected (final)', remarks, by);
      notify(d.id, 'rejected');
      return S.REJECTED;
    }
    const sig = await signatureOf(by.id);
    const p = level === 1 ? 'l1' : 'l2';
    const next = level === 1 ? S.L2 : S.DONE;
    const r = await pool.query(
      `UPDATE tdoc_docs SET status=$1, ${p}_by_id=$2, ${p}_by_name=$3, ${p}_at=$4, ${p}_remarks=$5, ${p}_sig=$6, updated_at=NOW() WHERE id=$7 AND status=$8 AND content_hash=$9`,
      [next, by.id, by.name, at, remarks, sig, d.id, want, d.content_hash]);
    if (!r.rowCount) bad('This was just changed — reload');
    await logStep(d.id, level === 1 ? 'Approved' : 'Final Approved', `${sig ? 'Signed' : 'Signed (typed name — no signature image saved)'}${remarks ? '\n' + remarks : ''}`, by);
    notify(d.id, level === 1 ? 'l1' : 'final');
    return next;
  }

  app.post('/api/trading-docs/documents/:id/decision', requireAuth, route(null, async (req) => {
    const me = req.td;
    const d = await loadDoc(req.params.id);
    const can = rights(d, me);
    const level = can.approve1 ? 1 : can.approve2 ? 2 : 0;
    if (!level) bad(d.status === S.L1 || d.status === S.L2 ? 'You are not the approver for this step' : `It is already ${d.status}`);
    const b = req.body || {};
    const status = await decide(d, level, b.decision === 'approve', str(b.remarks, 2000), actor(me));
    return { ok: true, status };
  }));

  app.post('/api/trading-docs/documents/:id/resend', requireAuth, route('page', async (req) => {
    const d = await loadDoc(req.params.id);
    if (!rights(d, req.td).resend) bad(`It is ${d.status} — nothing to resend`);
    notify(d.id, d.status === S.L1 ? 'submitted' : 'l1');
    await logStep(d.id, 'Mail resent', d.status, actor(req.td));
    return { ok: true };
  }));

  app.delete('/api/trading-docs/documents/:id', requireAuth, route('page', async (req) => {
    const d = await loadDoc(req.params.id);
    if (!rights(d, req.td).del) bad('Only the creator or an Admin can delete it, and never once approved');
    await q('DELETE FROM tdoc_log WHERE doc_id = $1', [d.id]);
    await q('DELETE FROM tdoc_docs WHERE id = $1', [d.id]);
    return { ok: true };
  }));

  /* ── Deciding from the mail ────────────────────────────────────────
     Outside requireAuth, like /qa-action: the signed token (document +
     decision + level + the approver's address) IS the authorisation. GET
     shows a confirm page (mail scanners follow links); its POST decides. */
  async function forToken(token) {
    const claim = readToken(token);
    const m = claim && /^(approve|reject)([12])$/.exec(claim.decision);
    if (!claim || !claim.id.startsWith(TOKEN_NS) || !m) return { error: 'This link is not valid. Open PO & PI Approval in the ERP instead.' };
    const row = (await q('SELECT * FROM tdoc_docs WHERE id = $1', [claim.id.slice(TOKEN_NS.length)]))[0];
    if (!row) return { error: 'That document no longer exists.' };
    const d = docOut(row);
    const level = Number(m[2]);
    if (d.status !== (level === 1 ? S.L1 : S.L2)) return { done: d };
    const cfg = await settings();
    const who = (await approversWithMail(cfg, level === 1 ? cfg.l1 : cfg.l2)).find((a) => a.email.toLowerCase() === String(claim.email || '').toLowerCase());
    if (!who) return { error: 'This link belongs to someone who is no longer an approver for this step.' };
    return { claim, d, who, level, approve: m[1] === 'approve' };
  }

  const pageRows = (d) => [
    ['Document', `${KIND_LABEL[d.kind]} — No. ${d.no}`], ['Date', fmtDate(d.doc_date)],
    ...(d.kind === 'PO'
      ? [['Plant', d.plant], ['Month', d.month_label], ['Total Qty', `${fmtQty(d.total_qty)} MT`]]
      : [['Party', d.party], ['Place', d.place], ['Grand Total', inr(d.totals.grand)]]),
    ['Created By', d.created_by_name],
    ...(d.l1_by_name ? [['Approved By', `${d.l1_by_name} — ${istStamp(d.l1_at)}`]] : []),
  ];
  const failPage = (lead) => actionPage({ title: 'Link not usable', tone: 'bad', lead: escHtml(lead) });
  const donePage = (d) => actionPage({
    title: 'Already decided', tone: 'plain',
    lead: `${escHtml(d.kind)} No. ${escHtml(d.no)} is already <b>${escHtml(d.status)}</b>. Nothing more to do here.`,
    rows: pageRows(d), note: `<a href="${escHtml(pageLink())}">Open PO &amp; PI Approval</a>`,
  });
  function formPage(r, token, error = '', remarks = '') {
    const { d, approve, claim, level } = r;
    const other = `<a href="/tdoc-action?t=${encodeURIComponent(tokenFor(TOKEN_NS + d.id, (approve ? 'reject' : 'approve') + level, claim.email))}">${approve ? 'Reject instead' : 'Approve instead'}</a>`;
    return actionPage({
      title: approve ? `${level === 2 ? 'Final approve' : 'Approve'} ${d.kind} No. ${d.no}?` : `Reject ${d.kind} No. ${d.no}?`,
      tone: approve ? 'good' : 'bad',
      lead: approve
        ? `Your digital signature will be put on this ${escHtml(KIND_LABEL[d.kind])}${level === 1 ? ' and it goes to the final approver' : ' and it becomes final'}.`
        : `${escHtml(d.created_by_name)} will be emailed the reason so they can correct and resubmit it.`,
      rows: pageRows(d),
      form: `<form method="POST" action="/tdoc-action">
          <input type="hidden" name="t" value="${escHtml(token)}">
          ${error ? `<p style="color:#dc2626;font-weight:600;">${escHtml(error)}</p>` : ''}
          <textarea name="remarks" rows="3" placeholder="${approve ? 'Remarks (optional)' : 'Reason for rejecting (required)'}"
            style="width:100%;box-sizing:border-box;padding:10px;border:1.5px solid #e2e8f0;border-radius:8px;font:inherit;font-size:14px;margin:0 0 14px;">${escHtml(remarks)}</textarea>
          <button type="submit">${approve ? 'Yes, approve & sign' : 'Yes, reject'}</button>
        </form>`,
      note: `${other}<br>The PDF is attached to the mail · <a href="${escHtml(pageLink())}">Open in the ERP</a>`,
    });
  }

  app.get('/tdoc-action', async (req, res) => {
    try {
      if (!useDb) return res.status(503).send(failPage('PO & PI Approval needs the database.'));
      await ensureSchema();
      const r = await forToken(req.query.t);
      if (r.error) return res.status(400).send(failPage(r.error));
      if (r.done) return res.send(donePage(r.done));
      res.send(formPage(r, String(req.query.t)));
    } catch (e) {
      res.status(500).send(actionPage({ title: 'Something went wrong', tone: 'bad', lead: escHtml(e.message) }));
    }
  });

  app.post('/tdoc-action', async (req, res) => {
    const token = String(req.body?.t || '');
    const remarks = str(req.body?.remarks, 2000);
    try {
      if (!useDb) return res.status(503).send(failPage('PO & PI Approval needs the database.'));
      await ensureSchema();
      const r = await forToken(token);
      if (r.error) return res.status(400).send(failPage(r.error));
      if (r.done) return res.send(donePage(r.done));
      let status;
      try {
        status = await decide(r.d, r.level, r.approve, remarks, { id: r.who.id, name: r.who.name });
      } catch (e) {
        if (e instanceof UserError) return res.status(400).send(formPage(r, token, e.message, remarks));
        throw e;
      }
      const after = await loadDoc(r.d.id);
      res.send(actionPage({
        title: status === S.REJECTED ? 'Rejected' : status === S.DONE ? 'Approved — final' : 'Approved',
        tone: status === S.REJECTED ? 'bad' : 'good',
        lead: status === S.REJECTED
          ? `${escHtml(after.kind)} No. ${escHtml(after.no)} has been rejected. ${escHtml(after.created_by_name)} has been emailed.`
          : status === S.DONE
            ? `${escHtml(after.kind)} No. ${escHtml(after.no)} is approved and signed. The signed PDF has been mailed to ${escHtml(after.created_by_name)}.`
            : `Signed. ${escHtml(after.kind)} No. ${escHtml(after.no)} has gone for final approval.`,
        rows: pageRows(after), note: 'You can close this tab.',
      }));
    } catch (e) {
      res.status(500).send(actionPage({ title: 'Could not record the decision', tone: 'bad', lead: escHtml(e.message) }));
    }
  });

  /* ── Public verification of a printed / forwarded copy ─────────── */

  app.get('/tdoc-verify', async (req, res) => {
    try {
      if (!useDb) return res.status(503).send(failPage('Verification needs the database.'));
      await ensureSchema();
      const id = str(req.query.id, 16);
      const code = str(req.query.c, 32).toUpperCase();
      const row = id ? (await q('SELECT * FROM tdoc_docs WHERE id = $1', [id]))[0] : null;
      const d = row ? docOut(row) : null;
      const ok = d && d.status === S.DONE && code && crypto.timingSafeEqual(Buffer.from(code.padEnd(12).slice(0, 12)), Buffer.from(verifyCode(d)))
        && contentHash(d) === d.content_hash;
      if (!ok) {
        return res.status(404).send(actionPage({
          title: 'Not verified', tone: 'bad',
          lead: 'No approved document matches this code. The copy may have been altered, or it was never fully approved. Contact Lallubhai Amichand Ltd.',
        }));
      }
      res.send(actionPage({
        title: 'Genuine document', tone: 'good',
        lead: `This ${escHtml(KIND_LABEL[d.kind])} was issued and digitally approved by ${escHtml(CO.name)}.`,
        rows: [...pageRows(d), ['Final Approval', `${d.l2_by_name} — ${istStamp(d.l2_at)}`], ['Verification code', verifyCode(d)]],
      }));
    } catch (e) {
      res.status(500).send(actionPage({ title: 'Something went wrong', tone: 'bad', lead: escHtml(e.message) }));
    }
  });

  /* ── Signatures ────────────────────────────────────────────────── */

  app.get('/api/trading-docs/signature', requireAuth, route(null, async (req) => {
    const target = str(req.query.user_id, 16) || req.td.user.id;
    if (target !== req.td.user.id && !req.td.settings) bad('You can only see your own signature');
    return { image: await signatureOf(target) };
  }));

  app.post('/api/trading-docs/signature', requireAuth, route(null, async (req) => {
    const me = req.td;
    const b = req.body || {};
    const target = str(b.user_id, 16) || me.user.id;
    if (target !== me.user.id && !me.settings) bad('Only an Admin can set someone else\'s signature');
    if (![...me.cfg.l1, ...me.cfg.l2].includes(target)) bad('Signatures are only kept for the approvers set in Settings');
    if (b.image == null || b.image === '') {
      await q('DELETE FROM tdoc_signatures WHERE user_id = $1', [target]);
      return { ok: true };
    }
    const image = checkSig(b.image);
    await q(`INSERT INTO tdoc_signatures (user_id, image, updated_by, updated_at) VALUES ($1,$2,$3,NOW())
             ON CONFLICT (user_id) DO UPDATE SET image=$4, updated_by=$5, updated_at=NOW()`, [target, image, me.by, image, me.by]);
    return { ok: true };
  }));

  /* ── Settings ──────────────────────────────────────────────────── */

  app.post('/api/trading-docs/settings', requireAuth, route('settings', async (req) => {
    const b = req.body || {};
    const live = new Set(req.td.cfg.users.map((u) => u.id));
    const ids = (list, label) => {
      if (!Array.isArray(list)) bad(`${label}: send a list`);
      return [...new Set(list.map(String).filter((id) => live.has(id)))];
    };
    if (b.l1 !== undefined) {
      const l = ids(b.l1, 'Approver');
      if (!l.length) bad('Pick at least one approver');
      await writeCfg('l1', l);
    }
    if (b.l2 !== undefined) {
      const l = ids(b.l2, 'Final approver');
      if (!l.length) bad('Pick at least one final approver');
      await writeCfg('l2', l);
    }
    if (b.cc !== undefined) {
      const list = (Array.isArray(b.cc) ? b.cc : []).map((e) => str(e).toLowerCase()).filter(Boolean);
      const wrong = list.find((e) => !EMAIL_RE.test(e));
      if (wrong) bad(`"${wrong}" is not a valid email address`);
      await writeCfg('cc', [...new Set(list)].slice(0, 30));
    }
    return { ok: true };
  }));

  return {};
}

module.exports = { TDOC_SCHEMA, mountTradingDocs, renderPdf, piTotals, inWords, fyOf, contentHash };
