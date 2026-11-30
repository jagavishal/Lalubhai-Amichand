/* =====================================================================
   Retail Dashboard — branch expense tracker
   ---------------------------------------------------------------------
   Rebuilt from a standalone Google Apps Script (see docs/RETAIL_DASHBOARD.md
   for that script's shape) as a page inside the ERP, the same way HRMS was.
   Every branch expense is logged here — date, branch, item, category,
   amount, how it was paid, an optional invoice and, for a cheque payment,
   the cheque details right on the row. The Dashboard tab summarises them by
   month, branch, category and payment mode. Categories/items/branches are
   shared master lists, editable from "Manage Lists". Server side:
   /api/retail-dashboard/* in server.js. Uses the HR module's shared H
   helpers (hr-common.js) even though this isn't an HR page — same shapes,
   no reason to duplicate them. "New Expense" opens as a right-side slide-in
   panel (H.openModal's variant:'drawer') rather than a centered dialog.
   ===================================================================== */
window.Pages = window.Pages || {};

window.Pages['retail-dashboard'] = (() => {
  const H = window.HR;
  const rupees = (n) => '₹' + Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 });

  let _tab = 'dashboard';
  let _config = null;    // { categories, items, branches, paymentTypes }
  let _summary = null;   // { monthly, byCategory, byBranch, byPaymentType, kpis }
  let _expenses = null;  // { rows, total }
  let _filters = { month: '', branch: '', category: '' };
  let _search = '';
  let _settle = null;   // { rows, canSettle } — month × branch totals + their cheque
  let _deleted = null;  // deleted-expense log (Admin / Archana only)

  async function loadConfig()   { _config = await H.api('/api/retail-dashboard/config'); }
  async function loadSummary()  { _summary = await H.api('/api/retail-dashboard/summary?months=12'); }
  async function loadExpenses() {
    const qs = new URLSearchParams();
    if (_filters.month) qs.set('month', _filters.month);
    if (_filters.branch) qs.set('branch', _filters.branch);
    if (_filters.category) qs.set('category', _filters.category);
    _expenses = await H.api('/api/retail-dashboard/expenses' + (qs.toString() ? '?' + qs : ''));
  }

  const monthLabel = (key) => {
    const [y, m] = key.split('-').map(Number);
    return new Date(y, m - 1, 1).toLocaleDateString('en-IN', { month: 'short', year: '2-digit' });
  };

  /* ── Dashboard tab — no charting library, same flat-bars approach as
     hr-reports.js's monthChart/breakdown. ─────────────────────────────── */
  function monthChart(monthly) {
    const max = Math.max(1, ...monthly.map((m) => m.total));
    // On a narrow phone, squeezing all 12 columns into the viewport shrinks
    // each bar/label past the point of being readable — id="rd-month-scroll"
    // gets a min-width in the mobile media query so it scrolls sideways
    // instead, same as the desktop layout otherwise.
    return `<div style="background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:16px 18px;margin-bottom:14px;">
      <div style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.07em;color:var(--color-primary);margin-bottom:12px;">Monthly Total</div>
      <div id="rd-month-scroll" style="overflow-x:auto;">
        <div style="display:grid;grid-template-columns:repeat(${monthly.length},1fr);gap:6px;align-items:end;height:150px;">
          ${monthly.map((m) => `
            <div style="display:flex;flex-direction:column;justify-content:flex-end;height:100%;" title="${H.esc(monthLabel(m.month))}: ${rupees(m.total)} (${m.count} entries)">
              <div style="background:var(--color-primary);border-radius:3px 3px 0 0;min-height:${m.total ? '3px' : '0'};height:${(m.total / max) * 100}%;"></div>
            </div>`).join('')}
        </div>
        <div style="display:grid;grid-template-columns:repeat(${monthly.length},1fr);gap:6px;margin-top:6px;">
          ${monthly.map((m) => `<div style="text-align:center;font-size:9.5px;color:#94a3b8;font-weight:600;">${H.esc(monthLabel(m.month))}</div>`).join('')}
        </div>
      </div>
    </div>`;
  }

  function breakdown(title, list) {
    const head = `<div style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.07em;color:var(--color-primary);margin-bottom:12px;">${H.esc(title)}</div>`;
    if (!list.length) return `<div style="background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:16px 18px;">${head}<div style="font-size:12.5px;color:#94a3b8;">Nothing logged yet.</div></div>`;
    const max = Math.max(1, ...list.map((x) => x.total));
    return `<div style="background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:16px 18px;">${head}
      ${list.map((x) => `
        <div style="margin-bottom:9px;">
          <div style="display:flex;justify-content:space-between;font-size:12.5px;color:#334155;margin-bottom:3px;">
            <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding-right:10px;">${H.esc(x.name)}</span>
            <b>${rupees(x.total)}</b>
          </div>
          <div style="height:6px;background:#f1f5f9;border-radius:99px;overflow:hidden;">
            <div style="height:100%;width:${(x.total / max) * 100}%;background:var(--color-primary);border-radius:99px;"></div>
          </div>
        </div>`).join('')}
    </div>`;
  }

  function dashboardTab() {
    const k = _summary.kpis;
    return `
      ${H.stats([
        { label: 'This month', value: rupees(k.thisMonthTotal), hint: `${k.thisMonthCount} entr${k.thisMonthCount === 1 ? 'y' : 'ies'}` },
        { label: 'Last month', value: rupees(k.lastMonthTotal) },
        { label: 'Last 12 months', value: rupees(k.windowTotal), hint: `${k.windowCount} entries` },
        { label: 'Top category', value: k.topCategory, color: '#0f172a' },
        { label: 'Top branch', value: k.topBranch, color: '#0f172a' },
      ])}
      ${monthChart(_summary.monthly)}
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:14px;">
        ${breakdown('By Category', _summary.byCategory)}
        ${breakdown('By Branch', _summary.byBranch)}
        ${breakdown('By Payment Type', _summary.byPaymentType)}
      </div>`;
  }

  /* ── Expenses tab ─────────────────────────────────────────────────── */
  function visibleRows() {
    const s = _search.trim().toLowerCase();
    if (!s) return _expenses?.rows || [];
    return (_expenses?.rows || []).filter((r) =>
      [r.item_name, r.category, r.branch_name, r.person_name, r.note, r.created_by].some((v) => String(v || '').toLowerCase().includes(s)));
  }

  function expensesTab() {
    const rows = visibleRows();
    const all = _expenses?.rows || [];
    return `
      <div id="rd-filters" style="background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:12px 14px;margin-bottom:14px;display:flex;gap:10px;align-items:center;flex-wrap:wrap;">
        <input type="month" id="rd-month" value="${H.esc(_filters.month)}" style="${H.CONTROL}width:auto;" />
        <select id="rd-branch" style="${H.CONTROL}width:auto;">
          <option value="">All branches</option>
          ${(_config.branches || []).map((b) => `<option value="${H.esc(b)}" ${_filters.branch === b ? 'selected' : ''}>${H.esc(b)}</option>`).join('')}
        </select>
        <select id="rd-category" style="${H.CONTROL}width:auto;">
          <option value="">All categories</option>
          ${(_config.categories || []).map((c) => `<option value="${H.esc(c)}" ${_filters.category === c ? 'selected' : ''}>${H.esc(c)}</option>`).join('')}
        </select>
        <input type="search" id="rd-search" placeholder="Search item, note, branch…" value="${H.esc(_search)}" style="${H.CONTROL}flex:1;min-width:200px;" />
        <span id="rd-filter-count" style="font-size:12px;color:#94a3b8;white-space:nowrap;">${rows.length} of ${all.length} · ${rupees(_expenses.total)}</span>
        <button id="rd-csv" class="btn-secondary" style="font-size:12px;">Export CSV</button>
      </div>
      ${rows.length ? H.table(
        ['Date', 'Branch', { label: 'Item', m: 'title' }, 'Category', { label: 'Amount', align: 'right' }, 'Payment', 'Entered By', 'Invoice', 'Note'].concat(_config.canDelete ? [''] : []),
        rows.map((r) => [
          H.esc(H.fmtDate(r.entry_date)),
          H.esc(r.branch_name || '—'),
          `<b style="color:#0f172a;">${H.esc(r.item_name)}</b>`,
          H.esc(r.category),
          `<span style="white-space:nowrap;font-weight:600;">${rupees(r.amount)}</span>`,
          H.esc(r.payment_type) + (r.payment_type === 'Cheque' && r.cheque_no ? `<div style="font-size:11px;color:#94a3b8;">#${H.esc(r.cheque_no)}</div>` : ''),
          H.esc(r.created_by),
          r.has_invoice ? `<a href="/api/retail-dashboard/expenses/${encodeURIComponent(r.id)}/invoice" target="_blank" style="color:var(--color-primary);font-weight:600;">View</a>` : '—',
          `<span style="display:inline-block;max-width:220px;white-space:normal;">${H.esc(r.note || '—')}</span>`,
        ].concat(_config.canDelete ? [`<button type="button" class="rd-del" data-id="${H.esc(r.id)}" style="background:none;border:1px solid #fecaca;color:#b91c1c;border-radius:6px;padding:3px 9px;font-size:11.5px;font-weight:600;cursor:pointer;">Delete</button>`] : [])),
        { maxHeight: '560px', cards: true,
          page: { key: 'rd-expenses', sig: [_search, _filters.month, _filters.branch, _filters.category], onPage: render } },
      ) : H.empty('No expenses here', all.length ? 'Nothing matches these filters.' : 'Press "+ New Expense" to log the first one.')}`;
  }

  /* ── New Expense modal ────────────────────────────────────────────── */
  function openNew() {
    const cats = _config.categories || [];
    const items = _config.items || [];
    const branches = _config.branches || [];
    const pts = _config.paymentTypes || [];
    H.openModal({
      id: 'rdn', title: 'New Expense', subtitle: branches.length ? '' : 'No branches set up yet — add one from "Manage Lists" first, or type it below just for this entry.',
      width: 440, variant: 'drawer', confirmText: 'Save expense',
      bodyHTML: H.grid(
        H.field('rdn-date', 'Date', H.todayISO(), { type: 'date', required: true })
        + (branches.length
            ? H.select('rdn-branch', 'Branch', branches[0], branches, { required: true })
            : H.field('rdn-branch', 'Branch', '', { placeholder: 'Branch name' }))
        + H.field('rdn-person', 'Person', '', { placeholder: 'Who made the payment' })
        + H.select('rdn-category', 'Category', cats[0] || '', cats, { required: true })
        + (items.length
            ? H.select('rdn-item', 'Item', items[0], items, { required: true })
            : H.field('rdn-item', 'Item', '', { required: true, placeholder: 'What was this for' }))
        + H.field('rdn-amount', 'Amount (₹)', '', { type: 'number', step: '0.01', required: true, placeholder: '0.00' })
        + H.select('rdn-payment', 'Payment Type', pts[0], pts, { required: true })
        + `<div id="rdn-cheque-fields" style="display:none;grid-column:1/-1;grid-template-columns:repeat(2,1fr);gap:13px;">
             ${H.field('rdn-cheque-date', 'Cheque Date', '', { type: 'date' })}
             ${H.field('rdn-cheque-no', 'Cheque No.', '')}
             ${H.field('rdn-cheque-amount', 'Cheque Amount (₹)', '', { type: 'number', step: '0.01', span: 2 })}
           </div>`
        + `<div style="grid-column:1/-1;">
             <label style="${H.LABEL}">Invoice (optional)</label>
             <input type="file" id="rdn-invoice" accept=".pdf,.jpg,.jpeg,.png,.webp" style="${H.CONTROL}padding:6px;" />
             <div style="font-size:11px;color:#94a3b8;margin-top:4px;">PDF, JPG, PNG or WEBP — up to 4 MB.</div>
           </div>`
        + H.textarea('rdn-note', 'Note', '', { rows: 2, span: 2 }),
        1,
      ),
      onOpen: (root) => {
        const paymentSel = root.querySelector('#rdn-payment');
        const chequeBox = root.querySelector('#rdn-cheque-fields');
        const sync = () => { chequeBox.style.display = paymentSel.value === 'Cheque' ? 'grid' : 'none'; };
        paymentSel?.addEventListener('change', sync);
        sync();
      },
      onConfirm: async () => {
        const amount = Number(H.val('rdn-amount'));
        const branch = H.val('rdn-branch').trim();
        const item = H.val('rdn-item').trim();
        if (!H.val('rdn-category')) throw new Error('Pick a category');
        if (!item) throw new Error('Enter an item');
        if (!(amount > 0)) throw new Error('Enter a valid amount');

        let invoice = null;
        const file = document.getElementById('rdn-invoice')?.files?.[0];
        if (file) {
          if (file.size > 4 * 1024 * 1024) throw new Error('Invoice must be under 4 MB');
          invoice = {
            name: file.name,
            dataUrl: await new Promise((resolve, reject) => {
              const r = new FileReader();
              r.onload = () => resolve(r.result);
              r.onerror = () => reject(new Error('Could not read ' + file.name));
              r.readAsDataURL(file);
            }),
          };
        }

        await H.post('/api/retail-dashboard/expenses', {
          entry_date: H.val('rdn-date'), branchName: branch, personName: H.val('rdn-person').trim(),
          itemName: item, category: H.val('rdn-category'), amount, paymentType: H.val('rdn-payment'),
          chequeDate: H.val('rdn-cheque-date'), chequeNo: H.val('rdn-cheque-no'), chequeAmount: H.val('rdn-cheque-amount'),
          note: H.val('rdn-note').trim(), invoice,
        });
        H.closeModal('rdn');
        H.toast('Expense logged');
        _expenses = null;
        await Promise.all([loadSummary(), loadExpenses()]);
        render();
      },
    });
  }

  /* ── Manage Lists modal ───────────────────────────────────────────── */
  /* Monthly Expense Report — goes out by itself on the 5th for the month
     before (one mail per branch, see sendRetailMonthlyReports in server.js).
     This sends one now: a resend, or a month the schedule didn't cover. */
  function openReport() {
    const d = new Date(); d.setDate(1); d.setMonth(d.getMonth() - 1);
    const prev = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    H.openModal({
      id: 'rdr', title: 'Email Monthly Expense Report', subtitle: 'Sent automatically on the 5th for the previous month',
      width: 440, confirmText: 'Send',
      bodyHTML: `<div style="display:flex;flex-direction:column;gap:12px;">
          <label style="font-size:12px;font-weight:600;color:#475569;">Month
            <input type="month" id="rdr-month" value="${prev}" style="${H.CONTROL}margin-top:4px;" /></label>
          <label style="font-size:12px;font-weight:600;color:#475569;">Branch
            <select id="rdr-branch" style="${H.CONTROL}margin-top:4px;">
              <option value="">All branches (one mail each)</option>
              ${(_config.branches || []).map((b) => `<option value="${H.esc(b)}">${H.esc(b)}</option>`).join('')}
            </select></label>
          <div style="font-size:11.5px;color:#94a3b8;">To factory@laltd.in · CC accounts@, retail@, salonianchan@laltd.in</div>
        </div>`,
      onConfirm: async () => {
        const month = H.val('rdr-month');
        if (!month) throw new Error('Pick a month');
        const r = await H.post('/api/retail-dashboard/monthly-report', { month, branch: H.val('rdr-branch') });
        H.closeModal('rdr');
        H.toast('Sent: ' + r.sent.map((x) => `${x.branch} (${x.count})`).join(', '));
      },
    });
  }

  function openLists() {
    const section = (type, title, singular, list) => `
      <div style="margin-bottom:16px;">
        <div style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.07em;color:var(--color-primary);margin-bottom:8px;">${H.esc(title)}</div>
        <div style="display:flex;flex-wrap:wrap;gap:6px;margin-bottom:8px;">
          ${list.length ? list.map((v) => `<span class="pill pill-neutral pill-sm" style="display:inline-flex;align-items:center;gap:4px;">${H.esc(v)}<button type="button" data-rdl-remove="${type}" data-value="${H.esc(v)}" title="Remove ${H.esc(v)}" aria-label="Remove ${H.esc(v)}" style="border:0;background:none;padding:0 0 0 2px;cursor:pointer;color:#94a3b8;font-size:14px;line-height:1;">×</button></span>`).join('') : '<span style="font-size:12px;color:#94a3b8;">Nothing yet</span>'}
        </div>
        <div style="display:flex;gap:8px;">
          <input id="rdl-${type}-input" placeholder="Add a ${singular}…" style="${H.CONTROL}flex:1;" />
          <button data-rdl-add="${type}" class="btn-secondary" style="white-space:nowrap;">Add</button>
        </div>
      </div>`;
    H.openModal({
      id: 'rdl', title: 'Manage Lists', subtitle: 'Categories, items and branches used across the dashboard',
      width: 520, hideConfirm: true, cancelText: 'Close',
      bodyHTML: section('category', 'Categories', 'category', _config.categories) + section('item', 'Items', 'item', _config.items) + section('branch', 'Branches', 'branch', _config.branches),
      onOpen: (root) => {
        root.querySelectorAll('[data-rdl-remove]').forEach((btn) => btn.addEventListener('click', async () => {
          const type = btn.dataset.rdlRemove;
          const value = btn.dataset.value;
          if (!confirm(`Remove "${value}" from the list? Past expenses keep it.`)) return;
          try {
            await H.del(`/api/retail-dashboard/config?type=${encodeURIComponent(type)}&value=${encodeURIComponent(value)}`);
            await loadConfig();
            H.toast('Removed');
            H.closeModal('rdl');
            openLists();
          } catch (e) { H.fail(e); }
        }));
        root.querySelectorAll('[data-rdl-add]').forEach((btn) => btn.addEventListener('click', async () => {
          const type = btn.dataset.rdlAdd;
          const input = root.querySelector(`#rdl-${type}-input`);
          const value = input.value.trim();
          if (!value) return;
          try {
            await H.post('/api/retail-dashboard/config', { type, value });
            await loadConfig();
            H.toast('Added');
            H.closeModal('rdl');
            openLists();
          } catch (e) { H.fail(e); }
        }));
      },
    });
  }

  /* ── Render ───────────────────────────────────────────────────────── */
  function tabBody() {
    if (_tab === 'dashboard') return dashboardTab();
    if (_tab === 'expenses') return _expenses ? expensesTab() : H.spinner('Loading expenses…');
    if (_tab === 'settle') return _settle ? settleTab() : H.spinner('Loading month totals…');
    if (_tab === 'deleted') return _deleted ? deletedTab() : H.spinner('Loading the deleted log…');
    return '';
  }

  /* ── Monthly Settlement — each branch spends through the month and gets
     one cheque at month end ("maine October ka cheque de diya"). One row per
     branch + month: the expense total and, once paid, that cheque. ────── */
  function settleTab() {
    const rows = _settle.rows || [];
    if (!rows.length) return H.empty('No expenses yet', 'Month totals show here once expenses are logged.');
    const pill = (bg, fg, t) => `<span style="display:inline-block;background:${bg};color:${fg};border-radius:999px;padding:2px 9px;font-size:11.5px;font-weight:700;">${t}</span>`;
    return H.table(
      ['Month', 'Branch', { label: 'Entries', align: 'right' }, { label: 'Expense Total', align: 'right' }, 'Settlement', ''],
      rows.map((r) => {
        const s = r.settlement;
        const changed = s && Math.abs(Number(s.total) - Number(r.total)) > 0.005;
        const key = `data-b="${H.esc(r.branch_name)}" data-m="${H.esc(r.month)}"`;
        return [
          `<b style="color:#0f172a;">${H.esc(monthLabel(r.month))}</b>`,
          H.esc(r.branch_name || '—'),
          String(r.count),
          `<span style="white-space:nowrap;font-weight:700;">${rupees(r.total)}</span>`,
          s ? pill('#dcfce7', '#166534', 'Settled')
              + `<div style="font-size:11.5px;color:#475569;margin-top:3px;">${s.cheque_no ? 'Cheque #' + H.esc(s.cheque_no) : ''}${s.cheque_date ? ' · ' + H.esc(H.fmtDate(s.cheque_date)) : ''}${s.cheque_amount != null ? ' · ' + rupees(s.cheque_amount) : ''}</div>`
              + (s.note ? `<div style="font-size:11px;color:#64748b;">${H.esc(s.note)}</div>` : '')
              + `<div style="font-size:11px;color:#94a3b8;">by ${H.esc(s.settled_by)}</div>`
              + (changed ? `<div style="font-size:11px;color:#b45309;font-weight:600;">Expenses changed after settling (was ${rupees(s.total)})</div>` : '')
            : pill('#fef3c7', '#92400e', 'Pending'),
          !_settle.canSettle ? ''
            : s ? `<button type="button" class="btn-secondary btn-sm rd-settle" ${key}>Edit</button>${H.isAdmin() ? ` <button type="button" class="btn-secondary btn-sm rd-unsettle" ${key}>Undo</button>` : ''}`
            : `<button type="button" class="btn-primary btn-sm rd-settle" ${key}>Settle</button>`,
        ];
      }),
      { maxHeight: '620px', cards: true },
    );
  }

  function openSettle(branch, month) {
    const r = (_settle.rows || []).find((x) => x.branch_name === branch && x.month === month);
    if (!r) return;
    const s = r.settlement || {};
    H.openModal({
      id: 'rds', title: 'Settle ' + monthLabel(month) + (branch ? ' · ' + branch : ''), subtitle: 'Expense total ' + rupees(r.total) + ' (' + r.count + ' entries)',
      width: 440, confirmText: 'Mark Settled',
      bodyHTML: `<div style="display:flex;flex-direction:column;gap:12px;">
          <label style="font-size:12px;font-weight:600;color:#475569;">Cheque No.
            <input type="text" id="rds-no" value="${H.esc(s.cheque_no || '')}" style="${H.CONTROL}margin-top:4px;" /></label>
          <label style="font-size:12px;font-weight:600;color:#475569;">Cheque Date
            <input type="date" id="rds-date" value="${H.esc(s.cheque_date || Utils.todayISO())}" style="${H.CONTROL}margin-top:4px;" /></label>
          <label style="font-size:12px;font-weight:600;color:#475569;">Cheque Amount
            <input type="number" step="0.01" inputmode="decimal" id="rds-amt" value="${H.esc(s.cheque_amount != null ? s.cheque_amount : r.total)}" style="${H.CONTROL}margin-top:4px;" /></label>
          <label style="font-size:12px;font-weight:600;color:#475569;">Note (optional)
            <input type="text" id="rds-note" value="${H.esc(s.note || '')}" style="${H.CONTROL}margin-top:4px;" /></label>
        </div>`,
      onConfirm: async () => {
        await H.post('/api/retail-dashboard/settlements', { branch, month, chequeNo: H.val('rds-no'), chequeDate: H.val('rds-date'), chequeAmount: H.val('rds-amt'), note: H.val('rds-note') });
        H.closeModal('rds');
        H.toast(monthLabel(month) + ' settled', 'success');
        await reloadSettle();
      },
    });
  }

  function deletedTab() {
    if (!_deleted.length) return H.empty('Nothing deleted', 'Expenses deleted from the Expenses tab are kept here with who deleted them and why.');
    return H.table(
      ['Deleted On', 'Deleted By', 'Reason', 'Expense Date', 'Branch', { label: 'Item', m: 'title' }, { label: 'Amount', align: 'right' }, 'Entered By'],
      _deleted.map((d) => [
        H.esc(H.fmtDate(String(d.deleted_at || '').slice(0, 10))),
        H.esc(d.deleted_by),
        `<span style="display:inline-block;max-width:240px;white-space:normal;">${H.esc(d.reason)}</span>`,
        H.esc(H.fmtDate(d.row.entry_date)),
        H.esc(d.row.branch_name || '—'),
        `<b>${H.esc(d.row.item_name || '')}</b> <span style="color:#94a3b8;font-size:11px;">${H.esc(d.id)}</span>`,
        rupees(d.row.amount),
        H.esc(d.row.created_by || ''),
      ]),
      { maxHeight: '620px', cards: true },
    );
  }

  function deleteExpense(id) {
    const r = (_expenses?.rows || []).find((x) => x.id === id);
    if (!r) return;
    H.openModal({
      id: 'rdd', title: 'Delete this expense?', subtitle: `${H.fmtDate(r.entry_date)} · ${r.branch_name || ''} · ${r.item_name} · ${rupees(r.amount)}`,
      width: 440, confirmText: 'Delete',
      bodyHTML: `<label style="font-size:12px;font-weight:600;color:#475569;">Why is it being deleted?
          <input type="text" id="rdd-reason" placeholder="e.g. entered by mistake / duplicate" style="${H.CONTROL}margin-top:4px;" /></label>
        <div style="font-size:11.5px;color:#94a3b8;margin-top:8px;">It moves to the Deleted Log with your name and this reason.</div>`,
      onOpen: () => document.getElementById('rdd-reason')?.focus(),
      onConfirm: async () => {
        const reason = H.val('rdd-reason');
        if (!reason) throw new Error('Write why it is being deleted');
        await Utils.apiFetch('/api/retail-dashboard/expenses/' + encodeURIComponent(id), { method: 'DELETE', body: JSON.stringify({ reason }) });
        H.closeModal('rdd');
        H.toast('Expense deleted', 'success');
        _settle = null; _deleted = null;
        loadSummary().catch(() => {});
        await reloadExpenses();
      },
    });
  }

  async function reloadSettle() {
    try { _settle = await H.api('/api/retail-dashboard/settlements'); } catch (e) { H.fail(e); _settle = { rows: [], canSettle: false }; }
    render();
  }

  async function switchTab(tab) {
    _tab = tab;
    if (tab === 'settle' && !_settle) { render(); return reloadSettle(); }
    if (tab === 'deleted' && !_deleted) {
      render();
      try { _deleted = await H.api('/api/retail-dashboard/deleted'); } catch (e) { H.fail(e); _deleted = []; }
      return render();
    }
    if (tab === 'expenses' && !_expenses) {
      const body = document.getElementById('rd-tab-body');
      if (body) body.innerHTML = H.spinner('Loading expenses…');
      try { await loadExpenses(); } catch (e) { H.fail(e); }
    }
    render();
  }

  async function reloadExpenses() {
    try { await loadExpenses(); } catch (e) { H.fail(e); }
    render();
  }

  function render() {
    const el = document.getElementById('main-content');
    if (!el || !_config || !_summary) return;
    el.innerHTML = `
      <style>
        /* Phone view: the header's action buttons and each expense filter go
           full-width and stack instead of wrapping mid-row, the month chart
           scrolls sideways instead of squeezing 12 bars into the screen, and
           the table keeps its own horizontal scroll (H.table already gives it
           overflow:auto) rather than being fought over. */
        @media (max-width: 767px) {
          #rd-wrap h1 { font-size: 17px !important; }
          #rd-wrap > div:first-child { flex-direction: column; align-items: stretch !important; }
          #rd-wrap > div:first-child > div:last-child { width: 100%; }
          #rd-wrap > div:first-child > div:last-child button { flex: 1; }
          /* all 12 months fit the card width — no hidden sideways scroll */
          #rd-month-scroll > div { gap: 3px !important; }
          #rd-month-scroll > div:last-child > div { font-size: 9px !important; line-height: 1.25; }
          #rd-month-scroll { overflow-x: visible !important; }
          #rd-filters { flex-direction: column; align-items: stretch; }
          #rd-filters input, #rd-filters select { width: 100% !important; }
          #rd-filter-count { text-align: center; }
          #rd-filters input, #rd-filters select, #rd-csv { min-height: 40px; }
          #rd-csv { width: 100%; }
          #rd-filters #rd-search { min-width: 0 !important; }
          #rd-wrap .hr-tbl-scroll { max-height: none !important; }
          #rd-wrap .hr-tbl-cards td[data-label]::before { flex-basis: 84px; }
          #rd-wrap .hr-tbl-cards td span[style*="max-width:220px"] { max-width: none !important; }
          #rd-wrap > div:first-child > div:last-child button { min-height: 40px; }
          /* New Expense drawer: one field per row (cheque pair stays 2-up) */
          #rdn .hr-modal-body > .hr-grid { grid-template-columns: minmax(0, 1fr) !important; gap: 12px !important; }
          #rdn .hr-modal-body > .hr-grid > div { grid-column: 1 / -1 !important; }
          #rdn .hr-modal-body { padding: 16px !important; }
          #rdn .hr-modal-head { padding: 14px 16px !important; }
          #rdn .hr-modal-foot { padding: 12px 16px calc(12px + env(safe-area-inset-bottom, 0px)) !important; }
          #rdn .hr-modal-foot button { flex: 1; min-height: 44px; }
          #rdl .hr-modal-foot button { flex: 1; min-height: 42px; }
        }
      </style>
      <div id="rd-wrap" class="animate-fade-in">
        ${H.header('Retail Dashboard', 'Branch expenses — logged, tracked and summarised',
          `${H.isAdmin() ? '<button id="rd-report" class="btn-secondary btn-sm">Email Report</button>' : ''}
           <button id="rd-lists" class="btn-secondary btn-sm">Manage Lists</button>
           <button id="rd-new" class="btn-primary btn-sm">+ New Expense</button>`)}
        ${H.tabs('rd', [{ key: 'dashboard', label: 'Dashboard' }, { key: 'expenses', label: 'Expenses' }, { key: 'settle', label: 'Monthly Settlement' }].concat(_config.canDelete ? [{ key: 'deleted', label: 'Deleted Log' }] : []), _tab)}
        <div id="rd-tab-body">${tabBody()}</div>
      </div>`;
    bind();
  }

  function bind() {
    const on = (id, ev, fn) => document.getElementById(id)?.addEventListener(ev, fn);
    document.querySelectorAll('[data-rd-tab]').forEach((btn) => btn.addEventListener('click', () => switchTab(btn.dataset.rdTab)));
    on('rd-new', 'click', openNew);
    on('rd-lists', 'click', openLists);
    on('rd-report', 'click', openReport);
    if (_tab === 'expenses') {
      document.querySelectorAll('.rd-del').forEach((b) => b.addEventListener('click', () => deleteExpense(b.dataset.id)));
    }
    if (_tab === 'settle') {
      document.querySelectorAll('.rd-settle').forEach((b) => b.addEventListener('click', () => openSettle(b.dataset.b, b.dataset.m)));
      document.querySelectorAll('.rd-unsettle').forEach((b) => b.addEventListener('click', async () => {
        if (!await Utils.showConfirm('Undo the settlement of ' + monthLabel(b.dataset.m) + (b.dataset.b ? ' · ' + b.dataset.b : '') + '?', { title: 'Undo settlement', confirmText: 'Undo' })) return;
        try { await Utils.apiFetch('/api/retail-dashboard/settlements', { method: 'DELETE', body: JSON.stringify({ branch: b.dataset.b, month: b.dataset.m }) }); } catch (e) { return H.fail(e); }
        reloadSettle();
      }));
    }
    if (_tab === 'expenses') {
      on('rd-month', 'change', (e) => { _filters.month = e.target.value; reloadExpenses(); });
      on('rd-branch', 'change', (e) => { _filters.branch = e.target.value; reloadExpenses(); });
      on('rd-category', 'change', (e) => { _filters.category = e.target.value; reloadExpenses(); });
      on('rd-search', 'input', (e) => { _search = e.target.value; render(); document.getElementById('rd-search')?.focus(); });
      on('rd-csv', 'click', () => {
        const rows = visibleRows().map((r) => [r.entry_date, r.branch_name, r.person_name, r.item_name, r.category, r.amount, r.payment_type, r.cheque_no, r.created_by, r.note]);
        H.downloadCsv('retail-expenses.csv', ['Date', 'Branch', 'Person', 'Item', 'Category', 'Amount', 'Payment Type', 'Cheque No', 'Entered By', 'Note'], rows);
      });
    }
  }

  return {
    // opts.openNew: mount the dashboard as usual, then immediately pop the
    // New Expense drawer open on top of it — used by the sidebar's own
    // "New Expense" entry so logging one doesn't require a stop on the
    // dashboard tab first.
    async render(opts = {}) {
      const el = document.getElementById('main-content');
      if (el) el.innerHTML = H.spinner('Opening the retail dashboard…');
      try {
        await Promise.all([loadConfig(), loadSummary()]);
        render();
        if (opts.openNew) openNew();
      }
      catch (e) { if (el) el.innerHTML = H.empty('Could not load the Retail Dashboard', e.message); }
    },
  };
})();

// A second, sidebar-only entry point onto the same page — "New Expense"
// above "Retail Dashboard" in the Retail section (see sidebar.js) — so
// logging an expense is one click instead of dashboard-then-button. Same
// page, same permission (aliased to 'retail-dashboard' in Sidebar.canAccess),
// just opens with the drawer already up.
window.Pages['retail-new-expense'] = { render: () => window.Pages['retail-dashboard'].render({ openNew: true }) };
