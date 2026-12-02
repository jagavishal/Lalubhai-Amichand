'use strict';
/* =====================================================================
   Payroll approval (HR → Payroll), 2 Dec 2026
   ---------------------------------------------------------------------
   "Pehle ek poora sheet generate hona chahiye sab employees ka — management
   ka nahi — download PDF ya Excel; woh automatically email se approver ko
   jaana chahiye, woh check karke approve karenge, tabhi sabka payslip
   generate hoga."

   - Salary sheet: the month's payslips without Management (emp_type
     Director), as Excel (/api/hr/payroll/sheet.xlsx) or a printable page
     for PDF (/api/hr/payroll/sheet.html).
   - Send for Approval: mails the sheet (Excel attached + summary) to the
     approvers (app_config payroll_approvers) with Approve / Send back
     buttons. The run goes draft → sent.
   - Approve (mail button or the ERP) finalises the month — the slips become
     visible to staff. Send back returns it to draft with the reason.
   - Regenerating or editing after sending returns the run to draft, and a
     link from an earlier mail stops working.
   ===================================================================== */

const XLSX = require('xlsx');
const { EARNINGS, DEDUCTIONS, MONTHS } = require('./hrms.js');

const PAYROLL_APPROVAL_SCHEMA = [
  `ALTER TABLE hr_payroll_runs ADD COLUMN IF NOT EXISTS sent_at DATETIME DEFAULT NULL`,
  `ALTER TABLE hr_payroll_runs ADD COLUMN IF NOT EXISTS sent_to VARCHAR(1000) DEFAULT ''`,
  `ALTER TABLE hr_payroll_runs ADD COLUMN IF NOT EXISTS sent_by VARCHAR(255) DEFAULT ''`,
  `ALTER TABLE hr_payroll_runs ADD COLUMN IF NOT EXISTS approved_by VARCHAR(255) DEFAULT ''`,
  `ALTER TABLE hr_payroll_runs ADD COLUMN IF NOT EXISTS decision_note VARCHAR(500) DEFAULT ''`,
];

const CFG_APPROVERS = 'payroll_approvers';
const TOKEN_NS = 'payroll:';
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

const num = (v) => Number(v) || 0;
const r2 = (v) => Math.round(num(v) * 100) / 100;
const inr = (v) => num(v).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function mountPayrollApproval(app, ctx) {
  const { q, pool, ensureSchema, requireAuth, requireAdmin, getMailer, appOrigin, tokenFor, readToken, actionPage, escHtml } = ctx;

  const route = (fn) => async (req, res) => {
    try { await ensureSchema(); await fn(req, res); }
    catch (e) {
      if (e.status) return res.status(e.status).json({ error: e.message });
      console.error('[payroll-approval]', req.originalUrl, e.stack || e.message);
      res.status(500).json({ error: e.message });
    }
  };
  const bad = (m, status = 400) => { const e = new Error(m); e.status = status; throw e; };

  async function approvers() {
    const row = (await q(`SELECT "value" FROM app_config WHERE "key" = $1`, [CFG_APPROVERS]).catch(() => []))[0];
    return String(row?.value || '').split(/[\s,;]+/).map((s) => s.trim().toLowerCase()).filter((s) => EMAIL_RE.test(s));
  }

  async function runOf(year, month) {
    year = Number(year); month = Number(month);
    if (!(year > 2000 && month >= 1 && month <= 12)) bad('Pick the month and year');
    const run = (await q(`SELECT * FROM hr_payroll_runs WHERE year = $1 AND month = $2`, [year, month]))[0];
    return { year, month, run };
  }

  // The month's slips without Management (emp_type Director).
  async function sheetRows(runId) {
    return q(`SELECT p.* FROM hr_payslips p LEFT JOIN hr_employees e ON e.id = p.employee_id
               WHERE p.run_id = $1 AND COALESCE(e.emp_type, '') <> 'Director'
               ORDER BY p.department ASC, p.employee_name ASC`, [runId]);
  }

  // Only the components that carry a figure this month, so the sheet stays readable.
  function columnsFor(rows) {
    const used = (k) => rows.some((r) => num(r[k]) !== 0);
    return { E: EARNINGS.filter((e) => used(e.key)), D: DEDUCTIONS.filter((d) => used(d.key)) };
  }
  function totalsOf(rows) {
    const t = { gross: 0, ded: 0, lop: 0, net: 0 };
    for (const r of rows) { t.gross += num(r.total_gross); t.ded += num(r.total_deductions); t.lop += num(r.leave_deduction); t.net += num(r.net_salary); }
    return t;
  }

  function sheetXlsx(rows, year, month) {
    const { E, D } = columnsFor(rows);
    const head = ['#', 'Emp ID', 'Employee', 'Department', 'Designation', 'Paid Days', 'LOP Days',
      ...E.map((e) => e.label), 'Gross', ...D.map((d) => d.label), 'Deductions', 'LOP Amount', 'Net Salary'];
    const aoa = [[`Salary Sheet — ${MONTHS[month - 1]} ${year} (excluding Management)`], [], head];
    rows.forEach((r, i) => aoa.push([i + 1, r.employee_id, r.employee_name, r.department, r.designation, num(r.paid_days), num(r.lop_days),
      ...E.map((e) => r2(r[e.key])), r2(r.total_gross), ...D.map((d) => r2(r[d.key])), r2(r.total_deductions), r2(r.leave_deduction), r2(r.net_salary)]));
    const t = totalsOf(rows);
    const sum = (k) => r2(rows.reduce((a, r) => a + num(r[k]), 0));
    aoa.push(['', '', `Total — ${rows.length} employees`, '', '', '', '',
      ...E.map((e) => sum(e.key)), r2(t.gross), ...D.map((d) => sum(d.key)), r2(t.ded), r2(t.lop), r2(t.net)]);
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    ws['!cols'] = head.map((h, i) => ({ wch: i === 2 ? 30 : i === 3 || i === 4 ? 18 : 12 }));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Salary Sheet');
    return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  }

  function sheetHtml(rows, year, month, run) {
    const { E, D } = columnsFor(rows);
    const t = totalsOf(rows);
    const sum = (k) => rows.reduce((a, r) => a + num(r[k]), 0);
    const th = (l) => `<th>${escHtml(l)}</th>`;
    const status = run?.status === 'finalised' ? `Approved${run.approved_by ? ' by ' + escHtml(run.approved_by) : ''}`
      : run?.status === 'sent' ? 'Sent for approval' : 'Draft';
    return `<!doctype html><html><head><meta charset="utf-8"><title>Salary Sheet ${MONTHS[month - 1]} ${year}</title>
<style>
  @page { size: A4 landscape; margin: 10mm; }
  body { font-family: Arial, sans-serif; color:#0f172a; margin:16px; }
  h1 { font-size:16px; margin:0 0 2px; } .sub { font-size:11px; color:#64748b; margin-bottom:10px; }
  table { border-collapse:collapse; width:100%; font-size:9.5px; }
  th, td { border:1px solid #cbd5e1; padding:3px 4px; } th { background:#f1f5f9; text-align:center; }
  td.n { text-align:right; white-space:nowrap; } tr.t td { font-weight:bold; background:#f8fafc; }
  .bar { margin-bottom:10px; } @media print { .bar { display:none; } }
</style></head><body>
<div class="bar"><button onclick="window.print()">Print / Save as PDF</button></div>
<h1>Lallubhai Amichand Limited — Salary Sheet, ${MONTHS[month - 1]} ${year}</h1>
<div class="sub">Excluding Management · ${rows.length} employees · Net ₹ ${inr(t.net)} · ${status}</div>
<table><thead><tr>${['#', 'Employee', 'Department', 'Paid Days', 'LOP Days'].map(th).join('')}${E.map((e) => th(e.label)).join('')}${th('Gross')}${D.map((d) => th(d.label)).join('')}${th('Deductions')}${th('LOP Amt')}${th('Net Salary')}</tr></thead><tbody>
${rows.map((r, i) => `<tr><td class="n">${i + 1}</td><td>${escHtml(r.employee_name)} <span style="color:#94a3b8">${escHtml(r.employee_id)}</span></td><td>${escHtml(r.department || '')}</td>
<td class="n">${num(r.paid_days)}</td><td class="n">${num(r.lop_days) || ''}</td>${E.map((e) => `<td class="n">${inr(r[e.key])}</td>`).join('')}<td class="n"><b>${inr(r.total_gross)}</b></td>
${D.map((d) => `<td class="n">${inr(r[d.key])}</td>`).join('')}<td class="n">${inr(r.total_deductions)}</td><td class="n">${inr(r.leave_deduction)}</td><td class="n"><b>${inr(r.net_salary)}</b></td></tr>`).join('')}
<tr class="t"><td></td><td>Total</td><td></td><td></td><td></td>${E.map((e) => `<td class="n">${inr(sum(e.key))}</td>`).join('')}<td class="n">${inr(t.gross)}</td>${D.map((d) => `<td class="n">${inr(sum(d.key))}</td>`).join('')}<td class="n">${inr(t.ded)}</td><td class="n">${inr(t.lop)}</td><td class="n">${inr(t.net)}</td></tr>
</tbody></table></body></html>`;
  }

  // ── Approvers (Settings) ────────────────────────────────────────────
  app.get('/api/hr/payroll/approvers', requireAuth, requireAdmin, route(async (req, res) => {
    res.json({ approvers: await approvers() });
  }));
  app.post('/api/hr/payroll/approvers', requireAuth, requireAdmin, route(async (req, res) => {
    const list = String(req.body?.approvers || '').split(/[\s,;]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
    const wrong = list.find((s) => !EMAIL_RE.test(s));
    if (wrong) bad(`"${wrong}" is not an email address`);
    const v = [...new Set(list)].join(', ');
    await pool.query(`INSERT INTO app_config ("key", "value") VALUES ($1, $2) ON CONFLICT ("key") DO UPDATE SET "value" = $3`, [CFG_APPROVERS, v, v]);
    res.json({ ok: true, approvers: v ? v.split(', ') : [] });
  }));

  // ── The sheet ───────────────────────────────────────────────────────
  app.get('/api/hr/payroll/sheet.xlsx', requireAuth, requireAdmin, route(async (req, res) => {
    const { year, month, run } = await runOf(req.query.year, req.query.month);
    if (!run) bad('Generate the payroll for this month first', 404);
    const buf = sheetXlsx(await sheetRows(run.id), year, month);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="Salary Sheet ${MONTHS[month - 1]} ${year}.xlsx"`);
    res.send(buf);
  }));
  app.get('/api/hr/payroll/sheet.html', requireAuth, requireAdmin, route(async (req, res) => {
    const { year, month, run } = await runOf(req.query.year, req.query.month);
    if (!run) bad('Generate the payroll for this month first', 404);
    res.send(sheetHtml(await sheetRows(run.id), year, month, run));
  }));

  // ── Send for approval ───────────────────────────────────────────────
  app.post('/api/hr/payroll/send-approval', requireAuth, requireAdmin, route(async (req, res) => {
    const { year, month, run } = await runOf(req.body?.year, req.body?.month);
    if (!run) bad('Generate the payroll for this month first');
    if (run.status === 'finalised') bad('This month is already approved / finalised');
    const to = await approvers();
    if (!to.length) bad('Add the approver\'s email first (Approver box on this page)');
    const mailer = getMailer();
    if (!mailer) bad('Mail is not set up on the server (SMTP)', 503);
    const rows = await sheetRows(run.id);
    if (!rows.length) bad('No employees on this month\'s sheet');
    const t = totalsOf(rows);
    const by = req.session?.user?.name || req.session?.user?.email || '';
    await pool.query(`UPDATE hr_payroll_runs SET status='sent', sent_at=NOW(), sent_to=$1, sent_by=$2, decision_note='' WHERE id=$3`, [to.join(', '), by, run.id]);
    const label = `${MONTHS[month - 1]} ${year}`;
    const xlsx = sheetXlsx(rows, year, month);
    const btn = (l, c, href) => `<td style="padding:0 8px 8px 0"><table role="presentation" cellpadding="0" cellspacing="0"><tr><td style="background:${c};border-radius:6px">
      <a href="${escHtml(href)}" style="display:inline-block;padding:10px 18px;font-family:Arial,sans-serif;font-size:13.5px;font-weight:bold;color:#fff;text-decoration:none">${escHtml(l)}</a></td></tr></table></td>`;
    const failed = [];
    for (const email of to) {
      const url = (d) => `${appOrigin}/payroll-action?t=${encodeURIComponent(tokenFor(TOKEN_NS + run.id, d, email))}`;
      const html = `<div style="font-family:Arial,sans-serif;max-width:640px;color:#0f172a">
        <h2 style="color:#0150AA;margin:0 0 8px">Salary sheet for approval — ${escHtml(label)}</h2>
        <p style="color:#475569">${escHtml(by)} has sent ${escHtml(label)} payroll for your approval. The full sheet (excluding Management) is attached as Excel.</p>
        <table style="border-collapse:collapse;font-size:14px;margin:10px 0">
          ${[['Employees', rows.length], ['Total Gross', '₹ ' + inr(t.gross)], ['Deductions', '₹ ' + inr(t.ded)], ['Loss of Pay', '₹ ' + inr(t.lop)], ['Net Salary', '₹ ' + inr(t.net)]]
            .map(([k, v]) => `<tr><td style="padding:6px 10px;background:#f8fafc;font-weight:600;width:150px">${k}</td><td style="padding:6px 10px">${v}</td></tr>`).join('')}
        </table>
        <p style="color:#475569">Approve to release the payslips to staff. Send back if something needs to change.</p>
        <table role="presentation" cellpadding="0" cellspacing="0" style="margin:14px 0"><tr>${btn('Approve', '#16a34a', url('approve'))}${btn('Send back', '#dc2626', url('sendback'))}</tr></table>
        <p style="color:#94a3b8;font-size:12px;margin-top:20px">Lallubhai Amichand ERP — HR Payroll.</p></div>`;
      try {
        await mailer.sendMail({ from: `"HR Payroll" <${process.env.SMTP_USER}>`, to: email, subject: `Salary sheet for approval — ${label} (₹ ${inr(t.net)} net)`, html,
          attachments: [{ filename: `Salary Sheet ${label}.xlsx`, content: xlsx }] });
      } catch (e) { failed.push(email); console.error('[payroll-approval] mail', email, e.message); }
    }
    if (failed.length === to.length) {
      await pool.query(`UPDATE hr_payroll_runs SET status='draft', sent_at=NULL WHERE id=$1`, [run.id]);
      bad('The mail could not be sent — check the SMTP settings', 502);
    }
    res.json({ ok: true, sentTo: to.filter((e) => !failed.includes(e)), failed });
  }));

  // ── Approve / send back from the mail ───────────────────────────────
  async function forToken(token) {
    const claim = readToken(token);
    if (!claim || !String(claim.id).startsWith(TOKEN_NS)) return { error: 'This link is not valid.' };
    const run = (await q(`SELECT * FROM hr_payroll_runs WHERE id = $1`, [claim.id.slice(TOKEN_NS.length)]))[0];
    if (!run) return { error: 'That payroll month no longer exists.' };
    if (!(await approvers()).includes(String(claim.email || '').toLowerCase())) return { error: 'This mailbox is no longer a payroll approver.' };
    return { claim, run };
  }
  const label = (run) => `${MONTHS[run.month - 1]} ${run.year}`;
  const stale = (run) => (run.status === 'finalised'
    ? { title: 'Already approved', tone: 'good', lead: `${escHtml(label(run))} payroll is already approved${run.approved_by ? ' by ' + escHtml(run.approved_by) : ''}.` }
    : { title: 'Link no longer current', tone: 'bad', lead: `${escHtml(label(run))} payroll changed after this mail was sent (regenerated, edited or sent back). Use the latest mail.` });

  app.get('/payroll-action', async (req, res) => {
    try {
      await ensureSchema();
      const r = await forToken(req.query.t);
      if (r.error) return res.status(400).send(actionPage({ title: 'Link not usable', tone: 'bad', lead: escHtml(r.error) }));
      if (r.run.status !== 'sent') return res.send(actionPage(stale(r.run)));
      const approve = r.claim.decision === 'approve';
      const net = (await q(`SELECT COALESCE(SUM(net_salary),0) AS n, COUNT(*) AS c FROM hr_payslips WHERE run_id = $1`, [r.run.id]))[0];
      res.send(actionPage({
        title: approve ? `Approve ${label(r.run)} payroll?` : `Send ${label(r.run)} payroll back?`,
        tone: approve ? 'good' : 'bad',
        lead: approve ? 'Approving finalises the month — every employee can then see their payslip.' : 'HR gets it back as a draft to correct. Write what needs to change.',
        rows: [['Month', label(r.run)], ['Payslips', String(net.c)], ['Net (all)', '₹ ' + inr(net.n)], ['Sent by', r.run.sent_by]],
        form: `<form method="post" action="/payroll-action"><input type="hidden" name="t" value="${escHtml(String(req.query.t))}">
          ${approve ? '' : '<textarea name="note" required placeholder="What needs to change?" style="width:100%;box-sizing:border-box;min-height:80px;margin-bottom:12px;font:inherit;padding:8px;border:1px solid #cbd5e1;border-radius:8px"></textarea>'}
          <button type="submit">${approve ? 'Approve' : 'Send back'}</button></form>`,
      }));
    } catch (e) { res.status(500).send(actionPage({ title: 'Something went wrong', tone: 'bad', lead: escHtml(e.message) })); }
  });

  app.post('/payroll-action', async (req, res) => {
    try {
      await ensureSchema();
      const r = await forToken(req.body?.t);
      if (r.error) return res.status(400).send(actionPage({ title: 'Link not usable', tone: 'bad', lead: escHtml(r.error) }));
      if (r.run.status !== 'sent') return res.send(actionPage(stale(r.run)));
      const who = String(r.claim.email);
      if (r.claim.decision === 'approve') {
        const u = await pool.query(`UPDATE hr_payroll_runs SET status='finalised', finalised_at=NOW(), approved_by=$1 WHERE id=$2 AND status='sent'`, [who, r.run.id]);
        if (!(u.rowCount ?? u.affectedRows)) return res.send(actionPage(stale(r.run)));
        return res.send(actionPage({ title: 'Approved', tone: 'good', lead: `${escHtml(label(r.run))} payroll is approved and finalised. Staff can now see their payslips.` }));
      }
      const note = String(req.body?.note || '').trim().slice(0, 500);
      if (!note) return res.status(400).send(actionPage({ title: 'Write the reason', tone: 'bad', lead: 'Go back and write what needs to change.' }));
      await pool.query(`UPDATE hr_payroll_runs SET status='draft', decision_note=$1 WHERE id=$2 AND status='sent'`, [`Sent back by ${who}: ${note}`, r.run.id]);
      return res.send(actionPage({ title: 'Sent back', tone: 'bad', lead: `${escHtml(label(r.run))} payroll is back with HR as a draft.` }));
    } catch (e) { res.status(500).send(actionPage({ title: 'Something went wrong', tone: 'bad', lead: escHtml(e.message) })); }
  });

  return {};
}

module.exports = { PAYROLL_APPROVAL_SCHEMA, mountPayrollApproval };
