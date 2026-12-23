/* =====================================================================
   Attendance
   ---------------------------------------------------------------------
   Three views of the same one-row-per-employee-per-day record:

     My Attendance — the punch card. Check in and out from a phone, with
       the location captured the way the old Apps Script did.
     Muster Roll   — the month as a grid, one column per day. Leave,
       holidays and week-offs are filled in by the server on read, so HR
       only ever marks the exceptions.
     Mark Day      — the whole team for one date, marked in a single pass.
   ===================================================================== */
window.Pages = window.Pages || {};

window.Pages['hr-attendance'] = (() => {
  const H = window.HR;
  // Hours are stored as decimal hours (8.38 = 8 h 23 min). Shown as "8h 23m":
  // "8.39" read like 8 h 39 min on the screen (23 Dec 2026).
  const hm = (v) => {
    const n = H.num(v);
    if (!n) return '';
    const mins = Math.round(n * 60);
    return `${Math.floor(mins / 60)}h ${String(mins % 60).padStart(2, '0')}m`;
  };

  const now = new Date();
  let _tab = 'me';
  let _me = null;
  let _muster = null;
  let _bio = null;      // last eSSL biometric sync, shown above the muster
  let _masters = { employees: [], attendanceStatuses: [], branches: [] };
  let _month = now.getMonth() + 1;
  let _year = now.getFullYear();
  let _branch = 'All';
  let _markDate = H.todayISO();
  let _marks = {};      // employeeId → status, for the Mark Day sheet
  let _punching = false;

  // Falls back to a neutral chip for any status the server adds later.
  const styleOf = (s) => (_masters.attendanceStatuses || []).find((x) => x.key === s)
    || { key: s, label: s || '', short: (s || '').slice(0, 2), bg: '#f8fafc', fg: '#94a3b8' };

  async function loadMasters() {
    if (!_masters.employees.length) _masters = await H.api('/api/hr/masters');
  }
  const loadMe = async () => { _me = await H.api('/api/hr/attendance/me'); };
  const loadMuster = async () => {
    const p = new URLSearchParams({ month: _month, year: _year });
    if (_branch !== 'All') p.set('branch', _branch);
    [_muster, _bio] = await Promise.all([
      H.api('/api/hr/attendance?' + p.toString()),
      H.api('/api/hr/attendance/biometric').catch(() => null),
    ]);
  };

  /* ── Render ───────────────────────────────────────────────────────── */

  function render() {
    const el = document.getElementById('main-content');
    if (!el) return;
    const admin = H.isAdmin();
    const TABS = [{ key: 'me', label: 'My Attendance' }];
    if (admin) TABS.push({ key: 'muster', label: 'Muster Roll' }, { key: 'mark', label: 'Mark a Day' });

    el.innerHTML = `
      <div class="animate-fade-in">
        <style>
          /* Phone: punch card stacks with a big full-width button, the month
             log reads as compact day cards, filter bars go two-up */
          @media (max-width: 767px) {
            .hra-punch { padding:16px !important; gap:14px !important; }
            .hra-punch-side { width:100%; justify-content:space-between; gap:14px !important; }
            .hra-punch-side > button { flex:1 1 auto; min-height:46px; justify-content:center; }
            .hra-punch-side > div:not([style*="text-align:center"]) { flex:1 1 100%; }
            .hra-month table.m-cards tr { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:8px 10px; }
            .hra-month table.m-cards td { flex-direction:column; align-items:flex-start; gap:2px; }
            .hra-month table.m-cards td::before { flex:none !important; font-size:10.5px !important; }
            .hra-month table.m-cards td.m-card-title { grid-column:1 / 3; grid-row:1; }
            .hra-month table.m-cards td.hra-st { grid-column:3; grid-row:1; align-items:flex-end; }
            .hra-month table.m-cards td.hra-st::before { display:none; }
            .hra-month table.m-cards td:has(.hra-nolate) { display:none; }
            .hra-month table.m-cards td[colspan] { grid-column:1 / -1; }
            .hra-filt { grid-template-columns:repeat(2,minmax(0,1fr)) !important; padding:12px !important; gap:10px !important; }
            .hra-mark-filt > div:last-child { grid-column:1 / -1; }
            .hra-filt button { min-height:40px; }
            .hra-mark-filt > div:first-child { grid-column:1 / -1 !important; }
            .hra-muster th:first-child, .hra-muster td:first-child { min-width:128px !important; max-width:150px; white-space:normal !important; }
            .hra-marks table.m-cards td.hra-mark-cell { flex-direction:column; align-items:stretch; gap:4px; margin-top:4px; }
            .hra-marks table.m-cards td.hra-mark-cell select { min-height:40px; width:100%; }
            .hra-marks table.m-cards td.hra-mark-cell::before { flex:none !important; }
          }
        </style>
        ${H.header('Attendance', 'Daily punches, the monthly muster roll, and corrections')}
        ${TABS.length > 1 ? H.tabs('hra', TABS, _tab) : ''}
        <div id="hra-body">${body(admin)}</div>
      </div>`;

    document.querySelectorAll('[data-hra-tab]').forEach((b) => b.addEventListener('click', async () => {
      _tab = b.dataset.hraTab;
      const box = document.getElementById('hra-body');
      if (box) box.innerHTML = H.spinner();
      try {
        if (_tab === 'muster' && !_muster) await loadMuster();
        if (_tab === 'me' && !_me) await loadMe();
      } catch (e) { H.fail(e); }
      render();
    }));
    bindBody();
  }

  function body(admin) {
    if (_tab === 'me') return myCard();
    if (!admin) return '';
    if (_tab === 'muster') return musterView();
    return markView();
  }

  /* ── My attendance ────────────────────────────────────────────────── */

  function myCard() {
    if (!_me) return H.spinner();
    if (!_me.employee) {
      return H.empty('No employee record is linked to your login',
        'Attendance is kept against the employee master, not the login list. Ask HR to open Employee Master → Link Logins, or to set your employee record’s email to match your login.');
    }
    const t = _me.today;
    const inAt = t?.check_in ? H.fmtTime(t.check_in) : null;
    const outAt = t?.check_out ? H.fmtTime(t.check_out) : null;
    const s = _me.settings || {};

    const button = !inAt
      ? `<button id="hra-punch-in" class="btn-primary btn-lg" ${_punching ? 'disabled' : ''}>${_punching ? 'Checking in…' : 'Check In'}</button>`
      : (!outAt
        ? `<button id="hra-punch-out" class="btn-success btn-lg" ${_punching ? 'disabled' : ''}>${_punching ? 'Checking out…' : 'Check Out'}</button>`
        : `<div style="font-size:13px;color:#15803d;font-weight:600;">Day complete — ${hm(t.working_hours)}</div>`);

    const rows = (_me.month || []).map((a) => [
      H.fmtDate(a.att_date), H.fmtTime(a.check_in), H.fmtTime(a.check_out),
      hm(a.working_hours) || '—',
      a.late_mark ? H.pill('Late', 'warning') : '<span class="hra-nolate">—</span>',
      H.statusPill(a.status),
    ]);

    return `
      <div class="hra-punch" style="background:#fff;border:1px solid #e2e8f0;border-radius:14px;padding:22px;margin-bottom:16px;
           display:flex;align-items:center;gap:20px;flex-wrap:wrap;">
        ${UI.avatar(_me.employee.name, { size: 54, shape: 'square' })}
        <div style="flex:1;min-width:180px;">
          <div style="font-size:16px;font-weight:700;color:#0f172a;">${H.esc(_me.employee.name)}</div>
          <div style="font-size:12.5px;color:#64748b;">${H.esc(_me.employee.designation || '')} · ${H.esc(_me.employee.id)}</div>
          <div style="font-size:11.5px;color:#94a3b8;margin-top:5px;">
            Shift ${H.esc(s.hr_shift_start || '09:30')} – ${H.esc(s.hr_shift_end || '18:00')},
            ${H.esc(s.hr_grace_minutes || '15')} min grace
          </div>
        </div>
        <div class="hra-punch-side m-wrap" style="display:flex;gap:22px;align-items:center;">
          <div style="text-align:center;">
            <div style="font-size:10.5px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:#94a3b8;">In</div>
            <div style="font-size:16px;font-weight:700;color:${inAt ? '#0f172a' : '#cbd5e1'};margin-top:2px;">${inAt || '—'}</div>
          </div>
          <div style="text-align:center;">
            <div style="font-size:10.5px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:#94a3b8;">Out</div>
            <div style="font-size:16px;font-weight:700;color:${outAt ? '#0f172a' : '#cbd5e1'};margin-top:2px;">${outAt || '—'}</div>
          </div>
          ${button}
        </div>
      </div>
      ${t?.late_mark ? `<div style="background:#fffbeb;border:1px solid #fcd34d;border-radius:10px;padding:10px 14px;
           margin-bottom:14px;font-size:12.5px;color:#92400e;">Today is marked late — you checked in after
           ${H.esc(s.hr_shift_start || '09:30')} plus the ${H.esc(s.hr_grace_minutes || '15')} minute grace.</div>` : ''}
      <div style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.07em;color:var(--color-primary);margin-bottom:9px;">
        This Month</div>
      <div class="hra-month">
      ${H.table([{ label: 'Date', m: 'title' }, 'Check In', 'Check Out', { label: 'Hours', align: 'right' }, 'Late', { label: 'Status', cls: 'hra-st' }], rows,
        { empty: 'No punches recorded this month yet', cards: true })}
      </div>`;
  }

  /* Location is a courtesy, never a gate: if the browser refuses or the
     device has no fix, the punch still goes through without coordinates
     rather than leaving someone unable to mark their own attendance. */
  function coords() {
    return new Promise((resolve) => {
      if (!navigator.geolocation) return resolve({});
      const done = (v) => resolve(v);
      const timer = setTimeout(() => done({}), 6000);
      navigator.geolocation.getCurrentPosition(
        (pos) => { clearTimeout(timer); done({ lat: String(pos.coords.latitude), lon: String(pos.coords.longitude) }); },
        () => { clearTimeout(timer); done({}); },
        { enableHighAccuracy: true, timeout: 5500, maximumAge: 60000 },
      );
    });
  }

  async function punch(type) {
    _punching = true;
    render();
    try {
      const c = await coords();
      const r = await H.post('/api/hr/attendance/punch', { type, ...c });
      H.toast(type === 'in'
        ? (r.late ? 'Checked in — marked late' : 'Checked in')
        : `Checked out — ${hm(r.workingHours) || r.workingHours + ' hours'}`);
      await loadMe();
    } catch (e) {
      H.fail(e);
    } finally {
      _punching = false;
      render();
    }
  }

  /* ── Muster roll ──────────────────────────────────────────────────── */

  function musterView() {
    if (!_muster) return H.spinner();
    const days = _muster.days || [];
    const legend = (_masters.attendanceStatuses || []).map((s) =>
      `<span style="display:inline-flex;align-items:center;gap:5px;font-size:11.5px;color:#64748b;margin-right:13px;">
         <span style="width:17px;height:17px;border-radius:5px;background:${s.bg};color:${s.fg};font-size:9px;
           font-weight:800;display:inline-flex;align-items:center;justify-content:center;">${H.esc(s.short)}</span>${H.esc(s.label)}</span>`).join('');

    const totals = (_muster.rows || []).reduce((t, r) => {
      t.present += r.tally.Present + r.tally.Remote;
      t.absent += r.tally.Absent;
      t.leave += r.tally.Leave;
      t.late += r.tally.late;
      return t;
    }, { present: 0, absent: 0, leave: 0, late: 0 });

    const dayHead = days.map((d) => {
      const dt = new Date(d + 'T00:00:00Z');
      const dow = ['S', 'M', 'T', 'W', 'T', 'F', 'S'][dt.getUTCDay()];
      const weekend = dt.getUTCDay() === 0;
      return `<th style="${H.TH}padding:5px 0;text-align:center;min-width:27px;${weekend ? 'background:#f1f5f9;' : ''}">
        <div style="font-size:11px;color:#334155;">${dt.getUTCDate()}</div>
        <div style="font-size:9px;color:#94a3b8;font-weight:600;">${dow}</div></th>`;
    }).join('');

    const rows = (_muster.rows || []).map((r) => `
      <tr>
        <td style="${H.TD}position:sticky;left:0;background:#fff;z-index:2;white-space:nowrap;min-width:190px;
             box-shadow:1px 0 0 #e2e8f0;">
          <button type="button" class="hra-emp" data-emp="${H.esc(r.id)}" title="See this month's in / out timings"
            style="background:none;border:none;padding:0;cursor:pointer;text-align:left;font:inherit;">
            <div style="font-weight:600;color:#0f172a;text-decoration:underline dotted;text-underline-offset:3px;">${H.esc(r.name)}</div>
            <div style="font-size:10.5px;color:#94a3b8;">${H.esc(r.id)} · ${H.esc(r.department || '—')}</div>
          </button>
        </td>
        ${r.cells.map((c) => {
          if (!c.status) return `<td style="${H.TD}padding:3px 1px;text-align:center;background:#fcfcfd;"></td>`;
          const s = styleOf(c.status);
          const title = [c.date, s.label, c.leaveType ? `(${c.leaveType})` : '', c.name || '',
            c.in ? 'in ' + H.fmtTime(c.in) : '', c.out ? 'out ' + H.fmtTime(c.out) : '', c.late ? 'late' : ''].filter(Boolean).join(' · ');
          return `<td style="${H.TD}padding:3px 1px;text-align:center;">
            <button class="hra-cell" data-emp="${H.esc(r.id)}" data-date="${H.esc(c.date)}" data-status="${H.esc(c.status)}"
              data-in="${H.esc(c.in || '')}" data-out="${H.esc(c.out || '')}" data-late="${c.late ? '1' : ''}" data-hours="${H.esc(c.hours || '')}"
              title="${H.esc(title)}"
              style="width:23px;height:23px;border-radius:5px;border:none;cursor:pointer;font-size:9px;font-weight:800;
                background:${s.bg};color:${s.fg};${c.late ? 'box-shadow:inset 0 -2.5px 0 #f59e0b;' : ''}">
              ${H.esc(s.short)}</button></td>`;
        }).join('')}
        <td style="${H.TD}text-align:center;font-weight:700;color:#15803d;">${r.tally.Present + r.tally.Remote}</td>
        <td style="${H.TD}text-align:center;font-weight:700;color:#b91c1c;">${r.tally.Absent}</td>
        <td style="${H.TD}text-align:center;color:#5b21b6;">${r.tally.Leave}</td>
        <td style="${H.TD}text-align:center;color:#b45309;">${r.tally.late}</td>
      </tr>`).join('');

    return `
      <div class="hra-filt" style="background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:13px 15px;margin-bottom:14px;
           display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:11px;align-items:end;">
        ${H.monthYearPicker('hra', _month, _year)}
        ${H.select('hra-branch', 'Branch', _branch, ['All', ...(_masters.branches || [])])}
        <div><button id="hra-export" class="btn-secondary btn-sm" style="width:100%;">Export CSV</button></div>
        <div><button id="hra-import" class="btn-secondary btn-sm" style="width:100%;">Upload CSV</button></div>
      </div>
      ${H.stats([
        { label: 'Employees', value: (_muster.rows || []).length },
        { label: 'Present Days', value: totals.present, color: '#16a34a' },
        { label: 'Absent Days', value: totals.absent, color: '#dc2626' },
        { label: 'Leave Days', value: totals.leave, color: '#7c3aed' },
        { label: 'Late Marks', value: totals.late, color: '#d97706' },
      ])}
      ${bioStrip()}
      <div style="margin-bottom:11px;">${legend}
        <span style="font-size:11.5px;color:#94a3b8;">· click any cell to correct it</span></div>
      <div class="hra-muster" style="background:#fff;border-radius:12px;border:1px solid #e2e8f0;overflow:hidden;">
        <div style="overflow:auto;max-height:65vh;">
          <table style="border-collapse:collapse;">
            <thead><tr>
              <th style="${H.TH}position:sticky;left:0;z-index:3;min-width:190px;box-shadow:1px 0 0 #e2e8f0;">Employee</th>
              ${dayHead}
              <th style="${H.TH}text-align:center;">P</th>
              <th style="${H.TH}text-align:center;">A</th>
              <th style="${H.TH}text-align:center;">L</th>
              <th style="${H.TH}text-align:center;">Late</th>
            </tr></thead>
            <tbody>${rows || `<tr><td colspan="${days.length + 5}" style="padding:44px;text-align:center;color:#94a3b8;">No employees for this month</td></tr>`}</tbody>
          </table>
        </div>
      </div>`;
  }

  /* The eSSL agent on the office PC posts punches every few minutes; this
     says when it last did and which machine codes it could not place. */
  function bioStrip() {
    if (!_bio) return '';
    const keyBtn = _bio.mode === 'push' && _bio.keyEditable
      ? `<button id="hra-bio-key" class="btn-ghost btn-sm">Sync key</button>` : '';
    if (!_bio.configured && !_bio.last) {
      return `<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12px;color:#475569;
          background:#fff7ed;border:1px solid #fed7aa;border-radius:10px;padding:8px 12px;margin-bottom:11px;">
        <span style="width:8px;height:8px;border-radius:50%;background:#f97316;"></span>
        <span><b>Biometric (eSSL)</b> not connected — paste the sync key from the office PC to start.</span>
        <span style="margin-left:auto;">${keyBtn}</span>
      </div>`;
    }
    const last = _bio.last;
    const mins = last ? Math.round((Date.now() - new Date(last.at).getTime()) / 60000) : null;
    const stale = mins === null || mins > 30 || !!(_bio.error && (!last || _bio.error.at > last.at));
    const ago = mins === null ? 'never' : mins < 1 ? 'just now' : mins < 60 ? `${mins} min ago`
      : mins < 1440 ? `${Math.round(mins / 60)} h ago` : `${Math.round(mins / 1440)} days ago`;
    const err = _bio.error && (!last || _bio.error.at > last.at) ? _bio.error : null;
    const un = (last && last.unmatched) || [];
    const unText = un.length
      ? ` · <span id="hra-bio-link" style="color:#b45309;cursor:pointer;text-decoration:underline;" title="${H.esc(un.map((u) => `${u.code || '—'} ${u.name || ''} (${u.punches})`).join(', '))}">
          ${un.length} machine ${un.length === 1 ? 'ID' : 'IDs'} not linked to an employee — click to link</span>`
      : '';
    return `<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12px;color:#475569;
        background:${stale ? '#fff7ed' : '#f0fdf4'};border:1px solid ${stale ? '#fed7aa' : '#bbf7d0'};
        border-radius:10px;padding:8px 12px;margin-bottom:11px;">
      <span style="width:8px;height:8px;border-radius:50%;background:${stale ? '#f97316' : '#22c55e'};"></span>
      <span><b>Biometric (eSSL)</b> last synced ${H.esc(ago)}${last ? ` · ${last.days} day-rows, ${last.created} new, ${last.updated} updated` : ''}${unText}
        ${err ? `<br><span style="color:#b91c1c;">Can't reach the eSSL database: ${H.esc(err.message)}</span>` : ''}</span>
      <span style="margin-left:auto;"></span>${keyBtn}
      <button id="hra-bio-refresh" class="btn-ghost btn-sm">${_bio.mode === 'pull' ? 'Sync now' : 'Refresh'}</button>
    </div>`;
  }

  /* Every machine ID the last sync could not place, each with a pick of
     employee. Saving writes the Biometric Code on the picked employees; the
     office PC's next run (within 5 minutes) then brings their punches in.
     A guess is pre-selected when exactly one employee's name starts with
     the name the machine has. */
  function linkBioIds() {
    const un = (_bio && _bio.last && _bio.last.unmatched) || [];
    const emps = (_masters.employees || []).filter((e) => e.status !== 'Inactive');
    const norm = (v) => String(v || '').toLowerCase().replace(/[^a-z]/g, '');
    const guess = (name) => {
      const n = norm(name);
      if (n.length < 3 || /^\d*$/.test(String(name || '').trim())) return '';
      const hits = emps.filter((e) => !e.bio_code && norm(e.name).startsWith(n.slice(0, Math.min(n.length, 6))));
      return hits.length === 1 ? hits[0].id : '';
    };
    const opts = emps.map((e) => ({ value: e.id, label: `${e.name} (${e.id})${e.bio_code ? ' · has ' + e.bio_code : ''}` }));
    const rows = un.map((u, i) => `
      <tr>
        <td style="${H.TD}font-weight:700;white-space:nowrap;">${H.esc(u.code || '—')}</td>
        <td style="${H.TD}">${H.esc(u.name || '—')}<div style="font-size:10.5px;color:#94a3b8;">${u.punches} punches</div></td>
        <td style="${H.TD}min-width:230px;">${H.select('hra-link-' + i, '', guess(u.name), opts, { placeholder: '— skip —' })}</td>
      </tr>`).join('');
    H.openModal({
      id: 'hra-bio-linkform',
      title: 'Link machine IDs to employees',
      subtitle: 'Pick who each biometric ID belongs to. Leave "skip" for IDs nobody uses any more.',
      width: 680,
      bodyHTML: `<div style="grid-column:1/-1;max-height:60vh;overflow:auto;">
        <table style="border-collapse:collapse;width:100%;">
          <thead><tr><th style="${H.TH}">Machine ID</th><th style="${H.TH}">Name on machine</th><th style="${H.TH}">ERP employee</th></tr></thead>
          <tbody>${rows}</tbody>
        </table></div>`,
      confirmText: 'Save links',
      onConfirm: async () => {
        const picks = un.map((u, i) => ({ code: u.code, id: H.val('hra-link-' + i) })).filter((x) => x.id && x.code);
        const seen = new Set();
        for (const x of picks) {
          if (seen.has(x.id)) throw new Error(`${emps.find((e) => e.id === x.id)?.name || x.id} is picked for two machine IDs`);
          seen.add(x.id);
        }
        for (const x of picks) await H.patch('/api/hr/employees', { id: x.id, bio_code: x.code });
        H.closeModal('hra-bio-linkform');
        H.toast(`${picks.length} linked — their attendance arrives with the next sync (within 5 minutes)`);
        _masters.employees = [];
        await loadMasters();
      },
    });
  }

  /* ── Mark a whole day ─────────────────────────────────────────────── */

  function markView() {
    const emps = (_masters.employees || []).filter((e) => e.status === 'Active');
    const opts = (_masters.attendanceStatuses || []).map((s) => s.key);
    const rows = emps.map((e) => [
      `<span style="font-weight:600;color:#0f172a;">${H.esc(e.name)}</span>
       <span style="color:#94a3b8;font-size:11px;">${H.esc(e.id)}</span>`,
      H.esc(e.department || '—'),
      H.esc(e.branch || '—'),
      `<select class="hra-mark" data-emp="${H.esc(e.id)}" style="${H.CONTROL}padding:5px 9px;font-size:12px;">
         <option value="">— leave as is —</option>
         ${opts.map((o) => `<option value="${H.esc(o)}"${_marks[e.id] === o ? ' selected' : ''}>${H.esc(styleOf(o).label)}</option>`).join('')}
       </select>`,
    ]);
    const picked = Object.values(_marks).filter(Boolean).length;

    return `
      <div class="hra-filt hra-mark-filt" style="background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:13px 15px;margin-bottom:14px;
           display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:11px;align-items:end;">
        ${H.field('hra-mark-date', 'Date', _markDate, { type: 'date' })}
        <div><button id="hra-mark-all-present" class="btn-secondary btn-sm" style="width:100%;">Mark everyone Present</button></div>
        <div><button id="hra-mark-clear" class="btn-ghost btn-sm" style="width:100%;">Clear</button></div>
        <div><button id="hra-mark-save" class="btn-primary btn-sm" style="width:100%;" ${picked ? '' : 'disabled'}>
          Save ${picked || ''} ${picked === 1 ? 'entry' : 'entries'}</button></div>
      </div>
      <div style="font-size:12px;color:#94a3b8;margin-bottom:11px;">
        Only the rows you set are written — anything left as “leave as is” keeps whatever the muster roll already shows for that day.
      </div>
      <div class="hra-marks">
      ${H.table([{ label: 'Employee', m: 'title' }, 'Department', 'Branch', { label: 'Status for ' + H.fmtDate(_markDate), cls: 'hra-mark-cell' }], rows,
        { empty: 'No active employees', maxHeight: '60vh', cards: true })}
      </div>`;
  }

  /* ── Events ───────────────────────────────────────────────────────── */

  function bindBody() {
    const on = (id, ev, fn) => document.getElementById(id)?.addEventListener(ev, fn);

    on('hra-punch-in', 'click', () => punch('in'));
    on('hra-punch-out', 'click', () => punch('out'));

    const reloadMuster = async () => {
      const box = document.getElementById('hra-body');
      if (box) box.innerHTML = H.spinner();
      try { await loadMuster(); } catch (e) { H.fail(e); }
      render();
    };
    on('hra-month', 'change', (e) => { _month = Number(e.target.value); reloadMuster(); });
    on('hra-year', 'change', (e) => { _year = Number(e.target.value); reloadMuster(); });
    on('hra-branch', 'change', (e) => { _branch = e.target.value; reloadMuster(); });
    on('hra-export', 'click', exportMuster);
    on('hra-bio-link', 'click', linkBioIds);
    on('hra-bio-key', 'click', () => {
      H.openModal({
        id: 'hra-bio-keyform',
        title: 'Biometric sync key',
        subtitle: 'From essl-sync.config.json on the office PC (the "syncKey" value)',
        width: 520,
        bodyHTML: H.field('hra-bio-key-in', 'Sync key', '', { span: 2, placeholder: 'e.g. 406d6e61…' }),
        confirmText: 'Save',
        onConfirm: async () => {
          await H.post('/api/hr/attendance/biometric/key', { key: H.val('hra-bio-key-in') });
          H.closeModal('hra-bio-keyform');
          H.toast('Sync key saved — attendance arrives within 5 minutes');
          reloadMuster();
        },
      });
    });
    on('hra-bio-refresh', 'click', async (e) => {
      if (_bio?.mode === 'pull') {
        e.target.disabled = true;
        e.target.textContent = 'Syncing…';
        try {
          const r = await H.post('/api/hr/attendance/biometric/pull', {});
          H.toast(`Synced ${r.punches} punches · ${r.created} new, ${r.updated} updated`);
        } catch (err) { H.fail(err); }
      }
      reloadMuster();
    });
    on('hra-import', 'click', importMuster);

    document.querySelectorAll('.hra-cell').forEach((b) => b.addEventListener('click', () => openCell(b.dataset)));
    document.querySelectorAll('.hra-emp').forEach((b) => b.addEventListener('click', () => openTimings(b.dataset.emp)));

    on('hra-mark-date', 'change', (e) => { _markDate = e.target.value; render(); });
    on('hra-mark-all-present', 'click', () => {
      (_masters.employees || []).filter((x) => x.status === 'Active').forEach((x) => { _marks[x.id] = 'Present'; });
      render();
    });
    on('hra-mark-clear', 'click', () => { _marks = {}; render(); });
    on('hra-mark-save', 'click', saveMarks);
    document.querySelectorAll('.hra-mark').forEach((sel) => sel.addEventListener('change', () => {
      _marks[sel.dataset.emp] = sel.value;
      const btn = document.getElementById('hra-mark-save');
      const n = Object.values(_marks).filter(Boolean).length;
      if (btn) { btn.disabled = !n; btn.textContent = `Save ${n || ''} ${n === 1 ? 'entry' : 'entries'}`; }
    }));
  }

  async function saveMarks() {
    const marks = Object.entries(_marks).filter(([, v]) => v)
      .map(([employeeId, status]) => ({ employeeId, date: _markDate, status }));
    if (!marks.length) return;
    try {
      const r = await H.post('/api/hr/attendance', { marks });
      H.toast(`Saved ${r.saved} entr${r.saved === 1 ? 'y' : 'ies'} for ${H.fmtDate(_markDate)}`);
      _marks = {};
      _muster = null;
      render();
    } catch (e) { H.fail(e); }
  }

  // One cell of the muster roll. Editing a day that the server filled in
  // (a holiday, a week-off) writes a real attendance row for it — which is
  // exactly what an overtime Sunday needs.
  function openCell(data) {
    const emp = (_masters.employees || []).find((e) => e.id === data.emp);
    const opts = (_masters.attendanceStatuses || []).map((s) => ({ value: s.key, label: s.label }));
    // The day's punches as recorded (biometric or marked) — the modal used to
    // open with the time boxes blank, so nobody could see when someone came in.
    const punch = data.in || data.out
      ? `<div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px;">
          ${timingChip('In', H.fmtTime(data.in))}${timingChip('Out', H.fmtTime(data.out))}
          ${timingChip('Hours', hm(data.hours) || '—')}
          ${data.late ? timingChip('Late', 'Yes', '#b45309') : ''}
        </div>`
      : '<div style="font-size:12px;color:#94a3b8;margin-bottom:12px;">No check-in / check-out recorded for this day.</div>';
    const body = punch + H.grid(`
      ${H.select('hrac-status', 'Status', data.status, opts)}
      ${H.field('hrac-notes', 'Note', '', { placeholder: 'Optional' })}
      ${H.field('hrac-in', 'Check In', hhmm(data.in), { type: 'time' })}
      ${H.field('hrac-out', 'Check Out', hhmm(data.out), { type: 'time' })}
    `);
    H.openModal({
      id: 'hrac', title: H.fmtDate(data.date), subtitle: `${emp?.name || data.emp} · ${data.emp}`,
      width: 460, bodyHTML: body, confirmText: 'Save Day',
      onOpen: () => {
        // A "Clear" alongside Save, so a wrongly marked day can go back to
        // being computed from leave and the calendar rather than overridden.
        document.getElementById('hrac-cancel')?.insertAdjacentHTML('beforebegin',
          '<button id="hrac-clear" class="btn-ghost" style="color:#b91c1c;margin-right:auto;">Clear this day</button>');
        document.getElementById('hrac-clear')?.addEventListener('click', async () => {
          try {
            await H.del(`/api/hr/attendance?employeeId=${encodeURIComponent(data.emp)}&date=${encodeURIComponent(data.date)}`);
            H.closeModal('hrac');
            H.toast('Day cleared');
            await loadMuster();
            render();
          } catch (e) { H.fail(e); }
        });
      },
      onConfirm: async () => {
        await H.post('/api/hr/attendance', {
          employeeId: data.emp, date: data.date, status: H.val('hrac-status'),
          check_in: H.val('hrac-in'), check_out: H.val('hrac-out'), notes: H.val('hrac-notes'),
        });
        H.closeModal('hrac');
        H.toast('Attendance updated');
        await loadMuster();
        render();
      },
    });
  }

  // A stored DATETIME → "HH:MM" for a time box, in the browser's (office) time.
  function hhmm(v) {
    if (!v) return '';
    const w = String(v).match(/^\d{4}-\d{2}-\d{2}[ T](\d{2}:\d{2})/);
    if (w && !/Z|[+-]\d{2}:?\d{2}$/.test(String(v))) return w[1];
    const d = new Date(v);
    return isNaN(d.getTime()) ? '' : `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }
  function timingChip(label, value, colour = '#0f172a') {
    return `<div style="flex:1;min-width:80px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:9px;padding:7px 10px;">
      <div style="font-size:10px;color:#64748b;text-transform:uppercase;letter-spacing:.06em;">${label}</div>
      <div style="font-size:15px;font-weight:700;color:${colour};">${H.esc(value)}</div></div>`;
  }

  // One employee's month on a single sheet: every day's status with its in,
  // out, hours and late mark, from the muster already loaded.
  function openTimings(empId) {
    const r = (_muster?.rows || []).find((x) => x.id === empId);
    if (!r) return;
    const days = r.cells.filter((c) => c.status);
    const totalHrs = days.reduce((sum, c) => sum + H.num(c.hours), 0);
    const tr = days.map((c) => {
      const st = styleOf(c.status);
      const dt = new Date(c.date + 'T00:00:00Z');
      return `<tr style="border-top:1px solid #f1f5f9;${dt.getUTCDay() === 0 ? 'background:#f8fafc;' : ''}">
        <td style="padding:6px 8px;white-space:nowrap;">${H.fmtDate(c.date)} <span style="color:#94a3b8;font-size:11px;">${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][dt.getUTCDay()]}</span></td>
        <td style="padding:6px 8px;"><span style="display:inline-block;padding:1px 7px;border-radius:5px;font-size:10.5px;font-weight:700;background:${st.bg};color:${st.fg};">${H.esc(st.label)}${c.leaveType ? ' · ' + H.esc(c.leaveType) : ''}</span></td>
        <td style="padding:6px 8px;white-space:nowrap;">${c.in ? H.fmtTime(c.in) : '—'}</td>
        <td style="padding:6px 8px;white-space:nowrap;">${c.out ? H.fmtTime(c.out) : '—'}</td>
        <td style="padding:6px 8px;text-align:right;">${hm(c.hours) || '—'}</td>
        <td style="padding:6px 8px;color:#b45309;font-weight:700;">${c.late ? 'Late' : ''}</td>
      </tr>`;
    }).join('');
    const body = `
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px;">
        ${timingChip('Present', String(r.tally.Present + r.tally.Remote), '#15803d')}${timingChip('Absent', String(r.tally.Absent), '#b91c1c')}
        ${timingChip('Leave', String(r.tally.Leave), '#5b21b6')}${timingChip('Late', String(r.tally.late), '#b45309')}
        ${timingChip('Hours', hm(totalHrs) || '—')}
      </div>
      <div style="overflow:auto;max-height:60vh;"><table style="width:100%;border-collapse:collapse;font-size:12.5px;">
        <thead><tr style="text-align:left;font-size:10.5px;color:#64748b;text-transform:uppercase;letter-spacing:.06em;">
          <th style="padding:6px 8px;position:sticky;top:0;background:#fff;">Date</th><th style="padding:6px 8px;position:sticky;top:0;background:#fff;">Status</th>
          <th style="padding:6px 8px;position:sticky;top:0;background:#fff;">In</th><th style="padding:6px 8px;position:sticky;top:0;background:#fff;">Out</th>
          <th style="padding:6px 8px;text-align:right;position:sticky;top:0;background:#fff;">Hours</th><th style="padding:6px 8px;position:sticky;top:0;background:#fff;"></th>
        </tr></thead><tbody>${tr}</tbody></table></div>`;
    H.openModal({
      id: 'hrat', title: `${r.name} — timings`, subtitle: `${r.id} · ${H.MONTHS[_month - 1] || ''} ${_year}`,
      width: 680, hideConfirm: true, cancelText: 'Close', bodyHTML: body,
    });
  }

  function exportMuster() {
    if (!_muster) return;
    const cols = ['Code', 'Name', 'Department', ...(_muster.days || []).map((d) => d.slice(8)),
      'Present', 'Absent', 'Leave', 'Late'];
    const rows = (_muster.rows || []).map((r) => [
      r.id, r.name, r.department || '',
      ...r.cells.map((c) => (c.status ? styleOf(c.status).short : '')),
      r.tally.Present + r.tally.Remote, r.tally.Absent, r.tally.Leave, r.tally.late,
    ]);
    H.downloadCsv(`Muster Roll ${H.MONTHS[_month - 1]} ${_year}.csv`, cols, rows);
    H.toast('Muster roll exported');
  }

  /* Upload a month's attendance. The muster grid is its own template:
     export (or download the blank sheet), fill in the codes, upload. */
  function importMuster() {
    const label = `${H.MONTHS[_month - 1]} ${_year}`;
    const days = _muster?.days || [];
    H.csvImport({
      id: 'hra-imp', title: 'Upload Attendance CSV', subtitle: `Grid layout is read as ${label}`,
      endpoint: '/api/hr/attendance/import',
      extra: () => ({ month: _month, year: _year }),
      help: `Two layouts work:<br>
        <b>Muster grid</b> — Code, Name, then one column per day (1–31) with
        <b>P</b> Present, <b>A</b> Absent, <b>H</b> Half Day, <b>R</b> Remote, <b>L</b> Leave.
        This is what <i>Export CSV</i> gives, and it is read as <b>${H.esc(label)}</b> (the month picked above).<br>
        <b>One row per day</b> — Code, Date, Status, and optionally In, Out, Notes. Dates as DD-MM-YYYY.<br>
        Blank cells are left untouched. WO/HO come from the holiday calendar and are skipped.
        Approved leave should go through Leave Management → Upload CSV so the balance is deducted.`,
      template: () => ({
        name: `Attendance ${label}.csv`,
        columns: ['Code', 'Name', ...days.map((d) => String(Number(d.slice(8))))],
        rows: (_muster?.rows || []).map((r) => [r.id, r.name, ...days.map(() => '')]),
      }),
      onDone: async () => { await loadMuster(); render(); },
    });
  }

  return {
    async render() {
      const el = document.getElementById('main-content');
      if (el) el.innerHTML = H.spinner('Loading attendance…');
      _tab = 'me';
      _muster = null;
      _marks = {};
      try {
        await loadMasters();
        await loadMe();
        render();
      } catch (e) {
        if (el) el.innerHTML = H.empty('Could not load attendance', e.message);
      }
    },
  };
})();
