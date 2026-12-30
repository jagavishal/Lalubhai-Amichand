/* =====================================================================
   Leave Management
   ---------------------------------------------------------------------
   The HRMS view of leave: typed (PL / CL / SL / EL / LWP), balanced, and
   approved against those balances. It writes to the same table as the
   older Leave Tracker page, so both screens show one truth — this one just
   knows about entitlements, half days and the holiday calendar.

   The balance only ever moves on approval, and moves back if an approval
   is reversed; the page never does that arithmetic itself.
   ===================================================================== */
window.Pages = window.Pages || {};

window.Pages['hr-leave'] = (() => {
  const H = window.HR;

  const now = new Date();
  let _tab = 'requests';
  let _year = now.getFullYear();
  let _statusFilter = 'All';
  // Narrowing within the loaded year, done here rather than on the server:
  // type, a date window (any overlap counts) and, for HR, a name search.
  let _typeFilter = 'All', _fromFilter = '', _toFilter = '', _searchFilter = '';
  let _moreFilters = false;   // Type / From / To stay folded until asked for
  // Older rows say "pending" or "Pending Level 1"; all of them are Pending here.
  const statusIs = (l, s) => s === 'All' || (s === 'Pending' ? /pending/i.test(l.status || '')
    : String(l.status || '').toLowerCase() === s.toLowerCase());
  /* Clicking a balance (a "My Leave Balance" card, a Balance Left figure, or
     a card on the Profile page) narrows the list to the leaves behind it:
     one employee, one type, one year. { id, name, code, year, extra } */
  let _focus = null, _pendingFocus = '';
  function focusLeaves() {
    const f = _focus;
    return [..._leaves, ...f.extra].filter((l) => l.employee_id === f.id && (l.leave_type || 'CL') === f.code
      && String(l.from_date || '').slice(0, 4) === String(f.year))
      .sort((a, b) => String(b.from_date).localeCompare(String(a.from_date)));
  }
  function filteredLeaves(anyStatus) {
    if (_focus) return focusLeaves().filter((l) => anyStatus || statusIs(l, _statusFilter));
    const q = _searchFilter.trim().toLowerCase();
    // Requests holds active employees only; the Inactive Employees tab holds
    // the rest (login off on the Users page or employee record not Active).
    const wantInactive = _tab === 'inactive';
    return _leaves.filter((l) => {
      if (!!l.employee_inactive !== wantInactive) return false;
      if (!anyStatus && !statusIs(l, _statusFilter)) return false;
      if (_typeFilter !== 'All' && (l.leave_type || '') !== _typeFilter) return false;
      const from = String(l.from_date || '').slice(0, 10), to = String(l.to_date || l.from_date || '').slice(0, 10);
      if (_fromFilter && to < _fromFilter) return false;
      if (_toFilter && from > _toFilter) return false;
      if (q && !`${l.employee_name || l.user_name || ''} ${l.employee_id || ''}`.toLowerCase().includes(q)) return false;
      return true;
    });
  }
  let _leaves = [];
  let _balances = null;
  let _holidays = [];
  let _types = [];
  let _masters = { employees: [], branches: [] };

  const STATUSES = ['Pending', 'Approved', 'Rejected', 'Cancelled'];

  async function loadMasters() {
    if (!_masters.employees.length) _masters = await H.api('/api/hr/masters');
    _types = _masters.leaveTypes || [];
  }
  /* The current year also brings next year's leave along: a January leave
     approved in December was missing from the list until the year was changed
     by hand. Balances come for the same years, one set per year. */
  let _balByYear = {};
  const loadRequests = async () => {
    const years = _year === new Date().getFullYear() ? [_year + 1, _year] : [_year];
    const [lists, bals] = await Promise.all([
      Promise.all(years.map((y) => H.api(`/api/hr/leaves?year=${y}`))),
      // The list must still open if the balances cannot be read.
      Promise.all(years.map((y) => H.api(`/api/hr/leave-balances?year=${y}`).catch(() => null))),
    ]);
    _leaves = lists.flatMap((l) => l || []);
    _balByYear = {};
    years.forEach((y, i) => {
      _balByYear[y] = Object.fromEntries((bals[i]?.rows || []).map((r) => [r.id, r]));
    });
  };
  const loadBalances = async () => { _balances = await H.api(`/api/hr/leave-balances?year=${_year}`); };
  // The caller's own row for the "My Leave Balance" strip — fetched as
  // employeeId=me so an Admin gets themselves too, not the company grid that
  // their unscoped read returns ("admin ka my leave cards nahi dikh rahe").
  let _myBalances = null;
  const loadMyBalances = async () => { _myBalances = await H.api(`/api/hr/leave-balances?year=${_year}&employeeId=me`); };
  const loadHolidays = async () => { _holidays = await H.api(`/api/hr/holidays?year=${_year}`) || []; };

  /* ── Shell ────────────────────────────────────────────────────────── */

  function render() {
    const el = document.getElementById('main-content');
    if (!el) return;
    const admin = H.isAdmin();
    const activeLeaves = _leaves.filter((l) => !l.employee_inactive);
    const inactiveCount = _leaves.length - activeLeaves.length;

    const TABS = [{ key: 'requests', label: 'Requests', count: activeLeaves.length }];
    if (admin || inactiveCount) TABS.push({ key: 'inactive', label: 'Inactive Employees', count: inactiveCount });
    if (admin) TABS.push({ key: 'balances', label: 'Balances' });
    TABS.push({ key: 'holidays', label: 'Holiday Calendar', count: _holidays.length });
    if (admin) TABS.push({ key: 'types', label: 'Leave Types', count: _types.length });

    el.innerHTML = `
      <div class="animate-fade-in">
        <style>
          @media (max-width: 767px) {
            .hrl-filt { grid-template-columns:repeat(2,minmax(0,1fr)) !important; padding:12px !important; gap:10px !important; }
            .hrl-filt > div:last-child:nth-child(odd) { grid-column:1 / -1; }
            .hrl-filt button { min-height:40px; }
            .hrl-filt-bal { grid-template-columns:minmax(0,1fr) !important; }
            .hrl-hol-grid { grid-template-columns:minmax(0,1fr) !important; gap:10px !important; }
            .hrl-hol-grid .hrl-hol-del { min-height:34px; }
            .hrl-type-bar > button { width:100%; min-height:40px; justify-content:center; }
            .hr-tbl-sticky td:first-child > div { white-space:normal; }
          }
        </style>
        ${H.header('Leave Management',
          admin ? 'Requests, approvals, balances and the holiday calendar' : 'Apply for leave and track your balance',
          (admin ? `<button id="hrl-import" class="btn-secondary btn-sm">Upload CSV</button>` : '')
          + `<button id="hrl-apply" class="btn-primary btn-sm">+ Apply for Leave</button>`)}
        ${H.tabs('hrl', TABS, _tab)}
        <div id="hrl-body">${body(admin)}</div>
      </div>`;

    document.querySelectorAll('[data-hrl-tab]').forEach((b) => b.addEventListener('click', async () => {
      _tab = b.dataset.hrlTab;
      if (_focus) { _focus = null; _statusFilter = 'All'; }
      const box = document.getElementById('hrl-body');
      if (box) box.innerHTML = H.spinner();
      try {
        if (_tab === 'balances' && !_balances) await loadBalances();
        if (_tab === 'holidays' && !_holidays.length) await loadHolidays();
      } catch (e) { H.fail(e); }
      render();
    }));
    bindBody();
  }

  function body(admin) {
    if (_tab === 'requests' || _tab === 'inactive') return requestsView(admin);
    if (_tab === 'balances') return balancesView();
    if (_tab === 'holidays') return holidaysView(admin);
    return typesView();
  }

  async function openFocus(id, name, code, year) {
    // An approver's list holds only the requests addressed to them, so the
    // employee's other approved leaves are fetched and added, view-only.
    let past = [];
    try { past = await H.api(`/api/hr/leave-balances/history?year=${year}&employeeId=${encodeURIComponent(id)}`) || []; }
    catch (e) { H.fail(e); return; }
    const have = new Set(_leaves.map((l) => l.id));
    _focus = { id, name, code, year,
      extra: past.filter((l) => !have.has(l.id)).map((l) => ({ ...l, employee_id: id, employee_name: name, status: 'Approved', viewOnly: true })) };
    _tab = 'requests';
    _statusFilter = 'Approved';
    render();
    // The click may have come from far down the list.
    document.getElementById('hrl-focus-bar')?.scrollIntoView({ block: 'center' });
  }

  function focusBar() {
    const f = _focus;
    const t = _types.find((x) => x.code === f.code) || {};
    const own = (_myBalances?.rows || [])[0];
    const c = (_balByYear[f.year]?.[f.id] || (own?.id === f.id ? own : null))?.cells?.[f.code] || {};
    const listed = focusLeaves().filter((l) => statusIs(l, 'Approved')).reduce((s, l) => s + H.num(l.total_days), 0);
    const entitled = H.num(c.opening) + H.num(c.accrued);
    const undated = Math.round((H.num(c.used) - listed) * 100) / 100;
    const figures = entitled
      ? `<b>${entitled}</b> total · <b>${H.num(c.used)}</b> used · <b>${H.num(c.balance)}</b> left`
      : `<b>${listed}</b> day(s) taken`;
    return `<div id="hrl-focus-bar" style="background:var(--color-primary-light);border:1px solid #bfdbfe;border-radius:12px;padding:12px 15px;margin-bottom:12px;
         display:flex;flex-wrap:wrap;gap:10px;align-items:center;justify-content:space-between;">
      <div style="min-width:0;">
        <div style="font-size:14px;font-weight:700;color:#0f172a;">${H.esc(f.code)}${t.name ? ' — ' + H.esc(t.name) : ''} · ${H.esc(f.name)} · ${H.esc(f.year)}</div>
        <div style="font-size:12.5px;color:#334155;margin-top:3px;">${figures}</div>
        ${entitled && undated > 0 ? `<div style="font-size:11.5px;color:#92400e;margin-top:3px;">
          ${undated} used day(s) were entered as a total (old office leave sheet or HR adjustment), so there are no dates for them.</div>` : ''}
      </div>
      <button id="hrl-unfocus" class="btn-secondary btn-sm">Show all leaves</button>
    </div>`;
  }

  /* ── Requests ─────────────────────────────────────────────────────── */

  /* Everyone's own entitlements, as a strip of cards above the requests —
     Admin included, since an Admin takes leave too. The company-wide grid on
     the Balances tab is an HR tool and stays behind requireAdmin; this is the
     one number every employee actually wants — how much leave they have
     left — and it is their own row (employeeId=me), which the server scopes
     for them. Blank when the login has no employee record to read from. */
  function myBalanceStrip() {
    const row = (_myBalances?.rows || [])[0];
    if (!row) {
      // Loaded fine but no employee row answers to this login. Admins run the
      // company grid from the Balances tab and may legitimately have no record;
      // for everyone else a silent blank looked like a bug ("meri leaves nahi
      // dikh rahi"), so say what is missing and who fixes it.
      if (!_myBalances || H.isAdmin()) return '';
      return `<div style="margin-bottom:16px;background:#fffbeb;border:1px solid #fde68a;border-radius:11px;padding:11px 14px;font-size:12.5px;color:#92400e;">
        <b>Leave balance not available.</b> Your login is not linked to an employee record yet.
        Ask HR to open <b>HR → Employees</b>, edit your record and set <b>Login Account</b> to your login
        (or use <b>Link Logins</b>).
      </div>`;
    }
    const types = _myBalances.types || [];
    return `<div style="margin-bottom:16px;">
      <style>
        /* Fixed 4-up grid ("Leave management ko 4 column mai kro") with a
           mobile fallback — a rigid 4-up would be too cramped on a phone. */
        .hrl-balance-grid { display:grid; grid-template-columns:repeat(4,minmax(0,1fr)); gap:10px; }
        @media (max-width:640px) { .hrl-balance-grid { grid-template-columns:repeat(2,minmax(0,1fr)); } }
      </style>
      <div style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.07em;
           color:var(--color-primary);margin-bottom:9px;">My Leave Balance — ${_myBalances.year}</div>
      <div class="hrl-balance-grid">
        ${types.map((t) => {
          const c = row.cells[t.code] || { opening: 0, accrued: 0, used: 0, balance: 0 };
          const entitled = H.num(c.opening) + H.num(c.accrued);
          const left = H.num(c.balance);
          // An unpaid type has no entitlement to run down, so showing it a
          // "balance" would be misleading — it reports what has been taken.
          const unpaid = !H.num(t.paid);
          const tone = unpaid ? '#64748b' : (left > 0 ? '#15803d' : '#b91c1c');
          const on = _focus && _focus.id === row.id && _focus.code === t.code && String(_focus.year) === String(_myBalances.year);
          return `<button type="button" class="hrl-focus" data-id="${H.esc(row.id)}" data-name="${H.esc(row.name)}" data-code="${H.esc(t.code)}" data-year="${H.esc(_myBalances.year)}"
            title="See the dates of your ${H.esc(t.code)}"
            style="display:block;width:100%;text-align:left;font:inherit;cursor:pointer;background:#fff;border:1px solid ${on ? 'var(--color-primary)' : '#e2e8f0'};border-radius:11px;padding:12px 14px;">
            <div style="display:flex;align-items:baseline;justify-content:space-between;gap:8px;">
              <span style="font-size:12px;font-weight:700;color:#0f172a;">${H.esc(t.code)}</span>
              <span style="font-size:10px;color:#94a3b8;">${H.esc(t.name)}</span>
            </div>
            <div style="font-size:22px;font-weight:700;color:${tone};margin-top:4px;letter-spacing:-.02em;">
              ${unpaid ? H.num(c.used) : left}</div>
            <div style="font-size:10.5px;color:#94a3b8;margin-top:1px;">
              ${unpaid ? 'days taken' : `left of ${entitled} · ${H.num(c.used)} used`}</div>
            <div style="font-size:10.5px;color:var(--color-primary);font-weight:600;margin-top:5px;">See dates</div>
          </button>`;
        }).join('')}
      </div>
    </div>`;
  }

  /* What was left after this leave — the server works it out row by row, so
     one person's CL reads 3, 2, 1 down the dates. A waiting request shows
     what is left today; rejected and cancelled ones took nothing. */
  function balanceLeft(l) {
    const code = l.leave_type || 'CL';
    if (code === 'LWP') return '<span style="color:#94a3b8;">Unpaid</span>';
    if (l.balance_left == null) return '—';
    const quota = H.num(l.balance_quota), left = H.num(l.balance_left);
    // A type with no quota (EL) has nothing to run down — say what was taken.
    const text = quota ? `${left} ${H.esc(code)} left` : `${H.num(l.balance_used)} ${H.esc(code)} taken`;
    const colour = quota && left <= 0 ? '#b91c1c' : '#0f172a';
    const year = String(l.from_date || '').slice(0, 4);
    // Only somebody whose balances this login can read opens their dates.
    if (!_balByYear[year]?.[l.employee_id]) return `<span style="font-weight:600;color:${colour};white-space:nowrap;">${text}</span>`;
    return `<button type="button" class="hrl-focus" data-id="${H.esc(l.employee_id)}" data-name="${H.esc(l.employee_name || l.user_name || '')}" data-code="${H.esc(code)}" data-year="${H.esc(year)}"
        title="See every ${H.esc(code)} taken in ${H.esc(year)}" style="background:none;border:none;padding:0;cursor:pointer;font:inherit;font-weight:600;color:${colour};white-space:nowrap;text-decoration:underline dotted;text-underline-offset:3px;">${text}</button>`;
  }

  function periodText(l) {
    const from = String(l.from_date || '').slice(0, 10), to = String(l.to_date || '').slice(0, 10);
    return H.fmtDate(from) + (to && to !== from ? ` – ${H.fmtDate(to)}` : '');
  }
  function daysText(l) {
    if (l.half_day && l.half_day !== 'full') return `Half day (${l.half_day} half)`;
    const n = H.num(l.total_days);
    return `${n} ${n === 1 ? 'day' : 'days'}`;
  }

  // One click per status, each with its count — in place of a dropdown and
  // the separate "waiting on a decision" banner.
  function statusChips(list) {
    return `<div style="display:flex;flex-wrap:wrap;gap:7px;margin-bottom:12px;">
      ${['All', ...STATUSES].map((s) => {
        const n = list.filter((l) => statusIs(l, s)).length;
        const on = s === _statusFilter;
        if (s === 'Cancelled' && !n && !on) return '';
        const waiting = s === 'Pending' && n && !on;
        return `<button type="button" class="hrl-status" data-status="${s}" aria-pressed="${on}"
          style="cursor:pointer;border-radius:999px;padding:6px 14px;font:inherit;font-size:12.5px;font-weight:600;
          border:1.5px solid ${on ? 'var(--color-primary)' : (waiting ? '#fcd34d' : '#e2e8f0')};
          background:${on ? 'var(--color-primary)' : (waiting ? '#fffbeb' : '#fff')};
          color:${on ? '#fff' : (waiting ? '#92400e' : '#475569')};">${s} (${n})</button>`;
      }).join('')}
    </div>`;
  }

  function requestsView(admin) {
    const typeName = (code) => (_types.find((t) => t.code === code) || {}).name || '';
    const matching = filteredLeaves(true);
    // Whatever still needs a decision comes first; the rest keep their order.
    const isPending = (l) => (statusIs(l, 'Pending') ? 0 : 1);
    const shown = filteredLeaves().sort((a, b) => isPending(a) - isPending(b));
    const rows = shown.map((l) => {
      const actions = admin && !l.viewOnly
        ? `<div style="display:flex;gap:5px;white-space:nowrap;">
             ${statusIs(l, 'Pending') ? `<button class="btn-success btn-xs hrl-ok" data-id="${H.esc(l.id)}">Approve</button>
                          <button class="btn-danger btn-xs hrl-no" data-id="${H.esc(l.id)}">Reject</button>`
                       : `<button class="btn-ghost btn-xs hrl-reopen" data-id="${H.esc(l.id)}">Change</button>`}
           </div>`
        : '';
      return [
        `<div style="font-weight:600;color:#0f172a;">${H.esc(l.employee_name || l.user_name || '—')}</div>
         <div style="font-size:10.5px;color:#94a3b8;">${H.esc(l.employee_id || '—')}${l.department ? ' · ' + H.esc(l.department) : ''}</div>`,
        `<div style="font-weight:600;color:#0f172a;">${periodText(l)}</div>
         <div style="font-size:11.5px;color:#64748b;">${H.esc(daysText(l))} · ${H.esc([l.leave_type, typeName(l.leave_type)].filter(Boolean).join(' — ') || 'Leave')}</div>`,
        `<div style="max-width:320px;">${H.esc(l.reason || '—')}</div>`,
        H.statusPill(l.status),
        balanceLeft(l),
        actions,
      ];
    });

    // An employee's own list does not need a column repeating their own name,
    // and has nothing to approve — so it drops the first and last columns.
    // m: how each column reads as a card on a phone (see H.table).
    const cols = [{ label: 'Employee', m: 'title' }, { label: 'Leave', m: admin ? undefined : 'title' },
      'Reason', 'Status', 'Balance Left'];
    if (admin) cols.push({ label: 'Action', nowrap: true, m: 'actions' });
    const shownCols = admin ? cols : cols.slice(1);
    const shownRows = rows.map((r) => (admin ? r : r.slice(1, 5)));
    const thisYear = new Date().getFullYear();
    const years = H.yearList().map((y) => ({ value: y, label: y === thisYear ? `${y} + upcoming` : String(y) }));
    const extra = [_typeFilter !== 'All', _fromFilter, _toFilter].filter(Boolean).length;

    return `
      ${_tab === 'inactive' ? `<div style="font-size:12px;color:#64748b;margin-bottom:11px;">
        Leave of employees who are inactive — login switched off on the Users page, or employee record not Active.
        They are kept here, out of Requests.</div>` : myBalanceStrip()}
      ${_focus ? focusBar() : ''}
      ${statusChips(matching)}
      ${_focus ? '' : `<div class="hrl-filt" style="background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:13px 15px;margin-bottom:14px;
           display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:11px;align-items:end;">
        ${admin ? H.field('hrl-f-search', 'Employee', _searchFilter, { placeholder: 'Name or code' }) : ''}
        ${H.select('hrl-f-year', 'Year', _year, years)}
        ${_moreFilters ? `
          ${H.select('hrl-f-type', 'Type', _typeFilter, ['All', ...(_types.length ? _types.map((t) => t.code) : ['PL', 'CL', 'SL', 'EL', 'LWP'])])}
          ${H.field('hrl-f-from', 'From', _fromFilter, { type: 'date' })}
          ${H.field('hrl-f-to', 'To', _toFilter, { type: 'date' })}` : ''}
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button id="hrl-more" class="btn-ghost btn-sm" aria-expanded="${_moreFilters}">${_moreFilters ? (extra ? 'Clear extra filters' : 'Fewer filters') : 'More filters'}</button>
          <button id="hrl-export" class="btn-secondary btn-sm">Export CSV</button>
        </div>
      </div>`}
      ${H.table(shownCols, shownRows,
        { empty: _tab === 'inactive' ? 'No leave of inactive employees for these filters'
            : (admin ? 'No leave requests for these filters' : 'You have not applied for any leave in this period'), cards: true,
          page: { key: _tab === 'inactive' ? 'hr-leave-inactive' : 'hr-leave-requests', sig: [_focus && [_focus.id, _focus.code, _focus.year].join('|'), _searchFilter, _typeFilter, _statusFilter, _year, _fromFilter, _toFilter], onPage: render } })}`;
  }


  /* ── Balances ─────────────────────────────────────────────────────── */

  function balancesView() {
    if (!_balances) return H.spinner();
    // "sirf 4 hi column chahiye PL,CL,SL,EL" — one column per PAID leave
    // type (the data-driven equivalent of "PL/CL/SL/EL", robust to the
    // master's type list changing) showing just the balance left, not the
    // Entitled/Used/Left triple that used to make this table 15+ columns
    // wide. LWP (unpaid) is dropped from this grid the same way it's
    // singled out elsewhere (see the `unpaid` check in myBalanceStrip) —
    // entitled/used are still one hover away via the cell's title.
    const types = (_balances.types || []).filter((t) => H.num(t.paid));
    const rows = (_balances.rows || []).map((r) => [
      `<div style="font-weight:600;color:#0f172a;">${H.esc(r.name)}</div>
       <div style="font-size:10.5px;color:#94a3b8;">${H.esc(r.id)} · ${H.esc(r.department || '—')}</div>`,
      ...types.map((t) => {
        const c = r.cells[t.code] || { accrued: 0, used: 0, balance: 0 };
        const entitled = H.num(c.opening) + H.num(c.accrued);
        const low = c.balance <= 0;
        return `<button type="button" class="hrl-balhist" data-id="${H.esc(r.id)}" data-name="${H.esc(r.name)}" data-code="${H.esc(t.code)}"
          title="${entitled} entitled, ${H.num(c.used)} used — click to see the dates"
          style="background:none;border:none;padding:0;cursor:pointer;font:inherit;font-weight:700;text-decoration:underline dotted;text-underline-offset:3px;color:${low ? '#b91c1c' : '#15803d'};">${H.num(c.balance)}</button>`;
      }),
      `<button class="btn-ghost btn-xs hrl-editbal" data-id="${H.esc(r.id)}" data-name="${H.esc(r.name)}">Adjust</button>`,
    ]);

    const cols = ['Employee', ...types.map((t) => ({ label: t.code, align: 'right' })), { label: '', nowrap: true }];

    return `
      <div class="hrl-filt hrl-filt-bal" style="background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:13px 15px;margin-bottom:14px;
           display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:11px;align-items:end;">
        ${H.select('hrl-b-year', 'Year', _year, H.yearList())}
        <div><button id="hrl-carry" class="btn-secondary btn-sm" style="width:100%;">Carry Forward from ${_year - 1}</button></div>
        <div><button id="hrl-loadsheet" class="btn-secondary btn-sm" style="width:100%;">Load 2026 from Leave Sheet</button></div>
        <div><button id="hrl-bal-export" class="btn-secondary btn-sm" style="width:100%;">Export CSV</button></div>
      </div>
      <div style="font-size:12px;color:#94a3b8;margin-bottom:11px;">
        Entitled is the year's quota plus anything carried forward. Balance moves only when a request is approved.
      </div>
      ${H.table(cols, rows, { empty: 'No active employees', maxHeight: '62vh', sticky: true })}`;
  }

  /* ── Holiday calendar ─────────────────────────────────────────────── */

  function holidaysView(admin) {
    const byMonth = {};
    for (const h of _holidays) {
      const m = Number(String(h.date).slice(5, 7)) - 1;
      (byMonth[m] ||= []).push(h);
    }
    const today = H.todayISO();
    const cards = H.MONTHS.map((name, i) => {
      const list = byMonth[i] || [];
      if (!list.length) return '';
      return `<div style="background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:14px 16px;">
        <div style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.07em;color:var(--color-primary);margin-bottom:9px;">
          ${H.esc(name)} ${_year}</div>
        ${list.map((h) => {
          const past = h.date < today;
          return `<div style="display:flex;align-items:center;gap:10px;padding:6px 0;border-bottom:1px dotted #e2e8f0;opacity:${past ? '.55' : '1'};">
            <div style="width:38px;text-align:center;flex-shrink:0;">
              <div style="font-size:15px;font-weight:700;color:#0f172a;line-height:1;">${String(h.date).slice(8)}</div>
              <div style="font-size:9px;color:#94a3b8;font-weight:600;">${['SUN','MON','TUE','WED','THU','FRI','SAT'][new Date(h.date + 'T00:00:00Z').getUTCDay()]}</div>
            </div>
            <div style="flex:1;min-width:0;">
              <div style="font-size:13px;font-weight:600;color:#0f172a;">${H.esc(h.name)}</div>
              <div style="font-size:10.5px;color:#94a3b8;">${H.esc(h.type || 'Public')}${h.branch && h.branch !== 'All' ? ' · ' + H.esc(h.branch) : ''}</div>
            </div>
            ${admin ? `<button class="btn-ghost btn-xs hrl-hol-del" data-id="${H.esc(h.id)}" style="color:#b91c1c;">Remove</button>` : ''}
          </div>`;
        }).join('')}
      </div>`;
    }).filter(Boolean).join('');

    return `
      <div class="hrl-filt" style="background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:13px 15px;margin-bottom:14px;
           display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:11px;align-items:end;">
        ${H.select('hrl-h-year', 'Year', _year, H.yearList())}
        ${admin ? '<div><button id="hrl-hol-add" class="btn-primary btn-sm" style="width:100%;">+ Add Holiday</button></div>' : ''}
      </div>
      ${cards
        ? `<div class="hrl-hol-grid" style="display:grid;grid-template-columns:repeat(auto-fill,minmax(280px,1fr));gap:13px;">${cards}</div>`
        : H.empty(`No holidays listed for ${_year}`, 'Add the year’s calendar so leave counting and the muster roll know which days are off.')}`;
  }

  /* ── Leave types ──────────────────────────────────────────────────── */

  function typesView() {
    const rows = _types.map((t) => [
      `<b>${H.esc(t.code)}</b>`,
      H.esc(t.name),
      H.num(t.annual_quota),
      H.num(t.paid) ? H.pill('Paid', 'success') : H.pill('Unpaid', 'danger'),
      H.num(t.carry_forward) ? `Yes, up to ${H.num(t.max_carry) || '∞'}` : 'Lapses',
      `<button class="btn-ghost btn-xs hrl-type-edit" data-code="${H.esc(t.code)}">Edit</button>`,
    ]);
    return `
      <div class="hrl-type-bar" style="margin-bottom:13px;"><button id="hrl-type-add" class="btn-primary btn-sm">+ Add Leave Type</button></div>
      ${H.table([{ label: 'Code', m: 'title' }, 'Name', { label: 'Annual Quota', align: 'right' }, 'Pay', 'Carry Forward',
        { label: '', nowrap: true, m: 'actions' }], rows, { cards: true })}
      <div style="font-size:12px;color:#94a3b8;margin-top:11px;line-height:1.55;">
        An unpaid type is what payroll treats as loss of pay — LWP exists for exactly that. Changing a quota
        affects balances created from now on; existing balances are adjusted from the Balances tab.
      </div>`;
  }

  /* ── Events ───────────────────────────────────────────────────────── */

  function bindBody() {
    const on = (id, ev, fn) => document.getElementById(id)?.addEventListener(ev, fn);
    const reload = async (fn) => {
      const box = document.getElementById('hrl-body');
      if (box) box.innerHTML = H.spinner();
      try { await fn(); } catch (e) { H.fail(e); }
      render();
    };

    on('hrl-apply', 'click', openApply);
    on('hrl-import', 'click', importLeaves);
    document.querySelectorAll('.hrl-status').forEach((b) => b.addEventListener('click', () => { _statusFilter = b.dataset.status; render(); }));
    document.querySelectorAll('.hrl-focus').forEach((b) => b.addEventListener('click', () =>
      openFocus(b.dataset.id, b.dataset.name, b.dataset.code, b.dataset.year)));
    on('hrl-unfocus', 'click', () => { _focus = null; _statusFilter = 'All'; render(); });
    // Folding the extra filters away also clears them — a hidden filter that
    // still narrows the list looks like missing leave.
    on('hrl-more', 'click', () => {
      _moreFilters = !_moreFilters;
      if (!_moreFilters) { _typeFilter = 'All'; _fromFilter = ''; _toFilter = ''; }
      render();
    });
    on('hrl-f-type', 'change', (e) => { _typeFilter = e.target.value; render(); });
    on('hrl-f-from', 'change', (e) => { _fromFilter = e.target.value; render(); });
    on('hrl-f-to', 'change', (e) => { _toFilter = e.target.value; render(); });
    // Re-rendering on every key would drop the cursor out of the box, so the
    // search applies on Enter or when the box is left.
    on('hrl-f-search', 'change', (e) => { _searchFilter = e.target.value; render(); });
    // An employee's balance strip sits on the Requests tab, so changing the
    // year has to refetch it here too — not only on the admin Balances tab.
    on('hrl-f-year', 'change', (e) => {
      _year = Number(e.target.value);
      _balances = null;
      _holidays = [];
      reload(async () => {
        await loadRequests();
        await loadMyBalances();
      });
    });
    on('hrl-b-year', 'change', (e) => { _year = Number(e.target.value); reload(loadBalances); });
    on('hrl-h-year', 'change', (e) => { _year = Number(e.target.value); reload(loadHolidays); });
    on('hrl-export', 'click', exportRequests);
    on('hrl-bal-export', 'click', exportBalances);
    on('hrl-carry', 'click', carryForward);
    on('hrl-loadsheet', 'click', loadFromSheet);
    on('hrl-hol-add', 'click', openHoliday);
    on('hrl-type-add', 'click', () => openType(null));

    document.querySelectorAll('.hrl-ok').forEach((b) => b.addEventListener('click', () => decide(b.dataset.id, 'Approved')));
    document.querySelectorAll('.hrl-no').forEach((b) => b.addEventListener('click', () => decide(b.dataset.id, 'Rejected')));
    document.querySelectorAll('.hrl-reopen').forEach((b) => b.addEventListener('click', () => openDecision(b.dataset.id)));
    document.querySelectorAll('.hrl-editbal').forEach((b) => b.addEventListener('click', () => openBalance(b.dataset.id, b.dataset.name)));
    document.querySelectorAll('.hrl-balhist').forEach((b) => b.addEventListener('click', () => openBalanceHistory(b.dataset.id, b.dataset.name, b.dataset.code)));
    document.querySelectorAll('.hrl-type-edit').forEach((b) => b.addEventListener('click', () => openType(_types.find((t) => t.code === b.dataset.code))));
    document.querySelectorAll('.hrl-hol-del').forEach((b) => b.addEventListener('click', async () => {
      if (!await Utils.showConfirm('Remove this holiday from the calendar?', { title: 'Remove Holiday', confirmText: 'Remove', danger: true })) return;
      try { await H.del('/api/hr/holidays?id=' + encodeURIComponent(b.dataset.id)); await loadHolidays(); render(); }
      catch (e) { H.fail(e); }
    }));
  }

  async function decide(id, status) {
    try {
      const r = await H.patch('/api/hr/leaves', { id, status });
      Object.keys(_balCache).forEach((k) => delete _balCache[k]);
      H.toast(status === 'Approved'
        ? `Approved${r.balanceAfter != null ? ` — ${r.balanceAfter} ${r.code || ''} day(s) left for ${r.year || ''}` : ''}`
        : 'Request rejected');
      await loadRequests();
      _balances = null;
      render();
    } catch (e) { H.fail(e); }
  }

  // Changing an already-decided request. Worth a dialog rather than a
  // straight button, because reversing an approval hands the days back.
  function openDecision(id) {
    const l = _leaves.find((x) => x.id === id);
    const body = H.grid(`
      ${H.select('hrld-status', 'Status', l?.status || 'Approved', STATUSES)}
      ${H.field('hrld-comments', 'Comment', l?.approver_comments || '', { span: 2 })}
      <div style="grid-column:1/-1;font-size:12px;color:#64748b;line-height:1.55;background:#f8fafc;
           border:1px solid #e2e8f0;border-radius:9px;padding:10px 12px;">
        Moving away from Approved returns the ${H.num(l?.total_days)} day(s) to the employee's balance;
        moving back to Approved books them again.
      </div>`);
    H.openModal({
      id: 'hrld', title: 'Change Decision', subtitle: `${l?.employee_name || ''} · ${l?.leave_type || ''}`,
      width: 480, bodyHTML: body, confirmText: 'Save',
      onConfirm: async () => {
        await H.patch('/api/hr/leaves', { id, status: H.val('hrld-status'), comments: H.val('hrld-comments') });
        H.closeModal('hrld');
        H.toast('Decision updated');
        await loadRequests();
        _balances = null;
        render();
      },
    });
  }

  // onDone fires after a request is submitted, so a caller outside this
  // page (the Dashboard strip) can refresh what it shows.
  /* Balances for the Apply form, cached per employee for as long as the page
     is open. The form is the moment somebody actually needs this number —
     deciding whether to take three days is exactly when "how many have I got"
     matters — so it is on screen there rather than a tab away. */
  const _balCache = {};
  async function balancesFor(employeeId, year) {
    const key = `${employeeId || 'me'}|${year}`;
    if (_balCache[key]) return _balCache[key];
    const url = `/api/hr/leave-balances?year=${year}`
      + (employeeId ? `&employeeId=${encodeURIComponent(employeeId)}` : '');
    const data = await H.api(url).catch(() => null);
    // The server scopes a non-admin to themselves and ignores the id, so the
    // single row that comes back is the right one either way.
    const row = (data && data.rows || [])[0] || null;
    _balCache[key] = row;
    return row;
  }

  /* Leave types for the Apply form. Unpaid leave (LWP) is always offered —
     even if the types table on a database lacks the row — and is labelled in
     plain words, since "Leave Without Pay" was being missed (15 Dec 2026). */
  function applyTypeOptions() {
    const list = _types.slice();
    if (!list.some((t) => String(t.code).toUpperCase() === 'LWP')) list.push({ code: 'LWP', name: 'Leave Without Pay' });
    return list.map((t) => ({
      value: t.code,
      label: String(t.code).toUpperCase() === 'LWP' ? 'LWP — Unpaid Leave (Leave Without Pay)' : `${t.code} — ${t.name}`,
    }));
  }

  /* PL rules (15 Dec 2026): at least 3 days, applied at least 14 days
     before it starts. No emergency exception — EL is its own leave type. */
  const PL_MIN_DAYS = 3, PL_NOTICE_DAYS = 14;
  function plRuleError(fromISO, days) {
    if (days < PL_MIN_DAYS) return `Privilege Leave must be for at least ${PL_MIN_DAYS} days.`;
    const earliest = new Date(H.todayISO() + 'T00:00:00Z');
    earliest.setUTCDate(earliest.getUTCDate() + PL_NOTICE_DAYS);
    const e = earliest.toISOString().slice(0, 10);
    if (fromISO && fromISO < e) return `Privilege Leave must be applied at least ${PL_NOTICE_DAYS} days in advance — earliest start date today is ${e.split('-').reverse().join('-')}.`;
    return '';
  }
  function requestedDaysFor(p) {
    if (p.half_day && p.half_day !== 'full') return 0.5;
    return Math.max(0, Math.round((new Date(p.to_date) - new Date(p.from_date)) / 864e5) + 1);
  }

  function openApply(onDone) {
    const admin = H.isAdmin();
    // Active record AND login not switched off on the Users page.
    const emps = (_masters.employees || []).filter((e) => e.status === 'Active' && Number(e.login_active ?? 1) !== 0)
      .map((e) => ({ value: e.id, label: `${e.name} (${e.id})` }));
    // A non-admin applies for themselves; the server takes the employee from
    // the session, so the picker is only shown to HR applying on someone's behalf.
    const body = H.grid(`
      ${admin ? H.select('hrla-emp', 'Employee', '', emps, { placeholder: 'Select employee…', required: true, span: 2 }) : ''}
      ${H.select('hrla-type', 'Leave Type', 'CL', applyTypeOptions(), { required: true })}
      ${H.select('hrla-half', 'Duration', 'full',
        [{ value: 'full', label: 'Full day(s)' }, { value: 'first', label: 'Half day — first half' }, { value: 'second', label: 'Half day — second half' }])}
      ${H.field('hrla-from', 'From', H.todayISO(), { type: 'date', required: true })}
      ${H.field('hrla-to', 'To', H.todayISO(), { type: 'date', required: true })}
      <!-- Worked out from the dates rather than typed. It was a line of small
           grey text under the form; the number people are actually deciding on
           deserves to be a field they can see while they pick the dates. -->
      <div style="grid-column:1/-1;">
        <label style="${H.LABEL}">How Many Days</label>
        <div id="hrla-days" style="${H.CONTROL}background:#f8fafc;display:flex;align-items:baseline;gap:8px;
             font-weight:700;color:#0f172a;">—</div>
      </div>
      ${H.select('hrla-backup', 'Backup Person', '',
        emps, { placeholder: 'Who covers your work — optional', span: 2,
                hint: 'Shown on the dashboard next to your name while you are away' })}
      <div id="hrla-pl-note" style="grid-column:1/-1;display:none;font-size:12.5px;border-radius:9px;padding:9px 11px;"></div>
      <div id="hrla-lwp-note" style="grid-column:1/-1;display:none;font-size:12.5px;color:#0f172a;
           background:#f1f5f9;border:1px solid #cbd5e1;border-radius:9px;padding:9px 11px;">
        <b>Unpaid Leave</b> — no balance needed; salary is cut for these days.
      </div>
      ${H.textarea('hrla-reason', 'Reason', '', { rows: 3 })}
      <div id="hrla-bal" style="grid-column:1/-1;"></div>
    `);
    H.openModal({
      id: 'hrla', title: 'Apply for Leave', subtitle: 'The balance moves only once this is approved',
      width: 540, bodyHTML: body, confirmText: 'Submit Request',
      onOpen: () => {
        const half = document.getElementById('hrla-half');
        const from = document.getElementById('hrla-from');
        const to = document.getElementById('hrla-to');
        const daysBox = document.getElementById('hrla-days');
        const type = document.getElementById('hrla-type');
        const empSel = document.getElementById('hrla-emp');
        const balBox = document.getElementById('hrla-bal');

        const requestedDays = () => {
          const isHalf = half.value !== 'full';
          if (isHalf) return 0.5;
          return Math.max(0, Math.round((new Date(to.value) - new Date(from.value)) / 864e5) + 1);
        };

        /* Every type's balance, with the one being applied for picked out and
           the effect of this request spelled out under it. Showing all of them
           matters: somebody out of CL can see at a glance that they still have
           PL, which is the actual decision being made here. */
        async function paintBalances() {
          if (!balBox) return;
          // The leave comes out of the year it starts in, so that year's
          // balance is the one to show — not always the current year's.
          const year = Number(String(from.value).slice(0, 4)) || new Date().getFullYear();
          const row = await balancesFor(admin ? (empSel && empSel.value) : null, year);
          // A slower answer for a year picked earlier must not overwrite this one.
          if (year !== (Number(String(from.value).slice(0, 4)) || new Date().getFullYear())) return;
          if (!row) { balBox.innerHTML = ''; return; }
          const code = type ? type.value : '';
          const days = requestedDays();
          const chips = _types.map((t) => {
            const c = row.cells[t.code] || { opening: 0, accrued: 0, used: 0, balance: 0 };
            const unpaid = !H.num(t.paid);
            const left = H.num(c.balance);
            const on = t.code === code;
            const tone = unpaid ? '#64748b' : (left > 0 ? '#15803d' : '#b91c1c');
            return `<div style="flex:1;min-width:78px;text-align:center;padding:7px 6px;border-radius:9px;
                 border:1.5px solid ${on ? 'var(--color-primary)' : '#e2e8f0'};
                 background:${on ? 'var(--color-primary-light)' : '#fff'};">
              <div style="font-size:16px;font-weight:700;color:${tone};line-height:1.1;">
                ${unpaid ? H.num(c.used) : left}</div>
              <div style="font-size:9.5px;font-weight:700;letter-spacing:.05em;color:#94a3b8;margin-top:2px;">
                ${H.esc(t.code)}</div>
            </div>`;
          }).join('');

          let after = '';
          if (code && days) {
            const c = row.cells[code] || { balance: 0 };
            const t = _types.find((x) => x.code === code);
            if (t && !H.num(t.paid)) {
              after = `<div style="font-size:11.5px;color:#64748b;margin-top:7px;">
                ${H.esc(code)} is unpaid — these ${days} day(s) become loss of pay in that month's payroll.</div>`;
            } else {
              const left = H.num(c.balance);
              const remaining = H.num(left - days);
              after = remaining < 0
                ? `<div style="font-size:11.5px;color:#b45309;margin-top:7px;">
                    Only ${left} ${H.esc(code)} left — ${H.num(days - left)} of these ${days} day(s) will be loss of pay.
                    You can still apply.</div>`
                : `<div style="font-size:11.5px;color:#64748b;margin-top:7px;">
                    ${left} ${H.esc(code)} available for ${year} — ${remaining} would remain after this request.</div>`;
            }
          }
          balBox.innerHTML = `
            <div style="font-size:10.5px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;
                 color:#94a3b8;margin-bottom:6px;">Leave Balance ${year} ${row.name ? '\u00b7 ' + H.esc(row.name) : ''}</div>
            <div style="display:flex;gap:7px;flex-wrap:wrap;">${chips}</div>${after}`;
        }

        const sync = () => {
          // A half day is a single date by definition, so the To field follows
          // From and locks rather than silently producing a nonsense span.
          const isHalf = half.value !== 'full';
          if (isHalf) { to.value = from.value; to.readOnly = true; to.style.background = '#f8fafc'; }
          else { to.readOnly = false; to.style.background = '#fff'; }
          if (to.value < from.value) to.value = from.value;
          /* Shown the way the server counts by default: plain calendar days,
             which is how the company's own sheet has always counted them (1–10
             April is 10 days, Sundays included). Turning on
             hr_leave_exclude_holidays makes the server skip week-offs and the
             holiday calendar, and its figure is the one that gets stored — so
             the field says which rule it used rather than quietly disagreeing. */
          const days = requestedDays();
          if (daysBox) {
            // The gap is a real element rather than trusting whitespace between
            // two spans in a template — the first version rendered "1day".
            daysBox.innerHTML = days
              ? `<span style="font-size:17px;">${days}</span>`
                + `<span style="font-size:12px;font-weight:500;color:#64748b;">`
                + `&nbsp;${days === 1 ? 'day' : 'days'}`
                + `${half.value === 'full' ? '&nbsp;· counted as calendar days' : '&nbsp;· half day'}</span>`
              : `<span style="font-size:12.5px;font-weight:500;color:#b45309;">Pick both dates</span>`;
          }
          // PL rules, shown before submit: green when met, red when not.
          const plNote = document.getElementById('hrla-pl-note');
          const plErr = type.value === 'PL' ? plRuleError(from.value, days) : '';
          // A PL that breaks the rules cannot be submitted at all — the
          // Submit button greys out until the dates or the type are fixed.
          ['hrla-ok', 'hrla-ok-top'].forEach((bid) => {
            const btn = document.getElementById(bid);
            if (!btn) return;
            btn.disabled = !!plErr;
            btn.style.opacity = plErr ? '.45' : '';
            btn.style.cursor = plErr ? 'not-allowed' : '';
            btn.title = plErr || '';
          });
          if (plNote) {
            const isPl = type.value === 'PL';
            plNote.style.display = isPl ? 'block' : 'none';
            if (isPl) {
              const err = plErr;
              plNote.style.background = err ? '#fef2f2' : '#f0fdf4';
              plNote.style.border = `1px solid ${err ? '#fecaca' : '#bbf7d0'}`;
              plNote.style.color = err ? '#b91c1c' : '#166534';
              plNote.innerHTML = err
                ? `<b>Cannot apply:</b> ${H.esc(err)}`
                : `<b>Privilege Leave</b> — minimum ${PL_MIN_DAYS} days, applied at least ${PL_NOTICE_DAYS} days in advance.`;
            }
          }
          const lwpNote = document.getElementById('hrla-lwp-note');
          if (lwpNote) lwpNote.style.display = type.value === 'LWP' ? 'block' : 'none';
          paintBalances();
        };
        [half, from, to, type, empSel].forEach((x) => x && x.addEventListener('change', sync));
        sync();
      },
      onConfirm: async () => {
        const payload = {
          employeeId: admin ? H.val('hrla-emp') : undefined,
          leave_type: H.val('hrla-type'), half_day: H.val('hrla-half'),
          from_date: H.val('hrla-from'), to_date: H.val('hrla-to'), reason: H.val('hrla-reason'),
          // The picker holds employee ids; the row stores the display name, so
          // every screen that lists today's leave can show it without a join.
          backup_name: (() => {
            const v = H.val('hrla-backup');
            const e = (_masters.employees || []).find((x) => x.id === v);
            return e ? e.name : '';
          })(),
        };
        if (admin && !payload.employeeId) { H.toast('Pick an employee', 'error'); throw new Error('validation'); }
        // Blocked here as well as on the server, for everyone — HR included.
        if (payload.leave_type === 'PL') {
          const err = plRuleError(payload.from_date, requestedDaysFor(payload));
          if (err) { H.toast(err, 'error'); throw new Error('validation'); }
        }
        const r = await H.post('/api/hr/leaves', payload);
        // The next open must not show a stale balance.
        Object.keys(_balCache).forEach((k) => delete _balCache[k]);
        H.closeModal('hrla');
        // r.notice says the request was escalated past the usual approver by a
        // department rule; worth reading even when the balance is fine, so it
        // is shown alongside the warning rather than instead of it.
        const line = [r.notice, r.warning].filter(Boolean).join(' ')
          || `Leave requested — ${r.days} day(s)${r.approver ? ` — with ${r.approver}` : ''}`;
        H.toast(line, r.warning ? 'warning' : (r.notice ? 'info' : 'success'));
        if (typeof onDone === 'function') { onDone(); return; }
        await loadRequests();
        render();
      },
    });
  }

  /* Which days make up a balance: every approved leave of that type this
     year, newest first. "Used" can be larger than what is listed — the
     leave sheet loaded in September carried days taken before the ERP, as
     totals with no dates — so that remainder is called out on its own. */
  async function openBalanceHistory(employeeId, name, code) {
    const row = (_balances.rows || []).find((r) => r.id === employeeId);
    const c = row?.cells[code] || { opening: 0, accrued: 0, used: 0, balance: 0 };
    const typeName = ((_balances.types || []).find((t) => t.code === code) || {}).name || code;
    H.openModal({
      id: 'hrlh', title: `${code} taken — ${name}`, subtitle: `${employeeId} · ${_year}`,
      width: 600, hideConfirm: true, cancelText: 'Close', bodyHTML: H.spinner(),
    });
    let list = [];
    try {
      list = (await H.api(`/api/hr/leave-balances/history?year=${_year}&employeeId=${encodeURIComponent(employeeId)}`) || [])
        .filter((l) => (l.leave_type || 'CL') === code);
    } catch (e) {
      H.openModal({
        id: 'hrlh', title: `${code} taken — ${name}`, subtitle: `${employeeId} · ${_year}`, width: 600, hideConfirm: true, cancelText: 'Close',
        bodyHTML: `<div style="color:#b91c1c;">${H.esc(e.message || 'Could not load the leave history')}</div>`,
      });
      return;
    }
    const listed = list.reduce((s, l) => s + H.num(l.total_days), 0);
    const undated = Math.round((H.num(c.used) - listed) * 100) / 100;
    const entitled = H.num(c.opening) + H.num(c.accrued);
    const stat = (label, v, colour) => `<div style="flex:1;min-width:90px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:8px 10px;">
        <div style="font-size:10.5px;color:#64748b;text-transform:uppercase;letter-spacing:.06em;">${label}</div>
        <div style="font-size:18px;font-weight:700;color:${colour};">${H.num(v)}</div></div>`;
    const rowsHtml = list.map((l) => `<tr style="border-top:1px solid #f1f5f9;">
        <td style="padding:7px 8px;white-space:nowrap;">${H.fmtDate(l.from_date)}${l.to_date && l.to_date !== l.from_date ? ` – ${H.fmtDate(l.to_date)}` : ''}</td>
        <td style="padding:7px 8px;text-align:right;white-space:nowrap;">${H.num(l.total_days)}${l.half_day && l.half_day !== 'full' ? ` <span style="font-size:10.5px;color:#b45309;">(${H.esc(l.half_day)} half)</span>` : ''}</td>
        <td style="padding:7px 8px;color:#475569;">${H.esc(l.reason || '—')}</td>
        <td style="padding:7px 8px;color:#94a3b8;font-size:11.5px;">${H.esc(l.decided_by || '')}</td>
      </tr>`).join('');
    const body = `
      <div style="font-size:12px;color:#64748b;margin-bottom:10px;">${H.esc(typeName)}</div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:14px;">
        ${stat('Entitled', entitled, '#0f172a')}${stat('Used', c.used, '#b45309')}${stat('Left', c.balance, H.num(c.balance) <= 0 ? '#b91c1c' : '#15803d')}
      </div>
      ${list.length ? `<div style="overflow-x:auto;"><table style="width:100%;border-collapse:collapse;font-size:12.5px;">
        <thead><tr style="text-align:left;font-size:10.5px;color:#64748b;text-transform:uppercase;letter-spacing:.06em;">
          <th style="padding:6px 8px;">Dates</th><th style="padding:6px 8px;text-align:right;">Days</th><th style="padding:6px 8px;">Reason</th><th style="padding:6px 8px;">Approved by</th>
        </tr></thead><tbody>${rowsHtml}</tbody></table></div>`
        : `<div style="color:#94a3b8;font-size:12.5px;padding:6px 0;">No approved ${H.esc(code)} in the ERP for ${_year}.</div>`}
      ${undated > 0 ? `<div style="margin-top:12px;font-size:12px;color:#92400e;background:#fffbeb;border:1px solid #fde68a;border-radius:8px;padding:8px 10px;">
        ${H.num(undated)} day(s) of the Used figure were taken before the ERP — they came as a total from the office leave sheet, without dates.</div>` : ''}
      ${undated < 0 ? `<div style="margin-top:12px;font-size:12px;color:#92400e;">The listed days add up to more than Used (${H.num(c.used)}) — the balance was adjusted by hand after these were approved.</div>` : ''}`;
    H.openModal({
      id: 'hrlh', title: `${code} taken — ${name}`, subtitle: `${employeeId} · ${_year}`,
      width: 600, hideConfirm: true, cancelText: 'Close', bodyHTML: body,
    });
  }

  function openBalance(employeeId, name) {
    const row = (_balances.rows || []).find((r) => r.id === employeeId);
    const body = H.grid(
      (_balances.types || []).map((t) => {
        const c = row?.cells[t.code] || { opening: 0, accrued: 0, used: 0 };
        return `<div style="grid-column:1/-1;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.07em;
             color:var(--color-primary);padding-top:8px;border-top:1px solid #f1f5f9;">${H.esc(t.code)} — ${H.esc(t.name)}</div>
          ${H.field(`hrlb-${t.code}-opening`, 'Carried Forward', H.num(c.opening), { type: 'number', step: '0.5' })}
          ${H.field(`hrlb-${t.code}-accrued`, 'This Year', H.num(c.accrued), { type: 'number', step: '0.5' })}
          ${H.field(`hrlb-${t.code}-used`, 'Used', H.num(c.used), { type: 'number', step: '0.5' })}`;
      }).join(''), 3);

    H.openModal({
      id: 'hrlb', title: 'Adjust Leave Balance', subtitle: `${name} · ${employeeId} · ${_year}`,
      width: 560, bodyHTML: body, confirmText: 'Save Balances',
      onConfirm: async () => {
        await H.post('/api/hr/leave-balances', {
          year: _year,
          rows: (_balances.types || []).map((t) => ({
            employeeId, code: t.code,
            opening: H.num(H.val(`hrlb-${t.code}-opening`)),
            accrued: H.num(H.val(`hrlb-${t.code}-accrued`)),
            used: H.num(H.val(`hrlb-${t.code}-used`)),
          })),
        });
        H.closeModal('hrlb');
        H.toast('Balances updated');
        await loadBalances();
        render();
      },
    });
  }

  /* The office leave sheet's figures (entitlement and days taken for CL / SL /
     PL, 2026) ship with the app and are loaded once on deploy; this re-runs
     that load, for after HR fixes an employee name that did not match. */
  async function loadFromSheet() {
    const ok = await Utils.showConfirm(
      'This sets 2026 CL, SL and PL for every employee named on the office leave sheet to the sheet\'s figures '
      + '(entitlement and days taken), overwriting any adjustment made here since. Employees whose name on the '
      + 'sheet does not match the employee master are listed afterwards and left untouched.',
      { title: 'Load 2026 from Leave Sheet', confirmText: 'Load' });
    if (!ok) return;
    try {
      const r = await H.post('/api/hr/leave-balances/load-sheet', {});
      const lines = [`Loaded ${r.applied.length} employee${r.applied.length === 1 ? '' : 's'} from the sheet.`];
      if (r.unmatched?.length) lines.push(`\nNo employee record matched: ${r.unmatched.join(', ')}`);
      if (r.ambiguous?.length) lines.push(`\nMore than one record matched: ${r.ambiguous.join(', ')}`);
      await Utils.showConfirm(lines.join('\n'), { title: 'Leave Sheet Loaded', confirmText: 'Done', cancelText: 'Close' });
      _balances = null;
      await loadBalances();
      render();
    } catch (e) { H.fail(e); }
  }

  async function carryForward() {
    const ok = await Utils.showConfirm(
      `This closes ${_year - 1} and opens ${_year}: whatever each employee had left of a carry-forward type is `
      + `brought over as their opening balance (capped at that type's limit), and this year's quota is set fresh. `
      + `Types that lapse are simply reset. Running it again recomputes the same thing.`,
      { title: `Carry Forward ${_year - 1} → ${_year}`, confirmText: 'Carry Forward' });
    if (!ok) return;
    try {
      const r = await H.post('/api/hr/leave-balances/carry-forward', { fromYear: _year - 1 });
      H.toast(`Carried forward into ${r.toYear}`);
      await loadBalances();
      render();
    } catch (e) { H.fail(e); }
  }

  function openHoliday() {
    const body = H.grid(`
      ${H.field('hrlh-date', 'Date', '', { type: 'date', required: true })}
      ${H.select('hrlh-type', 'Type', 'Public', ['Public', 'Company', 'Restricted', 'NonHoliday'])}
      ${H.field('hrlh-name', 'Occasion', '', { required: true, span: 2 })}
      ${H.select('hrlh-branch', 'Applies To Branch', 'All', ['All', ...(_masters.branches || [])])}
      ${H.field('hrlh-notes', 'Note', '')}
    `);
    H.openModal({
      id: 'hrlh', title: 'Add Holiday', subtitle: `Added to the ${_year} calendar`, width: 520, bodyHTML: body,
      onConfirm: async () => {
        if (!H.val('hrlh-date') || !H.val('hrlh-name').trim()) {
          H.toast('Date and occasion are required', 'error');
          throw new Error('validation');
        }
        await H.post('/api/hr/holidays', {
          date: H.val('hrlh-date'), name: H.val('hrlh-name'), type: H.val('hrlh-type'),
          branch: H.val('hrlh-branch'), notes: H.val('hrlh-notes'),
        });
        H.closeModal('hrlh');
        H.toast('Holiday added');
        await loadHolidays();
        render();
      },
    });
  }

  function openType(t) {
    const isNew = !t;
    const body = H.grid(`
      ${H.field('hrlt-code', 'Code', t?.code || '', { required: true, readonly: !isNew, placeholder: 'e.g. ML' })}
      ${H.field('hrlt-name', 'Name', t?.name || '', { required: true })}
      ${H.field('hrlt-annual_quota', 'Annual Quota (days)', H.num(t?.annual_quota), { type: 'number', step: '0.5' })}
      ${H.select('hrlt-paid', 'Pay', H.num(t?.paid ?? 1) ? 'Paid' : 'Unpaid', ['Paid', 'Unpaid'],
        { hint: 'Unpaid types become loss of pay in payroll' })}
      ${H.select('hrlt-carry_forward', 'Carry Forward', H.num(t?.carry_forward) ? 'Yes' : 'No', ['Yes', 'No'])}
      ${H.field('hrlt-max_carry', 'Max Carried Days', H.num(t?.max_carry), { type: 'number', step: '0.5' })}
      ${H.field('hrlt-sort_order', 'Sort Order', H.num(t?.sort_order), { type: 'number' })}
    `);
    H.openModal({
      id: 'hrlt', title: isNew ? 'Add Leave Type' : `Edit ${t.code}`, width: 520, bodyHTML: body,
      onConfirm: async () => {
        const code = H.val('hrlt-code').trim().toUpperCase();
        if (!code) { H.toast('Code is required', 'error'); throw new Error('validation'); }
        await H.post('/api/hr/leave-types', {
          code, name: H.val('hrlt-name') || code,
          annual_quota: H.num(H.val('hrlt-annual_quota')),
          paid: H.val('hrlt-paid') === 'Paid',
          carry_forward: H.val('hrlt-carry_forward') === 'Yes',
          max_carry: H.num(H.val('hrlt-max_carry')),
          sort_order: H.num(H.val('hrlt-sort_order')),
        });
        H.closeModal('hrlt');
        H.toast('Leave type saved');
        _masters = { employees: [], branches: [] };
        await loadMasters();
        render();
      },
    });
  }

  function exportRequests() {
    H.downloadCsv(`Leave ${_tab === 'inactive' ? 'Inactive Employees' : 'Requests'} ${_year}.csv`,
      ['Leave ID', 'Employee Code', 'Employee', 'Type', 'From', 'To', 'Days', 'Half Day', 'Reason', 'Status', 'Balance After'],
      filteredLeaves().map((l) => [l.id, l.employee_id || '', l.employee_name || l.user_name || '', l.leave_type || '',
        l.from_date || '', l.to_date || '', H.num(l.total_days), l.half_day || 'full',
        l.reason || '', l.status || '', /^approved$/i.test(l.status || '') ? (l.balance_left ?? '') : '']));
    H.toast('Leave requests exported');
  }

  function exportBalances() {
    if (!_balances) return;
    const types = _balances.types || [];
    H.downloadCsv(`Leave Balances ${_year}.csv`,
      ['Code', 'Employee', 'Department', ...types.flatMap((t) => [`${t.code} Entitled`, `${t.code} Used`, `${t.code} Left`])],
      (_balances.rows || []).map((r) => [r.id, r.name, r.department || '',
        ...types.flatMap((t) => {
          const c = r.cells[t.code] || {};
          return [H.num(c.opening) + H.num(c.accrued), H.num(c.used), H.num(c.balance)];
        })]));
    H.toast('Balances exported');
  }

  /* Upload leave HR already knows about. Every line lands approved and
     books the balance; nobody is mailed (see /api/hr/leaves/import). */
  function importLeaves() {
    const codes = _types.map((t) => t.code).join(', ') || 'CL, SL, EL, LWP';
    H.csvImport({
      id: 'hrl-imp', title: 'Upload Leave CSV', subtitle: 'Each line is saved as an approved leave',
      endpoint: '/api/hr/leaves/import',
      help: `Columns: <b>Code</b> (or Name), <b>Leave Type</b> (${H.esc(codes)}), <b>From</b>, <b>To</b>,
        and optionally <b>Half Day</b> (First / Second), <b>Days</b>, <b>Reason</b>. Dates as DD-MM-YYYY;
        To can be left blank for a single day. Days is worked out from the dates when left blank.<br>
        Each line is saved as <b>Approved</b> and deducted from the balance — no approval mail goes out.
        A line that overlaps a leave already on file is refused, and lines whose Status says anything
        other than Approved are skipped.`,
      template: () => ({
        name: 'Leave upload.csv',
        columns: ['Code', 'Name', 'Leave Type', 'From', 'To', 'Half Day', 'Reason'],
        rows: (_masters.employees || []).filter((e) => e.status === 'Active').map((e) => [e.id, e.name, '', '', '', '', '']),
      }),
      onDone: async () => {
        _balances = null;
        await loadRequests();
        await loadMyBalances();
        render();
      },
    });
  }

  return {
    async render() {
      const el = document.getElementById('main-content');
      if (el) el.innerHTML = H.spinner('Loading leave…');
      _tab = 'requests';
      if (_focus) { _focus = null; _statusFilter = 'All'; }
      const want = _pendingFocus;
      _pendingFocus = '';
      if (want) _year = new Date().getFullYear();
      _balances = null;
      _holidays = [];
      try {
        await loadMasters();
        await loadRequests();
        // Everyone sees their own entitlements above the requests, so that row
        // comes along on the first load. The Admin's company-wide grid is a
        // separate fetch that stays on its own tab, made only when opened.
        await loadMyBalances();
        render();
        const me = (_myBalances?.rows || [])[0];
        if (want && me) await openFocus(me.id, me.name, want, _year);
      } catch (e) {
        if (el) el.innerHTML = H.empty('Could not load leave', e.message);
      }
    },

    // Open this page on the caller's own leaves of one type (Profile's cards).
    showMine(code) {
      if (window.Sidebar?.canAccess && !window.Sidebar.canAccess('hr-leave')) {
        H.toast('You do not have access to Leave Management', 'error');
        return;
      }
      _pendingFocus = code;
      window.Router.navigate('hr-leave');
    },

    /* Open the Apply-for-Leave form from anywhere — the Dashboard puts it on
       a button so an employee never has to find this page to book a day off.
       Loads its own reference data first, because the caller has usually
       never opened Leave Management at all. onDone lets the caller refresh
       whatever it is showing (a balance strip, say) once a request is in. */
    async applyLeave(onDone) {
      try {
        await loadMasters();
        openApply(onDone);
      } catch (e) { H.fail(e); }
    },
  };
})();

/* The retired Leave Tracker's route.
   ---------------------------------------------------------------------
   Leave Management replaced that page and does everything it did, so it is
   gone from the menu — but #leave-tracker is in people's bookmarks and in
   older emails. Rather than leave a second, lesser leave page alive to
   drift out of step, the old route resolves to a redirect. */
window.Pages['leave-tracker'] = {
  render() { window.Router.navigate('hr-leave'); },
};
