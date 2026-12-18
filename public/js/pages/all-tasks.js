window.Pages['all-tasks'] = (function () {
  /* ─── state ─────────────────────────────────────────────────────────────── */
  let _users    = [];
  let _grouped  = [];          // [{ doer, tasks:[] }]
  let _masters  = [];          // checklist occurrences due up to today (or already done) — the list view
  let _mastersFull = null;     // every occurrence, future ones included — fetched only when the Master view opens
  let _mastersFullLoading = null;
  let _groupPage = {};         // { ['t:'|'m:' + doer]: page } — an expanded group shows one page of rows
  let _pageSig   = '';         // filters the pages were picked under; a change sends every group back to page 1
  const GROUP_PAGE_SIZE = 50;
  let _doneMasterIds = new Set();
  let _tab      = 'Delegation';
  let _statusTab = 'All';      // 'All' | 'Pending' | 'Completed' | 'Master' (Checklist tab only)
  let _expanded  = {};          // { [doer]: true }
  let _search    = '';
  let _employeeFilter = 'All';
  let _fromDate  = '';
  let _toDate    = '';
  let _sortCol   = null;         // 'description' | 'doer' | 'assignee' | 'dueDate' | 'remarks' | 'status'
  let _sortDir   = 'asc';        // 'asc' | 'desc'
  let _masterRowsCache = [];     // latest masterRows() output — Master view Edit/Delete look rows up by index
  let _mSortCol  = 'doer';       // Master view: 'doer' (doer, then task A–Z) | 'task' | 'frequency' | 'nextDue' | 'lastDone'
  let _mSortDir  = 'asc';

  /* ─── helpers ───────────────────────────────────────────────────────────── */
  const isAdmin = () => {
    const roles = window.currentUser?.roles;
    if (!roles) return false;
    if (Array.isArray(roles)) return roles.includes('Admin') || roles.includes('HOD');
    return String(roles).includes('Admin') || String(roles).includes('HOD');
  };

  const hasFeature = (feat) => {
    if (isAdmin()) return true;
    const perms = window.currentUser?.permissions;
    if (!perms || !perms.features) return true;
    const pageFeats = perms.features['all-tasks'];
    if (!pageFeats) return false;
    return pageFeats.includes(feat);
  };

  // HOD who is not also a true Admin: sees only their own department's team.
  // Mirrors isHODUser() in server.js — keep the two in sync.
  const isHOD = () => {
    const roles = window.currentUser?.roles;
    if (!roles) return false;
    const arr = Array.isArray(roles) ? roles : String(roles).split(',').map(r => r.trim());
    return arr.includes('HOD') && !arr.includes('Admin');
  };

  const currentUserName = () => window.currentUser?.name || '';
  const currentUserId   = () => window.currentUser?.id   || '';

  // A checklist's assignedTo / a delegation's doer is stored as free text and
  // can differ from the user's name in case or stray whitespace. Every doer
  // comparison goes through this — a raw `===` silently matches nothing, which
  // looks exactly like "All shows data but picking one employee shows none".
  const normName = (s) => String(s || '').trim().toLowerCase();
  const sameName = (a, b) => normName(a) === normName(b);
  const normDept = (d) => String(d || '').trim().toLowerCase();

  // Users the employee filter may list: everyone for Admin, only the HOD's own
  // department (themself included) for an HOD. The API already scopes the
  // rows the same way, so the dropdown just has to stop offering names whose
  // tasks the HOD can never receive.
  const filterableUsers = () => {
    if (!isHOD()) return _users;
    // Fresh off /api/users by id, not the login-time session snapshot — a
    // department assigned after login would otherwise match nobody.
    const myDept = normDept(_users.find(u => u.id === currentUserId())?.department ?? window.currentUser?.department);
    return _users.filter(u => normDept(u.department) === myDept || sameName(u.name, currentUserName()));
  };

  const fmt = (iso) => {
    if (!iso) return '—';
    return new Date(iso).toLocaleDateString('en-IN', { day: '2-digit', month: '2-digit', year: 'numeric' });
  };

  const getUserName = (id) => _users.find(u => u.id === id)?.name || id || '—';

  const STATUS_RANK = { revise: 0, revise_requested: 1, pending: 2, leave: 3, done: 4 };

  /* ─── column sort (click a header, like Google Sheets) ─────────────────── */
  const SORT_ACCESSORS = {
    description: t => (t.description || '').toLowerCase(),
    doer:        t => (t.doer || '').toLowerCase(),
    assignee:    t => getUserName(t.delegatedBy).toLowerCase(),
    dueDate:     t => t.dueDate ? new Date(t.dueDate).getTime() : -Infinity,
    frequency:   t => (t.frequency || '').toLowerCase(),
    remarks:     t => (t.remarks || '').toLowerCase(),
    status:      t => STATUS_RANK[t.status] ?? 99,
  };

  function sortTasks(tasks) {
    if (!_sortCol || !SORT_ACCESSORS[_sortCol]) return tasks;
    const accessor = SORT_ACCESSORS[_sortCol];
    const dir = _sortDir === 'desc' ? -1 : 1;
    return [...tasks].sort((a, b) => {
      const av = accessor(a), bv = accessor(b);
      if (av < bv) return -1 * dir;
      if (av > bv) return 1 * dir;
      return 0;
    });
  }

  function sortIndicator(col) {
    if (_sortCol !== col) return '';
    return _sortDir === 'asc'
      ? ' <span style="font-size:10px;">&#9650;</span>'
      : ' <span style="font-size:10px;">&#9660;</span>';
  }

  const TAB_TYPE = {
    'Delegation':     'delegation',
    'Checklist':      'Checklist',
    'FMS':            'FMS',
    'Delegate by Me': 'delegation',
  };

  const fmsEnabled = () => !!(window.currentUser?.featureFlags?.fms);

  function getBaseGroups(tab) {
    return (isAdmin() || tab === 'Delegate by Me')
      ? _grouped
      : _grouped.filter(g => sameName(g.doer, currentUserName()));
  }

  function tabCount(tabName) {
    const all = getBaseGroups(tabName).flatMap(g => g.tasks);
    if (tabName === 'Delegate by Me') {
      return all.filter(t =>
        (t.type || 'delegation').toLowerCase() === 'delegation' &&
        t.delegatedBy === currentUserId()
      ).length;
    }
    const wantType = TAB_TYPE[tabName];
    return wantType
      ? all.filter(t => (t.type || 'delegation').toLowerCase() === wantType.toLowerCase()).length
      : all.length;
  }

  function filterTasks(tasks) {
    let arr = tasks.slice();

    if (_tab === 'Delegate by Me') {
      arr = arr.filter(t =>
        (t.type || 'delegation').toLowerCase() === 'delegation' &&
        t.delegatedBy === currentUserId()
      );
    } else {
      const wantType = TAB_TYPE[_tab];
      if (wantType) arr = arr.filter(t => (t.type || 'delegation').toLowerCase() === wantType.toLowerCase());
    }

    if (_statusTab === 'Pending')   arr = arr.filter(t => t.status === 'pending' || t.status === 'revise');
    if (_statusTab === 'Completed') arr = arr.filter(t => t.status === 'done');

    if (_fromDate) arr = arr.filter(t => t.dueDate && new Date(t.dueDate) >= new Date(_fromDate));
    if (_toDate)   arr = arr.filter(t => t.dueDate && new Date(t.dueDate) <= new Date(_toDate));

    if (_search) {
      const s = _search.toLowerCase();
      arr = arr.filter(t =>
        (t.description || '').toLowerCase().includes(s) ||
        (t.client || '').toLowerCase().includes(s)
      );
    }

    arr.sort((a, b) => (STATUS_RANK[a.status] ?? 2) - (STATUS_RANK[b.status] ?? 2));
    return arr;
  }

  function getVisibleGroups() {
    return getBaseGroups(_tab)
      .filter(g => _employeeFilter === 'All' || sameName(g.doer, _employeeFilter))
      .map(g => ({ ...g, tasks: filterTasks(g.tasks) }))
      .filter(g => g.tasks.length > 0);
  }

  /* ─── data fetch ────────────────────────────────────────────────────────── */
  async function fetchData() {
    const [delegations, masters, users, completions, fmsTasks] = await Promise.all([
      Utils.apiFetch('/api/delegations'),
      // Only occurrences already due (or done): the list hides the rest, and a
      // year of pre-generated daily rows per checklist is most of the table.
      Utils.apiFetch('/api/masters?due=' + encodeURIComponent(new Date().toISOString().split('T')[0])),
      Utils.apiFetch('/api/users?lite=1'),
      Utils.apiFetch('/api/checklist-completions?idsOnly=1'),
      fmsEnabled() ? Utils.apiFetch('/api/fms-dashboard') : Promise.resolve([]),
    ]);
    if (!delegations || !masters || !users) return false;

    _users = users;

    // Each checklist master row is one dated occurrence (recurring series are pre-generated
    // as separate rows) — it's "done" once it has any completion at all, not just today's.
    const doneIds = new Set(
      (completions || []).map(c => c.master_id || c.masterId)
    );
    _masters = masters;
    _doneMasterIds = doneIds;
    // Any reload (a save, a delete) makes the cached full series stale.
    _mastersFull = null;
    if (_tab === 'Checklist' && _statusTab === 'Master') await loadFullMasters().catch(() => {});
    const todayStr = new Date().toISOString().split('T')[0];

    // Build grouped structure: merge delegations + checklist masters. Occurrences whose
    // due date hasn't arrived yet aren't shown — matches computeDashboard()'s server-side
    // "not due yet" gating, so a bulk-generated series doesn't flood the list at once.
    const allTasks = [
      ...delegations.map(d => ({ ...d, type: d.type || 'delegation' })),
      ...masters
        .filter(m => !m.startDate || m.startDate <= todayStr || doneIds.has(m.id))
        .map(m => ({
          id:          m.id,
          description: m.task,
          doer:        m.assignedTo || '',
          doerId:      null,
          delegatedBy: null,
          dueDate:     m.startDate || null,
          client:      '',
          // 'leave': the server found the doer's approved leave covering this
          // date (see getLeaveDayContext) — shown as On Leave, never as pending.
          // 'approval_pending': done by the doer, waiting on the approver
          // (Checklist Approval Method) — not finally complete yet.
          status:      doneIds.has(m.id) ? 'done' : m.awaitingApproval ? 'approval_pending' : (m.onLeave ? 'leave' : 'pending'),
          needsApproval: !!m.needsApproval,
          onLeave:     m.onLeave || '',
          type:        'Checklist',
          priority:    'Low',
          frequency:   m.frequency || '',
          remarks:     m.remarks || '',
          endDate:     m.endDate || m.end_date || '',
          url:         '',
          createdAt:   m.createdAt || m.created_at || '',
        })),
      // Row data itself lives in the live Google Sheet — these items already carry
      // the exact shape getMyFmsPendingRows() produces, mergeable as-is.
      ...(fmsTasks || []),
    ];

    // Group by doer
    const map = {};
    for (const t of allTasks) {
      const doer = t.doer || '(Unassigned)';
      if (!map[doer]) map[doer] = [];
      map[doer].push(t);
    }
    _grouped = Object.entries(map).map(([doer, tasks]) => ({ doer, tasks }));
    return true;
  }

  /* ─── API actions ───────────────────────────────────────────────────────── */
  async function updateStatus(id, status) {
    try {
      await Utils.apiFetch('/api/delegations', {
        method: 'PATCH',
        body: JSON.stringify({ id, status }),
      });
      await reload();
    } catch (e) {
      Utils.showToast(e.message, 'error');
    }
  }

  async function markChecklistDone(masterId) {
    try {
      const r = await Utils.apiFetch('/api/checklist-completions', {
        method: 'POST',
        body: JSON.stringify({ masterId }),
      });
      if (r?.pendingApproval) Utils.showToast('Sent for approval — it is complete once approved');
      // Remove from list locally (checklist done = not shown again until reset)
      await reload();
    } catch (e) {
      Utils.showToast(e.message, 'error');
    }
  }

  // FMS needs delay-reason/extra-field input, so it opens the same shared modal
  // the Dashboard and the FMS task page use, instead of completing in place.
  async function openFmsDoneModal(t) {
    try {
      const detail = await Utils.apiFetch(`/api/fms-tasks/${t.fmsId}`);
      const step = (detail?.steps || []).find(s => s.id === t.stepId);
      if (!step) { Utils.showToast('Step not found', 'error'); return; }
      window.FmsDoneModal.open({
        fmsId: t.fmsId, step,
        row: { rowNumber: t.rowNumber, planValue: t.planValue, data: t.details },
        onSaved: reload,
      });
    } catch (e) {
      Utils.showToast(e.message || 'Failed to open step', 'error');
    }
  }

  async function reopenTask(id, type) {
    if (!await Utils.showConfirm('This will move the task back to pending.', { title: 'Reopen Task', confirmText: 'Reopen' })) return;
    try {
      if (type === 'Checklist') {
        await Utils.apiFetch('/api/checklist-completions?masterId=' + encodeURIComponent(id), { method: 'DELETE' });
      } else {
        await Utils.apiFetch('/api/delegations', {
          method: 'PATCH',
          body: JSON.stringify({ id, status: 'pending' }),
        });
      }
      Utils.showToast('Task reopened');
      await reload();
    } catch (e) {
      Utils.showToast(e.message, 'error');
    }
  }

  async function deleteTask(id, type) {
    if (!await Utils.showConfirm('This will permanently remove the task.', { title: 'Delete Task', confirmText: 'Delete', danger: true })) return;
    try {
      if (type === 'Checklist') {
        await Utils.apiFetch('/api/masters?id=' + id, { method: 'DELETE' });
      } else {
        await Utils.apiFetch('/api/delegations?id=' + id, { method: 'DELETE' });
      }
      Utils.showToast('Task deleted');
      await reload();
    } catch (e) {
      Utils.showToast(e.message, 'error');
    }
  }

  async function deleteAllChecklists() {
    if (!await Utils.showConfirm(
      'This will permanently delete every Checklist task for every employee. Delegation tasks are not affected. This cannot be undone.',
      { title: 'Delete All Checklist Tasks?', confirmText: 'Delete All', danger: true }
    )) return;
    try {
      await Utils.apiFetch('/api/masters/all', { method: 'DELETE' });
      Utils.showToast('All checklist tasks deleted');
      await reload();
    } catch (e) {
      Utils.showToast(e.message, 'error');
    }
  }

  async function deleteChecklistsByDate() {
    const dateInput = document.getElementById('at-delete-by-date-input');
    const date = dateInput?.value;
    if (!date) { Utils.showToast('Please pick a due date first.', 'error'); return; }

    let count = 0;
    try {
      const res = await Utils.apiFetch(`/api/masters/count-by-date?date=${encodeURIComponent(date)}`);
      count = res?.count || 0;
    } catch (e) {
      Utils.showToast(e.message, 'error');
      return;
    }

    if (count === 0) { Utils.showToast('No checklist tasks have that due date.', 'warning'); return; }

    if (!await Utils.showConfirm(
      `This will permanently delete ${count} checklist task(s) whose due date is ${date}, across every employee. Delegation tasks are not affected. This cannot be undone.`,
      { title: `Delete ${count} Checklist Task(s)?`, confirmText: `Delete ${count}`, danger: true }
    )) return;

    try {
      const res = await Utils.apiFetch(`/api/masters/by-date?date=${encodeURIComponent(date)}`, { method: 'DELETE' });
      Utils.showToast(`${res?.deleted ?? count} checklist task(s) deleted`);
      await reload();
    } catch (e) {
      Utils.showToast(e.message, 'error');
    }
  }

  // The Master view folds every occurrence of a series — future ones too — so
  // it needs the unscoped list. Fetched on first open, reused until a reload.
  function loadFullMasters() {
    if (_mastersFull) return Promise.resolve(_mastersFull);
    if (!_mastersFullLoading) {
      _mastersFullLoading = Utils.apiFetch('/api/masters')
        .then(rows => { _mastersFull = Array.isArray(rows) ? rows : []; return _mastersFull; })
        .finally(() => { _mastersFullLoading = null; });
    }
    return _mastersFullLoading;
  }

  async function reload() {
    const ok = await fetchData();
    if (ok) renderContent();
  }

  /* ─── avatar ────────────────────────────────────────────────────────────── */
  function avatarHTML(name = '') {
    return window.UI.avatar(name, { size: 32 });
  }

  /* ─── escape ────────────────────────────────────────────────────────────── */
  const esc = Utils.esc;

  /* ─── status pill ───────────────────────────────────────────────────────── */
  function statusPill(status) {
    const map = {
      done:             { variant: 'success', label: 'Done' },
      revise:           { variant: 'warning', label: 'Shifted' },
      revise_requested: { variant: 'warning', label: 'Shifted' },
      pending:          { variant: 'danger',  label: 'Pending' },
      leave:            { variant: 'info',    label: 'On Leave' },
      approval_pending: { variant: 'warning', label: 'Awaiting Approval' },
    };
    const s = map[status] || map.pending;
    return window.UI.pill(s.label, { variant: s.variant });
  }

  /* ─── render task row ───────────────────────────────────────────────────── */
  function taskRowHTML(t, serial) {
    // FMS rows aren't owned by this app's CRUD — their data lives in the live
    // Google Sheet, so Edit/Delete/Shift don't apply, only Done.
    // Checklist occurrences are generated from the master, so they are not
    // edited one by one either — Edit is for delegations only.
    const canEdit   = t.type !== 'FMS' && t.type !== 'Checklist';
    const canDelete = t.type !== 'FMS';
    const canRevise = t.type !== 'Checklist' && t.type !== 'FMS' && t.status !== 'done' && t.status !== 'revise' && t.status !== 'revise_requested';
    const canDone   = t.status !== 'done' && t.status !== 'approval_pending';

    const editBtn = (canEdit && hasFeature('edit'))
      ? `<button class="at-action-btn at-btn-amber" title="Edit" onclick="window._atEditTask('${esc(t.id)}')">
           <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
         </button>`
      : '';

    const delBtn = (canDelete && hasFeature('delete'))
      ? `<button class="at-action-btn at-btn-red" title="Delete" onclick="window._atDeleteTask('${esc(t.id)}','${esc(t.type)}')">
           <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4h6v2"/></svg>
         </button>`
      : '';

    const doneBtn = t.status === 'approval_pending'
      ? `<button class="at-pill-btn at-pill-gray" title="Take it back from the approver" onclick="window._atReopenTask('${esc(t.id)}','${esc(t.type)}')"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>Withdraw</button>`
      : canDone
      ? (t.type === 'Checklist'
          ? `<button class="at-pill-btn at-pill-green" onclick="window._atChecklistDone('${esc(t.id)}')"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>Done</button>`
          : t.type === 'FMS'
          ? `<button class="at-pill-btn at-pill-green" onclick="window._atFmsDone('${esc(t.id)}')"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>Done</button>`
          : `<button class="at-pill-btn at-pill-green" onclick="window._atMarkDone('${esc(t.id)}')"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>Done</button>`)
      : `<button class="at-pill-btn at-pill-gray" onclick="window._atReopenTask('${esc(t.id)}','${esc(t.type)}')"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>Reopen</button>`;

    const reviseBtn = (canRevise && t.type !== 'Checklist')
      ? `<button class="at-pill-btn at-pill-amber" title="Shift this task to a new date" onclick="window._atMarkRevise('${esc(t.id)}')"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6"/></svg>Shift</button>`
      : '';

    const urlLink = t.url
      ? `<a href="${esc(Utils.safeUrl(t.url))}" target="_blank" rel="noopener noreferrer" style="flex-shrink:0;color:#0150AA;margin-top:2px" title="${esc(t.url)}">
           <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>
         </a>`
      : '';

    const transferredBadge = t.transferredFrom
      ? `<span style="display:inline-flex;align-items:center;gap:4px;font-size:10px;padding:2px 6px;border-radius:4px;background:#fef3c7;color:#92400e;border:1px solid #fde68a;margin-top:2px">
           &#x1F504; from ${esc(t.transferredFrom)}
         </span>`
      : '';

    return `
      <tr class="at-table-row" data-id="${esc(t.id)}">
        <td class="at-td at-c-num" style="font-size:11px;color:#94a3b8;font-family:monospace;padding-right:4px">${serial}</td>
        <td class="at-td at-c-act">
          <div style="display:flex;align-items:center;gap:3px;flex-wrap:wrap">
            ${editBtn}${delBtn}${doneBtn}${reviseBtn}
          </div>
        </td>
        <td class="at-td at-c-desc" style="max-width:280px">
          <div style="display:flex;align-items:flex-start;gap:4px">
            <span style="font-weight:500;color:#1e293b">${esc(t.description)}</span>
            ${urlLink}
          </div>
          ${t.type === 'FMS' && Array.isArray(t.details) && t.details.length ? `<div style="display:flex;flex-wrap:wrap;gap:4px;margin-top:4px;">${t.details.map(d => `<span style="font-size:10px;background:#f8fafc;border:1px solid #e2e8f0;color:#475569;border-radius:5px;padding:1px 6px;white-space:nowrap;"><b>${esc(d.header)}:</b> ${esc(d.value) || '—'}</span>`).join('')}</div>` : ''}
          ${transferredBadge}
        </td>
        <td class="at-td at-c-doer" data-label="Doer" style="color:#475569;white-space:nowrap">${esc(t.doer || '—')}</td>
        <td class="at-td${t.delegatedBy ? '' : ' at-c-empty'}" data-label="Assignee" style="color:#64748b;white-space:nowrap">${esc(getUserName(t.delegatedBy))}</td>
        <td class="at-td" data-label="Due" style="white-space:nowrap;font-size:12px;${t.overdue ? 'color:#dc2626;font-weight:700;' : 'color:#64748b;'}">${fmt(t.dueDate)}</td>
        <td class="at-td${t.frequency ? '' : ' at-c-empty'}" data-label="Frequency" style="color:#64748b;white-space:nowrap;font-size:12px">${esc(t.frequency ? t.frequency.charAt(0).toUpperCase() + t.frequency.slice(1) : '—')}</td>
        <td class="at-td${t.remarks ? '' : ' at-c-empty'}" data-label="Remarks" style="color:#94a3b8;max-width:160px;font-size:12px">${esc(t.remarks || '—')}</td>
        <td class="at-td at-c-status">${statusPill(t.status)}</td>
      </tr>`;
  }

  /* ─── render group row ──────────────────────────────────────────────────── */
  function groupHTML(g, groupIdx, startSerial) {
    const pending   = g.tasks.filter(t => t.status === 'pending').length;
    const completed = g.tasks.filter(t => t.status === 'done').length;
    const revised   = g.tasks.filter(t => t.status === 'revise').length;
    const onLeave   = g.tasks.filter(t => t.status === 'leave').length;
    const open      = !!_expanded[g.doer];
    const endSerial = startSerial + g.tasks.length - 1;
    // One page of rows per expanded group — "Expand all" on a busy month used
    // to put every task of every doer into the DOM at once.
    const pg = open ? Utils.pageSlice(sortTasks(g.tasks), _groupPage['t:' + g.doer], GROUP_PAGE_SIZE) : null;

    const pills = [
      completed > 0 ? window.UI.pill(`${completed} done`, { variant: 'success' })  : '',
      pending   > 0 ? window.UI.pill(`${pending} pending`, { variant: 'danger' })   : '',
      revised   > 0 ? window.UI.pill(`${revised} shifted`, { variant: 'warning' })  : '',
      onLeave   > 0 ? window.UI.pill(`${onLeave} on leave`, { variant: 'info' })    : '',
    ].join('');

    const sortTh = (col, label) =>
      `<th class="at-th at-th-sort" data-sort="${col}" style="cursor:pointer;user-select:none;white-space:nowrap;" title="Sort by ${label}">${label}${sortIndicator(col)}</th>`;

    const tableHTML = open ? `
      <div style="border-top:1px solid #f1f5f9;overflow-x:auto">
        <table class="at-tbl" style="width:100%;border-collapse:collapse;font-size:13px">
          <thead>
            <tr style="background:#f8fafc">
              <th class="at-th">#</th>
              <th class="at-th">Action</th>
              ${sortTh('description', 'Description')}
              ${sortTh('doer', 'Doer')}
              ${sortTh('assignee', 'Assignee')}
              ${sortTh('dueDate', 'Due Date')}
              ${sortTh('frequency', 'Frequency')}
              ${sortTh('remarks', 'Remarks')}
              ${sortTh('status', 'Status')}
            </tr>
          </thead>
          <tbody>
            ${pg.rows.map((t, i) => taskRowHTML(t, startSerial + pg.offset + i)).join('')}
          </tbody>
        </table>
        ${Utils.pagerHTML('t:' + g.doer, pg)}
      </div>` : '';

    return `
      <li style="border-bottom:1px solid #f1f5f9">
        <button class="at-group-btn" onclick="window._atToggleGroup('${esc(g.doer)}')"
          style="width:100%;padding:12px 20px;display:flex;align-items:center;justify-content:space-between;background:none;border:none;cursor:pointer;text-align:left;transition:background 0.15s"
          onmouseover="this.style.background='#f8fafc'" onmouseout="this.style.background='none'">
          <span class="at-g-left" style="display:flex;align-items:center;gap:12px">
            <span style="color:#94a3b8;transition:transform 0.2s;transform:rotate(${open ? 90 : 0}deg);display:inline-flex">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>
            </span>
            <span class="at-g-serial" style="font-size:12px;font-family:monospace;color:#94a3b8;min-width:20px;text-align:right">${groupIdx + 1}.</span>
            ${avatarHTML(g.doer)}
            <span style="font-weight:500;color:#1e293b;font-size:14px">${esc(g.doer)}</span>
            <span class="at-g-meta" style="font-size:12px;color:#94a3b8">(${g.tasks.length} task${g.tasks.length === 1 ? '' : 's'} · #${startSerial}–#${endSerial})</span>
          </span>
          <div class="at-g-pills" style="display:flex;gap:6px;align-items:center">${pills}</div>
        </button>
        ${tableHTML}
      </li>`;
  }

  /* ─── Checklist master view ─────────────────────────────────────────────
     A recurring checklist is stored as one row per dated occurrence, so the
     ordinary list shows "Send GST summary" thirty times for a daily task.
     The Master tab folds those back into one line per task per doer
     ("master mai ek task ek baar aaye") with its frequency and the next
     occurrence that is still to be done. Same scoping and filters as the
     list: non-admins see their own, the employee filter and search apply. */
  function masterRows() {
    const todayStr = new Date().toISOString().split('T')[0];
    const admin = isAdmin();
    const me = currentUserName();
    const s = _search.toLowerCase();
    const map = new Map();
    for (const m of (_mastersFull || [])) {
      const doer = m.assignedTo || '(Unassigned)';
      if (!admin && !sameName(doer, me)) continue;
      if (_employeeFilter !== 'All' && !sameName(doer, _employeeFilter)) continue;
      const task = String(m.task || '').trim();
      if (s && !task.toLowerCase().includes(s)) continue;
      const key = doer + ' ' + task.toLowerCase();
      if (!map.has(key)) map.set(key, { doer, task, frequency: '', remarks: '', total: 0, done: 0, leave: 0, nextDue: null, lastDone: null, overdue: false, anyId: m.id, ids: [], approval: false, approvalFrom: null, approverName: '' });
      const r = map.get(key);
      r.ids.push(m.id);
      // Approval Method is on while any still-open occurrence carries it.
      if (m.needsApproval && !_doneMasterIds.has(m.id)) {
        r.approval = true;
        if (m.approverName) r.approverName = m.approverName;
        if (m.startDate && (!r.approvalFrom || m.startDate < r.approvalFrom)) r.approvalFrom = m.startDate;
      }
      if (m.frequency && !r.frequency) r.frequency = m.frequency;
      if (m.remarks && !r.remarks) r.remarks = m.remarks;
      const due = m.startDate || null;
      if (_doneMasterIds.has(m.id)) {
        r.total++;
        r.done++;
        if (due && (!r.lastDone || due > r.lastDone)) r.lastDone = due;
      } else if (m.onLeave) {
        // Inside the doer's approved leave: counted on its own, outside the
        // total, so "N pending" is only the days they were actually at work.
        r.leave++;
      } else {
        r.total++;
        if (due && (!r.nextDue || due < r.nextDue)) r.nextDue = due;
      }
    }
    const rows = [...map.values()];
    for (const r of rows) r.overdue = !!r.nextDue && r.nextDue < todayStr;
    rows.sort((a, b) => a.doer.localeCompare(b.doer) || a.task.localeCompare(b.task));
    rows.forEach((r, i) => { r.idx = i; });
    _masterRowsCache = rows;
    return rows;
  }

  // Master rows are the whole series (every dated occurrence of one task for
  // one doer), so Edit and Delete here act on all of those ids at once. Only
  // Admin/HOD get the buttons — plain users see the Master view read-only.
  const canManageMasters = () => isAdmin();

  function masterActionsHTML(r) {
    if (!canManageMasters()) return '';
    const editBtn = hasFeature('edit')
      ? `<button class="at-action-btn at-btn-amber" title="Edit all ${r.ids.length} occurrence${r.ids.length === 1 ? '' : 's'}" onclick="window._atEditMaster(${r.idx})">
           <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
         </button>`
      : '';
    const delBtn = hasFeature('delete')
      ? `<button class="at-action-btn at-btn-red" title="Delete all ${r.ids.length} occurrence${r.ids.length === 1 ? '' : 's'}" onclick="window._atDeleteMaster(${r.idx})">
           <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4h6v2"/></svg>
         </button>`
      : '';
    return `<div style="display:flex;gap:2px">${editBtn}${delBtn}</div>`;
  }

  async function deleteMasterSeries(r) {
    const n = r.ids.length;
    const ok = await Utils.showConfirm(
      `This will permanently remove "${r.task}" for ${r.doer} — all ${n} occurrence${n === 1 ? '' : 's'}, done ones included.`,
      { title: 'Delete Checklist Task', confirmText: 'Delete', danger: true });
    if (!ok) return;
    try {
      // Sequential, not Promise.all — same reason the bulk transfer is: a burst
      // of parallel deletes on a big series is what trips the server up.
      for (const id of r.ids) await Utils.apiFetch('/api/masters?id=' + encodeURIComponent(id), { method: 'DELETE' });
      Utils.showToast(`Checklist task deleted (${n} occurrence${n === 1 ? '' : 's'})`);
      await reload();
    } catch (e) {
      Utils.showToast(e.message, 'error');
      await reload();
    }
  }

  /* Master view sort ("master checklist mai date wise sort option do").
     The default keeps doers A–Z with their tasks A–Z. Any other sort orders
     every row by that column first, so the doer groups follow it too — sorted
     by Next Due Date, the doer with the soonest task comes first. Rows with
     no date (all done / never done) always go last, whichever direction. */
  const MASTER_SORTS = [
    ['doer:asc',      'Doer (A–Z)'],
    ['nextDue:asc',   'Next due date — earliest first'],
    ['nextDue:desc',  'Next due date — latest first'],
    ['lastDone:desc', 'Last done — most recent first'],
    ['lastDone:asc',  'Last done — oldest first'],
    ['task:asc',      'Task (A–Z)'],
  ];
  function sortMasterRows(rows) {
    if (_mSortCol === 'doer') return rows;
    const dir = _mSortDir === 'desc' ? -1 : 1;
    const key = (r) => _mSortCol === 'task' ? r.task.toLowerCase()
      : _mSortCol === 'frequency' ? (r.frequency || '').toLowerCase()
      : (r[_mSortCol] || '');
    return [...rows].sort((a, b) => {
      const av = key(a), bv = key(b);
      if (!av !== !bv) return av ? -1 : 1;
      return (av < bv ? -1 : av > bv ? 1 : 0) * dir
        || a.doer.localeCompare(b.doer) || a.task.localeCompare(b.task);
    });
  }
  function masterSortTh(col, label) {
    const ind = _mSortCol !== col ? '' : _mSortDir === 'asc'
      ? ' <span style="font-size:9px;">&#9650;</span>'
      : ' <span style="font-size:9px;">&#9660;</span>';
    return `<th class="at-th at-th-sort at-th-msort" data-msort="${col}" style="cursor:pointer;user-select:none;" title="Sort by ${label}">${label}${ind}</th>`;
  }

  // Master rows folded per doer, in the same shape as the task groups so the
  // expand/collapse controls and _expanded work for both views alike.
  function masterGroups(rows) {
    const map = new Map();
    for (const r of sortMasterRows(rows)) {
      if (!map.has(r.doer)) map.set(r.doer, { doer: r.doer, rows: [] });
      map.get(r.doer).rows.push(r);
    }
    return [...map.values()];
  }

  function masterGroupHTML(g, groupIdx, startSerial) {
    const cap = (f) => f ? f.charAt(0).toUpperCase() + f.slice(1) : '—';
    const open      = !!_expanded[g.doer];
    const endSerial = startSerial + g.rows.length - 1;
    const pg = open ? Utils.pageSlice(g.rows, _groupPage['m:' + g.doer], GROUP_PAGE_SIZE) : null;
    const pendingCnt = g.rows.reduce((n, r) => n + (r.total - r.done), 0);
    const overdueCnt = g.rows.filter(r => r.overdue).length;
    const doneAll    = g.rows.filter(r => r.total > 0 && r.done === r.total).length;
    const pills = [
      doneAll    > 0 ? window.UI.pill(`${doneAll} all done`, { variant: 'success' })   : '',
      pendingCnt > 0 ? window.UI.pill(`${pendingCnt} pending`, { variant: 'danger' })  : '',
      overdueCnt > 0 ? window.UI.pill(`${overdueCnt} overdue`, { variant: 'warning' }) : '',
    ].join('');

    const tableHTML = open ? `
      <div style="border-top:1px solid #f1f5f9;overflow-x:auto">
        <table class="at-tbl" style="width:100%;border-collapse:collapse;font-size:13px">
          <thead>
            <tr style="background:#f8fafc">
              <th class="at-th">#</th>
              ${canManageMasters() ? '<th class="at-th">Action</th>' : ''}
              ${masterSortTh('task', 'Task')}
              ${masterSortTh('frequency', 'Frequency')}
              ${masterSortTh('nextDue', 'Next Due Date')}
              ${masterSortTh('lastDone', 'Last Done')}
              <th class="at-th">Occurrences</th>
              <th class="at-th" title="Approval Method — the doer's Done waits for approval">Approval</th>
              <th class="at-th">Remarks</th>
            </tr>
          </thead>
          <tbody>
            ${pg.rows.map((r, i) => `
              <tr class="at-table-row">
                <td class="at-td at-c-num" style="font-size:11px;color:#94a3b8;font-family:monospace">${startSerial + pg.offset + i}</td>
                ${canManageMasters() ? `<td class="at-td at-c-act">${masterActionsHTML(r)}</td>` : ''}
                <td class="at-td at-c-desc" style="max-width:320px;font-weight:500;color:#1e293b">${esc(r.task)}</td>
                <td class="at-td${r.frequency ? '' : ' at-c-empty'}" data-label="Frequency" style="color:#64748b;white-space:nowrap;font-size:12px">${esc(cap(r.frequency))}</td>
                <td class="at-td" data-label="Next Due" style="white-space:nowrap;font-size:12px;${r.overdue ? 'color:#dc2626;font-weight:700;' : 'color:#1e293b;font-weight:600;'}">
                  ${r.nextDue ? fmt(r.nextDue) + (r.overdue ? ' <span style="font-size:10px;font-weight:600;">(overdue)</span>' : '') : '<span style="color:#94a3b8;font-weight:400;">All done</span>'}
                </td>
                <td class="at-td${r.lastDone ? '' : ' at-c-empty'}" data-label="Last Done" style="color:#64748b;white-space:nowrap;font-size:12px">${r.lastDone ? fmt(r.lastDone) : '—'}</td>
                <td class="at-td" data-label="Occurrences" style="white-space:nowrap;font-size:12px">
                  ${window.UI.pill(`${r.done} done`, { variant: 'success' })} ${r.total - r.done > 0 ? window.UI.pill(`${r.total - r.done} pending`, { variant: 'danger' }) : ''} ${r.leave > 0 ? window.UI.pill(`${r.leave} on leave`, { variant: 'info' }) : ''}
                </td>
                <td class="at-td" data-label="Approval" style="white-space:nowrap;font-size:11.5px">
                  <label style="display:inline-flex;gap:6px;align-items:center;cursor:${canManageMasters() ? 'pointer' : 'default'};" title="${r.approval ? esc(`Approval by ${r.approverName || '—'}${r.approvalFrom ? ' from ' + fmt(r.approvalFrom) : ''}`) : 'Tick to need approval from the next scheduled date'}">
                    <input type="checkbox" ${r.approval ? 'checked' : ''} ${canManageMasters() ? `onchange="window._atMasterApproval(${r.idx}, this)"` : 'disabled'} />
                    ${r.approval ? `<span style="color:#92400e;">${esc(r.approverName || 'On')}${r.approvalFrom ? ' · from ' + fmt(r.approvalFrom) : ''}</span>` : '<span style="color:#94a3b8;">Off</span>'}
                  </label>
                </td>
                <td class="at-td${r.remarks ? '' : ' at-c-empty'}" data-label="Remarks" style="color:#94a3b8;max-width:180px;font-size:12px">${esc(r.remarks || '—')}</td>
              </tr>`).join('')}
          </tbody>
        </table>
        ${Utils.pagerHTML('m:' + g.doer, pg)}
      </div>` : '';

    return `
      <li style="border-bottom:1px solid #f1f5f9">
        <button class="at-group-btn" onclick="window._atToggleGroup('${esc(g.doer)}')"
          style="width:100%;padding:12px 20px;display:flex;align-items:center;justify-content:space-between;background:none;border:none;cursor:pointer;text-align:left;transition:background 0.15s"
          onmouseover="this.style.background='#f8fafc'" onmouseout="this.style.background='none'">
          <span class="at-g-left" style="display:flex;align-items:center;gap:12px">
            <span style="color:#94a3b8;transition:transform 0.2s;transform:rotate(${open ? 90 : 0}deg);display:inline-flex">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>
            </span>
            <span class="at-g-serial" style="font-size:12px;font-family:monospace;color:#94a3b8;min-width:20px;text-align:right">${groupIdx + 1}.</span>
            ${avatarHTML(g.doer)}
            <span style="font-weight:500;color:#1e293b;font-size:14px">${esc(g.doer)}</span>
            <span class="at-g-meta" style="font-size:12px;color:#94a3b8">(${g.rows.length} master task${g.rows.length === 1 ? '' : 's'} · #${startSerial}–#${endSerial})</span>
          </span>
          <div class="at-g-pills" style="display:flex;gap:6px;align-items:center">${pills}</div>
        </button>
        ${tableHTML}
      </li>`;
  }

  function masterViewHTML(groups) {
    if (!groups.length) {
      return `<div style="padding:56px;text-align:center">
        <div style="font-size:14px;font-weight:500;color:#475569">No checklist tasks match the filters</div>
        <div style="font-size:12px;color:#94a3b8;margin-top:4px">Try clearing search or the employee filter.</div>
      </div>`;
    }
    let serial = 1;
    return `<ul style="list-style:none;margin:0;padding:0">
      ${groups.map((g, i) => { const s = serial; serial += g.rows.length; return masterGroupHTML(g, i, s); }).join('')}
    </ul>`;
  }

  /* ─── main content render ───────────────────────────────────────────────── */
  function renderContent() {
    const el = document.getElementById('main-content');
    if (!el) return;

    // New tab / filter / search / sort → every group starts again at page 1.
    const sig = JSON.stringify([_tab, _statusTab, _search, _employeeFilter, _fromDate, _toDate, _sortCol, _sortDir, _mSortCol, _mSortDir]);
    if (sig !== _pageSig) { _pageSig = sig; _groupPage = {}; }

    const visGroups = getVisibleGroups();
    const totalTasks = visGroups.reduce((s, g) => s + g.tasks.length, 0);

    const admin = isAdmin();

    /* top action buttons */
    const actionBtns = admin
      ? `<div class="at-actions">
         <div class="at-act-group">
           ${hasFeature('delegate') ? `<button id="at-delegate-btn" class="at-btn at-btn-primary">
             <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14M5 12h14"/></svg>
             Delegate Task
           </button>` : ''}
           <button id="at-checklist-btn" class="at-btn at-btn-secondary">
             <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14M5 12h14"/></svg>
             Checklist
           </button>
           ${hasFeature('transfer') ? `<button id="at-transfer-btn" class="at-btn at-btn-secondary">
             <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m17 3 4 4-4 4"/><path d="M21 7H4"/><path d="m7 21-4-4 4-4"/><path d="M3 17h17"/></svg>
             Transfer
           </button>` : ''}
         </div>
         <div class="at-act-group" role="group" aria-label="Bulk delete">
           <button id="at-checklist-delete-all-btn" class="at-btn at-btn-danger-outline">
             <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>
             Delete All Checklist
           </button>
           <div class="at-del-date">
             <input id="at-delete-by-date-input" type="date" aria-label="Due date to delete" />
             <button id="at-delete-by-date-btn" class="at-btn at-btn-danger-outline">
               Delete by Due Date
             </button>
           </div>
         </div>
         </div>`
      : `<button id="at-my-transfer-btn" class="at-btn at-btn-secondary">
           <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m17 3 4 4-4 4"/><path d="M21 7H4"/><path d="m7 21-4-4 4-4"/><path d="M3 17h17"/></svg>
           Transfer My Tasks
         </button>`;

    /* tab buttons */
    const tabList = ['Delegation', 'Checklist', ...(fmsEnabled() ? ['FMS'] : []), 'Delegate by Me'];
    const tabBtns = tabList.map(t => {
      const cnt   = tabCount(t);
      const active = t === _tab;
      return `<button class="at-seg-btn${active ? ' at-seg-active' : ''}" data-tab="${esc(t)}">
        ${esc(t)}
        <span style="display:inline-flex;align-items:center;justify-content:center;min-width:18px;height:18px;border-radius:999px;font-size:10px;font-weight:700;padding:0 3px;background:${active ? 'rgba(255,255,255,0.3)' : '#e2e8f0'};color:${active ? 'inherit' : '#475569'}">${cnt}</span>
      </button>`;
    }).join('');

    /* employee filter (admin only) */
    const empFilter = admin
      ? `<select id="at-emp-filter" style="height:32px;padding:0 8px;border:1px solid #e2e8f0;border-radius:6px;font-size:13px;background:#fff">
           <option value="All">${isHOD() ? 'All (My Team)' : 'All Employees'}</option>
           ${filterableUsers().map(u => `<option value="${esc(u.name)}"${sameName(_employeeFilter, u.name) ? ' selected' : ''}>${esc(u.name)}</option>`).join('')}
         </select>`
      : '';

    const masterMode = _tab === 'Checklist' && _statusTab === 'Master';

    /* clear filters btn */
    const clearBtn = ((!masterMode && (_fromDate || _toDate)) || _employeeFilter !== 'All')
      ? `<button id="at-clear-filters" style="display:inline-flex;align-items:center;gap:4px;padding:4px 10px;border-radius:6px;font-size:12px;font-weight:500;color:#64748b;background:#f1f5f9;border:none;cursor:pointer">
           <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18M6 6l12 12"/></svg>
           Clear
         </button>`
      : '';

    /* status tabs — the Checklist tab gets a fourth, Master: each recurring
       task once, with its frequency and next due date, instead of one row
       per dated occurrence. */
    const statusBtns = ['All', 'Pending', 'Completed', ...(_tab === 'Checklist' ? ['Master'] : [])].map(t =>
      `<button class="at-seg-btn${_statusTab === t ? ' at-seg-active' : ''}" data-stab="${esc(t)}">${esc(t)}</button>`
    ).join('');
    // The full series arrives on demand; until it has, the list card shows a
    // loader and the page renders again when it lands.
    const masterLoading = masterMode && !_mastersFull;
    if (masterLoading) {
      loadFullMasters()
        .then(() => { if (_tab === 'Checklist' && _statusTab === 'Master') renderContent(); })
        .catch(e => Utils.showToast(e.message || 'Could not load checklist masters', 'error'));
    }
    const masterRowsList = masterMode && !masterLoading ? masterRows() : [];
    const masterGroupsList = masterMode && !masterLoading ? masterGroups(masterRowsList) : [];

    /* groups list */
    let serial = 1;
    const groupsHTML = visGroups.length === 0
      ? `<div style="padding:56px;text-align:center">
           <div style="width:56px;height:56px;border-radius:12px;background:#f1f5f9;display:grid;place-items:center;margin:0 auto 12px">
             <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="#94a3b8" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 5H7a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2"/><rect x="9" y="3" width="6" height="4" rx="1"/></svg>
           </div>
           <div style="font-size:14px;font-weight:500;color:#475569">No tasks match the filters</div>
           <div style="font-size:12px;color:#94a3b8;margin-top:4px">Try clearing search or changing the tab.</div>
         </div>`
      : `<ul style="list-style:none;margin:0;padding:0">
           ${visGroups.map((g, i) => {
             const s = serial;
             serial += g.tasks.length;
             return groupHTML(g, i, s);
           }).join('')}
         </ul>`;

    el.innerHTML = `
      <style>
        .at-btn { display:inline-flex;align-items:center;gap:6px;padding:7px 14px;border-radius:8px;font-size:13px;font-weight:500;border:1px solid transparent;cursor:pointer;transition:opacity 0.15s }
        .at-btn:hover { opacity:0.85 }
        .at-btn-primary  { background:var(--color-primary);color:#fff;border-color:var(--color-primary) }
        .at-btn-secondary { background:var(--surface);color:var(--text-secondary);border-color:var(--border-base) }
        .at-btn-danger-outline { background:var(--surface);color:var(--color-danger-text);border-color:var(--color-danger-border) }
        .at-btn-sm { padding:4px 10px;font-size:12px;gap:4px }
        .at-actions { display:flex;gap:8px 16px;flex-wrap:wrap;align-items:center;justify-content:space-between;width:100% }
        .at-act-group { display:flex;gap:8px;flex-wrap:wrap;align-items:center }
        .at-del-date { display:flex;align-items:center;gap:4px;border:1px solid var(--color-danger-border);border-radius:8px;padding:2px 2px 2px 10px;background:var(--surface) }
        .at-del-date input { border:none;background:transparent;font-size:12.5px;color:var(--text-primary);outline:none;font-family:inherit }
        .at-del-date .at-btn { padding:5px 10px;border-color:transparent;background:var(--color-danger-bg) }
        .at-list-head { display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:10px 16px;border-bottom:1px solid var(--border-light);font-size:13px;color:var(--text-secondary) }
        .at-list-head b { color:var(--text-primary) }
        .at-seg { display:inline-flex;border:1px solid var(--border-base);border-radius:8px;overflow:hidden }
        .at-seg-btn { padding:6px 14px;font-size:13px;font-weight:500;background:var(--surface);color:var(--text-secondary);border:none;cursor:pointer;display:inline-flex;align-items:center;gap:6px;transition:background 0.15s }
        .at-seg-btn:not(:last-child) { border-right:1px solid var(--border-base) }
        .at-seg-active { background:var(--color-primary);color:#fff }
        /* Row actions: bordered + iconed + 6px corners, so they can't be read as
           the round status pills beside them. */
        .at-pill-btn { display:inline-flex;align-items:center;gap:4px;min-height:28px;padding:0 10px;border-radius:var(--radius-sm);font-size:12px;font-weight:600;border:1px solid;cursor:pointer;font-family:inherit;box-shadow:var(--shadow-xs);transition:background 0.15s,border-color 0.15s }
        .at-pill-btn:focus-visible { outline:2px solid var(--color-primary);outline-offset:2px }
        .at-pill-green { background:var(--color-success-bg);color:var(--color-success-text);border-color:var(--color-success-border) }
        .at-pill-amber { background:var(--color-warning-bg);color:var(--color-warning-text);border-color:var(--color-warning-border) }
        .at-pill-gray  { background:var(--surface);color:var(--color-neutral-text);border-color:var(--border-strong) }
        .at-pill-green:hover { border-color:var(--color-success-text) }
        .at-pill-amber:hover { border-color:var(--color-warning-text) }
        .at-pill-gray:hover  { background:var(--surface-alt) }
        .at-action-btn { width:28px;height:28px;border-radius:6px;display:grid;place-items:center;border:none;cursor:pointer;background:transparent;transition:background 0.15s }
        .at-btn-amber { color:var(--color-warning) } .at-btn-amber:hover { background:var(--color-warning-bg) }
        .at-btn-red   { color:var(--color-danger) }  .at-btn-red:hover   { background:var(--color-danger-bg) }
        .at-th { padding:10px 12px;text-align:left;font-size:12px;font-weight:600;color:var(--text-secondary);white-space:nowrap;border-bottom:1px solid var(--border-light) }
        .at-th-sort:hover { color:var(--color-primary) }
        .at-td { padding:10px 12px;vertical-align:middle;border-bottom:1px solid var(--border-light) }
        .at-table-row:hover { background:var(--surface-alt) }
        .at-card { background:var(--surface);border:1px solid var(--border-base);border-radius:12px;overflow:hidden }
        .at-input { height:34px;padding:0 10px;border:1px solid var(--border-base);border-radius:6px;font-size:13px;background:var(--surface);outline:none;color:var(--text-primary) }
        .at-input:focus { border-color:var(--color-primary) }

        /* Phone: rows become cards, filter bar stacks, modals open as bottom sheets */
        @media (max-width: 767px) {
          .at-actions { width:100% }
          .at-act-group { width:100% }
          .at-act-group > .at-btn { flex:1 1 auto; justify-content:center }
          .at-del-date { flex:1 1 100% }
          .at-del-date input { flex:1; min-width:0 }

          .at-filterbar { padding:12px !important; gap:10px !important }
          .at-filterbar .at-divider, .at-filterbar .at-spacer { display:none }
          .at-seg { max-width:100%; overflow-x:auto; -webkit-overflow-scrolling:touch; scrollbar-width:none }
          .at-seg::-webkit-scrollbar { display:none }
          .at-seg-btn { white-space:nowrap; flex-shrink:0; padding:8px 12px }
          #at-tab-seg, #at-emp-filter, .at-dates, .at-search-wrap { width:100% }
          #at-emp-filter { height:38px !important }
          .at-dates input { flex:1; min-width:0; width:auto }
          .at-search-wrap input { width:100% !important; height:38px }
          .at-list-head { padding:10px 12px }

          .at-group-btn { flex-wrap:wrap; gap:6px; padding:12px 14px !important }
          .at-g-left { gap:10px !important; min-width:0; flex:1 1 100% }
          .at-g-serial { display:none }
          .at-g-meta { font-size:11px !important }
          .at-g-pills { flex-wrap:wrap; padding-left:26px }

          .at-tbl thead { display:none }
          .at-tbl, .at-tbl tbody { display:block; width:100% }
          .at-tbl tr.at-table-row { display:grid; grid-template-columns:minmax(0,1fr) auto; column-gap:10px; row-gap:5px; padding:12px 14px; border-bottom:1px solid var(--border-light) }
          .at-tbl tr.at-table-row:hover { background:none }
          .at-tbl td.at-td { display:block; padding:0; border:none; max-width:none !important; white-space:normal !important }
          .at-tbl td.at-c-num, .at-tbl td.at-c-doer, .at-tbl td.at-c-empty { display:none !important }
          .at-tbl td.at-c-desc { grid-column:1; grid-row:1; font-size:13.5px }
          .at-tbl td.at-c-status { grid-column:2; grid-row:1; align-self:start }
          .at-tbl td[data-label] { grid-column:1 / -1; display:flex; gap:8px; font-size:12px }
          .at-tbl td[data-label]::before { content:attr(data-label); flex:0 0 84px; color:#94a3b8; font-weight:500 }
          .at-tbl td.at-c-act { grid-column:1 / -1; order:1; margin-top:6px }
          .at-tbl td.at-c-act .at-pill-btn { padding:7px 16px; font-size:12px }
          .at-tbl td.at-c-act .at-action-btn { width:36px; height:36px }

          .at-modal-overlay { align-items:flex-end !important; padding:0 !important }
          .at-modal-box { max-width:100% !important; max-height:92vh !important; border-radius:16px 16px 0 0 !important }
          .at-modal-box [style*="grid-template-columns:1fr 1fr"] { grid-template-columns:1fr !important }
        }
      </style>

      <div style="display:flex;flex-direction:column;gap:20px">

        <!-- Top actions -->
        <div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px">
          ${actionBtns}
        </div>

        <!-- Filter bar -->
        <div class="at-card at-filterbar" style="padding:12px 16px;display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <div class="at-seg" id="at-tab-seg">${tabBtns}</div>
          <div class="at-seg" id="at-status-seg" role="group" aria-label="Status">${statusBtns}</div>
          <div class="at-divider" style="width:1px;height:24px;background:var(--border-base);margin:0 4px"></div>
          ${empFilter}
          ${masterMode ? '' : `
          <div class="at-dates" style="display:flex;align-items:center;gap:8px">
            <input type="date" id="at-from-date" value="${_fromDate}" class="at-input" style="width:auto" aria-label="From date" />
            <span style="font-size:12px;color:var(--text-muted)" aria-hidden="true">to</span>
            <input type="date" id="at-to-date" value="${_toDate}" class="at-input" style="width:auto" aria-label="To date" />
          </div>`}
          ${clearBtn}
          <div class="at-spacer" style="flex:1"></div>
          <div class="at-search-wrap" style="position:relative">
            <svg style="position:absolute;left:10px;top:50%;transform:translateY(-50%);pointer-events:none" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#94a3b8" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/></svg>
            <input id="at-search" type="text" placeholder="Search description, client…" value="${esc(_search)}"
              class="at-input" style="padding-left:34px;width:220px" />
          </div>
        </div>

        <!-- Groups (or the Checklist master table), with its summary and
             expand/collapse controls in the card's own header -->
        <div class="at-card">
          <div class="at-list-head">
            <span>
            ${masterMode
              ? `<b>${new Set(masterRowsList.map(r => r.doer)).size}</b> doer${new Set(masterRowsList.map(r => r.doer)).size === 1 ? '' : 's'} ·
                 <b>${masterRowsList.length}</b> master task${masterRowsList.length === 1 ? '' : 's'}`
              : `<b>${visGroups.length}</b> doer${visGroups.length === 1 ? '' : 's'} ·
                 <b>${totalTasks}</b> task${totalTasks === 1 ? '' : 's'}`}
            </span>
            <button id="at-expand-all" type="button" class="at-btn at-btn-secondary at-btn-sm">Expand all</button>
            <button id="at-collapse-all" type="button" class="at-btn at-btn-secondary at-btn-sm">Collapse all</button>
            <span style="flex:1"></span>
            ${masterMode ? `<select id="at-master-sort" title="Sort master tasks" style="height:28px;padding:0 6px;border:1px solid #e2e8f0;border-radius:6px;font-size:12px;background:#fff;color:#475569">
              ${MASTER_SORTS.map(([v, l]) => `<option value="${v}"${v === _mSortCol + ':' + _mSortDir ? ' selected' : ''}>Sort: ${l}</option>`).join('')}
              ${MASTER_SORTS.some(([v]) => v === _mSortCol + ':' + _mSortDir) ? '' : `<option selected>Sort: custom</option>`}
            </select>` : ''}
          </div>
          ${masterLoading
            ? '<div style="padding:48px;text-align:center;font-size:13px;color:var(--text-muted)">Loading checklist masters…</div>'
            : (masterMode ? masterViewHTML(masterGroupsList) : groupsHTML)}
        </div>

      </div>`;

    bindEvents();
  }

  /* ─── event binding ─────────────────────────────────────────────────────── */
  function bindEvents() {
    /* per-group pagers — delegated on #main-content, so they survive re-renders */
    const mc = document.getElementById('main-content');
    const onGroupPage = (p, key) => { _groupPage[key] = p; renderContent(); };
    Utils.bindPager(mc, 't', onGroupPage);
    Utils.bindPager(mc, 'm', onGroupPage);
    /* tab buttons */
    document.querySelectorAll('#at-tab-seg .at-seg-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        _tab = btn.dataset.tab;
        // Master exists only on the Checklist tab.
        if (_tab !== 'Checklist' && _statusTab === 'Master') _statusTab = 'All';
        renderContent();
      });
    });

    /* status tabs */
    document.querySelectorAll('#at-status-seg .at-seg-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        _statusTab = btn.dataset.stab;
        renderContent();
      });
    });

    /* Master view sort — dropdown, or click a column header */
    document.getElementById('at-master-sort')?.addEventListener('change', (e) => {
      const [col, dir] = e.target.value.split(':');
      if (!dir) return;
      _mSortCol = col; _mSortDir = dir;
      renderContent();
    });
    document.querySelectorAll('.at-th-msort').forEach(th => {
      th.addEventListener('click', () => {
        const col = th.dataset.msort;
        if (_mSortCol === col) { _mSortDir = _mSortDir === 'asc' ? 'desc' : 'asc'; }
        else { _mSortCol = col; _mSortDir = 'asc'; }
        renderContent();
      });
    });

    /* sortable column headers */
    document.querySelectorAll('.at-th-sort:not(.at-th-msort)').forEach(th => {
      th.addEventListener('click', () => {
        const col = th.dataset.sort;
        if (_sortCol === col) { _sortDir = _sortDir === 'asc' ? 'desc' : 'asc'; }
        else { _sortCol = col; _sortDir = 'asc'; }
        renderContent();
      });
    });

    /* employee filter */
    const empSel = document.getElementById('at-emp-filter');
    if (empSel) empSel.addEventListener('change', () => { _employeeFilter = empSel.value; renderContent(); });

    /* date filters */
    const fromInput = document.getElementById('at-from-date');
    if (fromInput) fromInput.addEventListener('change', () => { _fromDate = fromInput.value; renderContent(); });
    const toInput = document.getElementById('at-to-date');
    if (toInput) toInput.addEventListener('change', () => { _toDate = toInput.value; renderContent(); });

    /* clear filters */
    const clearBtn = document.getElementById('at-clear-filters');
    if (clearBtn) clearBtn.addEventListener('click', () => {
      _fromDate = ''; _toDate = ''; _employeeFilter = 'All';
      renderContent();
    });

    /* search */
    const searchInput = document.getElementById('at-search');
    if (searchInput) {
      let debounce;
      searchInput.addEventListener('input', () => {
        clearTimeout(debounce);
        debounce = setTimeout(() => { _search = searchInput.value; renderContent(); }, 200);
      });
    }

    /* expand / collapse all */
    const visGroups = (_tab === 'Checklist' && _statusTab === 'Master') ? (_mastersFull ? masterGroups(masterRows()) : []) : getVisibleGroups();
    document.getElementById('at-expand-all')?.addEventListener('click', () => {
      visGroups.forEach(g => { _expanded[g.doer] = true; });
      renderContent();
    });
    document.getElementById('at-collapse-all')?.addEventListener('click', () => {
      _expanded = {};
      renderContent();
    });

    /* action buttons */
    document.getElementById('at-delegate-btn')?.addEventListener('click', () => openDelegateModal());
    document.getElementById('at-checklist-btn')?.addEventListener('click', () => openChecklistModal());
    document.getElementById('at-checklist-delete-all-btn')?.addEventListener('click', () => deleteAllChecklists());
    document.getElementById('at-delete-by-date-btn')?.addEventListener('click', () => deleteChecklistsByDate());
    document.getElementById('at-transfer-btn')?.addEventListener('click', () => openTransferModal());
    document.getElementById('at-my-transfer-btn')?.addEventListener('click', () => openMyTransferModal());
  }

  /* ─── global task action callbacks (called from inline onclick) ─────────── */
  window._atToggleGroup = (doer) => {
    _expanded[doer] = !_expanded[doer];
    renderContent();
  };
  window._atMarkDone = (id) => updateStatus(id, 'done');
  window._atMarkRevise = (id) => updateStatus(id, 'revise');
  window._atChecklistDone = (id) => markChecklistDone(id);
  // Approval Method on an existing checklist (Master view checkbox).
  window._atMasterApproval = async (idx, box) => {
    const r = (_masterRowsCache || [])[idx];
    if (!r) return;
    const enable = box.checked;
    const msg = enable
      ? `"${r.task}" for ${r.doer} will need your approval from its next scheduled date. When ${r.doer} marks it done you get an email and it waits on your Dashboard.`
      : `"${r.task}" for ${r.doer} will no longer need approval.`;
    if (!await Utils.showConfirm(msg, { title: enable ? 'Turn on Approval Method' : 'Turn off Approval Method', confirmText: enable ? 'Turn On' : 'Turn Off' })) { box.checked = !enable; return; }
    box.disabled = true;
    try {
      const res = await Utils.apiFetch('/api/masters/approval', { method: 'POST', body: JSON.stringify({ assignedTo: r.doer, task: r.task, enable }) });
      Utils.showToast(enable ? `Approval on from ${res?.from ? fmt(res.from) : 'the next date'} (${res?.count || 0} occurrence${res?.count === 1 ? '' : 's'})` : 'Approval turned off');
      await reload();
    } catch (e) {
      box.checked = !enable; box.disabled = false;
      Utils.showToast(e.message || 'Failed to update approval', 'error');
    }
  };
  window._atFmsDone = (id) => {
    const task = _grouped.flatMap(g => g.tasks).find(t => t.id === id);
    if (task) openFmsDoneModal(task);
  };
  window._atReopenTask = (id, type) => reopenTask(id, type);
  window._atDeleteTask = (id, type) => deleteTask(id, type);
  window._atEditMaster = (idx) => {
    const r = _masterRowsCache[idx];
    if (!r || !canManageMasters()) return;
    openChecklistEditModal({ id: r.anyId, description: r.task, doer: r.doer, frequency: r.frequency, remarks: r.remarks }, r.ids);
  };
  window._atDeleteMaster = (idx) => {
    const r = _masterRowsCache[idx];
    if (r && canManageMasters()) deleteMasterSeries(r);
  };
  window._atEditTask = (id) => {
    const task = _grouped.flatMap(g => g.tasks).find(t => t.id === id);
    if (!task) return;
    if (task.type === 'Checklist') openChecklistEditModal(task);
    else openEditModal(task);
  };

  /* ═══════════════════════════════════════════════════════════════════════════
     MODALS
  ═══════════════════════════════════════════════════════════════════════════ */

  function modalOverlay(id, contentHTML) {
    const div = document.createElement('div');
    div.id = id;
    div.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.45);backdrop-filter:blur(2px);z-index:9000;display:flex;align-items:center;justify-content:center;padding:16px';
    div.className = 'at-modal-overlay';
    div.innerHTML = `<div class="at-modal-box" style="background:#fff;border-radius:16px;box-shadow:0 20px 60px rgba(0,0,0,0.2);width:100%;max-width:520px;overflow:hidden;display:flex;flex-direction:column;max-height:90vh">${contentHTML}</div>`;
    div.addEventListener('click', e => { if (e.target === div) div.remove(); });
    document.body.appendChild(div);
    return div;
  }

  function modalHeader(title, onClose) {
    return `<div style="padding:20px 24px 16px;border-bottom:1px solid #f1f5f9;display:flex;align-items:center;justify-content:space-between;flex-shrink:0">
      <h2 style="font-size:15px;font-weight:600;color:#0f172a;margin:0">${esc(title)}</h2>
      <button onclick="${onClose}" aria-label="Close" style="width:32px;height:32px;border-radius:8px;border:none;background:none;cursor:pointer;display:grid;place-items:center;color:#94a3b8" onmouseover="this.style.background='#f1f5f9'" onmouseout="this.style.background='none'">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18M6 6l12 12"/></svg>
      </button>
    </div>`;
  }

  /* ─── Delegate / Checklist add forms ──────────────────────────────────────
     Shared with the Dashboard (js/components/task-forms.js) so both pages
     show the very same form. */
  function openDelegateModal()  { window.TaskForms.openDelegate({ users: _users, onSaved: reload }); }
  function openChecklistModal() { window.TaskForms.openChecklist({ users: _users, onSaved: reload }); }
  const _checklistFreqOptsHtml = (selected) => window.TaskForms.freqOptionsHtml(selected);

  /* ─── Edit: the same full form as "+ Checklist" / "+ Delegate Task" ──────
     (js/components/task-forms.js), filled in — not a cut-down copy of it. */
  function openChecklistEditModal(task, seriesIds) {
    // From the Master view, seriesIds is every occurrence of this task for
    // this doer; from the list it is just the one row.
    const ids = (seriesIds && seriesIds.length) ? seriesIds : [task.id];
    window.TaskForms.openChecklist({
      users: _users,
      onSaved: reload,
      edit: {
        series: ids.length,
        values: {
          task: task.description || '', assignedTo: task.doer || '', frequency: task.frequency || '',
          startDate: task.dueDate || '', endDate: task.endDate || '', remarks: task.remarks || '',
        },
        async onSubmit(vals) {
          // The due date is per occurrence, so it is only sent when editing
          // one; an empty end date means "leave it", not "clear it".
          const body = { task: vals.task, assignedTo: vals.assignedTo, frequency: vals.frequency, remarks: vals.remarks,
            ...(vals.startDate && ids.length === 1 ? { startDate: vals.startDate } : {}),
            ...(vals.endDate ? { endDate: vals.endDate } : {}) };
          for (const id of ids) {
            await Utils.apiFetch('/api/masters', { method: 'PATCH', body: JSON.stringify({ id, ...body }) });
          }
          Utils.showToast(ids.length > 1 ? `Checklist task updated (${ids.length} occurrences)` : 'Checklist task updated');
        },
      },
    });
  }

  function openEditModal(task) {
    window.TaskForms.openDelegate({
      users: _users,
      onSaved: reload,
      edit: {
        values: {
          doerId: task.doerId, doerName: task.doer, dueDate: task.dueDate || '', priority: task.priority || 'Low',
          approval: task.approval || 'No Approval', description: task.description || '', url: task.url || '', remarks: task.remarks || '',
        },
        async onSubmit(vals) {
          await Utils.apiFetch('/api/delegations', {
            method: 'PATCH',
            body: JSON.stringify({
              id: task.id, description: vals.description, dueDate: vals.dueDate, priority: vals.priority,
              approval: vals.approval, url: vals.url, remarks: vals.remarks,
              ...(vals.doerId ? { doer: vals.doerName, doerId: vals.doerId } : {}),
            }),
          });
          Utils.showToast('Task updated');
        },
      },
    });
  }

  /* ─── Shared transfer helper — splits selected ids by type since delegations
         and checklist tasks live in different tables with different endpoints ── */
  async function transferSelectedTasks(tasks, ids, fromUser, toUser) {
    const delegationIds = [];
    const checklistIds  = [];
    ids.forEach(id => {
      const t = tasks.find(x => x.id === id);
      if (t && t.type === 'Checklist') checklistIds.push(id);
      else delegationIds.push(id);
    });
    const jobs = [];
    if (delegationIds.length) {
      jobs.push(Utils.apiFetch('/api/delegations', {
        method: 'PATCH',
        body: JSON.stringify({ action: 'transfer', fromDoer: fromUser, toDoer: toUser?.name, toDoerId: toUser?.id, taskIds: delegationIds }),
      }));
    }
    checklistIds.forEach(id => {
      jobs.push(Utils.apiFetch('/api/masters', {
        method: 'PATCH',
        body: JSON.stringify({ id, assignedTo: toUser?.name }),
      }));
    });
    await Promise.all(jobs);
  }

  /* ─── Transfer Modal (admin) ────────────────────────────────────────────── */
  function openTransferModal() {
    const div = modalOverlay('at-transfer-modal', `
      ${modalHeader('Transfer Tasks', "document.getElementById('at-transfer-modal').remove()")}
      <div style="padding:16px 24px;display:grid;grid-template-columns:1fr 1fr;gap:12px;border-bottom:1px solid #f1f5f9;flex-shrink:0">
        <div>
          <label class="at-label">From (whose tasks)</label>
          <select id="att-from" class="at-input" style="width:100%">
            <option value="">— Select employee —</option>
            ${_users.map(u => `<option value="${esc(u.id)}">${esc(u.name)}</option>`).join('')}
          </select>
        </div>
        <div>
          <label class="at-label">Transfer To</label>
          <select id="att-to" class="at-input" style="width:100%" disabled>
            <option value="">— Select employee —</option>
          </select>
        </div>
      </div>
      <div id="att-tasklist" style="flex:1;overflow-y:auto">
        <div style="padding:32px;text-align:center;font-size:13px;color:#94a3b8">Select an employee to see their tasks</div>
      </div>
      <div style="padding:16px 24px;border-top:1px solid #f1f5f9;flex-shrink:0">
        <p id="att-msg" style="color:#ef4444;font-size:12px;margin:0 0 8px"></p>
        <div style="display:flex;justify-content:flex-end;gap:8px">
          <button onclick="document.getElementById('at-transfer-modal').remove()" class="at-btn at-btn-secondary">Cancel</button>
          <button id="att-submit" class="at-btn at-btn-primary" disabled>Transfer</button>
        </div>
      </div>
    `);

    let selectedIds = new Set();
    let currentTasks = [];

    function renderTaskList(fromUserId) {
      const fromUser = _users.find(u => u.id === fromUserId);
      if (!fromUser) return;
      const group = _grouped.find(g => g.doer === fromUser.name);
      const tasks = (group?.tasks || []).filter(t => t.status !== 'done');
      currentTasks = tasks;

      const toSel = document.getElementById('att-to');
      toSel.disabled = false;
      toSel.innerHTML = '<option value="">— Select employee —</option>' +
        _users.filter(u => u.id !== fromUserId).map(u =>
          `<option value="${esc(u.id)}">${esc(u.name)}</option>`).join('');

      selectedIds = new Set(tasks.map(t => t.id));
      updateSubmitBtn();

      const listEl = document.getElementById('att-tasklist');
      if (tasks.length === 0) {
        listEl.innerHTML = '<div style="padding:32px;text-align:center;font-size:13px;color:#94a3b8">No pending tasks for this employee</div>';
        return;
      }

      listEl.innerHTML = `
        <div style="padding:8px 16px;display:flex;align-items:center;gap:10px;border-bottom:1px solid #f1f5f9;background:#f8fafc">
          <input type="checkbox" id="att-all-chk" checked style="width:16px;height:16px;cursor:pointer;accent-color:#0150AA" />
          <span style="font-size:11px;font-weight:700;color:#64748b;text-transform:uppercase;letter-spacing:0.05em">
            Select All (${tasks.length} tasks)
          </span>
          <span id="att-sel-count" style="margin-left:auto;font-size:12px;font-weight:700;color:#0150AA">${tasks.length} selected</span>
        </div>
        ${tasks.map(t => `
          <label style="display:flex;align-items:flex-start;gap:12px;padding:10px 16px;border-bottom:1px solid #f8fafc;cursor:pointer" onmouseover="this.style.background='#f8fafc'" onmouseout="this.style.background=''">
            <input type="checkbox" class="att-task-chk" data-id="${esc(t.id)}" checked style="width:16px;height:16px;margin-top:2px;flex-shrink:0;cursor:pointer;accent-color:#0150AA" />
            <div style="flex:1;min-width:0">
              <div style="font-size:12.5px;color:#374151;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(t.description)}</div>
              <div style="display:flex;align-items:center;gap:8px;margin-top:2px">
                ${t.type === 'Checklist' ? '<span style="font-size:10px;padding:1px 6px;border-radius:999px;font-weight:500;background:#ecfdf5;color:#059669">Checklist</span>' : ''}
                ${t.dueDate ? `<span style="font-size:10.5px;color:#94a3b8">${new Date(t.dueDate).toLocaleDateString('en-IN')}</span>` : ''}
                <span style="font-size:10px;padding:1px 6px;border-radius:999px;font-weight:500;background:${t.status === 'revise' ? '#fef3c7' : '#f1f5f9'};color:${t.status === 'revise' ? '#92400e' : '#64748b'}">${t.status}</span>
              </div>
            </div>
          </label>`).join('')}`;

      document.getElementById('att-all-chk').addEventListener('change', function () {
        const checked = this.checked;
        document.querySelectorAll('.att-task-chk').forEach(chk => {
          chk.checked = checked;
          checked ? selectedIds.add(chk.dataset.id) : selectedIds.delete(chk.dataset.id);
        });
        updateSubmitBtn();
        updateSelCount();
      });

      document.querySelectorAll('.att-task-chk').forEach(chk => {
        chk.addEventListener('change', function () {
          this.checked ? selectedIds.add(this.dataset.id) : selectedIds.delete(this.dataset.id);
          updateSubmitBtn();
          updateSelCount();
          const allChk = document.getElementById('att-all-chk');
          if (allChk) allChk.checked = selectedIds.size === tasks.length;
        });
      });
    }

    function updateSelCount() {
      const el = document.getElementById('att-sel-count');
      if (el) el.textContent = `${selectedIds.size} selected`;
    }

    function updateSubmitBtn() {
      const btn = document.getElementById('att-submit');
      if (!btn) return;
      btn.disabled = selectedIds.size === 0;
      btn.textContent = selectedIds.size > 0 ? `Transfer (${selectedIds.size})` : 'Transfer';
    }

    document.getElementById('att-from').addEventListener('change', function () {
      renderTaskList(this.value);
    });

    document.getElementById('att-submit').addEventListener('click', async () => {
      const fromId = document.getElementById('att-from').value;
      const toId   = document.getElementById('att-to').value;
      const msgEl  = document.getElementById('att-msg');

      if (!fromId || !toId) { msgEl.textContent = 'Please select both users'; return; }
      if (fromId === toId)  { msgEl.textContent = 'From and To cannot be the same'; return; }
      if (selectedIds.size === 0) { msgEl.textContent = 'Select at least one task'; return; }

      const fromUser = _users.find(u => u.id === fromId);
      const toUser   = _users.find(u => u.id === toId);
      const btn = document.getElementById('att-submit');
      btn.disabled = true; btn.textContent = 'Transferring…';
      try {
        await transferSelectedTasks(currentTasks, [...selectedIds], fromUser?.name, toUser);
        div.remove();
        Utils.showToast('Tasks transferred successfully');
        await reload();
      } catch (e) {
        msgEl.textContent = e.message;
        btn.disabled = false;
        updateSubmitBtn();
      }
    });
  }

  /* ─── My Transfer Modal (non-admin) ─────────────────────────────────────── */
  function openMyTransferModal() {
    const myName  = currentUserName();
    const group   = _grouped.find(g => g.doer === myName);
    const myTasks = (group?.tasks || []).filter(t => t.status !== 'done');

    let selectedIds = new Set(myTasks.map(t => t.id));

    const taskListHTML = myTasks.length === 0
      ? '<div style="padding:32px;text-align:center;font-size:13px;color:#94a3b8">No pending tasks to transfer</div>'
      : `
        <div style="padding:8px 16px;display:flex;align-items:center;gap:10px;border-bottom:1px solid #f1f5f9;background:#f8fafc">
          <input type="checkbox" id="atmt-all-chk" checked style="width:16px;height:16px;cursor:pointer;accent-color:#0150AA" />
          <span style="font-size:11px;font-weight:700;color:#64748b;text-transform:uppercase;letter-spacing:0.05em">
            Select All (${myTasks.length})
          </span>
          <span id="atmt-sel-count" style="margin-left:auto;font-size:12px;font-weight:700;color:#0150AA">${myTasks.length} selected</span>
        </div>
        ${myTasks.map(t => `
          <label style="display:flex;align-items:flex-start;gap:12px;padding:10px 16px;border-bottom:1px solid #f8fafc;cursor:pointer" onmouseover="this.style.background='#f8fafc'" onmouseout="this.style.background=''">
            <input type="checkbox" class="atmt-task-chk" data-id="${esc(t.id)}" checked style="width:16px;height:16px;margin-top:2px;flex-shrink:0;cursor:pointer;accent-color:#0150AA" />
            <div style="flex:1;min-width:0">
              <div style="font-size:12.5px;color:#374151;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(t.description)}</div>
              <div style="display:flex;align-items:center;gap:8px;margin-top:2px">
                ${t.type === 'Checklist' ? '<span style="font-size:10px;padding:1px 6px;border-radius:999px;font-weight:500;background:#ecfdf5;color:#059669">Checklist</span>' : ''}
                ${t.dueDate ? `<span style="font-size:10.5px;color:#94a3b8">${new Date(t.dueDate).toLocaleDateString('en-IN')}</span>` : ''}
                <span style="font-size:10px;padding:1px 6px;border-radius:999px;font-weight:500;background:${t.status === 'revise' ? '#fef3c7' : '#f1f5f9'};color:${t.status === 'revise' ? '#92400e' : '#64748b'}">${t.status}</span>
              </div>
            </div>
          </label>`).join('')}`;

    const div = modalOverlay('at-my-transfer-modal', `
      ${modalHeader('Transfer My Tasks', "document.getElementById('at-my-transfer-modal').remove()")}
      <div style="padding:16px 24px;border-bottom:1px solid #f1f5f9;flex-shrink:0">
        <label class="at-label">Transfer To</label>
        <select id="atmt-to" class="at-input" style="width:100%">
          <option value="">— Select employee —</option>
          ${_users.filter(u => u.name !== myName).map(u => `<option value="${esc(u.id)}">${esc(u.name)}</option>`).join('')}
        </select>
      </div>
      <div id="atmt-tasklist" style="flex:1;overflow-y:auto">${taskListHTML}</div>
      <div style="padding:16px 24px;border-top:1px solid #f1f5f9;flex-shrink:0">
        <p id="atmt-msg" style="color:#ef4444;font-size:12px;margin:0 0 8px"></p>
        <div style="display:flex;justify-content:flex-end;gap:8px">
          <button onclick="document.getElementById('at-my-transfer-modal').remove()" class="at-btn at-btn-secondary">Cancel</button>
          <button id="atmt-submit" class="at-btn at-btn-primary">${myTasks.length > 0 ? `Transfer (${myTasks.length})` : 'Transfer'}</button>
        </div>
      </div>
    `);

    function updateSelCount() {
      const el = document.getElementById('atmt-sel-count');
      if (el) el.textContent = `${selectedIds.size} selected`;
    }
    function updateSubmitBtn() {
      const btn = document.getElementById('atmt-submit');
      if (btn) {
        btn.disabled = selectedIds.size === 0;
        btn.textContent = selectedIds.size > 0 ? `Transfer (${selectedIds.size})` : 'Transfer';
      }
    }

    document.getElementById('atmt-all-chk')?.addEventListener('change', function () {
      document.querySelectorAll('.atmt-task-chk').forEach(chk => {
        chk.checked = this.checked;
        this.checked ? selectedIds.add(chk.dataset.id) : selectedIds.delete(chk.dataset.id);
      });
      updateSelCount(); updateSubmitBtn();
    });

    document.querySelectorAll('.atmt-task-chk').forEach(chk => {
      chk.addEventListener('change', function () {
        this.checked ? selectedIds.add(this.dataset.id) : selectedIds.delete(this.dataset.id);
        updateSelCount(); updateSubmitBtn();
        const allChk = document.getElementById('atmt-all-chk');
        if (allChk) allChk.checked = selectedIds.size === myTasks.length;
      });
    });

    document.getElementById('atmt-submit').addEventListener('click', async () => {
      const toId  = document.getElementById('atmt-to').value;
      const msgEl = document.getElementById('atmt-msg');

      if (!toId)              { msgEl.textContent = 'Please select a person to transfer to.'; return; }
      if (selectedIds.size === 0) { msgEl.textContent = 'Select at least one task.'; return; }

      const toUser = _users.find(u => u.id === toId);
      const btn = document.getElementById('atmt-submit');
      btn.disabled = true; btn.textContent = 'Transferring…';
      try {
        await transferSelectedTasks(myTasks, [...selectedIds], myName, toUser);
        div.remove();
        Utils.showToast('Tasks transferred successfully');
        await reload();
      } catch (e) {
        msgEl.textContent = e.message;
        btn.disabled = false; updateSubmitBtn();
      }
    });
  }

  /* ─── public render ─────────────────────────────────────────────────────── */
  return {
    async render() {
      const el = document.getElementById('main-content');
      if (!el) return;

      // Loading skeleton
      el.innerHTML = '<div style="display:flex;align-items:center;justify-content:center;min-height:60vh;"><div style="text-align:center;"><div style="width:40px;height:40px;border-radius:50%;border:3px solid #f1f5f9;border-top-color:var(--color-primary);animation:spin .7s linear infinite;margin:0 auto 14px;"></div><div style="font-size:13px;color:#94a3b8;font-weight:500;">Loading…</div></div></div>';

      // Add label style globally (once)
      if (!document.getElementById('at-label-style')) {
        const s = document.createElement('style');
        s.id = 'at-label-style';
        s.textContent = '.at-label { display:block;font-size:12px;font-weight:500;color:#374151;margin-bottom:4px }';
        document.head.appendChild(s);
      }

      const ok = await fetchData();
      if (!ok) {
        el.innerHTML = '<div style="padding:40px;text-align:center;color:#ef4444;font-size:14px">Failed to load tasks.</div>';
        return;
      }
      renderContent();
    },
  };
})();
