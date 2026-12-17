/* =====================================================================
   Trading PO & PI Approval (route 'trading-docs', Trading Department)
   ---------------------------------------------------------------------
   PO (Requisition Extrusion to Hindalco) and PI (Proforma Invoice) of the
   Trading Division: Create → Suresh approves → Brinda Ma'am gives final
   approval. Each approval puts the approver's saved signature on the PDF;
   the final copy carries a verification code. Server side and the full
   flow: backend/trading-docs.js.

   Built on window.HR (hr-common.js) like Quotation Approval.
   ===================================================================== */
window.Pages = window.Pages || {};

window.Pages['trading-docs'] = (() => {
  const H = window.HR;
  const esc = H.esc;
  const API = '/api/trading-docs';

  let D = null;
  let _tab = 'action';
  const _f = { q: '', status: 'All' };

  const VARIANT = { 'Pending Approval': 'warning', 'Pending Final Approval': 'info', Approved: 'success', Rejected: 'danger' };
  const pill = (s) => (s ? H.pill(s, VARIANT[s] || 'neutral') : '—');
  const money = (n) => '₹ ' + H.inr(n || 0, { zero: '0.00' });
  const qty = (n) => Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 3 });
  const needsMe = (d) => d.can.approve1 || d.can.approve2 || (d.status === 'Rejected' && d.can.edit);
  const pdfHref = (id, dl) => `${API}/documents/${encodeURIComponent(id)}/pdf${dl ? '?download=1' : ''}`;
  const sub = (t) => `<div style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.07em;color:var(--color-primary);margin:18px 0 8px;">${esc(t)}</div>`;
  const l1Name = () => D.approvers.l1.join(' / ') || 'Approver (not set)';
  // No first approver set → documents go straight to the final approver.
  const noL1 = () => !D.approvers.l1.length;
  const L1_SKIP = 'No first approver set';
  const flowText = () => noL1() ? `${l2Name()} (final approval)` : `${l1Name()} → ${l2Name()} (final)`;
  const l2Name = () => D.approvers.l2.join(' / ') || 'Final approver (not set)';

  /* ── Load ─────────────────────────────────────────────────────────── */

  async function load() {
    D = await H.api(`${API}/data`);
    if (!tabsFor().some((t) => t.key === _tab)) _tab = 'action';
  }
  async function refresh() { try { await load(); render(); } catch (e) { H.fail(e); } }

  function tabsFor() {
    const t = [
      { key: 'action', label: 'Needs My Action', count: D.docs.filter(needsMe).length },
      { key: 'PO', label: 'Purchase Orders', count: D.docs.filter((d) => d.kind === 'PO').length },
      { key: 'PI', label: 'Proforma Invoices', count: D.docs.filter((d) => d.kind === 'PI').length },
    ];
    if (D.me.l1 || D.me.l2) t.push({ key: 'sign', label: 'My Signature' });
    if (D.me.settings) t.push({ key: 'settings', label: 'Settings' });
    return t;
  }

  /* ── Render ───────────────────────────────────────────────────────── */

  function render() {
    const el = document.getElementById('main-content');
    if (!el) return;
    const body = _tab === 'settings' ? settingsTab() : _tab === 'sign' ? signTab() : listTab();
    el.innerHTML = `<div class="animate-fade-in">
      <style>
        .td-card { background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:14px 16px; }
        .td-card h3 { font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:#64748b;margin:0 0 10px; }
        .td-link { color:var(--color-primary);cursor:pointer;font-weight:600;background:none;border:none;padding:0;font:inherit;text-align:left; }
        .td-link:hover { text-decoration:underline; }
        .td-rows { width:100%;border-collapse:collapse;font-size:12.5px; }
        .td-rows th { font-size:10.5px;font-weight:700;text-transform:uppercase;letter-spacing:.05em;color:#64748b;text-align:left;padding:4px 4px 6px; }
        .td-rows td { padding:3px 4px;vertical-align:top; }
        .td-rows input, .td-rows select, .td-rows textarea { width:100%;padding:7px 8px;border:1.5px solid #e2e8f0;border-radius:7px;font:inherit;font-size:12.5px;box-sizing:border-box;background:#fff; }
        .td-rows textarea { resize:vertical;min-height:36px; }
        .td-x { border:none;background:#fef2f2;color:#dc2626;border-radius:7px;width:30px;height:32px;cursor:pointer;font-size:16px; }
        .td-sum { display:flex;justify-content:space-between;font-size:13px;padding:3px 0;color:#475569; }
        .td-sum.big { font-size:15px;font-weight:800;color:#0f172a;border-top:1px dashed #cbd5e1;margin-top:4px;padding-top:6px; }
        .td-steps { display:flex;gap:0;align-items:stretch;margin:4px 0 14px; }
        .td-step { flex:1;border:1.5px solid #e2e8f0;border-radius:10px;padding:8px 10px;font-size:12px;color:#64748b;background:#f8fafc; }
        .td-step b { display:block;color:#0f172a;font-size:12.5px; }
        .td-step.done { border-color:#86efac;background:#f0fdf4; }
        .td-step.now { border-color:#fcd34d;background:#fffbeb; }
        .td-step.bad { border-color:#fca5a5;background:#fef2f2; }
        .td-arrow { align-self:center;color:#94a3b8;padding:0 6px;font-size:16px; }
        .td-pad { border:1.5px dashed #94a3b8;border-radius:10px;background:#fff;touch-action:none;width:100%;max-width:520px;height:170px;display:block;cursor:crosshair; }
        @media (max-width: 767px) {
          .td-two { grid-template-columns:1fr !important; }
          .td-steps { flex-direction:column;gap:6px; } .td-arrow { display:none; }
          .td-rows-wrap { overflow-x:auto; } .td-rows { min-width:720px; }
        }
      </style>
      ${H.header('PO & PI Approval', `Trading Division · Create → ${flowText()} · digitally signed PDF`,
        D.me.page ? '<div style="display:flex;gap:8px;"><button id="td-new-po" class="btn-primary btn-sm">+ New PO</button><button id="td-new-pi" class="btn-primary btn-sm">+ New PI</button></div>' : '')}
      ${(D.me.l1 || D.me.l2) && !D.me.hasSignature ? `<div style="background:#fffbeb;border:1px solid #fde68a;color:#92400e;border-radius:10px;padding:10px 14px;font-size:12.5px;margin-bottom:12px;">
        You approve these documents but have <b>no signature saved</b> — your approvals will show your typed name. <button class="td-link" data-go-tab="sign">Add your signature</button></div>` : ''}
      ${H.tabs('td', tabsFor(), _tab)}
      ${body}
    </div>`;
    bind();
  }

  /* ── List ─────────────────────────────────────────────────────────── */

  function actionLabel(d) {
    if (d.can.approve1 || d.can.approve2) return d.can.approve2 ? 'Final Approve' : 'Approve';
    if (d.status === 'Rejected' && d.can.edit) return 'Correct & Resubmit';
    return 'Open';
  }

  function listTab() {
    const n = _f.q.trim().toLowerCase();
    const base = _tab === 'action' ? D.docs.filter(needsMe) : D.docs.filter((d) => d.kind === _tab);
    const list = base.filter((d) => {
      if (_f.status !== 'All' && d.status !== _f.status) return false;
      if (n && ![d.id, d.no, d.party, d.place, d.plant, d.month_label, d.created_by_name].join(' ').toLowerCase().includes(n)) return false;
      return true;
    });
    const scope = _tab === 'action' ? D.docs : base;
    const count = (st) => scope.filter((d) => d.status === st).length;
    const tiles = [
      { label: `With ${D.approvers.l1[0] || 'Approver'}`, value: count('Pending Approval'), color: '#d97706' },
      { label: `With ${D.approvers.l2[0] || 'Final approver'}`, value: count('Pending Final Approval'), color: '#2563eb' },
      { label: 'Approved', value: count('Approved'), color: '#16a34a' },
      { label: 'Rejected', value: count('Rejected'), color: count('Rejected') ? '#dc2626' : undefined },
    ];
    if (_tab === 'PI') tiles.push({ label: 'Approved PI Value', value: money(base.filter((d) => d.status === 'Approved').reduce((a, d) => a + (d.totals.grand || 0), 0)) });
    if (_tab === 'PO') tiles.push({ label: 'Approved Qty', value: `${qty(base.filter((d) => d.status === 'Approved').reduce((a, d) => a + (d.total_qty || 0), 0))} MT` });
    return `
      ${H.stats(tiles)}
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px;align-items:center;">
        <input id="td-q" value="${esc(_f.q)}" placeholder="Search no., party, plant, person…" style="${H.CONTROL}max-width:300px;" />
        <select id="td-status" style="${H.CONTROL}max-width:220px;">
          ${['All', ...D.lists.STATUSES].map((s) => `<option value="${esc(s)}"${_f.status === s ? ' selected' : ''}>${esc(s === 'All' ? 'All Statuses' : s)}</option>`).join('')}
        </select>
        <button class="btn-secondary btn-sm" id="td-export">Export CSV</button>
      </div>
      ${H.table([
        'No.', 'Type', 'Date', { label: 'Party / Plant', m: 'title' }, { label: 'Qty / Amount', align: 'right' }, 'Status', 'Created By', { label: '', m: 'actions' },
      ], list.map((d) => [
        `<button class="td-link" data-view="${esc(d.id)}">${esc(d.no)}</button><div style="font-size:10.5px;color:#94a3b8;">${esc(d.id)}</div>`,
        d.kind === 'PO' ? H.pill('PO', 'purple') : H.pill('PI', 'info'),
        H.fmtDate(d.doc_date),
        d.kind === 'PO'
          ? `<b>${esc(d.plant)}</b><div style="font-size:11px;color:#94a3b8;">${esc(d.month_label)}</div>`
          : `<b>${esc(d.party)}</b><div style="font-size:11px;color:#94a3b8;">${esc(d.place)}</div>`,
        d.kind === 'PO' ? `${qty(d.total_qty)} MT` : money(d.totals.grand),
        pill(d.status) + (d.status === 'Rejected' ? `<div style="font-size:11px;color:#dc2626;max-width:220px;">${esc(d.reject_reason)}</div>` : ''),
        esc(d.created_by_name),
        `<button class="${needsMe(d) ? 'btn-primary' : 'btn-secondary'} btn-sm" data-view="${esc(d.id)}">${esc(actionLabel(d))}</button>`,
      ]), { empty: _tab === 'action' ? 'Nothing is waiting on you' : 'Nothing created yet', cards: true, page: { key: 'td-docs', sig: [_tab, _f.q, _f.status], onPage: render } })}
      <div style="font-size:11.5px;color:#94a3b8;margin-top:6px;">${list.length} document${list.length === 1 ? '' : 's'}</div>`;
  }

  function exportCsv() {
    const cols = ['ID', 'Type', 'No.', 'Date', 'Party', 'Place', 'Plant', 'Month', 'Total Qty (MT)', 'Sub Total', 'Freight', 'GST', 'Grand Total', 'Status', 'Approved By', 'Approved On', 'Final Approval By', 'Final Approval On', 'Rejected By', 'Reason', 'Created By'];
    const rows = D.docs.map((d) => [d.id, d.kind, d.no, d.doc_date, d.party, d.place, d.plant, d.month_label, d.kind === 'PO' ? d.total_qty : '',
      d.kind === 'PI' ? d.totals.sub : '', d.kind === 'PI' ? d.totals.freight : '', d.kind === 'PI' ? (d.gst_mode === 'intra' ? d.totals.sgst + d.totals.cgst : d.totals.igst) : '',
      d.kind === 'PI' ? d.totals.grand : '', d.status, d.l1_by_name, (d.l1_at || '').slice(0, 10), d.l2_by_name, (d.l2_at || '').slice(0, 10), d.rejected_by, d.reject_reason, d.created_by_name]);
    H.downloadCsv(`trading-po-pi-${H.todayISO()}.csv`, cols, rows);
  }

  /* ── Create / edit form ───────────────────────────────────────────── */

  const poRow = (x = {}) => `<tr>
      <td><input data-k="section" value="${esc(x.section || '')}" placeholder="941" list="td-sections" autocomplete="off"></td>
      <td><input data-k="size" value="${esc(x.size || '')}" placeholder="22.22 mm / 50 x 40"></td>
      <td><input data-k="alloy" value="${esc(x.alloy || '')}" placeholder="6061T6" list="td-alloys"></td>
      <td><input data-k="cut_length" value="${esc(x.cut_length || '')}" placeholder="3658"></td>
      <td><input data-k="packing" value="${esc(x.packing || '')}" placeholder="B101"></td>
      <td><input data-k="qty" type="number" step="0.001" value="${esc(x.qty ?? '')}" placeholder="MT"></td>
      <td><input data-k="remarks" value="${esc(x.remarks || '')}"></td>
      <td><button type="button" class="td-x" data-del-row title="Remove">×</button></td></tr>`;
  const piRow = (x = {}) => `<tr>
      <td><input data-k="section" value="${esc(x.section || '')}" placeholder="944" list="td-sections" autocomplete="off" title="Section No. — fills the description from IMS Trading"></td>
      <td><textarea data-k="description" rows="1" placeholder="Aluminium round bar 6061 T6 22.22 mm…">${esc(x.description || '')}</textarea></td>
      <td><input data-k="qty" type="number" step="0.001" value="${esc(x.qty ?? '')}"></td>
      <td><select data-k="unit">${D.lists.UNITS.map((u) => `<option${(x.unit || 'Kg') === u ? ' selected' : ''}>${u}</option>`).join('')}</select></td>
      <td><input data-k="rate" type="number" step="0.01" value="${esc(x.rate ?? '')}" placeholder="₹"></td>
      <td style="text-align:right;font-weight:700;padding-top:10px;white-space:nowrap;" data-amt>—</td>
      <td><button type="button" class="td-x" data-del-row title="Remove">×</button></td></tr>`;

  function monthOptions() {
    const out = [];
    const d = new Date();
    for (let i = -1; i < 5; i++) {
      const x = new Date(d.getFullYear(), d.getMonth() + i, 1);
      out.push(`${H.MONTHS[x.getMonth()]} ${x.getFullYear()}`);
    }
    return out;
  }
  const fyOf = (iso) => {
    const [y, m] = String(iso).split('-').map(Number);
    const s = m >= 4 ? y : y - 1;
    return `${String(s % 100).padStart(2, '0')}-${String((s + 1) % 100).padStart(2, '0')}`;
  };

  function openForm(kind, doc) {
    const isPO = kind === 'PO';
    const e = doc || {};
    const date = e.doc_date || D.today;
    const seq = e.seq || (fyOf(date) === D.fy ? D.next[kind] : '');
    const rows = (e.items && e.items.length ? e.items : [{}, {}, {}]).map(isPO ? poRow : piRow).join('');
    const top = isPO
      ? H.grid(
        H.field('tf-date', 'Date', date, { type: 'date', required: true })
        + H.field('tf-seq', `Requisition No. (…/${fyOf(date)})`, seq, { type: 'number', hint: 'Next free number is filled in — change only if needed' })
        + `<div><label style="${H.LABEL}">Requisition for the month <span style="color:#ef4444">*</span></label>
            <input id="tf-month" list="td-months" value="${esc(e.month_label || monthOptions()[1])}" style="${H.CONTROL}"></div>`
        + `<div><label style="${H.LABEL}">Plant Name <span style="color:#ef4444">*</span></label>
            <input id="tf-plant" list="td-plants" value="${esc(e.plant || 'Renukoot')}" style="${H.CONTROL}"></div>`)
      : H.grid(
        `<div style="grid-column:span 2;"><label style="${H.LABEL}">Party Name <span style="color:#ef4444">*</span></label>
            <input id="tf-party" list="td-parties" value="${esc(e.party || '')}" style="${H.CONTROL}" autocomplete="off"></div>`
        + H.field('tf-place', 'Place', e.place || '')
        + H.field('tf-date', 'Date', date, { type: 'date', required: true })
        + H.field('tf-seq', `PI No. (…/${fyOf(date)})`, seq, { type: 'number', hint: 'Next free number is filled in' })
        + H.select('tf-gst', 'GST', e.gst_mode || 'intra', [{ value: 'intra', label: 'Maharashtra — SGST 9% + CGST 9%' }, { value: 'inter', label: 'Other state — IGST 18%' }], { required: true })
        + H.field('tf-freight', 'Freight (₹)', e.freight || '', { type: 'number', step: '0.01', placeholder: '0' })
        + H.field('tf-delivery', 'Delivery From', e.delivery_from || 'Bhiwandi Godown'));
    const table = isPO
      ? `<table class="td-rows"><thead><tr><th style="width:11%">Section No.</th><th style="width:17%">Part ID / Size in mm</th><th style="width:12%">Alloy/Temp</th><th style="width:11%">Cut Length</th><th style="width:10%">Packing</th><th style="width:11%">Qty (MT)</th><th>Remarks</th><th style="width:34px"></th></tr></thead><tbody id="tf-rows">${rows}</tbody></table>`
      : `<table class="td-rows"><thead><tr><th style="width:11%">Section No.</th><th>Description of Goods</th><th style="width:12%">Qty</th><th style="width:10%">Unit</th><th style="width:14%">Rate (₹)</th><th style="width:15%;text-align:right">Amount</th><th style="width:34px"></th></tr></thead><tbody id="tf-rows">${rows}</tbody></table>`;
    H.openModal({
      id: 'td-form', width: 1000,
      title: `${doc ? (doc.status === 'Rejected' ? 'Correct & Resubmit' : 'Edit') : 'New'} ${isPO ? 'Purchase Order — Requisition Extrusion' : 'Proforma Invoice'}`,
      subtitle: noL1() ? `Goes to ${l2Name()} for final approval` : `Goes to ${l1Name()} for approval, then ${l2Name()} for final approval`,
      bodyHTML: `
        <datalist id="td-plants">${D.lists.PLANTS.map((p) => `<option value="${esc(p)}">`).join('')}</datalist>
        <datalist id="td-months">${monthOptions().map((m) => `<option value="${esc(m)}">`).join('')}</datalist>
        <datalist id="td-alloys">${['6061T6', '6063T6', '6082T6', '6351T6', '6063T5', '1100', '6101T6'].map((a) => `<option value="${a}">`).join('')}</datalist>
        <datalist id="td-sections"></datalist>
        <datalist id="td-parties">${D.parties.map((p) => `<option value="${esc(p.party)}">`).join('')}</datalist>
        ${doc && doc.status === 'Rejected' ? `<div style="background:#fef2f2;border:1px solid #fecaca;color:#991b1b;border-radius:10px;padding:10px 14px;font-size:12.5px;margin-bottom:12px;">
          <b>Rejected by ${esc(doc.rejected_by)}:</b> ${esc(doc.reject_reason)}</div>` : ''}
        ${top}
        ${sub(isPO ? 'Sections' : 'Goods')}
        <div class="td-rows-wrap">${table}</div>
        <button type="button" class="btn-secondary btn-sm" id="tf-add" style="margin-top:6px;">+ Add row</button>
        ${isPO ? `<div style="text-align:right;font-size:14px;font-weight:800;margin-top:8px;">Total: <span id="tf-total">0</span> MT</div>`
          : `<div style="display:flex;justify-content:flex-end;margin-top:10px;"><div style="width:300px;" id="tf-sums"></div></div>`}
        <div style="margin-top:12px;">${H.grid(H.textarea('tf-remarks', isPO ? 'Note on the requisition (optional — printed)' : 'Terms / note (optional — printed)', e.remarks || '', { rows: 2 })
          + (doc ? H.textarea('tf-note', 'What did you change? (for the approver)', '', { rows: 2 }) : ''))}</div>
        <div style="display:flex;justify-content:flex-start;margin-top:10px;"><button type="button" class="btn-secondary btn-sm" id="tf-preview">👁 Preview PDF</button></div>`,
      confirmText: doc ? 'Save & Send for Approval' : 'Submit for Approval',
      onOpen: () => {
        const body = document.getElementById('tf-rows');
        const recalc = () => {
          const items = readRows(isPO);
          if (isPO) { document.getElementById('tf-total').textContent = qty(items.reduce((a, x) => a + (Number(x.qty) || 0), 0)); return; }
          [...body.querySelectorAll('tr')].forEach((tr) => {
            const q = Number(tr.querySelector('[data-k=qty]').value) || 0;
            const r = Number(tr.querySelector('[data-k=rate]').value) || 0;
            tr.querySelector('[data-amt]').textContent = q && r ? money(Math.round(q * r * 100) / 100) : '—';
          });
          const subT = items.reduce((a, x) => a + Math.round((Number(x.qty) || 0) * (Number(x.rate) || 0) * 100) / 100, 0);
          const fr = Number(H.val('tf-freight')) || 0;
          const tax = subT + fr;
          const intra = H.val('tf-gst') === 'intra';
          const r2 = (n) => Math.round(n * 100) / 100;
          const g = intra ? [['SGST 9%', r2(tax * 0.09)], ['CGST 9%', r2(tax * 0.09)]] : [['IGST 18%', r2(tax * 0.18)]];
          const exact = r2(tax + g.reduce((a, x) => a + x[1], 0));
          const grand = Math.round(exact);            // round off — same rule as the server
          const ro = r2(grand - exact);
          document.getElementById('tf-sums').innerHTML = [['Total', subT], ['Freight', fr], ['Total', tax], ...g, ...(ro ? [['Round Off', ro]] : [])].map(([k, v]) => `<div class="td-sum"><span>${k}</span><span>${k === 'Round Off' && v > 0 ? '+' : ''}${money(v)}</span></div>`).join('')
            + `<div class="td-sum big"><span>Grand Total</span><span>${money(grand)}</span></div>`;
        };
        document.getElementById('tf-add').addEventListener('click', () => { body.insertAdjacentHTML('beforeend', isPO ? poRow() : piRow()); });
        // Section No. → description / size from the IMS Trading catalog, the
        // way IMS Outward fills a line (Sushil ji, 3 Dec 2026).
        // The field holds the real section number (Janhavi ji, 17 Dec 2026:
        // "10406 aana chahiye", not the IMS code TRD…). IMS keeps it inside
        // the description — "Alum. Rod 5668 x 6082T6 x 3658" → 5668 / 6082T6
        // / 3658 — so each dropdown option is "section · alloy · length" and
        // picking one leaves just the section number in the box.
        let SECTIONS = [];
        const parseSec = (m) => {
          const parts = String(m.description || '').split(/\s+[x×]\s+/i).map((t) => t.trim());
          // Last section-like word before the first " x ": 5668, F069, R-5107, 57.15 — not "90mm" / 3".
          const head = (parts[0] || '').replace(/\b([A-Z]{1,2})\s*-\s*(\d)/gi, '$1-$2').replace(/[()]/g, ' ').replace(/^[A-Za-z. ]*?\.(?=\w)/, (x) => x + ' ').split(/\s+/);
          const sec = head.filter((t) => /^[A-Z]{0,2}-?\d[\w.\-]*$/i.test(t) && !/(mm|")$/i.test(t)).pop();
          return { section: sec || m.itemCode, alloy: parts[1] || '', length: (parts[2] || '').split(/\s+/)[0] || '' };
        };
        const optKey = (m) => [m.sec.section, m.sec.alloy, m.sec.length, m.size].filter(Boolean).join(' · ');
        H.api('/api/ims/items?category=Trading').then((list) => {
          SECTIONS = (Array.isArray(list) ? list : []).map((m) => ({ ...m, sec: parseSec(m) }));
          const dl = document.getElementById('td-sections');
          if (dl) dl.innerHTML = SECTIONS.map((m) => `<option value="${esc(optKey(m))}">${esc(m.description)}</option>`).join('');
        }).catch(() => {});
        const findSection = (v) => {
          const k = String(v || '').trim().toLowerCase();
          if (!k) return null;
          const one = (list) => (list.length === 1 ? list[0] : null);
          return SECTIONS.find((m) => optKey(m).toLowerCase() === k)
            || SECTIONS.find((m) => String(m.itemCode).toLowerCase() === k)
            || one(SECTIONS.filter((m) => m.sec.section.toLowerCase() === k)) || null;
        };
        body.addEventListener('change', (ev) => {
          const inp = ev.target.closest('[data-k=section]');
          if (!inp) return;
          const m = findSection(inp.value);
          if (!m) return;
          inp.value = m.sec.section;
          const tr = inp.closest('tr');
          if (isPO) {
            const size = tr.querySelector('[data-k=size]');
            if (size && m.size) size.value = m.size;
            for (const [k, v] of [['alloy', m.sec.alloy], ['cut_length', m.sec.length]]) {
              const el = tr.querySelector(`[data-k=${k}]`);
              if (el && v && (!el.value.trim() || el.dataset.auto === '1')) { el.value = v; el.dataset.auto = '1'; }
            }
          } else {
            const ds = tr.querySelector('[data-k=description]');
            if (ds && (!ds.value.trim() || ds.dataset.auto === '1')) { ds.value = [m.description, m.size].filter(Boolean).join(' '); ds.dataset.auto = '1'; }
          }
          recalc();
        });
        body.addEventListener('input', (ev) => { if (ev.target.matches('[data-k=description],[data-k=alloy],[data-k=cut_length]')) ev.target.dataset.auto = '0'; });
        body.addEventListener('click', (ev) => { if (ev.target.closest('[data-del-row]')) { ev.target.closest('tr').remove(); recalc(); } });
        document.getElementById('td-form').addEventListener('input', recalc);
        document.getElementById('td-form').addEventListener('change', recalc);
        // Picking a known party fills its place and GST.
        document.getElementById('tf-party')?.addEventListener('change', (ev) => {
          const p = D.parties.find((x) => x.party.toLowerCase() === ev.target.value.trim().toLowerCase());
          if (p) { if (!H.val('tf-place')) document.getElementById('tf-place').value = p.place; document.getElementById('tf-gst').value = p.gst_mode; recalc(); }
        });
        // A date in another financial year restarts the number.
        document.getElementById('tf-date').addEventListener('change', () => {
          const f = fyOf(H.val('tf-date'));
          const seqEl = document.getElementById('tf-seq');
          if (!doc) seqEl.value = f === D.fy ? D.next[kind] : '';
          seqEl.closest('div').querySelector('label').firstChild.textContent = `${isPO ? 'Requisition' : 'PI'} No. (…/${f})`;
        });
        document.getElementById('tf-preview').addEventListener('click', async (ev) => {
          const btn = ev.target;
          btn.disabled = true;
          try { await previewPdf(gather(kind, doc)); } catch (err) { H.fail(err); }
          btn.disabled = false;
        });
        recalc();
      },
      onConfirm: async () => {
        const body = gather(kind, doc);
        if (doc) {
          const r = await H.post(`${API}/documents/${encodeURIComponent(doc.id)}/update`, { ...body, note: H.val('tf-note').trim() });
          H.closeModal('td-form');
          H.toast(r.status === 'Pending Final Approval' ? `Saved — sent to ${l2Name()} for final approval` : `Saved — sent to ${l1Name()} for approval`);
          await refresh(); view(doc.id);
        } else {
          const r = await H.post(`${API}/documents`, body);
          H.closeModal('td-form');
          H.toast(`${kind} No. ${r.no} created — ${r.status === 'Pending Final Approval' ? l2Name() : l1Name()} has been emailed`);
          await refresh(); view(r.id);
        }
      },
    });
  }

  function readRows(isPO) {
    const keys = isPO ? ['section', 'size', 'alloy', 'cut_length', 'packing', 'qty', 'remarks'] : ['section', 'description', 'qty', 'unit', 'rate'];
    return [...document.querySelectorAll('#tf-rows tr')].map((tr) => {
      const x = {};
      keys.forEach((k) => { x[k] = (tr.querySelector(`[data-k=${k}]`)?.value || '').trim(); });
      return x;
    }).filter((x) => (isPO ? x.section || x.size || x.qty : x.description || x.qty || x.rate));
  }

  function gather(kind, doc) {
    const isPO = kind === 'PO';
    const b = { kind, doc_date: H.val('tf-date'), seq: H.val('tf-seq'), remarks: H.val('tf-remarks').trim(), items: readRows(isPO) };
    if (doc) b.id = doc.id;
    if (!b.doc_date) throw new Error('Pick the date');
    if (isPO) {
      Object.assign(b, { month_label: H.val('tf-month').trim(), plant: H.val('tf-plant').trim() });
      if (!b.plant) throw new Error('Enter the plant name');
      if (!b.month_label) throw new Error('Enter the month');
      b.items.forEach((x, i) => { if (!(Number(x.qty) > 0)) throw new Error(`Row ${i + 1}: enter Qty (MT)`); });
    } else {
      Object.assign(b, { party: H.val('tf-party').trim(), place: H.val('tf-place').trim(), gst_mode: H.val('tf-gst'), freight: H.val('tf-freight') || 0, delivery_from: H.val('tf-delivery').trim() });
      if (!b.party) throw new Error('Enter the party name');
      b.items.forEach((x, i) => {
        if (!x.description) throw new Error(`Line ${i + 1}: describe the goods`);
        if (!(Number(x.qty) > 0) || !(Number(x.rate) > 0)) throw new Error(`Line ${i + 1}: enter qty and rate`);
      });
    }
    if (!b.items.length) throw new Error(isPO ? 'Add at least one section row' : 'Add at least one item');
    return b;
  }

  async function previewPdf(body) {
    const w = window.open('', '_blank');
    const res = await fetch(`${API}/preview`, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (!res.ok) {
      if (w) w.close();
      let msg = 'Could not make the preview';
      try { msg = (await res.json()).error || msg; } catch { /* not json */ }
      throw new Error(msg);
    }
    const url = URL.createObjectURL(await res.blob());
    if (w) w.location = url; else window.open(url, '_blank');
    setTimeout(() => URL.revokeObjectURL(url), 120000);
  }

  /* ── Signature pad ────────────────────────────────────────────────── */

  // A canvas you draw on with mouse / finger / stylus. Returns helpers.
  function pad(canvas) {
    const ctx = canvas.getContext('2d');
    let drawn = false, down = false, last = null;
    const size = () => {
      const r = canvas.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      canvas.width = Math.max(1, Math.round(r.width * dpr));
      canvas.height = Math.max(1, Math.round(r.height * dpr));
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.lineWidth = 2.6; ctx.strokeStyle = '#0b2a6f';
    };
    size();
    const pt = (e) => { const r = canvas.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
    canvas.addEventListener('pointerdown', (e) => { down = true; last = pt(e); canvas.setPointerCapture(e.pointerId); ctx.beginPath(); ctx.arc(last.x, last.y, 1.2, 0, Math.PI * 2); ctx.fillStyle = '#0b2a6f'; ctx.fill(); drawn = true; });
    canvas.addEventListener('pointermove', (e) => {
      if (!down) return;
      const p = pt(e);
      ctx.beginPath(); ctx.moveTo(last.x, last.y); ctx.lineTo(p.x, p.y); ctx.stroke();
      last = p; drawn = true;
    });
    const up = () => { down = false; };
    canvas.addEventListener('pointerup', up); canvas.addEventListener('pointercancel', up);
    return {
      clear() { ctx.clearRect(0, 0, canvas.width, canvas.height); drawn = false; },
      drawn: () => drawn,
      // Crop to the ink so the PDF signature is not mostly empty space.
      toDataUrl() {
        const { width, height } = canvas;
        const data = ctx.getImageData(0, 0, width, height).data;
        let x0 = width, y0 = height, x1 = -1, y1 = -1;
        for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
          if (data[(y * width + x) * 4 + 3] > 10) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
        }
        if (x1 < 0) return '';
        const m = 6;
        x0 = Math.max(0, x0 - m); y0 = Math.max(0, y0 - m); x1 = Math.min(width - 1, x1 + m); y1 = Math.min(height - 1, y1 + m);
        const out = document.createElement('canvas');
        out.width = x1 - x0 + 1; out.height = y1 - y0 + 1;
        out.getContext('2d').drawImage(canvas, x0, y0, out.width, out.height, 0, 0, out.width, out.height);
        return out.toDataURL('image/png');
      },
    };
  }

  // An uploaded photo / scan of a signature, scaled down to fit the limit.
  function fileToSig(file) {
    return new Promise((res, rej) => {
      if (!/^image\/(png|jpeg)$/.test(file.type)) return rej(new Error('Choose a PNG or JPG image'));
      const img = new Image();
      img.onload = () => {
        const scale = Math.min(1, 700 / img.width, 260 / img.height);
        const c = document.createElement('canvas');
        c.width = Math.round(img.width * scale); c.height = Math.round(img.height * scale);
        const g = c.getContext('2d');
        if (file.type === 'image/jpeg') { g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); }
        g.drawImage(img, 0, 0, c.width, c.height);
        URL.revokeObjectURL(img.src);
        res(file.type === 'image/png' ? c.toDataURL('image/png') : c.toDataURL('image/jpeg', 0.9));
      };
      img.onerror = () => rej(new Error('Could not read that image'));
      img.src = URL.createObjectURL(file);
    });
  }

  function padHtml(p) {
    return `<canvas id="${p}-pad" class="td-pad"></canvas>
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px;align-items:center;">
        <button type="button" class="btn-secondary btn-sm" id="${p}-clear">Clear</button>
        <label class="btn-secondary btn-sm" style="cursor:pointer;">Upload image…<input type="file" id="${p}-file" accept="image/png,image/jpeg" style="display:none;"></label>
        <span style="font-size:11.5px;color:#94a3b8;">Sign inside the box with mouse / finger, or upload a scan on white paper.</span>
      </div>
      <div id="${p}-up" style="margin-top:8px;"></div>`;
  }
  // Wires a padHtml block; get() returns the data URL to save ('' if nothing).
  function bindPad(p) {
    const P = pad(document.getElementById(`${p}-pad`));
    let uploaded = '';
    document.getElementById(`${p}-clear`).addEventListener('click', () => { P.clear(); uploaded = ''; document.getElementById(`${p}-up`).innerHTML = ''; });
    document.getElementById(`${p}-file`).addEventListener('change', async (e) => {
      const f = e.target.files[0];
      if (!f) return;
      try {
        uploaded = await fileToSig(f);
        P.clear();
        document.getElementById(`${p}-up`).innerHTML = `<div style="font-size:11.5px;color:#64748b;">Uploaded:</div><img src="${uploaded}" style="max-height:70px;border:1px solid #e2e8f0;border-radius:6px;padding:4px;background:#fff;">`;
      } catch (err) { H.fail(err); }
    });
    return { get: () => uploaded || (P.drawn() ? P.toDataUrl() : '') };
  }

  function signTab() {
    return `<div class="td-card" style="max-width:640px;">
        <h3>Your signature</h3>
        <div style="font-size:12.5px;color:#475569;margin-bottom:10px;">This is put on every PO / PI you approve (with your name, date and time). Changing it later does not change documents you already signed.</div>
        <div id="sg-current" style="margin-bottom:12px;font-size:12px;color:#94a3b8;">Loading…</div>
        ${padHtml('sg')}
        <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:12px;">
          <button class="btn-secondary btn-sm" id="sg-remove" style="color:#dc2626;">Remove saved signature</button>
          <button class="btn-primary btn-sm" id="sg-save">Save Signature</button>
        </div>
      </div>`;
  }
  async function showCurrentSig(boxId, userId) {
    const box = document.getElementById(boxId);
    if (!box) return;
    try {
      const r = await H.api(`${API}/signature${userId ? '?user_id=' + encodeURIComponent(userId) : ''}`);
      box.innerHTML = r.image
        ? `<div style="font-size:11.5px;color:#64748b;margin-bottom:4px;">Saved now:</div><img src="${r.image}" style="max-height:80px;border:1px solid #e2e8f0;border-radius:8px;padding:6px;background:#fff;">`
        : '<span style="color:#b45309;">No signature saved yet.</span>';
    } catch (e) { box.textContent = e.message; }
  }

  // Admin: set an approver's signature for them.
  function sigFor(u) {
    H.openModal({
      id: 'td-sig', width: 600, title: `Signature — ${u.name}`, subtitle: 'Draw it here or upload a scan they gave you',
      bodyHTML: `<div id="sa-current" style="margin-bottom:12px;font-size:12px;color:#94a3b8;">Loading…</div>${padHtml('sa')}`,
      confirmText: 'Save Signature',
      onOpen: () => { window._tdSa = bindPad('sa'); showCurrentSig('sa-current', u.id); },
      onConfirm: async () => {
        const image = window._tdSa.get();
        if (!image) throw new Error('Draw or upload the signature first');
        await H.post(`${API}/signature`, { user_id: u.id, image });
        H.closeModal('td-sig'); H.toast(`Signature saved for ${u.name}`); await refresh();
      },
    });
  }

  /* ── Document drawer ──────────────────────────────────────────────── */

  const ACTION_COLOUR = { Created: '#0150AA', 'Sent for final approval': '#0150AA', Edited: '#0150AA', Resubmitted: '#0150AA', Approved: '#16a34a', 'Final Approved': '#16a34a', Rejected: '#dc2626', 'Rejected (final)': '#dc2626' };

  function steps(d) {
    const st = (cls, title, line) => `<div class="td-step ${cls}"><b>${esc(title)}</b>${line}</div>`;
    const rej = d.status === 'Rejected';
    const skip1 = !d.l1_by_name && d.l1_remarks === L1_SKIP;
    const rejAt1 = rej && !d.l1_by_name && !skip1;
    return `<div class="td-steps">
      ${st('done', 'Created', `${esc(d.created_by_name)} · ${H.fmtDate(d.created_at)}`)}
      <div class="td-arrow">→</div>
      ${skip1 ? '' : (d.l1_by_name ? st('done', `✔ Approved — ${d.l1_by_name}`, `${H.fmtDate(d.l1_at)} ${H.fmtTime(d.l1_at)}`)
        : st(rejAt1 ? 'bad' : d.status === 'Pending Approval' ? 'now' : '', rejAt1 ? `✖ Rejected — ${d.rejected_by}` : `Approval — ${l1Name()}`, rejAt1 ? esc(d.reject_reason) : 'Waiting')) + '<div class="td-arrow">→</div>'}
      ${d.l2_by_name ? st('done', `✔ Final — ${d.l2_by_name}`, `${H.fmtDate(d.l2_at)} ${H.fmtTime(d.l2_at)}`)
        : st(rej && !rejAt1 ? 'bad' : d.status === 'Pending Final Approval' ? 'now' : '', rej && !rejAt1 ? `✖ Rejected — ${d.rejected_by}` : `Final Approval — ${l2Name()}`, rej && !rejAt1 ? esc(d.reject_reason) : d.status === 'Pending Final Approval' ? 'Waiting' : '—')}
    </div>`;
  }

  async function view(id) {
    let r;
    try { r = await H.api(`${API}/documents/${encodeURIComponent(id)}`); } catch (e) { return H.fail(e); }
    const d = r.doc;
    const c = d.can;
    const deciding = c.approve1 || c.approve2;
    const decideHtml = deciding ? `<div class="td-card" style="border-color:#fde68a;background:#fffbeb;margin-bottom:14px;">
        <h3>${c.approve2 ? 'Your final approval' : 'Your approval'}</h3>
        ${D.me.hasSignature ? `<div style="font-size:12.5px;color:#475569;margin-bottom:8px;">Approving puts your saved signature on the PDF.</div>`
          : `<div style="font-size:12.5px;color:#92400e;margin-bottom:8px;">You have no signature saved — sign below (it is saved for next time), or approve with your typed name.</div>${padHtml('dv')}`}
        <div style="margin-top:10px;">${H.grid(H.textarea('dv-remarks', 'Remarks', '', { rows: 2, placeholder: 'Optional for approval; required to reject' }))}</div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:10px;">
          <button class="btn-primary btn-sm" id="dv-approve">✔ ${c.approve2 ? 'Final Approve & Sign' : 'Approve & Sign'}</button>
          <button class="btn-secondary btn-sm" id="dv-reject" style="color:#dc2626;">Reject</button>
        </div></div>` : '';
    H.openModal({
      id: 'td-view', variant: 'drawer', width: 900, hideConfirm: true, cancelText: 'Close',
      title: `${d.kind === 'PO' ? 'PO / Requisition' : 'PI'} No. ${d.no}`,
      subtitle: `${d.kind === 'PO' ? `${d.plant} · ${d.month_label} · ${qty(d.total_qty)} MT` : `${d.party} · ${money(d.totals.grand)}`} · ${d.id}`,
      bodyHTML: `
        <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:12px;align-items:center;">${pill(d.status)}
          <a class="btn-secondary btn-sm" href="${pdfHref(d.id)}" target="_blank" rel="noopener" style="text-decoration:none;">Open PDF</a>
          <a class="btn-secondary btn-sm" href="${pdfHref(d.id, true)}" style="text-decoration:none;">⬇ Download</a>
          ${c.edit ? `<button class="btn-secondary btn-sm" id="dv-edit">${d.status === 'Rejected' ? 'Correct & Resubmit' : 'Edit'}</button>` : ''}
          ${c.resend ? '<button class="btn-secondary btn-sm" id="dv-resend">Resend mail</button>' : ''}
        </div>
        ${steps(d)}
        ${decideHtml}
        ${d.verify ? `<div style="background:#f0fdf4;border:1px solid #bbf7d0;color:#166534;border-radius:10px;padding:10px 14px;font-size:12.5px;margin-bottom:12px;">
          Digitally approved · verification code <b>${esc(d.verify.code)}</b> · <a href="${esc(d.verify.url)}" target="_blank" rel="noopener" style="color:#166534;font-weight:700;">verify page</a></div>` : ''}
        <iframe src="${pdfHref(d.id)}#view=FitH" title="PDF" style="width:100%;height:620px;border:1px solid #e2e8f0;border-radius:10px;background:#f8fafc;"></iframe>
        ${[d.l1_remarks && d.l1_by_name && `<b>${esc(d.l1_by_name)}:</b> ${esc(d.l1_remarks)}`, d.l2_remarks && `<b>${esc(d.l2_by_name)}:</b> ${esc(d.l2_remarks)}`].filter(Boolean).map((x) => `<div style="font-size:12.5px;color:#475569;margin-top:8px;">${x}</div>`).join('')}
        ${sub('History')}
        <div>${r.log.map((n) => `<div style="border-left:3px solid ${ACTION_COLOUR[n.action] || '#cbd5e1'};padding:4px 0 4px 10px;margin:6px 0;">
          <div style="font-size:12.5px;color:#1e293b;"><b>${esc(n.action)}</b> · ${esc(n.by)}</div>
          ${n.note ? `<div style="font-size:12.5px;color:#475569;white-space:pre-wrap;">${esc(n.note)}</div>` : ''}
          <div style="font-size:11px;color:#94a3b8;">${H.fmtDate(n.at)} ${H.fmtTime(n.at)}</div></div>`).join('')}</div>
        ${c.del ? '<div style="margin-top:18px;"><button class="btn-secondary btn-sm" id="dv-del" style="color:#dc2626;">Delete</button></div>' : ''}`,
      onOpen: () => bindView(d),
    });
  }

  function bindView(d) {
    const $ = (id) => document.getElementById(id);
    const after = async (msg) => { H.closeModal('td-view'); H.toast(msg); await refresh(); };
    const busy = async (btn, fn) => { btn.disabled = true; try { await fn(); } catch (e) { btn.disabled = false; H.fail(e); } };
    const padApi = $('dv-pad') ? bindPad('dv') : null;
    const url = `${API}/documents/${encodeURIComponent(d.id)}`;

    $('dv-approve')?.addEventListener('click', (e) => busy(e.target, async () => {
      const img = padApi ? padApi.get() : '';
      const final = d.can.approve2;
      if (!(await Utils.showConfirm(`${final ? 'Give final approval to' : 'Approve'} ${d.kind} No. ${d.no}? Your ${img || D.me.hasSignature ? 'signature' : 'typed name'} goes on the document.`, { title: final ? 'Final approval' : 'Approve', confirmText: 'Approve & Sign' }))) { e.target.disabled = false; return; }
      if (img) { await H.post(`${API}/signature`, { image: img }); D.me.hasSignature = true; }
      const res = await H.post(`${url}/decision`, { decision: 'approve', remarks: H.val('dv-remarks').trim() });
      await after(res.status === 'Approved' ? `${d.kind} No. ${d.no} approved — signed PDF mailed to ${d.created_by_name}` : `Approved — sent to ${l2Name()} for final approval`);
    }));
    $('dv-reject')?.addEventListener('click', (e) => busy(e.target, async () => {
      const remarks = H.val('dv-remarks').trim();
      if (!remarks) throw new Error('Write the reason for rejecting in Remarks');
      if (!(await Utils.showConfirm(`Reject ${d.kind} No. ${d.no}? ${d.created_by_name} will be asked to correct it.`, { title: 'Reject', confirmText: 'Reject', danger: true }))) { e.target.disabled = false; return; }
      await H.post(`${url}/decision`, { decision: 'reject', remarks });
      await after(`${d.kind} No. ${d.no} rejected — ${d.created_by_name} has been emailed`);
    }));
    $('dv-edit')?.addEventListener('click', () => { H.closeModal('td-view'); openForm(d.kind, d); });
    $('dv-resend')?.addEventListener('click', (e) => busy(e.target, async () => {
      await H.post(`${url}/resend`, {});
      e.target.disabled = false;
      H.toast('Mail sent again');
    }));
    $('dv-del')?.addEventListener('click', async () => {
      if (!(await Utils.showConfirm(`Delete ${d.kind} No. ${d.no} and its history? This cannot be undone.`, { title: 'Delete', confirmText: 'Delete', danger: true }))) return;
      try { await H.del(url); await after('Deleted'); } catch (err) { H.fail(err); }
    });
  }

  /* ── Settings ─────────────────────────────────────────────────────── */

  function userPicker(id, label, selected, hint) {
    return `<div class="td-card">
      <h3>${esc(label)}</h3>
      <div style="font-size:12px;color:#64748b;margin-bottom:8px;">${esc(hint)}</div>
      <input id="${id}-q" placeholder="Filter people…" style="${H.CONTROL}margin-bottom:6px;"/>
      <div id="${id}" style="max-height:240px;overflow:auto;border:1.5px solid #e2e8f0;border-radius:8px;padding:6px 10px;">
        ${D.users.map((u) => `<label data-row="${esc((u.name + ' ' + u.department).toLowerCase())}" style="display:flex;gap:8px;align-items:center;font-size:12.5px;padding:3px 0;cursor:pointer;">
          <input type="checkbox" value="${esc(u.id)}"${selected.includes(u.id) ? ' checked' : ''}/> ${esc(u.name)}
          <span style="color:#94a3b8;font-size:11px;">${esc(u.department)}</span></label>`).join('')}
      </div></div>`;
  }

  function settingsTab() {
    const s = D.settings;
    return `
      ${!s.l1Set || !s.l2Set ? `<div style="background:#fffbeb;border:1px solid #fde68a;color:#92400e;border-radius:10px;padding:10px 14px;font-size:12.5px;margin-bottom:12px;">
        Not saved yet — showing the defaults (Suresh … Shah, then Brinda). Check the ticks and press Save.</div>` : ''}
      ${s.noPage.length ? `<div style="background:#eff6ff;border:1px solid #bfdbfe;color:#1e3a8a;border-radius:10px;padding:10px 14px;font-size:12.5px;margin-bottom:12px;">
        <b>${esc(s.noPage.join(', '))}</b> cannot see this page in the menu. They can still approve from the mail and open it from the mail's link; tick “PO & PI Approval” in Users → Access to show it in their menu.</div>` : ''}
      <div class="td-two" style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:12px;">
        ${userPicker('st-l1', 'Step 1 — Approver', s.l1, 'Gets every new PO / PI by mail with Approve / Reject (Suresh).')}
        ${userPicker('st-l2', 'Step 2 — Final approval', s.l2, 'Gets it after step 1 is approved (Brinda Ma\'am).')}
        <div class="td-card">
          <h3>Copy the final PDF to</h3>
          <textarea id="st-cc" rows="4" placeholder="someone@laltd.in" style="${H.CONTROL}resize:vertical;">${esc(s.cc.join('\n'))}</textarea>
          <div style="font-size:11.5px;color:#94a3b8;margin-top:4px;">Optional, one per line. The creator and the step-1 approver always get it.</div>
        </div>
      </div>
      <div style="display:flex;justify-content:flex-end;margin-top:12px;"><button class="btn-primary btn-sm" id="st-save">Save Settings</button></div>
      ${sub('Approver signatures')}
      ${H.table(['Approver', 'Signature', ''], s.signatures.map((x) => [esc(x.name), x.has ? H.pill('Saved', 'success') : H.pill('Not saved — typed name used', 'warning'),
        `<button class="btn-secondary btn-sm" data-sig-for="${esc(x.id)}">${x.has ? 'Change' : 'Add'} signature</button>`]), { empty: 'Pick the approvers above and save first' })}`;
  }

  /* ── Events ───────────────────────────────────────────────────────── */

  function bind() {
    const $ = (id) => document.getElementById(id);
    document.querySelectorAll('[data-td-tab]').forEach((b) => b.addEventListener('click', () => { _tab = b.getAttribute('data-td-tab'); render(); }));
    document.querySelectorAll('[data-go-tab]').forEach((b) => b.addEventListener('click', () => { _tab = b.getAttribute('data-go-tab'); render(); }));
    $('td-new-po')?.addEventListener('click', () => openForm('PO'));
    $('td-new-pi')?.addEventListener('click', () => openForm('PI'));
    let t;
    $('td-q')?.addEventListener('input', (e) => {
      clearTimeout(t);
      t = setTimeout(() => {
        _f.q = e.target.value; render();
        const again = $('td-q'); if (again) { again.focus(); again.setSelectionRange(again.value.length, again.value.length); }
      }, 250);
    });
    $('td-status')?.addEventListener('change', (e) => { _f.status = e.target.value; render(); });
    $('td-export')?.addEventListener('click', exportCsv);
    document.querySelectorAll('[data-view]').forEach((b) => b.addEventListener('click', () => view(b.getAttribute('data-view'))));

    if (_tab === 'sign') {
      const P = bindPad('sg');
      showCurrentSig('sg-current');
      $('sg-save').addEventListener('click', async (e) => {
        const image = P.get();
        if (!image) return H.fail(new Error('Draw or upload your signature first'));
        e.target.disabled = true;
        try { await H.post(`${API}/signature`, { image }); D.me.hasSignature = true; H.toast('Signature saved'); render(); }
        catch (err) { e.target.disabled = false; H.fail(err); }
      });
      $('sg-remove').addEventListener('click', async () => {
        if (!(await Utils.showConfirm('Remove your saved signature? Your next approvals will show your typed name.', { title: 'Remove signature', confirmText: 'Remove', danger: true }))) return;
        try { await H.post(`${API}/signature`, { image: '' }); D.me.hasSignature = false; H.toast('Signature removed'); render(); } catch (err) { H.fail(err); }
      });
    }

    ['st-l1', 'st-l2'].forEach((id) => $(`${id}-q`)?.addEventListener('input', (e) => {
      const n = e.target.value.trim().toLowerCase();
      document.querySelectorAll(`#${id} [data-row]`).forEach((row) => { row.style.display = !n || row.getAttribute('data-row').includes(n) ? 'flex' : 'none'; });
    }));
    const picked = (id) => [...document.querySelectorAll(`#${id} input:checked`)].map((i) => i.value);
    $('st-save')?.addEventListener('click', async (e) => {
      const btn = e.target;
      try {
        const body = { l1: picked('st-l1'), l2: picked('st-l2'), cc: H.val('st-cc').split(/[\n,;]+/).map((x) => x.trim()).filter(Boolean) };
        if (!body.l1.length) throw new Error('Tick the step-1 approver');
        if (!body.l2.length) throw new Error('Tick the final approver');
        btn.disabled = true;
        await H.post(`${API}/settings`, body);
        H.toast('Settings saved');
        await refresh();
      } catch (err) { btn.disabled = false; H.fail(err); }
    });
    document.querySelectorAll('[data-sig-for]').forEach((b) => b.addEventListener('click', () => {
      const id = b.getAttribute('data-sig-for');
      sigFor(D.settings.signatures.find((x) => x.id === id));
    }));
  }

  return {
    async render() {
      const el = document.getElementById('main-content');
      if (el) el.innerHTML = H.spinner('Opening PO & PI Approval…');
      try { await load(); render(); }
      catch (e) { if (el) el.innerHTML = H.empty('Could not load PO & PI Approval', e.message); }
    },
  };
})();
