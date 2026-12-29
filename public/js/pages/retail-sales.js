/* =====================================================================
   Daily Report as per Tally (route 'retail-sales', Retail section)
   ---------------------------------------------------------------------
   Was the "Retail Shop Daily Report (As Per Tally)" Google Sheet. A day
   is entered once per branch — card and UPI sales vs what reached the
   bank, cash sales / received / return / expense / deposit, credit sales
   by party — and the register (a row per day) shows the bank charges and
   the running physical cash and credit balances. Its own users; the
   shop's own sheet is a separate page (retail-shop-report.js). Server
   side: backend/retail-sales.js.
   ===================================================================== */
window.Pages = window.Pages || {};

window.Pages['retail-sales'] = (() => {
  const H = window.HR;
  const esc = H.esc;

  let M = null;            // /meta
  let _tab = 'entry';
  let _branch = '';
  let _month = '';
  let _date = '';
  let MONTH = null;        // /month for _branch + _month
  let DAY = null;          // /day for _branch + _date
  let CREDIT = null;       // /credit for _branch
  let _saved = false;      // show the big "saved" banner once after a save
  let TF = null;           // /api/tally-feed (status + companies)
  let SUM = null;          // /summary — the tiles on top (each shop + total)
  let TFL = null;          // /api/tally-feed/lines for the chosen company + dates
  let _tfCompany = '', _tfFrom = '', _tfTo = '';

  const istToday = () => new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);
  const n0 = (v) => (v == null || v === '' ? '' : Number(v).toLocaleString('en-IN', { maximumFractionDigits: 2 }));
  const money = (v) => (v == null ? '—' : '₹ ' + Number(v).toLocaleString('en-IN', { maximumFractionDigits: 2 }));
  const monthName = (ym) => { const [y, m] = ym.split('-').map(Number); return new Date(y, m - 1, 1).toLocaleDateString('en-IN', { month: 'long', year: 'numeric' }); };

  // The entry form, in the order the day is counted. English only (Shravan,
  // 20 Nov 2026: "sirf English rakho") — the Hindi / Gujarati words are kept
  // in the list below but no longer shown.
  const FIELDS = [
    { group: ['Card', 'कार्ड', 'કાર્ડ'], colour: '#2563eb', items: [
      ['card_sales', 'Card sale', 'कार्ड बिक्री', 'કાર્ડ વેચાણ'],
      ['card_received', 'Card money came in bank', 'कार्ड का पैसा बैंक में आया', 'કાર્ડના પૈસા બેંકમાં આવ્યા'],
    ] },
    { group: ['Paytm / UPI', 'पेटीएम / UPI', 'પેટીએમ / UPI'], colour: '#0891b2', items: [
      ['upi_sales', 'Paytm / UPI sale', 'पेटीएम / UPI बिक्री', 'પેટીએમ / UPI વેચાણ'],
      ['upi_received', 'Paytm / UPI money came in bank', 'UPI का पैसा बैंक में आया', 'UPIના પૈસા બેંકમાં આવ્યા'],
    ] },
    { group: ['Cash', 'नकद', 'રોકડ'], colour: '#d97706', items: [
      ['cash_sales', 'Cash sale', 'नकद बिक्री', 'રોકડ વેચાણ'],
      ['sales_return', 'Return (money given back)', 'वापसी (पैसा वापस दिया)', 'પરત (પૈસા પાછા આપ્યા)'],
      ['cash_expense', 'Cash expense', 'नकद खर्च', 'રોકડ ખર્ચ'],
      ['cash_deposit', 'Cash deposited in bank', 'बैंक में जमा किया', 'બેંકમાં જમા કર્યા'],
      ['cash_received', 'Cash received (H.O. / party)', 'नकद आया (H.O. / पार्टी)', 'રોકડ આવી (H.O. / પાર્ટી)'],
    ] },
    { group: ['Tally', 'टैली', 'ટેલી'], colour: '#64748b', items: [
      ['tally_sales', 'Total sale in Tally (if known)', 'टैली में कुल बिक्री', 'ટેલીમાં કુલ વેચાણ'],
    ] },
  ];
  const BRANCH_KEY = 'rs-branch';
  const remember = (b) => { try { localStorage.setItem(BRANCH_KEY, b); } catch { /* private window */ } };
  const recalled = () => { try { return localStorage.getItem(BRANCH_KEY) || ''; } catch { return ''; } };
  const dayLabel = (iso) => {
    const t = istToday();
    const y = new Date(t + 'T00:00:00Z'); y.setUTCDate(y.getUTCDate() - 1);
    if (iso === t) return 'Today';
    if (iso === y.toISOString().slice(0, 10)) return 'Yesterday';
    return new Date(iso + 'T00:00:00Z').toLocaleDateString('en-IN', { weekday: 'long', timeZone: 'UTC' });
  };

  /* ── Load ─────────────────────────────────────────────────────────── */

  async function loadMeta() {
    M = await H.api('/api/retail-sales/meta');
    if (!_branch) _branch = recalled();
    if (!_branch || !M.branches.includes(_branch)) _branch = M.branches[0] || '';
    if (!_month) _month = istToday().slice(0, 7);
    if (!_date) _date = istToday();
  }
  async function loadTab() {
    if (!_branch) return;
    H.api('/api/retail-sales/summary').then((r) => { SUM = r; const el = document.getElementById('rs-sum'); if (el) el.outerHTML = sumStrip(); }).catch(() => {});
    if (_tab === 'entry') DAY = await H.api(`/api/retail-sales/day?branch=${encodeURIComponent(_branch)}&date=${_date}`);
    if (_tab === 'register') MONTH = await H.api(`/api/retail-sales/month?branch=${encodeURIComponent(_branch)}&month=${_month}`);
    if (_tab === 'credit') CREDIT = await H.api(`/api/retail-sales/credit?branch=${encodeURIComponent(_branch)}`);
    if (_tab === 'tally') {
      TF = await H.api('/api/tally-feed');
      if (!_tfTo) { _tfTo = istToday(); const d = new Date(_tfTo + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() - 6); _tfFrom = d.toISOString().slice(0, 10); }
      const names = TF.companies.map((c) => c.company);
      if (!names.includes(_tfCompany)) _tfCompany = names[0] || '';
      TFL = _tfCompany ? await H.api(`/api/tally-feed/lines?company=${encodeURIComponent(_tfCompany)}&from=${_tfFrom}&to=${_tfTo}`) : null;
    }
  }
  async function show() {
    const el = document.getElementById('main-content');
    try { await loadTab(); render(); } catch (e) { H.fail(e); if (el && !el.innerHTML.trim()) el.innerHTML = H.empty('Could not load', e.message); }
  }

  /* ── Render ───────────────────────────────────────────────────────── */

  function render() {
    const el = document.getElementById('main-content');
    if (!el) return;
    const tabs = [
      { key: 'entry', label: 'Daily Entry' },
      { key: 'register', label: 'Register' },
      { key: 'credit', label: 'Credit Sale' },
      { key: 'tally', label: 'Tally Data' },
    ];
    if (M.admin) tabs.push({ key: 'settings', label: 'Settings' });
    const body = !_branch ? H.empty('No branches yet', 'Add the branches on Retail Dashboard → Manage Lists.')
      : _tab === 'entry' ? entryTab() : _tab === 'register' ? registerTab() : _tab === 'credit' ? creditTab() : _tab === 'tally' ? tallyTab() : settingsTab();
    el.innerHTML = `<div class="animate-fade-in">
      <style>
        .rs-bar { display:flex; gap:8px; flex-wrap:wrap; align-items:center; margin-bottom:12px; }
        .rs-card { background:#fff; border:1px solid #e2e8f0; border-radius:12px; padding:14px 16px; }
        .rs-card h3 { font-size:11px; font-weight:700; text-transform:uppercase; letter-spacing:.07em; color:var(--color-primary); margin:0 0 10px; }
        .rs-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(260px,1fr)); gap:12px; }
        .rs-f { display:grid; grid-template-columns:1fr 150px; gap:8px; align-items:center; padding:4px 0; }
        .rs-f label { font-size:12.5px; color:#334155; }
        .rs-f .hint { font-size:10.5px; color:#94a3b8; display:block; }
        .rs-f input { text-align:right; }
        .rs-calc { display:flex; justify-content:space-between; font-size:12.5px; padding:5px 0; border-top:1px dashed #e2e8f0; color:#475569; }
        .rs-calc b { color:#0f172a; }
        .rs-tbl { border-collapse:collapse; font-size:12px; width:max-content; min-width:100%; }
        .rs-tbl th, .rs-tbl td { padding:6px 8px; border-bottom:1px solid #f1f5f9; white-space:nowrap; text-align:right; font-variant-numeric:tabular-nums; }
        .rs-tbl th { position:sticky; top:0; background:#f8fafc; color:#475569; font-size:10.5px; text-transform:uppercase; letter-spacing:.04em; z-index:1; }
        .rs-tbl td:first-child, .rs-tbl th:first-child { text-align:left; position:sticky; left:0; background:#fff; z-index:2; }
        .rs-tbl th:first-child { background:#f8fafc; z-index:3; }
        .rs-tbl tr.t td { font-weight:700; background:#f8fafc; }
        .rs-tbl tr.t td:first-child { background:#f8fafc; }
        .rs-tbl tr.h td { font-weight:700; color:var(--color-primary); text-transform:uppercase; font-size:10.5px; letter-spacing:.06em; background:#fff; text-align:left; }
        .rs-tbl td.blank { color:#cbd5e1; }
        .rs-tbl tr.click { cursor:pointer; } .rs-tbl tr.click:hover td { background:#eff6ff; }
        .rs-tbl .grp { text-align:center; border-left:2px solid #e2e8f0; }
        .rs-tbl td.bl, .rs-tbl th.bl { border-left:2px solid #e2e8f0; }
        .rs-wrap { background:#fff; border:1px solid #e2e8f0; border-radius:12px; overflow:auto; max-height:72vh; }
        .rs-sum { display:grid; grid-template-columns:repeat(auto-fit,minmax(250px,1fr)); gap:10px; margin-bottom:14px; }
        .rs-sum .c { border-radius:12px; padding:12px 14px; background:#eff6ff; border:1px solid #dbeafe; }
        .rs-sum .c.tot { background:#eef2ff; border-color:#c7d2fe; }
        .rs-sum .c h4 { margin:0 0 8px; font-size:13px; font-weight:800; color:#1e3a8a; display:flex; justify-content:space-between; align-items:baseline; }
        .rs-sum .c h4 small { font-size:10.5px; font-weight:500; color:#64748b; }
        .rs-sum .g { display:grid; grid-template-columns:1fr 1fr; gap:6px 12px; }
        .rs-sum .g small { display:block; font-size:10.5px; color:#64748b; text-transform:uppercase; letter-spacing:.04em; }
        .rs-sum .g b { font-size:16px; color:#0f172a; font-variant-numeric:tabular-nums; }
        .rs-sum .g b.p { color:#9a3412; }
        @media (max-width: 767px) { .rs-f { grid-template-columns:1fr 120px; } }
        /* The simple entry — big, one column, three languages. */
        .se { max-width:620px; }
        .se-branches { display:flex; gap:8px; flex-wrap:wrap; margin-bottom:10px; }
        .se-branches button { flex:1; min-width:120px; padding:12px; font-size:16px; font-weight:700; border-radius:12px; border:2px solid #e2e8f0; background:#fff; color:#475569; cursor:pointer; }
        .se-branches button.on { border-color:var(--color-primary); background:var(--color-primary); color:#fff; }
        .se-date { display:flex; align-items:center; gap:8px; background:#fff; border:2px solid #e2e8f0; border-radius:12px; padding:8px; margin-bottom:12px; }
        .se-date button { width:48px; height:48px; border-radius:10px; border:none; background:#f1f5f9; font-size:22px; font-weight:700; cursor:pointer; color:#334155; }
        .se-date button:disabled { opacity:.3; cursor:default; }
        .se-date .mid { flex:1; text-align:center; }
        .se-date .big { font-size:18px; font-weight:800; color:#0f172a; }
        .se-date input { border:none; font:inherit; font-size:12.5px; color:#64748b; background:transparent; text-align:center; }
        .se-note { border-radius:12px; padding:12px 14px; font-size:14px; margin-bottom:12px; }
        .se-group { background:#fff; border:2px solid #e2e8f0; border-left-width:6px; border-radius:12px; padding:10px 14px; margin-bottom:12px; }
        .se-group h3 { margin:2px 0 8px; font-size:15px; font-weight:800; }
        .se-group h3 span { font-weight:600; color:#94a3b8; font-size:13px; }
        .se-row { display:grid; grid-template-columns:1fr 170px; gap:10px; align-items:center; padding:7px 0; border-top:1px solid #f1f5f9; }
        .se-row:first-of-type { border-top:none; }
        .se-row label { font-size:15px; font-weight:700; color:#1e293b; line-height:1.25; }
        .se-row label small { display:block; font-size:12.5px; font-weight:500; color:#64748b; }
        .se-in { width:100%; box-sizing:border-box; height:50px; font-size:20px; font-weight:700; text-align:right; padding:0 12px; border:2px solid #cbd5e1; border-radius:10px; color:#0f172a; background:#fff; }
        .se-in.txt { text-align:left; font-size:17px; }
        .se-in:focus { outline:none; border-color:var(--color-primary); }
        .se-cr { border:2px dashed #e2e8f0; border-radius:10px; padding:10px; margin-bottom:8px; }
        .se-cr .two { display:grid; grid-template-columns:1fr 1fr; gap:8px; margin-top:8px; }
        .se-cr small { display:block; font-size:12px; color:#64748b; margin-bottom:3px; font-weight:600; }
        .se-add { width:100%; padding:12px; font-size:15px; font-weight:700; border:2px dashed #94a3b8; border-radius:10px; background:#f8fafc; color:#334155; cursor:pointer; }
        .se-sum { display:grid; grid-template-columns:repeat(3,1fr); gap:10px; margin:4px 0 12px; }
        .se-sum div { background:#0f172a; color:#fff; border-radius:12px; padding:12px 14px; }
        .se-sum div.cash { background:#b45309; } .se-sum div.cred { background:#7c3aed; }
        .se-sum small { display:block; font-size:12px; opacity:.85; }
        .se-sum b { display:block; font-size:22px; margin-top:4px; }
        .se-save { width:100%; padding:16px; font-size:18px; font-weight:800; border:none; border-radius:12px; background:#16a34a; color:#fff; cursor:pointer; }
        .se-save:disabled { opacity:.6; }
        .se-admin { margin-top:14px; font-size:13px; }
        @media (max-width: 560px) {
          .se-row { grid-template-columns:1fr; gap:6px; }
          .se-sum { grid-template-columns:1fr 1fr; } .se-sum div.cred { grid-column:1 / -1; }
          .se-save { position:sticky; bottom:76px; box-shadow:0 6px 20px rgba(0,0,0,.18); }
        }
      </style>
      ${H.header('Daily Report (As per Tally)', 'Each branch\'s day as per Tally: card, UPI, cash and credit sales, bank receipts and physical cash')}
      ${sumStrip()}
      ${H.tabs('rs', tabs, _tab)}
      ${_branch && (_tab === 'register' || _tab === 'credit') ? `<div class="rs-bar">
        <select id="rs-branch" style="${H.CONTROL}max-width:200px;">${M.branches.map((b) => `<option${b === _branch ? ' selected' : ''}>${esc(b)}</option>`).join('')}</select>
        ${_tab === 'register' ? `<input id="rs-month" type="month" value="${esc(_month)}" style="${H.CONTROL}max-width:170px;" />
          <button class="btn-secondary btn-sm" id="rs-xlsx" style="margin-left:auto;">Download Excel</button>` : ''}
        ${M.lastDay[_branch] ? `<span style="font-size:11.5px;color:#94a3b8;">Last entry: ${H.fmtDate(M.lastDay[_branch])}</span>` : ''}
      </div>` : ''}
      ${body}
    </div>`;
    bind();
  }

  /* ── Tiles on top (Saloni ma'am, 28 Dec 2026): as on the CEO Dashboard — each shop
     and the total, this month and from 1 April; purchases beside sales. ─────── */
  function sumStrip() {
    const shops = SUM && SUM.shops;
    if (!shops || !shops.length) return '<div id="rs-sum"></div>';
    const s = (k) => shops.reduce((a, x) => a + (Number(x[k]) || 0), 0);
    const r0 = (v) => '₹ ' + Math.round(Number(v) || 0).toLocaleString('en-IN');
    const card = (name, x, cls, sub) => `<div class="c ${cls}"><h4>${esc(name)}<small>${sub}</small></h4><div class="g">
      <div><small>Sales · this month</small><b>${r0(x.mtd)}</b></div><div><small>Sales · from 1 Apr</small><b>${r0(x.fy)}</b></div>
      <div><small>Purchases · this month</small><b class="p">${r0(x.mtdPurchases)}</b></div><div><small>Purchases · from 1 Apr</small><b class="p">${r0(x.fyPurchases)}</b></div></div></div>`;
    const tot = { mtd: s('mtd'), fy: s('fy'), mtdPurchases: s('mtdPurchases'), fyPurchases: s('fyPurchases') };
    return `<div class="rs-sum" id="rs-sum">${shops.map((x) => card(x.branch, x, '', x.lastDay ? 'till ' + H.fmtDate(x.lastDay) : 'no entries')).join('')}
      ${shops.length > 1 ? card('Total', tot, 'tot', 'all shops') : ''}</div>`;
  }

  /* ── Daily entry ──────────────────────────────────────────────────── */

  function entryTab() {
    const d = DAY;
    const e = d.entry || {};
    const filled = e.entered || (e.credit && e.credit.length);
    // Jayesh sir, 28 Dec 2026: the Register comes from Tally only — no expense-tracker prefill,
    // and a day Tally has filled is read-only here (change it in Tally).
    const val = (k) => (filled ? (k === 'tally_sales' ? (e[k] ?? '') : (e[k] || '')) : '');
    const tally = e.source === 'tally';
    const ro = tally ? ' disabled' : '';
    const lines = e.credit && e.credit.length ? e.credit : [];
    const today = istToday();
    return `<div class="se">
      ${M.branches.length > 1 ? `<div class="se-branches">${M.branches.map((b) => `<button type="button" data-branch="${esc(b)}" class="${b === _branch ? 'on' : ''}">${esc(b)}</button>`).join('')}</div>` : ''}
      <div class="se-date">
        <button type="button" id="rs-prev" title="Previous day">◀</button>
        <div class="mid"><div class="big">${esc(dayLabel(_date))}</div>
          <input id="rs-date" type="date" value="${esc(_date)}" max="${today}" /></div>
        <button type="button" id="rs-next" title="Next day" ${_date >= today ? 'disabled' : ''}>▶</button>
      </div>
      ${_saved ? `<div class="se-note" style="background:#dcfce7;border:2px solid #16a34a;color:#14532d;font-weight:800;font-size:17px;text-align:center;">✓ Saved</div>` : ''}
      ${tally ? `<div class="se-note" style="background:#f0fdf4;border:2px solid #16a34a;color:#14532d;"><b>From Tally</b> — ${esc(e.note || '')}. To change a figure, change it in Tally; it comes here within 15 minutes.</div>`
        : !_saved && filled ? `<div class="se-note" style="background:#eff6ff;border:1px solid #bfdbfe;color:#1e3a8a;">This day is already filled. Change a number and press Save again.</div>` : ''}
      ${d.before_opening ? `<div class="se-note" style="background:#fffbeb;border:1px solid #fde68a;color:#92400e;">Before the opening balance date — this day does not change the cash.</div>` : ''}
      <div id="rs-entry">
        ${FIELDS.map((g) => `<div class="se-group" style="border-left-color:${g.colour};">
          <h3 style="color:${g.colour};">${esc(g.group[0])}</h3>
          ${g.items.map(([k, en]) => `<div class="se-row"><label for="rs-${k}">${esc(en)}</label>
            <input id="rs-${k}" data-f="${k}" class="se-in" type="number" inputmode="decimal" step="0.01" min="0" placeholder="0" value="${esc(val(k))}"${ro} /></div>`).join('')}
        </div>`).join('')}
        <div class="se-group" style="border-left-color:#7c3aed;">
          <h3 style="color:#7c3aed;">Credit Sale</h3>
          <datalist id="rs-parties">${(d.parties || []).map((p) => `<option value="${esc(p)}">`).join('')}</datalist>
          <div id="rs-credit">${lines.map(creditRow).join('')}</div>
          ${tally ? '' : '<button type="button" class="se-add" id="rs-add-credit">+ Add party</button>'}
        </div>
        <div class="se-sum" id="rs-calc"></div>
        ${tally ? '' : '<button type="button" class="se-save" id="rs-save">Save</button>'}
        ${M.admin ? `<details class="se-admin"><summary style="cursor:pointer;color:#64748b;">Admin options</summary>
          <div class="rs-card" style="margin-top:8px;">
            <div style="font-size:12.5px;color:#475569;margin-bottom:8px;">Card bank charge: <b id="rs-charge-card"></b> · UPI bank charge: <b id="rs-charge-upi"></b> · Difference from Tally: <b id="rs-tally-diff"></b></div>
            ${H.textarea('rs-note', 'Note', e.note || '', { rows: 2 })}
            ${e.entered && !tally ? '<button class="btn-secondary btn-sm" id="rs-del" style="color:#dc2626;margin-top:8px;">Delete this day</button>' : ''}
          </div></details>` : ''}
      </div>
    </div>`;
  }
  const creditRow = (c = {}) => `<div class="se-cr rs-cr">
      <div style="display:flex;gap:8px;align-items:end;">
        <div style="flex:1;"><small>Party name</small>
          <input class="se-in txt" list="rs-parties" value="${esc(c.party || '')}" placeholder="Name" data-c="party" /></div>
        <button type="button" data-del-credit title="Remove" style="width:50px;height:50px;border-radius:10px;border:2px solid #fecaca;background:#fff;color:#dc2626;font-size:20px;cursor:pointer;">✕</button>
      </div>
      <div class="two">
        <div><small>Credit sale</small><input class="se-in" type="number" inputmode="decimal" step="0.01" min="0" placeholder="0" value="${esc(c.sale || '')}" data-c="sale" /></div>
        <div><small>Money came back</small><input class="se-in" type="number" inputmode="decimal" step="0.01" min="0" placeholder="0" value="${esc(c.received || '')}" data-c="received" /></div>
      </div></div>`;

  function readEntry() {
    const out = {};
    document.querySelectorAll('#rs-entry [data-f]').forEach((i) => { out[i.getAttribute('data-f')] = i.value; });
    out.credit = [...document.querySelectorAll('#rs-credit .rs-cr')].map((r) => ({
      party: r.querySelector('[data-c="party"]').value.trim(), sale: r.querySelector('[data-c="sale"]').value, received: r.querySelector('[data-c="received"]').value,
    })).filter((c) => c.party || Number(c.sale) || Number(c.received));
    const note = document.getElementById('rs-note');
    out.note = note ? note.value.trim() : (DAY.entry?.note || '');
    return out;
  }
  function paintCalc() {
    const box = document.getElementById('rs-calc');
    if (!box) return;
    const x = readEntry();
    const v = (k) => Number(x[k]) || 0;
    const cs = x.credit.reduce((a, c) => a + (Number(c.sale) || 0), 0);
    const cr = x.credit.reduce((a, c) => a + (Number(c.received) || 0), 0);
    const total = v('cash_sales') + v('card_sales') + v('upi_sales') + cs - v('sales_return');
    const close = DAY.cash_open + v('cash_sales') + v('cash_received') - v('sales_return') - v('cash_expense') - v('cash_deposit');
    box.innerHTML = `<div><small>Total sale</small><b>${money(total)}</b></div>
      <div class="cash"><small>Cash in drawer</small><b>${money(close)}</b></div>
      <div class="cred"><small>Credit sale pending</small><b>${money(DAY.credit_open + cs - cr)}</b></div>`;
    const put = (id, n) => { const el = document.getElementById(id); if (el) el.textContent = money(n); };
    put('rs-charge-card', v('card_sales') - v('card_received'));
    put('rs-charge-upi', v('upi_sales') - v('upi_received'));
    put('rs-tally-diff', x.tally_sales !== '' && x.tally_sales != null ? total - cs - v('tally_sales') + v('sales_return') : null);
  }

  /* ── As per Tally register (a row per day) ─────────────────────────── */

  const REG = [
    // One sales column (Shravan, 20 Nov 2026): the Tally amount, called
    // Total Sales — the extra computed "Total" column is gone.
    // + the running total from 1 April (Saloni ma'am via Jayesh sir, 28 Dec 2026: "April se abhi tak ka sale").
    { g: 'Sales', cols: [['tally_sales', 'Total Sales'], ['fy_sales', 'Cumulative (from 1 Apr)'], ['branch_out', 'Branch Transfer (sent)']] },
    { g: 'Credit Card', cols: [['card_sales', 'Sales'], ['card_received', 'Recd in Bank'], ['card_charge', 'Bal / Charge']] },
    { g: 'Paytm / UPI', cols: [['upi_sales', 'Sales'], ['upi_received', 'Recd in Bank'], ['upi_charge', 'Bal / Charge']] },
    { g: 'Cash', cols: [['cash_sales', 'Sales'], ['cash_received', 'Cash Recd'], ['sales_return', 'Return'], ['cash_expense', 'Expense'], ['cash_deposit', 'Deposited'], ['cash_close', 'Balance (Physical)']] },
    { g: 'Credit Sales', cols: [['party', 'Party'], ['credit_sales', 'Sales'], ['credit_received', 'Received'], ['credit_close', 'Balance']] },
    // Saloni ma'am, 28 Dec 2026: the day's purchases from Tally (bill total) at the end.
    // + goods from the other shop (Tally Branch Transfer, 29 Dec 2026); the cumulative counts both.
    { g: 'Purchases', cols: [['purchases', 'Purchases'], ['branch_in', 'Branch Transfer (recd)'], ['purchase_return', 'Return'], ['fy_purchases', 'Cumulative (from 1 Apr)']] },
  ];
  function registerTab() {
    const m = MONTH;
    const v = (d, k) => {
      if (k === 'party') return esc(d.credit.map((c) => c.party).join(' / '));
      if (k === 'cash_close' || k === 'credit_close' || k === 'fy_sales' || k === 'fy_purchases') return n0(d[k]);
      if (!d.entered && !d.credit.length) return '<span style="color:#cbd5e1;">·</span>';
      return n0(d[k]);
    };
    const tot = (k) => (k === 'party' ? '' : k === 'cash_close' || k === 'credit_close' || k === 'fy_sales' || k === 'fy_purchases' ? n0(m.days[m.days.length - 1][k]) : n0(m.totals[k]));
    return `<div class="rs-wrap"><table class="rs-tbl">
      <thead><tr><th rowspan="2">Date</th>${REG.map((g) => `<th class="grp" colspan="${g.cols.length}">${esc(g.g)}</th>`).join('')}</tr>
        <tr>${REG.map((g) => g.cols.map(([, l], i) => `<th class="${i === 0 ? 'bl' : ''}" style="top:28px;">${esc(l)}</th>`).join('')).join('')}</tr></thead>
      <tbody>
        <tr><td>Opening</td>${REG.map((g) => g.cols.map(([k], i) => `<td class="${i === 0 ? 'bl' : ''}">${k === 'cash_close' ? n0(m.days[0].cash_open) : k === 'credit_close' ? n0(m.days[0].credit_open) : ''}</td>`).join('')).join('')}</tr>
        ${m.days.map((d) => `<tr class="click" data-open="${d.day}"><td>${H.fmtDate(d.day)}</td>${REG.map((g) => g.cols.map(([k], i) => `<td class="${i === 0 ? 'bl' : ''}" style="${k === 'party' ? 'text-align:left;max-width:220px;overflow:hidden;text-overflow:ellipsis;' : ''}">${v(d, k)}</td>`).join('')).join('')}</tr>`).join('')}
        <tr class="t"><td>Total</td>${REG.map((g) => g.cols.map(([k], i) => `<td class="${i === 0 ? 'bl' : ''}">${tot(k)}</td>`).join('')).join('')}</tr>
      </tbody></table></div>
      <div style="font-size:11.5px;color:#94a3b8;margin-top:6px;">Click a day to open it in Daily Entry.</div>`;
  }

  async function downloadXlsx() {
    const XLSX = await Utils.loadXlsx();
    if (!XLSX) return H.fail(new Error('Could not load the Excel library — check the internet connection'));
    const m = MONTH;
    const wb = XLSX.utils.book_new();
    const cols = REG.flatMap((g) => g.cols.map(([k, l]) => [k, `${g.g} — ${l}`]));
    const reg = [[`${_branch} — As per Tally — ${monthName(m.month)}`], [], ['Date', ...cols.map(([, l]) => l)]];
    reg.push(['Opening', ...cols.map(([k]) => (k === 'cash_close' ? m.days[0].cash_open : k === 'credit_close' ? m.days[0].credit_open : ''))]);
    for (const d of m.days) {
      reg.push([d.day, ...cols.map(([k]) => (k === 'party' ? d.credit.map((c) => c.party).join(' / ')
        : (k === 'cash_close' || k === 'credit_close' || k === 'fy_sales' || k === 'fy_purchases' || d.entered || d.credit.length) ? (d[k] ?? '') : ''))]);
    }
    const ws2 = XLSX.utils.aoa_to_sheet(reg);
    ws2['!cols'] = [{ wch: 12 }, ...cols.map(([k]) => ({ wch: k === 'party' ? 30 : 13 }))];
    XLSX.utils.book_append_sheet(wb, ws2, 'As per Tally');
    XLSX.writeFile(wb, `As per Tally ${_branch} ${m.month}.xlsx`);
  }

  /* ── Credit parties ───────────────────────────────────────────────── */

  function creditTab() {
    const c = CREDIT;
    return `${H.stats([
      { label: 'Outstanding', value: money(c.outstanding), color: c.outstanding > 0 ? '#d97706' : undefined },
      { label: 'Parties with balance', value: c.parties.filter((p) => Math.abs(p.balance) > 0.5).length },
      ...(c.openingCredit ? [{ label: 'Opening credit balance', value: money(c.openingCredit) }] : []),
    ])}
    ${c.tallyFed ? `<div style="font-size:12.5px;color:#166534;background:#f0fdf4;border:1px solid #bbf7d0;border-radius:10px;padding:8px 12px;margin-bottom:10px;">${esc(_branch)} comes from Tally — a party's payment comes from Tally's receipt by itself. To clear a balance, book the receipt in Tally against the party; it shows here within 15 minutes.</div>`
      : '<div style="display:flex;justify-content:flex-end;margin-bottom:10px;"><button class="btn-primary btn-sm" id="rs-settle-any">+ Record money received</button></div>'}
    ${H.table(['Party', { label: 'Credit Sales', align: 'right' }, { label: 'Received', align: 'right' }, { label: 'Balance', align: 'right' }, 'First', 'Last', { label: '', m: 'actions' }],
      c.parties.map((p, i) => [`<b>${esc(p.party)}</b><div style="font-size:11px;color:#94a3b8;">${p.lines.length} entr${p.lines.length === 1 ? 'y' : 'ies'}</div>`,
        n0(p.sale), n0(p.received), `<b style="color:${p.balance > 0.5 ? '#d97706' : '#16a34a'};">${n0(p.balance)}</b>`, H.fmtDate(p.first), H.fmtDate(p.last),
        p.balance > 0.5 ? (c.tallyFed ? '' : `<button class="btn-secondary btn-sm" data-settle="${i}">Settle</button>`) : '<span style="font-size:11.5px;color:#16a34a;">Settled</span>']),
      { empty: 'No credit sales yet', cards: true, page: { key: 'rs-credit', sig: [_branch], onPage: render } })}
    <div style="font-size:11.5px;color:#94a3b8;margin-top:6px;">Parties are grouped by the name exactly as typed — type the same name each time so a party's sales and payments meet. <b>Settle</b> records the money that came back on the day it came; the register shows it on that day.</div>`;
  }

  function settleForm(p) {
    const parties = (CREDIT?.parties || []).map((x) => x.party);
    H.openModal({
      id: 'rs-settle', width: 460, title: p ? `Settle — ${p.party}` : 'Money received against credit sale',
      subtitle: p ? `Balance ${money(p.balance)} · ${_branch}` : _branch,
      bodyHTML: `${H.grid(
        (p ? '' : `<div style="grid-column:span 2;"><label style="${H.LABEL}">Party</label><input id="st-party" list="st-parties" style="${H.CONTROL}" placeholder="Name as typed on the sale" /><datalist id="st-parties">${parties.map((x) => `<option value="${esc(x)}">`).join('')}</datalist></div>`)
        + H.field('st-amount', 'Amount received (₹)', p ? p.balance : '', { type: 'number', step: '0.01' })
        + H.field('st-date', 'Date it came', istToday(), { type: 'date' })
        + H.field('st-note', 'Note (optional)', '', { span: 2, placeholder: 'e.g. cheque no., UPI ref' }))}`,
      confirmText: 'Save',
      onConfirm: async () => {
        const body = { branch: _branch, party: p ? p.party : H.val('st-party').trim(), amount: H.val('st-amount'), date: H.val('st-date'), note: H.val('st-note').trim() };
        if (!body.party) throw new Error('Write the party name');
        if (!(Number(body.amount) > 0)) throw new Error('Write the amount received');
        await H.post('/api/retail-sales/credit/settle', body);
        H.closeModal('rs-settle');
        H.toast(`${money(Number(body.amount))} received from ${body.party} — on ${H.fmtDate(body.date)}`);
        await show();
      },
    });
  }

  /* ── Settings ─────────────────────────────────────────────────────── */

  /* ── Tally Data: what the Tally computer's agent sent (backend/tally-feed.js) ── */

  const ago = (iso) => {
    if (!iso) return '—';
    const m = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
    const when = new Date(iso).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' });
    return `${when} (${m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`})`;
  };

  function tallyTab() {
    const pcs = Object.entries(TF.pcs || {});
    const status = `<div class="rs-card"><h3>Tally computers</h3>
      ${!pcs.length ? `<div style="font-size:12.5px;color:#64748b;">No Tally computer has sent data yet. Set one up with the box on the right.</div>`
        : pcs.map(([pc, x]) => {
          const stale = Date.now() - new Date(x.at).getTime() > 40 * 60000;
          return `<div style="border-top:1px solid #f1f5f9;padding:8px 0;font-size:12.5px;">
            <div style="display:flex;gap:8px;align-items:center;"><span style="width:9px;height:9px;border-radius:50%;background:${x.error ? '#dc2626' : stale ? '#d97706' : '#16a34a'};"></span>
              <b>${esc(pc)}</b><span style="color:#64748b;margin-left:auto;">last run ${esc(ago(x.at))}</span></div>
            ${x.error ? `<div style="color:#b91c1c;margin-top:4px;">${esc(x.error)}</div>` : ''}
            ${stale && !x.error ? `<div style="color:#b45309;margin-top:4px;">Not heard from in a while — is the computer on and logged in?</div>` : ''}
            ${x.open ? `<div style="color:#64748b;margin-top:4px;">Open in Tally: ${x.open.map(esc).join(' · ') || 'none'}</div>` : ''}
            ${Object.entries(x.companies || {}).map(([c, r]) => `<div style="color:#334155;margin-top:2px;">${esc(c)}: ${r.vouchers} vouchers, ${H.fmtDate(r.from)} → ${H.fmtDate(r.to)} <span style="color:#94a3b8;">(${esc(ago(r.at))})</span>${r.register ? (r.register.error ? `<div style="color:#b91c1c;">Register not filled: ${esc(r.register.error)}</div>` : `<div style="color:#16a34a;">→ Register ${esc(r.register.branch)}: ${r.register.filled} days filled from Tally</div>`) : ''}</div>`).join('')}
          </div>`; }).join('')}
    </div>`;
    const setup = `<div class="rs-card"><h3>Set up a Tally computer</h3>
      <ol style="font-size:12.5px;color:#334155;line-height:1.7;margin:0 0 10px;padding-left:18px;">
        <li>On the computer where Tally runs: Tally → F1 Help → Settings → Connectivity → TallyPrime acts as <b>Both</b>, port <b>9000</b>.</li>
        <li>Download the setup file below and copy it to that computer. <b>Tally Cloud:</b> run it inside the Tally Cloud window (that is where Tally runs), or on any office PC and type the Tally address when it asks (e.g. 103.196.187.93:9001).</li>
        <li>Double-click it there once. It adds a Windows task that sends Tally's vouchers here every 15 minutes (read only — nothing changes in Tally) and fills the Register: card / UPI sale and money in bank, cash sale, return, deposit, cash received, credit. Every figure comes from Tally only (cash expense too); a day Tally has filled can't be changed in Daily Entry.</li>
      </ol>
      <a class="btn-primary btn-sm" href="/api/tally-feed/setup.cmd" download>Download setup (tally-setup.cmd)</a>
      <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin-top:14px;font-size:12.5px;">
        Fetch older days once: <input id="tf-days" type="number" min="1" max="400" placeholder="e.g. 60" style="${H.CONTROL}width:90px;" />
        <button class="btn-secondary btn-sm" id="tf-backfill">Ask</button>
        ${TF.backfill ? `<span style="color:#b45309;">${TF.backfill} days asked — comes at the next run</span>` : ''}
      </div>
      <div style="margin-top:12px;font-size:11.5px;color:#94a3b8;">The setup file holds a secret key — don't share it.${TF.admin ? ' Lost it? <a href="#" id="tf-newkey">Make a new key</a> — then set up every Tally computer again.' : ''}</div>
    </div>`;

    const L = TFL ? TFL.lines : [];
    const dr = L.reduce((a, l) => a + l.debit, 0), cr = L.reduce((a, l) => a + l.credit, 0);
    const vouchers = new Set(L.map((l) => `${l.day}|${l.vtype}|${l.vno}`)).size;
    const byLedger = new Map();
    for (const l of L) { const x = byLedger.get(l.ledger) || { dr: 0, cr: 0 }; x.dr += l.debit; x.cr += l.credit; byLedger.set(l.ledger, x); }
    const data = !TF.companies.length ? '' : `
      <div class="rs-bar" style="margin-top:14px;">
        <select id="tf-company" style="${H.CONTROL}max-width:320px;">${TF.companies.map((c) => `<option${c.company === _tfCompany ? ' selected' : ''}>${esc(c.company)}</option>`).join('')}</select>
        <input id="tf-from" type="date" value="${esc(_tfFrom)}" style="${H.CONTROL}max-width:160px;" /> to
        <input id="tf-to" type="date" value="${esc(_tfTo)}" style="${H.CONTROL}max-width:160px;" />
        <button class="btn-secondary btn-sm" id="tf-csv" style="margin-left:auto;"${L.length ? '' : ' disabled'}>Download CSV</button>
      </div>
      <div style="font-size:12px;color:#64748b;margin-bottom:8px;">${vouchers} vouchers · ${L.length} lines · Debit ${n0(dr)} · Credit ${n0(cr)}</div>
      ${!L.length ? H.empty('No vouchers', 'Nothing from Tally for these dates.') : `
      <div class="rs-wrap" style="max-height:60vh;"><table class="rs-tbl">
        <thead><tr><th>Date</th><th style="text-align:left;">Type</th><th style="text-align:left;">No.</th><th style="text-align:left;">Party</th><th style="text-align:left;">Ledger</th><th>Debit</th><th>Credit</th><th style="text-align:left;">Narration</th></tr></thead>
        <tbody>${L.map((l) => `<tr><td>${H.fmtDate(l.day)}</td><td style="text-align:left;">${esc(l.vtype)}</td><td style="text-align:left;">${esc(l.vno)}</td>
          <td style="text-align:left;">${esc(l.party)}</td><td style="text-align:left;">${esc(l.ledger)}</td><td>${l.debit ? n0(l.debit) : ''}</td><td>${l.credit ? n0(l.credit) : ''}</td>
          <td style="text-align:left;max-width:280px;overflow:hidden;text-overflow:ellipsis;" title="${esc(l.narration)}">${esc(l.narration)}</td></tr>`).join('')}</tbody>
      </table></div>
      <div class="rs-card" style="margin-top:12px;"><h3>Ledger totals for these dates</h3>
        <div class="rs-wrap" style="max-height:40vh;border:none;"><table class="rs-tbl">
          <thead><tr><th>Ledger</th><th>Debit</th><th>Credit</th></tr></thead>
          <tbody>${[...byLedger.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([k, x]) => `<tr><td>${esc(k)}</td><td>${x.dr ? n0(x.dr) : ''}</td><td>${x.cr ? n0(x.cr) : ''}</td></tr>`).join('')}</tbody>
        </table></div>
      </div>`}`;
    return `<div class="rs-grid">${status}${setup}</div>${data}`;
  }

  function tallyCsv() {
    const cell = (v) => { const t = String(v ?? ''); return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
    const rows = [['Date', 'Voucher Type', 'Voucher No', 'Party', 'Ledger', 'Debit', 'Credit', 'Narration'],
      ...TFL.lines.map((l) => [l.day, l.vtype, l.vno, l.party, l.ledger, l.debit || '', l.credit || '', l.narration])];
    const blob = new Blob(['\ufeff' + rows.map((r) => r.map(cell).join(',')).join('\r\n')], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `Tally ${_tfCompany} ${_tfFrom} to ${_tfTo}.csv`.replace(/[\\/:*?"<>|]/g, '-');
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }

  function settingsTab() {
    return `<div class="rs-grid">
      <div class="rs-card"><h3>Opening balances</h3>
        <div style="font-size:12px;color:#64748b;margin-bottom:10px;">The physical cash (and credit outstanding) at the END of the date — running balances start the next day.</div>
        ${M.branches.map((b) => { const o = M.opening[b] || {}; return `<div style="border-top:1px solid #f1f5f9;padding:10px 0;">
          <div style="font-weight:700;font-size:13px;margin-bottom:6px;">${esc(b)}</div>
          <div style="display:grid;grid-template-columns:repeat(3,minmax(0,1fr)) auto;gap:6px;align-items:end;">
            <div><label style="${H.LABEL}">As at</label><input type="date" data-ob="${esc(b)}" data-k="date" value="${esc(o.date || '')}" style="${H.CONTROL}" /></div>
            <div><label style="${H.LABEL}">Cash ₹</label><input type="number" step="0.01" data-ob="${esc(b)}" data-k="cash" value="${esc(o.cash ?? '')}" style="${H.CONTROL}" /></div>
            <div><label style="${H.LABEL}">Credit ₹</label><input type="number" step="0.01" data-ob="${esc(b)}" data-k="credit" value="${esc(o.credit ?? '')}" style="${H.CONTROL}" /></div>
            <button class="btn-primary btn-sm" data-ob-save="${esc(b)}">Save</button>
          </div></div>`; }).join('')}
      </div>
      <div class="rs-card"><h3>Import from the Google Sheets</h3>
        <div style="font-size:12.5px;color:#475569;line-height:1.55;">
          Brings the year so far over from<br>
          <a href="https://docs.google.com/spreadsheets/d/${esc(M.sheets.tally)}" target="_blank" rel="noopener">Retail Shop Daily Report (As Per Tally)</a> — every branch tab, every day, credit lines and the opening cash.<br>
          Days already saved here are left alone unless you tick below. Safe to run again.</div>
        <label style="display:flex;gap:6px;align-items:center;font-size:12.5px;margin:10px 0;"><input type="checkbox" id="rs-overwrite" /> Also overwrite days saved in the ERP</label>
        <button class="btn-primary btn-sm" id="rs-import">Import now</button>
        <div id="rs-import-out" style="font-size:12.5px;color:#334155;margin-top:10px;"></div>
      </div>
    </div>`;
  }

  /* ── Events ───────────────────────────────────────────────────────── */

  function bind() {
    const $ = (id) => document.getElementById(id);
    document.querySelectorAll('[data-rs-tab]').forEach((b) => b.addEventListener('click', () => { _tab = b.getAttribute('data-rs-tab'); _saved = false; show(); }));
    $('rs-branch')?.addEventListener('change', (e) => { _branch = e.target.value; remember(_branch); show(); });
    document.querySelectorAll('[data-branch]').forEach((b) => b.addEventListener('click', () => { _branch = b.getAttribute('data-branch'); remember(_branch); _saved = false; show(); }));
    $('rs-date')?.addEventListener('change', (e) => { if (e.target.value) { _date = e.target.value; _saved = false; show(); } });
    const shift = (n) => { const d = new Date(_date + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); const iso = d.toISOString().slice(0, 10); if (iso <= istToday()) { _date = iso; _saved = false; show(); } };
    $('rs-prev')?.addEventListener('click', () => shift(-1));
    $('rs-next')?.addEventListener('click', () => shift(1));
    $('rs-month')?.addEventListener('change', (e) => { if (e.target.value) { _month = e.target.value; show(); } });
    $('rs-xlsx')?.addEventListener('click', () => downloadXlsx().catch(H.fail));
    document.querySelectorAll('[data-open]').forEach((r) => r.addEventListener('click', () => { _date = r.getAttribute('data-open'); _tab = 'entry'; show(); }));
    document.querySelectorAll('[data-settle]').forEach((b) => b.addEventListener('click', () => settleForm(CREDIT.parties[Number(b.getAttribute('data-settle'))])));
    $('rs-settle-any')?.addEventListener('click', () => settleForm(null));
    if (_tab === 'tally') {
      $('tf-company')?.addEventListener('change', (e) => { _tfCompany = e.target.value; show(); });
      $('tf-from')?.addEventListener('change', (e) => { if (e.target.value) { _tfFrom = e.target.value; if (_tfTo < _tfFrom) _tfTo = _tfFrom; show(); } });
      $('tf-to')?.addEventListener('change', (e) => { if (e.target.value) { _tfTo = e.target.value; if (_tfFrom > _tfTo) _tfFrom = _tfTo; show(); } });
      $('tf-csv')?.addEventListener('click', tallyCsv);
      $('tf-backfill')?.addEventListener('click', async () => {
        try { const r = await H.post('/api/tally-feed/backfill', { days: $('tf-days').value }); H.toast(`Next run fetches the last ${r.days} days`); await show(); } catch (err) { H.fail(err); }
      });
      $('tf-newkey')?.addEventListener('click', async (e) => {
        e.preventDefault();
        if (!(await Utils.showConfirm('Make a new key? Every Tally computer set up with the old file stops sending until you run the new setup file on it.', { title: 'New key', confirmText: 'Make new key', danger: true }))) return;
        try { await H.post('/api/tally-feed/key', {}); H.toast('New key made — download the setup again'); } catch (err) { H.fail(err); }
      });
    }

    if (_tab === 'entry' && DAY) {
      const box = $('rs-credit');
      $('rs-add-credit')?.addEventListener('click', () => { box.insertAdjacentHTML('beforeend', creditRow()); paintCalc(); });
      box?.addEventListener('click', (e) => { if (e.target.closest('[data-del-credit]')) { e.target.closest('.rs-cr').remove(); paintCalc(); } });
      $('rs-entry')?.addEventListener('input', (e) => { if (e.target.matches('[data-f],[data-c]')) { _saved = false; paintCalc(); } });
      paintCalc();
      $('rs-save')?.addEventListener('click', async (e) => {
        const btn = e.target;
        try {
          const body = { branch: _branch, date: _date, ...readEntry() };
          if (body.credit.some((c) => !c.party)) throw new Error('Write the party name');
          btn.disabled = true; btn.textContent = 'Saving…';
          await H.api('/api/retail-sales/day', { method: 'PUT', body: JSON.stringify(body) });
          M.lastDay[_branch] = !M.lastDay[_branch] || _date > M.lastDay[_branch] ? _date : M.lastDay[_branch];
          _saved = true;
          await show();
          window.scrollTo({ top: 0, behavior: 'smooth' });
        } catch (err) { btn.disabled = false; btn.textContent = 'Save'; H.fail(err); }
      });
      $('rs-del')?.addEventListener('click', async () => {
        if (!(await Utils.showConfirm(`Delete ${_branch}'s entry for ${H.fmtDate(_date)}? Balances after it will change.`, { title: 'Delete day', confirmText: 'Delete', danger: true }))) return;
        try { await H.del(`/api/retail-sales/day?branch=${encodeURIComponent(_branch)}&date=${_date}`); H.toast('Deleted'); await show(); } catch (err) { H.fail(err); }
      });
    }

    document.querySelectorAll('[data-ob-save]').forEach((b) => b.addEventListener('click', async () => {
      const br = b.getAttribute('data-ob-save');
      const get = (k) => document.querySelector(`[data-ob="${CSS.escape(br)}"][data-k="${k}"]`).value;
      try {
        if (!get('date')) throw new Error('Enter the date');
        b.disabled = true;
        await H.post('/api/retail-sales/opening', { branch: br, date: get('date'), cash: get('cash'), credit: get('credit') });
        H.toast(`${br} opening saved`);
        M = await H.api('/api/retail-sales/meta'); render();
      } catch (err) { b.disabled = false; H.fail(err); }
    }));
    $('rs-import')?.addEventListener('click', async (e) => {
      const btn = e.target;
      const out = $('rs-import-out');
      btn.disabled = true; out.textContent = 'Importing — this takes a few seconds…';
      try {
        const r = await H.post('/api/retail-sales/import', { overwrite: $('rs-overwrite').checked });
        out.innerHTML = Object.entries(r.branches).map(([b, x]) => `<b>${esc(b)}</b>: ${x.days} days (${H.fmtDate(x.from)} → ${H.fmtDate(x.to)})${x.keptErp ? `, ${x.keptErp} kept as saved in the ERP` : ''}; opening cash ${money(x.openingCash)}`).join('<br>')
          + (r.skipped.length ? `<br><span style="color:#b45309;">Tabs with no matching branch: ${esc(r.skipped.join(', '))}</span>` : '');
        H.toast('Import done');
        M = await H.api('/api/retail-sales/meta');
        btn.disabled = false;
      } catch (err) { btn.disabled = false; out.textContent = ''; H.fail(err); }
    });
  }

  return {
    async render() {
      const el = document.getElementById('main-content');
      if (el) el.innerHTML = H.spinner('Opening Daily Sales…');
      try { await loadMeta(); await loadTab(); render(); }
      catch (e) { if (el) el.innerHTML = H.empty('Could not load Daily Sales', e.message); }
    },
  };
})();
