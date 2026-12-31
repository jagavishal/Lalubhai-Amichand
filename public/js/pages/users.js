window.Pages = window.Pages || {};

window.Pages.users = (() => {
  /* ── constants ──────────────────────────────────────────────────────── */
  const ROLES = ['Admin', 'User', 'HOD'];

  // The company's three sites. Unlike Department (a live master an Admin can add
  // to from this very dropdown) these are fixed, so they are a plain list here
  // rather than a table -- adding a fourth site means adding one string.
  const BRANCHES = ['Head Office Mumbai', 'Factory Ahmedabad', 'Stores'];

  const ROLE_STYLE = {
    Admin: 'bg-amber-50 text-amber-700 border-amber-200',
    User:  '', // rendered via inline style (brand color) — see rolesHtml
    HOD:   'bg-violet-50 text-violet-700 border-violet-200',
  };

  /* ── state ──────────────────────────────────────────────────────────── */
  let _users       = [];
  // hr_employees rows keyed later by user_id — see employeeFor().
  let _employees   = [];
  let _departments = [];
  let _search      = '';
  let _isAdmin     = false;
  let _tab         = 'Users'; // 'Users' | 'Access'

  // add / edit modal
  let _modalOpen      = false;
  let _editingUser    = null;   // null = add, object = edit
  let _form           = {};
  let _picture         = null;   // 512px square crop — what gets stored in the DB
  let _pictureOriginalP = null;  // Promise of the uncropped original — archived to Drive only
  let _pictureName     = '';
  let _pictureChanged  = false;
  let _saving         = false;

  // bulk CSV inside add modal
  let _bulkFile   = null;
  let _bulkSaving = false;
  let _bulkMsg    = '';

  // inline permissions
  let _expandedUserId = null;
  let _permData       = { pages: [], features: {} };
  let _permSaving     = false;
  let _searchAccess   = '';

  // Listed in the same five categories, and the same order, as the sidebar's
  // _sections (js/components/sidebar.js) — so what an admin ticks here reads
  // exactly like the menu the user will end up seeing. `cat` only drives the
  // group headings below; the saved permission is still just the page key.
  // Dashboard is never listed (everyone gets it), and Users/Developer aren't
  // either — those are Admin/HOD-only, not per-user grants.
  //
  // `fixed` rows are sidebar entries nobody grants here — they are listed so
  // the grid shows the whole menu, but render a read-only tick: 'all' =
  // alwaysShow in sidebar.js, 'admin' = Admin/HOD, 'trueAdmin' = Admin only.
  // `same` = a shortcut that follows another page's grant (canAccess alias).
  const ALL_PAGES = [
    { cat: 'Basic', key: 'dashboard',     label: 'Dashboard', fixed: 'all' },
    { cat: 'Basic', key: 'all-tasks',     label: 'All Tasks' },
    { cat: 'Basic', key: 'approvals',     label: 'Approvals' },
    { cat: 'Basic', key: 'scheduler',     label: 'Scheduler' },
    // No 'leave-tracker' row: that page was retired in favour of HR Section →
    // Leave Management. A permission record still carrying the old key keeps
    // working — sidebar.js treats it as a grant for 'hr-leave' — but it is not
    // offered here any more, so new grants use the one live key.
    { cat: 'Basic', key: 'announcements', label: 'Announcements' },
    { cat: 'Basic', key: 'help-ticket',   label: 'Help Ticket' },
    { cat: 'Basic', key: 'amc-open',      label: 'Service Management', fixed: 'all' },
    { cat: 'Basic', key: 'profile',       label: 'Profile' },

    // The Export department's three desks, in the sidebar's own order (see
    // sidebar.js): FMS above them, then Factory, Marketing, Documentation.
    { cat: 'Export Department', key: 'fms', label: 'FMS Master' },
    { cat: 'Export — Factory', key: 'pr-creation',   label: 'PR Creation' },
    { cat: 'Export — Factory', key: 'po-creation',   label: 'PO Creation' },
    { cat: 'Export — Factory', key: 'grn-creation',  label: 'GRN Creation' },
    // One key per IMS stock book; each covers that book's Inward/Outward/
    // Report tabs. The retired 'ims' key (and the older 'inward'/'outward'
    // ones) still grant access to all four — see sidebar.js's routeAliases —
    // so existing users keep working until they're re-permissioned here.
    { cat: 'Export — Factory', key: 'ims-stores',      label: 'IMS Stores' },
    { cat: 'Export — Factory', key: 'ims-alu',         label: 'IMS Alu & SS' },
    { cat: 'Export — Factory', key: 'ims-accessories', label: 'IMS Accessories' },
    { cat: 'Export — Factory', key: 'circle-requirement', label: 'Circle Requirement' },
    { cat: 'Export — Factory', key: 'production-norms', label: 'Production Norms' },
    { cat: 'Export — Factory', key: 'moulding-jobwork', label: 'Moulding (DPR) — also opens Job Work' },
    { cat: 'Export — Factory', key: 'job-work', label: 'Job Work' },
    { cat: 'Export — Marketing', key: 'proforma-invoice', label: 'Proforma Invoice' },
    // Just the Order Sheets / Packing List tabs of that page, without the PI's
    // create form or prices — for the packing desk. The full page above
    // already includes both.
    { cat: 'Export — Marketing', key: 'order-sheet',      label: 'Order Sheet' },
    { cat: 'Export — Marketing', key: 'packing-list',     label: 'Packing List' },
    { cat: 'Export — Marketing', key: 'consignee-master', label: 'Consignee Master' },
    { cat: 'Export — Documentation', key: 'export-documentation', label: 'Export Documentation' },

    { cat: 'Trading Department', key: 'ims-trading',    label: 'IMS Trading' },
    { cat: 'Trading Department', key: 'trading-docs',   label: 'PO & PI Approval' },

    { cat: 'Retail', key: 'retail-new-expense', label: 'New Expense', same: 'retail-dashboard' },
    { cat: 'Retail', key: 'retail-dashboard', label: 'Retail Dashboard' },
    // The two daily reports — separate systems, separate people.
    { cat: 'Retail', key: 'retail-shop-report', label: 'Shop Daily Report' },
    { cat: 'Retail', key: 'retail-sales', label: 'Daily Report (Tally)' },
    { cat: 'Retail', key: 'retail-creditors', label: 'Creditor List' },

    { cat: 'Admin Section', key: 'company-overview', label: 'CEO Dashboard', explicit: true },
    // Admin always; anyone else (HOD included) only with this tick — see
    // canManageUsers in server.js. A non-Admin holding it still cannot give
    // the Admin role or touch an Admin's account.
    { cat: 'Admin Section', key: 'users',        label: 'Users', explicit: true },
    { cat: 'Admin Section', key: 'mis',          label: 'MIS Report' },
    // The company's books: Admin always; anyone else (HOD included) only with
    // this tick — see the canOpen rule for mountMisFinance in server.js.
    { cat: 'Admin Section', key: 'mis-finance',  label: 'MIS Financials', explicit: true },
    { cat: 'Admin Section', key: 'office-inventory', label: 'Office Inventory' },
    { cat: 'Admin Section', key: 'quotation-approval', label: 'Quotation Approval' },
    // Grant-only (see GRANT_PAGES below): ticked per person, Admins included.
    // The page itself is open to everyone (raise + follow requests); this
    // grant makes a person a Service Management admin — every request, the
    // vendor master and Settings.
    { cat: 'Admin Section', key: 'amc',          label: 'Service Management (admin)', grant: true },
    // Grant-only too: everyone can raise a Board Resolution request; this
    // makes a non-Admin see every request and change its Settings.
    { cat: 'Admin Section', key: 'board-resolution', label: 'Board Resolution (admin)', grant: true },

    { cat: 'HR Section', key: 'hr-employees',  label: 'Employee Master' },
    { cat: 'HR Section', key: 'hr-org-chart',  label: 'Company Tree', fixed: 'all' },
    { cat: 'HR Section', key: 'hr-attendance', label: 'Attendance' },
    { cat: 'HR Section', key: 'hr-leave',      label: 'Leave Management' },
    { cat: 'HR Section', key: 'hr-payroll',    label: 'Payroll' },
    // alwaysShow in sidebar.js, so a checkbox here never changed anything.
    { cat: 'HR Section', key: 'hr-assets',     label: 'Assets', fixed: 'all' },
    { cat: 'HR Section', key: 'hr-reports',    label: 'HR Reports' },
    // Grant-only: everyone can raise a job request / their notice; this makes
    // a non-Admin see all of it and change the Hiring FMS Settings.
    { cat: 'HR Section', key: 'hr-hiring',     label: 'Hiring & Exit FMS (admin)', grant: true },
    { cat: 'HR Section', key: 'hr-policies',   label: 'HR Policies', fixed: 'all' },

    { cat: 'Accounts', key: 'client-master',     label: 'Vendor Master' },
    { cat: 'Accounts', key: 'bulk-email',        label: 'Bulk Email' },
  ];

  /* Grant-only pages live in permissions.grants, not permissions.pages, and
     nobody has them by default — not an Admin, not an account with no saved
     record. Keeping them out of `pages` matters: saving a pages list for an
     Admin would otherwise restrict that Admin's whole menu to the list.
     Mirrors `grantOnly` in sidebar.js and hasAmcAccess in server.js. */
  const GRANT_PAGES = new Set(ALL_PAGES.filter(p => p.grant).map(p => p.key));
  const PAGE_KEYS = ALL_PAGES.filter(p => !p.grant && !p.fixed && !p.same).map(p => p.key);
  // `explicit` pages are never part of the "no record = everything" default,
  // so filling a default list in must not quietly grant them.
  const EXPLICIT_PAGES = new Set(ALL_PAGES.filter(p => p.explicit).map(p => p.key));
  const DEFAULT_KEYS = PAGE_KEYS.filter(k => !EXPLICIT_PAGES.has(k));
  const _isReadOnly = p => !!(p.fixed || p.same);
  const FIXED_NOTE = { all: 'Everyone', admin: 'Admin / HOD only', trueAdmin: 'Admin only' };

  const ALL_FEATURES = {
    'all-tasks': [
      { key: 'delegate', label: 'Delegate Task' },
      { key: 'edit',     label: 'Edit Task' },
      { key: 'delete',   label: 'Delete Task' },
      { key: 'transfer', label: 'Transfer Task' },
    ],
    'approvals': [
      { key: 'approve',      label: 'Approve Task' },
      { key: 'reject',       label: 'Reject Task' },
      { key: 'grant_revise', label: 'Grant Revise' },
    ],
    'client-master': [
      { key: 'add', label: 'Add Vendor' },
      { key: 'payment_management', label: 'Payment Management' },
      { key: 'payment_history',    label: 'Payment History' },
    ],
    'consignee-master': [
      { key: 'add', label: 'Add Consignee' },
    ],
    'export-documentation': [
      { key: 'add', label: 'Create / Edit Shipment' },
    ],
    'proforma-invoice': [
      { key: 'set_price', label: 'Add/Edit Price' },
      { key: 'add_product', label: 'Create New Product' },
    ],
    // `deny`: ticking it takes the action away (see requirePhysicalStock in
    // server.js), so it must never be part of an "everything" default.
    'ims-stores':      [{ key: 'no_physical_stock', label: 'Block Physical Stock update', deny: true }],
    'ims-alu':         [{ key: 'no_physical_stock', label: 'Block Physical Stock update', deny: true }],
    'ims-accessories': [{ key: 'no_physical_stock', label: 'Block Physical Stock update', deny: true }],
    'scheduler': [
      { key: 'management_leave', label: 'Management (not available days)' },
    ],
  };

  // set-password modal
  let _pwdModalOpen = false;
  let _pwdUser      = null;
  let _pwdPassword  = '';
  let _pwdConfirm   = '';
  let _pwdShowPass  = false;
  let _pwdShowConf  = false;
  let _pwdSaving    = false;
  let _pwdError     = '';

  /* ── helpers ────────────────────────────────────────────────────────── */
  const esc = Utils.esc;

  /* The employee record behind a login, matched the same way the server does
     it (see selfEmployee in backend/hrms.js): the explicit link first, then
     email, then name. Matching on more than user_id matters because the link
     is only filled in once HR has run Link Logins -- before that the Users
     page would show everybody as unlinked even though the HR module already
     resolves them perfectly well. */
  function employeeFor(u) {
    if (!u) return null;
    const email = String(u.email || '').trim().toLowerCase();
    const name  = String(u.name  || '').trim().toLowerCase();
    return _employees.find(e => e.user_id && e.user_id === u.id)
        || (email && _employees.find(e => String(e.email || '').trim().toLowerCase() === email))
        || (name  && _employees.find(e => String(e.name  || '').trim().toLowerCase() === name))
        || null;
  }

  // The Employee column: the HR code and designation for a login that has a
  // record, and an honest blank for one that does not -- an unlinked account
  // is exactly what HR needs to see in order to fix it.
  function employeeCellHtml(u) {
    const e = employeeFor(u);
    if (!e) return '<span class="text-[11px] text-slate-400">Not linked</span>';
    const linked = e.user_id === u.id;
    return '<button class="user-emp-btn text-left" data-emp="' + esc(e.id) + '"'
      + ' title="Open this employee record in Employee Master"'
      + ' style="border:none;background:none;cursor:pointer;padding:0;">'
      + '<div class="text-[12.5px] font-semibold" style="color:var(--color-primary);">' + esc(e.id) + '</div>'
      + '<div class="text-[10.5px] text-slate-400">' + esc(e.designation || '')
      + (linked ? '' : ' &middot; match by name/email') + '</div>'
      + '</button>';
  }

  // Opens that person's record in Employee Master. The page picks the code up
  // on its next render -- see openFor() in hr-employees.js.
  function openEmployeeRecord(code) {
    const page = window.Pages && window.Pages['hr-employees'];
    if (page && typeof page.openFor === 'function') page.openFor(code);
    else window.Router.navigate('hr-employees');
  }

  function normalizeRoles(roles) {
    if (Array.isArray(roles)) return roles;
    if (typeof roles === 'string') return roles.split(',').map(r => r.trim()).filter(Boolean);
    return ['User'];
  }

  function avatarHtml(name, picture) {
    const ini = (name || 'U').split(' ').filter(Boolean).slice(0, 2).map(n => n[0]).join('').toUpperCase() || 'U';
    if (picture) {
      return `<img src="${esc(picture)}" alt="${esc(name)}" data-zoom title="Click to view full image" class="w-9 h-9 rounded-full object-cover" />`;
    }
    return `<div class="w-9 h-9 rounded-full bg-gradient-to-br from-primary-500 to-primary-700 text-white grid place-items-center text-[11px] font-bold">${esc(ini)}</div>`;
  }

  function rolePillsHtml(roles) {
    const ROLE_ICON_SVG = {
      Admin: `<svg class="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m2 4 3 12h14l3-12-6 7-4-7-4 7-6-7Z"/></svg>`,
      HOD:   `<svg class="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4"/><circle cx="12" cy="12" r="1.5" fill="currentColor"/></svg>`,
      User:  `<svg class="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>`,
    };
    return normalizeRoles(roles).map(r => {
      const style = ROLE_STYLE[r] || 'bg-slate-100 text-slate-700 border-slate-200';
      const icon  = ROLE_ICON_SVG[r] || '';
      return `<span class="pill border ${esc(style)}">${icon}${esc(r)}</span>`;
    }).join('');
  }

  function filtered() {
    const s = _search.toLowerCase();
    return _users
      .slice()
      .sort((a, b) => (a.name || '').localeCompare(b.name || ''))
      .filter(u => {
        if (!s) return true;
        return (
          (u.name       || '').toLowerCase().includes(s) ||
          (u.email      || '').toLowerCase().includes(s) ||
          (u.phone      || '').toLowerCase().includes(s) ||
          (u.department || '').toLowerCase().includes(s) ||
          (u.branch     || '').toLowerCase().includes(s)
        );
      });
  }

  function blankForm() {
    return { name: '', email: '', phone: '', department: '', branch: '', roles: ['User'], password: '', notifEmail: '', leave_approver: '', substitute_approver: '' };
  }

  /* ── API ────────────────────────────────────────────────────────────── */
  async function loadData() {
    try {
      // Departments come from the app-wide master list (see Utils.getDepartments
      // / GET /api/departments) — the same one every other Department dropdown
      // uses. Only if that can't be read do we fall back to whatever departments
      // the existing users happen to be filed under.
      // The HR employee list rides along so each login can show which
      // employee record it belongs to. It is the light directory
      // (/api/hr/masters), not the full master — no salary or bank details.
      // A failure here must not take the Users page down with it, hence the
      // catch: the Employee column simply reads 'Not linked' instead.
      const [usersData, deptsData, hrData] = await Promise.all([
        Utils.apiFetch('/api/users'),
        Utils.getDepartments(true).catch(() => null),
        Utils.apiFetch('/api/hr/masters').catch(() => null),
      ]);
      _employees   = (hrData && Array.isArray(hrData.employees)) ? hrData.employees : [];
      _users       = Array.isArray(usersData) ? usersData : [];
      _departments = (Array.isArray(deptsData) && deptsData.length)
        ? deptsData
        : [...new Set(_users.map(u => u.department).filter(Boolean))].sort();
    } catch {
      _users       = [];
      _departments = [];
      _employees   = [];
    }
  }

  async function deleteUser(id) {
    if (!(await Utils.showConfirm('Delete this user?', { title: 'Delete user', confirmText: 'Delete', danger: true }))) return;
    try {
      await Utils.apiFetch('/api/users?id=' + id, { method: 'DELETE' });
      await loadData();
      renderPage();
      Utils.showToast('User deleted');
    } catch (e) {
      Utils.showToast(e.message || 'Failed to delete user', 'error');
    }
  }

  async function signOutEverywhere(id) {
    const u = _users.find(x => String(x.id) === String(id));
    const who = u?.name || 'this user';
    const self = String(window.currentUser?.id) === String(id);
    const ok = await Utils.showConfirm(
      self
        ? 'Every one of your sessions ends, including this tab. You will have to sign in again.'
        : `Every device ${who} is signed in on is logged out immediately. They will have to sign in again.`,
      { title: self ? 'Sign yourself out everywhere' : `Sign out ${who}`,
        confirmText: 'Sign out', danger: true },
    );
    if (!ok) return;
    try {
      const r = await Utils.apiFetch('/api/users/signout-all', {
        method: 'POST',
        body: JSON.stringify({ userId: id }),
      });
      const n = r && typeof r.sessions === 'number' ? r.sessions : null;
      Utils.showToast(
        n === 0 ? `${who} had no active sessions`
                : `${who} signed out from ${n === null ? 'all devices' : n + (n === 1 ? ' device' : ' devices')}`
      );
      // Signing yourself out means this tab's session is gone too.
      if (self) setTimeout(() => window.location.reload(), 900);
    } catch (e) {
      Utils.showToast(e.message || 'Failed to sign the user out', 'error');
    }
  }

  async function signOutEveryone() {
    const ok = await Utils.showConfirm(
      'Every user is logged out of every device they are signed in on and will have to sign in again. '
      + 'Your session in this tab is kept so you are not locked out — sign yourself out from your own row if you want that too.',
      { title: 'Sign out everyone', confirmText: 'Sign out everyone', danger: true },
    );
    if (!ok) return;
    try {
      const r = await Utils.apiFetch('/api/users/signout-all', {
        method: 'POST',
        body: JSON.stringify({ all: true }),
      });
      const n = r && typeof r.sessions === 'number' ? r.sessions : null;
      Utils.showToast(
        n === 0 ? 'Nobody else was signed in'
                : `Signed out ${n === null ? 'everyone' : n + (n === 1 ? ' session' : ' sessions')}`
      );
    } catch (e) {
      Utils.showToast(e.message || 'Failed to sign everyone out', 'error');
    }
  }

  async function toggleAccess(id, currentActive) {
    try {
      await Utils.apiFetch('/api/users', {
        method: 'PATCH',
        body: JSON.stringify({ id, active: !currentActive }),
      });
      await loadData();
      renderPage();
      Utils.showToast(currentActive ? 'Access revoked' : 'Access granted');
    } catch (e) {
      Utils.showToast(e.message || 'Failed to update access', 'error');
    }
  }

  function openPermRow(user) {
    if (_expandedUserId === user.id) { _expandedUserId = null; renderPage(); return; }
    _expandedUserId = user.id;
    _permSaving     = false;
    const existing  = user.permissions;
    if (existing && existing.pages) {
      _permData = { pages: [...existing.pages], features: existing.features ? JSON.parse(JSON.stringify(existing.features)) : {}, grants: [...(existing.grants || [])] };
    } else {
      _permData = {
        pages: [...DEFAULT_KEYS],
        grants: [...((existing && existing.grants) || [])],
        features: Object.fromEntries(Object.entries(ALL_FEATURES).map(([k, arr]) => [k, arr.filter(f => !f.deny).map(f => f.key)])),
      };
    }
    renderPage();
  }

  async function savePermissions(userId) {
    _permSaving = true;
    renderPage();
    try {
      await Utils.apiFetch('/api/users', {
        method: 'PATCH',
        body: JSON.stringify({ id: userId, permissions: _permData }),
      });
      await loadData();
      _expandedUserId = null;
      _permSaving     = false;
      renderPage();
      Utils.showToast('Permissions saved');
    } catch (e) {
      _permSaving = false;
      renderPage();
      Utils.showToast(e.message || 'Failed to save permissions', 'error');
    }
  }

  async function saveUser() {
    if (!_form.name?.trim() || !_form.email?.trim()) {
      Utils.showToast('Name and email are required.', 'error');
      return;
    }
    _saving = true;
    renderModal();

    const payload = { ..._form };
    if (_pictureChanged) {
      payload.picture = _picture;
      // Uncropped original — archived to Drive server-side, not stored in the DB.
      payload.pictureOriginal = _picture ? await _pictureOriginalP : null;
      payload.pictureFilename = _pictureName;
    }

    try {
      const result = await Utils.apiFetch('/api/users', {
        method: _editingUser ? 'PATCH' : 'POST',
        body: JSON.stringify(payload),
      });
      if (!result) {
        _saving = false;
        renderModal();
        Utils.showToast('Session expired — please log in again.', 'error');
        return;
      }
      _modalOpen      = false;
      _saving         = false;
      _picture        = null;
      _pictureOriginalP = null;
      _pictureName     = '';
      _pictureChanged = false;
      await loadData();
      renderPage();
      const emp = !_editingUser && result.employee;
      Utils.showToast(_editingUser ? 'User updated'
        : emp && emp.error ? `User added — HR employee not made: ${emp.error}`
        : emp && emp.created ? `User added · HR employee ${emp.id} created`
        : emp && emp.linked ? `User added · linked to HR employee ${emp.id}`
        : 'User added', emp && emp.error ? 'error' : undefined);
    } catch (e) {
      _saving = false;
      renderModal();
      Utils.showToast(e.message || 'Failed to save user', 'error');
    }
  }

  async function uploadBulkUsers() {
    if (!_bulkFile) return;
    _bulkSaving = true;
    _bulkMsg    = '';
    renderModal();

    try {
      const text = await _bulkFile.text();
      const rows = parseUserCSV(text);
      if (!rows.length) {
        _bulkMsg    = 'No valid rows found.';
        _bulkSaving = false;
        renderModal();
        return;
      }
      const res  = await fetch('/api/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bulk: rows }),
      });
      const d = await res.json();
      if (!res.ok) throw new Error(d.error || 'Failed');
      _bulkMsg    = `Uploaded: ${d.inserted} added${d.errors?.length ? ` · ${d.errors.length} skipped` : ''}`;
      _bulkFile   = null;
      _bulkSaving = false;
      await loadData();
      renderPage();
      renderModal();
    } catch (e) {
      _bulkMsg    = 'Error: ' + e.message;
      _bulkSaving = false;
      renderModal();
    }
  }

  function parseUserCSV(text) {
    const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    if (!lines.length) return [];
    const header   = lines[0].split(',').map(h => h.trim().toLowerCase());
    const hasHeader = header.includes('email') || header.includes('name');
    const cols     = hasHeader ? header : ['name','email','password','role','user_role','phone','department'];
    const start    = hasHeader ? 1 : 0;
    return lines.slice(start).map(line => {
      const parts = line.split(',');
      const row   = {};
      cols.forEach((c, i) => { row[c] = (parts[i] || '').trim(); });
      return row;
    });
  }

  function downloadUserSample() {
    const csv = 'name,email,password,role,user_role,phone,department\n' +
      'John Doe,john@test.com,pass123,user,user,9876543210,Sales\n' +
      'Jane Smith,jane@test.com,pass123,hod,hod,9876543211,Production\n' +
      'IT Admin,it@test.com,pass123,admin,user,9876543212,IT\n';
    const a = document.createElement('a');
    a.href     = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
    a.download = 'users-sample.csv';
    a.click();
  }

  async function setPassword() {
    _pwdError = '';
    if (_pwdPassword.length < 6) { _pwdError = 'Password must be at least 6 characters.'; renderPwdModal(); return; }
    if (_pwdPassword !== _pwdConfirm) { _pwdError = 'Passwords do not match.'; renderPwdModal(); return; }
    _pwdSaving = true;
    renderPwdModal();
    try {
      const res = await fetch('/api/users/set-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: _pwdUser.id, password: _pwdPassword }),
      });
      if (res.ok) {
        _pwdModalOpen = false;
        _pwdSaving    = false;
        renderPwdModal();
        Utils.showToast('Password updated');
      } else {
        const d = await res.json().catch(() => ({}));
        _pwdError  = d.error || 'Something went wrong';
        _pwdSaving = false;
        renderPwdModal();
      }
    } catch (e) {
      _pwdError  = 'Network error: ' + e.message;
      _pwdSaving = false;
      renderPwdModal();
    }
  }

  /* ── photo helper (canvas crop for the DB + original kept for Drive) ─── */
  function handlePhotoFile(file) {
    if (!file) return;
    _pictureName = file.name || '';
    // Held as a promise, not a resolved value — Save can be clicked before the
    // read finishes, and awaiting it there is what keeps the two in step.
    _pictureOriginalP = window.Utils.readOriginalImage(file);
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      // 512 (not 200) so the lightbox preview stays sharp — it renders the
      // photo at ~560px. Never upscale a smaller source.
      const size   = Math.min(512, img.width, img.height) || 512;
      const canvas = document.createElement('canvas');
      canvas.width  = size;
      canvas.height = size;
      const ctx   = canvas.getContext('2d');
      ctx.imageSmoothingQuality = 'high';
      const scale = Math.max(size / img.width, size / img.height);
      const w     = img.width  * scale;
      const h     = img.height * scale;
      ctx.drawImage(img, (size - w) / 2, (size - h) / 2, w, h);
      _picture        = canvas.toDataURL('image/jpeg', 0.9);
      _pictureChanged = true;
      URL.revokeObjectURL(url);
      renderModal();
    };
    img.src = url;
  }

  /* ── render: main page ──────────────────────────────────────────────── */
  // Search boxes call renderPage() on every keystroke, which rebuilds the whole
  // #main-content (input included), so the freshly-typed-into field is destroyed
  // and focus is lost — the user had to re-click after each letter. Re-focus the
  // new input and restore the caret right after the rebuild.
  function _restoreFocus(id, caret) {
    const inp = document.getElementById(id);
    if (!inp) return;
    inp.focus();
    if (caret != null) { try { inp.setSelectionRange(caret, caret); } catch {} }
  }

  /* Phone: users table becomes cards, top bar stacks, access grid scrolls */
  const USR_MOBILE_CSS = `
    @media (max-width: 767px) {
      .usr-topbar { gap:10px !important; }
      .usr-tabs { width:100%; }
      .usr-tabs > button { flex:1 1 0; min-height:38px; }
      .usr-search { flex:1 1 100%; width:100% !important; min-height:40px; }
      #users-add-btn, #users-signout-everyone-btn { flex:1 1 0; justify-content:center; min-height:40px; }
      table.m-cards tr.table-row { gap:6px; padding:14px; }
      table.m-cards td.m-card-actions > div { gap:8px !important; }
      table.m-cards td.m-card-actions .pill { padding:7px 12px; font-size:12px; }
      .usr-acc-head { padding:14px !important; }
      #acc-search { width:100% !important; min-height:40px; }
      .usr-acc-scroll { max-height:70vh !important; }
      .usr-acc-scroll td:first-child, .usr-acc-scroll th:first-child { min-width:140px !important; max-width:150px !important; padding-left:12px !important; padding-right:10px !important; }
      .usr-perm-row { flex-wrap:wrap; }
      .usr-perm-row > div { padding-left:22px; }
    }`;

  function renderPage() {
    const el = document.getElementById('main-content');
    if (!el) return;

    const tabBtns = ['Users', 'Access'].map(t => {
      const active = t === _tab;
      return `<button data-tab="${esc(t)}" class="px-4 py-2 text-[13px] font-medium rounded-lg transition ${active ? 'bg-primary-600 text-white shadow-sm' : 'text-slate-500 hover:bg-slate-100'}">${esc(t)}</button>`;
    }).join('');

    const topBar = `
      <div class="flex items-center gap-3 flex-wrap usr-topbar">
        <div class="flex items-center gap-1 bg-slate-100 rounded-lg p-1 usr-tabs">${tabBtns}</div>
        ${_tab === 'Users' ? `
          <div class="flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-3 py-1.5 w-64 shadow-sm usr-search">
            <svg class="w-3.5 h-3.5 text-slate-400 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.35-4.35"/></svg>
            <input id="users-search" type="text" value="${esc(_search)}" placeholder="Search…"
              class="bg-transparent border-none outline-none text-[13px] text-slate-700 placeholder:text-slate-400 w-full" />
          </div>
          ${_isAdmin ? `<button id="users-add-btn" class="btn-primary flex items-center gap-1.5 shrink-0">
            <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14M5 12h14"/></svg>
            Add User
          </button>` : ''}
          ${Utils.isOwner() ? `<button id="users-signout-everyone-btn" title="Sign every user out from all their devices"
            class="flex items-center gap-1.5 shrink-0 rounded-lg border border-amber-200 bg-amber-50 px-3 py-1.5 text-[13px] font-semibold text-amber-700 shadow-sm hover:bg-amber-100 cursor-pointer">
            <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5"/><path d="M21 12H9"/></svg>
            Sign Out Everyone
          </button>` : ''}
        ` : ''}
      </div>`;

    el.innerHTML = `<style>${USR_MOBILE_CSS}</style><div class="space-y-4 animate-fade-in">${topBar}${_tab === 'Users' ? renderUsersTab() : renderAccessTab()}</div>`;

    /* tab switch */
    el.querySelectorAll('[data-tab]').forEach(btn => {
      btn.addEventListener('click', () => { _tab = btn.dataset.tab; renderPage(); });
    });

    if (_tab === 'Users') {
      document.getElementById('users-search')?.addEventListener('input', e => { const c = e.target.selectionStart; _search = e.target.value; renderPage(); _restoreFocus('users-search', c); });

      document.getElementById('users-add-btn')?.addEventListener('click', () => {
        _editingUser = null; _form = blankForm(); _picture = null; _pictureChanged = false; _bulkFile = null; _bulkMsg = ''; _modalOpen = true;
        renderModal();
      });

      el.querySelectorAll('[data-action="edit"]').forEach(btn => {
        btn.addEventListener('click', () => {
          const u = _users.find(x => String(x.id) === String(btn.dataset.id));
          if (!u) return;
          _editingUser = u;
          _form = { id: u.id, name: u.name || '', email: u.email || '', phone: u.phone || '', department: u.department || '', branch: u.branch || '', leave_approver: u.leave_approver || '', substitute_approver: u.substitute_approver || '', roles: normalizeRoles(u.roles), active: u.active !== false, notifEmail: u.notifEmail || '' };
          _picture = u.picture || null; _pictureChanged = false; _modalOpen = true;
          renderModal();
        });
      });

      el.querySelectorAll('[data-action="setpwd"]').forEach(btn => {
        btn.addEventListener('click', () => {
          const u = _users.find(x => String(x.id) === String(btn.dataset.id));
          if (!u) return;
          _pwdUser = u; _pwdPassword = ''; _pwdConfirm = ''; _pwdShowPass = false; _pwdShowConf = false; _pwdSaving = false; _pwdError = ''; _pwdModalOpen = true;
          renderPwdModal();
        });
      });

      el.querySelectorAll('[data-action="delete"]').forEach(btn => {
        btn.addEventListener('click', () => deleteUser(btn.dataset.id));
      });

      // Employee code in the Employee column → that person's HR record.
      el.querySelectorAll('.user-emp-btn').forEach(btn => {
        btn.addEventListener('click', () => openEmployeeRecord(btn.dataset.emp));
      });

      document.getElementById('users-signout-everyone-btn')?.addEventListener('click', signOutEveryone);

      el.querySelectorAll('[data-action="signout"]').forEach(btn => {
        btn.addEventListener('click', () => signOutEverywhere(btn.dataset.id));
      });

      el.querySelectorAll('[data-action="access"]').forEach(btn => {
        btn.addEventListener('click', () => {
          const u = _users.find(x => String(x.id) === String(btn.dataset.id));
          if (u) openPermRow(u);
        });
      });

      if (_expandedUserId) {
        el.querySelectorAll('.pi-page').forEach(chk => {
          chk.addEventListener('change', () => {
            const page = chk.dataset.page;
            if (GRANT_PAGES.has(page)) {
              const g = new Set(_permData.grants || []);
              if (chk.checked) g.add(page); else g.delete(page);
              _permData.grants = [...g];
            } else if (chk.checked) { if (!_permData.pages.includes(page)) _permData.pages.push(page); }
            else {
              _permData.pages = _permData.pages.filter(p => p !== page);
              delete _permData.features[page]; // feature toggles are meaningless without page access
            }
            renderPage();
          });
        });
        el.querySelectorAll('.pi-feat').forEach(chk => {
          chk.addEventListener('change', () => {
            const page = chk.dataset.page, feat = chk.dataset.feat;
            const cur = _permData.features[page] || [];
            _permData.features[page] = chk.checked ? [...new Set([...cur, feat])] : cur.filter(f => f !== feat);
          });
        });
        document.getElementById('perm-save-btn')?.addEventListener('click', () => savePermissions(_expandedUserId));
        document.getElementById('perm-cancel-btn')?.addEventListener('click', () => { _expandedUserId = null; renderPage(); });
      }
    }

    if (_tab === 'Access') {
      /* search */
      const accSearch = el.querySelector('#acc-search');
      if (accSearch) {
        accSearch.addEventListener('input', e => { const c = e.target.selectionStart; _searchAccess = e.target.value; renderPage(); _restoreFocus('acc-search', c); });
      }

      /* grid checkboxes — auto-save on change */
      el.querySelectorAll('.acc-chk').forEach(chk => {
        chk.addEventListener('change', async () => {
          const uid  = chk.dataset.uid;
          const page = chk.dataset.page;
          const u    = _users.find(x => String(x.id) === String(uid));
          if (!u) return;

          /* build updated permissions for this user */
          const existing = u.permissions || null;
          if (GRANT_PAGES.has(page)) {
            // Only the grants list changes — an account with no saved record
            // keeps "no pages list" (= unrestricted), an Admin keeps theirs.
            const g = new Set((existing && existing.grants) || []);
            if (chk.checked) g.add(page); else g.delete(page);
            u.permissions = { ...(existing || {}), grants: [...g] };
          } else {
            const base = existing || { pages: [...DEFAULT_KEYS], features: {} };
            let pages = [...(base.pages || DEFAULT_KEYS)];
            if (chk.checked) { if (!pages.includes(page)) pages.push(page); }
            else              { pages = pages.filter(p => p !== page); }
            /* optimistically update local state */
            u.permissions = { ...base, pages };
          }

          chk.disabled = true;
          try {
            await Utils.apiFetch('/api/users', {
              method: 'PATCH',
              body: JSON.stringify({ id: uid, permissions: u.permissions }),
            });
            Utils.showToast(`${chk.checked ? 'Granted' : 'Revoked'} ${(ALL_PAGES.find(p => p.key === page)?.label) || page} for ${u.name || 'user'}`);
          } catch (e) {
            /* revert on failure */
            u.permissions = existing;
            chk.checked = !chk.checked;
            Utils.showToast(e.message || 'Failed to save', 'error');
          } finally {
            chk.disabled = false;
          }
        });
      });

      /* old handlers kept for backward compat (no-op if elements absent) */
      el.querySelectorAll('[data-action="toggle-access"]').forEach(btn => {
        btn.addEventListener('click', () => {
          const u = _users.find(x => String(x.id) === String(btn.dataset.id));
          if (u) toggleAccess(u.id, u.active !== false);
        });
      });
    }
  }

  // The list is grouped by department ("User mai group bana do department
  // wise"): one band per department with its head-count, users A–Z inside,
  // and anyone without a department in a final "No Department" band so they
  // cannot go missing. The search still works across every band.
  const NO_DEPT = 'No Department';
  function groupedByDepartment(rows) {
    const map = new Map();
    for (const u of rows) {
      const d = (u.department || '').trim() || NO_DEPT;
      if (!map.has(d)) map.set(d, []);
      map.get(d).push(u);
    }
    return [...map.entries()].sort(([a], [b]) => (a === NO_DEPT) - (b === NO_DEPT) || a.localeCompare(b));
  }
  function departmentBandHtml(dept, count) {
    return `<tr>
      <td colspan="${_isAdmin ? 8 : 7}" style="padding:8px 14px;background:#f1f5f9;border-top:1px solid #e2e8f0;border-bottom:1px solid #e2e8f0;">
        <span style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:#334155;">${esc(dept)}</span>
        <span style="margin-left:8px;font-size:11px;color:#64748b;">${count} user${count === 1 ? '' : 's'}</span>
      </td>
    </tr>`;
  }

  function renderUsersTab() {
    const rows = filtered();
    const tableRows = rows.length === 0
      ? `<tr><td colspan="${_isAdmin ? 8 : 7}" class="table-td text-center text-slate-400 py-10">No users found</td></tr>`
      : groupedByDepartment(rows).map(([dept, list]) => departmentBandHtml(dept, list.length) + list.map(u => {
          // Admin keeps unconditional full access — HOD's is now maintained
          // from this same Access screen, same as a plain User's ("HOD ka
          // bhi access access page se hi maintain hoga"): the button shows,
          // and whatever gets saved here is what the sidebar and the two
          // page-gated API routes (Employee Master, Bulk Email) honour —
          // see requireAdminOrPage in server.js.
          const isAdminRole = normalizeRoles(u.roles).some(r => r === 'Admin');
          // Forcing someone out of every device is owner-only, same as the
          // destructive deletes elsewhere. The server enforces it regardless.
          const signOutBtn = Utils.isOwner()
            ? `<button data-action="signout" data-id="${esc(u.id)}" title="Sign this user out from all devices" class="pill bg-amber-50 text-amber-700 hover:bg-amber-100 cursor-pointer">Sign Out All</button>`
            : '';
          const accessBtn = !isAdminRole
            ? `<button data-action="access" data-id="${esc(u.id)}" class="pill bg-indigo-50 text-indigo-700 hover:bg-indigo-100 cursor-pointer">${_expandedUserId === u.id ? 'Close' : 'Access'}</button>`
            : '';
          const actionCells = _isAdmin ? `
            <td class="table-td m-card-actions">
              <div class="flex gap-1.5 flex-wrap">
                <button data-action="edit"   data-id="${esc(u.id)}" class="pill pill-brand cursor-pointer" style="border:none;" onmouseenter="this.style.opacity='0.8'" onmouseleave="this.style.opacity='1'">Edit</button>
                <button data-action="setpwd" data-id="${esc(u.id)}" class="pill bg-emerald-50 text-emerald-700 hover:bg-emerald-100 cursor-pointer">Set Password</button>
                ${signOutBtn}
                ${accessBtn}
                <button data-action="delete" data-id="${esc(u.id)}" class="pill bg-red-50 text-red-700 hover:bg-red-100 cursor-pointer">Delete</button>
              </div>
            </td>` : '';
          const mainRow = `
            <tr class="table-row">
              <td class="table-td m-card-title">
                <div class="flex items-center gap-2.5">
                  ${avatarHtml(u.name, u.picture)}
                  <div>
                    <div class="font-medium text-slate-900">${esc(u.name || 'Unknown')}</div>
                    <div class="text-[11px] text-slate-500">${esc(u.department || '—')}</div>
                  </div>
                </div>
              </td>
              <td class="table-td text-slate-600">${esc(u.email || '—')}</td>
              <td class="table-td text-slate-600${u.phone ? '' : ' m-card-hide'}">${esc(u.phone || '—')}</td>
              <td class="table-td text-slate-600 m-card-hide">${esc(u.department || '—')}</td>
              <td class="table-td text-slate-600${u.branch ? '' : ' m-card-hide'}">${esc(u.branch || '—')}</td>
              <td class="table-td">${employeeCellHtml(u)}</td>
              <td class="table-td"><div class="flex flex-wrap gap-1">${rolePillsHtml(u.roles)}</div></td>
              ${actionCells}
            </tr>`;

          const expandRow = _expandedUserId === u.id ? `
            <tr>
              <td colspan="${_isAdmin ? 7 : 6}" style="padding:0;border-bottom:1px solid #f1f5f9;">
                <div style="background:#fafbfc;border-top:1px dashed #e2e8f0;padding:16px 20px;">
                  <div style="font-size:12px;font-weight:700;color:#64748b;text-transform:uppercase;letter-spacing:.05em;margin-bottom:10px;">
                    Page &amp; Feature Access — ${esc(u.name || '')}
                  </div>
                  <div id="perm-inline-body">${renderPermInline()}</div>
                  <div style="display:flex;gap:8px;margin-top:14px;">
                    <button id="perm-save-btn" class="btn-primary" style="padding:7px 18px;font-size:12.5px;" ${_permSaving ? 'disabled' : ''}>${_permSaving ? 'Saving…' : 'Save Access'}</button>
                    <button id="perm-cancel-btn" class="pill bg-slate-100 text-slate-600 hover:bg-slate-200 cursor-pointer" style="padding:7px 18px;">Cancel</button>
                  </div>
                </div>
              </td>
            </tr>` : '';

          return mainRow + expandRow;
        }).join('')).join('');

    return `
      <div class="card overflow-hidden">
        <div class="overflow-x-auto">
          <table class="w-full text-sm m-cards">
            <thead class="bg-slate-50/80">
              <tr>
                <th class="table-th">User</th>
                <th class="table-th">Email</th>
                <th class="table-th">Phone</th>
                <th class="table-th">Department</th>
                <th class="table-th">Branch</th>
                <th class="table-th">Employee</th>
                <th class="table-th">Roles</th>
                ${_isAdmin ? '<th class="table-th">Action</th>' : ''}
              </tr>
            </thead>
            <tbody>${tableRows}</tbody>
          </table>
        </div>
      </div>`;
  }

  /* ── Access grid: category grouping ───────────────────────────────────
     The grid has one column per page, so the five categories are shown as a
     band across the top plus a heavier left edge on each group's first
     column, carried down into the body rows so the groups stay separable
     when the header has scrolled. ─────────────────────────────────────── */
  const _catEdge = 'border-left:2px solid #cbd5e1;';
  function _isCatStart(p) {
    const i = ALL_PAGES.indexOf(p);
    return i === 0 || ALL_PAGES[i - 1].cat !== p.cat;
  }

  // Whether a user sees a `fixed` sidebar entry — mirrors sidebar.js.
  function _fixedHas(u, fixed) {
    if (fixed === 'all') return true;
    const r = Array.isArray(u.roles) ? u.roles : String(u.roles || '').split(',').map(x => x.trim());
    if (u.isSuperAdmin || r.includes('Admin')) return true;
    return fixed === 'admin' && r.includes('HOD');
  }

  function renderPermInline() {
    let lastCat = null;
    const pagesHtml = ALL_PAGES.map(p => {
      // ALL_PAGES is kept grouped by `cat`, so a heading is emitted the first
      // time each category comes round.
      const catHtml = p.cat && p.cat !== lastCat
        ? `<div style="padding:${lastCat ? '12px' : '2px'} 0 4px;font-size:10px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:#94a3b8;">${esc(p.cat)}</div>`
        : '';
      lastCat = p.cat || lastCat;
      if (_isReadOnly(p)) {
        const note = p.same ? `follows ${(ALL_PAGES.find(x => x.key === p.same) || {}).label || p.same}` : FIXED_NOTE[p.fixed];
        return `${catHtml}<div class="usr-perm-row" style="display:flex;align-items:center;gap:8px;padding:6px 0;border-bottom:1px solid #f1f5f9;">
          <span style="display:flex;align-items:center;gap:6px;min-width:130px;font-size:13px;font-weight:600;color:#94a3b8;">
            <input type="checkbox" disabled ${p.fixed === 'all' ? 'checked' : ''} style="width:14px;height:14px;" />
            ${esc(p.label)}
          </span>
          <span style="font-size:11px;color:#94a3b8;">${esc(note)}</span>
        </div>`;
      }
      const checked = p.grant ? (_permData.grants || []).includes(p.key) : _permData.pages.includes(p.key);
      const feats   = ALL_FEATURES[p.key] || [];
      const featHtml = feats.map(f => {
        const fc = (_permData.features[p.key] || []).includes(f.key);
        return `<label style="display:flex;align-items:center;gap:5px;cursor:pointer;font-size:12px;color:#64748b;">
          <input type="checkbox" class="pi-feat" data-page="${esc(p.key)}" data-feat="${esc(f.key)}" ${fc ? 'checked' : ''} style="accent-color:#0150AA;" />
          ${esc(f.label)}
        </label>`;
      }).join('');
      return `${catHtml}<div class="usr-perm-row" style="display:flex;align-items:flex-start;gap:8px;padding:6px 0;border-bottom:1px solid #f1f5f9;">
        <label style="display:flex;align-items:center;gap:6px;min-width:130px;cursor:pointer;font-size:13px;font-weight:600;color:#1e293b;">
          <input type="checkbox" class="pi-page" data-page="${esc(p.key)}" ${checked ? 'checked' : ''} style="width:14px;height:14px;accent-color:#0150AA;" />
          ${esc(p.label)}
        </label>
        ${feats.length ? `<div style="display:flex;flex-wrap:wrap;gap:10px;padding-top:1px;">${featHtml}</div>` : ''}
      </div>`;
    }).join('');
    return pagesHtml;
  }

  function renderAccessTab() {
    const allPageKeys = DEFAULT_KEYS;

    // Admin is the only role still hard-wired to "always everything" here —
    // HOD is governed by its own saved record now, same as a plain User
    // ("HOD ka bhi access access page se hi maintain hoga"), so it uses the
    // ordinary interactive checkboxes below instead of the fixed checkmark.
    const isAdminRole = u => {
      const r = Array.isArray(u.roles) ? u.roles : String(u.roles||'').split(',').map(x=>x.trim());
      return r.includes('Admin');
    };

    // No permissions row saved yet (brand-new/never-touched user) means unrestricted
    // access — the sidebar treats a null `permissions` the same way. Must match here too,
    // or this grid shows every box unchecked while the user can actually see everything,
    // and toggling one box on top of that misleading state saves the wrong result.
    const hasAll = u => {
      if (isAdminRole(u)) return true;
      const perm = u.permissions;
      if (!perm || !perm.pages) return true;
      return allPageKeys.every(k => perm.pages.includes(k));
    };

    const userHasPage = (u, pageKey) => {
      if (GRANT_PAGES.has(pageKey)) return !!(u.permissions && (u.permissions.grants || []).includes(pageKey));
      if (isAdminRole(u)) return true;
      const perm = u.permissions;
      if (EXPLICIT_PAGES.has(pageKey)) return !!(perm && perm.pages && perm.pages.includes(pageKey));
      if (!perm || !perm.pages) return true;
      return perm.pages.includes(pageKey);
    };

    const q = _searchAccess.toLowerCase();
    const sorted = _users
      .slice()
      .sort((a, b) => (a.name||'').localeCompare(b.name||''))
      .filter(u => !q || (u.name||'').toLowerCase().includes(q) || (u.email||'').toLowerCase().includes(q));

    const thStyle = 'padding:10px 12px;font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:#64748b;text-align:center;white-space:nowrap;border-right:1px solid #e2e8f0;background:#f8fafc;position:sticky;top:0;z-index:2;';
    const thFirst = 'padding:10px 16px;font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:#64748b;text-align:left;white-space:nowrap;position:sticky;left:0;top:0;z-index:3;background:#f8fafc;border-right:1px solid #e2e8f0;';

    const rows = sorted.map(u => {
      const isFixedAdmin = isAdminRole(u);
      const allOn    = hasAll(u);
      const roleTags = (Array.isArray(u.roles) ? u.roles : String(u.roles||'').split(',')).map(r => r.trim()).filter(Boolean);

      const roleChips = roleTags.map(r => {
        const colors = { Admin: '#92400e::#fffbeb', HOD: '#5b21b6::#ede9fe' }[r] || '#1e40af::#eff6ff';
        const [col, bg] = colors.split('::');
        return `<span style="font-size:10px;font-weight:600;padding:1px 7px;border-radius:999px;background:${bg};color:${col};">${r}</span>`;
      }).join(' ');

      const nameTd = `
        <td style="padding:10px 16px;border-bottom:1px solid #f1f5f9;background:#fff;position:sticky;left:0;z-index:1;min-width:180px;max-width:220px;">
          <div style="font-size:13px;font-weight:600;color:#0f172a;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(u.name||'?')}</div>
          <div style="font-size:11px;color:#64748b;margin-top:1px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(u.email||'')}</div>
          <div style="margin-top:4px;display:flex;gap:3px;flex-wrap:wrap;">
            ${roleChips}
            ${allOn ? '<span style="font-size:10px;font-weight:500;padding:1px 7px;border-radius:999px;background:#f0fdf4;color:#16a34a;border:1px solid #bbf7d0;">default (all)</span>' : ''}
          </div>
        </td>`;

      const pageCells = ALL_PAGES.map(p => {
        const tdStyle = `padding:10px 12px;border-bottom:1px solid #f1f5f9;text-align:center;${_isCatStart(p) ? _catEdge : ''}`;
        if (_isReadOnly(p)) {
          const has = p.same ? userHasPage(u, p.same) : _fixedHas(u, p.fixed);
          const note = p.same ? `Follows ${(ALL_PAGES.find(x => x.key === p.same) || {}).label || p.same}` : FIXED_NOTE[p.fixed];
          return `<td style="${tdStyle}" title="${esc(note)}">${has
            ? '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#94a3b8" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>'
            : '<span style="color:#cbd5e1;">—</span>'}</td>`;
        }
        const checked = userHasPage(u, p.key);
        if (isFixedAdmin && !p.grant) {
          return `<td style="${tdStyle}">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#16a34a" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>
          </td>`;
        }
        return `<td style="${tdStyle}">
          <input type="checkbox" class="acc-chk" data-uid="${esc(u.id)}" data-page="${esc(p.key)}" ${checked ? 'checked' : ''}
            style="width:16px;height:16px;accent-color:#0150AA;cursor:pointer;" />
        </td>`;
      }).join('');

      return `<tr style="transition:background .1s;" onmouseover="this.style.background='#f8fafc'" onmouseout="this.style.background=''">${nameTd}${pageCells}</tr>`;
    }).join('');

    const colHeaders = ALL_PAGES.map(p => `<th style="${thStyle}${_isCatStart(p) ? _catEdge : ''}${_isReadOnly(p) ? 'color:#a3aec0;' : ''}"${_isReadOnly(p) ? ` title="${esc(p.same ? 'Follows ' + p.same : FIXED_NOTE[p.fixed])} — not set here"` : ''}>${p.label}</th>`).join('');

    // Category band above the page columns. Deliberately NOT sticky — the page
    // header row below it is, and two sticky rows at top:0 would overlap; this
    // one just scrolls under it, while the group edges on the columns keep the
    // grouping readable however far the table is scrolled.
    const catHeaders = ALL_PAGES.reduce((acc, p) => {
      const last = acc[acc.length - 1];
      if (last && last.cat === p.cat) last.span++;
      else acc.push({ cat: p.cat || '', span: 1 });
      return acc;
    }, []).map(g =>
      `<th colspan="${g.span}" style="padding:6px 12px;font-size:9.5px;font-weight:700;text-transform:uppercase;letter-spacing:.08em;color:#94a3b8;text-align:center;white-space:nowrap;background:#f1f5f9;${_catEdge}">${esc(g.cat)}</th>`
    ).join('');

    return `
      <div style="background:#fff;border-radius:12px;border:1px solid #e2e8f0;overflow:hidden;">
        <div class="usr-acc-head" style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:12px;padding:16px 20px;border-bottom:1px solid #f1f5f9;">
          <div>
            <div style="font-size:15px;font-weight:700;color:#0f172a;">Page Access</div>
            <div style="font-size:12px;color:#64748b;margin-top:2px;">Tick the pages each user can open. Admin always has full access; HOD is set per page here, same as any other user. ${_users.length} users</div>
          </div>
          <input id="acc-search" type="text" placeholder="Search user..." value="${esc(_searchAccess)}"
            style="padding:7px 12px;border:1.5px solid #e2e8f0;border-radius:8px;font-size:13px;outline:none;width:200px;" />
        </div>
        <div class="usr-acc-scroll" style="overflow:auto;max-height:65vh;">
          <table style="width:100%;border-collapse:collapse;font-size:12.5px;">
            <thead>
              <tr style="background:#f1f5f9;">
                <th style="padding:6px 16px;background:#f1f5f9;position:sticky;left:0;z-index:2;"></th>
                ${catHeaders}
              </tr>
              <tr style="background:#f8fafc;border-bottom:2px solid #e2e8f0;">
                <th style="${thFirst}">User</th>
                ${colHeaders}
              </tr>
            </thead>
            <tbody>${rows || '<tr><td colspan="' + (ALL_PAGES.length+1) + '" style="padding:40px;text-align:center;color:#94a3b8;">No users found</td></tr>'}</tbody>
          </table>
        </div>
      </div>`;
  }

  /* ── render: add/edit modal ─────────────────────────────────────────── */
  function renderModal() {
    const existing = document.getElementById('users-modal-overlay');
    if (!_modalOpen) {
      if (existing) existing.remove();
      return;
    }

    const isEdit   = !!_editingUser;
    const curRoles = normalizeRoles(_form.roles);

    const photoHtml = _picture
      ? `<img src="${esc(_picture)}" alt="${esc(_form.name || '')}" data-zoom title="Click to view full image" class="w-14 h-14 rounded-xl object-cover ring-2 ring-slate-100 shadow-sm" />`
      : window.UI.avatar(_form.name || 'U', { variant: 'brand', size: 56, shape: 'square' });

    const removePhotoBtn = _picture
      ? `<button id="um-remove-photo" type="button" class="text-xs text-red-500 hover:text-red-700 transition">Remove</button>`
      : '';

    const deptOptions = _departments.map(d => `<option value="${esc(d)}" ${_form.department === d ? 'selected' : ''}>${esc(d)}</option>`).join('');

    // A branch already on the user that is no longer in BRANCHES (renamed site, or a
    // value typed in before this list existed) still gets an option of its own. Without
    // it the select would fall back to the blank placeholder and the next save would
    // quietly wipe a branch the Admin never touched.
    const branchList = _form.branch && !BRANCHES.includes(_form.branch)
      ? [...BRANCHES, _form.branch]
      : BRANCHES;
    const branchOptions = branchList.map(bn => `<option value="${esc(bn)}" ${_form.branch === bn ? 'selected' : ''}>${esc(bn)}</option>`).join('');

    // Who signs off this person's leave. Anyone active can be named — approving
    // is a reporting relationship, not a role, and the shop floor reports to
    // people who are not Admins. The person being edited is left out: nobody
    // approves their own leave.
    const approverOptionsFor = (selected) => (_users || [])
      .filter(u => u.active !== false && u.id !== _form.id)
      .sort((a, b) => (a.name || '').localeCompare(b.name || ''))
      .map(u => `<option value="${esc(u.id)}" ${selected === u.id ? 'selected' : ''}>${esc(u.name || u.email)}${u.department ? ' · ' + esc(u.department) : ''}</option>`)
      .join('');
    const approverOptions = approverOptionsFor(_form.leave_approver);
    const substituteOptions = approverOptionsFor(_form.substitute_approver);

    const rolesHtml = ROLES.map(r => {
      const active = curRoles.includes(r);
      const isUser = r === 'User';
      const style  = active ? (isUser ? '' : (ROLE_STYLE[r] || '')) : 'bg-white text-slate-400 border-slate-200 hover:border-slate-300 hover:text-slate-600';
      const inlineStyle = active && isUser ? ' style="background:var(--color-primary-light);color:var(--color-primary-dark);border-color:var(--color-primary-ring);"' : '';
      return `<button type="button" data-role="${esc(r)}" class="um-role-btn flex-1 py-2 text-xs rounded-xl border font-medium transition ${esc(style)}"${inlineStyle}>${esc(r)}</button>`;
    }).join('');

    const passwordField = !isEdit ? `
      <div>
        <label class="block text-[10px] font-bold uppercase tracking-wider text-slate-500 mb-1.5">Password</label>
        <div class="relative">
          <input id="um-password" type="password" value="${esc(_form.password || '')}"
            placeholder="Enter password"
            class="w-full rounded-lg border border-slate-200 bg-white px-3 py-2.5 pr-10 text-[13px] text-slate-800 placeholder:text-slate-400 outline-none focus:border-primary-500 focus:ring-2 focus:ring-primary-100 transition" />
          <button type="button" id="um-toggle-pass" class="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 transition" aria-label="Toggle password">
            ${eyeIconSvg(false)}
          </button>
        </div>
      </div>` : '';

    const bulkSection = !isEdit ? `
      <div class="rounded-xl border border-dashed border-slate-200 p-3">
        <div class="text-[10px] uppercase tracking-wider font-semibold text-slate-400 mb-2">Bulk Add Users (CSV)</div>
        <div class="flex flex-wrap items-center gap-2">
          <input id="um-bulk-file" type="file" accept=".csv,text/csv" style="display:none" />
          <button id="um-bulk-file-btn" type="button" class="btn-secondary !py-1.5 text-xs">Choose File</button>
          <span id="um-bulk-filename" class="text-[12px] text-slate-500">${_bulkFile ? _bulkFile.name : 'No file chosen'}</span>
          <button id="um-bulk-upload" class="btn-success !py-1.5 text-xs" ${_bulkSaving || !_bulkFile ? 'disabled' : ''}>
            ${_bulkSaving ? 'Uploading…' : 'Upload CSV'}
          </button>
          <button id="um-bulk-sample" class="btn-secondary !py-1.5 text-xs">Sample</button>
        </div>
        ${_bulkMsg ? `<div class="text-[12px] mt-2 text-slate-600">${esc(_bulkMsg)}</div>` : ''}
        <div class="text-[10px] text-slate-400 mt-1.5">Format: name, email, password, role, user_role, phone, department</div>
      </div>` : '';

    const modalIcon = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>
              </svg>`;

    const bodyHTML = `
            <!-- Photo picker -->
            <div class="flex items-center gap-4 pb-1">
              <div class="shrink-0">${photoHtml}</div>
              <div class="flex items-center gap-2">
                <button type="button" id="um-upload-photo-btn" class="btn-secondary !py-1.5 !px-3 text-xs">Upload Photo</button>
                ${removePhotoBtn}
                <input id="um-photo-input" type="file" accept="image/*" class="hidden" />
              </div>
            </div>

            <!-- Row 1: Name + Email -->
            <div class="grid grid-cols-2 gap-3 m-grid-1">
              ${uFieldHtml('um-name', 'Full Name', 'Enter full name', _form.name || '', 'text')}
              ${uFieldHtml('um-email', 'Email', 'Enter login email', _form.email || '', 'email', 'Login')}
            </div>

            <!-- Row 2: Notification Email + Phone -->
            <div class="grid grid-cols-2 gap-3 m-grid-1">
              ${uFieldHtml('um-notifEmail', 'Notification Email', 'real email for notifications', _form.notifEmail || '', 'text', 'Real Gmail for task notifications')}
              ${uFieldHtml('um-phone', 'Phone Number', 'Enter phone number', _form.phone || '', 'text')}
            </div>

            <!-- Row 3: Department + Branch -->
            <div class="grid grid-cols-2 gap-3 m-grid-1">
              <div>
                <div class="mb-1.5">
                  <label class="block text-[10px] font-bold uppercase tracking-wider text-slate-500">Department</label>
                </div>
                <div class="relative" id="um-dept-wrap">
                  <select id="um-department"
                    class="w-full appearance-none rounded-lg border border-slate-200 bg-white px-3 py-2.5 text-[13px] text-slate-700 outline-none focus:border-primary-500 focus:ring-2 focus:ring-primary-100 transition">
                    <option value="">e.g. Sales, Production</option>
                    ${deptOptions}
                    <option value="__add_new__">+ Add new department</option>
                  </select>
                  <svg class="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-slate-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>
                  <div id="um-dept-new-row" style="display:none;position:absolute;inset:0;z-index:10;background:var(--surface);border:1.5px solid var(--color-primary);border-radius:8px;padding:0 8px;align-items:center;gap:6px;">
                    <input id="um-dept-new-input" type="text" placeholder="Type department name…"
                      style="flex:1;border:none;outline:none;font-size:12.5px;color:var(--text-primary);background:transparent;width:100%;padding:0;" />
                    <button type="button" id="um-dept-new-save"
                      style="padding:3px 10px;background:var(--color-primary);color:#fff;border:none;border-radius:6px;font-size:12px;font-weight:600;cursor:pointer;flex-shrink:0;">Add</button>
                    <button type="button" id="um-dept-new-cancel" aria-label="Close"
                      style="padding:3px 6px;background:transparent;color:var(--text-muted);border:none;cursor:pointer;line-height:1;flex-shrink:0;display:flex;align-items:center;"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18M6 6l12 12"/></svg></button>
                  </div>
                </div>
              </div>
              <div>
                <div class="mb-1.5">
                  <label class="block text-[10px] font-bold uppercase tracking-wider text-slate-500">Branch</label>
                </div>
                <div class="relative">
                  <select id="um-branch"
                    class="w-full appearance-none rounded-lg border border-slate-200 bg-white px-3 py-2.5 text-[13px] text-slate-700 outline-none focus:border-primary-500 focus:ring-2 focus:ring-primary-100 transition">
                    <option value="">Select branch</option>
                    ${branchOptions}
                  </select>
                  <svg class="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-slate-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>
                </div>
              </div>
            </div>

            <!-- Row 4: Leave approver -->
            <div class="grid grid-cols-2 gap-3 m-grid-1">
              <div>
                <div class="mb-1.5">
                  <label class="block text-[10px] font-bold uppercase tracking-wider text-slate-500">Leave Approver</label>
                </div>
                <div class="relative">
                  <select id="um-leave-approver"
                    class="w-full appearance-none rounded-lg border border-slate-200 bg-white px-3 py-2.5 text-[13px] text-slate-700 outline-none focus:border-primary-500 focus:ring-2 focus:ring-primary-100 transition">
                    <option value="">— None (falls back to reporting manager) —</option>
                    ${approverOptions}
                  </select>
                  <svg class="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-slate-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>
                </div>
                <div class="text-[10px] text-slate-400 mt-1.5">Their leave requests are raised against this person</div>
              </div>
              <div>
                <div class="flex items-center justify-between mb-1.5">
                  <label class="block text-[10px] font-bold uppercase tracking-wider text-slate-500">Substitute Approver</label>
                </div>
                <div class="relative">
                  <select id="um-substitute-approver"
                    class="w-full appearance-none rounded-lg border border-slate-200 bg-white px-3 py-2.5 text-[13px] text-slate-700 outline-none focus:border-primary-500 focus:ring-2 focus:ring-primary-100 transition">
                    <option value="">— None —</option>
                    ${substituteOptions}
                  </select>
                  <svg class="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-slate-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>
                </div>
                <div class="text-[10px] text-slate-400 mt-1.5">When THIS person is the approver and is away on leave, requests go to their substitute instead — who can always see and decide their queue</div>
              </div>
              ${passwordField}
            </div>

            ${isEdit ? '' : `
            <!-- 18 Dec 2026: one entry makes both the login and the HR employee -->
            <label class="flex items-start gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2.5 cursor-pointer">
              <input type="checkbox" id="um-add-emp" ${_form.addEmployee !== false ? 'checked' : ''} class="mt-0.5" />
              <span class="text-[12.5px] text-slate-700">Also add to HR → Employees
                <span class="block text-[10.5px] text-slate-400">Creates their employee record (code from the branch) linked to this login — or links the one already there with the same email/name</span></span>
            </label>`}

            <!-- Roles -->
            <div>
              <div class="text-[10px] font-semibold text-slate-400 uppercase tracking-wider mb-2">Roles</div>
              <div class="flex gap-2">${rolesHtml}</div>
            </div>

            ${bulkSection}`;

    const footerHTML = `
            <button id="um-cancel" class="btn-secondary">Cancel</button>
            <button id="um-save" class="btn-primary" ${_saving ? 'disabled' : ''}>${_saving ? 'Saving…' : 'Save'}</button>`;

    const html = window.UI.modal({
      id: 'users-modal-overlay',
      title: isEdit ? 'Edit User' : 'Add User',
      subtitle: isEdit ? 'Update member details' : 'Create a new team member',
      icon: modalIcon,
      width: 440,
      closeButtonId: 'um-close',
      hiddenByDefault: false,
      bodyHTML,
      footerHTML,
    });

    if (existing) {
      existing.outerHTML = html;
    } else {
      document.body.insertAdjacentHTML('beforeend', html);
    }

    bindModal();
  }

  function uFieldHtml(id, label, placeholder, value, type, sublabel) {
    const sublabelHtml = sublabel ? `<span class="normal-case font-normal text-slate-400 ml-1">(${esc(sublabel)})</span>` : '';
    return `
      <div>
        <label class="block text-[10px] font-bold uppercase tracking-wider text-slate-500 mb-1.5">
          ${esc(label)}${sublabelHtml}
        </label>
        <input id="${esc(id)}" type="${esc(type)}" value="${esc(value)}" placeholder="${esc(placeholder)}"
          class="w-full rounded-lg border border-slate-200 bg-white px-3 py-2.5 text-[13px] text-slate-800 placeholder:text-slate-400 outline-none focus:border-primary-500 focus:ring-2 focus:ring-primary-100 transition" />
      </div>`;
  }

  function eyeIconSvg(open) {
    if (open) {
      return `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/><path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61"/><line x1="2" x2="22" y1="2" y2="22"/></svg>`;
    }
    return `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>`;
  }

  function bindModal() {
    const overlay = document.getElementById('users-modal-overlay');
    if (!overlay) return;

    overlay.addEventListener('click', e => { if (e.target === overlay) closeModal(); });
    document.getElementById('um-close')?.addEventListener('click', closeModal);
    document.getElementById('um-cancel')?.addEventListener('click', closeModal);

    // Photo upload
    document.getElementById('um-upload-photo-btn')?.addEventListener('click', () => {
      document.getElementById('um-photo-input')?.click();
    });
    document.getElementById('um-photo-input')?.addEventListener('change', e => {
      handlePhotoFile(e.target.files?.[0]);
      e.target.value = '';
    });
    document.getElementById('um-remove-photo')?.addEventListener('click', () => {
      _picture        = null;
      _pictureChanged = true;
      renderModal();
    });

    // Text inputs — keep _form in sync
    const inputMap = {
      'um-name':        'name',
      'um-email':       'email',
      'um-notifEmail':  'notifEmail',
      'um-phone':       'phone',
    };
    Object.entries(inputMap).forEach(([elId, key]) => {
      document.getElementById(elId)?.addEventListener('input', e => { _form[key] = e.target.value; });
    });

    document.getElementById('um-department')?.addEventListener('change', e => {
      if (e.target.value === '__add_new__') {
        e.target.value = _form.department || '';
        const row = document.getElementById('um-dept-new-row');
        if (row) { row.style.display = 'flex'; }
        setTimeout(() => document.getElementById('um-dept-new-input')?.focus(), 50);
      } else {
        _form.department = e.target.value;
      }
    });

    document.getElementById('um-add-emp')?.addEventListener('change', e => { _form.addEmployee = e.target.checked; });

    document.getElementById('um-branch')?.addEventListener('change', e => {
      _form.branch = e.target.value;
    });

    document.getElementById('um-leave-approver')?.addEventListener('change', e => {
      _form.leave_approver = e.target.value;
    });
    document.getElementById('um-substitute-approver')?.addEventListener('change', e => {
      _form.substitute_approver = e.target.value;
    });

    /* Department: add new via inline input */
    document.getElementById('um-dept-new-cancel')?.addEventListener('click', () => {
      const row = document.getElementById('um-dept-new-row');
      if (row) row.style.display = 'none';
      const inp = document.getElementById('um-dept-new-input');
      if (inp) inp.value = '';
    });
    document.getElementById('um-dept-new-save')?.addEventListener('click', async () => {
      const inp = document.getElementById('um-dept-new-input');
      let val = (inp?.value || '').trim();
      if (!val) { inp?.focus(); return; }
      // Saved to the app-wide department master, not just this dropdown — the
      // new department is immediately offered on Daily Task, IMS Inward/Outward
      // and PR/PO Creation too.
      try {
        _departments = await Utils.addDepartment(val);
        Utils.showToast('Department added');
      } catch (e) {
        // A name that already exists isn't a failure for what the user is doing
        // — they still want it selected — so fall through to selecting the
        // list's own spelling of it. Anything else stops here.
        const dupe = (await Utils.getDepartments().catch(() => [])).find(d => d.toLowerCase() === val.toLowerCase());
        if (!dupe) { Utils.showToast(e.message || 'Failed to add department', 'error'); inp?.focus(); return; }
        val = dupe;
      }
      if (!_departments.includes(val)) _departments.push(val);
      const sel = document.getElementById('um-department');
      if (sel) {
        const exists = [...sel.options].some(o => o.value === val);
        if (!exists) {
          // insert before the "Add new department" option
          const addOpt = [...sel.options].find(o => o.value === '__add_new__');
          const opt = document.createElement('option');
          opt.value = val; opt.textContent = val;
          addOpt ? sel.insertBefore(opt, addOpt) : sel.appendChild(opt);
        }
        sel.value = val;
        _form.department = val;
      }
      document.getElementById('um-dept-new-row').style.display = 'none';
      if (inp) inp.value = '';
    });
    document.getElementById('um-dept-new-input')?.addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); document.getElementById('um-dept-new-save')?.click(); }
      if (e.key === 'Escape') document.getElementById('um-dept-new-cancel')?.click();
    });

    // Password field + toggle (add mode only)
    document.getElementById('um-password')?.addEventListener('input', e => { _form.password = e.target.value; });
    const passToggleBtn = document.getElementById('um-toggle-pass');
    const passInput     = document.getElementById('um-password');
    if (passToggleBtn && passInput) {
      let passVisible = false;
      passToggleBtn.addEventListener('click', () => {
        passVisible      = !passVisible;
        passInput.type   = passVisible ? 'text' : 'password';
        passToggleBtn.innerHTML = eyeIconSvg(passVisible);
      });
    }

    // Role toggles
    overlay.querySelectorAll('.um-role-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const r   = btn.dataset.role;
        const cur = normalizeRoles(_form.roles);
        _form.roles = cur.includes(r) ? cur.filter(x => x !== r) : [...cur, r];
        if (_form.roles.length === 0) _form.roles = [r]; // keep at least one
        renderModal();
      });
    });

    // Bulk CSV
    document.getElementById('um-bulk-file-btn')?.addEventListener('click', () => {
      document.getElementById('um-bulk-file')?.click();
    });
    document.getElementById('um-bulk-file')?.addEventListener('change', e => {
      _bulkFile = e.target.files?.[0] || null;
      _bulkMsg  = '';
      renderModal();
    });
    document.getElementById('um-bulk-upload')?.addEventListener('click', uploadBulkUsers);
    document.getElementById('um-bulk-sample')?.addEventListener('click', downloadUserSample);

    // Save
    document.getElementById('um-save')?.addEventListener('click', saveUser);
  }

  function closeModal() {
    _modalOpen      = false;
    _saving         = false;
    _bulkFile       = null;
    _bulkMsg        = '';
    _picture        = null;
    _pictureOriginalP = null;
    _pictureName    = '';
    _pictureChanged = false;
    renderModal();
  }

  /* ── render: set-password modal ─────────────────────────────────────── */
  function renderPwdModal() {
    const existing = document.getElementById('pwd-modal-overlay');
    if (!_pwdModalOpen) {
      if (existing) existing.remove();
      return;
    }

    const mismatch    = _pwdConfirm.length > 0 && _pwdPassword !== _pwdConfirm;
    const saveDisabled = _pwdSaving || mismatch;

    const bodyHTML = `
            <!-- New Password -->
            <div>
              <label class="label">New Password</label>
              <div class="relative">
                <input id="pwd-new" type="${_pwdShowPass ? 'text' : 'password'}" value="${esc(_pwdPassword)}"
                  class="input pr-10" placeholder="Min. 6 characters" />
                <button type="button" id="pwd-toggle-new"
                  class="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600">
                  ${eyeIconSvg(_pwdShowPass)}
                </button>
              </div>
            </div>

            <!-- Confirm Password -->
            <div>
              <label class="label">Confirm Password</label>
              <div class="relative">
                <input id="pwd-confirm" type="${_pwdShowConf ? 'text' : 'password'}" value="${esc(_pwdConfirm)}"
                  class="input pr-10 ${mismatch ? 'border-red-400 bg-red-50' : ''}"
                  placeholder="Re-enter password" />
                <button type="button" id="pwd-toggle-conf"
                  class="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600">
                  ${eyeIconSvg(_pwdShowConf)}
                </button>
              </div>
              ${mismatch ? '<p class="text-red-500 text-xs mt-1">Passwords do not match</p>' : ''}
            </div>

            ${_pwdError ? `<p class="text-red-500 text-sm">${esc(_pwdError)}</p>` : ''}`;

    const footerHTML = `
            <button id="pwd-cancel" class="btn-secondary">Cancel</button>
            <button id="pwd-save" class="btn-primary" ${saveDisabled ? 'disabled' : ''}>${_pwdSaving ? 'Saving...' : 'Set Password'}</button>`;

    const html = window.UI.modal({
      id: 'pwd-modal-overlay',
      title: 'Set Password',
      subtitle: esc(_pwdUser?.name || ''),
      width: 400,
      hiddenByDefault: false,
      bodyHTML,
      footerHTML,
    });

    if (existing) {
      existing.remove();
    }
    document.body.insertAdjacentHTML('beforeend', html);

    bindPwdModal();
  }

  function _updatePwdMismatch() {
    const mismatch = _pwdConfirm.length > 0 && _pwdPassword !== _pwdConfirm;
    const confInput = document.getElementById('pwd-confirm');
    if (confInput) {
      confInput.style.borderColor = mismatch ? 'var(--color-danger-border)' : '';
      confInput.style.background  = mismatch ? 'var(--color-danger-bg)' : '';
    }
    let errEl = document.getElementById('pwd-mismatch-err');
    if (mismatch) {
      if (!errEl) {
        errEl = document.createElement('p');
        errEl.id = 'pwd-mismatch-err';
        errEl.className = 'text-red-500 text-xs mt-1';
        errEl.textContent = 'Passwords do not match';
        confInput?.parentElement?.parentElement?.appendChild(errEl);
      }
    } else if (errEl) {
      errEl.remove();
    }
    const saveBtn = document.getElementById('pwd-save');
    if (saveBtn) saveBtn.disabled = _pwdSaving || mismatch;
  }

  function bindPwdModal() {
    const overlay = document.getElementById('pwd-modal-overlay');
    if (!overlay) return;

    overlay.addEventListener('click', e => { if (e.target === overlay) closePwdModal(); });
    document.getElementById('pwd-cancel')?.addEventListener('click', closePwdModal);

    document.getElementById('pwd-new')?.addEventListener('input', e => {
      _pwdPassword = e.target.value;
      _updatePwdMismatch();
    });
    document.getElementById('pwd-confirm')?.addEventListener('input', e => {
      _pwdConfirm = e.target.value;
      _updatePwdMismatch();
    });

    document.getElementById('pwd-toggle-new')?.addEventListener('click', () => {
      _pwdShowPass = !_pwdShowPass;
      const inp = document.getElementById('pwd-new');
      const btn = document.getElementById('pwd-toggle-new');
      if (inp) inp.type = _pwdShowPass ? 'text' : 'password';
      if (btn) btn.innerHTML = eyeIconSvg(_pwdShowPass);
    });
    document.getElementById('pwd-toggle-conf')?.addEventListener('click', () => {
      _pwdShowConf = !_pwdShowConf;
      const inp = document.getElementById('pwd-confirm');
      const btn = document.getElementById('pwd-toggle-conf');
      if (inp) inp.type = _pwdShowConf ? 'text' : 'password';
      if (btn) btn.innerHTML = eyeIconSvg(_pwdShowConf);
    });

    document.getElementById('pwd-save')?.addEventListener('click', setPassword);
  }

  function closePwdModal() {
    _pwdModalOpen = false;
    _pwdSaving    = false;
    renderPwdModal();
  }

  /* ── public entry point ─────────────────────────────────────────────── */
  return {
    async render() {
      const el = document.getElementById('main-content');
      if (!el) return;

      // Determine admin status from the current session user
      const user      = window.currentUser;
      const userRoles = Array.isArray(user?.roles)
        ? user.roles
        : (typeof user?.roles === 'string' ? user.roles.split(',').map(r => r.trim()) : []);
      // Anyone holding the Users grant manages users here (server: canManageUsers).
      _isAdmin = userRoles.includes('Admin') || !!window.Sidebar?.canAccess?.('users', user);

      // Reset state on each navigation to this page
      _tab            = 'Users';
      _search         = '';
      _modalOpen      = false;
      _pwdModalOpen   = false;
      _editingUser    = null;
      _form           = blankForm();
      _picture        = null;
      _pictureChanged = false;
      _saving         = false;
      _bulkFile       = null;
      _bulkMsg        = '';
      _pwdPassword    = '';
      _pwdConfirm     = '';
      _pwdError       = '';

      el.innerHTML = `<div class="flex items-center justify-center h-48 text-slate-400 text-sm">Loading users…</div>`;

      await loadData();
      renderPage();
    },
  };
})();
