'use strict';
/* =====================================================================
   HRMS — Human Resource Management System
   ---------------------------------------------------------------------
   The company already ran an HRMS as a Google Apps Script bolted onto one
   spreadsheet ("HRMS (Final)"): EmployeeDetails, Salary, Leave, Attendance,
   HolidayList, OrganizationChart and friends. This module is that system
   rebuilt inside the ERP, keeping the shapes people already know — the same
   MUM001 employee codes, the same SAL-YYYY-MM-NNN salary ids, the same
   earning and deduction heads, the same PL/CL/SL/EL leave types — so anyone
   moving off the sheet recognises every screen.

   It stays a self-contained CommonJS module rather than another few thousand
   lines inside server.js: the host passes in its own pool and guards (see
   mountHrms), so there is exactly one database connection and one auth model
   in the app. SQL is written Postgres-style ($1, ON CONFLICT) like the rest of
   server.js — the host's pgToMysql() translates it for the live MariaDB.
   ===================================================================== */

/* ── Schema ─────────────────────────────────────────────────────────────
   Spread into server.js's SCHEMA array, so it is created and migrated by the
   same idempotent bootstrap as every other table. Employee codes are the
   primary key everywhere — they are what the sheet, the payslips and the
   staff themselves already use, so an import can run twice without inventing
   a second identity for anybody. ──────────────────────────────────────── */
const HR_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS hr_employees (
     id VARCHAR(16) PRIMARY KEY,
     user_id VARCHAR(16) DEFAULT NULL,
     name VARCHAR(255) NOT NULL,
     email VARCHAR(255) DEFAULT '',
     phone VARCHAR(64) DEFAULT '',
     designation VARCHAR(128) DEFAULT '',
     department VARCHAR(128) DEFAULT '',
     branch VARCHAR(64) DEFAULT '',
     doj DATE DEFAULT NULL,
     dol DATE DEFAULT NULL,
     status VARCHAR(32) NOT NULL DEFAULT 'Active',
     emp_type VARCHAR(32) NOT NULL DEFAULT 'Staff',
     address TEXT DEFAULT NULL,
     blood_group VARCHAR(8) DEFAULT '',
     gender VARCHAR(16) DEFAULT '',
     dob DATE DEFAULT NULL,
     marital_status VARCHAR(32) DEFAULT '',
     experience VARCHAR(64) DEFAULT '',
     qualification VARCHAR(255) DEFAULT '',
     reporting_to VARCHAR(255) DEFAULT '',
     emergency_name VARCHAR(255) DEFAULT '',
     emergency_phone VARCHAR(64) DEFAULT '',
     uan VARCHAR(32) DEFAULT '',
     aadhar_no VARCHAR(32) DEFAULT '',
     aadhar_url TEXT DEFAULT NULL,
     pan_no VARCHAR(32) DEFAULT '',
     pan_url TEXT DEFAULT NULL,
     bank_name VARCHAR(255) DEFAULT '',
     account_no VARCHAR(64) DEFAULT '',
     ifsc VARCHAR(32) DEFAULT '',
     avatar_url TEXT DEFAULT NULL,
     notes TEXT DEFAULT NULL,
     probation_months INT NOT NULL DEFAULT 0,
     confirmed_on DATE DEFAULT NULL,
     created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE INDEX idx_hremp_status ON hr_employees (status)`,
  `CREATE INDEX idx_hremp_branch ON hr_employees (branch)`,
  `CREATE INDEX idx_hremp_dept ON hr_employees (department)`,
  `CREATE INDEX idx_hremp_user ON hr_employees (user_id)`,

  /* Effective-dated, never edited in place: an increment writes a new row so
     "Joining Salary / Current Salary / Last Increment" — three columns the
     sheet had to maintain by hand — all fall out of the same history. A
     payslip reads the row in force on the last day of its month. */
  `CREATE TABLE IF NOT EXISTS hr_salary_structure (
     id VARCHAR(24) PRIMARY KEY,
     employee_id VARCHAR(16) NOT NULL,
     effective_from DATE NOT NULL,
     basic DECIMAL(12,2) NOT NULL DEFAULT 0,
     hra DECIMAL(12,2) NOT NULL DEFAULT 0,
     education_allow DECIMAL(12,2) NOT NULL DEFAULT 0,
     conveyance_allow DECIMAL(12,2) NOT NULL DEFAULT 0,
     telephone_allow DECIMAL(12,2) NOT NULL DEFAULT 0,
     medical_allow DECIMAL(12,2) NOT NULL DEFAULT 0,
     special_allow DECIMAL(12,2) NOT NULL DEFAULT 0,
     bonus DECIMAL(12,2) NOT NULL DEFAULT 0,
     arrears DECIMAL(12,2) NOT NULL DEFAULT 0,
     pt DECIMAL(12,2) NOT NULL DEFAULT 0,
     loan DECIMAL(12,2) NOT NULL DEFAULT 0,
     pf DECIMAL(12,2) NOT NULL DEFAULT 0,
     esic DECIMAL(12,2) NOT NULL DEFAULT 0,
     tds DECIMAL(12,2) NOT NULL DEFAULT 0,
     remarks VARCHAR(255) DEFAULT '',
     created_by VARCHAR(255) DEFAULT '',
     created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE INDEX idx_hrsal_emp ON hr_salary_structure (employee_id, effective_from)`,

  `CREATE TABLE IF NOT EXISTS hr_leave_types (
     code VARCHAR(8) PRIMARY KEY,
     name VARCHAR(64) NOT NULL,
     annual_quota DECIMAL(6,2) NOT NULL DEFAULT 0,
     paid SMALLINT NOT NULL DEFAULT 1,
     carry_forward SMALLINT NOT NULL DEFAULT 0,
     max_carry DECIMAL(6,2) NOT NULL DEFAULT 0,
     sort_order INT NOT NULL DEFAULT 0
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,

  /* One row per employee / year / type. `used` is maintained by the approval
     path rather than recomputed on read, so a balance stays correct even when
     an old leave is edited or a year is closed. */
  `CREATE TABLE IF NOT EXISTS hr_leave_balances (
     employee_id VARCHAR(16) NOT NULL,
     year INT NOT NULL,
     type_code VARCHAR(8) NOT NULL,
     opening DECIMAL(6,2) NOT NULL DEFAULT 0,
     accrued DECIMAL(6,2) NOT NULL DEFAULT 0,
     used DECIMAL(6,2) NOT NULL DEFAULT 0,
     PRIMARY KEY (employee_id, year, type_code)
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,

  `CREATE TABLE IF NOT EXISTS hr_attendance (
     id VARCHAR(24) PRIMARY KEY,
     employee_id VARCHAR(16) NOT NULL,
     att_date DATE NOT NULL,
     check_in DATETIME DEFAULT NULL,
     check_out DATETIME DEFAULT NULL,
     in_lat VARCHAR(32) DEFAULT '',
     in_lon VARCHAR(32) DEFAULT '',
     out_lat VARCHAR(32) DEFAULT '',
     out_lon VARCHAR(32) DEFAULT '',
     device VARCHAR(255) DEFAULT '',
     working_hours DECIMAL(5,2) NOT NULL DEFAULT 0,
     late_mark SMALLINT NOT NULL DEFAULT 0,
     status VARCHAR(24) NOT NULL DEFAULT 'Present',
     notes VARCHAR(255) DEFAULT '',
     marked_by VARCHAR(255) DEFAULT '',
     created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
     UNIQUE KEY uq_hr_att (employee_id, att_date)
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE INDEX idx_hratt_date ON hr_attendance (att_date)`,

  `CREATE TABLE IF NOT EXISTS hr_payroll_runs (
     id VARCHAR(24) PRIMARY KEY,
     month INT NOT NULL,
     year INT NOT NULL,
     status VARCHAR(16) NOT NULL DEFAULT 'draft',
     generated_by VARCHAR(255) DEFAULT '',
     generated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
     finalised_at DATETIME DEFAULT NULL,
     notes VARCHAR(255) DEFAULT '',
     UNIQUE KEY uq_hr_run (year, month)
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,

  /* Every figure is frozen onto the payslip at generation time. A payslip must
     read the same a year later even after the employee's structure changes,
     so nothing here is a join to hr_salary_structure. */
  `CREATE TABLE IF NOT EXISTS hr_payslips (
     id VARCHAR(24) PRIMARY KEY,
     run_id VARCHAR(24) NOT NULL,
     employee_id VARCHAR(16) NOT NULL,
     employee_name VARCHAR(255) NOT NULL DEFAULT '',
     designation VARCHAR(128) DEFAULT '',
     department VARCHAR(128) DEFAULT '',
     branch VARCHAR(64) DEFAULT '',
     month INT NOT NULL,
     year INT NOT NULL,
     basic DECIMAL(12,2) NOT NULL DEFAULT 0,
     hra DECIMAL(12,2) NOT NULL DEFAULT 0,
     education_allow DECIMAL(12,2) NOT NULL DEFAULT 0,
     conveyance_allow DECIMAL(12,2) NOT NULL DEFAULT 0,
     telephone_allow DECIMAL(12,2) NOT NULL DEFAULT 0,
     medical_allow DECIMAL(12,2) NOT NULL DEFAULT 0,
     special_allow DECIMAL(12,2) NOT NULL DEFAULT 0,
     bonus DECIMAL(12,2) NOT NULL DEFAULT 0,
     arrears DECIMAL(12,2) NOT NULL DEFAULT 0,
     total_gross DECIMAL(12,2) NOT NULL DEFAULT 0,
     pt DECIMAL(12,2) NOT NULL DEFAULT 0,
     loan DECIMAL(12,2) NOT NULL DEFAULT 0,
     pf DECIMAL(12,2) NOT NULL DEFAULT 0,
     esic DECIMAL(12,2) NOT NULL DEFAULT 0,
     tds DECIMAL(12,2) NOT NULL DEFAULT 0,
     total_deductions DECIMAL(12,2) NOT NULL DEFAULT 0,
     month_days INT NOT NULL DEFAULT 30,
     present_days DECIMAL(5,2) NOT NULL DEFAULT 0,
     leave_days DECIMAL(5,2) NOT NULL DEFAULT 0,
     lop_days DECIMAL(5,2) NOT NULL DEFAULT 0,
     paid_days DECIMAL(5,2) NOT NULL DEFAULT 0,
     leave_deduction DECIMAL(12,2) NOT NULL DEFAULT 0,
     net_salary DECIMAL(12,2) NOT NULL DEFAULT 0,
     bank_name VARCHAR(255) DEFAULT '',
     account_no VARCHAR(64) DEFAULT '',
     note VARCHAR(255) DEFAULT '',
     generated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
     UNIQUE KEY uq_hr_slip (run_id, employee_id)
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE INDEX idx_hrslip_emp ON hr_payslips (employee_id, year, month)`,

  `CREATE TABLE IF NOT EXISTS hr_onboarding (
     id VARCHAR(24) PRIMARY KEY,
     employee_id VARCHAR(16) NOT NULL,
     item VARCHAR(255) NOT NULL,
     status VARCHAR(24) NOT NULL DEFAULT 'pending',
     due_date DATE DEFAULT NULL,
     done_on DATE DEFAULT NULL,
     owner VARCHAR(255) DEFAULT '',
     remarks VARCHAR(255) DEFAULT '',
     sort_order INT NOT NULL DEFAULT 0,
     created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE INDEX idx_hronb_emp ON hr_onboarding (employee_id)`,

  `CREATE TABLE IF NOT EXISTS hr_exits (
     id VARCHAR(24) PRIMARY KEY,
     employee_id VARCHAR(16) NOT NULL,
     resign_date DATE DEFAULT NULL,
     last_working_day DATE DEFAULT NULL,
     exit_type VARCHAR(32) DEFAULT 'Resignation',
     reason TEXT DEFAULT NULL,
     notice_days INT NOT NULL DEFAULT 0,
     notice_served SMALLINT NOT NULL DEFAULT 1,
     clearance TEXT DEFAULT NULL,
     fnf_amount DECIMAL(12,2) NOT NULL DEFAULT 0,
     fnf_status VARCHAR(24) NOT NULL DEFAULT 'pending',
     fnf_paid_on DATE DEFAULT NULL,
     remarks TEXT DEFAULT NULL,
     created_by VARCHAR(255) DEFAULT '',
     created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
     UNIQUE KEY uq_hr_exit (employee_id)
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,

  `CREATE TABLE IF NOT EXISTS hr_documents (
     id VARCHAR(24) PRIMARY KEY,
     employee_id VARCHAR(16) NOT NULL,
     doc_type VARCHAR(64) NOT NULL DEFAULT 'Other',
     doc_no VARCHAR(128) DEFAULT '',
     url TEXT DEFAULT NULL,
     issued_on DATE DEFAULT NULL,
     expires_on DATE DEFAULT NULL,
     remarks VARCHAR(255) DEFAULT '',
     uploaded_by VARCHAR(255) DEFAULT '',
     created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE INDEX idx_hrdoc_emp ON hr_documents (employee_id)`,

  /* reporting_to was sized for an employee code (MUM014) but is also allowed to
     hold a manager's plain name — which VARCHAR(16) silently cut in half, so
     "MAHENDRA CHANDULAL SHAH" was stored as "MAHENDRA CHANDUL" and matched
     nobody. Widened to hold a name. Both dialects are attempted; the one that
     does not apply is logged and stepped over. */
  `ALTER TABLE hr_employees MODIFY reporting_to VARCHAR(255) DEFAULT ''`,
  `ALTER TABLE hr_employees ALTER COLUMN reporting_to TYPE VARCHAR(255)`,

  /* The number the eSSL biometric machine knows a person by (its UserId /
     EmployeeCode). Blank means the sync falls back to the ERP code, then to
     an exact name. */
  `ALTER TABLE hr_employees ADD COLUMN IF NOT EXISTS bio_code VARCHAR(32) DEFAULT ''`,

  /* The Leave Tracker predates the HRMS and its rows must keep working, so the
     leave request table is extended rather than replaced: `type` stays whatever
     the old page wrote, `leave_type` carries the HRMS's PL/CL/SL/EL/LWP. */
  /* Policy documents — the code of conduct, the leave rules, POSH. Stored as
     rows rather than files so they open on a phone, are searchable, and an
     Admin can correct a line without a round-trip through a PDF. */
  `CREATE TABLE IF NOT EXISTS hr_policies (
     id VARCHAR(32) PRIMARY KEY,
     title VARCHAR(255) NOT NULL,
     body TEXT,
     sort_order INT NOT NULL DEFAULT 0,
     updated_by VARCHAR(255) DEFAULT '',
     updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,

  `ALTER TABLE leaves ADD COLUMN IF NOT EXISTS employee_id VARCHAR(16) DEFAULT NULL`,
  `ALTER TABLE leaves ADD COLUMN IF NOT EXISTS leave_type VARCHAR(8) DEFAULT 'CL'`,
  `ALTER TABLE leaves ADD COLUMN IF NOT EXISTS half_day VARCHAR(16) DEFAULT 'full'`,
  `ALTER TABLE leaves ADD COLUMN IF NOT EXISTS total_days DECIMAL(6,2) DEFAULT 0`,
  `ALTER TABLE leaves ADD COLUMN IF NOT EXISTS approver_email VARCHAR(255) DEFAULT ''`,
  `ALTER TABLE leaves ADD COLUMN IF NOT EXISTS approver_name VARCHAR(255) DEFAULT ''`,
  `ALTER TABLE leaves ADD COLUMN IF NOT EXISTS approver_comments TEXT DEFAULT NULL`,
  `ALTER TABLE leaves ADD COLUMN IF NOT EXISTS balance_after DECIMAL(6,2) DEFAULT NULL`,
  `ALTER TABLE leaves ADD COLUMN IF NOT EXISTS decided_by VARCHAR(255) DEFAULT ''`,
  // Who covers the work while they are away — picked on the Apply form, shown
  // wherever "on leave today" is shown, so nobody has to ask around.
  `ALTER TABLE leaves ADD COLUMN IF NOT EXISTS backup_name VARCHAR(255) DEFAULT ''`,
  /* Two-signature approvals (Accounts, over 3 days: Jayesh AND Paresh). The row
     goes to approver_* first; next_approver_* is who it moves on to when the
     first approval lands, and level1_by records who gave that first one.
     approver_mailto is the exact mailbox the request mail was sent to — the
     email Approve/Reject buttons act only when their token names it, so a
     level-1 link cannot finalise what still needs the level-2 signature. */
  `ALTER TABLE leaves ADD COLUMN IF NOT EXISTS next_approver_name VARCHAR(255) DEFAULT ''`,
  `ALTER TABLE leaves ADD COLUMN IF NOT EXISTS next_approver_email VARCHAR(255) DEFAULT ''`,
  `ALTER TABLE leaves ADD COLUMN IF NOT EXISTS level1_by VARCHAR(255) DEFAULT ''`,
  `ALTER TABLE leaves ADD COLUMN IF NOT EXISTS approver_mailto VARCHAR(255) DEFAULT ''`,
  /* The stand-in for this request's approver (Users → Substitute Approver).
     They can see and decide the request alongside the approver; when the
     approver was already on leave at application time, the two are swapped and
     the request is addressed to the substitute outright. */
  `ALTER TABLE leaves ADD COLUMN IF NOT EXISTS substitute_name VARCHAR(255) DEFAULT ''`,
  `ALTER TABLE leaves ADD COLUMN IF NOT EXISTS substitute_email VARCHAR(255) DEFAULT ''`,
  `CREATE INDEX idx_leaves_emp ON leaves (employee_id)`,

  /* The holiday calendar gains the three things the sheet's HolidayList had
     and this table did not: which site it applies to, who it covers, and a note. */
  `ALTER TABLE holidays ADD COLUMN IF NOT EXISTS branch VARCHAR(64) DEFAULT 'All'`,
  `ALTER TABLE holidays ADD COLUMN IF NOT EXISTS applies_to VARCHAR(128) DEFAULT 'All'`,
  `ALTER TABLE holidays ADD COLUMN IF NOT EXISTS notes VARCHAR(255) DEFAULT ''`,

  /* The sheet's Assets and Assets Repair tabs — laptops, phones, furniture,
     and who is holding what. The id is the unique code the office already
     quotes out loud (LAL-ELE-LAP-002), so an import can run twice without
     inventing a second identity for a laptop.

     assigned_to carries the employee code where one matches; assigned_name is
     the display name alongside it, because the sheet only ever recorded a
     name and an imported row may match no employee record at all — the same
     name-or-code tolerance hr_employees.reporting_to already lives with.
     `condition` is a reserved word in MySQL, hence asset_condition. */
  `CREATE TABLE IF NOT EXISTS hr_assets (
     id VARCHAR(32) PRIMARY KEY,
     category VARCHAR(64) NOT NULL DEFAULT '',
     asset_type VARCHAR(64) NOT NULL DEFAULT '',
     name VARCHAR(255) NOT NULL DEFAULT '',
     serial_no VARCHAR(128) DEFAULT '',
     purchase_date DATE DEFAULT NULL,
     purchase_cost DECIMAL(12,2) NOT NULL DEFAULT 0,
     vendor VARCHAR(255) DEFAULT '',
     warranty_till DATE DEFAULT NULL,
     asset_condition VARCHAR(32) DEFAULT 'Good',
     status VARCHAR(32) NOT NULL DEFAULT 'Available',
     assigned_to VARCHAR(16) DEFAULT '',
     assigned_name VARCHAR(255) DEFAULT '',
     assigned_on DATE DEFAULT NULL,
     notes TEXT DEFAULT NULL,
     created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE INDEX idx_hrasset_emp ON hr_assets (assigned_to)`,
  `CREATE INDEX idx_hrasset_status ON hr_assets (status)`,

  `CREATE TABLE IF NOT EXISTS hr_asset_repairs (
     id VARCHAR(24) PRIMARY KEY,
     asset_id VARCHAR(32) NOT NULL,
     issue VARCHAR(255) NOT NULL DEFAULT '',
     reported_by VARCHAR(255) DEFAULT '',
     reported_on DATE DEFAULT NULL,
     vendor VARCHAR(255) DEFAULT '',
     cost DECIMAL(12,2) NOT NULL DEFAULT 0,
     status VARCHAR(24) NOT NULL DEFAULT 'open',
     resolved_on DATE DEFAULT NULL,
     remarks VARCHAR(255) DEFAULT '',
     created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE INDEX idx_hrrep_asset ON hr_asset_repairs (asset_id)`,
];

/* ── Small shared helpers ───────────────────────────────────────────── */

const MONTHS = ['January','February','March','April','May','June',
                'July','August','September','October','November','December'];

// Earning and deduction heads, in the order the sheet's Salary tab printed
// them. Everything downstream — the structure form, the payroll engine, the
// payslip, the salary register — is driven off these two lists, so adding a
// head later is one line here plus one column in the two tables.
const EARNINGS = [
  { key: 'basic',            label: 'Basic' },
  { key: 'hra',              label: 'HRA' },
  { key: 'education_allow',  label: 'Education Allowance' },
  { key: 'conveyance_allow', label: 'Conveyance Allowance' },
  { key: 'telephone_allow',  label: 'Telephone Allowance' },
  { key: 'medical_allow',    label: 'Medical Allowance' },
  { key: 'special_allow',    label: 'Special Allowance' },
  { key: 'bonus',            label: 'Bonus' },
  { key: 'arrears',          label: 'Arrears' },
];
const DEDUCTIONS = [
  { key: 'pt',   label: 'Professional Tax' },
  { key: 'loan',  label: 'Loan Deduction' },
  { key: 'pf',    label: 'PF' },
  { key: 'esic',  label: 'ESIC' },
  { key: 'tds',   label: 'TDS' },
];

/* The statuses a day can carry. Only Absent and Half Day cost pay here —
   unpaid leave costs pay through the leave record instead, so that a leave
   approved after the muster was marked still lands correctly (see the LOP
   set in computeMonth). Colours are shared with the muster roll grid. */
const ATT_STATUS = {
  'Present':  { label: 'Present',  short: 'P',  bg: '#dcfce7', fg: '#166534' },
  'Remote':   { label: 'Remote',   short: 'R',  bg: '#e0f2fe', fg: '#075985' },
  'Half Day': { label: 'Half Day', short: 'H',  bg: '#fef3c7', fg: '#92400e' },
  'Leave':    { label: 'On Leave', short: 'L',  bg: '#ede9fe', fg: '#5b21b6' },
  'Holiday':  { label: 'Holiday',  short: 'HO', bg: '#f1f5f9', fg: '#64748b' },
  'Week Off': { label: 'Week Off', short: 'WO', bg: '#f8fafc', fg: '#94a3b8' },
  'Absent':   { label: 'Absent',   short: 'A',  bg: '#fee2e2', fg: '#991b1b' },
};

const num = (v) => {
  if (v === null || v === undefined || v === '') return 0;
  const n = Number(String(v).replace(/,/g, '').trim());
  return Number.isFinite(n) ? n : 0;
};
const money = (v) => Math.round(num(v) * 100) / 100;
const pad = (n, w) => String(n).padStart(w, '0');
const daysInMonth = (year, month) => new Date(Date.UTC(year, month, 0)).getUTCDate();

// Dates land here from three places that each spell them differently: a
// <input type="date"> (ISO), MySQL (a Date object), and the old sheet
// (dd/mm/yyyy or m/d/yyyy). Everything is normalised to ISO yyyy-mm-dd on the
// way in so a comparison is always a string comparison.
/* A check-in/out exactly as the office clock read it, 'YYYY-MM-DD HH:MM:SS'.
   The columns hold India wall-clock time with no zone (that is what the
   biometric machine sends); the driver turns them into a Date in the
   server's own zone, which is UTC on the host, so sent as-is they reached
   the browser as UTC and showed 5:30 late — 09:37 in read as 03:07 pm.
   Rebuilt from the same local fields the driver used, the value is the
   wall clock again whatever zone the server runs in. */
function wallClock(v) {
  if (!v) return null;
  if (v instanceof Date) {
    if (isNaN(v.getTime())) return null;
    return `${isoDate(v)} ${pad(v.getHours(), 2)}:${pad(v.getMinutes(), 2)}:${pad(v.getSeconds(), 2)}`;
  }
  return String(v).replace('T', ' ').slice(0, 19);
}

// India time now, as the same wall-clock string — for punches made in the app.
function istNow() {
  const d = new Date(Date.now() + 330 * 60000);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1, 2)}-${pad(d.getUTCDate(), 2)} `
    + `${pad(d.getUTCHours(), 2)}:${pad(d.getUTCMinutes(), 2)}:${pad(d.getUTCSeconds(), 2)}`;
}
const wallMs = (s) => Date.parse(String(s).replace(' ', 'T') + 'Z');

function isoDate(v) {
  if (!v) return null;
  if (v instanceof Date) {
    if (isNaN(v.getTime())) return null;
    return `${v.getFullYear()}-${pad(v.getMonth() + 1, 2)}-${pad(v.getDate(), 2)}`;
  }
  const s = String(v).trim();
  if (!s) return null;
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})/);
  if (m) return `${m[3]}-${pad(m[2], 2)}-${pad(m[1], 2)}`;   // dd/mm/yyyy
  const d = new Date(s);
  return isNaN(d.getTime()) ? null : isoDate(d);
}

/* ── CSV import helpers ──────────────────────────────────────────────
   The attendance and leave uploads read whatever the office's Excel saved,
   so headers are compared as bare lowercase letters/digits ("Employee Code",
   "employee_code" and "EmployeeCode" are one column), and dates are read in
   the Indian order. Unlike isoDate, csvDate never falls back to new Date():
   that would quietly read 03/04 as 4 March, and a CSV that names the wrong
   day is worse than one that is refused. */
const csvKey = (h) => String(h == null ? '' : h).replace(/^﻿/, '').toLowerCase().replace(/[^a-z0-9]/g, '');
const CSV_MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
function csvDate(v) {
  const s = String(v == null ? '' : v).trim();
  if (!s) return null;
  const yy = (y) => (y.length === 2 ? 2000 + Number(y) : Number(y));
  const ok = (y, mo, d) => (mo >= 1 && mo <= 12 && d >= 1 && d <= daysInMonth(y, mo) ? `${y}-${pad(mo, 2)}-${pad(d, 2)}` : null);
  let m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ T].*)?$/);
  if (m) return ok(+m[1], +m[2], +m[3]);
  m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})$/);                 // dd-mm-yyyy
  if (m) return ok(yy(m[3]), +m[2], +m[1]);
  m = s.match(/^(\d{1,2})[-\s/.]([A-Za-z]{3,9})[-\s/.,]*(\d{2}|\d{4})$/);    // 05-Oct-2026
  if (m) { const mo = CSV_MONTHS[m[2].slice(0, 3).toLowerCase()]; return mo ? ok(yy(m[3]), mo, +m[1]) : null; }
  return null;
}
// "9:30", "09.30", "6:05 PM" → "HH:MM"; '' when blank, null when unreadable.
function csvTime(v) {
  const s = String(v == null ? '' : v).trim();
  if (!s) return '';
  const m = s.match(/^(\d{1,2})[:.](\d{2})(?::\d{2})?\s*([ap])?\.?m?\.?$/i);
  if (!m) return null;
  let h = +m[1];
  const mi = +m[2];
  if (m[3]) {
    const pm = /p/i.test(m[3]);
    if (h === 12) h = pm ? 12 : 0; else if (pm) h += 12;
  }
  return h > 23 || mi > 59 ? null : `${pad(h, 2)}:${pad(mi, 2)}`;
}
// The muster roll's own short codes plus the words people actually type.
const ATT_CSV_ALIASES = {
  p: 'Present', present: 'Present',
  a: 'Absent', ab: 'Absent', absent: 'Absent',
  h: 'Half Day', hd: 'Half Day', half: 'Half Day', halfday: 'Half Day',
  r: 'Remote', wfh: 'Remote', remote: 'Remote',
  l: 'Leave', leave: 'Leave', onleave: 'Leave',
  ho: 'Holiday', holiday: 'Holiday',
  wo: 'Week Off', weekoff: 'Week Off', off: 'Week Off',
};

// The sheet is not consistent: EmployeeDetails writes dd/mm/yyyy while Leave
// and Attendance write m/d/yyyy. The importer says which it is reading.
function sheetDate(v, order = 'dmy') {
  if (!v) return null;
  const s = String(v).trim();
  if (!s || s === '#N/A') return null;
  const m = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})/);
  if (m) {
    const a = +m[1], b = +m[2];
    const [dd, mm] = order === 'mdy' ? [b, a] : [a, b];
    if (mm < 1 || mm > 12 || dd < 1 || dd > 31) return null;
    return `${m[3]}-${pad(mm, 2)}-${pad(dd, 2)}`;
  }
  return isoDate(s);
}

function sheetDateTime(v, order = 'mdy') {
  if (!v) return null;
  const s = String(v).trim();
  const day = sheetDate(s, order);
  if (!day) return null;
  const t = s.match(/(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  return t ? `${day} ${pad(t[1], 2)}:${t[2]}:${t[3] || '00'}` : `${day} 00:00:00`;
}

function addDays(iso, n) {
  const d = new Date(iso + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// Inclusive list of dates between two ISO days, capped so a typo in an end
// date can never spin a request for years.
function dateRange(fromIso, toIso, cap = 400) {
  const out = [];
  if (!fromIso || !toIso || toIso < fromIso) return out;
  let cur = fromIso;
  while (cur <= toIso && out.length < cap) { out.push(cur); cur = addDays(cur, 1); }
  return out;
}

const esc = (s) => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const inr = (n) => num(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/* Used where a query must be scoped to one person and there is nobody to
   scope it to — an account with no employee record behind it. Binding this
   instead of an empty string keeps the query shape identical and returns
   nothing, rather than quietly widening to every row. */
const NO_MATCH = '-no-such-employee';
/* Management — the old sheet's Directors tab (DIR001…, emp_type Director) —
   is kept off every employee list: Employee Master, the HR dropdowns, the
   muster roll, balances, reports ("emp name mai kahi bhi management ka name
   nhi aana chahiye"). The rows stay for the Company Tree, which hangs the
   teams under them, and for payroll. */
const NOT_MANAGEMENT = `COALESCE(emp_type, '') <> 'Director'`;

/* Rupees in words, the way a payslip prints them. Indian grouping, so
   1,25,000 reads "One Lakh Twenty Five Thousand". */
function rupeesInWords(amount) {
  const ONES = ['','One','Two','Three','Four','Five','Six','Seven','Eight','Nine','Ten','Eleven','Twelve',
    'Thirteen','Fourteen','Fifteen','Sixteen','Seventeen','Eighteen','Nineteen'];
  const TENS = ['','','Twenty','Thirty','Forty','Fifty','Sixty','Seventy','Eighty','Ninety'];
  const two = (n) => n < 20 ? ONES[n] : (TENS[Math.floor(n / 10)] + (n % 10 ? ' ' + ONES[n % 10] : ''));
  const three = (n) => (n >= 100 ? ONES[Math.floor(n / 100)] + ' Hundred' + (n % 100 ? ' ' + two(n % 100) : '') : two(n));
  let rupees = Math.floor(Math.abs(num(amount)));
  const paise = Math.round((Math.abs(num(amount)) - rupees) * 100);
  if (rupees === 0 && paise === 0) return 'Zero Only';
  const parts = [];
  const crore = Math.floor(rupees / 10000000); rupees %= 10000000;
  const lakh  = Math.floor(rupees / 100000);   rupees %= 100000;
  const thou  = Math.floor(rupees / 1000);     rupees %= 1000;
  if (crore) parts.push(three(crore) + ' Crore');
  if (lakh)  parts.push(three(lakh)  + ' Lakh');
  if (thou)  parts.push(three(thou)  + ' Thousand');
  if (rupees) parts.push(three(rupees));
  let out = parts.join(' ').trim() || 'Zero';
  if (paise) out += ' and ' + two(paise) + ' Paise';
  return out + ' Only';
}

/* ── Statutory suggestions ──────────────────────────────────────────────
   Offered by the salary-structure form as a starting point, never applied
   behind anyone's back: the stored figure is always what HR typed. The
   company's own numbers already deviate (a flat 1800 PF regardless of Basic),
   which is exactly why these stay suggestions. ────────────────────────── */
function suggestStatutory({ basic = 0, gross = 0, branch = '' } = {}) {
  const pf = Math.round(Math.min(num(basic), 15000) * 0.12);        // 12% of Basic, wage ceiling 15,000
  const esic = num(gross) <= 21000 ? Math.ceil(num(gross) * 0.0075) : 0;  // 0.75% employee share
  // Professional Tax — Maharashtra slab (Mumbai). Other states differ, so a
  // non-Maharashtra branch gets 0 rather than a wrong number.
  let pt = 0;
  if (/mumbai|maharashtra/i.test(branch)) {
    const g = num(gross);
    if (g > 10000) pt = 200;            // 300 in February, applied at payroll time
    else if (g > 7500) pt = 175;
  }
  return { pf, esic, pt };
}

/* ── Resolving a reporting-line name to a person ────────────────────────
   The sheet's Reporting-to column — and any HR import that re-runs it —
   names a manager the way the office speaks: "Brinda Ma'am", "Paresh Sir".
   That is very often not the name on the row that carries their email, and
   several of those spoken names also survive as their own login rows, which
   is how the org chart grew two boxes for one person.

   So: an exact match on a row spelt without the honorific wins; failing
   that the honorific is dropped and the first name tried as a prefix, taken
   only when it lands on exactly one plainly-named row — "Brinda Ma'am"
   finds the Brinda Kapur login even while an old login spelt "Brinda
   Ma'am" survives beside it. Only when no plain row claims the name does an
   honorific-spelt row match, exactly as it always did. Anything ambiguous
   resolves to nothing: two Jayeshes means no answer, not the wrong one. */
const HONORIFIC = /\s+(?:sir|sirji|ma['’]?am|madam)\.?$/i;
function pickByName(name, rows) {
  const clean = String(name || '').replace(/\s+/g, ' ').trim();
  if (!clean) return null;
  const lower = clean.toLowerCase();
  const cand = (rows || [])
    .map((r) => ({
      r,
      n: String(r.name || '').replace(/\s+/g, ' ').trim().toLowerCase(),
      plain: !HONORIFIC.test(String(r.name || '').trim()),
    }))
    .filter((c) => c.n);
  const exact = cand.find((c) => c.plain && c.n === lower);
  if (exact) return exact.r;
  const stripped = lower.replace(HONORIFIC, '');
  const strippedExact = cand.filter((c) => c.plain && c.n === stripped);
  if (strippedExact.length === 1) return strippedExact[0].r;
  const first = stripped.split(' ')[0];
  if (first.length >= 3) {
    const pre = cand.filter((c) => c.plain && c.n.startsWith(first));
    if (pre.length === 1) return pre[0].r;
  }
  return cand.find((c) => c.n === lower)?.r || null;
}

/* =====================================================================
   mountHrms(app, ctx)
   ---------------------------------------------------------------------
   ctx carries the host's own database pool and guards, so this module never
   opens a second connection or invents a second idea of who is an Admin:
     { pool, q, requireAuth, requireAdmin, requireSuperAdmin, isAdminUser }
   ===================================================================== */
function mountHrms(app, ctx) {
  const { pool, q, requireAuth, requireAdmin, requireSuperAdmin, isAdminUser } = ctx;
  // Everything the Employee Master page calls. An Admin passes as before; a
  // non-admin passes when Users → Access granted them the page — the grant
  // would be decorative if the sidebar showed the page and every request 403'd.
  const empMaster = ctx.requireEmployeeMaster || requireAdmin;
  // Falls back to the old COUNT(*) scheme only when this module is mounted
  // without server.js (tests), where nothing is ever deleted anyway.
  const withSeqId = ctx.withSeqId || (async (table, prefix, width, run) => {
    const c = await q(`SELECT COUNT(*) AS cnt FROM ${table}`);
    const id = prefix + String(Number(c[0]?.cnt || 0) + 1).padStart(width, '0');
    await run(id);
    return id;
  });
  // Department spelling is owned by server.js (one master list, one casing rule)
  // — the fallbacks keep this module working standalone in tests, where ctx
  // carries only the database handles.
  const canonicalDept = ctx.canonicalDept || (async (d) => String(d == null ? '' : d).trim());
  const listDepartments = ctx.listDepartments || (async () => []);

  /* ── Settings ─────────────────────────────────────────────────────────
     Kept in the app_config table the rest of the app already uses, under an
     hr_ prefix, so there is one settings store and one backup covering it.
     Defaults are the company's own: the sheet's Settings tab recorded a
     09:00–18:00 day and Lallubhai Amichand's registered address. ─────── */
  const HR_DEFAULTS = {
    hr_shift_start: '09:30',             // office day 09:30–18:00 (HR, 23 Oct 2026)
    hr_shift_end: '18:00',
    hr_grace_minutes: '15',
    hr_week_off: '0',                    // comma-separated JS weekdays; 0 = Sunday
    hr_leave_exclude_holidays: 'false',  // the sheet counted plain calendar days
    hr_company_name: 'Lallubhai Amichand Limited',
    hr_company_address: '225/27, Dun Apartments, Javji Dadaji Marg, Talmakiwadi, Tardeo, Mumbai, Maharashtra 400007',
    hr_company_phone: '9653405815',
    hr_pt_february_extra: '100',         // Maharashtra PT is 300 in February, 200 otherwise
    hr_sheet_id: '1jb_mMdzxrH8LRP3bFTCR6MRYnR1fPX3b6uJbOT0_cns',
  };

  async function getSettings() {
    const keys = Object.keys(HR_DEFAULTS);
    const rows = await q(
      `SELECT "key", "value" FROM app_config WHERE "key" IN (${keys.map((_, i) => '$' + (i + 1)).join(',')})`,
      keys,
    ).catch(() => []);
    const out = { ...HR_DEFAULTS };
    for (const r of rows) out[r.key] = r.value;
    return out;
  }

  async function setSetting(key, value) {
    await pool.query(
      `INSERT INTO app_config ("key", "value") VALUES ($1, $2) ON CONFLICT ("key") DO UPDATE SET "value" = $3`,
      [key, String(value), String(value)],
    );
  }

  /* ── Reference data seeding ───────────────────────────────────────────
     Runs once per process, lazily, so a cold start never blocks on it and a
     fresh database still comes up with the five leave types the company
     actually uses. Quotas are the ones carried on every row of the sheet's
     EmployeeDetails tab (PL 23 / CL 5 / SL 7). ─────────────────────────── */
  const DEFAULT_LEAVE_TYPES = [
    { code: 'PL',  name: 'Privilege Leave', annual_quota: 23, paid: 1, carry_forward: 0, max_carry: 0, sort_order: 1 },
    { code: 'CL',  name: 'Casual Leave',    annual_quota: 5,  paid: 1, carry_forward: 0, max_carry: 0,  sort_order: 2 },
    { code: 'SL',  name: 'Sick Leave',      annual_quota: 7,  paid: 1, carry_forward: 0, max_carry: 0,  sort_order: 3 },
    { code: 'EL',  name: 'Emergency Leave', annual_quota: 0,  paid: 1, carry_forward: 0, max_carry: 0,  sort_order: 4 },
    { code: 'LWP', name: 'Leave Without Pay', annual_quota: 0, paid: 0, carry_forward: 0, max_carry: 0, sort_order: 5 },
  ];

  let _seeded = null;
  function seedReferenceData() {
    if (_seeded) return _seeded;
    _seeded = (async () => {
      for (const t of DEFAULT_LEAVE_TYPES) {
        await pool.query(
          `INSERT INTO hr_leave_types (code, name, annual_quota, paid, carry_forward, max_carry, sort_order)
           VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (code) DO NOTHING`,
          [t.code, t.name, t.annual_quota, t.paid, t.carry_forward, t.max_carry, t.sort_order],
        ).catch(() => {});
      }
      // DO NOTHING on purpose: this text is the starting version, and an
      // Admin's edits from the HR Policies page must survive every deploy.
      // A policy nobody has edited (updated_by still blank) is the seed's to
      // keep current, so a refreshed seed — a new section, a corrected
      // committee — lands on the next boot without touching edited ones.
      const { POLICIES } = require('./hr-policies-seed.js');
      for (const pol of POLICIES) {
        await pool.query(
          `INSERT INTO hr_policies (id, title, body, sort_order) VALUES ($1,$2,$3,$4)
           ON CONFLICT (id) DO NOTHING`,
          [pol.id, pol.title, pol.body, pol.sort_order],
        ).catch((e) => console.error('[hrms] policy seed insert failed for', pol.id + ':', e.message));
        await pool.query(
          `UPDATE hr_policies SET title = $1, body = $2, sort_order = $3
            WHERE id = $4 AND (updated_by IS NULL OR updated_by = '') AND (title <> $5 OR body <> $6 OR sort_order <> $7)`,
          [pol.title, pol.body, pol.sort_order, pol.id, pol.title, pol.body, pol.sort_order],
        ).then((r) => { if (r?.rowCount) console.log('[hrms] policy refreshed from seed:', pol.id); })
          .catch((e) => console.error('[hrms] policy seed refresh failed for', pol.id + ':', e.message));
      }
    })().catch((e) => { console.error('[hrms] seed failed:', e.message); });
    return _seeded;
  }

  /* Every HR route runs this first: the host's own schema bootstrap (cached
     after its first call, exactly as the rest of server.js relies on) and then
     this module's reference data. Both are no-ops from the second request on. */
  let _leaveSeedChecked = false;
  let _orgUpdateChecked = false, _assetImportChecked = false;
  async function hrReady(req, res, next) {
    try {
      if (ctx.ensureSchema) await ctx.ensureSchema();
      await seedReferenceData();
      if (!_leaveSeedChecked) { _leaveSeedChecked = true; await applyLeaveBalanceSeedOnce();
        await applyLeaveFinancialYearOnce().catch((e) => console.error('[hrms] leave year change failed:', e.message));
      }
      if (!_orgUpdateChecked) {
        _orgUpdateChecked = true;
        await applyOrgUpdateOnce().catch((e) => console.error('[hrms] org update failed:', e.message));
        await applyJayeshTreeOnce().catch((e) => console.error('[hrms] tree under Jayesh failed:', e.message));
        await applyShift0930Once().catch((e) => console.error('[hrms] shift 09:30 update failed:', e.message));
        // 3 Dec 2026: every Leave Approver cleared once and the department
        // tiers emptied — approvers are now picked by hand under Users only.
        await clearLeaveApproversOnce().catch((e) => console.error('[hrms] leave approver clear failed:', e.message));
      }
      if (!_assetImportChecked) { _assetImportChecked = true; await importSheetAssetsOnce(); }
    } catch (e) {
      console.error('[hrms] bootstrap failed:', e.message);
    }
    next();
  }

  /* ── Id generation ────────────────────────────────────────────────────
     Ids are read by people (MUM014 is said out loud in the office), so they
     are the sequence-with-prefix the sheet used rather than a random string.
     MAX(suffix)+1 rather than COUNT+1: a deleted row must never hand its
     number to somebody new. ──────────────────────────────────────────── */
  async function nextCode(table, column, prefix, width) {
    const rows = await q(
      `SELECT ${column} AS code FROM ${table} WHERE ${column} LIKE $1 ORDER BY ${column} DESC LIMIT 200`,
      [prefix + '%'],
    ).catch(() => []);
    let max = 0;
    for (const r of rows) {
      const n = parseInt(String(r.code).slice(prefix.length).replace(/\D/g, ''), 10);
      if (Number.isFinite(n) && n > max) max = n;
    }
    return prefix + pad(max + 1, width);
  }

  const BRANCH_PREFIX = { mumbai: 'MUM', ahmedabad: 'AHM', ahemdabad: 'AHM', rajkot: 'RAJ' };
  function branchPrefix(branch) {
    const key = String(branch || '').trim().toLowerCase();
    if (BRANCH_PREFIX[key]) return BRANCH_PREFIX[key];
    const letters = key.replace(/[^a-z]/g, '').toUpperCase();
    return (letters.slice(0, 3) || 'EMP');
  }

  // A short unique key for rows nobody quotes by number (attendance, documents).
  let _seq = 0;
  function rowId(prefix) {
    _seq = (_seq + 1) % 1000;
    return prefix + Date.now().toString(36).toUpperCase() + pad(_seq, 3);
  }

  /* Who a CSV row means: the employee code when it is one, otherwise the
     name — but only an exact, unique name. pickByName's first-name fallback
     is right for an approver lookup and wrong here, where a stranger's row
     would land on whichever single "Rahul" the master happens to hold. */
  function csvEmployee(code, name, emps) {
    code = String(code || '').trim();
    name = String(name || '').replace(/\s+/g, ' ').trim();
    if (code) {
      const hit = emps.find((e) => String(e.id).toLowerCase() === code.toLowerCase());
      if (hit) return { emp: hit };
      if (!name) return { error: `No employee with code ${code}` };
    }
    const key = name.toLowerCase();
    const hits = emps.filter((e) => String(e.name || '').replace(/\s+/g, ' ').trim().toLowerCase() === key);
    if (hits.length === 1) return { emp: hits[0] };
    return { error: hits.length ? `Two employees are named ${name} — use the employee code` : `No employee matches ${code || name}` };
  }

  // 'YYYY-MM' of every finalised payroll month.
  async function finalisedMonths() {
    const rows = await q(`SELECT year, month FROM hr_payroll_runs WHERE status = 'finalised'`).catch(() => []);
    return new Set(rows.map((r) => `${r.year}-${pad(r.month, 2)}`));
  }

  /* ── Employee helpers ─────────────────────────────────────────────── */

  const EMP_FIELDS = [
    'user_id', 'name', 'email', 'phone', 'designation', 'department', 'branch',
    'doj', 'dol', 'status', 'emp_type', 'address', 'blood_group', 'gender', 'dob',
    'marital_status', 'experience', 'qualification', 'reporting_to',
    'emergency_name', 'emergency_phone', 'uan', 'aadhar_no', 'aadhar_url',
    'pan_no', 'pan_url', 'bank_name', 'account_no', 'ifsc', 'avatar_url', 'notes',
    'probation_months', 'confirmed_on', 'bio_code',
  ];
  const EMP_DATE_FIELDS = new Set(['doj', 'dol', 'dob', 'confirmed_on']);

  function shapeEmployee(r) {
    if (!r) return null;
    return {
      ...r,
      doj: isoDate(r.doj), dol: isoDate(r.dol), dob: isoDate(r.dob),
      confirmed_on: isoDate(r.confirmed_on),
    };
  }

  // The salary structure in force on a given day — the most recent row whose
  // effective_from has already arrived. Returns null when an employee has
  // never had one, which payroll reports rather than guessing at.
  async function structureOn(employeeId, onIso) {
    const rows = await q(
      `SELECT * FROM hr_salary_structure
        WHERE employee_id = $1 AND effective_from <= $2
        ORDER BY effective_from DESC, created_at DESC LIMIT 1`,
      [employeeId, onIso],
    );
    return rows[0] || null;
  }

  function grossOf(s) {
    if (!s) return 0;
    return money(EARNINGS.reduce((t, e) => t + num(s[e.key]), 0));
  }
  function deductionsOf(s) {
    if (!s) return 0;
    return money(DEDUCTIONS.reduce((t, d) => t + num(s[d.key]), 0));
  }

  /* ── Leave balance helpers ────────────────────────────────────────── */

  async function leaveTypes() {
    const rows = await q(`SELECT * FROM hr_leave_types ORDER BY sort_order ASC, code ASC`);
    return rows.length ? rows : DEFAULT_LEAVE_TYPES;
  }

  // Reads a balance row, creating it from the leave type's annual quota the
  // first time an employee touches that type in a year. Without this an
  // employee added mid-year would show every balance as zero.
  async function ensureBalance(employeeId, year, code) {
    const rows = await q(
      `SELECT * FROM hr_leave_balances WHERE employee_id = $1 AND year = $2 AND type_code = $3`,
      [employeeId, year, code],
    );
    if (rows[0]) return rows[0];
    const types = await leaveTypes();
    const t = types.find((x) => x.code === code);
    const accrued = num(t?.annual_quota);
    await pool.query(
      `INSERT INTO hr_leave_balances (employee_id, year, type_code, opening, accrued, used)
       VALUES ($1,$2,$3,0,$4,0) ON CONFLICT (employee_id, year, type_code) DO NOTHING`,
      [employeeId, year, code, accrued],
    ).catch(() => {});
    return { employee_id: employeeId, year, type_code: code, opening: 0, accrued, used: 0 };
  }

  /* The leave year is the financial year, April to March, and nothing is
     carried forward (management, 30 Dec 2026). It is stored and passed around
     as the year it starts in: 2026 is April 2026 to March 2027. */
  const leaveYearOf = (iso) => {
    const m = /^(\d{4})-(\d{2})/.exec(String(iso || ''));
    return m ? Number(m[1]) - (Number(m[2]) < 4 ? 1 : 0) : leaveYearNow();
  };
  const leaveYearNow = () => leaveYearOf(istNow().slice(0, 10));
  const leaveYearLabel = (y) => `${y}-${String((y + 1) % 100).padStart(2, '0')}`;
  const leaveYearFrom = (y) => `${y}-04-01`;
  const leaveYearTo = (y) => `${y + 1}-03-31`;

  /* One-off for that change: January-to-March leave approved while the year
     was still counted from January was booked against the wrong year. Moves
     those days back. The flag goes in first — running twice would move twice. */
  const LEAVE_FY_FLAG = 'hr_leave_fy_20261230';
  async function applyLeaveFinancialYearOnce() {
    const done = await q(`SELECT "value" FROM app_config WHERE "key" = $1`, [LEAVE_FY_FLAG]);
    if (done.length) return;
    await setSetting(LEAVE_FY_FLAG, 'started');
    const rows = await q(`SELECT id, employee_id, leave_type, from_date, total_days FROM leaves
      WHERE LOWER(status) = 'approved' AND employee_id IS NOT NULL AND from_date >= $1`, ['2027-01-01']);
    const moved = [];
    for (const r of rows) {
      const from = isoDate(r.from_date), booked = Number(from.slice(0, 4)), year = leaveYearOf(from);
      const code = r.leave_type || 'CL', days = num(r.total_days);
      if (booked === year || code === 'LWP' || !days) continue;
      await bumpUsed(r.employee_id, booked, code, -days);
      await bumpUsed(r.employee_id, year, code, days);
      // The row that approval opened early for a year not yet begun goes too,
      // so April starts on whatever the yearly quota is by then.
      if (booked > leaveYearNow()) {
        await pool.query(`DELETE FROM hr_leave_balances WHERE employee_id = $1 AND year = $2 AND type_code = $3 AND used = 0 AND opening = 0`,
          [r.employee_id, booked, code]);
      }
      const after = balanceOf(await ensureBalance(r.employee_id, year, code));
      await pool.query(`UPDATE leaves SET balance_after = $1 WHERE id = $2`, [after, r.id]);
      moved.push(`${r.id} ${r.employee_id} ${code} ${days}: ${booked} -> ${year}`);
    }
    await setSetting(LEAVE_FY_FLAG, JSON.stringify({ at: new Date().toISOString(), moved }));
    console.log('[hrms] leave year is now April-March; moved:', moved.join(', ') || 'none');
  }

  const balanceOf = (b) => money(num(b.opening) + num(b.accrued) - num(b.used));

  /* ── Leave balances from the office sheet ─────────────────────────────
     hr-leave-balances-seed.js carries, per employee, the year's entitlement
     and the days already taken for CL / SL / PL, copied from the leave sheet
     HR keeps. The sheet spells names in full and in capitals ("JANHAVI VIJAY
     GORAKH"); the employee master usually has fewer words ("Janhavi Gorakh"),
     so a row is matched in three passes, each of which must be unambiguous:
     the same words in any order, then the same first and last word, then
     every word of the employee's name present in the sheet's. A sheet name
     that matches nobody, or more than one person, is reported back rather
     than guessed. Runs once on its own (flag in app_config) and again from
     the Balances tab whenever HR asks — a re-run overwrites the three types
     for the matched people with the sheet's figures. */
  const _words = (n) => String(n || '').toLowerCase().replace(/[^a-z\s]/g, ' ').split(/\s+/).filter(Boolean);
  async function applyLeaveBalanceSeed() {
    const { YEAR, BALANCES } = require('./hr-leave-balances-seed.js');
    const emps = await q(`SELECT id, name, status FROM hr_employees ORDER BY CASE WHEN status = 'Active' THEN 0 ELSE 1 END, id ASC`);
    const indexed = emps.map((e) => ({ ...e, words: _words(e.name) })).filter((e) => e.words.length);
    const unique = (list) => (list.length === 1 ? list[0] : null);
    const findEmployee = (name) => {
      const w = _words(name);
      if (!w.length) return { emp: null, ambiguous: false };
      const sorted = w.slice().sort().join(' ');
      const passes = [
        (e) => e.words.slice().sort().join(' ') === sorted,
        (e) => e.words.length >= 2 && e.words[0] === w[0] && e.words[e.words.length - 1] === w[w.length - 1],
        (e) => e.words.length >= 2 && e.words.every((x) => w.includes(x)),
      ];
      for (const pass of passes) {
        const hits = indexed.filter(pass);
        if (hits.length === 1) return { emp: hits[0], ambiguous: false };
        if (hits.length > 1) return { emp: null, ambiguous: true, names: hits.map((h) => h.name) };
      }
      return { emp: null, ambiguous: false };
    };
    const applied = [], unmatched = [], ambiguous = [];
    for (const row of BALANCES) {
      const m = findEmployee(row.name);
      if (!m.emp) { (m.ambiguous ? ambiguous : unmatched).push(row.name + (m.ambiguous ? ` (${m.names.join(' / ')})` : '')); continue; }
      for (const [code, c] of Object.entries(row.cells)) {
        await pool.query(
          `INSERT INTO hr_leave_balances (employee_id, year, type_code, opening, accrued, used)
           VALUES ($1,$2,$3,0,$4,$5)
           ON CONFLICT (employee_id, year, type_code) DO UPDATE SET opening = 0, accrued = $6, used = $7`,
          [m.emp.id, YEAR, code, money(c.accrued), money(c.used), money(c.accrued), money(c.used)],
        );
      }
      applied.push(`${row.name} → ${m.emp.name} (${m.emp.id})`);
    }
    return { year: YEAR, applied, unmatched, ambiguous };
  }
  // First boot after this ships loads the sheet on its own; the flag keeps a
  // later boot from silently undoing whatever HR adjusted since.
  const LEAVE_SEED_FLAG = 'hr_leave_balance_seed_2026';
  async function applyLeaveBalanceSeedOnce() {
    const done = await q(`SELECT "value" FROM app_config WHERE "key" = $1`, [LEAVE_SEED_FLAG]).catch(() => []);
    if (done.length) return;
    const r = await applyLeaveBalanceSeed();
    await setSetting(LEAVE_SEED_FLAG, JSON.stringify({ at: new Date().toISOString(), applied: r.applied.length, unmatched: r.unmatched, ambiguous: r.ambiguous }));
    console.log('[hrms] leave balances loaded from sheet:', r.applied.length, 'matched;', r.unmatched.length, 'unmatched;', r.ambiguous.length, 'ambiguous');
    if (r.unmatched.length) console.log('[hrms]   unmatched:', r.unmatched.join(', '));
    if (r.ambiguous.length) console.log('[hrms]   ambiguous:', r.ambiguous.join(', '));
  }

  /* Company tree and Accounts leave approval, as management asked on 21 Oct
     2026. One-off, flagged like the seed above so a later boot never undoes
     what HR changes afterwards. Every name is matched on word starts and must
     hit exactly one row — otherwise it is logged and left alone, never guessed.
       · Accounts team → reports to Shival Sir, who approves their leave
         (their logins' Leave Approver too, since a picked approver outranks
         the department tier)
       · Archana → under Saloni;  Mahesh B. Shah → under Dhiren Sir
       · Geeta, Ramchandra, Ravindra, Vinayak have left → Inactive (off the
         tree, which only draws Active rows) and their logins disabled */
  const ORG_UPDATE_FLAG = 'hr_org_update_20261021';
  async function applyOrgUpdateOnce() {
    const done = await q(`SELECT "value" FROM app_config WHERE "key" = $1`, [ORG_UPDATE_FLAG]).catch(() => []);
    if (done.length) return;
    const log = [];
    const emps = await q(`SELECT id, name, department, status, user_id FROM hr_employees`);
    const logins = await q(`SELECT id, name, department FROM users`);
    const words = (n) => String(n || '').toLowerCase().replace(/[^a-z]+/g, ' ').trim().split(' ').filter(Boolean);
    const find = (rows, tokens) => {
      const hit = rows.filter((r) => { const w = words(r.name); return tokens.every((t) => w.some((x) => x.startsWith(t))); });
      return hit.length === 1 ? hit[0] : null;
    };
    // A manager as reporting_to holds: their employee code when they have a
    // row, else their login name — the org chart resolves either.
    const managerRef = (tokens, label) => {
      const e = find(emps, tokens);
      if (e) return e.id;
      const u = find(logins, tokens);
      if (u) return u.name;
      log.push(`${label}: no single employee or login found`);
      return '';
    };
    const setReporting = async (e, ref, label) => {
      await pool.query(`UPDATE hr_employees SET reporting_to = $1 WHERE id = $2`, [ref, e.id]);
      log.push(`${e.name} → ${label}`);
    };

    const shival = managerRef(['shival'], 'Shival');
    const saloni = managerRef(['saloni'], 'Saloni');
    const dhiren = managerRef(['dhiren'], 'Dhiren');
    const mahesh = find(emps, ['mahesh', 'shah']);
    const shivalEmp = find(emps, ['shival']);

    if (shival) {
      for (const e of emps) {
        if (!/account/i.test(e.department || '') || /^inactive$/i.test(e.status || '')) continue;
        if (e === mahesh || e === shivalEmp) continue;
        await setReporting(e, shival, 'Shival');
      }
    }
    const archana = find(emps, ['archana']);
    if (archana && saloni) await setReporting(archana, saloni, 'Saloni'); else log.push('Archana/Saloni: not moved');
    if (mahesh && dhiren) await setReporting(mahesh, dhiren, 'Dhiren'); else log.push('Mahesh Shah/Dhiren: not moved');

    for (const tokens of [['geeta'], ['ramchandra'], ['ravindra'], ['vinayak']]) {
      const e = find(emps, tokens);
      if (!e) { log.push(`${tokens[0]}: no single employee found`); continue; }
      await pool.query(`UPDATE hr_employees SET status = 'Inactive' WHERE id = $1`, [e.id]);
      log.push(`${e.name} → Inactive`);
      const login = (e.user_id && logins.find((u) => String(u.id) === String(e.user_id))) || find(logins, words(e.name).slice(0, 2));
      if (login) {
        await pool.query(`UPDATE users SET active = 0 WHERE id = $1`, [login.id]);
        log.push(`login ${login.name} disabled`);
      }
    }

    // Leave approval: the Accounts tier → Shival Sir for any length …
    const shivalLogin = find(logins, ['shival']);
    if (shivalLogin) {
      const row = (await q(`SELECT "value" FROM app_config WHERE "key" = 'leave_authority'`).catch(() => []))[0];
      let matrix = null;
      try { matrix = row ? JSON.parse(row.value) : null; } catch {}
      if (Array.isArray(matrix)) {
        const t = matrix.find((x) => /account/i.test(x.department || ''));
        if (t) {
          Object.assign(t, { withinTeamApprover: shivalLogin.name, escalateFromDays: 0, escalateTo: '', directToEscalation: [] });
          await setSetting('leave_authority', JSON.stringify(matrix));
          log.push(`leave authority: Accounts → ${shivalLogin.name}`);
        }
      }
      // … and the Accounts logins' own Leave Approver, which outranks the tier.
      const dhirenLogin = find(logins, ['dhiren']);
      const maheshLoginId = mahesh?.user_id || find(logins, ['mahesh', 'shah'])?.id || '';
      const accountsLogins = new Set(logins.filter((u) => /account/i.test(u.department || '')).map((u) => String(u.id)));
      for (const e of emps) if (e.user_id && /account/i.test(e.department || '')) accountsLogins.add(String(e.user_id));
      for (const id of accountsLogins) {
        if (id === String(shivalLogin.id)) continue;
        const to = id === String(maheshLoginId) ? dhirenLogin?.id : shivalLogin.id;
        if (!to) continue;
        await pool.query(`UPDATE users SET leave_approver = $1 WHERE id = $2`, [to, id]);
        log.push(`leave approver of login ${(logins.find((u) => String(u.id) === id) || {}).name || id} → ${to === shivalLogin.id ? shivalLogin.name : dhirenLogin.name}`);
      }
    } else {
      log.push('Shival login not found — leave approval not changed');
    }

    await setSetting(ORG_UPDATE_FLAG, JSON.stringify({ at: new Date().toISOString(), log }));
    console.log('[hrms] org update 2026-10-21:', log.join(' | '));
  }

  /* Accounts leave, revised the same day: Jayesh Udani approves the team's
     leave, and more than 3 days needs Shival Sir as well (Jayesh first, then
     Shival — the tier's two-stage route). Jayesh's own requests go straight to
     Shival. Undoes the "Shival at any length" half of the update above; the
     tree (reporting to Shival) stays. Only logins whose Leave Approver that
     update set to Shival are moved, so Mahesh → Dhiren and anything HR has
     picked since are left alone. */
  const ACCOUNTS_LEAVE_FLAG = 'hr_accounts_leave_20261021b';
  async function applyAccountsLeaveOnce() {
    const done = await q(`SELECT "value" FROM app_config WHERE "key" = $1`, [ACCOUNTS_LEAVE_FLAG]).catch(() => []);
    if (done.length) return;
    const log = [];
    const logins = await q(`SELECT id, name, department, leave_approver FROM users WHERE active = 1`);
    const words = (n) => String(n || '').toLowerCase().replace(/[^a-z]+/g, ' ').trim().split(' ').filter(Boolean);
    const find = (rows, tokens) => {
      const hit = rows.filter((r) => { const w = words(r.name); return tokens.every((t) => w.some((x) => x.startsWith(t))); });
      return hit.length === 1 ? hit[0] : null;
    };
    const accounts = logins.filter((u) => /account/i.test(u.department || ''));
    const jayesh = find(logins, ['jayesh', 'udani']) || find(accounts, ['jayesh']) || find(logins, ['jayesh']);
    const shival = find(logins, ['shival']);
    if (!jayesh || !shival) {
      log.push(`not changed — ${!jayesh ? 'Jayesh' : 'Shival'} login not found`);
    } else {
      const row = (await q(`SELECT "value" FROM app_config WHERE "key" = 'leave_authority'`).catch(() => []))[0];
      let matrix = null;
      try { matrix = row ? JSON.parse(row.value) : null; } catch {}
      const t = Array.isArray(matrix) ? matrix.find((x) => /account/i.test(x.department || '')) : null;
      if (t) {
        Object.assign(t, { withinTeamApprover: jayesh.name, escalateFromDays: 3, escalateTo: shival.name, directToEscalation: [] });
        await setSetting('leave_authority', JSON.stringify(matrix));
        log.push(`leave authority: Accounts → ${jayesh.name}, more than 3 days → then ${shival.name}`);
      } else {
        log.push('leave authority: no Accounts row (the seed applies)');
      }
      // Jayesh himself keeps Shival — his own requests go there anyway.
      for (const u of accounts) {
        if (u.id === jayesh.id || u.id === shival.id || String(u.leave_approver || '') !== String(shival.id)) continue;
        await pool.query(`UPDATE users SET leave_approver = $1 WHERE id = $2`, [jayesh.id, u.id]);
        log.push(`leave approver of login ${u.name} → ${jayesh.name}`);
      }
    }
    await setSetting(ACCOUNTS_LEAVE_FLAG, JSON.stringify({ at: new Date().toISOString(), log }));
    console.log('[hrms] accounts leave 2026-10-21b:', log.join(' | '));
  }

  /* Management's written hierarchy, later on 21 Oct, on top of the above:
       · Paresh Sir approves Rajesh Joshi and Mahendra Shah — their logins'
         Leave Approver, and both put outside the Accounts tier (`exempt`) so
         a 3-day request is not pulled into Jayesh → Shival
       · Shival Sir approves Jayesh Udani
       · Accounts: Jayesh first; up to 2 days that is enough, 3 days or more
         needs Shival Sir after him (escalateFromDays 2 = more than 2) */
  const LEAVE_HIERARCHY_FLAG = 'hr_leave_authority_20261021c';
  async function applyLeaveHierarchyOnce() {
    const done = await q(`SELECT "value" FROM app_config WHERE "key" = $1`, [LEAVE_HIERARCHY_FLAG]).catch(() => []);
    if (done.length) return;
    const log = [];
    const logins = await q(`SELECT id, name, department, leave_approver FROM users WHERE active = 1`);
    const words = (n) => String(n || '').toLowerCase().replace(/[^a-z]+/g, ' ').trim().split(' ').filter(Boolean);
    const find = (rows, tokens) => {
      const hit = rows.filter((r) => { const w = words(r.name); return tokens.every((t) => w.some((x) => x.startsWith(t))); });
      return hit.length === 1 ? hit[0] : null;
    };
    const accounts = logins.filter((u) => /account/i.test(u.department || ''));
    const jayesh = find(logins, ['jayesh', 'udani']) || find(accounts, ['jayesh']) || find(logins, ['jayesh']);
    const shival = find(logins, ['shival']);
    const paresh = find(logins, ['paresh']);
    const rajesh = find(logins, ['rajesh', 'joshi']);
    const mahendra = find(logins, ['mahendra', 'shah']) || find(logins, ['mahendra']);
    for (const [label, u] of [['Jayesh', jayesh], ['Shival', shival], ['Paresh', paresh], ['Rajesh Joshi', rajesh], ['Mahendra Shah', mahendra]]) {
      if (!u) log.push(`${label}: no single active login found`);
    }
    const setApprover = async (u, to) => {
      if (!u || !to || u.id === to.id) return;
      await pool.query(`UPDATE users SET leave_approver = $1 WHERE id = $2`, [to.id, u.id]);
      log.push(`leave approver of login ${u.name} → ${to.name}`);
    };
    await setApprover(rajesh, paresh);
    await setApprover(mahendra, paresh);
    await setApprover(jayesh, shival);

    if (jayesh && shival) {
      const row = (await q(`SELECT "value" FROM app_config WHERE "key" = 'leave_authority'`).catch(() => []))[0];
      let matrix = null;
      try { matrix = row ? JSON.parse(row.value) : null; } catch {}
      const t = Array.isArray(matrix) ? matrix.find((x) => /account/i.test(x.department || '')) : null;
      if (t) {
        Object.assign(t, {
          withinTeamApprover: jayesh.name, escalateFromDays: 2, escalateTo: shival.name, directToEscalation: [],
          exempt: [rajesh?.name || 'Rajesh Joshi', mahendra?.name || 'Mahendra Shah'],
        });
        await setSetting('leave_authority', JSON.stringify(matrix));
        log.push(`leave authority: Accounts → ${jayesh.name}, 3+ days → then ${shival.name}; exempt ${t.exempt.join(', ')}`);
      } else {
        log.push('leave authority: no Accounts row (the seed applies)');
      }
      // Everyone else in Accounts still pointed at Shival by the first update.
      for (const u of accounts) {
        if ([jayesh, shival, rajesh, mahendra].some((x) => x && x.id === u.id)) continue;
        if (String(u.leave_approver || '') === String(shival.id)) await setApprover(u, jayesh);
      }
    }
    await setSetting(LEAVE_HIERARCHY_FLAG, JSON.stringify({ at: new Date().toISOString(), log }));
    console.log('[hrms] leave hierarchy 2026-10-21c:', log.join(' | '));
  }

  /* "Ek baar leave ki mail usko jayegi … ye sabka clear kr do, mai user mai
     se jake approval select krunga" (3 Dec 2026, after Yash's leave went to
     Jayesh and Sajil instead of Saloni): every login's Leave Approver is
     cleared once and the leave authority matrix emptied, so nothing hard-coded
     or inherited routes a request any more. */
  const LEAVE_CLEAR_FLAG = 'hr_leave_approvers_cleared_20261203';
  async function clearLeaveApproversOnce() {
    const done = await q(`SELECT "value" FROM app_config WHERE "key" = $1`, [LEAVE_CLEAR_FLAG]).catch(() => []);
    if (done.length) return;
    const r = await pool.query(`UPDATE users SET leave_approver = NULL WHERE leave_approver IS NOT NULL`);
    await setSetting('leave_authority', '[]');
    const n = r?.rowCount ?? r?.affectedRows ?? r?.[0]?.affectedRows ?? '?';
    await setSetting(LEAVE_CLEAR_FLAG, JSON.stringify({ at: new Date().toISOString(), cleared: n }));
    console.log('[hrms] leave approvers cleared:', n, '· leave authority matrix emptied');
  }

  /* Added to the list the same evening: "Mahendra shah — Nathuram & Sharad",
     i.e. Mahendra Shah approves their leave. Set as their logins' Leave
     Approver; anyone of them who falls in a department tier is put on that
     tier's exempt list too, so a long request is not routed past him. */
  const MAHENDRA_TEAM_FLAG = 'hr_leave_mahendra_team_20261021d';
  async function applyMahendraTeamLeaveOnce() {
    const done = await q(`SELECT "value" FROM app_config WHERE "key" = $1`, [MAHENDRA_TEAM_FLAG]).catch(() => []);
    if (done.length) return;
    const log = [];
    const logins = await q(`SELECT id, name, department FROM users WHERE active = 1`);
    const words = (n) => String(n || '').toLowerCase().replace(/[^a-z]+/g, ' ').trim().split(' ').filter(Boolean);
    const find = (rows, tokens) => {
      const hit = rows.filter((r) => { const w = words(r.name); return tokens.every((t) => w.some((x) => x.startsWith(t))); });
      return hit.length === 1 ? hit[0] : null;
    };
    const mahendra = find(logins, ['mahendra', 'shah']) || find(logins, ['mahendra']);
    if (!mahendra) {
      log.push('not changed — Mahendra Shah: no single active login found');
    } else {
      const row = (await q(`SELECT "value" FROM app_config WHERE "key" = 'leave_authority'`).catch(() => []))[0];
      let matrix = null;
      try { matrix = row ? JSON.parse(row.value) : null; } catch {}
      let matrixChanged = false;
      for (const tokens of [['nathuram'], ['sharad']]) {
        const u = find(logins, tokens);
        if (!u) { log.push(`${tokens[0]}: no single active login found`); continue; }
        await pool.query(`UPDATE users SET leave_approver = $1 WHERE id = $2`, [mahendra.id, u.id]);
        log.push(`leave approver of login ${u.name} → ${mahendra.name}`);
        const dept = String(u.department || '').toLowerCase();
        const t = Array.isArray(matrix) && dept ? matrix.find((x) => {
          const want = String(x.department || '').toLowerCase().trim();
          const stem = want.replace(/s$/, '');
          return want && (dept.includes(want) || (stem.length >= 4 && dept.includes(stem)));
        }) : null;
        if (t) {
          t.exempt = [...new Set([...(Array.isArray(t.exempt) ? t.exempt : []), u.name])];
          matrixChanged = true;
          log.push(`${u.name} exempt from the ${t.department} tier`);
        }
      }
      if (matrixChanged) await setSetting('leave_authority', JSON.stringify(matrix));
    }
    await setSetting(MAHENDRA_TEAM_FLAG, JSON.stringify({ at: new Date().toISOString(), log }));
    console.log('[hrms] Mahendra team leave 2026-10-21d:', log.join(' | '));
  }

  /* Tree, revised the same day: the Accounts team (and Obaidulla) report to
     Jayesh Udani, who reports to Shival — the update above had put them all
     beside Jayesh under Shival ("ye sab jayesh udani ke niche hai sath mai
     nhi"). Named people only; anyone not found is logged, not guessed. */
  const JAYESH_TREE_FLAG = 'hr_tree_under_jayesh_20261021';
  async function applyJayeshTreeOnce() {
    const done = await q(`SELECT "value" FROM app_config WHERE "key" = $1`, [JAYESH_TREE_FLAG]).catch(() => []);
    if (done.length) return;
    const log = [];
    const emps = await q(`SELECT id, name FROM hr_employees`);
    const logins = await q(`SELECT id, name FROM users`);
    const words = (n) => String(n || '').toLowerCase().replace(/[^a-z]+/g, ' ').trim().split(' ').filter(Boolean);
    const find = (rows, tokens) => {
      const hit = rows.filter((r) => { const w = words(r.name); return tokens.every((t) => w.some((x) => x.startsWith(t))); });
      return hit.length === 1 ? hit[0] : null;
    };
    const jayeshEmp = find(emps, ['jayesh', 'udani']);
    const jayesh = jayeshEmp ? jayeshEmp.id : (find(logins, ['jayesh', 'udani']) || {}).name;
    if (!jayesh) {
      log.push('not changed — Jayesh Udani not found');
    } else {
      for (const tokens of [['rajesh', 'joshi'], ['obaidulla'], ['shailesh', 'mane'], ['shravan', 'passi'], ['sushil', 'kaloya'], ['trupti', 'koli']]) {
        const e = find(emps, tokens);
        if (!e) { log.push(`${tokens.join(' ')}: no single employee found`); continue; }
        await pool.query(`UPDATE hr_employees SET reporting_to = $1 WHERE id = $2`, [jayesh, e.id]);
        log.push(`${e.name} → Jayesh Udani`);
      }
    }
    await setSetting(JAYESH_TREE_FLAG, JSON.stringify({ at: new Date().toISOString(), log }));
    console.log('[hrms] tree under Jayesh 2026-10-21:', log.join(' | '));
  }

  /* The office day is 09:30–18:00 with 15 minutes' grace, not the old
     sheet's 09:00 — everyone in at 09:30 was being marked late. Sets the
     shift once and re-judges the late mark on every day already recorded in
     a month that is not finalised (finalised payslips are left as issued). */
  const SHIFT_FLAG = 'hr_shift_0930_20261023';
  async function applyShift0930Once() {
    const done = await q(`SELECT "value" FROM app_config WHERE "key" = $1`, [SHIFT_FLAG]).catch(() => []);
    if (done.length) return;
    await setSetting('hr_shift_start', '09:30');
    await setSetting('hr_shift_end', '18:00');
    await setSetting('hr_grace_minutes', '15');
    const lateAfter = 9 * 60 + 30 + 15;
    const minutes = (t) => Number(t.slice(11, 13)) * 60 + Number(t.slice(14, 16));
    const closed = await finalisedMonths();
    const rows = await q(`SELECT id, att_date, check_in, late_mark FROM hr_attendance WHERE check_in IS NOT NULL`);
    let changed = 0;
    for (const r of rows) {
      if (closed.has(String(isoDate(r.att_date)).slice(0, 7))) continue;
      const t = wallClock(r.check_in);
      const late = t && minutes(t) > lateAfter ? 1 : 0;
      if (late === (Number(r.late_mark) ? 1 : 0)) continue;
      await pool.query(`UPDATE hr_attendance SET late_mark = $1 WHERE id = $2`, [late, r.id]);
      changed += 1;
    }
    await setSetting(SHIFT_FLAG, JSON.stringify({ at: new Date().toISOString(), lateMarksChanged: changed }));
    console.log('[hrms] shift 09:30–18:00 set; late marks re-judged:', changed);
  }

  /* Assets from the old HRMS sheet's Assets tab. Insert-only: a code that is
     already here is left exactly as HR has it (the full Import from Sheet
     overwrites, and also re-imports employees — which would undo the tree
     changes above). Runs once on its own; POST /api/hr/assets/import-sheet
     repeats it for anything added to the sheet later. Dates on that tab are
     mostly m/d/yyyy with some d/m/yyyy rows, read the way the full importer
     reads them. */
  const ASSET_IMPORT_FLAG = 'hr_assets_sheet_import_2026';
  async function importSheetAssets({ dryRun = false } = {}) {
    const auth = ctx.getGoogleAuth ? ctx.getGoogleAuth() : null;
    if (!auth) throw new Error('Google service account is not configured on the server');
    const settings = await getSettings();
    const { google } = require('googleapis');
    const sheets = google.sheets({ version: 'v4', auth });
    const resp = await sheets.spreadsheets.values.get({
      spreadsheetId: settings.hr_sheet_id, range: `'Assets'!A1:Z2000`, valueRenderOption: 'FORMATTED_VALUE',
    });
    const v = resp.data.values || [];
    const head = v[0] || [];
    const val = (r, k) => { const i = head.indexOf(k); const x = String(i < 0 ? '' : (r[i] ?? '')).trim(); return x === '#N/A' || x === '-' ? '' : x; };
    const flexDate = (d) => sheetDate(d, 'mdy') || sheetDate(d, 'dmy');
    const have = new Set((await q(`SELECT id FROM hr_assets`)).map((r) => String(r.id).toUpperCase()));
    const empIds = new Set((await q(`SELECT id FROM hr_employees`)).map((r) => String(r.id).toUpperCase()));
    const added = [], skipped = [];
    for (const r of v.slice(1)) {
      const code = val(r, 'Unique Code').toUpperCase();
      const name = val(r, 'Asset Name');
      if (!code || !name) continue;
      if (have.has(code)) { skipped.push(code); continue; }
      const empId = val(r, 'Assigned To').toUpperCase();
      const holder = val(r, 'Assigned To Name');
      const stillHeld = !!(empId || holder) && !flexDate(val(r, 'Returned On'));
      let status = val(r, 'Status') || (stillHeld ? 'Assigned' : 'Available');
      if (!stillHeld && /^assigned$/i.test(status)) status = 'Available';
      const fields = {
        category: val(r, 'Category'), asset_type: val(r, 'Asset Type'), name,
        serial_no: val(r, 'Serial No'), asset_condition: val(r, 'Condition') || 'Good', status,
        assigned_to: stillHeld && empIds.has(empId) ? empId : '',
        assigned_name: stillHeld ? holder : '',
        assigned_on: stillHeld ? flexDate(val(r, 'Assigned On')) : null,
        notes: val(r, 'Notes'),
      };
      if (!dryRun) {
        const keys = Object.keys(fields);
        await pool.query(
          `INSERT INTO hr_assets (id, ${keys.join(', ')}) VALUES ($1, ${keys.map((_, i) => '$' + (i + 2)).join(', ')})`,
          [code, ...keys.map((k) => fields[k])],
        );
      }
      have.add(code);
      added.push(code);
    }
    return { dryRun, added: added.length, alreadyThere: skipped.length, codes: added };
  }
  async function importSheetAssetsOnce() {
    const done = await q(`SELECT "value" FROM app_config WHERE "key" = $1`, [ASSET_IMPORT_FLAG]).catch(() => []);
    if (done.length) return;
    try {
      const r = await importSheetAssets();
      await setSetting(ASSET_IMPORT_FLAG, JSON.stringify({ at: new Date().toISOString(), added: r.added, alreadyThere: r.alreadyThere }));
      console.log('[hrms] assets imported from the HRMS sheet:', r.added, 'added,', r.alreadyThere, 'already there');
    } catch (e) {
      // Not flagged: the next boot tries again (a sharing or quota problem clears).
      console.error('[hrms] asset import from sheet failed:', e.message);
    }
  }

  /* The employee record behind a login.
     ---------------------------------------------------------------------
     Matched by the explicit link first, then by email, then by name, so
     punching in and "my payslips" work before HR has mapped anybody — and
     keep working after, on the mapping rather than a guess. Every route that
     scopes to "me" goes through this one function; there used to be two
     near-identical copies, which is how the three self-service screens end
     up disagreeing about who you are. */
  /* The employee record behind a login. A hand-set user_id wins; otherwise
     the email, then the name. The exact name match missed real people — the
     login "Janhavi Gorakh" next to an employee row "Gorakh Janhavi", a double
     space, a stray dot — and with no email on the employee row that left "My
     Leave Balance" blank for them. So when SQL finds nothing, the whole
     (small) employee list is compared loosely: same words in the name in any
     order, or the same last-10-digit phone number (the login's phone comes
     from the users table — the session copy does not carry it). */
  async function selfEmployee(user) {
    if (!user) return null;
    // user_id is the strong identity link — set by an admin, never guessed —
    // and wins over the email. This used to be one OR'd query with LIMIT 1,
    // so a shared mailbox (two staff, one address) could hand one person the
    // other's row — their leave was then filed and balanced as the other's.
    // An email match now counts only when exactly one row has that address
    // and the row is not already linked to some other login.
    if (user.id) {
      const linked = await q(`SELECT * FROM hr_employees WHERE user_id = $1`, [user.id]).catch(() => []);
      if (linked.length === 1) return linked[0];
      if (linked.length > 1) return null;
    }
    if (user.email) {
      const byMail = await q(
        `SELECT * FROM hr_employees WHERE email <> '' AND LOWER(TRIM(email)) = LOWER(TRIM($1))`,
        [user.email],
      ).catch(() => []);
      if (byMail.length === 1 && (!byMail[0].user_id || byMail[0].user_id === user.id)) return byMail[0];
      if (byMail.length > 1) return null;
    }
    // Below this point every match is by name/phone alone, which is not a
    // unique identifier — two employees can share a display name (common
    // enough that pickByName() above treats it as a hard rule: "two Jayeshes
    // means no answer, not the wrong one"). This used to LIMIT 1 with no
    // ordering beyond the strong check above, so an exact-name collision
    // could hand back an ARBITRARY one of the two rows — including someone
    // else's salary/bank details/PAN/payslips. Same rule applied here: more
    // than one candidate resolves to nothing, not a guess.
    const exact = await q(
      `SELECT * FROM hr_employees WHERE LOWER(TRIM(name)) = LOWER(TRIM($1))`,
      [user.name || ''],
    ).catch(() => []);
    if (exact.length === 1) return exact[0];
    if (exact.length > 1) return null;
    const nameKey = (n) => String(n || '').toLowerCase().replace(/[^a-z\s]/g, ' ').split(/\s+/).filter(Boolean).sort().join(' ');
    const phoneKey = (p) => String(p || '').replace(/\D/g, '').slice(-10);
    const wantName = nameKey(user.name);
    const login = user.id ? (await q(`SELECT phone FROM users WHERE id = $1`, [user.id]).catch(() => []))[0] : null;
    const wantPhone = phoneKey(user.phone || login?.phone);
    if (!wantName && wantPhone.length < 10) return null;
    const all = await q(`SELECT * FROM hr_employees ORDER BY CASE WHEN status = 'Active' THEN 0 ELSE 1 END, id ASC`).catch(() => []);
    const matches = all.filter((e) => (wantName && nameKey(e.name) === wantName)
      || (wantPhone.length === 10 && phoneKey(e.phone) === wantPhone));
    return matches.length === 1 ? matches[0] : null;
  }

  async function bumpUsed(employeeId, year, code, delta) {
    if (!employeeId || !code || !delta) return;
    await ensureBalance(employeeId, year, code);
    await pool.query(
      `UPDATE hr_leave_balances SET used = GREATEST(0, used + $1)
        WHERE employee_id = $2 AND year = $3 AND type_code = $4`,
      [delta, employeeId, year, code],
    ).catch(() => {});
  }

  /* Working days a leave actually costs. The sheet counted plain calendar
     days (a 1–10 April leave was 10 days even though two Sundays fell in it),
     so that is the default; turning on hr_leave_exclude_holidays switches to
     the fairer count that skips week-offs and the holiday calendar. */
  async function leaveDayCount(fromIso, toIso, halfDay, branch) {
    if (String(halfDay || 'full') !== 'full') return 0.5;
    const days = dateRange(fromIso, toIso);
    if (!days.length) return 0;
    const s = await getSettings();
    if (s.hr_leave_exclude_holidays !== 'true') return days.length;
    const offs = new Set(String(s.hr_week_off || '').split(',').map((x) => x.trim()).filter(Boolean));
    const hol = await q(
      `SELECT date FROM holidays WHERE date BETWEEN $1 AND $2 AND (branch = 'All' OR branch = $3 OR branch IS NULL)`,
      [fromIso, toIso, branch || 'All'],
    ).catch(() => []);
    const holSet = new Set(hol.map((h) => isoDate(h.date)));
    return days.filter((d) => {
      if (holSet.has(d)) return false;
      const dow = new Date(d + 'T00:00:00Z').getUTCDay();
      return !offs.has(String(dow));
    }).length;
  }

  /* The one place a leave decision moves a balance.
     ---------------------------------------------------------------------
     The older Leave Tracker page has its own PATCH /api/leaves route and
     predates balances entirely. If it kept deciding requests on its own,
     a leave approved there would never be deducted and the two screens
     would quietly disagree about how much leave somebody has left. So
     that route calls this instead of doing its own arithmetic — see the
     mountHrms(...) call in server.js.

     Approving books the days; moving away from Approved hands them back.
     Both directions are needed: a mistaken approval is reversed far more
     often than anybody expects. */
  async function applyLeaveDecision(leaveId, status, decidedBy) {
    const lv = (await q(`SELECT * FROM leaves WHERE id = $1`, [leaveId]))[0];
    if (!lv) return null;
    const code = lv.leave_type || 'CL';
    const year = leaveYearOf(isoDate(lv.from_date));
    const days = num(lv.total_days);
    const wasApproved = /^approved$/i.test(String(lv.status || ''));
    const nowApproved = /^approved$/i.test(String(status || ''));
    let balanceAfter = null;

    /* No approval past the balance. The apply form already checks, but a
       request can sit pending while the balance shrinks (another leave
       approved, a sheet reload), and LV0139 went through that gap: 10 PL
       approved on 5 left, PL −5. Re-check at the moment of approval; the
       excess has to be applied as LWP instead. EL has no quota here. */
    if (!wasApproved && nowApproved && lv.employee_id && days && code !== 'LWP' && code !== 'EL') {
      const available = balanceOf(await ensureBalance(lv.employee_id, year, code));
      if (days > available) {
        return {
          insufficient: true, available, code, days,
          message: `${lv.user_name || lv.employee_id} has only ${Math.max(0, available)} ${code} day(s) left for ${leaveYearLabel(year)} — this request is for ${days}. Reject it and have them apply ${Math.max(0, available) ? `${Math.max(0, available)} day(s) ${code} + the rest as LWP` : 'as LWP'}.`,
        };
      }
    }

    // The read above and the balance/status writes below used to be two
    // separate steps with nothing tying them together. A request can
    // legitimately be decided by more than one person (named approver,
    // substitute, level-2 approver) — two near-simultaneous decisions would
    // both read the same starting status and both call bumpUsed, so the
    // balance moved twice even though the row only ends up in one final
    // status. Making this UPDATE conditional on the status just read means
    // only the first of two racing calls can affect a row; the loser sees
    // rowCount 0 and skips bumpUsed entirely instead of double-counting.
    const guard = await pool.query(
      `UPDATE leaves SET status = $1, decided_at = NOW(), decided_by = $2 WHERE id = $3 AND status = $4`,
      [status, decidedBy || '', leaveId, lv.status],
    );
    if (!guard.rowCount) return { alreadyDecided: true };
    if (nowApproved && ctx.onLeaveApproved) ctx.onLeaveApproved();

    if (lv.employee_id && code !== 'LWP' && days) {
      if (!wasApproved && nowApproved) await bumpUsed(lv.employee_id, year, code, days);
      if (wasApproved && !nowApproved) await bumpUsed(lv.employee_id, year, code, -days);
      balanceAfter = balanceOf(await ensureBalance(lv.employee_id, year, code));
      await pool.query(`UPDATE leaves SET balance_after = $1 WHERE id = $2`, [balanceAfter, leaveId]);
    }

    /* Tell the applicant what was decided. Fire-and-forget for the same reason
       as the request mail: the decision is already recorded, and a slow or
       unreachable SMTP server must not hold up the person clicking Approve.
       It lives here rather than in the route so that a decision made from the
       older Leave Tracker page sends the same mail. */
    if (ctx.sendLeaveDecisionEmail) {
      (async () => {
        const applicant = lv.user_id
          ? (await q(`SELECT id, name, email FROM users WHERE id = $1`, [lv.user_id]).catch(() => []))[0]
          : (await q(`SELECT id, name, email FROM users WHERE LOWER(name) = LOWER($1) LIMIT 1`, [lv.user_name || ''])
              .catch(() => []))[0];
        const loginEmail = applicant?.email || '';
        const address = ctx.notifyAddressFor
          ? await ctx.notifyAddressFor(applicant?.id, loginEmail)
          : loginEmail;
        await ctx.sendLeaveDecisionEmail({
          toEmail: address,
          toName: applicant?.name || lv.user_name || '',
          status,
          decidedBy: decidedBy || '',
          leaveType: code,
          fromDate: isoDate(lv.from_date),
          toDate: isoDate(lv.to_date) === isoDate(lv.from_date) ? '' : isoDate(lv.to_date),
          days,
          comments: lv.approver_comments || '',
          balanceAfter,
          balanceYear: leaveYearLabel(year),
        });
      })().catch((e) => console.error('[hrms] leave decision mail failed:', e.message));
    }

    return { balanceAfter, days, code, year: leaveYearLabel(year) };
  }

  mountEmployeeRoutes();
  mountAttendanceRoutes();
  mountLeaveRoutes();
  mountPayrollRoutes();
  mountReportRoutes();
  mountAssetRoutes();
  mountAdminRoutes();

  // Handed back to server.js so its own leave route can share the balance
  // logic above rather than growing a second, divergent copy.
  return { applyLeaveDecision, hrReady, employeeForLogin };

  /* 18 Dec 2026 ("user mai alg se add krna pad rha hai and add emp alg se"):
     a new login on the Users page brings its HR employee record with it, so
     nobody types the same person twice. An unlinked HR row for the same person
     (added in HR first — same email, or else same name) is linked rather than
     duplicated; otherwise a new row is made with a branch code (MUM031). */
  async function employeeForLogin(u) {
    if (ctx.ensureSchema) await ctx.ensureSchema();
    await seedReferenceData();
    const email = String(u.email || '').trim().toLowerCase();
    const name = String(u.name || '').trim();
    if (!u.id || !name) return null;
    const linked = await q(`SELECT id FROM hr_employees WHERE user_id = $1`, [u.id]);
    if (linked.length) return { id: linked[0].id, linked: true };
    const same = await q(
      `SELECT id FROM hr_employees WHERE (user_id IS NULL OR user_id = '')
         AND ((email <> '' AND LOWER(email) = $1) OR LOWER(TRIM(name)) = $2)`,
      [email, name.toLowerCase()]);
    if (same.length === 1) {
      await pool.query(`UPDATE hr_employees SET user_id = $1 WHERE id = $2`, [u.id, same[0].id]);
      return { id: same[0].id, linked: true };
    }
    const id = await nextCode('hr_employees', 'id', branchPrefix(u.branch), 3);
    await pool.query(
      `INSERT INTO hr_employees (id, user_id, name, email, phone, department, branch, doj, status, emp_type)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'Active','Staff')`,
      [id, u.id, name, email, String(u.phone || ''), await canonicalDept(u.department), String(u.branch || ''),
        isoDate(u.doj) || new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10)]);
    const year = leaveYearNow();
    for (const t of await leaveTypes()) await ensureBalance(id, year, t.code);
    return { id, created: true };
  }

  /* ===================================================================
     Employee master
     =================================================================== */
  function mountEmployeeRoutes() {

    // Everything the HR forms need to render their dropdowns in one trip.
    app.get('/api/hr/masters', requireAuth, hrReady, async (req, res) => {
      try {
        const [emps, types, settings, master] = await Promise.all([
          // user_id rides along so the Users list can show which login each
          // employee record belongs to. Names and departments only — the
          // salary-bearing columns stay behind /api/hr/employees.
          // login_active (15 Dec 2026): 0 when the linked login is switched off
          // on the Users page, so pickers can leave out people who have left
          // even if their employee record still says Active.
          q(`SELECT id, user_id, name, designation, department, branch, status, bio_code,
                    CASE WHEN EXISTS (SELECT 1 FROM users u WHERE u.id = hr_employees.user_id AND u.active = 0)
                         THEN 0 ELSE 1 END AS login_active
               FROM hr_employees WHERE ${NOT_MANAGEMENT} ORDER BY name ASC`),
          leaveTypes(),
          getSettings(),
          // The app-wide departments master, so the HR Department dropdown offers
          // the same names as PR/PO/IMS instead of only whatever HR happens to
          // have typed so far.
          listDepartments().catch(() => []),
        ]);
        const uniq = (arr) => [...new Set(arr.filter((x) => x && String(x).trim()))].sort();
        // Case-insensitive dedupe: a department still stored on an old employee row
        // in a different case must not show up as a second option next to the
        // master's spelling — the master's wins.
        const uniqDept = (arr) => {
          const out = [];
          for (const v of arr) {
            const name = String(v == null ? '' : v).trim();
            if (!name) continue;
            if (!out.some((d) => d.toLowerCase() === name.toLowerCase())) out.push(name);
          }
          return out;
        };
        res.json({
          employees: emps,
          leaveTypes: types,
          departments: uniqDept([...master, ...emps.map((e) => e.department).sort()]),
          designations: uniq(emps.map((e) => e.designation)),
          branches: uniq(emps.map((e) => e.branch)).concat(['Mumbai', 'Ahmedabad'])
            .filter((v, i, a) => a.indexOf(v) === i).sort(),
          earnings: EARNINGS,
          deductions: DEDUCTIONS,
          attendanceStatuses: Object.entries(ATT_STATUS).map(([key, v]) => ({ key, ...v })),
          settings,
        });
      } catch (e) { res.status(500).json({ error: e.message }); }
    });

    /* Admin-only, and it has to be: these rows carry bank accounts, PAN,
       Aadhar and salary-bearing detail. The light directory every other HR
       screen needs for its dropdowns is /api/hr/masters, which returns names
       and departments and nothing else. */
    app.get('/api/hr/employees', requireAuth, empMaster, hrReady, async (req, res) => {
      try {
        const { status, branch, department, q: search } = req.query;
        const where = [NOT_MANAGEMENT];
        const params = [];
        if (status && status !== 'All')         { params.push(status);      where.push(`status = $${params.length}`); }
        if (branch && branch !== 'All')         { params.push(branch);      where.push(`branch = $${params.length}`); }
        if (department && department !== 'All') { params.push(department);  where.push(`department = $${params.length}`); }
        if (search) {
          params.push('%' + search + '%'); const a = params.length;
          params.push('%' + search + '%'); const b = params.length;
          params.push('%' + search + '%'); const c = params.length;
          where.push(`(name LIKE $${a} OR id LIKE $${b} OR designation LIKE $${c})`);
        }
        const rows = await q(
          `SELECT * FROM hr_employees ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id ASC`,
          params,
        );
        res.json(rows.map(shapeEmployee));
      } catch (e) { res.status(500).json({ error: e.message }); }
    });

    // The whole 360° view of one person, in one request: the master record,
    // every salary revision, this year's leave balances, their leave history,
    // documents, joining checklist and exit record.
    /* ── My record ────────────────────────────────────────────────────
       Everything the Profile page shows about a person's employment, in one
       call and with no id to pass: the subject is whoever is signed in, so
       this route cannot be pointed at somebody else. Salary appears because
       it is their own — the same figures already printed on their payslips.

       `linked: false` is a normal answer, not an error: an account with no
       employee record behind it is what every new login looks like until HR
       runs Link Logins, and the page says so rather than showing blanks. ── */
    app.get('/api/hr/me', requireAuth, hrReady, async (req, res) => {
      try {
        const user = req.session?.user;
        const e = await selfEmployee(user);
        if (!e) return res.json({ linked: false });

        const now = new Date();
        const today = istNow().slice(0, 10);
        const year = leaveYearNow();   // the balances' year
        const monthStart = today.slice(0, 8) + '01';

        const [types, structure, att, slips, docs, team, exits, settings] = await Promise.all([
          leaveTypes(),
          structureOn(e.id, today),
          // The whole month including today, so the strip on the Dashboard can
          // show the punch state without a second round trip.
          q(`SELECT att_date, status, late_mark, working_hours, check_in, check_out FROM hr_attendance
              WHERE employee_id = $1 AND att_date BETWEEN $2 AND $3`, [e.id, monthStart, today]).catch(() => []),
          q(`SELECT p.id, p.month, p.year, p.total_gross, p.total_deductions, p.leave_deduction, p.net_salary
               FROM hr_payslips p JOIN hr_payroll_runs r ON r.id = p.run_id
              WHERE p.employee_id = $1 AND r.status = 'finalised'
              ORDER BY p.year DESC, p.month DESC LIMIT 12`, [e.id]).catch(() => []),
          q(`SELECT id, doc_type, doc_no, url, expires_on FROM hr_documents
              WHERE employee_id = $1 ORDER BY created_at DESC`, [e.id]).catch(() => []),
          // Who reports to this person — the half of the reporting line that
          // is invisible from their own record.
          q(`SELECT id, name, designation FROM hr_employees
              WHERE status = 'Active' AND reporting_to <> '' AND (reporting_to = $1 OR LOWER(reporting_to) = LOWER($2))
              ORDER BY name ASC`, [e.id, e.name]).catch(() => []),
          q(`SELECT * FROM hr_exits WHERE employee_id = $1`, [e.id]).catch(() => []),
          getSettings(),
        ]);

        const balances = [];
        for (const t of types) {
          const b = await ensureBalance(e.id, year, t.code);
          balances.push({
            code: t.code, name: t.name, paid: num(t.paid),
            entitled: money(num(b.opening) + num(b.accrued)),
            used: money(num(b.used)), balance: balanceOf(b),
          });
        }

        const tally = { present: 0, absent: 0, halfDay: 0, remote: 0, leave: 0, late: 0, hours: 0 };
        for (const a of att) {
          if (a.status === 'Present') tally.present += 1;
          else if (a.status === 'Absent') tally.absent += 1;
          else if (a.status === 'Half Day') tally.halfDay += 1;
          else if (a.status === 'Remote') tally.remote += 1;
          else if (a.status === 'Leave') tally.leave += 1;
          if (a.late_mark) tally.late += 1;
          tally.hours += num(a.working_hours);
        }
        tally.hours = money(tally.hours);

        // reporting_to holds a code on records this app created and a plain
        // name on the ones imported from the sheet — resolve either to a name.
        let reportingTo = e.reporting_to || '';
        if (reportingTo) {
          const m = await q(
            `SELECT name FROM hr_employees WHERE id = $1 OR LOWER(name) = LOWER($2) LIMIT 1`,
            [reportingTo, reportingTo],
          ).catch(() => []);
          if (m[0]) reportingTo = m[0].name;
        }

        res.json({
          linked: true,
          employee: shapeEmployee(e),
          reportingTo,
          team,
          year,
          month: now.getMonth() + 1,
          monthName: MONTHS[now.getMonth()],
          salary: structure ? {
            effective_from: isoDate(structure.effective_from),
            earnings: EARNINGS.map((x) => ({ ...x, amount: money(structure[x.key]) })),
            deductionLines: DEDUCTIONS.map((x) => ({ ...x, amount: money(structure[x.key]) })),
            gross: grossOf(structure),
            deductions: deductionsOf(structure),
            net: money(grossOf(structure) - deductionsOf(structure)),
          } : null,
          balances,
          attendance: tally,
          // Today's own row, so a punch button can render its correct state
          // (not in yet / in but not out / done) from this one response.
          today: (() => {
            const t = att.find((a) => isoDate(a.att_date) === today);
            return t ? {
              date: today, status: t.status, late: !!t.late_mark,
              check_in: wallClock(t.check_in), check_out: wallClock(t.check_out),
              working_hours: money(t.working_hours),
            } : null;
          })(),
          shift: { start: settings.hr_shift_start, end: settings.hr_shift_end, grace: num(settings.hr_grace_minutes) },
          payslips: slips,
          documents: docs.map((d) => ({ ...d, expires_on: isoDate(d.expires_on) })),
          exit: exits[0] ? { last_working_day: isoDate(exits[0].last_working_day), exit_type: exits[0].exit_type } : null,
        });
      } catch (e) { res.status(500).json({ error: e.message }); }
    });

    // Admin, or your own record — the same rule the payslip print uses. This
    // response carries salary history and bank details, so "the page never
    // links there" is not protection.
    app.get('/api/hr/employees/:id', requireAuth, hrReady, async (req, res) => {
      try {
        const id = req.params.id;
        const rows = await q(`SELECT * FROM hr_employees WHERE id = $1`, [id]);
        if (!rows[0]) return res.status(404).json({ error: 'Employee not found' });
        const user = req.session?.user;
        if (!isAdminUser(user)) {
          const e = rows[0];
          const mine = (e.user_id && e.user_id === user?.id)
            || (e.email && String(e.email).toLowerCase() === String(user?.email || '').toLowerCase())
            || String(e.name).toLowerCase() === String(user?.name || '').toLowerCase();
          if (!mine) return res.status(403).json({ error: 'Not allowed' });
        }
        const year = Number(req.query.year) || leaveYearNow();
        const [structures, leaves, docs, onboarding, exits, slips, types] = await Promise.all([
          q(`SELECT * FROM hr_salary_structure WHERE employee_id = $1 ORDER BY effective_from DESC`, [id]),
          q(`SELECT id, leave_type, from_date, to_date, total_days, half_day, reason, status, approver_name,
                    approver_comments, balance_after, created_at, decided_at
               FROM leaves WHERE employee_id = $1 ORDER BY from_date DESC LIMIT 100`, [id]),
          q(`SELECT * FROM hr_documents WHERE employee_id = $1 ORDER BY created_at DESC`, [id]),
          q(`SELECT * FROM hr_onboarding WHERE employee_id = $1 ORDER BY sort_order ASC, created_at ASC`, [id]),
          q(`SELECT * FROM hr_exits WHERE employee_id = $1`, [id]),
          q(`SELECT id, month, year, total_gross, total_deductions, leave_deduction, net_salary
               FROM hr_payslips WHERE employee_id = $1 ORDER BY year DESC, month DESC LIMIT 24`, [id]),
          leaveTypes(),
        ]);
        const balances = [];
        for (const t of types) {
          const b = await ensureBalance(id, year, t.code);
          balances.push({ ...b, code: t.code, name: t.name, balance: balanceOf(b) });
        }
        const current = structures[0] || null;
        res.json({
          employee: shapeEmployee(rows[0]),
          structures: structures.map((s) => ({ ...s, effective_from: isoDate(s.effective_from), gross: grossOf(s), deductions: deductionsOf(s) })),
          current: current ? { ...current, effective_from: isoDate(current.effective_from), gross: grossOf(current), deductions: deductionsOf(current) } : null,
          balances, year,
          leaves: leaves.map((l) => ({ ...l, from_date: isoDate(l.from_date), to_date: isoDate(l.to_date) })),
          documents: docs.map((d) => ({ ...d, issued_on: isoDate(d.issued_on), expires_on: isoDate(d.expires_on) })),
          onboarding: onboarding.map((o) => ({ ...o, due_date: isoDate(o.due_date), done_on: isoDate(o.done_on) })),
          exit: exits[0] ? { ...exits[0], resign_date: isoDate(exits[0].resign_date), last_working_day: isoDate(exits[0].last_working_day), fnf_paid_on: isoDate(exits[0].fnf_paid_on) } : null,
          payslips: slips,
        });
      } catch (e) { res.status(500).json({ error: e.message }); }
    });

    app.post('/api/hr/employees', requireAuth, empMaster, hrReady, async (req, res) => {
      try {
        const b = req.body || {};
        if (!String(b.name || '').trim()) return res.status(400).json({ error: 'Employee name is required' });
        // A code typed in by hand wins (it lets an old sheet code be preserved
        // exactly); otherwise it is minted from the branch, MUM014-style.
        let id = String(b.id || '').trim().toUpperCase();
        if (id) {
          const clash = await q(`SELECT id FROM hr_employees WHERE id = $1`, [id]);
          if (clash.length) return res.status(409).json({ error: `Employee code ${id} already exists` });
        } else {
          id = await nextCode('hr_employees', 'id', branchPrefix(b.branch), 3);
        }
        // Department goes in spelled the way the departments master spells it, so
        // the HR list and every other page agree — see canonicalDept in server.js.
        const dept = await canonicalDept(b.department);
        // 18 Dec 2026: "+ Create a new login" in the form makes the ERP login
        // here too (or links the login already on that email), so HR does not
        // have to add the same person again on the Users page.
        let newLogin = null;
        if (b.user_id === '__new__') {
          if (!ctx.createLogin) return res.status(400).json({ error: 'Login cannot be created from here' });
          if (!String(b.email || '').trim()) return res.status(400).json({ error: 'Give an email to create the login' });
          newLogin = await ctx.createLogin({ name: String(b.name).trim(), email: b.email, phone: b.phone, department: dept, branch: b.branch }, req.session && req.session.user);
          b.user_id = newLogin.id;
        }
        const vals = EMP_FIELDS.map((f) => {
          const v = b[f];
          if (f === 'department') return dept;
          if (EMP_DATE_FIELDS.has(f)) return isoDate(v);
          if (f === 'probation_months') return num(v);
          return v === undefined || v === null ? '' : v;
        });
        await pool.query(
          `INSERT INTO hr_employees (id, ${EMP_FIELDS.join(', ')})
           VALUES ($1, ${EMP_FIELDS.map((_, i) => '$' + (i + 2)).join(', ')})`,
          [id, ...vals],
        );
        // Seed this year's leave balances up front, so the new joiner's card
        // shows real entitlements instead of a row of zeros.
        const year = leaveYearNow();
        for (const t of await leaveTypes()) await ensureBalance(id, year, t.code);
        res.json({ success: true, id, login: newLogin });
      } catch (e) { res.status(500).json({ error: e.message }); }
    });

    app.patch('/api/hr/employees', requireAuth, empMaster, hrReady, async (req, res) => {
      try {
        const b = req.body || {};
        const id = String(b.id || '').trim();
        if (!id) return res.status(400).json({ error: 'Employee id is required' });
        const sets = [];
        const params = [];
        for (const f of EMP_FIELDS) {
          if (!(f in b)) continue;
          let v = b[f];
          if (f === 'department') v = await canonicalDept(v);
          else if (EMP_DATE_FIELDS.has(f)) v = isoDate(v);
          else if (f === 'probation_months') v = num(v);
          params.push(v === undefined ? null : v);
          sets.push(`${f} = $${params.length}`);
        }
        if (!sets.length) return res.json({ success: true });
        params.push(id);
        await pool.query(`UPDATE hr_employees SET ${sets.join(', ')} WHERE id = $${params.length}`, params);
        res.json({ success: true });
      } catch (e) { res.status(500).json({ error: e.message }); }
    });

    // Owner-only, and deliberately so: an employee row anchors payslips,
    // leave history and attendance. Marking someone Inactive is the normal
    // way to retire a record; this removes it and its dependants outright.
    app.delete('/api/hr/employees', requireAuth, requireSuperAdmin, hrReady, async (req, res) => {
      const id = String(req.query.id || '').trim();
      if (!id) return res.status(400).json({ error: 'Employee id is required' });
      // One transaction, and a real failure is no longer swallowed: the old
      // per-table .catch(()=>{}) hid genuine errors (a lock, an FK issue),
      // so the final `hr_employees` delete could still run and succeed after
      // some child tables silently failed to clear — an unrecoverable,
      // partially-deleted employee (salary/leave/attendance history gone,
      // master row or vice versa still there). Owner-only and destructive
      // either way; it should at least be all-or-nothing.
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        for (const t of ['hr_salary_structure', 'hr_leave_balances', 'hr_attendance',
                         'hr_onboarding', 'hr_exits', 'hr_documents', 'hr_payslips']) {
          await c.query(`DELETE FROM ${t} WHERE employee_id = $1`, [id]);
        }
        await c.query(`DELETE FROM hr_employees WHERE id = $1`, [id]);
        await c.query('COMMIT');
        res.json({ success: true });
      } catch (e) {
        await c.query('ROLLBACK').catch(() => {});
        res.status(500).json({ error: e.message });
      } finally { c.release(); }
    });

    /* ── Salary structure ─────────────────────────────────────────── */

    app.get('/api/hr/salary-structure', requireAuth, empMaster, hrReady, async (req, res) => {
      try {
        const employeeId = String(req.query.employeeId || '').trim();
        if (!employeeId) return res.status(400).json({ error: 'employeeId is required' });
        const rows = await q(
          `SELECT * FROM hr_salary_structure WHERE employee_id = $1 ORDER BY effective_from DESC`, [employeeId]);
        res.json(rows.map((s) => ({ ...s, effective_from: isoDate(s.effective_from), gross: grossOf(s), deductions: deductionsOf(s) })));
      } catch (e) { res.status(500).json({ error: e.message }); }
    });

    // Always an insert — a revision is a new effective-dated row, never an
    // edit of the old one, so a payslip already issued keeps its basis.
    app.post('/api/hr/salary-structure', requireAuth, empMaster, hrReady, async (req, res) => {
      try {
        const b = req.body || {};
        const employeeId = String(b.employeeId || b.employee_id || '').trim();
        const effective = isoDate(b.effective_from || b.effectiveFrom);
        if (!employeeId) return res.status(400).json({ error: 'employeeId is required' });
        if (!effective)  return res.status(400).json({ error: 'Effective from date is required' });
        const id = rowId('SS');
        const cols = [...EARNINGS, ...DEDUCTIONS].map((c) => c.key);
        // money() only rounds — it does not reject a negative figure, so a
        // negative earning/deduction used to flow straight into payroll
        // computation and could print a negative/nonsensical net salary on
        // a frozen payslip with no server-side sanity check at all.
        for (const c of cols) {
          if (money(b[c]) < 0) return res.status(400).json({ error: `${c} cannot be negative` });
        }
        await pool.query(
          `INSERT INTO hr_salary_structure (id, employee_id, effective_from, ${cols.join(', ')}, remarks, created_by)
           VALUES ($1,$2,$3, ${cols.map((_, i) => '$' + (i + 4)).join(', ')}, $${cols.length + 4}, $${cols.length + 5})`,
          [id, employeeId, effective, ...cols.map((c) => money(b[c])), b.remarks || '', req.session?.user?.name || ''],
        );
        res.json({ success: true, id });
      } catch (e) { res.status(500).json({ error: e.message }); }
    });

    /* Salary structures for many people from one Excel (2 Dec 2026: "Mumbai
       office Salary_Structure" — Name, Basic, HRA, Conveyance, Edu, Medical,
       Telephone, Special, Total, PT Less, PF Less). Names are matched to the
       employee master; each match gets a NEW effective-dated row, like the
       one-at-a-time form. commit=false only previews. */
    const SAL_HEADS = [
      ['basic', /^basic/i], ['hra', /^h\.?r\.?a/i], ['conveyance_allow', /convey/i], ['education_allow', /^edu/i],
      ['medical_allow', /medical/i], ['telephone_allow', /tele|phone|mobile/i], ['special_allow', /special/i],
      ['bonus', /bonus/i], ['arrears', /arrear/i],
      ['pt', /^p\.?t\b|prof/i], ['pf', /^p\.?f\b|provident/i], ['esic', /esic/i], ['tds', /^tds/i], ['loan', /loan/i],
    ];
    // A sheet name is often shorter than the master's ("Rajesh Joshi" for
    // "Rajesh Natvarlal Joshi", "K.V.Pushpan"): every word of it must begin a
    // word of the master name, and only one employee may fit — Active first.
    function matchSalaryName(name, emps) {
      const exact = pickByName(name, emps.filter((e) => e.status === 'Active')) || null;
      const words = (v) => String(v || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean);
      const want = words(name);
      if (exact && words(exact.name).join(' ') === want.join(' ')) return exact;
      const fits = (e) => { const have = words(e.name); return want.length && want.every((w) => have.some((h) => h.startsWith(w))); };
      for (const pool2 of [emps.filter((e) => e.status === 'Active'), emps]) {
        const hit = pool2.filter(fits);
        if (hit.length === 1) return hit[0];
        if (hit.length > 1) return null;
      }
      return exact;
    }
    app.post('/api/hr/salary-structure/import', requireAuth, empMaster, hrReady, async (req, res) => {
      try {
        const b = req.body || {};
        const effective = isoDate(b.effective_from);
        if (!effective) return res.status(400).json({ error: 'Pick the Effective from date' });
        const sheet = (Array.isArray(b.sheet) ? b.sheet : []).slice(0, 2000).map((r) => (Array.isArray(r) ? r : []));
        const txt = (v) => String(v == null ? '' : v).trim();
        const hr = sheet.findIndex((r) => r.some((c) => /^(employee\s*)?name$/i.test(txt(c))) && r.some((c) => /^basic/i.test(txt(c))));
        if (hr < 0) return res.status(400).json({ error: 'The sheet needs a Name column and a Basic Salary column in the heading row' });
        const head = sheet[hr].map(txt);
        const nameCol = head.findIndex((c) => /^(employee\s*)?name$/i.test(c));
        const totalCol = head.findIndex((c) => /^(total|gross)/i.test(c));
        const cols = {};
        for (const [key, re] of SAL_HEADS) { const i = head.findIndex((c) => re.test(c)); if (i >= 0 && !Object.values(cols).includes(i)) cols[key] = i; }
        const amt = (v) => { const n = Number(String(v == null ? '' : v).replace(/[₹,\s]/g, '')); return Number.isFinite(n) ? money(n) : 0; };
        const emps = await q(`SELECT id, name, status, emp_type FROM hr_employees ORDER BY (status = 'Active') DESC, id ASC`);
        const keys = [...EARNINGS, ...DEDUCTIONS].map((c) => c.key);
        const out = [];
        for (let i = hr + 1; i < sheet.length; i++) {
          const name = txt(sheet[i][nameCol]);
          if (!name || /^(grand\s*)?total$/i.test(name)) continue;
          const v = {}; keys.forEach((k) => { v[k] = cols[k] != null ? amt(sheet[i][cols[k]]) : 0; });
          const gross = money(EARNINGS.reduce((t, e) => t + v[e.key], 0));
          const sheetTotal = totalCol >= 0 ? amt(sheet[i][totalCol]) : null;
          const emp = matchSalaryName(name, emps);
          const cur = emp ? await structureOn(emp.id, effective) : null;
          out.push({ row: i + 1, name, employeeId: emp?.id || '', employeeName: emp?.name || '', status: emp?.status || '',
            values: v, gross, deductions: money(DEDUCTIONS.reduce((t, d) => t + v[d.key], 0)),
            sheetTotal, totalOk: sheetTotal == null || Math.abs(sheetTotal - gross) < 1,
            oldGross: cur ? grossOf(cur) : null, oldFrom: cur ? isoDate(cur.effective_from) : '',
            same: !!cur && isoDate(cur.effective_from) === effective && keys.every((k) => money(cur[k]) === v[k]) });
        }
        if (!out.length) return res.status(400).json({ error: 'No people found under the heading row' });
        const used = Object.keys(cols);
        if (!b.commit) return res.json({ effective, columns: used, rows: out });
        let saved = 0;
        for (const r of out) {
          if (!r.employeeId || r.same) continue;
          if (keys.some((k) => r.values[k] < 0)) continue;
          await pool.query(
            `INSERT INTO hr_salary_structure (id, employee_id, effective_from, ${keys.join(', ')}, remarks, created_by)
             VALUES ($1,$2,$3, ${keys.map((_, i) => '$' + (i + 4)).join(', ')}, $${keys.length + 4}, $${keys.length + 5})`,
            [rowId('SS'), r.employeeId, effective, ...keys.map((k) => r.values[k]), String(b.file_name || 'Excel upload').slice(0, 200), req.session?.user?.name || ''],
          );
          saved++;
        }
        res.json({ success: true, saved, skipped: out.length - saved, rows: out });
      } catch (e) { res.status(500).json({ error: e.message }); }
    });

    app.delete('/api/hr/salary-structure', requireAuth, requireSuperAdmin, hrReady, async (req, res) => {
      try {
        const id = String(req.query.id || '').trim();
        if (!id) return res.status(400).json({ error: 'id is required' });
        await pool.query(`DELETE FROM hr_salary_structure WHERE id = $1`, [id]);
        res.json({ success: true });
      } catch (e) { res.status(500).json({ error: e.message }); }
    });

    // What PF/ESIC/PT would be under the statutory formulas, for the form's
    // "suggest" button. Advisory only — see suggestStatutory.
    app.get('/api/hr/statutory-suggest', requireAuth, empMaster, (req, res) => {
      res.json(suggestStatutory({
        basic: req.query.basic, gross: req.query.gross, branch: req.query.branch,
      }));
    });

    /* ── Documents ────────────────────────────────────────────────── */

    app.post('/api/hr/documents', requireAuth, empMaster, hrReady, async (req, res) => {
      try {
        const b = req.body || {};
        if (!b.employeeId) return res.status(400).json({ error: 'employeeId is required' });
        const id = rowId('DOC');
        await pool.query(
          `INSERT INTO hr_documents (id, employee_id, doc_type, doc_no, url, issued_on, expires_on, remarks, uploaded_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [id, b.employeeId, b.doc_type || 'Other', b.doc_no || '', b.url || '',
           isoDate(b.issued_on), isoDate(b.expires_on), b.remarks || '', req.session?.user?.name || ''],
        );
        res.json({ success: true, id });
      } catch (e) { res.status(500).json({ error: e.message }); }
    });

    app.delete('/api/hr/documents', requireAuth, empMaster, hrReady, async (req, res) => {
      try {
        await pool.query(`DELETE FROM hr_documents WHERE id = $1`, [String(req.query.id || '')]);
        res.json({ success: true });
      } catch (e) { res.status(500).json({ error: e.message }); }
    });

    /* ── Onboarding checklist ─────────────────────────────────────── */

    // The joining formalities every new hire goes through. Seeded from one
    // default list so HR does not retype it per person; each line can then be
    // added to, renamed or dropped for that individual.
    const DEFAULT_ONBOARDING = [
      'Offer letter signed', 'Appointment letter issued', 'Documents collected (Aadhar, PAN, photos)',
      'Previous employment proof / relieving letter', 'Bank account details collected',
      'PF / UAN registration', 'ESIC registration', 'Email ID and system access created',
      'Assets issued (laptop / SIM / ID card)', 'Induction and policy briefing', 'Reporting manager introduction',
    ];

    app.post('/api/hr/onboarding', requireAuth, empMaster, hrReady, async (req, res) => {
      try {
        const b = req.body || {};
        const employeeId = String(b.employeeId || '').trim();
        if (!employeeId) return res.status(400).json({ error: 'employeeId is required' });
        if (b.seedDefaults) {
          const existing = await q(`SELECT COUNT(*) AS cnt FROM hr_onboarding WHERE employee_id = $1`, [employeeId]);
          if (Number(existing[0]?.cnt) > 0) return res.status(409).json({ error: 'Checklist already started for this employee' });
          let i = 0;
          for (const item of DEFAULT_ONBOARDING) {
            await pool.query(
              `INSERT INTO hr_onboarding (id, employee_id, item, status, sort_order) VALUES ($1,$2,$3,'pending',$4)`,
              [rowId('ONB'), employeeId, item, i++],
            );
          }
          return res.json({ success: true, seeded: DEFAULT_ONBOARDING.length });
        }
        if (!String(b.item || '').trim()) return res.status(400).json({ error: 'Checklist item is required' });
        const maxRow = await q(`SELECT MAX(sort_order) AS m FROM hr_onboarding WHERE employee_id = $1`, [employeeId]);
        const id = rowId('ONB');
        await pool.query(
          `INSERT INTO hr_onboarding (id, employee_id, item, status, due_date, owner, remarks, sort_order)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [id, employeeId, b.item, b.status || 'pending', isoDate(b.due_date), b.owner || '', b.remarks || '',
           (Number(maxRow[0]?.m) || 0) + 1],
        );
        res.json({ success: true, id });
      } catch (e) { res.status(500).json({ error: e.message }); }
    });

    app.patch('/api/hr/onboarding', requireAuth, empMaster, hrReady, async (req, res) => {
      try {
        const b = req.body || {};
        if (!b.id) return res.status(400).json({ error: 'id is required' });
        const done = b.status === 'done';
        await pool.query(
          `UPDATE hr_onboarding SET status = $1, done_on = $2, remarks = COALESCE($3, remarks) WHERE id = $4`,
          [b.status || 'pending', done ? (isoDate(b.done_on) || isoDate(new Date())) : null, b.remarks ?? null, b.id],
        );
        res.json({ success: true });
      } catch (e) { res.status(500).json({ error: e.message }); }
    });

    app.delete('/api/hr/onboarding', requireAuth, empMaster, hrReady, async (req, res) => {
      try {
        await pool.query(`DELETE FROM hr_onboarding WHERE id = $1`, [String(req.query.id || '')]);
        res.json({ success: true });
      } catch (e) { res.status(500).json({ error: e.message }); }
    });

    /* ── Exit / full & final ──────────────────────────────────────── */

    app.get('/api/hr/exits', requireAuth, empMaster, hrReady, async (req, res) => {
      try {
        const rows = await q(
          `SELECT x.*, e.name, e.designation, e.department, e.branch, e.doj
             FROM hr_exits x LEFT JOIN hr_employees e ON e.id = x.employee_id
            ORDER BY x.last_working_day DESC`);
        res.json(rows.map((r) => ({
          ...r, resign_date: isoDate(r.resign_date), last_working_day: isoDate(r.last_working_day),
          fnf_paid_on: isoDate(r.fnf_paid_on), doj: isoDate(r.doj),
        })));
      } catch (e) { res.status(500).json({ error: e.message }); }
    });

    // Recording an exit also retires the employee: status goes Inactive and
    // dol is set, which is what every headcount and payroll query keys off.
    // Doing it here means nobody can leave the two records disagreeing.
    app.post('/api/hr/exits', requireAuth, empMaster, hrReady, async (req, res) => {
      try {
        const b = req.body || {};
        const employeeId = String(b.employeeId || '').trim();
        if (!employeeId) return res.status(400).json({ error: 'employeeId is required' });
        const lwd = isoDate(b.last_working_day);
        const id = rowId('EXT');
        await pool.query(
          `INSERT INTO hr_exits (id, employee_id, resign_date, last_working_day, exit_type, reason,
                                 notice_days, notice_served, clearance, fnf_amount, fnf_status, fnf_paid_on, remarks, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
           ON CONFLICT (employee_id) DO UPDATE SET
             resign_date = $15, last_working_day = $16, exit_type = $17, reason = $18,
             notice_days = $19, notice_served = $20, clearance = $21, fnf_amount = $22,
             fnf_status = $23, fnf_paid_on = $24, remarks = $25`,
          [id, employeeId, isoDate(b.resign_date), lwd, b.exit_type || 'Resignation', b.reason || '',
           num(b.notice_days), b.notice_served ? 1 : 0, JSON.stringify(b.clearance || {}),
           money(b.fnf_amount), b.fnf_status || 'pending', isoDate(b.fnf_paid_on), b.remarks || '',
           req.session?.user?.name || '',
           isoDate(b.resign_date), lwd, b.exit_type || 'Resignation', b.reason || '',
           num(b.notice_days), b.notice_served ? 1 : 0, JSON.stringify(b.clearance || {}),
           money(b.fnf_amount), b.fnf_status || 'pending', isoDate(b.fnf_paid_on), b.remarks || ''],
        );
        if (lwd) {
          await pool.query(`UPDATE hr_employees SET dol = $1, status = $2 WHERE id = $3`,
            [lwd, lwd <= isoDate(new Date()) ? 'Inactive' : 'Active', employeeId]);
        }
        res.json({ success: true, id });
      } catch (e) { res.status(500).json({ error: e.message }); }
    });
  }

  /* ===================================================================
     Attendance
     -------------------------------------------------------------------
     Two ways in, both landing on the same one-row-per-employee-per-day
     table: staff punch themselves in from their phone (the sheet's Apps
     Script captured GPS and device, so this does too), and HR fills or
     corrects a day from the muster roll.
     =================================================================== */
  function mountAttendanceRoutes() {

    function hhmmToMinutes(hhmm) {
      const m = String(hhmm || '').match(/^(\d{1,2}):(\d{2})/);
      return m ? (+m[1]) * 60 + (+m[2]) : 0;
    }

    app.get('/api/hr/attendance/me', requireAuth, hrReady, async (req, res) => {
      try {
        const emp = await selfEmployee(req.session?.user);
        if (!emp) return res.json({ employee: null, today: null, month: [] });
        const today = istNow().slice(0, 10);
        const monthStart = today.slice(0, 8) + '01';
        const rows = (await q(
          `SELECT * FROM hr_attendance WHERE employee_id = $1 AND att_date BETWEEN $2 AND $3 ORDER BY att_date DESC`,
          [emp.id, monthStart, today],
        )).map((r) => ({ ...r, check_in: wallClock(r.check_in), check_out: wallClock(r.check_out) }));
        res.json({
          employee: { id: emp.id, name: emp.name, designation: emp.designation, branch: emp.branch },
          today: rows.find((r) => isoDate(r.att_date) === today) || null,
          month: rows.map((r) => ({ ...r, att_date: isoDate(r.att_date) })),
          settings: await getSettings(),
        });
      } catch (e) { res.status(500).json({ error: e.message }); }
    });

    // Punch in / out. The first punch of the day creates the row and decides
    // the late mark against the shift start plus its grace; the last punch
    // closes it and fills in the hours worked.
    app.post('/api/hr/attendance/punch', requireAuth, hrReady, async (req, res) => {
      try {
        const b = req.body || {};
        const user = req.session?.user;
        const emp = await selfEmployee(user);
        if (!emp) return res.status(400).json({ error: 'No employee record is linked to your login — ask HR to link it.' });
        const s = await getSettings();
        // India time, the zone the biometric rows are in — the server's own
        // clock is UTC, which stamped app punches 5:30 early and judged late
        // against the wrong hour.
        const stamp = istNow();
        const today = stamp.slice(0, 10);
        const device = String(req.headers['user-agent'] || '').slice(0, 250);
        const existing = (await q(`SELECT * FROM hr_attendance WHERE employee_id = $1 AND att_date = $2`, [emp.id, today]))[0];

        if (String(b.type || 'in') === 'out') {
          if (!existing) return res.status(400).json({ error: 'You have not checked in today' });
          const inAt = wallClock(existing.check_in);
          const hours = inAt ? Math.max(0, Math.round(((wallMs(stamp) - wallMs(inAt)) / 3600000) * 100) / 100) : 0;
          await pool.query(
            `UPDATE hr_attendance SET check_out = $1, out_lat = $2, out_lon = $3, working_hours = $4 WHERE id = $5`,
            [stamp, String(b.lat || ''), String(b.lon || ''), hours, existing.id],
          );
          return res.json({ success: true, action: 'out', workingHours: hours });
        }

        if (existing && existing.check_in) return res.status(409).json({ error: 'Already checked in today' });
        const lateAfter = hhmmToMinutes(s.hr_shift_start) + num(s.hr_grace_minutes);
        const late = hhmmToMinutes(stamp.slice(11, 16)) > lateAfter ? 1 : 0;
        if (existing) {
          await pool.query(
            `UPDATE hr_attendance SET check_in = $1, in_lat = $2, in_lon = $3, device = $4, late_mark = $5, status = $6 WHERE id = $7`,
            [stamp, String(b.lat || ''), String(b.lon || ''), device, late, b.status || 'Present', existing.id],
          );
        } else {
          await pool.query(
            `INSERT INTO hr_attendance (id, employee_id, att_date, check_in, in_lat, in_lon, device, late_mark, status, marked_by)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
            [rowId('ATT'), emp.id, today, stamp, String(b.lat || ''), String(b.lon || ''), device, late,
             b.status || 'Present', 'self'],
          );
        }
        res.json({ success: true, action: 'in', late: !!late });
      } catch (e) { res.status(500).json({ error: e.message }); }
    });

    /* The muster roll: one row per employee, one cell per day of the month.
       Approved leaves and the holiday calendar are folded in on read rather
       than written as attendance rows, so a leave approved after the fact
       still shows correctly and nothing has to be back-filled. */
    app.get('/api/hr/attendance', requireAuth, requireAdmin, hrReady, async (req, res) => {
      try {
        const now = new Date();
        const year = Number(req.query.year) || now.getFullYear();
        const month = Number(req.query.month) || (now.getMonth() + 1);
        const branch = req.query.branch && req.query.branch !== 'All' ? req.query.branch : null;
        const from = `${year}-${pad(month, 2)}-01`;
        const to = `${year}-${pad(month, 2)}-${pad(daysInMonth(year, month), 2)}`;
        const s = await getSettings();
        const offs = new Set(String(s.hr_week_off || '').split(',').map((x) => x.trim()).filter(Boolean));

        // Management (the Directors tab, DIR001…) does not keep attendance —
        // a month of red A's against Paresh Sir and the rest helped nobody.
        const emps = await q(
          `SELECT id, name, designation, department, branch, doj, dol, status FROM hr_employees
            WHERE (dol IS NULL OR dol >= $1) AND (doj IS NULL OR doj <= $2) ${branch ? 'AND branch = $3' : ''}
              AND ${NOT_MANAGEMENT}
            ORDER BY id ASC`,
          branch ? [from, to, branch] : [from, to],
        );
        const ids = emps.map((e) => e.id);
        const att = ids.length ? await q(
          `SELECT * FROM hr_attendance WHERE att_date BETWEEN $1 AND $2`, [from, to]) : [];
        const leaves = await q(
          `SELECT employee_id, leave_type, from_date, to_date, half_day, status FROM leaves
            WHERE status = 'Approved' AND employee_id IS NOT NULL AND to_date >= $1 AND from_date <= $2`,
          [from, to],
        ).catch(() => []);
        const hols = await q(`SELECT date, name, branch FROM holidays WHERE date BETWEEN $1 AND $2`, [from, to]).catch(() => []);

        const holByDate = {};
        for (const h of hols) holByDate[isoDate(h.date)] = { name: h.name, branch: h.branch || 'All' };
        const attByKey = {};
        for (const a of att) attByKey[a.employee_id + '|' + isoDate(a.att_date)] = a;
        const leaveByKey = {};
        for (const l of leaves) {
          for (const d of dateRange(isoDate(l.from_date), isoDate(l.to_date))) {
            if (d >= from && d <= to) leaveByKey[l.employee_id + '|' + d] = l.leave_type || 'CL';
          }
        }

        const days = dateRange(from, to);
        const rows = emps.map((e) => {
          const cells = days.map((d) => {
            const a = attByKey[e.id + '|' + d];
            if (a) return { date: d, status: a.status, in: wallClock(a.check_in), out: wallClock(a.check_out), late: !!a.late_mark, hours: num(a.working_hours), id: a.id };
            const lv = leaveByKey[e.id + '|' + d];
            if (lv) return { date: d, status: 'Leave', leaveType: lv };
            const hol = holByDate[d];
            if (hol && (hol.branch === 'All' || hol.branch === e.branch)) return { date: d, status: 'Holiday', name: hol.name };
            if (offs.has(String(new Date(d + 'T00:00:00Z').getUTCDay()))) return { date: d, status: 'Week Off' };
            const joined = !e.doj || isoDate(e.doj) <= d;
            const left = e.dol && isoDate(e.dol) < d;
            if (!joined || left) return { date: d, status: '' };
            if (d > isoDate(new Date())) return { date: d, status: '' };
            return { date: d, status: 'Absent' };
          });
          const tally = { Present: 0, Absent: 0, 'Half Day': 0, Leave: 0, Holiday: 0, 'Week Off': 0, Remote: 0, late: 0 };
          for (const c of cells) {
            if (c.status && tally[c.status] !== undefined) tally[c.status] += 1;
            if (c.late) tally.late += 1;
          }
          return { ...e, doj: isoDate(e.doj), dol: isoDate(e.dol), cells, tally };
        });
        res.json({ year, month, from, to, days, rows, holidays: holByDate });
      } catch (e) { res.status(500).json({ error: e.message }); }
    });

    // HR marking or correcting a day. Accepts one row or a whole day's worth,
    // and upserts on (employee, date) so re-marking is always safe.
    app.post('/api/hr/attendance', requireAuth, requireAdmin, hrReady, async (req, res) => {
      try {
        const b = req.body || {};
        const marks = Array.isArray(b.marks) ? b.marks : [b];
        const by = req.session?.user?.name || '';
        let saved = 0;
        for (const m of marks) {
          if (await upsertAttendance(m, by)) saved += 1;
        }
        res.json({ success: true, saved });
      } catch (e) { res.status(500).json({ error: e.message }); }
    });

    // One day for one employee, upserted on (employee, date). Shared by
    // marking, the muster cell editor and the CSV upload.
    async function upsertAttendance(m, by) {
      const employeeId = String(m.employeeId || m.employee_id || '').trim();
      const date = isoDate(m.date || m.att_date);
      if (!employeeId || !date) return false;
      const status = ATT_STATUS[m.status] ? m.status : 'Present';
      const checkIn  = m.check_in  ? `${date} ${String(m.check_in).slice(0, 5)}:00`  : null;
      const checkOut = m.check_out ? `${date} ${String(m.check_out).slice(0, 5)}:00` : null;
      let hours = num(m.working_hours);
      if (!hours && checkIn && checkOut) {
        hours = Math.max(0, Math.round(((new Date(checkOut) - new Date(checkIn)) / 3600000) * 100) / 100);
      }
      await pool.query(
        `INSERT INTO hr_attendance (id, employee_id, att_date, check_in, check_out, working_hours, late_mark, status, notes, marked_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         ON CONFLICT (employee_id, att_date) DO UPDATE SET
           check_in = $11, check_out = $12, working_hours = $13, late_mark = $14, status = $15, notes = $16, marked_by = $17`,
        [rowId('ATT'), employeeId, date, checkIn, checkOut, hours, m.late_mark ? 1 : 0, status, m.notes || '', by,
         checkIn, checkOut, hours, m.late_mark ? 1 : 0, status, m.notes || '', by],
      );
      return true;
    }

    /* CSV upload of a month's attendance. Two layouts are read:
         grid — Code, Name, then one column per day (1–31) holding the muster
                roll's short codes; exactly what Muster Roll → Export CSV
                writes, so export → fill in → upload round-trips. The month
                comes from the request, since the sheet does not carry it.
         rows — one line per employee per day: Code/Name, Date, Status and
                optionally In, Out, Notes (a biometric export, typically).
       dryRun (the default) validates and reports without writing anything;
       the page shows that preview and only then sends dryRun: false. Rows
       with problems are reported and left out — the rest still import. */
    app.post('/api/hr/attendance/import', requireAuth, requireAdmin, hrReady, async (req, res) => {
      try {
        const b = req.body || {};
        const dryRun = b.dryRun !== false;
        const header = (Array.isArray(b.header) ? b.header : []).map(csvKey);
        const lines = Array.isArray(b.rows) ? b.rows : [];
        if (!header.length || !lines.length) return res.status(400).json({ error: 'The file has no rows under its header line' });
        if (lines.length > 5000) return res.status(400).json({ error: 'Upload at most 5,000 lines at a time' });

        const col = (...names) => header.findIndex((h) => names.includes(h));
        const cCode = col('code', 'empcode', 'employeecode', 'employeeid', 'empid', 'id', 'employeeno', 'empno');
        const cName = col('name', 'employeename', 'employee', 'empname');
        if (cCode < 0 && cName < 0) return res.status(400).json({ error: 'The file needs an Employee Code (or Name) column' });
        const cDate = col('date', 'attdate', 'attendancedate');
        const cStatus = col('status', 'attendance', 'mark');
        const cIn = col('in', 'checkin', 'intime', 'timein', 'punchin');
        const cOut = col('out', 'checkout', 'outtime', 'timeout', 'punchout');
        const cNotes = col('notes', 'note', 'remarks', 'remark');
        const dayCols = header.map((h, i) => (/^\d{1,2}$/.test(h) && +h >= 1 && +h <= 31 ? { i, day: +h } : null)).filter(Boolean);
        const format = cDate >= 0 ? 'rows' : (dayCols.length ? 'grid' : '');
        if (!format) {
          return res.status(400).json({ error: 'Could not read the layout — the file needs either a Date column, or day columns 1–31 like the Muster Roll export.' });
        }
        if (format === 'rows' && cStatus < 0) return res.status(400).json({ error: 'The file has a Date column but no Status column' });
        const month = Number(b.month), year = Number(b.year);
        if (format === 'grid' && !(month >= 1 && month <= 12 && year >= 2000)) {
          return res.status(400).json({ error: 'Pick the month this sheet is for' });
        }

        const emps = await q(`SELECT id, name, doj, dol FROM hr_employees`);
        const closed = await finalisedMonths();
        const s = await getSettings();
        const lateAfter = hhmmToMinutes(s.hr_shift_start) + num(s.hr_grace_minutes);
        const today = isoDate(new Date());
        const errors = [], warnings = [];
        const marks = new Map();        // employee|date → mark
        let skipped = 0;
        const closedHit = new Set();

        const add = (rowNo, emp, date, status, extra = {}) => {
          const doj = isoDate(emp.doj), dol = isoDate(emp.dol);
          if (date > today) return errors.push({ row: rowNo, message: `${emp.id} ${date}: a future date cannot be marked` });
          if (doj && date < doj) return errors.push({ row: rowNo, message: `${emp.id} ${date}: before ${emp.name} joined (${doj})` });
          if (dol && date > dol) return errors.push({ row: rowNo, message: `${emp.id} ${date}: after ${emp.name} left (${dol})` });
          const ym = date.slice(0, 7);
          if (closed.has(ym) && !closedHit.has(ym)) {
            closedHit.add(ym);
            warnings.push({ row: rowNo, message: `${ym} payroll is already finalised — its payslips will not change unless the month is reopened and regenerated` });
          }
          const key = emp.id + '|' + date;
          if (marks.has(key)) warnings.push({ row: rowNo, message: `${emp.id} ${date} appears twice — row ${rowNo} wins over row ${marks.get(key).row}` });
          marks.set(key, { row: rowNo, employeeId: emp.id, date, status, ...extra });
        };

        lines.forEach((line, idx) => {
          const rowNo = idx + 2;   // line 1 is the header
          if (!Array.isArray(line) || !line.some((v) => String(v ?? '').trim())) return;
          const cell = (i) => (i >= 0 ? String(line[i] ?? '').trim() : '');
          if (format === 'rows' && !cell(cDate) && !cell(cStatus)) return;
          const who = csvEmployee(cell(cCode), cell(cName), emps);
          if (!who.emp) {
            if (format === 'grid' && !dayCols.some((d) => cell(d.i))) return;   // a blank template line
            return errors.push({ row: rowNo, message: who.error });
          }
          const emp = who.emp;

          if (format === 'grid') {
            for (const d of dayCols) {
              const raw = cell(d.i);
              if (!raw) continue;
              if (d.day > daysInMonth(year, month)) { errors.push({ row: rowNo, message: `Day ${d.day} does not exist in ${MONTHS[month - 1]} ${year}` }); continue; }
              const status = ATT_CSV_ALIASES[csvKey(raw)];
              if (!status) { errors.push({ row: rowNo, message: `${emp.id} day ${d.day}: "${raw}" is not a status (use P, A, H, R, L, WO, HO)` }); continue; }
              // Week-offs and holidays come from the settings and the holiday
              // calendar; writing them as rows would freeze today's calendar
              // into the muster for good.
              if (status === 'Week Off' || status === 'Holiday') { skipped += 1; continue; }
              add(rowNo, emp, `${year}-${pad(month, 2)}-${pad(d.day, 2)}`, status);
            }
            return;
          }

          const date = csvDate(cell(cDate));
          if (!date) return errors.push({ row: rowNo, message: `${emp.id}: "${cell(cDate)}" is not a date (use DD-MM-YYYY)` });
          const status = ATT_CSV_ALIASES[csvKey(cell(cStatus))];
          if (!status) return errors.push({ row: rowNo, message: `${emp.id} ${date}: "${cell(cStatus)}" is not a status (use P, A, H, R, L, WO, HO)` });
          const tin = csvTime(cell(cIn)), tout = csvTime(cell(cOut));
          if (tin === null || tout === null) return errors.push({ row: rowNo, message: `${emp.id} ${date}: unreadable time "${tin === null ? cell(cIn) : cell(cOut)}"` });
          add(rowNo, emp, date, status, {
            check_in: tin, check_out: tout, notes: cell(cNotes).slice(0, 255),
            late_mark: tin && hhmmToMinutes(tin) > lateAfter ? 1 : 0,
          });
        });

        /* An "L" with an approved leave behind it is already on the muster —
           nothing to write. One without is written (HR said so) but flagged:
           it is paid and neither docks a balance nor counts as loss of pay. */
        const leaveMarks = [...marks.values()].filter((m) => m.status === 'Leave');
        if (leaveMarks.length) {
          const dates = leaveMarks.map((m) => m.date).sort();
          const approved = await q(
            `SELECT employee_id, from_date, to_date FROM leaves
              WHERE status = 'Approved' AND employee_id IS NOT NULL AND to_date >= $1 AND from_date <= $2`,
            [dates[0], dates[dates.length - 1]],
          ).catch(() => []);
          const covered = new Set();
          for (const l of approved) for (const d of dateRange(isoDate(l.from_date), isoDate(l.to_date))) covered.add(l.employee_id + '|' + d);
          for (const m of leaveMarks) {
            const key = m.employeeId + '|' + m.date;
            if (covered.has(key)) { marks.delete(key); skipped += 1; continue; }
            warnings.push({ row: m.row, message: `${m.employeeId} ${m.date}: marked Leave but no approved leave exists — it will be paid without touching the leave balance. Upload it through the Leave CSV to deduct it.` });
          }
        }

        const summary = {};
        for (const m of marks.values()) summary[m.status] = (summary[m.status] || 0) + 1;
        let saved = 0;
        if (!dryRun) {
          const by = (req.session?.user?.name || '') + ' (CSV)';
          for (const m of marks.values()) if (await upsertAttendance(m, by)) saved += 1;
        }
        res.json({
          dryRun, format, ready: marks.size, saved, skipped, summary,
          employees: new Set([...marks.values()].map((m) => m.employeeId)).size,
          errors: errors.slice(0, 300), errorCount: errors.length,
          warnings: warnings.slice(0, 300), warningCount: warnings.length,
        });
      } catch (e) { res.status(500).json({ error: e.message }); }
    });

    /* Live feed from the eSSL biometric machines. The eSSL database is a SQL
       Server on the office PC. Two ways in, same processing:
         pull — ESSL_SQL_HOST is set: the ERP itself connects to that SQL
                Server by IP (office public IP, port forwarded, firewall
                limited to this server) every ESSL_POLL_MINUTES.
         push — the office PC can't be reached from outside: an agent there
                (tools/essl-sync/essl-sync.ps1) posts the punches here, with
                a shared key (BIOMETRIC_SYNC_KEY) instead of a login.
       Either way every punch of a short window (today and yesterday, by
       default) is processed each time, so a missed run or a repeated one
       changes nothing: the day's first punch is In, the last is Out,
       recomputed from scratch. A day HR marked by hand keeps its status —
       the machine only fills in times that are still blank there. */
    const BIO_BY = 'Biometric';
    // The push key: BIOMETRIC_SYNC_KEY in the env, or else the one an Admin
    // pasted on the muster roll (app_config), so setting it up needs no
    // access to the server.
    async function bioSyncKey() {
      if (process.env.BIOMETRIC_SYNC_KEY) return String(process.env.BIOMETRIC_SYNC_KEY);
      const row = (await q(`SELECT "value" FROM app_config WHERE "key" = $1`, ['hr_bio_sync_key']).catch(() => []))[0];
      return String((row && row.value) || '');
    }
    function bioKeyOk(req, want) {
      const got = String(req.headers['x-sync-key'] || '');
      if (want.length < 16 || !got) return false;
      const a = Buffer.from(want), b = Buffer.from(got);
      return a.length === b.length && require('crypto').timingSafeEqual(a, b);
    }
    const bioCode = (v) => String(v ?? '').trim().replace(/^0+(?=\d)/, '').toLowerCase();
    // DATETIME columns come back as a Date from the driver, or a string from
    // the JSON store — either way compare them as 'YYYY-MM-DD HH:MM:SS'.
    const stampOf = (v) => {
      if (!v) return null;
      if (v instanceof Date) return `${isoDate(v)} ${pad(v.getHours(), 2)}:${pad(v.getMinutes(), 2)}:${pad(v.getSeconds(), 2)}`;
      return String(v).replace('T', ' ').slice(0, 19);
    };

    // punches: [{ code, name, time: 'YYYY-MM-DD HH:MM:SS' }] → muster rows.
    async function ingestPunches(punches, source) {
      const emps = await q(`SELECT id, name, bio_code, doj, dol FROM hr_employees`);
      const byBio = new Map(), byId = new Map();
      for (const e of emps) {
        if (e.bio_code) byBio.set(bioCode(e.bio_code), e);
        byId.set(String(e.id).toLowerCase(), e);
      }
      const unmatched = new Map();
      const days = new Map();           // employee|date → { emp, date, first, last, n }
      let bad = 0;
      for (const p of punches) {
        const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(:\d{2})?/.exec(String(p.time || '').trim());
        if (!m) { bad += 1; continue; }
        const code = String(p.code ?? '').trim();
        let emp = (code && (byBio.get(bioCode(code)) || byId.get(code.toLowerCase()))) || null;
        if (!emp && p.name) emp = csvEmployee('', p.name, emps).emp || null;
        if (!emp) {
          const k = code || String(p.name || '');
          const u = unmatched.get(k) || { code, name: String(p.name || ''), punches: 0 };
          u.punches += 1;
          unmatched.set(k, u);
          continue;
        }
        const date = m[1], hms = m[2] + (m[3] || ':00');
        const key = emp.id + '|' + date;
        const d = days.get(key) || { emp, date, first: hms, last: hms, n: 0 };
        if (hms < d.first) d.first = hms;
        if (hms > d.last) d.last = hms;
        d.n += 1;
        days.set(key, d);
      }

      const s = await getSettings();
      const lateAfter = hhmmToMinutes(s.hr_shift_start) + num(s.hr_grace_minutes);
      const closed = await finalisedMonths();
      const list = [...days.values()];
      const dates = list.map((d) => d.date).sort();
      const existing = dates.length ? await q(
        `SELECT * FROM hr_attendance WHERE att_date BETWEEN $1 AND $2`, [dates[0], dates[dates.length - 1]]) : [];
      const exByKey = {};
      for (const a of existing) exByKey[a.employee_id + '|' + isoDate(a.att_date)] = a;

      let created = 0, updated = 0, unchanged = 0, kept = 0, closedDays = 0, outside = 0;
      for (const d of list) {
        const doj = isoDate(d.emp.doj), dol = isoDate(d.emp.dol);
        if ((doj && d.date < doj) || (dol && d.date > dol)) { outside += 1; continue; }
        // A finalised month's payslips are out; reopen it to take machine data.
        if (closed.has(d.date.slice(0, 7))) { closedDays += 1; continue; }
        const inAt = `${d.date} ${d.first}`;
        const outAt = d.last !== d.first ? `${d.date} ${d.last}` : null;
        const hours = outAt ? Math.round(((new Date(outAt.replace(' ', 'T')) - new Date(inAt.replace(' ', 'T'))) / 3600000) * 100) / 100 : 0;
        const late = hhmmToMinutes(d.first.slice(0, 5)) > lateAfter ? 1 : 0;
        const ex = exByKey[d.emp.id + '|' + d.date];

        if (!ex) {
          await pool.query(
            `INSERT INTO hr_attendance (id, employee_id, att_date, check_in, check_out, working_hours, late_mark, status, device, marked_by)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
            [rowId('ATT'), d.emp.id, d.date, inAt, outAt, hours, late, 'Present', 'eSSL', BIO_BY],
          );
          created += 1;
        } else if (ex.marked_by === BIO_BY) {
          if (stampOf(ex.check_in) === inAt && stampOf(ex.check_out) === outAt) { unchanged += 1; continue; }
          await pool.query(
            `UPDATE hr_attendance SET check_in = $1, check_out = $2, working_hours = $3, late_mark = $4 WHERE id = $5`,
            [inAt, outAt, hours, late, ex.id],
          );
          updated += 1;
        } else if (!ex.check_in && !ex.check_out) {
          // Marked by HR, a CSV or the web punch: their status stands; only
          // blank times are filled from the machine.
          await pool.query(
            `UPDATE hr_attendance SET check_in = $1, check_out = $2, working_hours = $3 WHERE id = $4`,
            [inAt, outAt, hours, ex.id],
          );
          updated += 1;
        } else kept += 1;
      }

      const result = {
        at: new Date().toISOString(), source: String(source || '').slice(0, 80),
        punches: punches.length, days: list.length, created, updated, unchanged, kept, closedDays, outside, bad,
        unmatched: [...unmatched.values()].sort((x, y) => y.punches - x.punches).slice(0, 100),
      };
      await setSetting('hr_bio_last_sync', JSON.stringify(result)).catch(() => {});
      return result;
    }

    /* ── Pull: read the eSSL SQL Server directly ──────────────────────
       ESSL_SQL_HOST       office public IP (or DNS name)
       ESSL_SQL_PORT       fixed TCP port of the instance (default 1433), or
       ESSL_SQL_INSTANCE   instance name (SQLEXPRESS) when it runs on a dynamic
                           port behind SQL Browser — UDP 1434 must be open too
       ESSL_SQL_USER / ESSL_SQL_PASSWORD / ESSL_SQL_DB (etimetracklite1)
       ESSL_POLL_MINUTES (5), ESSL_SYNC_DAYS (2) */
    const esslPullOn = () => !!process.env.ESSL_SQL_HOST;
    async function pullEssl(daysBack) {
      const mssql = require('mssql');
      const env = process.env;
      const options = { encrypt: true, trustServerCertificate: true };
      const cfg = {
        server: env.ESSL_SQL_HOST, user: env.ESSL_SQL_USER, password: env.ESSL_SQL_PASSWORD,
        database: env.ESSL_SQL_DB || 'etimetracklite1', options,
        connectionTimeout: 15000, requestTimeout: 60000, pool: { max: 1, min: 0 },
      };
      // A port and an instance name are exclusive in the driver: a fixed port wins.
      if (env.ESSL_SQL_PORT || !env.ESSL_SQL_INSTANCE) cfg.port = Number(env.ESSL_SQL_PORT) || 1433;
      else options.instanceName = env.ESSL_SQL_INSTANCE;

      const days = Math.max(1, Math.min(62, Number(daysBack) || Number(env.ESSL_SYNC_DAYS) || 2));
      const start = new Date();
      start.setDate(start.getDate() - days);   // one day spare: this server's clock may be UTC, the machines' IST
      const from = `${isoDate(start)} 00:00:00`;

      const cp = await new mssql.ConnectionPool(cfg).connect();
      try {
        const hasCol = async (table, col) => (await cp.request().input('t', table).input('c', col)
          .query(`SELECT 1 AS x FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = @t AND COLUMN_NAME = @c`)).recordset.length > 0;
        const codeCol = (await hasCol('Employees', 'EmployeeCodeInDevice')) ? 'EmployeeCodeInDevice' : 'EmployeeCode';
        const punches = [];
        for (let m = new Date(start.getFullYear(), start.getMonth(), 1); m <= new Date(); m.setMonth(m.getMonth() + 1)) {
          const tbl = `DeviceLogs_${m.getMonth() + 1}_${m.getFullYear()}`;
          const ok = (await cp.request().input('t', tbl).query(`SELECT OBJECT_ID(@t) AS id`)).recordset[0].id;
          if (!ok) continue;
          const rows = (await cp.request().input('from', mssql.VarChar(19), from).query(
            `SELECT CAST(L.UserId AS varchar(50)) AS code, CONVERT(varchar(19), L.LogDate, 120) AS time, E.EmployeeName AS name
               FROM [${tbl}] L
               LEFT JOIN Employees E ON CAST(E.${codeCol} AS varchar(50)) = CAST(L.UserId AS varchar(50))
              WHERE L.LogDate >= CONVERT(datetime, @from, 120)`)).recordset;
          for (const r of rows) punches.push({ code: r.code, name: r.name || '', time: r.time });
        }
        return punches;
      } finally { await cp.close().catch(() => {}); }
    }

    let _pulling = null;
    function runEsslPull(daysBack) {
      if (_pulling) return _pulling;      // one at a time; a click during a timer run shares it
      _pulling = (async () => {
        try {
          await new Promise((resolve) => hrReady(null, null, resolve));
          const result = await ingestPunches(await pullEssl(daysBack), 'SQL ' + process.env.ESSL_SQL_HOST);
          await setSetting('hr_bio_pull_error', '').catch(() => {});
          return result;
        } catch (e) {
          await setSetting('hr_bio_pull_error', JSON.stringify({ at: new Date().toISOString(), message: e.message })).catch(() => {});
          throw e;
        } finally { _pulling = null; }
      })();
      return _pulling;
    }
    if (esslPullOn()) {
      const every = Math.max(1, Number(process.env.ESSL_POLL_MINUTES) || 5) * 60 * 1000;
      const tick = () => runEsslPull().catch((e) => console.error('[essl] pull failed:', e.message));
      setTimeout(tick, 20 * 1000).unref?.();
      setInterval(tick, every).unref?.();
    }

    app.post('/api/hr/attendance/biometric', hrReady, async (req, res) => {
      try {
        const want = await bioSyncKey();
        if (!want) return res.status(503).json({ error: 'No sync key is set — HR → Attendance → Muster Roll → Sync key' });
        if (!bioKeyOk(req, want)) return res.status(401).json({ error: 'Bad sync key' });
        const b = req.body || {};
        const punches = Array.isArray(b.punches) ? b.punches : [];
        if (punches.length > 50000) return res.status(400).json({ error: 'Send at most 50,000 punches at a time' });
        res.json({ success: true, ...(await ingestPunches(punches, b.source)) });
      } catch (e) { res.status(500).json({ error: e.message }); }
    });

    // "Sync now" from the muster roll, or a backfill: { days: 31 }.
    app.post('/api/hr/attendance/biometric/pull', requireAuth, requireAdmin, hrReady, async (req, res) => {
      try {
        if (!esslPullOn()) return res.status(400).json({ error: 'Direct pull is not set up (ESSL_SQL_HOST is blank)' });
        res.json({ success: true, ...(await runEsslPull(req.body?.days)) });
      } catch (e) { res.status(502).json({ error: 'Could not read the eSSL database: ' + e.message }); }
    });

    app.post('/api/hr/attendance/biometric/key', requireAuth, requireAdmin, hrReady, async (req, res) => {
      try {
        if (process.env.BIOMETRIC_SYNC_KEY) return res.status(400).json({ error: 'The key is fixed in the server settings (BIOMETRIC_SYNC_KEY)' });
        const key = String(req.body?.key || '').trim();
        if (!/^[A-Za-z0-9_-]{16,128}$/.test(key)) return res.status(400).json({ error: 'Paste the syncKey value from essl-sync.config.json on the office PC' });
        await setSetting('hr_bio_sync_key', key);
        res.json({ success: true });
      } catch (e) { res.status(500).json({ error: e.message }); }
    });

    // Last sync, for the strip above the muster roll.
    app.get('/api/hr/attendance/biometric', requireAuth, requireAdmin, hrReady, async (req, res) => {
      try {
        const keySet = !!(await bioSyncKey());
        const rows = await q(`SELECT "key", "value" FROM app_config WHERE "key" IN ($1, $2)`, ['hr_bio_last_sync', 'hr_bio_pull_error']).catch(() => []);
        const val = (k) => { try { const r = rows.find((x) => x.key === k); return r && r.value ? JSON.parse(r.value) : null; } catch { return null; } };
        res.json({
          configured: esslPullOn() || keySet,
          mode: esslPullOn() ? 'pull' : 'push',
          keyEditable: !process.env.BIOMETRIC_SYNC_KEY,
          last: val('hr_bio_last_sync'),
          error: esslPullOn() ? val('hr_bio_pull_error') : null,
        });
      } catch (e) { res.status(500).json({ error: e.message }); }
    });

    app.delete('/api/hr/attendance', requireAuth, requireAdmin, hrReady, async (req, res) => {
      try {
        const { id, employeeId, date } = req.query;
        if (id) await pool.query(`DELETE FROM hr_attendance WHERE id = $1`, [String(id)]);
        else if (employeeId && date) await pool.query(`DELETE FROM hr_attendance WHERE employee_id = $1 AND att_date = $2`, [String(employeeId), isoDate(date)]);
        else return res.status(400).json({ error: 'id, or employeeId and date, is required' });
        res.json({ success: true });
      } catch (e) { res.status(500).json({ error: e.message }); }
    });
  }

  /* ===================================================================
     Leave and the holiday calendar
     -------------------------------------------------------------------
     Requests live in the same `leaves` table the older Leave Tracker page
     writes to — extended, not replaced — so both screens show one truth.
     What the HRMS adds is the leave type, half days, a running balance and
     the balance-after figure that the sheet recorded per request.
     =================================================================== */
  function mountLeaveRoutes() {

    const yearOf = leaveYearOf;

    /* What was left after each leave, in leave-date order: the newest approved
       leave of a type shows today's balance, and each older one adds back the
       days taken after it. Worked out from the whole approved history, not
       the rows being sent — an approver's list holds only part of it. The
       figure stored at approval is not used: it follows the order leaves were
       approved in, and is blank on the older rows. Pending rows get today's. */
    async function addBalanceLeft(rows) {
      const ids = [...new Set(rows.map((r) => r.employee_id).filter(Boolean))];
      if (!ids.length) return rows;
      const years = rows.map((r) => yearOf(r.from_date));
      const lo = Math.min(...years), hi = Math.max(...years);
      const marks = ids.map((_, i) => `$${i + 3}`).join(',');
      const [types, stored, taken] = await Promise.all([
        leaveTypes(),
        q(`SELECT * FROM hr_leave_balances WHERE year >= $1 AND year <= $2 AND employee_id IN (${marks})`, [lo, hi, ...ids]),
        q(`SELECT id, employee_id, leave_type, from_date, total_days FROM leaves
            WHERE LOWER(status) = 'approved' AND from_date >= $1 AND from_date <= $2 AND employee_id IN (${marks})`,
          [leaveYearFrom(lo), leaveYearTo(hi), ...ids]),
      ]);
      const keyOf = (emp, year, code) => `${emp}|${year}|${code}`;
      const bal = new Map(stored.map((s) => [keyOf(s.employee_id, Number(s.year), s.type_code), s]));
      const groups = new Map();
      for (const t of taken) {
        const from = isoDate(t.from_date);
        const k = keyOf(t.employee_id, yearOf(from), t.leave_type || 'CL');
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k).push({ id: String(t.id), from, days: num(t.total_days) });
      }
      const later = new Map();   // leave id → days of the same type taken after it
      for (const list of groups.values()) {
        list.sort((a, b) => b.from.localeCompare(a.from) || b.id.localeCompare(a.id));
        let sum = 0;
        for (const t of list) { later.set(t.id, sum); sum += t.days; }
      }
      return rows.map((r) => {
        const code = r.leave_type || 'CL';
        const approved = /^approved$/i.test(r.status || '');
        if (!r.employee_id || code === 'LWP' || !(approved || /pending/i.test(r.status || ''))) return r;
        const b = bal.get(keyOf(r.employee_id, yearOf(r.from_date), code))
          // A past year with no balance on file is unknown, not a full quota.
          || yearOf(r.from_date) >= leaveYearNow() && { opening: 0, accrued: num(types.find((t) => t.code === code)?.annual_quota), used: 0 };
        const after = approved ? (later.get(String(r.id)) || 0) : 0;
        if (!b) return r;
        return { ...r, balance_quota: money(num(b.opening) + num(b.accrued)),
          balance_left: money(balanceOf(b) + after), balance_used: money(num(b.used) - after) };
      });
    }
    // The list must still open if the balances cannot be worked out.
    const withBalanceLeft = (rows) => addBalanceLeft(rows).catch((e) => {
      console.error('[hrms] leave balances for the list failed:', e.message);
      return rows;
    });

    /* Leave reasons are personal — illness, bereavement, family trouble. An
       Admin or HOD sees the whole company because approving is their job;
       everyone else sees only their own requests, whatever they ask for.
       The scope is applied here rather than in the page, so hiding a filter
       in the UI is never what is actually protecting anybody. */
    app.get('/api/hr/leaves', requireAuth, hrReady, async (req, res) => {
      try {
        const where = [];
        const params = [];
        const user = req.session?.user;

        /* forApprover=me is the Approvals page asking for the requests this
           person has to decide — never their own, which they cannot approve. */
        if (String(req.query.forApprover || '') === 'me') {
          params.push(user?.name || NO_MATCH);
          params.push(user?.email || NO_MATCH);
          params.push(user?.name || NO_MATCH);
          params.push(user?.email || NO_MATCH);
          params.push(user?.id || NO_MATCH);
          where.push(`(LOWER(l.approver_name) = LOWER($${params.length - 4})`
            + ` OR LOWER(l.approver_email) = LOWER($${params.length - 3})`
            + ` OR LOWER(l.substitute_name) = LOWER($${params.length - 2})`
            + ` OR LOWER(l.substitute_email) = LOWER($${params.length - 1}))`
            + ` AND (l.user_id IS NULL OR l.user_id <> $${params.length})`);
        } else if (!(ctx.isSuperAdminUser && ctx.isSuperAdminUser(user))) {
          /* Their own requests, plus anything naming them as the approver —
             and NOBODY else's. This used to except every Admin/HOD, but all
             seven approvers here carry the Admin role, so each of them saw —
             and could decide — the whole company's queue. Management's
             instruction: a request is visible to its applicant and its
             current approver, and to the owner login alone beyond that. */
          const me = await selfEmployee(user);
          params.push(me?.id || NO_MATCH);
          params.push(user?.id || NO_MATCH);
          params.push(user?.name || NO_MATCH);
          params.push(user?.email || NO_MATCH);
          params.push(user?.name || NO_MATCH);
          params.push(user?.email || NO_MATCH);
          where.push(`(l.employee_id = $${params.length - 5} OR l.user_id = $${params.length - 4}`
            + ` OR LOWER(l.approver_name) = LOWER($${params.length - 3})`
            + ` OR LOWER(l.approver_email) = LOWER($${params.length - 2})`
            + ` OR LOWER(l.substitute_name) = LOWER($${params.length - 1})`
            + ` OR LOWER(l.substitute_email) = LOWER($${params.length}))`);
        } else if (req.query.employeeId) {
          params.push(req.query.employeeId);
          where.push(`l.employee_id = $${params.length}`);
        }
        if (req.query.status && req.query.status !== 'All') { params.push(req.query.status); where.push(`l.status = $${params.length}`); }
        if (req.query.year) {
          params.push(leaveYearFrom(Number(req.query.year))); const a = params.length;
          params.push(leaveYearTo(Number(req.query.year))); const b = params.length;
          where.push(`l.from_date BETWEEN $${a} AND $${b}`);
        }
        const rows = await q(
          /* employee_inactive (15 Dec 2026): the login is switched off on the
             Users page, or the employee record is no longer Active. Leave
             Management lists these on their own tab, out of Requests. */
          `SELECT l.*, e.name AS employee_name, e.department, e.branch, e.designation,
                  CASE WHEN u.active = 0 OR (e.id IS NOT NULL AND COALESCE(e.status, 'Active') <> 'Active')
                       THEN 1 ELSE 0 END AS employee_inactive
             FROM leaves l LEFT JOIN hr_employees e ON e.id = l.employee_id
             LEFT JOIN users u ON u.id = COALESCE(NULLIF(l.user_id, ''), e.user_id)
             ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
            ORDER BY l.created_at DESC LIMIT 500`,
          params,
        );
        res.json(await withBalanceLeft(rows.map((r) => ({
          ...r, from_date: isoDate(r.from_date), to_date: isoDate(r.to_date),
          employee_name: r.employee_name || r.user_name,
          employee_inactive: Number(r.employee_inactive) === 1,
        }))));
      } catch (e) { res.status(500).json({ error: e.message }); }
    });

    app.post('/api/hr/leaves', requireAuth, hrReady, async (req, res) => {
      try {
        const b = req.body || {};
        const from = isoDate(b.from_date || b.fromDate);
        const to = isoDate(b.to_date || b.toDate) || from;
        if (!from) return res.status(400).json({ error: 'From date is required' });
        if (to < from) return res.status(400).json({ error: 'To date cannot be before the from date' });
        /* Who the request is for. HR can raise one on somebody's behalf —
           half the factory floor has no login — but everyone else applies
           for themselves regardless of what the payload says. */
        const user = req.session?.user;
        const employeeId = isAdminUser(user)
          ? String(b.employeeId || b.employee_id || '').trim()
          : ((await selfEmployee(user))?.id || '');
        const emp = employeeId ? (await q(`SELECT * FROM hr_employees WHERE id = $1`, [employeeId]))[0] : null;
        const code = String(b.leave_type || b.leaveType || 'CL').toUpperCase();
        const halfDay = ['full', 'first', 'second'].includes(b.half_day) ? b.half_day : 'full';
        const days = num(b.total_days) || await leaveDayCount(from, to, halfDay, emp?.branch);
        // A client-sent total_days is trusted as-is below (it drives bumpUsed,
        // which GREATEST(0, used ± days)'s the balance) — num() does not clamp
        // sign, so a negative value used to pass this check (0 is the only
        // falsy number) and then *increase* the visible balance instead of
        // consuming it once SL/EL auto-approved it. Reject non-positive and
        // implausibly large values outright instead of only "falsy".
        if (!(days > 0)) return res.status(400).json({ error: 'This request works out to zero leave days' });
        if (days > 365) return res.status(400).json({ error: 'A single leave request cannot exceed 365 days' });

        /* Leave policy (management, 21 Oct 2026) — these refuse the request
           rather than warn:
           1. Not more than the year's balance of that type. Requests already
              pending against it count, or three pending requests could each
              pass on their own. EL (no quota — it is for emergencies) and LWP
              sit outside this.
           2. PL notice and minimum length — see the 15 Dec 2026 block below.
           3. A PL of more than 4 days cannot follow another PL of more than
              4 days: when the applicant's previous leave was such a PL, this
              one has to be shorter or another type.
           Rule 3 applies to long PL only (23 Oct 2026). */
        let warning = null;
        const dmy = (iso) => String(iso || '').split('-').reverse().join('-');
        const PL_LONG = 4;   // days — rule 3 applies above this
        const longPl = code === 'PL' && days > PL_LONG;
        /* 15 Dec 2026: every PL is at least 3 days and applied at least 14
           days before it starts. The emergency-PL exception is gone ("PL mai
           koi EL nhi hoti") — EL is its own leave type. No exceptions: HR
           applying on somebody's behalf is held to the same rules (15 Dec,
           "Apply kr pa rhe hai abhi bhi"). */
        const PL_MIN = 3, PL_NOTICE = 14;
        if (code === 'PL' && days < PL_MIN) {
          return res.status(400).json({
            error: `Privilege Leave must be for at least ${PL_MIN} days — this request is ${days} day${days === 1 ? '' : 's'}. For a shorter leave use CL or another type.`,
          });
        }
        if (code === 'PL') {
          const today = isoDate(new Date());
          if (from < addDays(today, PL_NOTICE)) {
            return res.status(400).json({
              error: `Privilege Leave must be applied at least ${PL_NOTICE} days in advance — the earliest start date for it today is ${dmy(addDays(today, PL_NOTICE))}.`,
            });
          }
        }
        if (longPl) {
          // "Last" is the leave this one would follow — the latest starting
          // before it, not whatever happens to be booked furthest ahead.
          const who = employeeId
            ? ['employee_id = $2', [employeeId]]
            : ['(user_id = $2 OR LOWER(user_name) = LOWER($3))', [user?.id || '', user?.name || '']];
          const last = (await q(
            `SELECT leave_type, from_date, to_date, total_days FROM leaves
              WHERE from_date < $1 AND ${who[0]} AND LOWER(COALESCE(status, '')) NOT IN ('rejected','cancelled','canceled','withdrawn')
              ORDER BY from_date DESC LIMIT 1`, [from, ...who[1]]).catch(() => []))[0];
          if (last && String(last.leave_type || '').toUpperCase() === 'PL' && Number(last.total_days) > PL_LONG) {
            const lf = isoDate(last.from_date), lt = isoDate(last.to_date);
            return res.status(400).json({
              error: `The last leave on record (${dmy(lf)}${lt && lt !== lf ? ' to ' + dmy(lt) : ''}, ${Number(last.total_days)} days) was a Privilege Leave of more than ${PL_LONG} days — two such PLs cannot be taken one after the other. Apply for ${PL_LONG} days or fewer, or another leave type.`,
            });
          }
        }
        if (employeeId && code !== 'EL' && code !== 'LWP') {
          const yr = yearOf(from);
          const available = balanceOf(await ensureBalance(employeeId, yr, code));
          const pend = (await q(
            `SELECT COALESCE(SUM(total_days), 0) AS d FROM leaves
              WHERE employee_id = $1 AND leave_type = $2 AND LOWER(status) = 'pending'
                AND from_date >= $3 AND from_date <= $4`,
            [employeeId, code, leaveYearFrom(yr), leaveYearTo(yr)]).catch(() => []))[0];
          const pending = money(pend?.d);
          const free = money(available - pending);
          if (days > free) {
            return res.status(400).json({
              error: `Only ${Math.max(0, free)} ${code} day(s) left for ${leaveYearLabel(yr)}${pending ? ` (${pending} more already waiting for approval)` : ''} — this request is for ${days}. Apply for fewer days or another leave type.`,
            });
          }
        }
        /* Who this request goes to. The approver picked on the applicant's
           user record (Users → Add/Edit → Leave Approver) is the single
           source when it is set — management's instruction: whoever is chosen
           there is who the request and its mail go to, over anything the
           payload carries and over the department tier. Everything below the
           first block only runs for applicants nobody has picked an approver
           for yet. Resolved once, here, and stamped onto the row — so a
           request keeps the approver it was raised against even if the
           setting changes afterwards. */
        // Only the approver picked under Users (3 Dec 2026) — not the payload.
        let approverName = '';
        let approverEmail = '';

        /* The applicant's LOGIN. The employee row's link first, then the id
           the payload names — and the session only when the request is the
           person's own. It used to start from the session, so HR raising a
           request on somebody's behalf silently used HR's OWN leave approver. */
        const applicantLoginId = emp?.user_id
          || String(b.userId || '').trim()
          || (!isAdminUser(user) || !employeeId || (await selfEmployee(user))?.id === employeeId
                ? user?.id || '' : '');

        let pickedApprover = null;
        if (applicantLoginId) {
          const link = (await q(`SELECT leave_approver FROM users WHERE id = $1`, [applicantLoginId]).catch(() => []))[0];
          if (link?.leave_approver) {
            pickedApprover = (await q(
              `SELECT name, email FROM users WHERE id = $1 AND active = 1`,
              [link.leave_approver],
            ).catch(() => []))[0] || null;
          }
        }

        /* The department tier, per the written policy for Accounts:
           up to 3 days needs no Paresh sign-off (the within-team approver or
           the picked one handles it); more than 3 days MUST go to Paresh, over
           whoever is picked on the Users page — the whole point of the rule is
           that a long absence cannot be signed off inside the department.
           Jayesh Udani & above are exempt from the tier entirely and route as
           per their own authority — leaveAuthorityFor returns null for them. */
        /* The employee master is the department of record, but plenty of office
           staff apply before anyone has made them an employee row — for those
           the login's own department is what there is. Only ever the session
           user's own, and only when the request is for themselves: an Admin
           raising one against an employee id that does not resolve must not
           quietly have their own department's rule applied to it. */
        const applicantDept = emp?.department
          || (employeeId ? '' : (req.session?.user?.department || ''));
        const applicantName = emp?.name || b.userName || (!employeeId ? user?.name : '') || '';
        /* The applicant's own request: the login id and address alongside
           the name, so the matrix recognises its own within-team approver
           however the employee master happens to spell them. */
        const selfLoginId = String(applicantLoginId || '').trim();
        const applicantEmail = String(emp?.email
          || (selfLoginId && selfLoginId === String(user?.id || '') ? user?.email : '') || '').trim();
        // No department tier any more (3 Dec 2026) — the Users page decides.
        const tier = null;
        void applicantDept; void selfLoginId;
        let tierNote = null;

        let nextApproverName = '', nextApproverEmail = '';
        if (tier?.escalated) {
          approverName = tier.name;
          approverEmail = tier.email;
          if (tier.then) {
            nextApproverName = tier.then.name || '';
            nextApproverEmail = tier.then.email || '';
            tierNote = `${days} day(s) — this needs ${tier.name}'s and then ${nextApproverName}'s approval.`;
          } else {
            tierNote = `${days} day(s) — this needs ${tier.name}'s approval, so it has been sent there.`;
          }
        } else if (pickedApprover) {
          approverName = pickedApprover.name || '';
          approverEmail = pickedApprover.email || '';
        }

        if (!approverName) {
          // No Leave Approver picked: no fallback to the reporting line any
          // more (3 Dec 2026) — saved, nobody mailed, and the applicant told.
          tierNote = 'No leave approver is set for ' + (applicantName || 'this person') + ' — ask the Admin to choose one under Users. The request is saved.';
        }
        if (false) {
          // Old fallback, kept for reference: the reporting line the
          // employee record already carries. It holds a code on records this
          // app created and a plain name on the ones imported from the sheet;
          // names go through pickByName, so the sheet's "Brinda Ma'am" mails
          // the Brinda Kapur login and not a stale honorific row — the same
          // resolution the org chart draws, so the tree and the approval mail
          // cannot disagree.
          if (!approverName && emp?.reporting_to) {
            const ref = String(emp.reporting_to).trim();
            let mgr = (await q(
              `SELECT name, email, user_id FROM hr_employees WHERE id = $1 LIMIT 1`,
              [ref],
            ).catch(() => []))[0];
            if (!mgr) {
              mgr = pickByName(ref,
                await q(`SELECT name, email, user_id FROM hr_employees`).catch(() => []));
            }
            if (mgr) {
              approverName = mgr.name || '';
              // The Employee Master's own Email field is HR contact info (it can be
              // a personal address entered at onboarding, and has ended up routing
              // approval mail there) — it must never be trusted for where the mail
              // goes. The Users login the employee record links to is the address
              // of record; fall back to matching by name when there is no link,
              // and only to the Employee Master's field as a last resort so a
              // manager with no login at all still gets mailed somewhere.
              let mgrLoginEmail = '';
              const mgrLogin = mgr.user_id
                ? (await q(`SELECT email FROM users WHERE id = $1 AND active = 1`, [mgr.user_id]).catch(() => []))[0]
                : (await q(`SELECT email FROM users WHERE LOWER(name) = LOWER($1) AND active = 1 LIMIT 1`, [mgr.name || '']).catch(() => []))[0];
              mgrLoginEmail = mgrLogin?.email || '';
              approverEmail = mgrLoginEmail || mgr.email || '';
            }
            // Most reporting lines end at a director or business manager who
            // has a login but no employee record — they draw no salary here.
            // Without this the request would fall through to plain 'HOD' and
            // nobody would be mailed, which is exactly the case the reporting
            // sheet exists to cover.
            if (!approverName) {
              const boss = pickByName(ref,
                await q(`SELECT name, email FROM users WHERE active = 1`).catch(() => []));
              if (boss) { approverName = boss.name || ''; approverEmail = boss.email || ''; }
            }
          }
          // Still nobody named, and the department has a tier — its within-team
          // approver is a better answer than falling through to plain "HOD".
          if (!approverName && tier && !tier.escalated) {
            approverName = tier.name;
            approverEmail = tier.email;
          }
        }

        /* Nobody approves their own leave. The within-team approver's request
           can land back on them through any of the fallbacks above — a picked
           approver pointing at themselves, a reporting line, the tier itself —
           whenever the matrix did not recognise them. Send it up to the
           department's escalation authority when there is one; otherwise
           leave it unaddressed and say so, rather than mail them the buttons
           for their own request. */
        {
          const sameName = (a, c) => a && c && String(a).replace(/\s+/g, ' ').trim().toLowerCase()
                                             === String(c).replace(/\s+/g, ' ').trim().toLowerCase();
          const isSelf = (approverEmail && applicantEmail && sameName(approverEmail, applicantEmail))
            || (!approverEmail && approverName && applicantName && sameName(approverName, applicantName));
          if (isSelf) {
            if (tier?.authority?.name) {
              approverName = tier.authority.name;
              approverEmail = tier.authority.email;
              nextApproverName = ''; nextApproverEmail = '';
              tierNote = applicantName + '\'s own request cannot come back to them for approval — it has been sent to ' + approverName + '.';
            } else {
              console.error('[hrms] leave request would be self-approved by', applicantName, '— no escalation authority for department', applicantDept || '(none)');
              approverName = ''; approverEmail = '';
              tierNote = 'Your own request cannot come to you for approval, and no one is set above you — ask HR to assign an approver.';
            }
          }
        }

        /* An approver with no address means no mail leaves the building: the
           applicant sees it, and the log names the matrix entry to fix. */
        if (approverName && !approverEmail) {
          console.error('[hrms] leave request from', applicantName, 'addressed to', approverName, 'who has no email — Users / Authority matrix spelling?');
          tierNote = (tierNote ? tierNote + ' ' : '')
            + 'No email address was found for ' + approverName + ' — the request is saved, but tell HR to check that name under Users.';
        }
        if (nextApproverName && !nextApproverEmail) {
          console.error('[hrms] leave level-2 approver', nextApproverName, 'has no email — Authority matrix spelling?');
        }

        /* The approver's own stand-in (Users → Substitute Approver, on the
           APPROVER's row). Stamped on the request so the substitute can see
           and decide it at any time — and when the approver is already on
           approved leave today, the request is handed to the substitute
           outright, with the original approver kept in the substitute slot so
           they can still act once back. */
        let substituteName = '', substituteEmail = '';
        if (approverName) {
          try {
            const apUser = (await q(
              `SELECT id, name, email, substitute_approver FROM users WHERE ${approverEmail ? 'LOWER(email) = LOWER($1)' : 'LOWER(name) = LOWER($1)'} LIMIT 1`,
              [approverEmail || approverName],
            ))[0];
            if (apUser?.substitute_approver) {
              const sub = (await q(
                `SELECT id, name, email FROM users WHERE id = $1 AND active = 1`,
                [apUser.substitute_approver],
              ))[0];
              // Nobody substitutes on their own request.
              const applicantLogin = emp?.user_id || b.userId || '';
              if (sub && sub.id !== applicantLogin) {
                substituteName = sub.name || '';
                substituteEmail = sub.email || '';
                const todayIso = isoDate(new Date());
                const away = (await q(
                  `SELECT id FROM leaves WHERE LOWER(status) = 'approved'
                      AND from_date <= $1 AND to_date >= $2
                      AND (user_id = $3 OR LOWER(user_name) = LOWER($4)) LIMIT 1`,
                  [todayIso, todayIso, apUser.id || '', approverName],
                ))[0];
                if (away) {
                  const held = { name: approverName, email: approverEmail };
                  approverName = substituteName;
                  approverEmail = substituteEmail;
                  substituteName = held.name;
                  substituteEmail = held.email;
                  tierNote = (tierNote ? tierNote + ' ' : '')
                    + `${held.name} is on leave today — sent to ${approverName} as substitute approver.`;
                }
              }
            }
          } catch (e) { console.error('[hrms] substitute lookup failed:', e.message); }
        }

        /* Was 'LV' + (COUNT(*) + 1). Leave rows do get deleted — a rejected or
           withdrawn request, a cleanup — and the moment one does, the count drops
           and the next application is minted with an id that already exists, so
           the primary key rejects it and the employee sees a 500. Minted from the
           highest id in use instead. */
        const id = await withSeqId('leaves', 'LV', 4, (newId) => pool.query(
          `INSERT INTO leaves (id, user_id, user_name, employee_id, type, leave_type, half_day, total_days,
                               from_date, to_date, reason, status, approver, approver_email, approver_name, backup_name,
                               next_approver_name, next_approver_email, substitute_name, substitute_email)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'pending',$12,$13,$14,$15,$16,$17,$18,$19)`,
          [newId, b.userId || req.session?.user?.id || null,
           b.userName || emp?.name || req.session?.user?.name || 'Unknown',
           employeeId || null, 'Leave', code, halfDay, days, from, to, b.reason || '',
           approverName || b.approver || 'HOD', approverEmail, approverName,
           String(b.backup_name || '').trim().slice(0, 255),
           nextApproverName, nextApproverEmail, substituteName, substituteEmail],
        ));
        /* SL and EL are auto-approved on submission — management does not
           want sick/earned leave held up for sign-off. The row still carries
           the resolved approver (for the record and for anyone who later
           needs to reverse it), but no approval mail goes out; applyLeaveDecision
           books the balance and sends the applicant their decision mail
           exactly as if someone had clicked Approve. */
        if (code === 'SL' || code === 'EL') {
          await applyLeaveDecision(id, 'Approved', 'Auto-approved').catch(
            (e) => console.error('[hrms] SL/EL auto-approve failed:', e.message),
          );
          return res.json({ success: true, id, days, warning, notice: tierNote, approver: approverName, autoApproved: true });
        }

        /* Tell the approver. Fire-and-forget on purpose: SMTP is somebody
           else's server and can be slow or down, and a leave request that is
           already safely stored must not fail — or make the applicant wait —
           because a mail did not go out. Failures are logged, not raised. */
        if (approverName && ctx.sendLeaveRequestEmail) {
          (async () => {
            // The approver's login row, so their Notification Email can be
            // preferred over the login address (see notifyAddressFor).
            const approverUser = (await q(
              `SELECT id, email FROM users WHERE ${approverEmail ? 'LOWER(email) = LOWER($1)' : 'LOWER(name) = LOWER($1)'} LIMIT 1`,
              [approverEmail || approverName],
            ).catch(() => []))[0];
            const loginEmail = approverEmail || approverUser?.email || '';
            const address = ctx.notifyAddressFor
              ? await ctx.notifyAddressFor(approverUser?.id, loginEmail)
              : loginEmail;
            // The buttons in the mail act only for the mailbox they were sent
            // to — recorded here so a level-1 link can never finalise a row
            // that has moved on to its level-2 approver.
            if (address) await pool.query(`UPDATE leaves SET approver_mailto = $1 WHERE id = $2`, [address, id]).catch(() => {});
            await ctx.sendLeaveRequestEmail({
              // Carries the Approve / Reject buttons in the mail. Without an id
              // there is nothing to sign a link against, so the mail falls back
              // to telling them to open the ERP.
              leaveId: id,
              nextApproverName,
              toEmail: address,
              toName: approverName,
              applicantName: emp?.name || b.userName || req.session?.user?.name || 'An employee',
              leaveType: code,
              fromDate: from,
              toDate: to === from ? '' : to,
              days, halfDay,
              reason: b.reason || '',
              balanceNote: warning || '',
            });
          })().catch((e) => console.error('[hrms] leave request mail failed:', e.message));
        }

        // `notice` is separate from `warning`: a warning is about the balance
        // and is the applicant's problem, a notice explains why the request
        // went somewhere other than their usual approver.
        res.json({ success: true, id, days, warning, notice: tierNote, approver: approverName });
      } catch (e) { res.status(500).json({ error: e.message }); }
    });

    /* CSV upload of leave HR already knows about — a paper register, the
       factory floor that has no login, a month being caught up. Each line
       lands as an APPROVED request decided by the uploader and books the
       balance exactly as an approval would; no approval or decision mail
       goes out, since nobody is being asked anything. Columns: Code/Name,
       Leave Type, From, To (defaults to From), optional Half Day, Days,
       Reason, Status. A Status column that says anything but Approved skips
       the line, so an exported register can be uploaded as it stands.
       dryRun (the default) only validates — same contract as the attendance
       upload. Overlaps with an existing request are refused rather than
       guessed at: deleting the old one is a decision for HR to make. */
    app.post('/api/hr/leaves/import', requireAuth, requireAdmin, hrReady, async (req, res) => {
      try {
        const b = req.body || {};
        const dryRun = b.dryRun !== false;
        const header = (Array.isArray(b.header) ? b.header : []).map(csvKey);
        const lines = Array.isArray(b.rows) ? b.rows : [];
        if (!header.length || !lines.length) return res.status(400).json({ error: 'The file has no rows under its header line' });
        if (lines.length > 3000) return res.status(400).json({ error: 'Upload at most 3,000 lines at a time' });

        const col = (...names) => header.findIndex((h) => names.includes(h));
        const cCode = col('code', 'empcode', 'employeecode', 'employeeid', 'empid', 'id', 'employeeno', 'empno');
        const cName = col('name', 'employeename', 'employee', 'empname');
        const cType = col('leavetype', 'type', 'leavecode', 'leave');
        const cFrom = col('from', 'fromdate', 'startdate', 'start', 'date', 'leavedate');
        const cTo = col('to', 'todate', 'enddate', 'end', 'tilldate');
        const cHalf = col('halfday', 'half', 'session');
        const cDays = col('days', 'totaldays', 'noofdays', 'numberofdays');
        const cReason = col('reason', 'remarks', 'remark', 'notes');
        const cStatus = col('status');
        if (cCode < 0 && cName < 0) return res.status(400).json({ error: 'The file needs an Employee Code (or Name) column' });
        if (cType < 0 || cFrom < 0) return res.status(400).json({ error: 'The file needs Leave Type and From Date columns' });

        const emps = await q(`SELECT id, name, branch, user_id, doj, dol FROM hr_employees`);
        const types = await leaveTypes();
        const typeOf = (raw) => {
          const k = csvKey(raw);
          if (!k) return null;
          return types.find((t) => csvKey(t.code) === k || csvKey(t.name) === k
            || csvKey(String(t.name || '').replace(/\s*leave$/i, '')) === k) || null;
        };
        const halfOf = (raw) => {
          const k = csvKey(raw);
          if (!k || ['full', 'fullday', 'no', 'n', '0', 'none'].includes(k)) return 'full';
          if (['first', '1st', 'firsthalf', '1sthalf', 'fh', '1', 'yes', 'y', 'half', 'morning'].includes(k)) return 'first';
          if (['second', '2nd', 'secondhalf', '2ndhalf', 'sh', '2', 'afternoon'].includes(k)) return 'second';
          return null;
        };
        const closed = await finalisedMonths();
        const errors = [], warnings = [], ready = [];
        let skipped = 0;

        for (let idx = 0; idx < lines.length; idx++) {
          const line = lines[idx];
          const rowNo = idx + 2;
          if (!Array.isArray(line)) continue;
          const cell = (i) => (i >= 0 ? String(line[i] ?? '').trim() : '');
          // A template line that only carries the employee — nothing to book.
          if (!cell(cType) && !cell(cFrom) && !cell(cTo)) continue;
          if (cStatus >= 0 && cell(cStatus) && !/^approved$/i.test(cell(cStatus))) { skipped += 1; continue; }

          const who = csvEmployee(cell(cCode), cell(cName), emps);
          if (!who.emp) { errors.push({ row: rowNo, message: who.error }); continue; }
          const emp = who.emp;
          const type = typeOf(cell(cType));
          if (!type) { errors.push({ row: rowNo, message: `${emp.id}: "${cell(cType)}" is not a leave type (${types.map((t) => t.code).join(', ')})` }); continue; }
          const from = csvDate(cell(cFrom));
          const to = cell(cTo) ? csvDate(cell(cTo)) : from;
          if (!from || !to) { errors.push({ row: rowNo, message: `${emp.id}: unreadable date "${!from ? cell(cFrom) : cell(cTo)}" (use DD-MM-YYYY)` }); continue; }
          if (to < from) { errors.push({ row: rowNo, message: `${emp.id}: To (${to}) is before From (${from})` }); continue; }
          const half = halfOf(cell(cHalf));
          if (!half) { errors.push({ row: rowNo, message: `${emp.id}: Half Day "${cell(cHalf)}" — use Full, First or Second` }); continue; }
          if (half !== 'full' && to !== from) { errors.push({ row: rowNo, message: `${emp.id}: a half day must start and end on the same date` }); continue; }
          const doj = isoDate(emp.doj), dol = isoDate(emp.dol);
          if ((doj && from < doj) || (dol && to > dol)) { errors.push({ row: rowNo, message: `${emp.id} ${from}–${to}: outside ${emp.name}'s employment` }); continue; }
          let days = num(cell(cDays));
          if (cell(cDays) && !(days > 0 && days <= 365)) { errors.push({ row: rowNo, message: `${emp.id}: Days "${cell(cDays)}" is not a number of days` }); continue; }
          if (!days) days = await leaveDayCount(from, to, half, emp.branch);
          if (!(days > 0)) { errors.push({ row: rowNo, message: `${emp.id} ${from}–${to}: works out to zero leave days (all week-offs/holidays?)` }); continue; }
          ready.push({ row: rowNo, emp, code: type.code, from, to, half, days, reason: cell(cReason).slice(0, 1000) });
        }

        /* Overlaps — with what is already on file (anything not rejected or
           withdrawn), and between two lines of this same upload. Two half
           days on one date (first + second) are not an overlap. */
        const clash = (a, b2) => a.from <= b2.to && b2.from <= a.to
          && !(a.from === a.to && b2.from === b2.to && a.half !== 'full' && b2.half !== 'full' && a.half !== b2.half);
        if (ready.length) {
          const lo = ready.reduce((m, r) => (r.from < m ? r.from : m), ready[0].from);
          const hi = ready.reduce((m, r) => (r.to > m ? r.to : m), ready[0].to);
          const existing = (await q(
            `SELECT id, employee_id, from_date, to_date, half_day, status FROM leaves
              WHERE employee_id IS NOT NULL AND to_date >= $1 AND from_date <= $2`, [lo, hi],
          ).catch(() => [])).filter((l) => !/reject|cancel|withdraw/i.test(String(l.status || '')))
            .map((l) => ({ id: l.id, employeeId: l.employee_id, from: isoDate(l.from_date), to: isoDate(l.to_date), half: l.half_day || 'full', status: l.status }));
          const kept = [];
          for (const r of ready) {
            const old = existing.find((l) => l.employeeId === r.emp.id && clash(r, l));
            if (old) { errors.push({ row: r.row, message: `${r.emp.id} ${r.from}–${r.to}: overlaps ${old.id} (${old.from}–${old.to}, ${old.status}) already on file` }); continue; }
            const twin = kept.find((k) => k.emp.id === r.emp.id && clash(r, k));
            if (twin) { errors.push({ row: r.row, message: `${r.emp.id} ${r.from}–${r.to}: overlaps row ${twin.row} of this file` }); continue; }
            kept.push(r);
          }
          ready.length = 0;
          ready.push(...kept);
        }

        // Balance check, running through the file so two lines for the same
        // person draw down one balance. A warning — payroll makes it LOP.
        const used = {};
        const closedHit = new Set();
        for (const r of ready) {
          for (const ym of new Set([r.from.slice(0, 7), r.to.slice(0, 7)])) {
            if (closed.has(ym) && !closedHit.has(ym)) {
              closedHit.add(ym);
              warnings.push({ row: r.row, message: `${ym} payroll is already finalised — its payslips will not change unless the month is reopened and regenerated` });
            }
          }
          if (r.code === 'LWP') continue;
          const yr = leaveYearOf(r.from);
          const key = `${r.emp.id}|${yr}|${r.code}`;
          if (used[key] === undefined) used[key] = 0;
          const available = balanceOf(await ensureBalance(r.emp.id, yr, r.code)) - used[key];
          if (r.days > available) {
            warnings.push({ row: r.row, message: `${r.emp.id} ${r.code}: only ${money(Math.max(0, available))} left — ${money(r.days - Math.max(0, available))} day(s) go below zero` });
          }
          used[key] += r.days;
        }

        const summary = {};
        for (const r of ready) summary[r.code] = money((summary[r.code] || 0) + r.days);
        let saved = 0;
        if (!dryRun) {
          const by = (req.session?.user?.name || '') + ' (CSV)';
          for (const r of ready) {
            const id = await withSeqId('leaves', 'LV', 4, (newId) => pool.query(
              `INSERT INTO leaves (id, user_id, user_name, employee_id, type, leave_type, half_day, total_days,
                                   from_date, to_date, reason, status, approver, approver_name, decided_at, decided_by)
               VALUES ($1,$2,$3,$4,'Leave',$5,$6,$7,$8,$9,$10,'Approved',$11,$12,NOW(),$13)`,
              [newId, r.emp.user_id || null, r.emp.name || r.emp.id, r.emp.id, r.code, r.half, r.days,
               r.from, r.to, r.reason, by, by, by],
            ));
            if (r.code !== 'LWP') {
              const yr = leaveYearOf(r.from);
              await bumpUsed(r.emp.id, yr, r.code, r.days);
              const after = balanceOf(await ensureBalance(r.emp.id, yr, r.code));
              await pool.query(`UPDATE leaves SET balance_after = $1 WHERE id = $2`, [after, id]);
            }
            saved += 1;
          }
        }
        res.json({
          dryRun, ready: ready.length, saved, skipped, summary,
          employees: new Set(ready.map((r) => r.emp.id)).size,
          errors: errors.slice(0, 300), errorCount: errors.length,
          warnings: warnings.slice(0, 300), warningCount: warnings.length,
        });
      } catch (e) { res.status(500).json({ error: e.message }); }
    });

    /* Who is away today, for the dashboard. requireAuth only — knowing a
       colleague is out, and who covers for them, is exactly what every employee
       opens the dashboard to find out. Names and the backup, nothing more. */
    app.get('/api/hr/on-leave-today', requireAuth, hrReady, async (req, res) => {
      try {
        const todayIso = isoDate(new Date());
        const [onLeave, absent] = await Promise.all([
          q(`SELECT COALESCE(e.name, l.user_name) AS name, l.leave_type, l.half_day, l.backup_name, l.to_date
               FROM leaves l LEFT JOIN hr_employees e ON e.id = l.employee_id
              WHERE LOWER(l.status) = 'approved' AND l.from_date <= $1 AND l.to_date >= $2
              ORDER BY name ASC`, [todayIso, todayIso]).catch(() => []),
          // Marked Absent in today's attendance — away without a leave. Only
          // what is actually marked: attendance is filled at the end of the
          // day, and guessing absence from a missing punch would list the
          // whole company every morning.
          q(`SELECT e.name FROM hr_attendance a JOIN hr_employees e ON e.id = a.employee_id
              WHERE a.att_date = $1 AND a.status = 'Absent' AND e.status = 'Active'
              ORDER BY e.name ASC`, [todayIso]).catch(() => []),
        ]);
        // Directors away (Scheduler → Management leave) — 25 Nov 2026:
        // "management se koi available nahi hai to vo bhi dalo".
        const mgmt = await q(`SELECT name, half_day, to_date, reason FROM management_leaves WHERE from_date <= $1 AND to_date >= $2 ORDER BY name ASC`,
          [todayIso, todayIso]).catch(() => []);
        const leave = onLeave.map((r) => ({
          name: r.name || '—',
          type: r.leave_type || 'CL',
          half: String(r.half_day || 'full') !== 'full',
          backup: r.backup_name || '',
          till: isoDate(r.to_date) || '',
        }));
        const notAvailable = mgmt.map((r) => ({ name: r.name || '—', half: String(r.half_day || 'full') !== 'full', till: isoDate(r.to_date) || '', reason: r.reason || '' }));
        const leaveNames = new Set(leave.map((x) => x.name.toLowerCase()));
        res.json({
          leave,
          mgmt: notAvailable,     // its own "Not Available" card on the Dashboard
          absent: absent.map((r) => r.name).filter((n) => n && !leaveNames.has(String(n).toLowerCase())),
        });
      } catch (e) { res.status(500).json({ error: e.message }); }
    });

    /* Approve / reject / cancel. The balance moves here and only here: an
       approval books the days, and un-approving a request that was already
       approved hands them back. Doing the arithmetic anywhere else is how a
       balance and its history drift apart. */
    /* Deciding a request. Admin and HOD can decide anything, as before — and so
       can the person actually named as its approver, who is frequently neither.
       Naming somebody as approver and then refusing them the button would make
       the whole setting decorative. requireAdmin is therefore not used here;
       the check below is the gate. */
    app.patch('/api/hr/leaves', requireAuth, hrReady, async (req, res) => {
      try {
        const b = req.body || {};
        const id = String(b.id || '').trim();
        const status = String(b.status || '').trim();
        if (!id || !status) return res.status(400).json({ error: 'id and status are required' });

        const user = req.session?.user;
        const row = (await q(`SELECT * FROM leaves WHERE id = $1`, [id]))[0];
        if (!row) return res.status(404).json({ error: 'Leave request not found' });
        const same = (a, c) => String(a || '').trim().toLowerCase() === String(c || '').trim().toLowerCase();
        /* Only the request's CURRENT approver decides it — not every Admin.
           All seven approvers here carry the Admin role, so the old admin
           bypass meant any of them could sign off anybody's leave. The owner
           login keeps the override for the day an approver is unreachable. */
        if (!(ctx.isSuperAdminUser && ctx.isSuperAdminUser(user))) {
          const named = same(row.approver_name, user?.name)
            || (row.approver_email && same(row.approver_email, user?.email))
            // The substitute stands in with full authority — that is the point.
            || (row.substitute_name && same(row.substitute_name, user?.name))
            || (row.substitute_email && same(row.substitute_email, user?.email));
          // Nobody decides their own leave, whoever they are named as.
          if (!named || row.user_id === user?.id) {
            return res.status(403).json({ error: 'Only this request' + String.fromCharCode(39) + 's approver can decide it' });
          }
        }

        /* Two-signature rows (Accounts, over 3 days). A first approval does not
           book the days — it forwards the request to the second approver and
           mails them; the balance moves only on THEIR approval. A rejection at
           either level ends it there. When the person deciding IS the second
           approver (Paresh acting directly, in app or as Admin), both
           signatures collapse into one and the row approves outright. */
        if (/^approved$/i.test(status) && /^pending$/i.test(String(row.status || '')) && row.next_approver_name) {
          const isFinal = same(row.next_approver_name, user?.name)
            || (row.next_approver_email && same(row.next_approver_email, user?.email));
          if (!isFinal) {
            await pool.query(
              `UPDATE leaves SET approver = $1, approver_name = $2, approver_email = $3,
                      next_approver_name = '', next_approver_email = '', level1_by = $4 WHERE id = $5`,
              [row.next_approver_name, row.next_approver_name, row.next_approver_email || '', user?.name || '', id],
            );
            if (b.comments != null) {
              await pool.query(`UPDATE leaves SET approver_comments = $1 WHERE id = $2`, [b.comments, id]);
            }
            // Tell the second approver it is with them now — same mail, same
            // buttons, their own signed links.
            if (ctx.sendLeaveRequestEmail) {
              (async () => {
                const au = (await q(
                  `SELECT id, email FROM users WHERE ${row.next_approver_email ? 'LOWER(email) = LOWER($1)' : 'LOWER(name) = LOWER($1)'} LIMIT 1`,
                  [row.next_approver_email || row.next_approver_name],
                ).catch(() => []))[0];
                const loginEmail = row.next_approver_email || au?.email || '';
                const address = ctx.notifyAddressFor ? await ctx.notifyAddressFor(au?.id, loginEmail) : loginEmail;
                if (address) await pool.query(`UPDATE leaves SET approver_mailto = $1 WHERE id = $2`, [address, id]).catch(() => {});
                await ctx.sendLeaveRequestEmail({
                  leaveId: id,
                  toEmail: address,
                  toName: row.next_approver_name,
                  applicantName: row.user_name,
                  leaveType: row.leave_type || row.type,
                  fromDate: isoDate(row.from_date),
                  toDate: isoDate(row.to_date) === isoDate(row.from_date) ? '' : isoDate(row.to_date),
                  days: num(row.total_days), halfDay: row.half_day,
                  reason: row.reason || '',
                  firstApprovedBy: user?.name || row.approver_name || '',
                });
              })().catch((e) => console.error('[hrms] level-2 mail failed:', e.message));
            }
            return res.json({ success: true, forwardedTo: row.next_approver_name });
          }
        }

        const decision = await applyLeaveDecision(id, status, req.session?.user?.name || '');
        if (!decision) return res.status(404).json({ error: 'Leave request not found' });
        if (decision.alreadyDecided) return res.status(409).json({ error: 'This request was just decided by someone else' });
        if (decision.insufficient) return res.status(400).json({ error: decision.message });
        if (b.comments != null) {
          await pool.query(`UPDATE leaves SET approver_comments = $1 WHERE id = $2`, [b.comments, id]);
        }
        res.json({ success: true, balanceAfter: decision.balanceAfter, code: decision.code, year: decision.year });
      } catch (e) { res.status(500).json({ error: e.message }); }
    });

    /* ── Balances ─────────────────────────────────────────────────── */

    /* The approved leaves behind one employee's balance for a year — the
       Balances tab's cells open this ("dekh sake ki kab kab leave li hai").
       Same scoping as the balances themselves: Admin any employee, everyone
       else only their own. */
    app.get('/api/hr/leave-balances/history', requireAuth, hrReady, async (req, res) => {
      try {
        const year = Number(req.query.year) || leaveYearNow();
        const empId = isAdminUser(req.session?.user) && String(req.query.employeeId || '') !== 'me'
          ? String(req.query.employeeId || '')
          : ((await selfEmployee(req.session?.user))?.id || NO_MATCH);
        const rows = await q(
          `SELECT id, employee_id, status, leave_type, from_date, to_date, total_days, half_day, reason, decided_by, decided_at
             FROM leaves
            WHERE employee_id = $1 AND status = 'Approved' AND from_date >= $2 AND from_date <= $3
            ORDER BY from_date DESC`,
          [empId, leaveYearFrom(year), leaveYearTo(year)],
        );
        res.json(await withBalanceLeft(rows.map((r) => ({ ...r, from_date: isoDate(r.from_date), to_date: isoDate(r.to_date) }))));
      } catch (e) { res.status(500).json({ error: e.message }); }
    });

    app.get('/api/hr/leave-balances', requireAuth, hrReady, async (req, res) => {
      try {
        const year = Number(req.query.year) || leaveYearNow();
        const types = await leaveTypes();
        // Same scoping as the request list: your own balances unless you are
        // the one who approves leave. employeeId=me is always the caller's own
        // row, Admin included — the "My Leave Balance" strip needs it, because
        // an Admin's unscoped read is the whole company, not themselves.
        const wantSelf = String(req.query.employeeId || '') === 'me';
        const scopedId = (isAdminUser(req.session?.user) && !wantSelf)
          ? String(req.query.employeeId || '')
          : ((await selfEmployee(req.session?.user))?.id || NO_MATCH);
        const emps = scopedId
          ? await q(`SELECT id, name, department, branch FROM hr_employees WHERE id = $1`, [scopedId])
          : await q(`SELECT id, name, department, branch FROM hr_employees WHERE status = 'Active' AND ${NOT_MANAGEMENT}
                        AND NOT EXISTS (SELECT 1 FROM users u WHERE u.id = hr_employees.user_id AND u.active = 0)
                      ORDER BY id ASC`);
        const stored = await q(`SELECT * FROM hr_leave_balances WHERE year = $1`, [year]).catch(() => []);
        const byKey = {};
        for (const s of stored) byKey[s.employee_id + '|' + s.type_code] = s;
        const rows = emps.map((e) => {
          const cells = {};
          for (const t of types) {
            const s = byKey[e.id + '|' + t.code] || { opening: 0, accrued: num(t.annual_quota), used: 0 };
            cells[t.code] = { opening: num(s.opening), accrued: num(s.accrued), used: num(s.used), balance: balanceOf(s) };
          }
          return { ...e, cells };
        });
        res.json({ year, types, rows });
      } catch (e) { res.status(500).json({ error: e.message }); }
    });

    // Setting an opening or an entitlement by hand — a mid-year joiner with a
    // pro-rated quota.
    app.post('/api/hr/leave-balances', requireAuth, requireAdmin, hrReady, async (req, res) => {
      try {
        const b = req.body || {};
        const year = Number(b.year) || leaveYearNow();
        const rows = Array.isArray(b.rows) ? b.rows : [b];
        for (const r of rows) {
          if (!r.employeeId || !r.code) continue;
          await pool.query(
            `INSERT INTO hr_leave_balances (employee_id, year, type_code, opening, accrued, used)
             VALUES ($1,$2,$3,$4,$5,$6)
             ON CONFLICT (employee_id, year, type_code) DO UPDATE SET opening = $7, accrued = $8, used = $9`,
            [r.employeeId, year, r.code, money(r.opening), money(r.accrued), money(r.used),
             money(r.opening), money(r.accrued), money(r.used)],
          );
        }
        res.json({ success: true });
      } catch (e) { res.status(500).json({ error: e.message }); }
    });

    // Re-load the office sheet's balances (see applyLeaveBalanceSeed) — after
    // HR has corrected a name that did not match, typically.
    app.post('/api/hr/leave-balances/load-sheet', requireAuth, requireAdmin, hrReady, async (req, res) => {
      try {
        const r = await applyLeaveBalanceSeed();
        await setSetting(LEAVE_SEED_FLAG, JSON.stringify({ at: new Date().toISOString(), by: req.session?.user?.name || '', applied: r.applied.length, unmatched: r.unmatched, ambiguous: r.ambiguous }));
        res.json({ success: true, ...r });
      } catch (e) { res.status(500).json({ error: e.message }); }
    });

    /* ── Leave types ──────────────────────────────────────────────── */

    app.get('/api/hr/leave-types', requireAuth, hrReady, async (req, res) => {
      try { res.json(await leaveTypes()); }
      catch (e) { res.status(500).json({ error: e.message }); }
    });

    app.post('/api/hr/leave-types', requireAuth, requireAdmin, hrReady, async (req, res) => {
      try {
        const b = req.body || {};
        const code = String(b.code || '').trim().toUpperCase();
        if (!code) return res.status(400).json({ error: 'Leave code is required' });
        await pool.query(
          `INSERT INTO hr_leave_types (code, name, annual_quota, paid, carry_forward, max_carry, sort_order)
           VALUES ($1,$2,$3,$4,$5,$6,$7)
           ON CONFLICT (code) DO UPDATE SET name = $8, annual_quota = $9, paid = $10, carry_forward = $11, max_carry = $12, sort_order = $13`,
          [code, b.name || code, num(b.annual_quota), b.paid ? 1 : 0, b.carry_forward ? 1 : 0, num(b.max_carry), num(b.sort_order),
           b.name || code, num(b.annual_quota), b.paid ? 1 : 0, b.carry_forward ? 1 : 0, num(b.max_carry), num(b.sort_order)],
        );
        res.json({ success: true, code });
      } catch (e) { res.status(500).json({ error: e.message }); }
    });

    /* ── Holiday calendar ─────────────────────────────────────────── */

    app.get('/api/hr/holidays', requireAuth, hrReady, async (req, res) => {
      try {
        const year = Number(req.query.year) || new Date().getFullYear();
        const rows = await q(
          `SELECT * FROM holidays WHERE date BETWEEN $1 AND $2 ORDER BY date ASC`,
          [`${year}-01-01`, `${year}-12-31`],
        );
        res.json(rows.map((h) => ({ ...h, date: isoDate(h.date), branch: h.branch || 'All', applies_to: h.applies_to || 'All' })));
      } catch (e) { res.status(500).json({ error: e.message }); }
    });

    app.post('/api/hr/holidays', requireAuth, requireAdmin, hrReady, async (req, res) => {
      try {
        const b = req.body || {};
        const list = Array.isArray(b.rows) ? b.rows : [b];
        let saved = 0;
        for (const h of list) {
          const date = isoDate(h.date);
          if (!date || !String(h.name || '').trim()) continue;
          const id = await nextCode('holidays', 'id', 'H', 3);
          await pool.query(
            `INSERT INTO holidays (id, date, name, type, branch, applies_to, notes) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
            [id, date, h.name, h.type || 'Public', h.branch || 'All', h.applies_to || 'All', h.notes || ''],
          );
          saved += 1;
        }
        res.json({ success: true, saved });
      } catch (e) { res.status(500).json({ error: e.message }); }
    });

    app.delete('/api/hr/holidays', requireAuth, requireAdmin, hrReady, async (req, res) => {
      try {
        await pool.query(`DELETE FROM holidays WHERE id = $1`, [String(req.query.id || '')]);
        res.json({ success: true });
      } catch (e) { res.status(500).json({ error: e.message }); }
    });
  }

  /* ===================================================================
     Payroll
     -------------------------------------------------------------------
     A month is a run; a run holds one frozen payslip per employee. Running
     it again re-computes the draft in place, which is the point — HR marks
     the last of the attendance, regenerates, and only then finalises. After
     that the run is read-only and the figures can never move under a payslip
     somebody has already been handed.
     =================================================================== */
  function mountPayrollRoutes() {

    /* The one place that decides what a month costs. Everything the payslip
       shows is computed here so the register, the slip and the bank sheet can
       never disagree — they all read the same stored row. */
    async function computeMonth(month, year, settings) {
      const mdays = daysInMonth(year, month);
      const from = `${year}-${pad(month, 2)}-01`;
      const to = `${year}-${pad(month, 2)}-${pad(mdays, 2)}`;

      const [emps, att, leaves, types] = await Promise.all([
        q(`SELECT * FROM hr_employees
            WHERE (doj IS NULL OR doj <= $1) AND (dol IS NULL OR dol >= $2)
            ORDER BY id ASC`, [to, from]),
        q(`SELECT employee_id, att_date, status FROM hr_attendance WHERE att_date BETWEEN $1 AND $2`, [from, to]),
        q(`SELECT employee_id, leave_type, from_date, to_date, half_day FROM leaves
            WHERE status = 'Approved' AND employee_id IS NOT NULL AND to_date >= $1 AND from_date <= $2`, [from, to])
          .catch(() => []),
        leaveTypes(),
      ]);

      const unpaid = new Set(types.filter((t) => !num(t.paid)).map((t) => t.code));
      const attByEmp = {};
      for (const a of att) (attByEmp[a.employee_id] ||= []).push(a);
      const leaveByEmp = {};
      for (const l of leaves) (leaveByEmp[l.employee_id] ||= []).push(l);

      const out = [];
      for (const e of emps) {
        const structure = await structureOn(e.id, to);
        const gross = grossOf(structure);

        /* Days the company is not paying for, whatever the reason: unpaid
           leave, an absence with no leave behind it, and the part of the month
           that falls outside the person's employment. Collected as a set of
           dates rather than a running total, because those reasons overlap —
           an unpaid leave day that HR also marked Absent is one lost day, not
           two, and a naive sum would dock the salary twice.

           Half days are collected as a set of DATES for the same reason. They
           used to be summed into a running total on the assumption that they
           "cannot collide" — but an unpaid half-day leave and an attendance row
           marked Half Day on that same date each added 0.5, so one half day off
           was docked as a whole day. A half day on a date that is already a full
           day of loss now costs nothing extra, too. */
        const lopDates = new Set();
        const lopHalfDates = new Set();
        const inMonth = (d) => d >= from && d <= to;
        const doj = isoDate(e.doj), dol = isoDate(e.dol);

        for (const d of dateRange(from, to)) {
          if ((doj && d < doj) || (dol && d > dol)) lopDates.add(d);
        }
        for (const l of (leaveByEmp[e.id] || [])) {
          if (!unpaid.has(l.leave_type)) continue;
          const days = dateRange(isoDate(l.from_date), isoDate(l.to_date)).filter(inMonth);
          if (String(l.half_day || 'full') === 'full') days.forEach((d) => lopDates.add(d));
          else if (days.length) lopHalfDates.add(days[0]);
        }

        // Present days count only days actually worked. Leave, holidays and
        // week-offs are paid but not worked, so they are reported on their own
        // lines — rolling them in here is what makes a muster roll unreadable.
        let presentDays = 0;
        for (const a of (attByEmp[e.id] || [])) {
          const day = isoDate(a.att_date);
          if (a.status === 'Present' || a.status === 'Remote') presentDays += 1;
          else if (a.status === 'Half Day') { presentDays += 0.5; lopHalfDates.add(day); }
          else if (a.status === 'Absent') lopDates.add(day);
        }

        let leaveDays = 0;
        for (const l of (leaveByEmp[e.id] || [])) {
          if (unpaid.has(l.leave_type)) continue;
          const days = dateRange(isoDate(l.from_date), isoDate(l.to_date)).filter(inMonth);
          leaveDays += String(l.half_day || 'full') === 'full' ? days.length : 0.5;
        }
        // One half-day charge per date, and none at all on a date already lost in full.
        let lopHalves = 0;
        for (const d of lopHalfDates) if (!lopDates.has(d)) lopHalves += 0.5;
        const lop = Math.min(money(lopDates.size + lopHalves), mdays);

        // Maharashtra charges 300 of professional tax in February against 200
        // the rest of the year. Only the standard slab is bumped — a figure HR
        // has overridden is left exactly as they set it.
        let pt = num(structure?.pt);
        const febExtra = num(settings.hr_pt_february_extra);
        if (month === 2 && pt === 200 && febExtra) pt += febExtra;

        const deductionValues = { pt, loan: num(structure?.loan), pf: num(structure?.pf), esic: num(structure?.esic), tds: num(structure?.tds) };
        const totalDeductions = money(Object.values(deductionValues).reduce((a, b) => a + b, 0));
        const leaveDeduction = money(mdays ? (gross / mdays) * lop : 0);
        const net = money(gross - totalDeductions - leaveDeduction);

        out.push({
          employee: e, structure,
          row: {
            employee_id: e.id, employee_name: e.name, designation: e.designation || '',
            department: e.department || '', branch: e.branch || '',
            month, year,
            ...Object.fromEntries(EARNINGS.map((k) => [k.key, money(structure?.[k.key])])),
            total_gross: gross,
            ...deductionValues,
            total_deductions: totalDeductions,
            month_days: mdays, present_days: money(presentDays), leave_days: money(leaveDays),
            lop_days: lop, paid_days: money(mdays - lop),
            leave_deduction: leaveDeduction, net_salary: net,
            bank_name: e.bank_name || '', account_no: e.account_no || '',
            note: !structure ? 'No salary structure on record' : (pt === 0 ? 'PT exempt (employee PT = 0)' : ''),
          },
        });
      }
      return { from, to, mdays, results: out };
    }

    // The list of months, newest first, with what each one totalled.
    app.get('/api/hr/payroll', requireAuth, requireAdmin, hrReady, async (req, res) => {
      try {
        const runs = await q(
          `SELECT r.*,
                  (SELECT COUNT(*) FROM hr_payslips p WHERE p.run_id = r.id) AS employees,
                  (SELECT COALESCE(SUM(p.total_gross),0) FROM hr_payslips p WHERE p.run_id = r.id) AS gross,
                  (SELECT COALESCE(SUM(p.net_salary),0) FROM hr_payslips p WHERE p.run_id = r.id) AS net
             FROM hr_payroll_runs r ORDER BY r.year DESC, r.month DESC LIMIT 60`);
        res.json(runs.map((r) => ({ ...r, monthName: MONTHS[r.month - 1] })));
      } catch (e) { res.status(500).json({ error: e.message }); }
    });

    // One month in full. Before it has been generated this returns a preview
    // computed on the fly, so HR can see what a run would produce — and what
    // is missing from it — without committing anything.
    app.get('/api/hr/payroll/run', requireAuth, requireAdmin, hrReady, async (req, res) => {
      try {
        const now = new Date();
        const year = Number(req.query.year) || now.getFullYear();
        const month = Number(req.query.month) || (now.getMonth() + 1);
        const runs = await q(`SELECT * FROM hr_payroll_runs WHERE year = $1 AND month = $2`, [year, month]);
        const run = runs[0] || null;
        if (run) {
          const slips = await q(`SELECT * FROM hr_payslips WHERE run_id = $1 ORDER BY id ASC`, [run.id]);
          return res.json({ run: { ...run, monthName: MONTHS[month - 1] }, slips, preview: false });
        }
        const settings = await getSettings();
        const { results } = await computeMonth(month, year, settings);
        res.json({
          run: null, preview: true, month, year, monthName: MONTHS[month - 1],
          slips: results.map((r, i) => ({ id: `SAL-${year}-${pad(month, 2)}-${pad(i + 1, 3)}`, ...r.row })),
        });
      } catch (e) { res.status(500).json({ error: e.message }); }
    });

    app.post('/api/hr/payroll/generate', requireAuth, requireAdmin, hrReady, async (req, res) => {
      try {
        const b = req.body || {};
        const now = new Date();
        const year = Number(b.year) || now.getFullYear();
        const month = Number(b.month) || (now.getMonth() + 1);
        if (month < 1 || month > 12) return res.status(400).json({ error: 'Month must be between 1 and 12' });

        const existing = (await q(`SELECT * FROM hr_payroll_runs WHERE year = $1 AND month = $2`, [year, month]))[0];
        if (existing && existing.status === 'finalised') {
          return res.status(409).json({ error: `${MONTHS[month - 1]} ${year} is already finalised. Reopen it first to regenerate.` });
        }
        const runId = existing ? existing.id : `RUN-${year}-${pad(month, 2)}`;

        // Computed BEFORE the transaction opens (it's pure reads) so a bad
        // employee record can't fail mid-transaction; what follows is now
        // BEGIN/COMMIT/ROLLBACK — the old delete-then-insert-loop was plain
        // sequential pool.query() calls, so a crash or a single bad row
        // partway through left the run with its old payslips gone and only
        // some of the new ones written, with nothing flagging the run as
        // incomplete (and nothing stopping it from being finalised as-is).
        const settings = await getSettings();
        const { results } = await computeMonth(month, year, settings);
        const cols = ['id', 'run_id', 'employee_id', 'employee_name', 'designation', 'department', 'branch',
          'month', 'year', ...EARNINGS.map((e) => e.key), 'total_gross',
          ...DEDUCTIONS.map((d) => d.key), 'total_deductions',
          'month_days', 'present_days', 'leave_days', 'lop_days', 'paid_days',
          'leave_deduction', 'net_salary', 'bank_name', 'account_no', 'note'];

        const c = await pool.connect();
        try {
          await c.query('BEGIN');
          if (!existing) {
            await c.query(
              `INSERT INTO hr_payroll_runs (id, month, year, status, generated_by) VALUES ($1,$2,$3,'draft',$4)`,
              [runId, month, year, req.session?.user?.name || ''],
            );
          } else {
            // Back to draft if it had been sent for approval — the mailed figures are gone.
            await c.query(`UPDATE hr_payroll_runs SET generated_at = NOW(), generated_by = $1, status = 'draft' WHERE id = $2`,
              [req.session?.user?.name || '', runId]);
          }
          // A regenerate is a clean rebuild: rows for people no longer in the
          // month (a wrong joining date fixed, say) must not survive as ghosts.
          await c.query(`DELETE FROM hr_payslips WHERE run_id = $1`, [runId]);
          let i = 0;
          for (const r of results) {
            const id = `SAL-${year}-${pad(month, 2)}-${pad(++i, 3)}`;
            const row = { id, run_id: runId, ...r.row };
            await c.query(
              `INSERT INTO hr_payslips (${cols.join(', ')}) VALUES (${cols.map((_, n) => '$' + (n + 1)).join(', ')})`,
              cols.map((c2) => row[c2] ?? ''),
            );
          }
          await c.query('COMMIT');
        } catch (e) {
          await c.query('ROLLBACK').catch(() => {});
          throw e;
        } finally { c.release(); }

        const totals = results.reduce((t, r) => ({
          gross: t.gross + r.row.total_gross, net: t.net + r.row.net_salary,
        }), { gross: 0, net: 0 });
        res.json({ success: true, runId, employees: results.length, gross: money(totals.gross), net: money(totals.net) });
      } catch (e) { res.status(500).json({ error: e.message }); }
    });

    app.post('/api/hr/payroll/finalise', requireAuth, requireSuperAdmin, hrReady, async (req, res) => {
      try {
        const year = Number(req.body?.year), month = Number(req.body?.month);
        const run = (await q(`SELECT * FROM hr_payroll_runs WHERE year = $1 AND month = $2`, [year, month]))[0];
        if (!run) return res.status(404).json({ error: 'Generate the payroll for this month first' });
        await pool.query(`UPDATE hr_payroll_runs SET status = 'finalised', finalised_at = NOW() WHERE id = $1`, [run.id]);
        res.json({ success: true });
      } catch (e) { res.status(500).json({ error: e.message }); }
    });

    // Reopening is owner-only. A finalised month has been paid out and its
    // slips handed over; putting it back in play is a decision, not a click.
    app.post('/api/hr/payroll/reopen', requireAuth, requireSuperAdmin, hrReady, async (req, res) => {
      try {
        const year = Number(req.body?.year), month = Number(req.body?.month);
        await pool.query(
          `UPDATE hr_payroll_runs SET status = 'draft', finalised_at = NULL WHERE year = $1 AND month = $2`, [year, month]);
        res.json({ success: true });
      } catch (e) { res.status(500).json({ error: e.message }); }
    });

    // Hand-editing one figure on a draft slip — an arrear, a one-off bonus, a
    // loan instalment. Totals are always recomputed from the parts, so an edit
    // can never leave a slip that does not add up.
    app.patch('/api/hr/payslip', requireAuth, requireAdmin, hrReady, async (req, res) => {
      try {
        const b = req.body || {};
        const slip = (await q(`SELECT * FROM hr_payslips WHERE id = $1`, [String(b.id || '')]))[0];
        if (!slip) return res.status(404).json({ error: 'Payslip not found' });
        const run = (await q(`SELECT * FROM hr_payroll_runs WHERE id = $1`, [slip.run_id]))[0];
        if (run?.status === 'finalised') return res.status(409).json({ error: 'This month is finalised — reopen it to edit.' });
        // An edit after sending for approval withdraws it — send again.
        if (run?.status === 'sent') await pool.query(`UPDATE hr_payroll_runs SET status = 'draft' WHERE id = $1`, [run.id]);

        const merged = { ...slip };
        for (const k of [...EARNINGS.map((e) => e.key), ...DEDUCTIONS.map((d) => d.key), 'lop_days', 'note']) {
          if (k in b) merged[k] = k === 'note' ? String(b[k]).slice(0, 250) : money(b[k]);
        }
        const gross = money(EARNINGS.reduce((t, e) => t + num(merged[e.key]), 0));
        const ded = money(DEDUCTIONS.reduce((t, d) => t + num(merged[d.key]), 0));
        const mdays = num(merged.month_days) || 30;
        const lop = Math.min(num(merged.lop_days), mdays);
        const leaveDeduction = money((gross / mdays) * lop);
        await pool.query(
          `UPDATE hr_payslips SET ${[...EARNINGS, ...DEDUCTIONS].map((c, i) => `${c.key} = $${i + 1}`).join(', ')},
                  total_gross = $${EARNINGS.length + DEDUCTIONS.length + 1},
                  total_deductions = $${EARNINGS.length + DEDUCTIONS.length + 2},
                  lop_days = $${EARNINGS.length + DEDUCTIONS.length + 3},
                  paid_days = $${EARNINGS.length + DEDUCTIONS.length + 4},
                  leave_deduction = $${EARNINGS.length + DEDUCTIONS.length + 5},
                  net_salary = $${EARNINGS.length + DEDUCTIONS.length + 6},
                  note = $${EARNINGS.length + DEDUCTIONS.length + 7}
            WHERE id = $${EARNINGS.length + DEDUCTIONS.length + 8}`,
          [...[...EARNINGS, ...DEDUCTIONS].map((c) => money(merged[c.key])),
           gross, ded, lop, money(mdays - lop), leaveDeduction, money(gross - ded - leaveDeduction),
           merged.note || '', slip.id],
        );
        res.json({ success: true, net: money(gross - ded - leaveDeduction) });
      } catch (e) { res.status(500).json({ error: e.message }); }
    });

    // The bank's own upload format: who to pay, where, how much. Nothing else
    // belongs in a file that leaves the building.
    app.get('/api/hr/payroll/bank-sheet', requireAuth, requireAdmin, hrReady, async (req, res) => {
      try {
        const year = Number(req.query.year), month = Number(req.query.month);
        const rows = await q(
          `SELECT p.employee_id, p.employee_name, p.net_salary, e.bank_name, e.account_no, e.ifsc
             FROM hr_payslips p LEFT JOIN hr_employees e ON e.id = p.employee_id
            WHERE p.year = $1 AND p.month = $2 AND p.net_salary > 0
            ORDER BY p.employee_id ASC`, [year, month]);
        res.json({ month, year, monthName: MONTHS[month - 1], rows });
      } catch (e) { res.status(500).json({ error: e.message }); }
    });

    /* An employee's own slips. Deliberately not behind requireAdmin — the
       filter is the person's own employee record, so this can never return
       somebody else's pay. */
    app.get('/api/hr/my-payslips', requireAuth, hrReady, async (req, res) => {
      try {
        const user = req.session?.user;
        const emp = (await q(
          `SELECT id FROM hr_employees WHERE user_id = $1 OR (email <> '' AND LOWER(email) = LOWER($2)) OR LOWER(name) = LOWER($3) LIMIT 1`,
          [user?.id || '', user?.email || '', user?.name || ''],
        ).catch(() => []))[0];
        if (!emp) return res.json([]);
        const slips = await q(
          `SELECT p.* FROM hr_payslips p
             JOIN hr_payroll_runs r ON r.id = p.run_id
            WHERE p.employee_id = $1 AND r.status = 'finalised'
            ORDER BY p.year DESC, p.month DESC LIMIT 36`, [emp.id]);
        res.json(slips);
      } catch (e) { res.status(500).json({ error: e.message }); }
    });

    /* The printable slip. Rendered server-side as a self-contained page the
       browser prints (or saves as PDF) — no Drive round-trip, so it works on
       a bad line and leaves no copy of anybody's pay sitting in cloud storage. */
    app.get('/api/hr/payslip/:id/print', requireAuth, hrReady, async (req, res) => {
      try {
        const slip = (await q(`SELECT * FROM hr_payslips WHERE id = $1`, [req.params.id]))[0];
        if (!slip) return res.status(404).send('Payslip not found');
        const user = req.session?.user;
        if (!isAdminUser(user)) {
          const own = (await q(
            `SELECT id FROM hr_employees WHERE id = $1 AND (user_id = $2 OR LOWER(email) = LOWER($3) OR LOWER(name) = LOWER($4))`,
            [slip.employee_id, user?.id || '', user?.email || '', user?.name || ''],
          ).catch(() => []))[0];
          if (!own) return res.status(403).send('Not allowed');
        }
        const emp = (await q(`SELECT * FROM hr_employees WHERE id = $1`, [slip.employee_id]))[0] || {};
        const settings = await getSettings();
        res.set('Content-Type', 'text/html; charset=utf-8').send(payslipHtml(slip, emp, settings));
      } catch (e) { res.status(500).send('Error: ' + esc(e.message)); }
    });
  }

  /* ===================================================================
     HR MIS
     -------------------------------------------------------------------
     One endpoint, one `type` per report, all returning the same
     { title, summary, columns, rows } shape — so the report page renders
     any of them without knowing which it asked for, and a new report is a
     case in this switch rather than a new page.
     =================================================================== */
  function mountReportRoutes() {

    // Whole years of service as of today, which is what "tenure" means to
    // everyone who reads these reports.
    function yearsSince(iso) {
      if (!iso) return null;
      const d = new Date(iso + 'T00:00:00Z');
      if (isNaN(d.getTime())) return null;
      return Math.round(((Date.now() - d.getTime()) / (365.25 * 24 * 3600 * 1000)) * 10) / 10;
    }
    const groupCount = (rows, key) => {
      const m = {};
      for (const r of rows) { const k = String(r[key] || '—'); m[k] = (m[k] || 0) + 1; }
      return Object.entries(m).map(([k, v]) => ({ name: k, count: v })).sort((a, b) => b.count - a.count);
    };

    app.get('/api/hr/reports', requireAuth, requireAdmin, hrReady, async (req, res) => {
      try {
        const now = new Date();
        const type = String(req.query.type || 'summary');
        const year = Number(req.query.year) || now.getFullYear();
        const month = Number(req.query.month) || (now.getMonth() + 1);
        const emps = (await q(`SELECT * FROM hr_employees WHERE ${NOT_MANAGEMENT} ORDER BY id ASC`)).map(shapeEmployee);
        const active = emps.filter((e) => e.status === 'Active');

        if (type === 'summary') {
          const todayIso = isoDate(now);
          const [pendingLeave, todayAtt, todayLeave, runs] = await Promise.all([
            q(`SELECT COUNT(*) AS cnt FROM leaves WHERE status IN ('pending','Pending')`).catch(() => [{ cnt: 0 }]),
            q(`SELECT status, COUNT(*) AS cnt FROM hr_attendance WHERE att_date = $1 GROUP BY status`, [todayIso]).catch(() => []),
            // Who is away right now. Attendance is marked at the end of the day
            // (often not at all), so on most mornings the card above is empty
            // while the leave register already knows exactly who is out — which
            // is the one thing anyone opening this page before lunch wants.
            // Approved only: a request nobody has decided on is not an absence.
            // $1/$2 are the same date; the MySQL translator maps $N positionally
            // so a repeated placeholder would lose a parameter.
            q(`SELECT COALESCE(e.name, l.user_name) AS name, l.leave_type, l.half_day, l.backup_name
                 FROM leaves l LEFT JOIN hr_employees e ON e.id = l.employee_id
                WHERE LOWER(l.status) = 'approved' AND l.from_date <= $1 AND l.to_date >= $2
                ORDER BY name ASC`, [todayIso, todayIso]).catch(() => []),
            q(`SELECT * FROM hr_payroll_runs ORDER BY year DESC, month DESC LIMIT 1`).catch(() => []),
          ]);
          const tenures = active.map((e) => yearsSince(e.doj)).filter((v) => v != null);
          return res.json({
            title: 'HR Overview',
            summary: {
              'Total Employees': emps.length,
              'Active': active.length,
              'Inactive': emps.length - active.length,
              'Departments': new Set(active.map((e) => e.department).filter(Boolean)).size,
              'Average Tenure': tenures.length ? (Math.round((tenures.reduce((a, b) => a + b, 0) / tenures.length) * 10) / 10) + ' yrs' : '—',
              'Pending Leave Requests': Number(pendingLeave[0]?.cnt || 0),
              'Last Payroll': runs[0] ? `${MONTHS[runs[0].month - 1]} ${runs[0].year} (${runs[0].status})` : 'Not run yet',
            },
            byDepartment: groupCount(active, 'department'),
            byBranch: groupCount(active, 'branch'),
            byGender: groupCount(active, 'gender'),
            byDesignation: groupCount(active, 'designation').slice(0, 12),
            todayAttendance: todayAtt.map((r) => ({ name: r.status, count: Number(r.cnt) })),
            todayLeave: todayLeave.map((r) => ({
              name: r.name || '—',
              type: r.leave_type || 'CL',
              half: String(r.half_day || 'full') !== 'full',
              backup: r.backup_name || '',
            })),
          });
        }

        if (type === 'headcount') {
          return res.json({
            title: 'Headcount Register',
            summary: { 'Active': active.length, 'Inactive': emps.length - active.length, 'Total': emps.length },
            columns: ['Code', 'Name', 'Designation', 'Department', 'Branch', 'Date of Joining', 'Tenure (yrs)', 'Status'],
            rows: emps.map((e) => [e.id, e.name, e.designation, e.department, e.branch, e.doj || '—', yearsSince(e.doj) ?? '—', e.status]),
          });
        }

        if (type === 'attrition') {
          const joiners = emps.filter((e) => e.doj && e.doj.slice(0, 4) === String(year));
          const leavers = emps.filter((e) => e.dol && e.dol.slice(0, 4) === String(year));
          // Attrition against the average of opening and closing headcount —
          // the standard denominator, and the one that does not flatter a year
          // in which the company grew.
          const opening = emps.filter((e) => e.doj && e.doj < `${year}-01-01` && (!e.dol || e.dol >= `${year}-01-01`)).length;
          const closing = emps.filter((e) => e.doj && e.doj <= `${year}-12-31` && (!e.dol || e.dol > `${year}-12-31`)).length;
          const avg = (opening + closing) / 2;
          const byMonth = MONTHS.map((m, i) => ({
            name: m,
            joined: joiners.filter((e) => Number(e.doj.slice(5, 7)) === i + 1).length,
            left: leavers.filter((e) => Number(e.dol.slice(5, 7)) === i + 1).length,
          }));
          return res.json({
            title: `Joiners & Leavers — ${year}`,
            summary: {
              'Opening Headcount': opening, 'Joined': joiners.length, 'Left': leavers.length,
              'Closing Headcount': closing,
              'Attrition Rate': avg ? (Math.round((leavers.length / avg) * 1000) / 10) + '%' : '—',
            },
            chart: byMonth,
            columns: ['Code', 'Name', 'Department', 'Joined', 'Left', 'Tenure at exit (yrs)'],
            rows: [...joiners, ...leavers].filter((e, i, a) => a.findIndex((x) => x.id === e.id) === i)
              .map((e) => [e.id, e.name, e.department, e.doj || '—', e.dol || '—',
                e.dol && e.doj ? Math.round(((new Date(e.dol) - new Date(e.doj)) / (365.25 * 864e5)) * 10) / 10 : '—']),
          });
        }

        if (type === 'attendance') {
          const mdays = daysInMonth(year, month);
          const from = `${year}-${pad(month, 2)}-01`;
          const to = `${year}-${pad(month, 2)}-${pad(mdays, 2)}`;
          const att = await q(`SELECT * FROM hr_attendance WHERE att_date BETWEEN $1 AND $2`, [from, to]);
          const byEmp = {};
          for (const a of att) {
            const t = (byEmp[a.employee_id] ||= { present: 0, absent: 0, half: 0, remote: 0, late: 0, hours: 0 });
            if (a.status === 'Present') t.present += 1;
            else if (a.status === 'Absent') t.absent += 1;
            else if (a.status === 'Half Day') t.half += 1;
            else if (a.status === 'Remote') t.remote += 1;
            if (a.late_mark) t.late += 1;
            t.hours += num(a.working_hours);
          }
          const rows = active.map((e) => {
            const t = byEmp[e.id] || { present: 0, absent: 0, half: 0, remote: 0, late: 0, hours: 0 };
            return [e.id, e.name, e.department, t.present, t.remote, t.half, t.absent, t.late, Math.round(t.hours * 10) / 10];
          });
          return res.json({
            title: `Attendance Summary — ${MONTHS[month - 1]} ${year}`,
            summary: {
              'Employees': active.length, 'Days in Month': mdays,
              'Marked Days': att.length,
              'Late Marks': att.filter((a) => a.late_mark).length,
              'Absent Days': att.filter((a) => a.status === 'Absent').length,
            },
            columns: ['Code', 'Name', 'Department', 'Present', 'Remote', 'Half Day', 'Absent', 'Late Marks', 'Hours'],
            rows,
          });
        }

        if (type === 'salary-register') {
          const slips = await q(
            `SELECT * FROM hr_payslips WHERE year = $1 AND month = $2 ORDER BY employee_id ASC`, [year, month]);
          const sum = (k) => money(slips.reduce((t, s) => t + num(s[k]), 0));
          return res.json({
            title: `Salary Register — ${MONTHS[month - 1]} ${year}`,
            summary: {
              'Employees': slips.length,
              'Total Gross': inr(sum('total_gross')),
              'Total Deductions': inr(sum('total_deductions')),
              'Loss of Pay': inr(sum('leave_deduction')),
              'Net Payable': inr(sum('net_salary')),
            },
            columns: ['Slip No', 'Code', 'Name', 'Department', ...EARNINGS.map((e) => e.label), 'Gross',
              ...DEDUCTIONS.map((d) => d.label), 'Deductions', 'LOP Days', 'LOP Amount', 'Net Salary'],
            rows: slips.map((s) => [s.id, s.employee_id, s.employee_name, s.department,
              ...EARNINGS.map((e) => inr(s[e.key])), inr(s.total_gross),
              ...DEDUCTIONS.map((d) => inr(s[d.key])), inr(s.total_deductions),
              num(s.lop_days), inr(s.leave_deduction), inr(s.net_salary)]),
          });
        }

        if (type === 'leave') {
          const types = await leaveTypes();
          const balances = await q(`SELECT * FROM hr_leave_balances WHERE year = $1`, [year]).catch(() => []);
          const taken = await q(
            `SELECT employee_id, leave_type, SUM(total_days) AS days FROM leaves
              WHERE status = 'Approved' AND employee_id IS NOT NULL AND from_date BETWEEN $1 AND $2
              GROUP BY employee_id, leave_type`, [leaveYearFrom(year), leaveYearTo(year)]).catch(() => []);
          const balByKey = {}; for (const b of balances) balByKey[b.employee_id + '|' + b.type_code] = b;
          const takenByKey = {}; for (const t of taken) takenByKey[t.employee_id + '|' + t.leave_type] = num(t.days);
          return res.json({
            title: `Leave Register — ${leaveYearLabel(year)} (April to March)`,
            summary: {
              'Employees': active.length,
              'Leave Days Taken': money(taken.reduce((t, r) => t + num(r.days), 0)),
              'Requests Approved': taken.length,
            },
            columns: ['Code', 'Name', 'Department',
              ...types.flatMap((t) => [`${t.code} Entitled`, `${t.code} Taken`, `${t.code} Balance`])],
            rows: active.map((e) => [e.id, e.name, e.department,
              ...types.flatMap((t) => {
                const b = balByKey[e.id + '|' + t.code] || { opening: 0, accrued: num(t.annual_quota), used: 0 };
                return [money(num(b.opening) + num(b.accrued)), takenByKey[e.id + '|' + t.code] || 0, balanceOf(b)];
              })]),
          });
        }

        if (type === 'celebrations') {
          // Birthdays and work anniversaries falling in the chosen month — the
          // sheet kept a whole tab of formulas for this; here it is a filter.
          const mm = pad(month, 2);
          const bd = active.filter((e) => e.dob && e.dob.slice(5, 7) === mm)
            .sort((a, b) => a.dob.slice(8) .localeCompare(b.dob.slice(8)));
          const wa = active.filter((e) => e.doj && e.doj.slice(5, 7) === mm)
            .sort((a, b) => a.doj.slice(8).localeCompare(b.doj.slice(8)));
          return res.json({
            title: `Birthdays & Work Anniversaries — ${MONTHS[month - 1]}`,
            summary: { 'Birthdays': bd.length, 'Work Anniversaries': wa.length },
            columns: ['Occasion', 'Date', 'Code', 'Name', 'Designation', 'Department', 'Years'],
            rows: [
              ...bd.map((e) => ['Birthday', e.dob.slice(8) + ' ' + MONTHS[month - 1].slice(0, 3), e.id, e.name, e.designation, e.department, yearsSince(e.dob) ? Math.floor(yearsSince(e.dob)) : '—']),
              ...wa.map((e) => ['Work Anniversary', e.doj.slice(8) + ' ' + MONTHS[month - 1].slice(0, 3), e.id, e.name, e.designation, e.department, yearsSince(e.doj) ? Math.floor(yearsSince(e.doj)) : '—']),
            ].sort((a, b) => String(a[1]).localeCompare(String(b[1]))),
          });
        }

        if (type === 'statutory') {
          const slips = await q(`SELECT * FROM hr_payslips WHERE year = $1 AND month = $2 ORDER BY employee_id`, [year, month]);
          const sum = (k) => money(slips.reduce((t, s) => t + num(s[k]), 0));
          return res.json({
            title: `Statutory Deductions — ${MONTHS[month - 1]} ${year}`,
            summary: { 'PF': inr(sum('pf')), 'ESIC': inr(sum('esic')), 'Professional Tax': inr(sum('pt')), 'TDS': inr(sum('tds')) },
            columns: ['Code', 'Name', 'UAN', 'Gross', 'PF', 'ESIC', 'PT', 'TDS', 'Total'],
            rows: await Promise.all(slips.map(async (s) => {
              const e = emps.find((x) => x.id === s.employee_id) || {};
              return [s.employee_id, s.employee_name, e.uan || '—', inr(s.total_gross),
                inr(s.pf), inr(s.esic), inr(s.pt), inr(s.tds),
                inr(num(s.pf) + num(s.esic) + num(s.pt) + num(s.tds))];
            })),
          });
        }

        res.status(400).json({ error: 'Unknown report type: ' + type });
      } catch (e) { res.status(500).json({ error: e.message }); }
    });

    // The reporting tree, straight off hr_employees.reporting_to — the sheet
    // maintained a separate OrganizationChart tab that could and did drift
    // from the master, so this is derived rather than stored.
    //
    // Half the company's reporting lines end at a director or business manager
    // who has a login but was never given an employee record — they draw no
    // salary here, so there is nothing for hr_employees to hold. Resolving a
    // manager against `users` as well means those people appear as the branch
    // they actually are, instead of every one of their reports being stranded
    // at the top of the tree as its own root.
    app.get('/api/hr/org-chart', requireAuth, hrReady, async (req, res) => {
      try {
        const [emps, logins] = await Promise.all([
          q(`SELECT id, name, designation, department, branch, reporting_to, avatar_url
               FROM hr_employees WHERE status = 'Active' ORDER BY name ASC`),
          q(`SELECT id, name, email, department FROM users WHERE active = 1`).catch(() => []),
        ]);

        // An employee row imported under a spoken name — the Directors tab's
        // "Paresh Sir", "Brinda Ma'am" — is shown under the proper spelling of
        // the login it resolves to, so the box and the login are one person on
        // the page even before a re-import repairs the stored row. Renamed
        // before the maps are built, so "Paresh Shah" in someone's
        // reporting_to lands on this box instead of conjuring a second one.
        for (const e of emps) {
          if (HONORIFIC.test(String(e.name || '').trim())) {
            const login = pickByName(e.name, logins);
            if (login) e.name = login.name;
          }
        }

        const byId = new Map(emps.map((e) => [e.id, { ...e, reports: [] }]));

        // Managers who exist only as a login. Keyed 'user:<id>' so a synthetic
        // node can never collide with a real employee code.
        const managerNode = (u) => {
          const nid = 'user:' + u.id;
          if (!byId.has(nid)) {
            byId.set(nid, {
              id: nid, name: u.name, designation: u.department || 'Management',
              department: u.department || '', branch: '', reporting_to: '',
              avatar_url: '', loginOnly: true, email: u.email || '', reports: [],
            });
          }
          return nid;
        };

        for (const e of emps) {
          const node = byId.get(e.id);
          // reporting_to holds a code on records this app created and a plain
          // name on the ones imported from the sheet; accept either. Names go
          // through pickByName so the sheet's "Brinda Ma'am" hangs off the
          // Brinda Kapur node instead of drawing a second box for her.
          const key = String(e.reporting_to || '').trim();
          const empHit = byId.has(key) ? key : (pickByName(key, emps)?.id || null);
          const login = empHit ? null : pickByName(key, logins);
          const parentId = empHit || (login && managerNode(login));
          if (parentId && parentId !== e.id && byId.has(parentId)) byId.get(parentId).reports.push(node);
          else node.orphan = true;
        }

        // Roots are whatever nothing else claims. Walking down from them and
        // promoting anything the walk never reaches keeps a mistyped pair of
        // mutual managers (A reports to B, B reports to A) visible as two
        // branches instead of silently dropping both from the page.
        const roots = [...byId.values()].filter((n) => n.orphan || n.loginOnly);
        const seen = new Set();
        const walk = (n) => { if (seen.has(n.id)) return; seen.add(n.id); n.reports.forEach(walk); };
        roots.forEach(walk);
        for (const n of byId.values()) if (!seen.has(n.id)) { n.cycle = true; roots.push(n); walk(n); }

        const byDepth = (a, b) => (b.reports.length - a.reports.length)
          || String(a.name || '').localeCompare(String(b.name || ''));
        const sortTree = (n) => { n.reports.sort(byDepth); n.reports.forEach(sortTree); };
        roots.sort(byDepth); roots.forEach(sortTree);

        // The company name crowns the chart, so the page does not have to
        // hard-code what the business is called.
        const company = (await getSettings().catch(() => ({})))?.hr_company_name || 'Company';
        res.json({ company, roots, total: emps.length, managers: roots.filter((r) => r.loginOnly).length });
      } catch (e) { res.status(500).json({ error: e.message }); }
    });
  }

  /* ===================================================================
     Assets — the register, assignment, and repairs
     ---------------------------------------------------------------------
     The one list answers two different questions. An Admin asks "what does
     the company own and where is it"; an employee asks "what am I holding".
     Both go through GET /api/hr/assets — the route scopes the answer by who
     is asking, so there is no second endpoint to drift out of step.
     =================================================================== */
  function mountAssetRoutes() {

    const ASSET_FIELDS = [
      'category', 'asset_type', 'name', 'serial_no', 'purchase_date',
      'purchase_cost', 'vendor', 'warranty_till', 'asset_condition', 'notes',
    ];
    const ASSET_DATE_FIELDS = new Set(['purchase_date', 'warranty_till']);

    const shapeAsset = (r) => (r ? {
      ...r,
      purchase_date: isoDate(r.purchase_date),
      warranty_till: isoDate(r.warranty_till),
      assigned_on: isoDate(r.assigned_on),
    } : null);
    const shapeRepair = (r) => (r ? {
      ...r,
      reported_on: isoDate(r.reported_on),
      resolved_on: isoDate(r.resolved_on),
    } : null);

    /* Unique codes follow the ones already on the sheet: LAL-ELE-LAP-002 is
       LAL + the first three letters of the category and type + a sequence per
       prefix. Generated the same way here so a laptop added today sits
       naturally next to the imported ones. */
    const codeChunk = (s, fallback) => {
      const letters = String(s || '').replace(/[^a-zA-Z]/g, '').toUpperCase();
      return (letters.slice(0, 3) || fallback);
    };
    async function nextAssetCode(category, assetType) {
      const prefix = `LAL-${codeChunk(category, 'GEN')}-${codeChunk(assetType, 'AST')}-`;
      return nextCode('hr_assets', 'id', prefix, 3);
    }

    app.get('/api/hr/assets', requireAuth, hrReady, async (req, res) => {
      try {
        const user = req.session?.user;
        if (!isAdminUser(user)) {
          // An employee sees exactly what is booked out to them — matched on
          // their employee code first, their name as the fallback for rows
          // the import could not resolve to a code.
          const me = await selfEmployee(user);
          if (!me) return res.json({ mine: true, assets: [] });
          const rows = await q(
            `SELECT * FROM hr_assets
              WHERE assigned_to = $1 OR (assigned_to = '' AND LOWER(assigned_name) = LOWER($2))
              ORDER BY id ASC`,
            [me.id, me.name],
          );
          return res.json({ mine: true, assets: rows.map(shapeAsset) });
        }

        const { status, category, asset_type: type, q: search } = req.query;
        const where = [];
        const params = [];
        if (status && status !== 'All')     { params.push(status);   where.push(`status = $${params.length}`); }
        if (category && category !== 'All') { params.push(category); where.push(`category = $${params.length}`); }
        if (type && type !== 'All')         { params.push(type);     where.push(`asset_type = $${params.length}`); }
        if (search) {
          params.push('%' + search + '%'); const a = params.length;
          params.push('%' + search + '%'); const b = params.length;
          params.push('%' + search + '%'); const c = params.length;
          where.push(`(id LIKE $${a} OR name LIKE $${b} OR serial_no LIKE $${c})`);
        }
        const rows = await q(
          `SELECT * FROM hr_assets ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id ASC`,
          params,
        );
        res.json({ mine: false, assets: rows.map(shapeAsset) });
      } catch (e) { res.status(500).json({ error: e.message }); }
    });

    // One asset with its repair history — an Admin, or the person holding it.
    app.get('/api/hr/assets/:id', requireAuth, hrReady, async (req, res) => {
      try {
        const rows = await q(`SELECT * FROM hr_assets WHERE id = $1`, [req.params.id]);
        if (!rows[0]) return res.status(404).json({ error: 'Asset not found' });
        const asset = rows[0];
        const user = req.session?.user;
        if (!isAdminUser(user)) {
          const me = await selfEmployee(user);
          const mine = me && (asset.assigned_to === me.id
            || (!asset.assigned_to && String(asset.assigned_name).toLowerCase() === String(me.name).toLowerCase()));
          if (!mine) return res.status(403).json({ error: 'Not allowed' });
        }
        const repairs = await q(
          `SELECT * FROM hr_asset_repairs WHERE asset_id = $1 ORDER BY created_at DESC`,
          [asset.id],
        ).catch(() => []);
        res.json({ asset: shapeAsset(asset), repairs: repairs.map(shapeRepair) });
      } catch (e) { res.status(500).json({ error: e.message }); }
    });

    /* Anyone signed in can add an asset — but what happens next depends on
       who they are. An Admin stocks the register (the row lands Available,
       assignment is a separate step); an employee is recording something
       already in their hands, so the row lands assigned to them on the spot.
       An employee cannot name somebody else — the self-assignment comes from
       their own linked employee record, not from the request body. */
    // Assets added to the old HRMS sheet since the one-off import. Insert-only;
    // { dryRun: true } previews. See importSheetAssets.
    app.post('/api/hr/assets/import-sheet', requireAuth, requireSuperAdmin, hrReady, async (req, res) => {
      try {
        res.json({ success: true, ...(await importSheetAssets({ dryRun: !!(req.body || {}).dryRun })) });
      } catch (e) { res.status(500).json({ error: e.message }); }
    });

    app.post('/api/hr/assets', requireAuth, hrReady, async (req, res) => {
      try {
        const b = req.body || {};
        if (!String(b.name || '').trim()) return res.status(400).json({ error: 'Asset name is required' });

        const user = req.session?.user;
        const admin = isAdminUser(user);
        let me = null;
        if (!admin) {
          me = await selfEmployee(user);
          if (!me) {
            return res.status(400).json({
              error: 'Your login is not linked to an employee record yet — ask HR to run Link Logins, then try again.',
            });
          }
        }

        // Only an Admin may pick the code by hand; an employee always gets a
        // generated one so the LAL-XXX-YYY-NNN sequence stays clean.
        const id = (admin && String(b.id || '').trim().toUpperCase())
          || await nextAssetCode(b.category, b.asset_type);
        const fields = {};
        for (const k of ASSET_FIELDS) {
          fields[k] = ASSET_DATE_FIELDS.has(k) ? (isoDate(b[k]) || null)
                    : k === 'purchase_cost' ? money(b[k])
                    : String(b[k] ?? '').trim();
        }
        fields.status = admin ? 'Available' : 'Assigned';
        fields.assigned_to = admin ? '' : me.id;
        fields.assigned_name = admin ? '' : me.name;
        fields.assigned_on = admin ? null : isoDate(new Date());
        const keys = Object.keys(fields);
        await pool.query(
          `INSERT INTO hr_assets (id, ${keys.join(', ')})
           VALUES ($1, ${keys.map((_, i) => '$' + (i + 2)).join(', ')})`,
          [id, ...keys.map((k) => fields[k])],
        );
        res.json({ success: true, id, status: fields.status });
      } catch (e) {
        if (/duplicate|unique/i.test(e.message)) return res.status(400).json({ error: `Asset code already exists` });
        res.status(500).json({ error: e.message });
      }
    });

    app.patch('/api/hr/assets/:id', requireAuth, requireAdmin, hrReady, async (req, res) => {
      try {
        const b = req.body || {};
        const sets = [];
        const params = [];
        for (const k of ASSET_FIELDS) {
          if (!(k in b)) continue;
          params.push(ASSET_DATE_FIELDS.has(k) ? (isoDate(b[k]) || null)
                    : k === 'purchase_cost' ? money(b[k])
                    : String(b[k] ?? '').trim());
          sets.push(`${k} = $${params.length}`);
        }
        // Status is edited here too (Scrapped, or undoing a mistake) — but
        // assignment fields are not: those only move through /assign, so the
        // status and the who/when columns cannot be edited apart.
        if ('status' in b) {
          const s = String(b.status || '').trim();
          if (!['Available', 'Assigned', 'Under Repair', 'Scrapped'].includes(s)) {
            return res.status(400).json({ error: `Unknown status "${s}"` });
          }
          params.push(s);
          sets.push(`status = $${params.length}`);
        }
        if (!sets.length) return res.status(400).json({ error: 'Nothing to update' });
        params.push(req.params.id);
        const r = await pool.query(`UPDATE hr_assets SET ${sets.join(', ')} WHERE id = $${params.length}`, params);
        if (!r.rowCount) return res.status(404).json({ error: 'Asset not found' });
        res.json({ success: true });
      } catch (e) { res.status(500).json({ error: e.message }); }
    });

    // Owner-only, like every other hard delete in the module. Scrapping an
    // asset is a status ('Scrapped'), not a delete — the register is also the
    // record of what the company bought.
    app.delete('/api/hr/assets/:id', requireAuth, requireSuperAdmin, hrReady, async (req, res) => {
      try {
        await pool.query(`DELETE FROM hr_asset_repairs WHERE asset_id = $1`, [req.params.id]);
        const r = await pool.query(`DELETE FROM hr_assets WHERE id = $1`, [req.params.id]);
        if (!r.rowCount) return res.status(404).json({ error: 'Asset not found' });
        res.json({ success: true });
      } catch (e) { res.status(500).json({ error: e.message }); }
    });

    /* Assign to a person, or hand back to stock (empty employee_id). One
       route for both directions so status and the who/when columns can never
       disagree about whether something is out. */
    app.post('/api/hr/assets/:id/assign', requireAuth, requireAdmin, hrReady, async (req, res) => {
      try {
        const empId = String(req.body?.employee_id || '').trim().toUpperCase();
        const rows = await q(`SELECT * FROM hr_assets WHERE id = $1`, [req.params.id]);
        if (!rows[0]) return res.status(404).json({ error: 'Asset not found' });
        if (!empId) {
          await pool.query(
            `UPDATE hr_assets SET assigned_to = '', assigned_name = '', assigned_on = NULL,
                    status = CASE WHEN status = 'Assigned' THEN 'Available' ELSE status END
              WHERE id = $1`,
            [req.params.id],
          );
          return res.json({ success: true, status: 'Available' });
        }
        const emp = (await q(`SELECT id, name FROM hr_employees WHERE id = $1`, [empId]))[0];
        if (!emp) return res.status(400).json({ error: `No employee ${empId}` });
        await pool.query(
          `UPDATE hr_assets SET assigned_to = $1, assigned_name = $2, assigned_on = $3, status = 'Assigned'
            WHERE id = $4`,
          [emp.id, emp.name, isoDate(new Date()), req.params.id],
        );
        res.json({ success: true, status: 'Assigned', assigned_name: emp.name });
      } catch (e) { res.status(500).json({ error: e.message }); }
    });

    /* ── Repairs ── Opening one puts the asset Under Repair; closing it hands
       the asset back to whoever was holding it, or to stock. ── */

    app.get('/api/hr/asset-repairs', requireAuth, requireAdmin, hrReady, async (req, res) => {
      try {
        const rows = await q(
          `SELECT r.*, a.name AS asset_name, a.assigned_name
             FROM hr_asset_repairs r LEFT JOIN hr_assets a ON a.id = r.asset_id
            ORDER BY CASE WHEN r.status = 'open' THEN 0 ELSE 1 END, r.created_at DESC`,
        );
        res.json(rows.map(shapeRepair));
      } catch (e) { res.status(500).json({ error: e.message }); }
    });

    app.post('/api/hr/assets/:id/repairs', requireAuth, requireAdmin, hrReady, async (req, res) => {
      try {
        const b = req.body || {};
        if (!String(b.issue || '').trim()) return res.status(400).json({ error: 'Describe the issue' });
        const asset = (await q(`SELECT id FROM hr_assets WHERE id = $1`, [req.params.id]))[0];
        if (!asset) return res.status(404).json({ error: 'Asset not found' });
        const id = rowId('REP');
        await pool.query(
          `INSERT INTO hr_asset_repairs (id, asset_id, issue, reported_by, reported_on, vendor, cost, remarks)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [id, asset.id, String(b.issue).trim(), req.session?.user?.name || '',
           isoDate(new Date()), String(b.vendor ?? '').trim(), money(b.cost), String(b.remarks ?? '').trim()],
        );
        await pool.query(`UPDATE hr_assets SET status = 'Under Repair' WHERE id = $1`, [asset.id]);
        res.json({ success: true, id });
      } catch (e) { res.status(500).json({ error: e.message }); }
    });

    app.patch('/api/hr/asset-repairs/:id', requireAuth, requireAdmin, hrReady, async (req, res) => {
      try {
        const b = req.body || {};
        const rep = (await q(`SELECT * FROM hr_asset_repairs WHERE id = $1`, [req.params.id]))[0];
        if (!rep) return res.status(404).json({ error: 'Repair not found' });
        const done = String(b.status || rep.status) === 'done';
        await pool.query(
          `UPDATE hr_asset_repairs SET issue = $1, vendor = $2, cost = $3, remarks = $4,
                  status = $5, resolved_on = $6 WHERE id = $7`,
          [String(b.issue ?? rep.issue).trim(), String(b.vendor ?? rep.vendor).trim(),
           'cost' in b ? money(b.cost) : rep.cost, String(b.remarks ?? rep.remarks).trim(),
           done ? 'done' : 'open', done ? (isoDate(rep.resolved_on) || isoDate(new Date())) : null,
           rep.id],
        );
        if (done && rep.status !== 'done') {
          // Back from the shop: to its holder if it still has one, else stock.
          // Only when no other repair is still open on it.
          const open = await q(
            `SELECT id FROM hr_asset_repairs WHERE asset_id = $1 AND status = 'open' AND id <> $2 LIMIT 1`,
            [rep.asset_id, rep.id],
          );
          if (!open.length) {
            await pool.query(
              `UPDATE hr_assets SET status = CASE WHEN assigned_to <> '' OR assigned_name <> ''
                      THEN 'Assigned' ELSE 'Available' END
                WHERE id = $1 AND status = 'Under Repair'`,
              [rep.asset_id],
            );
          }
        }
        res.json({ success: true });
      } catch (e) { res.status(500).json({ error: e.message }); }
    });
  }

  /* ===================================================================
     Settings, user linking, and the one-time import from the old sheet
     =================================================================== */
  function mountAdminRoutes() {

    /* ── Policies ── read by every employee, edited by Admin. ── */
    app.get('/api/hr/policies', requireAuth, hrReady, async (req, res) => {
      try {
        // Each policy links back to the original document in management's
        // Drive folder — the seed knows which file it was taken from.
        const { POLICIES, docUrl } = require('./hr-policies-seed.js');
        const docs = Object.fromEntries(POLICIES.map((p) => [p.id, p.doc]));
        const rows = await q(`SELECT id, title, body, sort_order, updated_by, updated_at
                                FROM hr_policies ORDER BY sort_order ASC, title ASC`);
        res.json(rows.map((r) => ({ ...r, doc_url: docUrl(docs[r.id]), doc_name: docs[r.id]?.name || '' })));
      } catch (e) { res.status(500).json({ error: e.message }); }
    });

    app.post('/api/hr/policies', requireAuth, requireAdmin, hrReady, async (req, res) => {
      try {
        const b = req.body || {};
        const id = String(b.id || '').trim();
        if (!id) return res.status(400).json({ error: 'id is required' });
        const r = await pool.query(
          `UPDATE hr_policies SET title = COALESCE($1, title), body = COALESCE($2, body),
                  updated_by = $3, updated_at = NOW() WHERE id = $4`,
          [b.title ?? null, b.body ?? null, req.session?.user?.name || '', id],
        );
        if (!r.rowCount) return res.status(404).json({ error: 'No such policy' });
        res.json({ success: true });
      } catch (e) { res.status(500).json({ error: e.message }); }
    });

    app.get('/api/hr/settings', requireAuth, requireAdmin, hrReady, async (req, res) => {
      try { res.json(await getSettings()); }
      catch (e) { res.status(500).json({ error: e.message }); }
    });

    app.post('/api/hr/settings', requireAuth, requireAdmin, hrReady, async (req, res) => {
      try {
        const b = req.body || {};
        for (const k of Object.keys(HR_DEFAULTS)) {
          if (k in b) await setSetting(k, b[k]);
        }
        res.json({ success: true, settings: await getSettings() });
      } catch (e) { res.status(500).json({ error: e.message }); }
    });

    /* Ties employee records to login accounts by email, so punching in, "my
       payslips" and "my leave" find the right person. Only fills blanks — a
       link HR set by hand is never overwritten by a guess. */
    app.post('/api/hr/link-users', requireAuth, requireAdmin, hrReady, async (req, res) => {
      try {
        const [emps, users] = await Promise.all([
          q(`SELECT id, name, email, user_id FROM hr_employees`),
          q(`SELECT id, name, email FROM users`),
        ]);
        // A key shared by two logins (or an email two employees carry) is no
        // identity — it is mapped to null and skipped, never guessed.
        const byEmail = new Map();
        const byName = new Map();
        const put = (m, k, v) => { if (k) m.set(k, m.has(k) ? null : v); };
        for (const u of users) {
          put(byEmail, String(u.email || '').trim().toLowerCase(), u.id);
          put(byName, String(u.name || '').trim().toLowerCase(), u.id);
        }
        const empMail = new Map();
        for (const e of emps) {
          const k = String(e.email || '').trim().toLowerCase();
          if (k) empMail.set(k, (empMail.get(k) || 0) + 1);
        }
        const taken = new Set(emps.map((e) => e.user_id).filter(Boolean));
        let linked = 0;
        const unmatched = [];
        for (const e of emps) {
          if (e.user_id) continue;
          const mail = String(e.email || '').trim().toLowerCase();
          const uid = (mail && empMail.get(mail) === 1 ? byEmail.get(mail) : null)
                   || byName.get(String(e.name || '').trim().toLowerCase());
          if (uid && taken.has(uid)) { unmatched.push(`${e.id} — ${e.name}`); continue; }
          if (uid) taken.add(uid);
          if (!uid) { unmatched.push(`${e.id} — ${e.name}`); continue; }
          await pool.query(`UPDATE hr_employees SET user_id = $1 WHERE id = $2`, [uid, e.id]);
          linked += 1;
        }
        res.json({ success: true, linked, unmatched });
      } catch (e) { res.status(500).json({ error: e.message }); }
    });

    /* ── Import from the old HRMS spreadsheet ─────────────────────────
       Owner-only and idempotent: every write is an upsert keyed on the id
       the sheet already carries (MUM014, SAL-2026-04-009, HOL001), so
       running it twice changes nothing and running it after a month of live
       use only tops up what is genuinely new. `dryRun` reports what it would
       do without touching a row. ─────────────────────────────────────── */
    app.post('/api/hr/import-sheet', requireAuth, requireSuperAdmin, hrReady, async (req, res) => {
      try {
        const b = req.body || {};
        const settings = await getSettings();
        const sheetId = String(b.sheetId || settings.hr_sheet_id || '').trim();
        if (!sheetId) return res.status(400).json({ error: 'No HRMS sheet id configured' });
        /* Auth comes from the host's getGoogleAuth(), never from a second copy
           built here. That helper exists because a PEM private key does not
           survive a hosting panel's environment editor intact — surrounding
           quotes get kept, CRLF sneaks in, only some escaped "\n" sequences
           become real newlines, and long values get truncated outright — so
           production sets GOOGLE_PRIVATE_KEY_B64 instead and the helper
           decodes that first. This route originally read GOOGLE_PRIVATE_KEY
           directly and did the one naive \n replacement, which works on a
           developer's machine and fails on the server with OpenSSL's
           "error:1E08010C:DECODER routines::unsupported" — a message that
           says nothing about why. Every other Google call in the app already
           goes through the helper; this one now does too. */
        const dryRun = !!b.dryRun;
        const auth = ctx.getGoogleAuth ? ctx.getGoogleAuth() : null;
        if (!auth) {
          return res.status(400).json({
            error: 'Google service account is not configured on the server — set GOOGLE_SERVICE_ACCOUNT_EMAIL and '
                 + 'GOOGLE_PRIVATE_KEY_B64 (or GOOGLE_PRIVATE_KEY) in the environment.',
          });
        }
        const { google } = require('googleapis');
        const sheets = google.sheets({ version: 'v4', auth });

        const TABS = ['EmployeeDetails', 'Directors Salary Details', 'HolidayList', 'Leave', 'Attendance', 'Salary',
                      'Assets', 'Assets Repair'];
        let batch;
        try {
          batch = await sheets.spreadsheets.values.batchGet({
            spreadsheetId: sheetId,
            ranges: TABS.map((t) => `'${t}'!A1:BD2000`),
            valueRenderOption: 'FORMATTED_VALUE',
          });
        } catch (err) {
          /* Google's own wording is no help to whoever is standing at this
             button, so the three failures that actually happen are named.
             The quota one matters most: it reads like a hard failure but is
             a per-minute cap that clears on its own — and pressing the button
             again immediately is exactly what makes it worse. */
          const raw = err.message || '';
          let msg = raw;
          if (/permission/i.test(raw)) {
            msg = `The sheet is not shared with ${process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL} — give that address Viewer access, then try again.`;
          } else if (/quota|rate limit|too many requests|\b429\b/i.test(raw)) {
            msg = 'Google\'s per-minute read limit for this project has been reached. Nothing was written. '
                + 'Wait about a minute and press Preview again — pressing it repeatedly keeps the limit used up.';
          } else if (/not found|requested entity was not found/i.test(raw)) {
            msg = 'No spreadsheet with that id — check the HRMS sheet id in HR settings, or paste the id above.';
          }
          console.error('[hrms] sheet read failed:', raw);
          return res.status(400).json({ error: msg });
        }

        // Sheets come back as arrays of arrays; turn each tab into objects
        // keyed by its own header row so the mapping below reads by column name.
        const tab = {};
        (batch.data.valueRanges || []).forEach((vr, i) => {
          const v = vr.values || [];
          const head = v[0] || [];
          tab[TABS[i]] = v.slice(1).map((r) => Object.fromEntries(head.map((k, n) => [k, r[n] ?? ''])));
        });
        const val = (r, k) => { const s = String(r[k] ?? '').trim(); return s === '#N/A' ? '' : s; };
        const counts = { employees: 0, directors: 0, structures: 0, balances: 0, holidays: 0, leaves: 0, attendance: 0, payslips: 0, assets: 0, assetRepairs: 0, skipped: [] };

        /* Employees + their salary structure + their leave balances. The
           sheet carried all three on one very wide row; they land in three
           tables here, which is what makes history and payroll possible. */
        const year = leaveYearNow();
        const types = await leaveTypes();
        async function importPerson(r, code, empType, nameKey) {
          const name = val(r, nameKey);
          if (!code || !name) return false;
          const doj = sheetDate(val(r, 'DOJ'), 'dmy');
          const fields = {
            name,
            email: val(r, 'Email ID'), phone: val(r, 'Contact No'),
            designation: val(r, 'Designation'), department: await canonicalDept(val(r, 'Department')),
            branch: val(r, 'Branch') || 'Mumbai',
            doj, dol: sheetDate(val(r, 'DOL'), 'dmy'),
            status: val(r, 'Employee Status') || 'Active',
            emp_type: empType,
            address: val(r, 'Addresses'), blood_group: val(r, 'Blood Group').slice(0, 8),
            gender: val(r, 'Gender'), dob: sheetDate(val(r, 'DOB'), 'dmy'),
            marital_status: val(r, 'Married Status'), experience: val(r, 'Experience'),
            qualification: '', reporting_to: val(r, 'Reporting to'),
            emergency_name: '', emergency_phone: '',
            uan: val(r, 'UAN'), aadhar_no: val(r, 'Aadhar Card No.'), aadhar_url: val(r, 'Aadhar Card (Upload)'),
            pan_no: val(r, 'Pan Card No'), pan_url: val(r, 'Pan Card (Upload)'),
            bank_name: val(r, 'Bank Name'), account_no: val(r, 'Account No'), ifsc: val(r, 'IFSC Code'),
            avatar_url: val(r, 'Avatar URL'), notes: val(r, 'Notes'),
            user_id: null, probation_months: 0, confirmed_on: null,
          };
          if (!dryRun) {
            const keys = Object.keys(fields);
            await pool.query(
              `INSERT INTO hr_employees (id, ${keys.join(', ')})
               VALUES ($1, ${keys.map((_, i) => '$' + (i + 2)).join(', ')})
               ON CONFLICT (id) DO UPDATE SET ${keys.map((k, i) => `${k} = $${keys.length + 2 + i}`).join(', ')}`,
              [code, ...keys.map((k) => fields[k]), ...keys.map((k) => fields[k])],
            );
            // The structure is dated from the joining date where there is one,
            // so a payslip for any past month finds a basis to compute from.
            const structure = {
              basic: money(val(r, 'Basic')), hra: money(val(r, 'HRA')),
              education_allow: money(val(r, 'Education Allowance')),
              conveyance_allow: money(val(r, 'Conveyance Allowance')),
              telephone_allow: money(val(r, 'Telephone Allowance')),
              medical_allow: money(val(r, 'Medical Allowance')),
              special_allow: money(val(r, 'Special Allowance')),
              bonus: money(val(r, 'Bonus')), arrears: money(val(r, 'Arrears')),
              pt: money(val(r, 'Tax Deduction (PT)')), loan: money(val(r, 'Loan Deduction')),
              pf: money(val(r, 'PF')), esic: money(val(r, 'ESIC')), tds: money(val(r, 'TDS')),
            };
            if (Object.values(structure).some((v) => v > 0)) {
              const sKeys = Object.keys(structure);
              await pool.query(
                `INSERT INTO hr_salary_structure (id, employee_id, effective_from, ${sKeys.join(', ')}, remarks, created_by)
                 VALUES ($1,$2,$3,${sKeys.map((_, i) => '$' + (i + 4)).join(', ')},$${sKeys.length + 4},$${sKeys.length + 5})
                 ON CONFLICT (id) DO UPDATE SET ${sKeys.map((k, i) => `${k} = $${sKeys.length + 6 + i}`).join(', ')}`,
                ['SS-IMPORT-' + code, code, doj || '2020-04-01', ...sKeys.map((k) => structure[k]),
                 'Imported from HRMS sheet', 'import', ...sKeys.map((k) => structure[k])],
              );
              counts.structures += 1;
            }
            // "Leave PL 23 / Remaining PL 16" on the sheet is an entitlement
            // and a balance; here that is accrued 23 with 7 already used.
            for (const t of types) {
              const entitled = val(r, `Leave ${t.code}`);
              const remaining = val(r, `Remaining ${t.code}`);
              if (entitled === '' && remaining === '') continue;
              const accrued = entitled === '' ? num(t.annual_quota) : num(entitled);
              const used = remaining === '' ? 0 : Math.max(0, accrued - num(remaining));
              await pool.query(
                `INSERT INTO hr_leave_balances (employee_id, year, type_code, opening, accrued, used)
                 VALUES ($1,$2,$3,0,$4,$5) ON CONFLICT (employee_id, year, type_code) DO UPDATE SET accrued = $6, used = $7`,
                [code, year, t.code, accrued, used, accrued, used],
              );
              counts.balances += 1;
            }
          }
          return true;
        }

        for (const r of (tab['EmployeeDetails'] || [])) {
          const code = val(r, 'Employee ID').toUpperCase();
          if (!code) continue;
          if (await importPerson(r, code, 'Staff', 'Employee Name')) counts.employees += 1;
        }
        // Directors sit on their own tab with no employee code at all, so they
        // are given one (DIR001…) keyed on the order they appear — stable
        // across re-imports because the tab is append-only.
        //
        // The tab's Boss column names them the way the office speaks — "Brinda
        // Ma'am", "Paresh Sir" — and stored that way each director became a
        // second person on the org chart beside their own login. Resolve the
        // spoken name to the login's proper spelling before the row is
        // written; the upsert then also repairs rows an earlier import stored
        // under the spoken name. A director with no matching login keeps the
        // sheet's spelling — a spoken name is still a better row than none.
        let d = 0;
        const loginRows = await q(`SELECT name, email FROM users WHERE active = 1`).catch(() => []);
        for (const r of (tab['Directors Salary Details'] || [])) {
          const name = val(r, 'Boss');
          if (!name) continue;
          const login = pickByName(name, loginRows);
          if (login) {
            r['Boss'] = login.name;
            if (!val(r, 'Email ID') && login.email) r['Email ID'] = login.email;
          }
          const code = 'DIR' + pad(++d, 3);
          if (await importPerson(r, code, 'Director', 'Boss')) counts.directors += 1;
        }

        for (const r of (tab['HolidayList'] || [])) {
          const id = val(r, 'Holiday ID');
          const date = sheetDate(val(r, 'Date'), 'dmy');
          const name = val(r, 'Title');
          if (!id || !date || !name) continue;
          if (!dryRun) {
            await pool.query(
              `INSERT INTO holidays (id, date, name, type, branch, applies_to, notes) VALUES ($1,$2,$3,$4,$5,$6,$7)
               ON CONFLICT (id) DO UPDATE SET date = $8, name = $9, type = $10, branch = $11, applies_to = $12, notes = $13`,
              [id, date, name, val(r, 'Type (Public/Company/NonHoliday)') || 'Public',
               val(r, 'Region/Branch') || 'All', val(r, 'Applies To (Dept/All)') || 'All', val(r, 'Notes'),
               date, name, val(r, 'Type (Public/Company/NonHoliday)') || 'Public',
               val(r, 'Region/Branch') || 'All', val(r, 'Applies To (Dept/All)') || 'All', val(r, 'Notes')],
            );
          }
          counts.holidays += 1;
        }

        for (const r of (tab['Leave'] || [])) {
          const sid = val(r, 'Leave ID');
          const from = sheetDate(val(r, 'Start Date'), 'mdy');
          const to = sheetDate(val(r, 'End Date'), 'mdy') || from;
          const empId = val(r, 'Employee ID').toUpperCase();
          if (!sid || !from || !empId) continue;
          const id = 'LVS' + pad(sid, 4);
          if (!dryRun) {
            await pool.query(
              `INSERT INTO leaves (id, user_id, user_name, employee_id, type, leave_type, half_day, total_days,
                                   from_date, to_date, reason, status, approver, approver_email, approver_name,
                                   approver_comments, balance_after)
               VALUES ($1,NULL,$2,$3,'Leave',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
               ON CONFLICT (id) DO UPDATE SET leave_type = $16, half_day = $17, total_days = $18,
                 from_date = $19, to_date = $20, status = $21, balance_after = $22`,
              [id, val(r, 'Employee Name'), empId,
               val(r, 'Leave Type') || 'CL', val(r, 'Half Day') || 'full', num(val(r, 'Total Days')),
               from, to, val(r, 'Reason'), val(r, 'Status') || 'Approved',
               val(r, 'Approval Authority') || 'HOD', val(r, 'Approver Email'), val(r, 'Approval Authority'),
               val(r, 'Approver Comments'), val(r, 'Leave Balance After') === '' ? null : num(val(r, 'Leave Balance After')),
               val(r, 'Leave Type') || 'CL', val(r, 'Half Day') || 'full', num(val(r, 'Total Days')),
               from, to, val(r, 'Status') || 'Approved',
               val(r, 'Leave Balance After') === '' ? null : num(val(r, 'Leave Balance After'))],
            );
          }
          counts.leaves += 1;
        }

        for (const r of (tab['Attendance'] || [])) {
          const empId = val(r, 'Employee ID').toUpperCase();
          const date = sheetDate(val(r, 'Date'), 'mdy');
          if (!empId || !date) continue;
          if (!dryRun) {
            await pool.query(
              `INSERT INTO hr_attendance (id, employee_id, att_date, check_in, check_out, in_lat, in_lon,
                                          out_lat, out_lon, device, working_hours, late_mark, status, notes, marked_by)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'import')
               ON CONFLICT (employee_id, att_date) DO UPDATE SET check_in = $15, check_out = $16,
                 working_hours = $17, late_mark = $18, status = $19`,
              ['ATTIMP' + empId + date.replace(/-/g, ''), empId, date,
               sheetDateTime(val(r, 'CheckIn Time'), 'mdy'), sheetDateTime(val(r, 'CheckOut Time'), 'mdy'),
               val(r, 'CheckIn Lat'), val(r, 'CheckIn Lon'), val(r, 'CheckOut Lat'), val(r, 'CheckOut Lon'),
               val(r, 'Device/IP').slice(0, 250), num(val(r, 'Working Hours')),
               /late/i.test(val(r, 'Late Mark')) ? 1 : 0, val(r, 'Status') || 'Present', val(r, 'Notes'),
               sheetDateTime(val(r, 'CheckIn Time'), 'mdy'), sheetDateTime(val(r, 'CheckOut Time'), 'mdy'),
               num(val(r, 'Working Hours')), /late/i.test(val(r, 'Late Mark')) ? 1 : 0, val(r, 'Status') || 'Present'],
            );
          }
          counts.attendance += 1;
        }

        /* Historic payslips come across as finalised runs — they were paid,
           and nothing about a closed month should be recomputable here. */
        const runsSeen = new Set();
        for (const r of (tab['Salary'] || [])) {
          const id = val(r, 'Salary ID');
          const empId = val(r, 'Employee ID').toUpperCase();
          const month = Number(val(r, 'Month')), yr = Number(val(r, 'Year'));
          if (!id || !empId || !month || !yr) continue;
          const runId = `RUN-${yr}-${pad(month, 2)}`;
          if (!dryRun && !runsSeen.has(runId)) {
            runsSeen.add(runId);
            await pool.query(
              `INSERT INTO hr_payroll_runs (id, month, year, status, generated_by, finalised_at, notes)
               VALUES ($1,$2,$3,'finalised','HRMS sheet import',NOW(),'Imported from the old HRMS spreadsheet')
               ON CONFLICT (year, month) DO NOTHING`,
              [runId, month, yr],
            );
          }
          if (!dryRun) {
            const gross = money(val(r, 'Total Gross'));
            const ded = money(val(r, 'Total Deductions'));
            const lopAmt = money(val(r, 'Leave Deduction Amount'));
            const mdays = daysInMonth(yr, month);
            const lop = money(val(r, 'UL Leave Days'));
            await pool.query(
              `INSERT INTO hr_payslips (id, run_id, employee_id, employee_name, month, year,
                 basic, hra, education_allow, conveyance_allow, telephone_allow, medical_allow, special_allow,
                 bonus, arrears, total_gross, pt, loan, pf, esic, tds, total_deductions,
                 month_days, lop_days, paid_days, leave_deduction, net_salary, note)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28)
               ON CONFLICT (id) DO UPDATE SET total_gross = $29, total_deductions = $30, net_salary = $31`,
              [id, runId, empId, val(r, 'Employee Name'), month, yr,
               money(val(r, 'Basic')), money(val(r, 'HRA')), money(val(r, 'Education Allowance')),
               money(val(r, 'Conveyance Allowance')), money(val(r, 'Telephone Allowance')),
               money(val(r, 'Medical Allowance')), money(val(r, 'Special Allowance')),
               money(val(r, 'Bonus')), money(val(r, 'Arrears')), gross,
               money(val(r, 'Tax Deduction (PT)')), money(val(r, 'Loan Deduction')), money(val(r, 'PF')),
               money(val(r, 'ESIC')), money(val(r, 'TDS')), ded,
               mdays, lop, money(mdays - lop), lopAmt, money(val(r, 'Final Net Salary')),
               'Imported from the old HRMS spreadsheet',
               gross, ded, money(val(r, 'Final Net Salary'))],
            );
          }
          counts.payslips += 1;
        }

        /* The asset register — mapped against the tab's actual header row:
           Asset ID | Unique Code | Category | Asset Type | Asset Name |
           Serial No | Assigned To | Assigned To Name | Assigned On |
           Returned On | Condition | Status | Notes.

           "Assigned To" already carries the employee code (MUM002); the name
           column rides along for rows whose code matches nobody. The date
           columns mix both orders in one column — a real date renders
           m/d/yyyy in the sheet's locale while a hand-typed one stays
           dd/mm/yyyy — so try the locale's order first and fall back to the
           other before giving up on a date. */
        const flexDate = (v) => sheetDate(v, 'mdy') || sheetDate(v, 'dmy');
        const empByName = new Map();
        for (const e of await q(`SELECT id, name FROM hr_employees`).catch(() => [])) {
          empByName.set(String(e.name).trim().toLowerCase(), e.id);
        }
        for (const r of (tab['Assets'] || [])) {
          const code = val(r, 'Unique Code').toUpperCase();
          const name = val(r, 'Asset Name');
          if (!code || !name) continue;
          const holder = val(r, 'Assigned To Name');
          const empId = val(r, 'Assigned To').toUpperCase()
                     || empByName.get(holder.trim().toLowerCase()) || '';
          const returned = flexDate(val(r, 'Returned On'));
          const stillHeld = (empId || holder) && !returned;
          let status = val(r, 'Status') || (stillHeld ? 'Assigned' : 'Available');
          if (!stillHeld && /^assigned$/i.test(status)) status = 'Available';
          const fields = {
            category: val(r, 'Category'),
            asset_type: val(r, 'Asset Type'),
            name,
            serial_no: val(r, 'Serial No'),
            asset_condition: val(r, 'Condition'),
            status,
            assigned_to: stillHeld ? empId : '',
            assigned_name: stillHeld ? holder : '',
            assigned_on: stillHeld ? flexDate(val(r, 'Assigned On')) : null,
            notes: val(r, 'Notes'),
          };
          // purchase_* / vendor / warranty_till are deliberately absent: the
          // sheet never carried them, and a re-import must not blank out what
          // HR has since typed into this app.
          if (!dryRun) {
            const keys = Object.keys(fields);
            await pool.query(
              `INSERT INTO hr_assets (id, ${keys.join(', ')})
               VALUES ($1, ${keys.map((_, i) => '$' + (i + 2)).join(', ')})
               ON CONFLICT (id) DO UPDATE SET ${keys.map((k, i) => `${k} = $${keys.length + 2 + i}`).join(', ')}`,
              [code, ...keys.map((k) => fields[k]), ...keys.map((k) => fields[k])],
            );
          }
          counts.assets += 1;
        }

        /* Assets Repair — actual headers: Unique Repair ID | (a copy of the
           asset's columns) | Repair Date | Repair Amount | Upload Attachment |
           Approval Status | Rejection Reason | Repair Notes | Added Date.
           There is no separate "issue" column: the description lives in
           Repair Notes (falling back to the asset-row Notes). A repair is
           closed when the asset came back (Returned On) or the request was
           rejected; only a still-open one flips the asset to Under Repair. */
        let repSeq = 0;
        for (const r of (tab['Assets Repair'] || [])) {
          repSeq += 1;
          const assetCode = val(r, 'Unique Code').toUpperCase();
          if (!assetCode) continue;
          const id = 'REPIMP' + pad(val(r, 'Unique Repair ID') || repSeq, 4);
          const issue = val(r, 'Repair Notes') || val(r, 'Notes') || 'Repair';
          const returned = flexDate(val(r, 'Returned On'));
          const approval = val(r, 'Approval Status');
          const done = !!returned || /reject/i.test(approval);
          const remarks = [approval && `Approval: ${approval}`, val(r, 'Rejection Reason')]
            .filter(Boolean).join(' — ');
          if (!dryRun) {
            await pool.query(
              `INSERT INTO hr_asset_repairs (id, asset_id, issue, reported_by, reported_on, vendor, cost, status, resolved_on, remarks)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
               ON CONFLICT (id) DO UPDATE SET issue = $11, cost = $12, status = $13, resolved_on = $14, remarks = $15`,
              [id, assetCode, issue, val(r, 'Assigned To Name'),
               flexDate(val(r, 'Repair Date')) || flexDate(val(r, 'Added Date')),
               '', money(val(r, 'Repair Amount')),
               done ? 'done' : 'open', returned, remarks,
               issue, money(val(r, 'Repair Amount')),
               done ? 'done' : 'open', returned, remarks],
            );
            // A still-open repair also marks the asset itself.
            if (!done) await pool.query(`UPDATE hr_assets SET status = 'Under Repair' WHERE id = $1`, [assetCode]).catch(() => {});
          }
          counts.assetRepairs += 1;
        }

        res.json({ success: true, dryRun, counts });
      } catch (e) { res.status(500).json({ error: e.message }); }
    });
  }
}

/* ── The printable payslip ────────────────────────────────────────────
   One page, no external assets, sized for A4. It opens in a tab and calls
   print() on load, so "download the slip" is the browser's own Save as PDF
   and there is no server-side PDF pipeline to keep alive. ─────────────── */
function payslipHtml(slip, emp, settings) {
  const period = `${MONTHS[slip.month - 1]} ${slip.year}`;
  const earnRows = EARNINGS.filter((e) => num(slip[e.key]) !== 0);
  const dedRows = DEDUCTIONS.filter((d) => num(slip[d.key]) !== 0);
  const lines = Math.max(earnRows.length, dedRows.length, 5);
  const cell = (row, side) => {
    const list = side === 'e' ? earnRows : dedRows;
    const item = list[row];
    if (!item) return '<td></td><td class="amt"></td>';
    return `<td>${esc(item.label)}</td><td class="amt">${inr(slip[item.key])}</td>`;
  };
  const field = (label, value) => `<div class="f"><span>${esc(label)}</span><b>${esc(value || '—')}</b></div>`;

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8" />
<title>Payslip ${esc(slip.id)} — ${esc(slip.employee_name)}</title>
<style>
  * { box-sizing: border-box; }
  body { font-family: -apple-system, "Segoe UI", Roboto, Arial, sans-serif; margin: 0; background: #f1f5f9; color: #0f172a; }
  .sheet { width: 210mm; min-height: 297mm; margin: 12px auto; background: #fff; padding: 16mm 14mm; }
  h1 { font-size: 17px; margin: 0; letter-spacing: -.01em; }
  .addr { font-size: 10.5px; color: #475569; margin-top: 3px; line-height: 1.45; }
  .title { text-align: center; margin: 18px 0 14px; font-size: 13px; font-weight: 700;
           text-transform: uppercase; letter-spacing: .08em; border-top: 1.5px solid #0f172a;
           border-bottom: 1.5px solid #0f172a; padding: 7px 0; }
  .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 0 24px; margin-bottom: 14px; }
  .f { display: flex; justify-content: space-between; gap: 10px; font-size: 11px; padding: 3.5px 0; border-bottom: 1px dotted #cbd5e1; }
  .f span { color: #64748b; }
  .f b { font-weight: 600; text-align: right; }
  table { width: 100%; border-collapse: collapse; font-size: 11px; }
  th { background: #f8fafc; text-align: left; padding: 6px 8px; border: 1px solid #cbd5e1;
       font-size: 10px; text-transform: uppercase; letter-spacing: .05em; color: #475569; }
  td { padding: 5px 8px; border: 1px solid #e2e8f0; height: 22px; }
  td.amt, th.amt { text-align: right; }
  tfoot td { font-weight: 700; background: #f8fafc; border-color: #cbd5e1; }
  .net { margin-top: 14px; padding: 11px 14px; background: #f0fdf4; border: 1.5px solid #86efac;
         border-radius: 8px; display: flex; justify-content: space-between; align-items: center; }
  .net .label { font-size: 12px; font-weight: 700; color: #14532d; }
  .net .value { font-size: 19px; font-weight: 800; color: #14532d; }
  .words { font-size: 10.5px; color: #475569; margin-top: 6px; font-style: italic; }
  .note { margin-top: 10px; font-size: 10px; color: #b45309; }
  .foot { margin-top: 26px; display: flex; justify-content: space-between; font-size: 10px; color: #64748b; }
  .sign { text-align: center; }
  .sign .line { border-top: 1px solid #94a3b8; width: 130px; margin-bottom: 4px; }
  .disclaimer { margin-top: 22px; font-size: 9px; color: #94a3b8; text-align: center; }
  .bar { position: fixed; top: 0; left: 0; right: 0; background: #0f172a; color: #fff; padding: 8px 14px;
         font-size: 12px; display: flex; gap: 10px; justify-content: center; align-items: center; }
  .bar button { font: inherit; padding: 4px 14px; border-radius: 6px; border: none; cursor: pointer;
                background: #38bdf8; color: #04263a; font-weight: 700; }
  @media print { .bar { display: none; } body { background: #fff; } .sheet { margin: 0; width: auto; padding: 12mm; } @page { size: A4; margin: 0; } }
</style></head>
<body>
<div class="bar">Press Ctrl+P (or use the button) and choose “Save as PDF”. <button onclick="window.print()">Print / Save PDF</button></div>
<div class="sheet">
  <h1>${esc(settings.hr_company_name)}</h1>
  <div class="addr">${esc(settings.hr_company_address)}${settings.hr_company_phone ? ' &middot; Ph: ' + esc(settings.hr_company_phone) : ''}</div>
  <div class="title">Salary Slip for ${esc(period)}</div>
  <div class="grid">
    ${field('Employee Code', slip.employee_id)}
    ${field('Slip No', slip.id)}
    ${field('Employee Name', slip.employee_name)}
    ${field('Designation', slip.designation || emp.designation)}
    ${field('Department', slip.department || emp.department)}
    ${field('Branch', slip.branch || emp.branch)}
    ${field('Date of Joining', isoDate(emp.doj) || '—')}
    ${field('Bank / A/c No', [emp.bank_name, emp.account_no].filter(Boolean).join(' — '))}
    ${field('PAN', emp.pan_no)}
    ${field('UAN', emp.uan)}
    ${field('Days in Month', slip.month_days)}
    ${field('Paid Days', `${num(slip.paid_days)}${num(slip.lop_days) ? ` (LOP ${num(slip.lop_days)})` : ''}`)}
  </div>
  <table>
    <thead><tr>
      <th style="width:32%">Earnings</th><th class="amt" style="width:18%">Amount (₹)</th>
      <th style="width:32%">Deductions</th><th class="amt" style="width:18%">Amount (₹)</th>
    </tr></thead>
    <tbody>
      ${Array.from({ length: lines }, (_, i) => `<tr>${cell(i, 'e')}${cell(i, 'd')}</tr>`).join('')}
    </tbody>
    <tfoot>
      <tr><td>Gross Earnings</td><td class="amt">${inr(slip.total_gross)}</td>
          <td>Total Deductions</td><td class="amt">${inr(slip.total_deductions)}</td></tr>
      ${num(slip.leave_deduction) ? `<tr><td>Loss of Pay (${num(slip.lop_days)} day${num(slip.lop_days) === 1 ? '' : 's'})</td>
          <td class="amt">-${inr(slip.leave_deduction)}</td><td></td><td class="amt"></td></tr>` : ''}
    </tfoot>
  </table>
  <div class="net"><div class="label">Net Salary Payable</div><div class="value">₹ ${inr(slip.net_salary)}</div></div>
  <div class="words">Rupees ${esc(rupeesInWords(slip.net_salary))}</div>
  ${slip.note ? `<div class="note">Note: ${esc(slip.note)}</div>` : ''}
  <div class="foot">
    <div>Generated on ${esc(isoDate(slip.generated_at) || isoDate(new Date()))}</div>
    <div class="sign"><div class="line"></div>Authorised Signatory</div>
  </div>
  <div class="disclaimer">This is a computer-generated salary slip and does not require a signature.</div>
</div>
<script>window.addEventListener('load', function () { setTimeout(function () { window.print(); }, 400); });</script>
</body></html>`;
}

module.exports = { HR_SCHEMA, mountHrms, EARNINGS, DEDUCTIONS, ATT_STATUS, MONTHS, suggestStatutory, pickByName, HONORIFIC };
