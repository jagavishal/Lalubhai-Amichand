window.Pages = window.Pages || {};

window.Pages.approvals = {
  /* ── state ─────────────────────────────────────────────── */
  _tab: 'Shift Requests',          // admin: 'Shift Requests' | 'Task Approvals'
  _reviseRequests: [],
  _taskApprovals: [],
  _myRequests: [],
  // Leave requests waiting on THIS person — never their own. Fetched with
  // forApprover=me, so the server decides whose queue this is rather than the
  // page filtering a wider list it should not have been given.
  _leaveRequests: [],
  _leaveBusy: '',
  // Urgent payment requests. Admin/HOD see every request and decide the
  // pending ones; everyone else sees only what they raised. Fetched for both
  // because the tab is shown to both — see _renderContent.
  _urgentPayments: [],
  _upBusy: '',
  _upShowAll: false,
  // Task Approvals defaults to "requests where I'm the approver" (the
  // delegator) — an Admin/HOD used to get every approval-required task
  // company-wide unconditionally. Checking this re-fetches unscoped.
  _taskShowAll: false,
  _upDecide: null,
  // New product / consignee requests — see _fetchMasterReqs.
  _masterReqs: [],
  _mrApprover: false,
  _mrShowAll: false,
  _mrBusy: '',          // { id, status } while the decision modal is open
  _seenRevise: new Set(),
  _seenApprovals: new Set(),
  _grantTask: null,
  _granting: false,
  _seenTimer: null,

  /* ── helpers ───────────────────────────────────────────── */
  _hasFeature(feat) {
    const roles = window.currentUser?.roles || [];
    const isAdmin = Array.isArray(roles) ? roles.includes('Admin') || roles.includes('HOD') : String(roles).includes('Admin') || String(roles).includes('HOD');
    if (isAdmin) return true;
    const perms = window.currentUser?.permissions;
    if (!perms || !perms.features) return true;
    const pageFeats = perms.features['approvals'];
    if (!pageFeats) return false;
    return pageFeats.includes(feat);
  },

  _fmt(iso) {
    if (!iso) return '—';
    return new Date(iso).toLocaleDateString('en-IN', { day: '2-digit', month: '2-digit', year: 'numeric' });
  },

  _loadSeen(key) {
    try { return new Set(JSON.parse(localStorage.getItem(key) || '[]')); } catch { return new Set(); }
  },

  _saveSeen(key, set) {
    try { localStorage.setItem(key, JSON.stringify([...set])); } catch {}
  },

  _startSeenTimer() {
    clearTimeout(this._seenTimer);
    this._seenTimer = setTimeout(() => {
      if (this._tab === 'Shift Requests') {
        const updated = new Set([...this._seenRevise, ...this._reviseRequests.map(r => r.id)]);
        this._seenRevise = updated;
        this._saveSeen('seen_revise_ids', updated);
      } else if (this._tab === 'Task Approvals') {
        const updated = new Set([...this._seenApprovals, ...this._taskApprovals.map(r => r.id)]);
        this._seenApprovals = updated;
        this._saveSeen('seen_approval_ids', updated);
      }
      this._renderContent();
    }, 6000);
  },

  /* ── fetch data ────────────────────────────────────────── */
  async _fetchAdmin() {
    const mine = this._taskShowAll ? '' : '&mine=true';
    const [r1, r2] = await Promise.all([
      fetch('/api/delegations?filter=revise_requested'),
      fetch('/api/delegations?filter=approval_required' + mine),
    ]);
    this._reviseRequests = r1.ok ? (await r1.json()) : [];
    this._taskApprovals  = r2.ok ? (await r2.json()) : [];
  },

  async _fetchUser() {
    const res = await fetch('/api/delegations?myRevise=true');
    this._myRequests = res.ok ? (await res.json()) : [];
  },

  /* ── API actions ───────────────────────────────────────── */
  async _grantRevise(task) {
    this._granting = true;
    this._renderGrantModal();
    try {
      const res = await fetch('/api/delegations', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: task.id, status: 'revise', _grantRevise: true }),
      });
      if (!res.ok) throw new Error('Server error ' + res.status);
    } catch (err) {
      console.error('Grant revise failed:', err);
      if (window.Utils?.showToast) Utils.showToast('Failed to grant revise. Try again.', 'error');
    } finally {
      this._granting = false;
      this._grantTask = null;
      document.getElementById('grant-modal-overlay')?.remove();
    }
    await this._refresh();
  },

  async _denyRevise(task) {
    if (!await Utils.showConfirm('This will send the task back for revision.', { title: 'Deny Request', confirmText: 'Deny', danger: true })) return;
    try {
      const res = await fetch('/api/delegations', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: task.id, status: 'pending', _denyRevise: true }),
      });
      if (!res.ok) throw new Error('Server error ' + res.status);
    } catch (err) {
      console.error('Deny revise failed:', err);
      if (window.Utils?.showToast) Utils.showToast('Failed to deny request. Try again.', 'error');
    }
    await this._refresh();
  },

  async _approveTask(task) {
    try {
      const res = await fetch('/api/delegations', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: task.id, status: 'pending', approval: 'Approved' }),
      });
      if (!res.ok) throw new Error('Server error ' + res.status);
    } catch (err) {
      console.error('Approve failed:', err);
      if (window.Utils?.showToast) Utils.showToast('Failed to approve. Try again.', 'error');
    }
    await this._refresh();
  },

  async _rejectTask(task) {
    if (!await Utils.showConfirm('The task will be moved to Revise status.', { title: 'Reject Task', confirmText: 'Reject', danger: true })) return;
    await fetch('/api/delegations', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: task.id, status: 'revise' }),
    });
    await this._refresh();
  },

  async _refresh() {
    const user = window.currentUser;
    const isAdmin = user?.roles?.includes('Admin') || user?.roles?.includes('HOD');
    if (isAdmin) {
      await this._fetchAdmin();
    } else {
      await this._fetchUser();
    }
    this._renderContent();
  },


  /* ── Leave requests addressed to me ─────────────────────────────────── */
  async _fetchLeaves() {
    try {
      const rows = await Utils.apiFetch('/api/hr/leaves?forApprover=me&status=Pending');
      this._leaveRequests = Array.isArray(rows) ? rows : [];
    } catch {
      // The HR module may not be reachable on an older deployment; the rest of
      // the Approvals page must still work.
      this._leaveRequests = [];
    }
  },

  async _decideLeave(id, status) {
    this._leaveBusy = id;
    this._renderContent();
    try {
      const r = await Utils.apiFetch('/api/hr/leaves', {
        method: 'PATCH', body: JSON.stringify({ id, status }),
      });
      Utils.showToast(status === 'Approved'
        ? `Approved${r && r.balanceAfter != null ? ` — ${r.balanceAfter} ${r.code || ''} day(s) left for ${r.year || ''}` : ''}`
        : 'Request rejected');
      this._leaveRequests = this._leaveRequests.filter(l => l.id !== id);
    } catch (e) {
      Utils.showToast(e.message || 'Could not record the decision', 'error');
    }
    this._leaveBusy = '';
    this._renderContent();
  },

  _buildLeaveTable() {
    const items = this._leaveRequests;
    if (items.length === 0) {
      return this._emptyState(this._leaveIconSvg('w-8 h-8 text-primary-400'),
        'No leave requests waiting on you',
        'Requests naming you as the approver appear here, and you are emailed when one is raised.');
    }
    const esc = Utils.esc;
    const rows = items.map(l => {
      const busy = this._leaveBusy === l.id;
      const half = l.half_day && l.half_day !== 'full' ? ` <span class="text-[10px] text-amber-600">(${esc(l.half_day)} half)</span>` : '';
      return `<tr class="border-b border-slate-100 hover:bg-slate-50/60">
        <td class="px-4 py-3 m-card-title">
          <div class="text-[13px] font-semibold text-slate-900">${esc(l.employee_name || l.user_name || '—')}</div>
          <div class="text-[11px] text-slate-400">${esc(l.employee_id || '')}${l.department ? ' · ' + esc(l.department) : ''}</div>
        </td>
        <td class="px-4 py-3 text-[13px] font-semibold text-slate-700">${esc(l.leave_type || '—')}</td>
        <td class="px-4 py-3 text-[13px] text-slate-700 whitespace-nowrap">
          ${this._fmt(l.from_date)}<div class="text-[11px] text-slate-400">to ${this._fmt(l.to_date)}</div>
        </td>
        <td class="px-4 py-3 text-[13px] text-slate-700 text-right">${Number(l.total_days || 0)}${half}</td>
        <td class="px-4 py-3 text-[13px] text-slate-600 max-w-[240px]">${esc(l.reason || '—')}</td>
        <td class="px-4 py-3 whitespace-nowrap m-card-actions">
          <div class="flex gap-2">
            <button data-leave-ok="${esc(l.id)}" class="btn-success !py-1 text-xs" ${busy ? 'disabled' : ''}>${busy ? '…' : 'Approve'}</button>
            <button data-leave-no="${esc(l.id)}" class="btn-danger !py-1 text-xs" ${busy ? 'disabled' : ''}>Reject</button>
          </div>
        </td>
      </tr>`;
    }).join('');

    return `<div class="card overflow-hidden">
      <div class="overflow-x-auto"><table class="w-full m-cards">
        <thead><tr class="border-b border-slate-200 bg-slate-50">
          <th class="px-4 py-2.5 text-left text-[10px] uppercase tracking-wider font-bold text-slate-500">Employee</th>
          <th class="px-4 py-2.5 text-left text-[10px] uppercase tracking-wider font-bold text-slate-500">Type</th>
          <th class="px-4 py-2.5 text-left text-[10px] uppercase tracking-wider font-bold text-slate-500">Period</th>
          <th class="px-4 py-2.5 text-right text-[10px] uppercase tracking-wider font-bold text-slate-500">Days</th>
          <th class="px-4 py-2.5 text-left text-[10px] uppercase tracking-wider font-bold text-slate-500">Reason</th>
          <th class="px-4 py-2.5 text-left text-[10px] uppercase tracking-wider font-bold text-slate-500">Decision</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table></div>
    </div>`;
  },

  _bindLeaveEvents() {
    const root = document.getElementById('approvals-root');
    if (!root) return;
    root.querySelectorAll('[data-leave-ok]').forEach(b =>
      b.addEventListener('click', () => this._decideLeave(b.dataset.leaveOk, 'Approved')));
    root.querySelectorAll('[data-leave-no]').forEach(b =>
      b.addEventListener('click', () => this._decideLeave(b.dataset.leaveNo, 'Rejected')));
  },

  _leaveIconSvg(cls) {
    return `<svg class="${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/><path d="m9 16 2 2 4-4"/></svg>`;
  },

  /* ── Urgent payment requests ────────────────────────────────────────── */
  // Admins start on the pending requests only; the decided history is fetched
  // the first time "Show decided requests too" is ticked (_upFull marks it).
  async _fetchUrgent() {
    const full = !this._upAdmin || this._upShowAll;
    try {
      const rows = await Utils.apiFetch('/api/urgent-payments' + (full ? '' : '?status=pending'));
      this._urgentPayments = Array.isArray(rows) ? rows : [];
      this._upFull = full;
    } catch {
      this._urgentPayments = [];
      this._upFull = false;
    }
  },

  _upDocLinks(r, cls) {
    const docs = Array.isArray(r.documents) ? r.documents : [];
    if (!docs.length) return '';
    const esc = this._esc.bind(this);
    return `<div class="${cls || 'flex flex-wrap gap-1.5 mt-1'}">${docs.map((d, i) =>
      `<a href="/api/urgent-payments/${encodeURIComponent(r.id)}/documents/${i}" target="_blank" rel="noopener"
          class="pill bg-primary-50 text-primary-700 hover:bg-primary-100" title="${esc(d.name)}" style="max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;display:inline-block;">📎 ${esc(d.name)}</a>`).join('')}</div>`;
  },

  _rupees(v) {
    const n = Number(v || 0);
    return '₹' + n.toLocaleString('en-IN', { minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2 });
  },

  async _decideUrgent(id, status, note) {
    this._upBusy = id;
    this._renderContent();
    try {
      const r = await Utils.apiFetch('/api/urgent-payments', {
        method: 'PATCH', body: JSON.stringify({ id, status, note }),
      });
      Utils.showToast(status === 'Approved' ? 'Payment approved — Accounts and the requester have been mailed' : 'Request rejected');
      if (r && r.id) this._urgentPayments = this._urgentPayments.map(x => x.id === r.id ? r : x);
      if (window.Sidebar?.refreshBadge) { try { window.Sidebar.refreshBadge(); } catch {} }
    } catch (e) {
      Utils.showToast(e.message || 'Could not record the decision', 'error');
    }
    this._upBusy = '';
    this._upDecide = null;
    document.getElementById('up-decide-overlay')?.remove();
    this._renderContent();
  },

  _buildUrgentTable(admin) {
    const esc = this._esc.bind(this);
    const all = this._urgentPayments;
    const items = admin && !this._upShowAll ? all.filter(r => r.status === 'pending') : all;
    const STATUS = {
      pending:  { label: 'Pending',  cls: 'bg-amber-50 text-amber-700'     },
      Approved: { label: 'Approved', cls: 'bg-emerald-50 text-emerald-700' },
      Rejected: { label: 'Rejected', cls: 'bg-red-50 text-red-700'         },
    };
    const toggle = admin ? `<div class="flex items-center justify-between flex-wrap gap-2 px-4 py-2.5 border-b border-slate-100 bg-white">
        <div class="text-[12px] text-slate-500">${items.length} request${items.length === 1 ? '' : 's'}${this._upShowAll ? '' : ' waiting for a decision'}</div>
        <label class="flex items-center gap-2 text-[12px] text-slate-600 cursor-pointer">
          <input type="checkbox" id="up-show-all" ${this._upShowAll ? 'checked' : ''}> Show decided requests too
        </label>
      </div>` : '';

    if (items.length === 0) {
      const empty = this._emptyState(this._urgentIconSvg('w-8 h-8 text-primary-400'),
        admin ? (this._upShowAll ? 'No urgent payment requests yet' : 'No urgent payments waiting on you')
              : 'No urgent payment requests',
        admin ? 'Requests raised from the dashboard\'s Urgent Payment button land here.'
              : 'Raise one from the Urgent Payment button on the dashboard.');
      return toggle ? `<div class="card overflow-hidden">${toggle}${empty.replace('class="card p-14', 'class="p-14')}</div>` : empty;
    }

    const pg = Utils.pageSlice(items, Utils.pageOf('urgent', [admin, this._upShowAll]));
    const rows = pg.rows.map((r, j) => {
      const i = pg.offset + j;
      const s = STATUS[r.status] || STATUS.pending;
      const busy = this._upBusy === r.id;
      const pending = r.status === 'pending';
      const decided = !pending && (r.decided_by || r.decision_note)
        ? `<div class="text-[11px] text-slate-400 mt-1">by ${esc(r.decided_by || '—')}${r.decision_note ? ' · ' + esc(r.decision_note) : ''}</div>` : '';
      const extra = [r.reference_no ? 'Ref: ' + esc(r.reference_no) : '', r.bank_details ? esc(r.bank_details) : '', r.remarks ? esc(r.remarks) : '']
        .filter(Boolean).join(' · ');
      return `<tr class="table-row" ${pending && admin ? 'style="background:rgba(245,158,11,0.06)"' : ''}>
        <td class="table-td text-slate-400 text-xs font-mono m-card-hide">${i + 1}</td>
        <td class="table-td whitespace-nowrap m-card-title">
          <div class="font-semibold text-slate-800 text-xs font-mono">${esc(r.id)}</div>
          <div class="text-[11px] text-slate-400">${this._fmt(r.request_date || r.created_at)}</div>
        </td>
        ${admin ? `<td class="table-td">
          <div class="text-slate-800 font-medium">${esc(r.requested_by || '—')}</div>
          <div class="text-[11px] text-slate-400">${esc(r.department || '')}</div>
        </td>` : ''}
        <td class="table-td">
          <div class="text-slate-800 font-medium">${esc(r.payee)}</div>
          <div class="text-[11px] text-slate-400">${esc(r.payment_mode || '')}</div>
        </td>
        <td class="table-td text-right font-semibold text-slate-900 whitespace-nowrap">${this._rupees(r.amount)}</td>
        <td class="table-td text-slate-600 max-w-[260px]"><div>
          <div style="white-space:pre-line">${esc(r.purpose || '—')}</div>
          ${extra ? `<div class="text-[11px] text-slate-400 mt-1">${extra}</div>` : ''}
          ${this._upDocLinks(r)}
        </div></td>
        <td class="table-td text-slate-600 whitespace-nowrap">${this._fmt(r.required_by)}</td>
        <td class="table-td">
          <span class="pill font-semibold ${s.cls}">${s.label}</span>${decided}
        </td>
        ${admin ? `<td class="table-td whitespace-nowrap m-card-actions">${pending ? `
          <div class="flex gap-1.5">
            ${this._hasFeature('approve') ? `<button data-up-ok="${esc(r.id)}" class="pill bg-emerald-50 text-emerald-700 hover:bg-emerald-100 cursor-pointer" ${busy ? 'disabled' : ''}>${busy ? '…' : 'Approve'}</button>` : ''}
            ${this._hasFeature('reject') ? `<button data-up-no="${esc(r.id)}" class="pill bg-red-50 text-red-700 hover:bg-red-100 cursor-pointer" ${busy ? 'disabled' : ''}>Reject</button>` : ''}
          </div>` : '<span class="text-[11px] text-slate-400">—</span>'}</td>` : ''}
      </tr>`;
    }).join('');

    return `<div class="card overflow-hidden">
      ${toggle}
      <div class="overflow-x-auto"><table class="w-full text-sm m-cards">
        <thead class="bg-slate-50/80">
          <tr>
            <th class="table-th">#</th>
            <th class="table-th">Request</th>
            ${admin ? '<th class="table-th">Requested By</th>' : ''}
            <th class="table-th">Pay To</th>
            <th class="table-th text-right">Amount</th>
            <th class="table-th">Purpose</th>
            <th class="table-th">Required By</th>
            <th class="table-th">Status</th>
            ${admin ? '<th class="table-th">Action</th>' : ''}
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table></div>
      ${Utils.pagerHTML('urgent', pg)}
    </div>`;
  },

  _bindUrgentEvents() {
    const root = document.getElementById('approvals-root');
    if (!root) return;
    root.querySelector('#up-show-all')?.addEventListener('change', async (e) => {
      this._upShowAll = !!e.target.checked;
      if (this._upShowAll && !this._upFull) await this._fetchUrgent();
      this._renderContent();
    });
    root.querySelector('[data-pg-bar="urgent"]')?.addEventListener('click', (e) => {
      const b = e.target.closest('[data-pg-key]');
      if (!b || b.disabled) return;
      Utils.setPage('urgent', Number(b.dataset.pg));
      this._renderContent();
    });
    root.querySelectorAll('[data-up-ok]').forEach(b =>
      b.addEventListener('click', () => { this._upDecide = { id: b.dataset.upOk, status: 'Approved' }; this._renderUrgentDecideModal(); }));
    root.querySelectorAll('[data-up-no]').forEach(b =>
      b.addEventListener('click', () => { this._upDecide = { id: b.dataset.upNo, status: 'Rejected' }; this._renderUrgentDecideModal(); }));
  },

  _renderUrgentDecideModal() {
    document.getElementById('up-decide-overlay')?.remove();
    if (!this._upDecide) return;
    const r = this._urgentPayments.find(x => x.id === this._upDecide.id);
    if (!r) { this._upDecide = null; return; }
    const esc = this._esc.bind(this);
    const approve = this._upDecide.status === 'Approved';
    const overlay = document.createElement('div');
    overlay.id = 'up-decide-overlay';
    overlay.className = 'fixed inset-0 bg-slate-900/50 backdrop-blur-sm z-50 flex items-center justify-center p-4';
    overlay.innerHTML = `
      <div class="bg-white rounded-2xl shadow-2xl w-full max-w-md">
        <div class="px-6 py-4 border-b border-slate-100 flex items-center gap-3">
          <div class="w-10 h-10 rounded-xl ${approve ? 'bg-emerald-50 text-emerald-600' : 'bg-red-50 text-red-600'} grid place-items-center shrink-0">
            ${this._urgentIconSvg('w-5 h-5')}
          </div>
          <div class="flex-1">
            <h2 class="text-base font-semibold">${approve ? 'Approve' : 'Reject'} Urgent Payment</h2>
            <p class="text-xs text-slate-500 mt-0.5">${esc(r.id)} · raised by ${esc(r.requested_by || '—')}</p>
          </div>
          <button id="up-decide-close" class="w-8 h-8 grid place-items-center rounded-lg text-slate-400 hover:bg-slate-100">
            <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18M6 6l12 12"/></svg>
          </button>
        </div>
        <div class="p-6 space-y-3">
          <div class="rounded-lg bg-slate-50 border border-slate-100 p-3 text-sm space-y-1.5">
            <div class="flex justify-between gap-3"><span class="text-slate-400 text-xs">Pay To</span><b class="text-slate-800 text-right">${esc(r.payee)}</b></div>
            <div class="flex justify-between gap-3"><span class="text-slate-400 text-xs">Amount</span><b class="text-slate-900">${this._rupees(r.amount)}</b></div>
            <div class="flex justify-between gap-3"><span class="text-slate-400 text-xs">Mode</span><span class="text-slate-700">${esc(r.payment_mode || '—')}</span></div>
            <div class="flex justify-between gap-3"><span class="text-slate-400 text-xs">Required By</span><span class="text-slate-700">${this._fmt(r.required_by)}</span></div>
            <div class="pt-2 border-t border-slate-200 text-xs text-slate-600" style="white-space:pre-line">${esc(r.purpose || '')}</div>
            ${this._upDocLinks(r, 'flex flex-wrap gap-1.5 pt-2')}
          </div>
          <div>
            <label class="block text-[10.5px] font-bold uppercase tracking-wider text-slate-500 mb-1">Note ${approve ? '(optional)' : ''}</label>
            <textarea id="up-decide-note" rows="2" class="w-full text-sm rounded-lg border border-slate-200 px-3 py-2" style="resize:none;font-family:inherit;outline:none;" placeholder="${approve ? 'Anything Accounts should know' : 'Why is this being rejected?'}"></textarea>
          </div>
        </div>
        <div class="px-6 py-4 border-t border-slate-100 flex justify-end gap-2">
          <button id="up-decide-cancel" class="btn-secondary">Cancel</button>
          <button id="up-decide-confirm" class="${approve ? 'btn-success' : 'btn-danger'}">${approve ? 'Approve Payment' : 'Reject Request'}</button>
        </div>
      </div>`;
    document.body.appendChild(overlay);
    const close = () => { this._upDecide = null; overlay.remove(); };
    overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
    overlay.querySelector('#up-decide-close').addEventListener('click', close);
    overlay.querySelector('#up-decide-cancel').addEventListener('click', close);
    overlay.querySelector('#up-decide-note').focus();
    overlay.querySelector('#up-decide-confirm').addEventListener('click', () => {
      const note = overlay.querySelector('#up-decide-note').value.trim();
      const btn = overlay.querySelector('#up-decide-confirm');
      btn.disabled = true; btn.textContent = 'Saving…';
      this._decideUrgent(r.id, this._upDecide.status, note);
    });
  },

  _urgentIconSvg(cls) {
    return `<svg class="${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3h12M6 8h12M6 13l6 8M6 13h4a4 4 0 0 0 0-8"/></svg>`;
  },

  /* ── New product / consignee requests ───────────────────────────────── */
  // The approver (app_config master_approval_notify, Shival) sees every
  // request and decides the pending ones; anyone else sees what they asked for.
  async _fetchMasterReqs() {
    try {
      const d = await Utils.apiFetch('/api/master-requests');
      this._masterReqs = Array.isArray(d?.rows) ? d.rows : [];
      this._mrApprover = !!d?.approver;
    } catch {
      this._masterReqs = [];
      this._mrApprover = false;
    }
  },

  _mrPending() { return this._masterReqs.filter(r => r.status === 'pending').length; },

  _mrDetail(r) {
    const esc = this._esc.bind(this);
    const p = r.payload || {};
    const bits = r.kind === 'product'
      ? [p.itemName, p.size && 'Size ' + p.size, p.swg && 'SWG ' + p.swg, p.perBoxPacking && p.perBoxPacking + '/box',
         p.perBoxCbm && 'CBM ' + p.perBoxCbm, p.perPcsWeight && p.perPcsWeight + ' kg/pc']
      : [p.address, p.paymentTerms, p.placeOfDelivery && 'Delivery: ' + p.placeOfDelivery,
         p.portOfLoading && 'POL: ' + p.portOfLoading, p.portOfDischarge && 'POD: ' + p.portOfDischarge];
    const photo = r.kind === 'product' && p.imageUrl
      ? `<img src="${esc(p.imageUrl)}" alt="" style="width:44px;height:44px;object-fit:contain;border-radius:6px;border:1px solid #e2e8f0;float:left;margin-right:8px;">` : '';
    return photo + bits.filter(Boolean).map(esc).join(' · ');
  },

  _buildMasterTable() {
    const esc = this._esc.bind(this);
    const approver = this._mrApprover;
    const all = this._masterReqs;
    const items = approver && !this._mrShowAll ? all.filter(r => r.status === 'pending') : all;
    const STATUS = {
      pending:  { label: 'Pending',  cls: 'bg-amber-50 text-amber-700'     },
      Approved: { label: 'Approved', cls: 'bg-emerald-50 text-emerald-700' },
      Rejected: { label: 'Rejected', cls: 'bg-red-50 text-red-700'         },
    };
    const toggle = approver ? `<div class="flex items-center justify-between flex-wrap gap-2 px-4 py-2.5 border-b border-slate-100 bg-white">
        <div class="text-[12px] text-slate-500">${items.length} request${items.length === 1 ? '' : 's'}${this._mrShowAll ? '' : ' waiting for your approval'}</div>
        <label class="flex items-center gap-2 text-[12px] text-slate-600 cursor-pointer">
          <input type="checkbox" id="mr-show-all" ${this._mrShowAll ? 'checked' : ''}> Show decided requests too
        </label>
      </div>` : '';
    if (!items.length) {
      const empty = this._emptyState(this._masterIconSvg('w-8 h-8 text-primary-400'),
        approver && !this._mrShowAll ? 'Nothing waiting for approval' : 'No new product / consignee requests',
        'New products (Proforma Invoice → + New Product) and new consignees (Consignee Master) land here until approved.');
      return toggle ? `<div class="card overflow-hidden">${toggle}${empty.replace('class="card p-14', 'class="p-14')}</div>` : empty;
    }
    const rows = items.map((r, i) => {
      const s = STATUS[r.status] || STATUS.pending;
      const pending = r.status === 'pending';
      const busy = this._mrBusy === r.id;
      const decided = !pending && (r.decided_by || r.decision_note)
        ? `<div class="text-[11px] text-slate-400 mt-1">by ${esc(r.decided_by || '—')}${r.decision_note ? ' · ' + esc(r.decision_note) : ''}</div>` : '';
      return `<tr class="table-row" ${pending && approver ? 'style="background:rgba(245,158,11,0.06)"' : ''}>
        <td class="table-td text-slate-400 text-xs font-mono m-card-hide">${i + 1}</td>
        <td class="table-td whitespace-nowrap m-card-title">
          <div class="font-semibold text-slate-800">${esc(r.title)}</div>
          <div class="text-[11px] text-slate-400">${r.kind === 'product' ? 'New Product' : 'New Consignee'} · ${esc(r.id)} · ${this._fmt(r.created_at)}</div>
        </td>
        <td class="table-td text-slate-700">${esc(r.requested_by || '—')}</td>
        <td class="table-td text-slate-600 max-w-[340px] text-[12px]">${this._mrDetail(r)}</td>
        <td class="table-td"><span class="pill font-semibold ${s.cls}">${s.label}</span>${decided}</td>
        ${approver ? `<td class="table-td whitespace-nowrap m-card-actions">${pending ? `
          <div class="flex gap-1.5">
            <button data-mr-ok="${esc(r.id)}" class="pill bg-emerald-50 text-emerald-700 hover:bg-emerald-100 cursor-pointer" ${busy ? 'disabled' : ''}>${busy ? '…' : 'Approve'}</button>
            <button data-mr-no="${esc(r.id)}" class="pill bg-red-50 text-red-700 hover:bg-red-100 cursor-pointer" ${busy ? 'disabled' : ''}>Reject</button>
          </div>` : '<span class="text-[11px] text-slate-400">—</span>'}</td>` : ''}
      </tr>`;
    }).join('');
    return `<div class="card overflow-hidden">
      ${toggle}
      <div class="overflow-x-auto"><table class="w-full text-sm m-cards">
        <thead class="bg-slate-50/80"><tr>
          <th class="table-th">#</th><th class="table-th">Request</th><th class="table-th">Asked By</th>
          <th class="table-th">Details</th><th class="table-th">Status</th>
          ${approver ? '<th class="table-th">Action</th>' : ''}
        </tr></thead>
        <tbody>${rows}</tbody>
      </table></div>
    </div>`;
  },

  async _decideMaster(id, status, note) {
    this._mrBusy = id;
    this._renderContent();
    try {
      const r = await Utils.apiFetch('/api/master-requests', { method: 'PATCH', body: JSON.stringify({ id, status, note }) });
      if (r && r.id) this._masterReqs = this._masterReqs.map(x => x.id === r.id ? r : x);
      Utils.showToast(status === 'Approved' ? (r?.title || 'It') + ' added — the requester has been mailed' : 'Request rejected');
    } catch (e) {
      Utils.showToast(e.message || 'Could not record the decision', 'error');
    }
    this._mrBusy = '';
    document.getElementById('mr-decide-overlay')?.remove();
    this._renderContent();
  },

  _bindMasterEvents() {
    const root = document.getElementById('approvals-root');
    if (!root) return;
    root.querySelector('#mr-show-all')?.addEventListener('change', (e) => {
      this._mrShowAll = !!e.target.checked;
      this._renderContent();
    });
    const open = (id, status) => {
      const r = this._masterReqs.find(x => x.id === id);
      if (!r) return;
      const esc = this._esc.bind(this);
      const approve = status === 'Approved';
      document.getElementById('mr-decide-overlay')?.remove();
      const overlay = document.createElement('div');
      overlay.id = 'mr-decide-overlay';
      overlay.className = 'fixed inset-0 bg-slate-900/50 backdrop-blur-sm z-50 flex items-center justify-center p-4';
      overlay.innerHTML = `
        <div class="bg-white rounded-2xl shadow-2xl w-full max-w-md">
          <div class="px-6 py-4 border-b border-slate-100">
            <h2 class="text-base font-semibold">${approve ? 'Approve' : 'Reject'} ${r.kind === 'product' ? 'New Product' : 'New Consignee'}</h2>
            <p class="text-xs text-slate-500 mt-0.5">${esc(r.title)} · asked by ${esc(r.requested_by || '—')}</p>
          </div>
          <div class="p-6 space-y-3">
            <div class="rounded-lg bg-slate-50 border border-slate-100 p-3 text-xs text-slate-600" style="overflow:hidden">${this._mrDetail(r) || '—'}</div>
            ${approve ? '<p class="text-xs text-slate-500">It is added to the master straight away and can be picked on any PI.</p>' : ''}
            <div>
              <label class="block text-[10.5px] font-bold uppercase tracking-wider text-slate-500 mb-1">Note (optional)</label>
              <textarea id="mr-decide-note" rows="2" class="w-full text-sm rounded-lg border border-slate-200 px-3 py-2" style="resize:none;font-family:inherit;outline:none;" placeholder="${approve ? '' : 'Why is this being rejected?'}"></textarea>
            </div>
          </div>
          <div class="px-6 py-4 border-t border-slate-100 flex justify-end gap-2">
            <button id="mr-decide-cancel" class="btn-secondary">Cancel</button>
            <button id="mr-decide-confirm" class="${approve ? 'btn-success' : 'btn-danger'}">${approve ? 'Approve & Add' : 'Reject'}</button>
          </div>
        </div>`;
      document.body.appendChild(overlay);
      const close = () => overlay.remove();
      overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
      overlay.querySelector('#mr-decide-cancel').addEventListener('click', close);
      overlay.querySelector('#mr-decide-confirm').addEventListener('click', (e) => {
        e.currentTarget.disabled = true; e.currentTarget.textContent = 'Saving…';
        this._decideMaster(r.id, status, overlay.querySelector('#mr-decide-note').value.trim());
      });
    };
    root.querySelectorAll('[data-mr-ok]').forEach(b => b.addEventListener('click', () => open(b.dataset.mrOk, 'Approved')));
    root.querySelectorAll('[data-mr-no]').forEach(b => b.addEventListener('click', () => open(b.dataset.mrNo, 'Rejected')));
  },

  _masterIconSvg(cls) {
    return `<svg class="${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 8 12 3 3 8v8l9 5 9-5V8z"/><path d="M3 8l9 5 9-5M12 13v8"/></svg>`;
  },

  /* ── render entry ──────────────────────────────────────── */
  async render() {
    const el = document.getElementById('main-content');
    const user = window.currentUser;
    const isAdmin = user?.roles?.includes('Admin') || user?.roles?.includes('HOD');

    // Load seen sets from localStorage
    this._seenRevise    = this._loadSeen('seen_revise_ids');
    this._seenApprovals = this._loadSeen('seen_approval_ids');

    // Reset tab default per role
    this._tab = isAdmin ? 'Shift Requests' : 'My Requests';
    this._grantTask   = null;
    this._granting    = false;

    // Initial skeleton
    el.innerHTML = '<div class="space-y-5 animate-fade-in" id="approvals-root"><div style="display:flex;align-items:center;justify-content:center;min-height:60vh;"><div style="text-align:center;"><div style="width:40px;height:40px;border-radius:50%;border:3px solid #f1f5f9;border-top-color:var(--color-primary);animation:spin .7s linear infinite;margin:0 auto 14px;"></div><div style="font-size:13px;color:#94a3b8;font-weight:500;">Loading…</div></div></div></div>';

    // Fetch
    // Both roles need this: an approver is frequently not an Admin.
    this._upAdmin = !!isAdmin;
    this._upFull = false;
    await Promise.all([
      isAdmin ? this._fetchAdmin() : this._fetchUser(),
      this._fetchLeaves(),
      this._fetchUrgent(),
      this._fetchMasterReqs(),
    ]);

    this._renderContent();
  },

  /* ── main content render ───────────────────────────────── */
  _renderContent() {
    const root = document.getElementById('approvals-root');
    if (!root) return;

    const user = window.currentUser;
    const isAdmin = user?.roles?.includes('Admin') || user?.roles?.includes('HOD');

    if (isAdmin) {
      root.innerHTML = this._buildAdminView();
      this._bindAdminEvents();
      this._startSeenTimer();
    } else {
      /* Non-admins: their own revise requests (read-only), their own urgent
         payment requests, and — only for the people who actually have
         somebody's leave waiting on them — a Leave Requests tab to decide. */
      const tab = (key, count) => {
        const on = this._tab === key;
        const cls = on ? 'bg-white border-slate-200 text-slate-900 shadow-card'
                       : 'bg-transparent border-transparent text-slate-600 hover:bg-white/60 hover:border-slate-200';
        const pill = count > 0 ? 'bg-red-50 text-red-600' : 'bg-slate-100 text-slate-500';
        return `<button data-tab="${key}" class="approvals-tab flex items-center gap-2 px-4 py-2.5 rounded-xl text-sm font-medium transition border ${cls}">
          ${key}<span class="pill ${pill}">${count}</span></button>`;
      };
      const hasLeave = this._leaveRequests.length > 0;
      const hasMaster = this._mrApprover || this._masterReqs.length > 0;
      const valid = ['My Requests', 'Urgent Payment'].concat(hasLeave ? ['Leave Requests'] : [], hasMaster ? ['New Product / Consignee'] : []);
      if (!valid.includes(this._tab)) this._tab = hasLeave ? 'Leave Requests' : 'My Requests';
      const upPending = this._urgentPayments.filter(r => r.status === 'pending').length;
      const content = this._tab === 'My Requests' ? this._buildUserView()
        : this._tab === 'Urgent Payment' ? this._buildUrgentTable(false)
        : this._tab === 'New Product / Consignee' ? this._buildMasterTable()
        : this._buildLeaveTable();
      root.innerHTML = `${this._mobileTitle()}
        <div class="ap-tabs flex gap-2 flex-wrap">
          ${hasLeave ? tab('Leave Requests', this._leaveRequests.length) : ''}
          ${tab('My Requests', this._myRequests.length)}
          ${tab('Urgent Payment', upPending)}
          ${hasMaster ? tab('New Product / Consignee', this._mrApprover ? this._mrPending() : 0) : ''}
        </div>
        <div id="approvals-content">${content}</div>${this._mobileCss()}`;
      root.querySelectorAll('.approvals-tab').forEach(btn => {
        btn.addEventListener('click', () => { this._tab = btn.dataset.tab; this._renderContent(); });
      });
    }

    // Approve/Reject live in both shells, so they are bound once here.
    this._bindLeaveEvents();
    this._bindUrgentEvents();
    this._bindMasterEvents();

    // Re-attach grant modal if open
    if (this._grantTask) {
      this._renderGrantModal();
    }
  },

  /* ── ADMIN VIEW ────────────────────────────────────────── */
  _buildAdminView() {
    const tabs = [
      { key: 'Shift Requests', count: this._reviseRequests.length, icon: 'revise' },
      { key: 'Task Approvals',  count: this._taskApprovals.length,  icon: 'task'   },
      { key: 'Leave Requests',  count: this._leaveRequests.length,  icon: 'leave'  },
      { key: 'Urgent Payment',  count: this._urgentPayments.filter(r => r.status === 'pending').length, icon: 'urgent' },
      { key: 'New Product / Consignee', count: this._mrApprover ? this._mrPending() : 0, icon: 'master' },
    ];

    const tabHtml = tabs.map(({ key, count, icon }) => {
      const active = this._tab === key;
      const countCls = count > 0 ? 'bg-red-50 text-red-600' : active ? 'bg-primary-50 text-primary-700' : 'bg-slate-100 text-slate-500';
      const btnCls = active
        ? 'bg-white border-slate-200 text-slate-900 shadow-card'
        : 'bg-transparent border-transparent text-slate-600 hover:bg-white/60 hover:border-slate-200';
      const iconHtml = icon === 'revise' ? this._reviseIconSvg('w-4 h-4')
        : icon === 'leave' ? this._leaveIconSvg('w-4 h-4')
        : icon === 'urgent' ? this._urgentIconSvg('w-4 h-4')
        : icon === 'master' ? this._masterIconSvg('w-4 h-4')
        : this._taskIconSvg('w-4 h-4');
      const iconColorCls = active ? 'text-primary-600' : 'text-slate-400';
      return `<button data-tab="${key}" class="approvals-tab flex items-center gap-2 px-4 py-2.5 rounded-xl text-sm font-medium transition border ${btnCls}">
        <span class="${iconColorCls}">${iconHtml}</span>
        ${key}
        <span class="pill ${countCls}">${count}</span>
      </button>`;
    }).join('');

    let contentHtml = '';
    if (this._tab === 'Shift Requests') {
      contentHtml = this._buildReviseTable();
    } else if (this._tab === 'Leave Requests') {
      contentHtml = this._buildLeaveTable();
    } else if (this._tab === 'Urgent Payment') {
      contentHtml = this._buildUrgentTable(true);
    } else if (this._tab === 'New Product / Consignee') {
      contentHtml = this._buildMasterTable();
    } else {
      contentHtml = this._buildTaskApprovalsTable();
    }

    return `${this._mobileTitle()}
      <div class="ap-tabs flex gap-2 flex-wrap">${tabHtml}</div>
      <div id="approvals-content">${contentHtml}</div>${this._mobileCss()}
    `;
  },

  _buildReviseTable() {
    const items = this._reviseRequests;
    if (items.length === 0) {
      return this._emptyState(this._reviseIconSvg('w-8 h-8 text-primary-400'), 'No pending revise requests', 'Requests will appear here when submitted.');
    }
    const rows = items.map((t, i) => {
      const unseen = !this._seenRevise.has(t.id);
      const rowStyle = unseen ? 'style="background:rgba(245,158,11,0.1);border-left:3px solid #f59e0b"' : '';
      const titleCls = unseen ? 'font-semibold text-amber-700' : 'font-medium text-slate-800';
      const newBadge = unseen ? '<span class="ml-2 text-[10px] font-bold px-1.5 py-0.5 rounded-full bg-amber-400 text-black">NEW</span>' : '';
      return `<tr class="table-row" ${rowStyle}>
        <td class="table-td text-slate-400 text-xs font-mono m-card-hide">${i + 1}</td>
        <td class="table-td max-w-[240px] truncate m-card-title">
          <span class="${titleCls}">${this._esc(t.description)}</span>${newBadge}
        </td>
        <td class="table-td text-slate-600">${this._esc(t.doer || '—')}</td>
        <td class="table-td text-slate-500 whitespace-nowrap">${this._fmt(t.createdAt)}</td>
        <td class="table-td text-slate-500">${this._esc(t.remarks || '—')}</td>
        <td class="table-td m-card-actions">
          <div class="flex gap-1.5">
            ${this._hasFeature('grant_revise') ? `<button data-action="grant" data-id="${t.id}" class="pill bg-emerald-50 text-emerald-700 hover:bg-emerald-100 cursor-pointer">Grant</button>` : ''}
            ${this._hasFeature('reject') ? `<button data-action="deny" data-id="${t.id}" class="pill bg-red-50 text-red-700 hover:bg-red-100 cursor-pointer">Deny</button>` : ''}
          </div>
        </td>
      </tr>`;
    }).join('');
    return `<div class="card overflow-hidden">
      <table class="w-full text-sm m-cards">
        <thead class="bg-slate-50/80">
          <tr>
            <th class="table-th">#</th>
            <th class="table-th">Task</th>
            <th class="table-th">Doer</th>
            <th class="table-th">Requested On</th>
            <th class="table-th">Remarks</th>
            <th class="table-th">Action</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
  },

  _buildTaskApprovalsTable() {
    const items = this._taskApprovals;
    const toggle = `<div class="flex items-center justify-between flex-wrap gap-2 px-4 py-2.5 border-b border-slate-100 bg-white">
        <div class="text-[12px] text-slate-500">${items.length} request${items.length === 1 ? '' : 's'}${this._taskShowAll ? ' company-wide' : ' waiting on you'}</div>
        <label class="flex items-center gap-2 text-[12px] text-slate-600 cursor-pointer">
          <input type="checkbox" id="task-show-all" ${this._taskShowAll ? 'checked' : ''}> Show everyone's requests
        </label>
      </div>`;
    if (items.length === 0) {
      const empty = this._emptyState(this._taskIconSvg('w-8 h-8 text-primary-400'),
        this._taskShowAll ? 'No pending task approvals' : 'No task approvals waiting on you',
        this._taskShowAll ? 'Requests will appear here when submitted.' : 'Tasks you delegated with approval required land here once marked done.');
      return `<div class="card overflow-hidden">${toggle}${empty.replace('class="card p-14', 'class="p-14')}</div>`;
    }
    const rows = items.map((t, i) => {
      const unseen = !this._seenApprovals.has(t.id);
      const rowStyle = unseen ? 'style="background:rgba(245,158,11,0.1);border-left:3px solid #f59e0b"' : '';
      const titleCls = unseen ? 'font-semibold text-amber-700' : 'font-medium text-slate-800';
      const newBadge = unseen ? '<span class="ml-2 text-[10px] font-bold px-1.5 py-0.5 rounded-full bg-amber-400 text-black">NEW</span>' : '';
      const priCls = t.priority === 'High' ? 'bg-red-50 text-red-700' : t.priority === 'Medium' ? 'bg-amber-50 text-amber-700' : 'bg-slate-100 text-slate-600';
      return `<tr class="table-row" ${rowStyle}>
        <td class="table-td text-slate-400 text-xs font-mono m-card-hide">${i + 1}</td>
        <td class="table-td max-w-[220px] truncate m-card-title">
          <span class="${titleCls}">${this._esc(t.description)}</span>${newBadge}
        </td>
        <td class="table-td text-slate-600">${this._esc(t.doer || '—')}</td>
        <td class="table-td text-slate-500">${this._esc(t.client || '—')}</td>
        <td class="table-td text-slate-500 whitespace-nowrap">${this._fmt(t.dueDate)}</td>
        <td class="table-td"><span class="pill ${priCls}">${this._esc(t.priority || 'Low')}</span></td>
        <td class="table-td m-card-actions">
          <div class="flex gap-1.5">
            ${this._hasFeature('approve') ? `<button data-action="approve" data-id="${t.id}" class="pill bg-emerald-50 text-emerald-700 hover:bg-emerald-100 cursor-pointer">Approve</button>` : ''}
            ${this._hasFeature('reject') ? `<button data-action="reject" data-id="${t.id}" class="pill bg-red-50 text-red-700 hover:bg-red-100 cursor-pointer">Reject</button>` : ''}
          </div>
        </td>
      </tr>`;
    }).join('');
    return `<div class="card overflow-hidden">
      ${toggle}
      <table class="w-full text-sm m-cards">
        <thead class="bg-slate-50/80">
          <tr>
            <th class="table-th">#</th>
            <th class="table-th">Task</th>
            <th class="table-th">Assigned To</th>
            <th class="table-th">Client</th>
            <th class="table-th">Due Date</th>
            <th class="table-th">Priority</th>
            <th class="table-th">Action</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
  },

  _bindAdminEvents() {
    const root = document.getElementById('approvals-root');
    if (!root) return;

    // Tab switching
    root.querySelectorAll('.approvals-tab').forEach(btn => {
      btn.addEventListener('click', () => {
        this._tab = btn.dataset.tab;
        clearTimeout(this._seenTimer);
        this._renderContent();
      });
    });

    const content = document.getElementById('approvals-content');
    if (!content) return;

    // Shift Requests actions
    content.querySelectorAll('[data-action="grant"]').forEach(btn => {
      btn.addEventListener('click', () => {
        const task = this._reviseRequests.find(t => t.id === btn.dataset.id) ||
                     this._reviseRequests.find(t => String(t.id) === btn.dataset.id);
        if (task) { this._grantTask = task; this._renderGrantModal(); }
      });
    });

    content.querySelectorAll('[data-action="deny"]').forEach(btn => {
      btn.addEventListener('click', () => {
        const task = this._reviseRequests.find(t => String(t.id) === btn.dataset.id);
        if (task) this._denyRevise(task);
      });
    });

    content.querySelector('#task-show-all')?.addEventListener('change', async (e) => {
      this._taskShowAll = !!e.target.checked;
      await this._refresh();
    });

    // Task Approvals actions
    content.querySelectorAll('[data-action="approve"]').forEach(btn => {
      btn.addEventListener('click', () => {
        const task = this._taskApprovals.find(t => String(t.id) === btn.dataset.id);
        if (task) this._approveTask(task);
      });
    });

    content.querySelectorAll('[data-action="reject"]').forEach(btn => {
      btn.addEventListener('click', () => {
        const task = this._taskApprovals.find(t => String(t.id) === btn.dataset.id);
        if (task) this._rejectTask(task);
      });
    });
  },

  /* ── GRANT MODAL ───────────────────────────────────────── */
  _renderGrantModal() {
    // Remove existing modal if present
    const existing = document.getElementById('grant-modal-overlay');
    if (existing) existing.remove();

    if (!this._grantTask) return;

    const t = this._grantTask;
    const overlay = document.createElement('div');
    overlay.id = 'grant-modal-overlay';
    overlay.className = 'fixed inset-0 bg-slate-900/50 backdrop-blur-sm z-50 flex items-center justify-center p-4';
    overlay.innerHTML = `
      <div id="grant-modal" class="bg-white rounded-2xl shadow-2xl w-full max-w-md">
        <div class="px-6 py-4 border-b border-slate-100 flex items-center gap-3">
          <div class="w-10 h-10 rounded-xl bg-emerald-50 text-emerald-600 grid place-items-center shrink-0">
            ${this._reviseIconSvg('w-5 h-5')}
          </div>
          <div class="flex-1">
            <h2 class="text-base font-semibold">Grant Shift Request</h2>
            <p class="text-xs text-slate-500 mt-0.5">Approve this revision request and send task back?</p>
          </div>
          <button id="grant-modal-close" ${this._granting ? 'disabled' : ''} class="w-8 h-8 grid place-items-center rounded-lg text-slate-400 hover:bg-slate-100">
            <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18M6 6l12 12"/></svg>
          </button>
        </div>
        <div class="p-6 space-y-3">
          <div class="rounded-lg bg-slate-50 border border-slate-100 p-3 text-sm space-y-2">
            <div class="font-medium text-slate-800">${this._esc(t.description)}</div>
            <div class="text-xs text-slate-500">Doer: <b>${this._esc(t.doer || '—')}</b></div>
            ${t.dueDate ? `
            <div class="flex items-center gap-1.5 text-xs text-slate-600 pt-2 border-t border-slate-200">
              <svg class="w-3.5 h-3.5 text-slate-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/></svg>
              <span class="text-slate-400">Shift Until:</span>
              <b class="text-primary-600">${this._fmt(t.dueDate)}</b>
            </div>` : ''}
            <div class="text-xs text-slate-600 pt-2 border-t border-slate-200">
              <span class="text-slate-400">Shift Note:</span>
              <span class="font-medium">${this._esc(t.remarks || '—')}</span>
            </div>
          </div>
        </div>
        <div class="px-6 py-4 border-t border-slate-100 flex justify-end gap-2">
          <button id="grant-modal-cancel" ${this._granting ? 'disabled' : ''} class="btn-secondary">Cancel</button>
          <button id="grant-modal-confirm" ${this._granting ? 'disabled' : ''} class="btn-success">
            ${this._granting ? 'Granting…' : 'Grant Shift'}
          </button>
        </div>
      </div>
    `;

    document.body.appendChild(overlay);

    // Close on overlay click (not modal itself)
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay && !this._granting) {
        this._grantTask = null;
        overlay.remove();
      }
    });

    document.getElementById('grant-modal-close').addEventListener('click', () => {
      if (!this._granting) { this._grantTask = null; overlay.remove(); }
    });

    document.getElementById('grant-modal-cancel').addEventListener('click', () => {
      if (!this._granting) { this._grantTask = null; overlay.remove(); }
    });

    document.getElementById('grant-modal-confirm').addEventListener('click', () => {
      this._grantRevise(this._grantTask);
    });
  },

  /* ── USER VIEW ─────────────────────────────────────────── */
  _buildUserView() {
    const items = this._myRequests;

    const STATUS = {
      pending: { label: 'Pending',  cls: 'bg-amber-50 text-amber-700'    },
      granted: { label: 'Granted',  cls: 'bg-emerald-50 text-emerald-700' },
      denied:  { label: 'Denied',   cls: 'bg-red-50 text-red-700'         },
    };

    if (items.length === 0) {
      return this._emptyState(
        this._reviseIconSvg('w-7 h-7 text-primary-400'),
        'No revise requests',
        'Your revision requests will appear here.'
      );
    }

    const rows = items.map((t, i) => {
      const s = STATUS[t.reviseAction] || STATUS.pending;
      return `<tr class="table-row">
        <td class="table-td text-slate-400 text-xs font-mono m-card-hide">${i + 1}</td>
        <td class="table-td font-medium text-slate-800 max-w-[240px] truncate m-card-title">${this._esc(t.description)}</td>
        <td class="table-td text-slate-500">${this._esc(t.client || '—')}</td>
        <td class="table-td text-slate-500 whitespace-nowrap">${this._fmt(t.dueDate)}</td>
        <td class="table-td text-slate-500 whitespace-nowrap">${this._fmt(t.createdAt)}</td>
        <td class="table-td text-slate-500">${this._esc(t.remarks || '—')}</td>
        <td class="table-td"><span class="pill font-semibold ${s.cls}">${s.label}</span></td>
      </tr>`;
    }).join('');

    return `<div class="card overflow-hidden">
      <table class="w-full text-sm m-cards">
        <thead class="bg-slate-50/80">
          <tr>
            <th class="table-th">#</th>
            <th class="table-th">Task</th>
            <th class="table-th">Client</th>
            <th class="table-th">Due Date</th>
            <th class="table-th">Requested On</th>
            <th class="table-th">Remarks</th>
            <th class="table-th">Status</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
  },

  /* ── shared UI helpers ─────────────────────────────────── */
  /* Phone only (<768px): tabs scroll sideways, tables become cards (m-cards),
     the grant / urgent-decision dialogs open as bottom sheets. */
  // Phone-only page heading (the topbar is hidden there). The hidden attribute
  // keeps it out of desktop layout AND out of space-y-5's sibling margins.
  _mobileTitle() {
    return '<h1 class="ap-m-title" hidden>Approvals</h1>';
  },

  _mobileCss() {
    return `<style>
      @media (max-width: 767px) {
        #approvals-root .ap-m-title { display: block; margin: 0 0 12px; font-size: 20px; font-weight: 700; color: var(--text-primary); letter-spacing: -0.02em; }
        #approvals-root .ap-tabs { flex-wrap: nowrap !important; overflow-x: auto; scrollbar-width: none; margin: 0 -12px; padding: 2px 12px 4px; }
        #approvals-root .ap-tabs::-webkit-scrollbar { display: none; }
        #approvals-root .ap-tabs > .approvals-tab { flex-shrink: 0; white-space: nowrap; padding: 9px 14px; }
        #approvals-content .card.p-14 { padding: 36px 20px; }
        #approvals-content table.m-cards td.m-card-actions > div { width: 100%; }
        #approvals-content table.m-cards td.m-card-actions button { flex: 1 1 0; justify-content: center; min-height: 38px; font-size: 13px; padding: 8px 14px; }
        #approvals-content table.m-cards td.m-card-title { display: block; }
        #approvals-content table.m-cards td > div { min-width: 0; }
        #approvals-content table.m-cards td a.pill { max-width: 100% !important; }
        #grant-modal-overlay, #up-decide-overlay { align-items: flex-end !important; padding: 0 !important; }
        #grant-modal-overlay > div, #up-decide-overlay > div { max-width: 100% !important; border-radius: 18px 18px 0 0 !important; max-height: 92vh; overflow-y: auto; }
        #grant-modal-overlay .p-6, #up-decide-overlay .p-6 { padding: 16px; }
        #grant-modal-overlay .px-6, #up-decide-overlay .px-6 { padding-left: 16px; padding-right: 16px; }
        #grant-modal-overlay .justify-end > button, #up-decide-overlay .justify-end > button { flex: 1 1 0; min-height: 42px; justify-content: center; }
      }
    </style>`;
  },

  _emptyState(iconHtml, title, subtitle) {
    return `<div class="card p-14 text-center">
      <div class="w-14 h-14 rounded-2xl bg-primary-50 grid place-items-center mx-auto mb-3">
        ${iconHtml}
      </div>
      <div class="text-sm font-medium text-slate-700">${title}</div>
      <div class="text-xs text-slate-500 mt-1">${subtitle}</div>
    </div>`;
  },

  _esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  },

  _reviseIconSvg(cls) {
    return `<svg class="${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 2v6h6"/><path d="M3 8a9 9 0 1 0 2.6-5.6L3 8"/></svg>`;
  },

  _taskIconSvg(cls) {
    return `<svg class="${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 5H7a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2"/><rect x="9" y="3" width="6" height="4" rx="1"/><path d="m9 14 2 2 4-4"/></svg>`;
  },
};
