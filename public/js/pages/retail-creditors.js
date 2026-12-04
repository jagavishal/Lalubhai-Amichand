/* =====================================================================
   Retail Creditor List (route 'retail-creditors', Retail section)
   ---------------------------------------------------------------------
   The shops' "Creditor List" sheet (Sachin, 25 Nov 2026). Choose the shop,
   upload the bills (Party Name · Bill Date · Bill No · Amount), and the page
   works out party-wise totals, the grand total, days since each bill and
   Overdue past 60 days. Tick a party's bills → Settle with the cheque number
   and signing date; settled bills stay in the register.
   Server side: backend/retail-creditors.js.
   ===================================================================== */
window.Pages = window.Pages || {};

window.Pages['retail-creditors'] = (() => {
  const H = window.HR;
  const esc = H.esc;

  let M = null;          // /meta
  let B = null;          // /bills for _branch
  let _branch = '';
  let _status = 'open';  // open | overdue | settled | all
  let _month = '';       // '' = all months, else 'YYYY-MM' (bill month)
  let _q = '';
  let _ticked = new Set();
  let _view = 'list';    // list | report (Settlement Report tab)
  let _rmonth = '';      // Settlement Report: cheque month, '' = all
  let R = null;          // /report-settings for _branch: { to, reports } — the approval mails

  const KEY = 'rc-branch';
  const remember = (b) => { try { localStorage.setItem(KEY, b); } catch { /* private window */ } };
  const recalled = () => { try { return localStorage.getItem(KEY) || ''; } catch { return ''; } };
  const amt = (v) => (v == null ? '' : (v < 0 ? '-' : '') + '₹ ' + Math.abs(v).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
  const dmy = (iso) => (iso ? iso.split('-').reverse().join('-') : '');
  const monName = (ym) => { const [y, m] = ym.split('-').map(Number); return new Date(y, m - 1, 1).toLocaleDateString('en-IN', { month: 'short', year: 'numeric' }); };

  async function loadMeta() {
    M = await H.api('/api/retail-creditors/meta');
    const r = recalled();
    _branch = M.branches.includes(_branch) ? _branch : M.branches.includes(r) ? r : (M.branches[0] || '');
  }
  async function loadBills() {
    B = _branch ? await H.api(`/api/retail-creditors/bills?branch=${encodeURIComponent(_branch)}`) : { bills: [] };
    R = _branch ? await H.api(`/api/retail-creditors/report-settings?branch=${encodeURIComponent(_branch)}`).catch(() => null) : null;
    _ticked = new Set([..._ticked].filter((id) => B.bills.some((b) => b.id === id && b.status === 'Open')));
  }

  function shown() {
    const n = _q.trim().toLowerCase();
    return B.bills.filter((b) => (!_month || b.bill_date.slice(0, 7) === _month)
      && (_status === 'all' || (_status === 'open' && b.status === 'Open') || (_status === 'settled' && b.status === 'Settled')
        || (_status === 'overdue' && b.status === 'Open' && b.overdue_days > 0))
      && (!n || b.party.toLowerCase().includes(n) || String(b.bill_no).toLowerCase().includes(n)));
  }

  function render() {
    const el = document.getElementById('main-content');
    if (!el) return;
    const list = shown();
    const open = B.bills.filter((b) => b.status === 'Open');
    const sum = (l) => l.reduce((a, b) => a + b.amount, 0);
    const overdue = open.filter((b) => b.overdue_days > 0);
    const months = [...new Set(B.bills.map((b) => b.bill_date.slice(0, 7)))].sort().reverse();
    // Party-wise, in name order.
    const parties = new Map();
    for (const b of list) { if (!parties.has(b.party)) parties.set(b.party, []); parties.get(b.party).push(b); }
    const groups = [...parties.entries()].sort((a, b) => a[0].localeCompare(b[0]));
    const tickSum = sum(B.bills.filter((b) => _ticked.has(b.id)));

    el.innerHTML = `<div class="animate-fade-in">
      <style>
        .rc-shops { display:flex; gap:8px; flex-wrap:wrap; }
        .rc-shop { border:2px solid #e2e8f0; background:#fff; border-radius:12px; padding:9px 18px; font-size:14px; font-weight:700; color:#334155; cursor:pointer; }
        .rc-shop.on { border-color:var(--color-primary); background:var(--color-primary); color:#fff; }
        .rc-cards { display:grid; grid-template-columns:repeat(auto-fit,minmax(190px,1fr)); gap:10px; margin:12px 0; }
        .rc-card { background:#fff; border:1px solid #e2e8f0; border-radius:12px; padding:12px 14px; }
        .rc-card .l { font-size:11px; font-weight:700; letter-spacing:.06em; text-transform:uppercase; color:#64748b; }
        .rc-card .v { font-size:19px; font-weight:800; margin-top:2px; color:#0f172a; }
        .rc-tbl { width:100%; border-collapse:collapse; font-size:12.5px; }
        .rc-tbl th { position:sticky; top:0; background:#f8fafc; color:#475569; font-size:10.5px; text-transform:uppercase; letter-spacing:.05em; padding:8px; text-align:left; border-bottom:1px solid #e2e8f0; white-space:nowrap; z-index:1; }
        .rc-tbl td { padding:7px 8px; border-bottom:1px solid #f1f5f9; white-space:nowrap; }
        .rc-tbl td.n, .rc-tbl th.n { text-align:right; font-variant-numeric:tabular-nums; }
        .rc-tbl tr.party td { background:#f8fafc; font-weight:800; color:#0f172a; border-top:1px solid #e2e8f0; }
        .rc-tbl tr.sub td { font-weight:700; color:#334155; }
        .rc-tbl tr.grand td { background:#0f172a; color:#fff; font-weight:800; }
        .rc-od { color:#dc2626; font-weight:800; }
        .rc-tag { display:inline-block; padding:2px 8px; border-radius:99px; font-size:11px; font-weight:700; }
        .rc-bar { position:sticky; bottom:10px; background:#0f172a; color:#fff; border-radius:12px; padding:10px 14px; display:flex; gap:12px; align-items:center; margin-top:10px; }
      </style>
      ${H.header('Creditor List', 'Shop bills by party — days, overdue past ' + M.dueDays + ' days, and cheque settlement',
        '<div style="display:flex;gap:8px;flex-wrap:wrap;">' + (M.admin ? '<button id="rc-mailto" class="btn-secondary btn-sm">Report emails</button>' : '') + '<button id="rc-mail" class="btn-secondary btn-sm" style="border-color:#86efac;color:#15803d;">✉ Email for Approval</button><button id="rc-add" class="btn-secondary btn-sm">+ Add Bill</button><button id="rc-up" class="btn-primary btn-sm">+ Upload Bills (Excel)</button></div>')}
      <div class="rc-shops">${M.branches.map((b) => `<button class="rc-shop${_view === 'list' && b === _branch ? ' on' : ''}" data-shop="${esc(b)}">${esc(b)}</button>`).join('')}
        <button class="rc-shop${_view === 'report' ? ' on' : ''}" id="rc-tab-report" style="${_view === 'report' ? '' : 'border-color:#bbf7d0;color:#15803d;'}">Settlement Report</button></div>
      ${_view === 'report' ? reportHTML() : `
      <div class="rc-cards">
        <div class="rc-card"><div class="l">Outstanding</div><div class="v">${amt(sum(open))}</div><div style="font-size:11.5px;color:#64748b;">${open.length} bills · ${new Set(open.map((b) => b.party)).size} parties</div></div>
        <div class="rc-card" style="border-color:#fecaca;"><div class="l" style="color:#dc2626;">Overdue (&gt; ${M.dueDays} days)</div><div class="v" style="color:#dc2626;">${amt(sum(overdue))}</div><div style="font-size:11.5px;color:#64748b;">${overdue.length} bills</div></div>
        <div class="rc-card"><div class="l" style="color:#15803d;">Settled</div><div class="v" style="color:#15803d;">${amt(sum(B.bills.filter((b) => b.status === 'Settled')))}</div><div style="font-size:11.5px;color:#64748b;">${B.bills.filter((b) => b.status === 'Settled').length} bills</div></div>
      </div>
      ${approvalStrip()}
      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:10px;">
        <select id="rc-status" style="${H.CONTROL}max-width:170px;">${[['open', 'Open'], ['overdue', 'Overdue'], ['settled', 'Settled'], ['all', 'All']].map(([k, l]) => `<option value="${k}"${k === _status ? ' selected' : ''}>${l}</option>`).join('')}</select>
        <select id="rc-month" style="${H.CONTROL}max-width:170px;"><option value="">All months</option>${months.map((m) => `<option value="${m}"${m === _month ? ' selected' : ''}>${monName(m)}</option>`).join('')}</select>
        <input id="rc-q" value="${esc(_q)}" placeholder="Search party / bill no…" style="${H.CONTROL}max-width:260px;" />
        <button class="btn-secondary btn-sm" id="rc-xlsx" style="margin-left:auto;">Download Excel</button>
      </div>
      <div style="background:#fff;border:1px solid #e2e8f0;border-radius:12px;overflow:auto;max-height:66vh;">
        ${groups.length ? `<table class="rc-tbl"><thead><tr><th></th><th>Party Name</th><th>Bill Date</th><th>Bill No</th><th class="n">Amount</th><th class="n">Total Days</th><th class="n">Overdue</th><th>Status</th><th>Cheque No</th><th>Cheque Signing Date</th>${M.admin ? '<th></th>' : ''}</tr></thead><tbody>
          ${groups.map(([party, bills]) => `
            <tr class="party"><td>${bills.some((b) => b.status === 'Open') ? `<input type="checkbox" data-tickparty="${esc(party)}" title="Tick all open bills of this party" ${bills.filter((b) => b.status === 'Open').every((b) => _ticked.has(b.id)) ? 'checked' : ''}/>` : ''}</td><td colspan="${M.admin ? 10 : 9}">${esc(party)}</td></tr>
            ${bills.map((b) => `<tr>
              <td>${b.status === 'Open' ? `<input type="checkbox" data-tick="${b.id}" ${_ticked.has(b.id) ? 'checked' : ''}/>` : ''}</td>
              <td style="color:#94a3b8;"></td>
              <td>${dmy(b.bill_date)}</td><td>${esc(b.bill_no)}</td>
              <td class="n"${b.amount < 0 ? ' style="color:#dc2626;"' : ''}>${amt(b.amount)}</td>
              <td class="n">${b.total_days}</td>
              <td class="n">${b.overdue_days ? `<span class="${b.status === 'Open' ? 'rc-od' : ''}">${b.overdue_days}</span>` : '-'}</td>
              <td>${b.status === 'Settled' ? '<span class="rc-tag" style="background:#dcfce7;color:#15803d;">Settled</span>'
                : b.overdue_days ? '<span class="rc-tag" style="background:#fee2e2;color:#dc2626;">Overdue</span>' : '<span class="rc-tag" style="background:#eff6ff;color:#1d4ed8;">Due</span>'}</td>
              <td>${esc(b.cheque_no)}</td><td>${b.cheque_date ? dmy(b.cheque_date) : b.sign_date ? `<span style="color:#64748b;">${dmy(b.sign_date)}</span>` : ''}</td>
              ${M.admin ? `<td>${b.status === 'Settled' ? `<button class="btn-secondary btn-sm" data-unsettle="${b.id}" style="padding:2px 8px;font-size:11px;">Undo</button>` : ''}
                <button class="btn-secondary btn-sm" data-edit="${b.id}" style="padding:2px 8px;font-size:11px;">Edit</button></td>` : ''}
            </tr>`).join('')}
            <tr class="sub"><td></td><td style="color:#64748b;">${esc(party)} — total</td><td colspan="2"></td><td class="n">${amt(sum(bills))}</td><td colspan="${M.admin ? 6 : 5}"></td></tr>`).join('')}
          <tr class="grand"><td></td><td>Grand Total</td><td colspan="2">${list.length} bills</td><td class="n">${amt(sum(list))}</td><td colspan="${M.admin ? 6 : 5}"></td></tr>
        </tbody></table>` : `<div style="padding:28px;text-align:center;color:#94a3b8;font-size:13px;">${B.bills.length ? 'No bills for this filter.' : `No bills for ${esc(_branch)} yet — upload the Excel (Party Name, Bill Date, Bill No, Amount).`}</div>`}
      </div>
      ${_ticked.size ? `<div class="rc-bar"><b>${_ticked.size} bill${_ticked.size > 1 ? 's' : ''} ticked</b><span>${amt(tickSum)}</span>
        <button class="btn-primary btn-sm" id="rc-settle" style="margin-left:auto;background:#16a34a;">Settle — cheque no. &amp; date</button>
        <button class="btn-secondary btn-sm" id="rc-clear">Clear</button></div>` : ''}`}
    </div>`;
    bind();
  }

  /* ── Approval mail (Saloni ma'am, 30 Nov 2026): the shop's open bills,
     party-wise with days and overdue, mailed to the set addresses with
     Approve / Reject buttons; the latest send and its decision show here. */
  function approvalStrip() {
    const last = R && R.reports && R.reports[0];
    if (!last) return '';
    const tone = last.status === 'Approved' ? ['#f0fdf4', '#bbf7d0', '#15803d'] : last.status === 'Rejected' ? ['#fef2f2', '#fecaca', '#dc2626'] : ['#fffbeb', '#fde68a', '#92400e'];
    const when = (v) => (v ? new Date(v).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : '');
    return `<div style="background:${tone[0]};border:1px solid ${tone[1]};border-radius:12px;padding:10px 14px;margin-bottom:10px;display:flex;gap:10px;flex-wrap:wrap;align-items:center;font-size:12.5px;color:#334155;">
      <b style="color:${tone[2]};">Approval: ${esc(last.status)}</b>
      <span>Sent ${esc(when(last.sent_at))} by ${esc(last.sent_by)} to ${esc(last.recipients)} · ${last.bill_count} bills · ${amt(last.total)} (overdue ${amt(last.overdue_total)})</span>
      ${last.status !== 'Pending' ? `<span>— ${esc(last.acted_by)}${last.acted_at ? ', ' + esc(when(last.acted_at)) : ''}${last.remarks ? ': “' + esc(last.remarks) + '”' : ''}</span>` : ''}
      ${last.status === 'Pending' && M.admin ? `<span style="margin-left:auto;display:flex;gap:6px;"><button class="btn-primary btn-sm" data-rcdecide="approve" data-id="${last.id}" style="background:#16a34a;">Approve</button><button class="btn-secondary btn-sm" data-rcdecide="reject" data-id="${last.id}">Reject</button></span>` : ''}
    </div>`;
  }

  function mailForm() {
    const open = B.bills.filter((b) => b.status === 'Open');
    if (!open.length) return H.toast(`${_branch} has no open bills to send`, 'warning');
    const to = [...new Set([...((R && R.to) || []), 'salonianchan@laltd.in'].map((e) => String(e).toLowerCase()))];
    H.openModal({
      id: 'rc-mailf', width: 480, title: 'Email for Approval — ' + _branch,
      subtitle: `${open.length} open bills · ${amt(open.reduce((a, b) => a + b.amount, 0))}`,
      bodyHTML: `<div style="font-size:13px;color:#334155;line-height:1.6;">The open bills go party-wise (with days and overdue) to
          <b>${to.length ? to.map(esc).join(', ') : '— nobody set yet —'}</b>, with Approve / Reject buttons in the mail and the bill list attached as Excel.</div>
        <div style="margin-top:12px;"><label style="${H.LABEL}">Remark (optional — goes in the mail)</label>
          <textarea id="rcm-remark" rows="3" placeholder="e.g. Pay the overdue parties first" style="${H.CONTROL}height:auto;"></textarea></div>`,
      confirmText: 'Send',
      onConfirm: async () => {
        if (!to.length) throw new Error('No report email address is set');
        const r = await H.post('/api/retail-creditors/report', { branch: _branch, remark: H.val('rcm-remark').trim() });
        H.closeModal('rc-mailf');
        H.toast('Sent to ' + r.to.filter((e) => !r.failed.includes(e)).join(', ') + (r.failed.length ? ' · failed: ' + r.failed.join(', ') : ''), r.failed.length ? 'warning' : 'success');
        await loadBills(); render();
      },
    });
  }

  function mailToForm() {
    H.openModal({
      id: 'rc-mailto-f', width: 480, title: 'Report emails', subtitle: 'Who gets the Creditor List for approval (all shops)',
      bodyHTML: `<label style="${H.LABEL}">Email addresses — one per line</label>
        <textarea id="rcm-to" rows="4" style="${H.CONTROL}height:auto;">${esc(((R && R.to) || []).join('\n'))}</textarea>`,
      onConfirm: async () => {
        const r = await H.post('/api/retail-creditors/report-settings', { to: H.val('rcm-to') });
        H.closeModal('rc-mailto-f');
        H.toast('Saved: ' + (r.to.join(', ') || 'nobody'), 'success');
        await loadBills(); render();
      },
    });
  }

  function decideForm(id, decision) {
    const reject = decision === 'reject';
    H.openModal({
      id: 'rc-dec', width: 440, title: reject ? 'Reject this Creditor List?' : 'Approve this Creditor List?', confirmText: reject ? 'Reject' : 'Approve',
      bodyHTML: `<label style="${H.LABEL}">${reject ? 'Reason (required)' : 'Remarks (optional)'}</label><input id="rcd-rem" style="${H.CONTROL}" />`,
      onConfirm: async () => {
        const remarks = H.val('rcd-rem');
        if (reject && !remarks) throw new Error('Write why it is rejected');
        await H.post(`/api/retail-creditors/reports/${id}/decide`, { decision, remarks });
        H.closeModal('rc-dec');
        await loadBills(); render();
      },
    });
  }

  function uploadForm() {
    let sheet = null;
    H.openModal({
      id: 'rc-upl', width: 640, title: 'Upload Bills', subtitle: 'Excel with Party Name · Bill Date · Bill No · Amount — a bill already uploaded is skipped',
      bodyHTML: `${H.grid(H.select('rcu-shop', 'Shop', _branch, M.branches, { required: true })
        + `<div><label style="${H.LABEL}">Excel file <span style="color:#ef4444">*</span></label><input id="rcu-file" type="file" accept=".xlsx,.xls,.csv" style="${H.CONTROL}padding:6px;" /></div>`
        + H.field('rcu-sign', 'Cheque signing date', new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10), { type: 'date', required: true })
        + `<div style="align-self:end;font-size:11.5px;color:#64748b;padding-bottom:8px;">Total Days and Overdue count up to this date — for every open bill of the shop.</div>`)}
        <div id="rcu-prev" style="margin-top:12px;"></div>`,
      confirmText: 'Upload',
      onOpen: () => {
        let wb = null, XLSX = null;
        const box = document.getElementById('rcu-prev');
        const preview = async (name) => {
          box.querySelector('#rcu-out')?.remove();
          box.insertAdjacentHTML('beforeend', `<div id="rcu-out">${H.spinner('Reading…')}</div>`);
          const out = box.querySelector('#rcu-out');
          try {
            // raw:true — a real date cell comes as its number, text as typed; the
            // server turns back dd-mm dates a US-format Excel stored month-first.
            sheet = XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, raw: true, defval: '' });
            const p = await H.post('/api/retail-creditors/preview', { sheet });
            out.innerHTML = `${p.fixedDates ? `<div style="background:#fffbeb;border:1px solid #fde68a;color:#92400e;border-radius:10px;padding:8px 12px;font-size:12px;margin-bottom:8px;">${p.fixedDates} date${p.fixedDates > 1 ? 's' : ''} that Excel had turned around (dd-mm typed on a US-format Excel) — read back as dd-mm-yyyy.</div>` : ''}${p.settled ? `<div style="background:#f0fdf4;border:1px solid #bbf7d0;color:#166534;border-radius:10px;padding:8px 12px;font-size:12px;margin-bottom:8px;">${p.settled} bill${p.settled > 1 ? 's have' : ' has'} a cheque no. — they come in as Settled.</div>` : ''}<div style="background:#eff6ff;border:1px solid #bfdbfe;color:#1e3a8a;border-radius:10px;padding:10px 14px;font-size:12.5px;">
              <b>${p.count}</b> bills · <b>${p.parties}</b> parties · total <b>${amt(p.total)}</b> · bill dates ${dmy(p.from)} to ${dmy(p.to)}</div>
              ${p.skipped.length ? `<div style="background:#fffbeb;border:1px solid #fde68a;color:#92400e;border-radius:10px;padding:8px 12px;font-size:12px;margin-top:8px;">Left out:<br>${p.skipped.map(esc).join('<br>')}</div>` : ''}
              <table class="rc-tbl" style="margin-top:8px;"><thead><tr><th>Party</th><th>Bill Date</th><th>Bill No</th><th class="n">Amount</th></tr></thead><tbody>
              ${p.sample.map((b) => `<tr><td>${esc(b.party)}</td><td>${dmy(b.date)}</td><td>${esc(b.no)}</td><td class="n">${amt(b.amount)}</td></tr>`).join('')}</tbody></table>
              <div style="font-size:11px;color:#94a3b8;margin-top:4px;">First ${p.sample.length} shown — check the dates read right.</div>`;
          } catch (err) { sheet = null; out.innerHTML = `<div style="background:#fef2f2;border:1px solid #fecaca;color:#991b1b;border-radius:10px;padding:10px 14px;font-size:12.5px;">${esc(err.message)}</div>`; }
        };
        document.getElementById('rcu-file').addEventListener('change', async (e) => {
          const f = e.target.files[0];
          sheet = null;
          if (!f) { box.innerHTML = ''; return; }
          box.innerHTML = H.spinner('Reading…');
          try {
            XLSX = await Utils.loadXlsx();
            if (!XLSX) throw new Error('Could not load the Excel library — check the internet connection');
            wb = XLSX.read(await f.arrayBuffer(), { type: 'array' });
          } catch (err) { box.innerHTML = `<div style="background:#fef2f2;border:1px solid #fecaca;color:#991b1b;border-radius:10px;padding:10px 14px;font-size:12.5px;">${esc(err.message)}</div>`; return; }
          // A month per tab (AUG-26, SEP-26 …): pick the tab, the latest by default.
          const names = wb.SheetNames;
          box.innerHTML = names.length > 1
            ? `<div style="margin-bottom:10px;"><label style="${H.LABEL}">Sheet (month tab)</label><select id="rcu-tab" style="${H.CONTROL}">${names.map((n, i) => `<option${i === names.length - 1 ? ' selected' : ''}>${esc(n)}</option>`).join('')}</select></div>`
            : '';
          box.querySelector('#rcu-tab')?.addEventListener('change', (ev) => preview(ev.target.value));
          await preview(names[names.length - 1]);
        });
      },
      onConfirm: async () => {
        if (!sheet) throw new Error('Choose the Excel file');
        const shop = H.val('rcu-shop');
        if (!H.val('rcu-sign')) throw new Error('Pick the cheque signing date');
        const r = await H.post('/api/retail-creditors/upload', { branch: shop, sheet, sign_date: H.val('rcu-sign'), file_name: document.getElementById('rcu-file').files[0]?.name || '' });
        H.closeModal('rc-upl');
        H.toast(`${r.added} bill${r.added === 1 ? '' : 's'} added${r.duplicates ? ` · ${r.duplicates} already there, skipped` : ''}${r.settled ? ` · ${r.settled} settled by the cheque no. in the sheet` : ''}`);
        _branch = shop; remember(shop);
        await loadBills(); render();
        if (r.added && R && (R.to || []).length && await Utils.showConfirm('Email the updated Creditor List of ' + shop + ' for approval now?', { title: 'Send for approval', confirmText: 'Send now', cancelText: 'Later' })) mailForm();
      },
    });
  }

  function settleForm() {
    const ids = [..._ticked];
    const bills = B.bills.filter((b) => _ticked.has(b.id));
    const parties = [...new Set(bills.map((b) => b.party))];
    const today = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
    H.openModal({
      id: 'rc-set', width: 520, title: 'Settle bills', subtitle: `${ids.length} bill${ids.length > 1 ? 's' : ''} · ${amt(bills.reduce((a, b) => a + b.amount, 0))} · ${parties.join(', ')}`,
      bodyHTML: H.grid(H.field('rcs-no', 'Cheque No.', '', { required: true }) + H.field('rcs-date', 'Cheque signing date', today, { type: 'date', required: true })),
      confirmText: 'Settle',
      onConfirm: async () => {
        await H.post('/api/retail-creditors/settle', { branch: _branch, ids, cheque_no: H.val('rcs-no').trim(), cheque_date: H.val('rcs-date') });
        H.closeModal('rc-set');
        H.toast(`${ids.length} bill${ids.length > 1 ? 's' : ''} settled`);
        _ticked.clear();
        await loadBills(); render();
      },
    });
  }

  function addForm() {
    if (!_branch) { H.toast('Choose the shop first', 'error'); return; }
    const today = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
    const parties = [...new Set((B?.bills || []).map((b) => b.party))].sort((a, b) => a.localeCompare(b));
    H.openModal({
      id: 'rc-add-m', width: 560, title: 'Add bill', subtitle: _branch + ' — a minus amount is a credit note',
      bodyHTML: H.grid(`<div style="grid-column:1/-1;"><label style="${H.LABEL}">Party Name <span style="color:#ef4444">*</span></label>
          <select id="rca-party" style="${H.CONTROL}"><option value="">— Select party —</option>${parties.map((p) => `<option value="${esc(p)}">${esc(p)}</option>`).join('')}<option value="__new">+ New party…</option></select>
          <input id="rca-new" placeholder="New party name" style="${H.CONTROL}display:none;margin-top:6px;" /></div>`
        + H.field('rca-date', 'Bill Date', today, { type: 'date', required: true })
        + H.field('rca-no', 'Bill No', '')
        + H.field('rca-amt', 'Amount', '', { type: 'number', step: '0.01', required: true })
        + H.field('rca-sign', 'Cheque signing date', (B?.bills || []).filter((b) => b.status === 'Open' && b.sign_date).map((b) => b.sign_date).sort().pop() || today, { type: 'date' })),
      confirmText: 'Add',
      onOpen: () => {
        const sel = document.getElementById('rca-party'), nw = document.getElementById('rca-new');
        sel.addEventListener('change', () => { nw.style.display = sel.value === '__new' ? '' : 'none'; if (sel.value === '__new') nw.focus(); });
        sel.focus();
      },
      onConfirm: async () => {
        const sel = document.getElementById('rca-party').value;
        const party = (sel === '__new' ? document.getElementById('rca-new').value : sel).trim();
        if (!party) throw new Error(sel === '__new' ? 'Type the new party name' : 'Choose the party');
        await H.post('/api/retail-creditors/bills', { branch: _branch, party, bill_date: H.val('rca-date'), bill_no: H.val('rca-no'), amount: H.val('rca-amt'), sign_date: H.val('rca-sign') });
        H.closeModal('rc-add-m'); H.toast('Bill added — ' + party); await loadBills(); render();
      },
    });
  }

  function editForm(b) {
    H.openModal({
      id: 'rc-ed', width: 560, title: 'Edit bill', subtitle: _branch,
      bodyHTML: H.grid(H.field('rce-party', 'Party Name', b.party, { required: true, span: 2 }) + H.field('rce-date', 'Bill Date', b.bill_date, { type: 'date', required: true })
        + H.field('rce-no', 'Bill No', b.bill_no) + H.field('rce-amt', 'Amount', b.amount, { type: 'number', step: '0.01' })
        + H.field('rce-sign', 'Cheque signing date', b.sign_date || '', { type: 'date' })),
      confirmText: 'Save',
      onConfirm: async () => {
        await H.patch(`/api/retail-creditors/bills/${b.id}`, { party: H.val('rce-party'), bill_date: H.val('rce-date'), bill_no: H.val('rce-no'), amount: H.val('rce-amt'), sign_date: H.val('rce-sign') });
        H.closeModal('rc-ed'); H.toast('Saved'); await loadBills(); render();
      },
    });
    const foot = document.getElementById('rc-ed-ok')?.parentElement;
    if (foot) {
      const del = document.createElement('button');
      del.className = 'btn-secondary'; del.textContent = 'Delete bill'; del.style.color = '#dc2626'; del.style.marginRight = 'auto';
      del.onclick = async () => {
        if (!(await Utils.showConfirm(`Delete bill ${b.bill_no || ''} of ${b.party}?`, { title: 'Delete bill', confirmText: 'Delete', danger: true }))) return;
        try { await H.del(`/api/retail-creditors/bills/${b.id}`); H.closeModal('rc-ed'); H.toast('Deleted'); await loadBills(); render(); } catch (e) { H.fail(e); }
      };
      foot.insertBefore(del, foot.firstChild);
    }
  }

  /* Settlement Report (30 Nov 2026): what was paid, cheque by cheque — the
     cheque, its date, the party, the bills it cleared and the amount. By the
     month of the cheque; Excel has the cheques and every bill under them. */
  function settlements(month) {
    const s = B.bills.filter((b) => b.status === 'Settled' && (!month || String(b.cheque_date || '').slice(0, 7) === month));
    const by = new Map();
    for (const b of s) {
      const k = [b.cheque_date || '', b.cheque_no, b.party].join('|');
      if (!by.has(k)) by.set(k, { date: b.cheque_date || '', no: b.cheque_no, party: b.party, bills: [] });
      by.get(k).bills.push(b);
    }
    return [...by.values()].sort((a, b) => (b.date || '').localeCompare(a.date || '') || a.party.localeCompare(b.party));
  }
  function reportHTML() {
    const months = [...new Set(B.bills.filter((b) => b.status === 'Settled' && b.cheque_date).map((b) => b.cheque_date.slice(0, 7)))].sort().reverse();
    if (_rmonth && !months.includes(_rmonth)) _rmonth = '';
    const rows = settlements(_rmonth);
    const total = rows.reduce((a, r) => a + r.bills.reduce((x, b) => x + b.amount, 0), 0);
    const nBills = rows.reduce((a, r) => a + r.bills.length, 0);
    const nCheques = new Set(rows.map((r) => r.no)).size;
    return `
      <div class="rc-cards">
        <div class="rc-card"><div class="l" style="color:#15803d;">Paid${_rmonth ? ' — ' + esc(monName(_rmonth)) : ''}</div><div class="v" style="color:#15803d;">${amt(total)}</div><div style="font-size:11.5px;color:#64748b;">${esc(_branch)}</div></div>
        <div class="rc-card"><div class="l">Cheques</div><div class="v">${nCheques}</div><div style="font-size:11.5px;color:#64748b;">${new Set(rows.map((r) => r.party)).size} parties</div></div>
        <div class="rc-card"><div class="l">Bills settled</div><div class="v">${nBills}</div><div style="font-size:11.5px;color:#64748b;">by the month of the cheque</div></div>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:10px;">
        <select id="rcsr-shop" style="${H.CONTROL}max-width:170px;">${M.branches.map((b) => `<option${b === _branch ? ' selected' : ''}>${esc(b)}</option>`).join('')}</select>
        <select id="rcsr-month" style="${H.CONTROL}max-width:170px;"><option value="">All months</option>${months.map((m) => `<option value="${m}"${m === _rmonth ? ' selected' : ''}>${monName(m)}</option>`).join('')}</select>
        <button class="btn-secondary btn-sm" id="rcsr-xlsx" style="margin-left:auto;">Download Excel</button>
      </div>
      <div style="background:#fff;border:1px solid #e2e8f0;border-radius:12px;overflow:auto;max-height:66vh;">
        ${rows.length ? `<table class="rc-tbl"><thead><tr><th>Cheque Date</th><th>Cheque No</th><th>Party</th><th>Bills</th><th class="n">Amount</th></tr></thead><tbody>
          ${rows.map((r) => `<tr><td>${dmy(r.date)}</td><td><b>${esc(r.no)}</b></td><td>${esc(r.party)}</td>
            <td style="white-space:normal;color:#475569;">${r.bills.length} · ${r.bills.map((b) => esc(b.bill_no || dmy(b.bill_date))).join(', ')}</td>
            <td class="n"><b>${amt(r.bills.reduce((x, b) => x + b.amount, 0))}</b></td></tr>`).join('')}
          <tr class="grand"><td>Total</td><td>${nCheques} cheque${nCheques === 1 ? '' : 's'}</td><td></td><td>${nBills} bills</td><td class="n">${amt(total)}</td></tr>
          </tbody></table>` : `<div style="padding:28px;text-align:center;color:#94a3b8;font-size:13px;">No settled bills for ${esc(_branch)}${_rmonth ? ' in ' + esc(monName(_rmonth)) : ''} yet — tick bills in the shop's list and Settle them.</div>`}
      </div>`;
  }
  async function downloadSettlement() {
    const XLSX = await Utils.loadXlsx();
    if (!XLSX) throw new Error('Could not load the Excel library');
    const rows = settlements(_rmonth);
    const aoa = [[`Settlement Report — ${_branch}${_rmonth ? ' — ' + monName(_rmonth) : ''}`], [], ['Cheque Date', 'Cheque No', 'Party Name', 'Bill Date', 'Bill No', 'Amount']];
    for (const r of rows) {
      for (const b of r.bills) aoa.push([dmy(r.date), r.no, r.party, dmy(b.bill_date), b.bill_no, b.amount]);
      aoa.push(['', `Cheque ${r.no} — total`, r.party, '', '', Math.round(r.bills.reduce((x, b) => x + b.amount, 0) * 100) / 100]);
    }
    aoa.push(['Grand Total', '', '', '', '', Math.round(rows.reduce((a, r) => a + r.bills.reduce((x, b) => x + b.amount, 0), 0) * 100) / 100]);
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    ws['!cols'] = [{ wch: 12 }, { wch: 22 }, { wch: 36 }, { wch: 12 }, { wch: 14 }, { wch: 14 }];
    const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, 'Settlement Report');
    XLSX.writeFile(wb, `Settlement Report ${_branch}${_rmonth ? ' ' + _rmonth : ''}.xlsx`);
  }

  async function downloadXlsx() {
    const XLSX = await Utils.loadXlsx();
    if (!XLSX) return H.fail(new Error('Could not load the Excel library'));
    const list = shown();
    const aoa = [[`Creditor List — ${_branch}`], [], ['Party Name', 'Bill Date', 'Bill No', 'Amount', 'Total Days', 'Overdue Days', 'Status', 'Cheque No', 'Cheque Signing Date']];
    const parties = [...new Set(list.map((b) => b.party))].sort((a, b) => a.localeCompare(b));
    for (const p of parties) {
      const bills = list.filter((b) => b.party === p);
      for (const b of bills) aoa.push([b.party, dmy(b.bill_date), b.bill_no, b.amount, b.total_days, b.overdue_days || '', b.status === 'Settled' ? 'Settled' : b.overdue_days ? 'Overdue' : 'Due', b.cheque_no, dmy(b.cheque_date || b.sign_date)]);
      aoa.push([`${p} — total`, '', '', Math.round(bills.reduce((a, b) => a + b.amount, 0) * 100) / 100]);
    }
    aoa.push(['Grand Total', '', '', Math.round(list.reduce((a, b) => a + b.amount, 0) * 100) / 100]);
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    ws['!cols'] = [{ wch: 36 }, { wch: 12 }, { wch: 14 }, { wch: 14 }, { wch: 10 }, { wch: 12 }, { wch: 10 }, { wch: 14 }, { wch: 18 }];
    const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, 'Creditor List');
    XLSX.writeFile(wb, `Creditor List ${_branch}.xlsx`);
  }

  function bind() {
    const $ = (id) => document.getElementById(id);
    document.querySelectorAll('[data-shop]').forEach((b) => b.addEventListener('click', async () => {
      _branch = b.getAttribute('data-shop'); remember(_branch); _ticked.clear(); _month = ''; _view = 'list';
      try { await loadBills(); render(); } catch (e) { H.fail(e); }
    }));
    $('rc-up')?.addEventListener('click', uploadForm);
    $('rc-mail')?.addEventListener('click', mailForm);
    $('rc-mailto')?.addEventListener('click', mailToForm);
    document.querySelectorAll('[data-rcdecide]').forEach((b) => b.addEventListener('click', () => decideForm(b.getAttribute('data-id'), b.getAttribute('data-rcdecide'))));
    $('rc-add')?.addEventListener('click', addForm);
    $('rc-tab-report')?.addEventListener('click', () => { _view = 'report'; _ticked.clear(); render(); });
    $('rcsr-month')?.addEventListener('change', (e) => { _rmonth = e.target.value; render(); });
    $('rcsr-shop')?.addEventListener('change', async (e) => {
      _branch = e.target.value; remember(_branch); _rmonth = '';
      try { await loadBills(); render(); } catch (err) { H.fail(err); }
    });
    $('rcsr-xlsx')?.addEventListener('click', () => downloadSettlement().catch(H.fail));
    $('rc-status')?.addEventListener('change', (e) => { _status = e.target.value; render(); });
    $('rc-month')?.addEventListener('change', (e) => { _month = e.target.value; render(); });
    let t;
    $('rc-q')?.addEventListener('input', (e) => {
      clearTimeout(t);
      t = setTimeout(() => { _q = e.target.value; render(); const a = $('rc-q'); if (a) { a.focus(); a.setSelectionRange(a.value.length, a.value.length); } }, 250);
    });
    $('rc-xlsx')?.addEventListener('click', () => downloadXlsx().catch(H.fail));
    document.querySelectorAll('[data-tick]').forEach((c) => c.addEventListener('change', () => {
      const id = Number(c.getAttribute('data-tick'));
      if (c.checked) _ticked.add(id); else _ticked.delete(id);
      render();
    }));
    document.querySelectorAll('[data-tickparty]').forEach((c) => c.addEventListener('change', () => {
      const p = c.getAttribute('data-tickparty');
      shown().filter((b) => b.party === p && b.status === 'Open').forEach((b) => (c.checked ? _ticked.add(b.id) : _ticked.delete(b.id)));
      render();
    }));
    $('rc-settle')?.addEventListener('click', settleForm);
    $('rc-clear')?.addEventListener('click', () => { _ticked.clear(); render(); });
    document.querySelectorAll('[data-unsettle]').forEach((b) => b.addEventListener('click', async () => {
      if (!(await Utils.showConfirm('Undo the settlement of this bill (cheque no. and date are cleared)?', { title: 'Undo settle', confirmText: 'Undo' }))) return;
      try { await H.post('/api/retail-creditors/unsettle', { id: Number(b.getAttribute('data-unsettle')) }); H.toast('Back to open'); await loadBills(); render(); } catch (e) { H.fail(e); }
    }));
    document.querySelectorAll('[data-edit]').forEach((b) => b.addEventListener('click', () => {
      const bill = B.bills.find((x) => x.id === Number(b.getAttribute('data-edit')));
      if (bill) editForm(bill);
    }));
  }

  return {
    async render() {
      const el = document.getElementById('main-content');
      if (el) el.innerHTML = H.spinner('Opening the Creditor List…');
      try { await loadMeta(); await loadBills(); render(); }
      catch (e) { if (el) el.innerHTML = H.empty('Could not load the Creditor List', e.message); }
    },
  };
})();
