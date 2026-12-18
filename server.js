'use strict';
require('dotenv').config({ path: require('path').join(__dirname, '.env.local') });

// Node 15+ terminates the whole process on an unhandled rejection by default. Every
// request handler in this app already has its own try/catch, so the only way to hit
// one of these is a stray fire-and-forget async call (e.g. a background email) — that
// must never be allowed to kill the server and force PM2 to restart (and cold-start
// ensureSchema()) for every user, repeatedly. Log and keep running instead.
process.on('unhandledRejection', (reason) => {
  console.error('[unhandledRejection]', reason instanceof Error ? reason.stack : reason);
});
process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err.stack || err);
});

const express = require('express');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const path = require('path');
const nodemailer = require('nodemailer');
const crypto = require('crypto');
const { Readable } = require('stream');

let _mailer = null;
function getMailer() {
  if (_mailer) return _mailer;
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  if (!user || !pass) return null;
  _mailer = nodemailer.createTransport({
    service: 'gmail',
    auth: { user, pass },
  });
  return _mailer;
}

async function sendDelegationEmail({ toEmail, toName, description, dueDate, priority, delegatedByName, url, remarks }) {
  const mailer = getMailer();
  if (!mailer || !toEmail) return;
  try {
    await mailer.sendMail({
      from: `"Task Manager" <${process.env.SMTP_USER}>`,
      to: toEmail,
      subject: `New Task Assigned: ${description.slice(0, 60)}`,
      html: `
        <div style="font-family:Arial,sans-serif;max-width:520px;padding:24px;border:1px solid #e2e8f0;border-radius:8px">
          <h2 style="color:#6366f1;margin:0 0 16px">New Task Assigned to You</h2>
          <p style="color:#374151">Hi <b>${toName}</b>,</p>
          <p style="color:#374151">A new task has been delegated to you by <b>${delegatedByName || 'Admin'}</b>.</p>
          <table style="width:100%;border-collapse:collapse;margin:16px 0">
            <tr><td style="padding:8px;background:#f8fafc;font-weight:600;color:#374151;width:130px">Description</td><td style="padding:8px;color:#374151">${description}</td></tr>
            <tr><td style="padding:8px;background:#f8fafc;font-weight:600;color:#374151">Due Date</td><td style="padding:8px;color:#374151">${dueDate || '—'}</td></tr>
            <tr><td style="padding:8px;background:#f8fafc;font-weight:600;color:#374151">Priority</td><td style="padding:8px;color:#374151">${priority || 'Low'}</td></tr>
            ${url ? `<tr><td style="padding:8px;background:#f8fafc;font-weight:600;color:#374151">URL</td><td style="padding:8px"><a href="${url}" style="color:#6366f1">${url}</a></td></tr>` : ''}
            ${remarks ? `<tr><td style="padding:8px;background:#f8fafc;font-weight:600;color:#374151">Remarks</td><td style="padding:8px;color:#374151">${remarks}</td></tr>` : ''}
          </table>
          <p style="color:#94a3b8;font-size:12px;margin-top:24px">This is an automated notification from Task Manager.</p>
        </div>
      `,
    });
    console.log('[email] Delegation email sent to:', toEmail);
  } catch (e) {
    console.error('[email] Failed to send delegation email:', e.message);
  }
}

const DEFAULT_PASSWORD = 'India@123';
const FMS_ENABLED = true;

const g = global;
if (!g.__store_version) g.__store_version = 0;
function getStoreVersion() { return g.__store_version; }
function bumpStoreVersion() { g.__store_version++; }
const WRITE_RE = /^\s*(INSERT|UPDATE|DELETE|TRUNCATE)\b/i;
// The session store writes on nearly every authenticated request. Those rows are
// not part of the cached store (see readStoreDb), so they must not invalidate it —
// otherwise the cache would miss on every single page load and never help.
const NO_BUMP_RE = /\buser_sessions\b/i;
function noteWrite(text) { if (WRITE_RE.test(text) && !NO_BUMP_RE.test(text)) bumpStoreVersion(); }

// ── PostgreSQL→MySQL query translator (used when DB_TYPE=mysql) ───────────────
function pgToMysql(text) {
  let t = text;
  // Remove pg type casts: ::timestamptz ::int ::text ::date etc.
  t = t.replace(/::[a-z]+(?:\[\])?/gi, '');
  // Reserved-word columns "key"/"value" → backticks
  t = t.replace(/"key"/g, '`key`').replace(/"value"/g, '`value`');
  // EXCLUDED.col → VALUES(col)
  t = t.replace(/EXCLUDED\.(\w+)/g, 'VALUES($1)');
  // ON CONFLICT (...) DO NOTHING → INSERT IGNORE
  if (/ON CONFLICT\s*\([^)]+\)\s*DO NOTHING/i.test(t)) {
    t = t.replace(/\bINSERT INTO\b/i, 'INSERT IGNORE INTO');
    t = t.replace(/\s*ON CONFLICT\s*\([^)]+\)\s*DO NOTHING/gi, '');
  }
  // ON CONFLICT (...) DO UPDATE SET → ON DUPLICATE KEY UPDATE
  t = t.replace(/ON CONFLICT\s*\([^)]+\)\s*DO UPDATE SET\s*/gi, 'ON DUPLICATE KEY UPDATE ');
  // table.column → bare column, but ONLY inside ON DUPLICATE KEY UPDATE — MySQL upsert can't
  // reference other tables there (e.g. "password_hash=COALESCE(VALUES(password_hash),users.password_hash)"
  // needs "users." stripped). This used to run on the WHOLE query, which also stripped real
  // JOIN qualifiers like "m.id = cc.master_id" down to "id = master_id" — MySQL then rejects
  // that as an ambiguous column whenever the joined tables share a column name (e.g. every
  // table's own "id"), which is what broke /api/checklist-completions.
  const dupIdx = t.search(/ON DUPLICATE KEY UPDATE/i);
  if (dupIdx !== -1) {
    t = t.slice(0, dupIdx) + t.slice(dupIdx).replace(/\b[a-z_]+\.([a-z_]+)\b/g, '$1');
  }
  // $N → ?
  t = t.replace(/\$\d+/g, '?');
  return t;
}

// ── Unified DB pool (MySQL or PostgreSQL) ─────────────────────────────────────
if (!g.__db_pool) {
  const dbUrl = process.env.POSTGRES_URL || process.env.DATABASE_URL;
  const dbType = process.env.DB_TYPE
    || (dbUrl ? (dbUrl.startsWith('mysql') ? 'mysql' : 'postgres') : null)
    || (process.env.DB_HOST ? 'mysql' : null);

  if (dbType === 'mysql') {
    const mysql2 = require('mysql2/promise');
    // connectTimeout fails a dead/unreachable DB fast instead of hanging past the
    // client's own timeout; queueLimit means an exhausted pool errors immediately
    // rather than queuing requests forever if a connection is ever stuck.
    const poolOpts = dbUrl
      ? { uri: dbUrl, waitForConnections: true, connectionLimit: 10, queueLimit: 30, connectTimeout: 10000 }
      : { host: process.env.DB_HOST, port: +(process.env.DB_PORT || 3306), user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME, waitForConnections: true, connectionLimit: 10, queueLimit: 30, connectTimeout: 10000 };
    const myPool = mysql2.createPool(poolOpts);
    // Normalize collation on every new connection
    myPool.pool.on('connection', conn => {
      conn.query("SET NAMES 'utf8mb4' COLLATE 'utf8mb4_unicode_ci'", () => {});
    });
    g.__db_pool = {
      async query(text, params) {
        noteWrite(text);
        const [rows] = await myPool.execute(pgToMysql(text), params || []);
        return { rows: Array.isArray(rows) ? rows : [], rowCount: rows.affectedRows || 0 };
      },
      async connect() {
        const conn = await myPool.getConnection();
        return {
          async query(text, params) {
            noteWrite(text);
            const [rows] = await conn.execute(pgToMysql(text), params || []);
            return { rows: Array.isArray(rows) ? rows : [], rowCount: rows.affectedRows || 0 };
          },
          release() { conn.release(); },
        };
      },
      end() { return myPool.end(); },
    };
  } else if (dbType === 'postgres') {
    const pg = require('pg');
    const pgUrl = dbUrl || (process.env.DB_HOST
      ? `postgresql://${encodeURIComponent(process.env.DB_USER||'')}:${encodeURIComponent(process.env.DB_PASSWORD||'')}@${process.env.DB_HOST}:${process.env.DB_PORT||5432}/${process.env.DB_NAME||'postgres'}`
      : null);
    if (pgUrl) {
      const useSsl = !/railway\.internal|localhost|127\.0\.0\.1/.test(pgUrl);
      const pgPool = new pg.Pool({ connectionString: pgUrl, ssl: useSsl ? { rejectUnauthorized: false } : false, max: 10, idleTimeoutMillis: 30000, connectionTimeoutMillis: 10000 });
      g.__db_pool = {
        query: (t, p) => { noteWrite(t); return pgPool.query(t, p); },
        connect: (...a) => pgPool.connect(...a),
        end: () => pgPool.end(),
      };
    } else { g.__db_pool = null; }
  } else { g.__db_pool = null; }
  g.__pg_schema_ready = null;
}
const pool = g.__db_pool || {
  query: async () => ({ rows: [], rowCount: 0 }),
  connect: async () => { throw new Error('Database not configured'); },
  end: async () => {},
};

async function q(text, params) {
  const { rows } = await pool.query(text, params);
  return rows;
}

/* ── Sequential ids ───────────────────────────────────────────────────────────
   Ids across this app were minted as `prefix + (SELECT COUNT(*) + 1)`. That is
   only ever correct while nothing is deleted: the moment a row goes the count
   drops, and the next insert mints an id that is already taken — which the
   primary key rejects, so the user gets a 500. Reopening a checklist task
   deletes its completion row, so "complete a task, reopen it, complete another"
   was a reproducible crash; the same held for holidays, leaves, vendors and
   every IMS ledger entry once the owner deleted one.

   Counting from the largest id in USE is stable under deletes. The lookup is
   deliberately `ORDER BY LENGTH(id), id` rather than a numeric CAST so it
   behaves the same on MySQL and Postgres, and reads one row instead of the whole
   table. `table` and `prefix` are always literals from the call sites below,
   never anything that came in on a request. */
async function nextSeqId(table, prefix, width, bump = 0) {
  /* Read a window rather than a single row, and take the maximum from the ids
     that are actually `prefix + digits`.

     Reading one row assumed the top of `ORDER BY LENGTH(id) DESC, id DESC` was
     the highest number. It is not, the moment a table holds one id that is not
     prefix+digits: a longer or letter-bearing id sorts to the top, and stripping
     its non-digits then yields a SMALLER number than the real maximum. With
     'LV0098-OLD' sitting in leaves next to LV0001..LV0099, this proposed LV0099
     for every new leave request, which the primary key refused. */
  const rows = await q(
    `SELECT id FROM ${table} WHERE id LIKE '${prefix}%' ORDER BY LENGTH(id) DESC, id DESC LIMIT 200`);
  let last = 0;
  for (const r of rows) {
    const id = String(r.id || '');
    const tail = id.startsWith(prefix) ? id.slice(prefix.length) : '';
    if (tail && /^[0-9]+$/.test(tail)) last = Math.max(last, parseInt(tail, 10) || 0);
  }
  return prefix + String(last + 1 + bump).padStart(width, '0');
}

/* Mint an id and run the insert with it, re-minting if two writers happened to
   read the same maximum at the same moment. Deriving the id from MAX fixes the
   delete case above on its own; this covers the concurrent one. */
async function withSeqId(table, prefix, width, run) {
  let lastErr;
  for (let attempt = 0; attempt < 5; attempt++) {
    // Each retry asks for the NEXT number, not the same one again. Re-reading
    // the table only helps when another writer has committed in between; when
    // the collision is with a row that was already there, minting from the same
    // maximum returns the same id five times and fails anyway.
    const id = await nextSeqId(table, prefix, width, attempt);
    try { await run(id); return id; }
    catch (e) {
      lastErr = e;
      if (e && (e.code === 'ER_DUP_ENTRY' || e.code === '23505')) continue;
      throw e;
    }
  }
  throw lastErr;
}

// Tagged-template sql helper
async function sql(strings, ...values) {
  let text = '';
  const params = [];
  strings.forEach((str, i) => {
    text += str;
    if (i < values.length) {
      const v = values[i];
      params.push(Array.isArray(v) ? v.join(',') : (v ?? null));
      text += '$' + params.length;
    }
  });
  const { rows } = await pool.query(text, params);
  return rows;
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users (id VARCHAR(16) PRIMARY KEY, name VARCHAR(255) NOT NULL, email VARCHAR(255) NOT NULL, phone VARCHAR(64) DEFAULT '', department VARCHAR(128) DEFAULT '', branch VARCHAR(64) DEFAULT '', roles VARCHAR(128) DEFAULT 'User', active SMALLINT NOT NULL DEFAULT 1, password_hash VARCHAR(255) DEFAULT NULL, picture TEXT DEFAULT NULL, force_logout_after DATETIME DEFAULT NULL, created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(name, email)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE INDEX idx_users_name ON users (name)`,
  `CREATE INDEX idx_users_email ON users (email)`,
  `CREATE INDEX idx_users_department ON users (department)`,
  `CREATE TABLE IF NOT EXISTS delegations (id VARCHAR(16) PRIMARY KEY, description TEXT NOT NULL, doer_id VARCHAR(16), doer VARCHAR(255) NOT NULL DEFAULT '', delegated_by VARCHAR(16), due_date DATE, client VARCHAR(255) DEFAULT '', status VARCHAR(32) NOT NULL DEFAULT 'pending', type VARCHAR(32) NOT NULL DEFAULT 'delegation', priority VARCHAR(32) DEFAULT 'Low', approval VARCHAR(64) DEFAULT 'No Approval', url VARCHAR(500) DEFAULT '', remarks TEXT, completed_at DATETIME DEFAULT NULL, revise_action VARCHAR(32) DEFAULT NULL, transferred_by VARCHAR(255) DEFAULT NULL, transferred_from VARCHAR(255) DEFAULT NULL, created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE INDEX idx_del_doer ON delegations (doer)`,
  `CREATE INDEX idx_del_status ON delegations (status)`,
  `CREATE INDEX idx_del_doer_id ON delegations (doer_id)`,
  `CREATE INDEX idx_del_delegated_by ON delegations (delegated_by)`,
  // Both list endpoints ORDER BY created_at DESC over the whole table; without
  // these every request is a filesort of every row.
  `CREATE INDEX idx_del_created_at ON delegations (created_at)`,
  `CREATE INDEX idx_masters_created_at ON masters (created_at)`,
  `CREATE TABLE IF NOT EXISTS masters (id VARCHAR(16) PRIMARY KEY, task TEXT NOT NULL, assigned_to VARCHAR(255) DEFAULT '', frequency VARCHAR(32) NOT NULL DEFAULT 'Daily', created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE INDEX idx_masters_assigned_to ON masters (assigned_to)`,
  `ALTER TABLE masters ADD COLUMN IF NOT EXISTS start_date DATE DEFAULT NULL`,
  `ALTER TABLE masters ADD COLUMN IF NOT EXISTS end_date DATE DEFAULT NULL`,
  `ALTER TABLE masters ADD COLUMN IF NOT EXISTS remarks TEXT DEFAULT NULL`,
  `ALTER TABLE masters ADD COLUMN IF NOT EXISTS department VARCHAR(128) DEFAULT ''`,
  // /api/masters?due= (All Tasks) only reads occurrences dated up to today.
  `CREATE INDEX idx_masters_start_date ON masters (start_date)`,
  `CREATE TABLE IF NOT EXISTS holidays (id VARCHAR(16) PRIMARY KEY, date DATE NOT NULL, name VARCHAR(255) NOT NULL, type VARCHAR(64) DEFAULT '') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  // The old FMS feature was a hardcoded 8-step client-campaign tracker with no
  // reachable nav entry — replaced below by the Google-Sheets-backed FMS module.
  `DROP TABLE IF EXISTS fms_steps`,
  `DROP TABLE IF EXISTS fms`,
  // ── FMS (Flow Management System) — config-only tables. Row data itself always
  // lives in the live external Google Sheet; these tables only store which sheet,
  // which columns mean what, and who the doers are.
  `CREATE TABLE IF NOT EXISTS fms_sheets (id VARCHAR(24) PRIMARY KEY, fms_name VARCHAR(255) NOT NULL, sheet_name VARCHAR(255) NOT NULL, sheet_id VARCHAR(255) NOT NULL, header_row INT NOT NULL DEFAULT 1, created_by VARCHAR(16) DEFAULT NULL, process_coordinator_id VARCHAR(16) DEFAULT NULL, intake_sheet_id VARCHAR(255) DEFAULT '', intake_sheet_name VARCHAR(255) DEFAULT '', intake_header_row INT DEFAULT NULL, intake_form_name VARCHAR(255) DEFAULT '', created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  // Per-flow mute for the next-step email (see sendFmsNextStepEmail). Defaults to
  // 1 so the single global 'fms_notify_enabled' switch is all an admin has to flip
  // to start mail on every existing flow; this column only exists to silence one.
  `ALTER TABLE fms_sheets ADD COLUMN IF NOT EXISTS notify_enabled SMALLINT NOT NULL DEFAULT 1`,
  `CREATE TABLE IF NOT EXISTS fms_sheet_steps (id VARCHAR(24) PRIMARY KEY, fms_id VARCHAR(24) NOT NULL, step_order INT NOT NULL DEFAULT 0, step_name VARCHAR(255) NOT NULL, plan_col VARCHAR(8) NOT NULL, actual_col VARCHAR(8) NOT NULL, extra_input VARCHAR(4) NOT NULL DEFAULT 'no', extra_col VARCHAR(8) DEFAULT '', show_cols TEXT DEFAULT NULL, delay_reason_col VARCHAR(8) DEFAULT '', doer_name_col VARCHAR(8) DEFAULT '') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE INDEX idx_fms_steps_fms ON fms_sheet_steps (fms_id)`,
  `CREATE TABLE IF NOT EXISTS fms_step_doers (step_id VARCHAR(24) NOT NULL, user_id VARCHAR(16) NOT NULL, PRIMARY KEY (step_id, user_id)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE INDEX idx_fms_doers_user ON fms_step_doers (user_id)`,
  `CREATE TABLE IF NOT EXISTS fms_extra_rows (id VARCHAR(24) PRIMARY KEY, step_id VARCHAR(24) NOT NULL, row_label VARCHAR(255) NOT NULL, col_letter VARCHAR(8) NOT NULL, field_type VARCHAR(16) NOT NULL DEFAULT 'text', dropdown_options TEXT DEFAULT NULL, required SMALLINT NOT NULL DEFAULT 0) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE INDEX idx_fms_extra_step ON fms_extra_rows (step_id)`,
  `CREATE TABLE IF NOT EXISTS fms_intake_fields (id VARCHAR(24) PRIMARY KEY, fms_id VARCHAR(24) NOT NULL, field_label VARCHAR(255) NOT NULL, col_letter VARCHAR(8) NOT NULL, field_type VARCHAR(16) NOT NULL DEFAULT 'text', dropdown_options TEXT DEFAULT NULL, required SMALLINT NOT NULL DEFAULT 0, sort_order INT NOT NULL DEFAULT 0, auto_fill VARCHAR(16) DEFAULT '', auto_fill_value VARCHAR(255) DEFAULT '') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE INDEX idx_fms_intake_fms ON fms_intake_fields (fms_id)`,
  `CREATE TABLE IF NOT EXISTS profile (user_id VARCHAR(16) PRIMARY KEY, notification_email VARCHAR(255) DEFAULT '') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  "CREATE TABLE IF NOT EXISTS app_config (`key` VARCHAR(64) PRIMARY KEY, `value` TEXT NOT NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4",
  `CREATE TABLE IF NOT EXISTS checklist_completions (id VARCHAR(16) PRIMARY KEY, master_id VARCHAR(16) NOT NULL, doer VARCHAR(255) DEFAULT '', completed_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, date DATE NOT NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE INDEX idx_cc_master ON checklist_completions (master_id)`,
  `CREATE INDEX idx_cc_date ON checklist_completions (date)`,
  `CREATE TABLE IF NOT EXISTS leaves (id VARCHAR(16) PRIMARY KEY, user_id VARCHAR(16), user_name VARCHAR(255) NOT NULL, type VARCHAR(64) DEFAULT 'Leave', from_date DATE NOT NULL, to_date DATE NOT NULL, reason TEXT DEFAULT NULL, status VARCHAR(32) DEFAULT 'pending', approver VARCHAR(255) DEFAULT 'HOD', created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, decided_at DATETIME DEFAULT NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS daily_tasks (id VARCHAR(16) PRIMARY KEY, entry_date DATE NOT NULL, doer_id VARCHAR(16), doer VARCHAR(255) NOT NULL DEFAULT '', client VARCHAR(255) DEFAULT '', department VARCHAR(128) DEFAULT '', description TEXT DEFAULT NULL, minutes INT DEFAULT 0, created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE INDEX idx_dt_doer ON daily_tasks (doer_id)`,
  `CREATE INDEX idx_dt_date ON daily_tasks (entry_date)`,
  `CREATE TABLE IF NOT EXISTS clients (id VARCHAR(16) PRIMARY KEY, name VARCHAR(255) NOT NULL, contact_person VARCHAR(255) DEFAULT '', contact_number VARCHAR(64) DEFAULT '', email VARCHAR(255) DEFAULT '', industry VARCHAR(128) DEFAULT '', status VARCHAR(32) DEFAULT 'active', notes TEXT DEFAULT NULL, mobile VARCHAR(64) DEFAULT '', state VARCHAR(128) DEFAULT '', district VARCHAR(128) DEFAULT '', address TEXT DEFAULT NULL, pin VARCHAR(16) DEFAULT '', bank_name VARCHAR(255) DEFAULT '', account_holder VARCHAR(255) DEFAULT '', account_no VARCHAR(64) DEFAULT '', ifsc_code VARCHAR(32) DEFAULT '', branch_name VARCHAR(255) DEFAULT '', division VARCHAR(64) DEFAULT '', created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS dev_backups (id VARCHAR(64) PRIMARY KEY, label VARCHAR(128) NOT NULL DEFAULT '', data TEXT NOT NULL, created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, expires_at DATETIME NOT NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS user_sessions (sid VARCHAR(128) PRIMARY KEY, data TEXT NOT NULL, expires_at DATETIME NOT NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS permissions TEXT DEFAULT NULL`,
  // Which of the company's three sites a person belongs to. Free VARCHAR rather
  // than an enum so a fourth site is a one-line frontend change (BRANCHES in
  // public/js/pages/users.js) and never a migration; '' means not yet set, which
  // is what every user carries until an Admin picks one.
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS branch VARCHAR(64) DEFAULT ''`,
  // Who signs off this person's leave. Holds another user's id, so a rename
  // never orphans the link. Blank means nobody has been named, and the leave
  // request falls back to the employee's reporting manager and then to plain
  // "HOD" — see POST /api/hr/leaves.
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS leave_approver VARCHAR(16) DEFAULT NULL`,
  // Who stands in when THIS person (as an approver) is away — set on the
  // approver's own row. Requests addressed to them while they are on approved
  // leave go to the substitute instead, and the substitute can always see and
  // decide their queue in the app.
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS substitute_approver VARCHAR(16) DEFAULT NULL`,
  `CREATE TABLE IF NOT EXISTS payment_entries (id VARCHAR(16) PRIMARY KEY, vendor_id VARCHAR(16) NOT NULL, amount DECIMAL(15,2) NOT NULL DEFAULT 0, txn_type VARCHAR(4) DEFAULT 'N', narration VARCHAR(500) DEFAULT '', status VARCHAR(16) DEFAULT 'draft', created_by VARCHAR(255) DEFAULT '', created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, exported_at DATETIME DEFAULT NULL, batch_label VARCHAR(128) DEFAULT NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE INDEX idx_pe_status ON payment_entries (status)`,
  `CREATE INDEX idx_pe_exported ON payment_entries (exported_at)`,
  `CREATE TABLE IF NOT EXISTS help_tickets (id VARCHAR(16) PRIMARY KEY, subject VARCHAR(255) NOT NULL, description TEXT DEFAULT NULL, priority VARCHAR(16) DEFAULT 'Medium', status VARCHAR(32) DEFAULT 'open', submitted_by VARCHAR(255) NOT NULL DEFAULT '', submitted_by_id VARCHAR(16) DEFAULT NULL, ticket_date DATE DEFAULT NULL, created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE INDEX idx_ht_status ON help_tickets (status)`,
  `ALTER TABLE help_tickets ADD COLUMN IF NOT EXISTS ticket_date DATE DEFAULT NULL`,
  `ALTER TABLE help_tickets ADD COLUMN IF NOT EXISTS name VARCHAR(255) DEFAULT NULL`,
  `ALTER TABLE help_tickets ADD COLUMN IF NOT EXISTS transferred_to VARCHAR(255) DEFAULT NULL`,
  // What kind of spend or work the ticket is about, and — for the tiered
  // categories — how much it comes to. Together these decide who the ticket is
  // routed to and mailed to; see DEFAULT_EXPENSE_AUTHORITY. Blank category means an
  // ordinary help ticket that routes to nobody in particular, which is what
  // every row raised before this existed is.
  `ALTER TABLE help_tickets ADD COLUMN IF NOT EXISTS category VARCHAR(64) DEFAULT ''`,
  `ALTER TABLE help_tickets ADD COLUMN IF NOT EXISTS amount DECIMAL(15,2) DEFAULT NULL`,
  // 'approval' — the routed person has to say yes. 'inquiry' — they are only
  // being told (repairs under the threshold). Stamped at raise time and kept,
  // so a later change to the matrix never rewrites what an old ticket asked for.
  `ALTER TABLE help_tickets ADD COLUMN IF NOT EXISTS routing VARCHAR(16) DEFAULT ''`,
  // 'payment' — money being asked for, routed to whoever holds that authority.
  // 'ticket' — an ordinary issue for the admin team. One table because they
  // share a status flow, a transfer and a thread; two lists because nobody
  // wants a toner cartridge and a ₹40,000 rewire in the same queue. Blank on
  // every row raised before the split — read with the fallback in kindOf().
  `ALTER TABLE help_tickets ADD COLUMN IF NOT EXISTS kind VARCHAR(16) DEFAULT ''`,
  `CREATE TABLE IF NOT EXISTS urgent_payments (id VARCHAR(16) PRIMARY KEY, request_date DATE DEFAULT NULL, requested_by VARCHAR(255) NOT NULL DEFAULT '', requested_by_id VARCHAR(16) DEFAULT NULL, department VARCHAR(128) DEFAULT '', payee VARCHAR(255) NOT NULL, amount DECIMAL(15,2) NOT NULL DEFAULT 0, purpose TEXT DEFAULT NULL, payment_mode VARCHAR(32) DEFAULT '', required_by DATE DEFAULT NULL, reference_no VARCHAR(128) DEFAULT '', bank_details TEXT DEFAULT NULL, remarks TEXT DEFAULT NULL, status VARCHAR(16) NOT NULL DEFAULT 'pending', decided_by VARCHAR(255) DEFAULT '', decided_at DATETIME DEFAULT NULL, decision_note TEXT DEFAULT NULL, created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE INDEX idx_up_status ON urgent_payments (status)`,
  `ALTER TABLE urgent_payments ADD COLUMN IF NOT EXISTS documents TEXT DEFAULT NULL`,
  // New product / new consignee requests waiting on the master approver
  // (Shival, 2026-11-19: "once I approve only it should be available").
  `CREATE TABLE IF NOT EXISTS master_requests (id VARCHAR(16) PRIMARY KEY, kind VARCHAR(16) NOT NULL, title VARCHAR(255) NOT NULL DEFAULT '', payload TEXT DEFAULT NULL, requested_by VARCHAR(255) NOT NULL DEFAULT '', requested_by_id VARCHAR(16) DEFAULT NULL, requested_email VARCHAR(255) DEFAULT '', status VARCHAR(16) NOT NULL DEFAULT 'pending', decided_by VARCHAR(255) DEFAULT '', decided_at DATETIME DEFAULT NULL, decision_note TEXT DEFAULT NULL, created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE INDEX idx_mr_status ON master_requests (status)`,
  `CREATE TABLE IF NOT EXISTS announcements (id VARCHAR(16) PRIMARY KEY, title VARCHAR(255) NOT NULL, message TEXT DEFAULT NULL, posted_by VARCHAR(255) NOT NULL DEFAULT '', created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS vendor_submissions (id VARCHAR(16) PRIMARY KEY, business_name VARCHAR(255) NOT NULL, contact_person VARCHAR(255) DEFAULT '', phone VARCHAR(64) DEFAULT '', email VARCHAR(255) DEFAULT '', gst_no VARCHAR(32) DEFAULT '', address TEXT DEFAULT NULL, products TEXT DEFAULT NULL, notes TEXT DEFAULT NULL, created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS pr_requisitions (id VARCHAR(16) PRIMARY KEY, pr_no VARCHAR(64) NOT NULL, filled_by VARCHAR(255) NOT NULL DEFAULT '', vendors TEXT DEFAULT NULL, vendor_other VARCHAR(255) DEFAULT '', department TEXT DEFAULT NULL, department_other VARCHAR(255) DEFAULT '', accessory_product TEXT DEFAULT NULL, brazing_product TEXT DEFAULT NULL, cnc_product VARCHAR(255) DEFAULT '', consumable_product TEXT DEFAULT NULL, electric_product TEXT DEFAULT NULL, packing_product TEXT DEFAULT NULL, pressing_product TEXT DEFAULT NULL, washing_product TEXT DEFAULT NULL, welding_product TEXT DEFAULT NULL, new_product VARCHAR(255) DEFAULT '', current_stock VARCHAR(64) NOT NULL DEFAULT '', quantity_required VARCHAR(64) NOT NULL DEFAULT '', previous_rate VARCHAR(64) NOT NULL DEFAULT '', created_by VARCHAR(255) DEFAULT '', created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  // PR/PO/GRN feature removed — drop its tables (idempotent, no-ops once gone).
  `DROP TABLE IF EXISTS purchase_requisition_items`,
  `DROP TABLE IF EXISTS purchase_order_items`,
  `DROP TABLE IF EXISTS goods_receipt_items`,
  `DROP TABLE IF EXISTS purchase_requisitions`,
  `DROP TABLE IF EXISTS purchase_orders`,
  `DROP TABLE IF EXISTS goods_receipts`,
  `DROP TABLE IF EXISTS packing_items`,
  // ── Inventory Management (IMS): item master + Inward/Outward ledger.
  // current_stock is a maintained running total (moved only by the Inward/
  // Outward routes, never edited directly) rather than a SUM() re-aggregated
  // on every read — cheap reads for the IMS dashboard table.
  `CREATE TABLE IF NOT EXISTS ims_items (item_code VARCHAR(32) PRIMARY KEY, description VARCHAR(255) DEFAULT '', size VARCHAR(64) DEFAULT '', uom VARCHAR(16) DEFAULT '', moq DECIMAL(12,2) DEFAULT 0, max_level DECIMAL(12,2) DEFAULT 0, on_order_qty DECIMAL(12,2) DEFAULT 0, vendor_name VARCHAR(255) DEFAULT '', current_stock DECIMAL(12,2) DEFAULT 0, created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  // category separates the two real-world stock books this table now holds —
  // "Stores" (consumables/PPE/welding etc., SKU-coded) and "ALU" (aluminum
  // circle/sheet/coil raw material, ALC-/ALS- coded) — so the IMS page can
  // filter to one book instead of showing both mixed together.
  `ALTER TABLE ims_items ADD COLUMN IF NOT EXISTS category VARCHAR(32) NOT NULL DEFAULT 'Stores'`,
  `CREATE INDEX idx_ims_items_category ON ims_items (category)`,
  `CREATE TABLE IF NOT EXISTS ims_transactions (id VARCHAR(16) PRIMARY KEY, txn_date DATE NOT NULL, direction VARCHAR(3) NOT NULL, item_code VARCHAR(32) NOT NULL, item_name VARCHAR(255) DEFAULT '', quantity DECIMAL(12,2) NOT NULL, uom VARCHAR(16) DEFAULT '', department VARCHAR(64) DEFAULT '', remarks VARCHAR(500) DEFAULT '', status VARCHAR(16) DEFAULT 'Active', created_by VARCHAR(120) DEFAULT '', created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE INDEX idx_ims_txn_item ON ims_transactions (item_code)`,
  `CREATE INDEX idx_ims_txn_date ON ims_transactions (txn_date)`,
  `CREATE INDEX idx_ims_txn_direction ON ims_transactions (direction)`,
  // source distinguishes, within the Trading book, entries typed straight into
  // this app ("In/Out (Manual)") from ones carried over from the Hindalco
  // job-work ledger ("IN/OUT(HINDALCO)") — see IMS_SOURCES. Blank for
  // Stores/ALU, which have never needed more than one ledger per category.
  `ALTER TABLE ims_transactions ADD COLUMN IF NOT EXISTS source VARCHAR(32) NOT NULL DEFAULT ''`,
  // size records the dimension the entry actually moved against (Trading's
  // bar/rod/section sizes), captured on the entry itself rather than read back
  // off ims_items.size — the catalog's size can be corrected later, and the
  // ledger must keep showing what was received/issued at the time. Blank for
  // Stores/ALU/Accessories, whose forms don't show the field.
  `ALTER TABLE ims_transactions ADD COLUMN IF NOT EXISTS size VARCHAR(64) NOT NULL DEFAULT ''`,
  // Who the stock came in from — the Inward form asks for the vendor, not a
  // department ("IMS Inward form me Dept nahi, vendor ka naam aata"). Outward
  // keeps using department (where the stock went).
  `ALTER TABLE ims_transactions ADD COLUMN IF NOT EXISTS vendor VARCHAR(255) NOT NULL DEFAULT ''`,
  // Trading lots + profit/loss (Janhavi ji, 17 Dec 2026). rate = purchase
  // ₹/unit on an Inward, sale ₹/unit on an Outward. An Outward names the Inward
  // it came out of in lot_id ('OPENING' = stock older than the ERP's inward
  // entries) and snapshots that lot's purchase rate in cost_rate. See
  // _imsTradingLots.
  `ALTER TABLE ims_transactions ADD COLUMN IF NOT EXISTS rate DECIMAL(12,2) NULL`,
  `ALTER TABLE ims_transactions ADD COLUMN IF NOT EXISTS lot_id VARCHAR(16) NOT NULL DEFAULT ''`,
  `ALTER TABLE ims_transactions ADD COLUMN IF NOT EXISTS cost_rate DECIMAL(12,2) NULL`,
  // ── Departments master — the ONE list behind every Department dropdown in the
  // app (Users, Daily Task, IMS Inward/Outward, PR Creation, PO Creation). Each
  // of those used to carry its own hardcoded list, so the same shop floor was
  // spelled three different ways depending on the page. Seeded once from
  // FACTORY_DEPARTMENTS; after that it's plain data — any of those dropdowns'
  // "+ Add new department" option appends to it and every other page picks the
  // new name up on its next load. sort_order keeps the seeded list in the
  // factory's own numbering; anything added later sorts after it.
  `CREATE TABLE IF NOT EXISTS departments (id VARCHAR(16) PRIMARY KEY, name VARCHAR(128) NOT NULL, sort_order INT NOT NULL DEFAULT 0, created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(name)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  // ── Export Documentation: one row per shipment. The whole custom-invoice
  // form (header fields + item/carton rows) is stored as JSON in `data`; the
  // Packing List, Annexure, DBK Declaration and VGM are all generated from it
  // client-side (see public/js/pages/export-docs.js), so nothing else needs
  // its own table. The few lifted-out columns exist only for the list view.
  `CREATE TABLE IF NOT EXISTS export_shipments (id VARCHAR(16) PRIMARY KEY, invoice_no VARCHAR(64) NOT NULL, invoice_date VARCHAR(32) DEFAULT '', consignee_name VARCHAR(255) DEFAULT '', data LONGTEXT NOT NULL, created_by VARCHAR(255) DEFAULT '', created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE INDEX idx_export_ship_inv ON export_shipments (invoice_no)`,
  // ── Scheduler: meetings only — holidays already have their own table above
  // and tasks are read straight off `delegations` (see GET /api/scheduler).
  // attendees is a plain comma-joined name list, the same shallow shape the
  // rest of the app stores a free-text people field in (e.g. delegations.doer).
  //
  // Named scheduler_meetings, not meetings: an EARLIER, unrelated Meetings
  // page (removed in f144c4c) left a `meetings` table behind in production
  // with its own different columns (meeting_date, etc — see the drop script
  // at database/imports/meetings_drop_table.sql, never run). CREATE TABLE IF
  // NOT EXISTS meetings silently no-op'd against that leftover table, so
  // every query here failed with "Unknown column 'date'". A distinct name
  // sidesteps the collision without touching that old table or its data.
  `CREATE TABLE IF NOT EXISTS scheduler_meetings (id VARCHAR(16) PRIMARY KEY, title VARCHAR(255) NOT NULL, date DATE NOT NULL, start_time VARCHAR(8) DEFAULT '', end_time VARCHAR(8) DEFAULT '', attendees TEXT DEFAULT '', location VARCHAR(255) DEFAULT '', notes TEXT DEFAULT NULL, created_by VARCHAR(16) DEFAULT NULL, created_by_name VARCHAR(255) DEFAULT '', created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE INDEX idx_scheduler_meetings_date ON scheduler_meetings (date)`,
  `ALTER TABLE scheduler_meetings ADD COLUMN IF NOT EXISTS client_id VARCHAR(16) DEFAULT NULL`,
  `ALTER TABLE scheduler_meetings ADD COLUMN IF NOT EXISTS client_name VARCHAR(255) DEFAULT ''`,
  `ALTER TABLE scheduler_meetings ADD COLUMN IF NOT EXISTS frequency VARCHAR(16) DEFAULT ''`,
  `ALTER TABLE scheduler_meetings ADD COLUMN IF NOT EXISTS series_id VARCHAR(16) DEFAULT NULL`,
  // The Google Calendar event behind a meeting's Meet link (one per series),
  // and whose calendar it is on — what cancelling needs to cancel it there.
  `ALTER TABLE scheduler_meetings ADD COLUMN IF NOT EXISTS ext_provider VARCHAR(16) DEFAULT ''`,
  `ALTER TABLE scheduler_meetings ADD COLUMN IF NOT EXISTS ext_event_id VARCHAR(255) DEFAULT ''`,
  `ALTER TABLE scheduler_meetings ADD COLUMN IF NOT EXISTS ext_host VARCHAR(255) DEFAULT ''`,
  // Management (Directors) never apply for leave in HR, so Admin/HOD put their
  // days away straight on the Scheduler (23 Nov 2026).
  `CREATE TABLE IF NOT EXISTS management_leaves (id VARCHAR(16) PRIMARY KEY, name VARCHAR(255) NOT NULL, from_date DATE NOT NULL, to_date DATE NOT NULL, half_day VARCHAR(8) DEFAULT 'full', note VARCHAR(500) DEFAULT '', created_by VARCHAR(16) DEFAULT NULL, created_by_name VARCHAR(255) DEFAULT '', created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  // Why they are away — "Ahmedabad Office" or "On Leave" (27 Nov 2026, replaces the half-day pick).
  `ALTER TABLE management_leaves ADD COLUMN IF NOT EXISTS reason VARCHAR(40) DEFAULT ''`,
  // "Other reason" is typed by hand (27 Nov 2026 meeting) — room for it.
  `ALTER TABLE management_leaves MODIFY COLUMN reason VARCHAR(120) DEFAULT ''`,
];

// ── HRMS ──────────────────────────────────────────────────────────────────────
// The HR module (employee master, attendance, leave, payroll, HR MIS) lives in
// its own file so the feature reads as one thing rather than another few
// thousand lines here — but its tables are appended to SCHEMA above, so they are
// created and migrated by exactly the same bootstrap as every other table, and
// its routes are handed this file's own pool and guards (see the mount call
// further down, search "mountHrms"). See backend/hrms.js.
const { HR_SCHEMA, mountHrms } = require('./backend/hrms.js');
SCHEMA.push(...HR_SCHEMA);

// Bulk Email — mails a ZIP of PDFs (Form 16) to the addresses in the master
// Excel/CSV inside that same ZIP. Same arrangement as the HR module: tables appended to
// SCHEMA here, routes mounted further down with this file's pool and guards
// (search "mountBulkMail"). See backend/bulk-mail.js.
const { BULK_MAIL_SCHEMA, mountBulkMail } = require('./backend/bulk-mail.js');
SCHEMA.push(...BULK_MAIL_SCHEMA);

// Service Management System (was AMC Management) — service requests with
// approval, vendor, Accounts and payment. Same arrangement again: tables appended here, routes
// mounted further down (search "mountAmc"). See backend/amc.js.
const { AMC_SCHEMA, mountAmc } = require('./backend/amc.js');
SCHEMA.push(...AMC_SCHEMA);

// Quotation & Payment Approval — 3 quotations → Director approves one →
// Admin forwards to Accounts → payments. Routes mounted further down (search
// "mountQuotationApproval"). See backend/quotation-approval.js.
const { QA_SCHEMA, mountQuotationApproval } = require('./backend/quotation-approval.js');
// Payroll approval — salary sheet mailed to the approver; Approve finalises (2 Dec 2026).
const { PAYROLL_APPROVAL_SCHEMA, mountPayrollApproval } = require('./backend/payroll-approval.js');
SCHEMA.push(...PAYROLL_APPROVAL_SCHEMA);
SCHEMA.push(...QA_SCHEMA);
// Board Resolution: request → CS drafts → Director approves (loop) → signed
// copy. See backend/board-resolution.js.
const { BR_SCHEMA, mountBoardResolution } = require('./backend/board-resolution.js');
SCHEMA.push(...BR_SCHEMA);
// Trading PO (Requisition Extrusion) & PI: create → Suresh approves → Brinda
// Ma'am final approval, with digital signatures on the PDF. See
// backend/trading-docs.js.
const { TDOC_SCHEMA, mountTradingDocs } = require('./backend/trading-docs.js');
SCHEMA.push(...TDOC_SCHEMA);
// Hiring FMS: job request → agencies → CVs → interview → offer approval →
// candidate answer → onboarding checklist; plus the exit formality. See
// backend/hiring.js.
const { HIRE_SCHEMA, mountHiring } = require('./backend/hiring.js');
SCHEMA.push(...HIRE_SCHEMA);
// MIS Financials: Tally Trial Balance (Excel) per division → P&L, Cash Flow,
// Ratios. See backend/mis-finance.js.
const { MF_SCHEMA, mountMisFinance } = require('./backend/mis-finance.js');
SCHEMA.push(...MF_SCHEMA);
// Retail Daily Sales: per-branch daily sales / cash / credit / purchases
// (was two Google Sheets). See backend/retail-sales.js.
const { RS_SCHEMA, mountRetailSales } = require('./backend/retail-sales.js');
SCHEMA.push(...RS_SCHEMA);
// Retail Creditor List — shop bills by party, overdue past 60 days, cheque
// settlement (Sachin, 25 Nov 2026). See backend/retail-creditors.js.
const { RC_SCHEMA, mountRetailCreditors } = require('./backend/retail-creditors.js');
SCHEMA.push(...RC_SCHEMA);
// Retail Shop Daily Report: the shop's own monthly sheet (sales, purchases,
// cash) — a separate system with its own users. See backend/retail-shop-report.js.
const { RSR_SCHEMA, mountRetailShopReport } = require('./backend/retail-shop-report.js');
SCHEMA.push(...RSR_SCHEMA);

// Office Inventory — office consumables (purchase, consumption, stock), the
// replacement for the "Inventory Management System" sheet. Routes mounted
// further down (search "mountOfficeInventory"). See backend/office-inventory.js.
const { OI_SCHEMA, mountOfficeInventory } = require('./backend/office-inventory.js');
SCHEMA.push(...OI_SCHEMA);

// Circle Requirement — kg of aluminium circle to order for an export order
// (was the hand-made "ORDER NO. ... PLANNING" sheets), with its own item
// master. Routes mounted further down (search "mountCircleRequirement").
// See backend/circle-requirement.js.
const { CR_SCHEMA, mountCircleRequirement } = require('./backend/circle-requirement.js');
SCHEMA.push(...CR_SCHEMA);

// Production Norms — piece-rate norms per department (was the "PRODUCTION
// NORMS ..." workbooks) and the daily production booked against them.
// Routes mounted further down (search "mountProductionNorms").
const { PN_SCHEMA, mountProductionNorms } = require('./backend/production-norms.js');
SCHEMA.push(...PN_SCHEMA);

// Moulding IN-OUT (daily bhatti DPR) and Job Work IN-OUT (lots sent to
// Vakharia / Subhash Metal). Routes mounted further down (search
// "mountMouldingJobwork").
const { MJ_SCHEMA, mountMouldingJobwork } = require('./backend/moulding-jobwork.js');
SCHEMA.push(...MJ_SCHEMA);

// Daily Trivia — one 30-second question a day for everyone, scores on a big
// screen (/trivia-screen). Routes mounted further down (search "mountTrivia").
const { TRIVIA_SCHEMA, mountTrivia } = require('./backend/trivia.js');
SCHEMA.push(...TRIVIA_SCHEMA);
// Birthday Wish Wall — the team writes in secret, delivered in the evening.
// Routes mounted further down (search "mountWishWall").
const { WISHWALL_SCHEMA, mountWishWall } = require('./backend/wish-wall.js');
SCHEMA.push(...WISHWALL_SCHEMA);

// The factory's own department list (the numbered list the plant keeps on
// paper), used to seed the `departments` table on a fresh DB and as the
// fallback whenever that table can't be read. Not the live list — once seeded,
// `departments` is the source of truth and this is never consulted again.
const FACTORY_DEPARTMENTS = [
  'Circle Dept.',
  'Pressing Dept.',
  'Rolling Cutting Dept.',
  'CNC Dept.',
  'Tool Room Dept.',
  'New Product Development',
  'Accessories Dept. (Pressing)',
  'Moulding Dept.',
  'Buffing Dept.',
  'Spinning Dept.',
  'Charak Dept.',
  'Fitting Dept.',
  'Welding Dept.',
  'Washing Dept.',
  'Packing Dept.',
  'Office',
  'SS Dept.',
  'General Factory',
  'Consumable Store',
  'Accessories Stores',
  'Fabrication Dept.',
];

// Canonical IMS category list — every value the API will accept/store on an
// item. "Trading" holds the TRD-coded aluminum bar/rod/section catalog
// job-worked with Hindalco (see ims_items_trading_import.sql) — its
// Inward/Outward entries additionally carry a Source (IMS_SOURCES below).
const IMS_CATEGORIES = ['Stores', 'ALU', 'Accessories', 'Trading'];

// The stock books the UI exposes, in sidebar order — each one is a
// self-contained IMS with its own page, route and Inward/Outward/Report tabs,
// so a category is picked by navigating rather than from a dropdown inside the
// forms. Mirrors IMS_BOOKS in public/js/pages/ims.js; `route` must match the
// entries in sidebar.js and the permission keys in users.js.
//
// `label` is display-only: the ALU book reads "IMS Alu & SS" because
// stainless-steel items live in that same book, while its stored category
// value stays 'ALU' (so the ~1257 existing ALU rows needed no migration).
const IMS_CATEGORY_TABS = [
  { key: 'Stores',      route: 'ims-stores',      label: 'IMS Stores' },
  { key: 'ALU',         route: 'ims-alu',         label: 'IMS Alu & SS' },
  { key: 'Accessories', route: 'ims-accessories', label: 'IMS Accessories' },
  { key: 'Trading',     route: 'ims-trading',     label: 'IMS Trading' },
];

// Ledger-source options shown on the Inward/Outward forms only when Category
// is "Trading" — lets a Trading entry be tagged as typed straight in by store
// staff vs. carried over from the Hindalco job-work sheet, matching the two
// source ledgers ("IMS (Trading) - In_Out (Manual)" / "...IN_OUT(HINDALCO)")
// this data has always lived in.
const IMS_SOURCES = ['In/Out (Manual)', 'IN/OUT(HINDALCO)'];

async function seedIfEmpty() {
  const adminEmail = process.env.ADMIN_EMAIL || 'Admin@lal.com';
  const adminName  = process.env.ADMIN_NAME  || 'Admin';
  const adminPass  = process.env.ADMIN_PASSWORD || 'admin';
  const hash = await bcrypt.hash(adminPass, 10);
  try {
    await pool.query(
      'INSERT INTO users (id,name,email,roles,active,password_hash) VALUES ($1,$2,$3,$4,1,$5)',
      ['A001', adminName, adminEmail, 'Admin', hash]
    );
    console.log('[db] Admin user created:', adminEmail);
  } catch (_) {
    try {
      await pool.query(
        'UPDATE users SET password_hash=$1, email=$2, active=1, roles=$3 WHERE id=$4',
        [hash, adminEmail, 'Admin', 'A001']
      );
      console.log('[db] Admin password updated for:', adminEmail);
    } catch (e2) {
      console.error('[db] Failed to ensure admin user:', e2.message);
    }
  }
}

// Fills `departments` from FACTORY_DEPARTMENTS the first time only — an empty
// table means a fresh DB, a non-empty one is the live list (which may well have
// had rows added or removed since) and is left completely alone.
async function seedDepartments() {
  if (!USE_DB) return;
  const rows = await q('SELECT COUNT(*) AS cnt FROM departments');
  if (Number(rows[0]?.cnt || 0) > 0) return;
  for (const [i, name] of FACTORY_DEPARTMENTS.entries()) {
    await pool.query(
      'INSERT INTO departments (id,name,sort_order) VALUES ($1,$2,$3) ON CONFLICT (name) DO NOTHING',
      ['DEP' + String(i + 1).padStart(3, '0'), name, (i + 1) * 10]
    );
  }
  console.log('[db] Seeded', FACTORY_DEPARTMENTS.length, 'departments');
}

// The canonical department list, in display order — every Department dropdown
// in the app is served from here (see GET /api/departments and the masters
// routes for IMS / PR / PO Creation). Never throws: a DB that isn't configured
// or is momentarily unreachable falls back to the seed list rather than leaving
// a form with an empty, unusable dropdown.
async function listDepartments() {
  if (!USE_DB) {
    const store = await readStore();
    const list = Array.isArray(store.departments) ? store.departments.filter(Boolean) : [];
    return list.length ? list : FACTORY_DEPARTMENTS.slice();
  }
  try {
    await ensureSchema();
    const rows = await q('SELECT name FROM departments ORDER BY sort_order ASC, name ASC');
    const list = rows.map(r => r.name).filter(Boolean);
    return list.length ? list : FACTORY_DEPARTMENTS.slice();
  } catch (e) {
    console.error('[departments] read failed, using seed list:', e.message);
    return FACTORY_DEPARTMENTS.slice();
  }
}

// ── Department name casing ────────────────────────────────────────────────────
// Department strings reach the database from four different directions — the
// FACTORY_DEPARTMENTS seed (Title Case), the Users bootstrap script (ALL CAPS),
// the HRMS sheet import (whatever HR typed that day) and every form's "+ Add new
// department" box — so the same shop floor turned up as "Packing Dept." on PR
// Creation and "PACKING DEPT." on the HR employee list, and the HR department
// filter (which builds its options from the values actually stored) showed both
// as if they were two departments. Every write path now runs its department
// through canonicalDept(), and normalizeDepartmentCase() repairs what is already
// stored, so a department is spelled exactly one way across the whole app.

// Words that carry their own capitalisation and must survive title-casing
// intact — without this "CNC Dept." comes back as "Cnc Dept." and "SS Dept." as
// "Ss Dept.". Compared with punctuation stripped, so "CNC." matches too.
const DEPT_ACRONYMS = new Set([
  'CNC', 'SS', 'HR', 'IT', 'QC', 'QA', 'MIS', 'NPD', 'ALU', 'PPC', 'EDP', 'ERP',
  'CXO', 'CEO', 'CFO', 'COO', 'MD', 'SEO', 'R&D', 'PR', 'PO', 'GRN', 'IMS', 'FMS',
]);

// "PACKING DEPT." / "packing dept." → "Packing Dept.". Punctuation and
// separators are left exactly as typed; only the letters move, and each part of
// a hyphenated or slashed word is capitalised ("in/out" → "In/Out").
function titleCaseDept(name) {
  return String(name == null ? '' : name)
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .map((word) => {
      const bare = word.replace(/[^A-Za-z&]/g, '');
      if (bare && DEPT_ACRONYMS.has(bare.toUpperCase())) return word.toUpperCase();
      return word.toLowerCase().replace(/(^|[^A-Za-z'])([a-z])/g, (_, sep, ch) => sep + ch.toUpperCase());
    })
    .join(' ');
}

// The one spelling of a department the app will store. The departments master
// wins whenever the incoming name matches one of its entries case-insensitively
// — a name typed as "packing dept." into a free-text box is saved as the
// master's own "Packing Dept." — and anything genuinely new is title-cased so
// it joins the list looking like the rest of it.
// `master` is only ever passed by the bulk repair below, which reads the list
// once and reuses it across a few hundred names rather than once per name.
async function canonicalDept(name, master = null) {
  const raw = String(name == null ? '' : name).replace(/\s+/g, ' ').trim();
  if (!raw) return '';
  const list = master || await listDepartments().catch(() => []);
  const hit = list.find((d) => normDept(d) === normDept(raw));
  return hit || titleCaseDept(raw);
}

// PR Creation stores its Department multi-select as one comma-joined string;
// this canonicalises each name in it and drops case-duplicates ("Packing Dept.,
// PACKING DEPT." was two picks of the same department).
async function canonicalDeptList(value, master = null) {
  const parts = (Array.isArray(value) ? value : String(value == null ? '' : value).split(','))
    .map((v) => String(v).trim())
    .filter(Boolean);
  const list = master || await listDepartments().catch(() => []);
  const out = [];
  for (const p of parts) {
    const c = await canonicalDept(p, list);
    if (c && !out.some((d) => normDept(d) === normDept(c))) out.push(c);
  }
  return out.join(', ');
}

// Every table that stores a department as plain text, repaired at boot against
// the master list. Runs on each cold start rather than once behind a flag: the
// Google Sheet imports (HRMS, users) can put a fresh ALL-CAPS spelling in at any
// time, and a restart then quietly puts it right. Statements are cheap — one
// UPDATE per distinct department per table, almost all of them matching zero
// rows once the data is clean.
const DEPT_TEXT_COLUMNS = [
  ['users', 'department'],
  ['masters', 'department'],
  ['daily_tasks', 'department'],
  ['ims_transactions', 'department'],
  ['hr_employees', 'department'],
  ['hr_payslips', 'department'],
];

async function normalizeDepartmentCase() {
  if (!USE_DB) return;
  let changed = 0;

  // The master list first, so everything below is canonicalised against names
  // that are themselves properly cased. UNIQUE(name) is case-insensitive under
  // utf8mb4_unicode_ci, so re-casing a row can never collide with another.
  try {
    const rows = await q('SELECT id, name FROM departments');
    for (const r of rows) {
      const fixed = titleCaseDept(r.name);
      if (fixed && fixed !== r.name) {
        const res = await pool.query('UPDATE departments SET name=$1 WHERE id=$2', [fixed, r.id]);
        changed += res.rowCount || 0;
      }
    }
  } catch (e) { console.error('[departments] master re-case failed:', e.message); }

  // Read once, after the re-casing above, and reused for every name below.
  const master = await listDepartments().catch(() => []);

  for (const [table, col] of DEPT_TEXT_COLUMNS) {
    try {
      // DISTINCT under a case-insensitive collation already collapses the
      // variants into one representative — updating on that representative
      // therefore rewrites every casing of it in one statement.
      const rows = await q(`SELECT DISTINCT ${col} AS d FROM ${table} WHERE ${col} IS NOT NULL AND ${col} <> ''`);
      for (const r of rows) {
        const canon = await canonicalDept(r.d, master);
        // Skip the ones already spelled correctly. Without this the repair
        // fires a full-table UPDATE per distinct department on every boot even
        // when there is nothing to fix — department is not indexed on any of
        // these tables, so on ims_transactions and daily_tasks that is a scan
        // and rewrite of the whole table, every restart.
        if (!canon || canon === r.d) continue;
        const res = await pool.query(`UPDATE ${table} SET ${col}=$1 WHERE ${col}=$2`, [canon, r.d]);
        changed += res.rowCount || 0;
      }
    } catch (e) {
      // A table that doesn't exist on this deployment (or an HR module that was
      // never migrated) must not stop the rest of the list being cleaned up.
      console.error(`[departments] re-case of ${table}.${col} failed:`, e.message);
    }
  }

  // PR requisitions keep a comma-joined list rather than one name, so they are
  // rewritten row by row instead of by distinct value.
  try {
    const rows = await q("SELECT id, department FROM pr_requisitions WHERE department IS NOT NULL AND department <> ''");
    for (const r of rows) {
      const fixed = await canonicalDeptList(r.department, master);
      if (fixed && fixed !== r.department) {
        const res = await pool.query('UPDATE pr_requisitions SET department=$1 WHERE id=$2', [fixed, r.id]);
        changed += res.rowCount || 0;
      }
    }
  } catch (e) { console.error('[departments] re-case of pr_requisitions failed:', e.message); }

  if (changed) console.log('[db] Department casing normalized on', changed, 'row(s)');
}

async function fixCollations() {
  if (!USE_DB) return;
  // Every table the app creates needs to be listed here, not just the ones a
  // query happens to JOIN today — a table left off this list keeps whatever
  // collation the MySQL server's default happened to be the day it was first
  // created (e.g. utf8mb4_uca1400_ai_ci on newer MySQL), while everything
  // below is force-normalized to utf8mb4_unicode_ci. payment_entries was
  // added after this list and missed it, so LEFT JOIN clients ON c.id =
  // pe.vendor_id (Payment History) failed with "Illegal mix of collations" —
  // add new tables here the same day they're added to SCHEMA above.
  const tables = ['users','delegations','masters','clients','checklist_completions','daily_tasks','leaves','user_sessions',
    'fms_sheets','fms_sheet_steps','fms_step_doers','fms_extra_rows','fms_intake_fields',
    'holidays','profile','app_config','dev_backups','help_tickets','urgent_payments','master_requests','announcements',
    'vendor_submissions','pr_requisitions','payment_entries','ims_items','ims_transactions','departments',
    'hr_employees','hr_salary_structure','hr_leave_types','hr_leave_balances','hr_attendance',
    'hr_payroll_runs','hr_payslips','hr_onboarding','hr_exits','hr_documents'];
  // A couple of these tables carry a leftover FOREIGN KEY constraint from an
  // earlier schema iteration (the current schema style is FK-less, app-generated
  // string ids) that blocks ALTER ... CONVERT TO CHARACTER SET on either side of
  // the relationship. Drop any such constraint touching these tables first —
  // best-effort, never re-added, matching the rest of the schema's FK-less design.
  try {
    const fks = await q(`SELECT TABLE_NAME AS tableName, CONSTRAINT_NAME AS constraintName, REFERENCED_TABLE_NAME AS referencedTableName FROM information_schema.KEY_COLUMN_USAGE WHERE CONSTRAINT_SCHEMA = DATABASE() AND REFERENCED_TABLE_NAME IS NOT NULL`);
    const seen = new Set();
    for (const fk of fks) {
      const key = fk.tableName + '.' + fk.constraintName;
      if (seen.has(key) || !(tables.includes(fk.tableName) || tables.includes(fk.referencedTableName))) continue;
      seen.add(key);
      try { await pool.query(`ALTER TABLE ${fk.tableName} DROP FOREIGN KEY ${fk.constraintName}`); }
      catch (e) { console.error('[db] drop FK failed for', fk.tableName, fk.constraintName, '—', e.message); }
    }
  } catch (e) { console.error('[db] FK lookup failed:', e.message); }

  for (const t of tables) {
    try { await pool.query(`ALTER TABLE ${t} CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`); }
    catch (e) { console.error('[db] collation fix failed for', t, '—', e.message); }
  }
  // Add vendor columns to existing clients tables (no-op if already present)
  const vendorCols = [
    `ALTER TABLE clients ADD COLUMN IF NOT EXISTS mobile VARCHAR(64) DEFAULT ''`,
    `ALTER TABLE clients ADD COLUMN IF NOT EXISTS state VARCHAR(128) DEFAULT ''`,
    `ALTER TABLE clients ADD COLUMN IF NOT EXISTS district VARCHAR(128) DEFAULT ''`,
    `ALTER TABLE clients ADD COLUMN IF NOT EXISTS address TEXT DEFAULT NULL`,
    `ALTER TABLE clients ADD COLUMN IF NOT EXISTS pin VARCHAR(16) DEFAULT ''`,
    `ALTER TABLE clients ADD COLUMN IF NOT EXISTS bank_name VARCHAR(255) DEFAULT ''`,
    `ALTER TABLE clients ADD COLUMN IF NOT EXISTS account_holder VARCHAR(255) DEFAULT ''`,
    `ALTER TABLE clients ADD COLUMN IF NOT EXISTS account_no VARCHAR(64) DEFAULT ''`,
    `ALTER TABLE clients ADD COLUMN IF NOT EXISTS ifsc_code VARCHAR(32) DEFAULT ''`,
    `ALTER TABLE clients ADD COLUMN IF NOT EXISTS branch_name VARCHAR(255) DEFAULT ''`,
    `ALTER TABLE clients ADD COLUMN IF NOT EXISTS division VARCHAR(64) DEFAULT ''`,
  ];
  for (const sql of vendorCols) {
    try { await pool.query(sql); } catch (_) {}
  }
}

// One-time best-effort migration for pre-existing DBs: users.email used to be UNIQUE
// on its own; multiple employees can now share one email (e.g. a shared department
// inbox), so uniqueness moved to the (name, email) pair. Each statement is tried
// independently so an already-migrated DB (or a fresh one created from SCHEMA above,
// which never had the old constraint) just no-ops through every attempt.
async function relaxEmailUnique() {
  if (!USE_DB) return;
  const attempts = [
    `ALTER TABLE users DROP INDEX email`,
    `ALTER TABLE users DROP CONSTRAINT users_email_key`,
    `ALTER TABLE users ADD CONSTRAINT users_name_email_key UNIQUE (name, email)`,
    `ALTER TABLE users ADD UNIQUE INDEX users_name_email_key (name, email)`,
    `CREATE INDEX idx_users_email ON users (email)`,
  ];
  for (const sql of attempts) {
    try { await pool.query(sql); } catch (_) {}
  }
}

async function ensureSchema() {
  if (!USE_DB) return;
  if (g.__pg_schema_ready) return g.__pg_schema_ready;
  g.__pg_schema_ready = (async () => {
    for (const stmt of SCHEMA) {
      try { await pool.query(stmt); }
      catch (e) {
        const code = e.code || '';
        const alreadyExists = code.match(/^(ER_TABLE_EXISTS_ERROR|ER_DUP_KEYNAME|42P07|42710)$/) || e.message?.includes('already exists');
        // A single bad/unexpected statement (e.g. one index on one MySQL version) must
        // never take down every route in the app for the rest of the process's life —
        // this promise is cached and reused by every request. Log and keep going instead.
        if (!alreadyExists) console.error('[db] schema statement failed (continuing):', stmt.slice(0, 90), '—', e.message);
      }
    }
    await seedIfEmpty().catch((e) => console.error('[db] seedIfEmpty failed:', e.message));
    await seedDepartments().catch((e) => console.error('[db] seedDepartments failed:', e.message));
    // These must all be awaited, not fire-and-forget: g.__pg_schema_ready is cached
    // and returned instantly to every future ensureSchema() caller the moment this
    // IIFE resolves, so an un-awaited background fix here would race every request
    // that runs before it happens to finish (e.g. collation-dependent JOINs failing
    // intermittently right after a cold start).
    await fixCollations().catch((e) => console.error('[db] fixCollations failed:', e.message));
    await relaxEmailUnique().catch((e) => console.error('[db] relaxEmailUnique failed:', e.message));
  })();

  /* The department casing repair runs AFTER the schema is ready, and is
     deliberately not awaited.
     ---------------------------------------------------------------------
     Everything above must block: a request that runs before the tables exist
     or before the collations are normalized gets wrong answers. This one is
     different — it only corrects how a department is spelled. Awaiting it put
     it in front of every request in the app, including /api/auth/login, and a
     pass over the larger tables took long enough that nobody could sign in at
     all. Cosmetic repair is never worth an outage.

     Left to finish on its own it converges within seconds of a cold start, and
     it is idempotent, so the worst case is a page showing "PACKING DEPT."
     instead of "Packing Dept." for a moment after a restart. */
  g.__pg_schema_ready.then(() => {
    normalizeDepartmentCase().catch((e) => console.error('[db] normalizeDepartmentCase failed:', e.message));
  }).catch(() => {});

  return g.__pg_schema_ready;
}

function toIso(v) { if (!v) return null; if (v instanceof Date) return v.toISOString(); return v; }
// Today's date for the business (IST), as YYYY-MM-DD. `new Date().toISOString()`
// is the UTC date, which is still yesterday until 05:30 in the morning in India —
// the host runs on UTC, so anything stamped "today" server-side between midnight
// and half past five was dated a day early.
function todayIST() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
function toDateStr(v) { if (!v) return null; if (v instanceof Date) return v.toISOString().slice(0,10); if (typeof v==='string') return v.slice(0,10); return null; }

// ── JSON store (no-DB fallback) ───────────────────────────────────────────────
const fs = require('fs').promises;
const pathMod = require('path');
const DATA_DIR = pathMod.join(__dirname, 'database');
const STORE_FILE = pathMod.join(DATA_DIR, 'store.json');
const USE_DB = !!g.__db_pool;

const CACHE_TTL_MS = Number(process.env.STORE_CACHE_TTL_MS || 30000);
if (!g.__store_cache) g.__store_cache = { data: null, version: -1, at: 0 };

async function ensureStoreJson() {
  try { await fs.access(STORE_FILE); }
  catch {
    await fs.mkdir(DATA_DIR, { recursive: true });
    const initial = { users: [], delegations: [], masters: [], holidays: [], approvals: { tasks:[], transfers:[], leaves:[] }, profile: {} };
    await fs.writeFile(STORE_FILE, JSON.stringify(initial, null, 2));
  }
}

async function readStoreJson() {
  await ensureStoreJson();
  return JSON.parse(await fs.readFile(STORE_FILE, 'utf8'));
}

async function writeStoreJson(data) {
  await ensureStoreJson();
  await fs.writeFile(STORE_FILE, JSON.stringify(data, null, 2));
}

// store-postgres read
function userOut(r) {
  let roles;
  if (Array.isArray(r.roles)) roles = r.roles;
  else if (typeof r.roles === 'string') roles = r.roles.split(',').map(x => x.trim()).filter(Boolean);
  else roles = ['User'];
  let permissions = null;
  try { if (r.permissions) permissions = typeof r.permissions === 'string' ? JSON.parse(r.permissions) : r.permissions; } catch {}
  return { id:r.id, name:r.name, email:r.email, phone:r.phone||'', department:r.department||'', roles, active:!!r.active, picture:r.picture||null, permissions, createdAt:toIso(r.created_at) };
}

/* readStoreDb() is what /api/dashboard (and, in JSON mode, most routes) run on:
   every user, every delegation, every checklist occurrence and every completion,
   pulled from the database and re-shaped on EACH call. With the recurring
   checklists pre-generated as one row per day that is tens of thousands of rows
   per dashboard open — the single slowest thing in the app.

   The result is cached in-process. The cache is dropped by any write to the
   tables it covers (noteWrite bumps the store version on every INSERT/UPDATE/
   DELETE that isn't a session row) and also ages out after CACHE_TTL_MS, so a
   change made straight in the database (an import script) shows within seconds.
   Concurrent callers share one in-flight load rather than each starting their
   own. Callers must treat the returned object as read-only — every DB-mode
   caller only reads it (the JSON-mode paths that mutate never run with a DB). */
async function readStoreDb() {
  const c = g.__store_cache;
  const ver = getStoreVersion();
  if (c.data && c.version === ver && Date.now() - c.at < CACHE_TTL_MS) return c.data;
  if (c.inflight && c.inflightVersion === ver) return c.inflight;
  const p = _loadStoreDb().then((data) => {
    // Version captured BEFORE the reads began: a write that landed while we
    // were loading bumps past it, so the next call reloads instead of trusting
    // a snapshot that may predate the write. A slower, older load must not
    // overwrite a newer one that already finished.
    if (ver >= c.version) { c.data = data; c.version = ver; c.at = Date.now(); }
    return data;
  });
  c.inflight = p; c.inflightVersion = ver;
  p.catch(() => {}).finally(() => { if (c.inflight === p) c.inflight = null; });
  return p;
}

async function _loadStoreDb() {
  await ensureSchema();
  const [users, delegations, masters, holidays, profileRows, completedMasters, leaveDays] = await Promise.all([
    // No `picture`: the avatars are base64 blobs, and nothing that reads the
    // store needs them — leaving them out is most of the payload.
    q('SELECT id, name, email, phone, department, branch, roles, active, permissions, created_at FROM users ORDER BY id ASC'),
    q('SELECT * FROM delegations ORDER BY id ASC'),
    q('SELECT * FROM masters ORDER BY id ASC'),
    q('SELECT * FROM holidays ORDER BY date ASC'),
    q('SELECT * FROM profile LIMIT 1'),
    // Each masters row is one dated occurrence (recurring series are pre-generated as
    // separate rows), so a checklist item is "done" once it has any completion at all —
    // not just one recorded today.
    q('SELECT DISTINCT master_id FROM checklist_completions'),
    // Approved leave per doer — see getLeaveDayContext. Occurrences dated inside
    // it are "on leave", not pending, for the dashboard and MIS.
    getLeaveDayContext(),
  ]);
  const profile = profileRows[0] ? { userId:profileRows[0].user_id, notificationEmail:profileRows[0].notification_email||'' } : { userId:null, notificationEmail:'' };
  return {
    users: users.map(userOut),
    delegations: delegations.map(r => ({ id:r.id, description:r.description, doerId:r.doer_id, doer:r.doer, delegatedBy:r.delegated_by, dueDate:toDateStr(r.due_date), client:r.client||'', status:r.status, type:r.type, priority:r.priority||'Low', url:r.url||'', approval:r.approval||'No Approval', remarks:r.remarks||'', transferredBy:r.transferred_by||null, transferredFrom:r.transferred_from||null, createdAt:toIso(r.created_at), completedAt:toIso(r.completed_at) })),
    masters: masters.map(r => ({ id:r.id, task:r.task, assignedTo:r.assigned_to||'', department:r.department||'', frequency:r.frequency, startDate:toDateStr(r.start_date), endDate:toDateStr(r.end_date), remarks:r.remarks||'', createdAt:toIso(r.created_at) })),
    holidays: holidays.map(r => ({ id:r.id, date:toDateStr(r.date), name:r.name, type:r.type||'' })),
    approvals:{ tasks:[], transfers:[], leaves:[] }, profile,
    completedMasterIds: completedMasters.map(r => r.master_id),
    leaveDays,
  };
}

async function readStore() { return USE_DB ? readStoreDb() : readStoreJson(); }

async function writeStoreDb(data) {
  await ensureSchema();
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query('DELETE FROM users'); await c.query('DELETE FROM delegations');
    await c.query('DELETE FROM masters'); await c.query('DELETE FROM holidays'); await c.query('DELETE FROM profile');
    for (const u of data.users||[]) {
      await c.query(`INSERT INTO users (id,name,email,phone,department,roles,active,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,COALESCE($8::timestamptz,NOW()))`,
        [u.id,u.name,u.email,u.phone||'',u.department||'',(u.roles&&u.roles.length?u.roles:['User']).join(','),u.active===false?0:1,u.createdAt||null]);
    }
    for (const d of data.delegations||[]) {
      await c.query(`INSERT INTO delegations (id,description,doer_id,doer,delegated_by,due_date,client,status,type,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,COALESCE($10::timestamptz,NOW()))`,
        [d.id,d.description,d.doerId||null,d.doer||'',d.delegatedBy||null,d.dueDate||null,d.client||'',d.status||'pending',d.type||'delegation',d.createdAt||null]);
    }
    for (const m of data.masters||[]) {
      await c.query(`INSERT INTO masters (id,task,assigned_to,frequency,start_date,end_date,remarks,department,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,COALESCE($9::timestamptz,NOW()))`,
        [m.id,m.task,m.assignedTo||'',m.frequency||'Daily',m.startDate||null,m.endDate||null,m.remarks||'',m.department||'',m.createdAt||null]);
    }
    for (const h of data.holidays||[]) { await c.query(`INSERT INTO holidays (id,date,name,type) VALUES ($1,$2,$3,$4)`, [h.id,h.date,h.name,h.type||'']); }
    if (data.profile?.userId) await c.query(`INSERT INTO profile (user_id,notification_email) VALUES ($1,$2)`, [data.profile.userId,data.profile.notificationEmail||'']);
    bumpStoreVersion();
    await c.query('COMMIT');
  } catch (err) { await c.query('ROLLBACK'); throw err; }
  finally { c.release(); }
}

async function writeStore(data) { return USE_DB ? writeStoreDb(data) : writeStoreJson(data); }

function computeDashboard(store, filter='all', doerFilter='') {
  let total=0, completed=0, pending=0, revised=0, upcoming=0;
  const items=[];
  const now=new Date(); now.setHours(0,0,0,0);
  // Checklist occurrences due in the next UPCOMING_WINDOW_DAYS — kept out of
  // items/pending (they aren't due yet) but listed for the Dashboard's
  // Upcoming tab ("15-30 days ke upcoming tasks dashboard pe dekhne hai").
  // Future delegations are already in items, so this only carries checklists.
  const UPCOMING_WINDOW_DAYS = 30;
  const upcomingEnd = new Date(now); upcomingEnd.setDate(upcomingEnd.getDate() + UPCOMING_WINDOW_DAYS);
  const upcomingTasks = [];
  // doerFilter is either '' (no filter — everyone), a single name (string, matched
  // case-insensitively), or a Set of lowercased names (team-scope match — used for
  // an HOD's "All (My Team)" view, see /api/dashboard below).
  const teamSet = doerFilter instanceof Set ? doerFilter : null;
  const df = (!teamSet && doerFilter) ? doerFilter.trim().toLowerCase() : '';
  const matchesDoer = name => {
    const n = (name || '').trim().toLowerCase();
    return teamSet ? teamSet.has(n) : (!df || n === df);
  };
  if (filter==='all'||filter==='delegation') {
    (store.delegations||[]).forEach(d => {
      if (!matchesDoer(d.doer)) return;
      total++;
      const due = new Date(d.dueDate||d.due_date); due.setHours(0,0,0,0);
      if (d.status==='done') {
        completed++;
        items.push({ id:d.id, doerId:d.doerId, type:'Delegation', description:d.description, doer:d.doer, date:d.dueDate||d.due_date, client:d.client||'-', overdue:false, status:'done', priority:d.priority||'Low', url:d.url||'', remarks:d.remarks||'', transferredBy:d.transferredBy||null, transferredFrom:d.transferredFrom||null, createdAt:d.createdAt||d.created_at });
      } else {
        pending++;
        if (d.status==='revise'||d.status==='revise_requested') revised++;
        const isOverdue = due < now;
        if (due > now) upcoming++;
        items.push({ id:d.id, doerId:d.doerId, type:'Delegation', description:d.description, doer:d.doer, date:d.dueDate||d.due_date, client:d.client||'-', overdue:isOverdue, status:d.status||'pending', priority:d.priority||'Low', url:d.url||'', remarks:d.remarks||'', transferredBy:d.transferredBy||null, transferredFrom:d.transferredFrom||null, createdAt:d.createdAt||d.created_at });
      }
    });
  }
  if (filter==='all'||filter==='checklist') {
    const doneIds = new Set(store.completedMasterIds || []);
    (store.masters||[]).forEach(m => {
      if (!matchesDoer(m.assignedTo)) return;
      // Dated inside the doer's approved leave and not done: nobody was there to
      // do it, so it is neither pending nor part of their total.
      if (!doneIds.has(m.id) && m.startDate && leaveOn(store.leaveDays, m.assignedTo, m.startDate)) return;
      total++;
      const dateStr = m.startDate || now.toISOString();
      if (doneIds.has(m.id)) {
        completed++;
        items.push({ id:m.id, doerId:m.doerId||null, type:'Checklist', description:m.task, doer:m.assignedTo, department:m.department||'', frequency:m.frequency||'', date:dateStr, client:'-', overdue:false, status:'done', remarks:m.remarks||'', createdAt:m.createdAt||m.created_at });
        return;
      }
      const due = new Date(dateStr); due.setHours(0,0,0,0);
      if (m.startDate && due > now) { // not due yet — don't count as pending or show in the list
        if (due <= upcomingEnd) upcomingTasks.push({ id:m.id, doerId:m.doerId||null, type:'Checklist', description:m.task, doer:m.assignedTo, department:m.department||'', frequency:m.frequency||'', date:dateStr, client:'-', overdue:false, status:'pending', upcoming:true, remarks:m.remarks||'', createdAt:m.createdAt||m.created_at });
        return;
      }
      const isOverdue = m.startDate ? due < now : false;
      pending++;
      items.push({ id:m.id, doerId:m.doerId||null, type:'Checklist', description:m.task, doer:m.assignedTo, department:m.department||'', frequency:m.frequency||'', date:dateStr, client:'-', overdue:isOverdue, status:'pending', remarks:m.remarks||'', createdAt:m.createdAt||m.created_at });
    });
  }
  upcomingTasks.sort((a,b)=>String(a.date).localeCompare(String(b.date)));
  return { total, completed, pending, revised, upcoming, pendingTasks:items.sort((a,b)=>new Date(b.createdAt||b.date)-new Date(a.createdAt||a.date)).slice(0,1000), upcomingTasks:upcomingTasks.slice(0,3000) };
}

function normDate(s) {
  if (!s) return null;
  const t = String(s).trim().replace(/\//g,'-');
  if (/^\d{4}-\d{2}-\d{2}$/.test(t)) return t;
  const m = t.match(/^(\d{1,2})-(\d{1,2})-(\d{4})$/);
  if (m) return `${m[3]}-${m[2].padStart(2,'0')}-${m[1].padStart(2,'0')}`;
  return null;
}

function parseRoles(role, userRole) {
  const combined = [role, userRole].join(',').toLowerCase();
  const roles=[];
  if (combined.includes('admin')) roles.push('Admin');
  if (combined.includes('hod')) roles.push('HOD');
  if (combined.includes('user')) roles.push('User');
  return roles.length ? roles : ['User'];
}

// ── Google Sheets sync (optional) ────────────────────────────────────────────
async function syncUsers_gs() {
  try {
    const { google } = require('googleapis');
    const SPREADSHEET_ID = '1uVHOQ8OSuah5JarpgR_2fkD7Mwdfu-6yWEMgJWfv9Nw';
    // getGoogleAuth, not its own env reads: this was the one path that
    // ignored GOOGLE_PRIVATE_KEY_B64 and the PEM normalization, so it kept
    // failing with a DECODER error after the key moved to the B64 form.
    const auth = getGoogleAuth();
    if (!auth) return;
    const sheets = google.sheets({ version:'v4', auth });
    const rows = await sql`SELECT * FROM users ORDER BY id`;
    const values = rows.map(u => [u.id,u.name,u.email,u.phone||'',u.department||'',u.branch||'',(Array.isArray(u.roles)?u.roles:[u.roles]).filter(Boolean).join(', '),u.active?'Yes':'No',u.created_at?new Date(u.created_at).toLocaleString('en-IN'):'']);
    const meta = await sheets.spreadsheets.get({ spreadsheetId:SPREADSHEET_ID });
    const exists = meta.data.sheets.some(s=>s.properties.title==='Users');
    if (!exists) await sheets.spreadsheets.batchUpdate({ spreadsheetId:SPREADSHEET_ID, requestBody:{requests:[{addSheet:{properties:{title:'Users'}}}]} });
    await sheets.spreadsheets.values.update({ spreadsheetId:SPREADSHEET_ID, range:'Users!A1', valueInputOption:'RAW', requestBody:{values:[['ID','Name','Email','Phone','Department','Branch','Roles','Active','Created At']]} });
    await sheets.spreadsheets.values.clear({ spreadsheetId:SPREADSHEET_ID, range:'Users!A2:Z' });
    if (values.length>0) await sheets.spreadsheets.values.update({ spreadsheetId:SPREADSHEET_ID, range:'Users!A2', valueInputOption:'RAW', requestBody:{values} });
  } catch (err) { console.error('[Sheets] Users sync failed:', err.message); }
}

/* ── Shared-template serialisation ────────────────────────────────────────────
   PO, PR, GRN, PI and the order sheet are all produced the same way: clear a
   single shared template tab, write this document into it, pause for the sheet
   to recalculate, read the total back, then export that tab as the PDF. That
   sequence takes several seconds and nothing guarded it. Two people raising the
   same kind of document inside that window interleaved — the second write landed
   on top of the first, so the FIRST user's PDF came back containing the SECOND
   user's document, filed under the first one's number. The next-number lookup
   has the same read-then-write shape, so they could also be handed the same
   PO/PR/GRN/PI number.

   There is one Node process, so one in-process queue per template makes each of
   these atomic. The lock is held until the response finishes, with a ceiling so
   a wedged request can never block the queue permanently. */
const _sheetLocks = new Map();
function withSheetLock(key, fn) {
  const prev = _sheetLocks.get(key) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  _sheetLocks.set(key, next.catch(() => {}));
  return next;
}
function sheetSerialised(key, handler, timeoutMs = 120000) {
  return (req, res, next) => withSheetLock(key, () => new Promise((resolve) => {
    // The lock must stay held until HANDLER ITSELF finishes, not until the
    // response reaches the client. This used to resolve on res's own
    // 'finish'/'close' events instead — but a client-side abort (the
    // frontend's 45s fetch timeout calling controller.abort()) fires 'close'
    // on the server's response object immediately, well before the still-
    // running Sheets/Drive calls below it complete, since the socket is
    // simply gone. That released the lock early: the user's resubmit then
    // ran concurrently with the still-in-flight first attempt, both read the
    // same "next number" before either had logged its row, and both wrote a
    // GRN/PO/PR/PI under that same number — a duplicated pair in the log
    // (e.g. two GR #241s). Only the handler's own completion (or this
    // timeoutMs ceiling, for a truly wedged request) may release the lock now.
    let done = false;
    const finish = () => { if (done) return; done = true; clearTimeout(timer); resolve(); };
    const timer = setTimeout(finish, timeoutMs);
    Promise.resolve().then(() => handler(req, res, next)).catch((err) => {
      console.error(`[sheetSerialised:${key}] handler threw:`, err && err.message);
      if (!res.headersSent) { try { res.status(500).json({ error: 'Unexpected server error' }); } catch {} }
    }).finally(finish);
  }));
}

/* ── Duplicate-submission guard for the document creates ─────────────────────
   A PR/PO/GRN create takes long enough (multi-call Sheets write + recalc pause
   + PDF export) that the browser can give up ("Request timed out") while the
   server-side create is still finishing fine. The user then re-submits the
   exact same form and a SECOND document gets created — same content, next
   number. Remember each successful create's fingerprint (who + what) for a few
   minutes; an identical create arriving inside that window gets the FIRST
   create's own result back instead of a new document. */
const _recentCreates = new Map(); // fingerprint -> { at, result }
const RECENT_CREATE_TTL_MS = 5 * 60 * 1000;

function _createFingerprint(kind, req, payload) {
  return kind + '|' + (req.session?.user?.id || '') + '|' + JSON.stringify(payload);
}
function _recentCreateResult(fingerprint) {
  const hit = _recentCreates.get(fingerprint);
  if (!hit) return null;
  if (Date.now() - hit.at > RECENT_CREATE_TTL_MS) { _recentCreates.delete(fingerprint); return null; }
  return hit.result;
}
function _rememberCreate(fingerprint, result) {
  _recentCreates.set(fingerprint, { at: Date.now(), result });
  // Keep the map from growing without bound — anything expired can go.
  if (_recentCreates.size > 200) {
    const cutoff = Date.now() - RECENT_CREATE_TTL_MS;
    for (const [k, v] of _recentCreates) if (v.at < cutoff) _recentCreates.delete(k);
  }
}

/* ── Masters cache (short TTL, stale-on-error) ───────────────────────────────
   Every PR/PO/GRN form open costs 3-4 live Sheets reads, and the shared
   service account has a per-minute read quota — a busy morning blows through
   it and the masters endpoints start failing with quota errors, which the
   pages showed as fields stuck on "Loading…" and an empty item picker. A
   short cache absorbs repeat opens, and a failed refresh serves the last
   good copy instead of an error. Creates invalidate their module's entry so
   the "next number" display catches up immediately. */
const _mastersCache = new Map(); // key -> { at, payload }
async function withMastersCache(key, ttlMs, fetcher) {
  const hit = _mastersCache.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.payload;
  try {
    const payload = await fetcher();
    _mastersCache.set(key, { at: Date.now(), payload });
    return payload;
  } catch (e) {
    if (hit) { console.error('[masters]', key, 'refresh failed — serving stale copy:', e.message); return hit.payload; }
    throw e;
  }
}

/* ── Google Sheets quota guard (every caller, one place) ─────────────────────
   The whole app reads Sheets through one service account, and Google allows
   it 60 read requests a minute. ~80 call sites (PO/PR/GRN/PI/packing lists,
   FMS, HR import…) each read live, and a few people opening lists at once
   went over: "Quota exceeded for quota metric 'Read requests' … per minute
   per user" on screen, several times a day.

   Patched onto googleapis' own Sheets resource classes, so every caller —
   server.js and backend/*.js alike — goes through it without changes:
   - identical reads within READ_TTL_MS share one request (in-flight ones
     too), each caller getting its own copy of the data;
   - any write to a spreadsheet drops that spreadsheet's cached reads, before
     and after, so a create still reads its own write;
   - a quota rejection is retried with back-off instead of failing the page
     (a 429 is refused before anything happens, so re-sending a write is safe).
   Edits made outside the app (Forms, someone typing in the sheet) show up
   within READ_TTL_MS. */
(function guardSheetsQuota() {
  const { google } = require('googleapis');
  const probe = google.sheets({ version: 'v4' });
  const Values = Object.getPrototypeOf(probe.spreadsheets.values);
  const Sheets = Object.getPrototypeOf(probe.spreadsheets);
  if (Values.__quotaGuard) return;
  Values.__quotaGuard = true;

  const READ_TTL_MS = 20000;
  const BACKOFF_MS = [2000, 5000, 10000, 20000];
  const cache = new Map(); // key -> { at, sid, promise }
  const isQuota = (e) => {
    const code = e?.code || e?.status || e?.response?.status;
    return Number(code) === 429 || /quota exceeded|rate limit exceeded|too many requests/i.test(e?.message || '');
  };
  const withRetry = async (label, fn) => {
    for (let i = 0; ; i++) {
      try { return await fn(); } catch (e) {
        if (!isQuota(e) || i >= BACKOFF_MS.length) throw e;
        const wait = BACKOFF_MS[i] + Math.floor(Math.random() * 1000);
        console.warn(`[sheets] quota hit on ${label} — retry ${i + 1} in ${wait}ms`);
        await new Promise((r) => setTimeout(r, wait));
      }
    }
  };
  const forget = (sid) => { for (const [k, v] of cache) if (!sid || v.sid === sid) cache.delete(k); };
  const copy = (res) => ({ ...res, data: res && res.data !== undefined ? structuredClone(res.data) : res?.data });
  const plainCall = (params, rest) => rest.length > 0 || !params || typeof params !== 'object';

  const wrapRead = (proto, name) => {
    const orig = proto[name];
    proto[name] = function (params, ...rest) {
      if (plainCall(params, rest)) return orig.call(this, params, ...rest); // callback style: untouched
      let key;
      try { key = name + JSON.stringify(params); } catch { return withRetry(name, () => orig.call(this, params)); }
      const now = Date.now();
      const hit = cache.get(key);
      if (hit && now - hit.at < READ_TTL_MS) return hit.promise.then(copy);
      const promise = withRetry(name, () => orig.call(this, params));
      cache.set(key, { at: now, sid: params.spreadsheetId, promise });
      promise.catch(() => { if (cache.get(key)?.promise === promise) cache.delete(key); });
      if (cache.size > 400) for (const [k, v] of cache) if (now - v.at >= READ_TTL_MS) cache.delete(k);
      return promise.then(copy);
    };
  };
  const wrapWrite = (proto, name) => {
    const orig = proto[name];
    proto[name] = function (params, ...rest) {
      if (plainCall(params, rest)) { forget(); return orig.call(this, params, ...rest); }
      const sid = params.spreadsheetId;
      forget(sid);
      return withRetry(name, () => orig.call(this, params)).finally(() => forget(sid));
    };
  };

  ['get', 'batchGet', 'batchGetByDataFilter'].forEach((m) => wrapRead(Values, m));
  ['get', 'getByDataFilter'].forEach((m) => wrapRead(Sheets, m));
  ['append', 'update', 'clear', 'batchClear', 'batchClearByDataFilter', 'batchUpdate', 'batchUpdateByDataFilter']
    .forEach((m) => wrapWrite(Values, m));
  ['batchUpdate', 'create'].forEach((m) => wrapWrite(Sheets, m));
})();

// ── Backup helpers ────────────────────────────────────────────────────────────
/* TIMESTAMPTZ is a Postgres type; MySQL/MariaDB has no such thing, so this
   CREATE failed outright on the production database and dev_backups never
   existed. Every caller wraps createBackup() in `.catch(() => null)`, so the
   failure was silent — and the Developer panel's "this takes a backup first"
   promise in front of Delete All Tasks / Delete Users was not true. LONGTEXT
   rather than TEXT because a full delegations+masters+users dump goes past
   TEXT's 64KB limit and would otherwise be truncated into invalid JSON. */
async function ensureBackupTable() {
  await pool.query(`CREATE TABLE IF NOT EXISTS dev_backups (id VARCHAR(64) PRIMARY KEY, label VARCHAR(128) NOT NULL DEFAULT '', data LONGTEXT NOT NULL, created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, expires_at DATETIME NOT NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
}

async function createBackup(label='auto') {
  await ensureBackupTable();
  const dels = await q('SELECT * FROM delegations');
  const masters = await q('SELECT * FROM masters');
  const users = await q('SELECT * FROM users');
  const hols = await q('SELECT * FROM holidays').catch(()=>[]);
  const data = JSON.stringify({ delegations:dels, masters, users, holidays:hols });
  const id = 'BKP_'+Date.now()+'_'+Math.random().toString(36).slice(2,6).toUpperCase();
  // `INTERVAL '15 DAY'` is Postgres syntax too — the expiry is computed here
  // instead so the statement is plain SQL on either engine.
  const expires = new Date(Date.now() + 15 * 24 * 60 * 60 * 1000);
  await pool.query('INSERT INTO dev_backups (id,label,data,expires_at) VALUES ($1,$2,$3,$4)', [id,label,data,expires]);
  return id;
}

// ── DB-backed session store (falls back to MemoryStore if no DB) ──────────────
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

class DbSessionStore extends session.Store {
  constructor() {
    super();
    // create table immediately so it exists before first session read/write
    // Sequential, not fire-and-forget: the ALTER has to land after the CREATE
    // and the backfill after the ALTER, or each one fails on a column/table
    // that does not exist yet and gets silently swallowed.
    this.ready = (async () => {
      await pool.query(
        `CREATE TABLE IF NOT EXISTS user_sessions (sid VARCHAR(128) PRIMARY KEY, data TEXT NOT NULL, expires_at DATETIME NOT NULL, user_id VARCHAR(64) NULL, INDEX idx_user_sessions_user (user_id)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
      ).catch(() => {});
      // Rows written before user_id existed carry the owner only inside the
      // JSON blob, so add the column and backfill it — otherwise "sign out
      // everywhere" would quietly miss every session predating this deploy.
      await pool.query(`ALTER TABLE user_sessions ADD COLUMN user_id VARCHAR(64) NULL`).catch(() => {});
      await pool.query(`CREATE INDEX idx_user_sessions_user ON user_sessions (user_id)`).catch(() => {});
      await this.backfillUserIds().catch(() => {});
    })();
  }

  // Cheap: only ever touches rows that have no user_id yet.
  backfillUserIds() {
    return pool.query(
      `UPDATE user_sessions SET user_id = JSON_UNQUOTE(JSON_EXTRACT(data, '$.user.id'))
        WHERE user_id IS NULL AND data LIKE '%"user"%'`
    );
  }

  // Every stored session for one user — this is what signs them out everywhere.
  destroyByUser(userId) {
    return pool.query('DELETE FROM user_sessions WHERE user_id = $1', [String(userId)]);
  }

  // Same, but leaves the caller's own session alone. Used when somebody changes
  // their OWN password from Profile: every other device is signed out, the tab
  // they are sitting in is not.
  destroyByUserExcept(userId, keepSid) {
    return pool.query('DELETE FROM user_sessions WHERE user_id = $1 AND sid <> $2', [String(userId), String(keepSid || '')]);
  }

  // Everyone except one session. Used for the bulk sign-out, where keeping the
  // caller signed in is the difference between a usable button and one that
  // locks the admin out of the page they just clicked it on.
  destroyAllExcept(keepSid) {
    return pool.query('DELETE FROM user_sessions WHERE sid <> $1', [String(keepSid || '')]);
  }
  get(sid, cb) {
    pool.query('SELECT data, expires_at FROM user_sessions WHERE sid = $1', [sid])
      .then(({ rows }) => {
        if (!rows.length) return cb(null, null);
        if (new Date(rows[0].expires_at) < new Date()) {
          this.destroy(sid, () => {});
          return cb(null, null);
        }
        try { cb(null, JSON.parse(rows[0].data)); } catch { cb(null, null); }
      }).catch(() => cb(null, null));
  }
  // Every authenticated request lands here (via touch), so this is the one
  // method that must not get more fragile. Two guards: wait for the migration
  // so the first write after a deploy can't race the ALTER, and fall back to
  // the original user_id-less write if that column is unavailable for any
  // reason — a session that stores without user_id still logs the user in.
  set(sid, sess, cb) {
    const exp = new Date(Date.now() + SESSION_TTL_MS);
    const data = JSON.stringify(sess);
    const uid = sess?.user?.id ? String(sess.user.id) : null;
    const legacy = () => pool.query(
      `INSERT INTO user_sessions (sid, data, expires_at) VALUES ($1,$2,$3) ON CONFLICT (sid) DO UPDATE SET data=$4, expires_at=$5`,
      [sid, data, exp, data, exp]
    );
    Promise.resolve(this.ready)
      .catch(() => {})
      .then(() => pool.query(
        `INSERT INTO user_sessions (sid, data, expires_at, user_id) VALUES ($1,$2,$3,$4) ON CONFLICT (sid) DO UPDATE SET data=$5, expires_at=$6, user_id=$7`,
        [sid, data, exp, uid, data, exp, uid]
      ).catch(legacy))
      .then(() => cb(null)).catch(() => cb(null));
  }
  destroy(sid, cb) {
    _sessionTouched.delete(sid);
    pool.query('DELETE FROM user_sessions WHERE sid = $1', [sid])
      .then(() => cb(null)).catch(() => cb(null));
  }
  /* express-session calls touch() on EVERY request that doesn't otherwise modify
     the session — which is every API call of every page load. Each one used to
     be a full row rewrite (the whole session JSON, via set()). The cookie's
     30-day expiry does not need refreshing more than a few times an hour, so
     touches are throttled per session and only push the expiry forward when
     they do run. A session that was never touched by this process (fresh boot)
     is touched once immediately, so the throttle can never let one lapse. */
  touch(sid, sess, cb) {
    const now = Date.now();
    const last = _sessionTouched.get(sid) || 0;
    if (now - last < SESSION_TOUCH_MIN_MS) return cb(null);
    _sessionTouched.set(sid, now);
    pool.query('UPDATE user_sessions SET expires_at = $1 WHERE sid = $2', [new Date(now + SESSION_TTL_MS), sid])
      .then(() => cb(null)).catch(() => cb(null));
  }
}
const SESSION_TOUCH_MIN_MS = 10 * 60 * 1000;
const _sessionTouched = new Map(); // sid -> last touch ms
setInterval(() => {
  const cutoff = Date.now() - SESSION_TOUCH_MIN_MS;
  for (const [sid, at] of _sessionTouched) if (at < cutoff) _sessionTouched.delete(sid);
}, 30 * 60 * 1000).unref?.();

// ── App setup ─────────────────────────────────────────────────────────────────
const app = express();
// gzip/brotli for API JSON and the (large) page scripts. The task lists and the
// store-shaped responses compress 5-10x; PDFs/ZIPs are skipped by the default
// filter since they are already compressed.
app.use(require('compression')({ threshold: 1024 }));
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));
app.set('trust proxy', 1);
const sessionStore = USE_DB ? new DbSessionStore() : null;
// The session secret used to fall back to a literal committed to this file, so
// anyone with the source could sign their own session cookies. There is no safe
// default for this: a random per-boot secret signs everybody out on each deploy,
// which is disruptive but is the only failure mode that isn't a forgeable one.
// Set NEXTAUTH_SECRET in .env.local and the warning goes away.
const SESSION_SECRET = process.env.NEXTAUTH_SECRET || process.env.SESSION_SECRET
  || crypto.randomBytes(32).toString('hex');
if (!process.env.NEXTAUTH_SECRET && !process.env.SESSION_SECRET) {
  console.error('[SECURITY] NEXTAUTH_SECRET is not set — falling back to a random per-boot session secret. '
    + 'Every restart will sign all users out. Set NEXTAUTH_SECRET in .env.local to fix this.');
}

app.use(session({
  store: sessionStore || undefined,
  secret: SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: 'lax',
    // 'auto' marks the cookie Secure only on an HTTPS request — with
    // `trust proxy` set above that reads X-Forwarded-Proto, so production
    // gets a Secure cookie while plain-HTTP local dev still works. A flat
    // `false` let the session cookie travel over HTTP in production.
    secure: 'auto',
    maxAge: SESSION_TTL_MS,
  },
}));

// ── Sample CSV downloads ──────────────────────────────────────────────────
// Served from /api/samples/* (not /public) and as application/octet-stream:
// Hostinger's hcdn edge layer intercepts and serves any request matching a
// static file under /public directly, bypassing Express entirely — so a
// route at the bare /*.csv path (or relying on res.download()'s Content-Type,
// which is reset by extension) never actually runs. Routing under /api/
// guarantees this hits the Node app, and octet-stream stops the browser from
// sniffing the plain-text CSV content and renaming the download to .txt.
const SAMPLE_FILES = {
  'checklist-bulk': 'checklist_bulk_sample.csv',
  'delegation':     'delegation_sample.csv',
  'holiday':        'holiday_sample.csv',
};
app.get('/api/samples/:key', (req, res) => {
  const name = SAMPLE_FILES[req.params.key];
  if (!name) return res.status(404).end();
  res.set({
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': `attachment; filename="${name}"`,
  });
  res.sendFile(path.join(__dirname, 'samples', name));
});

// HTML shells (app.html etc.) must never be cached — they're what pins down
// which ?v=N of each page script gets loaded, so a stale cached HTML file
// silently keeps serving an old script version forever. Other static assets
// (JS/CSS/images) keep express.static's normal caching.
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html')) {
      res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.set('Pragma', 'no-cache');
      res.set('Expires', '0');
      return;
    }
    // Scripts and styles are requested with a ?v=N that app.html bumps on every
    // change, so a versioned URL never changes meaning — it can be cached hard.
    // Every page load used to re-validate all ~40 of them (a 304 round trip
    // each); now a repeat visit reads them from the browser cache. Unversioned
    // requests keep express.static's default (revalidate every time).
    if (res.req?.query?.v !== undefined) {
      res.set('Cache-Control', 'public, max-age=604800, immutable');
    }
  },
}));


/* ── Leave notifications ──────────────────────────────────────────────────────
   Leave was the one thing the app never emailed about: a request sat in the
   Leave Management list until somebody happened to look, and the applicant
   found out the decision the same way. Both ends now get told.

   Where the mail goes is worth stating. Profile has a "Notification Email"
   field described as "Real Gmail/Outlook for task notifications" — it has been
   collected since the profile page existed and never once been used to send
   anything; every mail in the app went to the login address. Some of those
   logins are shared department inboxes, which is exactly the case that field
   was added for. So leave mail prefers it and falls back to the login address,
   and nothing is sent at all when neither is a real address. */

async function notifyAddressFor(userId, fallbackEmail) {
  const fallback = String(fallbackEmail || '').trim();
  if (!userId || !USE_DB) return fallback;
  try {
    const rows = await q('SELECT notification_email FROM profile WHERE user_id = $1', [userId]);
    return String(rows[0]?.notification_email || '').trim() || fallback;
  } catch {
    return fallback;
  }
}

/* ── Deciding a leave from the email ──────────────────────────────────────────
   The approver is usually not sitting in the ERP when the mail arrives, and
   asking them to log in to press one button is how requests sit for three days.
   The mail therefore carries Approve and Reject links of its own.

   They are signed, not secret-by-obscurity: an HMAC over the request id, the
   decision and the approver's address, using the same secret that signs the
   session cookies. Nobody can mint a link for a request that is not theirs, and
   nobody can change 'reject' to 'approve' in the address bar without the
   signature falling apart.

   The link itself only ever OPENS a page. Mail providers follow links in
   messages to scan them, so a GET that decided the request would let a spam
   filter approve somebody's leave — the deciding is done by a form POST from
   the page the link opens. */
const APP_ORIGIN = (process.env.APP_ORIGIN || 'https://laltdoffice.com').replace(/\/+$/, '');

// 60 days — generous (an approval mailed just before a long leave/holiday
// must still work when opened afterwards) but bounded: without this, a
// forwarded/archived/breached approval mailbox could finalize a real
// approve/reject indefinitely, with no way to invalidate the link short of
// the request already being decided.
const LEAVE_TOKEN_MAX_AGE_MS = 60 * 24 * 60 * 60 * 1000;

function leaveTokenFor(id, decision, email) {
  const body = [String(id), String(decision), String(email || '').trim().toLowerCase(), String(Date.now())].join('|');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(body).digest('base64url').slice(0, 32);
  return Buffer.from(body, 'utf8').toString('base64url') + '.' + sig;
}

function readLeaveToken(token) {
  const [raw, sig] = String(token || '').split('.');
  if (!raw || !sig) return null;
  let body;
  try { body = Buffer.from(raw, 'base64url').toString('utf8'); } catch { return null; }
  const [id, decision, email, ts] = body.split('|');
  if (!id || !decision) return null;
  const want = crypto.createHmac('sha256', SESSION_SECRET).update(body).digest('base64url').slice(0, 32);
  // Constant-time, so a wrong signature cannot be narrowed down a byte at a
  // time by timing the replies.
  const a = Buffer.from(sig), b = Buffer.from(want);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  // Tokens minted before this field existed have no `ts` — grandfathered in
  // with no expiry rather than instantly invalidating every already-mailed,
  // still-pending approval link the moment this deploys. Every token minted
  // from now on carries one and is checked.
  if (ts && Date.now() - Number(ts) > LEAVE_TOKEN_MAX_AGE_MS) return null;
  return { id, decision, email };
}

const leaveActionUrl = (id, decision, email) =>
  `${APP_ORIGIN}/leave-action?t=${encodeURIComponent(leaveTokenFor(id, decision, email))}`;

// Shared shell so the two mails below read as one family and neither has to
// carry its own table markup.
function _leaveMailHtml({ heading, colour, lead, rows, footer, actions }) {
  const cells = rows
    .filter(([, v]) => v !== undefined && v !== null && String(v) !== '')
    .map(([k, v]) => `<tr>
        <td style="padding:8px;background:#f8fafc;font-weight:600;color:#374151;width:150px">${k}</td>
        <td style="padding:8px;color:#374151">${v}</td>
      </tr>`).join('');
  return `
    <div style="font-family:Arial,sans-serif;max-width:520px;padding:24px;border:1px solid #e2e8f0;border-radius:8px">
      <h2 style="color:${colour};margin:0 0 16px">${heading}</h2>
      <p style="color:#374151">${lead}</p>
      <table style="width:100%;border-collapse:collapse;margin:16px 0">${cells}</table>
      ${actions || ''}
      ${footer ? `<p style="color:#374151">${footer}</p>` : ''}
      <p style="color:#94a3b8;font-size:12px;margin-top:24px">This is an automated notification from the Lallubhai Amichand ERP.</p>
    </div>`;
}

/* Bulletproof-ish buttons: a table with a background colour and a padded link,
   which is the one construction Outlook, Gmail and Apple Mail all render the
   same. No images, so nothing breaks when a client blocks them. */
function _decisionButtons(approveHref, rejectHref) {
  const btn = (label, colour, href) => `<td style="padding:0 6px 0 0">
      <table role="presentation" cellpadding="0" cellspacing="0" style="border-collapse:separate">
        <tr><td style="background:${colour};border-radius:6px">
          <a href="${href}" style="display:inline-block;padding:11px 26px;font-family:Arial,sans-serif;
             font-size:14px;font-weight:bold;color:#ffffff;text-decoration:none">${label}</a>
        </td></tr>
      </table>
    </td>`;
  return `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:20px 0 8px">
      <tr>
        ${btn('Approve', '#16a34a', approveHref)}
        ${btn('Reject', '#dc2626', rejectHref)}
      </tr>
    </table>`;
}
const _leaveMailButtons = (leaveId, email) =>
  _decisionButtons(leaveActionUrl(leaveId, 'Approved', email), leaveActionUrl(leaveId, 'Rejected', email));

/* PO approval links ride on the same signed-token scheme. The id inside the
   token is namespaced ("po:PO325") so a leave token can never be replayed
   against a PO or the other way round, even though both share one HMAC. */
const PO_TOKEN_NS = 'po:';
const poActionUrl = (poNo, decision, email) =>
  `${APP_ORIGIN}/po-action?t=${encodeURIComponent(leaveTokenFor(PO_TOKEN_NS + poNo, decision, email))}`;

// The office inbox is copied on every leave request, so HR has the whole
// year's requests in one place regardless of who approved what. Overridable
// per deployment, and skipped when it is already the approver's own address so
// nobody gets the same mail twice.
const LEAVE_REQUEST_CC = (process.env.LEAVE_REQUEST_CC || 'inquiry@laltd.in').trim();

// Sent to the approver the moment a request is raised.
/* What an approver needs beside the request itself (management, Oct 2026):
   what the applicant has left this year, per leave type, and the last leave
   they took. Read off the stored row, so the level-2 mail carries it too. */
async function leaveMailContext(leaveId) {
  if (!leaveId || !USE_DB) return {};
  try {
    const lv = (await q('SELECT id, employee_id, user_id, user_name, from_date FROM leaves WHERE id = $1', [leaveId]))[0];
    if (!lv) return {};
    const year = Number(toDateStr(lv.from_date).slice(0, 4)) || new Date().getFullYear();
    let balance = '';
    if (lv.employee_id) {
      const rows = await q('SELECT type_code, opening, accrued, used FROM hr_leave_balances WHERE employee_id = $1 AND year = $2 ORDER BY type_code', [lv.employee_id, year]);
      // Other requests still waiting are not booked against the balance yet,
      // so they are shown beside it rather than silently left out.
      const pend = new Map((await q(
        `SELECT leave_type, SUM(total_days) AS d FROM leaves
          WHERE employee_id = $1 AND id <> $2 AND LOWER(status) = 'pending' AND from_date >= $3 AND from_date <= $4
          GROUP BY leave_type`, [lv.employee_id, leaveId, `${year}-01-01`, `${year}-12-31`])).map((r) => [r.leave_type, Number(r.d || 0)]));
      const r2 = (n) => Math.round(n * 100) / 100;
      balance = rows
        .filter((r) => Number(r.opening || 0) + Number(r.accrued || 0) || Number(r.used || 0))
        .map((r) => `${r.type_code}: ${r2(Number(r.opening || 0) + Number(r.accrued || 0) - Number(r.used || 0))} left`
          + (pend.get(r.type_code) ? ` (${r2(pend.get(r.type_code))} more pending)` : ''))
        .join(' · ');
    }
    // The leave this one follows: the latest starting before it.
    const who = lv.employee_id
      ? ['employee_id = $3', [lv.employee_id]]
      : ['(user_id = $3 OR LOWER(user_name) = LOWER($4))', [lv.user_id || '', lv.user_name || '']];
    const last = (await q(
      `SELECT leave_type, from_date, to_date, total_days, status FROM leaves
        WHERE id <> $1 AND from_date < $2 AND ${who[0]} AND LOWER(COALESCE(status, '')) NOT IN ('rejected','cancelled','canceled','withdrawn')
        ORDER BY from_date DESC LIMIT 1`, [leaveId, toDateStr(lv.from_date), ...who[1]]))[0];
    let lastLeave = 'None on record';
    if (last) {
      const f = toDateStr(last.from_date), t = toDateStr(last.to_date);
      lastLeave = `${last.leave_type || 'Leave'} — ${f}${t && t !== f ? ' to ' + t : ''} (${Number(last.total_days || 0)} day(s), ${last.status})`;
    }
    return { balance: balance ? `${balance} — ${year}, before this request` : '', lastLeave };
  } catch (e) {
    console.error('[email] leave mail context failed:', e.message);
    return {};
  }
}

async function sendLeaveRequestEmail({ leaveId, toEmail, toName, applicantName, leaveType, fromDate, toDate, days, halfDay, reason, balanceNote, nextApproverName, firstApprovedBy }) {
  const mailer = getMailer();
  const cc = LEAVE_REQUEST_CC && LEAVE_REQUEST_CC.toLowerCase() !== String(toEmail || '').toLowerCase()
    ? LEAVE_REQUEST_CC : '';
  if (!mailer || (!toEmail && !cc)) {
    console.log('[email] leave request not sent — mailer:', !!mailer, '| to:', toEmail || '(none)');
    return;
  }
  const extra = await leaveMailContext(leaveId);
  const subject = `Leave Request from ${applicantName} — ${leaveType} ${fromDate}${toDate && toDate !== fromDate ? ' to ' + toDate : ''}`;
  const rows = [
    ['Employee', applicantName],
    ['Leave Type', leaveType],
    ['From', fromDate],
    ['To', toDate],
    ['Days', String(days) + (halfDay && halfDay !== 'full' ? ` (half day — ${halfDay} half)` : '')],
    ['Reason', reason],
    ['Balance', balanceNote],
    ['Leave Balance', extra.balance],
    ['Last Leave', extra.lastLeave],
    // Two-signature requests: the level-1 mail says who signs after
    // them, the level-2 mail says whose signature it already carries.
    ['Final Approval', nextApproverName ? `${nextApproverName} — after your approval` : ''],
    ['Already Approved By', firstApprovedBy || ''],
  ];
  try {
    // The approver's mail, buttons and all — to them alone. It used to CC the
    // office inbox on this very message, which put live Approve/Reject links
    // in a shared mailbox; one of those logins belongs to an applicant, so
    // people were receiving the buttons for their own requests.
    if (toEmail) {
      await mailer.sendMail({
        from: `"Lallubhai Amichand ERP" <${process.env.SMTP_USER}>`,
        to: toEmail,
        subject,
        html: _leaveMailHtml({
          heading: 'Leave Request Awaiting Your Approval',
          colour: '#0150AA',
          lead: `Hi <b>${toName || 'there'}</b>, <b>${applicantName}</b> has applied for leave and named you as the approver.`,
          rows,
          actions: leaveId ? _leaveMailButtons(leaveId, toEmail) : '',
          footer: leaveId
            ? 'Either button opens a page asking you to confirm — no login needed.'
            : 'Open <b>Leave Management</b> in the ERP to approve or reject it.',
        }),
      });
      console.log('[email] Leave request notification sent to:', toEmail);
    }
    // The office copy is the record, never the decision: a separate mail with
    // no buttons, so nobody outside the approver can act on the request.
    if (cc) {
      await mailer.sendMail({
        from: `"Lallubhai Amichand ERP" <${process.env.SMTP_USER}>`,
        to: cc,
        subject,
        html: _leaveMailHtml({
          heading: 'Leave Request — Office Copy',
          colour: '#64748b',
          lead: `<b>${applicantName}</b> has applied for leave. ${toName ? `The request is with <b>${toName}</b> for approval.` : 'Open <b>Leave Management</b> in the ERP to assign or decide it.'}`,
          rows,
          footer: 'This copy is for records — the Approve/Reject buttons were sent to the approver alone.',
        }),
      });
      console.log('[email] Leave request office copy sent to:', cc);
    }
  } catch (e) {
    console.error('[email] Failed to send leave request notification:', e.message);
  }
}

// Sent back to the applicant once somebody decides.
async function sendLeaveDecisionEmail({ toEmail, toName, status, decidedBy, leaveType, fromDate, toDate, days, comments, balanceAfter }) {
  const mailer = getMailer();
  if (!mailer || !toEmail) {
    console.log('[email] leave decision not sent — mailer:', !!mailer, '| to:', toEmail || '(none)');
    return;
  }
  const approved = /^approved$/i.test(String(status || ''));
  try {
    await mailer.sendMail({
      from: `"Lallubhai Amichand ERP" <${process.env.SMTP_USER}>`,
      to: toEmail,
      subject: `Leave ${status}: ${leaveType} ${fromDate}${toDate && toDate !== fromDate ? ' to ' + toDate : ''}`,
      html: _leaveMailHtml({
        heading: `Leave ${status}`,
        colour: approved ? '#15803d' : '#b91c1c',
        lead: `Hi <b>${toName || 'there'}</b>, your leave request has been <b>${String(status).toLowerCase()}</b>${decidedBy ? ` by <b>${decidedBy}</b>` : ''}.`,
        rows: [
          ['Leave Type', leaveType],
          ['From', fromDate],
          ['To', toDate],
          ['Days', days],
          ['Comments', comments],
          ['Balance Left', balanceAfter == null ? '' : String(balanceAfter)],
        ],
        footer: approved ? '' : 'Speak to your approver if you need this reconsidered.',
      }),
    });
    console.log('[email] Leave decision notification sent to:', toEmail);
  } catch (e) {
    console.error('[email] Failed to send leave decision notification:', e.message);
  }
}

/* Sent to whoever a help ticket is routed to — by its category when it is
   raised, or by hand when an admin transfers it. Borrows the leave mails' shell
   rather than growing a third set of table markup.

   `kind` is the difference that matters to the person reading it: 'approval'
   asks them to decide, 'inquiry' only tells them (an office repair under the
   threshold, which nobody has to approve). Saying so in the subject line stops
   an inquiry sitting in somebody's inbox waiting for a sign-off that was never
   being asked for. */
async function sendHelpTicketEmail({
  toEmail, toName, ticketId, subject, description, category, amount, priority,
  raisedBy, ticketFor, kind, threshold, transferredBy, ticketKind,
}) {
  const mailer = getMailer();
  if (!mailer || !toEmail) {
    console.log('[email] help ticket not sent — mailer:', !!mailer, '| to:', toEmail || '(none)');
    return;
  }
  /* Three different things to say, and saying the wrong one wastes the
     reader's time: an ordinary help ticket wants them to act, a payment
     request under the threshold is only telling them, and one at or above it
     is actually waiting on their yes. */
  const isPayment = ticketKind === 'payment';
  const inquiry = isPayment && kind === 'inquiry';
  const approval = isPayment && !inquiry;
  const rupees = (v) => {
    const n = toAmount(v);
    return n === null ? '' : '₹' + n.toLocaleString('en-IN', { maximumFractionDigits: 2 });
  };
  try {
    await mailer.sendMail({
      from: `"Lallubhai Amichand ERP" <${process.env.SMTP_USER}>`,
      to: toEmail,
      subject: `${approval ? 'Approval needed' : inquiry ? 'For your information' : 'Help ticket'} — ${category ? category + ': ' : ''}${String(subject).slice(0, 60)}`,
      html: _leaveMailHtml({
        heading: approval ? 'Payment Request Awaiting Your Approval'
          : inquiry ? 'Payment Request — For Your Information'
          : 'Help Ticket For You',
        colour: inquiry ? '#0f766e' : '#0150AA',
        lead: transferredBy
          ? `Hi <b>${toName || 'there'}</b>, <b>${transferredBy}</b> has transferred this ${isPayment ? 'payment request' : 'help ticket'} to you.`
          : `Hi <b>${toName || 'there'}</b>, a ${isPayment ? 'payment request' : 'help ticket'} has been raised under <b>${category || 'Help'}</b>, which you are the authority for.`,
        rows: [
          ['Ticket', ticketId],
          ['Issue', subject],
          ['Details', description],
          ['Category', category],
          ['Amount', rupees(amount)],
          ['Raised By', raisedBy],
          ['Ticket For', ticketFor && ticketFor !== raisedBy ? ticketFor : ''],
          ['Priority', priority],
        ],
        footer: inquiry
          ? `This is an inquiry only — no approval is needed from you${threshold ? ` for anything under ${rupees(threshold)}` : ''}. Please look into it.`
          : approval
            ? 'Open <b>Help Tickets → Payment Requests</b> in the ERP to approve or reject it.'
            : 'Open <b>Help Tickets</b> in the ERP to work it and mark it resolved.',
      }),
    });
    console.log('[email] Help ticket notification sent to:', toEmail, '| kind:', kind || 'approval');
  } catch (e) {
    console.error('[email] Failed to send help ticket notification:', e.message);
  }
}

/* Sent to the PO approver the moment a PO is created. The real PR→PO approval
   chain lives in the store team's "FMS (Stores)" sheet + Apps Script, outside
   this app — which is why a PO raised HERE never reached anyone for sign-off
   ("PO sir k pas approval k liye nahi gya"). Until that chain moves in-app,
   this mail is the bridge: the approver hears about every ERP-created PO
   immediately, with the Drive PDF a click away.

   Who approves is app_config key 'po_approver' (a plain name, resolved to a
   login via userByName) so management can change it without a deploy —
   default per the FMS's own "PO Approval" step owner. */
const DEFAULT_PO_APPROVER = 'Sajil Shah';
async function sendPoApprovalEmail({ poNumber, format, party, department, prNo, totalAmount, pdfLink, createdBy }) {
  const mailer = getMailer();
  if (!mailer) { console.log('[email] PO approval mail skipped — SMTP not configured'); return null; }
  const approverName = await _configuredApprover('po_approver');
  const who = await userByName(approverName);
  if (!who || !who.email) {
    console.log('[email] PO approval mail skipped — no login/email found for approver:', approverName);
    return null;
  }
  const rupees = (v) => {
    const n = Number(v);
    return Number.isFinite(n) && String(v).trim() !== '' ? '₹' + n.toLocaleString('en-IN', { maximumFractionDigits: 2 }) : '';
  };
  await mailer.sendMail({
    from: `"Lallubhai Amichand ERP" <${process.env.SMTP_USER}>`,
    to: who.email,
    subject: `Approval needed — ${poNumber}${party ? ' (' + party + ')' : ''}`,
    html: _leaveMailHtml({
      heading: 'Purchase Order Awaiting Your Approval',
      colour: '#0150AA',
      lead: `Hi <b>${who.name}</b>, <b>${createdBy || 'the store team'}</b> has created a Purchase Order in the ERP. Please review the PDF and approve or reject it below.`,
      rows: [
        ['PO No', poNumber],
        ['Format', format],
        ['Party', party],
        ['Department', department],
        ['Against PR', prNo],
        ['Total', rupees(totalAmount)],
        ['Created By', createdBy],
      ],
      actions: (pdfLink
        ? `<table cellpadding="0" cellspacing="0" style="margin:16px 0"><tr><td style="background:#0150AA;border-radius:8px"><a href="${pdfLink}" style="display:inline-block;padding:10px 22px;color:#ffffff;font-weight:700;text-decoration:none">Open PO PDF</a></td></tr></table>`
        : '')
        + _decisionButtons(poActionUrl(poNumber, 'Approved', who.email), poActionUrl(poNumber, 'Rejected', who.email)),
      footer: 'Each button opens a page that asks you to confirm — nothing is decided until you press the button there. Open <b>PO Creation → PO List</b> in the ERP to see every PO and its approval status.',
    }),
  });
  console.log('[email] PO approval mail sent to:', who.email, 'for', poNumber);
  return who.email;
}

/* Tells whoever raised the PO how the approver decided — the mirror of the
   mail above, so the store team is not left refreshing PO List. */
// Whose dashboard lists draft PIs as "Add price" tasks. Everyone with the
// set_price feature can still price from the Proforma Invoice page itself;
// this only decides whose Recent Activity carries the reminder rows.
const PI_DASHBOARD_PRICER_EMAILS = (process.env.PI_DASHBOARD_PRICER_EMAILS || 'shivalshah@laltd.in')
  .split(',').map(e => e.trim().toLowerCase()).filter(Boolean);
// Who is told, besides whoever raised it, when any PR or PO is approved — the
// store, the factory office, packing and Khurshid, who act on it (Khurshid,
// 2026-10-21: approved mails were reaching only the creator's own id).
// app_config 'po_approved_notify' adds names/addresses without a deploy; the
// four below always get it (Sajil sir, 2026-10-28: approved POs were not
// reaching them), whatever that key holds.
const PO_APPROVED_NOTIFY = ['store@laltd.in', 'factory.ahd@laltd.in', 'khurshidalam@laltd.in', 'packing@laltd.in'];
async function _approvedRecipients(creatorEmail) {
  const to = creatorEmail ? [String(creatorEmail).toLowerCase()] : [];
  const extra = await _notifyRecipients('po_approved_notify', PO_APPROVED_NOTIFY).catch(() => []);
  for (const a of [...PO_APPROVED_NOTIFY, ...extra]) if (!to.includes(a)) to.push(a);
  return to;
}

// The PO PDF itself, from its Drive link, to attach to the approved mail.
// Best effort: null if the link isn't a Drive file or can't be read.
async function _drivePdfBuffer(link) {
  const id = (/\/d\/([\w-]{20,})/.exec(String(link || '')) || /[?&]id=([\w-]{20,})/.exec(String(link || '')) || [])[1];
  if (!id) return null;
  const auth = getGoogleAuth();
  if (!auth) return null;
  const { google } = require('googleapis');
  const drive = google.drive({ version: 'v3', auth });
  const r = await drive.files.get({ fileId: id, alt: 'media', supportsAllDrives: true }, { responseType: 'arraybuffer' });
  return Buffer.from(r.data);
}

async function sendPoDecisionEmail({ poNumber, format, party, department, totalAmount, pdfLink, createdBy, status, decidedBy, orderNo }) {
  const mailer = getMailer();
  if (!mailer) return null;
  const approved = status === 'Approved';
  const who = await userByName(createdBy);
  const to = approved ? await _approvedRecipients(who?.email) : (who?.email ? [who.email] : []);
  if (!to.length) { console.log('[email] PO decision mail skipped — no login/email for creator:', createdBy); return null; }
  const n = Number(totalAmount);
  // An approved PO goes out with its (stamped) PDF attached, not only linked.
  let attachments;
  if (approved && pdfLink) {
    try {
      const buf = await _drivePdfBuffer(pdfLink);
      if (buf && buf.length) attachments = [{ filename: `${poNumber}${party ? ' - ' + String(party).replace(/[\\/:*?"<>|]+/g, ' ').trim() : ''}.pdf`, content: buf, contentType: 'application/pdf' }];
    } catch (e) { console.error('[email] PO PDF attach failed for', poNumber + ':', e.message); }
  }
  await mailer.sendMail({
    attachments,
    from: `"Lallubhai Amichand ERP" <${process.env.SMTP_USER}>`,
    to: to.join(', '),
    subject: `${poNumber} ${approved ? 'approved' : 'rejected'}${party ? ' — ' + party : ''}`,
    html: _leaveMailHtml({
      heading: `Purchase Order ${status}`,
      colour: approved ? '#15803d' : '#b91c1c',
      lead: `${who?.name ? 'Hi <b>' + who.name + '</b>, ' : ''}<b>${decidedBy || 'the approver'}</b> has <b>${status.toLowerCase()}</b> ${poNumber}${format ? ' (' + format + ')' : ''}.`,
      rows: [['PO No', poNumber], ['Format', format], ['Party', party], ['Department', department], ['Order No', orderNo || ''], ['Total', Number.isFinite(n) && String(totalAmount ?? '').trim() !== '' ? '₹' + n.toLocaleString('en-IN', { maximumFractionDigits: 2 }) : '']],
      actions: pdfLink ? `<table cellpadding="0" cellspacing="0" style="margin:16px 0"><tr><td style="background:#0150AA;border-radius:8px"><a href="${pdfLink}" style="display:inline-block;padding:10px 22px;color:#ffffff;font-weight:700;text-decoration:none">Open PO PDF</a></td></tr></table>` : '',
      footer: approved ? `The PDF${attachments ? ' (attached)' : ''} carries the approval stamp. You can send it to the vendor.` : 'Speak to the approver before raising it again.',
    }),
  });
  console.log('[email] PO decision mail sent to:', to.join(', '), 'for', poNumber, status, attachments ? '(PDF attached)' : '');
  return to;
}

/* ── PR approval — the same bridge as the PO one, for Purchase Requisitions.
   Sends the PR approver an "awaiting your approval" mail with Approve /
   Reject buttons that open /pr-action. Who approves is app_config
   'pr_approver', falling back to the PO approver.

   NOT CALLED from PR creation any more (dropped 2026-09-15): the approver
   (Sajil) is already notified straight off the Google Sheet the instant a
   PR row lands there, so this mail was a duplicate of that — see the PR
   creation route's step 7. Left defined, with prActionUrl/_decisionButtons,
   in case the ERP-side approve/reject flow is wanted back; nothing calls it
   right now. */
const PR_TOKEN_NS = 'pr:';
const prActionUrl = (prNo, decision, email) =>
  `${APP_ORIGIN}/pr-action?t=${encodeURIComponent(leaveTokenFor(PR_TOKEN_NS + prNo, decision, email))}`;

async function _configuredApprover(key) {
  let name = DEFAULT_PO_APPROVER;
  try {
    const rows = await q(`SELECT "value" FROM app_config WHERE "key" = $1`, [key]);
    const v = rows.length ? String(rows[0].value || '').trim().replace(/^"+|"+$/g, '') : '';
    if (v) name = v;
  } catch {}
  return name;
}

async function sendPrApprovalEmail({ prNumber, format, party, department, requestedBy, totalAmount, pdfLink, createdBy }) {
  const mailer = getMailer();
  if (!mailer) { console.log('[email] PR approval mail skipped — SMTP not configured'); return; }
  const approverName = await _configuredApprover('pr_approver');
  const who = await userByName(approverName);
  if (!who || !who.email) { console.log('[email] PR approval mail skipped — no login/email found for approver:', approverName); return; }
  const n = Number(totalAmount);
  await mailer.sendMail({
    from: `"Lallubhai Amichand ERP" <${process.env.SMTP_USER}>`,
    to: who.email,
    subject: `Approval needed — ${prNumber}${party ? ' (' + party + ')' : ''}`,
    html: _leaveMailHtml({
      heading: 'Purchase Requisition Awaiting Your Approval',
      colour: '#0150AA',
      lead: `Hi <b>${who.name}</b>, <b>${createdBy || requestedBy || 'the store team'}</b> has raised a Purchase Requisition in the ERP. Please review the PDF and approve or reject it below.`,
      rows: [
        ['PR No', prNumber], ['Format', format], ['Vendor / Party', party], ['Department', department],
        ['Requested By', requestedBy],
        ['Total', Number.isFinite(n) && String(totalAmount ?? '').trim() !== '' ? '₹' + n.toLocaleString('en-IN', { maximumFractionDigits: 2 }) : ''],
        ['Created By', createdBy],
      ],
      actions: (pdfLink
        ? `<table cellpadding="0" cellspacing="0" style="margin:16px 0"><tr><td style="background:#0150AA;border-radius:8px"><a href="${pdfLink}" style="display:inline-block;padding:10px 22px;color:#ffffff;font-weight:700;text-decoration:none">Open PR PDF</a></td></tr></table>`
        : '')
        + _decisionButtons(prActionUrl(prNumber, 'Approved', who.email), prActionUrl(prNumber, 'Rejected', who.email)),
      footer: 'Each button opens a page that asks you to confirm — nothing is decided until you press the button there. Open <b>PR → PR Summary</b> in the ERP to see every PR and its approval status.',
    }),
  });
  console.log('[email] PR approval mail sent to:', who.email, 'for', prNumber);
}

async function sendPrDecisionEmail({ prNumber, format, party, department, requestedBy, totalAmount, pdfLink, createdBy, status, decidedBy }) {
  const mailer = getMailer();
  if (!mailer) return;
  const who = (await userByName(createdBy)) || (await userByName(requestedBy));
  const approved = status === 'Approved';
  const to = approved ? await _approvedRecipients(who?.email) : (who?.email ? [who.email] : []);
  if (!to.length) { console.log('[email] PR decision mail skipped — no login/email for creator:', createdBy); return; }
  const n = Number(totalAmount);
  await mailer.sendMail({
    from: `"Lallubhai Amichand ERP" <${process.env.SMTP_USER}>`,
    to: to.join(', '),
    subject: `${prNumber} ${approved ? 'approved' : 'rejected'}${party ? ' — ' + party : ''}`,
    html: _leaveMailHtml({
      heading: `Purchase Requisition ${status}`,
      colour: approved ? '#15803d' : '#b91c1c',
      lead: `${who?.name ? 'Hi <b>' + who.name + '</b>, ' : ''}<b>${decidedBy || 'the approver'}</b> has <b>${status.toLowerCase()}</b> ${prNumber}.`,
      rows: [['PR No', prNumber], ['Format', format], ['Vendor / Party', party], ['Department', department], ['Total', Number.isFinite(n) && String(totalAmount ?? '').trim() !== '' ? '₹' + n.toLocaleString('en-IN', { maximumFractionDigits: 2 }) : '']],
      actions: pdfLink ? `<table cellpadding="0" cellspacing="0" style="margin:16px 0"><tr><td style="background:#0150AA;border-radius:8px"><a href="${pdfLink}" style="display:inline-block;padding:10px 22px;color:#ffffff;font-weight:700;text-decoration:none">Open PR PDF</a></td></tr></table>` : '',
      footer: approved ? 'You can raise the PO against it in PO Creation.' : 'Speak to the approver before raising it again.',
    }),
  });
}


/* ── Birthdays and work anniversaries ─────────────────────────────────────────
   The old HRMS spreadsheet mailed these from an Apps Script trigger; nothing
   replaced it when the module moved here, so the tab full of dates was being
   kept and never used. A sweep runs through the day and greets whoever it is
   for, copying the office group addresses on each one.

   Three things this has to get right.

   The date is India's, not the server's. Hostinger runs UTC, so "today" taken
   from the box would greet people at half past five in the morning and, for
   anything after 18:30 IST, on the wrong day entirely.

   It must not repeat. The day is claimed in app_config BEFORE any mail goes
   out, so a restart mid-sweep, a second tick, or two processes cannot send the
   same person two birthday emails. The cost of that ordering is that a crash
   between the claim and the send loses a day's greetings — the right way round,
   because nobody minds a missed greeting and everybody notices a duplicate.

   And it only greets the living roll: Active employees, and an anniversary only
   from the first year onward, so nobody is congratulated on joining today. */

// The office Google Groups the company-wide copy goes to — each group fans the
// mail out to its own members, so no individual mailbox has to be listed here.
// Override with GREETINGS_GROUPS (comma-separated) without a code change.
const GREETINGS_GROUPS = (process.env.GREETINGS_GROUPS || 'mumbai@laltd.in, ahd@laltd.in, management@laltd.in')
  .split(',').map((a) => a.trim()).filter(Boolean);

// Today in Asia/Kolkata as { iso, md } — md is the "MM-DD" the dates are matched on.
function istToday() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date()).reduce((a, p) => (a[p.type] = p.value, a), {});
  return {
    iso: `${parts.year}-${parts.month}-${parts.day}`,
    md: `${parts.month}-${parts.day}`,
    year: +parts.year,
    hour: +parts.hour,
  };
}

// The hour of the Indian day greetings go out at, 0–23. Ten in the morning:
// the first sweep after IST midnight would otherwise send them at around
// quarter past twelve at night, which is not when a company wishes anybody
// anything. Change it in app_config under 'greetings_hour'.
const GREETINGS_DEFAULT_HOUR = 10;

const { festivalMail } = require('./backend/lib/festival-mail.js');

async function sendGreetingEmail({ toEmail, toName, kind, years, occasion }) {
  const mailer = getMailer();
  // Every greeting is copied to the office groups; a group that IS the
  // recipient (an employee whose address is a shared group inbox) drops out.
  const cc = GREETINGS_GROUPS.filter((a) => a.toLowerCase() !== String(toEmail || '').toLowerCase()).join(', ');
  if (!mailer || (!toEmail && !cc)) return false;
  const birthday = kind === 'birthday';
  const festival = kind === 'occasion';
  const subject = festival
    ? `Happy ${occasion}!`
    : birthday
    ? `Happy Birthday, ${toName}!`
    : `Happy Work Anniversary, ${toName}! — ${years} year${years === 1 ? '' : 's'}`;
  const body = festival
    ? `Wishing you and your family a very happy <b>${occasion}</b>. May the day bring you joy and prosperity.`
    : birthday
    ? `Wishing you a very happy birthday and a wonderful year ahead.`
    : `Today marks <b>${years} year${years === 1 ? '' : 's'}</b> with Lallubhai Amichand Limited. `
      + `Thank you for everything you have brought to the team.`;
  const heading = festival ? `Happy ${occasion}` : birthday ? 'Happy Birthday' : 'Happy Work Anniversary';
  const colour = festival ? '#b45309' : birthday ? '#b45309' : '#0150AA';
  const emoji = festival ? '&#127882;' : birthday ? '&#127874;' : '&#127881;';
  // Festivals get the full banner layout; see backend/lib/festival-mail.js.
  const fest = festival ? festivalMail(occasion, istToday().iso) : null;
  try {
    await mailer.sendMail({
      from: `"Lallubhai Amichand" <${process.env.SMTP_USER}>`,
      to: toEmail || cc,
      ...(toEmail && cc ? { cc } : {}),
      subject: fest ? fest.subject : subject,
      html: fest ? fest.html : `
        <div style="font-family:Arial,sans-serif;max-width:520px;padding:28px;border:1px solid #e2e8f0;border-radius:10px;text-align:center">
          <div style="font-size:40px;line-height:1">${emoji}</div>
          <h2 style="color:${colour};margin:12px 0 14px">${heading}</h2>
          ${festival
            ? `<p style="color:#374151;font-size:14px;line-height:1.6;margin:0">${body}</p>`
            : `<p style="color:#374151;font-size:15px;margin:0 0 8px">Dear <b>${toName}</b>,</p>
          <p style="color:#374151;font-size:14px;line-height:1.6;margin:0">${body}</p>`}
          <p style="color:#94a3b8;font-size:12px;margin-top:26px">From everyone at Lallubhai Amichand Limited</p>
        </div>`,
    });
    return true;
  } catch (e) {
    console.error('[greetings] send failed for', toEmail || cc, '—', e.message);
    return false;
  }
}

async function sendDailyGreetings() {
  if (!USE_DB) return;
  // Off by setting greetings_enabled to 'false'; absent means on, because this
  // replaces something the company already had running.
  try {
    const cfg = await q(`SELECT "value" FROM app_config WHERE "key" = 'greetings_enabled'`);
    if (cfg[0] && cfg[0].value === 'false') return;
  } catch { /* table not ready yet — try again on the next tick */ return; }

  const { iso, md, year, hour } = istToday();

  /* Wait for the hour. Deliberately checked before the day is claimed, so an
     early tick leaves the day unclaimed and the next one still sends. If the
     server was down all morning and comes up in the afternoon, hour is already
     past and the greeting goes out late rather than not at all. */
  let sendHour = GREETINGS_DEFAULT_HOUR;
  try {
    const h = await q(`SELECT "value" FROM app_config WHERE "key" = 'greetings_hour'`);
    if (h[0] && Number.isFinite(+h[0].value)) sendHour = Math.min(23, Math.max(0, +h[0].value));
  } catch { /* keep the default */ }
  if (hour < sendHour) return;

  // Claim the day first. ON CONFLICT ... WHERE would be neater but the MySQL
  // translation does not carry a WHERE, so the guard is a read followed by a
  // write of a value that already encodes the day.
  try {
    const last = await q(`SELECT "value" FROM app_config WHERE "key" = 'greetings_last_sent'`);
    if (last[0] && last[0].value === iso) return;
    await pool.query(
      `INSERT INTO app_config ("key","value") VALUES ('greetings_last_sent',$1) ON CONFLICT ("key") DO UPDATE SET "value"=$2`,
      [iso, iso],
    );
  } catch (e) {
    console.error('[greetings] could not claim the day:', e.message);
    return;
  }

  if (!getMailer()) {
    console.log('[greetings] skipped for', iso, '— SMTP is not configured');
    return;
  }

  let rows = [];
  try {
    // Matched in JS rather than in SQL: DATE_FORMAT is MySQL's and this app
    // also runs on Postgres. Active staff number in the dozens, so reading
    // them and comparing two strings costs nothing and keeps the query plain.
    rows = await q(
      `SELECT e.id, e.name, e.email, e.dob, e.doj, e.user_id, u.email AS login_email, p.notification_email
         FROM hr_employees e
         LEFT JOIN users u ON u.id = e.user_id
         LEFT JOIN profile p ON p.user_id = e.user_id
        WHERE e.status = 'Active' AND (e.dob IS NOT NULL OR e.doj IS NOT NULL)`);
  } catch (e) {
    console.error('[greetings] lookup failed:', e.message);
    return;
  }

  let sent = 0;
  for (const r of rows) {
    // Only whoever the day actually belongs to. `md` is today's MM-DD in IST;
    // everybody else falls straight through, which is why the sweep can run
    // every day without anybody hearing from it every day.
    const dobMatch = !!r.dob && toDateStr(r.dob).slice(5) === md;
    const dojMatch = !!r.doj && toDateStr(r.doj).slice(5) === md;
    if (!dobMatch && !dojMatch) continue;

    // Profile's real address first, exactly as the leave mail resolves it —
    // several logins are shared department inboxes.
    const to = String(r.notification_email || '').trim()
      || String(r.login_email || '').trim()
      || String(r.email || '').trim();

    if (dobMatch && await sendGreetingEmail({ toEmail: to, toName: r.name, kind: 'birthday' })) sent++;
    if (dojMatch) {
      const years = year - Number(toDateStr(r.doj).slice(0, 4));
      // Five years and above only — management's call: the early anniversaries
      // pass quietly, the milestones are marked in front of the whole company.
      if (years >= 5 && await sendGreetingEmail({ toEmail: to, toName: r.name, kind: 'anniversary', years })) sent++;
    }
  }

  /* Festivals, off the same holiday calendar the dashboard shows. One mail per
     occasion to the whole company; two branches sharing a date under the same
     name still mean one greeting. */
  try {
    const hols = await q(`SELECT DISTINCT name FROM holidays WHERE date = $1`, [iso]);
    for (const h of hols) {
      const name = String(h.name || '').trim();
      if (!name) continue;
      // No toEmail — the festival mail is addressed to the office groups themselves.
      if (await sendGreetingEmail({ kind: 'occasion', occasion: name })) sent++;
    }
  } catch (e) { console.error('[greetings] occasion lookup failed:', e.message); }

  if (sent) console.log('[greetings]', sent, 'greeting(s) sent for', iso);
}

/* Checked every half hour rather than scheduled for a wall-clock time: this
   process restarts on every deploy, so a one-shot timer aimed at 9am would
   simply be lost. The claim above is what makes running it repeatedly safe. */
setInterval(() => { sendDailyGreetings().catch((e) => console.error('[greetings]', e.message)); }, 30 * 60 * 1000);
setTimeout(() => { sendDailyGreetings().catch((e) => console.error('[greetings]', e.message)); }, 60 * 1000);

/* ── Brute-force throttle ─────────────────────────────────────────────────────
   Neither the login form nor the developer password had any attempt limit, so
   both were open to being guessed at machine speed — the developer secret in
   particular is a human-typed password guarding "delete every task/user".
   In-memory on purpose: one process, and a counter that resets on restart is
   still worth far more than no counter at all. */
const _rateBuckets = new Map();
function rateAllow(key, max, windowMs) {
  const now = Date.now();
  const b = _rateBuckets.get(key);
  if (!b || now > b.reset) { _rateBuckets.set(key, { n: 1, reset: now + windowMs }); return true; }
  if (b.n >= max) return false;
  b.n++;
  return true;
}
function rateClear(key) { _rateBuckets.delete(key); }
// Buckets are tiny but must not accumulate forever on a long-lived process.
setInterval(() => {
  const now = Date.now();
  for (const [k, b] of _rateBuckets) if (now > b.reset) _rateBuckets.delete(k);
}, 10 * 60 * 1000).unref?.();

// ── Middleware ────────────────────────────────────────────────────────────────
function requireAuth(req, res, next) {
  if (!req.session?.user) return res.status(401).json({ error: 'Not authenticated' });
  next();
}

function requireAdmin(req, res, next) {
  if (!isAdminUser(req.session?.user)) return res.status(403).json({ error: 'Forbidden' });
  next();
}

// Admin or HOD by role — plus the owner, always. The owner account is the most
// privileged one in the app: it alone deletes records, reopens a finalised
// payroll and imports the HRMS sheet. Whether it also carries the "Admin" role
// is a data question, and it used to be the only thing standing between the
// owner and a 403 on every admin route — or, worse, being quietly scoped down
// to their own leave and payslips by the HR module, which reads company-wide
// access from this same function. The owner outranks Admin, so it can never
// see less than one.
// A user's roles as an array, whether the row/session holds them as an array or
// as the comma-separated string the users table stores.
function rolesOf(user) {
  const roles = user?.roles || [];
  return Array.isArray(roles) ? roles : String(roles).split(',').map(r=>r.trim());
}

function isAdminUser(user) {
  if (isSuperAdmin(user)) return true;
  const rolesArr = rolesOf(user);
  return rolesArr.includes('Admin') || rolesArr.includes('HOD');
}

// ── Owner-only delete ────────────────────────────────────────────────────────
// One person can delete records outright from every module's list. This is NOT
// a role and NOT a permission: Admin and HOD do not get it, and it cannot be
// granted from Users → Access. Every other destructive action in this app is a
// Cancel that keeps the row and its paper trail; this one removes the record,
// so it is deliberately hard-coded where no screen can hand it out by mistake.
//
// The owner's ERP LOGIN email. Blank it and the delete goes dead everywhere:
// no button renders and every delete route answers 403. Matched
// case-insensitively, so the login's own capitalisation does not matter.
const SUPER_ADMIN_EMAIL = 'Admin@lal.com';

function isSuperAdmin(user) {
  const want = String(SUPER_ADMIN_EMAIL || '').trim().toLowerCase();
  if (!want) return false;
  return String(user?.email || '').trim().toLowerCase() === want;
}

/* Because the owner is identified by an email address rather than a user id,
   that address is a privilege in itself and has to be treated as reserved:
   whoever can write it into a users row can promote themselves to owner. These
   two are what the Users and Profile routes check before letting an email
   through. */
const RESERVED_EMAIL_MSG = 'That email address is reserved and cannot be assigned from here.';

function isSuperAdminEmail(email) {
  const want = String(SUPER_ADMIN_EMAIL || '').trim().toLowerCase();
  if (!want || email === undefined || email === null) return false;
  return String(email).trim().toLowerCase() === want;
}

// True only for the row that already holds the owner's address, so editing the
// real owner (renaming them, fixing a phone number) keeps working.
async function isSuperAdminUserId(id) {
  if (!id) return false;
  try {
    if (USE_DB) {
      const rows = await q('SELECT email FROM users WHERE id = $1', [id]);
      return isSuperAdminEmail(rows[0]?.email);
    }
    const store = await readStoreJson();
    return isSuperAdminEmail((store.users || []).find(u => u.id === id)?.email);
  } catch { return false; }
}

// The real gate. Hiding the button in the UI is cosmetic — without this guard
// anyone could still call the route by hand.
function requireSuperAdmin(req, res, next) {
  if (!isSuperAdmin(req.session?.user)) return res.status(403).json({ error: 'Not allowed' });
  next();
}

/* The signed-in user as the browser should see them.
   ---------------------------------------------------------------------
   Server-side, the owner already counts as an Admin (see isAdminUser). The
   frontend has to reach the same conclusion or it hides screens the API
   would happily serve — and roughly twenty places across the older pages
   (Approvals, All Tasks, FMS, PI, the masters) each read
   `currentUser.roles` and test for 'Admin'/'HOD' themselves.

   Rather than edit every one of those, the owner is handed 'Admin' among
   its roles on the way out. One place, so the two sides cannot drift, and
   no page needs to know the owner exists.

   This is a view of the user, not the user: the roles column in the
   database is untouched, nothing writes this back, and `isSuperAdmin` on
   the same object stays the real answer to "is this the owner". */
function clientUser(user, extra = {}) {
  const roles = Array.isArray(user?.roles)
    ? user.roles.slice()
    : String(user?.roles || '').split(',').map(r => r.trim()).filter(Boolean);
  if (isSuperAdmin(user) && !roles.includes('Admin')) roles.push('Admin');
  return { ...user, roles, featureFlags: { fms: FMS_ENABLED }, isSuperAdmin: isSuperAdmin(user), ...extra };
}

// Distinguishes "sees the whole company" (Admin) from "sees their own department's
// team" (HOD) — isAdminUser() above intentionally treats them the same for feature
// gating (edit/delete/etc.), but task VISIBILITY must not: only true Admin sees
// everyone, HOD is scoped to their own department, plain User to just themselves.
function isTrueAdminUser(user) {
  return rolesOf(user).includes('Admin');
}
function isHODUser(user) {
  return rolesOf(user).includes('HOD') && !isTrueAdminUser(user);
}

// `department` is free text (Users admin has "+ Add new department" alongside a
// dropdown of existing values), so two team members can end up with the "same"
// department that differs only in case or stray whitespace (e.g. a CSV import).
// Every HOD team-scoping comparison MUST go through this — a raw `===` silently
// drops teammates whose department string doesn't byte-for-byte match the HOD's,
// which looks exactly like "HOD only sees their own tasks, never the team's".
function normDept(d) {
  return (d || '').trim().toLowerCase();
}

// Whether `user` may cancel/resend-approval on a procurement/IMS row they
// did not necessarily create. Admin/HOD always can; otherwise only the row's
// own department (when the row tracks one) or its own creator. These routes
// used to check nothing beyond requireAuth — any signed-in user could cancel
// any other department's PO/PR/GRN/IMS entry via its guessable sequential
// number.
function canManageDeptRow(user, department, createdBy) {
  if (isAdminUser(user)) return true;
  const uname = (user?.name || '').trim().toLowerCase();
  if (createdBy && uname && String(createdBy).trim().toLowerCase() === uname) return true;
  if (department && normDept(department) === normDept(user?.department)) return true;
  return false;
}

/* ── Write-side scoping ───────────────────────────────────────────────────────
   GET /api/delegations and GET /api/masters carefully scope what each role can
   SEE — Admin everything, HOD their department, everyone else their own. The
   matching writes had no scope at all: PATCH and DELETE took an id and trusted
   it, so any signed-in user could mark somebody else's task done, approve their
   own, retarget a whole task list or delete any row in the table. These two are
   the write-side mirror of that read scoping. Keep them in step with it. */

// Names on the HOD's own team, resolved from the database by user id — never
// from the session's (up to 30-day-old) department string. Empty set for anyone
// who isn't an HOD.
async function hodTeamNames(userId) {
  if (!userId) return new Set();
  try {
    if (USE_DB) {
      const rows = await q(
        `SELECT LOWER(TRIM(name)) AS n FROM users
           WHERE LOWER(TRIM(department)) = (SELECT LOWER(TRIM(department)) FROM users WHERE id = $1)`,
        [userId]);
      return new Set(rows.map(r => r.n));
    }
    const store = await readStoreJson();
    const me = (store.users || []).find(u => u.id === userId);
    return new Set((store.users || [])
      .filter(u => normDept(u.department) === normDept(me?.department))
      .map(u => (u.name || '').trim().toLowerCase()));
  } catch { return new Set(); }
}

// May this user write to this delegation row at all? Accepts either the DB
// shape (doer_id/delegated_by) or the store shape (doerId/delegatedBy).
function canWriteDelegation(user, row) {
  if (!row) return false;
  if (isAdminUser(user)) return true;
  const uid   = user?.id;
  const uname = (user?.name || '').trim().toLowerCase();
  const doer  = String(row.doer || '').trim().toLowerCase();
  if ((row.doer_id ?? row.doerId) === uid) return true;
  if (doer && doer === uname) return true;
  if ((row.delegated_by ?? row.delegatedBy) === uid) return true;
  return false;
}

// Same question for a checklist master, which is owned by whoever it is
// assigned to.
function canWriteMaster(user, row) {
  if (!row) return false;
  if (isAdminUser(user)) return true;
  const assigned = String(row.assigned_to ?? row.assignedTo ?? '').trim().toLowerCase();
  return !!assigned && assigned === (user?.name || '').trim().toLowerCase();
}

/* Bulk transfer hands one person's work to another, so the caller has to be
   entitled to every row it touches. This is checked SEPARATELY from the
   "Transfer Task" feature flag on purpose: userCanUseFeature() fails open for
   an account with no permissions object stored (the frontend's hasFeature()
   does the same), and most existing accounts are exactly that — so the flag
   alone would not have stopped an ordinary user from emptying somebody else's
   task list onto their own. */
function transferAllowed(user, rows) {
  if (isAdminUser(user)) return true;
  return Array.isArray(rows) && rows.length > 0 && rows.every((r) => canWriteDelegation(user, r));
}

const FORBIDDEN = { error: 'You do not have permission to do this' };

// req.session.user never carries `permissions` itself (only /api/auth/session
// fetches it fresh, see below) — so any route-level feature gate needs its
// own fresh lookup, scoped to just the one column rather than pulling in
// readStore()'s full app-state read.
async function getUserPermissions(userId) {
  if (!userId) return null;
  try {
    if (USE_DB) {
      const rows = await q('SELECT permissions FROM users WHERE id = $1', [userId]);
      const raw = rows[0]?.permissions;
      return raw ? (typeof raw === 'string' ? JSON.parse(raw) : raw) : null;
    }
    const store = await readStoreJson();
    const su = (store.users || []).find(u => u.id === userId);
    return su?.permissions || null;
  } catch { return null; }
}

// Server-side mirror of the frontend's hasFeature()/_hasFeature() pattern
// (e.g. all-tasks.js, client-master.js) — a page-level feature is blocked by
// default the moment a user has ANY saved `permissions.features` object
// (defaultPermissionsFor() gives every new non-admin user `features: {}`)
// unless that specific page+feature was explicitly checked from the Users →
// Access tab. Admin/HOD always pass. Must be kept in sync with the frontend
// version — this is the one place a feature gate is actually enforced
// server-side rather than just hidden in the UI (PO/PR/GRN never needed
// this: every action there is open to any authenticated user).
async function userCanUseFeature(user, page, feat) {
  if (isAdminUser(user)) return true;
  const perms = await getUserPermissions(user?.id);
  if (!perms || !perms.features) return true;
  const pageFeats = perms.features[page];
  if (!pageFeats) return false;
  return pageFeats.includes(feat);
}

/* Route-level mirror of the sidebar's "an explicit page grant outranks
   adminOnly" rule. Admin/HOD pass as always; anyone else passes only when
   Users → Access has granted them that page. Used where a whole page's API
   surface (Employee Master) can be handed to a non-admin. */
// Route-level mirror of userCanUseFeature, for an API surface that stays
// Admin/HOD-only by default but can be handed to a specific User via a
// page+feature checkbox in Users → Access (e.g. client-master's Payment
// Management/History tabs) — unlike requireAdminOrPage, which only gates on
// whole-page access, this needs the finer per-feature grant.
function requireFeature(page, feat) {
  return async (req, res, next) => {
    if (await userCanUseFeature(req.session?.user, page, feat)) return next();
    res.status(403).json({ error: 'Forbidden' });
  };
}

function requireAdminOrPage(page) {
  // One page key, or several (any of them opens it).
  const pages = [].concat(page);
  const has = (list) => pages.some((p) => list.includes(p));
  return async (req, res, next) => {
    const user = req.session?.user;
    // The owner is never restricted by anything saved here — same exception
    // as the sidebar's own canAccess, and for the same reason: it must be
    // able to fix a permissions mistake, including its own.
    if (isSuperAdmin(user)) return next();
    const perms = await getUserPermissions(user?.id);
    if (isAdminUser(user)) {
      // Admin/HOD used to bypass this middleware outright regardless of
      // what Users → Access had saved for them — the sidebar's own menu
      // already honoured a saved record (see canAccess's own comment),
      // this route just never agreed with it, so a page hidden from an
      // HOD in the menu was still reachable by calling its API directly.
      // No saved pages list at all still means unrestricted, same as
      // before; this only takes effect once Access has actually been
      // opened for that account ("HOD ka bhi access access page se hi
      // maintain hoga").
      if (!perms || !perms.pages) return next();
      if (has(perms.pages)) return next();
      return res.status(403).json({ error: 'Forbidden' });
    }
    if (perms && perms.pages && has(perms.pages)) return next();
    res.status(403).json({ error: 'Forbidden' });
  };
}

/* The Users page is managed from Users → Access ("iska access mai user page se
   manage krunga"): the Admin role and the owner always have it; anyone else —
   HOD included — only with an explicit 'users' tick. No saved record does NOT
   count as a grant here, unlike other pages: this page hands out every other
   page, so it is never on by default. Mirrors `grantedOnly` in sidebar.js. */
async function canManageUsers(user) {
  if (isSuperAdmin(user) || rolesOf(user).includes('Admin')) return true;
  const perms = await getUserPermissions(user?.id);
  return !!(perms && Array.isArray(perms.pages) && perms.pages.includes('users'));
}
async function requireUsersPage(req, res, next) {
  if (await canManageUsers(req.session?.user)) return next();
  res.status(403).json({ error: 'Forbidden' });
}
/* A non-Admin holding the Users grant must not be able to promote anyone
   (themselves included) to Admin, or edit / delete / reset an Admin's account —
   otherwise the grant is a back door to the Admin role. */
async function usersAdminGuard(caller, targetId, newRoles) {
  if (isSuperAdmin(caller) || rolesOf(caller).includes('Admin')) return null;
  const want = Array.isArray(newRoles) ? newRoles : String(newRoles || '').split(',').map(r => r.trim());
  if (want.includes('Admin')) return 'Only an Admin can give the Admin role';
  if (targetId) {
    let target = null;
    if (USE_DB) target = (await q('SELECT email, roles FROM users WHERE id = $1', [targetId]))[0];
    else target = ((await readStoreJson()).users || []).find(u => u.id === targetId);
    if (target && (isSuperAdmin(target) || rolesOf(target).includes('Admin'))) return 'Only an Admin can change an Admin account';
  }
  return null;
}

/* The developer secret used to be read from ?secret=... — which put it in the
   hosting layer's access logs, the browser's history and every proxy in between,
   in plain text, on every developer-panel call. It travels in a header now (see
   public/js/pages/developer.js). Compared in constant time, and fail-closed when
   DEVELOPER_SECRET is unset so an unconfigured deployment has no developer panel
   rather than an open one. */
function timingSafeEq(a, b) {
  const ab = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

function checkSecret(req) {
  const want = process.env.DEVELOPER_SECRET || '';
  if (!want) return false;
  // Throttled here, once, so every route that calls checkSecret() is covered —
  // previously only GET /api/developer/access called rateAllow() itself, so an
  // attacker who simply never hit that one route (going straight at reset/
  // restore/export/reset-users instead) faced no throttling on guessing this
  // secret at all.
  if (!rateAllow('dev-secret:' + (req.ip || ''), 10, 15 * 60 * 1000)) return false;
  return timingSafeEq(req.get('x-developer-secret') || '', want);
}

// ── Auth routes ───────────────────────────────────────────────────────────────
app.post('/api/auth/login', async (req, res) => {
  try {
    let { email, password, name } = req.body;
    if (!email || !password || typeof email !== 'string' || typeof password !== 'string') {
      return res.status(400).json({ error: 'email and password required' });
    }
    email = email.trim();
    name = (name || '').trim();

    // Three buckets, not one: the old single (IP,email) bucket was defeated
    // either way — rotate the IP to keep hammering one account, or rotate the
    // email from one IP to spray many accounts. Per-IP and per-email buckets
    // (both wider) close each of those. All three clear together on success,
    // so a person typing their own password wrong twice never notices this.
    const rlKeyPair = 'login:' + (req.ip || '') + ':' + email.toLowerCase();
    const rlKeyIp = 'login-ip:' + (req.ip || '');
    const rlKeyEmail = 'login-email:' + email.toLowerCase();
    const pairOk = rateAllow(rlKeyPair, 10, 15 * 60 * 1000);
    const ipOk = rateAllow(rlKeyIp, 40, 15 * 60 * 1000);
    const emailOk = rateAllow(rlKeyEmail, 20, 15 * 60 * 1000);
    if (!pairOk || !ipOk || !emailOk) {
      return res.status(429).json({ error: 'Too many failed sign-in attempts. Please try again in 15 minutes.' });
    }

    // Check app_active
    let appActive = true;
    if (USE_DB) {
      try {
        const { rows } = await pool.query(`SELECT "value" FROM app_config WHERE "key" = 'app_active'`);
        if (rows.length > 0) appActive = rows[0].value !== 'false';
      } catch { appActive = true; }
    }
    if (!appActive) return res.status(403).json({ error: 'App is currently disabled' });

    // Multiple accounts can share the same email (e.g. a shared department inbox) —
    // name only needs to be collected when the email alone doesn't resolve to one user.
    let matches = [];
    if (USE_DB) {
      try {
        await ensureSchema();
        const { rows } = await pool.query('SELECT * FROM users WHERE LOWER(email) = LOWER($1) AND active = 1', [email]);
        matches = rows;
      } catch (err) {
        console.error('[auth] Postgres error:', err.message);
      }
    }
    // The JSON store is only a fallback for running WITHOUT a database. With a DB
    // configured, "no match" means the credentials are wrong — consulting the
    // store from here cost a full readStore() (every table) on every mistyped
    // email, for an answer that could only ever be the same "no".
    if (!matches.length && !USE_DB) {
      try {
        // Auto-seed admin on first login attempt if store is empty
        await seedJsonFallback();
        const store = await readStore();
        matches = (store.users || []).filter(u => (u.email||'').toLowerCase() === email.toLowerCase() && u.active !== false);
      } catch (err) {
        console.error('[auth] store error:', err.message);
      }
    }
    if (!matches.length) return res.status(401).json({ error: 'Invalid credentials' });

    // Check the password against every candidate BEFORE revealing that the
    // email is shared — the old order returned 409 "multiple accounts" for
    // ANY password (even wrong) submitted against a shared email, which is a
    // free enumeration oracle. Now the 409 only fires once the caller has
    // already proven they hold a valid password for one of the accounts.
    const passwordOk = async (u) => u.password_hash
      ? await bcrypt.compare(password, u.password_hash)
      : timingSafeEq(password, DEFAULT_PASSWORD);
    const viable = [];
    for (const u of matches) { if (await passwordOk(u)) viable.push(u); }
    if (!viable.length) return res.status(401).json({ error: 'Invalid credentials' });

    let user = null;
    if (viable.length === 1) {
      user = viable[0];
    } else if (!name) {
      return res.status(409).json({ error: 'Multiple accounts use this email. Please also enter your name.', needsName: true });
    } else {
      const named = viable.filter(u => (u.name||'').trim().toLowerCase() === name.toLowerCase());
      if (named.length !== 1) return res.status(401).json({ error: 'Invalid credentials' });
      user = named[0];
    }

    const roles = Array.isArray(user.roles)
      ? user.roles
      : typeof user.roles === 'string'
      ? user.roles.split(',').map(r => r.trim()).filter(Boolean)
      : ['User'];

    rateClear(rlKeyPair); rateClear(rlKeyIp); rateClear(rlKeyEmail);

    const finish = () => {
      req.session.user = {
        id: user.id,
        name: user.name,
        email: user.email,
        phone: user.phone || '',
        department: user.department || '',
        roles,
        // Nudges the frontend to send them to Profile → Change Password
        // instead of the dashboard. DEFAULT_PASSWORD is a single fixed
        // string in source, shared by every account that has never set its
        // own password — this at least surfaces the account should move off
        // it, rather than letting it sit on the default indefinitely.
        mustChangePassword: !user.password_hash,
      };
      // Include permissions here too, not just in /api/auth/session: login.js sets
      // window.currentUser straight from this response and renders the sidebar off
      // it, so without permissions a restricted user sees the FULL menu until a
      // hard reload (which re-bootstraps via /api/auth/session). parsePermissions
      // handles the raw JSON-string (DB) / object (store) / null cases alike.
      return res.json({ user: clientUser(req.session.user, { picture: user.picture || null, permissions: parsePermissions(user.permissions) }) });
    };
    // Regenerate the session id on login rather than reusing whatever session
    // (if any) the browser already had — otherwise a pre-authentication
    // session id an attacker got onto the victim's browser (session fixation)
    // simply gains `user` on it and stays valid post-login.
    return req.session.regenerate((err) => {
      if (err) { console.error('[auth/login] session regenerate failed:', err.message); return finish(); }
      return finish();
    });
  } catch (err) {
    console.error('[auth/login]', err.message);
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/auth/logout', (req, res) => {
  req.session.destroy(() => res.json({ ok: true }));
});

app.get('/api/auth/session', async (req, res) => {
  const u = req.session?.user || null;
  if (!u) return res.json({ user: null });
  try {
    let picture = null, permissions = null;
    if (USE_DB) {
      const rows = await q('SELECT picture, permissions FROM users WHERE id = $1', [u.id]);
      picture = rows[0]?.picture || null;
      try { if (rows[0]?.permissions) permissions = JSON.parse(rows[0].permissions); } catch {}
    } else {
      const store = await readStoreJson();
      const su = (store.users || []).find(x => x.id === u.id);
      picture = su?.picture || null;
      permissions = su?.permissions || null;
    }
    return res.json({ user: clientUser(u, { picture, permissions }) });
  } catch {
    return res.json({ user: clientUser(u) });
  }
});

// ── Dashboard ─────────────────────────────────────────────────────────────────
app.get('/api/dashboard', requireAuth, async (req, res) => {
  const store = await readStore();
  const user = req.session.user;
  const trueAdmin = isTrueAdminUser(user);
  const hod = isHODUser(user);

  // Who computeDashboard()/FMS should scope to:
  // - True Admin: no ?doer (or ?doer=All) → everyone company-wide; ?doer=<name> → just that person.
  // - HOD: no ?doer → just themselves (personal default, like a plain user);
  //   ?doer=All → their whole department team; ?doer=<name> → one teammate.
  //   Never the whole company.
  // - Everyone else: always just themselves, regardless of any ?doer passed in.
  let doerFilter = user.name || '';
  let fmsUserId = user.id, fmsUserName = user.name, fmsIsAdmin = false, fmsTeamSet = null;

  if (trueAdmin) {
    const doer = req.query.doer || '';
    if (doer && doer !== 'All') {
      doerFilter = doer;
      const target = (store.users || []).find(u => (u.name || '').trim().toLowerCase() === doer.trim().toLowerCase());
      fmsUserId = target ? target.id : null;
      fmsUserName = doer;
    } else {
      doerFilter = '';
      fmsIsAdmin = true;
    }
  } else if (hod) {
    const doer = req.query.doer || '';
    // Look up the HOD's OWN department fresh off store.users (keyed by the stable
    // id) rather than trusting req.session.user.department — the session is a
    // snapshot from login time (sessions live up to 30 days), so if a department
    // was assigned/renamed after that login, the cached string silently no
    // longer matches anyone, including the HOD's own department, and "All (My
    // Team)" resolves to an empty team instead of erroring.
    const myFreshDept = (store.users || []).find(u => u.id === user.id)?.department ?? user.department;
    if (doer === 'All') {
      fmsTeamSet = new Set((store.users || []).filter(u => normDept(u.department) === normDept(myFreshDept)).map(u => (u.name || '').trim().toLowerCase()));
      doerFilter = fmsTeamSet;
    } else if (doer) {
      // A single named teammate must actually BE a teammate — "Never the
      // whole company" (see above) was only enforced for the 'All' branch;
      // this one accepted any name in the users table, letting an HOD pull
      // another department's tasks/FMS items by asking for them by name.
      const target = (store.users || []).find(u => (u.name || '').trim().toLowerCase() === doer.trim().toLowerCase());
      const targetInDept = target && normDept(target.department) === normDept(myFreshDept);
      if (targetInDept) {
        doerFilter = doer;
        fmsUserId = target.id;
        fmsUserName = doer;
      }
      // else: not a teammate — silently falls through to the personal default
      // set above, same as an HOD who passed no ?doer at all.
    }
    // else: falls through to the personal default set above.
  }

  const result = computeDashboard(store, 'all', doerFilter);

  if (FMS_ENABLED) {
    try {
      let fmsTasks;
      if (fmsTeamSet) {
        // getMyFmsPendingRows() has no notion of "team" — pull everything and
        // post-filter to the HOD's department, mirroring the Set-scoping above.
        const all = await fmsSheet.getMyFmsPendingRows({ userId: null, userName: null, isAdmin: true });
        fmsTasks = all.filter(t => fmsTeamSet.has((t.doer || '').trim().toLowerCase()));
      } else {
        fmsTasks = (fmsIsAdmin || fmsUserId) ? await fmsSheet.getMyFmsPendingRows({ userId: fmsUserId, userName: fmsUserName, isAdmin: fmsIsAdmin }) : [];
      }
      result.total += fmsTasks.length;
      result.pending += fmsTasks.length;
      result.pendingTasks = result.pendingTasks.concat(fmsTasks)
        .sort((a, b) => new Date(b.createdAt || b.date) - new Date(a.createdAt || a.date))
        .slice(0, 1000);
    } catch (e) {
      console.error('[fms] dashboard merge failed:', e.message);
    }
  }

  // Draft PIs, listed straight off the PI log (see _piDraftRows()) so a
  // tracker row without a planned date no longer hides them. Shown ONLY to
  // the designated pricer (PI_DASHBOARD_PRICER_EMAILS) — admins and other
  // set_price holders used to see "Add price" rows for every draft on their
  // own dashboard too, which cluttered everyone's Recent Activity.
  try {
    const email = String(user.email || '').trim().toLowerCase();
    const canPrice = PI_DASHBOARD_PRICER_EMAILS.includes(email);
    if (canPrice) {
      const drafts = await _piDraftRows();
      // Their own task on a personal view; on an admin's per-person view the
      // person being looked at, so the table's doer filter keeps them.
      const doer = (typeof doerFilter === 'string' && doerFilter) ? doerFilter : (user.name || '');
      const piTasks = drafts.map(d => ({
        id: 'PI-' + d.piNo,
        type: 'PI',
        piNo: d.piNo,
        description: `Add price — PI ${d.piNo} · ${d.buyer}`,
        doer,
        client: d.buyer,
        details: [
          { header: 'Created by', value: d.createdBy },
          { header: 'Lines', value: String(d.itemCount || '') },
        ],
        date: d.date, dueDate: d.date, createdAt: d.createdAt,
        overdue: false, isLate: false,
        status: 'pending',
      }));
      result.total += piTasks.length;
      result.pending += piTasks.length;
      result.pendingTasks = result.pendingTasks.concat(piTasks);
    }
  } catch (e) {
    console.error('[proforma-invoice] dashboard merge failed:', e.message);
  }

  return res.json(result);
});

// ── Delegations ───────────────────────────────────────────────────────────────
app.get('/api/delegations', requireAuth, async (req, res) => {
  try {
    await ensureSchema();
    const { filter, myRevise } = req.query;
    const sessUser = req.session?.user;
    const userId = sessUser?.id;
    const userName = sessUser?.name || '';
    const isHOD = isHODUser(sessUser);
    // Task Approvals used to hand a true Admin every approval-required task
    // company-wide by default — there's no separate "approver" on a
    // delegation, the person who delegated it IS the approver, so an Admin
    // saw everyone else's pending decisions mixed with their own ("admin ko
    // bhi vahi req dikhe jiske vo approver hai"). mine=true scopes to
    // delegated_by=me regardless of admin/HOD status; the Approvals page now
    // sends it by default and drops it for an explicit "show all" toggle.
    const mineOnly = filter === 'approval_required' && req.query.mine === 'true';
    // `filter=revise_requested` / `filter=approval_required` used to run with NO
    // scoping at all (any signed-in user got every matching row company-wide) —
    // that's what let a task delegated to Shaikh show up for every HOD, not just
    // his own. Those two filters now get the exact same true-Admin/HOD/self
    // scoping as the default branch below, just ANDed with the status condition.
    const isTrueAdmin = isTrueAdminUser(sessUser);

    if (!USE_DB) {
      const store = await readStore();
      let rows = (store.delegations || []).map(d => ({
        id: d.id, description: d.description, doerId: d.doerId, doer: d.doer,
        delegatedBy: d.delegatedBy, dueDate: d.dueDate || d.due_date, client: d.client || '',
        status: d.status, type: d.type, priority: d.priority || 'Low',
        approval: d.approval || 'No Approval', url: d.url || '', remarks: d.remarks || '',
        createdAt: d.createdAt, completedAt: d.completedAt || null,
        transferredBy: d.transferredBy || null, transferredFrom: d.transferredFrom || null,
      }));
      if (filter === 'revise_requested') rows = rows.filter(d => d.status === 'revise_requested');
      else if (filter === 'approval_required') {
        rows = rows.filter(d => d.approval === 'Approval Required' && d.status === 'pending');
        if (mineOnly) rows = rows.filter(d => d.delegatedBy === userId);
      }
      if (myRevise === 'true') {
        rows = rows.filter(d => (d.doerId === userId || d.doer === userName) && d.status === 'revise');
      } else if (!isTrueAdmin) {
        // HOD sees their department's team plus anything they personally own/delegated — not the whole company.
        // Department is looked up fresh off store.users by id, not off the (possibly
        // stale, up to 30-day-old) session — see the matching comment in /api/dashboard.
        if (isHOD) {
          const myFreshDept = (store.users || []).find(u => u.id === userId)?.department || '';
          const teamNames = new Set((store.users || []).filter(u => normDept(u.department) === normDept(myFreshDept)).map(u => (u.name || '').toLowerCase()));
          rows = rows.filter(d => teamNames.has((d.doer || '').toLowerCase()) || d.doerId === userId || d.delegatedBy === userId);
        }
        // Plain users only ever see tasks assigned to them or delegated by them — never the whole company's.
        else rows = rows.filter(d => d.doerId === userId || (d.doer || '').toLowerCase() === userName.toLowerCase() || d.delegatedBy === userId);
      }
      return res.json(rows);
    }

    let statusWhere = '';
    if (filter === 'revise_requested') statusWhere = `status='revise_requested'`;
    else if (filter === 'approval_required') statusWhere = `approval='Approval Required' AND status='pending'`;

    let sqlWhere = statusWhere ? `WHERE ${statusWhere}` : '';
    const params = [];
    if (myRevise === 'true') {
      sqlWhere = `WHERE (doer_id=$1 OR doer=$2) AND status='revise'`;
      params.push(userId, userName);
    } else if (mineOnly) {
      sqlWhere = `WHERE delegated_by=$1`;
      params.push(userId);
      if (statusWhere) sqlWhere += ` AND ${statusWhere}`;
    } else if (isTrueAdmin) {
      // Unscoped (beyond any status filter already applied above) — only a
      // true company-wide Admin gets this.
    } else if (isHOD) {
      // Department subquery keys off the HOD's own id, never a cached session
      // string — see the /api/dashboard comment on why that matters.
      // NOTE: this app's MySQL path (pgToMysql()) rewrites every `$N` to a
      // positional `?` with no dedup — each occurrence needs its OWN param,
      // even when the value repeats (unlike native Postgres, which can reuse
      // $1). Never reuse a placeholder number here.
      sqlWhere = `WHERE (doer_id IN (SELECT id FROM users WHERE LOWER(TRIM(department))=(SELECT LOWER(TRIM(department)) FROM users WHERE id=$1)) OR doer_id=$2 OR LOWER(doer)=LOWER($3) OR delegated_by=$4)`;
      params.push(userId, userId, userName, userId);
      if (statusWhere) sqlWhere += ` AND ${statusWhere}`;
    } else {
      sqlWhere = `WHERE (doer_id=$1 OR LOWER(doer)=LOWER($2) OR delegated_by=$3)`;
      params.push(userId, userName, userId);
      if (statusWhere) sqlWhere += ` AND ${statusWhere}`;
    }

    const rows = await q(`SELECT id, description, doer_id AS "doerId", doer, delegated_by AS "delegatedBy", due_date AS "dueDate", client, status, type, priority, approval, url, remarks, transferred_by AS "transferredBy", transferred_from AS "transferredFrom", created_at AS "createdAt", completed_at AS "completedAt" FROM delegations ${sqlWhere} ORDER BY created_at DESC`, params);
    return res.json(rows);
  } catch (err) { return res.status(500).json({ error: err.message }); }
});

async function nextDelId() {
  const rows = await q("SELECT MAX(CAST(SUBSTRING(id,4) AS UNSIGNED)) AS maxnum FROM delegations WHERE id REGEXP '^DEL[0-9]+'");
  const lastNum = (rows.length && rows[0].maxnum) ? parseInt(rows[0].maxnum)||0 : 0;
  return 'DEL' + (lastNum+1).toString().padStart(3,'0');
}

async function sendChecklistTransferEmail({ assignedTo, taskDesc, prevAssignee }) {
  const mailer = getMailer();
  if (!mailer) return;
  const uRows = await q('SELECT email, name FROM users WHERE name=$1 LIMIT 1', [assignedTo]);
  const toEmail = uRows[0]?.email, toName = uRows[0]?.name;
  if (!toEmail) return;
  await mailer.sendMail({
    from: `"Task Manager" <${process.env.SMTP_USER}>`,
    to: toEmail,
    subject: `Checklist Task Transferred to You: ${taskDesc.slice(0,60)}`,
    html: `<div style="font-family:sans-serif;max-width:520px;margin:auto;border:1px solid #e2e8f0;border-radius:10px;overflow:hidden">
      <div style="background:#6366f1;padding:20px 24px">
        <h2 style="color:#fff;margin:0;font-size:16px">📋 Checklist Task Assigned to You</h2>
      </div>
      <div style="padding:24px">
        <p style="margin:0 0 12px;font-size:14px;color:#1e293b"><strong>Task:</strong> ${taskDesc}</p>
        ${prevAssignee ? `<p style="margin:0 0 8px;font-size:13px;color:#475569"><strong>Transferred from:</strong> ${prevAssignee}</p>` : ''}
        <p style="margin:0;font-size:13px;color:#94a3b8">Hi ${toName||''}, this recurring checklist task is now assigned to you.</p>
      </div>
    </div>`,
  });
}

async function resolveDelegator(task) {
  const delegatorId = task.delegated_by || task.delegatedBy;
  if (!delegatorId) return null;
  const uRows = await q('SELECT email, name FROM users WHERE id=$1 OR email=$2 LIMIT 1', [delegatorId, delegatorId]);
  return uRows[0] || null;
}

async function sendDelegationDoneEmail(task) {
  const mailer = getMailer();
  if (!mailer) return;
  const delegator = await resolveDelegator(task);
  if (!delegator?.email) return;
  await mailer.sendMail({
    from: `"Task Manager" <${process.env.SMTP_USER}>`,
    to: delegator.email,
    subject: `Task Completed: ${(task.description||'').slice(0,60)}`,
    html: `<div style="font-family:sans-serif;max-width:520px;margin:auto;border:1px solid #e2e8f0;border-radius:10px;overflow:hidden">
      <div style="background:#10b981;padding:20px 24px">
        <h2 style="color:#fff;margin:0;font-size:16px">✅ Task Marked Done</h2>
      </div>
      <div style="padding:24px">
        <p style="margin:0 0 12px;font-size:14px;color:#1e293b"><strong>Task:</strong> ${task.description||''}</p>
        <p style="margin:0 0 8px;font-size:13px;color:#475569"><strong>Done by:</strong> ${task.doer||''}</p>
        <p style="margin:0;font-size:13px;color:#94a3b8">Hi ${delegator.name||''}, the above task has been completed.</p>
      </div>
    </div>`,
  });
}

async function sendDelegationShiftedEmail(task) {
  const mailer = getMailer();
  if (!mailer) return;
  const delegator = await resolveDelegator(task);
  if (!delegator?.email) return;
  await mailer.sendMail({
    from: `"Task Manager" <${process.env.SMTP_USER}>`,
    to: delegator.email,
    subject: `Task Shifted: ${(task.description||'').slice(0,60)}`,
    html: `<div style="font-family:sans-serif;max-width:520px;margin:auto;border:1px solid #e2e8f0;border-radius:10px;overflow:hidden">
      <div style="background:#f59e0b;padding:20px 24px">
        <h2 style="color:#fff;margin:0;font-size:16px">🔄 Task Shifted</h2>
      </div>
      <div style="padding:24px">
        <p style="margin:0 0 12px;font-size:14px;color:#1e293b"><strong>Task:</strong> ${task.description||''}</p>
        <p style="margin:0 0 8px;font-size:13px;color:#475569"><strong>Shifted by:</strong> ${task.doer||''}</p>
        ${task.remarks ? `<p style="margin:0 0 8px;font-size:13px;color:#475569"><strong>Reason:</strong> ${task.remarks}</p>` : ''}
        ${task.due_date ? `<p style="margin:0 0 8px;font-size:13px;color:#475569"><strong>New Due Date:</strong> ${new Date(task.due_date).toLocaleDateString('en-IN')}</p>` : ''}
        <p style="margin:0;font-size:13px;color:#94a3b8">Hi ${delegator.name||''}, the above task has been shifted.</p>
      </div>
    </div>`,
  });
}

async function insertDelegation({ description, doerId, doerName, delegatedBy, dueDate, client, priority, approval, url, remarks }) {
  const id = await nextDelId();
  await pool.query(
    `INSERT INTO delegations (id,description,doer_id,doer,delegated_by,due_date,client,status,type,priority,approval,url,remarks,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'delegation',$9,$10,$11,$12,NOW())`,
    [id, description, doerId, doerName||'', delegatedBy||null, dueDate, client||'', 'pending', priority||'Low', approval||'No Approval', url||'', remarks||'']
  );
  const result = await q('SELECT * FROM delegations WHERE id = $1', [id]);
  return result[0];
}

app.post('/api/delegations', requireAuth, async (req, res) => {
  try {
    const body = req.body;
    // Forced server-side rather than trusted from body.delegatedBy: this
    // field drives who is mailed on completion, the Approvals "mine"
    // scoping, and (via canWriteDelegation) write access to the row —
    // trusting the client let any user attribute a task to an arbitrary
    // OTHER user, silently handing that uninvolved person edit rights and
    // completion-notification mail for a task they had no part in.
    const sessDelegatedBy = req.session.user.id;
    let doerIsAdmin = false;
    let doerName = '';
    if (!USE_DB) {
      const store = await readStore();
      const doerUser = (store.users||[]).find(u=>u.id===body.doerId);
      const doerRoles = doerUser?.roles||[];
      doerIsAdmin = Array.isArray(doerRoles) ? doerRoles.includes('Admin')||doerRoles.includes('HOD') : String(doerRoles).includes('Admin')||String(doerRoles).includes('HOD');
      doerName = doerUser?.name || '';
    } else {
      try {
        await ensureSchema();
        const { rows } = await pool.query('SELECT name, roles FROM users WHERE id = $1', [body.doerId]);
        const dr = rows[0]?.roles||'';
        doerIsAdmin = dr.includes('Admin')||dr.includes('HOD');
        doerName = rows[0]?.name || '';
      } catch { doerIsAdmin = false; }
    }
    const resolvedApproval = (doerIsAdmin && body.approval==='Approval Required') ? 'Approved' : (body.approval||'No Approval');

    // No task may be delegated onto a week-off or holiday — the doer isn't there.
    const workCtx = await getWorkingDayContext();
    if (!Array.isArray(body.bulk)) {
      const due = normDate(body.dueDate) || body.dueDate;
      const nwReason = nonWorkingReason(due, workCtx, doerName);
      if (nwReason) return res.status(400).json({ error: `Due date ${due} is ${nwReason} — tasks cannot be delegated on week-offs or holidays. Please pick a working day.` });
    }

    if (!USE_DB) {
      const store = await readStore();
      const delegations = store.delegations||[];
      const doerUser = (store.users||[]).find(u=>u.id===body.doerId);
      const doerName = doerUser?.name||body.doerName||body.doer||'';
      const lastNum = delegations.reduce((max,d)=>{ const n=parseInt((d.id||'').replace(/[^0-9]/g,''))||0; return n>max?n:max; },0);
      const id = 'DEL'+(lastNum+1).toString().padStart(3,'0');
      const newDel = { id, description:body.description, doerId:body.doerId, doer:doerName, delegatedBy:sessDelegatedBy, dueDate:normDate(body.dueDate)||body.dueDate, client:body.client||'', status:'pending', type:'delegation', priority:body.priority||'Low', approval:resolvedApproval, url:body.url||'', remarks:body.remarks||'', createdAt:new Date().toISOString() };
      delegations.push(newDel);
      store.delegations = delegations;
      await writeStore(store);
      const doerEmail = doerUser?.email || '';
      sendDelegationEmail({ toEmail:doerEmail, toName:doerName, description:body.description, dueDate:normDate(body.dueDate)||body.dueDate, priority:body.priority||'Low', delegatedByName:req.session?.user?.name, url:body.url, remarks:body.remarks });
      return res.status(201).json(newDel);
    }

    await ensureSchema();

    if (Array.isArray(body.bulk)) {
      let inserted=0; const errors=[];
      for (const [i, row] of body.bulk.entries()) {
        const email = (row.doer_email||row.doerEmail||'').trim().toLowerCase();
        const dueDate = normDate(row.due_date||row.dueDate);
        const desc = (row.description||'').trim();
        if (!email||!dueDate||!desc) { errors.push(`Row ${i+1}: missing fields`); continue; }
        const users = await q('SELECT id, name FROM users WHERE LOWER(email) = $1', [email]);
        if (!users.length) { errors.push(`Row ${i+1}: no user ${email}`); continue; }
        const nwReason = nonWorkingReason(dueDate, workCtx, users[0].name);
        if (nwReason) { errors.push(`Row ${i+1}: due date ${dueDate} is ${nwReason} — pick a working day`); continue; }
        await insertDelegation({ description:desc, doerId:users[0].id, doerName:users[0].name, delegatedBy:sessDelegatedBy, dueDate, priority:row.priority, approval:resolvedApproval, url:row.url, remarks:row.remarks });
        inserted++;
      }
      return res.status(201).json({ success:true, inserted, errors });
    }

    if (!body.description||!body.doerId||!body.dueDate) return res.status(400).json({ error:'description, doerId, dueDate required' });
    const users = await q('SELECT * FROM users WHERE id = $1', [body.doerId]);
    if (!users.length) return res.status(400).json({ error:'Selected doer no longer exists — please refresh and pick them again' });
    const row = await insertDelegation({ description:body.description, doerId:body.doerId, doerName:users[0]?.name, delegatedBy:sessDelegatedBy, dueDate:normDate(body.dueDate)||body.dueDate, client:body.client, priority:body.priority, approval:resolvedApproval, url:body.url, remarks:body.remarks });
    sendDelegationEmail({ toEmail:users[0]?.email, toName:users[0]?.name, description:body.description, dueDate:normDate(body.dueDate)||body.dueDate, priority:body.priority||'Low', delegatedByName:req.session?.user?.name, url:body.url, remarks:body.remarks });
    return res.status(201).json(row);
  } catch (err) { console.error(err); return res.status(500).json({ error:err.message }); }
});

app.patch('/api/delegations', requireAuth, async (req, res) => {
  try {
    const body = req.body;
    const sessUser = req.session?.user;

    /* Permission checks that don't need the row itself live here, above the
       storage split, so the JSON-store path and the database path can never
       drift apart on who is allowed to do what. The row-scope check
       (canWriteDelegation) still happens inside each branch, since that is
       where the row gets loaded. */
    if (body.action === 'transfer') {
      // "Transfer Task" on All Tasks — the UI shows it to Admin/HOD or to a user
      // explicitly granted the feature. Reassigning other people's work is
      // exactly what this route does, so it enforces the same gate.
      if (!await userCanUseFeature(sessUser, 'all-tasks', 'transfer')) return res.status(403).json(FORBIDDEN);
    } else {
      // Deciding an approval is the Approvals screen's job, and that screen only
      // renders for Admin/HOD — a doer must not be able to approve their own
      // task by posting the field directly.
      if (body.approval !== undefined && !isAdminUser(sessUser)) return res.status(403).json(FORBIDDEN);
      // Editing the CONTENT of a task is the "Edit Task" feature. Marking done,
      // reopening and shifting are not: those are the doer's own workflow and
      // travel with a status (the Shift modal sends dueDate + remarks alongside
      // one), so they keep working for a user with no edit permission.
      const EDIT_FIELDS = ['description', 'client', 'priority', 'url', 'doer', 'doerId'];
      if (EDIT_FIELDS.some((k) => body[k] !== undefined)
          && !await userCanUseFeature(sessUser, 'all-tasks', 'edit')) {
        return res.status(403).json(FORBIDDEN);
      }
    }

    if (!USE_DB) {
      const store = await readStore();
      if (body.action==='transfer') {
        const { fromDoer, toDoer, toDoerId, taskIds } = body;
        if (!fromDoer||!toDoer) return res.status(400).json({ error:'fromDoer and toDoer required' });
        const affected = taskIds?.length
          ? (store.delegations||[]).filter(d => taskIds.includes(d.id))
          : (store.delegations||[]).filter(d => d.doer === fromDoer && d.status !== 'done');
        if (!transferAllowed(sessUser, affected)) return res.status(403).json(FORBIDDEN);
        const transferredBy = req.session?.user?.name||null;
        const idSet = taskIds?.length ? new Set(taskIds) : null;
        store.delegations = (store.delegations||[]).map(d => {
          const match = idSet ? idSet.has(d.id) : (d.doer===fromDoer&&d.status!=='done');
          return match&&d.status!=='done' ? {...d, doer:toDoer, doerId:toDoerId||d.doerId, transferredBy, transferredFrom:d.doer} : d;
        });
        await writeStore(store);
        return res.json({ success:true });
      }
      const del = (store.delegations||[]).find(d=>d.id===body.id);
      if (!del) return res.status(404).json({ error:'Not found' });
      if (!canWriteDelegation(sessUser, del)) return res.status(403).json(FORBIDDEN);
      let newStatus = body.status;
      if (newStatus) del.status = newStatus;
      if (newStatus==='done') del.completedAt = new Date().toISOString();
      else if (newStatus) del.completedAt = null;
      if (body.dueDate) del.dueDate=body.dueDate;
      if (body.remarks!==undefined) del.remarks=body.remarks;
      if (body.approval!==undefined) del.approval=body.approval;
      await writeStore(store);
      return res.json(del);
    }

    await ensureSchema();
    if (body.action==='transfer') {
      const { fromDoer, toDoer, toDoerId, taskIds } = body;
      if (!fromDoer||!toDoer) return res.status(400).json({ error:'fromDoer and toDoer required' });
      const affected = taskIds?.length
        ? await q(`SELECT * FROM delegations WHERE id IN (${taskIds.map((_, i) => '$' + (i + 1)).join(',')})`, taskIds)
        : await q(`SELECT * FROM delegations WHERE doer = $1 AND status <> 'done'`, [fromDoer]);
      if (!transferAllowed(sessUser, affected)) return res.status(403).json(FORBIDDEN);
      const transferredBy = req.session?.user?.name||null;
      if (taskIds?.length) {
        const placeholders = taskIds.map((_,i)=>'$'+(i+4)).join(',');
        await pool.query(`UPDATE delegations SET transferred_from=doer, transferred_by=$1, doer=$2, doer_id=$3 WHERE id IN (${placeholders}) AND BINARY status != 'done'`, [transferredBy,toDoer,toDoerId||null,...taskIds]);
      } else {
        await pool.query(`UPDATE delegations SET transferred_from=doer, transferred_by=$1, doer=$2, doer_id=$3 WHERE doer=$4 AND BINARY status!='done'`, [transferredBy,toDoer,toDoerId||null,fromDoer]);
      }
      return res.json({ success:true });
    }

    if (!body.id) return res.status(400).json({ error:'id required' });

    // Load first, then decide. Without this the route took an id on trust.
    const [target] = await q('SELECT * FROM delegations WHERE id = $1', [body.id]);
    if (!target) return res.status(404).json({ error:'Not found' });
    if (!canWriteDelegation(sessUser, target)) return res.status(403).json(FORBIDDEN);

    const status = body.status ?? null;
    // COALESCE can't express "clear this field" (a null param means "don't touch"),
    // so reopening (status set to anything other than 'done') needs its own branch.
    const completedAtSql = status === 'done' ? 'NOW()' : status ? 'NULL' : 'completed_at';
    await pool.query(
      // doer/doer_id are part of this statement because the Edit Task modal has
      // always sent them (see all-tasks.js) and they were silently dropped here —
      // picking a new assignee in Edit appeared to save and changed nothing.
      `UPDATE delegations SET status=COALESCE($1,status), description=COALESCE($2,description), due_date=COALESCE($3,due_date), client=COALESCE($4,client), priority=COALESCE($5,priority), approval=COALESCE($6,approval), url=COALESCE($7,url), remarks=COALESCE($8,remarks), doer=COALESCE($9,doer), doer_id=COALESCE($10,doer_id), completed_at=${completedAtSql} WHERE id=$11`,
      [status, body.description??null, body.dueDate??null, body.client??null, body.priority??null, body.approval??null, body.url??null, body.remarks??null, body.doer??null, body.doerId??null, body.id]
    );
    const result = await q('SELECT * FROM delegations WHERE id = $1', [body.id]);
    if (!result.length) return res.status(404).json({ error:'Not found' });
    // Fire-and-forget — an unreachable/slow SMTP server must never delay the
    // response to whoever is marking the task done/shifted.
    if (status === 'done')   sendDelegationDoneEmail(result[0]).catch(() => {});
    if (status === 'revise') sendDelegationShiftedEmail(result[0]).catch(() => {});
    return res.json(result[0]);
  } catch (err) { console.error(err); return res.status(500).json({ error:err.message }); }
});

app.delete('/api/delegations', requireAuth, async (req, res) => {
  try {
    const id = req.query.id;
    if (!id) return res.status(400).json({ error:'id required' });
    const sessUser = req.session?.user;
    // The UI shows Delete behind the "Delete Task" feature and only on rows the
    // user can see. This route accepted any id from anyone.
    if (!await userCanUseFeature(sessUser, 'all-tasks', 'delete')) return res.status(403).json(FORBIDDEN);
    if (!USE_DB) {
      const store = await readStore();
      const row = (store.delegations||[]).find(d=>d.id===id);
      if (!row) return res.status(404).json({ error:'Not found' });
      if (!canWriteDelegation(sessUser, row)) return res.status(403).json(FORBIDDEN);
      store.delegations = (store.delegations||[]).filter(d=>d.id!==id);
      await writeStore(store);
      return res.json({ success:true });
    }
    await ensureSchema();
    const [row] = await q('SELECT * FROM delegations WHERE id = $1', [id]);
    if (!row) return res.status(404).json({ error:'Not found' });
    if (!canWriteDelegation(sessUser, row)) return res.status(403).json(FORBIDDEN);
    await pool.query('DELETE FROM delegations WHERE id = $1', [id]);
    return res.json({ success:true });
  } catch (err) { return res.status(500).json({ error:err.message }); }
});

/* ── Approval authority ───────────────────────────────────────────────────────
   Who signs off what, as settled by management. Two matrices, both kept in
   app_config rather than in this file: people move jobs and thresholds get
   revised, and neither should need a deploy. The constants below are only the
   seed — written once on first read and never consulted again after that, the
   same way `departments` is seeded from FACTORY_DEPARTMENTS.

   Leave, Accounts team: up to 3 days is decided inside the department, by the
   Senior Accountant and above; more than 3 days needs Paresh Sir. Matched on the
   applicant's department rather than their designation, because department is
   the field every employee record actually carries.

   Expense: one named owner per kind of spend. Common office repairs are the one
   tiered row — below ₹5,000 Mahendrabhai is sent an inquiry mail and there is
   nothing to approve, at ₹5,000 and above it goes to Management. */

// Emptied 3 Dec 2026 — leave goes only to the approver picked under Users.
const DEFAULT_LEAVE_AUTHORITY = [];
const _OLD_LEAVE_AUTHORITY = [
  {
    department: 'Accounts',        // matched case-insensitively, as a substring
    // Management's updated hierarchy, 21 Oct 2026: Jayesh Udani approves the
    // team's leave; up to 2 days his approval is enough, 3 days or more needs
    // Shival Sir after him, and Jayesh's own goes straight to Shival. Rajesh
    // Joshi and Mahendra Shah are outside the tier — Paresh Sir approves
    // theirs, as their Leave Approver on the Users page. Existing installs get
    // this through the one-off hr_leave_authority_20261021c in backend/hrms.js.
    withinTeamApprover: 'Jayesh Udani',
    escalateFromDays: 2,           // 0 = never escalates
    escalateTo: 'Shival Shah',
    directToEscalation: [],
    exempt: ['Rajesh Joshi', 'Mahendra Shah'],
  },
];

/* The stored matrix predates directToEscalation, and readAuthority never
   re-seeds — so a row that has never been saved with the field takes the
   seed's list for its department. Once the editor saves it, the stored value
   (even an empty one) is what counts. */
function directToEscalationOf(tier) {
  if (Array.isArray(tier.directToEscalation)) return tier.directToEscalation;
  const seed = DEFAULT_LEAVE_AUTHORITY.find((s) =>
    String(s.department).toLowerCase() === String(tier.department || '').trim().toLowerCase());
  return seed?.directToEscalation || [];
}

const DEFAULT_EXPENSE_AUTHORITY = [
  { category: 'IT',                   owner: 'Saloni Anchan' },
  { category: 'Internet',             owner: 'Brinda Kapur' },
  { category: 'AC',                   owner: 'Sajil Shah' },
  // inquiryBelow set makes this row tiered: an amount is required to route it.
  { category: 'Common Office Repair', owner: 'Mahendrabhai', inquiryBelow: 5000, aboveOwner: 'Management' },
];

async function readAuthority(key, seed) {
  try {
    const rows = await q(`SELECT "value" FROM app_config WHERE "key" = $1`, [key]);
    if (rows.length) {
      const parsed = JSON.parse(rows[0].value);
      if (Array.isArray(parsed)) return parsed;
    }
  } catch (e) {
    console.error('[authority] could not read', key, '—', e.message);
    return seed;
  }
  await writeAuthority(key, seed).catch(() => {});
  return seed;
}

async function writeAuthority(key, value) {
  const json = JSON.stringify(value);
  await pool.query(
    `INSERT INTO app_config ("key","value") VALUES ($1,$2) ON CONFLICT ("key") DO UPDATE SET "value"=$3`,
    [key, json, json],
  );
}

/* A matrix names the person the office calls them by — "Mahendrabhai",
   "Paresh Sir" — which is very often not the full name on their login row. An
   exact match first, then the first word as a prefix, and only when that lands
   on exactly one person: routing a ticket to the wrong Jayesh is worse than
   routing it to a plain name with no address behind it. */
async function userByName(name) {
  const raw = String(name || '').replace(/\s+/g, ' ').trim();
  if (!raw || !USE_DB) return null;
  const exact = await q('SELECT id, name, email FROM users WHERE LOWER(name) = LOWER($1) LIMIT 1', [raw]).catch(() => []);
  if (exact[0]) return exact[0];
  const first = raw.split(' ')[0];
  if (first.length < 3) return null;
  let like = await q('SELECT id, name, email FROM users WHERE LOWER(name) LIKE LOWER($1)', [first + '%']).catch(() => []);
  // Another word given has to fit too — "MAHESH SONI", a requester with no
  // login, matched "Mahesh B. Shah" on the first word alone and the PR341
  // approval mail went to the other factory. One is enough ("Jayesh U.
  // Sudani" is still Jayesh Udani), but a login's bare initial never stands in
  // for a whole surname. Titles are not part of a name.
  const rest = raw.toLowerCase().split(' ').slice(1).map(w => w.replace(/[^a-z0-9]/g, '')).filter(w => w && !/^(sir|bhai|ji|sirji|madam|mam|maam|mr|mrs|ms)$/.test(w));
  if (rest.length) {
    like = like.filter(u => {
      const words = String(u.name || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
      return rest.some(w => words.some(x => x.startsWith(w) || (x.length > 1 && w.startsWith(x))));
    });
  }
  return like.length === 1 ? like[0] : null;
}

/* The leave tier for one applicant, or null when their department has no tier
   and the ordinary approver chain should decide. `escalated` is the whole point
   of the return value: an escalated tier is mandatory and overrides whoever the
   applicant has named, while an un-escalated one is only a fallback — "approval
   as per authority" means the authority already recorded on the user wins. */
async function leaveAuthorityFor(department, days, applicantIdentity) {
  const dept = String(department || '').trim().toLowerCase();
  if (!dept) return null;
  const matrix = await readAuthority('leave_authority', DEFAULT_LEAVE_AUTHORITY);
  /* Substring both ways off a singular stem: the matrix says 'Accounts', the
     staff records say 'ACCOUNTANT' and 'SR. ACCOUNTANT' — and 'accountant'
     does not contain 'accounts', so the plain includes() missed most of the
     very team the rule is about. 'account' catches every spelling in use. */
  const tier = matrix.find((t) => {
    const want = String(t.department || '').toLowerCase().trim();
    if (!want) return false;
    const stem = want.replace(/s$/, '');
    return dept.includes(want) || (stem.length >= 4 && dept.includes(stem));
  });
  if (!tier) return null;

  const norm = (v) => String(v || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const resolve = async (named) => {
    const who = await userByName(named);
    if (!who?.email) {
      console.error('[authority] leave matrix names', JSON.stringify(named),
        who ? 'but that login has no email address' : 'which matches no single login — check Users for the exact spelling');
    }
    return { name: who?.name || String(named), email: who?.email || '', unresolved: !who?.email };
  };

  /* The applicant may arrive as a plain name (older callers) or as
     { name, email, userId }. A matrix row is matched on any of the three: the
     employee master and the login row are typed by different people, and
     "Jayesh Udani" against "JAYESH U. SUDANI" is exactly how the within-team
     approver's own request stopped being recognised as his — and was routed
     back to him. The login id and the email do not have spellings. */
  const ident = (applicantIdentity && typeof applicantIdentity === 'object')
    ? applicantIdentity : { name: applicantIdentity };
  const applicant = norm(ident.name);
  const applicantEmail = norm(ident.email);
  const applicantId = String(ident.userId || '').trim();
  const matches = async (named) => {
    if (!named) return false;
    if (applicant && norm(named) === applicant) return true;
    const who = await userByName(named);
    if (!who) return false;
    if (applicantId && String(who.id) === applicantId) return true;
    if (applicantEmail && norm(who.email) === applicantEmail) return true;
    return !!(applicant && norm(who.name) === applicant);
  };

  /* The written policy, line by line.

     "Jayesh Udani & above: Paresh Shah" — the within-team approver's own
     requests go straight to the escalation authority, whatever the length,
     and that is mandatory (it beats a picked approver). The authority's own
     requests have nobody above them in this matrix, so no tier applies. */
  if (applicant || applicantEmail || applicantId) {
    if (await matches(tier.escalateTo)) return null;
    // Named outside the tier altogether — their own Leave Approver decides,
    // at any length (Rajesh Joshi and Mahendra Shah → Paresh Sir).
    for (const named of Array.isArray(tier.exempt) ? tier.exempt : []) {
      if (await matches(named)) return null;
    }
    let direct = await matches(tier.withinTeamApprover);
    for (const named of directToEscalationOf(tier)) {
      if (direct) break;
      direct = await matches(named);
    }
    if (direct) {
      if (!tier.escalateTo) return null;
      return { ...(await resolve(tier.escalateTo)), escalated: true, thresholdDays: 0, then: null, authority: null };
    }
  }

  /* Every tier carries the escalation authority as well, so the leave route
     can still send a request there when the ordinary chain would otherwise
     land it on the applicant's own desk. */
  const authority = tier.escalateTo ? await resolve(tier.escalateTo) : null;

  /* Strictly more than the threshold: management's rule is "more than 3
     days needs Paresh Sir", so a 3-day request stays in-team and a 3.5-day
     one (a half day on the end) escalates. The stored value is the last
     in-team length, not the first escalated one. */
  const from = Number(tier.escalateFromDays) || 0;
  const escalated = !!from && Number(days) > from;

  /* "More than 3 days: Jayesh Udani AND Paresh Shah" — both signatures. The
     request goes to the within-team approver first; `then` names who it moves
     on to once they approve. The leave route stores that second stage on the
     row and forwards the request when the first approval lands. */
  if (escalated) {
    if (!tier.escalateTo) return null;
    const second = authority;
    if (tier.withinTeamApprover) {
      return { ...(await resolve(tier.withinTeamApprover)), escalated: true, thresholdDays: from, then: second, authority };
    }
    return { ...second, escalated: true, thresholdDays: from, then: null, authority };
  }

  // "Up to 3 days: no Paresh approval required" — the within-team tier, and
  // only as a fallback: an approver picked on the Users page outranks it.
  if (!tier.withinTeamApprover) return null;
  return { ...(await resolve(tier.withinTeamApprover)), escalated: false, thresholdDays: from, then: null, authority };
}

/* A rupee figure, or null when there isn't one. Not Number() on its own:
   Number(null), Number('') and Number(' ') are all 0, so an untouched amount
   box would arrive as a perfectly valid ₹0 and route a repair as an inquiry
   nobody had to approve. Negatives are not an amount either. */
function toAmount(v) {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/* Where a ticket goes, given its category and amount. Returns null for a
   category nobody owns — an ordinary help ticket, which still lands in the
   admin queue exactly as it always did. */
function expenseRouteFor(matrix, category, amount) {
  const cat = String(category || '').trim().toLowerCase();
  if (!cat) return null;
  const row = matrix.find((r) => String(r.category || '').trim().toLowerCase() === cat);
  if (!row) return null;
  const below = Number(row.inquiryBelow) || 0;
  if (!below) return { owner: String(row.owner || ''), kind: 'approval', threshold: 0 };
  // Tiered, and the amount is what decides the tier — so no amount is not a
  // routing decision, it is an unanswerable question. The write path refuses
  // one of these before it ever gets here; null keeps that true for any other
  // caller rather than quietly picking the no-approval-needed side.
  const amt = toAmount(amount);
  if (amt === null) return null;
  return amt >= below
    ? { owner: String(row.aboveOwner || ''), kind: 'approval', threshold: below }
    : { owner: String(row.owner || ''),      kind: 'inquiry',  threshold: below };
}

// True when the category cannot be routed without knowing the amount, so the
// write path can refuse rather than guess which side of the threshold it is on.
function expenseNeedsAmount(matrix, category) {
  const cat = String(category || '').trim().toLowerCase();
  const row = matrix.find((r) => String(r.category || '').trim().toLowerCase() === cat);
  return !!(row && Number(row.inquiryBelow));
}

// Read by the Help Ticket page to build its Category dropdown, and by the
// Approval Authority editor. Everyone can read it — knowing that AC work goes
// to Sajil Shah is not a secret, and the dropdown is useless without it.
app.get('/api/approval-authority', requireAuth, async (req, res) => {
  try {
    await ensureSchema();
    res.json({
      leave:   (await readAuthority('leave_authority', DEFAULT_LEAVE_AUTHORITY))
        .map((t) => ({ ...t, directToEscalation: directToEscalationOf(t) })),
      expense: await readAuthority('expense_authority', DEFAULT_EXPENSE_AUTHORITY),
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Whole-matrix replace rather than a per-row patch, so deleting a row on the
// editor screen actually deletes it. Either key may be omitted to leave that
// matrix alone.
app.put('/api/approval-authority', requireAuth, requireAdmin, async (req, res) => {
  try {
    await ensureSchema();
    const body = req.body || {};
    if (Array.isArray(body.expense)) {
      const rows = body.expense
        .map((r) => ({
          category:     String(r.category || '').trim(),
          owner:        String(r.owner || '').trim(),
          inquiryBelow: Number(r.inquiryBelow) || 0,
          aboveOwner:   String(r.aboveOwner || '').trim(),
        }))
        .filter((r) => r.category);
      // Two rows with the same category would make routing depend on array
      // order, which nobody editing this screen can see.
      const seen = new Set();
      for (const r of rows) {
        const k = r.category.toLowerCase();
        if (seen.has(k)) return res.status(400).json({ error: `Duplicate category: ${r.category}` });
        seen.add(k);
      }
      await writeAuthority('expense_authority', rows);
    }
    if (Array.isArray(body.leave)) {
      // The editor has no column for `exempt`, so a row it saves keeps the
      // stored list for its department rather than wiping it.
      const stored = await readAuthority('leave_authority', DEFAULT_LEAVE_AUTHORITY);
      const exemptOf = (dept) => (stored.find((s) =>
        String(s.department || '').trim().toLowerCase() === String(dept || '').trim().toLowerCase()) || {}).exempt;
      const rows = body.leave
        .map((r) => ({
          department:         String(r.department || '').trim(),
          withinTeamApprover: String(r.withinTeamApprover || '').trim(),
          escalateFromDays:   Number(r.escalateFromDays) || 0,
          escalateTo:         String(r.escalateTo || '').trim(),
          directToEscalation: (Array.isArray(r.directToEscalation) ? r.directToEscalation : String(r.directToEscalation || '').split(','))
            .map((n) => String(n).trim()).filter(Boolean),
          ...(Array.isArray(r.exempt) ? { exempt: r.exempt } : Array.isArray(exemptOf(r.department)) ? { exempt: exemptOf(r.department) } : {}),
        }))
        .filter((r) => r.department);
      await writeAuthority('leave_authority', rows);
    }
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Help Tickets ─────────────────────────────────────────────────────────────
app.get('/api/help-tickets', requireAuth, async (req, res) => {
  try {
    await ensureSchema();
    const user = req.session.user;
    const isAdmin = (user.roles||[]).includes('Admin') || (user.roles||[]).includes('HOD');
    /* Non-admins see their own tickets and the ones routed to them. The second
       half matters now that a ticket is routed by category: the person who owns
       AC work is mailed about it and is usually not an Admin, so without this
       they would get a mail about a ticket they cannot open. Matched on name
       because transferred_to holds a name — see the note on PATCH. */
    const rows = isAdmin
      ? await q('SELECT * FROM help_tickets ORDER BY created_at DESC', [])
      : await q(
          // ...and the ones raised in their name (the Name field) by someone
          // else — Shravan filing one for Archana must show up for Archana.
          // $N becomes a positional ? on MySQL, so the name is passed twice.
          'SELECT * FROM help_tickets WHERE submitted_by_id=$1 OR LOWER(transferred_to)=LOWER($2) OR LOWER(TRIM(name))=LOWER(TRIM($3)) ORDER BY created_at DESC',
          [user.id, user.name || '', user.name || '\u0000'],
        );
    return res.json(rows);
  } catch (e) { return res.status(500).json({ error: e.message }); }
});

app.post('/api/help-tickets', requireAuth, async (req, res) => {
  try {
    await ensureSchema();
    const { subject, description, priority, name, date, filedBy, category, amount } = req.body;
    if (!subject) return res.status(400).json({ error: 'Subject required' });
    const user = req.session.user;
    // Which of the two lists this belongs in. Sent by whichever form raised it
    // rather than inferred from the category, so a help category that happens
    // to have an owner never turns an issue into a payment request.
    const kind = req.body.kind === 'payment' ? 'payment' : 'ticket';
    if (kind === 'payment' && !String(category || '').trim()) {
      return res.status(400).json({ error: 'A payment request needs a category — it decides who approves it.' });
    }
    const id = 'HT' + Date.now().toString(36).toUpperCase();
    const displayName = name || user.name;
    const filer = filedBy || user.name;

    /* Route it. A tiered category is refused without an amount rather than
       guessed at — a repair with no figure on it could belong on either side of
       the ₹5,000 line, and picking one silently is how the wrong person ends up
       approving spend they had no authority over. */
    const cat = String(category || '').trim();
    const amt = toAmount(amount);
    const matrix = await readAuthority('expense_authority', DEFAULT_EXPENSE_AUTHORITY);
    if (cat && expenseNeedsAmount(matrix, cat) && amt === null) {
      return res.status(400).json({ error: `A valid amount is required for ${cat} tickets — it decides who approves it.` });
    }
    const route = expenseRouteFor(matrix, cat, amt);

    await pool.query(
      'INSERT INTO help_tickets (id,subject,description,priority,status,submitted_by,submitted_by_id,ticket_date,name,category,amount,routing,transferred_to,kind) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)',
      [id, subject, description||'', priority||'Medium', 'open', filer, user.id, date||null, displayName,
       cat, amt, route?.kind || '', route?.owner || null, kind]
    );

    /* Tell the routed person straight away — the whole point of the category is
       that they hear about it directly rather than waiting for an admin to pass
       it on. Fire-and-forget: the ticket is already stored and must not fail, or
       make the person raising it wait, because SMTP was slow. */
    if (route?.owner) {
      (async () => {
        const who = await userByName(route.owner);
        const address = await notifyAddressFor(who?.id, who?.email || '');
        await sendHelpTicketEmail({
          toEmail: address, toName: route.owner,
          ticketId: id, subject, description: description || '',
          category: cat, amount: amt, priority: priority || 'Medium',
          raisedBy: filer, ticketFor: displayName,
          kind: route.kind, threshold: route.threshold, ticketKind: kind,
        });
      })().catch((e) => console.error('[help-ticket] routing mail failed:', e.message));
    }

    return res.status(201).json({ id, kind, routedTo: route?.owner || '', routing: route?.kind || '' });
  } catch (e) { return res.status(500).json({ error: e.message }); }
});

app.patch('/api/help-tickets', requireAuth, async (req, res) => {
  try {
    await ensureSchema();
    const { id, status, transferred_to } = req.body;
    if (!id) return res.status(400).json({ error: 'id required' });
    // Deciding/transferring a ticket is an admin/HOD action only — the UI
    // already hides these controls from everyone else, but that is cosmetic
    // on its own, so it is re-checked here the same way the GET route scopes
    // visibility above.
    const user = req.session.user;
    const isAdmin = (user.roles||[]).includes('Admin') || (user.roles||[]).includes('HOD');
    if (!isAdmin) {
      /* The person a ticket is for (Name) or was transferred to works it, so
         they may move its status — Archana resolves the tickets raised for
         her. Transferring stays Admin/HOD only. */
      const t = (await q('SELECT name, transferred_to FROM help_tickets WHERE id=$1', [id]))[0];
      const me = String(user.name || '').trim().toLowerCase();
      const mine = t && me && [t.name, t.transferred_to].some((n) => String(n || '').trim().toLowerCase() === me);
      if (!mine || transferred_to !== undefined) {
        return res.status(403).json({ error: 'Only Admin/HOD, or the person this ticket is for, can update it' });
      }
    }
    if (transferred_to !== undefined) {
      /* transferred_to holds a name, not an id — it predates this change and the
         Transfer dropdown posts the name it shows. Left as it is rather than
         migrated, because the GET above and the mail below both resolve it back
         to a login the same way. */
      await pool.query('UPDATE help_tickets SET transferred_to=$1 WHERE id=$2', [transferred_to||null, id]);
      // A hand transfer notifies exactly like an automatic route does; being
      // told is not something that should depend on how the ticket got to you.
      if (transferred_to) {
        (async () => {
          const t = (await q('SELECT * FROM help_tickets WHERE id=$1', [id]))[0];
          if (!t) return;
          const who = await userByName(transferred_to);
          const address = await notifyAddressFor(who?.id, who?.email || '');
          await sendHelpTicketEmail({
            toEmail: address, toName: transferred_to,
            ticketId: id, subject: t.subject, description: t.description || '',
            category: t.category || '', amount: t.amount, priority: t.priority || 'Medium',
            raisedBy: t.submitted_by || '', ticketFor: t.name || '',
            kind: t.routing || 'approval', threshold: 0,
            ticketKind: t.kind || (t.category ? 'payment' : 'ticket'),
            transferredBy: req.session.user?.name || '',
          });
        })().catch((e) => console.error('[help-ticket] transfer mail failed:', e.message));
      }
    } else {
      await pool.query('UPDATE help_tickets SET status=COALESCE($1,status) WHERE id=$2', [status??null, id]);
    }
    return res.json({ success: true });
  } catch (e) { return res.status(500).json({ error: e.message }); }
});

// ── Urgent Payment Requests ───────────────────────────────────────────────────
// A form on the dashboard (see dashboard.js → _openUrgentPaymentModal) and an
// "Urgent Payment" tab on the Approvals page. It replaced a Google Form the
// office used to fill, so the request is in the ERP with everything else and
// the people who need to know are mailed the moment it is raised — the two
// directors, the accounts desk and the person who filled it — and again once
// an Admin/HOD decides it.
//
// Who is mailed lives in app_config so it can be changed without a deploy:
// 'urgent_payment_mail_to' is the To line (the accounts desk — it acts on the
// mail), 'urgent_payment_mail_cc' the CC (the approvers; the requester is
// always added). An entry is either a user's name, resolved to that person's
// notification address, or a bare email address used exactly as written — a
// shared mailbox like accounts@ must reach the mailbox, not whichever personal
// Gmail the person currently holding that login set on their profile.
const DEFAULT_URGENT_PAYMENT_MAIL_TO = ['accounts@laltd.in'];
const DEFAULT_URGENT_PAYMENT_MAIL_CC = ['Saloni Anchan', 'Sajil Shah'];
const URGENT_PAYMENT_MODES = ['NEFT / RTGS', 'IMPS / UPI', 'Cheque', 'Cash', 'Other'];

/* Supporting documents (bills, quotations, screenshots) ride along as data
   URLs in the JSON body — the same way FMS and export-docs uploads do — and
   are written to uploads/urgent-payments/<id>/ on the server's disk, which is
   git-ignored like the bulk-mail PDFs. The row keeps only a JSON list of
   {name, file, size, type}; downloads go through the authenticated route
   below by index, never by a path from the client. */
const URGENT_PAYMENT_UPLOAD_ROOT = pathMod.join(__dirname, 'uploads', 'urgent-payments');
const URGENT_PAYMENT_DOC_MAX = 5;
const URGENT_PAYMENT_DOC_BYTES = 4 * 1024 * 1024;      // per file
const URGENT_PAYMENT_DOC_TOTAL = 7 * 1024 * 1024;      // all files together (express.json caps the body at 10mb of base64)
const URGENT_PAYMENT_DOC_TYPES = {
  'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp',
  'application/vnd.ms-excel': 'xls', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/msword': 'doc', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
};

function upDocsOf(r) {
  try { const d = typeof r.documents === 'string' ? JSON.parse(r.documents) : r.documents; return Array.isArray(d) ? d : []; }
  catch { return []; }
}

/* Validate the uploaded list before anything is stored, so a bad file rejects
   the whole request rather than leaving a half-saved one. Returns the decoded
   files or throws with a message fit for the user. */
function upDecodeDocuments(list) {
  if (!Array.isArray(list) || !list.length) return [];
  if (list.length > URGENT_PAYMENT_DOC_MAX) throw new Error(`At most ${URGENT_PAYMENT_DOC_MAX} supporting documents`);
  let total = 0;
  return list.map((d, i) => {
    const name = String(d?.name || `document-${i + 1}`).replace(/[\\/]+/g, '_').slice(0, 120);
    const parsed = _parseAnyDataUrl(d?.dataUrl);
    if (!parsed) throw new Error(`Could not read "${name}"`);
    const ext = URGENT_PAYMENT_DOC_TYPES[parsed.mimeType];
    if (!ext) throw new Error(`"${name}": only PDF, images, Excel and Word files are accepted`);
    if (parsed.buffer.length > URGENT_PAYMENT_DOC_BYTES) throw new Error(`"${name}" is over 4 MB`);
    total += parsed.buffer.length;
    if (total > URGENT_PAYMENT_DOC_TOTAL) throw new Error('Supporting documents together must be under 7 MB');
    const safe = name.replace(/[^\w.\- ()]/g, '_').replace(/\.[^.]*$/, '') || 'document';
    return { name, file: `${String(i + 1).padStart(2, '0')}-${safe}.${ext}`, size: parsed.buffer.length, type: parsed.mimeType, buffer: parsed.buffer };
  });
}

async function upWriteDocuments(id, docs) {
  if (!docs.length) return [];
  const dir = pathMod.join(URGENT_PAYMENT_UPLOAD_ROOT, id);
  await fs.mkdir(dir, { recursive: true });
  for (const d of docs) await fs.writeFile(pathMod.join(dir, d.file), d.buffer);
  return docs.map(({ name, file, size, type }) => ({ name, file, size, type }));
}

function upOut(r) {
  if (!r) return null;
  return {
    id: r.id,
    request_date: toDateStr(r.request_date),
    requested_by: r.requested_by || '',
    requested_by_id: r.requested_by_id || null,
    department: r.department || '',
    payee: r.payee || '',
    amount: r.amount == null ? 0 : Number(r.amount),
    purpose: r.purpose || '',
    payment_mode: r.payment_mode || '',
    required_by: toDateStr(r.required_by),
    reference_no: r.reference_no || '',
    bank_details: r.bank_details || '',
    remarks: r.remarks || '',
    status: r.status || 'pending',
    decided_by: r.decided_by || '',
    decided_at: toIso(r.decided_at),
    decision_note: r.decision_note || '',
    created_at: toIso(r.created_at),
    documents: upDocsOf(r).map(({ name, size, type }) => ({ name, size, type })),
  };
}

/* The To and CC lines of an urgent-payment mail: the two configured lists,
   plus the requester in CC. Names are resolved against the user list so a
   name becomes that person's notification address. Works in both storage
   modes because readStore() does. */
async function urgentPaymentRecipients(requester) {
  const [toCfg, ccCfg] = await Promise.all([
    readAuthority('urgent_payment_mail_to', DEFAULT_URGENT_PAYMENT_MAIL_TO),
    readAuthority('urgent_payment_mail_cc', DEFAULT_URGENT_PAYMENT_MAIL_CC),
  ]);
  let users = [];
  try { users = (await readStore()).users || []; } catch {}
  const byName = (name) => {
    const want = String(name || '').replace(/\s+/g, ' ').trim().toLowerCase();
    if (!want) return null;
    const exact = users.find(u => String(u.name || '').trim().toLowerCase() === want);
    if (exact) return exact;
    const first = want.split(' ')[0];
    if (first.length < 3) return null;
    const like = users.filter(u => String(u.name || '').trim().toLowerCase().startsWith(first));
    return like.length === 1 ? like[0] : null;
  };
  const seen = new Set();
  // The CC people are the approvers: each one, with the name a decision made
  // from their mail is recorded under.
  const approvers = [];
  const resolve = async (list, named) => {
    const out = [];
    const add = (email, name) => {
      const e = String(email || '').trim();
      if (!e || !e.includes('@')) return;
      if (named && !approvers.some(a => a.email.toLowerCase() === e.toLowerCase())) approvers.push({ email: e, name: name || e });
      if (seen.has(e.toLowerCase())) return;
      seen.add(e.toLowerCase());
      out.push(e);
    };
    for (const entry of list) {
      const s = String(entry || '').trim();
      if (!s) continue;
      if (s.includes('@')) add(s, (users.find(u => String(u.email || '').toLowerCase() === s.toLowerCase()) || {}).name);
      else {
        const u = byName(s);
        if (u) add(await notifyAddressFor(u.id, u.email), u.name);
        else console.log('[urgent-payment] no user matches mail entry:', s);
      }
    }
    return out;
  };
  const to = await resolve(toCfg, false);
  const cc = await resolve(ccCfg, true);
  let requesterEmail = '';
  if (requester) {
    requesterEmail = String(await notifyAddressFor(requester.id, requester.email) || '').trim();
    const e = requesterEmail;
    if (e && e.includes('@') && !seen.has(e.toLowerCase())) { seen.add(e.toLowerCase()); cc.push(e); }
  }
  return { to, cc, approvers, requesterEmail };
}

/* Approve / Reject from the mail rides on the leave links' signed-token
   scheme, namespaced ("up:UP0012") so no other module's token replays here. */
const UP_TOKEN_NS = 'up:';
const upActionUrl = (id, decision, email) =>
  `${APP_ORIGIN}/up-action?t=${encodeURIComponent(leaveTokenFor(UP_TOKEN_NS + id, decision, email))}`;

async function sendUrgentPaymentEmail({ to, cc, approvers = [], requesterEmail = '', row, stage }) {
  const mailer = getMailer();
  to = Array.isArray(to) ? to : [];
  cc = Array.isArray(cc) ? cc : [];
  // Nobody configured on To must not swallow the mail — the CC people still
  // need to hear about it, so the first of them takes the To line.
  if (!to.length && cc.length) to = [cc.shift()];
  if (!mailer || !to.length) {
    console.log('[email] urgent payment not sent — mailer:', !!mailer, '| to:', to.join(', ') || '(none)', '| cc:', cc.join(', ') || '(none)');
    return;
  }
  const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const rupees = '₹' + Number(row.amount || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 });
  const fmtD = (d) => { if (!d) return ''; const [y, m, dd] = String(d).slice(0, 10).split('-'); return `${dd}/${m}/${y}`; };
  const decided = stage === 'decided';
  const approved = /^approved$/i.test(row.status || '');
  const rows = [
    ['Request No.', row.id],
    ['Requested By', esc(row.requested_by) + (row.department ? ` (${esc(row.department)})` : '')],
    ['Request Date', fmtD(row.request_date)],
    ['Pay To', esc(row.payee)],
    ['Amount', rupees],
    ['Purpose', esc(row.purpose).replace(/\n/g, '<br>')],
    ['Payment Mode', esc(row.payment_mode)],
    ['Required By', fmtD(row.required_by)],
    ['Bill / Reference', esc(row.reference_no)],
    ['Bank Details', esc(row.bank_details).replace(/\n/g, '<br>')],
    ['Remarks', esc(row.remarks).replace(/\n/g, '<br>')],
    ['Documents', (row.documents || []).map(d => esc(d.name)).join('<br>')],
    ['Decision', decided ? `<b>${esc(row.status)}</b> by ${esc(row.decided_by)}` : ''],
    ['Decision Note', decided ? esc(row.decision_note).replace(/\n/g, '<br>') : ''],
  ];
  const subject = decided
    ? `Urgent Payment ${row.status}: ${rupees} to ${row.payee} (${row.id})`
    : `Urgent Payment Request: ${rupees} to ${row.payee} — ${row.requested_by} (${row.id})`;
  // The documents go along as attachments on the raise mail — the whole
  // reason they were asked for is so the approver can see the bill without
  // opening the ERP. Capped at what Gmail will carry; past that the mail
  // still goes and names them, and they download from the Approvals tab.
  let attachments;
  if (!decided && (row.documents || []).length) {
    const total = row.documents.reduce((n, d) => n + (Number(d.size) || 0), 0);
    if (total <= 15 * 1024 * 1024) {
      attachments = row.documents.filter(d => d.file).map(d => ({
        filename: d.name, path: pathMod.join(URGENT_PAYMENT_UPLOAD_ROOT, row.id, d.file), contentType: d.type || undefined,
      }));
    }
  }
  const same = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
  try {
    if (!decided) {
      /* Like a leave request: each approver gets their own mail with the
         Approve / Reject buttons, bound to their address. Everyone else —
         Accounts and the person who raised it — gets a copy without buttons,
         so nobody can approve their own request from the mail. */
      const deciders = approvers.filter(a => !same(a.email, requesterEmail));
      for (const a of deciders) {
        await mailer.sendMail({
          from: `"Lallubhai Amichand ERP" <${process.env.SMTP_USER}>`,
          to: a.email,
          subject,
          attachments,
          html: _leaveMailHtml({
            heading: 'Urgent Payment — Awaiting Your Approval',
            colour: '#dc2626',
            lead: `Hi <b>${esc(a.name)}</b>, <b>${esc(row.requested_by)}</b> has raised an urgent payment request.`,
            rows,
            actions: _decisionButtons(upActionUrl(row.id, 'Approved', a.email), upActionUrl(row.id, 'Rejected', a.email)),
            footer: 'Either button opens a page asking you to confirm — no login needed. You can also decide it under <b>Approvals → Urgent Payment</b> in the ERP.',
          }),
        });
        console.log('[email] urgent payment approval mail sent to:', a.email);
      }
      const copyTo = to.filter(e => !deciders.some(a => same(a.email, e)));
      const copyCc = cc.filter(e => !deciders.some(a => same(a.email, e)) && !copyTo.some(t => same(t, e)));
      if (!copyTo.length && copyCc.length) copyTo.push(copyCc.shift());
      if (copyTo.length) {
        await mailer.sendMail({
          from: `"Lallubhai Amichand ERP" <${process.env.SMTP_USER}>`,
          to: copyTo.join(', '),
          cc: copyCc.length ? copyCc.join(', ') : undefined,
          subject,
          attachments,
          html: _leaveMailHtml({
            heading: 'Urgent Payment Request',
            colour: '#64748b',
            lead: `<b>${esc(row.requested_by)}</b> has raised an urgent payment request. ${deciders.length ? `It is with <b>${deciders.map(a => esc(a.name)).join('</b> / <b>')}</b> for approval.` : 'It is waiting for approval under <b>Approvals → Urgent Payment</b> in the ERP.'}`,
            rows,
            footer: 'This copy is for records — the Approve/Reject buttons were sent to the approvers alone. You will be mailed once it is decided.',
          }),
        });
        console.log('[email] urgent payment copy (no buttons) sent to:', copyTo.join(', '), '| cc:', copyCc.join(', ') || '(none)');
      }
      return;
    }
    await mailer.sendMail({
      from: `"Lallubhai Amichand ERP" <${process.env.SMTP_USER}>`,
      to: to.join(', '),
      cc: cc.length ? cc.join(', ') : undefined,
      subject,
      attachments,
      html: _leaveMailHtml({
        heading: decided ? `Urgent Payment ${row.status}` : 'Urgent Payment Request',
        colour: decided ? (approved ? '#15803d' : '#b91c1c') : '#dc2626',
        lead: decided
          ? `The urgent payment request <b>${esc(row.id)}</b> raised by <b>${esc(row.requested_by)}</b> has been <b>${esc(String(row.status).toLowerCase())}</b> by <b>${esc(row.decided_by)}</b>.`
          : `<b>${esc(row.requested_by)}</b> has raised an urgent payment request. It is waiting for approval under <b>Approvals → Urgent Payment</b> in the ERP.`,
        rows,
        footer: decided
          ? (approved ? 'Accounts: please release this payment.' : 'Speak to the approver if this needs reconsidering.')
          : 'Sent to Accounts, with the approvers and the person who raised the request in CC.',
      }),
    });
    console.log('[email] urgent payment', stage, 'mail sent to:', to.join(', '), '| cc:', cc.join(', ') || '(none)');
  } catch (e) {
    console.error('[email] urgent payment mail failed:', e.message);
  }
}

app.get('/api/urgent-payments', requireAuth, async (req, res) => {
  try {
    await ensureSchema();
    const user = req.session.user;
    const admin = isAdminUser(user);
    /* ?status=pending (admins only) — the Approvals tab opens on the requests
       still waiting for a decision and used to download every request ever
       made just to hide the decided ones. It asks for those only when "Show
       decided requests too" is ticked. A requester always gets all of theirs. */
    const pendingOnly = admin && req.query.status === 'pending';
    let rows;
    if (USE_DB) {
      rows = admin
        ? await q(`SELECT * FROM urgent_payments${pendingOnly ? " WHERE status='pending'" : ''} ORDER BY created_at DESC`, [])
        : await q('SELECT * FROM urgent_payments WHERE requested_by_id=$1 ORDER BY created_at DESC', [user.id]);
    } else {
      const store = await readStore();
      rows = (store.urgentPayments || []).filter(r => (admin || r.requested_by_id === user.id) && (!pendingOnly || (r.status || 'pending') === 'pending'))
        .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    }
    return res.json(rows.map(upOut));
  } catch (e) { return res.status(500).json({ error: e.message }); }
});

app.post('/api/urgent-payments', requireAuth, async (req, res) => {
  try {
    await ensureSchema();
    const user = req.session.user;
    const b = req.body || {};
    const payee = String(b.payee || '').trim();
    const purpose = String(b.purpose || '').trim();
    const amount = toAmount(b.amount);
    const requiredBy = String(b.required_by || '').slice(0, 10);
    if (!payee) return res.status(400).json({ error: 'Pay To (party name) is required' });
    if (amount === null || amount <= 0) return res.status(400).json({ error: 'A valid amount is required' });
    if (!purpose) return res.status(400).json({ error: 'Purpose of payment is required' });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(requiredBy)) return res.status(400).json({ error: 'Required-by date is required' });
    const mode = URGENT_PAYMENT_MODES.includes(b.payment_mode) ? b.payment_mode : (String(b.payment_mode || '').trim() || 'NEFT / RTGS');
    let docs;
    try { docs = upDecodeDocuments(b.documents); }
    catch (e) { return res.status(400).json({ error: e.message }); }
    const row = {
      request_date: /^\d{4}-\d{2}-\d{2}$/.test(String(b.request_date || '')) ? String(b.request_date) : todayIST(),
      requested_by: user.name || user.email || '',
      requested_by_id: user.id,
      department: String(b.department || user.department || '').trim().slice(0, 128),
      payee: payee.slice(0, 255),
      amount,
      purpose,
      payment_mode: mode.slice(0, 32),
      required_by: requiredBy,
      reference_no: String(b.reference_no || '').trim().slice(0, 128),
      bank_details: String(b.bank_details || '').trim(),
      remarks: String(b.remarks || '').trim(),
      status: 'pending',
    };
    let id;
    if (USE_DB) {
      id = await withSeqId('urgent_payments', 'UP', 4, (nid) => pool.query(
        `INSERT INTO urgent_payments (id,request_date,requested_by,requested_by_id,department,payee,amount,purpose,payment_mode,required_by,reference_no,bank_details,remarks,status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [nid, row.request_date, row.requested_by, row.requested_by_id, row.department, row.payee, row.amount, row.purpose,
         row.payment_mode, row.required_by, row.reference_no, row.bank_details, row.remarks, row.status]));
    } else {
      const store = await readStore();
      store.urgentPayments = store.urgentPayments || [];
      let n = 0;
      for (const r of store.urgentPayments) { const t = String(r.id || '').replace(/^UP/, ''); if (/^\d+$/.test(t)) n = Math.max(n, +t); }
      id = 'UP' + String(n + 1).padStart(4, '0');
      store.urgentPayments.push({ ...row, id, created_at: new Date().toISOString() });
      await writeStore(store);
    }
    let documents = [];
    if (docs.length) {
      try {
        documents = await upWriteDocuments(id, docs);
        if (USE_DB) {
          await pool.query('UPDATE urgent_payments SET documents=$1 WHERE id=$2', [JSON.stringify(documents), id]);
        } else {
          const store = await readStore();
          const r = (store.urgentPayments || []).find(x => x.id === id);
          if (r) { r.documents = documents; await writeStore(store); }
        }
      } catch (e) {
        // The request itself is saved; a disk problem must not lose it. The
        // requester is told so they can send the bill by hand.
        console.error('[urgent-payment] could not store documents for', id, '—', e.message);
        documents = [];
      }
    }
    const saved = upOut({ ...row, id, documents, created_at: new Date() });
    // Mail attachments need the on-disk names; the API response does not carry them.
    const forMail = { ...saved, documents };
    // Fire-and-forget, like every other notification here: the request is
    // stored, and a slow SMTP must not make the requester wait or see a failure.
    (async () => {
      const rcpt = await urgentPaymentRecipients(user);
      await sendUrgentPaymentEmail({ ...rcpt, row: forMail, stage: 'raised' });
    })().catch((e) => console.error('[urgent-payment] mail failed:', e.message));
    return res.status(201).json({ ...saved, documentsFailed: docs.length > 0 && documents.length === 0 });
  } catch (e) { return res.status(500).json({ error: e.message }); }
});

// One supporting document, by position in the request's list. Admin/HOD or
// the requester only — the same people who can see the request at all.
app.get('/api/urgent-payments/:id/documents/:n', requireAuth, async (req, res) => {
  try {
    await ensureSchema();
    const user = req.session.user;
    const id = String(req.params.id || '');
    const n = parseInt(req.params.n, 10);
    if (!/^UP\d+$/.test(id) || !(n >= 0)) return res.status(400).json({ error: 'Bad request' });
    let row;
    if (USE_DB) row = (await q('SELECT * FROM urgent_payments WHERE id=$1', [id]))[0];
    else row = ((await readStore()).urgentPayments || []).find(r => r.id === id);
    if (!row) return res.status(404).json({ error: 'Request not found' });
    if (!isAdminUser(user) && row.requested_by_id !== user.id) return res.status(403).json({ error: 'Not your request' });
    const doc = upDocsOf(row)[n];
    if (!doc || !doc.file) return res.status(404).json({ error: 'Document not found' });
    const abs = pathMod.join(URGENT_PAYMENT_UPLOAD_ROOT, id, pathMod.basename(doc.file));
    return res.download(abs, doc.name, (err) => {
      if (err && !res.headersSent) res.status(404).json({ error: 'File is missing on the server' });
    });
  } catch (e) { return res.status(500).json({ error: e.message }); }
});

/* Records an Approved / Rejected on a still-pending request and mails
   everyone — shared by the Approvals tab and the buttons in the mail.
   Returns { saved } or { status, error, row }. */
async function decideUrgentPayment(id, decision, decidedBy, decisionNote) {
  let current;
  if (USE_DB) {
    current = (await q('SELECT * FROM urgent_payments WHERE id=$1', [id]))[0];
    if (!current) return { status: 404, error: 'Request not found' };
    if (current.status !== 'pending') return { status: 409, error: `Already ${current.status}`, row: current };
    // The status check above and this UPDATE used to be two separate
    // steps with nothing tying them together — two admins deciding the
    // same request within the same read window could both pass the check
    // and both write, so whichever UPDATE ran last silently won (a
    // Rejected could overwrite an already-mailed Approved, or vice versa).
    // Making the UPDATE itself conditional on status still being 'pending'
    // closes that window: only the first of the two can ever affect a row.
    const upd = await pool.query(
      `UPDATE urgent_payments SET status=$1, decided_by=$2, decided_at=NOW(), decision_note=$3 WHERE id=$4 AND status='pending'`,
      [decision, decidedBy, decisionNote, id]);
    current = (await q('SELECT * FROM urgent_payments WHERE id=$1', [id]))[0];
    if (!upd.rowCount) return { status: 409, error: 'This request was just decided by someone else', row: current };
  } else {
    const store = await readStore();
    current = (store.urgentPayments || []).find(r => r.id === id);
    if (!current) return { status: 404, error: 'Request not found' };
    if (current.status !== 'pending') return { status: 409, error: `Already ${current.status}`, row: current };
    Object.assign(current, { status: decision, decided_by: decidedBy, decided_at: new Date().toISOString(), decision_note: decisionNote });
    await writeStore(store);
  }
  const saved = upOut(current);
  (async () => {
    let requester = null;
    try { requester = ((await readStore()).users || []).find(u => u.id === saved.requested_by_id) || null; } catch {}
    const rcpt = await urgentPaymentRecipients(requester);
    await sendUrgentPaymentEmail({ ...rcpt, row: saved, stage: 'decided' });
  })().catch((e) => console.error('[urgent-payment] decision mail failed:', e.message));
  return { saved };
}

app.patch('/api/urgent-payments', requireAuth, async (req, res) => {
  try {
    await ensureSchema();
    const user = req.session.user;
    if (!isAdminUser(user)) return res.status(403).json({ error: 'Only Admin/HOD can decide an urgent payment' });
    const { id, status, note } = req.body || {};
    if (!id) return res.status(400).json({ error: 'id required' });
    const decision = /^approved$/i.test(status) ? 'Approved' : /^rejected$/i.test(status) ? 'Rejected' : null;
    if (!decision) return res.status(400).json({ error: 'status must be Approved or Rejected' });
    const out = await decideUrgentPayment(id, decision, user.name || user.email || '', String(note || '').trim());
    if (out.error) return res.status(out.status).json({ error: out.error });
    return res.json(out.saved);
  } catch (e) { return res.status(500).json({ error: e.message }); }
});

/* ── Deciding an urgent payment from the email ────────────────────────────────
   Same shape as /leave-action: outside requireAuth (the signed token is the
   authorisation), GET only shows a confirm page, POST decides. The token is
   bound to the approver's address, and that address must still be one of the
   approvers (urgent_payment_mail_cc) when it is used. */
async function _upForToken(token) {
  const claim = readLeaveToken(token);
  if (!claim || !String(claim.id).startsWith(UP_TOKEN_NS)) {
    return { error: 'This link is not valid. It may have been altered in transit — open Approvals → Urgent Payment in the ERP instead.' };
  }
  const id = claim.id.slice(UP_TOKEN_NS.length);
  let row;
  if (USE_DB) row = (await q('SELECT * FROM urgent_payments WHERE id=$1', [id]).catch(() => []))[0];
  else row = ((await readStore()).urgentPayments || []).find(r => r.id === id);
  if (!row) return { error: 'That urgent payment request no longer exists.' };
  const { approvers } = await urgentPaymentRecipients(null);
  const approver = approvers.find(a => a.email.toLowerCase() === String(claim.email || '').toLowerCase());
  if (!approver) return { error: 'This link belongs to someone who is no longer an urgent-payment approver.' };
  return { claim, row: upOut(row), approver };
}

const _upRows = (row) => [
  ['Request No.', row.id],
  ['Requested By', row.requested_by + (row.department ? ` (${row.department})` : '')],
  ['Pay To', row.payee],
  ['Amount', '₹' + Number(row.amount || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })],
  ['Purpose', row.purpose],
  ['Required By', row.required_by],
];

const _upAlreadyPage = (row) => _leaveActionPage({
  title: 'Already decided', tone: 'plain',
  lead: `This request was already marked <b>${escHtml(row.status)}</b>${row.decided_by ? ' by ' + escHtml(row.decided_by) : ''}. Nothing more to do.`,
  rows: _upRows(row),
});

app.get('/up-action', async (req, res) => {
  try {
    await ensureSchema();
    const { error, claim, row } = await _upForToken(req.query.t);
    if (error) return res.status(400).send(_leaveActionPage({ title: 'Link not usable', tone: 'bad', lead: escHtml(error) }));
    if (row.status !== 'pending') return res.send(_upAlreadyPage(row));
    const good = /^approved$/i.test(claim.decision);
    const other = good ? 'Rejected' : 'Approved';
    res.send(_leaveActionPage({
      title: good ? `Approve ${row.id}?` : `Reject ${row.id}?`,
      tone: good ? 'good' : 'bad',
      lead: `You are about to mark <b>${escHtml(row.requested_by)}</b>'s urgent payment request as <b>${escHtml(claim.decision)}</b>.`,
      rows: _upRows(row),
      form: `<form method="POST" action="/up-action">
               <input type="hidden" name="t" value="${escHtml(String(req.query.t))}">
               <button type="submit">Yes, ${good ? 'approve' : 'reject'} it</button>
             </form>`,
      note: `Meant to do the opposite? <a href="/up-action?t=${encodeURIComponent(leaveTokenFor(UP_TOKEN_NS + row.id, other, claim.email))}">Switch to ${other}</a>.`,
    }));
  } catch (e) {
    res.status(500).send(_leaveActionPage({ title: 'Something went wrong', tone: 'bad', lead: escHtml(e.message) }));
  }
});

app.post('/up-action', async (req, res) => {
  try {
    await ensureSchema();
    const { error, claim, row, approver } = await _upForToken(req.body?.t);
    if (error) return res.status(400).send(_leaveActionPage({ title: 'Link not usable', tone: 'bad', lead: escHtml(error) }));
    if (row.status !== 'pending') return res.send(_upAlreadyPage(row));
    const status = /^approved$/i.test(claim.decision) ? 'Approved' : 'Rejected';
    const out = await decideUrgentPayment(row.id, status, approver.name, '');
    if (out.error) return res.send(_upAlreadyPage(out.row ? upOut(out.row) : row));
    const good = status === 'Approved';
    res.send(_leaveActionPage({
      title: good ? 'Approved' : 'Rejected',
      tone: good ? 'good' : 'bad',
      lead: `Urgent payment <b>${escHtml(row.id)}</b> has been marked <b>${status.toLowerCase()}</b>. Accounts and <b>${escHtml(row.requested_by)}</b> have been emailed.`,
      rows: _upRows(row),
      note: 'You can close this tab.',
    }));
  } catch (e) {
    res.status(500).send(_leaveActionPage({ title: 'Could not record the decision', tone: 'bad', lead: escHtml(e.message) }));
  }
});

// ── Announcements ─────────────────────────────────────────────────────────────

/* ── Retail Dashboard (branch expense tracker) ─────────────────────────────
   "same dashboard erp mai add kro retail head mai" — the branch expense
   tracker that used to be a standalone Google Apps Script (see
   docs/RETAIL_DASHBOARD.md for that script's shape) rebuilt as a page inside
   the ERP, the same way HRMS was. Every branch expense is logged here —
   date, branch, item, category, amount, how it was paid — and the dashboard
   summarises them by month, branch, category and payment mode.

   Simplifications versus the original script, on purpose:
   - No separate "Cheque Information" sheet/matching logic. A cheque payment
     just carries its cheque date/number/amount on the expense row itself —
     the original's separate sheet only ever duplicated that.
   - Month grouping comes from `entry_date` (YYYY-MM), not a second
     hand-picked "MonthYear" field.
   - No monthly email/WhatsApp report automation and no page password —
     access is the same Users → Access permission ('retail-dashboard') every
     other module uses, which is a stronger gate than a shared password
     baked into the sheet ever was. Add mail automation later if wanted.
   - Categories/items/branches are master lists in app_config, editable from
     the page — same readAuthority/writeAuthority pattern as the payment
     tracker's limit/approvers above. Branch list starts empty; add the real
     branches from the page (the original's seed list was generic placeholder
     city names, not this company's actual branches). */
const RETAIL_EXPENSE_PAYMENT_TYPES = ['Cash', 'Credit Card', 'Debit Card', 'UPI', 'Bank Transfer', 'Cheque'];
const DEFAULT_RETAIL_EXPENSE_CATEGORIES = [
  'Office Expense', 'Stationery', 'Repair & Maintenance', 'Food & Dining', 'Transportation', 'Shopping', 'Entertainment',
  'Bills & Utilities', 'Healthcare', 'Travel', 'Education', 'Gifts & Donations', 'Investments', 'Income', 'Other', 'House Keeping',
];
const DEFAULT_RETAIL_EXPENSE_ITEMS = ['Office Supplies', 'Team Lunch', 'Internet Bill', 'Taxi Fare'];
const DEFAULT_RETAIL_EXPENSE_BRANCHES = ['Satellite', 'Bopal'];

const RETAIL_EXPENSE_UPLOAD_ROOT = pathMod.join(__dirname, 'uploads', 'retail-expenses');
const RETAIL_EXPENSE_INVOICE_BYTES = 4 * 1024 * 1024;
const RETAIL_EXPENSE_INVOICE_TYPES = { 'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };

let _rdTableReady = false;
async function _rdEnsureTable() {
  if (!USE_DB || _rdTableReady) return;
  await pool.query(`CREATE TABLE IF NOT EXISTS retail_expenses (
    id VARCHAR(16) PRIMARY KEY, entry_date DATE DEFAULT NULL, branch_name VARCHAR(100) DEFAULT '',
    person_name VARCHAR(150) DEFAULT '', item_name VARCHAR(150) DEFAULT '', category VARCHAR(100) DEFAULT '',
    amount DECIMAL(15,2) NOT NULL DEFAULT 0, payment_type VARCHAR(32) DEFAULT '',
    cheque_date DATE DEFAULT NULL, cheque_no VARCHAR(64) DEFAULT '', cheque_amount DECIMAL(15,2) DEFAULT NULL,
    invoice_file VARCHAR(255) DEFAULT '', invoice_name VARCHAR(255) DEFAULT '', note TEXT DEFAULT NULL,
    created_by VARCHAR(255) DEFAULT '', created_by_id VARCHAR(16) DEFAULT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  _rdTableReady = true;
}

// Prod stored an empty branch list before the Satellite/Bopal seed existed, and
// readAuthority only seeds a missing key — so treat an empty list as unseeded too.
async function _rdBranches() {
  const list = await readAuthority('retail_expense_branches', DEFAULT_RETAIL_EXPENSE_BRANCHES);
  if (list.length) return list;
  await writeAuthority('retail_expense_branches', DEFAULT_RETAIL_EXPENSE_BRANCHES).catch(() => {});
  return [...DEFAULT_RETAIL_EXPENSE_BRANCHES];
}

async function _rdConfig() {
  const [categories, items, branches] = await Promise.all([
    readAuthority('retail_expense_categories', DEFAULT_RETAIL_EXPENSE_CATEGORIES),
    readAuthority('retail_expense_items', DEFAULT_RETAIL_EXPENSE_ITEMS),
    _rdBranches(),
  ]);
  return { categories, items, branches, paymentTypes: RETAIL_EXPENSE_PAYMENT_TYPES };
}

const _rdConfigKey = { category: 'retail_expense_categories', item: 'retail_expense_items', branch: 'retail_expense_branches' };
async function _rdAddConfig(type, value) {
  const key = _rdConfigKey[type];
  if (!key) throw Object.assign(new Error('Unknown list'), { status: 400 });
  const clean = String(value || '').trim();
  if (!clean) throw Object.assign(new Error('Enter a value'), { status: 400 });
  const seed = type === 'category' ? DEFAULT_RETAIL_EXPENSE_CATEGORIES : type === 'item' ? DEFAULT_RETAIL_EXPENSE_ITEMS : DEFAULT_RETAIL_EXPENSE_BRANCHES;
  const list = type === 'branch' ? await _rdBranches() : await readAuthority(key, seed);
  if (list.some((v) => String(v).toLowerCase() === clean.toLowerCase())) throw Object.assign(new Error('Already in the list'), { status: 409 });
  list.push(clean);
  await writeAuthority(key, list);
  return list;
}

function rdOut(r) {
  const d = (v) => (v instanceof Date ? v.toISOString().slice(0, 10) : (v ? String(v).slice(0, 10) : ''));
  return {
    id: r.id, entry_date: d(r.entry_date), branch_name: r.branch_name || '', person_name: r.person_name || '',
    item_name: r.item_name || '', category: r.category || '', amount: Number(r.amount || 0), payment_type: r.payment_type || '',
    cheque_date: d(r.cheque_date), cheque_no: r.cheque_no || '', cheque_amount: r.cheque_amount != null ? Number(r.cheque_amount) : null,
    invoice_name: r.invoice_name || '', has_invoice: !!r.invoice_file, note: r.note || '',
    created_by: r.created_by || '', created_at: r.created_at || null,
  };
}

async function _rdAllRows() {
  await _rdEnsureTable();
  if (USE_DB) return q('SELECT * FROM retail_expenses ORDER BY entry_date DESC, created_at DESC', []);
  return ((await readStore()).retailExpenses || []).slice().sort((a, b) => String(b.entry_date).localeCompare(String(a.entry_date)) || String(b.created_at).localeCompare(String(a.created_at)));
}

async function _rdRemoveConfig(type, value) {
  const key = _rdConfigKey[type];
  if (!key) throw Object.assign(new Error('Unknown list'), { status: 400 });
  const target = String(value || '').trim().toLowerCase();
  const seed = type === 'category' ? DEFAULT_RETAIL_EXPENSE_CATEGORIES : type === 'item' ? DEFAULT_RETAIL_EXPENSE_ITEMS : DEFAULT_RETAIL_EXPENSE_BRANCHES;
  const list = await readAuthority(key, seed);
  const next = list.filter((v) => String(v).trim().toLowerCase() !== target);
  if (next.length === list.length) throw Object.assign(new Error('Not in the list'), { status: 404 });
  await writeAuthority(key, next);
  return next;
}

app.get('/api/retail-dashboard/config', requireAuth, requireAdminOrPage('retail-dashboard'), async (req, res) => {
  try { await ensureSchema(); return res.json({ ...(await _rdConfig()), canDelete: _rdCanDelete(req.session.user) }); }
  catch (e) { return res.status(500).json({ error: e.message }); }
});

app.post('/api/retail-dashboard/config', requireAuth, requireAdminOrPage('retail-dashboard'), async (req, res) => {
  try {
    await ensureSchema();
    const { type, value } = req.body || {};
    const list = await _rdAddConfig(String(type || ''), value);
    return res.status(201).json({ list });
  } catch (e) { return res.status(e.status || 500).json({ error: e.message }); }
});

app.delete('/api/retail-dashboard/config', requireAuth, requireAdminOrPage('retail-dashboard'), async (req, res) => {
  try {
    await ensureSchema();
    const { type, value } = req.query || {};
    const list = await _rdRemoveConfig(String(type || ''), value);
    return res.json({ list });
  } catch (e) { return res.status(e.status || 500).json({ error: e.message }); }
});

app.get('/api/retail-dashboard/expenses', requireAuth, requireAdminOrPage('retail-dashboard'), async (req, res) => {
  try {
    await ensureSchema();
    const { month, branch, category } = req.query || {};
    let rows = (await _rdAllRows()).map(rdOut);
    if (month) rows = rows.filter((r) => r.entry_date.slice(0, 7) === month);
    if (branch) rows = rows.filter((r) => r.branch_name === branch);
    if (category) rows = rows.filter((r) => r.category === category);
    const total = rows.reduce((n, r) => n + r.amount, 0);
    return res.json({ rows, total });
  } catch (e) { return res.status(500).json({ error: e.message }); }
});

app.post('/api/retail-dashboard/expenses', requireAuth, requireAdminOrPage('retail-dashboard'), async (req, res) => {
  try {
    await ensureSchema(); await _rdEnsureTable();
    const user = req.session.user;
    const b = req.body || {};
    const amount = toAmount(b.amount);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(b.entry_date || ''))) return res.status(400).json({ error: 'A valid date is required' });
    if (!String(b.itemName || '').trim()) return res.status(400).json({ error: 'Item is required' });
    if (!String(b.category || '').trim()) return res.status(400).json({ error: 'Category is required' });
    if (amount === null || amount <= 0) return res.status(400).json({ error: 'A valid amount is required' });
    if (!RETAIL_EXPENSE_PAYMENT_TYPES.includes(b.paymentType)) return res.status(400).json({ error: 'A valid payment type is required' });

    let invoiceFile = '', invoiceName = '';
    if (b.invoice && b.invoice.dataUrl) {
      const name = String(b.invoice.name || 'invoice').replace(/[\\/]+/g, '_').slice(0, 120);
      const parsed = _parseAnyDataUrl(b.invoice.dataUrl);
      if (!parsed) return res.status(400).json({ error: `Could not read "${name}"` });
      const ext = RETAIL_EXPENSE_INVOICE_TYPES[parsed.mimeType];
      if (!ext) return res.status(400).json({ error: `"${name}": only PDF, JPG, PNG and WEBP files are accepted` });
      if (parsed.buffer.length > RETAIL_EXPENSE_INVOICE_BYTES) return res.status(400).json({ error: `"${name}" is over 4 MB` });
      invoiceName = name;
      invoiceFile = `invoice.${ext}`;
      req._rdInvoiceBuffer = parsed.buffer; // stashed until the id is minted below
    }

    const row = {
      entry_date: b.entry_date, branch_name: String(b.branchName || '').trim().slice(0, 100),
      person_name: String(b.personName || '').trim().slice(0, 150), item_name: String(b.itemName).trim().slice(0, 150),
      category: String(b.category).trim().slice(0, 100), amount, payment_type: b.paymentType,
      cheque_date: b.paymentType === 'Cheque' && /^\d{4}-\d{2}-\d{2}$/.test(String(b.chequeDate || '')) ? b.chequeDate : null,
      cheque_no: b.paymentType === 'Cheque' ? String(b.chequeNo || '').trim().slice(0, 64) : '',
      cheque_amount: b.paymentType === 'Cheque' ? toAmount(b.chequeAmount) : null,
      invoice_file: invoiceFile, invoice_name: invoiceName, note: String(b.note || '').trim(),
      created_by: user.name || user.email || '', created_by_id: user.id,
    };
    let id;
    if (USE_DB) {
      id = await withSeqId('retail_expenses', 'RE', 4, (nid) => pool.query(
        `INSERT INTO retail_expenses (id,entry_date,branch_name,person_name,item_name,category,amount,payment_type,cheque_date,cheque_no,cheque_amount,invoice_file,invoice_name,note,created_by,created_by_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
        [nid, row.entry_date, row.branch_name, row.person_name, row.item_name, row.category, row.amount, row.payment_type,
          row.cheque_date, row.cheque_no, row.cheque_amount, row.invoice_file, row.invoice_name, row.note, row.created_by, row.created_by_id]));
    } else {
      const store = await readStore();
      store.retailExpenses = store.retailExpenses || [];
      let n = 0;
      for (const r of store.retailExpenses) { const t = String(r.id || '').replace(/^RE/, ''); if (/^\d+$/.test(t)) n = Math.max(n, +t); }
      id = 'RE' + String(n + 1).padStart(4, '0');
      store.retailExpenses.push({ ...row, id, created_at: new Date().toISOString() });
      await writeStore(store);
    }
    if (req._rdInvoiceBuffer) {
      const dir = pathMod.join(RETAIL_EXPENSE_UPLOAD_ROOT, id);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(pathMod.join(dir, invoiceFile), req._rdInvoiceBuffer);
    }
    return res.status(201).json(rdOut({ ...row, id, created_at: new Date() }));
  } catch (e) { return res.status(500).json({ error: e.message }); }
});

app.get('/api/retail-dashboard/expenses/:id/invoice', requireAuth, requireAdminOrPage('retail-dashboard'), async (req, res) => {
  try {
    await ensureSchema();
    const id = String(req.params.id || '');
    if (!/^RE\d+$/.test(id)) return res.status(400).json({ error: 'Bad request' });
    let row;
    if (USE_DB) row = (await q('SELECT * FROM retail_expenses WHERE id=$1', [id]))[0];
    else row = ((await readStore()).retailExpenses || []).find((r) => r.id === id);
    if (!row || !row.invoice_file) return res.status(404).json({ error: 'No invoice on this entry' });
    const abs = pathMod.join(RETAIL_EXPENSE_UPLOAD_ROOT, id, pathMod.basename(row.invoice_file));
    return res.download(abs, row.invoice_name || row.invoice_file, (err) => {
      if (err && !res.headersSent) res.status(404).json({ error: 'File is missing on the server' });
    });
  } catch (e) { return res.status(500).json({ error: e.message }); }
});

// ── Delete + deleted log, month-wise settlement (Saloni ma'am, 30 Nov 2026) ──
// "Satellite me ek expense voucher galti se daal diya … delete ka option
// chahiye, lekin jo bhi delete ho uska log chahiye" — only an Admin or
// Archana (HR/admin, matched by name like the Hiring FMS defaults) may
// delete, a reason is required, and the whole row is copied into
// retail_expense_deleted before it goes.
// "Har mahine ka total, uske saamne settlement — maine October ka cheque de
// diya" — the branch spends through the month and gets one cheque at month
// end; a settlement row per branch + month records that cheque.
// Settling a month is Accounts' work too (Sushil ji, 4 Dec 2026: "pending ki
// jagah settlement ka button do") — Admin, Archana, or anyone in Accounts.
function _rdCanSettle(user) {
  if (!user) return false;
  return _rdCanDelete(user) || /account/i.test(String(user.department || ''));
}
function _rdCanDelete(user) {
  if (!user) return false;
  if (isAdminUser(user)) return true;
  return String(user.name || '').toLowerCase().split(/\s+/).includes('archana');
}
let _rdExtraReady = false;
async function _rdEnsureExtraTables() {
  if (!USE_DB || _rdExtraReady) return;
  await pool.query(`CREATE TABLE IF NOT EXISTS retail_expense_deleted (
    id VARCHAR(16) NOT NULL, row_json TEXT, reason VARCHAR(500) DEFAULT '',
    deleted_by VARCHAR(255) DEFAULT '', deleted_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    KEY (deleted_at)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  await pool.query(`CREATE TABLE IF NOT EXISTS retail_expense_settlements (
    branch_name VARCHAR(100) NOT NULL, month CHAR(7) NOT NULL,
    total DECIMAL(15,2) NOT NULL DEFAULT 0, cheque_no VARCHAR(64) DEFAULT '', cheque_date DATE DEFAULT NULL,
    cheque_amount DECIMAL(15,2) DEFAULT NULL, note VARCHAR(500) DEFAULT '',
    settled_by VARCHAR(255) DEFAULT '', settled_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (branch_name, month)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  _rdExtraReady = true;
}

app.delete('/api/retail-dashboard/expenses/:id', requireAuth, requireAdminOrPage('retail-dashboard'), async (req, res) => {
  try {
    await ensureSchema(); await _rdEnsureTable(); await _rdEnsureExtraTables();
    const user = req.session.user;
    if (!_rdCanDelete(user)) return res.status(403).json({ error: 'Only an Admin or Archana can delete an expense' });
    const id = String(req.params.id || '');
    if (!/^RE\d+$/.test(id)) return res.status(400).json({ error: 'Bad request' });
    const reason = String(req.body?.reason || '').trim().slice(0, 500);
    if (!reason) return res.status(400).json({ error: 'Write why it is being deleted' });
    const by = user.name || user.email || '';
    let row;
    if (USE_DB) {
      row = (await q('SELECT * FROM retail_expenses WHERE id=$1', [id]))[0];
      if (!row) return res.status(404).json({ error: 'Expense not found' });
      await q('INSERT INTO retail_expense_deleted (id,row_json,reason,deleted_by) VALUES ($1,$2,$3,$4)', [id, JSON.stringify(rdOut(row)), reason, by]);
      await q('DELETE FROM retail_expenses WHERE id=$1', [id]);
    } else {
      const store = await readStore();
      const list = store.retailExpenses || [];
      row = list.find((r) => r.id === id);
      if (!row) return res.status(404).json({ error: 'Expense not found' });
      store.retailExpenses = list.filter((r) => r.id !== id);
      store.retailExpenseDeleted = store.retailExpenseDeleted || [];
      store.retailExpenseDeleted.push({ id, row_json: JSON.stringify(rdOut(row)), reason, deleted_by: by, deleted_at: new Date().toISOString() });
      await writeStore(store);
    }
    console.log('[retail-dashboard] expense', id, 'deleted by', by, '-', reason);
    return res.json({ success: true });
  } catch (e) { return res.status(500).json({ error: e.message }); }
});

app.get('/api/retail-dashboard/deleted', requireAuth, requireAdminOrPage('retail-dashboard'), async (req, res) => {
  try {
    await ensureSchema(); await _rdEnsureExtraTables();
    if (!_rdCanDelete(req.session.user)) return res.status(403).json({ error: 'Forbidden' });
    const rows = USE_DB
      ? await q('SELECT * FROM retail_expense_deleted ORDER BY deleted_at DESC', [])
      : ((await readStore()).retailExpenseDeleted || []).slice().reverse();
    return res.json(rows.map((r) => {
      let row = {}; try { row = JSON.parse(r.row_json || '{}'); } catch { /* keep blank */ }
      return { id: r.id, reason: r.reason || '', deleted_by: r.deleted_by || '', deleted_at: r.deleted_at, row };
    }));
  } catch (e) { return res.status(500).json({ error: e.message }); }
});

// Month × branch totals with their settlement (if any), newest month first.
app.get('/api/retail-dashboard/settlements', requireAuth, requireAdminOrPage('retail-dashboard'), async (req, res) => {
  try {
    await ensureSchema(); await _rdEnsureExtraTables();
    const totals = new Map();
    for (const r of (await _rdAllRows()).map(rdOut)) {
      const month = r.entry_date.slice(0, 7);
      if (!month) continue;
      const k = (r.branch_name || '') + '|' + month;
      const t = totals.get(k) || { branch_name: r.branch_name || '', month, total: 0, count: 0 };
      t.total += r.amount; t.count += 1;
      totals.set(k, t);
    }
    const settled = USE_DB
      ? await q('SELECT * FROM retail_expense_settlements', [])
      : ((await readStore()).retailExpenseSettlements || []);
    const d = (v) => (v instanceof Date ? v.toISOString().slice(0, 10) : (v ? String(v).slice(0, 10) : ''));
    for (const s of settled) {
      const k = s.branch_name + '|' + s.month;
      const t = totals.get(k) || { branch_name: s.branch_name, month: s.month, total: 0, count: 0 };
      t.settlement = { total: Number(s.total || 0), cheque_no: s.cheque_no || '', cheque_date: d(s.cheque_date),
        cheque_amount: s.cheque_amount != null ? Number(s.cheque_amount) : null, note: s.note || '', settled_by: s.settled_by || '', settled_at: s.settled_at };
      totals.set(k, t);
    }
    const rows = [...totals.values()].sort((a, b) => b.month.localeCompare(a.month) || a.branch_name.localeCompare(b.branch_name));
    return res.json({ rows, canSettle: _rdCanSettle(req.session.user) });
  } catch (e) { return res.status(500).json({ error: e.message }); }
});

app.post('/api/retail-dashboard/settlements', requireAuth, requireAdminOrPage('retail-dashboard'), async (req, res) => {
  try {
    await ensureSchema(); await _rdEnsureExtraTables();
    const user = req.session.user;
    if (!_rdCanSettle(user)) return res.status(403).json({ error: 'Only Accounts or an Admin can settle a month' });
    const b = req.body || {};
    const branch = String(b.branch || '').trim().slice(0, 100);
    const month = String(b.month || '');
    if (!/^\d{4}-\d{2}$/.test(month)) return res.status(400).json({ error: 'Pick a month' });
    const chequeNo = String(b.chequeNo || '').trim().slice(0, 64);
    const chequeDate = /^\d{4}-\d{2}-\d{2}$/.test(String(b.chequeDate || '')) ? b.chequeDate : null;
    if (!chequeNo && !String(b.note || '').trim()) return res.status(400).json({ error: 'Enter the cheque number (or a note on how it was paid)' });
    const amount = b.chequeAmount === '' || b.chequeAmount == null ? null : toAmount(b.chequeAmount);
    const total = (await _rdAllRows()).map(rdOut).filter((r) => (r.branch_name || '') === branch && r.entry_date.slice(0, 7) === month).reduce((n, r) => n + r.amount, 0);
    const row = { branch_name: branch, month, total, cheque_no: chequeNo, cheque_date: chequeDate, cheque_amount: amount,
      note: String(b.note || '').trim().slice(0, 500), settled_by: user.name || user.email || '' };
    if (USE_DB) {
      await q(`INSERT INTO retail_expense_settlements (branch_name,month,total,cheque_no,cheque_date,cheque_amount,note,settled_by)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
               ON DUPLICATE KEY UPDATE total=VALUES(total), cheque_no=VALUES(cheque_no), cheque_date=VALUES(cheque_date),
                 cheque_amount=VALUES(cheque_amount), note=VALUES(note), settled_by=VALUES(settled_by), settled_at=CURRENT_TIMESTAMP`,
        [row.branch_name, row.month, row.total, row.cheque_no, row.cheque_date, row.cheque_amount, row.note, row.settled_by]);
    } else {
      const store = await readStore();
      store.retailExpenseSettlements = (store.retailExpenseSettlements || []).filter((s) => !(s.branch_name === branch && s.month === month));
      store.retailExpenseSettlements.push({ ...row, settled_at: new Date().toISOString() });
      await writeStore(store);
    }
    return res.json({ success: true });
  } catch (e) { return res.status(500).json({ error: e.message }); }
});

app.delete('/api/retail-dashboard/settlements', requireAuth, requireAdmin, async (req, res) => {
  try {
    await ensureSchema(); await _rdEnsureExtraTables();
    const branch = String(req.body?.branch || ''), month = String(req.body?.month || '');
    if (USE_DB) await q('DELETE FROM retail_expense_settlements WHERE branch_name=$1 AND month=$2', [branch, month]);
    else {
      const store = await readStore();
      store.retailExpenseSettlements = (store.retailExpenseSettlements || []).filter((s) => !(s.branch_name === branch && s.month === month));
      await writeStore(store);
    }
    return res.json({ success: true });
  } catch (e) { return res.status(500).json({ error: e.message }); }
});

// Dashboard aggregates — reduced in JS over however many months are asked
// for, the same read-the-whole-sheet-and-reduce approach the original script
// used; retail's expense volume never gets close to where that would matter.
app.get('/api/retail-dashboard/summary', requireAuth, requireAdminOrPage('retail-dashboard'), async (req, res) => {
  try {
    await ensureSchema();
    const months = Math.min(24, Math.max(1, parseInt(req.query.months, 10) || 12));
    const rows = (await _rdAllRows()).map(rdOut).filter((r) => r.entry_date);

    const now = new Date();
    const monthKeys = [];
    for (let i = months - 1; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      monthKeys.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`);
    }
    const inWindow = rows.filter((r) => monthKeys.includes(r.entry_date.slice(0, 7)));

    const bucket = (list, keyFn) => {
      const m = new Map();
      for (const r of list) { const k = keyFn(r) || 'Unspecified'; m.set(k, (m.get(k) || 0) + r.amount); }
      return [...m.entries()].map(([name, total]) => ({ name, total })).sort((a, b) => b.total - a.total);
    };

    const monthly = monthKeys.map((k) => {
      const list = rows.filter((r) => r.entry_date.slice(0, 7) === k);
      return { month: k, total: list.reduce((n, r) => n + r.amount, 0), count: list.length };
    });

    const thisMonthKey = monthKeys[monthKeys.length - 1];
    const lastMonthKey = monthKeys[monthKeys.length - 2] || '';
    const thisMonth = monthly[monthly.length - 1] || { total: 0, count: 0 };
    const lastMonth = monthly[monthly.length - 2] || { total: 0, count: 0 };
    const byCategory = bucket(inWindow, (r) => r.category).slice(0, 8);
    const byBranch = bucket(inWindow, (r) => r.branch_name).slice(0, 8);
    const byPaymentType = bucket(inWindow, (r) => r.payment_type);

    return res.json({
      monthly, byCategory, byBranch, byPaymentType,
      kpis: {
        thisMonthTotal: thisMonth.total, thisMonthCount: thisMonth.count, thisMonthKey,
        lastMonthTotal: lastMonth.total, lastMonthKey,
        windowTotal: inWindow.reduce((n, r) => n + r.amount, 0), windowCount: inWindow.length,
        topCategory: byCategory[0]?.name || '—', topBranch: byBranch[0]?.name || '—',
      },
    });
  } catch (e) { return res.status(500).json({ error: e.message }); }
});

/* ── Monthly Expense Report mail ─────────────────────────────────────────────
   On the 5th of every month, one mail per retail branch with the previous
   month's expenses — the "Monthly Expense Report - <Branch> - <Mon-YYYY>"
   the old Expense Tracker sheet used to send, now off the ERP's own entries.
   Recipients live in app_config (retail_report_to / retail_report_cc) so a
   change of inbox is not a code change. */
const RETAIL_REPORT_DAY = 5;
const RETAIL_REPORT_HOUR = 10; // IST — the old sheet's mail went out mid-morning
const DEFAULT_RETAIL_REPORT_TO = ['factory@laltd.in'];
const DEFAULT_RETAIL_REPORT_CC = ['accounts@laltd.in', 'retail@laltd.in', 'salonianchan@laltd.in'];
const _MONTH_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// '2026-09' → 'Sep-2026'
const _rrMonthLabel = (key) => `${_MONTH_ABBR[+key.slice(5, 7) - 1]}-${key.slice(0, 4)}`;
// The month before the IST date `iso` ('2026-10-05' → '2026-09').
function _rrPrevMonthKey(iso) {
  let y = +iso.slice(0, 4), m = +iso.slice(5, 7) - 1;
  if (m === 0) { m = 12; y--; }
  return `${y}-${String(m).padStart(2, '0')}`;
}

function _rrHtml(branch, monthKey, rows) {
  const e = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const money = (n) => `₹${Number(n || 0).toFixed(2)}`;
  const label = _rrMonthLabel(monthKey);
  const total = rows.reduce((n, r) => n + r.amount, 0);
  const th = 'padding:6px 10px;color:#9ca3af;font-weight:600;text-align:left;';
  const td = 'padding:6px 10px;border:1px solid #111;';
  const body = rows.length
    ? rows.map((r) => `<tr>
        <td style="${td}">${e(r.entry_date)}</td><td style="${td}">${e(r.person_name)}</td><td style="${td}">${e(r.item_name)}</td>
        <td style="${td}">${e(r.category)}</td><td style="${td}">${money(r.amount)}</td><td style="${td}">${e(r.payment_type)}</td></tr>`).join('')
    : `<tr><td colspan="6" style="${td}text-align:center;color:#6b7280;">No expenses recorded for ${e(label)}.</td></tr>`;
  return `<div style="font-family:Arial,sans-serif;color:#111;max-width:860px;">
    <h1 style="font-size:24px;margin:0 0 12px;">Monthly Expense Report</h1>
    <h2 style="font-size:19px;margin:0 0 12px;">${e(branch)} - ${e(label)}</h2>
    <p style="margin:0 0 10px;">Branch: ${e(branch)}</p>
    <p style="margin:0 0 10px;">Please find below the expense details for ${e(label)}:</p>
    <table style="border-collapse:collapse;font-size:13px;width:100%;">
      <thead><tr><th style="${th}">Date</th><th style="${th}">Person</th><th style="${th}">Item</th><th style="${th}">Category</th><th style="${th}">Amount (₹)</th><th style="${th}">Payment Type</th></tr></thead>
      <tbody>${body}
        <tr><td colspan="4" style="${td}font-weight:700;">Total</td><td style="${td}font-weight:700;">${money(total)}</td><td style="${td}"></td></tr>
      </tbody>
    </table>
    <p style="margin:12px 0 6px;">Total Expenses: ${money(total)}</p>
    <p style="margin:0 0 6px;">This is an automated email sent from the Lallubhai Amichand ERP.</p>
  </div>`;
}

/* Sends the month's report for each branch — every branch on the master list
   (a quiet month still gets its "no expenses" mail) plus any other branch name
   that turns up on that month's entries, so nothing is silently left out.
   `onlyBranch` narrows it to one. Returns [{ branch, count, total }]. */
async function sendRetailMonthlyReports(monthKey, onlyBranch = '') {
  const mailer = getMailer();
  if (!mailer) throw new Error('SMTP is not configured on this server');
  const [to, cc, branches] = await Promise.all([
    readAuthority('retail_report_to', DEFAULT_RETAIL_REPORT_TO),
    readAuthority('retail_report_cc', DEFAULT_RETAIL_REPORT_CC),
    _rdBranches(),
  ]);
  const rows = (await _rdAllRows()).map(rdOut).filter((r) => r.entry_date.slice(0, 7) === monthKey);
  const names = [...branches];
  for (const r of rows) {
    const b = r.branch_name || 'Unspecified';
    if (!names.some((n) => n.toLowerCase() === b.toLowerCase())) names.push(b);
  }
  const sent = [];
  for (const branch of names) {
    if (onlyBranch && branch.toLowerCase() !== onlyBranch.toLowerCase()) continue;
    const list = rows
      .filter((r) => (r.branch_name || 'Unspecified').toLowerCase() === branch.toLowerCase())
      .sort((a, b) => a.entry_date.localeCompare(b.entry_date) || String(a.created_at).localeCompare(String(b.created_at)));
    await mailer.sendMail({
      from: `"Expense Tracker" <${process.env.SMTP_USER}>`,
      to: to.join(', '),
      ...(cc.length ? { cc: cc.join(', ') } : {}),
      subject: `Monthly Expense Report - ${branch} - ${_rrMonthLabel(monthKey)}`,
      html: _rrHtml(branch, monthKey, list),
    });
    sent.push({ branch, count: list.length, total: list.reduce((n, r) => n + r.amount, 0) });
  }
  return sent;
}

// Same claim-then-send sweep as the daily greetings: checked every half hour
// because a deploy restarts the process and would lose a one-shot timer.
// Late is fine (server down on the 5th → it goes the next time it's up that
// month); twice is not, so the month is claimed before anything is sent.
async function retailMonthlyReportSweep() {
  if (!USE_DB) return;
  const { iso, hour } = istToday();
  if (+iso.slice(8, 10) < RETAIL_REPORT_DAY || hour < RETAIL_REPORT_HOUR) return;
  const monthKey = _rrPrevMonthKey(iso);
  try {
    const last = await q(`SELECT "value" FROM app_config WHERE "key" = 'retail_report_last_month'`);
    if (last[0] && last[0].value >= monthKey) return;
    await pool.query(
      `INSERT INTO app_config ("key","value") VALUES ('retail_report_last_month',$1) ON CONFLICT ("key") DO UPDATE SET "value"=$2`,
      [monthKey, monthKey],
    );
    // First run ever: the month just gone was already mailed by the old
    // Expense Tracker sheet, so only mark it — the first ERP mail is next month's.
    if (!last[0]) { console.log('[retail-report] armed; first report will be for the month after', monthKey); return; }
  } catch (e) {
    console.error('[retail-report] could not claim', monthKey, '—', e.message);
    return;
  }
  try {
    const sent = await sendRetailMonthlyReports(monthKey);
    console.log('[retail-report] sent', monthKey, sent.map((s) => `${s.branch}: ${s.count}`).join(', '));
  } catch (e) {
    console.error('[retail-report] send failed for', monthKey, '—', e.message);
  }
}
setInterval(() => { retailMonthlyReportSweep().catch((e) => console.error('[retail-report]', e.message)); }, 30 * 60 * 1000);
setTimeout(() => { retailMonthlyReportSweep().catch((e) => console.error('[retail-report]', e.message)); }, 90 * 1000);

// Manual send / resend from the Retail Dashboard (admins): body { month: 'YYYY-MM', branch? }.
app.post('/api/retail-dashboard/monthly-report', requireAuth, requireAdmin, async (req, res) => {
  try {
    await ensureSchema();
    const month = String(req.body?.month || '');
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return res.status(400).json({ error: 'Pick a month' });
    const sent = await sendRetailMonthlyReports(month, String(req.body?.branch || '').trim());
    if (!sent.length) return res.status(404).json({ error: 'No such branch' });
    return res.json({ sent });
  } catch (e) { return res.status(500).json({ error: e.message }); }
});

app.get('/api/announcements', requireAuth, async (req, res) => {
  try {
    await ensureSchema();
    const rows = await q('SELECT * FROM announcements ORDER BY created_at DESC', []);
    return res.json(rows);
  } catch (e) { return res.status(500).json({ error: e.message }); }
});

app.post('/api/announcements', requireAuth, async (req, res) => {
  try {
    await ensureSchema();
    const { title, message } = req.body;
    if (!title) return res.status(400).json({ error: 'Title required' });
    const user = req.session.user;
    const roles = user.roles || [];
    const isAdmin = roles.includes('Admin') || roles.includes('HOD');
    if (!isAdmin) return res.status(403).json({ error: 'Forbidden' });
    const id = 'AN' + Date.now().toString(36).toUpperCase();
    await pool.query(
      'INSERT INTO announcements (id,title,message,posted_by) VALUES ($1,$2,$3,$4)',
      [id, title, message||'', user.name]
    );
    return res.status(201).json({ id });
  } catch (e) { return res.status(500).json({ error: e.message }); }
});

app.delete('/api/announcements', requireAuth, async (req, res) => {
  try {
    await ensureSchema();
    const id = req.query.id;
    if (!id) return res.status(400).json({ error: 'id required' });
    const user = req.session.user;
    const roles = user.roles || [];
    const isAdmin = roles.includes('Admin') || roles.includes('HOD');
    if (!isAdmin) return res.status(403).json({ error: 'Forbidden' });
    await pool.query('DELETE FROM announcements WHERE id=$1', [id]);
    return res.json({ success: true });
  } catch (e) { return res.status(500).json({ error: e.message }); }
});

// ── Vendor Public Form (no auth) ──────────────────────────────────────────────
app.get('/vendor-form', (req, res) => {
  res.sendFile(require('path').join(__dirname, 'public', 'vendor-form.html'));
});

app.post('/api/vendor-public', async (req, res) => {
  // The only public, unauthenticated, state-mutating endpoint in the app —
  // it had no throttle at all, so an anonymous script could flood
  // vendor_submissions at machine speed. Same rateAllow() pattern as login.
  if (!rateAllow('vendor-public:' + (req.ip || ''), 10, 15 * 60 * 1000)) {
    return res.status(429).json({ error: 'Too many submissions from this connection. Please try again later.' });
  }
  try {
    await ensureSchema();
    const { business_name, contact_person, phone, email, gst_no, address, products, notes } = req.body;
    if (!business_name) return res.status(400).json({ error: 'Business name required' });
    if (typeof business_name !== 'string' || business_name.length > 200) {
      return res.status(400).json({ error: 'Business name is invalid' });
    }
    const id = 'VS' + Date.now().toString(36).toUpperCase();
    await pool.query(
      'INSERT INTO vendor_submissions (id,business_name,contact_person,phone,email,gst_no,address,products,notes) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
      [id, business_name, contact_person||'', phone||'', email||'', gst_no||'', address||'', products||'', notes||'']
    );
    return res.status(201).json({ success: true });
  } catch (e) { return res.status(500).json({ error: e.message }); }
});

app.get('/api/vendor-submissions', requireAuth, async (req, res) => {
  try {
    await ensureSchema();
    const rows = await q('SELECT * FROM vendor_submissions ORDER BY created_at DESC', []);
    return res.json(rows);
  } catch (e) { return res.status(500).json({ error: e.message }); }
});

// ── PR Form (digitized purchase-requisition intake form) ─────────────────────
// "RM_1_res" is the native Google Form response tab the store team's original
// PR Form (the paper-to-Google-Form workflow this app's PR Form tab digitizes)
// already appended to — same spreadsheet, same 20-column shape. Keep writing
// there too so the app's submissions land in that one continuous history
// instead of starting a second, disconnected log.
const PR_FORM_RESPONSES_SHEET_ID = '1CHOh_MRtlI6Bpw1ztmKthZ7vkgVVNn9xdV48DGU87kY';
const PR_FORM_RESPONSES_TAB = 'RM_1_res';

app.post('/api/pr-requisitions', requireAuth, async (req, res) => {
  try {
    await ensureSchema();
    const {
      pr_no, filled_by, vendors, vendor_other, department, department_other,
      accessory_product, brazing_product, cnc_product, consumable_product,
      electric_product, packing_product, pressing_product, washing_product,
      welding_product, new_product, current_stock, quantity_required, previous_rate,
    } = req.body;
    if (!pr_no || !filled_by) return res.status(400).json({ error: 'PR No. and Filled By are required' });
    if (!(vendors && vendors.length) && !vendor_other) return res.status(400).json({ error: 'Select a vendor or enter a new one' });
    if (!(department && department.length) && !department_other) return res.status(400).json({ error: 'Select a department or enter a new one' });
    if (!current_stock || !quantity_required || !previous_rate) return res.status(400).json({ error: 'Current Stock, Quantity Required and Previous Rate are required' });
    const id = 'PR' + Date.now().toString(36).toUpperCase();
    const sessUser = req.session?.user;
    const deptOther = await canonicalDept(department_other);
    const joined = {
      vendors: Array.isArray(vendors) ? vendors.join(', ') : (vendors || ''),
      // Canonicalised rather than plain-joined: the multi-select can carry a
      // department typed into an older form in a different case (see canonicalDept).
      department: await canonicalDeptList(department),
      accessory_product: Array.isArray(accessory_product) ? accessory_product.join(', ') : (accessory_product || ''),
      brazing_product: Array.isArray(brazing_product) ? brazing_product.join(', ') : (brazing_product || ''),
      consumable_product: Array.isArray(consumable_product) ? consumable_product.join(', ') : (consumable_product || ''),
      electric_product: Array.isArray(electric_product) ? electric_product.join(', ') : (electric_product || ''),
      packing_product: Array.isArray(packing_product) ? packing_product.join(', ') : (packing_product || ''),
      pressing_product: Array.isArray(pressing_product) ? pressing_product.join(', ') : (pressing_product || ''),
      washing_product: Array.isArray(washing_product) ? washing_product.join(', ') : (washing_product || ''),
      welding_product: Array.isArray(welding_product) ? welding_product.join(', ') : (welding_product || ''),
    };
    await pool.query(
      `INSERT INTO pr_requisitions
        (id,pr_no,filled_by,vendors,vendor_other,department,department_other,
         accessory_product,brazing_product,cnc_product,consumable_product,electric_product,
         packing_product,pressing_product,washing_product,welding_product,new_product,
         current_stock,quantity_required,previous_rate,created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)`,
      [
        id, pr_no, filled_by,
        joined.vendors, vendor_other || '',
        joined.department, deptOther,
        joined.accessory_product, joined.brazing_product, cnc_product || '', joined.consumable_product, joined.electric_product,
        joined.packing_product, joined.pressing_product, joined.washing_product, joined.welding_product,
        new_product || '',
        current_stock, quantity_required, previous_rate,
        sessUser?.name || '',
      ]
    );
    try {
      await appendLogRow(PR_FORM_RESPONSES_SHEET_ID, PR_FORM_RESPONSES_TAB, [
        _timestampForSheet(), pr_no, filled_by,
        joined.vendors, vendor_other || '',
        joined.department, deptOther,
        joined.accessory_product, joined.brazing_product, cnc_product || '', joined.consumable_product, joined.electric_product,
        joined.packing_product, joined.pressing_product, joined.washing_product, joined.welding_product,
        new_product || '',
        current_stock, quantity_required, previous_rate,
      ]);
    } catch (e) { console.error('[pr-form] RM_1_res sync failed:', e.message); }
    return res.status(201).json({ success: true, id });
  } catch (e) { return res.status(500).json({ error: e.message }); }
});

// ── Masters (Checklist Masters) ───────────────────────────────────────────────
app.get('/api/masters', requireAuth, async (req, res) => {
  const sessUser = req.session?.user;
  const isAdmin = isAdminUser(sessUser);
  const isHOD = isHODUser(sessUser);
  const userId = sessUser?.id;
  const userName = (sessUser?.name || '').trim().toLowerCase();
  /* ?due=YYYY-MM-DD — only occurrences dated on/before that day, plus any
     already completed. Every recurring checklist is pre-generated a year
     ahead as one row per occurrence, so the unscoped list is mostly future
     rows the All Tasks list throws away (it hides "not due yet" — the same
     gate computeDashboard applies). The caller passes its own "today" so the
     server and the page agree on the cut-off. Without ?due= the response is
     unchanged: the Master view still gets the whole series. */
  const due = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.due || '')) ? String(req.query.due) : null;
  if (!USE_DB) {
    const store = await readStore();
    let rows = store.masters||[];
    if (due) {
      const doneIds = new Set([...(store.completedMasterIds || []), ...((store.checklistCompletions || []).map(c => c.masterId || c.master_id))]);
      rows = rows.filter(m => !m.startDate || m.startDate <= due || doneIds.has(m.id));
    }
    if (isHOD) {
      // Department looked up fresh off store.users by id — see /api/dashboard's
      // comment on why a cached session department string isn't trustworthy.
      const myFreshDept = (store.users || []).find(u => u.id === userId)?.department || '';
      const teamNames = new Set((store.users || []).filter(u => normDept(u.department) === normDept(myFreshDept)).map(u => (u.name || '').trim().toLowerCase()));
      rows = rows.filter(m => teamNames.has((m.assignedTo||'').trim().toLowerCase()) || (m.assignedTo||'').trim().toLowerCase() === userName);
    } else if (!isAdmin) {
      rows = rows.filter(m => (m.assignedTo||'').trim().toLowerCase() === userName);
    }
    return res.json(rows);
  }
  await ensureSchema();
  // Placeholders are numbered in the order they appear in the text — the MySQL
  // translator turns each $N into a positional ? (see pgToMysql).
  const where = [];
  const params = [];
  if (due) {
    params.push(due);
    where.push(`(start_date IS NULL OR start_date <= $${params.length} OR id IN (SELECT master_id FROM checklist_completions))`);
  }
  // A plain user only ever gets their own rows (the same rule as the JS filter
  // below, which stays as the authority) — no point shipping the company's.
  if (!isHOD && !isAdmin) {
    params.push(userName);
    where.push(`LOWER(TRIM(assigned_to)) = $${params.length}`);
  }
  const { rows } = await pool.query(`SELECT * FROM masters${where.length ? ' WHERE ' + where.join(' AND ') : ''} ORDER BY created_at DESC`, params);
  const leaveCtx = await getLeaveDayContext();
  // onLeave: the leave type when the doer's approved full-day leave covers this
  // occurrence's date — All Tasks shows it as "On Leave" instead of pending.
  let mapped = rows.map(r => {
    const startDate = toDateStr(r.start_date);
    const onLeave = leaveOn(leaveCtx, r.assigned_to, startDate);
    return { id:r.id, task:r.task, assignedTo:r.assigned_to||'', department:r.department||'', frequency:r.frequency, startDate, endDate:toDateStr(r.end_date), remarks:r.remarks||'', createdAt:toIso(r.created_at), ...(onLeave ? { onLeave } : {}) };
  });
  if (isHOD) {
    // Department subquery keys off the HOD's own id, never a cached session string.
    const teamRows = await q('SELECT LOWER(TRIM(name)) AS n FROM users WHERE LOWER(TRIM(department))=(SELECT LOWER(TRIM(department)) FROM users WHERE id=$1)', [userId]);
    const teamNames = new Set(teamRows.map(r => r.n));
    mapped = mapped.filter(m => teamNames.has(m.assignedTo.trim().toLowerCase()) || m.assignedTo.trim().toLowerCase() === userName);
  } else if (!isAdmin) {
    mapped = mapped.filter(m => m.assignedTo.trim().toLowerCase() === userName);
  }
  return res.json(mapped);
});

// A checklist master row is one dated occurrence, not a recurring template — so creating
// one with a frequency + start date (+ optional end date) pre-generates the whole series
// as separate rows (each its own id), matching the "Daily (365 tasks/year)" etc. labels
// the Add Checklist form has always shown. Without an end date the series defaults to one
// year forward, which is where those per-year counts come from.
function _checklistPlusDays(startDate, days) {
  const d = new Date(startDate + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/* Months added to the SERIES START, clamped to the length of the target month.

   Stepping a JS Date forward one month at a time overflows: 31 January plus a
   month is "31 February", which the Date silently turns into 3 March. Each step
   then compounded, so a monthly checklist starting on the 29th, 30th or 31st
   walked a few days further from its own date every month — and a quarterly one
   drifted faster. Measuring every occurrence from the start date instead means
   31 Jan → 28 Feb → 31 Mar → 30 Apr, which is what "monthly on the 31st" means. */
function _checklistPlusMonths(startDate, months) {
  const d = new Date(startDate + 'T00:00:00Z');
  const wantDay = d.getUTCDate();
  const target = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months, 1));
  const lastOfMonth = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(wantDay, lastOfMonth));
  return target.toISOString().slice(0, 10);
}

// The i-th occurrence of a series, always measured from the start date.
function checklistDateAt(startDate, freq, i) {
  switch (String(freq || 'daily').toLowerCase()) {
    case 'weekly': return _checklistPlusDays(startDate, 7 * i);
    case 'alternative_week': case 'alternate_week': return _checklistPlusDays(startDate, 14 * i);
    case 'monthly': return _checklistPlusMonths(startDate, i);
    case 'quarterly': return _checklistPlusMonths(startDate, 3 * i);
    case 'yearly': return _checklistPlusMonths(startDate, 12 * i);
    case 'daily': default: return _checklistPlusDays(startDate, i);
  }
}
function defaultChecklistSeriesEnd(startDate) {
  const d = new Date(startDate + 'T00:00:00Z');
  d.setUTCFullYear(d.getUTCFullYear() + 1);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}
const CHECKLIST_MAX_OCCURRENCES = 400; // safety cap, well above a 365-day daily series
function generateChecklistDates(startDate, endDate, freq) {
  const end = endDate || defaultChecklistSeriesEnd(startDate);
  const dates = [];
  for (let i = 0; i < CHECKLIST_MAX_OCCURRENCES; i++) {
    const d = checklistDateAt(startDate, freq, i);
    if (d > end) break;
    dates.push(d);
  }
  return dates;
}

/* Week-offs and the holiday calendar. Tasks must not land on a day nobody is at
   work: a daily checklist simply skips that day, any other frequency moves the
   occurrence to the next working day (a monthly task still has to happen that
   month), and a delegation whose due date falls on a week-off/holiday is
   refused so the delegator picks a real working day. Week-offs come from the
   same hr_week_off setting the HRMS muster roll uses (comma-separated JS
   weekdays, default Sunday); holidays from the company holiday calendar. */
async function getWorkingDayContext() {
  const weekOffs = new Set(['0']);
  const holidays = new Map(); // 'YYYY-MM-DD' → holiday name
  const branchByName = new Map(); // lowercased user name → branch
  if (!USE_DB) {
    const store = await readStore();
    for (const h of store.holidays || []) { if (h.date) holidays.set(h.date, h.name || 'Holiday'); }
    for (const u of store.users || []) { if (u.name) branchByName.set(String(u.name).trim().toLowerCase(), u.branch || ''); }
    return { weekOffs, holidays, branchByName };
  }
  try {
    const rows = await q(`SELECT "value" FROM app_config WHERE "key" = 'hr_week_off'`);
    if (rows.length) {
      weekOffs.clear();
      for (const t of String(rows[0].value || '').split(',')) { const v = t.trim(); if (v) weekOffs.add(v); }
    }
  } catch {}
  try {
    const hols = await q('SELECT date, name FROM holidays');
    for (const h of hols) holidays.set(toDateStr(h.date), h.name || 'Holiday');
  } catch {}
  try {
    const users = await q('SELECT name, branch FROM users');
    for (const u of users) { if (u.name) branchByName.set(String(u.name).trim().toLowerCase(), u.branch || ''); }
  } catch {}
  return { weekOffs, holidays, branchByName };
}
// The Mumbai office alone closes on the 2nd and 4th Saturday of every month
// (Factory Ahmedabad and Stores work a normal Saturday) — not expressible as a
// weekday in hr_week_off, so it is checked separately against the assignee's branch.
const MUMBAI_BRANCH = 'Head Office Mumbai';
function isSecondOrFourthSaturday(dateStr) {
  const d = new Date(dateStr + 'T00:00:00Z');
  if (d.getUTCDay() !== 6) return false;
  const nth = Math.ceil(d.getUTCDate() / 7);
  return nth === 2 || nth === 4;
}
function nonWorkingReason(dateStr, ctx, assignedTo) {
  if (!dateStr || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return null;
  if (ctx.holidays.has(dateStr)) return `a holiday (${ctx.holidays.get(dateStr)})`;
  const dow = new Date(dateStr + 'T00:00:00Z').getUTCDay();
  if (ctx.weekOffs.has(String(dow))) return 'a week-off';
  if (assignedTo && ctx.branchByName && isSecondOrFourthSaturday(dateStr)) {
    const branch = ctx.branchByName.get(String(assignedTo).trim().toLowerCase()) || '';
    // "Head Office Mumbai", or the branch written as Mumbai / Bombay (3 Dec
    // 2026: Mumbai tasks still showed on 2nd/4th Saturdays).
    if (branch === MUMBAI_BRANCH || /mumbai|bombay/i.test(branch)) return 'a week-off (2nd/4th Saturday — Mumbai office)';
  }
  return null;
}
/* Approved leave, per person. A checklist occurrence dated inside somebody's
   approved leave is not "pending" — they were not at work, the same way a
   week-off or holiday is not a working day. Leave is only known once it is
   applied for and approved, long after the series was generated, so it cannot
   be skipped at generation time the way holidays are; instead every reader
   (All Tasks, the dashboard, MIS) asks this and treats those occurrences as
   "on leave": neither pending nor done, and never counted against the doer.
   Half-day leave is a working day and does not count. Leave rows carry the
   applicant's user id (users table), a free-text user_name and, from the HRMS,
   an employee id — the checklist stores the doer by users.name, so every name
   the row can be known by goes into the map. */
async function getLeaveDayContext() {
  const byName = new Map(); // lowercased doer name → Map('YYYY-MM-DD' → leave type)
  if (!USE_DB) return byName;
  let rows = [];
  try {
    rows = await q(`SELECT l.id, l.user_name, l.leave_type, l.type, l.half_day, l.from_date, l.to_date, u.name AS uname
                      FROM leaves l LEFT JOIN users u ON u.id = l.user_id
                     WHERE LOWER(l.status) = 'approved' AND l.from_date IS NOT NULL AND l.to_date IS NOT NULL`);
  } catch { return byName; }
  const empNames = new Map(); // leave id → [hr_employees.name, that employee's users.name]
  try {
    const e = await q(`SELECT l.id, e.name AS ename, u.name AS euname
                        FROM leaves l JOIN hr_employees e ON e.id = l.employee_id
                        LEFT JOIN users u ON u.id = e.user_id
                       WHERE LOWER(l.status) = 'approved'`);
    for (const r of e) empNames.set(r.id, [r.ename, r.euname]);
  } catch {}
  for (const r of rows) {
    if (String(r.half_day || 'full') !== 'full') continue;
    const from = toDateStr(r.from_date), to = toDateStr(r.to_date);
    if (!from || !to || to < from) continue;
    const names = new Set([r.user_name, r.uname, ...(empNames.get(r.id) || [])]
      .map((n) => String(n || '').trim().toLowerCase()).filter(Boolean));
    if (!names.size) continue;
    const type = r.leave_type || r.type || 'Leave';
    for (let d = from, hops = 0; d <= to && hops < 120; d = _checklistPlusDays(d, 1), hops++) {
      for (const n of names) {
        if (!byName.has(n)) byName.set(n, new Map());
        byName.get(n).set(d, type);
      }
    }
  }
  return byName;
}
// Leave type when `name` is on approved full-day leave on `dateStr`, else null.
function leaveOn(leaveCtx, name, dateStr) {
  if (!leaveCtx || !dateStr) return null;
  const days = leaveCtx.get(String(name || '').trim().toLowerCase());
  return days ? (days.get(dateStr) || null) : null;
}

/* A weekly / monthly / quarterly / yearly occurrence that lands on the doer's
   approved leave still has to be done — an MSME-1 filing does not go away
   because the person was out on the day it was scheduled. So instead of being
   read as "on leave" it is moved to the doer's first working day back (past
   week-offs, holidays and the rest of the leave), the same way week-offs and
   holidays shift these frequencies at generation time. A daily occurrence is
   not moved: that day's task is simply not owed, and moving it would stack it
   on the next day's own occurrence — it stays "on leave". Leave is approved
   after the series exists, so this runs whenever a leave is approved, after a
   checklist task is created, hourly (CSV-imported leave) and at startup.
   Looks back 45 days so a leave approved after the fact still brings the task
   back as pending. If the target day already holds an occurrence of the same
   series, the row is left where it is (on leave). */
let _shiftLeaveRunning = Promise.resolve();
function shiftLeaveDayTasks() {
  const run = _shiftLeaveRunning.then(() => _shiftLeaveDayTasks());
  _shiftLeaveRunning = run.catch(() => {});
  return run;
}
async function _shiftLeaveDayTasks() {
  if (!USE_DB) return { moved: 0 };
  await ensureSchema();
  const leaveCtx = await getLeaveDayContext();
  if (!leaveCtx.size) return { moved: 0 };
  const since = _checklistPlusDays(todayIST(), -45);
  const rows = await q(`SELECT m.id, m.task, m.assigned_to, m.frequency, m.start_date FROM masters m
                         WHERE m.start_date >= $1 AND LOWER(COALESCE(m.frequency, 'daily')) <> 'daily'
                           AND NOT EXISTS (SELECT 1 FROM checklist_completions c WHERE c.master_id = m.id)`, [since]);
  const due = rows.filter(r => leaveOn(leaveCtx, r.assigned_to, toDateStr(r.start_date)));
  if (!due.length) return { moved: 0 };
  const workCtx = await getWorkingDayContext();
  const norm = (v) => String(v || '').trim().toLowerCase();
  const seriesKey = (r, d) => norm(r.assigned_to) + '||' + norm(r.task) + '||' + d;
  const occupied = new Set((await q('SELECT task, assigned_to, start_date FROM masters WHERE start_date >= $1', [since]))
    .map(r => seriesKey(r, toDateStr(r.start_date))));
  let moved = 0;
  for (const r of due) {
    const from = toDateStr(r.start_date);
    let d = from, hops = 0;
    while (hops < 90 && (d === from || nonWorkingReason(d, workCtx, r.assigned_to) || leaveOn(leaveCtx, r.assigned_to, d))) { d = _checklistPlusDays(d, 1); hops++; }
    if (hops >= 90 || occupied.has(seriesKey(r, d))) continue;
    await pool.query('UPDATE masters SET start_date=$1 WHERE id=$2', [d, r.id]);
    occupied.delete(seriesKey(r, from));
    occupied.add(seriesKey(r, d));
    moved++;
  }
  if (moved) console.log(`[leave-shift] ${moved} checklist occurrence(s) moved off approved leave`);
  return { moved };
}
setInterval(() => { shiftLeaveDayTasks().catch((e) => console.error('[leave-shift]', e.message)); }, 60 * 60 * 1000);

const CHECKLIST_SHIFT_FREQS = new Set(['weekly', 'alternative_week', 'alternate_week', 'monthly', 'quarterly', 'yearly']);
function skipNonWorkingDays(dates, freq, ctx, assignedTo) {
  const shift = CHECKLIST_SHIFT_FREQS.has(String(freq || '').toLowerCase());
  const out = []; const seen = new Set();
  for (let d of dates) {
    if (nonWorkingReason(d, ctx, assignedTo)) {
      if (!shift) continue; // daily: that day's task is simply not created
      let hops = 0;
      while (hops < 14 && nonWorkingReason(d, ctx, assignedTo)) { d = _checklistPlusDays(d, 1); hops++; }
      if (nonWorkingReason(d, ctx, assignedTo)) continue; // >2 weeks closed — give up on this one
    }
    if (seen.has(d)) continue; // two shifted occurrences can land on the same day
    seen.add(d); out.push(d);
  }
  return out;
}

// One-time maintenance action: checklist masters created before recurring generation
// existed are each a single dated row with no series behind them. This backfills their
// future occurrences (from the interval after their own start date, through their stored
// end date or one year forward) so they behave like newly-created recurring tasks. Safe to
// call more than once — it skips any (task, assignee, date) combination that already exists.
app.post('/api/masters/backfill-recurring', requireAuth, requireAdmin, async (req, res) => {
  try {
    await ensureSchema();
    const existing = await q('SELECT id, task, assigned_to, frequency, start_date, end_date, remarks, department FROM masters WHERE start_date IS NOT NULL');
    const keyOf = (task, assignedTo, date) => task + '||' + assignedTo + '||' + date;
    const seen = new Set(existing.map(m => keyOf(m.task, m.assigned_to, toDateStr(m.start_date))));
    const base = Date.now().toString(36).toUpperCase();
    const workCtx = await getWorkingDayContext();
    let created = 0, seriesCount = 0;
    for (const m of existing) {
      const startDate = toDateStr(m.start_date);
      const endDate = toDateStr(m.end_date) || defaultChecklistSeriesEnd(startDate);
      const dates = skipNonWorkingDays(generateChecklistDates(startDate, endDate, m.frequency).slice(1), m.frequency, workCtx, m.assigned_to);
      let any = false;
      for (const date of dates) {
        const key = keyOf(m.task, m.assigned_to, date);
        if (seen.has(key)) continue;
        seen.add(key);
        const id = 'CHK' + base + created.toString(36).padStart(4, '0').toUpperCase();
        await pool.query('INSERT INTO masters (id,task,assigned_to,frequency,start_date,end_date,remarks,department,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW())',
          [id, m.task, m.assigned_to, m.frequency, date, null, m.remarks || '', m.department || '']);
        created++; any = true;
      }
      if (any) seriesCount++;
    }
    return res.json({ success:true, created, seriesCount, mastersScanned: existing.length });
  } catch (err) { return res.status(500).json({ error: err.message }); }
});

/* One-time cleanup for tasks created BEFORE the working-day rule existed: any
   pending checklist occurrence or delegation dated today-or-later that sits on
   a week-off/holiday is moved to the next working day. When the next working
   day already carries the same checklist task for the same person (the normal
   case for a daily series), the week-off copy is deleted instead of becoming a
   duplicate. Past dates and completed work are left alone — they are history.
   Runs once automatically at startup (guarded by an app_config flag) and stays
   available as an admin route for re-runs after new holidays are added. */
async function shiftNonWorkingTasks() {
  const ctx = await getWorkingDayContext();
  const today = todayIST();
  const nextWorking = (d, assignedTo) => {
    let hops = 0;
    while (hops < 14 && nonWorkingReason(d, ctx, assignedTo)) { d = _checklistPlusDays(d, 1); hops++; }
    return d;
  };

  const done = new Set((await q('SELECT DISTINCT master_id FROM checklist_completions')).map(r => r.master_id));
  // From 45 days back: an occurrence left pending on a closed day (made
  // before the branch was recognised) moves too, and a daily one that lands
  // on a day already holding it is dropped — "daily skip, weekly/monthly shift".
  const rows = await q('SELECT id, task, assigned_to, start_date FROM masters WHERE start_date >= $1', [_checklistPlusDays(today, -45)]);
  const occupied = new Set(rows.map(r => (r.task || '') + '||' + (r.assigned_to || '') + '||' + toDateStr(r.start_date)));
  let checklistShifted = 0, checklistRemoved = 0;
  for (const r of rows) {
    const d = toDateStr(r.start_date);
    if (!nonWorkingReason(d, ctx, r.assigned_to) || done.has(r.id)) continue;
    const target = nextWorking(d, r.assigned_to);
    if (nonWorkingReason(target, ctx, r.assigned_to)) continue; // >2 weeks closed — leave it
    const key = (r.task || '') + '||' + (r.assigned_to || '') + '||' + target;
    if (occupied.has(key)) {
      await pool.query('DELETE FROM masters WHERE id=$1', [r.id]);
      checklistRemoved++;
    } else {
      await pool.query('UPDATE masters SET start_date=$1 WHERE id=$2', [target, r.id]);
      occupied.add(key);
      checklistShifted++;
    }
  }

  const dels = await q(`SELECT id, due_date, doer FROM delegations WHERE status <> 'done' AND due_date >= $1`, [today]);
  let delegationsShifted = 0;
  for (const r of dels) {
    const d = toDateStr(r.due_date);
    if (!nonWorkingReason(d, ctx, r.doer)) continue;
    const target = nextWorking(d, r.doer);
    if (nonWorkingReason(target, ctx, r.doer)) continue;
    await pool.query('UPDATE delegations SET due_date=$1 WHERE id=$2', [target, r.id]);
    delegationsShifted++;
  }
  return { checklistShifted, checklistRemoved, delegationsShifted };
}

app.post('/api/tasks/shift-nonworking', requireAuth, requireAdmin, async (req, res) => {
  try {
    if (!USE_DB) return res.status(400).json({ error: 'Database mode only' });
    await ensureSchema();
    const result = await shiftNonWorkingTasks();
    return res.json({ success: true, ...result });
  } catch (err) { return res.status(500).json({ error: err.message }); }
});

async function shiftNonWorkingTasksOnce() {
  if (!USE_DB) return;
  try {
    await ensureSchema();
    const flag = await q(`SELECT "value" FROM app_config WHERE "key" = 'shift_nonworking_done_v2'`);
    if (flag.length) return;
    const result = await shiftNonWorkingTasks();
    await pool.query(
      `INSERT INTO app_config ("key","value") VALUES ('shift_nonworking_done_v2',$1) ON CONFLICT ("key") DO UPDATE SET "value"=$2`,
      [JSON.stringify(result), JSON.stringify(result)],
    );
    console.log('[shift-nonworking] moved week-off/holiday tasks:', JSON.stringify(result));
  } catch (e) { console.error('[shift-nonworking]', e.message); }
}

// One-off: "Management Leave dalne ka access do Archana ko" (24 Nov 2026).
// Grants the Scheduler's 'management_leave' feature on her own login — the
// same thing Users -> Access -> Scheduler -> Management Leave would tick by
// hand — rather than editing her role, which would hand her every other
// Admin/HOD-only thing along with it.
//
// Merged into whatever permissions row she already has, never replaced: a
// record with no saved pages/grants/other-feature list keeps meaning
// "unrestricted there" exactly as before (see userCanUseFeature's own
// !perms.features check) — this only ever ADDS the one entry. Matched by
// first name the same guarded way hrms.js's org-update matches people:
// exactly one active login starting "Archana", or logged and left alone.
const ARCHANA_MGMT_LEAVE_FLAG = 'archana_scheduler_mgmt_leave_grant_v1';
/* One-off (25 Nov 2026): Saloni asked for Shival to see the CEO Dashboard.
   Same safety rules as the Archana grant below: once only (app_config flag),
   exactly one active login starting "Shival", and it only ever adds. A login
   with a saved page list gets the page there (so the Access grid shows the
   tick); one with no page list (= every ordinary page) gets it in grants,
   because writing a page list would take every other page away from him. */
const SHIVAL_CEO_FLAG = 'once_grant_shival_ceo_dashboard';
async function grantShivalCeoDashboardOnce() {
  if (!USE_DB) return;
  try {
    await ensureSchema();
    if ((await q(`SELECT "value" FROM app_config WHERE "key" = $1`, [SHIVAL_CEO_FLAG])).length) return;
    const rows = await q(`SELECT id, name, permissions FROM users WHERE active = 1`);
    const hits = rows.filter((r) => /^shival\b/i.test(String(r.name || '').trim()));
    let log;
    if (hits.length !== 1) {
      log = `found ${hits.length} active login(s) starting "Shival" — expected exactly one, left untouched`;
    } else {
      const u = hits[0];
      let perms = null;
      try { perms = u.permissions ? JSON.parse(u.permissions) : null; } catch {}
      perms = perms || {};
      if (Array.isArray(perms.pages)) perms.pages = [...new Set([...perms.pages, 'company-overview'])];
      else perms.grants = [...new Set([...(Array.isArray(perms.grants) ? perms.grants : []), 'company-overview'])];
      await pool.query('UPDATE users SET permissions = $1 WHERE id = $2', [JSON.stringify(perms), u.id]);
      log = `granted the CEO Dashboard to ${u.name} (${u.id}) via ${Array.isArray(perms.pages) ? 'pages' : 'grants'}`;
    }
    const v = JSON.stringify({ at: new Date().toISOString(), log });
    await pool.query(`INSERT INTO app_config ("key","value") VALUES ($1,$2) ON CONFLICT ("key") DO UPDATE SET "value"=$3`, [SHIVAL_CEO_FLAG, v, v]);
    console.log('[shival-ceo]', log);
  } catch (e) { console.error('[shival-ceo]', e.message); }
}

async function grantArchanaManagementLeaveOnce() {
  if (!USE_DB) return;
  try {
    await ensureSchema();
    const done = await q(`SELECT "value" FROM app_config WHERE "key" = $1`, [ARCHANA_MGMT_LEAVE_FLAG]);
    if (done.length) return;

    const rows = await q(`SELECT id, name, permissions FROM users WHERE active = 1`);
    const hits = rows.filter((r) => /^archana\b/i.test(String(r.name || '').trim()));
    let log = '';
    if (hits.length !== 1) {
      log = `found ${hits.length} active login(s) starting "Archana" — expected exactly one, left untouched`;
    } else {
      const u = hits[0];
      let perms = null;
      try { perms = u.permissions ? JSON.parse(u.permissions) : null; } catch {}
      perms = perms || {};
      perms.features = perms.features || {};
      const already = Array.isArray(perms.features.scheduler) && perms.features.scheduler.includes('management_leave');
      if (!already) {
        perms.features.scheduler = [...new Set([...(perms.features.scheduler || []), 'management_leave'])];
        await pool.query('UPDATE users SET permissions = $1 WHERE id = $2', [JSON.stringify(perms), u.id]);
      }
      log = `${already ? 'already had' : 'granted'} Management Leave to ${u.name} (${u.id})`;
    }
    await pool.query(
      `INSERT INTO app_config ("key","value") VALUES ($1,$2) ON CONFLICT ("key") DO UPDATE SET "value"=$3`,
      [ARCHANA_MGMT_LEAVE_FLAG, JSON.stringify({ at: new Date().toISOString(), log }), JSON.stringify({ at: new Date().toISOString(), log })],
    );
    console.log('[archana-mgmt-leave]', log);
  } catch (e) { console.error('[archana-mgmt-leave]', e.message); }
}

/* Rolling series. A checklist series is generated one year ahead when it is
   created, and nothing used to add to it afterwards — so a yearly task had a
   single occurrence, and once that was done All Tasks showed "All done" with
   no next date, and the task quietly stopped coming back. Whenever a series has
   nothing left to do from today on (every remaining occurrence is done, on the
   doer's leave, or already past), its next year is generated the same way the
   create route does: measured from the series' first date (so month-end and
   anchor days hold), week-offs/holidays shifted. A series is the client's own
   Master-view grouping — same doer + same task text. Left alone: series with an
   end date somebody set, unknown frequencies, and series whose last occurrence
   is over 400 days old (abandoned, not running out). Runs at startup, every six
   hours, and for the one series right after an occurrence is marked done. */
const CHECKLIST_ROLLING_FREQS = new Set(['daily', 'weekly', 'alternative_week', 'alternate_week', 'monthly', 'quarterly', 'yearly']);
let _extendChecklistRunning = Promise.resolve();
function extendChecklistSeries(only) {
  const run = _extendChecklistRunning.then(() => _extendChecklistSeries(only));
  _extendChecklistRunning = run.catch(() => {});
  return run;
}
async function _extendChecklistSeries(only) {
  if (!USE_DB) return { created: 0, seriesCount: 0 };
  await ensureSchema();
  const norm = (s) => String(s || '').trim().toLowerCase();
  const rows = only
    ? await q('SELECT id, task, assigned_to, frequency, start_date, end_date, remarks, department FROM masters WHERE start_date IS NOT NULL AND LOWER(TRIM(assigned_to)) = $1 AND LOWER(TRIM(task)) = $2', [norm(only.assignedTo), norm(only.task)])
    : await q('SELECT id, task, assigned_to, frequency, start_date, end_date, remarks, department FROM masters WHERE start_date IS NOT NULL');
  if (!rows.length) return { created: 0, seriesCount: 0 };
  const done = new Set((await q('SELECT DISTINCT master_id FROM checklist_completions')).map(r => r.master_id));
  const [workCtx, leaveCtx] = await Promise.all([getWorkingDayContext(), getLeaveDayContext()]);
  const today = todayIST();
  const staleBefore = _checklistPlusDays(today, -400);

  const series = new Map();
  for (const r of rows) {
    const key = norm(r.assigned_to) + '||' + norm(r.task);
    if (!series.has(key)) series.set(key, []);
    series.get(key).push({ ...r, date: toDateStr(r.start_date) });
  }

  const base = Date.now().toString(36).toUpperCase();
  let created = 0, seriesCount = 0;
  for (const occ of series.values()) {
    if (occ.some(o => o.end_date)) continue;
    occ.sort((a, b) => a.date.localeCompare(b.date));
    const first = occ[0], last = occ[occ.length - 1];
    const freq = norm(last.frequency);
    if (!CHECKLIST_ROLLING_FREQS.has(freq)) continue;
    if (last.date < staleBefore) continue;
    const upcoming = occ.some(o => o.date >= today && !done.has(o.id) && !leaveOn(leaveCtx, o.assigned_to, o.date));
    if (upcoming) continue;

    // First occurrence of the series after its current last date and not in the past.
    let i = 1, next = null;
    for (; i < 5000; i++) {
      const d = checklistDateAt(first.date, freq, i);
      if (d > last.date && d >= today) { next = d; break; }
    }
    if (!next) continue;
    const end = defaultChecklistSeriesEnd(next);
    const raw = [];
    for (let k = i; raw.length < CHECKLIST_MAX_OCCURRENCES; k++) {
      const d = checklistDateAt(first.date, freq, k);
      if (d > end) break;
      raw.push(d);
    }
    const have = new Set(occ.map(o => o.date));
    const dates = skipNonWorkingDays(raw, freq, workCtx, last.assigned_to).filter(d => d > last.date && !have.has(d));
    for (const date of dates) {
      const id = 'CHK' + base + created.toString(36).padStart(4, '0').toUpperCase();
      await pool.query('INSERT INTO masters (id,task,assigned_to,frequency,start_date,end_date,remarks,department,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW())',
        [id, last.task, last.assigned_to, last.frequency, date, null, last.remarks || '', last.department || '']);
      created++;
    }
    if (dates.length) seriesCount++;
  }
  if (created) console.log(`[checklist-extend] ${created} occurrence(s) added across ${seriesCount} series`);
  return { created, seriesCount };
}
setInterval(() => { extendChecklistSeries().catch((e) => console.error('[checklist-extend]', e.message)); }, 6 * 60 * 60 * 1000);

app.post('/api/masters/extend-series', requireAuth, requireAdmin, async (req, res) => {
  try {
    if (!USE_DB) return res.status(400).json({ error: 'Database mode only' });
    const result = await extendChecklistSeries();
    return res.json({ success: true, ...result });
  } catch (err) { return res.status(500).json({ error: err.message }); }
});

app.post('/api/masters', requireAuth, async (req, res) => {
  try {
    const body = req.body;
    if (!body.task?.trim()) return res.status(400).json({ error:'Task required' });
    const task = body.task.trim();
    const assignedTo = (body.assignedTo||'').trim();
    const frequency = body.frequency || 'Daily';
    const remarks = body.remarks || '';
    const department = await canonicalDept(body.department);
    const startDate = body.startDate || null;
    const workCtx = await getWorkingDayContext();
    const dates = startDate ? skipNonWorkingDays(generateChecklistDates(startDate, body.endDate || null, frequency), frequency, workCtx, assignedTo) : [null];
    if (!dates.length) return res.status(400).json({ error: 'Every date in this series falls on a week-off or holiday, so no tasks would be created. Please pick a different start date.' });
    const base = Date.now().toString(36).toUpperCase();
    const ids = dates.map((_, i) => 'CHK' + base + i.toString(36).padStart(3, '0').toUpperCase());

    if (!USE_DB) {
      const store = await readStore();
      const masters = store.masters||[];
      dates.forEach((d, i) => {
        masters.push({ id: ids[i], task, assignedTo, frequency, startDate: d, endDate: null, remarks, department, createdAt: new Date().toISOString() });
      });
      store.masters = masters;
      await writeStore(store);
      return res.status(201).json({ success:true, id: ids[0], count: ids.length });
    }
    await ensureSchema();
    for (let i = 0; i < dates.length; i++) {
      await pool.query('INSERT INTO masters (id,task,assigned_to,frequency,start_date,end_date,remarks,department,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW())', [ids[i], task, assignedTo, frequency, dates[i], null, remarks, department]);
    }
    // A series started inside the doer's approved leave: move those occurrences now.
    await shiftLeaveDayTasks().catch((e) => console.error('[leave-shift]', e.message));
    return res.status(201).json({ success:true, id: ids[0], count: ids.length });
  } catch (err) { return res.status(500).json({ error:err.message }); }
});

app.patch('/api/masters', requireAuth, async (req, res) => {
  try {
    const body = req.body;
    if (!body.id) return res.status(400).json({ error:'id required' });
    const sessUser = req.session?.user;
    // Bulk Transfer sends assignedTo alone; the Edit Checklist modal sends the
    // task text too. They are two different permissions in the UI, so they are
    // two different permissions here. Checked before the storage split so both
    // paths agree.
    const isReassign = body.assignedTo !== undefined && body.task === undefined;
    if (!await userCanUseFeature(sessUser, 'all-tasks', isReassign ? 'transfer' : 'edit')) {
      return res.status(403).json(FORBIDDEN);
    }
    if (!USE_DB) {
      const store = await readStore();
      const m = (store.masters||[]).find(x=>x.id===body.id);
      if (!m) return res.status(404).json({ error:'Not found' });
      if (!canWriteMaster(sessUser, m)) return res.status(403).json(FORBIDDEN);
      if (body.task) m.task=body.task;
      if (body.assignedTo) m.assignedTo=body.assignedTo.trim();
      if (body.frequency) m.frequency=body.frequency;
      if (body.startDate !== undefined) m.startDate=body.startDate;
      if (body.endDate !== undefined) m.endDate=body.endDate;
      if (body.remarks !== undefined) m.remarks=body.remarks;
      if (body.department !== undefined) m.department=await canonicalDept(body.department);
      await writeStore(store);
      return res.json({ success:true });
    }
    await ensureSchema();
    const before = await q('SELECT assigned_to, task FROM masters WHERE id=$1', [body.id]);
    if (!before.length) return res.status(404).json({ error:'Not found' });
    if (!canWriteMaster(sessUser, before[0])) return res.status(403).json(FORBIDDEN);
    const prevAssignee = before[0]?.assigned_to || '';
    const assignedTo = body.assignedTo !== undefined ? body.assignedTo.trim() : undefined;
    const dept = body.department == null ? null : await canonicalDept(body.department);
    await pool.query('UPDATE masters SET task=COALESCE($1,task), assigned_to=COALESCE($2,assigned_to), frequency=COALESCE($3,frequency), start_date=COALESCE($4,start_date), end_date=COALESCE($5,end_date), remarks=COALESCE($6,remarks), department=COALESCE($7,department) WHERE id=$8', [body.task??null,assignedTo??null,body.frequency??null,body.startDate??null,body.endDate??null,body.remarks??null,dept,body.id]);
    // Fire-and-forget — bulk Transfer PATCHes many checklist rows in a row; an
    // awaited SMTP call here would serialize (and could hang) the whole batch.
    if (assignedTo && assignedTo !== prevAssignee) {
      sendChecklistTransferEmail({ assignedTo, taskDesc: body.task || before[0]?.task || '', prevAssignee }).catch(() => {});
    }
    return res.json({ success:true });
  } catch (err) { return res.status(500).json({ error:err.message }); }
});

app.delete('/api/masters', requireAuth, async (req, res) => {
  try {
    const id = req.query.id;
    if (!id) return res.status(400).json({ error:'id required' });
    const sessUser = req.session?.user;
    if (!await userCanUseFeature(sessUser, 'all-tasks', 'delete')) return res.status(403).json(FORBIDDEN);
    if (!USE_DB) {
      const store = await readStore();
      const row = (store.masters||[]).find(m=>m.id===id);
      if (!row) return res.status(404).json({ error:'Not found' });
      if (!canWriteMaster(sessUser, row)) return res.status(403).json(FORBIDDEN);
      store.masters = (store.masters||[]).filter(m=>m.id!==id);
      await writeStore(store);
      return res.json({ success:true });
    }
    await ensureSchema();
    const [row] = await q('SELECT assigned_to FROM masters WHERE id = $1', [id]);
    if (!row) return res.status(404).json({ error:'Not found' });
    if (!canWriteMaster(sessUser, row)) return res.status(403).json(FORBIDDEN);
    await pool.query('DELETE FROM masters WHERE id = $1', [id]);
    return res.json({ success:true });
  } catch (err) { return res.status(500).json({ error:err.message }); }
});

// Delete ALL checklist tasks in one go (Admin/HOD only) — leaves delegations + completion history intact
app.delete('/api/masters/all', requireAuth, requireAdmin, async (req, res) => {
  try {
    if (!USE_DB) {
      const store = await readStore();
      store.masters = [];
      await writeStore(store);
      return res.json({ success:true });
    }
    await ensureSchema();
    const backupId = await createBackup('Before Delete All Checklist Tasks').catch(()=>null);
    await pool.query('DELETE FROM masters');
    return res.json({ success:true, backupId });
  } catch (err) { return res.status(500).json({ error:err.message }); }
});

// Count checklist tasks whose due date (start_date) matches — used to preview before bulk delete
app.get('/api/masters/count-by-date', requireAuth, requireAdmin, async (req, res) => {
  try {
    const date = req.query.date;
    if (!date) return res.status(400).json({ error:'date required' });
    if (!USE_DB) {
      const store = await readStore();
      const count = (store.masters||[]).filter(m => m.startDate === date).length;
      return res.json({ count });
    }
    await ensureSchema();
    const { rows } = await pool.query('SELECT COUNT(*) AS cnt FROM masters WHERE start_date = $1', [date]);
    return res.json({ count: Number(rows[0].cnt) });
  } catch (err) { return res.status(500).json({ error:err.message }); }
});

// Delete all checklist tasks whose due date (start_date) matches (Admin/HOD only)
app.delete('/api/masters/by-date', requireAuth, requireAdmin, async (req, res) => {
  try {
    const date = req.query.date;
    if (!date) return res.status(400).json({ error:'date required' });
    if (!USE_DB) {
      const store = await readStore();
      const before = (store.masters||[]).length;
      store.masters = (store.masters||[]).filter(m => m.startDate !== date);
      await writeStore(store);
      return res.json({ success:true, deleted: before - store.masters.length });
    }
    await ensureSchema();
    const backupId = await createBackup(`Before Delete Checklist Tasks due ${date}`).catch(()=>null);
    const result = await pool.query('DELETE FROM masters WHERE start_date = $1', [date]);
    return res.json({ success:true, deleted: result.rowCount, backupId });
  } catch (err) { return res.status(500).json({ error:err.message }); }
});

// ── Checklist Completions ─────────────────────────────────────────────────────
app.post('/api/checklist-completions', requireAuth, async (req, res) => {
  try {
    const { masterId } = req.body;
    if (!masterId) return res.status(400).json({ error:'masterId required' });
    if (!USE_DB) return res.json({ success:true });
    await ensureSchema();
    const sessUser = req.session?.user;
    const [master] = await q('SELECT assigned_to, task FROM masters WHERE id = $1', [masterId]);
    if (!master) return res.status(404).json({ error:'Checklist task not found' });
    if (!canWriteMaster(sessUser, master)) return res.status(403).json(FORBIDDEN);
    // Who completed it is the signed-in user, not whatever the request claimed —
    // `doer` used to be taken straight off the body, so a completion could be
    // filed under anybody's name.
    const doer = sessUser?.name || '';
    await withSeqId('checklist_completions', 'CC', 3, (id) =>
      pool.query('INSERT INTO checklist_completions (id,master_id,doer,completed_at,date) VALUES ($1,$2,$3,NOW(),CURRENT_DATE)', [id,masterId,doer||'']));
    // That may have been the series' last open occurrence — roll it forward
    // before replying so All Tasks shows the next due date on its refresh.
    await extendChecklistSeries({ assignedTo: master.assigned_to, task: master.task }).catch((e) => console.error('[checklist-extend]', e.message));
    return res.json({ success:true });
  } catch (err) { return res.status(500).json({ error:err.message }); }
});

app.get('/api/checklist-completions', requireAuth, async (req, res) => {
  try {
    await ensureSchema();
    // Each masters row is a single dated occurrence (recurring series are pre-generated as
    // separate rows), so callers (All Tasks) use this to know which occurrences have EVER
    // been completed, not just today — a completion doesn't expire when the day changes.
    // An explicit ?date= still scopes to one day for reporting-style callers.
    const dateFilter = req.query.date || null;
    /* ?idsOnly=1 — All Tasks only asks "has this occurrence ever been done?",
       so it needs one master_id per completed occurrence, not every completion
       row with its timestamps. Same shape ({ master_id }) and same scoping. */
    const idsOnly = req.query.idsOnly === '1' && !dateFilter;
    if (!USE_DB) {
      const store = await readStore();
      const ids = [...new Set([...(store.completedMasterIds || []), ...((store.checklistCompletions || []).map(c => c.masterId || c.master_id))])];
      return res.json(ids.filter(Boolean).map(id => ({ master_id: id })));
    }
    if (idsOnly) {
      const admin = isAdminUser(req.session?.user);
      const rows = admin
        ? await q('SELECT DISTINCT master_id FROM checklist_completions')
        : await q('SELECT DISTINCT cc.master_id FROM checklist_completions cc JOIN masters m ON m.id = cc.master_id WHERE LOWER(TRIM(m.assigned_to)) = LOWER(TRIM($1))', [req.session?.user?.name || '']);
      return res.json(rows);
    }
    if (!isAdminUser(req.session?.user)) {
      let sql = `SELECT cc.* FROM checklist_completions cc JOIN masters m ON m.id = cc.master_id WHERE LOWER(TRIM(m.assigned_to)) = LOWER(TRIM($1))`;
      const params = [req.session?.user?.name || ''];
      if (dateFilter) { sql += ' AND cc.date = $2'; params.push(dateFilter); }
      sql += ' ORDER BY cc.completed_at DESC';
      const { rows } = await pool.query(sql, params);
      return res.json(rows);
    }
    let sql = 'SELECT * FROM checklist_completions';
    const params = [];
    if (dateFilter) { sql += ' WHERE date = $1'; params.push(dateFilter); }
    sql += ' ORDER BY completed_at DESC';
    const { rows } = await pool.query(sql, params);
    return res.json(rows);
  } catch (err) {
    console.error('[api/checklist-completions]', err);
    return res.status(500).json({ error: err.message });
  }
});

// Reopen a checklist task: undo its completion so it shows as pending again.
app.delete('/api/checklist-completions', requireAuth, async (req, res) => {
  try {
    const masterId = req.query.masterId;
    if (!masterId) return res.status(400).json({ error:'masterId required' });
    if (!USE_DB) return res.json({ success:true });
    await ensureSchema();
    const [master] = await q('SELECT assigned_to FROM masters WHERE id = $1', [masterId]);
    if (!master) return res.status(404).json({ error:'Checklist task not found' });
    if (!canWriteMaster(req.session?.user, master)) return res.status(403).json(FORBIDDEN);
    await pool.query('DELETE FROM checklist_completions WHERE master_id=$1', [masterId]);
    return res.json({ success:true });
  } catch (err) { return res.status(500).json({ error:err.message }); }
});

// ── Departments master ────────────────────────────────────────────────────────
// One list, one endpoint, every Department dropdown in the app. Adding is open
// to any signed-in user because the "+ Add new department" option lives inside
// the forms themselves (Inward/Outward, PR, PO, Daily Task) — the store hand who
// hits a missing department mid-entry has to be able to add it without an Admin.
// Deleting is Admin/HOD only, and only ever removes the name from future
// dropdowns: departments are stored on past records as plain text, so nothing
// already saved changes.

app.get('/api/departments', requireAuth, async (req, res) => {
  try { return res.json(await listDepartments()); }
  catch (e) { return res.status(500).json({ error: e.message }); }
});

app.post('/api/departments', requireAuth, async (req, res) => {
  try {
    // Title-cased on the way in so the list itself never mixes "PACKING DEPT."
    // with "Packing Dept." — see titleCaseDept.
    const name = titleCaseDept(req.body?.name);
    if (!name) return res.status(400).json({ error: 'Department name is required' });
    if (name.length > 128) return res.status(400).json({ error: 'Department name is too long (max 128 characters)' });

    const existing = await listDepartments();
    // Case-insensitive so "Packing Dept." can't come back a second time as
    // "packing dept." and split the same shop floor across two dropdown entries.
    const dupe = existing.find(d => d.toLowerCase() === name.toLowerCase());
    if (dupe) return res.status(409).json({ error: `"${dupe}" already exists in the department list` });

    if (!USE_DB) {
      const store = await readStore();
      store.departments = (Array.isArray(store.departments) && store.departments.length)
        ? store.departments
        : FACTORY_DEPARTMENTS.slice();
      store.departments.push(name);
      await writeStore(store);
      return res.json({ success: true, name, departments: store.departments });
    }

    await ensureSchema();
    const idRows = await q("SELECT MAX(CAST(SUBSTRING(id,4) AS UNSIGNED)) AS maxnum FROM departments WHERE id REGEXP '^DEP[0-9]+'");
    const id = 'DEP' + ((parseInt(idRows[0]?.maxnum) || 0) + 1).toString().padStart(3, '0');
    const ordRows = await q('SELECT MAX(sort_order) AS maxord FROM departments');
    const sortOrder = (parseInt(ordRows[0]?.maxord) || 0) + 10;
    await pool.query('INSERT INTO departments (id,name,sort_order) VALUES ($1,$2,$3)', [id, name, sortOrder]);
    return res.json({ success: true, name, departments: await listDepartments() });
  } catch (e) { return res.status(500).json({ error: e.message }); }
});

app.delete('/api/departments', requireAuth, requireAdmin, async (req, res) => {
  try {
    const name = String(req.query.name || '').trim();
    if (!name) return res.status(400).json({ error: 'Department name is required' });

    if (!USE_DB) {
      const store = await readStore();
      const list = (Array.isArray(store.departments) && store.departments.length)
        ? store.departments
        : FACTORY_DEPARTMENTS.slice();
      store.departments = list.filter(d => d.toLowerCase() !== name.toLowerCase());
      await writeStore(store);
      return res.json({ success: true, departments: store.departments });
    }

    await ensureSchema();
    await pool.query('DELETE FROM departments WHERE LOWER(name) = LOWER($1)', [name]);
    return res.json({ success: true, departments: await listDepartments() });
  } catch (e) { return res.status(500).json({ error: e.message }); }
});

// ── Users ─────────────────────────────────────────────────────────────────────
app.get('/api/users', requireAuth, async (req, res) => {
  if (!USE_DB) {
    const store = await readStore();
    return res.json((store.users||[]).map(({ password_hash, ...u }) => u));
  }
  await ensureSchema();
  // notifEmail rides along from the profile table. The edit form has carried a
  // "Notification Email" field since it existed; without this join it always
  // reopened blank, whatever had been saved.
  //
  // ?lite=1 leaves out `picture`. The avatars are base64 blobs of up to ~100KB
  // each, and most callers (Dashboard, All Tasks, FMS, Help Ticket) only want
  // names and departments for a dropdown — they were downloading every photo
  // in the company on every open. Users and Profile still fetch the full rows.
  const lite = req.query.lite === '1';
  // ?self=1 — just the caller's own row (Profile used to pull every user, with
  // every photo, only to .find() itself). Same columns and same field rules.
  const self = req.query.self === '1';
  const cols = lite
    ? 'u.id, u.name, u.email, u.phone, u.department, u.branch, u.roles, u.active, u.permissions, u.leave_approver, u.substitute_approver, u.created_at'
    : 'u.*';
  const rows = await q(`SELECT ${cols}, p.notification_email AS notif_email
                          FROM users u LEFT JOIN profile p ON p.user_id = u.id${self ? ' WHERE u.id = $1' : ''} ORDER BY u.id`,
                       self ? [req.session?.user?.id || ''] : undefined);
  const out = rows.map(({ password_hash, notif_email, ...u }) =>
    ({ ...u, notifEmail: notif_email || '', permissions: parsePermissions(u.permissions) }));
  // roles/permissions is a full map of who holds Admin/HOD and exactly what
  // each account can do — useful social-engineering reconnaissance, and not
  // needed by the dropdowns (Dashboard/All Tasks/FMS/Help Ticket) that were
  // the reason ?lite=1 exists. Only the admin-only Users page needs it on
  // OTHER people's rows; everyone can still see their own via /auth/session.
  if (!isAdminUser(req.session?.user) && !(await canManageUsers(req.session?.user))) {
    return res.json(out.map(({ roles, permissions, phone, leave_approver, substitute_approver, ...rest }) => rest));
  }
  return res.json(out);
});

/* The Users form's "Notification Email" writes here — the same profile row the
   person can set themselves from Profile, and the same one every mailer reads
   through notifyAddressFor. For years the form collected this field and the
   server dropped it on the floor, which is why leave approvals kept going to
   dead @laltd.in inboxes no matter what was typed in. */
async function saveNotifEmail(userId, value) {
  if (!USE_DB || !userId) return;
  const v = String(value || '').trim();
  await pool.query(
    `INSERT INTO profile (user_id, notification_email) VALUES ($1,$2)
     ON CONFLICT (user_id) DO UPDATE SET notification_email = $3`,
    [userId, v, v],
  );
}

// The DB stores permissions as a JSON TEXT column — routes that SELECT * and forward the
// row straight to the client must parse it, or the frontend receives a raw string, "perm.pages"
// is always undefined, and every page-access checkbox silently falls back to its unrestricted
// default no matter what was actually saved.
function parsePermissions(raw) {
  if (!raw) return null;
  if (typeof raw !== 'string') return raw;
  try { return JSON.parse(raw); } catch { return null; }
}

// Default page access for newly created (non-Admin/HOD) users — must match keys in
// ALL_PAGES (public/js/pages/users.js). Everything else stays hidden until an Admin
// grants it from the Access tab.
const DEFAULT_USER_PAGES = ['all-tasks', 'approvals', 'scheduler', 'announcements', 'help-ticket', 'mis', 'profile'];
function defaultPermissionsFor(roles) {
  const list = Array.isArray(roles) ? roles : String(roles || '').split(',').map(r => r.trim());
  if (list.includes('Admin') || list.includes('HOD')) return null;
  return { pages: DEFAULT_USER_PAGES, features: {} };
}

/* 18 Dec 2026: HR → Employees "+ Create a new login" lands here (handed to the
   HR module as ctx.createLogin). A plain User login with the default page set
   and no password — they sign in with DEFAULT_PASSWORD and must change it. A
   login already on that email is linked instead of making a second one. */
async function createLoginForEmployee(p) {
  const email = String(p.email || '').trim().toLowerCase();
  const name = String(p.name || '').trim();
  if (!email || !name) throw new Error('Name and email are needed for a login');
  if (isSuperAdminEmail(email)) throw new Error(RESERVED_EMAIL_MSG);
  await ensureSchema();
  const ex = await q('SELECT id FROM users WHERE LOWER(email) = $1 ORDER BY active DESC LIMIT 1', [email]);
  if (ex.length) return { id: ex[0].id, existing: true };
  const roles = ['User'];
  const perms = defaultPermissionsFor(roles);
  const dept = await canonicalDept(p.department);
  const id = await withSeqId('users', 'U', 3, (newId) =>
    pool.query('INSERT INTO users (id,name,email,phone,department,branch,roles,active,password_hash,permissions,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,1,NULL,$8,NOW())',
      [newId, name, email, String(p.phone || ''), dept, String(p.branch || ''), roles.join(','), JSON.stringify(perms)]));
  syncUsers_gs().catch(() => {});
  return { id, created: true };
}

app.post('/api/users', requireAuth, requireUsersPage, async (req, res) => {
  const body = req.body;
  if (Array.isArray(body.bulk)) {
    for (const row of body.bulk) {
      const bad = await usersAdminGuard(req.session.user, null, parseRoles(row.role || '', row.user_role || ''));
      if (bad) return res.status(403).json({ error: bad });
    }
    try {
      let inserted=0; const errors=[];
      if (!USE_DB) {
        const store = await readStore();
        store.users = store.users || [];
        for (const [i,row] of body.bulk.entries()) {
          const name=(row.name||'').trim(); const email=(row.email||'').trim().toLowerCase();
          if (!name||!email) { errors.push(`Row ${i+1}: name/email missing`); continue; }
          if (store.users.find(u=>(u.email||'').toLowerCase()===email && (u.name||'').trim().toLowerCase()===name.toLowerCase())) { errors.push(`Row ${i+1}: ${name} <${email}> already exists`); continue; }
          const lastNum = store.users.reduce((max,u)=>{ const n=parseInt((u.id||'').replace(/[^0-9]/g,''))||0; return n>max?n:max; },0);
          const id = 'U'+(lastNum+1).toString().padStart(3,'0');
          const roles = parseRoles(row.role||'', row.user_role||'');
          const hash = row.password ? await bcrypt.hash(row.password, 10) : null;
          store.users.push({ id, name, email, phone:row.phone||'', department: await canonicalDept(row.department), roles, active:true, password_hash:hash, permissions: defaultPermissionsFor(roles), createdAt:new Date().toISOString() });
          inserted++;
        }
        await writeStore(store);
        return res.status(201).json({ success:true, inserted, errors });
      }
      await ensureSchema();
      const maxRow = await q("SELECT MAX(CAST(SUBSTRING(id,2) AS UNSIGNED)) AS maxnum FROM users WHERE id REGEXP '^U[0-9]+'");
      let lastNum = (maxRow.length && maxRow[0].maxnum) ? parseInt(maxRow[0].maxnum)||0 : 0;
      for (const [i,row] of body.bulk.entries()) {
        const name=(row.name||'').trim(); const email=(row.email||'').trim().toLowerCase();
        if (!name||!email) { errors.push(`Row ${i+1}: name/email missing`); continue; }
        const ex = await q('SELECT id FROM users WHERE LOWER(email) = $1 AND LOWER(name) = $2', [email, name.toLowerCase()]);
        if (ex.length) { errors.push(`Row ${i+1}: ${name} <${email}> already exists`); continue; }
        lastNum++;
        const id = 'U'+lastNum.toString().padStart(3,'0');
        const roles = parseRoles(row.role||'', row.user_role||'');
        const hash = row.password ? await bcrypt.hash(row.password, 10) : null;
        const perms = defaultPermissionsFor(roles);
        try {
          await pool.query('INSERT INTO users (id,name,email,phone,department,roles,active,password_hash,permissions,created_at) VALUES ($1,$2,$3,$4,$5,$6,1,$7,$8,NOW())', [id,name,email,row.phone||'',await canonicalDept(row.department),roles.join(','),hash,perms?JSON.stringify(perms):null]);
          inserted++;
        } catch(ie) {
          if (ie.code==='ER_DUP_ENTRY'||ie.code==='23505') { errors.push(`Row ${i+1}: ${email} already exists (id conflict)`); lastNum--; }
          else throw ie;
        }
      }
      syncUsers_gs().catch(()=>{});
      return res.status(201).json({ success:true, inserted, errors });
    } catch(e) {
      console.error('POST /api/users bulk error:', e.message);
      return res.status(500).json({ error: e.message || 'Bulk insert failed' });
    }
  }

  if (!body.name||!body.email) return res.status(400).json({ error:'Name and email required' });
  if (isSuperAdminEmail(body.email)) return res.status(403).json({ error: RESERVED_EMAIL_MSG });
  const badRole = await usersAdminGuard(req.session.user, null, body.roles);
  if (badRole) return res.status(403).json({ error: badRole });

  if (!USE_DB) {
    const store = await readStore();
    const users = store.users||[];
    if (users.find(u=>(u.email||'').toLowerCase()===body.email.trim().toLowerCase() && (u.name||'').trim().toLowerCase()===body.name.trim().toLowerCase())) return res.status(400).json({ error:'A user with this name and email already exists' });
    const lastNum = users.reduce((max,u)=>{ const n=parseInt((u.id||'').replace('U',''))||0; return n>max?n:max; },0);
    const id = 'U'+(lastNum+1).toString().padStart(3,'0');
    const roles = body.roles?.length ? body.roles : ['User'];
    const newUser = { id, name:body.name.trim(), email:body.email.trim(), phone:body.phone||'', department: await canonicalDept(body.department), branch:body.branch||'', leave_approver: body.leave_approver || null, roles, active:true, permissions: defaultPermissionsFor(roles), createdAt:new Date().toISOString() };
    users.push(newUser); store.users=users;
    await writeStore(store);
    return res.status(201).json(newUser);
  }

  try {
    await ensureSchema();
    const ex = await q('SELECT id FROM users WHERE LOWER(email) = $1 AND LOWER(name) = $2', [body.email.trim().toLowerCase(), body.name.trim().toLowerCase()]);
    if (ex.length) return res.status(400).json({ error: 'A user with this name and email already exists' });
    const roles = body.roles?.length ? body.roles : ['User'];
    const hash = body.password ? await bcrypt.hash(body.password, 10) : null;
    const perms = defaultPermissionsFor(roles);
    const dept = await canonicalDept(body.department);
    /* The id came from `ORDER BY id DESC LIMIT 1`, which is a STRING sort: past
       U999, 'U999' sorts above 'U1000', so every user created after that got a
       duplicate id. The bulk-import path directly above always did this
       numerically — the two halves of the same screen disagreed. */
    const id = await withSeqId('users', 'U', 3, (newId) =>
      pool.query('INSERT INTO users (id,name,email,phone,department,branch,leave_approver,substitute_approver,roles,active,password_hash,permissions,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,1,$10,$11,NOW())', [newId,body.name.trim(),body.email.trim().toLowerCase(),body.phone||'',dept,body.branch||'',body.leave_approver||null,body.substitute_approver||null,roles.join(','),hash,perms?JSON.stringify(perms):null]));
    if (body.picture) {
      try { await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS picture TEXT DEFAULT NULL'); } catch {}
      await pool.query('UPDATE users SET picture=$1 WHERE id=$2', [body.picture,id]);
      safeUploadUserPhotoToDrive(body.pictureOriginal || body.picture, { userId: id, userName: body.name.trim() });
    }
    const result = await q('SELECT * FROM users WHERE id = $1', [id]);
    syncUsers_gs().catch(()=>{});
    if (body.notifEmail !== undefined) await saveNotifEmail(id, body.notifEmail);
    // 18 Dec 2026: the HR employee record comes with the login (ticked by
    // default in Add User), so HR does not add the same person again.
    let employee = null;
    if (body.addEmployee !== false) {
      try { employee = await hrms.employeeForLogin({ id, name: body.name, email: body.email, phone: body.phone, department: dept, branch: body.branch }); }
      catch (e) { console.error('[users] HR employee for new login failed:', e.message); employee = { error: e.message }; }
    }
    const { password_hash, ...created } = result[0];
    return res.status(201).json({ ...created, permissions: parsePermissions(created.permissions), employee });
  } catch(e) {
    console.error('POST /api/users error:', e.message);
    return res.status(500).json({ error: e.message || 'Failed to create user' });
  }
});

app.patch('/api/users', requireAuth, requireUsersPage, async (req, res) => {
  try {
    const body = req.body;
    if (!body.id) return res.status(400).json({ error:'id required' });
    const badRole = await usersAdminGuard(req.session.user, body.id, body.roles);
    if (badRole) return res.status(403).json({ error: badRole });
    // Without this, any Admin or HOD could point a user row (their own
    // included) at the owner's login address and inherit every owner-only
    // guard in the app — isSuperAdmin() matches on email alone. The row that
    // ALREADY holds that address can still be edited normally.
    if (isSuperAdminEmail(body.email) && !(await isSuperAdminUserId(body.id))) {
      return res.status(403).json({ error: RESERVED_EMAIL_MSG });
    }
    if (!USE_DB) {
      const store = await readStore();
      const user = (store.users||[]).find(u=>u.id===body.id);
      if (!user) return res.status(404).json({ error:'Not found' });
      if (body.name!==undefined) user.name=body.name;
      if (body.email!==undefined) user.email=body.email;
      if (body.phone!==undefined) user.phone=body.phone;
      if (body.department!==undefined) user.department=await canonicalDept(body.department);
      if (body.branch!==undefined) user.branch=body.branch;
      if (body.leave_approver!==undefined) user.leave_approver=body.leave_approver||null;
      if (body.substitute_approver!==undefined) user.substitute_approver=body.substitute_approver||null;
      if (body.roles!==undefined) user.roles=Array.isArray(body.roles)?body.roles:body.roles.split(',').map(r=>r.trim());
      if (body.active!==undefined) user.active=body.active;
      if (body.permissions!==undefined) user.permissions=body.permissions;
      await writeStore(store);
      return res.json(user);
    }
    await ensureSchema();
    const roles = body.roles ? (Array.isArray(body.roles)?body.roles.join(','):body.roles) : null;
    // Left null when the form didn't send the field at all (COALESCE keeps what is
    // stored); an empty string still clears it, as before.
    const dept = body.department == null ? null : await canonicalDept(body.department);
    /* Built as a list rather than one interpolated string, because the numbers
       on the placeholders have to ASCEND in the order they appear in the text.
       pgToMysql rewrites every $N to a bare '?', so MySQL binds by where a
       placeholder sits, not by the number on it. This statement used to append
       an optional ', leave_approver=$9' AFTER the SET list but BEFORE 'WHERE
       id=$8' — so on MariaDB the last two arguments swapped, and picking a
       Leave Approver ran

         UPDATE users SET name='<edited user>', ... WHERE id='<the approver>'

       against the approver's own row. It only ever surfaced as "Duplicate entry
       ... for key 'users_name_email_key'" because that index refused to give two
       rows the same name and email; without it the approver's name, email,
       phone, department and branch would have been silently overwritten.

       leave_approver is a plain assignment rather than COALESCE, so clearing it
       (picking "— None —") actually clears it. COALESCE would read the null as
       "leave alone" and the field could never be unset. */
    const sets = [
      'name=COALESCE(?,name)', 'email=COALESCE(?,email)', 'phone=COALESCE(?,phone)',
      'department=COALESCE(?,department)', 'branch=COALESCE(?,branch)',
      'roles=COALESCE(?,roles)', 'active=COALESCE(?,active)',
    ];
    const vals = [
      body.name??null, body.email??null, body.phone??null, dept, body.branch??null, roles,
      body.active===undefined?null:(body.active?1:0),
    ];
    if (body.leave_approver!==undefined) {
      sets.push('leave_approver=?');
      vals.push(body.leave_approver||null);
    }
    if (body.substitute_approver!==undefined) {
      sets.push('substitute_approver=?');
      vals.push(body.substitute_approver||null);
    }
    vals.push(body.id);
    let ph = 0;
    await pool.query(
      `UPDATE users SET ${sets.join(', ')} WHERE id=?`.replace(/\?/g, () => '$' + (++ph)),
      vals,
    );
    // The Notification Email box on the same form. Sent as '' to clear.
    if (body.notifEmail !== undefined) await saveNotifEmail(body.id, body.notifEmail);
    if (body.picture!==undefined) {
      try { await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS picture TEXT DEFAULT NULL'); } catch {}
      await pool.query('UPDATE users SET picture=$1 WHERE id=$2', [body.picture,body.id]);
      // Only on a real upload — clearing the photo shouldn't archive anything.
      if (body.picture) safeUploadUserPhotoToDrive(body.pictureOriginal || body.picture, { userId: body.id, userName: body.name || '' });
    }
    if (body.permissions!==undefined) {
      const permStr = body.permissions === null ? null : JSON.stringify(body.permissions);
      await pool.query('UPDATE users SET permissions=$1 WHERE id=$2', [permStr, body.id]);
    }
    // Deactivating somebody has to actually lock them out. Their session is not
    // re-checked against the users row on each request, so without this an
    // account switched off in the morning kept working until its session aged out.
    if (body.active !== undefined && !body.active && sessionStore) {
      await sessionStore.destroyByUser(body.id).catch(() => {});
    }
    const result = await q('SELECT * FROM users WHERE id = $1', [body.id]);
    if (!result.length) return res.status(404).json({ error:'Not found' });
    syncUsers_gs().catch(()=>{});
    const { password_hash, ...updated } = result[0];
    return res.json({ ...updated, permissions: parsePermissions(updated.permissions) });
  } catch (err) { console.error('[PATCH /api/users]',err); return res.status(500).json({ error:err.message }); }
});

app.delete('/api/users', requireAuth, requireUsersPage, async (req, res) => {
  const id = req.query.id;
  if (!id) return res.status(400).json({ error:'id required' });
  const badRole = await usersAdminGuard(req.session.user, id);
  if (badRole) return res.status(403).json({ error: badRole });
  if (!USE_DB) {
    const store = await readStore();
    store.users=(store.users||[]).filter(u=>u.id!==id);
    await writeStore(store);
    return res.json({ success:true });
  }
  await ensureSchema();
  await pool.query('DELETE FROM users WHERE id = $1', [id]);
  // Same reasoning as deactivation above — a deleted user with a live session
  // was still a signed-in user.
  if (sessionStore) await sessionStore.destroyByUser(id).catch(() => {});
  syncUsers_gs().catch(()=>{});
  return res.json({ success:true });
});

// ── Users: set-password ───────────────────────────────────────────────────────
app.post('/api/users/set-password', requireAuth, requireUsersPage, async (req, res) => {
  const { userId, password } = req.body;
  if (!userId||!password||password.length<6) return res.status(400).json({ error:'userId and password (min 6 chars) required' });
  const badRole = await usersAdminGuard(req.session.user, userId);
  if (badRole) return res.status(403).json({ error: badRole });
  const hash = await bcrypt.hash(password, 10);
  const now = Date.now();
  if (!USE_DB) {
    const store = await readStore();
    const user = (store.users||[]).find(u=>u.id===userId);
    if (!user) return res.status(404).json({ error:'User not found' });
    user.password_hash=hash; user.forceLogoutAfter=now;
    await writeStore(store);
    return res.json({ success:true });
  }
  await ensureSchema();
  await pool.query('UPDATE users SET password_hash=$1 WHERE id=$2', [hash,userId]);
  // A reset that leaves the old sessions alive isn't a reset: requireAuth only
  // looks at the session, never back at the users row, so before this the
  // account stayed usable on every device it was already signed in on for the
  // full 30-day session lifetime.
  if (sessionStore) await sessionStore.destroyByUser(userId).catch(() => {});
  return res.json({ success:true });
});

// Super-admin only: drop every stored session belonging to a user, which signs
// them out on every device the moment their next request lands. Hiding the
// button in the UI is cosmetic — requireSuperAdmin is the actual gate.
app.post('/api/users/signout-all', requireAuth, requireSuperAdmin, async (req, res) => {
  const everyone = req.body?.all === true;
  const userId   = String(req.body?.userId || '').trim();
  if (!everyone && !userId) return res.status(400).json({ error: 'userId required' });
  if (!sessionStore) return res.status(503).json({ error: 'Sessions are not stored in the database on this deployment' });
  try {
    // Catch any session row still missing its user_id before deleting by it.
    await sessionStore.backfillUserIds().catch(() => {});
    // The bulk case deliberately spares req.sessionID: the caller stays signed
    // in on this tab, and signs themselves out from their own row if they want.
    const { rowCount } = everyone
      ? await sessionStore.destroyAllExcept(req.sessionID)
      : await sessionStore.destroyByUser(userId);
    console.log('[signout-all]', everyone ? 'EVERYONE' : userId, 'sessions dropped:', rowCount || 0,
                'by', req.session.user?.email || '');
    return res.json({ success: true, sessions: rowCount || 0 });
  } catch (err) { return res.status(500).json({ error: err.message }); }
});

// ── Holidays ──────────────────────────────────────────────────────────────────
app.get('/api/holidays', requireAuth, async (req, res) => {
  try {
    await ensureSchema();
    const { rows } = await pool.query('SELECT id, date, name, type FROM holidays ORDER BY date ASC');
    return res.json(rows);
  } catch (err) { return res.status(500).json({ error:err.message }); }
});

// Adding a holiday moves payroll and the muster roll for the whole company,
// so it is Admin/HOD only. The button was hidden from everyone else but the
// route never checked — hiding a button is not a permission.
app.post('/api/holidays', requireAuth, requireAdmin, async (req, res) => {
  try {
    await ensureSchema();
    const b = req.body;
    if (Array.isArray(b.bulk)) {
      let inserted=0, skipped=0;
      for (const row of b.bulk) {
        const date=normDate(row.date); const name=(row.name||'').trim();
        if (!date||!name) { skipped++; continue; }
        await withSeqId('holidays', 'H', 3, (id) =>
          pool.query('INSERT INTO holidays (id,date,name,type) VALUES ($1,$2,$3,$4)', [id,date,name,row.type||'Holiday']));
        inserted++;
      }
      return res.status(201).json({ success:true, inserted, skipped });
    }
    const date=normDate(b.date); const name=(b.name||'').trim();
    if (!date||!name) return res.status(400).json({ error:'date and name required' });
    const id = await withSeqId('holidays', 'H', 3, (newId) =>
      pool.query('INSERT INTO holidays (id,date,name,type) VALUES ($1,$2,$3,$4)', [newId,date,name,b.type||'Holiday']));
    return res.status(201).json({ success:true, id });
  } catch (err) { return res.status(500).json({ error:err.message }); }
});

// Same for removing one — see the note on POST above.
app.delete('/api/holidays', requireAuth, requireAdmin, async (req, res) => {
  try {
    await ensureSchema();
    const id = req.query.id;
    if (!id) return res.status(400).json({ error:'id required' });
    await pool.query('DELETE FROM holidays WHERE id = $1', [id]);
    return res.json({ success:true });
  } catch (err) { return res.status(500).json({ error:err.message }); }
});

// Which checklist occurrences (masters rows) this person has ever completed —
// same scoping GET /api/checklist-completions itself uses (Admin/HOD see every
// completion, everyone else only completions on their own name's occurrences).
// A Set of master ids, since that's all a "done or not" check needs.
async function completedMasterIds(sessUser) {
  if (!USE_DB) return new Set();
  try {
    if (isAdminUser(sessUser)) {
      const rows = await q('SELECT master_id AS "masterId" FROM checklist_completions');
      return new Set(rows.map(r => r.masterId));
    }
    const rows = await q(
      `SELECT cc.master_id AS "masterId" FROM checklist_completions cc JOIN masters m ON m.id = cc.master_id WHERE LOWER(TRIM(m.assigned_to)) = LOWER(TRIM($1))`,
      [sessUser?.name || '']);
    return new Set(rows.map(r => r.masterId));
  } catch { return new Set(); }
}

// ── Scheduler ─────────────────────────────────────────────────────────────────
// One combined read for the Scheduler calendar: week-offs + holidays (from the
// same source the HRMS muster roll uses, see getWorkingDayContext), this
// person's due tasks, this person's own meetings (organized by them or naming
// them in attendees — "sab user ko apna apna hi dikhe", not a company-wide
// board everyone reads), all bounded to the visible date range.
//
// "Due tasks" is two different tables, both merged in the exact shape All
// Tasks already merges them in (see fetchData() in all-tasks.js): one-off
// delegations (GET /api/delegations' own due_date column), AND recurring
// checklist occurrences — each `masters` row IS one dated occurrence, its
// `start_date` IS that occurrence's due date (see GET /api/masters' own
// comment on this), and it's "done" once completedMasterIds() above says so.
// Reading delegations alone was most of the calendar staying blank: the
// day-to-day checklist is where most assigned tasks actually live.
app.get('/api/scheduler', requireAuth, async (req, res) => {
  try {
    await ensureSchema();
    const from = normDate(req.query.from);
    const to = normDate(req.query.to);
    if (!from || !to) return res.status(400).json({ error: 'from and to (YYYY-MM-DD) are required' });

    const { weekOffs, holidays: holidayMap } = await getWorkingDayContext();
    const holidays = [...holidayMap.entries()]
      .filter(([date]) => date >= from && date <= to)
      .map(([date, name]) => ({ date, name }))
      .sort((a, b) => (a.date < b.date ? -1 : 1));

    const sessUser = req.session?.user;
    const userId = sessUser?.id;
    const userName = sessUser?.name || '';
    const isHOD = isHODUser(sessUser);
    const isTrueAdmin = isTrueAdminUser(sessUser);

    let tasks;
    if (!USE_DB) {
      const store = await readStore();
      let rows = (store.delegations || [])
        .filter(d => { const due = d.dueDate || d.due_date; return due && due >= from && due <= to; })
        .map(d => ({ id: d.id, description: d.description, dueDate: d.dueDate || d.due_date, doerId: d.doerId, doer: d.doer, delegatedBy: d.delegatedBy, status: d.status, priority: d.priority || 'Low' }));
      if (!isTrueAdmin) {
        if (isHOD) {
          const myFreshDept = (store.users || []).find(u => u.id === userId)?.department || '';
          const teamNames = new Set((store.users || []).filter(u => normDept(u.department) === normDept(myFreshDept)).map(u => (u.name || '').toLowerCase()));
          rows = rows.filter(d => teamNames.has((d.doer || '').toLowerCase()) || d.doerId === userId || d.delegatedBy === userId);
        } else {
          rows = rows.filter(d => d.doerId === userId || (d.doer || '').toLowerCase() === userName.toLowerCase() || d.delegatedBy === userId);
        }
      }
      tasks = rows;
    } else {
      let sqlWhere = `WHERE due_date BETWEEN $1 AND $2`;
      const params = [from, to];
      if (isTrueAdmin) {
        // Unscoped beyond the date range — only a true company-wide Admin.
      } else if (isHOD) {
        // See the matching comment on GET /api/delegations: each `?` needs its
        // own param on the MySQL path, never a reused placeholder number.
        sqlWhere += ` AND (doer_id IN (SELECT id FROM users WHERE LOWER(TRIM(department))=(SELECT LOWER(TRIM(department)) FROM users WHERE id=$3)) OR doer_id=$4 OR LOWER(doer)=LOWER($5) OR delegated_by=$6)`;
        params.push(userId, userId, userName, userId);
      } else {
        sqlWhere += ` AND (doer_id=$3 OR LOWER(doer)=LOWER($4) OR delegated_by=$5)`;
        params.push(userId, userName, userId);
      }
      const rows = await q(`SELECT id, description, due_date AS "dueDate", doer_id AS "doerId", doer, delegated_by AS "delegatedBy", status, priority FROM delegations ${sqlWhere} ORDER BY due_date ASC`, params);
      tasks = rows.map(t => ({ ...t, dueDate: toDateStr(t.dueDate) }));
    }

    let checklistTasks;
    if (!USE_DB) {
      const store = await readStore();
      let rows = (store.masters || []).filter(m => m.startDate && m.startDate >= from && m.startDate <= to);
      if (!isTrueAdmin) {
        if (isHOD) {
          const myFreshDept = (store.users || []).find(u => u.id === userId)?.department || '';
          const teamNames = new Set((store.users || []).filter(u => normDept(u.department) === normDept(myFreshDept)).map(u => (u.name || '').toLowerCase()));
          rows = rows.filter(m => teamNames.has((m.assignedTo || '').toLowerCase()));
        } else {
          rows = rows.filter(m => (m.assignedTo || '').toLowerCase() === userName.toLowerCase());
        }
      }
      checklistTasks = rows.map(m => ({ id: m.id, description: m.task, dueDate: m.startDate, doerId: null, doer: m.assignedTo || '', delegatedBy: null, status: 'pending', priority: 'Low' }));
    } else {
      const rows = await q(`SELECT id, task, assigned_to AS "assignedTo", start_date AS "startDate" FROM masters WHERE start_date BETWEEN $1 AND $2`, [from, to]);
      let scoped = rows;
      if (!isTrueAdmin) {
        if (isHOD) {
          const teamRows = await q('SELECT LOWER(TRIM(name)) AS n FROM users WHERE LOWER(TRIM(department))=(SELECT LOWER(TRIM(department)) FROM users WHERE id=$1)', [userId]);
          const teamNames = new Set(teamRows.map(r => r.n));
          scoped = rows.filter(m => teamNames.has((m.assignedTo || '').trim().toLowerCase()));
        } else {
          scoped = rows.filter(m => (m.assignedTo || '').trim().toLowerCase() === userName.toLowerCase());
        }
      }
      const [leaveCtx, doneIds] = await Promise.all([getLeaveDayContext(), completedMasterIds(sessUser)]);
      checklistTasks = scoped.map(m => {
        const dueDate = toDateStr(m.startDate);
        const onLeave = leaveOn(leaveCtx, m.assignedTo, dueDate);
        const status = doneIds.has(m.id) ? 'done' : (onLeave ? 'leave' : 'pending');
        return { id: m.id, description: m.task, dueDate, doerId: null, doer: m.assignedTo || '', delegatedBy: null, status, priority: 'Low' };
      });
    }
    tasks = [...tasks, ...checklistTasks];

    const meetingRows = await q(
      `SELECT id, title, date, start_time AS "startTime", end_time AS "endTime", attendees, location, notes, created_by AS "createdBy", created_by_name AS "createdByName" FROM scheduler_meetings WHERE date BETWEEN $1 AND $2 ORDER BY date ASC, start_time ASC`,
      [from, to]);
    // attendees is a plain comma-joined name list (see POST /api/meetings), so
    // "am I on this one" is an exact, case-insensitive name match — the same
    // way delegations.doer is matched elsewhere in this file.
    const myNameLower = userName.toLowerCase();
    const mine = meetingRows.filter(m => m.createdBy === userId
      || String(m.attendees || '').split(',').map(a => a.trim().toLowerCase()).includes(myNameLower));
    const meetings = mine.map(m => ({ ...m, date: toDateStr(m.date) }));

    // The office's Google Calendar kept an "Employee Leaves" and a "Birthdays"
    // calendar; the Scheduler carries both so nobody has to look in two places.
    // Who is away and on which days only — the reason stays on the leave
    // request, which is visible to the applicant and their approver alone.
    // Management (the Directors' rows) is left off, as on every HR list.
    let leaves = [], birthdays = [];
    if (USE_DB) {
      const lvRows = await q(
        `SELECT l.id, l.leave_type AS "leaveType", l.from_date AS "fromDate", l.to_date AS "toDate", l.half_day AS "halfDay",
                COALESCE(e.name, l.user_name) AS name
           FROM leaves l LEFT JOIN hr_employees e ON e.id = l.employee_id
          WHERE l.status = 'Approved' AND l.from_date <= $1 AND l.to_date >= $2`,
        [to, from]).catch(() => []);
      const mgRows = await q(
        `SELECT id, name, from_date AS "fromDate", to_date AS "toDate", half_day AS "halfDay", note, reason, created_by_name AS "createdByName"
           FROM management_leaves WHERE from_date <= $1 AND to_date >= $2`,
        [to, from]).catch(() => []);
      leaves = lvRows.map(l => ({ ...l, fromDate: toDateStr(l.fromDate), toDate: toDateStr(l.toDate) }))
        .concat(mgRows.map(l => ({ ...l, mgmt: true, leaveType: 'Management', fromDate: toDateStr(l.fromDate), toDate: toDateStr(l.toDate) })))
        .sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
      const people = await q(
        `SELECT name, dob FROM hr_employees WHERE status = 'Active' AND dob IS NOT NULL AND COALESCE(emp_type, '') <> 'Director'`).catch(() => []);
      const fromY = Number(from.slice(0, 4)), toY = Number(to.slice(0, 4));
      for (const p of people) {
        const md = (toDateStr(p.dob) || '').slice(5);
        if (md.length !== 5) continue;
        for (let y = fromY; y <= toY; y++) {
          const date = `${y}-${md}`;
          if (date >= from && date <= to) birthdays.push({ date, name: p.name });
        }
      }
    }

    return res.json({ weekOffs: [...weekOffs], holidays, tasks, meetings, leaves, birthdays });
  } catch (err) { return res.status(500).json({ error: err.message }); }
});

// ── Management leave (Scheduler) ─────────────────────────────────────────────
// Directors' days away, entered by Admin/HOD — or anyone Users → Access has
// handed the 'management_leave' feature on the Scheduler page, e.g. Archana,
// who keeps the office calendar — and shown to everyone on the Scheduler as a
// leave. Not part of HR leave balances or payroll.
app.post('/api/management-leaves', requireAuth, requireFeature('scheduler', 'management_leave'), async (req, res) => {
  try {
    await ensureSchema();
    if (!USE_DB) return res.status(503).json({ error: 'Needs the database' });
    const b = req.body || {};
    const name = String(b.name || '').trim().slice(0, 255);
    const from = normDate(b.fromDate);
    const to = normDate(b.toDate || b.fromDate);
    if (!name || !from || !to) return res.status(400).json({ error: 'Name and dates are required' });
    if (to < from) return res.status(400).json({ error: 'To date is before From date' });
    const half = ['first', 'second'].includes(b.halfDay) && from === to ? b.halfDay : 'full';
    // Ahmedabad Office / On Leave, or any other reason typed in.
    const reason = String(b.reason || '').trim().replace(/\s+/g, ' ').slice(0, 120);
    if (!reason) return res.status(400).json({ error: 'Pick a reason' });
    const id = 'ML' + Date.now().toString(36).toUpperCase();
    await pool.query(
      'INSERT INTO management_leaves (id,name,from_date,to_date,half_day,note,reason,created_by,created_by_name) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
      [id, name, from, to, half, String(b.note || '').trim().slice(0, 500), reason, req.session.user?.id || null, req.session.user?.name || '']);
    return res.status(201).json({ success: true, id });
  } catch (e) { return res.status(500).json({ error: e.message }); }
});

// Edit one — Archana moves dates when a Director's plan changes. Same checks as add.
app.put('/api/management-leaves', requireAuth, requireFeature('scheduler', 'management_leave'), async (req, res) => {
  try {
    await ensureSchema();
    if (!USE_DB) return res.status(503).json({ error: 'Needs the database' });
    const id = String(req.query.id || '');
    if (!id) return res.status(400).json({ error: 'id required' });
    const b = req.body || {};
    const name = String(b.name || '').trim().slice(0, 255);
    const from = normDate(b.fromDate);
    const to = normDate(b.toDate || b.fromDate);
    if (!name || !from || !to) return res.status(400).json({ error: 'Name and dates are required' });
    if (to < from) return res.status(400).json({ error: 'To date is before From date' });
    const reason = String(b.reason || '').trim().replace(/\s+/g, ' ').slice(0, 120);
    if (!reason) return res.status(400).json({ error: 'Pick a reason' });
    const half = ['first', 'second'].includes(b.halfDay) && from === to ? b.halfDay : 'full';
    await pool.query(
      'UPDATE management_leaves SET name=$1, from_date=$2, to_date=$3, half_day=$4, note=$5, reason=$6 WHERE id=$7',
      [name, from, to, half, String(b.note || '').trim().slice(0, 500), reason, id]);
    return res.json({ success: true });
  } catch (e) { return res.status(500).json({ error: e.message }); }
});

app.delete('/api/management-leaves', requireAuth, requireFeature('scheduler', 'management_leave'), async (req, res) => {
  try {
    await ensureSchema();
    const id = String(req.query.id || '');
    if (!id) return res.status(400).json({ error: 'id required' });
    await pool.query('DELETE FROM management_leaves WHERE id=$1', [id]);
    return res.json({ success: true });
  } catch (e) { return res.status(500).json({ error: e.message }); }
});

// Scheduling a meeting is not admin-gated — anyone can put one on their own
// calendar, the same way anyone can raise a task. GET /api/scheduler only
// ever hands it back to the organizer and the named attendees, never the
// whole company. Cancelling one is restricted below to the organizer (or an
// Admin/HOD) so one attendee can't pull a meeting somebody else called.
/* ── Meeting links + invites ────────────────────────────────────────────────
   "Scheduler se bhi meeting link create kr sake — Zoom ya Meet pe link create
   ho jaye and attendees ko mail chala jaye" (26 Oct 2026). A meeting saved
   with the link box blank gets one made for it:
   - Zoom, when a Server-to-Server OAuth app is configured
     (ZOOM_ACCOUNT_ID / ZOOM_CLIENT_ID / ZOOM_CLIENT_SECRET, optional
     ZOOM_USER_ID, default "me");
   - otherwise Google Meet, when the service account has Workspace
     domain-wide delegation for calendar.events and GOOGLE_MEET_ORGANIZER
     names the mailbox it acts as (the event lands on that calendar);
   - otherwise none, and the meeting is saved as typed.
   A recurring series shares one link. Then every attendee with an email gets
   an invite with the link and an .ics, which adds it to their own calendar. */
const _IST_MIN = 330;
function _meetingStartEnd(date, startTime, endTime) {
  const st = /^\d{1,2}:\d{2}/.test(startTime || '') ? startTime : '10:00';
  const [y, m, d] = date.split('-').map(Number);
  const [sh, sm] = st.split(':').map(Number);
  const startUtc = new Date(Date.UTC(y, m - 1, d, sh, sm) - _IST_MIN * 60000);
  let mins = 60;
  if (/^\d{1,2}:\d{2}/.test(endTime || '')) {
    const [eh, em] = endTime.split(':').map(Number);
    const diff = (eh * 60 + em) - (sh * 60 + sm);
    if (diff > 0) mins = diff;
  }
  return { startUtc, endUtc: new Date(startUtc.getTime() + mins * 60000), mins, local: `${date}T${String(sh).padStart(2, '0')}:${String(sm).padStart(2, '0')}:00` };
}

let _zoomToken = { value: '', exp: 0 };
/* Whose account the link is made under: the person creating the meeting
   ("jo bhi user meeting create kr rha hai uske zoom ya meet ka link"), so they
   are its host. Zoom: their email as the Zoom user (it must be a user on the
   company's Zoom account); Google: their own calendar via delegation. Each
   falls back to the configured shared host when the creator has no account
   there, so a meeting still gets a link. */
async function _zoomMeetingLink({ title, date, startTime, endTime, notes, hostEmail }) {
  const { ZOOM_ACCOUNT_ID: acct, ZOOM_CLIENT_ID: id, ZOOM_CLIENT_SECRET: secret } = process.env;
  if (!acct || !id || !secret) return null;
  if (!_zoomToken.value || Date.now() > _zoomToken.exp) {
    const r = await fetch(`https://zoom.us/oauth/token?grant_type=account_credentials&account_id=${encodeURIComponent(acct)}`, {
      method: 'POST', headers: { Authorization: 'Basic ' + Buffer.from(`${id}:${secret}`).toString('base64') },
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.access_token) throw new Error('Zoom sign-in failed: ' + (j.reason || j.error || r.status));
    _zoomToken = { value: j.access_token, exp: Date.now() + (Number(j.expires_in || 3600) - 120) * 1000 };
  }
  const t = _meetingStartEnd(date, startTime, endTime);
  const hosts = [...new Set([hostEmail, process.env.ZOOM_USER_ID || 'me'].filter(Boolean))];
  let lastErr = '';
  for (const host of hosts) {
    const r = await fetch(`https://api.zoom.us/v2/users/${encodeURIComponent(host)}/meetings`, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + _zoomToken.value, 'Content-Type': 'application/json' },
      body: JSON.stringify({ topic: title.slice(0, 200), type: 2, start_time: t.local, timezone: 'Asia/Kolkata', duration: t.mins, agenda: (notes || '').slice(0, 2000),
        settings: { join_before_host: true, waiting_room: false } }),
    });
    const j = await r.json().catch(() => ({}));
    if (r.ok && j.join_url) return { provider: 'Zoom', link: j.join_url, host };
    lastErr = j.message || String(r.status);
    console.warn(`[meetings] Zoom host ${host} could not take the meeting: ${lastErr}`);
  }
  throw new Error('Zoom meeting create failed: ' + lastErr);
}

/* Google Meet is the company's choice (laltd.in is on Google Workspace, so
   every scheduler hosts on their own account and any number can run at once).
   The ERP acts as the creator through the service account's domain-wide
   delegation (scope calendar.events, set once in the Workspace Admin console;
   GOOGLE_MEET_DELEGATION=1 turns it on). The event is a real calendar event
   on the creator's calendar with the attendees on it, so Google itself sends
   the invite (and later the cancellation) and it lands in their calendars. A
   repeating ERP meeting is one repeating event with one Meet link. */
const _GCAL_RRULE = { daily: 'FREQ=DAILY', weekly: 'FREQ=WEEKLY', monthly: 'FREQ=MONTHLY' };
function _googleMeetOn() {
  const { email, key } = _resolveGoogleCredentials();
  const on = process.env.GOOGLE_MEET_ORGANIZER || /^(1|true|yes)$/i.test(process.env.GOOGLE_MEET_DELEGATION || '');
  return on && email && key ? { email, key } : null;
}
function _gcalAs(subject, creds) {
  const { google } = require('googleapis');
  const auth = new google.auth.JWT({ email: creds.email, key: creds.key, scopes: ['https://www.googleapis.com/auth/calendar.events'], subject });
  return google.calendar({ version: 'v3', auth });
}

async function _googleMeetLink(meeting) {
  const creds = _googleMeetOn();
  if (!creds) return null;
  const subjects = [...new Set([meeting.hostEmail, process.env.GOOGLE_MEET_ORGANIZER].filter(Boolean))];
  let lastErr = null;
  for (const subject of subjects) {
    try { return await _googleMeetAs(subject, meeting, creds); }
    catch (e) { lastErr = e; console.warn(`[meetings] Google Meet as ${subject} failed: ${e.message}`); }
  }
  if (lastErr) throw lastErr;
  return null;
}

async function _googleMeetAs(subject, { title, date, startTime, endTime, notes, clientName, attendees = [], freq = '', count = 1 }, creds) {
  const cal = _gcalAs(subject, creds);
  const t = _meetingStartEnd(date, startTime, endTime);
  const rule = _GCAL_RRULE[freq];
  const guests = attendees.filter(a => a.email && a.email.toLowerCase() !== String(subject).toLowerCase());
  const ev = await cal.events.insert({
    calendarId: 'primary', conferenceDataVersion: 1, sendUpdates: guests.length ? 'all' : 'none',
    requestBody: {
      summary: title,
      description: [notes || '', clientName ? `Client: ${clientName}` : '', 'Scheduled from the Lallubhai Amichand ERP.'].filter(Boolean).join('\n\n'),
      start: { dateTime: t.local, timeZone: 'Asia/Kolkata' },
      end: { dateTime: new Date(t.endUtc.getTime() + _IST_MIN * 60000).toISOString().slice(0, 19), timeZone: 'Asia/Kolkata' },
      recurrence: rule && count > 1 ? [`RRULE:${rule};COUNT=${count}`] : undefined,
      attendees: guests.map(a => ({ email: a.email, displayName: a.name })),
      conferenceData: { createRequest: { requestId: 'erp-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8), conferenceSolutionKey: { type: 'hangoutsMeet' } } },
    },
  });
  const link = ev.data.hangoutLink || ev.data.conferenceData?.entryPoints?.find(p => p.entryPointType === 'video')?.uri;
  if (!link) throw new Error('Google Calendar made the event but returned no Meet link');
  return { provider: 'Google Meet', link, host: subject, eventId: ev.data.id, invitesSent: guests.length };
}

/* Cancelling in the ERP cancels on Google too, which mails the attendees.
   One occurrence of a repeating event is found by its date and cancelled on
   its own; the rest of the series stays. */
async function _googleMeetCancel({ host, eventId, date, wholeSeries }) {
  const creds = _googleMeetOn();
  if (!creds || !host || !eventId) return false;
  const cal = _gcalAs(host, creds);
  if (wholeSeries) {
    await cal.events.delete({ calendarId: 'primary', eventId, sendUpdates: 'all' });
    return true;
  }
  const dayStart = new Date(Date.parse(date + 'T00:00:00Z') - _IST_MIN * 60000);
  const inst = await cal.events.instances({ calendarId: 'primary', eventId, timeMin: dayStart.toISOString(), timeMax: new Date(dayStart.getTime() + 86400000).toISOString() });
  const one = (inst.data.items || [])[0];
  if (one) await cal.events.delete({ calendarId: 'primary', eventId: one.id, sendUpdates: 'all' });
  else await cal.events.delete({ calendarId: 'primary', eventId, sendUpdates: 'all' }); // not repeating
  return true;
}

async function _autoMeetingLink(meeting) {
  // Google Meet first (the company's choice); Zoom only as a fallback.
  for (const make of [_googleMeetLink, _zoomMeetingLink]) {
    try {
      const got = await make(meeting);
      if (got) return got;
    } catch (e) { console.error('[meetings] auto link failed:', e.message); }
  }
  return null;
}

// Attendee names (as stored on the meeting) → login emails, deduped.
async function _meetingAttendeeEmails(names) {
  const list = [], missing = [];
  for (const n of names) {
    // An outside guest is entered as a plain email address, not a login name.
    if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(n)) {
      if (!list.some(a => a.email.toLowerCase() === n.toLowerCase())) list.push({ name: n, email: n });
      continue;
    }
    const u = await userByName(n);
    if (u?.email) { if (!list.some(a => a.email.toLowerCase() === u.email.toLowerCase())) list.push({ name: u.name, email: u.email }); }
    else missing.push(n);
  }
  return { list, missing };
}

function _meetingIcs({ uid, title, dates, startTime, endTime, link, notes, organizerName, organizerEmail, attendees }) {
  const stamp = (d) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const escIcs = (s) => String(s || '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
  const events = dates.map((date, i) => {
    const t = _meetingStartEnd(date, startTime, endTime);
    return ['BEGIN:VEVENT', `UID:${uid}-${i}@laltdoffice.com`, `DTSTAMP:${stamp(new Date())}`,
      `DTSTART:${stamp(t.startUtc)}`, `DTEND:${stamp(t.endUtc)}`, `SUMMARY:${escIcs(title)}`,
      `DESCRIPTION:${escIcs([link ? 'Join: ' + link : '', notes].filter(Boolean).join('\n\n'))}`,
      link ? `LOCATION:${escIcs(link)}` : '', link ? `URL:${link}` : '',
      organizerEmail ? `ORGANIZER;CN=${escIcs(organizerName)}:mailto:${organizerEmail}` : '',
      ...attendees.map(a => `ATTENDEE;CN=${escIcs(a.name)};ROLE=REQ-PARTICIPANT;RSVP=FALSE:mailto:${a.email}`),
      'END:VEVENT'].filter(Boolean).join('\r\n');
  });
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Lallubhai Amichand ERP//Scheduler//EN', 'METHOD:REQUEST', ...events, 'END:VCALENDAR'].join('\r\n');
}

async function sendMeetingInvites({ id, title, dates, startTime, endTime, link, provider, notes, clientName, organizer, attendeeNames }) {
  const mailer = getMailer();
  if (!mailer) return { mailed: 0, missing: attendeeNames };
  const { list: attendees, missing } = await _meetingAttendeeEmails(attendeeNames);
  if (!attendees.length) return { mailed: 0, missing };
  const org = organizer?.email ? organizer : (await userByName(organizer?.name)) || organizer || {};
  const when = (() => {
    const t = (s) => { if (!s) return ''; const [h, m] = s.split(':').map(Number); return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h >= 12 ? 'PM' : 'AM'}`; };
    const d = new Date(dates[0] + 'T00:00:00Z').toLocaleDateString('en-IN', { weekday: 'short', day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' });
    return `${d}${startTime ? ' · ' + t(startTime) + (endTime ? ' – ' + t(endTime) : '') : ''}${dates.length > 1 ? ` (and ${dates.length - 1} more)` : ''}`;
  })();
  const ics = _meetingIcs({ uid: id, title, dates, startTime, endTime, link, notes, organizerName: org.name || '', organizerEmail: org.email || '', attendees });
  await mailer.sendMail({
    from: `"Lallubhai Amichand ERP" <${process.env.SMTP_USER}>`,
    to: attendees.map(a => a.email).join(', '),
    cc: org.email && !attendees.some(a => a.email.toLowerCase() === String(org.email).toLowerCase()) ? org.email : undefined,
    subject: `Meeting: ${title} — ${when}`,
    html: _leaveMailHtml({
      heading: 'Meeting Invitation', colour: '#0150AA',
      lead: `<b>${escHtml(org.name || 'A colleague')}</b> has invited you to a meeting.`,
      rows: [['Title', escHtml(title)], ['When', escHtml(when)], ['Client', escHtml(clientName || '')],
        ['Attendees', escHtml(attendees.map(a => a.name).join(', '))], ['Agenda', notes ? escHtml(notes).replace(/\n/g, '<br>') : ''],
        ['Link', link ? `<a href="${escHtml(link)}">${escHtml(link)}</a>` : '']],
      actions: link ? `<table cellpadding="0" cellspacing="0" style="margin:16px 0"><tr><td style="background:#0150AA;border-radius:8px"><a href="${escHtml(link)}" style="display:inline-block;padding:10px 22px;color:#ffffff;font-weight:700;text-decoration:none">Join ${escHtml(provider || 'meeting')}</a></td></tr></table>` : '',
      footer: 'The attached invite adds this to your calendar. It is also on your Scheduler in the ERP.',
    }),
    icalEvent: { method: 'REQUEST', filename: 'invite.ics', content: ics },
  });
  console.log('[meetings] invite mailed for', id, 'to', attendees.map(a => a.email).join(', '));
  return { mailed: attendees.length, missing };
}

// The mirror of sendMeetingInvites for a meeting not on Google: a mail plus
// an .ics CANCEL carrying the same UID the invite used (series id + the
// occurrence's position), so calendars that took the invite drop it.
async function sendMeetingCancellation({ m, by }) {
  const mailer = getMailer();
  if (!mailer) return { mailed: 0 };
  const { list } = await _meetingAttendeeEmails(String(m.attendees || '').split(',').map(s => s.trim()).filter(Boolean));
  if (!list.length) return { mailed: 0 };
  const uidBase = m.seriesId || m.id;
  const pos = m.seriesId ? Number((await q('SELECT COUNT(*) AS n FROM scheduler_meetings WHERE series_id = $1 AND date < $2', [m.seriesId, m.date]))[0]?.n || 0) : 0;
  const t = _meetingStartEnd(m.date, m.startTime, m.endTime);
  const stamp = (d) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const ics = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Lallubhai Amichand ERP//Scheduler//EN', 'METHOD:CANCEL', 'BEGIN:VEVENT',
    `UID:${uidBase}-${pos}@laltdoffice.com`, `DTSTAMP:${stamp(new Date())}`, `DTSTART:${stamp(t.startUtc)}`, `DTEND:${stamp(t.endUtc)}`,
    `SUMMARY:${String(m.title || '').replace(/[,;]/g, ' ')}`, 'STATUS:CANCELLED', 'SEQUENCE:1', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
  const when = new Date(m.date + 'T00:00:00Z').toLocaleDateString('en-IN', { weekday: 'short', day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' })
    + (m.startTime ? ' · ' + m.startTime : '');
  await mailer.sendMail({
    from: `"Lallubhai Amichand ERP" <${process.env.SMTP_USER}>`,
    to: list.map(a => a.email).join(', '),
    subject: `Cancelled: ${m.title} — ${when}`,
    html: _leaveMailHtml({
      heading: 'Meeting Cancelled', colour: '#b91c1c',
      lead: `<b>${escHtml(by || m.createdByName || 'The organiser')}</b> has cancelled this meeting.`,
      rows: [['Title', escHtml(m.title)], ['When', escHtml(when)], ['Client', escHtml(m.clientName || '')]],
      footer: 'It has been removed from the ERP Scheduler.',
    }),
    icalEvent: { method: 'CANCEL', filename: 'cancel.ics', content: ics },
  });
  return { mailed: list.length };
}

// Frequency -> how many total occurrences to create and how to step the date.
// Capped at a year's worth so "Weekly" from a stray click can't fill the table.
const MEETING_RECUR_STEPS = {
  daily: { count: 30, next: (d, i) => _checklistPlusDays(d, i) },
  weekly: { count: 12, next: (d, i) => _checklistPlusDays(d, i * 7) },
  monthly: { count: 12, next: (d, i) => _checklistPlusMonths(d, i) },
};

/* Create a Scheduler meeting (one-off or repeating) — Google Meet / Zoom link
   when configured, else the ERP's own invite mail. Shared by POST
   /api/meetings and the Hiring FMS (interviews). Throws { status: 400 } on
   a missing date / title. */
async function createSchedulerMeeting(b, me) {
    await ensureSchema();
    b = b || {};
    const date = normDate(b.date);
    const title = (b.title || '').trim();
    if (!date || !title) throw Object.assign(new Error('date and title required'), { status: 400 });
    const attendees = Array.isArray(b.attendees) ? b.attendees.filter(Boolean).join(', ') : String(b.attendees || '').trim();
    const clientId = (b.clientId || '').trim() || null;
    const clientName = (b.clientName || '').trim();
    const startTime = (b.startTime || '').trim();
    const endTime = (b.endTime || '').trim();
    let location = (b.location || '').trim();
    const notes = (b.notes || '').trim() || null;
    const freq = String(b.frequency || '').trim().toLowerCase();
    const step = MEETING_RECUR_STEPS[freq];
    const dates = step ? Array.from({ length: step.count }, (_, i) => step.next(date, i)) : [date];
    const attendeeNames = attendees.split(',').map(s => s.trim()).filter(Boolean);
    const guests = attendeeNames.length ? await _meetingAttendeeEmails(attendeeNames) : { list: [], missing: [] };
    // No link given → make one (Google Meet, else Zoom, when configured).
    // b.noLink keeps an in-person meeting from getting one.
    let made = null;
    if (!location && !b.noLink) {
      // Under the creator's own account. The session may predate an email
      // being added, so read it fresh from the login row.
      const hostEmail = (await q('SELECT email FROM users WHERE id = $1', [me?.id || '']).catch(() => []))[0]?.email || me?.email || '';
      made = await _autoMeetingLink({ title, date, startTime, endTime, notes, clientName, hostEmail, attendees: guests.list, freq: step ? freq : '', count: dates.length });
      if (made) location = made.link;
    }

    let id = null, seriesId = null;
    for (const d of dates) {
      id = await withSeqId('scheduler_meetings', 'MTG', 4, (newId) => {
        seriesId = seriesId || newId; // first occurrence's own id groups the series
        return pool.query(
          `INSERT INTO scheduler_meetings (id, title, date, start_time, end_time, attendees, location, notes, created_by, created_by_name, client_id, client_name, frequency, series_id, ext_provider, ext_event_id, ext_host) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
          [newId, title, d, startTime, endTime, attendees, location, notes, me?.id || null, me?.name || '', clientId, clientName, step ? freq : '', seriesId,
           made?.provider || '', made?.eventId || '', made?.host || '']);
      });
    }
    // A Google Meet event already invited its attendees through Google.
    // Anything else gets the ERP's own invite mail — after the save, so a
    // mail hiccup never undoes the meeting.
    let invite = { mailed: 0, missing: guests.missing };
    if (made?.provider === 'Google Meet') {
      invite = { mailed: made.invitesSent || 0, missing: guests.missing, via: 'google' };
    } else if (attendeeNames.length && b.sendInvite !== false) {
      try {
        invite = await sendMeetingInvites({ id: seriesId || id, title, dates, startTime, endTime, link: /^https?:\/\//i.test(location) ? location : '',
          provider: made?.provider || (/zoom\.us/i.test(location) ? 'Zoom' : /meet\.google/i.test(location) ? 'Google Meet' : ''),
          notes, clientName, organizer: { name: me?.name || '', email: me?.email || '' }, attendeeNames });
      } catch (e) { console.error('[meetings] invite mail failed:', e.message); invite.error = e.message; }
    }
    const linkMode = location && /^https?:\/\//i.test(location) ? (made ? 'auto' : 'typed') : (b.noLink ? 'none' : (process.env.ZOOM_CLIENT_ID || process.env.GOOGLE_MEET_ORGANIZER || /^(1|true|yes)$/i.test(process.env.GOOGLE_MEET_DELEGATION || '') ? 'failed' : 'not-configured'));
    return { success: true, id, occurrences: dates.length, link: /^https?:\/\//i.test(location) ? location : '', provider: made?.provider || '', linkMode, invite };
}

app.post('/api/meetings', requireAuth, async (req, res) => {
  try {
    return res.status(201).json(await createSchedulerMeeting(req.body || {}, req.session?.user));
  } catch (err) { return res.status(err.status || 500).json({ error: err.message }); }
});

app.delete('/api/meetings', requireAuth, async (req, res) => {
  try {
    await ensureSchema();
    const id = req.query.id;
    if (!id) return res.status(400).json({ error: 'id required' });
    const me = req.session?.user;
    const rows = await q(`SELECT id, title, date, start_time AS "startTime", end_time AS "endTime", attendees, location, notes, client_name AS "clientName",
                                 created_by AS "createdBy", created_by_name AS "createdByName", series_id AS "seriesId",
                                 ext_provider AS "extProvider", ext_event_id AS "extEventId", ext_host AS "extHost"
                            FROM scheduler_meetings WHERE id = $1`, [id]);
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    const m = rows[0];
    if (!isAdminUser(me) && m.createdBy !== me?.id) return res.status(403).json({ error: 'Only the organizer or an Admin/HOD can cancel this meeting' });
    await pool.query('DELETE FROM scheduler_meetings WHERE id = $1', [id]);

    // Tell the attendees. Google Meet: cancel that day on Google, which mails
    // them and clears their calendars. Otherwise the ERP mails them itself.
    // The meeting is already gone from the ERP either way.
    const date = toDateStr(m.date);
    let notified = 'none';
    try {
      if (m.extProvider === 'Google Meet' && m.extEventId) {
        const left = m.seriesId ? (await q('SELECT COUNT(*) AS n FROM scheduler_meetings WHERE series_id = $1', [m.seriesId]))[0] : { n: 0 };
        await _googleMeetCancel({ host: m.extHost, eventId: m.extEventId, date, wholeSeries: !Number(left?.n) });
        notified = 'google';
      } else if (String(m.attendees || '').trim()) {
        const r = await sendMeetingCancellation({ m: { ...m, date }, by: me?.name || '' });
        if (r.mailed) notified = 'mail';
      }
    } catch (e) { console.error('[meetings] cancel notice failed for', id, e.message); notified = 'failed'; }
    return res.json({ success: true, notified });
  } catch (err) { return res.status(500).json({ error: err.message }); }
});

// An attendee opting out ("na add krne ka option") — different from DELETE
// above (which cancels the whole meeting for everyone and is organizer/
// admin-only): this just drops the caller's own name from the plain
// comma-joined attendees list, the same list POST /api/meetings writes.
// Anyone can decline a meeting they're actually named on; declining is not
// possible for one you aren't on (nothing to remove).
app.patch('/api/meetings/decline', requireAuth, async (req, res) => {
  try {
    await ensureSchema();
    const id = req.query.id;
    if (!id) return res.status(400).json({ error: 'id required' });
    const me = req.session?.user;
    const rows = await q('SELECT attendees FROM scheduler_meetings WHERE id = $1', [id]);
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    const myNameLower = String(me?.name || '').trim().toLowerCase();
    const list = String(rows[0].attendees || '').split(',').map(s => s.trim()).filter(Boolean);
    const kept = list.filter(n => n.toLowerCase() !== myNameLower);
    if (kept.length === list.length) return res.status(400).json({ error: 'You are not listed as an attendee on this meeting' });
    await pool.query('UPDATE scheduler_meetings SET attendees = $1 WHERE id = $2', [kept.join(', '), id]);
    return res.json({ success: true });
  } catch (err) { return res.status(500).json({ error: err.message }); }
});

// ── Leaves ────────────────────────────────────────────────────────────────────
// Leave reasons are personal — illness, bereavement, family trouble. Admins and
// HODs see everyone because approving is their job; everyone else sees their own
// rows and nothing else, whatever they ask for. This used to trust the caller:
// `?userId=` was honoured for any id, and omitting it returned the whole
// company's leave to anyone signed in. The scope is decided here now, from the
// session, so it cannot be asked around.
app.get('/api/leaves', requireAuth, async (req, res) => {
  try {
    await ensureSchema();
    const cols = `id, user_id AS userId, user_name AS userName, type, leave_type AS leaveType, half_day AS halfDay,
                  total_days AS totalDays, from_date AS fromDate, to_date AS toDate, reason, status, approver,
                  created_at AS createdAt, decided_at AS decidedAt`;
    const me = req.session?.user;
    const scopedId = isAdminUser(me) ? req.query.userId : (me?.id || '-no-such-user');
    const rows = scopedId
      ? await q(`SELECT ${cols} FROM leaves WHERE user_id=$1 ORDER BY created_at DESC`, [scopedId])
      : await q(`SELECT ${cols} FROM leaves ORDER BY created_at DESC`);
    return res.json(rows);
  } catch (err) { return res.status(500).json({ error:err.message }); }
});

app.post('/api/leaves', requireAuth, async (req, res) => {
  try {
    await ensureSchema();
    const body = req.body;
    if (!body.fromDate||!body.toDate) return res.status(400).json({ error:'fromDate and toDate required' });
    // Who is applying is the signed-in user. userId/userName used to be taken
    // from the request, so anybody could file leave in somebody else's name.
    const me = req.session?.user;
    body.userId = me?.id || null;
    body.userName = me?.name || body.userName;
    /* employee_id and total_days are filled in here because the HR module keys
       off them: payroll's LOP calculation and the leave-balance ledger both join
       `leaves` on employee_id and read total_days, so a row written without them
       is invisible to both — approved unpaid leave would never reach the payslip
       and no balance would ever move. Nothing in the UI posts here any more (the
       Leave screens all use /api/hr/leaves, which sets these itself), but the
       route is still reachable and must not create rows the HR side cannot see. */
    let employeeId = null;
    if (body.userId) {
      try {
        const [emp] = await q('SELECT id FROM hr_employees WHERE user_id = $1', [body.userId]);
        employeeId = emp?.id || null;
      } catch {}
    }
    const dayCount = (() => {
      const a = new Date(body.fromDate + 'T00:00:00Z'), b = new Date(body.toDate + 'T00:00:00Z');
      if (isNaN(a) || isNaN(b) || b < a) return 0;
      return Math.round((b - a) / 86400000) + 1;
    })();
    const id = await withSeqId('leaves', 'LV', 4, (newId) =>
      pool.query('INSERT INTO leaves (id,user_id,user_name,employee_id,type,total_days,from_date,to_date,reason,status,approver) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)', [newId,body.userId||null,body.userName,employeeId,body.type||'Leave',dayCount,body.fromDate,body.toDate,body.reason||'','pending',body.approver||'HOD']));
    return res.status(201).json({ success:true, id });
  } catch (err) { return res.status(500).json({ error:err.message }); }
});

// Deciding a leave from the older Leave Tracker page. The status update itself
// is trivial, but approving also has to book the days against the employee's
// leave balance — and that arithmetic belongs to the HRMS, which owns the
// balances. Delegating keeps one rule: whichever screen a leave is approved on,
// the balance moves the same way. See applyLeaveDecision in backend/hrms.js.
app.patch('/api/leaves', requireAuth, requireAdmin, async (req, res) => {
  try {
    await ensureSchema();
    const body = req.body;
    if (!body.id||!body.status) return res.status(400).json({ error:'id and status required' });
    const decision = await hrms.applyLeaveDecision(body.id, body.status, req.session?.user?.name || '');
    if (!decision) return res.status(404).json({ error:'Leave request not found' });
    if (decision.alreadyDecided) return res.status(409).json({ error: 'This request was just decided by someone else' });
    if (decision.insufficient) return res.status(400).json({ error: decision.message });
    return res.json({ success:true, balanceAfter: decision.balanceAfter });
  } catch (err) { return res.status(500).json({ error:err.message }); }
});

// ── HRMS routes ───────────────────────────────────────────────────────────────
// Mounted here, after the auth guards and the leave routes it extends: the HR
// module gets this file's pool, its schema bootstrap and its guards, so there is
// one database connection and one definition of "Admin" across the whole app.
// Everything it serves lives under /api/hr/. See backend/hrms.js.
// getGoogleAuth is handed over rather than letting the HR module build its own
// credentials: it is a function declaration defined further down (hoisted, and
// only called at request time), and it is the one place that knows how this
// deployment stores its private key — see the note above _normalizeGooglePrivateKey.
const hrms = mountHrms(app, {
  pool, q, ensureSchema, requireAuth, requireAdmin, requireSuperAdmin, isAdminUser, getGoogleAuth,
  // Employee Master can be granted to a non-admin from Users → Access; its
  // routes gate on this instead of requireAdmin. See requireAdminOrPage.
  requireEmployeeMaster: requireAdminOrPage('hr-employees'),
  // The owner — the one login that still sees the whole leave register after
  // the per-approver scoping. See the leaves list route in hrms.js.
  isSuperAdminUser: isSuperAdmin,
  // Shared so leave ids are minted the same way as every other id in the app —
  // from the largest one in use, not from COUNT(*). See nextSeqId.
  withSeqId,
  // Leave mail lives here with the app's other notifications rather than in the
  // HR module, so there is one mailer and one house style for every email the
  // app sends. See sendLeaveRequestEmail.
  notifyAddressFor, sendLeaveRequestEmail, sendLeaveDecisionEmail,
  // The department leave tiers (see DEFAULT_LEAVE_AUTHORITY). Handed over the
  // same way the mailers are: the matrix is company policy and belongs with the
  // rest of it here, while the HR module owns only the decision to consult it.
  leaveAuthorityFor,
  // Approving a leave moves the doer's non-daily checklist tasks off those days.
  onLeaveApproved: () => shiftLeaveDayTasks().catch((e) => console.error('[leave-shift]', e.message)),
  // The HR module stores departments in its own tables (hr_employees, hr_payslips)
  // but must spell them the way the rest of the app does — so it shares this
  // file's canonicaliser and the departments master behind it, rather than
  // keeping the sheet's casing. See the block above canonicalDept.
  canonicalDept, listDepartments,
  // HR → Add Employee can make the ERP login too. See createLoginForEmployee.
  createLogin: createLoginForEmployee,
});

// ── Bulk Email routes ─────────────────────────────────────────────────────────
// Everything under /api/bulk-mail/. Gated like Employee Master: Admin/HOD, or a
// non-admin explicitly granted the 'bulk-email' page from Users → Access.
// `express` is handed over so the module can mount its own raw-body parser for
// the ZIP upload without this file's global JSON parser (and its 10mb cap)
// standing in the way. See backend/bulk-mail.js.
mountBulkMail(app, {
  q, ensureSchema, express,
  requireAuth, requireSuperAdmin, withSeqId, getMailer,
  requireBulkEmail: requireAdminOrPage('bulk-email'),
});

// ── Service Management System routes (was AMC Management) ─────────────────────
// Everything under /api/amc/. Any logged-in user can raise and follow service
// requests; hasAmcAccess decides who is a module ADMIN (every request, vendor
// master, Settings): the owner always, anyone else only when Users → Access
// has ticked it for them (permissions.grants, kept apart from the pages list).
// See backend/amc.js for the approval → Accounts → paid flow.
mountAmc(app, {
  q, pool, ensureSchema, requireAuth, withSeqId, getMailer,
  notifyAddressFor, istToday, appOrigin: APP_ORIGIN, useDb: USE_DB,
  // Approve / comment / reject from the approver's mail (/sms-action) uses
  // the same signed-token scheme and confirm page as /leave-action.
  tokenFor: leaveTokenFor, readToken: readLeaveToken, actionPage: _leaveActionPage,
  hasAmcAccess: async (user) => {
    if (isSuperAdmin(user)) return true;
    const perms = await getUserPermissions(user?.id);
    return !!(perms && Array.isArray(perms.grants) && perms.grants.includes('amc'));
  },
});


// ── Quotation & Payment Approval routes ───────────────────────────────────────
// Everything under /api/quotation-approval/ plus /qa-action (the Director's
// approve-from-mail page). Admins = whoever can open the 'quotation-approval'
// page (Admin/HOD, or a Users → Access grant); Directors and Accounts come from
// the page's own Settings. See backend/quotation-approval.js.
mountPayrollApproval(app, {
  q, pool, ensureSchema, requireAuth, requireAdmin, getMailer, appOrigin: APP_ORIGIN, escHtml,
  tokenFor: leaveTokenFor, readToken: readLeaveToken, actionPage: _leaveActionPage,
});

mountQuotationApproval(app, {
  q, pool, ensureSchema, requireAuth, withSeqId, getMailer, notifyAddressFor,
  istToday, appOrigin: APP_ORIGIN, useDb: USE_DB, isAdminUser,
  tokenFor: leaveTokenFor, readToken: readLeaveToken, actionPage: _leaveActionPage,
  // Same rule as requireAdminOrPage('quotation-approval'), as a yes/no.
  canOpenPage: async (user) => {
    if (isSuperAdmin(user)) return true;
    const perms = await getUserPermissions(user?.id);
    if (isAdminUser(user)) return !perms || !perms.pages || perms.pages.includes('quotation-approval');
    return !!(perms && perms.pages && perms.pages.includes('quotation-approval'));
  },
});

// ── Board Resolution routes ───────────────────────────────────────────────────
// Everything under /api/board-resolution/ plus /br-action (the Director's
// decide-from-mail page). Anyone can raise; CS and Directors come from the
// page's own Settings; managers = Admin role, the owner, or the
// 'board-resolution' grant. See backend/board-resolution.js.
mountBoardResolution(app, {
  q, pool, ensureSchema, requireAuth, withSeqId, getMailer, notifyAddressFor,
  appOrigin: APP_ORIGIN, useDb: USE_DB, getGoogleAuth,
  sharedDriveId: () => process.env.BR_SHARED_DRIVE_ID?.trim() || PHOTO_SHARED_DRIVE_ID,
  tokenFor: leaveTokenFor, readToken: readLeaveToken, actionPage: _leaveActionPage,
  isManager: async (user) => {
    if (isSuperAdmin(user) || rolesOf(user).includes('Admin')) return true;
    const perms = await getUserPermissions(user?.id);
    return !!(perms && Array.isArray(perms.grants) && perms.grants.includes('board-resolution'));
  },
});

// ── Trading PO & PI Approval routes ───────────────────────────────────────────
// Everything under /api/trading-docs/ plus /tdoc-action (approve / reject from
// the mail) and /tdoc-verify (public check of a signed copy). Page users = the
// 'trading-docs' page (same rule as any Trading page); approvers come from the
// page's own Settings. See backend/trading-docs.js.
mountTradingDocs(app, {
  q, pool, ensureSchema, requireAuth, withSeqId, getMailer, notifyAddressFor,
  istToday, appOrigin: APP_ORIGIN, useDb: USE_DB, isAdminUser, secret: SESSION_SECRET,
  tokenFor: leaveTokenFor, readToken: readLeaveToken, actionPage: _leaveActionPage,
  // Mirrors Sidebar.canAccess for an ordinary (not adminOnly) page.
  canOpenPage: async (user) => {
    if (isSuperAdmin(user)) return true;
    const perms = await getUserPermissions(user?.id);
    if (!perms || !perms.pages) return true;
    return perms.pages.includes('trading-docs');
  },
});

// ── Hiring FMS routes ─────────────────────────────────────────────────────────
// Everything under /api/hiring/ plus the public links /hire-cv (agency CV
// upload), /hire-offer (candidate's answer) and /hire-action (interviewer /
// management from mail). HR, management and dues clearers come from the
// page's own Settings; managers = Admin role, owner, or the 'hr-hiring' grant.
mountHiring(app, {
  q, pool, ensureSchema, requireAuth, withSeqId, getMailer, notifyAddressFor,
  appOrigin: APP_ORIGIN, useDb: USE_DB, istToday,
  tokenFor: leaveTokenFor, readToken: readLeaveToken, actionPage: _leaveActionPage,
  createMeeting: (b, me) => createSchedulerMeeting(b, me),
  departments: () => listDepartments(),
  isAdminRole: (user) => isSuperAdmin(user) || rolesOf(user).includes('Admin'),
  isManager: async (user) => {
    if (isSuperAdmin(user) || rolesOf(user).includes('Admin')) return true;
    const perms = await getUserPermissions(user?.id);
    return !!(perms && Array.isArray(perms.grants) && perms.grants.includes('hr-hiring'));
  },
});

// ── MIS Financials routes ─────────────────────────────────────────────────────
// Everything under /api/mis-finance/. The company's books, so the Admin role
// (or the owner) or an explicit 'mis-finance' tick in Users → Access — HOD
// does not get it by default. Same rule as canManageUsers.
const misFinance = mountMisFinance(app, {
  q, ensureSchema, requireAuth, useDb: USE_DB,
  canOpen: async (user) => {
    if (isSuperAdmin(user) || rolesOf(user).includes('Admin')) return true;
    const perms = await getUserPermissions(user?.id);
    return !!(perms && Array.isArray(perms.pages) && perms.pages.includes('mis-finance'));
  },
});

// ── Retail daily reports ──────────────────────────────────────────────────────
// Two separate systems with their own users, one per old Google Sheet:
// /api/retail-sales/ (Daily Report as per Tally, page 'retail-sales') and
// /api/retail-shop-report/ (Shop Daily Report, page 'retail-shop-report').
// Same rule as requireAdminOrPage for each page key, as a yes/no.
const _canOpenPageKey = (key) => async (user) => {
  if (isSuperAdmin(user)) return true;
  const perms = await getUserPermissions(user?.id);
  if (isAdminUser(user)) return !perms || !perms.pages || perms.pages.includes(key);
  return !!(perms && perms.pages && perms.pages.includes(key));
};
const retailSales = mountRetailSales(app, {
  q, pool, ensureSchema, requireAuth, useDb: USE_DB, getGoogleAuth,
  branches: () => _rdBranches(),
  isAdmin: async (user) => isSuperAdmin(user) || isAdminUser(user),
  canOpen: _canOpenPageKey('retail-sales'),
});
mountRetailCreditors(app, {
  q, ensureSchema, requireAuth, useDb: USE_DB,
  getMailer, appOrigin: APP_ORIGIN, tokenFor: leaveTokenFor, readToken: readLeaveToken, actionPage: _leaveActionPage,
  branches: () => _rdBranches(),
  isAdmin: async (user) => isSuperAdmin(user) || isAdminUser(user),
  canOpen: _canOpenPageKey('retail-creditors'),
});
mountRetailShopReport(app, {
  q, ensureSchema, requireAuth, useDb: USE_DB, getGoogleAuth,
  branches: () => _rdBranches(),
  isAdmin: async (user) => isSuperAdmin(user) || isAdminUser(user),
  canOpen: _canOpenPageKey('retail-shop-report'),
});

// ── Office Inventory routes ───────────────────────────────────────────────────
// Everything under /api/office-inventory/, behind the 'office-inventory' page
// (Users → Access; Admin/HOD by default). See backend/office-inventory.js.
mountOfficeInventory(app, {
  q, pool, ensureSchema, requireAuth, withSeqId, isAdminUser, isSuperAdmin, getGoogleAuth, useDb: USE_DB,
  requireAccess: requireAdminOrPage('office-inventory'),
});

// ── Circle Requirement routes ─────────────────────────────────────────────────
// Everything under /api/circle-requirement/, behind the 'circle-requirement'
// page (Users → Access). Changing the master needs Admin/HOD. Works in local
// JSON mode too. See backend/circle-requirement.js.
mountCircleRequirement(app, {
  q, ensureSchema, requireAuth, isAdminUser, isSuperAdmin, getGoogleAuth, useDb: USE_DB,
  requireAccess: requireAdminOrPage('circle-requirement'),
});

// ── Production Norms routes ───────────────────────────────────────────────────
// Everything under /api/production-norms/, behind the 'production-norms' page
// (Users → Access). Changing the norms needs Admin/HOD. Works in local JSON
// mode too. See backend/production-norms.js.
mountProductionNorms(app, {
  q, ensureSchema, requireAuth, isAdminUser, isSuperAdmin, useDb: USE_DB,
  requireAccess: requireAdminOrPage('production-norms'),
});

// ── Moulding & Job Work routes ────────────────────────────────────────────────
// Everything under /api/moulding-jobwork/, behind the 'moulding-jobwork' page
// (Users → Access). Deleting and the sheet import need Admin/HOD. Works in
// local JSON mode too. See backend/moulding-jobwork.js.
// Moulding (DPR) and Job Work are separate pages since 2026-10-29: the job
// work routes (/jw…) also open to the 'job-work' page key; an old
// 'moulding-jobwork' grant still opens both.
const _mouldingAccess = requireAdminOrPage('moulding-jobwork');
const _jobworkAccess = requireAdminOrPage(['moulding-jobwork', 'job-work']);
mountMouldingJobwork(app, {
  q, ensureSchema, requireAuth, isAdminUser, isSuperAdmin, getGoogleAuth, useDb: USE_DB,
  requireAccess: (req, res, next) => (/\/api\/moulding-jobwork\/jw(\/|$)/.test(req.path) ? _jobworkAccess : _mouldingAccess)(req, res, next),
});

// ── Daily Trivia routes ───────────────────────────────────────────────────────
// Everything under /api/trivia/ plus the /trivia-screen big-screen page. Every
// logged-in user plays; the question bank needs Admin/HOD. Works in local JSON
// mode too. See backend/trivia.js.
mountTrivia(app, {
  q, ensureSchema, requireAuth, isAdminUser, isSuperAdmin, istToday, useDb: USE_DB,
});

// ── Birthday Wish Wall routes ─────────────────────────────────────────────────
// /api/wishwall/*. Opens by itself for today's HR birthdays; Admin/HOD can
// start one for any login. See backend/wish-wall.js.
mountWishWall(app, {
  q, pool, ensureSchema, requireAuth, isAdminUser, isSuperAdmin, istToday, useDb: USE_DB, getMailer,
  async findUser(id) {
    if (!id) return null;
    if (USE_DB) return (await q('SELECT id, name, email FROM users WHERE id = $1', [id]))[0] || null;
    return ((await readStoreJson()).users || []).find((u) => String(u.id) === id) || null;
  },
  // Same order as the birthday greeting: Profile's address, then the login's.
  async resolveEmail(userId) {
    if (!USE_DB) return ((await readStoreJson()).users || []).find((u) => String(u.id) === String(userId))?.email || '';
    const r = (await q(`SELECT u.email AS login_email, p.notification_email FROM users u
                          LEFT JOIN profile p ON p.user_id = u.id WHERE u.id = $1`, [userId]))[0];
    return String(r?.notification_email || '').trim() || String(r?.login_email || '').trim();
  },
  async todaysBirthdays() {
    const { md } = istToday();
    const rows = await q(`SELECT e.name, e.dob, e.user_id, u.email FROM hr_employees e
                            LEFT JOIN users u ON u.id = e.user_id
                           WHERE e.status = 'Active' AND e.dob IS NOT NULL`);
    return rows.filter((r) => toDateStr(r.dob).slice(5) === md).map((r) => ({ name: r.name, user_id: r.user_id, email: r.email || '' }));
  },
});

/* ── Approve / reject straight from the notification email ────────────────────
   Deliberately outside requireAuth: the point is that the approver does not
   have to log in. The signed token IS the authorisation, and it names one
   request and one decision — see leaveTokenFor.

   GET only shows the request and a confirm button. POST is what decides it.
   Mail providers fetch links in messages to scan them; if GET decided, a spam
   filter could approve somebody's leave on their behalf. */
function _leaveActionPage({ title, tone, lead, rows, form, note }) {
  const colour = tone === 'good' ? '#16a34a' : tone === 'bad' ? '#dc2626' : '#0150AA';
  const cells = (rows || []).filter(([, v]) => v != null && String(v) !== '')
    .map(([k, v]) => `<tr><th>${escHtml(k)}</th><td>${escHtml(String(v))}</td></tr>`).join('');
  return `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>${escHtml(title)} — Lallubhai Amichand ERP</title>
<style>
  body { margin:0; background:#f1f5f9; font-family:system-ui,-apple-system,'Segoe UI',Arial,sans-serif;
         color:#0f172a; display:flex; align-items:center; justify-content:center; min-height:100vh; padding:20px; }
  .card { background:#fff; border:1px solid #e2e8f0; border-radius:14px; padding:28px 30px;
          max-width:460px; width:100%; box-shadow:0 1px 3px rgba(15,23,42,.06); }
  h1 { font-size:19px; margin:0 0 10px; color:${colour}; }
  p  { font-size:14px; line-height:1.55; color:#475569; margin:0 0 14px; }
  table { width:100%; border-collapse:collapse; margin:16px 0 20px; font-size:13.5px; }
  th { text-align:left; font-weight:600; color:#334155; background:#f8fafc; padding:8px 10px; width:132px; }
  td { padding:8px 10px; color:#475569; }
  button { font:inherit; font-size:14px; font-weight:700; color:#fff; background:${colour};
           border:0; border-radius:8px; padding:12px 26px; cursor:pointer; }
  button:hover { filter:brightness(.94); }
  .note { font-size:12px; color:#94a3b8; margin:18px 0 0; }
  a { color:#0150AA; }
</style></head><body><div class="card">
  <h1>${escHtml(title)}</h1>
  <p>${lead}</p>
  ${cells ? `<table>${cells}</table>` : ''}
  ${form || ''}
  <p class="note">${note || 'Lallubhai Amichand ERP'}</p>
</div></body></html>`;
}

async function _leaveForToken(token) {
  const claim = readLeaveToken(token);
  if (!claim) return { error: 'This link is not valid. It may have been altered in transit — open Leave Management in the ERP instead.' };
  const row = (await q(`SELECT * FROM leaves WHERE id = $1`, [claim.id]).catch(() => []))[0];
  if (!row) return { error: 'That leave request no longer exists.' };
  /* The link acts only for the mailbox its mail was sent to. On a
     two-signature row the first approval moves the request to the second
     approver and re-stamps approver_mailto — from then on the level-1 links
     open but cannot decide, so forwarding or re-clicking an old mail can
     never finalise what still needs the higher signature. Legacy rows with
     no stamp keep working as before. */
  if (/^pending$/i.test(String(row.status || '')) && row.approver_mailto && claim.email
      && String(row.approver_mailto).trim().toLowerCase() !== String(claim.email).trim().toLowerCase()) {
    return { error: `This request is now with ${row.approver_name || 'its next approver'} — this link belonged to an earlier stage.` };
  }
  return { claim, row };
}

/* leaves.from_date comes back as a Date on Postgres and a string on MySQL, so
   it is normalised here rather than trusting either. */
const _leaveDay = (v) => {
  if (!v) return '';
  const d = v instanceof Date ? v : new Date(String(v));
  return isNaN(d.getTime()) ? String(v).slice(0, 10) : d.toISOString().slice(0, 10);
};

const _leaveRows = (row) => [
  ['Employee', row.user_name],
  ['Leave Type', row.leave_type || row.type],
  ['From', _leaveDay(row.from_date)],
  ['To', _leaveDay(row.to_date) === _leaveDay(row.from_date) ? '' : _leaveDay(row.to_date)],
  ['Days', row.total_days],
  ['Reason', row.reason],
];

const _leaveDecided = (row) => !/^pending$/i.test(String(row.status || ''));

const _alreadyPage = (row) => _leaveActionPage({
  title: 'Already decided', tone: 'plain',
  lead: `This request was already marked <b>${escHtml(row.status)}</b>${row.decided_by ? ' by ' + escHtml(row.decided_by) : ''}. Nothing more to do.`,
  rows: _leaveRows(row),
});

app.get('/leave-action', async (req, res) => {
  try {
    await ensureSchema();
    const { error, claim, row } = await _leaveForToken(req.query.t);
    if (error) return res.status(400).send(_leaveActionPage({ title: 'Link not usable', tone: 'bad', lead: escHtml(error) }));
    if (_leaveDecided(row)) return res.send(_alreadyPage(row));

    const good = /^approved$/i.test(claim.decision);
    const other = good ? 'Rejected' : 'Approved';
    res.send(_leaveActionPage({
      title: good ? 'Approve this leave request?' : 'Reject this leave request?',
      tone: good ? 'good' : 'bad',
      lead: `You are about to mark <b>${escHtml(row.user_name)}</b>'s request as <b>${escHtml(claim.decision)}</b>.`
        + (row.next_approver_name && /^approved$/i.test(claim.decision)
            ? ` It will then go to <b>${escHtml(row.next_approver_name)}</b> for final approval.` : ''),
      rows: _leaveRows(row),
      form: `<form method="POST" action="/leave-action">
               <input type="hidden" name="t" value="${escHtml(String(req.query.t))}">
               <button type="submit">Yes, ${good ? 'approve' : 'reject'} it</button>
             </form>`,
      note: `Meant to do the opposite? <a href="/leave-action?t=${encodeURIComponent(leaveTokenFor(row.id, other, claim.email))}">Switch to ${other}</a>.`,
    }));
  } catch (e) {
    res.status(500).send(_leaveActionPage({ title: 'Something went wrong', tone: 'bad', lead: escHtml(e.message) }));
  }
});

app.post('/leave-action', async (req, res) => {
  try {
    await ensureSchema();
    const { error, claim, row } = await _leaveForToken(req.body?.t);
    if (error) return res.status(400).send(_leaveActionPage({ title: 'Link not usable', tone: 'bad', lead: escHtml(error) }));
    // Deciding twice is a double-click or a forwarded mail, not an error worth
    // an error page — and it must never move the balance a second time.
    if (_leaveDecided(row)) return res.send(_alreadyPage(row));

    const status = /^approved$/i.test(claim.decision) ? 'Approved' : 'Rejected';
    const by = row.approver_name || claim.email || 'Approver (by email)';

    /* Two-signature rows: this approval forwards rather than finalises — the
       balance moves only when the second approver signs. Rejection ends it
       here, exactly as in the app. */
    if (status === 'Approved' && row.next_approver_name) {
      const nextName = row.next_approver_name, nextEmail = row.next_approver_email || '';
      const au = (await q(
        `SELECT id, email FROM users WHERE ${nextEmail ? 'LOWER(email) = LOWER($1)' : 'LOWER(name) = LOWER($1)'} LIMIT 1`,
        [nextEmail || nextName],
      ).catch(() => []))[0];
      const loginEmail = nextEmail || au?.email || '';
      const address = await notifyAddressFor(au?.id, loginEmail);
      await pool.query(
        `UPDATE leaves SET approver = $1, approver_name = $2, approver_email = $3,
                next_approver_name = '', next_approver_email = '', level1_by = $4, approver_mailto = $5 WHERE id = $6`,
        [nextName, nextName, nextEmail, by, address || '', row.id],
      );
      sendLeaveRequestEmail({
        leaveId: row.id, toEmail: address, toName: nextName,
        applicantName: row.user_name, leaveType: row.leave_type || row.type,
        fromDate: _leaveDay(row.from_date),
        toDate: _leaveDay(row.to_date) === _leaveDay(row.from_date) ? '' : _leaveDay(row.to_date),
        days: row.total_days, halfDay: row.half_day, reason: row.reason || '',
        firstApprovedBy: by,
      }).catch((e) => console.error('[leave-action] level-2 mail failed:', e.message));
      return res.send(_leaveActionPage({
        title: 'Approved — sent up for final approval', tone: 'good',
        lead: `Your approval is recorded. <b>${escHtml(row.user_name)}</b>'s request now needs <b>${escHtml(nextName)}</b>'s signature — they have been emailed. The leave is booked only once they approve.`,
        rows: _leaveRows(row),
        note: 'You can close this tab.',
      }));
    }

    const decision = await hrms.applyLeaveDecision(row.id, status, by);
    // Someone else (the other named approver, or a double-click racing this
    // one) decided it in the gap between the _leaveDecided check above and
    // this call — the balance was not moved a second time; show the same
    // "already decided" page the pre-check above would have shown.
    if (decision?.alreadyDecided) return res.send(_alreadyPage(row));
    if (decision?.insufficient) {
      return res.send(_leaveActionPage({
        title: 'Not approved — not enough leave balance', tone: 'bad',
        lead: escHtml(decision.message),
        rows: _leaveRows(row),
        note: 'The request is still pending. Reject it from the ERP so they can re-apply.',
      }));
    }

    const good = status === 'Approved';
    res.send(_leaveActionPage({
      title: good ? 'Approved' : 'Rejected',
      tone: good ? 'good' : 'bad',
      lead: `<b>${escHtml(row.user_name)}</b>'s leave has been marked <b>${status.toLowerCase()}</b>. They have been emailed.`,
      rows: _leaveRows(row),
      note: 'You can close this tab.',
    }));
  } catch (e) {
    res.status(500).send(_leaveActionPage({ title: 'Could not record the decision', tone: 'bad', lead: escHtml(e.message) }));
  }
});

/* ── Deciding a PO from the email ─────────────────────────────────────────────
   Same shape as /leave-action above: the mailed link only opens a confirm
   page, the decision is a form POST, and the token is bound to the approver's
   own mailbox. The record is the "ERP PO Log" row — Status (L) becomes
   Approved/Rejected, with who and when in M/N — since the sheet is the PO
   database and PO List / GRN Creation already read that column. */
const PO_LOG_DECISION_HEADERS = ['Decided By', 'Decided At'];

// One PO's row off the "ERP PO Log", by PO number — { error } when it isn't there.
async function _poLogRow(poNo) {
  const auth = getGoogleAuth();
  if (!auth) return { error: 'Google Sheets is not configured on this server.' };
  const { google } = require('googleapis');
  const sheets = google.sheets({ version: 'v4', auth });
  let rowIndex;
  try { rowIndex = await _findRowIndexByKey(PO_CREATION_SHEET_ID, PO_CREATION_LOG_TAB, poNo); }
  catch (e) { if (e.notFound) return { error: `${poNo} is no longer on the PO log.` }; throw e; }
  const got = await sheets.spreadsheets.values.get({ spreadsheetId: PO_CREATION_SHEET_ID, range: `'${PO_CREATION_LOG_TAB}'!A${rowIndex + 1}:N${rowIndex + 1}`, valueRenderOption: 'FORMATTED_VALUE' });
  const r = got.data.values?.[0] || [];
  return { row: {
    poNo: r[0] || poNo, format: r[1] || '', date: _sheetDateToIso(r[2]), party: r[3] || '', department: r[4] || '',
    total: r[5] || '', pdfLink: r[6] || '', createdBy: r[7] || '', prNo: r[9] || '', formJson: r[10] || '', status: r[11] || 'Active',
    decidedBy: r[12] || '', decidedAt: r[13] || '', rowIndex,
  } };
}

async function _poForToken(token) {
  const claim = readLeaveToken(token);
  if (!claim || !String(claim.id).startsWith(PO_TOKEN_NS)) {
    return { error: 'This link is not valid. It may have been altered in transit — open PO Creation → PO List in the ERP instead.' };
  }
  const poNo = claim.id.slice(PO_TOKEN_NS.length);
  const { error, row } = await _poLogRow(poNo);
  if (error) return { error };
  return { claim: { ...claim, id: poNo }, row };
}

const _poRows = (row) => [
  ['PO No', row.poNo], ['Format', row.format], ['Party', row.party], ['Department', row.department],
  ['Against PR', row.prNo], ['Total (INR)', row.total], ['Created By', row.createdBy],
];
const _poPdfNote = (row) => row.pdfLink ? `<a href="${escHtml(row.pdfLink)}" target="_blank" rel="noopener">Open the PO PDF</a> to check it first.` : '';

const _poAlreadyPage = (row) => _leaveActionPage({
  title: row.status === 'Cancelled' ? 'PO cancelled' : 'Already decided', tone: 'plain',
  lead: row.status === 'Cancelled'
    ? `${escHtml(row.poNo)} was cancelled by the store team, so there is nothing to approve.`
    : `${escHtml(row.poNo)} was already marked <b>${escHtml(row.status)}</b>${row.decidedBy ? ' by ' + escHtml(row.decidedBy) : ''}${row.decidedAt ? ' on ' + escHtml(row.decidedAt) : ''}. Nothing more to do.`,
  rows: _poRows(row),
});
const _poDecided = (row) => ['Approved', 'Rejected', 'Cancelled'].includes(row.status);

// Re-fills the PO's template tab from the log's Form JSON with the approval
// stamp in the "APPROVED BY" space, exports it, files the new PDF in Drive and
// points the log row's PDF Link at it. Returns the new link (null when the PO
// has no snapshot or its format has no stamp cell). Takes the same sheet lock
// as a create — the template tab is shared with every PO being raised.
async function _restampPoPdf(row, by, when) {
  let form = null;
  try { form = JSON.parse(row.formJson || 'null'); } catch {}
  const cfg = form && PO_FORMAT_CONFIG[form.format];
  if (!cfg || !cfg.approvalCell) return null;
  return withSheetLock('po', async () => {
    const { google } = require('googleapis');
    const sheets = google.sheets({ version: 'v4', auth: getGoogleAuth() });
    const { sheetIdByTitle } = await _poSheetMeta();
    const stamp = `Approver: ${by}\nStatus: APPROVED\nDate: ${when}`;
    const { pdfLink } = await _fillPoTemplateAndExport(sheets, cfg, form, row.poNo, sheetIdByTitle, stamp);
    if (pdfLink) {
      await sheets.spreadsheets.values.update({
        spreadsheetId: PO_CREATION_SHEET_ID, range: `'${PO_CREATION_LOG_TAB}'!G${row.rowIndex + 1}`,
        valueInputOption: 'USER_ENTERED', requestBody: { values: [[pdfLink]] },
      });
    }
    return pdfLink || null;
  });
}

app.get('/po-action', async (req, res) => {
  try {
    const { error, claim, row } = await _poForToken(req.query.t);
    if (error) return res.status(400).send(_leaveActionPage({ title: 'Link not usable', tone: 'bad', lead: escHtml(error) }));
    if (_poDecided(row)) return res.send(_poAlreadyPage(row));
    const good = /^approved$/i.test(claim.decision);
    const other = good ? 'Rejected' : 'Approved';
    res.send(_leaveActionPage({
      title: good ? `Approve ${row.poNo}?` : `Reject ${row.poNo}?`,
      tone: good ? 'good' : 'bad',
      lead: `You are about to mark <b>${escHtml(row.poNo)}</b>${row.party ? ' for <b>' + escHtml(row.party) + '</b>' : ''} as <b>${escHtml(claim.decision)}</b>. ${_poPdfNote(row)}`,
      rows: _poRows(row),
      form: `<form method="POST" action="/po-action">
               <input type="hidden" name="t" value="${escHtml(String(req.query.t))}">
               <button type="submit">Yes, ${good ? 'approve' : 'reject'} it</button>
             </form>`,
      note: `Meant to do the opposite? <a href="/po-action?t=${encodeURIComponent(leaveTokenFor(PO_TOKEN_NS + row.poNo, other, claim.email))}">Switch to ${other}</a>.`,
    }));
  } catch (e) {
    res.status(500).send(_leaveActionPage({ title: 'Something went wrong', tone: 'bad', lead: escHtml(e.message) }));
  }
});

app.post('/po-action', async (req, res) => {
  try {
    const { error, claim, row } = await _poForToken(req.body?.t);
    if (error) return res.status(400).send(_leaveActionPage({ title: 'Link not usable', tone: 'bad', lead: escHtml(error) }));
    // A double-click or a forwarded mail — not worth an error page, and it
    // must never overwrite who decided first.
    if (_poDecided(row)) return res.send(_poAlreadyPage(row));

    const status = /^approved$/i.test(claim.decision) ? 'Approved' : 'Rejected';
    let by = claim.email || 'Approver (by email)';
    if (claim.email && USE_DB) {
      const u = (await q('SELECT name FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1', [claim.email]).catch(() => []))[0];
      if (u?.name) by = u.name;
    }
    const when = _timestampForSheet();

    const { google } = require('googleapis');
    const sheets = google.sheets({ version: 'v4', auth: getGoogleAuth() });
    const data = [{ range: `'${PO_CREATION_LOG_TAB}'!L${row.rowIndex + 1}:N${row.rowIndex + 1}`, values: [[status, by, when]] }];
    // The log predates these two columns; label them the first time one is written.
    const head = await sheets.spreadsheets.values.get({ spreadsheetId: PO_CREATION_SHEET_ID, range: `'${PO_CREATION_LOG_TAB}'!M1:N1`, valueRenderOption: 'FORMATTED_VALUE' });
    if (!(head.data.values?.[0] || []).some(c => String(c ?? '').trim())) data.push({ range: `'${PO_CREATION_LOG_TAB}'!M1:N1`, values: [PO_LOG_DECISION_HEADERS] });
    await sheets.spreadsheets.values.batchUpdate({ spreadsheetId: PO_CREATION_SHEET_ID, requestBody: { valueInputOption: 'USER_ENTERED', data } });

    // An approved PO goes out with the approver's stamp printed under
    // "APPROVED BY" — re-fill the template from the logged snapshot and
    // export again. Slow (a Sheets fill + export), so the approver sees the
    // decision recorded even if this part fails; the unstamped PDF then stays.
    let pdfLink = row.pdfLink;
    if (status === 'Approved') {
      try { pdfLink = (await _restampPoPdf(row, by, when)) || row.pdfLink; }
      catch (e) { console.error('[po-action] re-stamp failed for', row.poNo + ':', e.message); }
    }

    let orderNo = '';
    try { orderNo = JSON.parse(row.formJson || 'null')?.orderNo || ''; } catch { orderNo = ''; }
    sendPoDecisionEmail({
      poNumber: row.poNo, format: row.format, party: row.party, department: row.department,
      totalAmount: String(row.total).replace(/[^0-9.-]/g, ''), pdfLink, createdBy: row.createdBy, status, decidedBy: by, orderNo,
    }).catch((e) => console.error('[po-action] decision mail failed:', e.message));

    const good = status === 'Approved';
    res.send(_leaveActionPage({
      title: good ? 'Approved' : 'Rejected',
      tone: good ? 'good' : 'bad',
      lead: `<b>${escHtml(row.poNo)}</b> has been marked <b>${status.toLowerCase()}</b>.`
        + (good && pdfLink !== row.pdfLink ? ' The PO PDF now carries your approval stamp.' : '')
        + (row.createdBy ? ' ' + escHtml(row.createdBy) + ' has been emailed.' : ''),
      rows: _poRows({ ...row, status }),
      note: pdfLink ? `<a href="${escHtml(pdfLink)}" target="_blank" rel="noopener">Open the ${good ? 'approved ' : ''}PO PDF</a>. You can close this tab.` : 'You can close this tab.',
    }));
  } catch (e) {
    res.status(500).send(_leaveActionPage({ title: 'Could not record the decision', tone: 'bad', lead: escHtml(e.message) }));
  }
});

/* ── Deciding a PR from the email — mirrors /po-action on the "ERP PR Log":
   Status (L) becomes Approved/Rejected with who/when in M/N. PR Summary reads
   that column; PO Creation's pending-PR picker drops Rejected PRs. */
async function _prForToken(token) {
  const claim = readLeaveToken(token);
  if (!claim || !String(claim.id).startsWith(PR_TOKEN_NS)) {
    return { error: 'This link is not valid. It may have been altered in transit — open PR → PR Summary in the ERP instead.' };
  }
  const prNo = claim.id.slice(PR_TOKEN_NS.length);
  const auth = getGoogleAuth();
  if (!auth) return { error: 'Google Sheets is not configured on this server.' };
  const { google } = require('googleapis');
  const sheets = google.sheets({ version: 'v4', auth });
  let rowIndex;
  try { rowIndex = await _findRowIndexByKey(PR_CREATION_SHEET_ID, PR_CREATION_LOG_TAB, prNo); }
  catch (e) { if (e.notFound) return { error: `${prNo} is no longer on the PR log.` }; throw e; }
  const got = await sheets.spreadsheets.values.get({ spreadsheetId: PR_CREATION_SHEET_ID, range: `'${PR_CREATION_LOG_TAB}'!A${rowIndex + 1}:N${rowIndex + 1}`, valueRenderOption: 'FORMATTED_VALUE' });
  const r = got.data.values?.[0] || [];
  const row = {
    prNo: r[0] || prNo, format: r[1] || '', date: _sheetDateToIso(r[2]), party: r[3] || '', requestedBy: r[4] || '',
    department: r[5] || '', total: r[6] || '', pdfLink: r[7] || '', createdBy: r[8] || '', status: r[11] || 'Active',
    decidedBy: r[12] || '', decidedAt: r[13] || '', rowIndex,
  };
  return { claim: { ...claim, id: prNo }, row };
}
const _prRows = (row) => [
  ['PR No', row.prNo], ['Format', row.format], ['Vendor / Party', row.party], ['Department', row.department],
  ['Requested By', row.requestedBy], ['Total (INR)', row.total], ['Created By', row.createdBy],
];
const _prAlreadyPage = (row) => _leaveActionPage({
  title: row.status === 'Cancelled' ? 'PR cancelled' : 'Already decided', tone: 'plain',
  lead: row.status === 'Cancelled'
    ? `${escHtml(row.prNo)} was cancelled by the store team, so there is nothing to approve.`
    : `${escHtml(row.prNo)} was already marked <b>${escHtml(row.status)}</b>${row.decidedBy ? ' by ' + escHtml(row.decidedBy) : ''}${row.decidedAt ? ' on ' + escHtml(row.decidedAt) : ''}. Nothing more to do.`,
  rows: _prRows(row),
});

app.get('/pr-action', async (req, res) => {
  try {
    const { error, claim, row } = await _prForToken(req.query.t);
    if (error) return res.status(400).send(_leaveActionPage({ title: 'Link not usable', tone: 'bad', lead: escHtml(error) }));
    if (_poDecided(row)) return res.send(_prAlreadyPage(row));
    const good = /^approved$/i.test(claim.decision);
    const other = good ? 'Rejected' : 'Approved';
    res.send(_leaveActionPage({
      title: good ? `Approve ${row.prNo}?` : `Reject ${row.prNo}?`,
      tone: good ? 'good' : 'bad',
      lead: `You are about to mark <b>${escHtml(row.prNo)}</b>${row.party ? ' for <b>' + escHtml(row.party) + '</b>' : ''} as <b>${escHtml(claim.decision)}</b>. `
        + (row.pdfLink ? `<a href="${escHtml(row.pdfLink)}" target="_blank" rel="noopener">Open the PR PDF</a> to check it first.` : ''),
      rows: _prRows(row),
      form: `<form method="POST" action="/pr-action">
               <input type="hidden" name="t" value="${escHtml(String(req.query.t))}">
               <button type="submit">Yes, ${good ? 'approve' : 'reject'} it</button>
             </form>`,
      note: `Meant to do the opposite? <a href="/pr-action?t=${encodeURIComponent(leaveTokenFor(PR_TOKEN_NS + row.prNo, other, claim.email))}">Switch to ${other}</a>.`,
    }));
  } catch (e) {
    res.status(500).send(_leaveActionPage({ title: 'Something went wrong', tone: 'bad', lead: escHtml(e.message) }));
  }
});

app.post('/pr-action', async (req, res) => {
  try {
    const { error, claim, row } = await _prForToken(req.body?.t);
    if (error) return res.status(400).send(_leaveActionPage({ title: 'Link not usable', tone: 'bad', lead: escHtml(error) }));
    if (_poDecided(row)) return res.send(_prAlreadyPage(row));

    const status = /^approved$/i.test(claim.decision) ? 'Approved' : 'Rejected';
    let by = claim.email || 'Approver (by email)';
    if (claim.email && USE_DB) {
      const u = (await q('SELECT name FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1', [claim.email]).catch(() => []))[0];
      if (u?.name) by = u.name;
    }
    const when = _timestampForSheet();
    const { google } = require('googleapis');
    const sheets = google.sheets({ version: 'v4', auth: getGoogleAuth() });
    const data = [{ range: `'${PR_CREATION_LOG_TAB}'!L${row.rowIndex + 1}:N${row.rowIndex + 1}`, values: [[status, by, when]] }];
    const head = await sheets.spreadsheets.values.get({ spreadsheetId: PR_CREATION_SHEET_ID, range: `'${PR_CREATION_LOG_TAB}'!M1:N1`, valueRenderOption: 'FORMATTED_VALUE' });
    if (!(head.data.values?.[0] || []).some(c => String(c ?? '').trim())) data.push({ range: `'${PR_CREATION_LOG_TAB}'!M1:N1`, values: [PO_LOG_DECISION_HEADERS] });
    await sheets.spreadsheets.values.batchUpdate({ spreadsheetId: PR_CREATION_SHEET_ID, requestBody: { valueInputOption: 'USER_ENTERED', data } });

    sendPrDecisionEmail({
      prNumber: row.prNo, format: row.format, party: row.party, department: row.department, requestedBy: row.requestedBy,
      totalAmount: String(row.total).replace(/[^0-9.-]/g, ''), pdfLink: row.pdfLink, createdBy: row.createdBy, status, decidedBy: by,
    }).catch((e) => console.error('[pr-action] decision mail failed:', e.message));

    const good = status === 'Approved';
    res.send(_leaveActionPage({
      title: good ? 'Approved' : 'Rejected',
      tone: good ? 'good' : 'bad',
      lead: `<b>${escHtml(row.prNo)}</b> has been marked <b>${status.toLowerCase()}</b>.${row.createdBy ? ' ' + escHtml(row.createdBy) + ' has been emailed.' : ''}`,
      rows: _prRows({ ...row, status }),
      note: 'You can close this tab.',
    }));
  } catch (e) {
    res.status(500).send(_leaveActionPage({ title: 'Could not record the decision', tone: 'bad', lead: escHtml(e.message) }));
  }
});

// ── FMS (Flow Management System) API — see fmsSheet.js wiring further down,
// registered once getGoogleAuth()/ensureLogTab() etc. exist (search "FMS routes").

// ── Clients ───────────────────────────────────────────────────────────────────
app.get('/api/clients', requireAuth, async (req, res) => {
  try {
    await ensureSchema();
    const rows = await q(`SELECT id, name, contact_person AS contactPerson, mobile, contact_number, email, state, district, address, pin, status, bank_name, account_holder, account_no, ifsc_code, branch_name, division, created_at AS createdAt FROM clients ORDER BY created_at DESC`);
    return res.json(rows);
  } catch (err) { return res.status(500).json({ error:err.message }); }
});

app.post('/api/clients', requireAuth, async (req, res) => {
  try {
    await ensureSchema();
    // client-master.js puts Add, Edit and Delete behind one flag (_canEdit =
    // _hasFeature('add')), so all three routes check that same feature.
    if (!await userCanUseFeature(req.session?.user, 'client-master', 'add')) return res.status(403).json(FORBIDDEN);
    const b = req.body;
    if (!b.name?.trim()) return res.status(400).json({ error:'name required' });
    const id = await withSeqId('clients', 'VN', 4, (newId) => pool.query(
      `INSERT INTO clients (id,name,contact_person,mobile,email,state,district,address,pin,status,bank_name,account_holder,account_no,ifsc_code,branch_name,division)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
      [newId, b.name.trim(), b.contactPerson||'', b.mobile||'', b.email||'', b.state||'', b.district||'', b.address||'', b.pin||'',
       b.status||'active', b.bankName||'', b.accountHolder||'', b.accountNo||'', b.ifscCode||'', b.branchName||'', b.division||'']
    ));
    return res.status(201).json({ success:true, id });
  } catch (err) { return res.status(500).json({ error:err.message }); }
});

app.patch('/api/clients', requireAuth, async (req, res) => {
  try {
    await ensureSchema();
    if (!await userCanUseFeature(req.session?.user, 'client-master', 'add')) return res.status(403).json(FORBIDDEN);
    const b = req.body;
    if (!b.id) return res.status(400).json({ error:'id required' });
    await pool.query(
      `UPDATE clients SET name=COALESCE($1,name), contact_person=COALESCE($2,contact_person), mobile=COALESCE($3,mobile), email=COALESCE($4,email),
       state=COALESCE($5,state), district=COALESCE($6,district), address=COALESCE($7,address), pin=COALESCE($8,pin),
       status=COALESCE($9,status), bank_name=COALESCE($10,bank_name), account_holder=COALESCE($11,account_holder),
       account_no=COALESCE($12,account_no), ifsc_code=COALESCE($13,ifsc_code), branch_name=COALESCE($14,branch_name),
       division=COALESCE($15,division)
       WHERE id=$16`,
      [b.name??null, b.contactPerson??null, b.mobile??null, b.email??null, b.state??null, b.district??null, b.address??null, b.pin??null,
       b.status??null, b.bankName??null, b.accountHolder??null, b.accountNo??null, b.ifscCode??null, b.branchName??null, b.division??null, b.id]
    );
    return res.json({ success:true });
  } catch (err) { return res.status(500).json({ error:err.message }); }
});

app.delete('/api/clients', requireAuth, async (req, res) => {
  try {
    await ensureSchema();
    if (!await userCanUseFeature(req.session?.user, 'client-master', 'add')) return res.status(403).json(FORBIDDEN);
    const id = req.query.id;
    if (!id) return res.status(400).json({ error:'id required' });
    await pool.query('DELETE FROM clients WHERE id = $1', [id]);
    return res.json({ success:true });
  } catch (err) { return res.status(500).json({ error:err.message }); }
});

// ── Google Sheets & Drive Sync (PR/PO/GRN → their respective live sheets) ─────

const PR_SHEET_ID = '18SNUNQPwZMC0OLCKmU8eltvLLY4VC1kO8rZw75UNg1k';
const PDF_DRIVE_FOLDER_ID = '1szkgiMRZ8RAvQxQiwOho4Hqd7JO5VzoI';
// PO/PR/GRN each save into their own subfolder of the "PR/PO/GRN ERP pdfs"
// Shared Drive (0AO3U0bKj4seJUk9PVA). This has to be a Shared Drive, not a
// regular "My Drive" folder — service accounts have zero storage quota of
// their own, so file creation in a plain folder fails even with Editor
// access; only a Shared Drive's pooled quota lets them create files at all.
// (The old PDF_DRIVE_FOLDER_ID above is a regular folder, view-only for the
// service account anyway, and kept only for the unused legacy sync functions
// below — never used for a real upload.)
const PO_PDF_DRIVE_FOLDER_ID = '1iFcj9bv3QmIuaNKQSIKrNy6_8FhGzn6e';
const PR_PDF_DRIVE_FOLDER_ID = '1Nr33UmAqIUEC4KQmaAnZlFjhv57mVWi4';
const GRN_PDF_DRIVE_FOLDER_ID = '11ELSLuEbVIqUeibZwmvPiRg-MOUVPJXQ';
// PR creation also logs into "PR Form Responses" — the spreadsheet the store
// team's own Google Form (filled by hand by Ashish Kumar/whoever raises the PR) has
// always submitted into, tab "RM_1_res". NOT the "FMS (Stores)" spreadsheet's
// "Monitoring" tab — that was this constant's first home and IS still a real,
// separately-shared sheet, but confirmed (2026-08-08, by the user checking
// their own live view) to not be where the store team actually looks for new
// PRs day to day; verified writes there were landing correctly but going
// unseen. Column layout here (see the write below) is trilingual (Guj/Hindi/
// Eng) and has 6 category-specific "Product Name" columns (Accessory/
// Brazing/CNC/Consumable/Electric/Packing) that the Form's dropdown logic
// fills selectively per submission — we don't have a reliable item->category
// mapping to fill those from here, so only Timestamp/PR No/Name/Vendor/
// Department are written; the rest are left blank rather than guessed.
const PR_MONITORING_SHEET_ID = '1CHOh_MRtlI6Bpw1ztmKthZ7vkgVVNn9xdV48DGU87kY';
const PR_MONITORING_TAB_NAME = 'RM_1_res';
// The archived PR PDF's Drive link, written alongside each synced row so the
// store team can open the actual requisition from the sheet they already
// watch. It goes in column V, which is NOT simply "the first free column":
// the tab has two columns past the Form's own A..T that this server doesn't
// own and must not write —
//   U  Mail_Sent  — stamped by the sheet's own Apps Script (the RM_01 project)
//                   when it mails a new PR out. Writing here first cost a PR's
//                   link (it landed in U, invisible under that header) and
//                   risks confusing the mail script about what it's sent.
//   V  PDF link   — already exists, already labelled, and is exactly this.
// So V is a column the sheet hands us, not one we add: no header is stamped
// (that row belongs to the Form/Apps Script side) and the count of leading
// blanks is derived from the letter below so the two can never drift apart.
const PR_MONITORING_PDF_COL = 'V';
// Cells to fill before the link: everything in A..U. Single-letter columns
// only, which V is — 'A' -> 0, so 'V' -> 21.
const PR_MONITORING_PDF_PAD = PR_MONITORING_PDF_COL.charCodeAt(0) - 65;

// Hosting-panel env-var editors routinely mangle a multi-line PEM key pasted
// from a .env file: surrounding quotes get included literally, CRLF sneaks
// in, or only some of the escaped "\n" sequences survive as real newlines —
// and in practice even that normalization isn't always enough, because some
// panels truncate/alter characters inside a long pasted value outright.
// GOOGLE_PRIVATE_KEY_B64 sidesteps all of that: a base64 blob has no
// newlines, quotes, or other characters a text field could corrupt.
function _normalizeGooglePrivateKey(raw) {
  if (!raw) return raw;
  let key = raw.trim();
  if ((key.startsWith('"') && key.endsWith('"')) || (key.startsWith("'") && key.endsWith("'"))) {
    key = key.slice(1, -1).trim();
  }
  return key.replace(/\r\n/g, '\n').replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n');
}

// The pasted credential often turns out to be the WHOLE downloaded JSON key
// file rather than just its private_key field — including a base64 of the
// full file (exactly what landed in production's GOOGLE_PRIVATE_KEY_B64 on
// the celestile switch: 14 lines of JSON, no PEM markers, DECODER error).
// Accept that shape too: if the material parses as JSON, pull private_key
// out of it — and client_email as a fallback when the env var is absent.
function _resolveGoogleCredentials() {
  const b64 = process.env.GOOGLE_PRIVATE_KEY_B64?.trim();
  let key = b64 ? Buffer.from(b64, 'base64').toString('utf8') : _normalizeGooglePrivateKey(process.env.GOOGLE_PRIVATE_KEY);
  let email = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL?.trim();
  if (key && key.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(key);
      if (parsed.private_key) {
        key = parsed.private_key;
        if (!email && parsed.client_email) email = parsed.client_email;
      }
    } catch { /* not JSON after all — leave it for GoogleAuth to reject loudly */ }
  }
  return { email, key, b64Present: !!b64 };
}

let _googleAuth = null;
function getGoogleAuth() {
  const { email, key, b64Present } = _resolveGoogleCredentials();
  // This guard used to fail silently — every sync function treated a null
  // return as "nothing to do" with zero logging, so a missing/blank env var
  // in production looked identical to everything working. Always log why.
  if (!email || !key) {
    console.error('[google-sync] Google credentials missing — GOOGLE_SERVICE_ACCOUNT_EMAIL set:', !!email, '| GOOGLE_PRIVATE_KEY set:', !!key, '| GOOGLE_PRIVATE_KEY_B64 set:', b64Present);
    return null;
  }
  if (_googleAuth) return _googleAuth;
  const { google } = require('googleapis');
  _googleAuth = new google.auth.GoogleAuth({
    credentials: { client_email: email, private_key: key },
    scopes: ['https://www.googleapis.com/auth/spreadsheets', 'https://www.googleapis.com/auth/drive'],
  });
  return _googleAuth;
}

// ── FMS (Flow Management System) — Google-Sheets-backed recurring workflow tracker ──
// Config lives in fms_sheets/fms_sheet_steps/fms_step_doers/fms_extra_rows/fms_intake_fields;
// row data always lives in the live external sheet, never copied into our own DB.
const fmsSheet = require('./backend/lib/fmsSheet.js')({ q, pool, getGoogleAuth });

function fmsGate(req, res, next) {
  if (!FMS_ENABLED) return res.status(404).json({ error: 'FMS is disabled' });
  next();
}

// ── FMS next-step email notification ─────────────────────────────────────────
// Master switch, persisted in app_config. Defaults to OFF (absent key = off) so
// that no mail can go out until an admin explicitly turns notifications on from
// the FMS page — flipping it on is what starts delivery, nothing else.
async function isFmsNotifyEnabled() {
  try {
    const rows = await q(`SELECT "value" FROM app_config WHERE "key" = 'fms_notify_enabled'`);
    return rows.length > 0 && String(rows[0].value) === 'true';
  } catch (e) {
    console.error('[fms-mail] could not read fms_notify_enabled:', e.message);
    return false;
  }
}

function escHtml(v) {
  return String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// Called fire-and-forget after a step is marked done — it must never delay or
// fail the /done response, and an unreachable SMTP server must never surface as
// a failed "mark done" (the sheet write has already succeeded by then).
async function sendFmsNextStepEmail({ sheet, step, rowNumber, doneByName }) {
  if (!(await isFmsNotifyEnabled())) return;
  if (Number(sheet.notify_enabled ?? 1) === 0) return; // this one flow is muted
  const mailer = getMailer();
  if (!mailer) { console.log('[fms-mail] skipped — SMTP_USER/SMTP_PASS not configured'); return; }

  const info = await fmsSheet.getNextStepNotification({ sheet, step, rowNumber });
  if (!info) { console.log('[fms-mail] no next step to notify for row', rowNumber, 'of', sheet.fms_name); return; }
  const { nextStep, recipients, planValue, details } = info;

  // Cap the detail table — a wide sheet can have 40+ populated columns, which
  // makes an unreadable email and risks Gmail clipping the message.
  const detailRowsHTML = details.slice(0, 12).map(d => `
    <tr>
      <td style="padding:7px 10px;background:#f8fafc;font-weight:600;color:#334155;font-size:12.5px;width:38%">${escHtml(d.header)}</td>
      <td style="padding:7px 10px;color:#1e293b;font-size:12.5px">${escHtml(d.value)}</td>
    </tr>`).join('');

  const subject = `FMS — Your turn: ${nextStep.step_name} (${sheet.fms_name})`;
  for (const u of recipients) {
    try {
      await mailer.sendMail({
        from: `"Task Manager" <${process.env.SMTP_USER}>`,
        to: u.email,
        subject,
        html: `<div style="font-family:sans-serif;max-width:560px;margin:auto;border:1px solid #e2e8f0;border-radius:10px;overflow:hidden">
          <div style="background:#0150AA;padding:20px 24px">
            <h2 style="color:#fff;margin:0;font-size:16px">🔔 Next Step Assigned to You</h2>
            <div style="color:#c7dbf5;font-size:12.5px;margin-top:4px">${escHtml(sheet.fms_name)}</div>
          </div>
          <div style="padding:24px">
            <p style="margin:0 0 14px;font-size:14px;color:#1e293b">Hi <strong>${escHtml(u.name || '')}</strong>, the previous step has been completed${doneByName ? ` by <strong>${escHtml(doneByName)}</strong>` : ''}. This row is now pending with you.</p>
            <table style="width:100%;border-collapse:collapse;margin:0 0 16px">
              <tr>
                <td style="padding:7px 10px;background:#eef4fc;font-weight:700;color:#0150AA;font-size:12.5px;width:38%">Your Step</td>
                <td style="padding:7px 10px;color:#0f172a;font-size:12.5px;font-weight:600">${escHtml(nextStep.step_name)}</td>
              </tr>
              <tr>
                <td style="padding:7px 10px;background:#eef4fc;font-weight:700;color:#0150AA;font-size:12.5px">Planned Date</td>
                <td style="padding:7px 10px;color:#0f172a;font-size:12.5px">${escHtml(planValue || '—')}</td>
              </tr>
              <tr>
                <td style="padding:7px 10px;background:#eef4fc;font-weight:700;color:#0150AA;font-size:12.5px">Completed Step</td>
                <td style="padding:7px 10px;color:#0f172a;font-size:12.5px">${escHtml(step.step_name)}</td>
              </tr>
            </table>
            ${detailRowsHTML ? `<div style="font-size:12px;font-weight:700;color:#64748b;text-transform:uppercase;letter-spacing:.04em;margin:0 0 6px">Entry Details</div>
            <table style="width:100%;border-collapse:collapse;border:1px solid #e2e8f0;border-radius:6px">${detailRowsHTML}</table>` : ''}
            <p style="margin:18px 0 0;font-size:12.5px;color:#94a3b8">Open FMS → ${escHtml(sheet.fms_name)} → ${escHtml(nextStep.step_name)} to mark it done. This is an automated notification.</p>
          </div>
        </div>`,
      });
      console.log('[fms-mail] next-step email sent to', u.email, '| step:', nextStep.step_name, '| row:', rowNumber);
    } catch (e) {
      console.error('[fms-mail] failed to send to', u.email, '—', e.message);
    }
  }
}

app.get('/api/fms', requireAuth, fmsGate, async (req, res) => {
  try {
    await ensureSchema();
    const user = req.session.user;
    const admin = isAdminUser(user);
    const sheets = await fmsSheet.getFmsSheetsWithStats(user.id, admin);
    return res.json(sheets);
  } catch (err) { console.error("[fms]", req.method, req.path, err.message); return res.status(500).json({ error: err.message }); }
});

app.post('/api/fms', requireAdmin, fmsGate, async (req, res) => {
  try {
    await ensureSchema();
    const b = req.body;
    if (!b.fmsName?.trim()) return res.status(400).json({ error: 'FMS name required' });
    if (!b.sheetId?.trim()) return res.status(400).json({ error: 'Google Sheet URL/ID required' });
    const sheet = await fmsSheet.createFmsSheet({
      fmsName: b.fmsName.trim(), sheetName: b.sheetName || '', sheetId: b.sheetId,
      headerRow: b.headerRow || 1, createdBy: req.session.user.id, steps: b.steps || [],
      processCoordinatorId: b.processCoordinatorId || null,
      notifyEnabled: b.notifyEnabled !== false,
    });
    return res.status(201).json(sheet);
  } catch (err) { console.error("[fms]", req.method, req.path, err.message); return res.status(500).json({ error: err.message }); }
});

// Registered before the parametrized /api/fms/:id routes below, since Express
// matches path shape + method in registration order and both these literal
// paths share the same two-segment shape as /api/fms/:id.
app.post('/api/fms/fetch-headers', requireAdmin, fmsGate, async (req, res) => {
  try {
    const { sheetUrlOrId, tabName, headerRow } = req.body;
    if (!sheetUrlOrId || !tabName) return res.status(400).json({ error: 'sheetUrlOrId and tabName required' });
    const headers = await fmsSheet.fetchHeaders(sheetUrlOrId, tabName, headerRow || 1);
    return res.json(headers);
  } catch (err) { console.error("[fms]", req.method, req.path, err.message); return res.status(500).json({ error: err.message }); }
});

// Master on/off switch for the next-step emails. Two segments like /api/fms/:id,
// so like the literal paths above it has to be registered before that route.
app.get('/api/fms/notify-settings', requireAuth, fmsGate, async (req, res) => {
  try {
    await ensureSchema();
    return res.json({ enabled: await isFmsNotifyEnabled(), smtpConfigured: !!getMailer() });
  } catch (err) { console.error("[fms]", req.method, req.path, err.message); return res.status(500).json({ error: err.message }); }
});

app.post('/api/fms/notify-settings', requireAdmin, fmsGate, async (req, res) => {
  try {
    await ensureSchema();
    const enabled = req.body.enabled === true || req.body.enabled === 'true';
    await pool.query(
      `INSERT INTO app_config ("key","value") VALUES ('fms_notify_enabled',$1) ON CONFLICT ("key") DO UPDATE SET "value"=$2`,
      [String(enabled), String(enabled)]
    );
    console.log('[fms-mail] notifications turned', enabled ? 'ON' : 'OFF', 'by', req.session.user?.name || '');
    return res.json({ success: true, enabled });
  } catch (err) { console.error("[fms]", req.method, req.path, err.message); return res.status(500).json({ error: err.message }); }
});

app.get('/api/fms/sheet-column-values', requireAdmin, fmsGate, async (req, res) => {
  try {
    const { sheetUrlOrId, tabName, colLetter, headerRow } = req.query;
    if (!sheetUrlOrId || !tabName || !colLetter) return res.status(400).json({ error: 'sheetUrlOrId, tabName and colLetter required' });
    await ensureSchema();
    const result = await fmsSheet.sheetColumnValues(sheetUrlOrId, tabName, colLetter, headerRow || 1);
    return res.json(result);
  } catch (err) { console.error("[fms]", req.method, req.path, err.message); return res.status(500).json({ error: err.message }); }
});

// Backs the "upload" field type. Any FMS user can post here (a step doer
// filling in an attachment is not an admin), so it sits on requireAuth, and
// like the two literal paths above it must precede /api/fms/:id.
app.post('/api/fms/upload', requireAuth, fmsGate, async (req, res) => {
  try {
    const { fileName, dataUrl } = req.body;
    if (!dataUrl) return res.status(400).json({ error: 'dataUrl required' });
    const url = await uploadFmsFileToDrive(dataUrl, fileName);
    if (!url) return res.status(500).json({ error: 'Upload failed' });
    return res.json({ url, name: fileName || '' });
  } catch (err) { console.error("[fms-upload]", req.method, req.path, err.message); return res.status(500).json({ error: err.message }); }
});

app.get('/api/fms/:id/pc', requireAuth, fmsGate, async (req, res) => {
  try {
    await ensureSchema();
    const sheet = await fmsSheet.getFmsSheet(req.params.id);
    if (!sheet) return res.status(404).json({ error: 'Not found' });
    const user = req.session.user;
    const admin = isAdminUser(user);
    if (!admin && sheet.process_coordinator_id !== user.id) return res.status(403).json({ error: 'Forbidden' });
    const rows = await fmsSheet.getPendingAcrossSteps(req.params.id);
    return res.json({ sheet, rows });
  } catch (err) { console.error("[fms]", req.method, req.path, err.message); return res.status(500).json({ error: err.message }); }
});

app.get('/api/fms/:id/sync', requireAuth, fmsGate, async (req, res) => {
  try {
    await ensureSchema();
    const user = req.session.user;
    const admin = isAdminUser(user);
    const sheets = await fmsSheet.getFmsSheetsWithStats(user.id, admin);
    const one = sheets.find(s => s.id === req.params.id);
    if (!one) return res.status(404).json({ error: 'Not found' });
    return res.json(one);
  } catch (err) { console.error("[fms]", req.method, req.path, err.message); return res.status(500).json({ error: err.message }); }
});

app.get('/api/fms/:id/intake-fields', requireAdmin, fmsGate, async (req, res) => {
  try {
    await ensureSchema();
    const sheet = await fmsSheet.getFmsSheet(req.params.id);
    if (!sheet) return res.status(404).json({ error: 'Not found' });
    const fields = await fmsSheet.getIntakeFields(req.params.id);
    return res.json({ sheet, fields });
  } catch (err) { console.error("[fms]", req.method, req.path, err.message); return res.status(500).json({ error: err.message }); }
});

app.put('/api/fms/:id/intake-fields', requireAdmin, fmsGate, async (req, res) => {
  try {
    await ensureSchema();
    const b = req.body;
    await fmsSheet.saveIntakeSheetConfig(req.params.id, {
      intakeSheetId: b.intakeSheetId || '', intakeSheetName: b.intakeSheetName || '',
      intakeHeaderRow: b.intakeHeaderRow || null, intakeFormName: b.intakeFormName || '',
    });
    await fmsSheet.saveIntakeFields(req.params.id, b.fields || []);
    return res.json({ success: true });
  } catch (err) { console.error("[fms]", req.method, req.path, err.message); return res.status(500).json({ error: err.message }); }
});

app.get('/api/fms/:id', requireAdmin, fmsGate, async (req, res) => {
  try {
    await ensureSchema();
    const sheet = await fmsSheet.getFmsSheet(req.params.id);
    if (!sheet) return res.status(404).json({ error: 'Not found' });
    const steps = await fmsSheet.getFullSteps(req.params.id);
    return res.json({ ...sheet, steps });
  } catch (err) { console.error("[fms]", req.method, req.path, err.message); return res.status(500).json({ error: err.message }); }
});

app.put('/api/fms/:id', requireAdmin, fmsGate, async (req, res) => {
  try {
    await ensureSchema();
    const b = req.body;
    const sheet = await fmsSheet.updateFmsSheet(req.params.id, {
      fmsName: b.fmsName || '', sheetName: b.sheetName || '', sheetId: b.sheetId || '',
      headerRow: b.headerRow || 1, steps: b.steps || [], processCoordinatorId: b.processCoordinatorId || null,
      notifyEnabled: b.notifyEnabled !== false,
    });
    return res.json(sheet);
  } catch (err) { console.error("[fms]", req.method, req.path, err.message); return res.status(500).json({ error: err.message }); }
});

app.delete('/api/fms/:id', requireAdmin, fmsGate, async (req, res) => {
  try {
    await ensureSchema();
    await fmsSheet.deleteFmsSheet(req.params.id);
    return res.json({ success: true });
  } catch (err) { console.error("[fms]", req.method, req.path, err.message); return res.status(500).json({ error: err.message }); }
});

// ── FMS task-facing routes ───────────────────────────────────────────────────
app.get('/api/fms-tasks/:id', requireAuth, fmsGate, async (req, res) => {
  try {
    await ensureSchema();
    const sheet = await fmsSheet.getFmsSheet(req.params.id);
    if (!sheet) return res.status(404).json({ error: 'Not found' });
    const user = req.session.user;
    const admin = isAdminUser(user);
    const steps = await fmsSheet.getStepsForTaskView(req.params.id, user.id, admin);
    // Unlike /pc (coordinator-or-admin) and /sync (filtered to the user's own
    // sheets), this route had no membership check at all — any authenticated
    // user who learned/guessed this FMS id got back every step's full
    // config (doer names, user_ids, column letters), not just their own.
    if (!admin && sheet.process_coordinator_id !== user.id && !steps.some(s => s.isMyStep)) {
      return res.status(403).json({ error: 'You are not assigned to any step on this FMS' });
    }
    const relevantSteps = admin ? steps : steps.filter(s => s.isMyStep);
    const pendingByStep = await fmsSheet.getPendingRowsForFmsSteps(req.params.id, relevantSteps, { userName: user.name, isAdmin: admin });
    const stepsOut = steps.map(s => ({
      ...s,
      pending: pendingByStep[s.id] ? pendingByStep[s.id].rows : [],
      totalPending: pendingByStep[s.id] ? pendingByStep[s.id].totalPending : 0,
    }));
    const isCoordinator = admin || sheet.process_coordinator_id === user.id;
    return res.json({ sheet, steps: stepsOut, isCoordinator });
  } catch (err) { console.error("[fms]", req.method, req.path, err.message); return res.status(500).json({ error: err.message }); }
});

app.get('/api/fms-tasks/:id/intake', requireAuth, fmsGate, async (req, res) => {
  try {
    await ensureSchema();
    const sheet = await fmsSheet.getFmsSheet(req.params.id);
    if (!sheet) return res.status(404).json({ error: 'Not found' });
    const fields = await fmsSheet.getIntakeFields(req.params.id);
    return res.json({ sheet: { id: sheet.id, fms_name: sheet.fms_name, intake_form_name: sheet.intake_form_name }, fields });
  } catch (err) { console.error("[fms]", req.method, req.path, err.message); return res.status(500).json({ error: err.message }); }
});

app.post('/api/fms-tasks/:id/intake', requireAuth, fmsGate, async (req, res) => {
  try {
    await ensureSchema();
    const sheet = await fmsSheet.getFmsSheet(req.params.id);
    if (!sheet) return res.status(404).json({ error: 'Not found' });
    const fields = await fmsSheet.getIntakeFields(req.params.id);
    const result = await fmsSheet.submitIntakeRow(sheet, fields, req.body.values || {}, { userName: req.session.user.name });
    return res.status(201).json(result);
  } catch (err) { console.error("[fms]", req.method, req.path, err.message); return res.status(400).json({ error: err.message }); }
});

app.post('/api/fms-tasks/:id/steps/:stepId/done', requireAuth, fmsGate, async (req, res) => {
  try {
    await ensureSchema();
    const sheet = await fmsSheet.getFmsSheet(req.params.id);
    if (!sheet) return res.status(404).json({ error: 'Not found' });
    const steps = await fmsSheet.getFullSteps(req.params.id);
    const step = steps.find(s => s.id === req.params.stepId);
    if (!step) return res.status(404).json({ error: 'Step not found' });
    const user = req.session.user;
    const admin = isAdminUser(user);
    if (!admin && !step.isMyStep && !(step.doers || []).some(d => d.user_id === user.id)) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    const { rowNumber, delayReason, extraInputs, doerName } = req.body;
    if (!rowNumber) return res.status(400).json({ error: 'rowNumber required' });
    await fmsSheet.writeStepDone({ sheet, step, rowNumber, delayReason, extraInputs, doerName: doerName || user.name });
    // Fire-and-forget — the sheet write above has already succeeded, so a slow or
    // unreachable SMTP server must not delay this response or turn a successful
    // "mark done" into an error for the doer.
    sendFmsNextStepEmail({ sheet, step, rowNumber, doneByName: doerName || user.name })
      .catch(e => console.error('[fms-mail] next-step notification failed:', e.message));
    return res.json({ success: true });
  } catch (err) { console.error("[fms]", req.method, req.path, err.message); return res.status(500).json({ error: err.message }); }
});

// Client-side refresh path for the Dashboard's FMS tab (server-render calls
// getMyFmsPendingRows() directly inside /api/dashboard — see computeDashboard()).
app.get('/api/fms-dashboard', requireAuth, fmsGate, async (req, res) => {
  try {
    await ensureSchema();
    const user = req.session.user;
    const admin = isAdminUser(user);
    const rows = await fmsSheet.getMyFmsPendingRows({ userId: user.id, userName: user.name, isAdmin: admin });
    return res.json(rows);
  } catch (err) { console.error("[fms]", req.method, req.path, err.message); return res.status(500).json({ error: err.message }); }
});

async function ensureLogTab(spreadsheetId, tabName, headerRow) {
  const { google } = require('googleapis');
  const auth = getGoogleAuth();
  if (!auth) return;
  const sheets = google.sheets({ version: 'v4', auth });
  const meta = await sheets.spreadsheets.get({ spreadsheetId });
  const exists = meta.data.sheets.some(s => s.properties.title === tabName);
  if (!exists) {
    await sheets.spreadsheets.batchUpdate({ spreadsheetId, requestBody: { requests: [{ addSheet: { properties: { title: tabName } } }] } });
    await sheets.spreadsheets.values.update({ spreadsheetId, range: `${tabName}!A1`, valueInputOption: 'RAW', requestBody: { values: [headerRow] } });
    return;
  }
  // A log tab can also exist with nothing in it — someone adds it by hand
  // ahead of the code that fills it. appendLogRow would then drop the first
  // record on row 1, and every /list route reads from row 2, so that record
  // would simply never appear. Write the header when, and only when, row 1 is
  // still blank; a tab that already has one is left exactly as it is.
  try {
    const head = await sheets.spreadsheets.values.get({ spreadsheetId, range: `'${tabName}'!1:1`, valueRenderOption: 'FORMATTED_VALUE' });
    if (!(head.data.values?.[0] || []).some(c => String(c ?? '').trim())) {
      await sheets.spreadsheets.values.update({ spreadsheetId, range: `'${tabName}'!A1`, valueInputOption: 'RAW', requestBody: { values: [headerRow] } });
    }
  } catch (e) {
    console.error('[log-tab] header check failed for', tabName + ':', e.message);
  }
}

async function appendLogRow(spreadsheetId, tabName, rowValues) {
  const { google } = require('googleapis');
  const auth = getGoogleAuth();
  if (!auth) return;
  const sheets = google.sheets({ version: 'v4', auth });
  await sheets.spreadsheets.values.append({
    spreadsheetId, range: `${tabName}!A:A`, valueInputOption: 'USER_ENTERED', insertDataOption: 'INSERT_ROWS',
    requestBody: { values: [rowValues] },
  });
}

async function uploadPdfToDrive(buffer, filename, folderId = PDF_DRIVE_FOLDER_ID) {
  const { google } = require('googleapis');
  const auth = getGoogleAuth();
  if (!auth) return null;
  const drive = google.drive({ version: 'v3', auth });
  const file = await drive.files.create({
    requestBody: { name: filename, parents: [folderId] },
    media: { mimeType: 'application/pdf', body: Readable.from(buffer) },
    fields: 'id,webViewLink',
    supportsAllDrives: true,
  });
  await drive.permissions.create({ fileId: file.data.id, requestBody: { role: 'reader', type: 'anyone' }, supportsAllDrives: true });
  return file.data.webViewLink;
}


// Matches the existing "7/20/2026 13:41:00" style already used in the FMS
// Monitoring sheet — M/D/YYYY, 24-hour time, in India time regardless of
// which timezone the server itself runs in.
function _timestampForSheet() {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric', month: 'numeric', day: 'numeric',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hourCycle: 'h23',
  });
  const parts = fmt.formatToParts(new Date());
  const get = (t) => parts.find(p => p.type === t).value;
  return `${get('month')}/${get('day')}/${get('year')} ${get('hour')}:${get('minute')}:${get('second')}`;
}

// Sheets holds every date as a serial number (days since 1899-12-30) and only
// *renders* it as a date if the cell's number format says to. A log tab whose
// Date column ended up formatted as a plain number therefore answers even
// FORMATTED_VALUE with "46246" instead of "2026-08-12" — unreadable in the
// list pages, and unusable by their date-range filters, which compare plain
// "YYYY-MM-DD" strings. This normalizes such a serial back to ISO; a value
// that's already a date string (the "'"-prefixed literal the log writers use)
// or blank is passed through untouched.
//
// ERP PR Log is the tab this was written for: unlike the PO/GRN/PI writers it
// wrote its Date column unquoted for a long time, so Sheets reparsed each one
// into a real date value and every row logged in that period reads back as a
// serial. The write side is quoted now, but the existing rows stay as they are
// — converting on read is what fixes those without touching the sheet.
function _sheetDateToIso(v) {
  const s = String(v ?? '').trim();
  // 5 digits (optionally with a time fraction) is the only shape a date serial
  // can take in the range below — anything else is left exactly as it came.
  if (!/^\d{5}(\.\d+)?$/.test(s)) return s;
  const n = Number(s);
  // 25569 = 1970-01-01, 73050 = 2100-01-01. A number outside that window is
  // some other quantity that merely looks like a serial, not a date.
  if (!(n >= 25569 && n <= 73050)) return s;
  const d = new Date(Math.round((n - 25569) * 86400000));
  return isNaN(d.getTime()) ? s : d.toISOString().slice(0, 10);
}

// Drive upload is a separate failure domain from the Sheets row (e.g. the
// service account can have Sheets access without matching Drive folder
// permissions) — never let a Drive failure block the Sheets sync.
async function safeUploadPdfToDrive(buffer, filename, folderId) {
  try {
    return await uploadPdfToDrive(buffer, filename, folderId);
  } catch (e) {
    console.error('[google-sync] Drive upload failed:', e.message);
    return null;
  }
}

// ── User photos → Drive ───────────────────────────────────────────────
// The DB keeps a 512px square crop (that's what the UI renders); the
// untouched original is archived here so there's a full-resolution copy on
// record. Same Shared Drive as the PR/PO/GRN PDFs — a service account has no
// storage quota of its own, so a plain "My Drive" folder rejects the upload
// no matter what permissions it has.
const PHOTO_SHARED_DRIVE_ID   = '0AO3U0bKj4seJUk9PVA';
const PHOTO_DRIVE_FOLDER_NAME = 'User Photos';
let _photoFolderId = null;

async function ensureUserPhotoFolder(drive) {
  if (_photoFolderId) return _photoFolderId;
  const override = process.env.USER_PHOTO_DRIVE_FOLDER_ID?.trim();
  if (override) { _photoFolderId = override; return _photoFolderId; }
  const found = await drive.files.list({
    q: `name = '${PHOTO_DRIVE_FOLDER_NAME}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`,
    corpora: 'drive', driveId: PHOTO_SHARED_DRIVE_ID,
    includeItemsFromAllDrives: true, supportsAllDrives: true,
    fields: 'files(id,name)', pageSize: 1,
  });
  if (found.data.files?.length) { _photoFolderId = found.data.files[0].id; return _photoFolderId; }
  const created = await drive.files.create({
    requestBody: { name: PHOTO_DRIVE_FOLDER_NAME, mimeType: 'application/vnd.google-apps.folder', parents: [PHOTO_SHARED_DRIVE_ID] },
    fields: 'id', supportsAllDrives: true,
  });
  _photoFolderId = created.data.id;
  console.log('[user-photo] created Drive folder', PHOTO_DRIVE_FOLDER_NAME, _photoFolderId);
  return _photoFolderId;
}

function _parseImageDataUrl(dataUrl) {
  const m = /^data:(image\/[\w.+-]+);base64,(.+)$/s.exec(dataUrl || '');
  if (!m) return null;
  return { mimeType: m[1], buffer: Buffer.from(m[2], 'base64') };
}

const _PHOTO_EXT_BY_MIME = {
  'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png',
  'image/webp': 'webp', 'image/gif': 'gif', 'image/heic': 'heic', 'image/heif': 'heif',
};

async function uploadUserPhotoToDrive(dataUrl, { userId, userName }) {
  const parsed = _parseImageDataUrl(dataUrl);
  if (!parsed) return null;
  const { google } = require('googleapis');
  const auth = getGoogleAuth();
  if (!auth) return null;
  const drive    = google.drive({ version: 'v3', auth });
  const folderId = await ensureUserPhotoFolder(drive);
  const ext      = _PHOTO_EXT_BY_MIME[parsed.mimeType] || 'jpg';
  const stamp    = _timestampForSheet().replace(/[/:]/g, '-');
  const safeName = String(userName || 'user').replace(/[\\/:*?"<>|]/g, ' ').trim() || 'user';
  const file = await drive.files.create({
    requestBody: { name: `${userId || 'U'} - ${safeName} - ${stamp}.${ext}`, parents: [folderId] },
    media: { mimeType: parsed.mimeType, body: Readable.from(parsed.buffer) },
    fields: 'id,webViewLink',
    supportsAllDrives: true,
  });
  await drive.permissions.create({
    fileId: file.data.id, requestBody: { role: 'reader', type: 'anyone' }, supportsAllDrives: true,
  }).catch(e => console.error('[user-photo] share failed:', e.message));
  return file.data.webViewLink;
}

// ── FMS attachments → Drive ──────────────────────────────────────────
// Backs the "upload" field type on FMS intake forms and step-completion
// extra fields: the browser posts the picked file as a data URL, it lands in
// a Drive folder, and the shareable link is what gets written into the sheet
// cell. Same Shared Drive as the user photos — a service account has no
// storage quota of its own, so an ordinary "My Drive" folder rejects it.
const FMS_UPLOAD_DRIVE_FOLDER_NAME = 'FMS Uploads';
let _fmsUploadFolderId = null;

async function ensureFmsUploadFolder(drive) {
  if (_fmsUploadFolderId) return _fmsUploadFolderId;
  const override = process.env.FMS_UPLOAD_DRIVE_FOLDER_ID?.trim();
  if (override) { _fmsUploadFolderId = override; return _fmsUploadFolderId; }
  const found = await drive.files.list({
    q: `name = '${FMS_UPLOAD_DRIVE_FOLDER_NAME}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`,
    corpora: 'drive', driveId: PHOTO_SHARED_DRIVE_ID,
    includeItemsFromAllDrives: true, supportsAllDrives: true,
    fields: 'files(id,name)', pageSize: 1,
  });
  if (found.data.files?.length) { _fmsUploadFolderId = found.data.files[0].id; return _fmsUploadFolderId; }
  const created = await drive.files.create({
    requestBody: { name: FMS_UPLOAD_DRIVE_FOLDER_NAME, mimeType: 'application/vnd.google-apps.folder', parents: [PHOTO_SHARED_DRIVE_ID] },
    fields: 'id', supportsAllDrives: true,
  });
  _fmsUploadFolderId = created.data.id;
  console.log('[fms-upload] created Drive folder', FMS_UPLOAD_DRIVE_FOLDER_NAME, _fmsUploadFolderId);
  return _fmsUploadFolderId;
}

// Any mime type, not just images (the photo parser above is deliberately
// image-only) — an FMS attachment is just as often a PDF or a spreadsheet.
function _parseAnyDataUrl(dataUrl) {
  const m = /^data:([\w.+-]+\/[\w.+-]+);base64,(.+)$/s.exec(dataUrl || '');
  if (!m) return null;
  return { mimeType: m[1], buffer: Buffer.from(m[2], 'base64') };
}

async function uploadFmsFileToDrive(dataUrl, fileName) {
  const parsed = _parseAnyDataUrl(dataUrl);
  if (!parsed) throw new Error('Unsupported file data');
  const { google } = require('googleapis');
  const auth = getGoogleAuth();
  if (!auth) throw new Error('Google credentials not configured');
  const drive    = google.drive({ version: 'v3', auth });
  const folderId = await ensureFmsUploadFolder(drive);
  const stamp    = _timestampForSheet().replace(/[/:]/g, '-');
  const safeName = String(fileName || 'file').replace(/[\\/:*?"<>|]/g, ' ').trim().slice(0, 120) || 'file';
  const file = await drive.files.create({
    requestBody: { name: `${stamp} - ${safeName}`, parents: [folderId] },
    media: { mimeType: parsed.mimeType, body: Readable.from(parsed.buffer) },
    fields: 'id,webViewLink',
    supportsAllDrives: true,
  });
  await drive.permissions.create({
    fileId: file.data.id, requestBody: { role: 'reader', type: 'anyone' }, supportsAllDrives: true,
  }).catch(e => console.error('[fms-upload] share failed:', e.message));
  return file.data.webViewLink;
}

// Drive is its own failure domain: the photo is already saved in the DB by the
// time this runs, so a Drive outage must never turn a successful profile save
// into an error for the user. Callers fire this without awaiting.
async function safeUploadUserPhotoToDrive(dataUrl, meta) {
  try {
    const link = await uploadUserPhotoToDrive(dataUrl, meta);
    if (link) console.log(`[user-photo] archived ${meta.userId} → ${link}`);
    return link;
  } catch (e) {
    console.error('[user-photo] Drive upload failed:', e.message);
    return null;
  }
}

// (The old syncPrToSheet/syncPrToMonitoringSheet/syncPoToSheet/syncGrnToSheet
// functions that used to live here were dead code from a pre-Google-Sheets-
// native implementation — none were ever called, and they depended on
// fetchPrForPdf/buildPrPdfBuffer/etc. helpers that no longer exist in this
// file. Removed; the one live behavior worth keeping — logging each new PR
// into the FMS (Stores) monitoring sheet — is now inlined directly in
// POST /api/pr-creation, right after the PR is actually created, using data
// already on hand instead of re-fetching it.)

// ── PO Creation (fills the store team's live "PO July 2026" Google Sheet directly —
// that sheet IS the database here, nothing is mirrored locally). Each of the 3
// tabs below is a reusable template: submitting a PO overwrites it with the new
// PO's data, exports that tab as a PDF (Drive-hosted), and logs the PO in the
// "ERP PO Log" tab — the template itself stays put, ready for the next PO.
const PO_CREATION_SHEET_ID = '1QB4fZQ1IVFeGs9YKXgGb-dAvsVrTQnBjPCEBzyd0KrM';
const PO_CREATION_LOG_TAB = 'ERP PO Log';

// Cell refs below were reverse-engineered from the live template tabs (formula
// render + merge inspection). Every column not listed here is a formula
// (VLOOKUP against Vendor Details / ITEM_CODES, usually an ARRAYFORMULA spill
// anchored in the header row) and must never be written to directly — writing
// over a spill throws in Sheets. `summary` fields sit below the item table
// (freight/shipping/discount etc. feeding the sheet's own Total formula) —
// always written (defaulting to 0) so a previous PO's numbers can never bleed
// into a new one.
const PO_FORMAT_CONFIG = {
  PurchaseOrder: {
    tabName: 'PurchaseOrder',
    partyLabel: 'CUSTOMER NAME',
    hasShipTo: true,
    header: { poNo: 'J7', date: 'J6', prNo: 'J8', department: 'J9', party: 'A13', shipTo: 'G13', deliverySchedule: 'A16', poValidity: 'C16', paymentTerms: 'G16', poMadeBy: 'J16' },
    items: { firstRow: 18, lastRow: 58, clearCols: ['A', 'J'], fields: { itemCode: 'A', hsnCode: 'D', uom: 'E', qty: 'F', unitPrice: 'G', gst: 'H' },
      // Read back before the PDF is made (see _assertPoLookupsFilled). Size is
      // not required here: ~126 general-store catalog items have no size.
      lookupCols: { description: 'B' } },
    summary: { fields: { freightCharges: 'I61', packingCharges: 'I62', discount: 'I63' }, totalCell: 'I64' },
    // These 3 sit in cells the live template has always reserved for them
    // (label already printed, value cell left blank) but the ERP never wrote
    // to before — only PurchaseOrder's template has this clean a layout;
    // ENR PO/Diamond PO bake their own "YES / NO" placeholder into the label
    // cell itself with no separate value cell, so there's nowhere safe to
    // write those two without overwriting the label text.
    extra: { termsAndConditionsRows: ['A60', 'A61', 'A62', 'A63', 'A64'], comments: 'B66', testCertificateRequired: 'B67' },
    // The PR's ORDER NO (typed there with the buyer's name, "2049 (TAWSEEL)").
    // The vendor block has no free row on this tab, so it sits under
    // Department in the header column (row 10 was empty).
    orderNo: { label: 'H10', value: 'J10' },
    // The signature space under "APPROVED BY" (H65): where the approver's
    // "Approver / Status / Date" stamp is printed once the PO is approved
    // from the email (see _restampPoPdf). Written blank on every create so a
    // previous PO's stamp can never print on a new one.
    approvalCell: 'H66',
  },
  'ENR PO': {
    tabName: 'ENR PO',
    partyLabel: 'VENDOR',
    hasShipTo: false,
    header: { poNo: 'J9', date: 'J8', prNo: 'J10', department: 'J11', party: 'A16', deliverySchedule: 'F23', poValidity: 'G23', paymentTerms: 'B23', poMadeBy: 'A23' },
    // firstRow is 27, NOT 26: the header band is merged across rows 25:26, so
    // anything written to row 26 lands inside the merge and never prints —
    // every ENR PO up to PO396 silently lost its first item (and its amount
    // from the total). The header formulas' spill still lines up row-for-row
    // with column A, so row 27 picks up description/size/total as normal.
    items: { firstRow: 27, lastRow: 55, clearCols: ['A', 'J'], fields: { itemCode: 'A', customerCodeRef: 'D', barcode: 'E', stickerQty: 'G', rate: 'H', taxPercent: 'I' },
      // Description only, like PurchaseOrder: a sticker line can rightly have
      // no size — PAC-S-337 "BOX STICKER DESIGN CHARGE" is a charge, not a
      // sticker, and its PO was refused (Khurshid, 9 Dec 2026).
      lookupCols: { description: 'B' } },
    summary: { fields: { shipping: 'J57', other: 'J58', discountPercent: 'I59' }, totalCell: 'J60' },
    approvalCell: 'H66',   // the H66:J69 signature merge above "Director/Authorized Signatory"
    // Under the vendor's address (A19:C19, empty on the template) — the spot
    // the store team marked: "Order No. aur name aana chahiye jaise PR format se".
    orderNo: { value: 'A19', prefix: 'ORDER NO. : ' },
  },
  'Diamond PO': {
    tabName: 'Diamond PO',
    partyLabel: 'VENDOR',
    hasShipTo: false,
    header: { poNo: 'J9', date: 'J8', prNo: 'J10', department: 'J11', party: 'A16', deliverySchedule: 'G23', poValidity: 'H23', paymentTerms: 'B23', poMadeBy: 'A23' },
    // clearCols stops at K, NOT L: column L holds a real per-row formula
    // (=IF(AND(H=,I=,J=,K=),"",H*I+J*K)) typed into each row individually,
    // not a spill from the header (unlike PurchaseOrder/ENR PO's amount
    // columns) — clearing over it would delete it for good the first time
    // this format is ever submitted. Confirmed still intact; keep it that way.
    items: { firstRow: 27, lastRow: 55, clearCols: ['A', 'K'], fields: { itemCode: 'A', boxQty: 'H', boxRate: 'I', plateQty: 'J', plateRate: 'K' },
      lookupCols: { description: 'B', size: 'C' } },
    summary: { fields: { gstPercent: 'J57', shipping: 'K58', other: 'K59', discountPercent: 'J60' }, totalCell: 'K61' },
    approvalCell: 'H66',   // the H66:L69 signature merge above "Director/Authorized Signatory"
    orderNo: { value: 'A19', prefix: 'ORDER NO. : ' },   // same spot as ENR PO
  },
  // Services, not goods — the one format with no PR upstream and no ITEM_CODES
  // catalog behind it: every line is typed by hand. Its tab was built by
  // duplicating PurchaseOrder and reworking the item band: the ITEM CODE +
  // VLOOKUP description/size columns are gone (a service has no catalog entry
  // to look up), replaced by a free-text SERVICE DESCRIPTION merged across
  // A:B with the SAC CODE beside it in C (the store team wanted the
  // description first), then SIZE / UOM / QTY / UNIT PRICE / GST in D:H —
  // the same D:H column set as PurchaseOrder (Sep 2026: the band used to be
  // one B:G description + a lump-sum amount in I, which left the store team
  // no way to state size/UOM/qty/rate on a service PO). Rows 39-58 of the
  // original were deleted, so the whole totals/footer block sits 20 rows
  // higher than PurchaseOrder's — hence the I39..I44 addresses below. Columns
  // I (qty x unit price) and J (amount + tax) are ARRAYFORMULA spills anchored
  // at I17/J17, so they must never be written to; keyField marks Description
  // as the line's identity, standing in for itemCode everywhere the generic
  // PO code expects one.
  'Service PO': {
    tabName: 'Service PO',
    partyLabel: 'VENDOR',
    hasShipTo: true,
    // The one format that may be raised without a PR — see POST /api/po-creation.
    // (Dropped by mistake in the layout revert of 11 Sep; a Service PO was
    // then refused with "A PO cannot be raised without a PR".)
    standalone: true,
    header: { poNo: 'J7', date: 'J6', department: 'J9', party: 'A13', shipTo: 'G13', deliverySchedule: 'A16', poValidity: 'C16', paymentTerms: 'G16', poMadeBy: 'J16' },
    items: { firstRow: 18, lastRow: 38, clearCols: ['A', 'J'], keyField: 'description', fields: { description: 'A', sacCode: 'C', size: 'D', uom: 'E', qty: 'F', unitPrice: 'G', gst: 'H' } },
    // Freight/Packing are meaningless for a service (their labels are blanked
    // out on the tab) but their cells still feed the Total formula, so they
    // stay configured and get zeroed on every submit — same
    // never-let-the-last-PO's-numbers-bleed-through discipline as everywhere else.
    summary: { fields: { freightCharges: 'I41', packingCharges: 'I42', discount: 'I43' }, totalCell: 'I44' },
    // No testCertificateRequired: that's a goods-inspection concept, and its
    // printed label was removed from this tab.
    extra: { termsAndConditionsRows: ['A40', 'A41', 'A42', 'A43', 'A44'], comments: 'B46' },
    approvalCell: 'H46',   // under "APPROVED BY" (H45), the H46:J47 merge
  },
};

// ITEM_CODES packs three unrelated item catalogs side by side at different
// column ranges — one per PO format — each looked up by the sheet's own
// VLOOKUP formulas.
const PO_ITEM_CATALOG_RANGE = {
  PurchaseOrder: 'A2:C6000',
  // Through AJ, not AE: AJ is the sticker's "Product ID" — the customer's own
  // code for it, which the ENR PO prints as CUSTOMER CODE/REF. NO.
  'ENR PO': 'AC2:AJ6000',
  // NOT this tab's own Q:S — confirmed live those columns are a broken
  // #REF! (Q1's header cell literally reads the TEXT "#REF!", nothing
  // populated below it), so every Diamond PO item code looked up against
  // them came back with no description/size ("Diamond PO create karte
  // time item description and size show nahi ho rahi"). This isn't just
  // this app's picker either — the live 'Diamond PO' template's own
  // VLOOKUP formulas ALSO read 'ITEM_CODES'!Q:W for description/size AND
  // box L/W/H, so the printed PDF is blank there too; fixing that needs
  // either the live sheet's Q:W columns repopulated or its formulas
  // repointed, neither of which this app writes to. What this DOES fix is
  // the picker while creating the PO: read the current PAC-B-* catalog
  // (code/description/size) from the PR spreadsheet's own
  // 'ITEM_CODE(PACKING_BOX)' tab instead — same catalog, same 989 rows,
  // just the one place it's actually kept up to date (see PR_ITEM_CATALOG_RANGE.PACKING_BOX).
  // Through J for the whole box spec (see BOX_SPEC_FIELDS), used by a line
  // switched to "Manual spec".
  'Diamond PO': { spreadsheetId: PR_SHEET_ID, tab: 'ITEM_CODE(PACKING_BOX)', range: 'A2:J6000' },
};

let _poItemCatalogCache = {}; // format -> { at, rows: [{code,description,size}] }
const PO_ITEM_CATALOG_TTL_MS = 5 * 60 * 1000;

async function _loadPoItemCatalog(format) {
  const cached = _poItemCatalogCache[format];
  if (cached && (Date.now() - cached.at) < PO_ITEM_CATALOG_TTL_MS) return cached.rows;
  const auth = getGoogleAuth();
  if (!auth) return [];
  const { google } = require('googleapis');
  const sheets = google.sheets({ version: 'v4', auth });
  const cfg = PO_ITEM_CATALOG_RANGE[format];
  const spreadsheetId = typeof cfg === 'string' ? PO_CREATION_SHEET_ID : (cfg.spreadsheetId || PO_CREATION_SHEET_ID);
  const range = typeof cfg === 'string' ? `'ITEM_CODES'!${cfg}` : `'${cfg.tab}'!${cfg.range}`;
  const result = await sheets.spreadsheets.values.get({ spreadsheetId, range, valueRenderOption: 'FORMATTED_VALUE' });
  const rows = (result.data.values || [])
    .filter(r => r[0])
    .map(r => ({ code: r[0] || '', description: r[1] || '', size: r[2] || '' }));
  // ENR PO lines print a customer code and a barcode per sticker. Both live
  // on the item master, not the PR — the PR sheet's own copy of the sticker
  // master (ITEM_CODE(PACKING_STICKER), same 316 codes) carries Barcode in
  // column I, and Product ID is on both copies. `fill` is what the form
  // drops into the row's matching inputs when the code is picked; the store
  // team used to retype both by hand off the physical sticker.
  if (format === 'ENR PO') {
    const raw = (result.data.values || []).filter(r => r[0]);
    const master = new Map((await _loadPrItemCatalog('PACKING_STICKER')).map(m => [m.code.trim().toLowerCase(), m]));
    rows.forEach((row, i) => {
      const m = master.get(row.code.trim().toLowerCase());
      const customerCodeRef = String(m?.customerCodeRef || raw[i][7] || '').trim();
      const barcode = String(m?.barcode || '').trim();
      if (customerCodeRef || barcode) row.fill = { customerCodeRef, barcode };
    });
  }
  if (format === 'Diamond PO') {
    const raw = (result.data.values || []).filter(r => r[0]);
    rows.forEach((row, i) => {
      const t = (k) => String(raw[i][k] ?? '').trim();
      row.spec = { description: t(1), size: t(2), packing: t(3), boxL: t(4), boxW: t(5), boxH: t(6), customerCodeRef: t(8), barcode: t(9) };
    });
  }
  _poItemCatalogCache[format] = { at: Date.now(), rows };
  return rows;
}

// PR/PO numbers display as "PR001"/"PO001" (3-digit, zero-padded) instead of a
// bare integer — grows naturally past 3 digits (e.g. "PO1000") with no special-casing.
function _padSeqNo(prefix, n) {
  return prefix + String(n).padStart(3, '0');
}

// Retries a Sheets read when the shared service account's per-minute read
// quota is hit (or Google hiccups) — used for the reads that NUMBER a new
// document. Those must either succeed or fail the request loudly: swallowing
// the error let numbering fall back to the stale legacy-tab maximum, which is
// exactly how two different PRs were both handed PR206 (log read failed
// under quota pressure on 2026-09-02, next number restarted from the old
// archive tabs' ceiling).
async function _sheetsReadWithRetry(fn, attempts = 4) {
  let delay = 1500;
  for (let i = 0; ; i++) {
    try { return await fn(); }
    catch (e) {
      const retriable = /quota|rate.?limit|429|503|backend error|internal error|socket|ECONNRESET|ETIMEDOUT/i.test(e.message || '');
      if (!retriable || i >= attempts - 1) throw e;
      await _sleep(delay);
      delay *= 2;
    }
  }
}

// A few PR/PO/GRN log rows were written before the "PR047"/"PO047"-style
// prefix existed and just hold a bare number — normalize either shape to the
// prefixed form so display and used/pending-set comparisons never mismatch
// a bare "171" against a prefixed "PR171" for the same PR.
function _normalizePrNo(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  const n = parseInt(s.replace(/^[A-Za-z]+/, ''), 10);
  return isNaN(n) ? s : _padSeqNo('PR', n);
}

// A PO's "PR No" log cell can now hold more than one PR, comma-separated
// ("PO mai multipal PR select kr sake") — every place that used to compare
// it as one normalized value needs the same comparison against each of the
// (possibly one) PR numbers it actually holds.
function _prNosFromCell(raw) {
  return String(raw ?? '').split(',').map(s => _normalizePrNo(s)).filter(Boolean);
}

// Same bare-vs-prefixed tolerance as _normalizePrNo, generalized to compare
// any log's own No. column against a key from a request — strips any leading
// letters and compares the numeric part, so "PO253" and "253" match the same
// row regardless of which form either happens to be in.
function _seqKey(raw) {
  const s = String(raw ?? '').trim();
  const n = parseInt(s.replace(/^[A-Za-z]+/, ''), 10);
  return isNaN(n) ? s : String(n);
}

// A GRN can cover goods from more than one PO ("GRN mai multiple PO ka maal
// aata hai"), so its PO No. cell holds a comma list ("PO396, PO397"). Every
// reader of that cell must split it: _seqKey on the whole string keeps only
// the first number, which silently credited nothing to the other POs.
function _poKeysFromCell(raw) {
  return String(raw ?? '').split(',').map(_seqKey).filter(Boolean);
}

// Finds the 0-indexed sheet row whose column-A value matches `key`
// (bare-vs-prefixed tolerant) — shared by anything that needs to locate a
// PO/PR/GRN log row by its own number before acting on it.
async function _findRowIndexByKey(spreadsheetId, tabName, key) {
  const { google } = require('googleapis');
  const auth = getGoogleAuth();
  const sheets = google.sheets({ version: 'v4', auth });
  const colARes = await sheets.spreadsheets.values.get({ spreadsheetId, range: `'${tabName}'!A:A`, valueRenderOption: 'FORMATTED_VALUE' });
  const values = colARes.data.values || [];
  const target = _seqKey(key);
  const rowIndex = values.findIndex((r, i) => i > 0 && _seqKey(r[0]) === target);
  if (rowIndex === -1) { const e = new Error('Entry not found'); e.notFound = true; throw e; }
  return rowIndex;
}

// Sets a single Status cell (0-indexed rowIndex from _findRowIndexByKey,
// converted to a 1-indexed sheet row) for the PO/PR/GRN "Cancel" list
// actions — never deletes or clears anything else in the row.
async function _setLogRowStatus(spreadsheetId, tabName, key, statusColLetter, status) {
  const { google } = require('googleapis');
  const auth = getGoogleAuth();
  const sheets = google.sheets({ version: 'v4', auth });
  const rowIndex = await _findRowIndexByKey(spreadsheetId, tabName, key);
  await sheets.spreadsheets.values.update({
    spreadsheetId,
    range: `'${tabName}'!${statusColLetter}${rowIndex + 1}`,
    valueInputOption: 'USER_ENTERED',
    requestBody: { values: [[status]] },
  });
}

// Removes the whole row a log key sits on. Every other list action in this
// codebase is a Cancel that flips a Status cell and keeps the row; this one
// takes the record out of the sheet and cannot be undone, which is why the
// only routes that call it are behind requireSuperAdmin.
async function _deleteLogRowByKey(spreadsheetId, tabName, key) {
  const { google } = require('googleapis');
  const auth = getGoogleAuth();
  if (!auth) throw new Error('Google Sheets is not configured on this server');
  const sheets = google.sheets({ version: 'v4', auth });
  // 0-indexed into the values array, where 0 is the header row — which is also
  // exactly the 0-based grid index deleteDimension wants.
  const rowIndex = await _findRowIndexByKey(spreadsheetId, tabName, key);
  const meta = await sheets.spreadsheets.get({ spreadsheetId, fields: 'sheets(properties(sheetId,title))' });
  const tab = meta.data.sheets.find(s => s.properties.title === tabName);
  if (!tab) { const e = new Error('Log tab not found'); e.notFound = true; throw e; }
  await sheets.spreadsheets.batchUpdate({
    spreadsheetId,
    requestBody: { requests: [{ deleteDimension: { range: { sheetId: tab.properties.sheetId, dimension: 'ROWS', startIndex: rowIndex, endIndex: rowIndex + 1 } } }] },
  });
}

// Generalizes _setLogRowStatus from "write one column" to "write several
// columns of the same found row in one batch" — needed by Proforma
// Invoice's "Add Price" step, which updates Total/PDF Link/Form JSON/Priced
// By/Priced At/Status on the SAME row rather than appending a new one (the
// one genuine in-place multi-column edit in this codebase's log-tab
// pattern — everything else only ever flips a single Status cell).
async function _updateLogRowCells(spreadsheetId, tabName, key, cellMap) {
  const { google } = require('googleapis');
  const auth = getGoogleAuth();
  const sheets = google.sheets({ version: 'v4', auth });
  const rowIndex = await _findRowIndexByKey(spreadsheetId, tabName, key);
  const data = Object.entries(cellMap).map(([col, value]) => ({ range: `'${tabName}'!${col}${rowIndex + 1}`, values: [[value]] }));
  if (data.length) {
    await sheets.spreadsheets.values.batchUpdate({ spreadsheetId, requestBody: { valueInputOption: 'USER_ENTERED', data } });
  }
}

async function _poSheetMeta() {
  const auth = getGoogleAuth();
  const { google } = require('googleapis');
  const sheets = google.sheets({ version: 'v4', auth });
  const meta = await sheets.spreadsheets.get({ spreadsheetId: PO_CREATION_SHEET_ID });
  const sheetIdByTitle = {};
  let maxPoNo = 0;
  for (const s of meta.data.sheets) {
    sheetIdByTitle[s.properties.title] = s.properties.sheetId;
    // Legacy archive tabs ("PO 179".."PO 251") from before PDF export replaced
    // tab-duplication — still the floor for numbering, but no new ones get
    // created anymore, so this alone would freeze nextPoNo forever. The real,
    // growing sequence lives in ERP PO Log's own PO No column (read below).
    const m = /^PO\s+(\d+)$/i.exec(s.properties.title.trim());
    if (m) maxPoNo = Math.max(maxPoNo, parseInt(m[1], 10));
  }
  try {
    const logRes = await _sheetsReadWithRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: PO_CREATION_SHEET_ID, range: `'${PO_CREATION_LOG_TAB}'!A2:A`, valueRenderOption: 'UNFORMATTED_VALUE' }));
    for (const row of (logRes.data.values || [])) {
      // Older rows logged a bare integer; newer ones log "PO047". Same
      // damaged-cell tolerance as _prSheetMeta: a row whose No cell doesn't
      // start with the number must still advance the sequence, or the next
      // create reuses a number already handed out.
      const m = /\d+/.exec(String(row[0] ?? ''));
      if (m) maxPoNo = Math.max(maxPoNo, parseInt(m[0], 10));
    }
  } catch (e) {
    // Log tab doesn't exist yet (no PO created via the ERP so far) — fine, the
    // legacy-tab-derived maxPoNo above is the correct floor in that case. Any
    // OTHER failure must abort, or numbering restarts from that stale floor.
    if (!/unable to parse range/i.test(e.message || '')) {
      console.error('[po-creation] log read for numbering failed:', e.message);
      throw new Error('Could not read the PO log to assign the next PO number — please try again in a minute. (' + e.message + ')');
    }
  }
  return { nextPoNo: maxPoNo + 1, sheetIdByTitle, sheetCount: meta.data.sheets.length };
}

// The PO templates fetch the vendor's address with an exact-match VLOOKUP of
// the party cell against 'Vendor Details'!A — a stray leading/trailing/double
// space (or a non-breaking one pasted in) on either side and the address comes
// out blank ("PO mai vendor name clean kro, space aaye to address fetch nahi
// krta"). The picker shows cleaned names; on submit the cleaned name is mapped
// back to the sheet's own spelling of that row, so the lookup always hits.
function _cleanPartyName(s) {
  return String(s ?? '').replace(/[\s ​]+/g, ' ').trim();
}
// Looser key for the same party written two ways — "RUSHABH SALES" vs
// "RUSHABH SALES,", "J.D TIMBERS" vs "JD TIMBERS", "& CO." vs "AND CO".
// PO party names mostly arrive from the PR, whose vendor list is a different
// sheet with its own spellings, and every one of those mismatches printed
// the PO with a blank address ("PO mai abhi bhi kuch partys ke address nhi
// aa rhe hai"). Must match public/js/pages/po-creation.js _vendorKey.
function _partyKey(s) {
  return _cleanPartyName(s).toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]/g, '');
}
// Vendor Details holds 360+ parties; it used to be read only to row 200, so
// anything added after that never matched (and never showed in the picker).
async function _resolvePoVendorName(party) {
  const clean = _cleanPartyName(party);
  try {
    const { google } = require('googleapis');
    const sheets = google.sheets({ version: 'v4', auth: getGoogleAuth() });
    const res = await sheets.spreadsheets.values.get({ spreadsheetId: PO_CREATION_SHEET_ID, range: `'Vendor Details'!A2:A`, valueRenderOption: 'FORMATTED_VALUE' });
    const names = (res.data.values || []).map(r => r[0]).filter(Boolean);
    const lower = clean.toLowerCase();
    const hit = names.find(v => _cleanPartyName(v).toLowerCase() === lower)
      || names.find(v => _partyKey(v) && _partyKey(v) === _partyKey(clean));
    if (hit) return hit;
    // The PR's short spelling of a Vendor Details name — "ANAYRA WATER
    // SOLUTION" for "ANAYRA WATER SOLUTIONS" printed PO435 with no address.
    // Taken only when exactly one vendor fits, and never for a short stub.
    const k = _partyKey(clean);
    const near = [...new Set(names.map(_partyKey).filter(v => v && (v.startsWith(k) || k.startsWith(v)) && Math.min(v.length, k.length) >= 8))];
    if (near.length === 1) return names.find(v => _partyKey(v) === near[0]);
  } catch (e) {
    console.error('[po-creation] Vendor Details read for name match failed:', e.message);
  }
  return clean;
}
// Is a PR's party the same vendor as the PO's? The PR's vendor list is a
// different sheet, so its name can be a shortened spelling of the Vendor
// Details row — PR "SHUBHASH METAL" vs PO "SHUBHASH METAL INDUSTRIES", which
// the page offers as "Did you mean" and then refused to save. A PR name that
// is not itself in Vendor Details is accepted when the PO's party is the only
// Vendor Details name it is a prefix of (same rule as the page's suggestions).
async function _prPartyMatchesPo(prParty, poParty) {
  const pk = _partyKey(prParty), ok = _partyKey(poParty);
  if (!pk || !ok || pk === ok) return true;
  const resolved = _partyKey(await _resolvePoVendorName(prParty));
  if (resolved === ok) return true;
  try {
    const { google } = require('googleapis');
    const sheets = google.sheets({ version: 'v4', auth: getGoogleAuth() });
    const res = await sheets.spreadsheets.values.get({ spreadsheetId: PO_CREATION_SHEET_ID, range: `'Vendor Details'!A2:A`, valueRenderOption: 'FORMATTED_VALUE' });
    const keys = [...new Set((res.data.values || []).map(r => _partyKey(r[0])).filter(Boolean))];
    if (keys.includes(pk)) return false;
    const near = keys.filter(k => (k.startsWith(pk) || pk.startsWith(k)) && Math.min(k.length, pk.length) >= 5);
    return near.length === 1 && near[0] === ok;
  } catch (e) {
    console.error('[po-creation] Vendor Details read for PR party match failed:', e.message);
    return false;
  }
}

// ── Vendor Details editing from PR / PO Creation ────────────────────────────
// "PR bnate time new vendor add krne ka option do, and if any vendor is in the
// PR and not in the PO list then user can update the detail in the Vendor
// master". The vendor master both forms read is the PO sheet's
// 'Vendor Details' tab: A Name, B Email, C Address, D Contact, E Contact
// Person. Columns I onward on the same tab hold unrelated lists (company
// details, departments), so writes touch A:E of one row only — never an
// append, which would treat I:N as part of the table.
const VENDOR_DETAILS_FIELDS = ['name', 'email', 'address', 'contact', 'person'];
async function _readVendorDetailsRows() {
  const { google } = require('googleapis');
  const sheets = google.sheets({ version: 'v4', auth: getGoogleAuth() });
  const r = await sheets.spreadsheets.values.get({ spreadsheetId: PO_CREATION_SHEET_ID, range: `'Vendor Details'!A2:E`, valueRenderOption: 'FORMATTED_VALUE' });
  return { sheets, rows: (r.data.values || []).map((v, i) => ({ row: i + 2, name: v[0] || '', email: v[1] || '', address: v[2] || '', contact: v[3] || '', person: v[4] || '' })) };
}
function _findVendorRow(rows, name) {
  const c = _cleanPartyName(name).toLowerCase(), k = _partyKey(name);
  if (!c) return null;
  return rows.find(r => _cleanPartyName(r.name).toLowerCase() === c) || (k && rows.find(r => _partyKey(r.name) === k)) || null;
}

// GET /api/vendor-details?name=… — that vendor's row, or { found:false }.
app.get('/api/vendor-details', requireAuth, async (req, res) => {
  try {
    if (!getGoogleAuth()) return res.status(500).json({ error: 'Google Sheets is not configured on this server' });
    const { rows } = await _readVendorDetailsRows();
    const hit = _findVendorRow(rows, req.query.name);
    if (!hit) return res.json({ found: false });
    return res.json({ found: true, ...hit, name: _cleanPartyName(hit.name) });
  } catch (e) { return res.status(500).json({ error: e.message }); }
});

// POST /api/vendor-details — add a vendor, or update the details of the one
// already listed under that name. The name itself is never renamed: PO
// templates VLOOKUP it, so a rename would orphan the spelling older PRs carry.
// Serialised so two adds at once can't both take the same free row.
app.post('/api/vendor-details', requireAuth, sheetSerialised('vendor-details', async (req, res) => {
  try {
    if (!getGoogleAuth()) return res.status(500).json({ error: 'Google Sheets is not configured on this server' });
    const b = req.body || {};
    const v = {};
    for (const f of VENDOR_DETAILS_FIELDS) v[f] = String(b[f] ?? '').replace(/\r\n?/g, '\n').trim().slice(0, f === 'address' ? 1000 : 255);
    v.name = _cleanPartyName(v.name);
    if (!v.name) return res.status(400).json({ error: 'Vendor name is required' });
    if (!v.address) return res.status(400).json({ error: 'Address is required — the PO prints it' });
    if (v.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.email) && v.email !== '--') return res.status(400).json({ error: 'Email looks wrong' });
    const { sheets, rows } = await _readVendorDetailsRows();
    const hit = _findVendorRow(rows, v.name);
    // Last filled row in A (values come back trimmed of trailing blanks).
    const lastUsed = rows.reduce((m, r) => (r.name || r.email || r.address || r.contact || r.person) ? r.row : m, 1);
    const row = hit ? hit.row : lastUsed + 1;
    const name = hit ? hit.name : v.name; // keep the sheet's own spelling
    await sheets.spreadsheets.values.update({
      spreadsheetId: PO_CREATION_SHEET_ID,
      range: `'Vendor Details'!A${row}:E${row}`,
      valueInputOption: 'RAW',
      requestBody: { values: [[name, v.email, v.address, v.contact, v.person]] },
    });
    _mastersCache.delete('po'); _mastersCache.delete('pr'); _mastersCache.delete('grn');
    console.log('[vendor-details]', hit ? 'updated' : 'added', JSON.stringify(name), 'row', row, 'by', req.session.user?.email || req.session.user?.name || '?');
    return res.json({ success: true, added: !hit, row, name: _cleanPartyName(name) });
  } catch (e) { console.error('[vendor-details] save failed:', e.message); return res.status(500).json({ error: e.message }); }
}));

// GET /api/po-creation/masters — vendor list, ship-to locations (PurchaseOrder
// only) and the next PO number, all read live off the sheet (no local mirror),
// plus departments — which no longer come from the sheet's own Vendor Details!
// N3:N31 dropdown list but from the app's departments master, so PO Creation
// offers exactly the same departments as every other form. Department is
// written into the PO as a plain cell value, so a name outside that sheet-side
// data-validation list is stored and printed normally.
app.get('/api/po-creation/masters', requireAuth, async (req, res) => {
  try {
    const payload = await withMastersCache('po', 45000, async () => {
      const auth = getGoogleAuth();
      if (!auth) throw new Error('Google Sheets is not configured on this server');
      const { google } = require('googleapis');
      const sheets = google.sheets({ version: 'v4', auth });
      const [vendorsRes, shipToRes, departments, meta] = await Promise.all([
        sheets.spreadsheets.values.get({ spreadsheetId: PO_CREATION_SHEET_ID, range: `'Vendor Details'!A2:E`, valueRenderOption: 'FORMATTED_VALUE' }),
        sheets.spreadsheets.values.get({ spreadsheetId: PO_CREATION_SHEET_ID, range: `'Vendor Details'!I3:I45`, valueRenderOption: 'FORMATTED_VALUE' }),
        listDepartments(),
        _poSheetMeta(),
      ]);
      const vendors = [...new Set((vendorsRes.data.values || []).map(r => _cleanPartyName(r[0])).filter(Boolean))];
      const shipToLocations = (shipToRes.data.values || []).filter(r => r[0]).map(r => r[0]);
      return { vendors, shipToLocations, departments, nextPoNumber: _padSeqNo('PO', meta.nextPoNo) };
    });
    return res.json(payload);
  } catch (e) { return res.status(500).json({ error: e.message }); }
});

// GET /api/po-creation/items?format=...&q=... — item-code typeahead, sourced
// from ITEM_CODES for PurchaseOrder/ENR PO and ITEM_CODE(PACKING_BOX) for
// Diamond PO (see PO_ITEM_CATALOG_RANGE above), cached in memory a few
// minutes at a time.
app.get('/api/po-creation/items', requireAuth, async (req, res) => {
  try {
    const format = req.query.format;
    if (!PO_ITEM_CATALOG_RANGE[format]) return res.status(400).json({ error: 'Unknown format' });
    const q = String(req.query.q || '').trim().toLowerCase();
    const rows = await _loadPoItemCatalog(format);
    // No cap — used to silently slice(0, 50)/slice(0, 500), which hid real
    // catalog rows from a blank/focus search (see po-creation.js's runSearch,
    // fired on focus too) once a format held more items than that. The whole
    // point of this endpoint is "everything in the sheet", so return it all.
    const matches = q ? rows.filter(r => r.code.toLowerCase().includes(q) || r.description.toLowerCase().includes(q)) : rows;
    return res.json(matches);
  } catch (e) { return res.status(500).json({ error: e.message }); }
});

// The docs.google.com PDF-export pipeline (below) is a separate subsystem
// from the Sheets values API — a write is fully recalculated and readable
// via the API almost instantly, but the export/print renderer can lag a
// moment behind, so exporting immediately after a write can render item
// rows and totals as blank/0 even though the formulas themselves are intact
// and the very next API read already shows the correct numbers. This short
// pause before every export gives that renderer time to catch up.
function _sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

// Renders one template tab to PDF via the same authenticated export endpoint
// Sheets' own UI uses for File > Download > PDF (scoped to a single gid) —
// there's no per-tab PDF export in the documented Sheets/Drive API, so this
// borrows the docs.google.com export URL with an OAuth bearer token instead
// of a browser session cookie. Shared by PO Creation and GRN Creation (any
// spreadsheet the same service account can read).
// colRange (optional): { c1, c2 } 0-indexed, c2 exclusive — restricts which
// columns the export treats as printable. Without it, Sheets exports the
// tab's FULL grid width (gridProperties.columnCount), and fitw=true then
// scales the whole thing to fit an A4 page — if the tab's grid is far wider
// than its visible template (GRN's is 34 cols wide, template only uses
// A:N/14), the real content gets shrunk to a fraction of its size to make
// room for columns of empty space nobody can see. Pass colRange to pin the
// export to just the template's actual columns instead.
// ── Template item rows that grow to fit ──────────────────────────────────────
// Every PR / PO / GRN template has a fixed block of item rows, and a document
// with more lines than that used to be refused ("PR, PO, GRN format mai
// column fix hai usko automatic add hona chahiye"). Instead, for the length of
// one fill, extra rows are inserted INSIDE the block (just below its first
// row — the one place every range over the block contains, even one that
// stops short of the block's last row), so the sheet's own SUM/ARRAYFORMULA
// ranges over the block stretch to cover them, and every cell below the block (totals, GST, comments,
// signature) moves down with them. The new rows take the first item row's
// format/merges and its per-row formulas (e.g. the PR's =iferror(E*I,"")
// column). After the PDF is exported the rows are deleted again, so the
// template is back to its own shape for the next document.
//
// The inserted rows carry a developer-metadata tag. A fill that dies halfway
// (process restart, Sheets error) can leave them behind; the next fill of the
// same tab finds the tag and deletes them first, so a stretched template can
// never shift a later document's cells.
const TEMP_ITEM_ROWS_KEY = 'erp-temp-item-rows';
const TEMPLATE_MAX_ITEM_LINES = 150; // a log row's Form JSON cell holds 50,000 characters

async function _removeTempItemRows(sheets, spreadsheetId, sheetId) {
  let found = [];
  try {
    const r = await sheets.spreadsheets.developerMetadata.search({
      spreadsheetId,
      requestBody: { dataFilters: [{ developerMetadataLookup: { metadataKey: TEMP_ITEM_ROWS_KEY } }] },
    });
    // The tag sits on the first inserted row (Sheets only lets row metadata
    // cover a single row); its value is how many rows were inserted.
    found = (r.data.matchedDeveloperMetadata || [])
      .map(m => {
        const d = m.developerMetadata?.location?.dimensionRange;
        const count = parseInt(m.developerMetadata?.metadataValue, 10) || 1;
        return d ? { sheetId: d.sheetId, dimension: d.dimension, startIndex: d.startIndex, endIndex: d.startIndex + count } : null;
      })
      .filter(d => d && d.sheetId === sheetId && d.dimension === 'ROWS');
  } catch (e) {
    console.error('[template-rows] leftover search failed:', e.message);
    return;
  }
  if (!found.length) return;
  // Bottom-up, so deleting one range never moves the next one.
  found.sort((a, b) => b.startIndex - a.startIndex);
  await sheets.spreadsheets.batchUpdate({
    spreadsheetId,
    requestBody: { requests: found.map(d => ({ deleteDimension: { range: { sheetId, dimension: 'ROWS', startIndex: d.startIndex, endIndex: d.endIndex } } })) },
  });
  console.log('[template-rows] removed leftover rows on sheet', sheetId, found.map(d => `${d.startIndex + 1}-${d.endIndex}`).join(', '));
}

// Runs fn(shift, extra) with the item block [firstRow..lastRow] (1-based)
// stretched to hold `count` lines. shift('I64') gives where a cell below the
// first item row has moved to; cells above it are unchanged. Item line i is
// still simply row firstRow + i.
async function _withItemRows(sheets, spreadsheetId, sheetId, { firstRow, lastRow }, count, fn) {
  await _removeTempItemRows(sheets, spreadsheetId, sheetId);
  const extra = Math.max(0, count - (lastRow - firstRow + 1));
  const shift = (a1) => {
    if (!extra || !a1) return a1;
    const m = /^([A-Z]+)(\d+)$/.exec(String(a1));
    if (!m) return a1;
    const row = parseInt(m[2], 10);
    return row > firstRow ? m[1] + (row + extra) : a1;
  };
  if (!extra) return fn(shift, 0);

  const start = firstRow;              // 0-based: insert just below the block's first row
  const end = start + extra;
  // Which cells of the first item row hold a formula of their own (as opposed
  // to a value spilled into them by a header ARRAYFORMULA — copying one of
  // those would freeze the value and break the spill).
  const grid = await sheets.spreadsheets.get({
    spreadsheetId, includeGridData: true,
    ranges: [`'${await _sheetTitleById(sheets, spreadsheetId, sheetId)}'!${firstRow}:${firstRow}`],
    fields: 'sheets(data(rowData(values(userEnteredValue))))',
  });
  const cells = grid.data.sheets?.[0]?.data?.[0]?.rowData?.[0]?.values || [];
  const formulaCols = cells.map((c, i) => (c?.userEnteredValue?.formulaValue ? i : -1)).filter(i => i >= 0);

  const src = { sheetId, startRowIndex: firstRow - 1, endRowIndex: firstRow };
  const dst = { sheetId, startRowIndex: start, endRowIndex: end };
  await sheets.spreadsheets.batchUpdate({
    spreadsheetId,
    requestBody: { requests: [
      { insertDimension: { range: { sheetId, dimension: 'ROWS', startIndex: start, endIndex: end }, inheritFromBefore: true } },
      { copyPaste: { source: src, destination: dst, pasteType: 'PASTE_FORMAT' } },
      ...formulaCols.map(c => ({ copyPaste: {
        source: { ...src, startColumnIndex: c, endColumnIndex: c + 1 },
        destination: { ...dst, startColumnIndex: c, endColumnIndex: c + 1 },
        pasteType: 'PASTE_FORMULA',
      } })),
      { createDeveloperMetadata: { developerMetadata: {
        metadataKey: TEMP_ITEM_ROWS_KEY, metadataValue: String(extra), visibility: 'DOCUMENT',
        location: { dimensionRange: { sheetId, dimension: 'ROWS', startIndex: start, endIndex: start + 1 } },
      } } },
    ] },
  });
  try {
    return await fn(shift, extra);
  } finally {
    try {
      await sheets.spreadsheets.batchUpdate({
        spreadsheetId,
        requestBody: { requests: [{ deleteDimension: { range: { sheetId, dimension: 'ROWS', startIndex: start, endIndex: end } } }] },
      });
    } catch (e) {
      // Left for _removeTempItemRows to clear on the next fill of this tab.
      console.error('[template-rows] could not remove the extra rows now:', e.message);
    }
  }
}

const _sheetTitleCache = new Map();
async function _sheetTitleById(sheets, spreadsheetId, sheetId) {
  const k = spreadsheetId + ':' + sheetId;
  if (_sheetTitleCache.has(k)) return _sheetTitleCache.get(k);
  const meta = await sheets.spreadsheets.get({ spreadsheetId, fields: 'sheets(properties(sheetId,title))' });
  for (const s of meta.data.sheets) _sheetTitleCache.set(spreadsheetId + ':' + s.properties.sheetId, s.properties.title);
  return _sheetTitleCache.get(k);
}

async function _exportSheetTabPdf(spreadsheetId, sourceSheetId, colRange) {
  const auth = getGoogleAuth();
  const client = await auth.getClient();
  const { token } = await client.getAccessToken();
  const rangeParams = colRange ? `&c1=${colRange.c1}&c2=${colRange.c2}` : '';
  // Row window. The PI template tab is 80 rows tall but only ~69 of them are
  // the invoice, and the trailing blanks otherwise spill a second, empty page
  // into the PDF. It is also NOT optional once columns are pinned: the export
  // silently ignores c1/c2 unless r1/r2 come with them, and falls back to the
  // whole grid — which is how the GRN (14 used columns on a 34-column grid)
  // came out at half the page width and a seventh of its height ("page setup
  // sahi nahi hua"). A caller that pins columns without rows gets the tab's
  // full row count looked up here.
  let r2 = colRange && colRange.r2 != null ? colRange.r2 : null;
  if (colRange && r2 == null) {
    try {
      const { google } = require('googleapis');
      const meta = await google.sheets({ version: 'v4', auth }).spreadsheets.get({ spreadsheetId, fields: 'sheets(properties(sheetId,gridProperties(rowCount)))' });
      r2 = meta.data.sheets.find(s => String(s.properties.sheetId) === String(sourceSheetId))?.properties.gridProperties.rowCount ?? 200;
    } catch { r2 = 200; }
  }
  const rowParams = colRange ? `&r1=${colRange.r1 || 0}&r2=${r2}` : '';
  // Portrait unless the caller opts out. Nothing opts out today; the Proforma
  // Invoice used to, on the assumption its 14-column table could not fit an A4
  // portrait page. With scale=4 it does — see the note on its own export call.
  const portrait = !colRange || colRange.portrait !== false;
  // fitw=true fits to WIDTH — which scales a narrow sheet UP, making a page
  // that was 6px too tall overflow onto a second sheet. scale=4 is Sheets'
  // "fit to page": it only ever scales down, and only as far as it must, so
  // the document always lands on one page. The PI asks for it; PO/PR/GRN keep
  // the fit-to-width behaviour their layouts were tuned against.
  const fitMode = colRange && colRange.scale ? `&scale=${colRange.scale}` : '&fitw=true';
  const url = `https://docs.google.com/spreadsheets/d/${spreadsheetId}/export`
    + `?format=pdf&gid=${sourceSheetId}&size=A4&portrait=${portrait}${fitMode}`
    + `&gridlines=false&printtitle=false&sheetnames=false`
    + `&top_margin=0.3&bottom_margin=0.3&left_margin=0.3&right_margin=0.3`
    + rangeParams + rowParams;
  const resp = await fetch(url, { headers: { Authorization: 'Bearer ' + token } });
  if (!resp.ok) throw new Error('PDF export failed: HTTP ' + resp.status);
  const buf = Buffer.from(await resp.arrayBuffer());
  if (buf.slice(0, 4).toString() !== '%PDF') throw new Error('PDF export returned non-PDF content');
  return buf;
}

// Fills a PO template tab from one PO's fields, reads back the sheet's own
// Total and exports the tab as a PDF into Drive. Shared by the create route
// and by the approval re-stamp (an approved PO is re-filled from its logged
// Form JSON with the approver's stamp and exported again). Caller holds the
// 'po' sheet lock. `form` carries exactly what Form JSON stores.
// Every item field that ISN'T one of these feeds an arithmetic formula on
// its row (e.g. Diamond PO's per-row Total, "=...H27*I27+J27*K27") — a
// stray non-numeric value there (someone typing "-" for "not applicable"
// instead of leaving Plate Qty/Rate blank) gets written as literal text and
// breaks that formula with #VALUE!, since Sheets can't multiply text, even
// "-" (confirmed live on PO359 — Diamond box-only line, plate cells held
// text "-", Total showed #VALUE!). A genuinely blank cell is fine: Sheets
// treats it as 0 in arithmetic, which is what blank was already achieving
// for every OTHER blank cell on that same row.
const PO_TEXT_ITEM_FIELDS = new Set(['itemCode', 'description', 'hsnCode', 'uom', 'customerCodeRef', 'barcode', 'sacCode', 'size']);
const _cleanPoItemNum = (v) => {
  if (v === undefined || v === null || v === '') return '';
  const n = parseFloat(String(v).replace(/,/g, ''));
  return Number.isFinite(n) ? n : '';
};

// The template's description/size columns are VLOOKUPs into ITEM_CODES, so a
// code missing from that catalog prints blank, while the PO itself looks
// fine (PO404: PAC-B-542/543 were on the PR sheet's box catalog, which feeds
// the Diamond PO picker, but not yet in ITEM_CODES!Q:Z, which feeds its
// PDF). Read the filled rows back and refuse to make the PDF instead
// ("bina Description or Size ke PDF nahi banna chahiye").
async function _assertPoLookupsFilled(sheets, cfg, items) {
  const cols = cfg.items.lookupCols;
  if (!cols || !items.length) return;
  const { firstRow } = cfg.items;
  const lastRow = firstRow + items.length - 1;
  const res = await sheets.spreadsheets.values.batchGet({
    spreadsheetId: PO_CREATION_SHEET_ID,
    ranges: Object.values(cols).map(c => `'${cfg.tabName}'!${c}${firstRow}:${c}${lastRow}`),
    valueRenderOption: 'FORMATTED_VALUE',
  });
  const fields = Object.keys(cols);
  const missing = [];
  items.forEach((it, i) => {
    const blank = fields.filter((f, k) => !String(res.data.valueRanges?.[k]?.values?.[i]?.[0] ?? '').trim());
    if (blank.length) missing.push(`${it.itemCode} (${blank.join(' & ')})`);
  });
  if (missing.length) {
    throw new Error(`PO not created: no ${fields.join('/')} found on the PO sheet's ITEM_CODES catalog for ${missing.join(', ')}. Add it to ITEM_CODES in the PO sheet, then create the PO again.`);
  }
}

// ITEM_CODES!Q:Z (what the Diamond PO template's VLOOKUPs read) is a copy of
// the PR sheet's ITEM_CODE(PACKING_BOX) A:J — a sheet formula can't reach
// another spreadsheet. It is kept an exact mirror: whenever the two differ,
// the whole block is rewritten from the PR side. Appending only new codes
// was not enough — on 8 Dec 2026 the PR catalog's duplicate rows were
// deleted and every PAC-B code renumbered, so the old copy still held the
// old item under a reused code and the PO printed the wrong box (PR right,
// PO wrong: product code 021-227 instead of 021-218).
const DIAMOND_CODES_LAST_ROW = 6000;
async function _syncDiamondPoItemCodes(sheets) {
  const [poRes, prRes] = await Promise.all([
    sheets.spreadsheets.values.get({ spreadsheetId: PO_CREATION_SHEET_ID, range: `'ITEM_CODES'!Q1:Z${DIAMOND_CODES_LAST_ROW}`, valueRenderOption: 'UNFORMATTED_VALUE' }),
    sheets.spreadsheets.values.get({ spreadsheetId: PR_SHEET_ID, range: `'ITEM_CODE(PACKING_BOX)'!A1:J${DIAMOND_CODES_LAST_ROW}`, valueRenderOption: 'UNFORMATTED_VALUE' }),
  ]);
  const pad = (r) => Array.from({ length: 10 }, (_, k) => (r?.[k] ?? ''));
  const trimEnd = (rows) => { let n = rows.length; while (n > 0 && pad(rows[n - 1]).every(v => v === '')) n--; return rows.slice(0, n).map(pad); };
  const pr = trimEnd(prRes.data.values || []);
  const po = trimEnd(poRes.data.values || []);
  // A failed or empty read of the PR tab must never wipe the copy.
  if (pr.length < 2 || !String(pr[1][0] || '').trim()) throw new Error("PR sheet's ITEM_CODE(PACKING_BOX) read back empty — Diamond PO item codes left as they were");
  if (pr.length === po.length && pr.every((r, i) => r.every((v, k) => String(v) === String(po[i][k])))) return;
  await sheets.spreadsheets.values.update({
    spreadsheetId: PO_CREATION_SHEET_ID,
    range: `'ITEM_CODES'!Q1:Z${pr.length}`,
    valueInputOption: 'RAW',
    requestBody: { values: pr },
  });
  if (po.length > pr.length) {
    await sheets.spreadsheets.values.clear({ spreadsheetId: PO_CREATION_SHEET_ID, range: `'ITEM_CODES'!Q${pr.length + 1}:Z${po.length}` });
  }
  const changed = pr.reduce((n, r, i) => n + (po[i] && r.every((v, k) => String(v) === String(po[i][k])) ? 0 : 1), 0);
  console.log(`[po-creation] ITEM_CODES!Q:Z re-mirrored from the PR box catalog: ${pr.length - 1} codes, ${changed} rows changed, ${Math.max(0, po.length - pr.length)} cleared`);
}

async function _fillPoTemplateAndExport(sheets, cfg, form, poNoFormatted, sheetIdByTitle, approvalStamp, { checkLookups = false } = {}) {
  const { date, prNo, department, party, shipTo, deliverySchedule, poValidity, paymentTerms, poMadeBy, summary, termsAndConditions, comments, testCertificateRequired } = form;
  const cleanItems = Array.isArray(form.items) ? form.items : [];
  const tab = cfg.tabName;
  const sourceSheetId = sheetIdByTitle[tab];
  if (sourceSheetId === undefined) throw new Error(`Template tab "${tab}" not found in the PO sheet`);
  // Here rather than in the create route: the approval re-stamp re-fills the
  // same template, and PO415 was approved (re-exported) with PAC-B-542/543
  // still missing from ITEM_CODES — blank description/size on the PDF.
  if (tab === 'Diamond PO') await _syncDiamondPoItemCodes(sheets);
  // Manual box spec on any line: labels in the header, every line's spec as
  // values; otherwise the lookups are (re)written. See BOX_SPEC_LAYOUT.
  let boxSpecs = null;
  if (tab === 'Diamond PO') {
    const manual = cleanItems.some(it => it.manual);
    await _setBoxSpecHeaders(sheets, PO_CREATION_SHEET_ID, tab, BOX_SPEC_LAYOUT.po, manual);
    if (manual) boxSpecs = await _boxSpecsFor(cleanItems);
  }
  // The item block grows to fit (see _withItemRows); every cell below it is
  // addressed through `at` for the length of this fill.
  return _withItemRows(sheets, PO_CREATION_SHEET_ID, sourceSheetId, cfg.items, cleanItems.length, async (at, extra) => {
  const lastItemRow = cfg.items.lastRow + extra;

    // 1) Clear the previous PO's item rows so nothing from it bleeds into this one.
    await sheets.spreadsheets.values.clear({
      spreadsheetId: PO_CREATION_SHEET_ID,
      range: `'${tab}'!${cfg.items.clearCols[0]}${cfg.items.firstRow}:${cfg.items.clearCols[1]}${lastItemRow}`,
    });

    // 2) Write header fields, item rows, and summary fields (freight/shipping/
    // discount/GST%) in one batch. Summary fields are always written — even
    // when 0 — since they feed the sheet's own Total formula and must never
    // carry over a previous PO's numbers.
    const data = [];
    // Written even when blank: a skipped cell keeps whatever the PREVIOUS
    // document left in it, which is how one PO's payment terms ended up printed
    // on the next one. Item rows and summary cells are cleared before the write;
    // header cells are not, so they have to be overwritten explicitly.
    const put = (a1, value) => { if (a1) data.push({ range: `'${tab}'!${a1}`, values: [[value === undefined || value === null ? '' : value]] }); };
    put(cfg.header.poNo, poNoFormatted);
    put(cfg.header.date, date);
    // Service PO has no P.R. NO cell at all (services are raised as a PO
    // directly, never off a PR) — guard rather than building an "!undefined" range.
    if (cfg.header.prNo) put(cfg.header.prNo, prNo);
    put(cfg.header.department, department);
    put(cfg.header.party, party);
    if (cfg.hasShipTo) put(cfg.header.shipTo, shipTo);
    put(cfg.header.deliverySchedule, deliverySchedule);
    put(cfg.header.poValidity, poValidity);
    put(cfg.header.paymentTerms, paymentTerms);
    put(cfg.header.poMadeBy, poMadeBy);
    if (cfg.orderNo) {
      const txt = String(form.orderNo || '').replace(/\s+/g, ' ').trim();
      if (cfg.orderNo.label) put(cfg.orderNo.label, txt ? 'ORDER NO:' : '');
      // Leading "'" keeps an order no. like "2049" or "1/26" literal text.
      put(cfg.orderNo.value, txt ? "'" + (cfg.orderNo.prefix || '') + txt : '');
    }
    // Always written, blank or stamped — see approvalCell in PO_FORMAT_CONFIG.
    if (cfg.approvalCell) put(at(cfg.approvalCell), approvalStamp || '');

    // A "...Percent" summary field (Diamond PO's gstPercent, Diamond
    // PO/ENR PO's discountPercent) lands on a percent-formatted cell whose
    // own formula multiplies it straight into the total — exactly what
    // typing a bare "5" into a percent cell in the Sheets UI itself would
    // do, which Sheets reads as 500%, not 5%. Confirmed live on PO366:
    // gstPercent 5 got written as raw 5, displayed "500%", and inflated
    // GST from the correct ₹1,634 to ₹163,400 (32,680 × 5 instead of ×
    // 0.05), taking the PO's Total from ~₹34,314 to ₹196,080. USER_ENTERED
    // parses a written fraction (0.05) the same way typing "0.05" into that
    // cell would — correctly, as 5% — so divide by 100 before writing.
    Object.entries(cfg.summary.fields).forEach(([field, a1]) => {
      const raw = parseFloat(summary?.[field]) || 0;
      data.push({ range: `'${tab}'!${at(a1)}`, values: [[field.endsWith('Percent') ? raw / 100 : raw]] });
    });

    // Terms & Conditions / Comments / Test Certificate Required (Purchase-
    // Order format only, see PO_FORMAT_CONFIG.extra above) — always written,
    // blank or not, same discipline as the summary fields above: these cells
    // must never keep showing a previous PO's leftover text.
    if (cfg.extra?.termsAndConditionsRows) {
      const lines = String(termsAndConditions || '').split('\n').map(s => s.trim());
      cfg.extra.termsAndConditionsRows.forEach((a1, i) => data.push({ range: `'${tab}'!${at(a1)}`, values: [[lines[i] || '']] }));
    }
    if (cfg.extra?.comments) data.push({ range: `'${tab}'!${at(cfg.extra.comments)}`, values: [[comments || '']] });
    if (cfg.extra?.testCertificateRequired) data.push({ range: `'${tab}'!${at(cfg.extra.testCertificateRequired)}`, values: [[testCertificateRequired || '']] });

    cleanItems.forEach((it, i) => {
      const row = cfg.items.firstRow + i;
      if (row > lastItemRow) return; // cannot happen: the block was grown to fit
      Object.entries(cfg.items.fields).forEach(([field, col]) => {
        let raw = it[field];
        // PurchaseOrder's AMOUNT WITH TAX column (J) only computes when GST
        // (H) is filled, and its Total adds GST as SUM(J) - SUM(I) — so a
        // line with no GST came out as -amount and the PO total as ₹0
        // (PO465, 5 Nov: one line, GST left blank, approved at ₹0). A blank
        // GST is 0%.
        if (field === 'gst' && String(raw ?? '').trim() === '') raw = 0;
        put(`${col}${row}`, PO_TEXT_ITEM_FIELDS.has(field) ? raw : _cleanPoItemNum(raw));
      });
    });
    if (boxSpecs) _boxSpecPuts(put, BOX_SPEC_LAYOUT.po, boxSpecs, cfg.items.firstRow);

    if (data.length) {
      await sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: PO_CREATION_SHEET_ID,
        requestBody: { valueInputOption: 'USER_ENTERED', data },
      });
    }
    // The order-no cells were never used by the templates: Diamond/ENR's
    // A19 is styled 17pt in a 20px row (clipped). Set a size that fits;
    // cosmetic, so a failure here never stops the PO.
    if (cfg.orderNo) {
      const cells = [cfg.orderNo.label, cfg.orderNo.value].filter(Boolean);
      await sheets.spreadsheets.batchUpdate({
        spreadsheetId: PO_CREATION_SHEET_ID,
        requestBody: { requests: cells.map((a1) => {
          const m = /^([A-Z]+)(\d+)$/.exec(a1);
          const col = _piColIndex(m[1]), row = Number(m[2]) - 1;
          return { repeatCell: {
            range: { sheetId: sourceSheetId, startRowIndex: row, endRowIndex: row + 1, startColumnIndex: col, endColumnIndex: col + 1 },
            cell: { userEnteredFormat: { textFormat: { fontSize: 12, bold: true }, wrapStrategy: 'OVERFLOW_CELL', horizontalAlignment: 'LEFT' } },
            fields: 'userEnteredFormat.textFormat.fontSize,userEnteredFormat.textFormat.bold,userEnteredFormat.wrapStrategy,userEnteredFormat.horizontalAlignment',
          } };
        }) },
      }).catch((e) => console.error('[po-creation] order-no cell format failed:', e.message));
    }

    // A write is already fully recalculated internally, but both the very
    // next values.get (the Total read-back below) and the PDF export can
    // otherwise catch the sheet mid-recalculation and see stale/blank
    // formula results — this single pause covers both.
    await _sleep(2000);

    // 3) Read back the sheet's own computed Total (single source of truth —
    // never recompute the formula's math server-side).
    let totalAmount = null;
    try {
      const totalRes = await sheets.spreadsheets.values.get({ spreadsheetId: PO_CREATION_SHEET_ID, range: `'${tab}'!${at(cfg.summary.totalCell)}`, valueRenderOption: 'UNFORMATTED_VALUE' });
      totalAmount = totalRes.data.values?.[0]?.[0] ?? null;
    } catch (e) { console.error('[po-creation] total read-back failed:', e.message); }

    if (checkLookups) await _assertPoLookupsFilled(sheets, cfg, cleanItems);

    // 4) Export this fill as a PDF and save it to Drive — replaces the old
    // per-PO archive-tab approach. A PDF/Drive hiccup must never block the
    // PO itself from being created (same resilience as the PR/PO PDF sync).
    let pdfLink = null;
    try {
      const pdfBuffer = await _exportSheetTabPdf(PO_CREATION_SHEET_ID, sourceSheetId);
      pdfLink = await safeUploadPdfToDrive(pdfBuffer, `${poNoFormatted} - ${tab}.pdf`, PO_PDF_DRIVE_FOLDER_ID);
    } catch (e) { console.error('[po-creation] PDF export failed:', e.message); }
  return { totalAmount, pdfLink };
  });
}

// POST /api/po-creation — fills the live template tab for the chosen format,
// exports it as a PDF (saved to Drive), and logs the PO in "ERP PO Log". This
// IS the database write; nothing is stored locally.
// The ERP PR Log row for a PR number, in any spelling ("231", "PR231",
// "pr 231"), or null. Read fresh each time: a PR cancelled a minute ago must
// not still take a PO.
async function _erpPrLogRow(prNo) {
  const key = _normalizePrNo(prNo);
  if (!key) return null;
  const { google } = require('googleapis');
  const sheets = google.sheets({ version: 'v4', auth: getGoogleAuth() });
  let rows = [];
  try {
    const r = await sheets.spreadsheets.values.get({ spreadsheetId: PR_CREATION_SHEET_ID, range: `'${PR_CREATION_LOG_TAB}'!A2:L`, valueRenderOption: 'FORMATTED_VALUE' });
    rows = r.data.values || [];
  } catch (e) {
    if (/unable to parse range/i.test(e.message || '')) return null;
    throw e;
  }
  const row = rows.find(x => x[0] && _normalizePrNo(x[0]) === key);
  return row ? { prNo: String(row[0]).trim(), format: row[1] || '', party: row[3] || '', department: row[5] || '', createdBy: row[8] || '', status: row[11] || 'Active' } : null;
}

app.post('/api/po-creation', requireAuth, sheetSerialised('po', async (req, res) => {
  try {
    const cfg = PO_FORMAT_CONFIG[req.body?.format];
    if (!cfg) return res.status(400).json({ error: 'Unknown PO format' });
    const { date, prNo: prNoRaw, department: departmentRaw, party: partyRaw, shipTo, deliverySchedule, poValidity, paymentTerms, poMadeBy, items, summary, termsAndConditions, comments, testCertificateRequired } = req.body;
    // The order no. comes over from the PR(s) the PO is raised against.
    const orderNo = String(req.body.orderNo || '').replace(/\s+/g, ' ').trim().slice(0, 300);
    // One spelling on the sheet, the PO log and the app — see canonicalDept.
    const department = await canonicalDept(departmentRaw);
    // Vendor Details' own spelling, so the template's address VLOOKUP matches.
    const party = _cleanPartyName(partyRaw) ? await _resolvePoVendorName(partyRaw) : '';
    if (!date || !party || !poMadeBy) return res.status(400).json({ error: 'Date, ' + cfg.partyLabel + ' and PO Made By are required' });
    // Every goods PO is raised against a PR; only a Service PO stands on its
    // own ("PO without PR nahi banna chahiye, sirf Service wala PO bane"). The
    // PR has to be on the ERP PR Log and neither cancelled nor rejected — the
    // page's picker enforces the same, this is the check that cannot be typed
    // around. The log's own spelling of the number is what gets written.
    // More than one PR can now be raised onto the same PO ("PO mai multipal
    // PR select kr sake"), comma-separated — each one is checked the same
    // way, and since a PO still goes to exactly one vendor, every PR must
    // resolve to the same party the PO itself is being raised against.
    let prNo = String(prNoRaw || '').trim();
    if (!cfg.standalone) {
      if (!prNo) return res.status(400).json({ error: 'A PO cannot be raised without a PR — pick a pending PR in the P.R. NO field. Only a Service PO can be created without one.' });
      const parts = prNo.split(',').map(s => s.trim()).filter(Boolean);
      const canonical = [];
      for (const part of parts) {
        const pr = await _erpPrLogRow(part);
        if (!pr) return res.status(400).json({ error: `${part} is not on the ERP PR Log — create the PR first, then raise the PO against it.` });
        if (['Cancelled', 'Rejected'].includes(pr.status)) return res.status(400).json({ error: `${pr.prNo} is ${pr.status.toLowerCase()} — a PO cannot be raised against it.` });
        if (pr.party && party && !(await _prPartyMatchesPo(pr.party, party))) return res.status(400).json({ error: `${pr.prNo} was raised for ${pr.party}, not ${party} — a PO can only combine PRs for the same ${cfg.partyLabel.toLowerCase()}.` });
        canonical.push(pr.prNo);
      }
      prNo = canonical.join(', ');
    }
    // A line "exists" if its identity column is filled — Item Code on the three
    // goods formats, Description on Service PO (which has no item codes at all).
    const keyField = cfg.items.keyField || 'itemCode';
    let cleanItems = (Array.isArray(items) ? items : []).filter(it => it && String(it[keyField] || '').trim());
    if (!cleanItems.length) return res.status(400).json({ error: 'Add at least one item' });
    if (cfg.tabName === 'Diamond PO') {
      cleanItems = _normBoxItems(cleanItems);
      const missing = _boxSpecMissing(cleanItems);
      if (missing) return res.status(400).json({ error: missing });
    }
    // The template has a fixed number of item rows and anything past the last
    // one used to be dropped without a word — the user was told the PO had
    // been created while lines were missing from the PDF and from the log's own
    // Form JSON. Refusing is the only honest answer.
    // The template's item block grows to fit (see _withItemRows); the only
    // ceiling left is what one log row can store.
    if (cleanItems.length > TEMPLATE_MAX_ITEM_LINES) return res.status(400).json({ error: `A PO can hold up to ${TEMPLATE_MAX_ITEM_LINES} item lines and ${cleanItems.length} were sent. Split it across more than one PO.` });

    // Same user re-submitting the identical PO (a timed-out first attempt, a
    // double-fired submit) gets the first create's result back, not a second PO.
    const dupeKey = _createFingerprint('po', req, { format: req.body.format, party, items: cleanItems });
    const prevResult = _recentCreateResult(dupeKey);
    if (prevResult) {
      console.log('[po-creation] duplicate submit absorbed — returning', prevResult.poNumber);
      return res.json(prevResult);
    }

    const auth = getGoogleAuth();
    if (!auth) return res.status(500).json({ error: 'Google Sheets is not configured on this server' });
    const { google } = require('googleapis');
    const sheets = google.sheets({ version: 'v4', auth });

    const { nextPoNo, sheetIdByTitle } = await _poSheetMeta();
    const poNoFormatted = _padSeqNo('PO', nextPoNo);
    const tab = cfg.tabName;
    if (sheetIdByTitle[tab] === undefined) return res.status(500).json({ error: `Template tab "${tab}" not found in the PO sheet` });
    const { totalAmount, pdfLink } = await _fillPoTemplateAndExport(sheets, cfg,
      { date, prNo, orderNo, department, party, shipTo, deliverySchedule, poValidity, paymentTerms, poMadeBy, items: cleanItems, summary, termsAndConditions, comments, testCertificateRequired },
      poNoFormatted, sheetIdByTitle, '', { checkLookups: true });

    // 5) Log this PO so the ERP can list it (the sheet is still the database —
    // this is just another tab in it, same pattern as the existing Monitoring/
    // Web App Log tabs already used elsewhere in this app).
    const sessUser = req.session?.user;
    // The snapshot keeps each line's description / size as they were on the
    // day the PO was made. Item codes get renumbered in the ITEM_CODES tab
    // (PO468, 9 Dec 2026: SKU 901 was "ALUM ZARA PATTI" on the PO, now it is
    // a V belt), and GRN used to look the code up afresh and show the wrong
    // item. GRN prefers these stored values (see /api/grn-creation/po-list).
    try {
      const cat = new Map((await _loadPoItemCatalog(tab).catch(() => []))
        .map(c => [String(c.code || '').trim().toLowerCase(), c]));
      cleanItems = cleanItems.map(it => {
        const c = cat.get(String(it?.itemCode || '').trim().toLowerCase());
        return c ? { ...it, description: it.description || c.description || '', size: it.size || c.size || '' } : it;
      });
    } catch (e) { console.error('[po-creation] description snapshot skipped:', e.message); }
    // "PR No" is appended at the end (not inserted after "PO No") so the
    // column positions of every already-logged row stay valid — this column
    // was added later, on top of an already-populated log tab.
    // "Form JSON" is appended at the end so existing rows' column positions
    // stay valid — same discipline as "PR No" above. It's a full snapshot of
    // every field the create form needs (not just what has its own log
    // column) — the only other place a past PO's items are recoverable from,
    // since the live template tab only ever reflects the most recent
    // submission for that format.
    // "Status" is likewise appended at the end — defaults to "Active"; the PO
    // List "Cancel" action flips it to "Cancelled" in place, never deleting
    // the row (see PUT /api/po-creation/cancel below), and the approver's
    // emailed Approve/Reject buttons flip it to Approved/Rejected (see
    // /po-action), stamping "Decided By" / "Decided At" beside it.
    await ensureLogTab(PO_CREATION_SHEET_ID, PO_CREATION_LOG_TAB, ['PO No', 'Format', 'Date', 'Party', 'Department', 'Total Amount (INR)', 'PDF Link', 'Created By', 'Created At', 'PR No', 'Form JSON', 'Status', ...PO_LOG_DECISION_HEADERS]);
    await appendLogRow(PO_CREATION_SHEET_ID, PO_CREATION_LOG_TAB, [
      // Leading "'" forces the ISO date to stay literal text instead of being
      // reparsed into a locale-formatted date — the PO List page's date-range
      // filter compares these as plain "YYYY-MM-DD" strings.
      poNoFormatted, tab, "'" + date, party, department || '', totalAmount ?? '', pdfLink || '', sessUser?.name || '', _timestampForSheet(), prNo || '',
      JSON.stringify({ format: tab, date, prNo, orderNo, department, party, shipTo, deliverySchedule, poValidity, paymentTerms, poMadeBy, items: cleanItems, summary, termsAndConditions, comments, testCertificateRequired }),
      'Active',
    ]);

    // 6) Tell the PO approver — fire-and-forget: a slow/unreachable SMTP
    // server must never delay or fail the create itself.
    sendPoApprovalEmail({
      poNumber: poNoFormatted, format: tab, party, department, prNo,
      totalAmount, pdfLink, createdBy: sessUser?.name || poMadeBy || '',
    }).catch((e) => console.error('[po-creation] approval mail failed:', e.message));

    const resultPayload = { success: true, poNumber: poNoFormatted, totalAmount, pdfLink };
    _mastersCache.delete('po'); // so the next masters fetch shows the advanced next-number
    _rememberCreate(dupeKey, resultPayload);
    return res.json(resultPayload);
  } catch (e) { console.error('[po-creation] failed:', e.message); return res.status(500).json({ error: e.message }); }
}));

// GET /api/po-creation/list — recent POs created via the ERP, read straight
// from the "ERP PO Log" tab (most recent first).
app.get('/api/po-creation/list', requireAuth, async (req, res) => {
  try {
    const auth = getGoogleAuth();
    if (!auth) return res.status(500).json({ error: 'Google Sheets is not configured on this server' });
    const { google } = require('googleapis');
    const sheets = google.sheets({ version: 'v4', auth });
    const [result, fmsPending, poApprover, receipts] = await Promise.all([
      sheets.spreadsheets.values.get({ spreadsheetId: PO_CREATION_SHEET_ID, range: `'${PO_CREATION_LOG_TAB}'!A2:N`, valueRenderOption: 'FORMATTED_VALUE' }),
      _fmsPendingByPr(),
      _configuredApprover('po_approver'),
      // Open / part received / closed — a GRN read failure only loses the badge.
      _poReceipts(sheets).catch((e) => { console.error('[po-list] GRN read failed:', e.message); return null; }),
    ]);
    // A PO on this log has been created, whatever the FMS's "Create PO" Form
    // says (it is no longer filled) — the PO showed "Pending with Khurshid /
    // Ashish / Ashok · Create PO" right after Khurshid made it. Until the
    // approver decides, it is on the approver's desk; once approved, the
    // next step is issuing it to the vendor.
    const issueStep = FMS_PO_STEPS.find(s => s.key === 'S6');
    const rows = (result.data.values || []).filter(r => r[0]).map(r => {
      let form = null;
      try { form = JSON.parse(r[10] || 'null'); } catch { form = null; }
      const status = r[11] || 'Active';
      // Where the PO's PR now sits in the Stores FMS, and whose step it is.
      let pendingAt = ['Cancelled', 'Rejected'].includes(status) || !fmsPending ? null
        : _prNosFromCell(r[9]).map(k => fmsPending.get(k)).find(Boolean) || null;
      if (status === 'Active') pendingAt = { label: 'PO Approval', owner: poApprover };
      else if (pendingAt && pendingAt.key === 'S5') pendingAt = issueStep;
      const receipt = !receipts || ['Cancelled', 'Rejected'].includes(status) ? ''
        : receipts.isFullyReceived(r[0], r[1], form?.items || []) ? 'closed'
          : receipts.receivedByPo.has(_seqKey(r[0])) ? 'part' : 'open';
      return {
        poNo: r[0] || '', format: r[1] || '', date: _sheetDateToIso(r[2]), party: r[3] || '', department: r[4] || '',
        total: r[5] || '', pdfLink: r[6] || '', createdBy: r[7] || '', createdAt: r[8] || '', prNo: r[9] || '', form,
        status, decidedBy: r[12] || '', decidedAt: r[13] || '', receipt,
        fmsPending: pendingAt ? { label: pendingAt.label, owner: pendingAt.owner } : null,
      };
    }).reverse();
    return res.json(rows.slice(0, 200));
  } catch (e) {
    // No PO has been created via the ERP yet — the log tab doesn't exist.
    if (/unable to parse range/i.test(e.message || '')) return res.json([]);
    return res.status(500).json({ error: e.message });
  }
});

// Whether any non-cancelled GRN has already been raised against this PO —
// cancelling a PO that already has receiving activity used to be allowed
// unconditionally, which then hid that PO from /grn-creation/po-list (it
// filters out Cancelled) while its GRN(s) still pointed at a now-cancelled
// PO number: an orphaned, hard-to-audit state.
async function _grnExistsForPo(poNo) {
  const key = _seqKey(poNo);
  if (!key) return false;
  const { google } = require('googleapis');
  const sheets = google.sheets({ version: 'v4', auth: getGoogleAuth() });
  try {
    const r = await sheets.spreadsheets.values.get({ spreadsheetId: GRN_CREATION_SHEET_ID, range: `'${GRN_CREATION_LOG_TAB}'!A2:M`, valueRenderOption: 'FORMATTED_VALUE' });
    return (r.data.values || []).some(row => _poKeysFromCell(row[5]).includes(key) && (row[12] || '') !== 'Cancelled');
  } catch (e) {
    if (/unable to parse range/i.test(e.message || '')) return false;
    throw e;
  }
}

// Same idea one level up: whether any non-cancelled PO has already been
// raised against this PR.
async function _poExistsForPr(prNo) {
  const key = _normalizePrNo(prNo);
  if (!key) return false;
  const { google } = require('googleapis');
  const sheets = google.sheets({ version: 'v4', auth: getGoogleAuth() });
  try {
    const r = await sheets.spreadsheets.values.get({ spreadsheetId: PO_CREATION_SHEET_ID, range: `'${PO_CREATION_LOG_TAB}'!A2:L`, valueRenderOption: 'FORMATTED_VALUE' });
    return (r.data.values || []).some(row => _prNosFromCell(row[9]).includes(key) && (row[11] || '') !== 'Cancelled');
  } catch (e) {
    if (/unable to parse range/i.test(e.message || '')) return false;
    throw e;
  }
}

// PUT /api/po-creation/cancel?poNo=... — marks that PO's row Cancelled in
// "ERP PO Log" (column L) instead of deleting it: the row stays for history/
// audit, but drops out of GRN Creation's PO picker. The archived PDF in
// Drive and the PO's own number are both untouched/not freed for reuse.
app.put('/api/po-creation/cancel', requireAuth, async (req, res) => {
  try {
    const poNo = req.query.poNo;
    if (!poNo) return res.status(400).json({ error: 'poNo is required' });
    const { error, row } = await _poLogRow(poNo);
    if (error) return res.status(404).json({ error });
    if (!canManageDeptRow(req.session.user, row.department, row.createdBy)) {
      return res.status(403).json({ error: 'Only the department that raised this PO (or an Admin/HOD) can cancel it' });
    }
    if (await _grnExistsForPo(poNo)) {
      return res.status(409).json({ error: `${row.poNo} already has a GRN raised against it — cancel that GRN first` });
    }
    await _setLogRowStatus(PO_CREATION_SHEET_ID, PO_CREATION_LOG_TAB, poNo, 'L', 'Cancelled');
    return res.json({ success: true });
  } catch (e) { return res.status(e.notFound ? 404 : 500).json({ error: e.message }); }
});

// POST /api/po-creation/resend-approval?poNo=... — mails the approver again
// for a PO still awaiting a decision (the Approve/Reject links are minted
// fresh, so a PO mailed before those buttons existed gets a usable mail).
// Refused once the PO is decided or cancelled — nothing left to approve.
app.post('/api/po-creation/resend-approval', requireAuth, async (req, res) => {
  try {
    const poNo = String(req.query.poNo || '').trim();
    if (!poNo) return res.status(400).json({ error: 'poNo is required' });
    const { error, row } = await _poLogRow(poNo);
    if (error) return res.status(404).json({ error });
    if (!canManageDeptRow(req.session.user, row.department, row.createdBy)) {
      return res.status(403).json({ error: 'Only the department that raised this PO (or an Admin/HOD) can resend its approval mail' });
    }
    if (_poDecided(row)) return res.status(400).json({ error: `${row.poNo} is already ${row.status} — nothing to approve` });
    const sentTo = await sendPoApprovalEmail({
      poNumber: row.poNo, format: row.format, party: row.party, department: row.department, prNo: row.prNo,
      totalAmount: String(row.total).replace(/[^0-9.-]/g, ''), pdfLink: row.pdfLink, createdBy: row.createdBy,
    });
    if (!sentTo) return res.status(500).json({ error: 'Mail not sent — SMTP is not configured or the PO approver has no login email' });
    return res.json({ success: true, sentTo });
  } catch (e) { return res.status(500).json({ error: e.message }); }
});

// Mails an approved PO (PDF attached) to the store / factory / packing list
// again — for one that never arrived, or a vendor copy needed later.
app.post('/api/po-creation/resend-approved', requireAuth, async (req, res) => {
  try {
    const poNo = String(req.query.poNo || '').trim();
    if (!poNo) return res.status(400).json({ error: 'poNo is required' });
    const { error, row } = await _poLogRow(poNo);
    if (error) return res.status(404).json({ error });
    if (!canManageDeptRow(req.session.user, row.department, row.createdBy)) {
      return res.status(403).json({ error: 'Only the department that raised this PO (or an Admin/HOD) can send it' });
    }
    if (row.status !== 'Approved') return res.status(400).json({ error: `${row.poNo} is ${row.status || 'not approved yet'} — only an approved PO is mailed` });
    let orderNo = '';
    try { orderNo = JSON.parse(row.formJson || 'null')?.orderNo || ''; } catch { orderNo = ''; }
    const sentTo = await sendPoDecisionEmail({
      poNumber: row.poNo, format: row.format, party: row.party, department: row.department,
      totalAmount: String(row.total).replace(/[^0-9.-]/g, ''), pdfLink: row.pdfLink, createdBy: row.createdBy,
      status: 'Approved', decidedBy: row.decidedBy, orderNo,
    });
    if (!sentTo) return res.status(500).json({ error: 'Mail not sent — SMTP is not configured on the server' });
    return res.json({ success: true, sentTo });
  } catch (e) { return res.status(500).json({ error: e.message }); }
});

// Owner-only. Cancel above keeps the PO on the log; this takes the row out
// of the sheet altogether. See SUPER_ADMIN_EMAIL.
app.delete('/api/po-creation', requireAuth, requireSuperAdmin, async (req, res) => {
  try {
    const poNo = req.query.poNo;
    if (!poNo) return res.status(400).json({ error: 'poNo is required' });
    await _deleteLogRowByKey(PO_CREATION_SHEET_ID, PO_CREATION_LOG_TAB, poNo);
    return res.json({ success: true });
  } catch (e) { return res.status(e.notFound ? 404 : 500).json({ error: e.message }); }
});

// GET /api/po-creation/pending-prs — PRs (from the separate "PR July 2026"
// sheet's own ERP PR Log) that haven't been used on any PO yet, for the P.R.
// NO field's suggestion dropdown. "Pending" = its PR No doesn't appear in the
// PR No column POs have already logged against, and it isn't Cancelled.
// Which PR item field(s) hold the required quantity, and the name that same
// value takes once PR_ITEM_MAPPERS (po-creation.js) carries it onto a PO
// item — mirrored here so the required-vs-ordered comparison below reads
// the right field either side. PACKING_BOX items carry two independent
// quantities (box/plate) that each have to be satisfied on their own.
const PR_QTY_FIELDS_BY_TAB = {
  'Purchase Requisition': [['qtyRequired', 'qty']],
  'purchase_requisition(ALU)': [['qtyRequired', 'qty']],
  'PURCHASE REQUISITION(PACKING_STICKER)': [['stickerQty', 'stickerQty']],
  'PURCHASE REQUISITION(PACKING_BOX)': [['boxQty', 'boxQty'], ['plateQty', 'plateQty']],
};

app.get('/api/po-creation/pending-prs', requireAuth, async (req, res) => {
  try {
    const auth = getGoogleAuth();
    if (!auth) return res.status(500).json({ error: 'Google Sheets is not configured on this server' });
    const { google } = require('googleapis');
    const sheets = google.sheets({ version: 'v4', auth });

    let prRows = [];
    try {
      const prRes = await sheets.spreadsheets.values.get({ spreadsheetId: PR_CREATION_SHEET_ID, range: `'${PR_CREATION_LOG_TAB}'!A2:L`, valueRenderOption: 'FORMATTED_VALUE' });
      prRows = prRes.data.values || [];
    } catch (e) {
      if (!/unable to parse range/i.test(e.message || '')) throw e;
    }

    // A PR's items don't always become one PO — they can be split across
    // more than one vendor's PO, each covering only part of what was
    // requisitioned ("PO me PR no. dalte hi pure PR ke items aate hai...
    // ek hi sath koi b party ka maal nahi aata"). The old rule dropped a PR
    // off this picker the instant it had ANY PO against it at all, ordered
    // in full or not — and a CANCELLED PO still counted as "used", so a PR
    // whose only PO got cancelled could never be picked again (PR233's
    // PO342 was cancelled and the store team had to raise a whole new
    // PR236 with the same items just to get a working PO out of it).
    // Instead, sum ordered qty per item across every non-cancelled/rejected
    // PO raised against a PR, and only drop it once every item has met or
    // exceeded its own required quantity.
    let orderedByPr = new Map(); // normalized PR No -> Map(item code lower -> { qty, stickerQty, boxQty, plateQty })
    try {
      const poRes = await sheets.spreadsheets.values.get({ spreadsheetId: PO_CREATION_SHEET_ID, range: `'${PO_CREATION_LOG_TAB}'!A2:L`, valueRenderOption: 'FORMATTED_VALUE' });
      for (const r of (poRes.data.values || [])) {
        const prNos = _prNosFromCell(r[9]);
        if (!prNos.length || ['Cancelled', 'Rejected'].includes(r[11] || 'Active')) continue;
        let items = [];
        try { items = JSON.parse(r[10] || 'null')?.items || []; } catch { items = []; }
        // A multi-PR PO's full item list counts toward EVERY PR it was raised
        // against — isFullyOrdered below only ever checks a PR's own items,
        // so an item that belongs to a different contributing PR is just
        // extra/unused data in that PR's map entry, never a false match.
        for (const prNo of prNos) {
          const perItem = orderedByPr.get(prNo) || new Map();
          for (const it of items) {
            const code = String(it?.itemCode || '').trim().toLowerCase();
            if (!code) continue;
            const acc = perItem.get(code) || {};
            for (const field of ['qty', 'stickerQty', 'boxQty', 'plateQty']) {
              if (it[field] === undefined || it[field] === '') continue;
              const v = parseFloat(String(it[field]).replace(/,/g, '')) || 0;
              acc[field] = (acc[field] || 0) + v;
            }
            perItem.set(code, acc);
          }
          orderedByPr.set(prNo, perItem);
        }
      }
    } catch (e) {
      if (!/unable to parse range/i.test(e.message || '')) throw e;
    }
    // No qty-field mapping known for this PR's own format, or no item
    // snapshot to compare against — never hide a PR on a comparison that
    // can't actually be made; a fully-ordered PR lingering a little too
    // long is far better than one going quietly unreachable.
    const isFullyOrdered = (prNo, prTabName, items) => {
      const fields = PR_QTY_FIELDS_BY_TAB[prTabName];
      if (!fields || !items.length) return false;
      const ordered = orderedByPr.get(_normalizePrNo(prNo));
      if (!ordered) return false;
      return items.every((it) => {
        const code = String(it?.itemCode || '').trim().toLowerCase();
        if (!code) return true;
        const acc = ordered.get(code) || {};
        return fields.every(([prField, poField]) => {
          const required = parseFloat(String(it[prField] ?? '0').replace(/,/g, '')) || 0;
          if (!required) return true;
          return (acc[poField] || 0) >= required;
        });
      });
    };

    const pending = prRows
      .filter(r => r[0] && (r[11] || 'Active') !== 'Cancelled')
      .map(r => {
        let items = [], orderNo = '';
        try { const f = JSON.parse(r[10] || 'null') || {}; items = f.items || []; orderNo = String(f.orderNo || '').trim(); } catch { items = []; }
        const prNo = _normalizePrNo(r[0]);
        const prTabName = r[1] || '';
        // Surfaced so the picker can tell staff this PR already has an
        // earlier PO against it, rather than looking untouched.
        const partiallyOrdered = orderedByPr.has(prNo);
        return { prNo, prTabName, date: _sheetDateToIso(r[2]), party: r[3] || '', requestedBy: r[4] || '', department: r[5] || '', orderNo, items, partiallyOrdered, _fullyOrdered: isFullyOrdered(prNo, prTabName, items) };
      })
      .filter((pr) => !pr._fullyOrdered)
      .map(({ _fullyOrdered, ...pr }) => pr)
      .reverse();
    return res.json(pending.slice(0, 200));
  } catch (e) { return res.status(500).json({ error: e.message }); }
});

// ── PR Creation (fills the store team's live "PR July 2026" Google Sheet directly —
// that sheet IS the database here, nothing is mirrored locally). Mirrors PO Creation's
// approach exactly: each of the 4 tabs below is a reusable template; submitting a PR
// overwrites it, exports that tab as a PDF (Drive-hosted), and logs the PR in the
// "ERP PR Log" tab — the template itself stays put, ready for the next PR. Distinct
// from PR_SHEET_ID's other (unused) consumers above (syncPrToSheet / Web App Log),
// which do a one-way summary log of a DB-created PR — a different shape, left alone.
const PR_CREATION_SHEET_ID = PR_SHEET_ID;
const PR_CREATION_LOG_TAB = 'ERP PR Log';

// Cell refs reverse-engineered from the live template tabs (formula render + merge
// inspection), same discipline as PO_FORMAT_CONFIG above. Every column not listed
// here is a formula (VLOOKUP/ARRAYFORMULA spill against the matching ITEM_CODE*
// tab) and must never be written to directly. Department is a formula derived from
// the first item's own category on every format except ALU, where it's manual.
const PR_FORMAT_CONFIG = {
  ITEM_CODE: {
    tabName: 'Purchase Requisition',
    partyLabel: 'VENDOR NAME',
    header: { prNo: 'B4', requestedBy: 'C4', vendorName: 'E4', personWhoRaisedPr: 'F4', estimatedDelDate: 'I4', termsOfPayment: 'J4', dateRequested: 'L4' },
    departmentCell: 'D4',
    // clearCols stops at K, NOT L: column L holds a real per-row formula
    // (=iferror(E{row}*I{row},"")) typed into each row individually, not an
    // ARRAYFORMULA spill from the header — clearing over it deletes it for
    // good (confirmed: it happened after the first 2 live submissions and
    // had to be restored). Never widen this range to include L.
    items: { firstRow: 7, lastRow: 20, clearCols: ['B', 'K'], fields: { itemCode: 'B', monthlyConsumption: 'D', qtyRequired: 'E', uom: 'F', stock: 'G', lastOrderedDate: 'H', lastUnitPrice: 'I', tax: 'J' } },
    summary: { totalCell: 'L21' },
    // Landscape (per the store team's print feedback), pinned to A:L — the
    // tab's GRID is 32 columns wide while the template only uses 12, and
    // without c1/c2 fitw=true shrinks the print to a fraction of the page to
    // fit 20 columns of empty space (same class of bug PACKING_BOX had).
    pdf: { portrait: false, c1: 0, c2: 12 },
  },
  PACKING_STICKER: {
    tabName: 'PURCHASE REQUISITION(PACKING_STICKER)',
    partyLabel: 'PARTY NAME',
    header: { prNo: 'A3', requestedBy: 'B3', orderNo: 'C3', partyName: 'D3', dateRequested: 'K3' },
    items: { firstRow: 7, lastRow: 25, clearCols: ['A', 'K'], fields: { itemCode: 'A', stickerQty: 'I', rate: 'J' } },
    summary: { totalCell: 'K26' },
  },
  PACKING_BOX: {
    tabName: 'PURCHASE REQUISITION(PACKING_BOX)',
    partyLabel: 'PARTY NAME',
    header: { prNo: 'A4', requestedBy: 'B4', orderNo: 'C4', partyName: 'D4', termsOfPayment: 'L4', estimatedDelDate: 'M4', dateRequested: 'N4' },
    // clearCols stops at M, NOT N: column N holds a real per-row formula
    // (=iferror(SUMPRODUCT(J,K)+SUMPRODUCT(L,M),"")) per row, same class of
    // bug as ITEM_CODE's column L above — confirmed still intact (this
    // format hasn't been submitted live yet), but would be destroyed on
    // first use if N stayed in the clear range. Never widen this to include N.
    items: { firstRow: 8, lastRow: 22, clearCols: ['A', 'M'], fields: { itemCode: 'A', boxQty: 'J', boxRate: 'K', plateQty: 'L', plateRate: 'M' } },
    summary: { totalCell: 'N23' },
    // Page setup for the PDF export (see _exportPrTabPdf). This is the widest
    // PR template — 14 columns, several of them long text — so it prints
    // landscape. c1/c2 pin the export to A:N: the tab's GRID is 29 columns
    // wide, and without them fitw=true shrinks the template to ~half size to
    // make room for 15 columns of empty space nobody can see.
    pdf: { portrait: false, c1: 0, c2: 14 },
  },
  ALU: {
    tabName: 'purchase_requisition(ALU)',
    partyLabel: 'VENDOR NAME',
    header: { prNo: 'B4', requestedBy: 'C4', department: 'D4', vendorName: 'E4', termsOfPayment: 'G4', estimatedDeliveryDate: 'H4', dateRequested: 'I4' },
    items: { firstRow: 7, lastRow: 20, clearCols: ['B', 'I'], fields: { itemCode: 'B', qtyRequired: 'E', uom: 'F', tax: 'G', rate: 'H', stock: 'I' } },
    summary: { totalCell: 'H21' },
    // Pinned to A:I — the tab's grid is 29 columns wide, template uses 9.
    // Stays portrait (narrow enough); the pinning alone is what stops the
    // print coming out at a third of the page width.
    // Landscape since 14 Sep ("PR ki print landscape me set kar dijiye") —
    // the kgs table reads better across the wide side, like the other formats.
    pdf: { portrait: false, c1: 0, c2: 9 },
  },
};

const PR_ITEM_CATALOG_RANGE = {
  ITEM_CODE: { tab: 'ITEM_CODE', range: 'A2:C1003' },
  // A:I, not A:C — the sticker master also carries L (E) / W (F), which the
  // PR template's own STICKER SIZE columns VLOOKUP into the printed PDF; the
  // item picker shows the same so the size is visible before the PDF exists.
  PACKING_STICKER: { tab: 'ITEM_CODE(PACKING_STICKER)', range: 'A2:I1082' },
  // A:G, not A:C — the box master also carries L/W/H (E/F/G), which the PR
  // template's own BOX SIZE columns VLOOKUP into the printed PDF ("Packing
  // box mai Box size bhi aani chahiye"); the item picker shows the same so
  // it's visible before the PDF exists, same reasoning as PACKING_STICKER.
  // Through J: I/J are the customer code and barcode, D the packing per box —
  // the whole spec, so a line switched to "Manual spec" starts from it.
  PACKING_BOX: { tab: 'ITEM_CODE(PACKING_BOX)', range: 'A2:J6000' },
  ALU: { tab: 'ITEM_CODE(ALU)', range: 'A2:C2103' },
};

// ── Box specification typed by hand (Packing Box PR, Diamond PO) ────────────
// Both templates fill Description / Size / Customer code / Barcode / Packing
// per box / Box size with ARRAYFORMULA VLOOKUPs spilled from the header row,
// so a value typed into one item row would break the whole column (#REF!).
// When any line of a PR/PO carries a manual spec ("BOX KE PR AND PO ME BOX
// SPECIFICATION KA MANUAL ENTRY KE LIYE OPTION DIJIYE", Khurshid, 9 Dec
// 2026), those header cells get their plain label instead, and every line's
// spec is written as values — typed ones for manual lines, the catalog's for
// the rest. Every other fill writes the formulas back, so the template keeps
// working the old way. Written before the item block grows (_withItemRows),
// so the formulas' ranges are the template's own.
const BOX_SPEC_FIELDS = ['description', 'size', 'customerCodeRef', 'barcode', 'packing', 'boxL', 'boxW', 'boxH'];
const BOX_SPEC_LAYOUT = {
  pr: {
    headers: [
      ['B6', `={"PURCHASE DESCRIPTION"; IFNA(ARRAYFORMULA(VLOOKUP(A7:A22, 'ITEM_CODE(PACKING_BOX)'!$A$1:$G$869, 2, FALSE)))}`, 'PURCHASE DESCRIPTION'],
      ['C6', `={"SIZE"; IFNA(ARRAYFORMULA(VLOOKUP(A7:A22, 'ITEM_CODE(PACKING_BOX)'!$A$1:$G$869, 3, FALSE)))}`, 'SIZE'],
      ['D6', `={"CUSTOMER CODE/ REF. NO."; IFNA(ARRAYFORMULA(VLOOKUP(A7:A22, 'ITEM_CODE(PACKING_BOX)'!$A$1:$J$869, 9, FALSE)))}`, 'CUSTOMER CODE/ REF. NO.'],
      ['E6', `={"BARCODE NO."; IFNA(ARRAYFORMULA(VLOOKUP(A7:A22, 'ITEM_CODE(PACKING_BOX)'!$A$1:$J$869, 10, FALSE)))}`, 'BARCODE NO.'],
      ['F6', `={"PACKING PER BOX PCS/SET"; IFNA(ARRAYFORMULA(VLOOKUP(A7:A22, 'ITEM_CODE(PACKING_BOX)'!$A$1:$G$869, 4, FALSE)))}`, 'PACKING PER BOX PCS/SET'],
      ['G7', `={"L"; IFNA(ARRAYFORMULA(VLOOKUP(A8:A22, 'ITEM_CODE(PACKING_BOX)'!$A$1:$G$869, 5, FALSE)))}`, 'L'],
      ['H7', `={"W"; IFNA(ARRAYFORMULA(VLOOKUP(A8:A22, 'ITEM_CODE(PACKING_BOX)'!$A$1:$G$869, 6, FALSE)))}`, 'W'],
      ['I7', `={"H"; IFNA(ARRAYFORMULA(VLOOKUP(A8:A22, 'ITEM_CODE(PACKING_BOX)'!$A$1:$G$869, 7, FALSE)))}`, 'H'],
    ],
    cols: { description: 'B', size: 'C', customerCodeRef: 'D', barcode: 'E', packing: 'F', boxL: 'G', boxW: 'H', boxH: 'I' },
  },
  po: {
    headers: [
      ['B25', '={"PURCHASE / SERVICE DESCRIPTION";IFNA(ARRAYFORMULA(VLOOKUP(A26:A55,ITEM_CODES!$Q$1:$Z$1001008,2,false)))}', 'PURCHASE / SERVICE DESCRIPTION'],
      ['C25', '={"SIZE";IFNA(ARRAYFORMULA(VLOOKUP(A26:A55,ITEM_CODES!$Q$1:$Z$1001008,3,false)))}', 'SIZE'],
      ['D25', '={"CUSTOMER CODE/REF. NO.";IFNA(ARRAYFORMULA(VLOOKUP(A26:A55,ITEM_CODES!$Q$1:$Z$1001008,9,false)))}', 'CUSTOMER CODE/REF. NO.'],
      ['E25', '={"BARCODE";IFNA(ARRAYFORMULA(VLOOKUP(A26:A55,ITEM_CODES!$Q$1:$Z$1001008,10,false)))}', 'BARCODE'],
      ['F25', '={"PACKING PER BOX PCS/SET";IFNA(ARRAYFORMULA(VLOOKUP(A26:A55,ITEM_CODES!$Q$1:$W$1001008,4,false)))}', 'PACKING PER BOX PCS/SET'],
      ['G26', '={"L x W x H";IFNA(ARRAYFORMULA(VLOOKUP($A27:$A55, ITEM_CODES!$Q$1:$W$1001008, 5, false) & " x " &VLOOKUP($A27:$A55, ITEM_CODES!$Q$1:$W$1001008, 6, false) & " x " &VLOOKUP($A27:$A55, ITEM_CODES!$Q$1:$W$1001008, 7, false)))}', 'L x W x H'],
    ],
    cols: { description: 'B', size: 'C', customerCodeRef: 'D', barcode: 'E', packing: 'F', box: 'G' },
  },
};

// Items as sent by the form: a manual line keeps its spec (trimmed), any
// other line drops whatever spec fields came along with it.
function _normBoxItems(items) {
  return items.map((it) => {
    const out = { ...it };
    BOX_SPEC_FIELDS.forEach((f) => { delete out[f]; });
    delete out.manual;
    if (it.manual) {
      out.manual = true;
      BOX_SPEC_FIELDS.forEach((f) => { out[f] = String(it[f] ?? '').replace(/\s+/g, ' ').trim().slice(0, 200); });
    }
    return out;
  });
}
// The first manual line with no Description or Size, as an error message.
function _boxSpecMissing(items) {
  const i = items.findIndex((it) => it.manual && (!it.description || !it.size));
  return i < 0 ? '' : `Line ${i + 1} (${items[i].itemCode || 'no code'}): a manual box spec needs Description and Size`;
}

async function _setBoxSpecHeaders(sheets, spreadsheetId, tab, layout, manual) {
  await sheets.spreadsheets.values.batchUpdate({
    spreadsheetId,
    requestBody: { valueInputOption: 'USER_ENTERED', data: layout.headers.map(([a1, formula, label]) => ({ range: `'${tab}'!${a1}`, values: [[manual ? label : formula]] })) },
  });
}

// Each line's spec: the typed one, or the catalog's (read fresh — a stale
// cache could print a renumbered code's old box).
async function _boxSpecsFor(items) {
  delete _prItemCatalogCache.PACKING_BOX;
  const cat = new Map((await _loadPrItemCatalog('PACKING_BOX')).map((m) => [String(m.code).trim().toLowerCase(), m]));
  return items.map((it) => {
    if (it.manual) return it;
    const m = cat.get(String(it.itemCode || '').trim().toLowerCase());
    return m ? m.spec : {};
  });
}

// put(a1, value) for every spec cell of every line. Text goes in with a
// leading "'" so a size like "3/4" or a barcode stays exactly as typed;
// a plain number (packing, L/W/H) stays a number.
function _boxSpecPuts(put, layout, specs, firstRow) {
  const txt = (v) => { const s = String(v ?? '').trim(); return s ? "'" + s : ''; };
  const numOrTxt = (v) => { const s = String(v ?? '').trim(); return /^-?\d+(\.\d+)?$/.test(s) ? Number(s) : txt(s); };
  specs.forEach((s, i) => {
    const row = firstRow + i;
    const c = layout.cols;
    put(`${c.description}${row}`, txt(s.description));
    put(`${c.size}${row}`, txt(s.size));
    put(`${c.customerCodeRef}${row}`, txt(s.customerCodeRef));
    put(`${c.barcode}${row}`, txt(s.barcode));
    put(`${c.packing}${row}`, numOrTxt(s.packing));
    if (c.box) put(`${c.box}${row}`, txt([s.boxL, s.boxW, s.boxH].map((v) => String(v ?? '').trim()).filter(Boolean).join(' x ')));
    else { put(`${c.boxL}${row}`, numOrTxt(s.boxL)); put(`${c.boxW}${row}`, numOrTxt(s.boxW)); put(`${c.boxH}${row}`, numOrTxt(s.boxH)); }
  });
}

let _prItemCatalogCache = {}; // format -> { at, rows: [{code,description,size}] }

async function _loadPrItemCatalog(format) {
  const cached = _prItemCatalogCache[format];
  if (cached && (Date.now() - cached.at) < PO_ITEM_CATALOG_TTL_MS) return cached.rows;
  const auth = getGoogleAuth();
  if (!auth) return [];
  const { google } = require('googleapis');
  const sheets = google.sheets({ version: 'v4', auth });
  const cat = PR_ITEM_CATALOG_RANGE[format];
  if (!cat) return [];
  const result = await sheets.spreadsheets.values.get({ spreadsheetId: PR_CREATION_SHEET_ID, range: `'${cat.tab}'!${cat.range}`, valueRenderOption: 'FORMATTED_VALUE' });
  const rows = (result.data.values || [])
    .filter(r => r[0])
    .map(r => {
      const row = { code: r[0] || '', description: r[1] || '', size: r[2] || '' };
      if (format === 'PACKING_STICKER') {
        row.stickerL = String(r[4] || '').trim();
        row.stickerW = String(r[5] || '').trim();
        row.stickerSize = [row.stickerL, row.stickerW].filter(Boolean).join(' × ');
        // H/I: the customer's own code and the sticker barcode — what an ENR
        // PO prints beside the item (see _loadPoItemCatalog's ENR merge).
        row.customerCodeRef = String(r[7] || '').trim();
        row.barcode = String(r[8] || '').trim();
      }
      if (format === 'PACKING_BOX') {
        row.boxSize = [r[4], r[5], r[6]].map(v => String(v || '').trim()).filter(Boolean).join(' × ');
        const t = (k) => String(r[k] ?? '').trim();
        row.spec = { description: t(1), size: t(2), packing: t(3), boxL: t(4), boxW: t(5), boxH: t(6), customerCodeRef: t(8), barcode: t(9) };
      }
      return row;
    });
  _prItemCatalogCache[format] = { at: Date.now(), rows };
  return rows;
}

async function _prSheetMeta() {
  const auth = getGoogleAuth();
  const { google } = require('googleapis');
  const sheets = google.sheets({ version: 'v4', auth });
  const meta = await sheets.spreadsheets.get({ spreadsheetId: PR_CREATION_SHEET_ID });
  const sheetIdByTitle = {};
  const rowCountByTitle = {};
  let maxPrNo = 0;
  for (const s of meta.data.sheets) {
    sheetIdByTitle[s.properties.title] = s.properties.sheetId;
    rowCountByTitle[s.properties.title] = s.properties.gridProperties?.rowCount || 0;
    // Legacy archive tabs — no new ones get created since PDF export replaced
    // tab-duplication, so this alone would freeze nextPrNo forever. The real,
    // growing sequence lives in ERP PR Log's own PR No column (read below).
    const m = /^PR\s+(\d+)$/i.exec(s.properties.title.trim());
    if (m) maxPrNo = Math.max(maxPrNo, parseInt(m[1], 10));
  }
  try {
    const logRes = await _sheetsReadWithRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: PR_CREATION_SHEET_ID, range: `'${PR_CREATION_LOG_TAB}'!A2:A`, valueRenderOption: 'UNFORMATTED_VALUE' }));
    for (const row of (logRes.data.values || [])) {
      // Older rows logged a bare integer; newer ones log "PR047". A log row
      // whose PR No cell holds anything else (hand-edited, or a value pasted
      // into the wrong column) used to parse as NaN and be skipped — the
      // sequence then stopped advancing past it and the NEXT create was
      // handed a number already in use ("ek hi number do bar"). Take the
      // first digit run wherever it sits in the cell instead.
      const m = /\d+/.exec(String(row[0] ?? ''));
      if (m) maxPrNo = Math.max(maxPrNo, parseInt(m[0], 10));
    }
  } catch (e) {
    // Only a genuinely missing log tab may pass — the legacy-tab max above is
    // then the correct floor. Any OTHER failure (quota, network) must abort:
    // numbering off a partial view hands out a number already in use.
    if (!/unable to parse range/i.test(e.message || '')) {
      console.error('[pr-creation] log read for numbering failed:', e.message);
      throw new Error('Could not read the PR log to assign the next PR number — please try again in a minute. (' + e.message + ')');
    }
  }
  return { nextPrNo: maxPrNo + 1, sheetIdByTitle, rowCountByTitle };
}

// Same borrowed docs.google.com export approach as _exportPoTabPdf — no per-tab
// PDF export exists in the documented Sheets/Drive API.
// opts — the format's own `pdf` config, absent on formats that keep the
// portrait default: { portrait, c1, c2 } (c1/c2 0-indexed, c2 exclusive),
// plus r2 (the tab's row count) which the caller adds from the sheet meta.
//
// The export endpoint silently IGNORES c1/c2 unless r1/r2 are sent with them
// (verified 2026-09-05: PACKING_BOX with c1/c2 alone still printed all 29
// grid columns, shrunk to a third of the A4 landscape page — the exact bug
// the c1/c2 pinning was added for). So whenever a column range is pinned,
// a row range always goes with it.
async function _exportPrTabPdf(sourceSheetId, opts) {
  const auth = getGoogleAuth();
  const client = await auth.getClient();
  const { token } = await client.getAccessToken();
  const portrait = !opts || opts.portrait !== false;
  const rangeParams = opts && opts.c2 != null ? `&r1=0&r2=${opts.r2 || 60}&c1=${opts.c1 || 0}&c2=${opts.c2}` : '';
  const url = `https://docs.google.com/spreadsheets/d/${PR_CREATION_SHEET_ID}/export`
    + `?format=pdf&gid=${sourceSheetId}&size=A4&portrait=${portrait}&fitw=true`
    + `&gridlines=false&printtitle=false&sheetnames=false`
    + `&top_margin=0.3&bottom_margin=0.3&left_margin=0.3&right_margin=0.3`
    + rangeParams;
  const resp = await fetch(url, { headers: { Authorization: 'Bearer ' + token } });
  if (!resp.ok) throw new Error('PDF export failed: HTTP ' + resp.status);
  const buf = Buffer.from(await resp.arrayBuffer());
  if (buf.slice(0, 4).toString() !== '%PDF') throw new Error('PDF export returned non-PDF content');
  return buf;
}

// GET /api/pr-creation/masters — vendor list and the next PR number, read live
// off the sheet (no local mirror). No department master exists in this sheet —
// it's formula-derived on every format except ALU, where it's a free-text field.
app.get('/api/pr-creation/masters', requireAuth, async (req, res) => {
  try {
    const payload = await withMastersCache('pr', 45000, async () => {
      const auth = getGoogleAuth();
      if (!auth) throw new Error('Google Sheets is not configured on this server');
      const { google } = require('googleapis');
      const sheets = google.sheets({ version: 'v4', auth });
      // Vendors come from the PO sheet's Vendor Details — the same list PO
      // Creation offers — so a PR is raised under exactly the name its PO
      // will carry ("PR and PO mai vendor name same aana chahiye"). The PR
      // sheet's own 'Vendor Name' tab spelt many parties differently
      // ("SHUBHASH METAL" vs "SHUBHASH METAL INDUSTRIES"); it is only the
      // fallback now, if Vendor Details can't be read.
      const [vendorsRes, prVendorsRes, departments, meta] = await Promise.all([
        sheets.spreadsheets.values.get({ spreadsheetId: PO_CREATION_SHEET_ID, range: `'Vendor Details'!A2:A`, valueRenderOption: 'FORMATTED_VALUE' }).catch(() => null),
        sheets.spreadsheets.values.get({ spreadsheetId: PR_CREATION_SHEET_ID, range: `'Vendor Name'!A3:A1000`, valueRenderOption: 'FORMATTED_VALUE' }),
        listDepartments(),
        _prSheetMeta(),
      ]);
      const poVendors = [...new Set(((vendorsRes && vendorsRes.data.values) || []).map(r => _cleanPartyName(r[0])).filter(Boolean))];
      const vendors = poVendors.length ? poVendors : (prVendorsRes.data.values || []).filter(r => r[0]).map(r => r[0]);
      // Departments (ALU's manual Department dropdown, and the PR Form tab's own
      // Department multi-select) come from the app's departments master — the
      // same list every other form uses. They used to be two separate hardcoded
      // lists in pr-creation.js, spelled differently from each other and from PO
      // Creation's. Department is only ever a label on the PR record/log here, so
      // it's not tied to anything structural in the sheet.
      return { vendors, departments, nextPrNumber: _padSeqNo('PR', meta.nextPrNo) };
    });
    return res.json(payload);
  } catch (e) { return res.status(500).json({ error: e.message }); }
});

// GET /api/pr-creation/items?format=...&q=... — item-code typeahead, sourced
// straight from the format's ITEM_CODE* tab (cached a few minutes at a time).
app.get('/api/pr-creation/items', requireAuth, async (req, res) => {
  try {
    const format = req.query.format;
    if (!PR_ITEM_CATALOG_RANGE[format]) return res.status(400).json({ error: 'Unknown format' });
    const q = String(req.query.q || '').trim().toLowerCase();
    const rows = await _loadPrItemCatalog(format);
    // No cap — see the matching comment on /api/po-creation/items above.
    const matches = q ? rows.filter(r => r.code.toLowerCase().includes(q) || r.description.toLowerCase().includes(q)) : rows;
    return res.json(matches);
  } catch (e) { return res.status(500).json({ error: e.message }); }
});

// POST /api/pr-creation/items — for when the item picker comes up empty:
// appends a brand-new row to that format's own item-master tab (col A: code,
// B: description, C: size). Plenty of headroom in every format's
// PR_ITEM_CATALOG_RANGE (900-2000+ rows) below the real data, so this can
// never collide with the template/summary areas of the sheet. The in-memory
// catalog cache is invalidated so the new item is searchable immediately.
app.post('/api/pr-creation/items', requireAuth, async (req, res) => {
  try {
    const format = req.body?.format;
    if (!PR_ITEM_CATALOG_RANGE[format]) return res.status(400).json({ error: 'Unknown format' });
    const code = String(req.body?.code || '').trim();
    const description = String(req.body?.description || '').trim();
    const size = String(req.body?.size || '').trim();
    if (!code) return res.status(400).json({ error: 'Item code is required' });

    const auth = getGoogleAuth();
    if (!auth) return res.status(500).json({ error: 'Google Sheets is not configured on this server' });

    const rows = await _loadPrItemCatalog(format);
    if (rows.some(r => r.code.trim().toLowerCase() === code.toLowerCase())) {
      return res.status(409).json({ error: `Item code "${code}" already exists — search for it instead` });
    }

    const { google } = require('googleapis');
    const sheets = google.sheets({ version: 'v4', auth });
    const cat = PR_ITEM_CATALOG_RANGE[format];
    await sheets.spreadsheets.values.append({
      spreadsheetId: PR_CREATION_SHEET_ID,
      range: `'${cat.tab}'!A:C`,
      valueInputOption: 'USER_ENTERED',
      insertDataOption: 'INSERT_ROWS',
      requestBody: { values: [[code, description, size]] },
    });

    delete _prItemCatalogCache[format]; // next search re-reads the sheet and sees this row
    console.log('[pr-creation] new item added:', code, '->', cat.tab);
    return res.json({ success: true, code, description, size });
  } catch (e) { console.error('[pr-creation] add item failed:', e.message); return res.status(500).json({ error: e.message }); }
});

// POST /api/pr-creation — fills the live template tab for the chosen format,
// exports it as a PDF (saved to Drive), and logs the PR in "ERP PR Log". This
// IS the database write; nothing is stored locally.
app.post('/api/pr-creation', requireAuth, sheetSerialised('pr', async (req, res) => {
  try {
    const cfg = PR_FORMAT_CONFIG[req.body?.format];
    if (!cfg) return res.status(400).json({ error: 'Unknown PR format' });
    const {
      requestedBy, vendorName, partyName, personWhoRaisedPr, orderNo,
      department: departmentRaw, termsOfPayment, estimatedDelDate, dateRequested, items,
    } = req.body;
    // One spelling on the sheet, the PR log and the app — see canonicalDept.
    const department = await canonicalDept(departmentRaw);
    const party = vendorName || partyName || '';
    if (!requestedBy || !party) return res.status(400).json({ error: 'Requested By and ' + cfg.partyLabel + ' are required' });
    let cleanItems = (Array.isArray(items) ? items : []).filter(it => it && String(it.itemCode || '').trim());
    if (!cleanItems.length) return res.status(400).json({ error: 'Add at least one item' });
    const isBox = req.body.format === 'PACKING_BOX';
    if (isBox) {
      cleanItems = _normBoxItems(cleanItems);
      const missing = _boxSpecMissing(cleanItems);
      if (missing) return res.status(400).json({ error: missing });
    }
    // The template has a fixed number of item rows and anything past the last
    // one used to be dropped without a word — the user was told the PR had
    // been created while lines were missing from the PDF and from the log's own
    // Form JSON. Refusing is the only honest answer.
    // The template's item block grows to fit (see _withItemRows); the only
    // ceiling left is what one log row can store.
    if (cleanItems.length > TEMPLATE_MAX_ITEM_LINES) return res.status(400).json({ error: `A PR can hold up to ${TEMPLATE_MAX_ITEM_LINES} item lines and ${cleanItems.length} were sent. Split it across more than one PR.` });

    // Same user re-submitting the identical PR (a timed-out first attempt, a
    // double-fired submit) gets the first create's result back, not a second PR.
    const dupeKey = _createFingerprint('pr', req, { format: req.body.format, party, items: cleanItems });
    const prevResult = _recentCreateResult(dupeKey);
    if (prevResult) {
      console.log('[pr-creation] duplicate submit absorbed — returning', prevResult.prNumber);
      return res.json(prevResult);
    }

    const auth = getGoogleAuth();
    if (!auth) return res.status(500).json({ error: 'Google Sheets is not configured on this server' });
    const { google } = require('googleapis');
    const sheets = google.sheets({ version: 'v4', auth });

    const { nextPrNo, sheetIdByTitle, rowCountByTitle } = await _prSheetMeta();
    const prNoFormatted = _padSeqNo('PR', nextPrNo);
    const tab = cfg.tabName;
    const sourceSheetId = sheetIdByTitle[tab];
    if (sourceSheetId === undefined) return res.status(500).json({ error: `Template tab "${tab}" not found in the PR sheet` });

    // Manual box spec: see BOX_SPEC_LAYOUT (before the block grows).
    let boxSpecs = null;
    if (isBox) {
      const manual = cleanItems.some(it => it.manual);
      await _setBoxSpecHeaders(sheets, PR_CREATION_SHEET_ID, tab, BOX_SPEC_LAYOUT.pr, manual);
      if (manual) boxSpecs = await _boxSpecsFor(cleanItems);
    }

    // The item block grows to fit (see _withItemRows): cells below it are
    // addressed through `at`, and the export window takes the extra rows.
    const { totalAmount, departmentOut, pdfLink } = await _withItemRows(sheets, PR_CREATION_SHEET_ID, sourceSheetId, cfg.items, cleanItems.length, async (at, extra) => {
    const lastItemRow = cfg.items.lastRow + extra;
    // 1) Clear the previous PR's item rows so nothing from it bleeds into this one.
    await sheets.spreadsheets.values.clear({
      spreadsheetId: PR_CREATION_SHEET_ID,
      range: `'${tab}'!${cfg.items.clearCols[0]}${cfg.items.firstRow}:${cfg.items.clearCols[1]}${lastItemRow}`,
    });

    // 2) Write header fields and item rows in one batch.
    const data = [];
    // Written even when blank: a skipped cell keeps whatever the PREVIOUS
    // document left in it, which is how one PO's payment terms ended up printed
    // on the next one. Item rows and summary cells are cleared before the write;
    // header cells are not, so they have to be overwritten explicitly.
    const put = (a1, value) => { if (a1) data.push({ range: `'${tab}'!${a1}`, values: [[value === undefined || value === null ? '' : value]] }); };
    put(cfg.header.prNo, prNoFormatted);
    put(cfg.header.requestedBy, requestedBy);
    put(cfg.header.vendorName, party);
    put(cfg.header.partyName, party);
    put(cfg.header.personWhoRaisedPr, personWhoRaisedPr);
    put(cfg.header.orderNo, orderNo);
    put(cfg.header.department, department); // ALU only — the other formats derive it
    put(cfg.header.termsOfPayment, termsOfPayment);
    put(cfg.header.estimatedDelDate, estimatedDelDate);
    put(cfg.header.estimatedDeliveryDate, estimatedDelDate);
    put(cfg.header.dateRequested, dateRequested);

    cleanItems.forEach((it, i) => {
      const row = cfg.items.firstRow + i;
      if (row > lastItemRow) return; // cannot happen: the block was grown to fit
      Object.entries(cfg.items.fields).forEach(([field, col]) => put(`${col}${row}`, it[field]));
    });
    if (boxSpecs) _boxSpecPuts(put, BOX_SPEC_LAYOUT.pr, boxSpecs, cfg.items.firstRow);

    if (data.length) {
      await sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: PR_CREATION_SHEET_ID,
        requestBody: { valueInputOption: 'USER_ENTERED', data },
      });
    }

    // A write is already fully recalculated internally, but both the very
    // next values.get (the Total/Department read-back below) and the PDF
    // export can otherwise catch the sheet mid-recalculation and see
    // stale/blank formula results — this single pause covers both.
    await _sleep(2000);

    // 3) Read back the sheet's own computed Total (single source of truth), and —
    // for formats with a formula-derived Department cell (departmentCell) and
    // no explicit user selection — the formula's own guess, for the log.
    // department (the dropdown the user picked, see PR_DEPARTMENTS in
    // pr-creation.js) always wins when present: it's never written into the
    // sheet itself (cfg.header.department is undefined for these formats, so
    // the put() call above already no-ops — the live formula cell is never
    // touched), it just overrides what our own records show instead of
    // whatever the formula happened to derive from the first item.
    let totalAmount = null, departmentOut = department || '';
    try {
      const deptCell = cfg.header.department ? null : cfg.departmentCell;
      const ranges = [`'${tab}'!${at(cfg.summary.totalCell)}`];
      if (deptCell && !department) ranges.push(`'${tab}'!${deptCell}`);
      const readRes = await sheets.spreadsheets.values.batchGet({ spreadsheetId: PR_CREATION_SHEET_ID, ranges, valueRenderOption: 'UNFORMATTED_VALUE' });
      totalAmount = readRes.data.valueRanges?.[0]?.values?.[0]?.[0] ?? null;
      if (deptCell && !department) departmentOut = readRes.data.valueRanges?.[1]?.values?.[0]?.[0] ?? '';
    } catch (e) { console.error('[pr-creation] total/department read-back failed:', e.message); }

    // 4) Export this fill as a PDF and save it to Drive — a Drive hiccup must
    // never block the PR itself from being created.
    let pdfLink = null;
    try {
      const pdfBuffer = await _exportPrTabPdf(sourceSheetId, cfg.pdf ? { ...cfg.pdf, r2: rowCountByTitle[tab] + extra } : cfg.pdf);
      pdfLink = await safeUploadPdfToDrive(pdfBuffer, `${prNoFormatted} - ${tab}.pdf`, PR_PDF_DRIVE_FOLDER_ID);
    } catch (e) { console.error('[pr-creation] PDF export failed:', e.message); }

    return { totalAmount, departmentOut, pdfLink };
    });

    // 5) Log this PR so the ERP can list it — the sheet is still the database,
    // this is just another tab in it, same pattern as PO Creation's own log.
    const sessUser = req.session?.user;
    // "Form JSON" is appended at the end (not inserted mid-row) so existing
    // logged rows' column positions stay valid — same discipline as PO Log's
    // "PR No" column. It's a full snapshot of every field the create form
    // needs, used by PO Creation's P.R. NO picker (item detail only): the
    // live template tab only ever reflects the MOST RECENT submission for
    // that format, so anything not captured here is unrecoverable once a
    // later PR overwrites it.
    // "Status" is likewise appended at the end — defaults to "Active"; PR
    // Summary's "Cancel" action flips it to "Cancelled" in place (see PUT
    // /api/pr-creation/cancel below), which also excludes it from PO
    // Creation's pending-PR picker.
    await ensureLogTab(PR_CREATION_SHEET_ID, PR_CREATION_LOG_TAB, ['PR No', 'Format', 'Date', 'Vendor/Party', 'Requested By', 'Department', 'Total Amount (INR)', 'PDF Link', 'Created By', 'Created At', 'Form JSON', 'Status', ...PO_LOG_DECISION_HEADERS]);
    await appendLogRow(PR_CREATION_SHEET_ID, PR_CREATION_LOG_TAB, [
      // Leading "'" forces the ISO date to stay literal text instead of being
      // reparsed into a Sheets date value — same convention as ERP PO/GRN/PI
      // Log. Without it Sheets stored a serial number, which the log's own
      // plain-number column format then handed straight back to the PR Summary
      // table as "46246" (see _sheetDateToIso, which repairs the rows written
      // before this was quoted).
      prNoFormatted, tab, dateRequested ? "'" + dateRequested : '', party, requestedBy, departmentOut, totalAmount ?? '', pdfLink || '', sessUser?.name || '', _timestampForSheet(),
      JSON.stringify({ format: req.body.format, requestedBy, vendorName, partyName, personWhoRaisedPr, orderNo, department, termsOfPayment, estimatedDelDate, dateRequested, items: cleanItems }),
      'Active',
    ]);

    // 6) Also drop a row into "PR Form Responses" (RM_1_res) — see
    // PR_MONITORING_SHEET_ID above for why this, not "FMS (Stores)". Column
    // order matches that sheet's own header row exactly: Timestamp, PR No,
    // Name, Vendor, If New Vendor, Department, If New Department, then 6
    // category "Product Name" columns left blank (see constant comment), and
    // the archived PDF's Drive link in the sheet's existing "PDF link" column
    // (V — see PR_MONITORING_PDF_COL for why not U). append() fills from
    // column A, so every cell before it is padded explicitly: omitting them
    // would slide the link left into a column that isn't ours. That padding
    // also covers U, whose blank leaves the Apps Script's Mail_Sent cell for
    // the script itself to stamp.
    // Best-effort and last: a failure here must never undo/block the PR
    // itself, which is already fully created at this point.
    try {
      const row = [
        _timestampForSheet(), prNoFormatted, requestedBy, party, '', departmentOut, '',
      ];
      while (row.length < PR_MONITORING_PDF_PAD) row.push('');
      row.push(pdfLink || '');
      await appendLogRow(PR_MONITORING_SHEET_ID, PR_MONITORING_TAB_NAME, row);
      console.log('[pr-creation] PR Form Responses sync: row appended for', prNoFormatted, '| PDF link:', pdfLink ? 'yes' : 'none');
    } catch (e) { console.error('[pr-creation] PR Form Responses sync failed:', e.message); }

    // 7) The PR approver (Sajil) is already notified directly off the Google
    // Sheet the moment this row lands — a second, ERP-sent "awaiting your
    // approval" mail duplicated that, so this no longer fires it (dropped
    // 2026-09-15, see sendPrApprovalEmail's own comment). /pr-action and
    // sendPrDecisionEmail are untouched — the decision-side mail to the
    // requester still goes out same as before, if a decision link is reached.

    const resultPayload = { success: true, prNumber: prNoFormatted, totalAmount, department: departmentOut, pdfLink };
    _mastersCache.delete('pr'); // so the next masters fetch shows the advanced next-number
    _rememberCreate(dupeKey, resultPayload);
    return res.json(resultPayload);
  } catch (e) { console.error('[pr-creation] failed:', e.message); return res.status(500).json({ error: e.message }); }
}));

// GET /api/pr-creation/list — recent PRs created via the ERP, read straight
// from the "ERP PR Log" tab (most recent first).
app.get('/api/pr-creation/list', requireAuth, async (req, res) => {
  try {
    const auth = getGoogleAuth();
    if (!auth) return res.status(500).json({ error: 'Google Sheets is not configured on this server' });
    const { google } = require('googleapis');
    const sheets = google.sheets({ version: 'v4', auth });
    const result = await sheets.spreadsheets.values.get({ spreadsheetId: PR_CREATION_SHEET_ID, range: `'${PR_CREATION_LOG_TAB}'!A2:N`, valueRenderOption: 'FORMATTED_VALUE' });
    // The approvers answer the Stores FMS's Google Forms, not this log's
    // email button, so a PR the log still calls Active may well be approved
    // there — see _fmsPrApprovals. A Monitoring read failure only costs the
    // Form-derived statuses, never the list itself.
    const [fms, fmsPending] = await Promise.all([
      _fmsPrApprovals().catch(e => { console.error('[pr-creation] FMS approval read failed:', e.message); return null; }),
      _fmsPendingByPr(),
    ]);
    const rows = (result.data.values || []).map((r, i) => ({ r, sheetRow: i + 2 })).filter(x => x.r[0]).map(({ r, sheetRow }) => {
      let form = null;
      try { form = JSON.parse(r[10] || 'null'); } catch { form = null; }
      const row = {
        prNo: r[0] || '', format: r[1] || '', date: _sheetDateToIso(r[2]), party: r[3] || '', requestedBy: r[4] || '',
        department: r[5] || '', total: r[6] || '', pdfLink: r[7] || '', createdBy: r[8] || '', createdAt: r[9] || '', form,
        status: r[11] || 'Active', decidedBy: r[12] || '', decidedAt: r[13] || '', sheetRow,
      };
      const out = fms ? _applyFmsPrApproval(row, fms.get(_normalizePrNo(row.prNo))) : row;
      return { ...out, fmsPending: _prPendingWith(out, fmsPending) };
    }).reverse();
    // Final Form decisions are copied into the log's own Status / Decided
    // By / Decided At (L:N) — exactly what /pr-action writes — so PO
    // Creation's picker, the email button's "already decided" page and this
    // list all agree, and the decision outlives the Monitoring row (the FMS
    // archives old rows to another tab). Rows already decided are never
    // touched, and the copy is fire-and-forget: the list has what it needs.
    const synced = rows.filter(r => r.fmsDecided);
    if (synced.length) _syncFmsPrDecisions(sheets, synced).catch(e => console.error('[pr-creation] FMS approval sync to log failed:', e.message));
    return res.json(rows.slice(0, 200).map(({ sheetRow, fmsDecided, ...r }) => r));
  } catch (e) {
    // No PR has been created via the ERP yet — the log tab doesn't exist.
    if (/unable to parse range/i.test(e.message || '')) return res.json([]);
    return res.status(500).json({ error: e.message });
  }
});

// PUT /api/pr-creation/cancel?prNo=... — marks that PR's row Cancelled in
// "ERP PR Log" (column L) instead of deleting it: the row stays for history/
// audit, but drops out of PO Creation's pending-PR picker. The archived PDF
// in Drive and the PR's own number are both untouched/not freed for reuse.
app.put('/api/pr-creation/cancel', requireAuth, async (req, res) => {
  try {
    const prNo = req.query.prNo;
    if (!prNo) return res.status(400).json({ error: 'prNo is required' });
    const row = await _erpPrLogRow(prNo);
    if (!row) return res.status(404).json({ error: `${prNo} is not on the PR log` });
    if (!canManageDeptRow(req.session.user, row.department, row.createdBy)) {
      return res.status(403).json({ error: 'Only the department that raised this PR (or an Admin/HOD) can cancel it' });
    }
    if (await _poExistsForPr(prNo)) {
      return res.status(409).json({ error: `${row.prNo} already has a PO raised against it — cancel that PO first` });
    }
    await _setLogRowStatus(PR_CREATION_SHEET_ID, PR_CREATION_LOG_TAB, prNo, 'L', 'Cancelled');
    return res.json({ success: true });
  } catch (e) { return res.status(e.notFound ? 404 : 500).json({ error: e.message }); }
});

// Owner-only — see SUPER_ADMIN_EMAIL.
app.delete('/api/pr-creation', requireAuth, requireSuperAdmin, async (req, res) => {
  try {
    const prNo = req.query.prNo;
    if (!prNo) return res.status(400).json({ error: 'prNo is required' });
    await _deleteLogRowByKey(PR_CREATION_SHEET_ID, PR_CREATION_LOG_TAB, prNo);
    return res.json({ success: true });
  } catch (e) { return res.status(e.notFound ? 404 : 500).json({ error: e.message }); }
});

// ── PO Pending (read-only report over the store team's approval FMS) ──────
// The PR→PO approval chain does NOT live in this app: it lives in the "FMS
// (Stores)" workbook's "Monitoring" tab, where each of the 12 steps below is
// its own Google Form. Every step block is a fixed column range holding a
// Planned Time / Actual Time pair — a blank Actual Time IS the pending state,
// which is what this endpoint reports on. Nothing here ever writes.
const FMS_MONITORING_SHEET_ID = '1J-JxWsTmWPm8v1QwkkQQCv29Xw6dmxajj1fIVoybfzQ';
const FMS_MONITORING_TAB = 'Monitoring';

// Column indexes reverse-engineered from the live tab's two header rows
// (row 1 = step banner + owner, row 3 = per-field labels; data starts row 4).
//
// Two blocks do NOT match their own header row and must stay as written:
//  - S4B's form writes the approver's name into col 54 (the column labelled
//    "PR No.") and the approval into 57 (labelled 58), so this block has no
//    usable PR column at all — hence prCol: null.
//  - S7 has "PR. No" at 90 and "Actual Time" at 91, i.e. the reverse of every
//    other block's planned/actual/PR ordering.
const FMS_PO_STEPS = [
  { key: 'S1',  label: 'PR Generation',          owner: 'Ashish Kumar',                   planned: null, actual: 0,   prCol: 1 },
  { key: 'S2',  label: 'Factory Manager Approval', owner: 'Khurshid Alam',            planned: 21,  actual: 22,  prCol: 23,  by: 24,  approval: 25, timeline: 27 },
  { key: 'S3',  label: 'Manager Approval',       owner: 'Kannu Sir',                  planned: 29,  actual: 30,  prCol: 31,  by: 32,  approval: 33, timeline: 35 },
  { key: 'S4A', label: 'Quotations Giving',      owner: 'Ashish Kumar',                   planned: 37,  actual: 38,  prCol: 39,  by: 40,  timeline: 50 },
  { key: 'S4B', label: 'Quotations Approval',    owner: 'Sajil Sir / Dhiren Sir',     planned: 52,  actual: 53,  prCol: null, by: 54, approval: 57, timeline: 59 },
  { key: 'S5',  label: 'Create PO',              owner: 'Khurshid / Ashish / Ashok', planned: 61,  actual: 62,  prCol: 63,  by: 64,  approval: 65, poNo: 66, timeline: 68, poStep: true },
  // Not used in practice — the chain routinely completes past it with its
  // Actual Time left blank, so counting it would park every PR on a step
  // nobody is waiting for. Dropped from the report entirely; delete `ignored`
  // to bring it back.
  { key: 'S5B', label: 'PO Approval',            owner: 'Sajil Sir',                  planned: 70,  actual: 71,  prCol: 72,  by: 73,  approval: 74, poNo: 75, timeline: 77, poStep: true, ignored: true },
  { key: 'S6',  label: 'Issue PO to Vendor',     owner: 'Khurshid / Ashish / Ashok', planned: 79,  actual: 80,  prCol: 81,  by: 83,  approval: 84, poNo: 82, timeline: 87, poStep: true },
  { key: 'S7',  label: 'Advance Payment',        owner: 'Sushil Sir',                 planned: 89,  actual: 91,  prCol: 90,  by: 93,  approval: 94, poNo: 92, timeline: 95 },
  { key: 'S8A', label: 'Goods Challan Filling',  owner: 'Ashish Kumar',                   planned: 97,  actual: 98,  prCol: 99,  by: 101, poNo: 100, timeline: 105 },
  { key: 'S8B', label: 'Goods Supervisor Form',  owner: 'Supervisors',                planned: 107, actual: 108, prCol: 109, by: 111, poNo: 110, timeline: 123 },
  { key: 'S9',  label: 'Accounts Checklist',     owner: 'Ashish Kumar',                   planned: 125, actual: 126, prCol: 127, by: 129, poNo: 128, timeline: 143 },
];

// The steps the report actually reasons about. Everything downstream —
// progress track, "pending at", bypassed detection, the bottleneck — walks
// this list, so an ignored step can never become the answer to "kahan atka
// hai" nor make a finished chain look unfinished.
const FMS_PO_STEPS_ACTIVE = FMS_PO_STEPS.filter(s => !s.ignored);

// ── PR approval as the Stores FMS records it ──────────────────────────────
// The approvers do not press the ERP email's Approve button: Khurshid Alam
// (Factory Manager, Step 2), Kanaiyalal (Manager, Step 3) and Sajil Sir
// (Quotations Approval, Step 4B) each answer a Google Form, and the Form
// writes YES/NO plus their name and the date into that step's block on the
// Monitoring tab. Until this was read, PR Summary showed every such PR as
// Pending — the ERP PR Log's Status column was only ever filled by the email
// button nobody used ("approved hone ke baad bhi pending dikhta hai").
//
// "Approved" is Sajil Sir's YES — "Sajil sir ke approval ke baad PR mai
// approved aana chahiye". The two earlier YESes are reported as stages on
// the way there. Keyed like the PO Pending report: a block naming a
// different PR than its row belongs to that named PR (Step 4B's block has
// no PR column, so it always belongs to its row).
let _fmsPrApprovalCache = { at: 0, map: null };
const FMS_PR_APPROVAL_TTL_MS = 45000;
const FMS_PR_APPROVAL_STEPS = [['factory', 'S2'], ['manager', 'S3'], ['final', 'S4B']]
  .map(([slot, key]) => [slot, FMS_PO_STEPS.find(s => s.key === key)]);

async function _fmsPrApprovals(force) {
  const c = _fmsPrApprovalCache;
  if (!force && c.map && (Date.now() - c.at) < FMS_PR_APPROVAL_TTL_MS) return c.map;
  const auth = getGoogleAuth();
  if (!auth) throw new Error('Google Sheets is not configured on this server');
  const { google } = require('googleapis');
  const sheets = google.sheets({ version: 'v4', auth });
  // A4 onward: rows 1-3 are the header bands. BH covers Step 4B's block.
  const got = await sheets.spreadsheets.values.get({ spreadsheetId: FMS_MONITORING_SHEET_ID, range: `'${FMS_MONITORING_TAB}'!A4:BH1000`, valueRenderOption: 'FORMATTED_VALUE' });
  const map = new Map(); // prKey -> { factory?: {approval, by, on}, manager?: {...}, final?: {...} }
  for (const row of got.data.values || []) {
    const rowPr = _normalizePrNo(row[1]);
    for (const [slot, step] of FMS_PR_APPROVAL_STEPS) {
      const own = _normalizePrNo(_fmsBlockValue(row, step, 'prCol')) || rowPr;
      const approval = _fmsBlockValue(row, step, 'approval').toUpperCase();
      const actual = _fmsBlockValue(row, step, 'actual');
      if (!own || !approval) continue;
      const entry = map.get(own) || {};
      if (!entry[slot]) entry[slot] = { approval, by: _fmsBlockValue(row, step, 'by'), on: _fmsParseDate(actual).display };
      map.set(own, entry);
    }
  }
  _fmsPrApprovalCache = { at: Date.now(), map };
  return map;
}

// Folds the Form answers into a log row the email button never decided. A
// NO at any step is Rejected; Sajil Sir's YES (Step 4B) is Approved; the
// Factory Manager's and Manager's YESes leave the row Active but carry the
// stage reached, so the list can say who has approved and who is yet to.
// `fmsDecided` marks rows whose final decision came from here and is still
// to be copied into the log.
function _applyFmsPrApproval(row, fms) {
  if (!fms || row.status !== 'Active') return row;
  const factory = fms.factory || {}, manager = fms.manager || {}, final = fms.final || {};
  const stages = { factoryBy: factory.by || '', factoryOn: factory.on || '', managerBy: manager.by || '', managerOn: manager.on || '' };
  const rejected = [factory, manager, final].find(s => s.approval === 'NO');
  if (rejected) return { ...row, ...stages, status: 'Rejected', decidedBy: rejected.by, decidedAt: rejected.on, fmsDecided: true };
  if (final.approval === 'YES') return { ...row, ...stages, status: 'Approved', decidedBy: final.by, decidedAt: final.on, fmsDecided: true };
  if (manager.approval === 'YES') return { ...row, ...stages, stage: 'manager' };
  if (factory.approval === 'YES') return { ...row, ...stages, stage: 'factory' };
  return row;
}

// Writes the Form decisions into ERP PR Log L:N the way /pr-action does,
// adding the M1:N1 headers if the tab predates them. The date is quoted so
// Sheets keeps it as text (see the Date column's note in POST /api/pr-creation).
async function _syncFmsPrDecisions(sheets, rows) {
  const data = rows.map(r => ({
    range: `'${PR_CREATION_LOG_TAB}'!L${r.sheetRow}:N${r.sheetRow}`,
    values: [[r.status, r.decidedBy, r.decidedAt ? "'" + r.decidedAt : '']],
  }));
  const head = await sheets.spreadsheets.values.get({ spreadsheetId: PR_CREATION_SHEET_ID, range: `'${PR_CREATION_LOG_TAB}'!M1:N1`, valueRenderOption: 'FORMATTED_VALUE' });
  if (!(head.data.values?.[0] || []).some(c => String(c ?? '').trim())) data.push({ range: `'${PR_CREATION_LOG_TAB}'!M1:N1`, values: [PO_LOG_DECISION_HEADERS] });
  await sheets.spreadsheets.values.batchUpdate({ spreadsheetId: PR_CREATION_SHEET_ID, requestBody: { valueInputOption: 'USER_ENTERED', data } });
  console.log('[pr-creation] FMS decisions copied to ERP PR Log:', rows.map(r => `${r.prNo}=${r.status}`).join(', '));
  // The same mail the email-button decision sends, so the person who raised
  // the PR hears that Sajil Sir has approved (or rejected) it whichever way
  // he did it ("mail aana chahiye Sajil sir se PR approval pe"). Sent once:
  // after this copy the row is no longer Active, so it never syncs again.
  for (const r of rows) {
    sendPrDecisionEmail({
      prNumber: r.prNo, format: r.format, party: r.party, department: r.department, requestedBy: r.requestedBy,
      totalAmount: String(r.total ?? '').replace(/[^0-9.-]/g, ''), pdfLink: r.pdfLink, createdBy: r.createdBy,
      status: r.status, decidedBy: r.decidedBy,
    }).catch((e) => console.error('[pr-creation] FMS decision mail failed for', r.prNo + ':', e.message));
  }
}

// Row 4 of the live sheet holds PR175's Step 1 but Step 9's response for
// PR172 — a step's Form appends to the next free row of its OWN block, which
// is not necessarily the row that step's PR started on. So a block whose PR
// column names a different PR than the row does is treated as belonging to
// that named PR, not to the row it physically sits on. Without this, PR175
// reads as "Accounts Checklist done" off a neighbour's data.
function _fmsBlockValue(row, step, field) {
  const c = step[field];
  return c == null ? '' : String((row || [])[c] ?? '').trim();
}

// Planned cells are a mix of dd/mm/yyyy text, raw Sheets serials (a Form that
// wrote a timestamp rather than a date) and literal "NA". Normalize to a
// display string plus a UTC ms value where one can be read.
function _fmsParseDate(raw) {
  const s = String(raw ?? '').trim();
  if (!s || /^(na|n\/a|-+)$/i.test(s)) return { display: s === '' ? '' : s, ms: null };
  if (/^\d+(\.\d+)?$/.test(s)) {
    const ms = Date.UTC(1899, 11, 30) + Math.floor(parseFloat(s)) * 86400000;
    const d = new Date(ms);
    return { display: `${String(d.getUTCDate()).padStart(2, '0')}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${d.getUTCFullYear()}`, ms };
  }
  const m = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})/.exec(s);
  if (m) return { display: s, ms: Date.UTC(+m[3], +m[2] - 1, +m[1]) };
  return { display: s, ms: null };
}

// One shared cache for all viewers: the page polls live, and three Sheets
// reads per viewer per poll would burn the per-minute read quota (already
// seen returning 429). On a fetch error the last good payload is served with
// stale:true rather than blanking the page.
let _fmsPendingCache = { at: 0, payload: null };
const FMS_PENDING_TTL_MS = 45000;

async function _buildFmsPoPending() {
  const auth = getGoogleAuth();
  if (!auth) throw new Error('Google Sheets is not configured on this server');
  const { google } = require('googleapis');
  const sheets = google.sheets({ version: 'v4', auth });

  const read = async (spreadsheetId, range) => {
    try {
      const r = await sheets.spreadsheets.values.get({ spreadsheetId, range, valueRenderOption: 'FORMATTED_VALUE' });
      return r.data.values || [];
    } catch (e) {
      if (/unable to parse range/i.test(e.message || '')) return [];
      throw e;
    }
  };

  const [monRows, erpPrRows, erpPoRows] = await Promise.all([
    read(FMS_MONITORING_SHEET_ID, `'${FMS_MONITORING_TAB}'!A1:EO1000`),
    read(PR_CREATION_SHEET_ID, `'${PR_CREATION_LOG_TAB}'!A2:L`),
    read(PO_CREATION_SHEET_ID, `'${PO_CREATION_LOG_TAB}'!A2:L`),
  ]);

  // Data starts at row 4 (index 3) — rows 1-3 are the two header bands.
  const dataRows = monRows.slice(3).map((r, i) => ({ r, sheetRow: i + 4 })).filter(x => String(x.r[1] ?? '').trim());

  // Pass 1: every block occurrence, tagged with the PR it names itself for.
  const claimed = new Map(); // `${prKey}|${stepKey}` -> block snapshot
  for (const { r } of monRows.slice(3).map((r, i) => ({ r, sheetRow: i + 4 }))) {
    for (const step of FMS_PO_STEPS_ACTIVE) {
      if (step.prCol == null) continue;
      const own = _normalizePrNo(_fmsBlockValue(r, step, 'prCol'));
      if (!own) continue;
      const actual = _fmsBlockValue(r, step, 'actual');
      if (!actual) continue;
      const k = `${own}|${step.key}`;
      if (!claimed.has(k)) {
        claimed.set(k, {
          actual, by: _fmsBlockValue(r, step, 'by'), approval: _fmsBlockValue(r, step, 'approval'),
          poNo: _fmsBlockValue(r, step, 'poNo'), timeline: _fmsBlockValue(r, step, 'timeline'),
        });
      }
    }
  }

  const todayMs = (() => { const n = new Date(); return Date.UTC(n.getFullYear(), n.getMonth(), n.getDate()); })();

  // ERP PO Log, keyed by the PR it was raised against — lets the report show
  // the real PO number next to an FMS step that only records "PO Made: YES".
  const erpPoByPr = new Map();
  for (const r of erpPoRows) {
    if (!r[0] || ['Cancelled', 'Rejected'].includes(r[11] || 'Active')) continue;
    // A multi-PR PO's row is indexed under every PR it covers ("PO mai
    // multipal PR select kr sake"), so each of those PRs' own report row can
    // still find it.
    for (const k of _prNosFromCell(r[9])) {
      if (!erpPoByPr.has(k)) erpPoByPr.set(k, { poNo: r[0], date: _sheetDateToIso(r[2]), party: r[3] || '', total: r[5] || '' });
    }
  }

  const rows = dataRows.map(({ r, sheetRow }) => {
    const prNo = String(r[1] ?? '').trim();
    const prKey = _normalizePrNo(prNo);

    const steps = FMS_PO_STEPS_ACTIVE.map(step => {
      const own = step.prCol == null ? '' : _normalizePrNo(_fmsBlockValue(r, step, 'prCol'));
      // A block naming someone else is that PR's data parked on this row.
      const strayHere = !!own && own !== prKey;
      const mine = claimed.get(`${prKey}|${step.key}`);
      const inline = strayHere ? null : {
        actual: _fmsBlockValue(r, step, 'actual'), by: _fmsBlockValue(r, step, 'by'),
        approval: _fmsBlockValue(r, step, 'approval'), poNo: _fmsBlockValue(r, step, 'poNo'),
        timeline: _fmsBlockValue(r, step, 'timeline'),
      };
      const src = (inline && inline.actual) ? inline : (mine || inline || {});
      // Planned always comes off the PR's own row — it is written there when
      // the previous step completes, even if the response landed elsewhere.
      const planned = _fmsParseDate(step.planned == null ? '' : String(r[step.planned] ?? '').trim());
      const actual = _fmsParseDate(src.actual || '');
      return {
        key: step.key, label: step.label, owner: step.owner, poStep: !!step.poStep,
        done: !!actual.display, planned: planned.display, plannedMs: planned.ms,
        actual: actual.display, by: src.by || '', approval: src.approval || '',
        poNo: (src.poNo || '').replace(/^-+$/, ''), timeline: src.timeline || '',
      };
    });

    const firstOpen = steps.find(s => !s.done) || null;
    const lastDoneIdx = steps.reduce((acc, s, i) => (s.done ? i : acc), -1);
    // A blank step that has a completed step after it was never filled in —
    // the chain moved on without it (e.g. goods received against a PO whose
    // approval step is still empty).
    const bypassed = steps.filter((s, i) => !s.done && i < lastDoneIdx)
      .map(s => ({ key: s.key, label: s.label, owner: s.owner }));

    const pendingAt = firstOpen ? {
      key: firstOpen.key, label: firstOpen.label, owner: firstOpen.owner,
      planned: firstOpen.planned,
      daysLate: firstOpen.plannedMs == null ? null : Math.round((todayMs - firstOpen.plannedMs) / 86400000),
    } : null;

    const erpPo = erpPoByPr.get(prKey) || null;
    const fmsPoNo = (steps.find(s => s.poNo)?.poNo) || '';

    return {
      prNo, prKey, sheetRow,
      raisedOn: String(r[0] ?? '').trim(),
      requestedBy: String(r[2] ?? '').trim(),
      vendor: String(r[3] ?? '').trim() || String(r[4] ?? '').trim(),
      department: String(r[5] ?? '').trim() || String(r[6] ?? '').trim(),
      steps, pendingAt, bypassed,
      complete: !pendingAt,
      erpPoNo: erpPo?.poNo || '', erpPoDate: erpPo?.date || '', erpPoTotal: erpPo?.total || '',
      fmsPoNo,
      // The PO exists in the ERP but the FMS step that creates it was never
      // filled — the two systems disagree about where this PR actually is.
      poMismatch: !!erpPo && !steps.find(s => s.key === 'S5')?.done,
    };
  });

  // PRs the ERP knows about that never entered the approval chain at all.
  const inFms = new Set(rows.map(r => r.prKey));
  const notInFms = erpPrRows
    .filter(r => r[0] && !['Cancelled', 'Rejected'].includes(r[11] || 'Active') && !inFms.has(_normalizePrNo(r[0])))
    .map(r => {
      const k = _normalizePrNo(r[0]);
      const po = erpPoByPr.get(k);
      return { prNo: r[0], party: r[3] || '', requestedBy: r[4] || '', total: r[6] || '', poNo: po?.poNo || '' };
    })
    .reverse();

  const pending = rows.filter(r => r.pendingAt);
  const byStepMap = new Map();
  for (const r of pending) {
    const k = r.pendingAt.key;
    if (!byStepMap.has(k)) byStepMap.set(k, { key: k, label: r.pendingAt.label, owner: r.pendingAt.owner, count: 0, overdue: 0, prNos: [] });
    const e = byStepMap.get(k);
    e.count++; e.prNos.push(r.prNo);
    if (r.pendingAt.daysLate > 0) e.overdue++;
  }
  const byStep = FMS_PO_STEPS_ACTIVE.map(s => byStepMap.get(s.key)).filter(Boolean).sort((a, b) => b.count - a.count);

  return {
    fetchedAt: new Date().toISOString(),
    steps: FMS_PO_STEPS_ACTIVE.map(s => ({ key: s.key, label: s.label, owner: s.owner, poStep: !!s.poStep })),
    rows,
    notInFms,
    summary: {
      tracked: rows.length,
      complete: rows.filter(r => r.complete).length,
      pending: pending.length,
      overdue: pending.filter(r => r.pendingAt.daysLate > 0).length,
      atPoSteps: pending.filter(r => ['S5', 'S6'].includes(r.pendingAt.key)).length,
      bypassed: rows.filter(r => r.bypassed.length).length,
      mismatched: rows.filter(r => r.poMismatch).length,
      notInFms: notInFms.length,
      bottleneck: byStep[0] || null,
    },
    byStep,
  };
}

// prKey → the Stores FMS step it is waiting on ({ key, label, owner, ... }),
// or null once its chain is complete. Shares the PO Pending report's cache so
// the PR and PO lists do not each re-read the Monitoring tab. Null when the
// FMS cannot be read at all — the lists then just show no "pending with".
async function _fmsPendingByPr() {
  const fresh = _fmsPendingCache.payload && (Date.now() - _fmsPendingCache.at) < FMS_PENDING_TTL_MS;
  if (!fresh) {
    try { _fmsPendingCache = { at: Date.now(), payload: await _buildFmsPoPending() }; }
    catch (e) { console.error('[fms] PO pending read for PR/PO lists failed:', e.message); }
  }
  const p = _fmsPendingCache.payload;
  return p ? new Map(p.rows.map(r => [r.prKey, r.pendingAt])) : null;
}

// Whose desk a PR is on, for the PR list: the Stores FMS's own first open
// step when the PR is on the Monitoring tab; otherwise the next approver in
// the same chain from the stage the log already knows. Nothing once the PR
// is cancelled/rejected or its FMS chain is complete.
function _prPendingWith(row, fmsPending) {
  if (['Cancelled', 'Rejected'].includes(row.status) || !fmsPending) return null;
  const key = _normalizePrNo(row.prNo);
  if (fmsPending.has(key)) {
    const at = fmsPending.get(key);
    return at ? { label: at.label, owner: at.owner } : null;
  }
  if (row.status !== 'Active') return null;
  const stepKey = row.stage === 'manager' ? 'S4B' : row.stage === 'factory' ? 'S3' : 'S2';
  const step = FMS_PO_STEPS.find(s => s.key === stepKey);
  return step ? { label: step.label, owner: step.owner } : null;
}

// GET /api/fms-po-pending?refresh=1 — where every tracked PR currently sits in
// the Stores approval FMS. Cached for FMS_PENDING_TTL_MS; ?refresh=1 forces a
// re-read (the page's manual Refresh button).
app.get('/api/fms-po-pending', requireAuth, async (req, res) => {
  const force = req.query.refresh === '1';
  const fresh = !force && _fmsPendingCache.payload && (Date.now() - _fmsPendingCache.at) < FMS_PENDING_TTL_MS;
  if (fresh) return res.json({ ..._fmsPendingCache.payload, cached: true });
  try {
    const payload = await _buildFmsPoPending();
    _fmsPendingCache = { at: Date.now(), payload };
    return res.json({ ...payload, cached: false });
  } catch (e) {
    if (_fmsPendingCache.payload) return res.json({ ..._fmsPendingCache.payload, cached: true, stale: true, error: e.message });
    return res.status(500).json({ error: e.message });
  }
});

// ── GRN Creation (same pattern as PO Creation above: fills the store team's
// live "GRN June 2026" Google Sheet directly — that sheet IS the database
// here too). The "GRN" tab is a single reusable template (no multi-format
// split like PO): submitting overwrites it in place, exports it as a PDF
// (Drive-hosted), and logs it in "ERP GRN Log" — the template stays put,
// ready for the next GRN.
const GRN_CREATION_SHEET_ID = '15io7qclrqbmm8j0xduBbHakVTLHYpe8UC3c_1RajWsk';
const GRN_CREATION_LOG_TAB = 'ERP GRN Log';
const GRN_TEMPLATE_TAB = 'GRN';

// Cell refs reverse-engineered from the live template (formula render + merge
// inspection, 2026-07-29; re-verified 2026-08-01 after Approved/Rejected Qty
// columns were added). Columns C:H on each item row are an ARRAYFORMULA
// spill anchored at C6:H6 (VLOOKUP against item_code by Item No.) — never
// write to them, they populate automatically once Item No. (B) is written.
//
// The user inserted 2 real columns at J/K in the live sheet (not appended
// after the formula) to hold Approved/Rejected Qty — Google Sheets shifted
// every column from J onward one row-height at a time across the WHOLE
// sheet (not just the item rows), and auto-updated every formula reference
// to match. Verified live: old J(UOM)/K(Rate)/L(=I*K totals formula) are now
// L/M/N — confirmed by the per-row total formula reading "=I26*M26" and the
// summary block's "=SUM(N7:N26)" / "=SUM(N27:N30)", and confirmed working end
// to end on a real generated GRN PDF (Subtotal/CGST/SGST/RoundOff/Total all
// printed correctly). Column N is that real per-row/summary formula chain —
// never write to it, clearing it would delete the formula for good. The
// clear step below only ever touches B (item no.) and I:M (received qty/
// approved qty/rejected qty/uom/rate), which are now conveniently contiguous.
//
// The header row's Date cell is a special case: it's a MERGED cell (M4:N4,
// confirmed via spreadsheets.get's `merges`), and Google Sheets only ever
// displays/accepts a write on a merge's anchor (top-left) cell — N4 silently
// wrote nothing. Its real write target is M4, the merge anchor (found by
// checking `merges` after a real GRN's Date came out blank on the printed
// PDF — the plain per-row formula shift logic above does NOT apply to
// merged header cells, don't assume one from the other again).
//
// The sheet's own "vendor details" / "item_code" tabs are IMPORTRANGE
// pull-throughs of PR_SHEET_ID's "Vendor Name" tab and the PO sheet's
// ITEM_CODES tab respectively — IMPORTRANGE needs a one-time manual "Allow
// access" click in the Sheets UI that a service account can't grant itself,
// and at inspection time neither had been authorized (#REF! on both). Masters
// below read straight from those two source sheets instead, sidestepping the
// dependency entirely — the item catalog literally reuses PO Creation's own
// _loadPoItemCatalog('PurchaseOrder') cache since it's the exact same range.
const GRN_HEADER_CELLS = {
  grNo: 'B4', madeBy: 'C4', prNo: 'D4', vendorName: 'E4', poNo: 'F4',
  billNo: 'G4', billRecvDate: 'H4', deptHead: 'I4', date: 'M4',
};
// Column I keeps its original meaning of "how many units this row is about"
// but is now Received Qty specifically, now that Approved (J) and Rejected
// (K) are tracked separately — see the column-shift comment above for why
// UOM/Rate ended up at L/M instead of staying at J/K.
const GRN_ITEMS = { firstRow: 7, lastRow: 26, itemNoCol: 'B', qtyCol: 'I', approvedQtyCol: 'J', rejectedQtyCol: 'K', uomCol: 'L', rateCol: 'M' };
const GRN_SUMMARY_CELLS = { cgst: 'N28', sgst: 'N29', roundOff: 'N30' };
const GRN_COMMENTS_CELL = 'B28';
const GRN_SUBTOTAL_CELL = 'N27';
const GRN_TOTAL_CELL = 'N31';

async function _grnSheetMeta() {
  const auth = getGoogleAuth();
  const { google } = require('googleapis');
  const sheets = google.sheets({ version: 'v4', auth });
  const meta = await sheets.spreadsheets.get({ spreadsheetId: GRN_CREATION_SHEET_ID });
  const sheetIdByTitle = {};
  let maxGrNo = 0;
  for (const s of meta.data.sheets) {
    sheetIdByTitle[s.properties.title] = s.properties.sheetId;
    // Legacy archive tabs — no new ones get created since PDF export replaced
    // tab-duplication, so this alone would freeze nextGrNo forever. The real,
    // growing sequence lives in ERP GRN Log's own GR No column (read below).
    const m = /^GR\s+(\d+)$/i.exec(s.properties.title.trim());
    if (m) maxGrNo = Math.max(maxGrNo, parseInt(m[1], 10));
  }
  try {
    const logRes = await _sheetsReadWithRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: GRN_CREATION_SHEET_ID, range: `'${GRN_CREATION_LOG_TAB}'!A2:A`, valueRenderOption: 'UNFORMATTED_VALUE' }));
    for (const row of (logRes.data.values || [])) {
      // Same damaged-cell tolerance as _prSheetMeta/_poSheetMeta — a GR No
      // cell that doesn't parse cleanly must still advance the sequence.
      const m = /\d+/.exec(String(row[0] ?? ''));
      if (m) maxGrNo = Math.max(maxGrNo, parseInt(m[0], 10));
    }
  } catch (e) {
    // Same rule as _prSheetMeta/_poSheetMeta: only a missing log tab may
    // pass — any other failure would restart numbering from the stale floor.
    if (!/unable to parse range/i.test(e.message || '')) {
      console.error('[grn-creation] log read for numbering failed:', e.message);
      throw new Error('Could not read the GRN log to assign the next GR number — please try again in a minute. (' + e.message + ')');
    }
  }
  return { nextGrNo: maxGrNo + 1, sheetIdByTitle };
}

// GET /api/grn-creation/masters — vendor list (from PR_SHEET_ID's "Vendor
// Name" tab, the same source the GRN sheet's own broken IMPORTRANGE points
// at) and the next GR number, read live (no local mirror).
app.get('/api/grn-creation/masters', requireAuth, async (req, res) => {
  try {
    const payload = await withMastersCache('grn', 45000, async () => {
      const auth = getGoogleAuth();
      if (!auth) throw new Error('Google Sheets is not configured on this server');
      const { google } = require('googleapis');
      const sheets = google.sheets({ version: 'v4', auth });
      // Same Vendor Details list as PR and PO Creation, so all three carry one
      // spelling; the old 'Vendor Name' tab is only the fallback.
      const [vendorsRes, prVendorsRes, meta] = await Promise.all([
        sheets.spreadsheets.values.get({ spreadsheetId: PO_CREATION_SHEET_ID, range: `'Vendor Details'!A2:A`, valueRenderOption: 'FORMATTED_VALUE' }).catch(() => null),
        sheets.spreadsheets.values.get({ spreadsheetId: PR_SHEET_ID, range: `'Vendor Name'!A3:A2000`, valueRenderOption: 'FORMATTED_VALUE' }),
        _grnSheetMeta(),
      ]);
      const poVendors = [...new Set(((vendorsRes && vendorsRes.data.values) || []).map(r => _cleanPartyName(r[0])).filter(Boolean))];
      const vendors = poVendors.length ? poVendors : (prVendorsRes.data.values || []).filter(r => r[0]).map(r => r[0]);
      return { vendors, nextGrNumber: meta.nextGrNo };
    });
    return res.json(payload);
  } catch (e) { return res.status(500).json({ error: e.message }); }
});

// GET /api/grn-creation/po-list — POs (from PO Creation's own "ERP PO Log")
// that haven't been used on any GRN yet, for the PO No. field's suggestion
// dropdown. "Pending" = its PO No doesn't appear in the PO No column GRNs
// have already logged against, and it isn't Cancelled — same one-PO-per-GRN
// discipline as PO Creation's own pending-PR filter. Each PO already carries
// its own PR No (logged when the PO was created), so GRN gets that for free
// instead of needing its own PR lookup.
/* Goods received against each PO, from the GRN log: approved qty per item
   code across every non-cancelled GRN. Shared by GRN's PO picker (which
   drops a fully received PO) and PO List (Open / Part received / Closed). */
async function _poReceipts(sheets) {
  // A PO does not always arrive in one truck — goods against the same PO
  // can come in over more than one bill ("PO343 ka product 2 bill me aaya,
  // ek Bill GRN hua, dusre bill ka GRN karte time PO343 nahi aa raha").
  // The old rule dropped a PO from this picker the moment it had ANY GRN
  // at all, so the second bill's GRN had nowhere to point. Instead, sum
  // what's already been approved-received against each PO, item by item,
  // across every (non-cancelled) GRN raised on it, and only drop a PO once
  // every one of its items has that much or more.
  const receivedByPo = new Map(); // normalized PO No -> Map(item code lower -> qty already received)
  try {
    const grnRes = await sheets.spreadsheets.values.get({ spreadsheetId: GRN_CREATION_SHEET_ID, range: `'${GRN_CREATION_LOG_TAB}'!A2:M`, valueRenderOption: 'FORMATTED_VALUE' });
    for (const r of (grnRes.data.values || [])) {
      const poKeys = _poKeysFromCell(r[5]);
      if (!poKeys.length || (r[12] || '') === 'Cancelled') continue; // a cancelled GRN never happened
      let items = [];
      try { items = JSON.parse(r[11] || 'null')?.items || []; } catch { items = []; }
      // Every PO on the GRN counts as touched (the "part received" flag),
      // even one none of its lines can be credited to.
      for (const k of poKeys) if (!receivedByPo.has(k)) receivedByPo.set(k, new Map());
      for (const it of items) {
        const code = String(it?.itemNo || '').trim().toLowerCase();
        if (!code) continue;
        // A multi-PO GRN stamps each line with its own PO. An older or
        // hand-typed multi-PO GRN without that can't be split by line, so
        // it credits nothing — better a PO lingering in the picker than
        // one hidden on a guess.
        const poKey = it.poNo ? _seqKey(it.poNo) : (poKeys.length === 1 ? poKeys[0] : '');
        if (!poKey) continue;
        // Approved is what actually landed in stock — a rejected quantity
        // was sent back, so it doesn't count against what's still owed.
        const qty = parseFloat(String(it.approvedQty ?? it.receivedQty ?? '0').replace(/,/g, '')) || 0;
        const perItem = receivedByPo.get(poKey) || new Map();
        perItem.set(code, (perItem.get(code) || 0) + qty);
        receivedByPo.set(poKey, perItem);
      }
    }
  } catch (e) {
    if (!/unable to parse range/i.test(e.message || '')) throw e;
  }
  // No item snapshot to compare against, or nothing meaningful ordered on a
  // line — never hide a PO on the strength of a comparison that can't
  // actually be made; that direction of mistake is silent and much worse
  // than a fully-received PO lingering in the list a little too long.
  //
  // Which item field holds the ordered qty depends on the PO's format
  // ("PO mai item gyab ho rhe hai") — PurchaseOrder items carry qty, ENR PO
  // carries stickerQty, Diamond PO carries boxQty (GRN's own
  // _mapPoItemToGrn already treats boxQty alone as the receivable qty for
  // Diamond PO — plateQty isn't separately received). The old code
  // hardcoded `it.qty`, which is always undefined on ENR PO/Diamond PO
  // items, so `!ordered` fired on every line and the whole PO vanished
  // from this picker the moment ANY GRN existed against it, however partial.
  const PO_QTY_FIELDS_BY_FORMAT = {
    PurchaseOrder: ['qty'],
    'ENR PO': ['stickerQty'],
    'Diamond PO': ['boxQty'],
  };
  const isFullyReceived = (poNo, poFormat, items) => {
    if (!items.length) return false;
    const received = receivedByPo.get(_seqKey(poNo));
    if (!received) return false;
    const qtyFields = PO_QTY_FIELDS_BY_FORMAT[poFormat] || ['qty'];
    return items.every((it) => {
      // Service PO items have no item code at all — description is their
      // identity (see the 'Service PO' PO_TEMPLATES entry's keyField), and
      // that's what GRN's own item picker now stores as itemNo for them.
      const code = String(it?.itemCode || it?.code || (poFormat === 'Service PO' ? it?.description : '') || '').trim().toLowerCase();
      const ordered = qtyFields.reduce((sum, f) => sum + (parseFloat(String(it[f] ?? '0').replace(/,/g, '')) || 0), 0);
      if (!code || !ordered) return true;
      return (received.get(code) || 0) >= ordered;
    });
  };
  return { receivedByPo, isFullyReceived };
}

app.get('/api/grn-creation/po-list', requireAuth, async (req, res) => {
  try {
    const auth = getGoogleAuth();
    if (!auth) return res.status(500).json({ error: 'Google Sheets is not configured on this server' });
    const { google } = require('googleapis');
    const sheets = google.sheets({ version: 'v4', auth });
    let poRows = [];
    try {
      const poRes = await sheets.spreadsheets.values.get({ spreadsheetId: PO_CREATION_SHEET_ID, range: `'${PO_CREATION_LOG_TAB}'!A2:L`, valueRenderOption: 'FORMATTED_VALUE' });
      poRows = poRes.data.values || [];
    } catch (e) {
      if (!/unable to parse range/i.test(e.message || '')) throw e;
    }
    // What has arrived against each PO, from the GRN log — see _poReceipts.
    const { receivedByPo, isFullyReceived } = await _poReceipts(sheets);
    // Service POs used to be excluded outright here ("nothing physical to
    // receive against a service") — but a service still needs a GRN to log
    // what was actually delivered/received against the bill ("Service PO GRN
    // mai nhi aa rhe hai"), so they're picked the same as any other PO now.
    // A PO's item snapshot carries the code, qty, UOM and price but not the
    // description or size — on the PO those are the sheet's own VLOOKUPs. The
    // GRN page shows both beside each line ("GR me description nahi aa raha
    // hai"), so look them up here from the same catalog its typeahead uses.
    // Best-effort: a catalog read failure leaves the dashes, never the list.
    const catalog = new Map((await _loadPoItemCatalog('PurchaseOrder').catch(() => []))
      .map(c => [String(c.code || '').trim().toLowerCase(), c]));
    const list = poRows
      .filter(r => r[0] && !['Cancelled', 'Rejected'].includes(r[11] || 'Active'))
      .map(r => {
        let items = [];
        try { items = JSON.parse(r[10] || 'null')?.items || []; } catch { items = []; }
        items = items.map(it => {
          const c = catalog.get(String(it?.itemCode || it?.code || '').trim().toLowerCase());
          return c ? { ...it, description: it.description || c.description || '', size: it.size || c.size || '' } : it;
        });
        // Surfaced so the picker can tell staff this PO already has an
        // earlier bill's GRN against it, rather than looking untouched.
        const partiallyReceived = receivedByPo.has(_seqKey(r[0]));
        return { poNo: r[0] || '', format: r[1] || '', party: r[3] || '', department: r[4] || '', prNo: r[9] || '', vendorName: r[3] || '', items, partiallyReceived };
      })
      .filter((po) => !isFullyReceived(po.poNo, po.format, po.items))
      .reverse();
    return res.json(list.slice(0, 200));
  } catch (e) { return res.status(500).json({ error: e.message }); }
});

// GET /api/grn-creation/items?q=... — item-no typeahead. Reuses PO
// Creation's own item catalog cache (_loadPoItemCatalog) since the GRN
// sheet's item_code tab is an IMPORTRANGE of the exact same PO ITEM_CODES
// range — no separate cache needed.
app.get('/api/grn-creation/items', requireAuth, async (req, res) => {
  try {
    const q = String(req.query.q || '').trim().toLowerCase();
    const rows = await _loadPoItemCatalog('PurchaseOrder');
    // No cap — see the matching comment on /api/po-creation/items above.
    const matches = q ? rows.filter(r => r.code.toLowerCase().includes(q) || r.description.toLowerCase().includes(q)) : rows;
    return res.json(matches);
  } catch (e) { return res.status(500).json({ error: e.message }); }
});

// POST /api/grn-creation — fills the live "GRN" template tab, exports it as a
// PDF (saved to Drive), and logs it in "ERP GRN Log". This IS the database
// write; nothing is stored locally.
// Keeps the GRN workbook's item_code tab a plain copy of the PO sheet's
// ITEM_CODES (A:G — the template's VLOOKUPs read columns 2-7 of it). It used
// to be an IMPORTRANGE of the same range, which needs a person to click
// "Allow access" and goes #REF! whenever that grant lapses — silently
// blanking Description / Size on every GRN PDF. Rewritten only when the tab
// is broken or its row count drifts from the catalog's, so the usual GRN
// costs one small read. Caller holds the 'grn' sheet lock.
async function _ensureGrnItemCatalog(sheets) {
  const probe = await sheets.spreadsheets.values.get({ spreadsheetId: GRN_CREATION_SHEET_ID, range: `'item_code'!A:A`, valueRenderOption: 'FORMATTED_VALUE' });
  const have = (probe.data.values || []).filter(r => String(r[0] ?? '').trim());
  const broken = !have.length || /^#(REF|N\/A|ERROR|NAME)/i.test(String(have[0][0]));
  const src = await sheets.spreadsheets.values.get({ spreadsheetId: PO_CREATION_SHEET_ID, range: `'ITEM_CODES'!A1:G6000`, valueRenderOption: 'FORMATTED_VALUE' });
  const rows = (src.data.values || []).filter(r => r.some(v => String(v ?? '').trim()));
  if (!rows.length) throw new Error('ITEM_CODES read back empty — item_code left as is');
  if (!broken && have.length === rows.length) return false;
  await sheets.spreadsheets.values.clear({ spreadsheetId: GRN_CREATION_SHEET_ID, range: `'item_code'!A:G` });
  await sheets.spreadsheets.values.update({
    spreadsheetId: GRN_CREATION_SHEET_ID, range: `'item_code'!A1`, valueInputOption: 'RAW',
    requestBody: { values: rows.map(r => Array.from({ length: 7 }, (_, i) => r[i] ?? '')) },
  });
  console.log('[grn-creation] item_code refreshed from ITEM_CODES:', rows.length, 'rows', broken ? '(was broken)' : '(row count changed)');
  return true;
}

app.post('/api/grn-creation', requireAuth, sheetSerialised('grn', async (req, res) => {
  try {
    const { date, madeBy, prNo, vendorName, poNo, billNo, billRecvDate, deptHead, items, cgst, sgst, roundOff, comments } = req.body;
    if (!date || !vendorName || !madeBy) return res.status(400).json({ error: 'Date, Vendor Name and Made By are required' });
    // CGST/SGST are tax amounts — unlike roundOff (legitimately negative,
    // rounding the total either way), a negative tax figure can only be bad
    // input, and parseFloat(x)||0 let it straight through into a Total
    // formula on the printed GRN.
    for (const [label, v] of [['CGST', cgst], ['SGST', sgst]]) {
      if (v !== undefined && v !== null && v !== '' && !(parseFloat(v) >= 0)) {
        return res.status(400).json({ error: `${label} must be a number 0 or greater` });
      }
    }
    const cleanItems = (Array.isArray(items) ? items : []).filter(it => it && String(it.itemNo || '').trim())
      .map(it => (it.poNo ? { ...it, poNo: String(it.poNo).trim() } : it));
    if (!cleanItems.length) return res.status(400).json({ error: 'Add at least one item' });
    // More than one PO on the GRN: every line must say which PO it came in
    // against, and only one of those POs — that is what each PO's
    // received-so-far is worked out from (see /api/grn-creation/po-list).
    const grnPoKeys = _poKeysFromCell(poNo);
    if (grnPoKeys.length > 1) {
      const bad = cleanItems.find(it => !it.poNo || !grnPoKeys.includes(_seqKey(it.poNo)));
      if (bad) return res.status(400).json({ error: `${bad.itemNo}: pick which of this GRN's POs (${poNo}) this line belongs to` });
    }
    // The template has a fixed number of item rows and anything past the last
    // one used to be dropped without a word — the user was told the GRN had
    // been created while lines were missing from the PDF and from the log's own
    // Form JSON. Refusing is the only honest answer.
    // The template's item block grows to fit (see _withItemRows); the only
    // ceiling left is what one log row can store.
    if (cleanItems.length > TEMPLATE_MAX_ITEM_LINES) return res.status(400).json({ error: `A GRN can hold up to ${TEMPLATE_MAX_ITEM_LINES} item lines and ${cleanItems.length} were sent. Split it across more than one GRN.` });

    // Item quantities/rate were written to the sheet with no numeric check at
    // all — a negative or garbage value silently corrupted the Total formula
    // and the PO/PR fully-received reconciliation math (both treat these as
    // plain parseFloat(...)||0 numbers).
    for (const it of cleanItems) {
      for (const [label, v] of [['Received Qty', it.receivedQty], ['Approved Qty', it.approvedQty], ['Rejected Qty', it.rejectedQty], ['Rate', it.rate]]) {
        if (v !== undefined && v !== null && v !== '' && !(parseFloat(v) >= 0)) {
          return res.status(400).json({ error: `${it.itemNo || 'An item'}: ${label} must be a number 0 or greater` });
        }
      }
    }

    // Same user re-submitting the identical GRN (a timed-out first attempt, a
    // double-fired submit) gets the first create's result back, not a second GRN.
    const dupeKey = _createFingerprint('grn', req, { vendorName, poNo, items: cleanItems });
    const prevResult = _recentCreateResult(dupeKey);
    if (prevResult) {
      console.log('[grn-creation] duplicate submit absorbed — returning GR', prevResult.grNumber);
      return res.json(prevResult);
    }

    const auth = getGoogleAuth();
    if (!auth) return res.status(500).json({ error: 'Google Sheets is not configured on this server' });
    const { google } = require('googleapis');
    const sheets = google.sheets({ version: 'v4', auth });

    const { nextGrNo, sheetIdByTitle } = await _grnSheetMeta();
    const tab = GRN_TEMPLATE_TAB;
    const sourceSheetId = sheetIdByTitle[tab];
    if (sourceSheetId === undefined) return res.status(500).json({ error: `Template tab "${tab}" not found in the GRN sheet` });

    // The item block grows to fit (see _withItemRows): cells below it are
    // addressed through `at` for the length of this fill.
    const { subtotal, totalAmount, pdfLink } = await _withItemRows(sheets, GRN_CREATION_SHEET_ID, sourceSheetId, GRN_ITEMS, cleanItems.length, async (at, extra) => {
    const lastItemRow = GRN_ITEMS.lastRow + extra;
    // 1) Clear the previous GRN's item rows so nothing from it bleeds into
    // this one — only the manual columns (see comment on GRN_ITEMS above).
    await sheets.spreadsheets.values.batchClear({
      spreadsheetId: GRN_CREATION_SHEET_ID,
      requestBody: { ranges: [
        `'${tab}'!${GRN_ITEMS.itemNoCol}${GRN_ITEMS.firstRow}:${GRN_ITEMS.itemNoCol}${lastItemRow}`,
        // I:M is one contiguous block (received/approved/rejected qty, uom,
        // rate) now that Approved/Rejected sit between qty and uom/rate —
        // see the GRN_ITEMS comment above. N (the totals formula) is never
        // touched.
        `'${tab}'!${GRN_ITEMS.qtyCol}${GRN_ITEMS.firstRow}:${GRN_ITEMS.rateCol}${lastItemRow}`,
      ] },
    });

    // 2) Write header fields, item rows, and CGST/SGST/Round Off in one
    // batch. The summary fields are always written — even when 0 — since
    // they feed the sheet's own Total formula and must never carry over a
    // previous GRN's numbers. Comments is likewise always written (possibly
    // blank) so a previous GRN's note can't linger on this one.
    const data = [];
    // Written even when blank: a skipped cell keeps whatever the PREVIOUS
    // document left in it, which is how one PO's payment terms ended up printed
    // on the next one. Item rows and summary cells are cleared before the write;
    // header cells are not, so they have to be overwritten explicitly.
    const put = (a1, value) => { if (a1) data.push({ range: `'${tab}'!${a1}`, values: [[value === undefined || value === null ? '' : value]] }); };
    put(GRN_HEADER_CELLS.grNo, nextGrNo);
    put(GRN_HEADER_CELLS.madeBy, madeBy);
    put(GRN_HEADER_CELLS.prNo, prNo);
    put(GRN_HEADER_CELLS.vendorName, vendorName);
    put(GRN_HEADER_CELLS.poNo, poNo);
    put(GRN_HEADER_CELLS.billNo, billNo);
    put(GRN_HEADER_CELLS.billRecvDate, billRecvDate);
    put(GRN_HEADER_CELLS.deptHead, deptHead);
    put(GRN_HEADER_CELLS.date, date);
    data.push({ range: `'${tab}'!${at(GRN_COMMENTS_CELL)}`, values: [[comments || '']] });
    data.push({ range: `'${tab}'!${at(GRN_SUMMARY_CELLS.cgst)}`, values: [[parseFloat(cgst) || 0]] });
    data.push({ range: `'${tab}'!${at(GRN_SUMMARY_CELLS.sgst)}`, values: [[parseFloat(sgst) || 0]] });
    data.push({ range: `'${tab}'!${at(GRN_SUMMARY_CELLS.roundOff)}`, values: [[parseFloat(roundOff) || 0]] });

    cleanItems.forEach((it, i) => {
      const row = GRN_ITEMS.firstRow + i;
      if (row > lastItemRow) return; // cannot happen: the block was grown to fit
      put(`${GRN_ITEMS.itemNoCol}${row}`, it.itemNo);
      put(`${GRN_ITEMS.qtyCol}${row}`, it.receivedQty);
      put(`${GRN_ITEMS.uomCol}${row}`, it.uom);
      put(`${GRN_ITEMS.rateCol}${row}`, it.rate);
      put(`${GRN_ITEMS.approvedQtyCol}${row}`, it.approvedQty);
      put(`${GRN_ITEMS.rejectedQtyCol}${row}`, it.rejectedQty);
    });

    if (data.length) {
      await sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: GRN_CREATION_SHEET_ID,
        requestBody: { valueInputOption: 'USER_ENTERED', data },
      });
    }

    // A write is already fully recalculated internally, but both the very
    // next values.get (the Subtotal/Total read-back below) and the PDF
    // export can otherwise catch the sheet mid-recalculation and see
    // stale/blank formula results — this single pause covers both.
    await _sleep(2000);

    // 3) Read back the sheet's own computed Subtotal/Total (single source of
    // truth — never recompute the formula's math server-side).
    let subtotal = null, totalAmount = null;
    try {
      const totalsRes = await sheets.spreadsheets.values.batchGet({
        spreadsheetId: GRN_CREATION_SHEET_ID,
        ranges: [`'${tab}'!${at(GRN_SUBTOTAL_CELL)}`, `'${tab}'!${at(GRN_TOTAL_CELL)}`],
        valueRenderOption: 'UNFORMATTED_VALUE',
      });
      subtotal = totalsRes.data.valueRanges?.[0]?.values?.[0]?.[0] ?? null;
      totalAmount = totalsRes.data.valueRanges?.[1]?.values?.[0]?.[0] ?? null;
    } catch (e) { console.error('[grn-creation] total read-back failed:', e.message); }

    // 3b) The template's Description / Size / Other Details columns are
    // VLOOKUPs into the workbook's item_code tab, which was an IMPORTRANGE of
    // the PO sheet's ITEM_CODES. That import showed #REF! (its access grant
    // lapses whenever sharing changes), so GR 211 printed blank descriptions.
    // The ERP now keeps item_code as a plain copy of the catalog, refreshed
    // here when it is broken or its row count no longer matches.
    try { await _ensureGrnItemCatalog(sheets); }
    catch (e) { console.error('[grn-creation] item_code refresh failed:', e.message); }

    // 4) Export this fill as a PDF and save it to Drive. A PDF/Drive hiccup
    // must never block the GRN itself from being created.
    let pdfLink = null;
    try {
      // Columns A:N (0-13) — the GRN tab's grid is 34 columns wide but the
      // template only uses the first 14; the row window comes from the tab
      // itself (see _exportSheetTabPdf — without it the pin is ignored).
      // Landscape, as the store team asked ("GRN ka page setup landscape me
      // karo"): fourteen columns read far better across the wide side.
      const pdfBuffer = await _exportSheetTabPdf(GRN_CREATION_SHEET_ID, sourceSheetId, { c1: 0, c2: 14, portrait: false });
      pdfLink = await safeUploadPdfToDrive(pdfBuffer, `GR ${nextGrNo}.pdf`, GRN_PDF_DRIVE_FOLDER_ID);
    } catch (e) { console.error('[grn-creation] PDF export failed:', e.message); }

    return { subtotal, totalAmount, pdfLink };
    });

    // 5) Log this GRN so the ERP can list it — same pattern as "ERP PO Log".
    const sessUser = req.session?.user;
    // "Form JSON" is appended at the end so existing rows' column positions
    // stay valid — same discipline as PO/PR Log. It's the only other place a
    // past GRN's items are recoverable from, since the live template tab
    // only ever reflects the most recent submission.
    // "Status" is likewise appended at the end — defaults to "Active"; GRN
    // List's "Cancel" action flips it to "Cancelled" in place (see PUT
    // /api/grn-creation/cancel below).
    await ensureLogTab(GRN_CREATION_SHEET_ID, GRN_CREATION_LOG_TAB, ['GR No', 'Date', 'Made By', 'PR No', 'Vendor Name', 'PO No', 'Bill No', 'Total Amount (INR)', 'PDF Link', 'Created By', 'Created At', 'Form JSON', 'Status']);
    await appendLogRow(GRN_CREATION_SHEET_ID, GRN_CREATION_LOG_TAB, [
      // Leading "'" forces the ISO date to stay literal text instead of being
      // reparsed into a locale-formatted date — same convention as ERP PO Log.
      nextGrNo, "'" + date, madeBy, prNo || '', vendorName, poNo || '', billNo || '', totalAmount ?? '', pdfLink || '', sessUser?.name || '', _timestampForSheet(),
      JSON.stringify({ date, madeBy, prNo, vendorName, poNo, billNo, billRecvDate, deptHead, comments, cgst, sgst, roundOff, items: cleanItems }),
      'Active',
    ]);

    const resultPayload = { success: true, grNumber: nextGrNo, subtotal, totalAmount, pdfLink };
    _mastersCache.delete('grn'); // so the next masters fetch shows the advanced next-number
    _rememberCreate(dupeKey, resultPayload);
    return res.json(resultPayload);
  } catch (e) { console.error('[grn-creation] failed:', e.message); return res.status(500).json({ error: e.message }); }
}));

// GET /api/grn-creation/list — recent GRNs created via the ERP, read straight
// from the "ERP GRN Log" tab (most recent first).
app.get('/api/grn-creation/list', requireAuth, async (req, res) => {
  try {
    const auth = getGoogleAuth();
    if (!auth) return res.status(500).json({ error: 'Google Sheets is not configured on this server' });
    const { google } = require('googleapis');
    const sheets = google.sheets({ version: 'v4', auth });
    const result = await sheets.spreadsheets.values.get({ spreadsheetId: GRN_CREATION_SHEET_ID, range: `'${GRN_CREATION_LOG_TAB}'!A2:M`, valueRenderOption: 'FORMATTED_VALUE' });
    const rows = (result.data.values || []).filter(r => r[0]).map(r => {
      let form = null;
      try { form = JSON.parse(r[11] || 'null'); } catch { form = null; }
      return {
        grNo: r[0] || '', date: _sheetDateToIso(r[1]), madeBy: r[2] || '', prNo: r[3] || '', vendorName: r[4] || '',
        poNo: r[5] || '', billNo: r[6] || '', total: r[7] || '', pdfLink: r[8] || '', createdBy: r[9] || '', createdAt: r[10] || '', form,
        status: r[12] || 'Active',
      };
    }).reverse();
    return res.json(rows.slice(0, 200));
  } catch (e) {
    // No GRN has been created via the ERP yet — the log tab doesn't exist.
    if (/unable to parse range/i.test(e.message || '')) return res.json([]);
    return res.status(500).json({ error: e.message });
  }
});

// GRN log has no Department column (see the header list a few lines up) —
// only "Made By"/"Created By" identify who raised it, so ownership below can
// only be checked against those, not a department.
async function _grnLogRow(grNo) {
  let rowIndex;
  try { rowIndex = await _findRowIndexByKey(GRN_CREATION_SHEET_ID, GRN_CREATION_LOG_TAB, grNo); }
  catch (e) { if (e.notFound) return null; throw e; }
  const { google } = require('googleapis');
  const sheets = google.sheets({ version: 'v4', auth: getGoogleAuth() });
  const got = await sheets.spreadsheets.values.get({ spreadsheetId: GRN_CREATION_SHEET_ID, range: `'${GRN_CREATION_LOG_TAB}'!A${rowIndex + 1}:M${rowIndex + 1}`, valueRenderOption: 'FORMATTED_VALUE' });
  const r = got.data.values?.[0] || [];
  return { grNo: r[0] || grNo, madeBy: r[2] || '', createdBy: r[9] || '', status: r[12] || 'Active' };
}

// PUT /api/grn-creation/cancel?grNo=... — marks that GRN's row Cancelled in
// "ERP GRN Log" (column M) instead of deleting it: the row stays for
// history/audit. The archived PDF in Drive and the GRN's own number are both
// untouched/not freed for reuse.
app.put('/api/grn-creation/cancel', requireAuth, async (req, res) => {
  try {
    const grNo = req.query.grNo;
    if (!grNo) return res.status(400).json({ error: 'grNo is required' });
    const row = await _grnLogRow(grNo);
    if (!row) { const e = new Error('Entry not found'); e.notFound = true; throw e; }
    // No department field on a GRN row — either name field (Made By or
    // Created By) may match the caller, in addition to Admin/HOD.
    if (!canManageDeptRow(req.session.user, null, row.createdBy) && !canManageDeptRow(req.session.user, null, row.madeBy)) {
      return res.status(403).json({ error: 'Only who raised this GRN (or an Admin/HOD) can cancel it' });
    }
    await _setLogRowStatus(GRN_CREATION_SHEET_ID, GRN_CREATION_LOG_TAB, grNo, 'M', 'Cancelled');
    return res.json({ success: true });
  } catch (e) { return res.status(e.notFound ? 404 : 500).json({ error: e.message }); }
});

// Owner-only — see SUPER_ADMIN_EMAIL.
app.delete('/api/grn-creation', requireAuth, requireSuperAdmin, async (req, res) => {
  try {
    const grNo = req.query.grNo;
    if (!grNo) return res.status(400).json({ error: 'grNo is required' });
    await _deleteLogRowByKey(GRN_CREATION_SHEET_ID, GRN_CREATION_LOG_TAB, grNo);
    return res.json({ success: true });
  } catch (e) { return res.status(e.notFound ? 404 : 500).json({ error: e.message }); }
});

// ── Proforma Invoice (PI) Creation — a brand-new, dedicated Google Sheet
// ("ERP - Proforma Invoice", created by scripts/create-pi-sheet.js) with the
// same "sheet IS the database" shape PO/PR/GRN use, but with one deliberate
// difference: this is a genuine TWO-STAGE record. A regular User creates the
// PI (buyer + items + qty — no price at all, not even accepted server-side).
// Later, whoever is granted the 'set_price' feature for this page (Admin/HOD
// always; a specific User only if explicitly granted via Users → Access tab)
// opens the SAME PI and fills in Rate/GST/Freight — this re-fills the
// template tab, regenerates the PDF, and updates the SAME log row in place
// (see _updateLogRowCells) rather than appending a new one. PO/PR/GRN never
// needed a true in-place edit — only a Status flip (Cancel) — so this is new.
const PI_CREATION_SHEET_ID = '1jWRILcYuJZh6EyxvOYz_Ol0z9X2X79RcDiKFV8x76XA';
const PI_CREATION_LOG_TAB = 'ERP PI Log';
const PI_TEMPLATE_TAB = 'Proforma Invoice';
const PI_PDF_DRIVE_FOLDER_ID = '1i693XlvXIlS8Ep1p4NJhkxolTCNE47qs';

// The PI is an EXPORT document — the company's real "Proforma Invoice / Order
// Confirmation Sheet (OCS)": letterhead, consignee + shipping blocks, an item
// table priced in C&F US$ (no GST/HSN — those belong to a domestic invoice),
// amount in words, boilerplate T&C and a two-sided acceptance signature.
//
// The layout (every row number, every cell, the boilerplate text) lives in
// backend/lib/pi-format.js, which scripts/rebuild-pi-sheet.js also reads when
// it paints the template tab. That shared module is why this cell map cannot
// drift from the sheet — unlike PO's map, which was reverse-engineered.
// Column L (Amount) and the totals row are live sheet formulas: cleared
// around, never written over.
const PI_FMT = require('./backend/lib/pi-format.js');
const PI_TEMPLATE = require('./backend/lib/pi-template.js');
const PI_RATES = require('./backend/lib/pi-rates.js');
const PI_NO_PREFIX = 'VTV';   // Vatva works — the real "VTV/052/25-26" series
const PI_LOG_HEADER = ['PI No', 'Date', 'Buyer', 'Total C&F (US$)', 'PDF Link', 'Created By', 'Created At', 'Priced By', 'Priced At', 'Form JSON', 'Status'];

// Indian financial year label for a PI date — "25-26" for 1 Apr 2025 through
// 31 Mar 2026. The printed number restarts every FY, so the sequence alone is
// not unique; "VTV/052/25-26" as a whole is, and that whole string is the log
// row's key.
function _piFyLabel(dateStr) {
  const d = new Date(dateStr);
  const dt = isNaN(d.getTime()) ? new Date() : d;
  const startYear = dt.getMonth() >= 3 ? dt.getFullYear() : dt.getFullYear() - 1;  // April = month 3
  return String(startYear % 100).padStart(2, '0') + '-' + String((startYear + 1) % 100).padStart(2, '0');
}

function _piNoFormat(seq, fy) {
  return `${PI_NO_PREFIX}/${String(seq).padStart(3, '0')}/${fy}`;
}

// Reads the sequence out of either the current "VTV/052/25-26" form or the
// legacy "PI052" one the old domestic template used, so numbering keeps
// climbing across the format change instead of restarting at 1 mid-year.
// Current-form numbers only count toward their OWN financial year.
// A revision shares its parent's sequence — "VTV/052/25-26 R1" is still PI 52,
// so it must neither push the next new PI to 53 twice nor be read as a number
// of its own.
function _piSeqOf(raw, fy) {
  const s = String(raw ?? '').trim();
  const m = /^[A-Za-z]+\/(\d+)\/(\d{2}-\d{2})(?:\s+R\d+)?$/i.exec(s);
  if (m) return m[2] === fy ? parseInt(m[1], 10) : 0;
  const legacy = parseInt(s.replace(/^[A-Za-z]+/, ''), 10);
  return isNaN(legacy) ? 0 : legacy;
}

// A buyer who asks for changes gets the SAME PI amended, not a second
// unrelated offer — so a revision keeps the number and adds R1, R2, …
// ("VTV/052/25-26 R1"). The parent row is marked Superseded and keeps its own
// PDF, so what was originally offered stays provable.
const _PI_REV_RE = /^(.*?)\s+R(\d+)$/i;
function _piBaseNo(piNo) {
  const m = _PI_REV_RE.exec(String(piNo ?? '').trim());
  return m ? m[1].trim() : String(piNo ?? '').trim();
}
function _piRevNo(piNo) {
  const m = _PI_REV_RE.exec(String(piNo ?? '').trim());
  return m ? parseInt(m[2], 10) : 0;
}

// dd.mm.yyyy, the form the buyer's copy has always used. Written as text (see
// the leading apostrophe at the call site) so Sheets doesn't re-interpret it
// against the spreadsheet's own locale.
function _piDisplayDate(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || '').trim());
  return m ? `${m[3]}.${m[2]}.${m[1]}` : String(dateStr || '');
}

/* ── amount in words (US$) ─────────────────────────────────────────────
   International scale (thousand / million / billion), NOT the lakh-crore
   scale the rest of this app uses for INR — this line is read by the
   overseas buyer. */
const _PI_ONES = ['', 'ONE', 'TWO', 'THREE', 'FOUR', 'FIVE', 'SIX', 'SEVEN', 'EIGHT', 'NINE', 'TEN',
  'ELEVEN', 'TWELVE', 'THIRTEEN', 'FOURTEEN', 'FIFTEEN', 'SIXTEEN', 'SEVENTEEN', 'EIGHTEEN', 'NINETEEN'];
const _PI_TENS = ['', '', 'TWENTY', 'THIRTY', 'FORTY', 'FIFTY', 'SIXTY', 'SEVENTY', 'EIGHTY', 'NINETY'];

function _piWordsUnder1000(n) {
  const parts = [];
  if (n >= 100) { parts.push(_PI_ONES[Math.floor(n / 100)], 'HUNDRED'); n %= 100; }
  if (n >= 20) { parts.push(_PI_TENS[Math.floor(n / 10)]); n %= 10; }
  if (n > 0) parts.push(_PI_ONES[n]);
  return parts.join(' ');
}

function _piWordsInt(n) {
  n = Math.floor(Math.abs(n));
  if (n === 0) return 'ZERO';
  const scales = [[1e9, 'BILLION'], [1e6, 'MILLION'], [1e3, 'THOUSAND']];
  const parts = [];
  for (const [value, name] of scales) {
    if (n >= value) { parts.push(_piWordsUnder1000(Math.floor(n / value)), name); n %= value; }
  }
  if (n > 0) parts.push(_piWordsUnder1000(n));
  return parts.join(' ');
}

function _piAmountInWords(amount, labels) {
  const L = labels || PI_FMT.priceLabels();
  const n = Math.round((Number(amount) || 0) * 100) / 100;
  const whole = Math.floor(n);
  const cents = Math.round((n - whole) * 100);
  let s = '(' + L.type + ' ' + L.words + ' ' + _piWordsInt(whole);
  if (cents > 0) s += ' AND ' + _piWordsInt(cents) + ' ' + L.subunit;
  return s + ' ONLY)';
}

// `fy` scopes the "next number" lookup to one financial year (see _piSeqOf).
// Also reports which layout version the template tab was last painted to, so
// the caller can bring it up to date before filling it (see _ensurePiTemplate).
async function _piSheetMeta(fy) {
  const auth = getGoogleAuth();
  const { google } = require('googleapis');
  const sheets = google.sheets({ version: 'v4', auth });
  const meta = await sheets.spreadsheets.get({ spreadsheetId: PI_CREATION_SHEET_ID, fields: 'sheets(properties(title,sheetId),developerMetadata)' });
  const tpl = meta.data.sheets.find(s => s.properties.title === PI_TEMPLATE_TAB);
  let maxSeq = 0;
  try {
    // Retry + rethrow on anything but "tab doesn't exist yet", same as
    // _poSheetMeta/_prSheetMeta/_grnSheetMeta — a swallowed quota/network
    // error here must not let numbering silently fall back to maxSeq=0, or
    // the next PI is issued with a number already in use (this is the exact
    // failure mode that produced two PR206s on 2026-09-02, before those
    // three were patched; PI numbering had not been).
    const logRes = await _sheetsReadWithRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: PI_CREATION_SHEET_ID, range: `'${PI_CREATION_LOG_TAB}'!A2:A`, valueRenderOption: 'FORMATTED_VALUE' }));
    for (const row of (logRes.data.values || [])) maxSeq = Math.max(maxSeq, _piSeqOf(row[0], fy));
  } catch (e) {
    if (!/unable to parse range/i.test(e.message || '')) {
      console.error('[proforma-invoice] log read for numbering failed:', e.message);
      throw new Error('Could not read the PI log to assign the next PI number — please try again in a minute. (' + e.message + ')');
    }
  }
  return {
    nextSeq: maxSeq + 1,
    templateSheetId: tpl ? tpl.properties.sheetId : 0,
    templateVersion: tpl ? PI_TEMPLATE.readTemplateVersion(tpl) : 0,
  };
}

// The template tab is painted by backend/lib/pi-template.js, and used to be
// painted only when someone remembered to run scripts/rebuild-pi-sheet.js
// after a layout change — which is how the live PI kept printing "Regd
// Address same as admin office", with no logo and a 30-row cap, long after
// pi-format.js said otherwise. Now every fill first checks the version the
// tab was painted to (stamped on it as developer metadata) against
// PI_FMT.TEMPLATE_VERSION and repaints when they differ. Runs inside the
// 'pi' sheet lock the callers already hold, so no fill can land mid-repaint.
async function _ensurePiTemplate(sheets, meta) {
  if (!meta || meta.templateSheetId == null) return;
  if (meta.templateVersion === PI_FMT.TEMPLATE_VERSION) return;
  console.log(`[proforma-invoice] template tab is on layout v${meta.templateVersion}, repainting to v${PI_FMT.TEMPLATE_VERSION}…`);
  await PI_TEMPLATE.paintPiTemplate(sheets, PI_CREATION_SHEET_ID, meta.templateSheetId, PI_TEMPLATE_TAB, (m) => console.log('[proforma-invoice]' + m));
  meta.templateVersion = PI_FMT.TEMPLATE_VERSION;
}

// Fills the (single, shared) template tab — used identically by create (rate
// left blank) and price-add (rate filled in), always as a FULL rewrite of the
// current PI, never a partial patch, since the tab only ever reflects the most
// recent write. Every mapped cell is written even when blank: a leftover value
// from the previous PI would otherwise print on this one.
// Opens the PI's row in the export team's follow-up tracker. Deliberately
// isolated from the PI write itself: the tracker is a separate workbook owned
// by another team, and it going down must never cost someone the PI they just
// filled in — the caller logs and carries on.
// First row of a tracker with nothing in any of its key columns. Scanning
// beats values.append here — five rows of WHO/HOW/WHEN process notes above the
// header row confuse append's idea of where the table starts. `keyOffsets` are
// indexes into the scanned block, which always starts at the timestamp column.
async function _firstFreeFmsRow(sheets, tracker, lastKeyCol, keyOffsets) {
  const used = await sheets.spreadsheets.values.get({
    spreadsheetId: tracker.spreadsheetId,
    range: `'${tracker.tab}'!${tracker.cols.timestamp}${tracker.firstDataRow}:${lastKeyCol}5000`,
    valueRenderOption: 'FORMATTED_VALUE',
  });
  const rows = used.data.values || [];
  let offset = rows.findIndex(r => keyOffsets.every(i => !String(r?.[i] ?? '').trim()));
  if (offset === -1) offset = rows.length;
  return tracker.firstDataRow + offset;
}

async function _appendPiFmsRow(sheets, entry) {
  const T = PI_FMT.FMS_TRACKER;
  const C = T.cols;
  const row = await _firstFreeFmsRow(sheets, T, C.piNo, [0, 1]);

  await sheets.spreadsheets.values.update({
    spreadsheetId: T.spreadsheetId,
    range: `'${T.tab}'!${C.timestamp}${row}:${C.piPdf}${row}`,
    valueInputOption: 'USER_ENTERED',
    requestBody: {
      values: [[
        _timestampForSheet(),
        "'" + entry.piNo,           // "VTV/052/25-26" — text, never a fraction
        entry.assignedTo || '',
        entry.customerName || '',
        entry.quantity || '',
        entry.targetDate || '',
        entry.pdfLink || '',
      ]],
    },
  });
  await _ensureFmsPlannedFormula(sheets, T, row);
  return row;
}

// The "Add Pricing" step's PLANNED cell is a WORKDAY formula off the row's
// timestamp that the tracker's owner drags down the sheet by hand. Rows the
// drag never reached have no planned date, and the FMS only counts a row as
// pending when PLANNED is filled — so the PI never showed on the pricer's
// panel ("PI gets created and goes to draft, doesn't come to me"). Rows 8 and
// 9 of the live tracker were exactly that.
//
// So: if the cell is empty, copy the formula from the nearest row above that
// has one, re-pointed at this row. Nothing else is touched — a cell already
// holding anything (a formula, a typed date, a note) is left as it is, and a
// tracker with no such formula anywhere above stays as the team keeps it.
// Never fatal: the PI and its row are already saved by this point.
async function _ensureFmsPlannedFormula(sheets, T, row) {
  const col = T.cols.pricingPlanned;
  if (!col || row <= T.firstDataRow) return;
  try {
    const res = await sheets.spreadsheets.values.get({
      spreadsheetId: T.spreadsheetId,
      range: `'${T.tab}'!${col}${T.firstDataRow}:${col}${row}`,
      valueRenderOption: 'FORMULA',
    });
    const cells = res.data.values || [];
    const own = String(cells[row - T.firstDataRow]?.[0] ?? '').trim();
    if (own) return;
    let srcRow = 0, srcFormula = '';
    for (let r = row - 1; r >= T.firstDataRow; r--) {
      const v = String(cells[r - T.firstDataRow]?.[0] ?? '').trim();
      if (v.startsWith('=')) { srcRow = r; srcFormula = v; break; }
    }
    if (!srcRow) return;
    // "A7" -> "A<row>" for every reference that pointed at the source row;
    // absolute rows ("H$5", the step's WHEN cell) and whole-column ranges
    // ("Holidays!A:A") carry no such reference and come through untouched.
    const formula = srcFormula.replace(/(\$?[A-Z]{1,3})(\d+)\b/g, (m, c, r) => (Number(r) === srcRow ? c + row : m));
    await sheets.spreadsheets.values.update({
      spreadsheetId: T.spreadsheetId,
      range: `'${T.tab}'!${col}${row}`,
      valueInputOption: 'USER_ENTERED',
      requestBody: { values: [[formula]] },
    });
    console.log(`[proforma-invoice] tracker row ${row} had no planned pricing date — copied the formula down from row ${srcRow}`);
  } catch (e) {
    console.error('[proforma-invoice] could not check the tracker planned-date cell:', e.message);
  }
}

// Opens the order's row in the workbook's second flow, "Order to dispatch".
// Same isolation as the PI's own tracker row: a tracker that is down must
// never cost someone the Order Sheet they just raised, so the caller logs and
// carries on.
//
// Written as two ranges so the columns between them survive — see the note on
// OS_FMT.FMS_TRACKER.cols for what lives there.
async function _appendOrderFmsRow(sheets, entry) {
  const T = OS_FMT.FMS_TRACKER;
  const C = T.cols;
  const row = await _firstFreeFmsRow(sheets, T, C.orderNo, [0, 3]);

  await sheets.spreadsheets.values.batchUpdate({
    spreadsheetId: T.spreadsheetId,
    requestBody: {
      valueInputOption: 'USER_ENTERED',
      data: [
        {
          range: `'${T.tab}'!${C.timestamp}${row}:${C.dueDate}${row}`,
          values: [[
            _timestampForSheet(),
            entry.customerName || '',
            entry.location || '',
            "'" + entry.orderNo,      // "VTV/ORD/001/26-27" — text, never a fraction
            entry.advanceDate || '',
            entry.dueDate || '',
          ]],
        },
        {
          range: `'${T.tab}'!${C.orderPdf}${row}:${C.piPdf}${row}`,
          values: [[entry.orderPdfLink || '', entry.piPdfLink || '']],
        },
      ],
    },
  });
  return row;
}

// A product photo URL becomes an =IMAGE() formula. Anything that isn't a bare
// http(s) URL is dropped rather than interpolated — the value goes into the
// sheet unescaped, so a stray quote would otherwise rewrite the formula.
function _piPhotoFormula(url) {
  const u = String(url || '').trim();
  if (!/^https?:\/\/[^"\s]+$/i.test(u)) return '';
  return `=IMAGE("${u}", 1)`;
}

// One item in four sizes is four lines but one product, and the buyer should
// see its picture once, not four times down the column. The product master
// backs this up: every one of the 85 multi-size items in fetch_product carries
// a single image URL across all of its size rows.
//
// So consecutive lines that are the same item AND the same photo become one
// photo group: the picture is written into the group's first row and the Photo
// cells are merged down it. Both halves of the key matter — matching on the
// photo alone would fuse two different products that happen to share a stock
// image, and on the name alone would hide a genuinely different picture. A
// line with no photo is always its own group, so nothing changes for those.
function _piPhotoGroups(items) {
  const groups = [];
  items.forEach((it, i) => {
    const photo = String(it.imageUrl || '').trim();
    const name = String(it.itemName || '').trim().toLowerCase();
    const prev = groups[groups.length - 1];
    if (prev && photo && prev.photo === photo && prev.name === name) { prev.count++; return; }
    groups.push({ start: i, count: 1, photo, name });
  });
  return groups;
}

// 'A' -> 0, 'N' -> 13. The PI's columns are all single letters, but the loop
// costs nothing and stops this being a trap if the table ever reaches AA.
function _piColIndex(letter) {
  return String(letter).toUpperCase().split('').reduce((n, ch) => n * 26 + (ch.charCodeAt(0) - 64), 0) - 1;
}

// Sheets reads a leading =, +, - or @ as the start of a formula, so a buyer
// contact like "+966 50 123 4567" lands on the printed page as #ERROR!.
// Anything written as text goes through here first; the apostrophe is a
// display-time marker Sheets strips, so the cell still reads back clean.
// Numbers are passed straight through — quoting them would make the sheet
// hold text where the totals row expects a figure to sum.
function _sheetText(v) {
  if (v == null) return '';
  if (typeof v === 'number') return v;
  const str = String(v);
  return /^[=+@-]/.test(str) ? "'" + str : str;
}

async function _fillPiTemplate(sheets, form, templateSheetId) {
  const tab = PI_TEMPLATE_TAB;
  const { LAYOUT: L, CELLS: C, ITEMS: IT, DEFAULTS: D } = PI_FMT;
  const items = form.items || [];

  // Two ranges, not one: the Amount column holds a per-row formula written
  // once by scripts/rebuild-pi-sheet.js, and clearing over it destroys it.
  await sheets.spreadsheets.values.batchClear({
    spreadsheetId: PI_CREATION_SHEET_ID,
    requestBody: { ranges: IT.clearRanges.map(([a, b]) => `'${tab}'!${a}${L.itemsFirstRow}:${b}${L.itemsLastRow}`) },
  });

  // Photo merges left behind by the PREVIOUS PI have to go before anything is
  // written: a value aimed at a cell swallowed by a merge never lands. Safe to
  // fire unconditionally — unmerging a range that holds no merges is a no-op,
  // and the template's other 54 merges are all outside this column.
  const canGroupPhotos = templateSheetId != null;
  const photoColIdx = _piColIndex(IT.photoCol);
  const itemRowsRange = {
    sheetId: templateSheetId,
    startRowIndex: L.itemsFirstRow - 1, endRowIndex: L.itemsLastRow,
    startColumnIndex: photoColIdx, endColumnIndex: photoColIdx + 1,
  };
  if (canGroupPhotos) {
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId: PI_CREATION_SHEET_ID,
      requestBody: { requests: [{ unmergeCells: { range: itemRowsRange } }] },
    });
  }

  const capacity = L.itemsLastRow - L.itemsFirstRow + 1;
  const photoGroups = _piPhotoGroups(items.slice(0, capacity));
  // Without a sheet id there is nothing to merge into, so every line keeps its
  // own picture rather than losing three of four.
  const photoRows = new Set(canGroupPhotos ? photoGroups.map(g => g.start) : items.map((_, i) => i));

  const data = [];
  const putRaw = (a1, value) => data.push({ range: `'${tab}'!${a1}`, values: [[value ?? '']] });
  const put = (a1, value) => putRaw(a1, _sheetText(value));
  const putText = (a1, value) => putRaw(a1, value ? "'" + value : '');   // force text, never a parsed date/number

  putText(C.piNo, form.piNo);
  putText(C.date, _piDisplayDate(form.date));
  put(C.orderNo, form.orderNo);
  put(C.paymentTerms, form.paymentTerms);
  put(C.portOfLoading, form.portOfLoading);
  put(C.portOfDischarge, form.portOfDischarge);
  put(C.placeOfDelivery, form.placeOfDelivery);
  put(C.countryOfOrigin, form.countryOfOrigin);
  put(C.buyerName, form.buyerName);
  put(C.buyerTrn, form.buyerTrn);
  put(C.buyerAddress1, form.buyerAddress1);
  put(C.buyerAddress2, form.buyerAddress2);
  put(C.buyerContact, form.buyerContact);
  put(C.shipmentNote, form.shipmentNote);
  put(C.validityNote, PI_FMT.validityNote(form.validity));
  put(C.bankNote, D.bankNote);
  put(C.confirmLine, D.confirmLine);
  // Gulf buyers require the non-Israeli-origin declaration; everyone else
  // gets a blank line rather than an irrelevant one.
  put(C.declaration, form.includeDeclaration === false ? '' : D.declaration);
  put(C.acceptedBy, form.buyerName ? 'I Accept & By,   For, ' + form.buyerName : 'I Accept & By,');

  const terms = Array.isArray(form.terms) && form.terms.length ? form.terms : D.terms;
  for (let r = L.termsFirstRow; r <= L.termsLastRow; r++) put(`A${r}`, terms[r - L.termsFirstRow] || '');

  // The three money labels, rewritten from this PI's own price basis and
  // currency. The template is painted with the defaults, so a PI that has not
  // been priced yet (and every PI raised before these were selectable) reads
  // exactly as it always did.
  const money = PI_FMT.priceLabels(form.priceType, form.currency, form.rateBasis);
  put(`${IT.fields.rate}${L.itemHeaderRow}`, money.rateHeader);
  put(`${IT.amountCol}${L.itemHeaderRow}`, money.amountHeader);
  put(`${L.totalCapFirst}${L.wordsRow}`, money.totalCaption);

  // Extra Charges / Special Discount — whole-PI, set on the Add Price screen
  // (see the PUT /price route, which composes these two onto pricedForm).
  // Always written, even for a Draft PI that has never been priced — this is
  // a full rewrite of the tab like every other cell here, so leaving these
  // out would only ever ERASE a previous PI's figures, not simply skip them.
  put(C.extraChargesLabel, form.extraChargesLabel || 'Extra Charges');
  put(C.extraChargesAmount, form.extraChargesAmount || 0);
  put(C.discountLabel, form.discountLabel || 'Special Discount');
  put(C.discountAmount, form.discountAmount || 0);

  items.forEach((it, i) => {
    const row = L.itemsFirstRow + i;
    if (row > L.itemsLastRow) return;   // beyond template capacity — see the cap enforced in POST
    put(`${IT.srNoCol}${row}`, i + 1);
    Object.entries(IT.fields).forEach(([field, col]) => put(`${col}${row}`, it[field]));
    put(`${IT.remarksCol}${row}`, it.remarks);
    // The product photo is a formula, not a value — Sheets has no way to place
    // a real image in a cell through the API. See LETTERHEAD.logoUrl for why
    // this resolves at all from a service account. An item with no photo gets
    // a blank cell rather than a broken =IMAGE(), and so does every line after
    // the first of a photo group — the merge below spreads the first one's
    // picture over all of them.
    putRaw(`${IT.photoCol}${row}`, photoRows.has(i) ? _piPhotoFormula(it.imageUrl) : '');
  });

  await sheets.spreadsheets.values.batchUpdate({ spreadsheetId: PI_CREATION_SHEET_ID, requestBody: { valueInputOption: 'USER_ENTERED', data } });

  // The template carries 30 item rows; a 1-item PI would otherwise print 29
  // empty ones and push the totals onto a second page. Hidden rows are left
  // out of the PDF export, so collapse the unused tail and re-show whatever
  // the previous PI had hidden.
  if (templateSheetId != null) {
    const firstIdx = L.itemsFirstRow - 1;
    const endIdx = L.itemsLastRow;
    const usedEnd = Math.min(firstIdx + Math.max(items.length, 1), endIdx);
    const rowRange = (startIndex, endIndex, hidden) => ({
      updateDimensionProperties: {
        range: { sheetId: templateSheetId, dimension: 'ROWS', startIndex, endIndex },
        properties: { hiddenByUser: hidden }, fields: 'hiddenByUser',
      },
    });
    const requests = [rowRange(firstIdx, usedEnd, false)];
    if (usedEnd < endIdx) requests.push(rowRange(usedEnd, endIdx, true));
    // Every used line gets the SAME height: sizing each row to its own content
    // left a merged pair sitting squashed beside full-height single lines, and
    // the table has to read as one block. A PI whose items carry no picture at
    // all still gets the compact height — there is nothing to make room for.
    //
    // A group's photo cell ends up taller than one row (2 sizes = 2x), but the
    // picture does not grow to match: the Photo column is 72px wide and
    // =IMAGE(url, 1) keeps the aspect ratio, so the image is width-limited and
    // simply centres in the taller cell.
    const rowPx = photoGroups.some(g => g.photo) ? L.itemRowHeightWithPhoto : L.itemRowHeight;
    const heights = items.slice(0, endIdx - firstIdx).map(() => rowPx);
    heights.forEach((px, i) => {
      requests.push({
        updateDimensionProperties: {
          range: { sheetId: templateSheetId, dimension: 'ROWS', startIndex: firstIdx + i, endIndex: firstIdx + i + 1 },
          properties: { pixelSize: px },
          fields: 'pixelSize',
        },
      });
    });

    // Working columns the buyer's copy leaves out (Total Weight). Re-applied
    // on every fill rather than baked into the template, so re-running
    // scripts/rebuild-pi-sheet.js cannot quietly put them back on the PDF.
    // A PI priced per Kg prints Total Weight — the rate is read against it.
    const perKg = PI_FMT.rateBasisOf(form) === 'kg';
    (IT.printHiddenCols || []).forEach(col => {
      const idx = _piColIndex(col);
      requests.push({
        updateDimensionProperties: {
          range: { sheetId: templateSheetId, dimension: 'COLUMNS', startIndex: idx, endIndex: idx + 1 },
          properties: { hiddenByUser: !(perKg && col === IT.fields.weight) }, fields: 'hiddenByUser',
        },
      });
    });

    // One Photo cell per product, spanning that product's size lines.
    photoGroups.forEach(g => {
      if (g.count < 2) return;
      requests.push({
        mergeCells: {
          range: {
            sheetId: templateSheetId,
            startRowIndex: firstIdx + g.start, endRowIndex: firstIdx + g.start + g.count,
            startColumnIndex: photoColIdx, endColumnIndex: photoColIdx + 1,
          },
          mergeType: 'MERGE_ALL',
        },
      });
    });
    await sheets.spreadsheets.batchUpdate({ spreadsheetId: PI_CREATION_SHEET_ID, requestBody: { requests } });
  }
}

// Shared post-write step for both create and price-add: wait for the sheet's
// formulas to settle, read back the computed Total, stamp the amount in words
// (which can only be built once that Total exists), then export + upload the
// PDF. Never lets a Drive/export hiccup block the actual data write.
async function _finishPiSubmission(sheets, piNoFormatted, templateSheetId, labels, itemCount) {
  await _sleep(2000);
  let totalAmount = null;
  try {
    // Grand Total, not the raw item total — see PI_FMT.GRAND_TOTAL_CELL. At
    // create time (no Extra Charges/Special Discount yet) the two are the
    // same figure; once priced, this is the adjusted one.
    const totalRes = await sheets.spreadsheets.values.get({ spreadsheetId: PI_CREATION_SHEET_ID, range: `'${PI_TEMPLATE_TAB}'!${PI_FMT.GRAND_TOTAL_CELL}`, valueRenderOption: 'UNFORMATTED_VALUE' });
    totalAmount = totalRes.data.values?.[0]?.[0] ?? null;
  } catch (e) { console.error('[proforma-invoice] total read-back failed:', e.message); }
  try {
    await sheets.spreadsheets.values.update({
      spreadsheetId: PI_CREATION_SHEET_ID,
      range: `'${PI_TEMPLATE_TAB}'!${PI_FMT.CELLS.amountInWords}`,
      valueInputOption: 'RAW',
      requestBody: { values: [[totalAmount ? _piAmountInWords(totalAmount, labels) : '']] },
    });
    await _sleep(600);
  } catch (e) { console.error('[proforma-invoice] amount-in-words write failed:', e.message); }
  let pdfLink = null;
  try {
    // Portrait, like every other document this app prints. The 14-column table
    // is wider than an A4 portrait page, but scale=4 ("fit to page") shrinks it
    // to fit, and it costs almost nothing: landscape was ALREADY being scaled
    // to 73.7% because the invoice is taller than a landscape page is deep, so
    // portrait's 68.3% is only ~7% smaller on the page — and it fills the sheet
    // rather than leaving a deep band of white below the signatures.
    //
    // Only up to a point, though: fit-to-page would squeeze a 60-line PI onto
    // one sheet at a size nobody can read. Past onePageItemRows the export
    // fits to WIDTH instead and runs on to as many pages as it needs.
    const onePage = !(itemCount > PI_FMT.LAYOUT.onePageItemRows);
    const pdfBuffer = await _exportSheetTabPdf(PI_CREATION_SHEET_ID, templateSheetId, {
      c1: 0, c2: PI_FMT.LAYOUT.colCount, r1: 0, r2: PI_FMT.LAYOUT.lastRow, portrait: true, ...(onePage ? { scale: 4 } : {}),
    });
    // "VTV/052/25-26" has slashes in it — a Drive filename must not.
    pdfLink = await safeUploadPdfToDrive(pdfBuffer, `${piNoFormatted.replace(/\//g, '-')} - Proforma Invoice.pdf`, PI_PDF_DRIVE_FOLDER_ID);
  } catch (e) { console.error('[proforma-invoice] PDF export failed:', e.message); }
  return { totalAmount, pdfLink };
}

// The consignee master behind the create form's Consignee Name typeahead —
// the export team's own fetch_consignee tab (see CONSIGNEE_SOURCE in
// backend/lib/pi-format.js). This app has no Buyer/Customer master of its own,
// and every one of these buyers' address, phone, ports and place of delivery
// was otherwise re-keyed by hand off an older PI.
let _piConsigneeCache = null; // { at, rows }
const PI_CONSIGNEE_TTL_MS = 10 * 60 * 1000;

// "M/s. Al Jabr. Est." and "AL JABR EST." are one buyer to a human, and to the
// merge below — only letters and digits are compared.
function _piConsigneeKey(name) {
  return String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

// The sheet keeps an address on one line; the PI prints it on two (A9 and A10,
// each merged A:G, ~90 characters at 9pt). Only long addresses are split, and
// at the comma nearest the middle so the two lines come out even.
function _piSplitAddress(address) {
  const addr = String(address || '').trim();
  if (addr.length <= 70) return [addr, ''];
  const mid = addr.length / 2;
  let cut = -1;
  for (let i = 0; i < addr.length; i++) {
    if (addr[i] === ',' && (cut < 0 || Math.abs(i - mid) < Math.abs(cut - mid))) cut = i;
  }
  if (cut < 0) return [addr, ''];
  return [addr.slice(0, cut).trim(), addr.slice(cut + 1).trim()];
}

async function _loadPiConsigneeMaster() {
  if (_piConsigneeCache && (Date.now() - _piConsigneeCache.at) < PI_CONSIGNEE_TTL_MS) return _piConsigneeCache.rows;
  const auth = getGoogleAuth();
  if (!auth) return [];
  const { google } = require('googleapis');
  const sheets = google.sheets({ version: 'v4', auth });
  const src = PI_FMT.CONSIGNEE_SOURCE;
  const result = await sheets.spreadsheets.values.get({
    spreadsheetId: src.spreadsheetId,
    range: `'${src.tab}'!${src.range}`,
    valueRenderOption: 'FORMATTED_VALUE',
  });
  const values = result.data.values || [];
  const cell = (r, i) => String((r && r[i]) || '').trim();

  // Two blocks, merged by name — see CONSIGNEE_SOURCE. A blank cell never
  // overwrites a filled one, so the older right-hand block keeps supplying
  // contact/email for names whose left-hand row has none.
  const byKey = new Map();
  const upsert = (name, fields) => {
    const key = _piConsigneeKey(name);
    if (!key) return;
    const rec = byKey.get(key) || { name, address: '', contact: '', email: '', placeOfDelivery: '', portOfLoading: '', portOfDischarge: '', paymentTerms: '' };
    rec.name = name; // the left block runs second, so its spelling is the one kept
    for (const f of Object.keys(fields)) if (fields[f]) rec[f] = fields[f];
    byKey.set(key, rec);
  };
  const R = src.right, L = src.left;
  for (const row of values) {
    upsert(cell(row, R.name), {
      address: cell(row, R.address), contact: cell(row, R.contact), email: cell(row, R.email),
      placeOfDelivery: cell(row, R.placeOfDelivery), portOfLoading: cell(row, R.portOfLoading), portOfDischarge: cell(row, R.portOfDischarge),
    });
  }
  for (const row of values) {
    upsert(cell(row, L.name), {
      address: cell(row, L.address), paymentTerms: cell(row, L.paymentTerms),
      placeOfDelivery: cell(row, L.placeOfDelivery), portOfLoading: cell(row, L.portOfLoading), portOfDischarge: cell(row, L.portOfDischarge),
    });
  }

  // Shaped to the create form's fields, so picking a name is a straight
  // field-for-field fill on the client.
  const rows = [...byKey.values()].map(r => {
    const [address1, address2] = _piSplitAddress(r.address);
    return {
      name: r.name,
      address1, address2,
      contact: [r.contact, r.email].filter(Boolean).join(' | '),
      paymentTerms: r.paymentTerms,
      portOfLoading: r.portOfLoading,
      portOfDischarge: r.portOfDischarge,
      placeOfDelivery: r.placeOfDelivery,
    };
  }).sort((a, b) => a.name.localeCompare(b.name));

  _piConsigneeCache = { at: Date.now(), rows };
  return rows;
}

// The PI's three shipping fields are picked from a list rather than typed.
// The sheet already carries DAMMAN beside DAMMAM, JADDAH beside JEDDAH and
// JABEL ALI beside JEBEL ALI — every hand-typed PI is another chance to add a
// fourth spelling, and the consignee master is keyed on these values.
//
// Options are whatever the master already uses, most-used first (MUNDRA,
// RIYADH and DAMMAM alone cover most PIs) and the long tail alphabetical.
function _piShippingOptions(rows) {
  const pick = (field) => {
    const counts = new Map();
    for (const r of rows) {
      const v = String(r[field] || '').trim();
      if (v) counts.set(v, (counts.get(v) || 0) + 1);
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([v]) => v);
  };
  return {
    // Not from the master: the company ships out of three ports, and the
    // master's own column spelled two of them four ways (NHAVASHEVA, NSICT,
    // JNPT, GTI). The buyer's list wins here.
    portOfLoading: PI_FMT.DEFAULTS.portOfLoadingOptions.slice(),
    portOfDischarge: pick('portOfDischarge'),
    placeOfDelivery: pick('placeOfDelivery'),
  };
}

// ── Export Documentation (page: export-documentation) ───────────────────────
// One record per export shipment. The team fills only the Custom Invoice form;
// the Packing List, Annexure, DBK Declaration and VGM sheet are generated from
// that one record in the browser (public/js/pages/export-docs.js), so the API
// is a plain CRUD over export_shipments with the form stored as JSON.

app.get('/api/export-docs', requireAuth, async (req, res) => {
  try {
    await ensureSchema();
    const rows = await q('SELECT * FROM export_shipments ORDER BY created_at DESC', []);
    return res.json({ rows });
  } catch (e) {
    console.error('[export-docs] list failed:', e.message);
    return res.status(500).json({ error: e.message });
  }
});

app.post('/api/export-docs', requireAuth, async (req, res) => {
  try {
    await ensureSchema();
    const allowed = await userCanUseFeature(req.session.user, 'export-documentation', 'add');
    if (!allowed) return res.status(403).json({ error: 'You do not have permission to create export documentation' });
    const { invoiceNo, invoiceDate, consigneeName, data } = req.body || {};
    if (!invoiceNo || !invoiceDate) return res.status(400).json({ error: 'Invoice No. and Invoice Date are required' });
    if (!data || typeof data !== 'object') return res.status(400).json({ error: 'Shipment data missing' });
    const id = 'ED' + Date.now().toString(36).toUpperCase();
    await pool.query(
      'INSERT INTO export_shipments (id,invoice_no,invoice_date,consignee_name,data,created_by) VALUES ($1,$2,$3,$4,$5,$6)',
      [id, String(invoiceNo).trim(), String(invoiceDate).trim(), String(consigneeName || '').trim(), JSON.stringify(data), req.session.user.name || '']
    );
    return res.status(201).json({ id });
  } catch (e) {
    console.error('[export-docs] create failed:', e.message);
    return res.status(500).json({ error: e.message });
  }
});

app.put('/api/export-docs/:id', requireAuth, async (req, res) => {
  try {
    await ensureSchema();
    const allowed = await userCanUseFeature(req.session.user, 'export-documentation', 'add');
    if (!allowed) return res.status(403).json({ error: 'You do not have permission to edit export documentation' });
    const { invoiceNo, invoiceDate, consigneeName, data } = req.body || {};
    if (!invoiceNo || !invoiceDate) return res.status(400).json({ error: 'Invoice No. and Invoice Date are required' });
    if (!data || typeof data !== 'object') return res.status(400).json({ error: 'Shipment data missing' });
    const rows = await q('SELECT id FROM export_shipments WHERE id=$1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Shipment not found' });
    await pool.query(
      'UPDATE export_shipments SET invoice_no=$1, invoice_date=$2, consignee_name=$3, data=$4, updated_at=NOW() WHERE id=$5',
      [String(invoiceNo).trim(), String(invoiceDate).trim(), String(consigneeName || '').trim(), JSON.stringify(data), req.params.id]
    );
    return res.json({ success: true });
  } catch (e) {
    console.error('[export-docs] update failed:', e.message);
    return res.status(500).json({ error: e.message });
  }
});

// ── Export Documentation → Drive ─────────────────────────────────────────────
// The browser generates each document as a real PDF and posts it here one at a
// time; the server files them under Export Documents/<invoice no>/ on the same
// Shared Drive as the PR/PO/GRN PDFs (a service account has no storage quota of
// its own, so a plain "My Drive" folder rejects every upload). Re-posting a
// name OVERWRITES the existing file, so regenerating a shipment's documents
// never litters the folder with duplicates.
const EXPORT_DOCS_DRIVE_FOLDER_NAME = 'Export Documents';
let _exportDocsDriveFolderId = null;

async function ensureExportDocsDriveFolder(drive) {
  if (_exportDocsDriveFolderId) return _exportDocsDriveFolderId;
  const override = process.env.EXPORT_DOCS_DRIVE_FOLDER_ID?.trim();
  if (override) { _exportDocsDriveFolderId = override; return _exportDocsDriveFolderId; }
  const found = await drive.files.list({
    q: `name = '${EXPORT_DOCS_DRIVE_FOLDER_NAME}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`,
    corpora: 'drive', driveId: PHOTO_SHARED_DRIVE_ID,
    includeItemsFromAllDrives: true, supportsAllDrives: true,
    fields: 'files(id,name)', pageSize: 1,
  });
  if (found.data.files?.length) { _exportDocsDriveFolderId = found.data.files[0].id; return _exportDocsDriveFolderId; }
  const created = await drive.files.create({
    requestBody: { name: EXPORT_DOCS_DRIVE_FOLDER_NAME, mimeType: 'application/vnd.google-apps.folder', parents: [PHOTO_SHARED_DRIVE_ID] },
    fields: 'id', supportsAllDrives: true,
  });
  _exportDocsDriveFolderId = created.data.id;
  console.log('[export-docs] created Drive folder', EXPORT_DOCS_DRIVE_FOLDER_NAME, _exportDocsDriveFolderId);
  return _exportDocsDriveFolderId;
}

// Names go into Drive queries in single quotes, so quotes (and the characters
// no filesystem wants anyway) are stripped rather than escaped.
function _exportDocsSafeName(name, fallback) {
  return String(name || '').replace(/[\\/:*?"<>|']+/g, '-').trim() || fallback;
}

async function _exportDocsShipmentFolder(drive, invoiceNo) {
  const parentId = await ensureExportDocsDriveFolder(drive);
  const safe = _exportDocsSafeName(invoiceNo, 'shipment');
  const found = await drive.files.list({
    q: `name = '${safe}' and mimeType = 'application/vnd.google-apps.folder' and '${parentId}' in parents and trashed = false`,
    corpora: 'drive', driveId: PHOTO_SHARED_DRIVE_ID,
    includeItemsFromAllDrives: true, supportsAllDrives: true,
    fields: 'files(id)', pageSize: 1,
  });
  if (found.data.files?.length) return found.data.files[0].id;
  const created = await drive.files.create({
    requestBody: { name: safe, mimeType: 'application/vnd.google-apps.folder', parents: [parentId] },
    fields: 'id', supportsAllDrives: true,
  });
  return created.data.id;
}

async function _exportDocsPutPdf(drive, folderId, name, buffer) {
  const safeName = _exportDocsSafeName(name, 'document.pdf');
  const found = await drive.files.list({
    q: `name = '${safeName}' and '${folderId}' in parents and trashed = false`,
    corpora: 'drive', driveId: PHOTO_SHARED_DRIVE_ID,
    includeItemsFromAllDrives: true, supportsAllDrives: true,
    fields: 'files(id,webViewLink)', pageSize: 1,
  });
  if (found.data.files?.length) {
    const f = found.data.files[0];
    await drive.files.update({
      fileId: f.id,
      media: { mimeType: 'application/pdf', body: Readable.from(buffer) },
      supportsAllDrives: true,
    });
    return f.webViewLink;
  }
  const file = await drive.files.create({
    requestBody: { name: safeName, parents: [folderId] },
    media: { mimeType: 'application/pdf', body: Readable.from(buffer) },
    fields: 'id,webViewLink', supportsAllDrives: true,
  });
  // No longer grants "anyone with the link" (public, unauthenticated, no
  // expiry) by default. These are Packing Lists/Annexures/DBK/VGM/Customer
  // Invoices with buyer TRNs, addresses and invoice values, only ever opened
  // from inside the ERP by staff who already have access to this Shared
  // Drive folder — that membership is all the access this file needs.
  return file.data.webViewLink;
}

// POST /api/export-docs/:id/drive — one generated PDF per call ({name,
// dataUrl}), and/or {includeLut: true} to copy the filed LUT PDFs from
// public/ into the same folder. Every call answers with the folder link, which
// is also stamped into the record's data so the list can show a Drive button.
app.post('/api/export-docs/:id/drive', requireAuth, async (req, res) => {
  try {
    await ensureSchema();
    const allowed = await userCanUseFeature(req.session.user, 'export-documentation', 'add');
    if (!allowed) return res.status(403).json({ error: 'You do not have permission to save export documentation' });
    const rows = await q('SELECT * FROM export_shipments WHERE id=$1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Shipment not found' });

    const auth = getGoogleAuth();
    if (!auth) return res.status(500).json({ error: 'Google Drive is not configured on this server' });
    const { google } = require('googleapis');
    const drive = google.drive({ version: 'v3', auth });
    const folderId = await _exportDocsShipmentFolder(drive, rows[0].invoice_no);
    const folderLink = 'https://drive.google.com/drive/folders/' + folderId;

    const links = {};
    const { name, dataUrl, includeLut } = req.body || {};
    if (name && dataUrl) {
      const parsed = _parseAnyDataUrl(dataUrl);
      if (!parsed || parsed.mimeType !== 'application/pdf') return res.status(400).json({ error: 'Only PDF uploads are accepted' });
      links[name] = await _exportDocsPutPdf(drive, folderId, name, parsed.buffer);
    }
    if (includeLut) {
      const fs = require('fs');
      for (const [file, lutName] of [['export-lut-rfd11.pdf', 'LUT RFD-11.pdf'], ['export-lut-ack.pdf', 'LUT Acknowledgement.pdf']]) {
        try {
          const buf = fs.readFileSync(path.join(__dirname, 'public', file));
          links[lutName] = await _exportDocsPutPdf(drive, folderId, lutName, buf);
        } catch (e) {
          console.error('[export-docs] LUT copy failed:', e.message);
        }
      }
    }

    let data = {};
    try { data = JSON.parse(rows[0].data || '{}'); } catch {}
    data._driveFolder = folderLink;
    data._driveLinks = Object.assign({}, data._driveLinks, links);
    await pool.query('UPDATE export_shipments SET data=$1, updated_at=NOW() WHERE id=$2', [JSON.stringify(data), req.params.id]);

    return res.json({ folderLink, links });
  } catch (e) {
    console.error('[export-docs] drive save failed:', e.message);
    return res.status(500).json({ error: e.message });
  }
});

// DELETE /api/export-docs?id=... — owner-only, same rule as every other module.
app.delete('/api/export-docs', requireAuth, requireSuperAdmin, async (req, res) => {
  try {
    await ensureSchema();
    const id = req.query.id;
    if (!id) return res.status(400).json({ error: 'id required' });
    await pool.query('DELETE FROM export_shipments WHERE id=$1', [id]);
    return res.json({ success: true });
  } catch (e) {
    console.error('[export-docs] delete failed:', e.message);
    return res.status(500).json({ error: e.message });
  }
});

// ── Shipment target (dashboard banner) ──────────────────────────────────────
// Sajil sir, 30 Oct 2026: "target 5 by 31 Jan — every shipment done, it comes
// down 4, 3, 2, 1", on the dashboard everyone opens, to keep people going.
// Admin sets {target, from, by} (app_config 'shipment_target'); "done" counts
// itself — every Export Documentation shipment whose invoice date falls in
// [from, by] is one container out. No sheet to keep in sync.

// invoice_date is free text off the form: "21.8.2026", "21/08/2026", or ISO.
function _shipDateISO(s) {
  const t = String(s || '').trim();
  let m = t.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  m = t.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})$/);
  if (!m) return '';
  const y = m[3].length === 2 ? '20' + m[3] : m[3];
  return `${y}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
}

app.get('/api/shipment-target', requireAuth, async (req, res) => {
  try {
    const cfg = await q(`SELECT "value" FROM app_config WHERE "key" = 'shipment_target'`);
    let t = null;
    try { t = cfg.length ? JSON.parse(cfg[0].value) : null; } catch { t = null; }
    const canEdit = isTrueAdminUser(req.session.user);
    if (!t || !(Number(t.target) > 0)) return res.json({ target: null, canEdit });
    await ensureSchema();
    const rows = await q('SELECT invoice_no, invoice_date, consignee_name FROM export_shipments', []);
    const shipments = rows
      .map((r) => ({ invoiceNo: r.invoice_no, consignee: r.consignee_name, date: _shipDateISO(r.invoice_date) }))
      .filter((r) => r.date && (!t.from || r.date >= t.from) && (!t.by || r.date <= t.by))
      .sort((a, b) => a.date.localeCompare(b.date));
    const target = Number(t.target);
    return res.json({
      target, from: t.from || '', by: t.by || '', title: t.title || '',
      done: shipments.length, left: Math.max(0, target - shipments.length), shipments, canEdit,
    });
  } catch (e) {
    console.error('[shipment-target] read failed:', e.message);
    return res.status(500).json({ error: e.message });
  }
});

/* Reactions on the banner (Saloni, 20 Nov 2026): anyone can cheer the export
   team on — 👏 🎉 🔥 💪 ❤️ 🚢, one tap to add, again to take it back. Kept
   per target (app_config 'shipment_target_reactions', keyed by the target's
   date + count) so a new target starts with none. */
const SHIP_REACTIONS = ['👏', '🎉', '🔥', '💪', '❤️', '🚢'];
async function _shipReactions() {
  const [cfg, rx] = await Promise.all([
    q(`SELECT "value" FROM app_config WHERE "key" = 'shipment_target'`),
    q(`SELECT "value" FROM app_config WHERE "key" = 'shipment_target_reactions'`),
  ]);
  let t = null, r = null;
  try { t = cfg.length ? JSON.parse(cfg[0].value) : null; } catch { t = null; }
  try { r = rx.length ? JSON.parse(rx[0].value) : null; } catch { r = null; }
  const key = t && Number(t.target) > 0 ? `${t.target}|${t.from || ''}|${t.by || ''}` : '';
  return { key, list: r && r.key === key && r.list && typeof r.list === 'object' ? r.list : {} };
}
const _shipReactionsOut = (list, me) => SHIP_REACTIONS.map((e) => {
  const who = Array.isArray(list[e]) ? list[e] : [];
  return { emoji: e, count: who.length, names: who.map((x) => x.name), mine: who.some((x) => x.id === me) };
});
app.get('/api/shipment-target/reactions', requireAuth, async (req, res) => {
  try {
    if (!USE_DB) return res.json({ reactions: [] });
    const { key, list } = await _shipReactions();
    return res.json({ key, reactions: key ? _shipReactionsOut(list, req.session.user.id) : [] });
  } catch (e) { return res.status(500).json({ error: e.message }); }
});
app.post('/api/shipment-target/react', requireAuth, async (req, res) => {
  try {
    if (!USE_DB) return res.status(503).json({ error: 'Needs the database' });
    const emoji = String(req.body?.emoji || '');
    if (!SHIP_REACTIONS.includes(emoji)) return res.status(400).json({ error: 'Pick one of the reactions' });
    const { key, list } = await _shipReactions();
    if (!key) return res.status(400).json({ error: 'There is no shipment target right now' });
    const u = req.session.user;
    const who = Array.isArray(list[emoji]) ? list[emoji] : [];
    const i = who.findIndex((x) => x.id === u.id);
    if (i >= 0) who.splice(i, 1); else who.push({ id: u.id, name: u.name || u.email || '', at: new Date().toISOString() });
    list[emoji] = who.slice(-500);
    const json = JSON.stringify({ key, list });
    await pool.query(`INSERT INTO app_config ("key","value") VALUES ('shipment_target_reactions',$1) ON CONFLICT ("key") DO UPDATE SET "value"=$2`, [json, json]);
    return res.json({ reactions: _shipReactionsOut(list, u.id) });
  } catch (e) { return res.status(500).json({ error: e.message }); }
});

// PUT /api/shipment-target {target, from, by, title} — Admin only; target 0 hides the banner.
app.put('/api/shipment-target', requireAuth, async (req, res) => {
  try {
    if (!isTrueAdminUser(req.session.user)) return res.status(403).json({ error: 'Only Admin can set the shipment target' });
    const b = req.body || {};
    const iso = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : '');
    const value = {
      target: Math.max(0, Math.floor(Number(b.target) || 0)),
      from: iso(b.from), by: iso(b.by), title: String(b.title || '').trim().slice(0, 80),
    };
    if (value.target && !value.by) return res.status(400).json({ error: 'Target date is required' });
    if (value.from && value.by && value.from > value.by) return res.status(400).json({ error: '"From" is after the target date' });
    const json = JSON.stringify(value);
    await pool.query(
      `INSERT INTO app_config ("key","value") VALUES ('shipment_target',$1) ON CONFLICT ("key") DO UPDATE SET "value"=$2`,
      [json, json],
    );
    return res.json({ success: true });
  } catch (e) {
    console.error('[shipment-target] save failed:', e.message);
    return res.status(500).json({ error: e.message });
  }
});

// ── Consignee Master (page: consignee-master) ───────────────────────────────
// The same master the PI create form reads, given its own page so a new buyer
// can be entered once instead of being re-typed into every PI.

// GET /api/consignee-master — the whole list, plus whether this user may add
// to it (the page hides the form either way; the POST below is the real gate).
app.get('/api/consignee-master', requireAuth, async (req, res) => {
  try {
    const [rows, canAdd] = await Promise.all([
      _loadPiConsigneeMaster(),
      userCanUseFeature(req.session.user, 'consignee-master', 'add'),
    ]);
    return res.json({ rows, canAdd });
  } catch (e) {
    console.error('[consignee-master] list failed:', e.message);
    return res.status(500).json({ error: e.message });
  }
});

function _consigneeFromBody(b) {
  const val = (k) => String((b || {})[k] || '').trim();
  const c = {
    name: val('name'), paymentTerms: val('paymentTerms'), placeOfDelivery: val('placeOfDelivery'),
    portOfLoading: val('portOfLoading'), portOfDischarge: val('portOfDischarge'), address: val('address'),
  };
  if (!c.name) throw Object.assign(new Error('Consignee Name is required'), { status: 400 });
  // Every buyer already on the sheet carries all three, and a PI cannot be
  // raised without them — a row missing any is not worth adding.
  if (!c.placeOfDelivery || !c.portOfLoading || !c.portOfDischarge) {
    throw Object.assign(new Error('Place of Delivery, Port of Loading and Port of Discharge are required'), { status: 400 });
  }
  return c;
}

// The master is keyed by name — a duplicate makes the PI typeahead
// ambiguous, and the two rows drift apart from there.
async function _consigneeClash(name) {
  const existing = await _loadPiConsigneeMaster();
  const key = _piConsigneeKey(name);
  const clash = existing.find(c => _piConsigneeKey(c.name) === key);
  if (clash) throw Object.assign(new Error(`"${clash.name}" is already in the consignee master`), { status: 409 });
}

// The one place a consignee row is written — a master approver's direct add
// and an approved request both land here, under the 'consignee' sheet lock
// (the duplicate check below is read-check-append with nothing else guarding
// it, so two near-simultaneous adds would otherwise both get through).
function _consigneeAppend(c) {
  return withSheetLock('consignee', async () => {
    const auth = getGoogleAuth();
    if (!auth) throw new Error('Google Sheets is not configured on this server');
    const { google } = require('googleapis');
    const sheets = google.sheets({ version: 'v4', auth });
    await _consigneeClash(c.name);
    const src = PI_FMT.CONSIGNEE_SOURCE;
    await sheets.spreadsheets.values.append({
      spreadsheetId: src.spreadsheetId,
      range: `'${src.tab}'!A:F`,
      // RAW, not USER_ENTERED: these are free-text buyer details, and a name or
      // address that happens to start with "=" or "+" must land as text.
      valueInputOption: 'RAW',
      // Deliberately NOT insertDataOption: 'INSERT_ROWS' (which the product
      // master uses) — inserting a sheet row here would shift the IMPORTRANGE
      // block in J:P and break it. Appending over the blank rows below the
      // A:F table leaves everything to the right alone.
      requestBody: {
        values: [[c.name, c.paymentTerms, c.placeOfDelivery, c.portOfLoading, c.portOfDischarge, c.address]],
      },
    });
    _piConsigneeCache = null;   // the next PI typeahead must see it, TTL or not
    const [address1, address2] = _piSplitAddress(c.address);
    return { name: c.name, address1, address2, contact: '', paymentTerms: c.paymentTerms, portOfLoading: c.portOfLoading, portOfDischarge: c.portOfDischarge, placeOfDelivery: c.placeOfDelivery };
  });
}

// POST /api/consignee-master — appends one buyer to the export team's own
// fetch_consignee sheet. Asking needs the 'add' tick from Users → Access (or
// Admin/HOD); adding straight away needs a master approver — anyone else's
// consignee is held as a request until the approver accepts it.
app.post('/api/consignee-master', requireAuth, async (req, res) => {
  try {
    const user = req.session.user;
    const allowed = await userCanUseFeature(user, 'consignee-master', 'add');
    if (!allowed) return res.status(403).json({ error: 'You do not have permission to add a consignee' });
    const c = _consigneeFromBody(req.body);
    await _consigneeClash(c.name);
    if (!(await isMasterApprover(user))) {
      await _masterPendingClash('consignee', c.name);
      const request = await createMasterRequest('consignee', c.name, c, user);
      return res.json({ success: true, pending: true, request });
    }
    const consignee = await _consigneeAppend(c);
    return res.json({ success: true, consignee });
  } catch (e) {
    if (e.status) return res.status(e.status).json({ error: e.message });
    console.error('[consignee-master] add failed:', e.message);
    return res.status(500).json({ error: e.message });
  }
});

/* ── New product / consignee approval ─────────────────────────────────────────
   Shival (2026-11-19): "once I approve only it should be available — this
   will limit people creating new products. Same for adding new consignee."
   Anyone with the add tick can still fill the form, but unless they are a
   master approver the row is parked in master_requests and only written to
   the sheet when an approver accepts it (Approvals tab, or the mail buttons).
   Approvers are app_config 'master_approval_notify' (emails or login names),
   seeded with Shival; the site owner always counts as one. Admin/HOD do NOT
   bypass it — limiting who creates masters is the point. */
const MASTER_APPROVERS_SEED = ['shivalshah@laltd.in'];
const MR_TOKEN_NS = 'mr:';
const MR_KIND_LABEL = { product: 'New Product', consignee: 'New Consignee' };
const mrActionUrl = (id, decision, email) =>
  `${APP_ORIGIN}/mr-action?t=${encodeURIComponent(leaveTokenFor(MR_TOKEN_NS + id, decision, email))}`;

async function masterApprovers() {
  return _notifyRecipients('master_approval_notify', MASTER_APPROVERS_SEED).catch(() => MASTER_APPROVERS_SEED.slice());
}
async function isMasterApprover(user) {
  if (!user) return false;
  if (isSuperAdmin(user)) return true;
  const email = String(user.email || '').trim().toLowerCase();
  return !!email && (await masterApprovers()).includes(email);
}
async function _mrNameForEmail(email) {
  const e = String(email || '').trim().toLowerCase();
  try {
    if (USE_DB) {
      const r = (await q('SELECT name FROM users WHERE LOWER(TRIM(email))=$1', [e]))[0];
      if (r && r.name) return r.name;
    } else {
      const u = ((await readStore()).users || []).find(x => String(x.email || '').trim().toLowerCase() === e);
      if (u && u.name) return u.name;
    }
  } catch {}
  return e;
}

function mrOut(r) {
  if (!r) return r;
  let payload = r.payload;
  if (typeof payload === 'string') { try { payload = JSON.parse(payload); } catch { payload = {}; } }
  return {
    id: r.id, kind: r.kind, title: r.title, payload: payload || {},
    requested_by: r.requested_by, requested_by_id: r.requested_by_id, requested_email: r.requested_email || '',
    status: r.status || 'pending', decided_by: r.decided_by || '', decided_at: r.decided_at || null,
    decision_note: r.decision_note || '', created_at: r.created_at,
  };
}

async function _mrAll() {
  await ensureSchema();
  if (USE_DB) return (await q('SELECT * FROM master_requests ORDER BY created_at DESC', [])).map(mrOut);
  const store = await readStore();
  return (store.masterRequests || []).map(mrOut).sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
}
async function _mrGet(id) {
  await ensureSchema();
  if (USE_DB) return mrOut((await q('SELECT * FROM master_requests WHERE id=$1', [id]))[0]);
  return mrOut(((await readStore()).masterRequests || []).find(r => r.id === id));
}

// Two people asking for the same model / buyer at once would otherwise give
// the approver two requests, the second of which fails on approval.
async function _masterPendingClash(kind, title) {
  const norm = (t) => kind === 'consignee' ? _piConsigneeKey(t) : String(t || '').trim().toLowerCase();
  const key = norm(title);
  const same = (await _mrAll()).find(r => r.kind === kind && r.status === 'pending' && norm(r.title) === key);
  if (same) throw Object.assign(new Error(`"${title}" is already waiting for approval (${same.id}, asked by ${same.requested_by})`), { status: 409 });
}

const _mrRows = (r) => {
  const p = r.payload || {};
  const base = [['Request No.', r.id], ['Asked By', r.requested_by]];
  if (r.kind === 'product') {
    return base.concat([
      ['Model No.', p.modelNo], ['Item Name', p.itemName], ['Size', p.size], ['SWG', p.swg],
      ['Per Box Packing', p.perBoxPacking], ['Per Box CBM', p.perBoxCbm], ['Per Pcs Weight', p.perPcsWeight],
    ]);
  }
  return base.concat([
    ['Consignee', p.name], ['Address', p.address], ['Payment Terms', p.paymentTerms],
    ['Place of Delivery', p.placeOfDelivery], ['Port of Loading', p.portOfLoading], ['Port of Discharge', p.portOfDischarge],
  ]);
};

async function createMasterRequest(kind, title, payload, user) {
  await ensureSchema();
  const row = {
    kind, title: String(title).slice(0, 255), payload: JSON.stringify(payload),
    requested_by: user.name || user.email || '', requested_by_id: user.id || null,
    requested_email: String(user.email || '').trim().toLowerCase(), status: 'pending',
  };
  let id;
  if (USE_DB) {
    id = await withSeqId('master_requests', 'MR', 4, (nid) => pool.query(
      `INSERT INTO master_requests (id,kind,title,payload,requested_by,requested_by_id,requested_email,status) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [nid, row.kind, row.title, row.payload, row.requested_by, row.requested_by_id, row.requested_email, row.status]));
  } else {
    const store = await readStore();
    store.masterRequests = store.masterRequests || [];
    let n = 0;
    for (const r of store.masterRequests) { const t = String(r.id || '').replace(/^MR/, ''); if (/^\d+$/.test(t)) n = Math.max(n, +t); }
    id = 'MR' + String(n + 1).padStart(4, '0');
    store.masterRequests.push({ ...row, id, created_at: new Date().toISOString() });
    await writeStore(store);
  }
  const saved = mrOut({ ...row, id, created_at: new Date() });
  _sendMasterRequestMail(saved, 'raised').catch(e => console.error('[master-request] mail failed:', e.message));
  return saved;
}

async function _sendMasterRequestMail(r, stage) {
  const mailer = getMailer();
  if (!mailer) { console.log('[email] master request mail skipped — SMTP not configured'); return; }
  const label = MR_KIND_LABEL[r.kind] || 'New Master';
  const from = `"Lallubhai Amichand ERP" <${process.env.SMTP_USER}>`;
  const esc = escHtml;
  const rows = _mrRows(r).map(([k, v]) => [k, v ? esc(v) : '']);
  if (stage === 'raised') {
    for (const email of await masterApprovers()) {
      await mailer.sendMail({
        from, to: email,
        subject: `${label} for approval — ${r.title} (${r.requested_by})`,
        html: _leaveMailHtml({
          heading: `${label} — approval needed`,
          colour: '#0150AA',
          lead: `<b>${esc(r.requested_by)}</b> wants to add ${r.kind === 'product' ? 'a product to the product master' : 'a consignee to the consignee master'}. It will not be available on any PI until you approve it.`,
          rows,
          actions: _decisionButtons(mrActionUrl(r.id, 'Approved', email), mrActionUrl(r.id, 'Rejected', email)),
          footer: 'Either button opens a page asking you to confirm. You can also decide it under <b>Approvals → New Product / Consignee</b> in the ERP.',
        }),
      });
      console.log('[email] master request', r.id, 'approval mail sent to:', email);
    }
    return;
  }
  if (!r.requested_email) return;
  const approved = r.status === 'Approved';
  await mailer.sendMail({
    from, to: r.requested_email,
    subject: `${label} ${r.status} — ${r.title}`,
    html: _leaveMailHtml({
      heading: `${label} ${r.status}`,
      colour: approved ? '#15803d' : '#b91c1c',
      lead: `Your request to add <b>${esc(r.title)}</b> has been <b>${esc(String(r.status).toLowerCase())}</b> by <b>${esc(r.decided_by)}</b>.`
        + (approved ? ' It can now be picked on a PI.' : ''),
      rows: rows.concat(r.decision_note ? [['Note', esc(r.decision_note)]] : []),
    }),
  });
  console.log('[email] master request', r.id, stage, 'mail sent to:', r.requested_email);
}

/* Approving writes the row into the sheet first and only then marks the
   request — if the write fails (say the same model was added meanwhile) the
   request stays pending with the reason, instead of claiming an approval that
   never reached the sheet. Two approvals racing are caught by the sheet's own
   duplicate check on the second write. */
async function decideMasterRequest(id, decision, decidedBy, note) {
  const current = await _mrGet(id);
  if (!current) return { status: 404, error: 'Request not found' };
  if (current.status !== 'pending') return { status: 409, error: `Already ${current.status}`, row: current };
  if (decision === 'Approved') {
    try {
      if (current.kind === 'product') await _piProductAppend(_piProductFromBody(current.payload));
      else await _consigneeAppend(_consigneeFromBody(current.payload));
    } catch (e) {
      return { status: e.status || 500, error: 'Could not add it: ' + e.message, row: current };
    }
  }
  if (USE_DB) {
    await pool.query(
      `UPDATE master_requests SET status=$1, decided_by=$2, decided_at=NOW(), decision_note=$3 WHERE id=$4 AND status='pending'`,
      [decision, decidedBy, note, id]);
  } else {
    const store = await readStore();
    const r = (store.masterRequests || []).find(x => x.id === id);
    if (r && r.status === 'pending') {
      Object.assign(r, { status: decision, decided_by: decidedBy, decided_at: new Date().toISOString(), decision_note: note });
      await writeStore(store);
    }
  }
  const saved = await _mrGet(id);
  _sendMasterRequestMail(saved, 'decided').catch(e => console.error('[master-request] decision mail failed:', e.message));
  return { saved };
}

// GET /api/master-requests — an approver sees every request; anyone else
// only the ones they asked for.
app.get('/api/master-requests', requireAuth, async (req, res) => {
  try {
    const user = req.session.user;
    const approver = await isMasterApprover(user);
    const rows = (await _mrAll()).filter(r => approver || r.requested_by_id === user.id);
    return res.json({ approver, rows });
  } catch (e) { return res.status(500).json({ error: e.message }); }
});

app.patch('/api/master-requests', requireAuth, async (req, res) => {
  try {
    const user = req.session.user;
    if (!(await isMasterApprover(user))) return res.status(403).json({ error: 'Only the product / consignee approver can decide this' });
    const { id, status, note } = req.body || {};
    if (!id) return res.status(400).json({ error: 'id required' });
    const decision = /^approved$/i.test(status) ? 'Approved' : /^rejected$/i.test(status) ? 'Rejected' : null;
    if (!decision) return res.status(400).json({ error: 'status must be Approved or Rejected' });
    const out = await decideMasterRequest(String(id), decision, user.name || user.email || '', String(note || '').trim());
    if (out.error) return res.status(out.status).json({ error: out.error });
    return res.json(out.saved);
  } catch (e) { return res.status(500).json({ error: e.message }); }
});

// Deciding from the mail — same shape as /up-action: the signed token is the
// authorisation, GET only shows a confirm page, POST decides.
async function _mrForToken(token) {
  const claim = readLeaveToken(token);
  if (!claim || !String(claim.id).startsWith(MR_TOKEN_NS)) {
    return { error: 'This link is not valid. Open Approvals → New Product / Consignee in the ERP instead.' };
  }
  const row = await _mrGet(claim.id.slice(MR_TOKEN_NS.length));
  if (!row) return { error: 'That request no longer exists.' };
  const email = String(claim.email || '').toLowerCase();
  if (!(await masterApprovers()).includes(email) && !isSuperAdminEmail(email)) {
    return { error: 'This link belongs to someone who is no longer the product / consignee approver.' };
  }
  return { claim, row, approverName: await _mrNameForEmail(email) };
}

const _mrPageRows = (r) => _mrRows(r).map(([k, v]) => [k, v || '—']);
const _mrAlreadyPage = (r) => _leaveActionPage({
  title: 'Already decided', tone: 'plain',
  lead: `This request was already marked <b>${escHtml(r.status)}</b>${r.decided_by ? ' by ' + escHtml(r.decided_by) : ''}. Nothing more to do.`,
  rows: _mrPageRows(r),
});

app.get('/mr-action', async (req, res) => {
  try {
    const { error, claim, row } = await _mrForToken(req.query.t);
    if (error) return res.status(400).send(_leaveActionPage({ title: 'Link not usable', tone: 'bad', lead: escHtml(error) }));
    if (row.status !== 'pending') return res.send(_mrAlreadyPage(row));
    const good = /^approved$/i.test(claim.decision);
    const other = good ? 'Rejected' : 'Approved';
    res.send(_leaveActionPage({
      title: good ? `Approve ${row.title}?` : `Reject ${row.title}?`,
      tone: good ? 'good' : 'bad',
      lead: `You are about to <b>${good ? 'approve' : 'reject'}</b> <b>${escHtml(row.requested_by)}</b>'s ${escHtml((MR_KIND_LABEL[row.kind] || '').toLowerCase())}.${good ? ' It will be added to the master straight away.' : ''}`,
      rows: _mrPageRows(row),
      form: `<form method="POST" action="/mr-action">
               <input type="hidden" name="t" value="${escHtml(String(req.query.t))}">
               <button type="submit">Yes, ${good ? 'approve' : 'reject'} it</button>
             </form>`,
      note: `Meant to do the opposite? <a href="/mr-action?t=${encodeURIComponent(leaveTokenFor(MR_TOKEN_NS + row.id, other, claim.email))}">Switch to ${other}</a>.`,
    }));
  } catch (e) {
    res.status(500).send(_leaveActionPage({ title: 'Something went wrong', tone: 'bad', lead: escHtml(e.message) }));
  }
});

app.post('/mr-action', async (req, res) => {
  try {
    const { error, claim, row, approverName } = await _mrForToken(req.body?.t);
    if (error) return res.status(400).send(_leaveActionPage({ title: 'Link not usable', tone: 'bad', lead: escHtml(error) }));
    if (row.status !== 'pending') return res.send(_mrAlreadyPage(row));
    const status = /^approved$/i.test(claim.decision) ? 'Approved' : 'Rejected';
    const out = await decideMasterRequest(row.id, status, approverName, '');
    if (out.error) {
      if (out.row && out.row.status !== 'pending') return res.send(_mrAlreadyPage(out.row));
      return res.status(out.status || 500).send(_leaveActionPage({ title: 'Could not approve', tone: 'bad', lead: escHtml(out.error), rows: _mrPageRows(row) }));
    }
    const good = status === 'Approved';
    res.send(_leaveActionPage({
      title: good ? 'Approved' : 'Rejected',
      tone: good ? 'good' : 'bad',
      lead: `<b>${escHtml(row.title)}</b> has been ${good ? 'added to the master and can now be picked on a PI' : 'rejected'}. <b>${escHtml(row.requested_by)}</b> has been emailed.`,
      rows: _mrPageRows(row),
      note: 'You can close this tab.',
    }));
  } catch (e) {
    res.status(500).send(_leaveActionPage({ title: 'Could not record the decision', tone: 'bad', lead: escHtml(e.message) }));
  }
});

// GET /api/proforma-invoice/masters?date=YYYY-MM-DD — next PI number for that
// date's financial year, the boilerplate defaults the create form pre-fills
// (single source: backend/lib/pi-format.js), the consignee master, and a
// lightweight recent-buyers typeahead scraped off the log (which still catches
// one-off buyers that never made it into the consignee sheet).
app.get('/api/proforma-invoice/masters', requireAuth, async (req, res) => {
  try {
    const auth = getGoogleAuth();
    if (!auth) return res.status(500).json({ error: 'Google Sheets is not configured on this server' });
    const { google } = require('googleapis');
    const sheets = google.sheets({ version: 'v4', auth });
    const fy = _piFyLabel(req.query.date);
    const [meta, buyerRes, consignees] = await Promise.all([
      _piSheetMeta(fy),
      sheets.spreadsheets.values.get({ spreadsheetId: PI_CREATION_SHEET_ID, range: `'${PI_CREATION_LOG_TAB}'!C2:C`, valueRenderOption: 'FORMATTED_VALUE' }).catch(() => ({ data: {} })),
      // The consignee sheet living outside this app, an unreachable one must
      // not take the whole create form down with it — the field stays free
      // text either way.
      _loadPiConsigneeMaster().catch((e) => { console.error('[proforma-invoice] consignee master load failed:', e.message); return []; }),
    ]);
    const recentBuyers = [...new Set((buyerRes.data.values || []).map(r => (r[0] || '').trim()).filter(Boolean))].slice(-50).reverse();
    return res.json({
      nextPiNumber: _piNoFormat(meta.nextSeq, fy),
      recentBuyers,
      consignees,
      shippingOptions: _piShippingOptions(consignees),
      maxItems: PI_FMT.LAYOUT.itemsLastRow - PI_FMT.LAYOUT.itemsFirstRow + 1,
      defaults: PI_FMT.DEFAULTS,
      // For the running CBM / weight total under the item table.
      containers: PI_FMT.CONTAINERS,
      // The export team's own CBM / rate sheet, linked from the Add Price
      // screen so the pricer can open it beside the rates.
      rateSheetUrl: PI_FMT.RATE_SOURCE.url,
      // For the Add Price screen's two dropdowns.
      priceTypes: PI_FMT.PRICE_TYPES,
      rateBases: PI_FMT.RATE_BASES,
      currencies: Object.keys(PI_FMT.CURRENCIES),
      priceDefault: PI_FMT.PRICE_DEFAULT,
      // For the Order Sheet tab's form, so its standing packing instructions
      // are the same list the server falls back to rather than a second copy
      // typed into the page script.
      orderDefaults: OS_FMT.DEFAULTS,
      // The template's item block grows to fit (see _withItemRows); the only
      // real ceiling is what one log row's Form JSON can hold.
      orderMaxItems: TEMPLATE_MAX_ITEM_LINES,
      // Same again for the Packing List tab's form — its standing shipping
      // marks, and how many lines one packing list can carry across all the
      // orders loaded onto it.
      packingDefaults: PL_FMT.DEFAULTS,
      packingMaxItems: PL_FMT.LAYOUT.itemsLastRow - PL_FMT.LAYOUT.itemsFirstRow + 1,
    });
  } catch (e) { return res.status(500).json({ error: e.message }); }
});

// The finished-goods master, read from the customer's own "PI Export (Final)"
// workbook rather than PO Creation's ITEM_CODES catalog. ITEM_CODES lists
// purchase items (raw material, stores) and carries no packing, CBM, weight or
// photo — everything an export PI line actually needs. fetch_product is
// already keyed exactly to the PI's columns, so picking a Model No. fills the
// whole row and brings its product photo with it.
let _piProductCache = null; // { at, rows }
const PI_PRODUCT_TTL_MS = 10 * 60 * 1000;

async function _loadPiProductCatalog() {
  if (_piProductCache && (Date.now() - _piProductCache.at) < PI_PRODUCT_TTL_MS) return _piProductCache.rows;
  const auth = getGoogleAuth();
  if (!auth) return [];
  const { google } = require('googleapis');
  const sheets = google.sheets({ version: 'v4', auth });
  const src = PI_FMT.PRODUCT_SOURCE;
  const result = await sheets.spreadsheets.values.get({
    spreadsheetId: src.spreadsheetId,
    range: `'${src.tab}'!${src.range}`,
    valueRenderOption: 'FORMATTED_VALUE',
  });
  const c = src.cols;
  const rows = (result.data.values || [])
    .filter(r => String(r[c.modelNo] || '').trim())
    .map(r => ({
      modelNo: String(r[c.modelNo] || '').trim(),
      itemName: String(r[c.itemName] || '').trim(),
      size: String(r[c.size] || '').trim(),
      swg: String(r[c.swg] || '').trim(),
      perBoxPacking: String(r[c.perBoxPacking] || '').trim(),
      perBoxCbm: String(r[c.perBoxCbm] || '').trim(),
      perPcsWeight: String(r[c.perPcsWeight] || '').trim(),
      imageUrl: String(r[c.imageUrl] || '').trim(),
    }));
  _piProductCache = { at: Date.now(), rows };
  return rows;
}

// GET /api/proforma-invoice/items?q=... — Model No. typeahead over that master.
app.get('/api/proforma-invoice/items', requireAuth, async (req, res) => {
  try {
    const query = String(req.query.q || '').trim().toLowerCase();
    const rows = await _loadPiProductCatalog();
    // No cap — see the matching comment on /api/po-creation/items above.
    const matches = query
      ? rows.filter(r => r.modelNo.toLowerCase().includes(query) || r.itemName.toLowerCase().includes(query))
      : rows;
    return res.json(matches);
  } catch (e) { return res.status(500).json({ error: e.message }); }
});

// A new product's photo cannot join the folder the existing ones sit in: those
// files are only link-readable to this service account (files.get returns no
// parents), so there is nothing it can add a child to. New photos go in the
// app's own Shared Drive instead, next to User Photos — the URL shape is what
// matters to =IMAGE(), not which folder it came from.
const PI_PRODUCT_PHOTO_FOLDER_NAME = 'Product Photos';
let _piProductPhotoFolderId = null;

async function _ensurePiProductPhotoFolder(drive) {
  if (_piProductPhotoFolderId) return _piProductPhotoFolderId;
  const found = await drive.files.list({
    q: `name = '${PI_PRODUCT_PHOTO_FOLDER_NAME}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`,
    corpora: 'drive', driveId: PHOTO_SHARED_DRIVE_ID,
    includeItemsFromAllDrives: true, supportsAllDrives: true,
    fields: 'files(id,name)', pageSize: 1,
  });
  if (found.data.files?.length) { _piProductPhotoFolderId = found.data.files[0].id; return _piProductPhotoFolderId; }
  const created = await drive.files.create({
    requestBody: { name: PI_PRODUCT_PHOTO_FOLDER_NAME, mimeType: 'application/vnd.google-apps.folder', parents: [PHOTO_SHARED_DRIVE_ID] },
    fields: 'id', supportsAllDrives: true,
  });
  _piProductPhotoFolderId = created.data.id;
  console.log('[pi-product] created Drive folder', PI_PRODUCT_PHOTO_FOLDER_NAME, _piProductPhotoFolderId);
  return _piProductPhotoFolderId;
}

// Returns the thumbnail URL to store in the master — the same shape the
// existing product rows use, and the one =IMAGE() renders reliably.
async function _uploadPiProductPhoto(dataUrl, modelNo) {
  const parsed = _parseImageDataUrl(dataUrl);
  if (!parsed) return '';
  const { google } = require('googleapis');
  const auth = getGoogleAuth();
  if (!auth) return '';
  const drive = google.drive({ version: 'v3', auth });
  const folderId = await _ensurePiProductPhotoFolder(drive);
  const ext = _PHOTO_EXT_BY_MIME[parsed.mimeType] || 'jpg';
  const safeName = String(modelNo || 'product').replace(/[\\/:*?"<>|]/g, '-').trim() || 'product';
  const file = await drive.files.create({
    requestBody: { name: `${safeName}.${ext}`, parents: [folderId] },
    media: { mimeType: parsed.mimeType, body: Readable.from(parsed.buffer) },
    fields: 'id', supportsAllDrives: true,
  });
  // Google's servers fetch this URL on =IMAGE()'s behalf as an anonymous
  // caller, so the file has to be readable by link, not just by the account.
  await drive.permissions.create({
    fileId: file.data.id, requestBody: { role: 'reader', type: 'anyone' }, supportsAllDrives: true,
  }).catch(e => console.error('[pi-product] photo share failed:', e.message));
  return `https://drive.google.com/thumbnail?id=${file.data.id}&sz=w400`;
}

// Shapes and checks a new product the same way whether it is being added now
// or held for approval. Throws { status, message } on a bad request.
function _piProductFromBody(b) {
  const modelNo = String(b.modelNo || '').trim();
  const itemName = String(b.itemName || '').trim();
  if (!modelNo || !itemName) throw Object.assign(new Error('Model No. and Item Name are required'), { status: 400 });
  return {
    modelNo, itemName,
    size: String(b.size || '').trim(),
    swg: String(b.swg || '').trim(),
    perBoxPacking: String(b.perBoxPacking || '').trim(),
    perBoxCbm: String(b.perBoxCbm || '').trim(),
    perPcsWeight: String(b.perPcsWeight || '').trim(),
    imageUrl: String(b.imageUrl || '').trim(),
  };
}

// The master is keyed by Model No. — a duplicate would make the typeahead
// ambiguous and silently price the wrong line later.
async function _piProductClash(modelNo) {
  const existing = await _loadPiProductCatalog();
  if (existing.some(p => p.modelNo.toLowerCase() === String(modelNo).toLowerCase())) {
    throw Object.assign(new Error(`Model No. "${modelNo}" is already in the product master`), { status: 409 });
  }
  return existing;
}

// Best effort: the product is still worth saving without its picture, but the
// caller reports photoSaved so the user is told.
async function _piProductPhoto(product, photo) {
  if (!photo) return true;
  try {
    product.imageUrl = (await _uploadPiProductPhoto(photo, product.modelNo)) || product.imageUrl;
  } catch (e) {
    console.error('[pi-product] photo upload failed:', e.message);
  }
  return !!product.imageUrl;
}

// The one place a product row is written to "PI Export (Final)" — used by a
// master approver's direct add and by an approved request.
async function _piProductAppend(product) {
  const auth = getGoogleAuth();
  if (!auth) throw new Error('Google Sheets is not configured on this server');
  const { google } = require('googleapis');
  const sheets = google.sheets({ version: 'v4', auth });
  const existing = await _piProductClash(product.modelNo);
  const src = PI_FMT.PRODUCT_SOURCE;
  await sheets.spreadsheets.values.append({
    spreadsheetId: src.spreadsheetId,
    range: `'${src.tab}'!A:I`,
    valueInputOption: 'USER_ENTERED',
    insertDataOption: 'INSERT_ROWS',
    requestBody: {
      values: [[
        existing.length + 1, product.modelNo, product.itemName, product.size, product.swg,
        product.perBoxPacking, product.perBoxCbm, product.perPcsWeight, product.imageUrl,
      ]],
    },
  });
  _piProductCache = null;   // the next typeahead must see it, cache TTL or not
  return product;
}

// POST /api/proforma-invoice/products — adds a finished good to the shared
// product master (the customer's own "PI Export (Final)" workbook). Who may
// ask: Admin/HOD, or anyone granted 'add_product' from Users → Access. Who may
// add straight away: only a master approver (see masterApprovers) — anyone
// else's product is held as a request until the approver accepts it.
app.post('/api/proforma-invoice/products', requireAuth, async (req, res) => {
  try {
    const user = req.session.user;
    const allowed = await userCanUseFeature(user, 'proforma-invoice', 'add_product');
    if (!allowed) return res.status(403).json({ error: 'You do not have permission to add a product' });

    const b = req.body || {};
    const product = _piProductFromBody(b);
    await _piProductClash(product.modelNo);
    if (!(await isMasterApprover(user))) {
      await _masterPendingClash('product', product.modelNo);
      const photoSaved = await _piProductPhoto(product, b.photo);
      const request = await createMasterRequest('product', product.modelNo, product, user);
      return res.json({ success: true, pending: true, request, product, photoSaved });
    }
    const photoSaved = await _piProductPhoto(product, b.photo);
    await _piProductAppend(product);
    return res.json({ success: true, product, photoSaved });
  } catch (e) {
    if (e.status) return res.status(e.status).json({ error: e.message });
    console.error('[pi-product] add failed:', e.message);
    return res.status(500).json({ error: e.message });
  }
});

// POST /api/proforma-invoice/products/photo — a photo for a product that is
// already in the master (Shival, 26 Nov 2026: some products had none). Writes
// column I of that Model No.'s row in fetch_product, and fills the same Item
// Name's other sizes that have no photo yet (one photo per item, as the sheet
// already does). Never overwrites another row's existing photo. Same
// permission as adding a product; no approval — it is only a picture.
app.post('/api/proforma-invoice/products/photo', requireAuth, async (req, res) => {
  try {
    const user = req.session.user;
    if (!(await userCanUseFeature(user, 'proforma-invoice', 'add_product'))) {
      return res.status(403).json({ error: 'You do not have permission to change product photos' });
    }
    const modelNo = String(req.body?.modelNo || '').trim();
    if (!modelNo) return res.status(400).json({ error: 'Pick the product (Model No.) first' });
    if (!_parseImageDataUrl(req.body?.photo)) return res.status(400).json({ error: 'Choose an image file' });
    const auth = getGoogleAuth();
    if (!auth) return res.status(500).json({ error: 'Google Sheets is not configured on this server' });
    const { google } = require('googleapis');
    const sheets = google.sheets({ version: 'v4', auth });
    const src = PI_FMT.PRODUCT_SOURCE;
    const c = src.cols;
    const firstRow = Number(/\d+/.exec(src.range)[0]);
    const got = await sheets.spreadsheets.values.get({ spreadsheetId: src.spreadsheetId, range: `'${src.tab}'!${src.range}` });
    const rows = got.data.values || [];
    const key = (v) => String(v || '').trim().toLowerCase();
    const at = rows.findIndex(r => key(r[c.modelNo]) === key(modelNo));
    if (at < 0) return res.status(404).json({ error: `Model No. "${modelNo}" is not in the product master` });
    const imageUrl = await _uploadPiProductPhoto(req.body.photo, rows[at][c.modelNo]);
    if (!imageUrl) return res.status(500).json({ error: 'The photo could not be uploaded to Drive' });
    const name = key(rows[at][c.itemName]);
    const targets = rows.map((r, i) => i).filter(i => i === at
      || (name && key(rows[i][c.itemName]) === name && !String(rows[i][c.imageUrl] || '').trim()));
    const col = String.fromCharCode(65 + c.imageUrl);
    await sheets.spreadsheets.values.batchUpdate({
      spreadsheetId: src.spreadsheetId,
      requestBody: { valueInputOption: 'RAW', data: targets.map(i => ({ range: `'${src.tab}'!${col}${firstRow + i}`, values: [[imageUrl]] })) },
    });
    _piProductCache = null;
    const models = targets.map(i => String(rows[i][c.modelNo] || '').trim());
    console.log('[pi-product] photo set by', user.name, 'for', models.join(', '));
    return res.json({ success: true, imageUrl, models });
  } catch (e) {
    console.error('[pi-product] photo update failed:', e.message);
    return res.status(500).json({ error: e.message });
  }
});

// Shared by create and revise, so a revision is validated and shaped exactly
// like a first issue rather than by a second, drifting copy of this logic.
//
// A row counts as an item once it names the goods either way round — the model
// number alone is meaningless to the buyer, the item name alone is still a
// valid line.
function _piCleanItems(b) {
  const items = (Array.isArray(b.items) ? b.items : [])
    .filter(it => it && (String(it.modelNo || '').trim() || String(it.itemName || '').trim()))
    .map(it => ({
      modelNo: String(it.modelNo || '').trim(),
      // The buyer's own code for the line, printed beside ours.
      clientCode: String(it.clientCode || '').trim(),
      itemName: String(it.itemName || '').trim(),
      size: String(it.size || '').trim(),
      swg: String(it.swg || '').trim(),
      packing: String(it.packing || '').trim(),
      qty: it.qty, boxes: it.boxes, cbm: it.cbm, weight: it.weight,
      // Not printed on the PI — the per-box CBM and per-piece weight the
      // totals were worked out from. Shown on the form and the Add Price
      // screen, and the Order Sheet's Weight Per Pc column starts from the
      // exact figure rather than a back-computation.
      cbmPerBox: it.cbmPerBox,
      weightPerPc: it.weightPerPc,
      remarks: String(it.remarks || '').trim(),
      // Comes from the product master via the form, so the PDF shows the
      // photo without the server having to look the item up again.
      imageUrl: String(it.imageUrl || '').trim(),
    }));
  if (!items.length) return { items, error: 'Add at least one item' };
  const maxItems = PI_FMT.LAYOUT.itemsLastRow - PI_FMT.LAYOUT.itemsFirstRow + 1;
  // The old template silently dropped anything past its last row. Refuse
  // instead — a PI missing lines the user typed is worse than an error.
  if (items.length > maxItems) return { items, error: `The Proforma Invoice template holds ${maxItems} item rows — this PI has ${items.length}` };
  return { items, error: null };
}

// Everything the printed PI needs, kept together so the price step (and any
// later revision) can re-render the exact same document from this one blob.
function _piFormFromBody(b, user, cleanItems) {
  return {
    date: b.date,
    orderNo: String(b.orderNo || '').trim(),
    buyerName: String(b.buyerName).trim(),
    buyerTrn: String(b.buyerTrn || '').trim(),
    buyerAddress1: String(b.buyerAddress1 || '').trim(),
    buyerAddress2: String(b.buyerAddress2 || '').trim(),
    buyerContact: String(b.buyerContact || '').trim(),
    paymentTerms: String(b.paymentTerms || '').trim(),
    portOfLoading: String(b.portOfLoading || PI_FMT.DEFAULTS.portOfLoading).trim(),
    portOfDischarge: String(b.portOfDischarge || '').trim(),
    placeOfDelivery: String(b.placeOfDelivery || '').trim(),
    countryOfOrigin: String(b.countryOfOrigin || PI_FMT.DEFAULTS.countryOfOrigin).trim(),
    shipmentNote: String(b.shipmentNote || PI_FMT.DEFAULTS.shipmentNote).trim(),
    validity: String(b.validity || PI_FMT.DEFAULTS.validity).trim(),
    terms: (Array.isArray(b.terms) ? b.terms : PI_FMT.DEFAULTS.terms).map(t => String(t || '').trim()).filter(Boolean),
    includeDeclaration: b.includeDeclaration !== false,
    piMadeBy: user.name || '',
    // Not printed on the PI — these two exist for the export team's
    // follow-up tracker, which needs an owner and a date per PI.
    // Not asked for on the form any more — every PI's tracker row goes to
    // the same person, and re-assigning is done in the tracker itself.
    assignedTo: PI_FMT.FMS_TRACKER.defaultAssignee,
    targetDate: String(b.targetDate || '').trim(),
    items: cleanItems,
  };
}

// POST /api/proforma-invoice — User stage. No rate/price field is ever read
// from the body here, by design: pricing is a separate, permission-gated
// step (PUT /price below).
app.post('/api/proforma-invoice', requireAuth, sheetSerialised('pi', async (req, res) => {
  try {
    const b = req.body || {};
    if (!b.date || !String(b.buyerName || '').trim()) return res.status(400).json({ error: 'Date and Consignee Name are required' });

    const { items: cleanItems, error: itemsError } = _piCleanItems(b);
    if (itemsError) return res.status(400).json({ error: itemsError });

    const auth = getGoogleAuth();
    if (!auth) return res.status(500).json({ error: 'Google Sheets is not configured on this server' });
    const { google } = require('googleapis');
    const sheets = google.sheets({ version: 'v4', auth });

    const fy = _piFyLabel(b.date);
    const meta = await _piSheetMeta(fy);
    await _ensurePiTemplate(sheets, meta);
    const { nextSeq, templateSheetId } = meta;
    const piNoFormatted = _piNoFormat(nextSeq, fy);

    const form = _piFormFromBody(b, req.session.user, cleanItems);

    await _fillPiTemplate(sheets, { ...form, piNo: piNoFormatted }, templateSheetId);
    const { totalAmount, pdfLink } = await _finishPiSubmission(sheets, piNoFormatted, templateSheetId, PI_FMT.priceLabels(form.priceType, form.currency, form.rateBasis), cleanItems.length);

    await ensureLogTab(PI_CREATION_SHEET_ID, PI_CREATION_LOG_TAB, PI_LOG_HEADER);
    await appendLogRow(PI_CREATION_SHEET_ID, PI_CREATION_LOG_TAB, [
      "'" + piNoFormatted, "'" + b.date, form.buyerName, totalAmount ?? '', pdfLink || '', req.session.user.name || '', _timestampForSheet(), '', '',
      JSON.stringify(form),
      'Draft',
    ]);

    // Opens the follow-up row in the export team's tracker. A failure here
    // leaves the PI itself untouched and logged, so it is reported back rather
    // than thrown — the row can be added by hand.
    let fmsTracked = true;
    try {
      const totalQty = cleanItems.reduce((sum, it) => sum + (parseFloat(it.qty) || 0), 0);
      await _appendPiFmsRow(sheets, {
        piNo: piNoFormatted,
        assignedTo: form.assignedTo,
        customerName: form.buyerName,
        quantity: totalQty || '',
        targetDate: form.targetDate,
        // The tracker keeps its own "PI PDF" column, and the export team was
        // pasting this link into it by hand off the PI List.
        pdfLink,
      });
    } catch (e) {
      fmsTracked = false;
      console.error('[proforma-invoice] Export Marketing FMS row failed:', e.message);
    }

    // The people who price PIs hear about it straight away, rather than
    // finding it on their panel whenever they next look.
    _piPricingCache = null;
    _notifyPiPricers({ piNo: piNoFormatted, buyerName: form.buyerName, createdBy: req.session.user.name || '', items: cleanItems, pdfLink })
      .catch(e => console.error('[proforma-invoice] pricing notification failed:', e.message));

    return res.json({ success: true, piNumber: piNoFormatted, pdfLink, fmsTracked });
  } catch (e) { console.error('[proforma-invoice] create failed:', e.message); return res.status(500).json({ error: e.message }); }
}));

// DELETE /api/consignee-master?name=... — owner-only, see SUPER_ADMIN_EMAIL.
// Only the writable A:F block can be touched, so this removes the buyer from
// the export team's own list. Anything the imported J:P master still holds for
// that name keeps coming through — that block belongs to another workbook.
app.delete('/api/consignee-master', requireAuth, requireSuperAdmin, async (req, res) => {
  try {
    const name = String(req.query.name || '').trim();
    if (!name) return res.status(400).json({ error: 'name is required' });

    const auth = getGoogleAuth();
    if (!auth) return res.status(500).json({ error: 'Google Sheets is not configured on this server' });
    const { google } = require('googleapis');
    const sheets = google.sheets({ version: 'v4', auth });
    const src = PI_FMT.CONSIGNEE_SOURCE;

    const colRes = await sheets.spreadsheets.values.get({
      spreadsheetId: src.spreadsheetId,
      range: `'${src.tab}'!A:A`,
      valueRenderOption: 'FORMATTED_VALUE',
    });
    const values = colRes.data.values || [];
    const want = _piConsigneeKey(name);
    const rowIndex = values.findIndex((r, i) => i > 0 && _piConsigneeKey(r[0]) === want);
    if (rowIndex === -1) return res.status(404).json({ error: `"${name}" is not in the writable part of the consignee sheet` });

    const meta = await sheets.spreadsheets.get({ spreadsheetId: src.spreadsheetId, fields: 'sheets(properties(sheetId,title))' });
    const tab = meta.data.sheets.find(s => s.properties.title === src.tab);
    if (!tab) return res.status(500).json({ error: 'fetch_consignee tab not found' });

    // Only A:F — deleting the whole sheet row would drag the IMPORTRANGE block
    // in J:P up with it and break the import. Clearing then shifting the cells
    // below up keeps the left block tight without touching anything to the
    // right of it.
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId: src.spreadsheetId,
      requestBody: {
        requests: [{
          deleteRange: {
            range: {
              sheetId: tab.properties.sheetId,
              startRowIndex: rowIndex, endRowIndex: rowIndex + 1,
              startColumnIndex: _piColIndex('A'), endColumnIndex: _piColIndex('F') + 1,
            },
            shiftDimension: 'ROWS',
          },
        }],
      },
    });
    _piConsigneeCache = null;

    return res.json({ success: true });
  } catch (e) {
    console.error('[consignee-master] delete failed:', e.message);
    return res.status(500).json({ error: e.message });
  }
});

// POST /api/proforma-invoice/revise?piNo=... — the buyer came back asking for
// changes. Editing the PI in place would leave the copy already sitting in the
// buyer's inbox unaccounted for, and cancelling to start again burns a number
// and loses the thread. So this issues the NEXT REVISION of the same number
// ("VTV/052/25-26" -> "VTV/052/25-26 R1"), marks the parent Superseded, and
// leaves the parent's own PDF in place as the record of what was first offered.
app.post('/api/proforma-invoice/revise', requireAuth, sheetSerialised('pi', async (req, res) => {
  try {
    const piNo = String(req.query.piNo || '').trim();
    if (!piNo) return res.status(400).json({ error: 'piNo is required' });
    const b = req.body || {};
    if (!b.date || !String(b.buyerName || '').trim()) return res.status(400).json({ error: 'Date and Consignee Name are required' });

    const { items: cleanItems, error: itemsError } = _piCleanItems(b);
    if (itemsError) return res.status(400).json({ error: itemsError });

    const auth = getGoogleAuth();
    if (!auth) return res.status(500).json({ error: 'Google Sheets is not configured on this server' });
    const { google } = require('googleapis');
    const sheets = google.sheets({ version: 'v4', auth });

    const logRes = await sheets.spreadsheets.values.get({ spreadsheetId: PI_CREATION_SHEET_ID, range: `'${PI_CREATION_LOG_TAB}'!A2:K`, valueRenderOption: 'FORMATTED_VALUE' });
    const logRows = logRes.data.values || [];
    const parent = logRows.find(r => String(r[0] || '').trim() === piNo);
    if (!parent) return res.status(404).json({ error: `Proforma Invoice ${piNo} was not found` });
    const parentStatus = parent[10] || 'Draft';
    if (parentStatus === 'Cancelled') return res.status(400).json({ error: `${piNo} has been cancelled — a cancelled PI cannot be revised` });
    if (parentStatus === 'Superseded') return res.status(400).json({ error: `${piNo} has already been revised — revise its latest revision instead` });

    let parentForm = {};
    try { parentForm = parent[9] ? JSON.parse(parent[9]) : {}; } catch {}

    // R1 for a first issue, R(n+1) for a PI already revised n times. Counted
    // across the whole family so a gap can never re-issue a number.
    const base = _piBaseNo(piNo);
    const nextRev = logRows.reduce((n, r) => Math.max(n, _piBaseNo(r[0]) === base ? _piRevNo(r[0]) : 0), 0) + 1;
    const newPiNo = `${base} R${nextRev}`;

    // The rate is decided on a permission-gated screen, so a revision must not
    // become a back door for typing one in: rates are read off the PARENT's
    // stored form, never off this request. A line keeps its rate only when its
    // model + size + name matches exactly one line of the parent — anything
    // added, ambiguous or re-specced comes through unpriced and goes back
    // through Add Price. Rewording only a line's description must not cost it
    // its rate, so a miss on model + size + name falls back to model + size
    // when that too matches exactly one parent line.
    const rateKey = (it) => [it.modelNo, it.size, it.itemName].map(v => String(v || '').trim().toLowerCase()).join('|');
    const looseKey = (it) => [it.modelNo, it.size].map(v => String(v || '').trim().toLowerCase()).join('|');
    const parentRates = new Map();
    const parentLoose = new Map();
    (Array.isArray(parentForm.items) ? parentForm.items : []).forEach(it => {
      const k = rateKey(it);
      parentRates.set(k, parentRates.has(k) ? null : (it.rate ?? ''));
      if (String(it.modelNo || '').trim()) {
        const lk = looseKey(it);
        parentLoose.set(lk, parentLoose.has(lk) ? null : (it.rate ?? ''));
      }
    });
    let allPriced = true;
    cleanItems.forEach(it => {
      let carried = parentRates.get(rateKey(it));
      if (carried == null && String(it.modelNo || '').trim()) carried = parentLoose.get(looseKey(it));
      it.rate = (carried == null ? '' : carried);
      if (!String(it.rate).trim()) allPriced = false;
    });
    const status = (allPriced && parentStatus === 'Priced') ? 'Priced' : 'Draft';

    const form = _piFormFromBody(b, req.session.user, cleanItems);
    form.revisionOf = piNo;
    form.revisionNo = nextRev;
    form.revisionNote = String(b.revisionNote || '').trim();

    const meta = await _piSheetMeta(_piFyLabel(b.date));
    await _ensurePiTemplate(sheets, meta);
    const { templateSheetId } = meta;
    await _fillPiTemplate(sheets, { ...form, piNo: newPiNo }, templateSheetId);
    const { totalAmount, pdfLink } = await _finishPiSubmission(sheets, newPiNo, templateSheetId, PI_FMT.priceLabels(form.priceType, form.currency, form.rateBasis), cleanItems.length);

    await ensureLogTab(PI_CREATION_SHEET_ID, PI_CREATION_LOG_TAB, PI_LOG_HEADER);
    await appendLogRow(PI_CREATION_SHEET_ID, PI_CREATION_LOG_TAB, [
      "'" + newPiNo, "'" + b.date, form.buyerName, totalAmount ?? '', pdfLink || '', req.session.user.name || '', _timestampForSheet(),
      // Whoever priced the parent priced these lines too — the revision only
      // carried their figures over.
      status === 'Priced' ? (parent[7] || '') : '', status === 'Priced' ? (parent[8] || '') : '',
      JSON.stringify(form),
      status,
    ]);

    // Only after the revision is safely logged — a failure above must leave
    // the parent live rather than superseded by a PI that does not exist.
    await _setLogRowStatus(PI_CREATION_SHEET_ID, PI_CREATION_LOG_TAB, piNo, 'K', 'Superseded');
    _piPricingCache = null;
    if (status !== 'Priced') {
      _notifyPiPricers({ piNo: newPiNo, buyerName: form.buyerName, createdBy: req.session.user.name || '', items: cleanItems, pdfLink, revisedFrom: piNo })
        .catch(e => console.error('[proforma-invoice] pricing notification failed:', e.message));
    }

    // No new Export Marketing FMS row: the parent PI already opened one and
    // the export team follows the deal, not each revision of the paperwork.
    return res.json({ success: true, piNumber: newPiNo, pdfLink, status, revisedFrom: piNo, ratesCarried: status === 'Priced' });
  } catch (e) {
    console.error('[proforma-invoice] revise failed:', e.message);
    return res.status(500).json({ error: e.message });
  }
}));

// GET /api/proforma-invoice/list — recent PIs, newest first, capped at 200 —
// same shape as PO/PR/GRN's own /list routes. `canSetPrice` is computed
// server-side (per current user + Draft-only) so the frontend never has to
// re-derive the permission logic itself.
app.get('/api/proforma-invoice/list', requireAuth, async (req, res) => {
  try {
    const auth = getGoogleAuth();
    if (!auth) return res.status(500).json({ error: 'Google Sheets is not configured on this server' });
    const { google } = require('googleapis');
    const sheets = google.sheets({ version: 'v4', auth });
    const result = await sheets.spreadsheets.values.get({ spreadsheetId: PI_CREATION_SHEET_ID, range: `'${PI_CREATION_LOG_TAB}'!A2:K`, valueRenderOption: 'FORMATTED_VALUE' });
    const canSetPrice = await userCanUseFeature(req.session.user, 'proforma-invoice', 'set_price');
    const rows = (result.data.values || []).map(r => {
      let form = null;
      try { form = r[9] ? JSON.parse(r[9]) : null; } catch {}
      const status = r[10] || 'Draft';
      return {
        piNo: r[0] || '', date: _sheetDateToIso(r[1]), buyer: r[2] || '', total: r[3] || '', pdfLink: r[4] || '',
        createdBy: r[5] || '', createdAt: r[6] || '', pricedBy: r[7] || '', pricedAt: r[8] || '',
        // Draft → Add Price in place; Priced → Edit Price, which re-issues
        // the PI as its next revision (see PUT /price).
        form, status, canSetPrice: canSetPrice && (status === 'Draft' || status === 'Priced'),
        // Only the live copy of a PI can be revised — not a cancelled one, and
        // not one that has already been superseded by its own revision.
        canRevise: status === 'Draft' || status === 'Priced',
      };
    }).reverse().slice(0, 200);
    return res.json(rows);
  } catch (e) {
    if (/unable to parse range/i.test(e.message || '')) return res.json([]);
    return res.status(500).json({ error: e.message });
  }
});

// GET /api/proforma-invoice/last-prices?piNo=... — for the Add Price screen:
// the most recent rate THIS buyer was quoted for each of this PI's items, read
// off earlier PIs on the same log. Once a PI is priced (which is what closes
// the FMS "Add Pricing" step), its rates become the "last price" the next PI
// for that buyer shows. Returned aligned to the PI's own item order, because
// rates are keyed by row index everywhere else on this screen.
app.get('/api/proforma-invoice/last-prices', requireAuth, async (req, res) => {
  try {
    const piNo = String(req.query.piNo || '').trim();
    if (!piNo) return res.status(400).json({ error: 'piNo is required' });
    const auth = getGoogleAuth();
    if (!auth) return res.status(500).json({ error: 'Google Sheets is not configured on this server' });
    const { google } = require('googleapis');
    const sheets = google.sheets({ version: 'v4', auth });
    const result = await sheets.spreadsheets.values.get({ spreadsheetId: PI_CREATION_SHEET_ID, range: `'${PI_CREATION_LOG_TAB}'!A2:K`, valueRenderOption: 'FORMATTED_VALUE' });
    const rows = result.data.values || [];

    const target = rows.find(r => String(r[0] || '').trim() === piNo);
    if (!target) return res.status(404).json({ error: 'PI ' + piNo + ' is not on the PI log' });
    let targetForm = {};
    try { targetForm = target[9] ? JSON.parse(target[9]) : {}; } catch {}

    // Same forgiving key the frontend's buyer matcher uses — "M/s. Alfa
    // Trading LLC" and "ALFA TRADING LLC" are the same client.
    const buyerKey = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    const wantBuyer = buyerKey(targetForm.buyerName || target[2]);
    // Model No. + size identifies the goods (the same model sells at several
    // sizes); pre-export-format Drafts carried itemCode/description instead.
    const itemKey = (it) => {
      const id = String(it.modelNo || it.itemCode || it.itemName || it.description || '').trim().toLowerCase();
      return id ? id + '|' + String(it.size || '').trim().toLowerCase() : '';
    };

    // Log order is chronological, so a plain overwrite leaves the latest
    // quote standing. Superseded PIs count too — they were real quotes to
    // this buyer, and a revision's own row lands after its parent's anyway.
    const byKey = new Map();
    const byModel = new Map();
    for (const r of rows) {
      const rowPi = String(r[0] || '').trim();
      if (!rowPi || rowPi === piNo) continue;
      const status = r[10] || 'Draft';
      if (status !== 'Priced' && status !== 'Superseded') continue;
      if (buyerKey(r[2]) !== wantBuyer) continue;
      let form = null;
      try { form = r[9] ? JSON.parse(r[9]) : null; } catch {}
      if (!form || !Array.isArray(form.items)) continue;
      for (const it of form.items) {
        const rate = String(it.rate ?? '').trim();
        if (!rate || !parseFloat(rate)) continue;
        const key = itemKey(it);
        if (!key) continue;
        const rec = {
          rate,
          priceType: form.priceType || '',
          currency: form.currency || '',
          piNo: rowPi,
          date: _sheetDateToIso(r[1]),
        };
        byKey.set(key, rec);
        byModel.set(key.split('|')[0], rec);   // size-blind fallback
      }
    }

    const lastPrices = (Array.isArray(targetForm.items) ? targetForm.items : []).map(it => {
      const key = itemKey(it);
      if (!key) return null;
      return byKey.get(key) || byModel.get(key.split('|')[0]) || null;
    });

    // The export team's own CBM / rate sheet, beside the log's memory: what
    // this party was last quoted there, and the sheet's cost / rate-per-kg /
    // minimum working for the item. An unreachable sheet costs only this.
    let sheetRates = [];
    try {
      sheetRates = await _piSheetRatesFor(targetForm.buyerName || target[2], Array.isArray(targetForm.items) ? targetForm.items : []);
    } catch (e) {
      console.error('[proforma-invoice] rate sheet read failed:', e.message);
    }
    return res.json({ piNo, lastPrices, sheetRates, rateSheetUrl: PI_FMT.RATE_SOURCE.url });
  } catch (e) {
    if (/unable to parse range/i.test(e.message || '')) return res.json({ piNo: req.query.piNo, lastPrices: [], sheetRates: [], rateSheetUrl: PI_FMT.RATE_SOURCE.url });
    return res.status(500).json({ error: e.message });
  }
});

// ── The export team's CBM / rate sheet ──────────────────────────────────────
// Sheet1 of the "PI Export (Final)" workbook (see RATE_SOURCE in
// backend/lib/pi-format.js); parsed and matched by backend/lib/pi-rates.js.
// Read here and cached like the product catalog.
let _piRateCache = null; // { at, items, parties }
const PI_RATE_TTL_MS = 10 * 60 * 1000;

async function _loadPiRateSheet() {
  if (_piRateCache && (Date.now() - _piRateCache.at) < PI_RATE_TTL_MS) return _piRateCache;
  const auth = getGoogleAuth();
  if (!auth) return { items: [], parties: [] };
  const { google } = require('googleapis');
  const sheets = google.sheets({ version: 'v4', auth });
  const src = PI_FMT.RATE_SOURCE;
  const result = await sheets.spreadsheets.values.get({
    spreadsheetId: src.spreadsheetId,
    range: `'${src.tab}'!${src.range}`,
    valueRenderOption: 'FORMATTED_VALUE',
  });
  const parsed = PI_RATES.parseRateSheet(result.data.values || [], src);
  _piRateCache = { at: Date.now(), items: parsed.items, parties: parsed.parties };
  return _piRateCache;
}

// One entry per PI line, in the PI's own order — see sheetRatesFor().
async function _piSheetRatesFor(buyerName, items) {
  return PI_RATES.sheetRatesFor(await _loadPiRateSheet(), buyerName, items);
}

// GET /api/proforma-invoice/buyer-codes?buyer=... — the client's own product
// codes this buyer has used on earlier PIs, keyed by our model number (+ size),
// so a line picked on a new PI for the same buyer starts with the code they
// know rather than a blank. Latest PI wins where a buyer changed a code.
app.get('/api/proforma-invoice/buyer-codes', requireAuth, async (req, res) => {
  try {
    const buyer = String(req.query.buyer || '').trim();
    if (!buyer) return res.json({ codes: {} });
    const auth = getGoogleAuth();
    if (!auth) return res.status(500).json({ error: 'Google Sheets is not configured on this server' });
    const { google } = require('googleapis');
    const sheets = google.sheets({ version: 'v4', auth });
    const result = await sheets.spreadsheets.values.get({ spreadsheetId: PI_CREATION_SHEET_ID, range: `'${PI_CREATION_LOG_TAB}'!A2:K`, valueRenderOption: 'FORMATTED_VALUE' });
    const want = _piConsigneeKey(buyer);
    const codes = {};
    for (const r of (result.data.values || [])) {
      if (_piConsigneeKey(r[2]) !== want) continue;
      let form = null;
      try { form = r[9] ? JSON.parse(r[9]) : null; } catch {}
      for (const it of (form && Array.isArray(form.items) ? form.items : [])) {
        const code = String(it.clientCode || '').trim();
        const model = String(it.modelNo || '').trim().toLowerCase();
        if (!code || !model) continue;
        codes[model + '|' + PI_RATES.sizeKey(it.size)] = code;
        codes[model] = code;
      }
    }
    return res.json({ codes });
  } catch (e) {
    if (/unable to parse range/i.test(e.message || '')) return res.json({ codes: {} });
    return res.status(500).json({ error: e.message });
  }
});

// GET /api/proforma-invoice/buyer-item-specs?buyer=... — same idea and same
// buyer-codes scan above, for the physical specs (Per Box Dozen Packing, CBM
// per box, Weight per piece) instead of the client code. Those three come off
// the product master by default (see /api/proforma-invoice/items), but the
// export team routinely corrects them per buyer on the line — a box count or
// CBM fix made on one PI used to only ever help that one PI. Any status
// counts (unlike last-prices below, packing/CBM are set at create time, not
// pricing time), latest PI wins on a conflict.
app.get('/api/proforma-invoice/buyer-item-specs', requireAuth, async (req, res) => {
  try {
    const buyer = String(req.query.buyer || '').trim();
    if (!buyer) return res.json({ specs: {} });
    const auth = getGoogleAuth();
    if (!auth) return res.status(500).json({ error: 'Google Sheets is not configured on this server' });
    const { google } = require('googleapis');
    const sheets = google.sheets({ version: 'v4', auth });
    const result = await sheets.spreadsheets.values.get({ spreadsheetId: PI_CREATION_SHEET_ID, range: `'${PI_CREATION_LOG_TAB}'!A2:K`, valueRenderOption: 'FORMATTED_VALUE' });
    const want = _piConsigneeKey(buyer);
    const specs = {};
    for (const r of (result.data.values || [])) {
      if (_piConsigneeKey(r[2]) !== want) continue;
      const piNo = String(r[0] || '').trim();
      let form = null;
      try { form = r[9] ? JSON.parse(r[9]) : null; } catch {}
      for (const it of (form && Array.isArray(form.items) ? form.items : [])) {
        const model = String(it.modelNo || '').trim().toLowerCase();
        if (!model) continue;
        const packing = String(it.packing ?? '').trim();
        const cbmPerBox = String(it.cbmPerBox ?? '').trim();
        const weightPerPc = String(it.weightPerPc ?? '').trim();
        if (!packing && !cbmPerBox && !weightPerPc) continue;
        const rec = { packing, cbmPerBox, weightPerPc, piNo };
        specs[model + '|' + PI_RATES.sizeKey(it.size)] = rec;
        specs[model] = rec;
      }
    }
    return res.json({ specs });
  } catch (e) {
    if (/unable to parse range/i.test(e.message || '')) return res.json({ specs: {} });
    return res.status(500).json({ error: e.message });
  }
});

// ── PIs awaiting a price ────────────────────────────────────────────────────
// The FMS tracker is one way a Draft PI reaches the pricer; it depends on the
// tracker row having a planned date and on the pricer being that step's doer
// in the FMS config, and both have failed quietly ("PI gets created and goes
// to draft, doesn't come to me on my panel"). So the Dashboard also lists
// every Draft PI directly, for anyone who can price, straight off the PI log.
let _piPricingCache = null; // { at, rows }
const PI_PRICING_TTL_MS = 60 * 1000;

async function _piDraftRows() {
  if (_piPricingCache && (Date.now() - _piPricingCache.at) < PI_PRICING_TTL_MS) return _piPricingCache.rows;
  const auth = getGoogleAuth();
  if (!auth) return [];
  const { google } = require('googleapis');
  const sheets = google.sheets({ version: 'v4', auth });
  let values = [];
  try {
    const result = await sheets.spreadsheets.values.get({ spreadsheetId: PI_CREATION_SHEET_ID, range: `'${PI_CREATION_LOG_TAB}'!A2:K`, valueRenderOption: 'FORMATTED_VALUE' });
    values = result.data.values || [];
  } catch (e) {
    if (!/unable to parse range/i.test(e.message || '')) throw e;
  }
  const rows = values
    .filter(r => String(r[0] || '').trim() && (r[10] || 'Draft') === 'Draft')
    .map(r => {
      let form = null;
      try { form = r[9] ? JSON.parse(r[9]) : null; } catch {}
      return {
        piNo: String(r[0] || '').trim(), date: _sheetDateToIso(r[1]), buyer: r[2] || '',
        createdBy: r[5] || '', createdAt: r[6] || '',
        itemCount: form && Array.isArray(form.items) ? form.items.length : 0,
      };
    });
  _piPricingCache = { at: Date.now(), rows };
  return rows;
}

// Who is told when a PI needs pricing. app_config 'pi_pricing_notify' (a JSON
// array or comma list of emails or login names) when it is set; otherwise
// whoever has actually priced a PI on the log, plus the tracker's default
// assignee — the people doing the job, without anyone having to configure it.
async function _piPricerRecipients() {
  const out = new Map();
  const add = (u) => { const e = String(u?.email || '').trim().toLowerCase(); if (e && !out.has(e)) out.set(e, { name: u.name || '', email: e }); };
  let configured = [];
  try {
    const rows = await q(`SELECT "value" FROM app_config WHERE "key" = 'pi_pricing_notify'`);
    const raw = rows.length ? String(rows[0].value || '').trim() : '';
    if (raw) {
      try { const parsed = JSON.parse(raw); configured = Array.isArray(parsed) ? parsed : [raw]; }
      catch { configured = raw.split(/[,;\n]+/); }
    }
  } catch {}
  configured = configured.map(s => String(s || '').trim()).filter(Boolean);
  if (configured.length) {
    for (const entry of configured) {
      if (entry.includes('@')) { add({ email: entry }); continue; }
      const users = await q('SELECT id, name, email FROM users WHERE LOWER(name) = LOWER($1)', [entry]).catch(() => []);
      users.forEach(add);
    }
    return [...out.values()];
  }
  const names = new Set([PI_FMT.FMS_TRACKER.defaultAssignee]);
  try {
    const auth = getGoogleAuth();
    if (auth) {
      const { google } = require('googleapis');
      const sheets = google.sheets({ version: 'v4', auth });
      const result = await sheets.spreadsheets.values.get({ spreadsheetId: PI_CREATION_SHEET_ID, range: `'${PI_CREATION_LOG_TAB}'!H2:H1000`, valueRenderOption: 'FORMATTED_VALUE' });
      for (const r of (result.data.values || [])) { const n = String(r[0] || '').trim(); if (n) names.add(n); }
    }
  } catch {}
  for (const n of names) {
    // "Vishal Jaga--Admin" is how the log spells a login name with its role
    // suffixed; the users table has the bare name.
    const bare = n.replace(/--.*$/, '').trim();
    const exact = await q('SELECT id, name, email FROM users WHERE LOWER(name) = LOWER($1)', [bare]).catch(() => []);
    if (exact.length) { exact.forEach(add); continue; }
    const first = bare.split(/\s+/)[0];
    if (first.length >= 4) {
      const like = await q('SELECT id, name, email FROM users WHERE LOWER(name) LIKE LOWER($1)', [first + '%']).catch(() => []);
      if (like.length === 1) add(like[0]);
    }
  }
  return [...out.values()];
}

async function _notifyPiPricers({ piNo, buyerName, createdBy, items, pdfLink, revisedFrom }) {
  const mailer = getMailer();
  if (!mailer) return;
  const recipients = await _piPricerRecipients();
  if (!recipients.length) { console.log('[proforma-invoice] nobody to notify for pricing of', piNo); return; }
  const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const lines = (items || []).slice(0, 15).map(it =>
    `<tr><td style="padding:4px 8px;border-bottom:1px solid #f1f5f9">${esc(it.modelNo)}</td><td style="padding:4px 8px;border-bottom:1px solid #f1f5f9">${esc(it.itemName)}</td><td style="padding:4px 8px;border-bottom:1px solid #f1f5f9">${esc(it.size)}</td><td style="padding:4px 8px;border-bottom:1px solid #f1f5f9;text-align:right">${esc(it.qty)}</td></tr>`).join('');
  const more = (items || []).length > 15 ? `<p style="color:#64748b;font-size:12px">…and ${items.length - 15} more lines.</p>` : '';
  const link = `${APP_ORIGIN}/#proforma-invoice`;
  await mailer.sendMail({
    from: `"Lallubhai Amichand ERP" <${process.env.SMTP_USER}>`,
    to: recipients.map(r => r.email).join(', '),
    subject: `PI ${piNo} is waiting for its price — ${buyerName}`,
    html: `
      <div style="font-family:Arial,sans-serif;max-width:560px;padding:24px;border:1px solid #e2e8f0;border-radius:8px">
        <h2 style="color:#0f172a;margin:0 0 12px;font-size:17px">Proforma Invoice ${esc(piNo)} needs a price</h2>
        <p style="color:#374151;margin:0 0 12px">${esc(createdBy || 'Someone')} ${revisedFrom ? 'issued this revision of ' + esc(revisedFrom) : 'created this PI'} for <b>${esc(buyerName)}</b>. It is on the PI List as a Draft until a rate is added.</p>
        <table style="width:100%;border-collapse:collapse;font-size:13px;margin:12px 0">
          <tr style="background:#f8fafc"><th style="padding:6px 8px;text-align:left">Model</th><th style="padding:6px 8px;text-align:left">Item</th><th style="padding:6px 8px;text-align:left">Size</th><th style="padding:6px 8px;text-align:right">Qty</th></tr>
          ${lines}
        </table>
        ${more}
        <p style="margin:16px 0"><a href="${link}" style="display:inline-block;padding:10px 18px;background:#1d4ed8;color:#fff;text-decoration:none;border-radius:6px;font-weight:700">Open the PI List to add the price</a></p>
        ${pdfLink ? `<p style="font-size:12px;color:#64748b">Unpriced PDF: <a href="${esc(pdfLink)}">${esc(pdfLink)}</a></p>` : ''}
        <p style="color:#94a3b8;font-size:12px;margin-top:24px">This is an automated notification from the ERP. Change who receives it under app_config "pi_pricing_notify".</p>
      </div>`,
  });
  console.log('[proforma-invoice] pricing notification for', piNo, 'sent to', recipients.map(r => r.email).join(', '));
}

// Marks the Export Marketing FMS tracker's "Add Pricing" step done for one PI,
// with the same next-step email the manual Mark-as-Done path sends. Returns
// true only when this call is what actually closed the step.
async function _closePiPricingStep(piNo, userName) {
  if (!FMS_ENABLED) return false;
  try {
    const done = await fmsSheet.completePiPricingStep({ piNo, userName });
    if (!done || done.alreadyDone) return false;
    sendFmsNextStepEmail({ sheet: done.sheet, step: done.step, rowNumber: done.rowNumber, doneByName: userName })
      .catch(e => console.error('[fms-mail] next-step notification failed:', e.message));
    return true;
  } catch (e) {
    console.error('[proforma-invoice] could not close the FMS pricing step for', piNo + ':', e.message);
    return false;
  }
}

// The same closing move for the other two app-page steps: raising an Order
// Sheet closes any "Order Sheet" step tracking that PI, and saving a Packing
// List closes any "Packing List" step tracking those orders — each with the
// same next-step email the manual Mark-as-Done path sends.
async function _closeFmsAppPageSteps(kind, keys, userName) {
  if (!FMS_ENABLED) return;
  try {
    const closed = await fmsSheet.completeAppPageSteps({ kind, keys, userName });
    for (const done of closed) {
      sendFmsNextStepEmail({ sheet: done.sheet, step: done.step, rowNumber: done.rowNumber, doneByName: userName })
        .catch(e => console.error('[fms-mail] next-step notification failed:', e.message));
    }
  } catch (e) {
    console.error('[fms] could not close the', kind, 'step for', keys.join(', ') + ':', e.message);
  }
}

// A repeatable Extra Charges / Special Discount line from the Add Price
// screen — whole-PI, not per item, and there can be more than one of each
// (freight, handling, a loyalty discount, ...). A row with neither a label
// nor an amount is a blank trailing entry the UI leaves for the next
// addition, dropped here rather than rejected.
function _piCleanChargeLines(raw) {
  return (Array.isArray(raw) ? raw : [])
    .map(x => ({ label: String(x?.label || '').trim(), amount: x?.amount }))
    .filter(x => x.label || (x.amount !== undefined && x.amount !== null && String(x.amount).trim() !== ''));
}

// One composed line for the printed PI (e.g. "Extra Charges — Freight:
// 500.00, Handling: 200.00") plus the summed figure the Grand Total formula
// reads (see PI_FMT.CELLS.extraChargesAmount/discountAmount).
function _piChargesLabel(lines, fallback) {
  return lines.length
    ? fallback + ' — ' + lines.map(x => (x.label || 'Item') + ': ' + x.amount.toFixed(2)).join(', ')
    : fallback;
}

// PUT /api/proforma-invoice/price?piNo=... — Admin (or a User explicitly
// granted the 'set_price' feature via Users → Access tab) stage. Loads the
// PI's own stored Form JSON for buyer/item/qty details (the template tab may
// belong to a different, newer PI by now), merges in rate/GST/freight, does
// a full re-fill + re-export, then updates the SAME log row in place.
app.put('/api/proforma-invoice/price', requireAuth, sheetSerialised('pi', async (req, res) => {
  try {
    const piNo = req.query.piNo;
    if (!piNo) return res.status(400).json({ error: 'piNo is required' });
    const allowed = await userCanUseFeature(req.session.user, 'proforma-invoice', 'set_price');
    if (!allowed) return res.status(403).json({ error: 'You do not have permission to add price to a Proforma Invoice' });

    const auth = getGoogleAuth();
    if (!auth) return res.status(500).json({ error: 'Google Sheets is not configured on this server' });
    const { google } = require('googleapis');
    const sheets = google.sheets({ version: 'v4', auth });

    const rowIndex = await _findRowIndexByKey(PI_CREATION_SHEET_ID, PI_CREATION_LOG_TAB, piNo);
    const rowRes = await sheets.spreadsheets.values.get({ spreadsheetId: PI_CREATION_SHEET_ID, range: `'${PI_CREATION_LOG_TAB}'!A${rowIndex + 1}:K${rowIndex + 1}`, valueRenderOption: 'FORMATTED_VALUE' });
    const rowVals = rowRes.data.values?.[0] || [];
    const piStatus = rowVals[10] || 'Draft';
    if (piStatus === 'Cancelled') return res.status(400).json({ error: 'This Proforma Invoice has been cancelled' });
    if (piStatus === 'Superseded') return res.status(400).json({ error: `${piNo} has already been revised — edit the price on its latest revision instead` });
    // Re-pricing a Priced PI (a wrong rate, a charge added afterwards) must
    // not silently overwrite a document the buyer may already hold, so it is
    // issued as the next revision instead — same as Revise, which keeps the
    // old row and PDF as Superseded. A Draft is still priced in place.
    const asRevision = piStatus === 'Priced';
    let existingForm = {};
    try { existingForm = rowVals[9] ? JSON.parse(rowVals[9]) : {}; } catch {}

    // Rates arrive keyed by row index, not by model number — an export PI can
    // legitimately list the same model twice at different sizes, and keying by
    // code would price both rows off whichever one was sent last.
    const rateByIndex = {};
    (Array.isArray(req.body?.items) ? req.body.items : []).forEach(it => {
      if (it && it.index != null && !isNaN(parseInt(it.index, 10))) rateByIndex[parseInt(it.index, 10)] = it.rate;
    });
    // Drafts raised before the export format existed carry itemCode/description
    // instead of modelNo/itemName. Map them across rather than printing a PI
    // with two blank columns.
    // The item description is editable on this screen too — the pricer is
    // often the one who spots a wording fix, and it does not touch the rate.
    // Blank means "keep what it was", never "erase the description".
    const nameByIndex = {};
    (Array.isArray(req.body?.items) ? req.body.items : []).forEach(it => {
      const name = String(it?.itemName ?? '').trim();
      if (it && it.index != null && name) nameByIndex[parseInt(it.index, 10)] = name;
    });
    const mergedItems = (existingForm.items || []).map((it, i) => ({
      ...it,
      modelNo: it.modelNo || it.itemCode || '',
      itemName: nameByIndex[i] || it.itemName || it.description || '',
      rate: rateByIndex[i] ?? it.rate,
    }));

    // A rate was accepted as-is before — negative, zero or non-numeric text
    // all landed straight on a document already emailed to the buyer, either
    // printing the bad value literally or breaking the sheet's own
    // QTY*RATE amount formula. Blank/unset (not yet priced) is still fine.
    for (const it of mergedItems) {
      if (it.rate === undefined || it.rate === null || it.rate === '') continue;
      const n = Number(it.rate);
      if (!Number.isFinite(n) || n <= 0) {
        return res.status(400).json({ error: `Invalid rate "${it.rate}" for ${it.modelNo || it.itemName || 'an item'} — rate must be a positive number` });
      }
    }

    // Price basis and currency are chosen here, alongside the rates — the two
    // labels the whole printed document is built from. Only values off the
    // known lists are accepted: a typo would otherwise print on the PI as the
    // buyer's price basis. Re-pricing without sending them keeps what the PI
    // already had.
    const wantType = String(req.body?.priceType || '').trim();
    // Rate per Pc (default) or per Kg — see PI_FMT.RATE_BASES.
    const wantBasis = String(req.body?.rateBasis || '').trim().toLowerCase();
    if (wantBasis && !PI_FMT.RATE_BASES[wantBasis]) return res.status(400).json({ error: 'Rate must be per Pc or per Kg' });
    const wantCurrency = String(req.body?.currency || '').trim().toUpperCase();
    if (wantType && !PI_FMT.PRICE_TYPES.includes(wantType)) {
      return res.status(400).json({ error: `Price type must be one of ${PI_FMT.PRICE_TYPES.join(', ')}` });
    }
    if (wantCurrency && !PI_FMT.CURRENCIES[wantCurrency]) {
      return res.status(400).json({ error: `Currency must be one of ${Object.keys(PI_FMT.CURRENCIES).join(', ')}` });
    }
    // The pricer's own working figure — the rate per kg the per-piece rates
    // were derived from. Not printed; kept with the PI "for my record", which
    // is what the Add Price screen shows back the next time it is opened.
    const ratePerKg = parseFloat(req.body?.ratePerKg);

    // Extra Charges / Special Discount — whole-PI, can be more than one of
    // each. Every line needs a positive amount; a bad one is rejected outright
    // rather than silently dropped or zeroed, same as an invalid rate above.
    const extraChargeLines = _piCleanChargeLines(req.body?.extraCharges);
    const discountLines = _piCleanChargeLines(req.body?.specialDiscounts);
    for (const [kind, lines] of [['Extra Charges', extraChargeLines], ['Special Discount', discountLines]]) {
      for (const x of lines) {
        const n = parseFloat(x.amount);
        if (!Number.isFinite(n) || n <= 0) {
          return res.status(400).json({ error: `${kind}: "${x.label || 'a line'}" needs an amount greater than 0` });
        }
        x.amount = n;
      }
    }
    const extraChargesTotal = extraChargeLines.reduce((s, x) => s + x.amount, 0);
    const discountTotal = discountLines.reduce((s, x) => s + x.amount, 0);

    const pricedForm = {
      ...existingForm,
      items: mergedItems,
      priceType: wantType || existingForm.priceType || PI_FMT.PRICE_DEFAULT.priceType,
      currency: wantCurrency || existingForm.currency || PI_FMT.PRICE_DEFAULT.currency,
      rateBasis: wantBasis || existingForm.rateBasis || 'pc',
      ratePerKg: ratePerKg > 0 ? ratePerKg : (existingForm.ratePerKg || ''),
      extraCharges: extraChargeLines,
      specialDiscounts: discountLines,
      extraChargesLabel: _piChargesLabel(extraChargeLines, 'Extra Charges'),
      extraChargesAmount: extraChargesTotal,
      discountLabel: _piChargesLabel(discountLines, 'Special Discount'),
      discountAmount: discountTotal,
    };

    if (asRevision) {
      const logRes = await sheets.spreadsheets.values.get({ spreadsheetId: PI_CREATION_SHEET_ID, range: `'${PI_CREATION_LOG_TAB}'!A2:A`, valueRenderOption: 'FORMATTED_VALUE' });
      const base = _piBaseNo(piNo);
      const nextRev = (logRes.data.values || []).reduce((n, r) => Math.max(n, _piBaseNo(r[0]) === base ? _piRevNo(r[0]) : 0), 0) + 1;
      const newPiNo = `${base} R${nextRev}`;
      pricedForm.revisionOf = piNo;
      pricedForm.revisionNo = nextRev;
      pricedForm.revisionNote = 'Price revised';

      const meta = await _piSheetMeta(_piFyLabel(existingForm.date));
      await _ensurePiTemplate(sheets, meta);
      const { templateSheetId } = meta;
      await _fillPiTemplate(sheets, { ...pricedForm, piNo: newPiNo }, templateSheetId);
      const { totalAmount, pdfLink } = await _finishPiSubmission(sheets, newPiNo, templateSheetId, PI_FMT.priceLabels(pricedForm.priceType, pricedForm.currency, pricedForm.rateBasis), mergedItems.length);

      await ensureLogTab(PI_CREATION_SHEET_ID, PI_CREATION_LOG_TAB, PI_LOG_HEADER);
      await appendLogRow(PI_CREATION_SHEET_ID, PI_CREATION_LOG_TAB, [
        "'" + newPiNo, "'" + (existingForm.date || rowVals[1] || ''), pricedForm.buyerName || rowVals[2] || '', totalAmount ?? '', pdfLink || '',
        rowVals[5] || '', _timestampForSheet(), req.session.user.name || '', _timestampForSheet(),
        JSON.stringify(pricedForm), 'Priced',
      ]);
      // Only once the revision is safely logged — same order as the revise
      // route, so a failure above leaves the parent live.
      await _setLogRowStatus(PI_CREATION_SHEET_ID, PI_CREATION_LOG_TAB, piNo, 'K', 'Superseded');
      _piPricingCache = null;
      // The tracker's "Add Pricing" step closed when the parent was first
      // priced — nothing to close again.
      return res.json({ success: true, piNo: newPiNo, revisedFrom: piNo, totalAmount, pdfLink, fmsStepDone: false });
    }

    const meta = await _piSheetMeta(_piFyLabel(existingForm.date));
    await _ensurePiTemplate(sheets, meta);
    const { templateSheetId } = meta;
    await _fillPiTemplate(sheets, { ...pricedForm, piNo }, templateSheetId);
    const { totalAmount, pdfLink } = await _finishPiSubmission(sheets, piNo, templateSheetId, PI_FMT.priceLabels(pricedForm.priceType, pricedForm.currency, pricedForm.rateBasis), mergedItems.length);

    await _updateLogRowCells(PI_CREATION_SHEET_ID, PI_CREATION_LOG_TAB, piNo, {
      D: totalAmount ?? '', E: pdfLink || rowVals[4] || '', H: req.session.user.name || '', I: _timestampForSheet(),
      J: JSON.stringify(pricedForm), K: 'Priced',
    });
    _piPricingCache = null;

    // Pricing the PI IS the export tracker's "Add Pricing" step, so close it
    // here rather than making the same person go back and tick it off. Never
    // fatal: the price is already saved by this point, and a tracker that is
    // unreachable (or simply not configured) must not turn a successful
    // pricing into an error.
    const fmsStepDone = await _closePiPricingStep(piNo, req.session.user.name || '');

    return res.json({ success: true, piNo, totalAmount, pdfLink, fmsStepDone });
  } catch (e) {
    console.error('[proforma-invoice] price update failed:', e.message);
    return res.status(e.notFound ? 404 : 500).json({ error: e.message });
  }
}));

// PUT /api/proforma-invoice/cancel?piNo=... — same Cancel-in-place pattern
// as PO/PR/GRN: flips Status only, never deletes the row or touches the
// archived PDF. Available at any status (Draft or Priced), same precedent.
app.put('/api/proforma-invoice/cancel', requireAuth, async (req, res) => {
  try {
    const piNo = req.query.piNo;
    if (!piNo) return res.status(400).json({ error: 'piNo is required' });
    await _setLogRowStatus(PI_CREATION_SHEET_ID, PI_CREATION_LOG_TAB, piNo, 'K', 'Cancelled');
    return res.json({ success: true });
  } catch (e) { return res.status(e.notFound ? 404 : 500).json({ error: e.message }); }
});

// Owner-only — see SUPER_ADMIN_EMAIL. Worth knowing before using it on a PI:
// the next PI number is the highest one on this log plus one, so deleting the
// most recent PI hands its number to the next one raised — while the PDF of
// the deleted one may already be with the buyer. Cancel (which keeps the row
// and burns the number) is the safer move in almost every case.
app.delete('/api/proforma-invoice', requireAuth, requireSuperAdmin, async (req, res) => {
  try {
    const piNo = req.query.piNo;
    if (!piNo) return res.status(400).json({ error: 'piNo is required' });
    await _deleteLogRowByKey(PI_CREATION_SHEET_ID, PI_CREATION_LOG_TAB, piNo);
    return res.json({ success: true });
  } catch (e) { return res.status(e.notFound ? 404 : 500).json({ error: e.message }); }
});

// ── Order Sheet ───────────────────────────────────────────────────────────
// Raised once a PI is final and the advance has landed. Same buyer and the
// same lines as the PI, with NO money anywhere on the page — see
// backend/lib/order-sheet-format.js for why it is not simply a second PI.
//
// It lives in the PI's own workbook, on the "Order sheet" tab painted by
// scripts/build-order-sheet.js, and is logged to "ERP Order sheet Log" the
// same way every PI is logged to "ERP PI Log".
const OS_FMT = require('./backend/lib/order-sheet-format.js');
const OS_XLSX = require('./backend/lib/order-sheet-xlsx.js');
const ORDER_SHEET_TAB = 'Order sheet';
const ORDER_LOG_TAB = 'ERP Order sheet Log';
const ORDER_NO_PREFIX = 'VTV/ORD';   // "VTV/ORD/001/26-27" — the PI series with ORD in it

function _orderNoFormat(seq, fy) {
  return `${ORDER_NO_PREFIX}/${String(seq).padStart(3, '0')}/${fy}`;
}

// Mirrors _piSeqOf: only THIS financial year's numbers count towards the next
// one, so the series restarts at 001 each April.
function _orderSeqOf(raw, fy) {
  const m = /^[A-Za-z]+\/[A-Za-z]+\/(\d+)\/(\d{2}-\d{2})$/i.exec(String(raw ?? '').trim());
  return m && m[2] === fy ? parseInt(m[1], 10) : 0;
}

async function _orderSheetMeta(fy) {
  const auth = getGoogleAuth();
  const { google } = require('googleapis');
  const sheets = google.sheets({ version: 'v4', auth });
  const meta = await sheets.spreadsheets.get({ spreadsheetId: PI_CREATION_SHEET_ID });
  const tpl = meta.data.sheets.find(s => s.properties.title === ORDER_SHEET_TAB);
  if (!tpl) throw new Error(`The "${ORDER_SHEET_TAB}" tab is missing from the PI workbook`);
  let maxSeq = 0;
  try {
    const logRes = await sheets.spreadsheets.values.get({ spreadsheetId: PI_CREATION_SHEET_ID, range: `'${ORDER_LOG_TAB}'!A2:A`, valueRenderOption: 'FORMATTED_VALUE' });
    for (const row of (logRes.data.values || [])) maxSeq = Math.max(maxSeq, _orderSeqOf(row[0], fy));
  } catch (e) {
    if (!/unable to parse range/i.test(e.message || '')) console.error('[order-sheet] log read for numbering failed:', e.message);
  }
  return { nextSeq: maxSeq + 1, templateSheetId: tpl.properties.sheetId };
}

// Same shape as _piCleanItems, minus the rate. Dropping it HERE rather than
// at the sheet is what guarantees a price can never reach an order sheet:
// there is no rate on the stored form, so there is nothing to print even if
// the request carried one.
function _orderCleanItems(b) {
  const items = (Array.isArray(b.items) ? b.items : [])
    .filter(it => it && (String(it.modelNo || '').trim() || String(it.itemName || '').trim()))
    .map(it => ({
      modelNo: String(it.modelNo || '').trim(),
      clientCode: String(it.clientCode || '').trim(),
      itemName: String(it.itemName || '').trim(),
      size: String(it.size || '').trim(),
      swg: String(it.swg || '').trim(),
      packing: String(it.packing || '').trim(),
      qty: it.qty, boxes: it.boxes, cbm: it.cbm, weight: it.weight,
      cbmPerBox: it.cbmPerBox,
      weightPerPc: it.weightPerPc,
      remarks: String(it.remarks || '').trim(),
      imageUrl: String(it.imageUrl || '').trim(),
    }));
  if (!items.length) return { items, error: 'Add at least one item' };
  // The template's item block grows to fit (see _withItemRows); the only
  // ceiling left is what one log row's Form JSON can store.
  if (items.length > TEMPLATE_MAX_ITEM_LINES) return { items, error: `An Order Sheet can hold up to ${TEMPLATE_MAX_ITEM_LINES} item lines and ${items.length} were sent. Split it across more than one order.` };
  return { items, error: null };
}

// Everything the printed Order Sheet needs, kept together so it can be
// re-rendered later from this one blob — same discipline as _piFormFromBody.
//
// The customer and the shipping terms come from the PI's OWN stored form and
// never from the request: the order confirms that PI, so it has to say what
// the PI said. Only the four order-side dates and the notes are the user's to
// give here.
function _orderFormFromBody(b, pi, user, cleanItems) {
  const p = pi || {};
  return {
    orderDate: String(b.orderDate || '').trim(),
    piNo: String(b.piNo || '').trim(),
    piDate: String(p.date || '').trim(),
    // The buyer's own order reference typed on the PI — printed on the order,
    // the packing list and both lists, so it is carried, never re-asked.
    buyerOrderNo: String(p.orderNo || '').trim(),
    advanceReceivedOn: String(b.advanceReceivedOn || '').trim(),
    deliveryDate: String(b.deliveryDate || '').trim(),
    buyerName: String(p.buyerName || '').trim(),
    buyerTrn: String(p.buyerTrn || '').trim(),
    buyerAddress1: String(p.buyerAddress1 || '').trim(),
    buyerAddress2: String(p.buyerAddress2 || '').trim(),
    buyerContact: String(p.buyerContact || '').trim(),
    buyerEmail: String(b.buyerEmail || '').trim(),
    paymentTerms: String(p.paymentTerms || '').trim(),
    portOfLoading: String(p.portOfLoading || '').trim(),
    portOfDischarge: String(p.portOfDischarge || '').trim(),
    placeOfDelivery: String(p.placeOfDelivery || '').trim(),
    shipmentNote: String(b.shipmentNote || p.shipmentNote || OS_FMT.DEFAULTS.shipmentNote).trim(),
    notes: (Array.isArray(b.notes) && b.notes.length ? b.notes : OS_FMT.DEFAULTS.notes)
      .map(t => String(t || '').trim()).filter(Boolean),
    madeBy: user.name || '',
    items: cleanItems,
  };
}

// Fills the "Order sheet" tab as a FULL rewrite of the current order — same
// rule as _fillPiTemplate: every mapped cell is written even when blank, or a
// leftover value from the previous order prints on this one.
//
// The template's 30-row item block grows to fit (see _withItemRows) — an
// order mirrors its PI's own lines, and a PI can run to 100, so a fixed
// 30-row cap was refusing a perfectly normal order ("Cannot proceed with
// creating an order sheet", 73 lines). The PDF export happens INSIDE the
// same _withItemRows call, before the extra rows are removed again, the same
// way PR/PO/GRN export while their own stretched block is still there —
// exporting after they are deleted would print only the first 30 lines.
// Returns the Drive PDF link (or null if the export itself failed; a Drive
// hiccup must never block the order from being created).
async function _fillOrderTemplate(sheets, form, templateSheetId) {
  const tab = ORDER_SHEET_TAB;
  const { LAYOUT: L, CELLS: C, ITEMS: IT } = OS_FMT;
  const items = form.items || [];

  return _withItemRows(sheets, PI_CREATION_SHEET_ID, templateSheetId, { firstRow: L.itemsFirstRow, lastRow: L.itemsLastRow }, items.length, async (at, extra) => {
  const lastItemRow = L.itemsLastRow + extra;

  await sheets.spreadsheets.values.batchClear({
    spreadsheetId: PI_CREATION_SHEET_ID,
    requestBody: { ranges: IT.clearRanges.map(([a, b]) => `'${tab}'!${a}${L.itemsFirstRow}:${b}${lastItemRow}`) },
  });

  // Photo merges left by the PREVIOUS order have to go before anything is
  // written: a value aimed at a cell swallowed by a merge never lands.
  const canGroupPhotos = templateSheetId != null;
  const photoColIdx = _piColIndex(IT.photoCol);
  if (canGroupPhotos) {
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId: PI_CREATION_SHEET_ID,
      requestBody: {
        requests: [{
          unmergeCells: {
            range: {
              sheetId: templateSheetId,
              startRowIndex: L.itemsFirstRow - 1, endRowIndex: lastItemRow,
              startColumnIndex: photoColIdx, endColumnIndex: photoColIdx + 1,
            },
          },
        }],
      },
    });
  }

  const capacity = lastItemRow - L.itemsFirstRow + 1;
  const photoGroups = _piPhotoGroups(items.slice(0, capacity));
  const photoRows = new Set(canGroupPhotos ? photoGroups.map(g => g.start) : items.map((_, i) => i));

  const data = [];
  const putRaw = (a1, value) => data.push({ range: `'${tab}'!${a1}`, values: [[value ?? '']] });
  const put = (a1, value) => putRaw(a1, _sheetText(value));
  const putText = (a1, value) => putRaw(a1, value ? "'" + value : '');   // force text, never a parsed date/number

  putText(C.orderNo, form.orderNo);
  putText(C.orderDate, _piDisplayDate(form.orderDate));
  putText(C.piNo, form.piNo);
  putText(C.piDate, _piDisplayDate(form.piDate));
  putText(C.advanceReceivedOn, _piDisplayDate(form.advanceReceivedOn));
  putText(C.deliveryDate, _piDisplayDate(form.deliveryDate));
  put(C.paymentTerms, form.paymentTerms);
  put(C.portOfLoading, form.portOfLoading);
  put(C.portOfDischarge, form.portOfDischarge);
  put(C.placeOfDelivery, form.placeOfDelivery);
  put(C.buyerName, form.buyerName);
  put(C.buyerTrn, form.buyerTrn);
  put(C.buyerAddress1, form.buyerAddress1);
  put(C.buyerAddress2, form.buyerAddress2);
  put(C.buyerContact, form.buyerContact);
  put(C.buyerEmail, form.buyerEmail);
  put(C.buyerOrderNo, form.buyerOrderNo ? 'Buyer Order No. : ' + form.buyerOrderNo : '');
  put(C.shipmentNote, form.shipmentNote);

  // Whatever the stored form says, verbatim — _orderFormFromBody has already
  // settled what an order with no notes of its own falls back to. These rows
  // sit BELOW the item block, so they move down with it — addressed through
  // `at` the same way a PR/PO/GRN's totals and signature block are.
  const notes = form.notes || [];
  for (let r = L.notesFirstRow; r <= L.notesLastRow; r++) put(at(`A${r}`), notes[r - L.notesFirstRow] || '');

  items.forEach((it, i) => {
    const row = L.itemsFirstRow + i;
    if (row > lastItemRow) return;   // cannot happen: the block was grown to fit
    put(`${IT.srNoCol}${row}`, i + 1);
    Object.entries(IT.fields).forEach(([field, col]) => put(`${col}${row}`, it[field]));
    put(`${IT.remarksCol}${row}`, it.remarks);
    putRaw(`${IT.photoCol}${row}`, photoRows.has(i) ? _piPhotoFormula(it.imageUrl) : '');
  });

  await sheets.spreadsheets.values.batchUpdate({ spreadsheetId: PI_CREATION_SHEET_ID, requestBody: { valueInputOption: 'USER_ENTERED', data } });

  // Collapse the unused tail of the (possibly stretched) table — hidden rows
  // are left out of the PDF export — and re-show whatever the previous order
  // had hidden.
  if (templateSheetId != null) {
    const firstIdx = L.itemsFirstRow - 1;
    const endIdx = lastItemRow;
    const usedEnd = Math.min(firstIdx + Math.max(items.length, 1), endIdx);
    const rowRange = (startIndex, endIndex, hidden) => ({
      updateDimensionProperties: {
        range: { sheetId: templateSheetId, dimension: 'ROWS', startIndex, endIndex },
        properties: { hiddenByUser: hidden }, fields: 'hiddenByUser',
      },
    });
    const requests = [rowRange(firstIdx, usedEnd, false)];
    if (usedEnd < endIdx) requests.push(rowRange(usedEnd, endIdx, true));

    // Every used line gets the same height, so the table reads as one block —
    // the reasoning is spelled out on _fillPiTemplate.
    const rowPx = photoGroups.some(g => g.photo) ? L.itemRowHeightWithPhoto : L.itemRowHeight;
    items.slice(0, endIdx - firstIdx).forEach((_, i) => {
      requests.push({
        updateDimensionProperties: {
          range: { sheetId: templateSheetId, dimension: 'ROWS', startIndex: firstIdx + i, endIndex: firstIdx + i + 1 },
          properties: { pixelSize: rowPx }, fields: 'pixelSize',
        },
      });
    });

    // Nothing is hidden on this document — Total Weight in particular is the
    // whole point of it — but the loop is kept so the format file stays the
    // one place that decides.
    (IT.printHiddenCols || []).forEach(col => {
      const idx = _piColIndex(col);
      requests.push({
        updateDimensionProperties: {
          range: { sheetId: templateSheetId, dimension: 'COLUMNS', startIndex: idx, endIndex: idx + 1 },
          properties: { hiddenByUser: true }, fields: 'hiddenByUser',
        },
      });
    });

    // One Photo cell per product, spanning that product's size lines.
    photoGroups.forEach(g => {
      if (g.count < 2) return;
      requests.push({
        mergeCells: {
          range: {
            sheetId: templateSheetId,
            startRowIndex: firstIdx + g.start, endRowIndex: firstIdx + g.start + g.count,
            startColumnIndex: photoColIdx, endColumnIndex: photoColIdx + 1,
          },
          mergeType: 'MERGE_ALL',
        },
      });
    });
    await sheets.spreadsheets.batchUpdate({ spreadsheetId: PI_CREATION_SHEET_ID, requestBody: { requests } });
  }

  // Export this fill as a PDF and save it to Drive, while the stretched block
  // still holds every line — _withItemRows deletes the extra rows the moment
  // this callback returns. The pause is only to let the =IMAGE() photos
  // render before the page is captured. A Drive/export hiccup must never
  // block the order itself, already filled and logged by this point.
  await _sleep(2000);
  try {
    const pdfBuffer = await _exportSheetTabPdf(PI_CREATION_SHEET_ID, templateSheetId, {
      c1: 0, c2: L.colCount, r1: 0, r2: L.lastRow + extra, portrait: true, scale: 4,
    });
    // "VTV/ORD/001/26-27" has slashes in it — a Drive filename must not.
    return await safeUploadPdfToDrive(pdfBuffer, `${form.orderNo.replace(/\//g, '-')} - Order Sheet.pdf`, PI_PDF_DRIVE_FOLDER_ID);
  } catch (e) {
    console.error('[order-sheet] PDF export failed:', e.message);
    return null;
  }
  });
}

// Reads one PI's stored form out of the PI log. The order sheet is built from
// it rather than from the request, so a user cannot quietly re-address the
// order to a different buyer than the PI they picked.
async function _piFormByNo(sheets, piNo) {
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: PI_CREATION_SHEET_ID,
    range: `'${PI_CREATION_LOG_TAB}'!A2:K`,
    valueRenderOption: 'FORMATTED_VALUE',
  });
  const row = (res.data.values || []).find(r => String(r[0] || '').trim() === String(piNo).trim());
  if (!row) return { form: null, status: null, pdfLink: '', notFound: true };
  let form = null;
  try { form = row[9] ? JSON.parse(row[9]) : null; } catch {}
  // The PI's own PDF travels with the order onto the dispatch tracker, which
  // lists both documents side by side.
  return { form, status: row[10] || 'Draft', pdfLink: row[4] || '', notFound: false };
}

// PI No → the buyer's Order No. typed on that PI. Orders raised before the
// order form carried buyerOrderNo (and packing lists built on them) read it
// back through here instead of showing a blank.
async function _piBuyerOrderNoMap(sheets) {
  const map = new Map();
  try {
    const res = await sheets.spreadsheets.values.get({ spreadsheetId: PI_CREATION_SHEET_ID, range: `'${PI_CREATION_LOG_TAB}'!A2:J`, valueRenderOption: 'FORMATTED_VALUE' });
    for (const r of (res.data.values || [])) {
      let form = null;
      try { form = r[9] ? JSON.parse(r[9]) : null; } catch {}
      const no = String((form && form.orderNo) || '').trim();
      if (r[0] && no) map.set(String(r[0]).trim(), no);
    }
  } catch (e) {
    if (!/unable to parse range/i.test(e.message || '')) console.error('[order-sheet] PI log read for buyer order nos failed:', e.message);
  }
  return map;
}

// Who hears about a new Order Sheet / Packing List. app_config holds a JSON
// array of emails or login names (seeded with `seed` on first read), so a
// change of inbox is not a code change.
async function _notifyRecipients(key, seed) {
  const out = new Set();
  for (const entry of await readAuthority(key, seed)) {
    const s = String(entry || '').trim();
    if (!s) continue;
    if (s.includes('@')) { out.add(s.toLowerCase()); continue; }
    const u = await userByName(s);
    if (u && u.email) out.add(String(u.email).toLowerCase());
  }
  return [...out];
}

async function sendOrderSheetCreatedEmail({ orderNo, form, pdfLink, createdBy }) {
  const mailer = getMailer();
  if (!mailer) { console.log('[email] Order Sheet mail skipped — SMTP not configured'); return; }
  const to = await _notifyRecipients('order_sheet_notify', ['exportorder@laltd.in']);
  if (!to.length) return;
  const totalQty = (form.items || []).reduce((s, it) => s + (parseFloat(String(it.qty ?? '').replace(/,/g, '')) || 0), 0);
  await mailer.sendMail({
    from: `"Lallubhai Amichand ERP" <${process.env.SMTP_USER}>`,
    to: to.join(', '),
    subject: `Order Sheet ${orderNo} created — ${form.buyerName || ''}${form.buyerOrderNo ? ' (Order No. ' + form.buyerOrderNo + ')' : ''}`,
    html: _leaveMailHtml({
      heading: 'New Order Sheet',
      colour: '#0150AA',
      lead: `<b>${escHtml(createdBy || 'The export team')}</b> has raised an Order Sheet in the ERP.`,
      rows: [
        ['Order Sheet No', orderNo], ['Buyer Order No', form.buyerOrderNo || '—'], ['Against PI', form.piNo],
        ['Customer', form.buyerName], ['Order Date', _piDisplayDate(form.orderDate)],
        ['Delivery / Dispatch Date', form.deliveryDate ? _piDisplayDate(form.deliveryDate) : '—'],
        ['Lines', (form.items || []).length], ['Total Qty', totalQty || '—'], ['Created By', createdBy],
      ].map(([k, v]) => [k, escHtml(v)]),
      actions: pdfLink
        ? `<table cellpadding="0" cellspacing="0" style="margin:16px 0"><tr><td style="background:#0150AA;border-radius:8px"><a href="${pdfLink}" style="display:inline-block;padding:10px 22px;color:#ffffff;font-weight:700;text-decoration:none">Open Order Sheet PDF</a></td></tr></table>`
        : '',
      footer: 'Automated notification from the ERP (Proforma Invoice → Order Sheets). Recipients are app_config "order_sheet_notify".',
    }),
  });
  console.log('[email] Order Sheet mail sent to:', to.join(', '), 'for', orderNo);
}

// POST /api/order-sheet — raises the Order Sheet for one PI: fills the tab,
// exports the PDF and logs the order. Body carries only the order-side fields;
// everything about the customer and the goods comes from the PI.
app.post('/api/order-sheet', requireAuth, sheetSerialised('order', async (req, res) => {
  try {
    const b = req.body || {};
    const piNo = String(b.piNo || '').trim();
    if (!piNo) return res.status(400).json({ error: 'Pick the Proforma Invoice this order is against' });
    if (!b.orderDate) return res.status(400).json({ error: 'Order Date is required' });

    const auth = getGoogleAuth();
    if (!auth) return res.status(500).json({ error: 'Google Sheets is not configured on this server' });
    const { google } = require('googleapis');
    const sheets = google.sheets({ version: 'v4', auth });

    const { form: piForm, status: piStatus, pdfLink: piPdfLink, notFound } = await _piFormByNo(sheets, piNo);
    if (notFound) return res.status(404).json({ error: 'PI ' + piNo + ' is not on the PI log' });
    if (!piForm) return res.status(400).json({ error: 'PI ' + piNo + ' has no saved detail to build an order from' });
    // An order sheet says the goods are going into production. A cancelled PI
    // is dead and a superseded one has been replaced by its own revision —
    // neither is the paperwork the buyer is holding.
    if (piStatus === 'Cancelled' || piStatus === 'Superseded') {
      return res.status(400).json({ error: 'PI ' + piNo + ' is ' + piStatus + ' — raise the order against the PI in force' });
    }

    // Items default to the PI's own lines; the form may send them back edited
    // (a part shipment, a corrected box count) but never with a rate attached.
    const { items: cleanItems, error: itemsError } = _orderCleanItems(
      Array.isArray(b.items) && b.items.length ? b : { items: piForm.items || [] }
    );
    if (itemsError) return res.status(400).json({ error: itemsError });

    // Same guard PO/PR/GRN creation already has: this create is a multi-step
    // Sheets write + PDF export slow enough for a browser timeout to trigger
    // a resubmit of the identical form, which used to raise a second order
    // (a real duplicate production order) against the same PI/items.
    const dupeKey = _createFingerprint('order-sheet', req, { piNo, orderDate: b.orderDate, items: cleanItems });
    const prevResult = _recentCreateResult(dupeKey);
    if (prevResult) {
      console.log('[order-sheet] duplicate submit absorbed — returning', prevResult.orderNo);
      return res.json(prevResult);
    }

    const fy = _piFyLabel(b.orderDate);
    const { nextSeq, templateSheetId } = await _orderSheetMeta(fy);
    const orderNo = _orderNoFormat(nextSeq, fy);

    const form = _orderFormFromBody(b, piForm, req.session.user, cleanItems);

    const pdfLink = await _fillOrderTemplate(sheets, { ...form, orderNo }, templateSheetId);

    const totalQty = cleanItems.reduce((sum, it) => sum + (parseFloat(it.qty) || 0), 0);
    await ensureLogTab(PI_CREATION_SHEET_ID, ORDER_LOG_TAB, OS_FMT.ORDER_LOG_HEADER);
    await appendLogRow(PI_CREATION_SHEET_ID, ORDER_LOG_TAB, [
      "'" + orderNo, "'" + b.orderDate, "'" + piNo, form.buyerName, totalQty || '', pdfLink || '',
      req.session.user.name || '', _timestampForSheet(),
      JSON.stringify(form),
      'Open',
    ]);

    // Opens the order's row in the "Order to dispatch" flow. Reported back
    // rather than thrown — the order itself is already filled, exported and
    // logged by this point, and the row can be added by hand.
    let fmsTracked = true;
    try {
      await _appendOrderFmsRow(sheets, {
        orderNo,
        customerName: form.buyerName,
        // "Location" on that tracker is where the goods are going.
        location: form.placeOfDelivery || form.portOfDischarge || '',
        advanceDate: form.advanceReceivedOn,
        dueDate: form.deliveryDate,
        orderPdfLink: pdfLink || '',
        piPdfLink: piPdfLink || '',
      });
    } catch (e) {
      fmsTracked = false;
      console.error('[order-sheet] Order to dispatch FMS row failed:', e.message);
    }

    // Raising the sheet is what completes an "Order Sheet" FMS step tracking
    // this PI — same self-closing as the pricing step, whichever page the doer
    // started from. Fire-and-forget, like the next-step email: the closing
    // scans every configured FMS sheet, and that must not hold up (or time
    // out) a save that has already succeeded.
    _closeFmsAppPageSteps('orderSheet', [piNo], req.session.user?.name || '');

    // Export order desk hears about every new order — fire-and-forget, the
    // order is already filed by now.
    sendOrderSheetCreatedEmail({ orderNo, form: { ...form, piNo }, pdfLink, createdBy: req.session.user.name || '' })
      .catch((e) => console.error('[order-sheet] notification mail failed:', e.message));

    const orderResultPayload = { success: true, orderNo, pdfLink, piNo, fmsTracked };
    _rememberCreate(dupeKey, orderResultPayload);
    return res.json(orderResultPayload);
  } catch (e) {
    console.error('[order-sheet] create failed:', e.message);
    return res.status(500).json({ error: e.message });
  }
}));

// GET /api/order-sheet/xlsx?orderNo=... — the same order as a real Excel
// workbook, built from the order's stored form rather than exported from the
// sheet tab (a Drive export of the workbook would carry every tab, log tabs
// included, and the template tab only ever holds the most recent order).
// The factory and the loading team work the order in Excel — re-sorting
// lines, adding a column for what is packed — which a PDF cannot give them.
app.get('/api/order-sheet/xlsx', requireAuth, async (req, res) => {
  try {
    const orderNo = String(req.query.orderNo || '').trim();
    if (!orderNo) return res.status(400).json({ error: 'orderNo is required' });
    const auth = getGoogleAuth();
    if (!auth) return res.status(500).json({ error: 'Google Sheets is not configured on this server' });
    const { google } = require('googleapis');
    const sheets = google.sheets({ version: 'v4', auth });
    const result = await sheets.spreadsheets.values.get({ spreadsheetId: PI_CREATION_SHEET_ID, range: `'${ORDER_LOG_TAB}'!A2:J`, valueRenderOption: 'FORMATTED_VALUE' });
    const row = (result.data.values || []).find(r => String(r[0] || '').trim() === orderNo);
    if (!row) return res.status(404).json({ error: 'Order ' + orderNo + ' is not on the Order Sheet log' });
    let form = null;
    try { form = row[8] ? JSON.parse(row[8]) : null; } catch {}
    if (!form) return res.status(400).json({ error: 'Order ' + orderNo + ' has no saved detail to build a workbook from' });
    if (!form.buyerOrderNo) form.buyerOrderNo = (await _piBuyerOrderNoMap(sheets)).get(String(row[2] || '').trim()) || '';

    const buf = OS_XLSX.buildOrderSheetXlsx(orderNo, form);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${OS_XLSX.orderSheetXlsxName(orderNo)}"`);
    return res.send(buf);
  } catch (e) {
    console.error('[order-sheet] xlsx export failed:', e.message);
    return res.status(500).json({ error: e.message });
  }
});

// GET /api/order-sheet/list — recent order sheets, newest first, capped at 200.
app.get('/api/order-sheet/list', requireAuth, async (req, res) => {
  try {
    const auth = getGoogleAuth();
    if (!auth) return res.status(500).json({ error: 'Google Sheets is not configured on this server' });
    const { google } = require('googleapis');
    const sheets = google.sheets({ version: 'v4', auth });
    const [result, piOrderNos] = await Promise.all([
      sheets.spreadsheets.values.get({ spreadsheetId: PI_CREATION_SHEET_ID, range: `'${ORDER_LOG_TAB}'!A2:J`, valueRenderOption: 'FORMATTED_VALUE' }),
      _piBuyerOrderNoMap(sheets),
    ]);
    const rows = (result.data.values || []).map(r => {
      let form = null;
      try { form = r[8] ? JSON.parse(r[8]) : null; } catch {}
      return {
        orderNo: r[0] || '', orderDate: _sheetDateToIso(r[1]), piNo: r[2] || '', buyer: r[3] || '',
        buyerOrderNo: (form && form.buyerOrderNo) || piOrderNos.get(String(r[2] || '').trim()) || '',
        totalQty: r[4] || '', pdfLink: r[5] || '', createdBy: r[6] || '', createdAt: r[7] || '',
        form, status: r[9] || 'Open',
      };
    }).reverse().slice(0, 200);
    return res.json(rows);
  } catch (e) {
    if (/unable to parse range/i.test(e.message || '')) return res.json([]);
    return res.status(500).json({ error: e.message });
  }
});

// PUT /api/order-sheet/cancel?orderNo=... — flips Status only, same
// Cancel-in-place pattern as the PI: the row stays and the archived PDF is
// never touched.
app.put('/api/order-sheet/cancel', requireAuth, async (req, res) => {
  try {
    const orderNo = req.query.orderNo;
    if (!orderNo) return res.status(400).json({ error: 'orderNo is required' });
    // No department on an Order Sheet row (the export flow is one team), so
    // ownership is by creator alone, same as GRN. This used to be unchecked
    // entirely — any signed-in user could cancel any order's paperwork by
    // its (sequential, guessable) order number.
    let rowIndex;
    try { rowIndex = await _findRowIndexByKey(PI_CREATION_SHEET_ID, ORDER_LOG_TAB, orderNo); }
    catch (e) { if (e.notFound) return res.status(404).json({ error: e.message }); throw e; }
    const { google } = require('googleapis');
    const sheets = google.sheets({ version: 'v4', auth: getGoogleAuth() });
    const got = await sheets.spreadsheets.values.get({ spreadsheetId: PI_CREATION_SHEET_ID, range: `'${ORDER_LOG_TAB}'!A${rowIndex + 1}:J${rowIndex + 1}`, valueRenderOption: 'FORMATTED_VALUE' });
    const createdBy = got.data.values?.[0]?.[6] || '';
    if (!canManageDeptRow(req.session.user, null, createdBy)) {
      return res.status(403).json({ error: 'Only who raised this order (or an Admin/HOD) can cancel it' });
    }
    await _setLogRowStatus(PI_CREATION_SHEET_ID, ORDER_LOG_TAB, orderNo, 'J', 'Cancelled');
    return res.json({ success: true });
  } catch (e) { return res.status(e.notFound ? 404 : 500).json({ error: e.message }); }
});

// Owner-only, and worth the same warning the PI's delete carries: the next
// order number is the highest on this log plus one, so deleting the most
// recent order hands its number to the next one raised.
app.delete('/api/order-sheet', requireAuth, requireSuperAdmin, async (req, res) => {
  try {
    const orderNo = req.query.orderNo;
    if (!orderNo) return res.status(400).json({ error: 'orderNo is required' });
    await _deleteLogRowByKey(PI_CREATION_SHEET_ID, ORDER_LOG_TAB, orderNo);
    return res.json({ success: true });
  } catch (e) { return res.status(e.notFound ? 404 : 500).json({ error: e.message }); }
});

// ── Packing List ──────────────────────────────────────────────────────────
// The dispatch document — and unlike the PI and the Order Sheet, it is not a
// new layout invented here. It reproduces the export department's OWN packing
// list (their LA-07 / LA-14 / LA-16 sheets), so what changes is only that the
// figures come from the orders instead of being retyped. See
// backend/lib/packing-list-format.js for the layout and the five carton
// relations the whole document is built on.
//
// Two things it does that the documents above it do not:
//
//   * ONE PACKING LIST, MANY ORDERS. A container is filled with whatever is
//     ready, which is routinely lines from several orders for the same buyer —
//     their own LA-16 does exactly this by hand. Every line carries its Order
//     No. and the header lists them all.
//   * PART SHIPMENTS ARE THE NORM. Each line prints the ordered quantity and
//     the quantity actually packed. The difference is the balance still owed,
//     and the next packing list against that order picks it up. That balance
//     is computed HERE from every live packing list, so the same quantity
//     cannot be shipped twice by two people working off the same order.
//
// It lives in the PI's own workbook on the "Packing List" tab painted by
// scripts/build-packing-list.js, and is logged to "ERP Packing List Log" the
// same way every order is logged to "ERP Order sheet Log".
const PL_FMT = require('./backend/lib/packing-list-format.js');
const PACKING_LIST_TAB = 'Packing List';
const PACKING_LOG_TAB = 'ERP Packing List Log';
const PACKING_NO_PREFIX = 'VTV/PL';   // "VTV/PL/001/26-27" — the PI series with PL in it

function _plNoFormat(seq, fy) {
  return `${PACKING_NO_PREFIX}/${String(seq).padStart(3, '0')}/${fy}`;
}

// Mirrors _orderSeqOf: only THIS financial year's numbers count towards the
// next one, so the series restarts at 001 each April.
function _plSeqOf(raw, fy) {
  const m = /^[A-Za-z]+\/[A-Za-z]+\/(\d+)\/(\d{2}-\d{2})$/i.exec(String(raw ?? '').trim());
  return m && m[2] === fy ? parseInt(m[1], 10) : 0;
}

// Quantities reach this file as text typed into a form cell, so "1,200" and
// " 40 " both have to read as a number; anything that does not is 0. Every
// balance decision below runs through here, so a quantity that cannot be
// parsed can never quietly count as "already shipped".
function _plNum(v) {
  const n = parseFloat(String(v ?? '').replace(/,/g, '').trim());
  return isNaN(n) ? 0 : n;
}

// Derived figures are rounded to the decimal places the sheet actually prints,
// so what is stored is what the document says — no 0.30000000000000004 sitting
// behind a cell that reads 0.300.
function _plRound(v, dp) {
  const f = Math.pow(10, dp);
  return Math.round((Number(v) || 0) * f) / f;
}

// Column index (0-based, A..Z only — the packing grid is A..S) to its letter.
function _colLetter(i) { return String.fromCharCode(65 + i); }

// Roughly how many lines a value wraps to in a column `px` wide at the item
// rows' 8pt Arial — about 6.5px a character (these are mostly capitals and
// digits), padded a little because Sheets breaks at word boundaries, not
// mid-word. Only sizes the row; erring tall costs a little white space,
// erring short cuts text off.
function _plWrappedLines(value, px) {
  if (typeof value === 'number') return 1;   // numbers never wrap
  const text = value == null ? '' : String(value);
  if (!text) return 1;
  const perLine = Math.max(1, Math.floor(((px || 50) - 6) / 6.5));
  return text.split('\n').reduce((n, seg) => n + Math.max(1, Math.ceil((seg.length * 1.1) / perLine)), 0);
}

// The identity one packed line carries back to the order it came from. The
// LINE INDEX is the key, not the model number: an order's items are a stored
// array, and the same model in two sizes is two legitimate lines that matching
// on model alone would merge into one balance.
function _plLineKey(orderNo, lineIdx) {
  return String(orderNo || '').trim() + '#' + Number(lineIdx);
}

// A log tab that does not exist yet is an empty log, not an error — the first
// packing list raised is what creates it.
function _plEmptyRange(e) {
  if (/unable to parse range/i.test(e.message || '')) return { data: {} };
  throw e;
}

// One packing-list log row, parsed. Column order is PL_FMT.PACKING_LOG_HEADER.
function _plRowFromLog(r) {
  let form = null;
  try { form = r[11] ? JSON.parse(r[11]) : null; } catch {}
  return {
    plNo: String(r[0] || '').trim(), plDate: _sheetDateToIso(r[1]), invoiceNo: r[2] || '',
    orderNos: r[3] || '', piNos: r[4] || '', buyer: r[5] || '',
    totalQty: r[6] || '', totalCartons: r[7] || '', pdfLink: r[8] || '',
    createdBy: r[9] || '', createdAt: r[10] || '', form, status: r[12] || 'Open',
    // Sajil Sir's approve/reject axis — see the comment on PACKING_LOG_HEADER
    // in packing-list-format.js. A log row from before this existed has
    // nothing in N, which reads back as 'Pending' rather than blank so an old
    // packing list still shows a state on PL List instead of nothing at all.
    approvalStatus: r[13] || 'Pending', decidedBy: r[14] || '', decidedAt: r[15] || '',
  };
}

// Both logs, parsed, in one place: the pending view, the create route and the
// order-status write-back all need exactly this pair and nothing else.
async function _plReadLogs(sheets) {
  const [orderRes, plRes] = await Promise.all([
    sheets.spreadsheets.values.get({ spreadsheetId: PI_CREATION_SHEET_ID, range: `'${ORDER_LOG_TAB}'!A2:J`, valueRenderOption: 'FORMATTED_VALUE' }).catch(_plEmptyRange),
    sheets.spreadsheets.values.get({ spreadsheetId: PI_CREATION_SHEET_ID, range: `'${PACKING_LOG_TAB}'!A2:P`, valueRenderOption: 'FORMATTED_VALUE' }).catch(_plEmptyRange),
  ]);
  const orders = (orderRes.data.values || []).map(r => {
    let form = null;
    try { form = r[8] ? JSON.parse(r[8]) : null; } catch {}
    return {
      orderNo: String(r[0] || '').trim(), orderDate: _sheetDateToIso(r[1]), piNo: String(r[2] || '').trim(),
      buyer: r[3] || '', pdfLink: r[5] || '', form, status: r[9] || PL_FMT.ORDER_STATUS.open,
      buyerOrderNo: String((form && form.buyerOrderNo) || '').trim(),
    };
  }).filter(o => o.orderNo);
  const packingLists = (plRes.data.values || []).map(_plRowFromLog).filter(p => p.plNo);
  return { orders, packingLists };
}

// Orders raised before the order form stored buyerOrderNo take it from their
// PI instead — only read when one of them is actually missing it.
async function _plFillBuyerOrderNos(sheets, orders) {
  if (!orders.some(o => !o.buyerOrderNo && o.piNo)) return;
  const piMap = await _piBuyerOrderNoMap(sheets);
  orders.forEach(o => { if (!o.buyerOrderNo) o.buyerOrderNo = piMap.get(o.piNo) || ''; });
}

// How much of every order line is already spoken for, keyed order#line.
// A Cancelled packing list releases its quantity back to the order, and
// `exceptPlNo` leaves one packing list out — which is what makes recomputing
// an order's status after a cancel or a delete come out right.
function _plPackedByLine(packingLists, exceptPlNo) {
  const packed = new Map();
  // Which packing lists hold each line — shown on a line that is fully packed,
  // so the packer knows which list to revise (2 Dec 2026).
  packed.lists = new Map();
  packingLists.forEach(pl => {
    if (pl.status === 'Cancelled') return;
    if (exceptPlNo && pl.plNo === String(exceptPlNo).trim()) return;
    ((pl.form && pl.form.items) || []).forEach(it => {
      const key = _plLineKey(it.orderNo, it.lineIdx);
      packed.set(key, (packed.get(key) || 0) + _plNum(it.packedQty));
      if (_plNum(it.packedQty) > 0) {
        if (!packed.lists.has(key)) packed.lists.set(key, new Set());
        packed.lists.get(key).add(pl.plNo);
      }
    });
  });
  return packed;
}

// One order's lines with ordered / already packed / still to pack on each,
// plus the per-carton figures the packing form starts from. The order sheet
// holds whole-line totals (boxes, CBM, weight); the packing list works per
// carton, so the division happens once, here, rather than in the browser.
//
// balanceQty is floored at 0: an order edited down after a shipment went out
// would otherwise report a negative balance and read as if goods were owed
// back, when what it means is "nothing more to send".
// Pre-loaded barcodes for the packing form, from the sticker master
// (PR sheet ITEM_CODE(PACKING_STICKER): H = Product ID, I = Barcode). The
// Product ID is the buyer's own code — the same thing the PI/order line carries
// as Client Code (Saif Plus "001-0243" etc.), so that is the match. Lines with
// no client code fall back to item name + size, but only where exactly one
// sticker row has that pair: a guessed barcode on a carton is worse than a
// blank one the packer fills in.
function _plNormKey(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(); }

async function _plBarcodeLookup() {
  let rows = [];
  try { rows = await _loadPrItemCatalog('PACKING_STICKER'); }
  catch (e) { console.error('[packing-list] sticker master read failed:', e.message); }
  const byCode = new Map();
  const byNameSize = new Map(); // key -> barcode, or null when ambiguous
  rows.forEach(r => {
    const barcode = String(r.barcode || '').trim();
    if (!barcode) return;
    const code = String(r.customerCodeRef || '').trim().toLowerCase();
    if (code && !byCode.has(code)) byCode.set(code, barcode);
    const k = _plNormKey(r.description) + '|' + _plNormKey(r.size);
    byNameSize.set(k, byNameSize.has(k) && byNameSize.get(k) !== barcode ? null : barcode);
  });
  return (line) => {
    const code = String(line.clientCode || '').trim().toLowerCase();
    if (code && byCode.has(code)) return byCode.get(code);
    if (code) return ''; // a client code the master does not know — don't guess by name
    return byNameSize.get(_plNormKey(line.itemName) + '|' + _plNormKey(line.size)) || '';
  };
}

function _plOrderLines(order, packed, barcodeOf) {
  return ((order.form && order.form.items) || []).map((it, i) => {
    const orderedQty = _plNum(it.qty);
    const packedQty = packed.get(_plLineKey(order.orderNo, i)) || 0;
    const orderCartons = _plNum(it.boxes);
    const orderCbm = _plNum(it.cbm);
    const orderWeight = _plNum(it.weight);
    return {
      lineIdx: i,
      modelNo: String(it.modelNo || ''), itemName: String(it.itemName || ''),
      clientCode: String(it.clientCode || ''),
      size: String(it.size || ''), swg: String(it.swg || ''), packing: String(it.packing || ''),
      orderedQty, packedQty,
      packedIn: Array.from((packed.lists && packed.lists.get(_plLineKey(order.orderNo, i))) || []),
      balanceQty: Math.max(0, orderedQty - packedQty),
      orderCartons, orderCbm, orderWeight,
      // Starting points for the packing form, not figures anyone has to trust:
      // the packer overwrites them with what the cartons actually came to.
      // "Per Box Dozen Packing" on the order IS pcs-per-carton; where it is
      // blank, fall back to the order's own qty-per-box.
      perCartonHint: _plNum(it.packing) || (orderCartons > 0 ? _plRound(orderedQty / orderCartons, 0) : 0),
      netPerCartonHint: orderCartons > 0 ? _plRound(orderWeight / orderCartons, 3) : 0,
      cbmPerCartonHint: orderCartons > 0 ? _plRound(orderCbm / orderCartons, 5) : 0,
      barcodeHint: barcodeOf ? barcodeOf({ clientCode: it.clientCode, itemName: it.itemName, size: it.size }) : '',
    };
  });
}

// Two buyer names are the same buyer if they differ only by case, punctuation
// or spacing — the order log holds whatever each PI typed, and refusing to
// combine "AL NASR TR. CO." with "Al Nasr Tr Co" would be refusing a shipment
// that is genuinely one consignment.
function _plBuyerKey(name) {
  return String(name || '')
    // "M/s." is a courtesy title, not part of the name, and their party names
    // carry it inconsistently — the Zam Zam and Saif Plus lists have it, the
    // Golden Ship House one does not. Two orders for the same buyer must not
    // be kept off one container over it.
    //
    // Matched on the RAW string, before the punctuation below is flattened to
    // spaces, so the slash is still there to match on: a company genuinely
    // called "MS Traders" keeps its name, where a looser /^m\s*s\b/ would eat
    // the "MS" and merge it with an unrelated "Traders".
    .replace(/^\s*(?:m\/s|messrs)\.?\s*/i, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

// GET /api/packing-list/pending — every order that still has goods to ship,
// each with its lines' ordered / packed / balance. This is what the create
// form is built from: pick orders, then count the cartons actually going.
// ?all=1 keeps fully-packed orders in the list too (for looking one up).
app.get('/api/packing-list/pending', requireAuth, async (req, res) => {
  try {
    const auth = getGoogleAuth();
    if (!auth) return res.status(500).json({ error: 'Google Sheets is not configured on this server' });
    const { google } = require('googleapis');
    const sheets = google.sheets({ version: 'v4', auth });

    const { orders, packingLists } = await _plReadLogs(sheets);
    await _plFillBuyerOrderNos(sheets, orders);
    // ?except=<plNo> leaves that list's own quantities out — the Revise form
    // offers its lines with what they held added back to the balance.
    const packed = _plPackedByLine(packingLists, String(req.query.except || '').trim() || undefined);
    const showAll = String(req.query.all || '') === '1';
    const barcodeOf = await _plBarcodeLookup();

    const rows = orders
      .filter(o => o.status !== PL_FMT.ORDER_STATUS.cancelled && o.form)
      .map(o => {
        const lines = _plOrderLines(o, packed, barcodeOf);
        const f = o.form || {};
        return {
          orderNo: o.orderNo, orderDate: o.orderDate, piNo: o.piNo, buyerOrderNo: o.buyerOrderNo,
          buyer: f.buyerName || o.buyer || '', buyerKey: _plBuyerKey(f.buyerName || o.buyer),
          status: o.status, pdfLink: o.pdfLink,
          lines,
          orderedQty: lines.reduce((s, l) => s + l.orderedQty, 0),
          packedQty: lines.reduce((s, l) => s + l.packedQty, 0),
          balanceQty: lines.reduce((s, l) => s + l.balanceQty, 0),
        };
      })
      .filter(o => showAll || o.balanceQty > 0)
      .reverse();

    return res.json(rows);
  } catch (e) {
    console.error('[packing-list] pending read failed:', e.message);
    return res.status(500).json({ error: e.message });
  }
});

// Turns the request's lines into the packed lines that will be printed and
// stored. Only what the PACKER counts comes from the request — barcode,
// cartons, pcs per carton and the three per-carton figures. Every identity
// field is re-read from the order's own stored form, which is what stops a
// packing list from quietly describing goods the order never confirmed.
//
// The five derived columns are computed here rather than left as sheet
// formulas, so the stored record and the printed page can never disagree.
function _plCollectLines(b, ordersByNo, packed) {
  const raw = (Array.isArray(b.items) ? b.items : [])
    .map(it => {
      const cartons = _plNum(it.cartons);
      const perCarton = _plNum(it.perCarton);
      // Cartons x pcs-per-carton is the packed quantity on every one of their
      // sheets. An explicit figure still wins, for the part carton their
      // format has no other way to express.
      const given = _plNum(it.packedQty);
      return {
        orderNo: String(it.orderNo || '').trim(),
        lineIdx: Number(it.lineIdx),
        barcode: String(it.barcode || '').trim(),
        cartons, perCarton,
        packedQty: given > 0 ? given : cartons * perCarton,
        netPerCarton: _plNum(it.netPerCarton),
        grossPerCarton: _plNum(it.grossPerCarton),
        cbmPerCarton: _plNum(it.cbmPerCarton),
      };
    })
    // A line with nothing packed on it is not a short shipment, it is a line
    // the packer left out — it must not print as a zero row.
    .filter(it => it.packedQty > 0);

  if (!raw.length) return { lines: [], error: 'Count the cartons on at least one line' };

  const capacity = PL_FMT.LAYOUT.itemsLastRow - PL_FMT.LAYOUT.itemsFirstRow + 1;
  if (raw.length > capacity) {
    return { lines: [], error: `The Packing List template holds ${capacity} lines and this one has ${raw.length} — split it across two packing lists` };
  }

  // One row per order line. Two rows for the same one would each pass the
  // balance check on their own and blow past it together, so the second is
  // refused rather than quietly added to the first.
  const seen = new Set();
  const lines = [];
  // _plOrderLines walks a whole order; cache it so an order contributing
  // twenty lines is still only walked once.
  const linesOf = new Map();

  for (const it of raw) {
    const order = ordersByNo.get(it.orderNo);
    if (!order) return { lines: [], error: `Order ${it.orderNo || '(blank)'} is not on the order log` };
    if (order.status === PL_FMT.ORDER_STATUS.cancelled) {
      return { lines: [], error: `Order ${it.orderNo} is Cancelled — it cannot be shipped` };
    }
    if (!Number.isInteger(it.lineIdx) || it.lineIdx < 0) {
      return { lines: [], error: `A line on order ${it.orderNo} arrived without a valid line number` };
    }
    if (!linesOf.has(it.orderNo)) linesOf.set(it.orderNo, _plOrderLines(order, packed));
    const src = linesOf.get(it.orderNo)[it.lineIdx];
    if (!src) return { lines: [], error: `Order ${it.orderNo} has no line ${it.lineIdx + 1}` };

    const key = _plLineKey(it.orderNo, it.lineIdx);
    const label = src.modelNo || src.itemName || `line ${it.lineIdx + 1}`;
    if (seen.has(key)) return { lines: [], error: `${label} on order ${it.orderNo} is listed twice — put the whole packed quantity on one line` };
    seen.add(key);

    if (it.packedQty > src.balanceQty) {
      return {
        lines: [],
        error: `${label} on order ${it.orderNo}: only ${src.balanceQty} left to ship`
          + (src.packedQty ? ` (${src.orderedQty} ordered, ${src.packedQty} already packed)` : ` of ${src.orderedQty} ordered`),
      };
    }

    lines.push({
      orderNo: it.orderNo, lineIdx: it.lineIdx,
      // Identity, straight off the order. SWG on the order sheet is the gauge
      // in mm, which is exactly what their SIZE (MM) column holds.
      description: src.itemName, itemCode: src.modelNo, size: src.size, sizeMm: src.swg,
      // The buyer's own code for this product, from the PI line (Saif Plus
      // gives every item one, e.g. 001-0209). Printed under the order no.
      clientCode: src.clientCode || '',
      barcode: it.barcode,
      cartonNo: '',                       // the running range, assigned below
      cartons: it.cartons,
      perCarton: it.perCarton,
      orderQty: src.orderedQty,
      packedQty: it.packedQty,
      netPerCarton: it.netPerCarton,
      // Scaled off packedQty (pieces), not cartons: when an explicit packedQty
      // override is used for a part carton, `cartons` is 0 and cartons*figure
      // would silently print Net/Gross/CBM as zero for goods that really
      // shipped — wrong on a customs document. Scaling per piece (assuming
      // uniform weight/volume per piece, same assumption perPcsWt already
      // made) keeps the total non-zero and equal to the old cartons*figure
      // result whenever packedQty === cartons*perCarton, i.e. the normal case.
      netTotal: it.perCarton > 0 ? _plRound((it.netPerCarton / it.perCarton) * it.packedQty, 3) : _plRound(it.netPerCarton * it.cartons, 3),
      grossPerCarton: it.grossPerCarton,
      grossTotal: it.perCarton > 0 ? _plRound((it.grossPerCarton / it.perCarton) * it.packedQty, 3) : _plRound(it.grossPerCarton * it.cartons, 3),
      cbmPerCarton: it.cbmPerCarton,
      cbmTotal: it.perCarton > 0 ? _plRound((it.cbmPerCarton / it.perCarton) * it.packedQty, 4) : _plRound(it.cbmPerCarton * it.cartons, 4),
      perPcsWt: it.perCarton > 0 ? _plRound(it.netPerCarton / it.perCarton, 3) : 0,
      // Stored alongside the quantity so the printed document can be rebuilt
      // later exactly as it went out, even after the order is fully shipped.
      previouslyPacked: src.packedQty,
    });
  }

  // CARTON NO. is one unbroken serial across the whole document, line after
  // line — computed from the carton counts rather than typed. On their own
  // LA-16 the two had drifted apart (the column summed to 1509 while the
  // ranges ended at 1493); computed this way they cannot.
  // Both ends are padded to at least two digits, which is what every one of
  // their sheets shows ("01-250", "01-120", "121-180") and keeps the two
  // halves of a cell looking like each other when the range is small.
  let nextCarton = 1;
  lines.forEach(l => {
    if (l.cartons <= 0) { l.cartonNo = ''; return; }
    const from = nextCarton;
    const to = nextCarton + l.cartons - 1;
    const pad = (n) => String(n).padStart(2, '0');
    l.cartonNo = from === to ? pad(from) : pad(from) + '-' + pad(to);
    nextCarton = to + 1;
  });

  return { lines, error: null };
}

// Everything the printed Packing List needs, kept together so it can be
// re-rendered later from this one blob — same discipline as _orderFormFromBody.
//
// Only what their document actually prints is kept. The consignee's address,
// the ports and the payment terms are on the PI and the Order Sheet; this page
// has never shown them, so storing them here would be storing a promise the
// document does not make.
function _plFormFromBody(b, orders, user, lines) {
  const lead = orders[0] || {};
  const f = lead.form || {};
  const orderNos = [...new Set(lines.map(l => l.orderNo))];
  const piNos = [...new Set(orderNos.map(no => (orders.find(o => o.orderNo === no) || {}).piNo).filter(Boolean))];
  const buyerOrderNos = [...new Set(orderNos.map(no => (orders.find(o => o.orderNo === no) || {}).buyerOrderNo).filter(Boolean))];
  const D = PL_FMT.DEFAULTS;
  return {
    plDate: String(b.plDate || '').trim(),
    invoiceNo: String(b.invoiceNo || '').trim(),
    containerSize: String(b.containerSize || D.containerSize).trim(),
    cha: String(b.cha || '').trim(),
    productCategory: String(b.productCategory || D.productCategory).trim(),
    orderNos,
    piNos,
    buyerOrderNos,
    buyerName: String(f.buyerName || lead.buyer || '').trim(),
    totalCartons: lines.reduce((s, l) => s + l.cartons, 0),
    totalPackedQty: lines.reduce((s, l) => s + l.packedQty, 0),
    madeBy: user.name || '',
    items: lines,
  };
}

// Fills the "Packing List" tab as a FULL rewrite of the current shipment —
// same rule as _fillOrderTemplate: every mapped cell is written even when
// blank, or a leftover value from the previous shipment prints on this one.
async function _fillPackingTemplate(sheets, form, templateSheetId) {
  const tab = PACKING_LIST_TAB;
  const { LAYOUT: L, CELLS: C, ITEMS: IT, HEADER_LINES: HL } = PL_FMT;
  const items = form.items || [];

  await sheets.spreadsheets.values.batchClear({
    spreadsheetId: PI_CREATION_SHEET_ID,
    requestBody: { ranges: IT.clearRanges.map(([a, b]) => `'${tab}'!${a}${L.itemsFirstRow}:${b}${L.itemsLastRow}`) },
  });

  const data = [];
  const putRaw = (a1, value) => data.push({ range: `'${tab}'!${a1}`, values: [[value ?? '']] });
  const put = (a1, value) => putRaw(a1, _sheetText(value));

  // The header block is written label-and-value together, the way their sheet
  // reads it — "ORDER NO. :- P00595, P00660".
  const headerValue = {
    orderNos: (form.orderNos || []).join(', '),
    buyerOrderNos: (form.buyerOrderNos || []).join(', '),
    containerSize: form.containerSize,
    invoiceNo: form.invoiceNo,
    plDate: _piDisplayDate(form.plDate),
    totalCartons: form.totalCartons ? form.totalCartons + ' NOS' : '',
    partyName: form.buyerName,
    cha: form.cha,
  };
  HL.forEach(h => put(C[h.key], h.label + (headerValue[h.key] || '')));
  put(C.company, PL_FMT.COMPANY);
  put(C.department, PL_FMT.DEPARTMENT);
  put(C.productCategory, form.productCategory);

  // Header row rewritten every time so a label change here reaches the live
  // tab without re-running the builder script.
  IT.headers.forEach((h, i) => put(`${_colLetter(i)}${L.itemHeaderRow}`, h));

  // The ORDER NO. cell carries the buyer's own item code on a second line
  // when the order line has one ("buyer ka code bhi aana chahiye order number
  // ke sath").
  // ITEM CODE leads with the buyer's code too (Sajil sir, 19 Nov: "customer
  // ka item code yahan par aana chahiye"), ours kept on the line below.
  const cellText = (it, field) => {
    if (field === 'orderNo' && it.clientCode) return `${it.orderNo || ''}\n${it.clientCode}`;
    if (field === 'itemCode' && it.clientCode) return `${it.clientCode}\n${it.itemCode || ''}`;
    return it[field];
  };
  items.forEach((it, i) => {
    const row = L.itemsFirstRow + i;
    if (row > L.itemsLastRow) return;   // beyond capacity — see the cap in _plCollectLines
    put(`${IT.srNoCol}${row}`, i + 1);
    Object.entries(IT.fields).forEach(([field, col]) => put(`${col}${row}`, cellText(it, field)));
  });

  await sheets.spreadsheets.values.batchUpdate({ spreadsheetId: PI_CREATION_SHEET_ID, requestBody: { valueInputOption: 'USER_ENTERED', data } });

  // Collapse the unused tail of the table — hidden rows are left out of the
  // PDF export — and re-show whatever the previous shipment had hidden.
  if (templateSheetId != null) {
    const firstIdx = L.itemsFirstRow - 1;
    const endIdx = L.itemsLastRow;
    const usedEnd = Math.min(firstIdx + Math.max(items.length, 1), endIdx);
    const rowRange = (startIndex, endIndex, hidden) => ({
      updateDimensionProperties: {
        range: { sheetId: templateSheetId, dimension: 'ROWS', startIndex, endIndex },
        properties: { hiddenByUser: hidden }, fields: 'hiddenByUser',
      },
    });
    const requests = [rowRange(firstIdx, usedEnd, false)];
    if (usedEnd < endIdx) requests.push(rowRange(usedEnd, endIdx, true));
    // Column widths come from PL_FMT every time, so widening a column there
    // (ITEM CODE and ORDER NO. were cutting off) reaches the live tab.
    IT.colWidths.forEach((px, i) => requests.push({
      updateDimensionProperties: {
        range: { sheetId: templateSheetId, dimension: 'COLUMNS', startIndex: i, endIndex: i + 1 },
        properties: { pixelSize: px }, fields: 'pixelSize',
      },
    }));
    // Each line is as tall as its longest wrapped cell. A fixed 15px row
    // printed only the first line of a long item code or order no., the
    // rest cut off.
    const fieldCols = Object.entries(IT.fields);
    for (let idx = firstIdx; idx < endIdx; idx++) {
      const it = items[idx - firstIdx];
      let lines = 1;
      if (it) {
        for (const [field, col] of fieldCols) {
          lines = Math.max(lines, _plWrappedLines(cellText(it, field), IT.colWidths[col.charCodeAt(0) - 65]));
        }
      }
      requests.push({
        updateDimensionProperties: {
          range: { sheetId: templateSheetId, dimension: 'ROWS', startIndex: idx, endIndex: idx + 1 },
          properties: { pixelSize: Math.max(L.itemRowHeight, 4 + 11 * lines) }, fields: 'pixelSize',
        },
      });
    }
    await sheets.spreadsheets.batchUpdate({ spreadsheetId: PI_CREATION_SHEET_ID, requestBody: { requests } });
  }
}

// Exports the filled tab and files the PDF next to the PIs and Order Sheets.
// LANDSCAPE, unlike the other two: nineteen columns will not go on a portrait
// A4 at any readable scale. No =IMAGE() photos on this one either, so the
// pause before the page is captured is shorter. Never lets a Drive/export
// hiccup block the data write.
async function _finishPackingSubmission(plNo, templateSheetId, suffix) {
  await _sleep(1200);
  try {
    const pdfBuffer = await _exportSheetTabPdf(PI_CREATION_SHEET_ID, templateSheetId, {
      c1: 0, c2: PL_FMT.LAYOUT.colCount, r1: 0, r2: PL_FMT.LAYOUT.lastRow, portrait: false, scale: 4,
    });
    // "VTV/PL/001/26-27" has slashes in it — a Drive filename must not.
    return await safeUploadPdfToDrive(pdfBuffer, `${plNo.replace(/\//g, '-')} - Packing List${suffix || ''}.pdf`, PI_PDF_DRIVE_FOLDER_ID);
  } catch (e) {
    console.error('[packing-list] PDF export failed:', e.message);
    return null;
  }
}

async function _packingListMeta(fy) {
  const auth = getGoogleAuth();
  const { google } = require('googleapis');
  const sheets = google.sheets({ version: 'v4', auth });
  const meta = await sheets.spreadsheets.get({ spreadsheetId: PI_CREATION_SHEET_ID });
  const tpl = meta.data.sheets.find(s => s.properties.title === PACKING_LIST_TAB);
  if (!tpl) throw new Error(`The "${PACKING_LIST_TAB}" tab is missing from the PI workbook — run scripts/build-packing-list.js`);
  let maxSeq = 0;
  try {
    const logRes = await sheets.spreadsheets.values.get({ spreadsheetId: PI_CREATION_SHEET_ID, range: `'${PACKING_LOG_TAB}'!A2:A`, valueRenderOption: 'FORMATTED_VALUE' });
    for (const row of (logRes.data.values || [])) maxSeq = Math.max(maxSeq, _plSeqOf(row[0], fy));
  } catch (e) {
    if (!/unable to parse range/i.test(e.message || '')) console.error('[packing-list] log read for numbering failed:', e.message);
  }
  return { nextSeq: maxSeq + 1, templateSheetId: tpl.properties.sheetId };
}

// Writes how far along each named order now is onto the order log's Status
// column — Open, Partly Packed or Packed, recomputed from every live packing
// list rather than incremented, so cancelling or deleting a packing list puts
// its orders back exactly where they were. Never touches a Cancelled order,
// and only writes when the answer actually changed.
async function _plSyncOrderStatuses(sheets, orderNos) {
  const wanted = [...new Set((orderNos || []).map(n => String(n || '').trim()).filter(Boolean))];
  if (!wanted.length) return;
  const { orders, packingLists } = await _plReadLogs(sheets);
  const packed = _plPackedByLine(packingLists);
  const S = PL_FMT.ORDER_STATUS;
  for (const orderNo of wanted) {
    const order = orders.find(o => o.orderNo === orderNo);
    if (!order || order.status === S.cancelled) continue;
    const lines = _plOrderLines(order, packed);
    const totalOrdered = lines.reduce((s, l) => s + l.orderedQty, 0);
    const totalPacked = lines.reduce((s, l) => s + l.packedQty, 0);
    const next = totalPacked <= 0 ? S.open
      : (totalOrdered > 0 && totalPacked >= totalOrdered ? S.packed : S.partly);
    if (next === order.status) continue;
    await _setLogRowStatus(PI_CREATION_SHEET_ID, ORDER_LOG_TAB, orderNo, PL_FMT.ORDER_LOG_STATUS_COL, next);
  }
}

// POST /api/packing-list — raises one Packing List across one or more orders:
// fills the tab, exports the PDF, logs it and moves every order it shipped to
// Partly Packed or Packed.
app.post('/api/packing-list', requireAuth, sheetSerialised('packing', async (req, res) => {
  try {
    const b = req.body || {};
    if (!b.plDate) return res.status(400).json({ error: 'Date is required' });

    const auth = getGoogleAuth();
    if (!auth) return res.status(500).json({ error: 'Google Sheets is not configured on this server' });
    const { google } = require('googleapis');
    const sheets = google.sheets({ version: 'v4', auth });

    const { orders, packingLists } = await _plReadLogs(sheets);
    const ordersByNo = new Map(orders.map(o => [o.orderNo, o]));
    const packed = _plPackedByLine(packingLists);

    const { lines, error } = _plCollectLines(b, ordersByNo, packed);
    if (error) return res.status(400).json({ error });

    // Same duplicate-submit guard as order-sheet/PO/PR/GRN — this create is
    // slow enough (Sheets fill + PDF export) for a browser timeout to trigger
    // a resubmit of the identical form. Here a resubmit wouldn't silently
    // double-ship (the balance re-check above rejects the same quantity as
    // already packed once the first request's log row lands), but without
    // this the user sees a confusing "only 0 left to ship" error instead of
    // the first request's actual success result.
    const plDupeKey = _createFingerprint('packing-list', req, { plDate: b.plDate, lines });
    const plPrevResult = _recentCreateResult(plDupeKey);
    if (plPrevResult) {
      console.log('[packing-list] duplicate submit absorbed — returning', plPrevResult.plNo);
      return res.json(plPrevResult);
    }

    // One packing list is one consignment to one consignee. Combining two
    // buyers onto it would print one party name over another's goods, so the
    // orders have to agree on who they are going to.
    const shipped = [...new Set(lines.map(l => l.orderNo))].map(no => ordersByNo.get(no));
    await _plFillBuyerOrderNos(sheets, shipped);
    const buyerKeys = [...new Set(shipped.map(o => _plBuyerKey((o.form && o.form.buyerName) || o.buyer)))];
    if (buyerKeys.length > 1) {
      return res.status(400).json({
        error: 'A packing list ships to one consignee. These orders are for '
          + shipped.map(o => (o.form && o.form.buyerName) || o.buyer).join(' and ')
          + ' — raise one packing list each.',
      });
    }

    const fy = _piFyLabel(b.plDate);
    const { nextSeq, templateSheetId } = await _packingListMeta(fy);
    const plNo = _plNoFormat(nextSeq, fy);

    const form = _plFormFromBody(b, shipped, req.session.user, lines);

    await _fillPackingTemplate(sheets, { ...form, plNo }, templateSheetId);
    const pdfLink = await _finishPackingSubmission(plNo, templateSheetId);

    await ensureLogTab(PI_CREATION_SHEET_ID, PACKING_LOG_TAB, PL_FMT.PACKING_LOG_HEADER);
    await appendLogRow(PI_CREATION_SHEET_ID, PACKING_LOG_TAB, [
      "'" + plNo, "'" + b.plDate, "'" + form.invoiceNo,
      "'" + form.orderNos.join(', '), "'" + form.piNos.join(', '),
      form.buyerName, form.totalPackedQty || '', form.totalCartons || '', pdfLink || '',
      req.session.user.name || '', _timestampForSheet(),
      JSON.stringify(form),
      'Open',
      'Pending', '', '',
    ]);

    // Sajil Sir gets an "awaiting your approval" mail with Approve/Reject
    // links, same bridge as PO/PR — fire-and-forget, same reasoning as the
    // order-status write-back and the FMS step-close right below: the
    // packing list itself is already filled, exported and logged by now.
    sendPackingListApprovalEmail({
      plNo, buyer: form.buyerName, orderNos: form.orderNos, invoiceNo: form.invoiceNo,
      totalQty: form.totalPackedQty, totalCartons: form.totalCartons, pdfLink, createdBy: req.session.user.name || '',
    }).catch((e) => console.error('[packing-list] approval mail failed:', e.message));
    // ...and the packing desk's own FYI copy (no Approve/Reject buttons — the
    // signed links are minted for the approver alone).
    sendPackingListCreatedEmail({ plNo, form, pdfLink, createdBy: req.session.user.name || '' })
      .catch((e) => console.error('[packing-list] notification mail failed:', e.message));

    // Reported back rather than thrown: the packing list itself is already
    // filled, exported and logged by this point, and the order's status is a
    // convenience that can be corrected on the sheet.
    let ordersUpdated = true;
    try {
      await _plSyncOrderStatuses(sheets, form.orderNos);
    } catch (e) {
      ordersUpdated = false;
      console.error('[packing-list] order status write-back failed:', e.message);
    }

    // Saving the list is what completes a "Packing List" FMS step tracking any
    // of these orders — same self-closing as the pricing step. Fire-and-forget
    // for the same reason as the order-sheet route above.
    _closeFmsAppPageSteps('packingList', form.orderNos, req.session.user?.name || '');

    const plResultPayload = {
      success: true, plNo, pdfLink, orderNos: form.orderNos,
      totalQty: form.totalPackedQty, totalCartons: form.totalCartons, ordersUpdated,
    };
    _rememberCreate(plDupeKey, plResultPayload);
    return res.json(plResultPayload);
  } catch (e) {
    console.error('[packing-list] create failed:', e.message);
    return res.status(500).json({ error: e.message });
  }
}));

// PUT /api/packing-list/revise?plNo=... — same body as the create. Rewrites an
// existing packing list in place under the SAME number (Khurshid, 27 Nov: one
// carton was added after it was raised and there was no way to re-issue it).
// Its own quantities are left out of the balance check, the PDF is re-printed
// as "(Rev n)" — the old one stays in Drive — and approval goes back to
// Pending with a fresh mail, since the approver signed off different figures.
app.put('/api/packing-list/revise', requireAuth, sheetSerialised('packing', async (req, res) => {
  try {
    const plNo = String(req.query.plNo || '').trim();
    const b = req.body || {};
    if (!plNo) return res.status(400).json({ error: 'plNo is required' });
    if (!b.plDate) return res.status(400).json({ error: 'Date is required' });
    const auth = getGoogleAuth();
    if (!auth) return res.status(500).json({ error: 'Google Sheets is not configured on this server' });
    const { google } = require('googleapis');
    const sheets = google.sheets({ version: 'v4', auth });

    const { orders, packingLists } = await _plReadLogs(sheets);
    const row = packingLists.find(p => p.plNo === plNo);
    if (!row) return res.status(404).json({ error: 'Entry not found' });
    if (!canManageDeptRow(req.session.user, null, row.createdBy)) {
      return res.status(403).json({ error: 'Only who raised this packing list (or an Admin/HOD) can revise it' });
    }
    if (row.status === 'Cancelled') return res.status(400).json({ error: plNo + ' is cancelled' });

    const ordersByNo = new Map(orders.map(o => [o.orderNo, o]));
    const packed = _plPackedByLine(packingLists, plNo);
    const { lines, error } = _plCollectLines(b, ordersByNo, packed);
    if (error) return res.status(400).json({ error });

    const shipped = [...new Set(lines.map(l => l.orderNo))].map(no => ordersByNo.get(no));
    await _plFillBuyerOrderNos(sheets, shipped);
    const buyerKeys = [...new Set(shipped.map(o => _plBuyerKey((o.form && o.form.buyerName) || o.buyer)))];
    if (buyerKeys.length > 1) {
      return res.status(400).json({ error: 'A packing list ships to one consignee. These orders are for ' + shipped.map(o => (o.form && o.form.buyerName) || o.buyer).join(' and ') + '.' });
    }

    const old = row.form || {};
    const form = _plFormFromBody(b, shipped, req.session.user, lines);
    form.madeBy = old.madeBy || row.createdBy || form.madeBy;
    form.revision = (Number(old.revision) || 0) + 1;
    form.revisedBy = req.session.user.name || '';
    form.revisedAt = _timestampForSheet();

    const { templateSheetId } = await _packingListMeta(_piFyLabel(b.plDate));
    await _fillPackingTemplate(sheets, { ...form, plNo }, templateSheetId);
    const pdfLink = (await _finishPackingSubmission(plNo, templateSheetId, ' (Rev ' + form.revision + ')')) || row.pdfLink;

    const n = (await _findRowIndexByKey(PI_CREATION_SHEET_ID, PACKING_LOG_TAB, plNo)) + 1;
    await sheets.spreadsheets.values.batchUpdate({
      spreadsheetId: PI_CREATION_SHEET_ID,
      requestBody: {
        valueInputOption: 'USER_ENTERED',
        data: [
          { range: `'${PACKING_LOG_TAB}'!B${n}:I${n}`, values: [["'" + b.plDate, "'" + form.invoiceNo, "'" + form.orderNos.join(', '), "'" + form.piNos.join(', '), form.buyerName, form.totalPackedQty || '', form.totalCartons || '', pdfLink || '']] },
          { range: `'${PACKING_LOG_TAB}'!L${n}`, values: [[JSON.stringify(form)]] },
          { range: `'${PACKING_LOG_TAB}'!N${n}:P${n}`, values: [['Pending', '', '']] },
        ],
      },
    });
    console.log('[packing-list] revised', plNo, 'rev', form.revision, 'by', req.session.user?.name);

    const by = req.session.user.name || '';
    sendPackingListApprovalEmail({
      plNo, buyer: form.buyerName, orderNos: form.orderNos, invoiceNo: form.invoiceNo,
      totalQty: form.totalPackedQty, totalCartons: form.totalCartons, pdfLink, createdBy: by, revision: form.revision,
    }).catch((e) => console.error('[packing-list] revised approval mail failed:', e.message));
    sendPackingListCreatedEmail({ plNo, form, pdfLink, createdBy: by, revision: form.revision })
      .catch((e) => console.error('[packing-list] revised notification mail failed:', e.message));

    let ordersUpdated = true;
    try {
      await _plSyncOrderStatuses(sheets, [...(old.orderNos || []), ...form.orderNos]);
    } catch (e) {
      ordersUpdated = false;
      console.error('[packing-list] order status write-back after revise failed:', e.message);
    }
    return res.json({ success: true, plNo, pdfLink, revision: form.revision, totalQty: form.totalPackedQty, totalCartons: form.totalCartons, ordersUpdated });
  } catch (e) {
    console.error('[packing-list] revise failed:', e.message);
    return res.status(500).json({ error: e.message });
  }
}));

// GET /api/packing-list/list — recent packing lists, newest first, capped at 200.
app.get('/api/packing-list/list', requireAuth, async (req, res) => {
  try {
    const auth = getGoogleAuth();
    if (!auth) return res.status(500).json({ error: 'Google Sheets is not configured on this server' });
    const { google } = require('googleapis');
    const sheets = google.sheets({ version: 'v4', auth });
    const result = await sheets.spreadsheets.values.get({ spreadsheetId: PI_CREATION_SHEET_ID, range: `'${PACKING_LOG_TAB}'!A2:P`, valueRenderOption: 'FORMATTED_VALUE' });
    const rows = (result.data.values || []).map(_plRowFromLog).filter(r => r.plNo).reverse().slice(0, 200);
    // Lists raised before the form stored buyerOrderNos read them off their PIs.
    const piMap = rows.some(r => !(r.form && r.form.buyerOrderNos)) ? await _piBuyerOrderNoMap(sheets) : new Map();
    rows.forEach(r => {
      const own = r.form && r.form.buyerOrderNos;
      r.buyerOrderNos = (own || String(r.piNos || '').split(',').map(p => piMap.get(p.trim())).filter(Boolean)).join(', ');
    });
    return res.json(rows);
  } catch (e) {
    if (/unable to parse range/i.test(e.message || '')) return res.json([]);
    return res.status(500).json({ error: e.message });
  }
});

// Reads one packing list's log row — needed before cancelling or deleting it,
// because the orders it shipped have to be put back afterwards.
async function _plByNo(sheets, plNo) {
  const { packingLists } = await _plReadLogs(sheets);
  return packingLists.find(p => p.plNo === String(plNo).trim()) || null;
}

// PUT /api/packing-list/cancel?plNo=... — same Cancel-in-place pattern as the
// PI and the Order Sheet: the row stays and the archived PDF is never touched.
// The quantities it held go straight back onto the orders' balance, which is
// the whole reason a mis-keyed packing list is cancelled rather than left.
app.put('/api/packing-list/cancel', requireAuth, sheetSerialised('packing', async (req, res) => {
  try {
    const plNo = req.query.plNo;
    if (!plNo) return res.status(400).json({ error: 'plNo is required' });
    const auth = getGoogleAuth();
    if (!auth) return res.status(500).json({ error: 'Google Sheets is not configured on this server' });
    const { google } = require('googleapis');
    const sheets = google.sheets({ version: 'v4', auth });

    const row = await _plByNo(sheets, plNo);
    if (!row) { const e = new Error('Entry not found'); e.notFound = true; throw e; }
    if (!canManageDeptRow(req.session.user, null, row.createdBy)) {
      return res.status(403).json({ error: 'Only who raised this packing list (or an Admin/HOD) can cancel it' });
    }
    await _setLogRowStatus(PI_CREATION_SHEET_ID, PACKING_LOG_TAB, plNo, PL_FMT.PACKING_LOG_STATUS_COL, 'Cancelled');
    try {
      await _plSyncOrderStatuses(sheets, (row && row.form && row.form.orderNos) || []);
    } catch (e) { console.error('[packing-list] order status write-back after cancel failed:', e.message); }
    return res.json({ success: true });
  } catch (e) { return res.status(e.notFound ? 404 : 500).json({ error: e.message }); }
}));

// PUT /api/packing-list/invoice-no?plNo=... { invoiceNo } — the invoice
// number is typed on the form and is only settled once the container's
// stuffing order is ("LA-21/26-27 will be stuffed later, LA-22/26-27 first").
// Rewrites it on the log row and its form JSON and re-prints the PDF from the
// stored form, so the sheet, the list and the document agree. Nothing else on
// the packing list changes. A swap between two lists is two edits.
app.put('/api/packing-list/invoice-no', requireAuth, sheetSerialised('packing', async (req, res) => {
  try {
    const plNo = String(req.query.plNo || '').trim();
    const invoiceNo = String(req.body?.invoiceNo || '').trim();
    if (!plNo) return res.status(400).json({ error: 'plNo is required' });
    if (!invoiceNo) return res.status(400).json({ error: 'Invoice No. is required' });
    const auth = getGoogleAuth();
    if (!auth) return res.status(500).json({ error: 'Google Sheets is not configured on this server' });
    const { google } = require('googleapis');
    const sheets = google.sheets({ version: 'v4', auth });

    const row = await _plByNo(sheets, plNo);
    if (!row) return res.status(404).json({ error: 'Entry not found' });
    if (!canManageDeptRow(req.session.user, null, row.createdBy)) {
      return res.status(403).json({ error: 'Only who raised this packing list (or an Admin/HOD) can change its invoice number' });
    }
    if (row.status === 'Cancelled') return res.status(400).json({ error: `${plNo} is cancelled` });
    if (!row.form) return res.status(400).json({ error: `${plNo} has no stored form to re-print from` });
    if (String(row.invoiceNo).trim() === invoiceNo) return res.json({ success: true, unchanged: true, pdfLink: row.pdfLink });

    const form = { ...row.form, invoiceNo };
    const { templateSheetId } = await _packingListMeta(_piFyLabel(row.plDate || new Date().toISOString().slice(0, 10)));
    await _fillPackingTemplate(sheets, { ...form, plNo }, templateSheetId);
    const pdfLink = (await _finishPackingSubmission(plNo, templateSheetId)) || row.pdfLink;

    const rowIndex = await _findRowIndexByKey(PI_CREATION_SHEET_ID, PACKING_LOG_TAB, plNo);
    const n = rowIndex + 1;
    await sheets.spreadsheets.values.batchUpdate({
      spreadsheetId: PI_CREATION_SHEET_ID,
      requestBody: {
        valueInputOption: 'USER_ENTERED',
        data: [
          { range: `'${PACKING_LOG_TAB}'!C${n}`, values: [["'" + invoiceNo]] },
          { range: `'${PACKING_LOG_TAB}'!I${n}`, values: [[pdfLink || '']] },
          { range: `'${PACKING_LOG_TAB}'!L${n}`, values: [[JSON.stringify(form)]] },
        ],
      },
    });
    console.log('[packing-list] invoice no changed', plNo, row.invoiceNo, '→', invoiceNo, 'by', req.session.user?.name);
    return res.json({ success: true, pdfLink, invoiceNo });
  } catch (e) {
    console.error('[packing-list] invoice no change failed:', e.message);
    return res.status(500).json({ error: e.message });
  }
}));

// Owner-only, and worth the same warning the PI's and the order's deletes
// carry: the next packing list number is the highest on this log plus one, so
// deleting the most recent one hands its number to the next one raised — while
// its PDF may already be with the shipping line.
app.delete('/api/packing-list', requireAuth, requireSuperAdmin, sheetSerialised('packing', async (req, res) => {
  try {
    const plNo = req.query.plNo;
    if (!plNo) return res.status(400).json({ error: 'plNo is required' });
    const auth = getGoogleAuth();
    if (!auth) return res.status(500).json({ error: 'Google Sheets is not configured on this server' });
    const { google } = require('googleapis');
    const sheets = google.sheets({ version: 'v4', auth });

    const row = await _plByNo(sheets, plNo);
    await _deleteLogRowByKey(PI_CREATION_SHEET_ID, PACKING_LOG_TAB, plNo);
    try {
      await _plSyncOrderStatuses(sheets, (row && row.form && row.form.orderNos) || []);
    } catch (e) { console.error('[packing-list] order status write-back after delete failed:', e.message); }
    return res.json({ success: true });
  } catch (e) { return res.status(e.notFound ? 404 : 500).json({ error: e.message }); }
}));

/* ── Packing List approval — same signed-link bridge as PO/PR (/po-action,
   /pr-action), for Sajil Sir. Deliberately its OWN axis (Approval Status /
   Decided By / Decided At, N:P) rather than folded into the packing list's
   own Status column (M, Open/Cancelled) — see the comment on
   PACKING_LOG_HEADER in packing-list-format.js for why. Who approves is
   app_config 'packing_list_approver', same default as PO/PR
   (_configuredApprover falls back to DEFAULT_PO_APPROVER = 'Sajil Shah'). */
const PL_TOKEN_NS = 'pl:';
const plActionUrl = (plNo, decision, email) =>
  `${APP_ORIGIN}/pl-action?t=${encodeURIComponent(leaveTokenFor(PL_TOKEN_NS + plNo, decision, email))}`;

async function sendPackingListCreatedEmail({ plNo, form, pdfLink, createdBy, revision }) {
  const mailer = getMailer();
  if (!mailer) { console.log('[email] Packing List mail skipped — SMTP not configured'); return; }
  const to = await _notifyRecipients('packing_list_notify', ['queen1911@laltd.in']);
  if (!to.length) return;
  const buyerOrderNos = (form.buyerOrderNos || []).join(', ');
  await mailer.sendMail({
    from: `"Lallubhai Amichand ERP" <${process.env.SMTP_USER}>`,
    to: to.join(', '),
    subject: `Packing List ${plNo} ${revision ? 'revised (Rev ' + revision + ')' : 'created'} — ${form.buyerName || ''}${buyerOrderNos ? ' (Order No. ' + buyerOrderNos + ')' : ''}`,
    html: _leaveMailHtml({
      heading: revision ? 'Packing List Revised (Rev ' + revision + ')' : 'New Packing List',
      colour: '#0150AA',
      lead: `<b>${escHtml(createdBy || 'The export team')}</b> has ${revision ? 'revised' : 'raised'} a Packing List in the ERP. It has gone to the approver for sign-off.`,
      rows: [
        ['Packing List No', plNo], ['Invoice No', form.invoiceNo || '—'], ['Customer', form.buyerName],
        ['Buyer Order No', buyerOrderNos || '—'], ['Order Sheets', (form.orderNos || []).join(', ')],
        ['Date', _piDisplayDate(form.plDate)], ['Total Packed Qty', form.totalPackedQty], ['Total Cartons', form.totalCartons],
        ['Created By', createdBy],
      ].map(([k, v]) => [k, escHtml(v)]),
      actions: pdfLink
        ? `<table cellpadding="0" cellspacing="0" style="margin:16px 0"><tr><td style="background:#0150AA;border-radius:8px"><a href="${pdfLink}" style="display:inline-block;padding:10px 22px;color:#ffffff;font-weight:700;text-decoration:none">Open Packing List PDF</a></td></tr></table>`
        : '',
      footer: 'Automated notification from the ERP (Proforma Invoice → Packing List). Recipients are app_config "packing_list_notify".',
    }),
  });
  console.log('[email] Packing List mail sent to:', to.join(', '), 'for', plNo);
}

async function sendPackingListApprovalEmail({ plNo, buyer, orderNos, invoiceNo, totalQty, totalCartons, pdfLink, createdBy, revision }) {
  const mailer = getMailer();
  if (!mailer) { console.log('[email] Packing List approval mail skipped — SMTP not configured'); return null; }
  const approverName = await _configuredApprover('packing_list_approver');
  const who = await userByName(approverName);
  if (!who || !who.email) {
    console.log('[email] Packing List approval mail skipped — no login/email found for approver:', approverName);
    return null;
  }
  await mailer.sendMail({
    from: `"Lallubhai Amichand ERP" <${process.env.SMTP_USER}>`,
    to: who.email,
    subject: `Approval needed — ${plNo}${revision ? ' (Rev ' + revision + ')' : ''}${buyer ? ' (' + buyer + ')' : ''}`,
    html: _leaveMailHtml({
      heading: 'Packing List Awaiting Your Approval',
      colour: '#0150AA',
      lead: `Hi <b>${who.name}</b>, <b>${createdBy || 'the export team'}</b> has ${revision ? 'revised a Packing List (Rev ' + revision + ') — the figures changed since it was raised' : 'raised a Packing List in the ERP'}. Please review the PDF and approve or reject it below.`,
      rows: [
        ['Packing List No', plNo], ['Invoice No', invoiceNo], ['Customer', buyer],
        ['Order Nos', Array.isArray(orderNos) ? orderNos.join(', ') : orderNos],
        ['Total Qty', totalQty], ['Total Cartons', totalCartons], ['Created By', createdBy],
      ],
      actions: (pdfLink
        ? `<table cellpadding="0" cellspacing="0" style="margin:16px 0"><tr><td style="background:#0150AA;border-radius:8px"><a href="${pdfLink}" style="display:inline-block;padding:10px 22px;color:#ffffff;font-weight:700;text-decoration:none">Open Packing List PDF</a></td></tr></table>`
        : '')
        + _decisionButtons(plActionUrl(plNo, 'Approved', who.email), plActionUrl(plNo, 'Rejected', who.email)),
      footer: 'Each button opens a page that asks you to confirm — nothing is decided until you press the button there. Open <b>Proforma Invoice → Packing List</b> in the ERP to see every packing list and its approval status.',
    }),
  });
  console.log('[email] Packing List approval mail sent to:', who.email, 'for', plNo);
  return who.email;
}

async function sendPackingListDecisionEmail({ plNo, buyer, orderNos, invoiceNo, totalQty, totalCartons, pdfLink, createdBy, status, decidedBy }) {
  const mailer = getMailer();
  if (!mailer) return;
  const who = await userByName(createdBy);
  if (!who || !who.email) { console.log('[email] Packing List decision mail skipped — no login/email for creator:', createdBy); return; }
  const approved = status === 'Approved';
  await mailer.sendMail({
    from: `"Lallubhai Amichand ERP" <${process.env.SMTP_USER}>`,
    to: who.email,
    subject: `${plNo} ${approved ? 'approved' : 'rejected'}${buyer ? ' — ' + buyer : ''}`,
    html: _leaveMailHtml({
      heading: `Packing List ${status}`,
      colour: approved ? '#15803d' : '#b91c1c',
      lead: `Hi <b>${who.name}</b>, <b>${decidedBy || 'the approver'}</b> has <b>${status.toLowerCase()}</b> ${plNo}.`,
      rows: [
        ['Packing List No', plNo], ['Invoice No', invoiceNo], ['Customer', buyer],
        ['Order Nos', Array.isArray(orderNos) ? orderNos.join(', ') : orderNos],
        ['Total Qty', totalQty], ['Total Cartons', totalCartons],
      ],
      actions: pdfLink ? `<table cellpadding="0" cellspacing="0" style="margin:16px 0"><tr><td style="background:#0150AA;border-radius:8px"><a href="${pdfLink}" style="display:inline-block;padding:10px 22px;color:#ffffff;font-weight:700;text-decoration:none">Open Packing List PDF</a></td></tr></table>` : '',
      footer: approved ? 'You can send it on to the shipping line / buyer.' : 'Speak to the approver before raising it again.',
    }),
  });
  console.log('[email] Packing List decision mail sent to:', who.email, 'for', plNo, status);
}

// One packing list's row off the log, by number, WITH its rowIndex — needed
// for the batchUpdate below. Deliberately separate from _plByNo (which reads
// the whole log for the create/cancel/delete routes above and has no
// rowIndex) — same split as _poLogRow vs the PO List page's own full-log read.
async function _plLogRow(plNo) {
  const auth = getGoogleAuth();
  if (!auth) return { error: 'Google Sheets is not configured on this server.' };
  const { google } = require('googleapis');
  const sheets = google.sheets({ version: 'v4', auth });
  let rowIndex;
  try { rowIndex = await _findRowIndexByKey(PI_CREATION_SHEET_ID, PACKING_LOG_TAB, plNo); }
  catch (e) { if (e.notFound) return { error: `${plNo} is no longer on the Packing List log.` }; throw e; }
  const got = await sheets.spreadsheets.values.get({ spreadsheetId: PI_CREATION_SHEET_ID, range: `'${PACKING_LOG_TAB}'!A${rowIndex + 1}:P${rowIndex + 1}`, valueRenderOption: 'FORMATTED_VALUE' });
  const row = _plRowFromLog(got.data.values?.[0] || []);
  return { row: { ...row, rowIndex } };
}

async function _plForToken(token) {
  const claim = readLeaveToken(token);
  if (!claim || !String(claim.id).startsWith(PL_TOKEN_NS)) {
    return { error: 'This link is not valid. It may have been altered in transit — open Proforma Invoice → Packing List in the ERP instead.' };
  }
  const plNo = claim.id.slice(PL_TOKEN_NS.length);
  const { error, row } = await _plLogRow(plNo);
  if (error) return { error };
  return { claim: { ...claim, id: plNo }, row };
}

const _plActionRows = (row) => [
  ['Packing List No', row.plNo], ['Invoice No', row.invoiceNo], ['Customer', row.buyer],
  ['Order Nos', row.orderNos], ['Total Qty', row.totalQty], ['Total Cartons', row.totalCartons],
  ['Created By', row.createdBy],
];
const _plPdfNote = (row) => row.pdfLink ? `<a href="${escHtml(row.pdfLink)}" target="_blank" rel="noopener">Open the Packing List PDF</a> to check it first.` : '';
const _plDecided = (row) => ['Approved', 'Rejected'].includes(row.approvalStatus);

const _plAlreadyPage = (row) => _leaveActionPage({
  title: row.status === 'Cancelled' ? 'Packing List cancelled' : 'Already decided', tone: 'plain',
  lead: row.status === 'Cancelled'
    ? `${escHtml(row.plNo)} was cancelled, so there is nothing to approve.`
    : `${escHtml(row.plNo)} was already marked <b>${escHtml(row.approvalStatus)}</b>${row.decidedBy ? ' by ' + escHtml(row.decidedBy) : ''}${row.decidedAt ? ' on ' + escHtml(row.decidedAt) : ''}. Nothing more to do.`,
  rows: _plActionRows(row),
});

app.get('/pl-action', async (req, res) => {
  try {
    const { error, claim, row } = await _plForToken(req.query.t);
    if (error) return res.status(400).send(_leaveActionPage({ title: 'Link not usable', tone: 'bad', lead: escHtml(error) }));
    if (row.status === 'Cancelled' || _plDecided(row)) return res.send(_plAlreadyPage(row));
    const good = /^approved$/i.test(claim.decision);
    const other = good ? 'Rejected' : 'Approved';
    res.send(_leaveActionPage({
      title: good ? `Approve ${row.plNo}?` : `Reject ${row.plNo}?`,
      tone: good ? 'good' : 'bad',
      lead: `You are about to mark <b>${escHtml(row.plNo)}</b>${row.buyer ? ' for <b>' + escHtml(row.buyer) + '</b>' : ''} as <b>${escHtml(claim.decision)}</b>. ${_plPdfNote(row)}`,
      rows: _plActionRows(row),
      form: `<form method="POST" action="/pl-action">
               <input type="hidden" name="t" value="${escHtml(String(req.query.t))}">
               <button type="submit">Yes, ${good ? 'approve' : 'reject'} it</button>
             </form>`,
      note: `Meant to do the opposite? <a href="/pl-action?t=${encodeURIComponent(leaveTokenFor(PL_TOKEN_NS + row.plNo, other, claim.email))}">Switch to ${other}</a>.`,
    }));
  } catch (e) {
    res.status(500).send(_leaveActionPage({ title: 'Something went wrong', tone: 'bad', lead: escHtml(e.message) }));
  }
});

app.post('/pl-action', async (req, res) => {
  try {
    const { error, claim, row } = await _plForToken(req.body?.t);
    if (error) return res.status(400).send(_leaveActionPage({ title: 'Link not usable', tone: 'bad', lead: escHtml(error) }));
    // A double-click or a forwarded mail — not worth an error page, and it
    // must never overwrite who decided first.
    if (row.status === 'Cancelled' || _plDecided(row)) return res.send(_plAlreadyPage(row));

    const status = /^approved$/i.test(claim.decision) ? 'Approved' : 'Rejected';
    let by = claim.email || 'Approver (by email)';
    if (claim.email && USE_DB) {
      const u = (await q('SELECT name FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1', [claim.email]).catch(() => []))[0];
      if (u?.name) by = u.name;
    }
    const when = _timestampForSheet();

    const { google } = require('googleapis');
    const sheets = google.sheets({ version: 'v4', auth: getGoogleAuth() });
    const col = PL_FMT.PACKING_LOG_APPROVAL_COL; // 'N'
    const data = [{ range: `'${PACKING_LOG_TAB}'!${col}${row.rowIndex + 1}:${String.fromCharCode(col.charCodeAt(0) + 2)}${row.rowIndex + 1}`, values: [[status, by, when]] }];
    // The log predates these three columns; label them the first time one is written.
    const headRange = `'${PACKING_LOG_TAB}'!${col}1:${String.fromCharCode(col.charCodeAt(0) + 2)}1`;
    const head = await sheets.spreadsheets.values.get({ spreadsheetId: PI_CREATION_SHEET_ID, range: headRange, valueRenderOption: 'FORMATTED_VALUE' });
    if (!(head.data.values?.[0] || []).some(c => String(c ?? '').trim())) data.push({ range: headRange, values: [['Approval Status', ...PL_FMT.PACKING_LOG_DECISION_HEADERS]] });
    await sheets.spreadsheets.values.batchUpdate({ spreadsheetId: PI_CREATION_SHEET_ID, requestBody: { valueInputOption: 'USER_ENTERED', data } });

    sendPackingListDecisionEmail({
      plNo: row.plNo, buyer: row.buyer, orderNos: row.orderNos, invoiceNo: row.invoiceNo,
      totalQty: row.totalQty, totalCartons: row.totalCartons, pdfLink: row.pdfLink, createdBy: row.createdBy, status, decidedBy: by,
    }).catch((e) => console.error('[pl-action] decision mail failed:', e.message));

    const good = status === 'Approved';
    res.send(_leaveActionPage({
      title: good ? 'Approved' : 'Rejected',
      tone: good ? 'good' : 'bad',
      lead: `<b>${escHtml(row.plNo)}</b> has been marked <b>${status.toLowerCase()}</b>.`
        + (row.createdBy ? ' ' + escHtml(row.createdBy) + ' has been emailed.' : ''),
      rows: _plActionRows({ ...row, approvalStatus: status }),
      note: row.pdfLink ? `<a href="${escHtml(row.pdfLink)}" target="_blank" rel="noopener">Open the Packing List PDF</a>. You can close this tab.` : 'You can close this tab.',
    }));
  } catch (e) {
    res.status(500).send(_leaveActionPage({ title: 'Could not record the decision', tone: 'bad', lead: escHtml(e.message) }));
  }
});

// POST /api/packing-list/resend-approval?plNo=... — mails the approver again
// for a packing list still awaiting a decision (Approve/Reject links are
// minted fresh). Refused once decided or cancelled — nothing left to approve.
app.post('/api/packing-list/resend-approval', requireAuth, async (req, res) => {
  try {
    const plNo = String(req.query.plNo || '').trim();
    if (!plNo) return res.status(400).json({ error: 'plNo is required' });
    const { error, row } = await _plLogRow(plNo);
    if (error) return res.status(404).json({ error });
    if (!canManageDeptRow(req.session.user, null, row.createdBy)) {
      return res.status(403).json({ error: 'Only who raised this packing list (or an Admin/HOD) can resend its approval mail' });
    }
    if (row.status === 'Cancelled') return res.status(400).json({ error: `${row.plNo} is cancelled — nothing to approve` });
    if (_plDecided(row)) return res.status(400).json({ error: `${row.plNo} is already ${row.approvalStatus} — nothing to approve` });
    const sentTo = await sendPackingListApprovalEmail({
      plNo: row.plNo, buyer: row.buyer, orderNos: row.orderNos, invoiceNo: row.invoiceNo,
      totalQty: row.totalQty, totalCartons: row.totalCartons, pdfLink: row.pdfLink, createdBy: row.createdBy,
    });
    if (!sentTo) return res.status(500).json({ error: 'Mail not sent — SMTP is not configured or the Packing List approver has no login email' });
    return res.json({ success: true, sentTo });
  } catch (e) { return res.status(500).json({ error: e.message }); }
});

// ── Payment Entries ───────────────────────────────────────────────────────────

// Next 'PE######' id, keyed off the highest numeric suffix ever issued — not
// COUNT(*). Both POST and PATCH below used to seed their id counter from
// COUNT(*), but every Save Draft click deletes-then-reinserts drafts, so ids
// get burned without the row count ever dropping to match. COUNT(*) then
// drifts below the highest id actually in the table and collides with an
// existing row ("Duplicate entry 'PE000092' for key 'PRIMARY'"). Same fix as
// nextDelId() above for delegations.
async function nextPaymentEntryId() {
  const rows = await q("SELECT MAX(CAST(SUBSTRING(id,3) AS UNSIGNED)) AS maxnum FROM payment_entries WHERE id REGEXP '^PE[0-9]+'");
  return (rows.length && rows[0].maxnum) ? parseInt(rows[0].maxnum) || 0 : 0;
}

// GET /api/payment-entries — return all draft entries
// Admin/HOD by default, same as this and the two routes below — real
// bank-payment batches, no separate "Accounts" role in this app — but
// Users → Access can grant a specific User the 'payment_management'
// feature on 'client-master' (see client-master.js's Payment Management
// tab), so this checks that instead of requireAdmin outright.
app.get('/api/payment-entries', requireAuth, requireFeature('client-master', 'payment_management'), async (req, res) => {
  try {
    await ensureSchema();
    const rows = await q(`SELECT id, vendor_id, amount, txn_type, narration, status, created_by, created_at FROM payment_entries WHERE status='draft' ORDER BY created_at ASC`);
    return res.json(rows);
  } catch (err) { return res.status(500).json({ error: err.message }); }
});

// POST /api/payment-entries — replace all drafts with submitted array
app.post('/api/payment-entries', requireAuth, requireFeature('client-master', 'payment_management'), async (req, res) => {
  const c = await pool.connect();
  try {
    await ensureSchema();
    const entries = req.body?.entries;
    if (!Array.isArray(entries)) { c.release(); return res.status(400).json({ error: 'entries array required' }); }
    const user = req.session?.user?.name || req.session?.user?.email || '';
    // Delete-then-reinsert, but now inside one transaction: a crash partway
    // through the insert loop used to leave the table with the old drafts
    // gone and only some of the new ones written, with no way back. BEGIN/
    // COMMIT/ROLLBACK is the same pattern writeStoreDb() already uses.
    await c.query('BEGIN');
    await c.query(`DELETE FROM payment_entries WHERE status='draft'`);
    let counter = 0;
    let base = await nextPaymentEntryId();
    for (const e of entries) {
      // toAmount() rejects negative/non-numeric instead of silently coercing
      // to 0 like parseFloat(e.amount)||0 did — a bad amount now drops the
      // row instead of entering a real bank-payment batch as ₹0 or negative.
      const amt = toAmount(e.amount);
      if (!e.vendorId || amt === null || amt === 0) continue;
      counter++;
      const eid = 'PE' + String(base + counter).padStart(6, '0');
      await c.query(
        `INSERT INTO payment_entries (id, vendor_id, amount, txn_type, narration, status, created_by) VALUES ($1,$2,$3,$4,$5,'draft',$6)`,
        [eid, String(e.vendorId), amt, e.txnType || 'N', e.narration || '', user]
      );
    }
    await c.query('COMMIT');
    return res.json({ success: true, saved: counter });
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    return res.status(500).json({ error: err.message });
  } finally { c.release(); }
});

// PATCH /api/payment-entries — mark exported entries as such, recording history
//
// Entries exported straight from freshly-typed rows (never saved as a draft first)
// have no id yet — inserting them here rather than silently dropping them is what
// keeps Payment History from losing those exports.
app.patch('/api/payment-entries', requireAuth, requireFeature('client-master', 'payment_management'), async (req, res) => {
  const c = await pool.connect();
  try {
    await ensureSchema();
    const { entries, batchLabel } = req.body || {};
    if (!Array.isArray(entries) || !entries.length) { c.release(); return res.status(400).json({ error: 'entries required' }); }
    const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
    const label = batchLabel || ('Export ' + new Date().toLocaleDateString('en-IN'));
    const user = req.session?.user?.name || req.session?.user?.email || '';
    let base = await nextPaymentEntryId();
    const ids = [];
    // Transaction so a duplicate-id collision (two concurrent exports computing
    // the same base — nextPaymentEntryId() is a plain MAX(), not a locked
    // sequence) rolls the whole export back instead of leaving it half-written.
    await c.query('BEGIN');
    for (const e of entries) {
      if (e.id) {
        await c.query(
          `UPDATE payment_entries SET status='exported', exported_at=$1, batch_label=$2 WHERE id=$3`,
          [now, label, e.id]
        );
        ids.push(e.id);
      } else if (e.vendorId) {
        const amt = toAmount(e.amount);
        if (amt === null || amt === 0) continue;
        base++;
        const eid = 'PE' + String(base).padStart(6, '0');
        await c.query(
          `INSERT INTO payment_entries (id, vendor_id, amount, txn_type, narration, status, created_by, exported_at, batch_label)
           VALUES ($1,$2,$3,$4,$5,'exported',$6,$7,$8)`,
          [eid, String(e.vendorId), amt, e.txnType || 'N', e.narration || '', user, now, label]
        );
        ids.push(eid);
      }
    }
    await c.query('COMMIT');
    return res.json({ success: true, ids });
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    console.error('[payment-entries] PATCH failed:', err.message);
    return res.status(500).json({ error: err.message });
  } finally { c.release(); }
});

// GET /api/payment-history — exported entries with vendor info
// Same reasoning as payment-entries above, gated on the separate
// 'payment_history' feature so it can be granted independently.
app.get('/api/payment-history', requireAuth, requireFeature('client-master', 'payment_history'), async (req, res) => {
  try {
    await ensureSchema();
    const rows = await q(`
      SELECT pe.id, pe.vendor_id, pe.amount, pe.txn_type, pe.narration,
             pe.batch_label, pe.exported_at, pe.created_by,
             c.name AS vendor_name, c.account_no, c.ifsc_code, c.bank_name, c.account_holder
      FROM payment_entries pe
      LEFT JOIN clients c ON c.id = pe.vendor_id
      WHERE pe.status = 'exported'
      ORDER BY pe.exported_at DESC
    `);
    return res.json(rows);
  } catch (err) { return res.status(500).json({ error: err.message }); }
});

// ── Inventory Management (IMS): item master + Inward/Outward stock ledger ─────
// MySQL/Postgres-backed (see ims_items/ims_transactions in SCHEMA) — unlike
// PR/PO/GRN this has nothing to do with Google Sheets. current_stock on
// ims_items is a maintained running total, only ever moved by the Inward/
// Outward create/cancel routes below — PATCH /api/ims/items never touches it.

// GET /api/ims/masters — dropdown data shared by the Inward/Outward forms.
// categoryTabs drives the IMS page's top-level book tabs (see
// IMS_CATEGORY_TABS); categories stays the full set of valid values so an
// item already filed under a non-tabbed book (Trading) still validates.
app.get('/api/ims/masters', requireAuth, async (req, res) => {
  return res.json({ departments: await listDepartments(), categories: IMS_CATEGORIES, categoryTabs: IMS_CATEGORY_TABS, sources: IMS_SOURCES });
});

/* ── Stores SKUs come from the PR sheet's ITEM_CODE tab ──────────────────────
   Khurshid: "SKU 86 ke baad ka code nahi aata" — the Stores book was imported
   once from the store's own sheet and stopped at SKU 86, while purchasing keeps
   numbering new items (SKU 87 … 893+) in the PR sheet's ITEM_CODE tab. Every
   `SKU <n>` there that the ERP doesn't have yet is added to Stores (0 stock),
   so new codes show up in Inward/Outward/Report within ~10 minutes.
   No duplicates: codes compare with case, spaces and hyphens ignored ("SKU-87"
   = "sku 87"), and a code the ERP already has is never touched — its
   description, stock and history stay as they are, even where the sheet names
   it differently (SKU 83–86 differ between the two; flagged to the user).
   Only `SKU <n>` rows are taken — the tab also holds a test row and two RO
   membranes coded by name. */
const IMS_SKU_SYNC_TTL_MS = 10 * 60 * 1000;
let _imsSkuSyncAt = 0;
let _imsSkuSyncPromise = null;
function _imsCodeKey(code) { return String(code || '').toUpperCase().replace(/[\s\-_.]+/g, ''); }
function _syncStoresSkusFromSheet() {
  if (Date.now() - _imsSkuSyncAt < IMS_SKU_SYNC_TTL_MS) return Promise.resolve();
  if (_imsSkuSyncPromise) return _imsSkuSyncPromise;
  _imsSkuSyncPromise = (async () => {
    const sheetRows = await _loadPrItemCatalog('ITEM_CODE');
    if (!sheetRows.length) return; // no Google creds / empty read — change nothing
    const have = new Set((await q('SELECT item_code FROM ims_items')).map(r => _imsCodeKey(r.item_code)));
    const add = [];
    for (const r of sheetRows) {
      const m = /^SKU[\s\-_]*(\d+)$/i.exec(String(r.code || '').trim());
      if (!m) continue;
      const code = 'SKU ' + Number(m[1]);
      const key = _imsCodeKey(code);
      if (have.has(key)) continue;
      have.add(key);
      add.push([code, String(r.description || '').replace(/\s+/g, ' ').trim().slice(0, 255)]);
    }
    for (let i = 0; i < add.length; i += 100) {
      const chunk = add.slice(i, i + 100);
      const params = [];
      const values = chunk.map(([code, desc]) => {
        params.push(code, desc);
        return `($${params.length - 1},$${params.length},0,'Stores')`;
      });
      await pool.query(`INSERT INTO ims_items (item_code, description, current_stock, category) VALUES ${values.join(',')}`, params);
    }
    if (add.length) console.log('[ims] Stores: added', add.length, 'SKUs from the PR sheet ITEM_CODE tab:', add[0][0], '…', add[add.length - 1][0]);
  })().catch(e => {
    console.error('[ims] ITEM_CODE sync failed:', e.message);
  }).finally(() => {
    _imsSkuSyncAt = Date.now(); // also after a failure: retry in 10 min, not on every keystroke
    _imsSkuSyncPromise = null;
  });
  return _imsSkuSyncPromise;
}

// GET /api/ims/items?q=&lowStock=1&category=Stores — item master search; backs
// both the IMS dashboard table and the Inward/Outward item-code typeahead.
// category is omitted/'' for "All".
app.get('/api/ims/items', requireAuth, async (req, res) => {
  try {
    await ensureSchema();
    const category0 = String(req.query.category || '').trim();
    if (!category0 || category0 === 'Stores') await _syncStoresSkusFromSheet();
    const search = String(req.query.q || '').trim();
    const lowStock = req.query.lowStock === '1';
    const negativeStock = req.query.negativeStock === '1';
    const category = String(req.query.category || '').trim();
    // itemCode/itemName are separate, AND-combined filters used by the IMS
    // Report tab's advanced filter bar -- distinct from `q` above, which
    // OR-matches both and is what the Inward/Outward item-code typeahead uses.
    const itemCode = String(req.query.itemCode || '').trim();
    const itemName = String(req.query.itemName || '').trim();
    const minStock = req.query.minStock !== undefined && req.query.minStock !== '' ? parseFloat(req.query.minStock) : null;
    const maxStock = req.query.maxStock !== undefined && req.query.maxStock !== '' ? parseFloat(req.query.maxStock) : null;
    const clauses = [];
    const params = [];
    if (search) {
      params.push(`%${search}%`, `%${search}%`);
      clauses.push(`(item_code LIKE $${params.length - 1} OR description LIKE $${params.length})`);
    }
    if (itemCode) { params.push(`%${itemCode}%`); clauses.push(`item_code LIKE $${params.length}`); }
    if (itemName) { params.push(`%${itemName}%`); clauses.push(`description LIKE $${params.length}`); }
    // Stock at or below the reorder level; an item with no level set counts
    // once its stock is 0 (Sushil ji, 3 Dec 2026: the old "MOQ must be set"
    // rule hid most items). Same rule as the stock summary's `low` count.
    if (lowStock) clauses.push('current_stock <= moq');
    if (negativeStock) clauses.push('current_stock < 0');
    if (Number.isFinite(minStock)) { params.push(minStock); clauses.push(`current_stock >= $${params.length}`); }
    if (Number.isFinite(maxStock)) { params.push(maxStock); clauses.push(`current_stock <= $${params.length}`); }
    if (category) { params.push(category); clauses.push(`category = $${params.length}`); }
    const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
    // No LIMIT — the ALU catalog alone now runs to ~1257 rows, well past the
    // old 500 cap that used to silently drop the tail end of the Report tab's
    // item list and the Inward/Outward item-code typeahead's search results.
    const rows = await q(
      `SELECT item_code AS itemCode, description, size, uom, moq, max_level AS maxLevel, on_order_qty AS onOrderQty,
              vendor_name AS vendorName, current_stock AS currentStock, category
       FROM ims_items ${where} ORDER BY item_code ASC`, params);
    // Plain ASCII ORDER BY puts "ALC-10" before "ALC-2" (string comparison,
    // '1' < '2') — item codes need to read in the sequence a person expects
    // ("ims mai item code seq mai aane chahiye"), so re-sort here with
    // {numeric:true}, which compares embedded digit runs by value instead of
    // character-by-character (ALC-2 < ALC-10, ACC-01 < ACC-15, etc.).
    rows.sort((a, b) => String(a.itemCode).localeCompare(String(b.itemCode), undefined, { numeric: true, sensitivity: 'base' }));
    return res.json(rows);
  } catch (err) { return res.status(500).json({ error: err.message }); }
});

// Day-wise range presets the front end offers — capped at 92 so the query
// below (and the resulting table) never has to render more than ~3 months.
const IMS_STOCK_HISTORY_DAY_OPTIONS = [7, 14, 21, 30, 92];

// "Today" in India time regardless of which timezone the server itself runs
// in (same reasoning as _timestampForSheet above) — the day-wise columns must
// line up with the business's calendar day, not Hostinger's container clock.
function _todayIsoIST() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
// Pure calendar-date subtraction via Date.UTC (no local-timezone conversion
// involved at any point), so this is safe independent of server timezone.
function _isoDateMinusDays(isoDate, n) {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() - n);
  return dt.toISOString().slice(0, 10);
}
// mysql2 returns DATE columns as a Date object built from the stored
// calendar fields in the connection's local timezone — reading it back with
// getFullYear/getMonth/getDate (not toISOString, which round-trips through
// UTC) is what keeps the day from shifting depending on server timezone.
function _isoDateOnly(v) {
  if (!v) return null;
  if (v instanceof Date) return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`;
  if (typeof v === 'string') return v.slice(0, 10);
  return null;
}

// GET /api/ims/stock-history?days=7&q=&category= — closing stock per item for
// each of the last N days (default 7; see IMS_STOCK_HISTORY_DAY_OPTIONS for the
// front-end's 7/14/21/30/"3 months" toggle), matching the day-by-day matrix on
// the reference Google Sheet. There's no daily-snapshot table — current_stock
// is the only stored balance — so each day is reconstructed by walking
// backward from today's current_stock and undoing one day of net movement at
// a time. Only status='Active' transactions count: a Cancelled entry's delta
// was already reversed out of current_stock when it was cancelled, so
// re-subtracting it here would double-count it.
app.get('/api/ims/stock-history', requireAuth, async (req, res) => {
  try {
    await ensureSchema();
    let days = parseInt(req.query.days, 10);
    if (!Number.isFinite(days) || days <= 0) days = 7;
    days = Math.min(days, 92);
    const search = String(req.query.q || '').trim();
    const category = String(req.query.category || '').trim();

    const clauses = [];
    const params = [];
    if (search) {
      params.push(`%${search}%`, `%${search}%`);
      clauses.push(`(item_code LIKE $${params.length - 1} OR description LIKE $${params.length})`);
    }
    if (category) { params.push(category); clauses.push(`category = $${params.length}`); }
    const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
    // No LIMIT — see the matching comment on /api/ims/items above.
    const items = await q(
      `SELECT item_code AS itemCode, description, size, uom, category, current_stock AS currentStock, max_level AS maxLevel
       FROM ims_items ${where} ORDER BY item_code ASC`, params);
    if (!items.length) return res.json({ dates: [], items: [] });

    // Oldest → newest, ending today (matches the sheet's left-to-right date order).
    const todayIso = _todayIsoIST();
    const dates = [];
    for (let i = days - 1; i >= 0; i--) dates.push(_isoDateMinusDays(todayIso, i));

    // Self-contained placeholder numbering starting at $1 -- this query doesn't
    // reference the outer `params` (search/category, already applied to the
    // ims_items query above) at all, so continuing to number from params.length
    // left $1..$params.length unused in the text. pgToMysql's $N->? replace only
    // sees the placeholders that actually appear, so the resulting param COUNT
    // (params.length + 1 + codes.length passed in) didn't match the ? COUNT in
    // the text (1 + codes.length) whenever a search/category filter was active
    // -- MySQL then rejected the mismatched bind count with "Incorrect arguments
    // to mysqld_stmt_execute".
    const codes = items.map(it => it.itemCode);
    const codePlaceholders = codes.map((_, i) => `$${i + 2}`).join(',');
    const txnRows = await q(
      `SELECT item_code AS itemCode, txn_date AS txnDate, direction, SUM(quantity) AS qty
       FROM ims_transactions
       WHERE status='Active' AND txn_date >= $1 AND item_code IN (${codePlaceholders})
       GROUP BY item_code, txn_date, direction`,
      [dates[0], ...codes]
    );

    // net.get(itemCode).get(isoDate) = that item's (IN total - OUT total) for that day.
    const net = new Map();
    for (const r of txnRows) {
      if (!net.has(r.itemCode)) net.set(r.itemCode, new Map());
      const dayMap = net.get(r.itemCode);
      const dateKey = _isoDateOnly(r.txnDate);
      // IN/OUT quantities are always stored positive (direction carries the
      // sign); ADJ (physical-stock adjustment, see _imsPhysicalStockUpdate)
      // stores the signed variance directly in quantity, so it's added as-is.
      const signed = r.direction === 'OUT' ? -Number(r.qty || 0) : Number(r.qty || 0);
      dayMap.set(dateKey, (dayMap.get(dateKey) || 0) + signed);
    }

    const result = items.map(it => {
      const dayMap = net.get(it.itemCode) || new Map();
      const daily = new Array(dates.length);
      let running = Number(it.currentStock) || 0;
      daily[dates.length - 1] = running; // today = current_stock, exactly
      for (let i = dates.length - 1; i >= 1; i--) {
        running -= (dayMap.get(dates[i]) || 0);
        daily[i - 1] = running;
      }
      return { itemCode: it.itemCode, description: it.description, size: it.size, uom: it.uom, category: it.category, currentStock: it.currentStock, maxLevel: it.maxLevel, daily };
    });

    return res.json({ dates, dayOptions: IMS_STOCK_HISTORY_DAY_OPTIONS, items: result });
  } catch (err) { return res.status(500).json({ error: err.message }); }
});

// ── Alloy series (Trading book) ──────────────────────────────────────────────
// Trading stock is Hindalco aluminium bar/rod, and its alloy grade lives inside
// the description rather than in a column of its own:
//   'Alum. Bar 10336 x 6082T6 x 2500'  ->  6082
// These four grades cover all but a handful of the Trading catalog, so they are
// the fixed buckets of the Series tab's chart (see ims.js); anything that
// matches none of them lands in 'Other' rather than inventing a bucket per
// stray number.
const IMS_ALLOY_SERIES = ['6061', '6082', '7075', '2014'];
// The grade digits must not be flanked by other digits, so neither a bar length
// nor a die number ('12014', '60612', '20140') can be misread as a grade — a
// trailing temper ('6082T6', '6082-T6') still matches.
const IMS_ALLOY_SERIES_RE = new RegExp('(?:^|[^0-9])(' + IMS_ALLOY_SERIES.join('|') + ')(?![0-9])');
function _imsAlloySeries(text) {
  const m = IMS_ALLOY_SERIES_RE.exec(String(text || ''));
  return m ? m[1] : 'Other';
}

// GET /api/ims/series-summary?category=Trading&from=&to= — per-alloy-series
// rollup behind the Trading page's Series tab: how many catalog items carry
// each grade, their combined current stock, and how much moved in/out over the
// (optional) date window. Rolled up here rather than in the browser because
// /api/ims/inward|outward/list are capped at their 1000 most recent rows, which
// the Trading ledger is well past — charting those would silently plot a slice.
// Physical-stock adjustments (direction 'ADJ') are left out of the in/out
// figures: they're corrections to a count, not stock movement. They do still
// show up in current stock, which is the stored balance they were applied to.
app.get('/api/ims/series-summary', requireAuth, async (req, res) => {
  try {
    await ensureSchema();
    const category = String(req.query.category || '').trim();
    const from = String(req.query.from || '').trim();
    const to = String(req.query.to || '').trim();

    const itemParams = [];
    let itemWhere = '';
    if (category) { itemParams.push(category); itemWhere = 'WHERE category = $1'; }
    const items = await q(
      `SELECT item_code AS itemCode, description, size, current_stock AS currentStock
       FROM ims_items ${itemWhere}`, itemParams);

    const buckets = new Map();
    function bucket(name) {
      if (!buckets.has(name)) buckets.set(name, { series: name, items: 0, stock: 0, inward: 0, outward: 0 });
      return buckets.get(name);
    }
    IMS_ALLOY_SERIES.forEach(name => bucket(name)); // every known grade charts, even at zero

    // item_code -> series, so the transaction rollup below buckets by lookup
    // instead of re-parsing a description per transaction row.
    const seriesOf = new Map();
    // item_code -> per-SKU row for the SKU-wise table (same window as the buckets).
    const skuOf = new Map();
    for (const it of items) {
      const name = _imsAlloySeries(`${it.description || ''} ${it.size || ''}`);
      seriesOf.set(it.itemCode, name);
      skuOf.set(it.itemCode, { itemCode: it.itemCode, description: it.description || '', size: it.size || '', series: name, stock: Number(it.currentStock) || 0, inward: 0, outward: 0 });
      const b = bucket(name);
      b.items += 1;
      b.stock += Number(it.currentStock) || 0;
    }

    const txnParams = [];
    const txnClauses = ["t.status = 'Active'", "t.direction IN ('IN','OUT')"];
    let join = '';
    if (category) {
      txnParams.push(category);
      join = 'JOIN ims_items i ON i.item_code = t.item_code';
      txnClauses.push(`i.category = $${txnParams.length}`);
    }
    if (from) { txnParams.push(from); txnClauses.push(`t.txn_date >= $${txnParams.length}`); }
    if (to)   { txnParams.push(to);   txnClauses.push(`t.txn_date <= $${txnParams.length}`); }
    // Grouped by day as well as item+direction so the same read serves both the
    // period totals and the month-by-month breakdown. Bucketing the months in
    // JS rather than SQL keeps this portable — DATE_FORMAT/TO_CHAR would pin
    // the query to one of MySQL/Postgres, and this app runs on either.
    const txns = await q(
      `SELECT t.item_code AS itemCode, t.direction, t.txn_date AS txnDate, SUM(t.quantity) AS qty
       FROM ims_transactions t ${join}
       WHERE ${txnClauses.join(' AND ')}
       GROUP BY t.item_code, t.direction, t.txn_date`, txnParams);

    // months.get('2026-08').get('6061') = {inward, outward} for that month.
    const months = new Map();
    for (const r of txns) {
      const name = seriesOf.get(r.itemCode) || 'Other';
      const b = bucket(name);
      const qty = Number(r.qty) || 0;
      const out = r.direction === 'OUT';
      if (out) b.outward += qty; else b.inward += qty;
      const sku = skuOf.get(r.itemCode);
      if (sku) { if (out) sku.outward += qty; else sku.inward += qty; }

      const month = (_isoDateOnly(r.txnDate) || '').slice(0, 7);
      if (!month) continue;
      if (!months.has(month)) months.set(month, new Map());
      const bySeries = months.get(month);
      if (!bySeries.has(name)) bySeries.set(name, { inward: 0, outward: 0 });
      const cell = bySeries.get(name);
      if (out) cell.outward += qty; else cell.inward += qty;
    }

    // Fixed grade order, 'Other' last — never sorted by value, so a bar keeps
    // its place (and its colour) as the date filter moves.
    const round2 = (n) => Math.round(n * 100) / 100;
    const order = [...IMS_ALLOY_SERIES, 'Other'].filter(name => buckets.has(name));
    const series = order.map(name => {
      const b = buckets.get(name);
      return { series: b.series, items: b.items, stock: round2(b.stock), inward: round2(b.inward), outward: round2(b.outward) };
    });

    // Oldest → newest, one entry per month that actually saw movement. Every
    // series carries a number in every month (zero where nothing moved) so the
    // client can plot straight off it without filling gaps itself.
    const monthly = [...months.keys()].sort().map(month => {
      const bySeries = months.get(month);
      const row = { month, series: {} };
      order.forEach(name => {
        const cell = bySeries.get(name) || { inward: 0, outward: 0 };
        row.series[name] = { inward: round2(cell.inward), outward: round2(cell.outward) };
      });
      return row;
    });

    const skus = [...skuOf.values()].map(s => ({ ...s, stock: round2(s.stock), inward: round2(s.inward), outward: round2(s.outward) }));

    return res.json({ series, monthly, skus, from, to, knownSeries: IMS_ALLOY_SERIES });
  } catch (err) { return res.status(500).json({ error: err.message }); }
});

// POST /api/ims/items — add a new catalog item.
app.post('/api/ims/items', requireAuth, async (req, res) => {
  try {
    await ensureSchema();
    const b = req.body || {};
    const itemCode = String(b.itemCode || '').trim();
    if (!itemCode) return res.status(400).json({ error: 'itemCode is required' });
    const existing = await q('SELECT item_code FROM ims_items WHERE item_code=$1', [itemCode]);
    if (existing.length) return res.status(409).json({ error: 'Item code already exists' });
    const category = IMS_CATEGORIES.includes(b.category) ? b.category : 'Stores';
    await pool.query(
      `INSERT INTO ims_items (item_code, description, size, uom, moq, max_level, on_order_qty, vendor_name, current_stock, category)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [itemCode, b.description || '', b.size || '', b.uom || '', parseFloat(b.moq) || 0, parseFloat(b.maxLevel) || 0,
       parseFloat(b.onOrderQty) || 0, b.vendorName || '', parseFloat(b.openingStock) || 0, category]
    );
    return res.status(201).json({ success: true, itemCode });
  } catch (err) { return res.status(500).json({ error: err.message }); }
});

// PATCH /api/ims/items/:code — edit catalog fields. current_stock is
// deliberately not settable here — see comment above.
app.patch('/api/ims/items/:code', requireAuth, async (req, res) => {
  try {
    await ensureSchema();
    const code = req.params.code;
    const b = req.body || {};
    const category = b.category === undefined ? null : (IMS_CATEGORIES.includes(b.category) ? b.category : null);
    await pool.query(
      `UPDATE ims_items SET description=COALESCE($1,description), size=COALESCE($2,size), uom=COALESCE($3,uom),
       moq=COALESCE($4,moq), max_level=COALESCE($5,max_level), on_order_qty=COALESCE($6,on_order_qty),
       vendor_name=COALESCE($7,vendor_name), category=COALESCE($8,category), updated_at=NOW() WHERE item_code=$9`,
      [b.description ?? null, b.size ?? null, b.uom ?? null,
       b.moq === undefined ? null : (parseFloat(b.moq) || 0), b.maxLevel === undefined ? null : (parseFloat(b.maxLevel) || 0),
       b.onOrderQty === undefined ? null : (parseFloat(b.onOrderQty) || 0), b.vendorName ?? null, category, code]
    );
    return res.json({ success: true });
  } catch (err) { return res.status(500).json({ error: err.message }); }
});

// Shared create/cancel logic for Inward and Outward — identical apart from
// `direction`, so both route pairs below just call these.
async function _imsCreateTxn(direction, body, user) {
  let itemCode = String(body.itemCode || '').trim();
  // "sku-87" / "SKU87" typed by hand is the catalog's "SKU 87", not a new item
  // (see _imsCodeKey) — post against the existing code instead of minting a
  // duplicate stub below.
  if (itemCode) {
    const same = await q(`SELECT item_code FROM ims_items WHERE REPLACE(REPLACE(REPLACE(REPLACE(UPPER(item_code),' ',''),'-',''),'_',''),'.','') = $1 LIMIT 1`, [_imsCodeKey(itemCode)]);
    if (same.length) itemCode = same[0].item_code;
  }
  const quantity = parseFloat(body.quantity);
  if (!itemCode) throw Object.assign(new Error('itemCode is required'), { status: 400 });
  if (!quantity || quantity <= 0) throw Object.assign(new Error('quantity must be greater than 0'), { status: 400 });
  const txnDate = body.date || todayIST();
  // Only the Trading form sends this (see inward.js/outward.js); every other
  // book posts nothing and stores '', exactly as before the column existed.
  const size = String(body.size || '').trim().slice(0, 64);

  const existing = await q('SELECT item_code FROM ims_items WHERE item_code=$1', [itemCode]);
  if (!existing.length) {
    // Unknown item code — auto-create a minimal catalog stub rather than
    // blocking the entry; store staff can fill in MOQ/Max Level/Vendor later
    // from the IMS page. Matches the "never block a real transaction" call.
    // category comes from whichever catalog (Stores/ALU) was selected on the
    // Inward/Outward form -- without this every auto-created stub silently
    // fell back to the schema default ('Stores'), even when logged as ALU.
    const category = IMS_CATEGORIES.includes(body.category) ? body.category : 'Stores';
    await pool.query(
      `INSERT INTO ims_items (item_code, description, size, uom, current_stock, category) VALUES ($1,$2,$3,$4,0,$5)`,
      [itemCode, body.description || '', size, body.uom || '', category]
    );
  }

  // source is only meaningful for the Trading category (see IMS_SOURCES) —
  // Stores/ALU entries just get '', same as before this column existed.
  const source = IMS_SOURCES.includes(body.source) ? body.source : '';
  // The Inward/Outward forms can post a department typed straight into the
  // "+ Add new department" box, so it is canonicalised here rather than trusted.
  const department = await canonicalDept(body.department);
  // Inward records the vendor the goods came from (the form asks for that
  // instead of a department); Outward posts nothing here and stores ''.
  const vendor = String(body.vendor || '').trim().slice(0, 255);
  const delta = direction === 'IN' ? quantity : -quantity;
  // Trading: purchase rate on an Inward, sale rate + the purchase lot on an
  // Outward (see _imsTradingLots). Every other book posts none of these.
  const rateOf = (v) => {
    if (v === undefined || v === null || String(v).trim() === '') return null;
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) throw Object.assign(new Error('Rate must be a number, 0 or more'), { status: 400 });
    return Math.round(n * 100) / 100;
  };
  const rate = rateOf(body.rate);
  let lotId = '';
  let costRate = null;
  if (direction === 'OUT' && String(body.lotId || '').trim()) {
    lotId = String(body.lotId).trim().slice(0, 16);
    const lot = (await _imsTradingLots(itemCode)).find(l => l.id === lotId);
    if (!lot) throw Object.assign(new Error('That purchase lot has no stock left — pick another'), { status: 400 });
    if (quantity > lot.remaining + 0.001) {
      throw Object.assign(new Error(`Only ${lot.remaining} ${lot.uom || ''} left in the lot of ${lot.date || 'opening stock'} — split the quantity across lots`.replace(/\s+/g, ' ')), { status: 400 });
    }
    costRate = lot.rate != null ? lot.rate : rateOf(body.costRate);
  }
  // The insert and the balance update used to be two independent pool.query()
  // calls with only a best-effort compensating delete if the second one
  // failed — a process crash/timeout between the two (not just a query-level
  // error) left an "Active" ledger row with no corresponding balance change,
  // permanently desyncing current_stock (a stored running total, never
  // recomputed from the ledger) from reality. A real BEGIN/COMMIT/ROLLBACK
  // on one connection closes that window; withSeqId's own duplicate-key
  // retry still works on this connection since a caught error doesn't poison
  // the rest of a MySQL/MariaDB transaction the way it would on Postgres.
  const c = await pool.connect();
  let id;
  try {
    await c.query('BEGIN');
    id = await withSeqId('ims_transactions', direction, 6, (newId) => c.query(
      `INSERT INTO ims_transactions (id, txn_date, direction, item_code, item_name, size, quantity, uom, department, remarks, status, created_by, source, vendor, rate, lot_id, cost_rate)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'Active',$11,$12,$13,$14,$15,$16)`,
      [newId, txnDate, direction, itemCode, body.description || '', size, quantity, body.uom || '', department, body.remarks || '', user, source, vendor, rate, lotId, costRate]
    ));
    await c.query('UPDATE ims_items SET current_stock = current_stock + $1 WHERE item_code=$2', [delta, itemCode]);
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { c.release(); }
  return id;
}

/* ── Trading purchase lots ────────────────────────────────────────────────────
   Janhavi ji (17 Dec 2026): one section is bought on several dates at
   different prices; selling, she picks WHICH purchase it comes out of, sees
   that purchase price, types the sale price, and the profit/loss falls out —
   what her hand-kept sheet does today.
   A lot is an Active Inward of the item. Its balance is its quantity less the
   Active Outwards that name it (lot_id) — computed, never stored, so a
   cancelled Outward gives its quantity back on its own. The lots must still
   add up to the item's current_stock, which also moved through untagged
   Outwards (before lots existed), physical-stock adjustments and the opening
   seed:
     lots > stock → the difference is taken off the oldest lots first (FIFO);
     lots < stock → the rest is an "Opening stock" lot (id 'OPENING', no rate).
   Rounded to 0.01 (DECIMAL(12,2) columns). */
async function _imsTradingLots(itemCode) {
  const [item] = await q('SELECT current_stock, uom FROM ims_items WHERE item_code=$1', [itemCode]);
  if (!item) return [];
  const ins = await q(
    `SELECT id, txn_date, quantity, rate, vendor, source, uom FROM ims_transactions
      WHERE item_code=$1 AND direction='IN' AND COALESCE(status,'Active') <> 'Cancelled' ORDER BY txn_date, created_at, id`, [itemCode]);
  const used = new Map((await q(
    `SELECT lot_id, COALESCE(SUM(quantity),0) AS qty FROM ims_transactions
      WHERE item_code=$1 AND direction='OUT' AND lot_id <> '' AND COALESCE(status,'Active') <> 'Cancelled' GROUP BY lot_id`, [itemCode]))
    .map(r => [r.lot_id, Number(r.qty) || 0]));
  const r2 = (n) => Math.round(n * 100) / 100;
  const lots = ins.map(r => ({
    id: r.id, date: _imsDayKey(r.txn_date), quantity: Number(r.quantity) || 0,
    remaining: r2((Number(r.quantity) || 0) - (used.get(r.id) || 0)),
    rate: r.rate == null ? null : Number(r.rate), vendor: r.vendor || '', source: r.source || '', uom: r.uom || item.uom || '',
  }));
  let extra = r2(lots.reduce((a, l) => a + Math.max(0, l.remaining), 0) - (Number(item.current_stock) || 0));
  for (const l of lots) {
    if (extra <= 0) break;
    const take = Math.min(Math.max(0, l.remaining), extra);
    l.remaining = r2(l.remaining - take);
    extra = r2(extra - take);
  }
  const out = lots.filter(l => l.remaining > 0.004);
  if (extra < -0.004) out.unshift({ id: 'OPENING', date: '', quantity: -extra, remaining: -extra, rate: null, vendor: '', source: 'Opening stock', uom: item.uom || '' });
  return out;
}

async function _imsCancelTxn(id, direction, user) {
  const rows = await q('SELECT * FROM ims_transactions WHERE id=$1 AND direction=$2', [id, direction]);
  if (!rows.length) throw Object.assign(new Error('Not found'), { status: 404 });
  const row = rows[0];
  // Any signed-in user used to be able to cancel any department's ledger
  // entry via its id — checked once here so all three cancel routes below
  // (Inward/Outward/Physical-Stock) share the same rule.
  if (!canManageDeptRow(user, row.department, row.created_by)) {
    throw Object.assign(new Error('Only the department that logged this entry (or an Admin/HOD) can cancel it'), { status: 403 });
  }
  if (row.status === 'Cancelled') return; // already cancelled — no-op, not an error
  // Reverse the stock impact: an IN added +quantity, so cancelling it removes
  // that quantity again; an OUT subtracted quantity, so cancelling it gives it
  // back. ADJ (physical-stock adjustment) stores its already-signed variance
  // in quantity and was added exactly like IN, so it reverses the same way.
  // Skipping this would let current_stock silently drift from reality.
  const delta = direction === 'OUT' ? Number(row.quantity) : -Number(row.quantity);
  // Same transaction discipline as _imsCreateTxn: the status flip and the
  // balance reversal used to be two independent statements with only a
  // best-effort compensating status-revert on failure.
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query(`UPDATE ims_transactions SET status='Cancelled' WHERE id=$1`, [id]);
    await c.query('UPDATE ims_items SET current_stock = current_stock + $1 WHERE item_code=$2', [delta, row.item_code]);
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { c.release(); }
}

// Owner-only delete of one ledger entry — see SUPER_ADMIN_EMAIL.
//
// current_stock is a stored running balance, not something recomputed from the
// ledger, so a live row's effect has to be backed out before the row goes —
// exactly as Cancel does. A row that is ALREADY Cancelled was reversed at
// cancel time and must not be reversed a second time, or the stock swings the
// wrong way by that quantity.
async function _imsDeleteTxn(id) {
  const rows = await q('SELECT * FROM ims_transactions WHERE id=$1', [id]);
  if (!rows.length) throw Object.assign(new Error('Not found'), { status: 404 });
  const row = rows[0];
  if (row.status !== 'Cancelled') {
    const delta = row.direction === 'OUT' ? Number(row.quantity) : -Number(row.quantity);
    await pool.query('UPDATE ims_items SET current_stock = current_stock + $1 WHERE item_code=$2', [delta, row.item_code]);
  }
  await pool.query('DELETE FROM ims_transactions WHERE id=$1', [id]);
}

// Physical Stock update — reconciles current_stock against what store staff
// physically counted. Unlike Inward/Outward this doesn't add a fixed unsigned
// quantity in a known direction: it computes the signed variance itself
// (physicalStock - system stock) and logs that variance as an 'ADJ' entry in
// the same ims_transactions ledger (direction fits VARCHAR(3) same as IN/OUT),
// so Day-wise Stock (see the ADJ handling above) and Cancel both stay correct
// without a separate table. Always logs, even when variance is 0, so a
// physical count that confirmed the system was right is still on record.
async function _imsPhysicalStockUpdate(body, user) {
  const itemCode = String(body.itemCode || '').trim();
  const physicalStock = parseFloat(body.physicalStock);
  if (!itemCode) throw Object.assign(new Error('itemCode is required'), { status: 400 });
  if (!Number.isFinite(physicalStock) || physicalStock < 0) throw Object.assign(new Error('physicalStock must be a number 0 or greater'), { status: 400 });
  const txnDate = body.date || todayIST();

  const existing = await q('SELECT * FROM ims_items WHERE item_code=$1', [itemCode]);
  if (!existing.length) throw Object.assign(new Error('Unknown item code — add it on the IMS page first'), { status: 404 });
  const item = existing[0];
  const systemStock = Number(item.current_stock) || 0;
  const variance = Math.round((physicalStock - systemStock) * 100) / 100;

  const remarksNote = `Physical count: ${physicalStock} (system was ${systemStock}, variance ${variance > 0 ? '+' : ''}${variance}).`
    + (body.remarks ? ` ${body.remarks}` : '');
  // Same transaction discipline as _imsCreateTxn/_imsCancelTxn — one
  // connection, insert + balance update committed or rolled back together.
  const c = await pool.connect();
  let id;
  try {
    await c.query('BEGIN');
    id = await withSeqId('ims_transactions', 'ADJ', 6, (newId) => c.query(
      `INSERT INTO ims_transactions (id, txn_date, direction, item_code, item_name, size, quantity, uom, department, remarks, status, created_by, source)
       VALUES ($1,$2,'ADJ',$3,$4,$5,$6,$7,'',$8,'Active',$9,'')`,
      [newId, txnDate, itemCode, item.description || '', item.size || '', variance, item.uom || '', remarksNote, user]
    ));
    if (variance !== 0) {
      await c.query('UPDATE ims_items SET current_stock = current_stock + $1 WHERE item_code=$2', [variance, itemCode]);
    }
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { c.release(); }
  return { id, systemStock, physicalStock, variance };
}

// Ledger lists are scoped to one book via ?category= (the IMS page's Inward/
// Outward/Physical tabs each belong to exactly one book — see
// IMS_CATEGORY_TABS). ims_transactions itself carries no category: an entry
// belongs to whichever book its item is filed under, so the filter joins
// through ims_items on item_code. Omitting the param keeps the old
// every-book behaviour. The LIMIT is applied after filtering, so a book's
// tab shows its own 1000 most recent entries rather than whatever survives a
// global cut-off.
function _imsTxnListQuery(direction, category, columns) {
  const params = [direction];
  let sql = `SELECT ${columns} FROM ims_transactions t`;
  if (category) sql += ' JOIN ims_items i ON i.item_code = t.item_code';
  sql += ' WHERE t.direction = $1';
  if (category) { params.push(category); sql += ` AND i.category = $${params.length}`; }
  sql += ' ORDER BY t.created_at DESC LIMIT 1000';
  return { sql, params };
}
const IMS_TXN_LIST_COLUMNS = `t.id, t.txn_date AS date, t.item_code AS itemCode, t.item_name AS itemName,
  t.size, t.quantity, t.uom, t.department, t.vendor, t.remarks, t.status, t.created_by AS createdBy, t.created_at AS createdAt, t.source,
  t.rate, t.lot_id AS lotId, t.cost_rate AS costRate,
  (SELECT lt.txn_date FROM ims_transactions lt WHERE lt.id = t.lot_id) AS lotDate`;

/* ── Paged Inward / Outward ledger ────────────────────────────────────────────
   The list used to be "newest 1000 rows, filter in the browser": the Trading
   ledger is already past 1000, so older entries could not be reached at all and
   the date filter quietly searched a truncated list. With ?page= the item
   search and date range run in SQL over the WHOLE ledger and only one page of
   rows comes back, plus:
     totals     — the grand Total row, over every matching row (not just the page)
     dayTotals  — each day on the page, summed over ALL its matching rows, so a
                  day split across two pages still shows its full subtotal
   Cancelled rows are counted apart and left out of the quantities — the same
   rule as the list's own roll-up. Without ?page= the old response is unchanged.
   Rows are ordered by entry date (newest day first), then entry time — the
   order the list groups them in. */
function _imsLedgerWhere(direction, query) {
  const params = [direction];
  const category = String(query.category || '').trim();
  let from = ' FROM ims_transactions t';
  if (category) from += ' JOIN ims_items i ON i.item_code = t.item_code';
  let where = ' WHERE t.direction = $1';
  if (category) { params.push(category); where += ` AND i.category = $${params.length}`; }
  const term = String(query.q || '').trim().toLowerCase();
  if (term) {
    params.push('%' + term.replace(/[\\%_]/g, m => '\\' + m) + '%');
    where += ` AND LOWER(CONCAT(COALESCE(t.item_code,''), ' ', COALESCE(t.item_name,''))) LIKE $${params.length}`;
  }
  const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
  if (isDate(query.from)) { params.push(String(query.from)); where += ` AND t.txn_date >= $${params.length}`; }
  if (isDate(query.to))   { params.push(String(query.to));   where += ` AND t.txn_date <= $${params.length}`; }
  return { from, where, params, filtered: !!(term || isDate(query.from) || isDate(query.to)) };
}
// The list's own day key: String(date).slice(0, 10) of the JSON value.
function _imsDayKey(v) {
  if (v instanceof Date) return isNaN(v) ? '' : v.toJSON().slice(0, 10);
  return String(v || '').slice(0, 10);
}
// Fold (status, uom, n, qty) aggregate rows into { active, cancelled, total, byUom }.
function _imsFoldAgg(rows) {
  const out = { active: 0, cancelled: 0, total: 0, byUom: {} };
  for (const r of rows) {
    const n = Number(r.n) || 0;
    if (String(r.status || '') === 'Cancelled') { out.cancelled += n; continue; }
    const qty = Number(r.qty) || 0;
    const u = String(r.uom || '').trim() || '—';
    out.active += n;
    out.total += qty;
    out.byUom[u] = (out.byUom[u] || 0) + qty;
  }
  return out;
}
async function _imsLedgerPage(direction, query) {
  const limit = Math.min(200, Math.max(1, parseInt(query.limit, 10) || 50));
  const w = _imsLedgerWhere(direction, query);
  const [countRow] = await q(`SELECT COUNT(*) AS n${w.from}${w.where}`, w.params);
  const total = Number(countRow?.n) || 0;
  const pages = Math.max(1, Math.ceil(total / limit));
  const page = Math.min(Math.max(1, parseInt(query.page, 10) || 1), pages);
  const offset = (page - 1) * limit;
  // LIMIT/OFFSET are inlined integers (validated above): MySQL's prepared
  // statements reject bound LIMIT parameters on some server versions.
  const rows = await q(`SELECT ${IMS_TXN_LIST_COLUMNS}${w.from}${w.where} ORDER BY t.txn_date DESC, t.created_at DESC LIMIT ${limit} OFFSET ${offset}`, w.params);
  const aggCols = 'COALESCE(t.status, \'\') AS status, COALESCE(t.uom, \'\') AS uom, COUNT(*) AS n, COALESCE(SUM(t.quantity), 0) AS qty';
  const totals = _imsFoldAgg(await q(`SELECT ${aggCols}${w.from}${w.where} GROUP BY t.status, t.uom`, w.params));
  const dayTotals = {};
  const days = [];
  const seen = new Set();
  for (const r of rows) {
    const k = _imsDayKey(r.date);
    if (!seen.has(k)) { seen.add(k); days.push(r.date); }
  }
  if (days.length) {
    const p = w.params.slice();
    const marks = days.map(d => { p.push(d); return '$' + p.length; });
    const dayRows = await q(`SELECT t.txn_date AS d, ${aggCols}${w.from}${w.where} AND t.txn_date IN (${marks.join(',')}) GROUP BY t.txn_date, t.status, t.uom`, p);
    const byDay = new Map();
    for (const r of dayRows) {
      const k = _imsDayKey(r.d);
      if (!byDay.has(k)) byDay.set(k, []);
      byDay.get(k).push(r);
    }
    for (const [k, list] of byDay) dayTotals[k] = _imsFoldAgg(list);
  }
  let all = total;
  if (w.filtered) {
    const u = _imsLedgerWhere(direction, { category: query.category });
    const [allRow] = await q(`SELECT COUNT(*) AS n${u.from}${u.where}`, u.params);
    all = Number(allRow?.n) || 0;
  }
  return { rows, total, all, page, pages, limit, totals, dayTotals };
}

app.get('/api/ims/inward/list', requireAuth, async (req, res) => {
  try {
    await ensureSchema();
    if (req.query.page) return res.json(await _imsLedgerPage('IN', req.query));
    const { sql, params } = _imsTxnListQuery('IN', String(req.query.category || '').trim(), IMS_TXN_LIST_COLUMNS);
    const rows = await q(sql, params);
    return res.json(rows);
  } catch (err) { return res.status(500).json({ error: err.message }); }
});

app.post('/api/ims/inward', requireAuth, async (req, res) => {
  try {
    await ensureSchema();
    const user = req.session?.user?.name || req.session?.user?.email || '';
    const id = await _imsCreateTxn('IN', req.body || {}, user);
    return res.status(201).json({ success: true, id });
  } catch (err) { return res.status(err.status || 500).json({ error: err.message }); }
});

app.put('/api/ims/inward/cancel', requireAuth, async (req, res) => {
  try {
    await ensureSchema();
    const id = req.query.id;
    if (!id) return res.status(400).json({ error: 'id is required' });
    await _imsCancelTxn(id, 'IN', req.session.user);
    return res.json({ success: true });
  } catch (err) { return res.status(err.status || 500).json({ error: err.message }); }
});

// Owner-only — see SUPER_ADMIN_EMAIL. Cancel keeps the entry in the ledger;
// this removes it, reversing its stock effect first if it is still live.
app.delete('/api/ims/inward', requireAuth, requireSuperAdmin, async (req, res) => {
  try {
    await ensureSchema();
    const id = req.query.id;
    if (!id) return res.status(400).json({ error: 'id is required' });
    await _imsDeleteTxn(id);
    return res.json({ success: true });
  } catch (err) { return res.status(err.status || 500).json({ error: err.message }); }
});

app.get('/api/ims/outward/list', requireAuth, async (req, res) => {
  try {
    await ensureSchema();
    if (req.query.page) return res.json(await _imsLedgerPage('OUT', req.query));
    const { sql, params } = _imsTxnListQuery('OUT', String(req.query.category || '').trim(), IMS_TXN_LIST_COLUMNS);
    const rows = await q(sql, params);
    return res.json(rows);
  } catch (err) { return res.status(500).json({ error: err.message }); }
});

app.post('/api/ims/outward', requireAuth, async (req, res) => {
  try {
    await ensureSchema();
    const user = req.session?.user?.name || req.session?.user?.email || '';
    const id = await _imsCreateTxn('OUT', req.body || {}, user);
    return res.status(201).json({ success: true, id });
  } catch (err) { return res.status(err.status || 500).json({ error: err.message }); }
});

app.put('/api/ims/outward/cancel', requireAuth, async (req, res) => {
  try {
    await ensureSchema();
    const id = req.query.id;
    if (!id) return res.status(400).json({ error: 'id is required' });
    await _imsCancelTxn(id, 'OUT', req.session.user);
    return res.json({ success: true });
  } catch (err) { return res.status(err.status || 500).json({ error: err.message }); }
});

// Owner-only — see SUPER_ADMIN_EMAIL. Cancel keeps the entry in the ledger;
// this removes it, reversing its stock effect first if it is still live.
app.delete('/api/ims/outward', requireAuth, requireSuperAdmin, async (req, res) => {
  try {
    await ensureSchema();
    const id = req.query.id;
    if (!id) return res.status(400).json({ error: 'id is required' });
    await _imsDeleteTxn(id);
    return res.json({ success: true });
  } catch (err) { return res.status(err.status || 500).json({ error: err.message }); }
});

// Purchase lots of one Trading item, oldest first — the Outward form's
// "Purchase lot" picker.
app.get('/api/ims/trading/lots', requireAuth, async (req, res) => {
  try {
    await ensureSchema();
    const itemCode = String(req.query.itemCode || '').trim();
    if (!itemCode) return res.status(400).json({ error: 'itemCode is required' });
    return res.json(await _imsTradingLots(itemCode));
  } catch (err) { return res.status(500).json({ error: err.message }); }
});

// Trading Profit & Loss — every Active Trading Outward in the date range with
// its sale rate, the lot it came out of and that lot's purchase rate. Rows
// missing either rate are listed but left out of the totals.
app.get('/api/ims/trading/pnl', requireAuth, async (req, res) => {
  try {
    await ensureSchema();
    const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
    const params = [];
    let where = `t.direction='OUT' AND COALESCE(t.status,'Active') <> 'Cancelled' AND i.category='Trading'`;
    if (isDate(req.query.from)) { params.push(String(req.query.from)); where += ` AND t.txn_date >= $${params.length}`; }
    if (isDate(req.query.to))   { params.push(String(req.query.to));   where += ` AND t.txn_date <= $${params.length}`; }
    const rows = await q(
      `SELECT t.id, t.txn_date AS date, t.item_code AS itemCode, t.item_name AS itemName, t.size, t.quantity, t.uom, t.remarks, t.source,
              t.rate AS saleRate, t.cost_rate AS costRate, t.lot_id AS lotId,
              (SELECT lt.txn_date FROM ims_transactions lt WHERE lt.id = t.lot_id) AS lotDate,
              (SELECT lt.vendor FROM ims_transactions lt WHERE lt.id = t.lot_id) AS lotVendor
         FROM ims_transactions t JOIN ims_items i ON i.item_code = t.item_code
        WHERE ${where} ORDER BY t.txn_date DESC, t.created_at DESC LIMIT 5000`, params);
    for (const r of rows) {
      r.date = _imsDayKey(r.date);
      r.lotDate = r.lotDate ? _imsDayKey(r.lotDate) : '';
      r.quantity = Number(r.quantity) || 0;
      r.saleRate = r.saleRate == null ? null : Number(r.saleRate);
      r.costRate = r.costRate == null ? null : Number(r.costRate);
      r.pnl = r.saleRate != null && r.costRate != null ? Math.round((r.saleRate - r.costRate) * r.quantity * 100) / 100 : null;
    }
    return res.json(rows);
  } catch (err) { return res.status(500).json({ error: err.message }); }
});

// GET /api/ims/physical-stock/list — audit log of every physical-stock count
// logged from the IMS Report tab (see _imsPhysicalStockUpdate above).
app.get('/api/ims/physical-stock/list', requireAuth, async (req, res) => {
  try {
    await ensureSchema();
    const { sql, params } = _imsTxnListQuery('ADJ', String(req.query.category || '').trim(),
      `t.id, t.txn_date AS date, t.item_code AS itemCode, t.item_name AS itemName,
       t.quantity AS variance, t.remarks, t.status, t.created_by AS createdBy, t.created_at AS createdAt`);
    const rows = await q(sql, params);
    return res.json(rows);
  } catch (err) { return res.status(500).json({ error: err.message }); }
});

app.post('/api/ims/physical-stock', requireAuth, async (req, res) => {
  try {
    await ensureSchema();
    const user = req.session?.user?.name || req.session?.user?.email || '';
    const result = await _imsPhysicalStockUpdate(req.body || {}, user);
    return res.status(201).json({ success: true, ...result });
  } catch (err) { return res.status(err.status || 500).json({ error: err.message }); }
});

app.put('/api/ims/physical-stock/cancel', requireAuth, async (req, res) => {
  try {
    await ensureSchema();
    const id = req.query.id;
    if (!id) return res.status(400).json({ error: 'id is required' });
    await _imsCancelTxn(id, 'ADJ', req.session.user);
    return res.json({ success: true });
  } catch (err) { return res.status(err.status || 500).json({ error: err.message }); }
});

// ── MIS ───────────────────────────────────────────────────────────────────────
const fmtDate = iso => iso ? new Date(iso).toLocaleDateString('en-IN', {day:'2-digit',month:'2-digit',year:'numeric'}) : '—';

/* Completion percentage, less a penalty for whatever ran late.

   This was written `((completed / total) - 1) * 100 - (delayed / total) * 50`,
   which subtracts a flat 100 points from every score. Somebody who finished
   every task on time scored 0; somebody who finished none scored -100. The whole
   report only ever produced numbers between -150 and 0, and no arrangement of
   the underlying work could produce a positive one. The `- 1` was the bug.

   Note for whoever reads the first report after this ships: every score moves up
   by exactly 100 points. Nothing about the work changed. */
function misScore({ total = 0, completed = 0, delayed = 0 }) {
  if (!total) return 0;
  return Math.round((completed / total) * 100 - (delayed / total) * 50);
}
// A masters row is one dated occurrence of a recurring checklist, never a template
// (see the comment above addChecklistInterval) — so a checklist MIS has to scope to
// the occurrences that actually land in the report window. Counting the series
// instead made a one-week report list the whole year: 365 rows behind a daily task,
// none of them completable inside the window, so every score read -100%. Undated
// legacy rows fall back to created_at, the way the delegation branches already do.
const inChecklistWindow = (m, from, to) => {
  const on = m.startDate ?? m.start_date ?? null;
  if (on) { const d = new Date(on); return d >= from && d <= to; }
  const made = m.createdAt ?? m.created_at ?? null;
  return made ? (new Date(made) >= from && new Date(made) <= to) : false;
};

app.get('/api/mis', requireAuth, async (req, res) => {
  const { start, end, employee } = req.query;
  const type = req.query.type || 'Delegation MIS';
  if (!start||!end) return res.status(400).json({ error:'start and end required' });

  /* This route had no scoping of any kind: every other list in the app decides
     what a role may see, but MIS handed any signed-in user the whole company's
     scores, task descriptions and client names. Same rule as the task lists —
     true Admin sees everyone, an HOD their own department, everybody else
     themselves. `misScope` is null when there is nothing to restrict. */
  const misUser = req.session.user;
  let misScope = null;
  if (!(isTrueAdminUser(misUser) || isSuperAdmin(misUser))) {
    misScope = isHODUser(misUser)
      ? await hodTeamNames(misUser.id)
      : new Set([(misUser.name || '').trim().toLowerCase()]);
  }
  // Applied to the RAW rows, before the per-employee totals and the summary are
  // built off them, so a scoped caller's headline numbers match their table.
  const misKeep = (rows, nameOf) => misScope
    ? rows.filter((r) => misScope.has(String(nameOf(r) || '').trim().toLowerCase()))
    : rows;
  if (employee && misScope && !misScope.has(String(employee).trim().toLowerCase())) {
    return res.status(403).json(FORBIDDEN);
  }

  const from = new Date(start); const to = new Date(end); to.setHours(23,59,59);
  const now = new Date();
  const fromISO = from.toISOString(); const toISO = to.toISOString();
  const fromDT = start+' 00:00:00'; const toDT = end+' 23:59:59';

  try {
    // FMS data is Google-Sheets-backed, not store/DB rows — handled the same way
    // regardless of USE_DB, ahead of the store-vs-DB split below.
    if (type === 'FMS MIS' && FMS_ENABLED) {
      if (employee) {
        const detailRows = await fmsSheet.getFmsMisDetailRows(employee, start, end);
        const rows = detailRows.map((r, i) => ({
          '#': i + 1,
          'Description': `${r.fmsName} · ${r.stepName}`,
          'Assigned By': '—',
          'Due Date': r.planValue || '',
          'Status': r.status === 'completed' ? 'done' : 'pending',
        }));
        return res.json({ rows, summary: {} });
      }
      const misRows = misKeep(await fmsSheet.getFmsMisRows(start, end), (e) => e.name);
      const rows = misRows.map(e => ({
        ...e, revised: 0,
        score: misScore(e),
      }));
      const summary = {
        'Total Steps': misRows.reduce((s, e) => s + e.total, 0),
        'Employees': rows.length,
        'Completed': misRows.reduce((s, e) => s + e.completed, 0),
        'Pending': misRows.reduce((s, e) => s + e.pending, 0),
        'Delayed': misRows.reduce((s, e) => s + e.delayed, 0),
        'Period': `${fmtDate(fromISO)} – ${fmtDate(toISO)}`,
      };
      return res.json({ rows, summary, view: 'employee' });
    }

    if (!USE_DB) {
      const store = await readStore();
      if (employee&&(type==='Delegation MIS'||type==='All MIS')) {
        const data = (store.delegations||[]).filter(d => {
          if (d.doer!==employee) return false;
          const due = d.dueDate ? new Date(d.dueDate) : null;
          if (due) return due>=from&&due<=to;
          return new Date(d.createdAt)>=from&&new Date(d.createdAt)<=to;
        });
        const users = store.users||[];
        const rows = data.map((d,i) => { const assignedBy=users.find(u=>u.id===d.delegatedBy)?.name||d.delegatedBy||'—'; return {'#':i+1,'Description':(d.description||'').substring(0,100),'Assigned By':assignedBy,'Client':d.client||'—','Due Date':fmtDate(d.dueDate),'Priority':d.priority||'Low','Status':d.status||'—'}; });
        return res.json({ rows, summary:{} });
      }
      if (type==='Delegation MIS'||type==='All MIS') {
        const data = misKeep((store.delegations||[]).filter(d => { const due=d.dueDate?new Date(d.dueDate):null; if(due) return due>=from&&due<=to; return new Date(d.createdAt)>=from&&new Date(d.createdAt)<=to; }), (d) => d.doer);
        const empMap={};
        for (const t of data) {
          const name=t.doer||'Unknown';
          if (!empMap[name]) empMap[name]={name,total:0,completed:0,pending:0,revised:0,delayed:0};
          const e=empMap[name]; e.total++;
          if (t.status==='done') { e.completed++; }
          else if (t.status==='revise'||t.status==='revise_requested') { e.revised++; e.pending++; if(t.dueDate&&new Date(t.dueDate)<now) e.delayed++; }
          else { e.pending++; if(t.dueDate&&new Date(t.dueDate)<now) e.delayed++; }
        }
        const rows = Object.values(empMap).map(e=>({...e,score:misScore(e)}));
        const summary = {'Total Tasks':data.length,'Employees':rows.length,'Completed':data.filter(d=>d.status==='done').length,'Pending':data.filter(d=>d.status!=='done').length,'Delayed':data.filter(d=>d.status!=='done'&&d.dueDate&&new Date(d.dueDate)<now).length,'Period':`${fmtDate(fromISO)} – ${fmtDate(toISO)}`};
        return res.json({ rows, summary, view:'employee' });
      }
      if (employee&&type==='Checklist MIS') {
        const mine=(store.masters||[]).filter(m=>(m.assignedTo||'').trim().toLowerCase()===String(employee).trim().toLowerCase()&&inChecklistWindow(m,from,to));
        const rows=mine.map((m,i)=>({'#':i+1,'Description':(m.task||'').substring(0,100),'Assigned By':'—','Due Date':m.startDate?fmtDate(m.startDate):(m.frequency||'—'),'Status':'pending'}));
        return res.json({ rows, summary:{} });
      }
      if (type==='Checklist MIS') {
        const masters=misKeep((store.masters||[]).filter(m=>inChecklistWindow(m,from,to)), (m) => m.assignedTo); const empMap={};
        for (const m of masters) { const name=m.assignedTo||'Unknown'; if(!empMap[name]) empMap[name]={name,total:0,completed:0,pending:0,revised:0,delayed:0}; empMap[name].total++; empMap[name].pending++; }
        const rows=Object.values(empMap).map(e=>({...e,score:misScore(e)}));
        const summary={'Total Checklists':masters.length,'Employees':rows.length,'Completions':0,'Period':`${fmtDate(fromISO)} – ${fmtDate(toISO)}`};
        return res.json({ rows, summary, view:'employee' });
      }
      return res.json({ rows:[], summary:{} });
    }

    await ensureSchema();
    if (employee&&(type==='Delegation MIS'||type==='All MIS')) {
      const data = await q(`SELECT d.id, d.description, d.client, d.due_date, d.priority, d.status, u.name AS delegated_by_name FROM delegations d LEFT JOIN users u ON u.id=d.delegated_by WHERE d.doer=$1 AND ((d.due_date IS NOT NULL AND d.due_date BETWEEN $2 AND $3) OR (d.due_date IS NULL AND d.created_at BETWEEN $4 AND $5)) ORDER BY d.due_date ASC`, [employee,fromDT,toDT,fromDT,toDT]);
      const rows = data.map((d,i) => ({'#':i+1,'Description':(d.description||'').substring(0,100),'Assigned By':d.delegated_by_name||d.delegated_by||'—','Client':d.client||'—','Due Date':fmtDate(d.due_date),'Priority':d.priority||'Low','Status':d.status||'—'}));
      return res.json({ rows, summary:{} });
    }
    if (type==='Delegation MIS'||type==='All MIS') {
      const data = misKeep(await q(`SELECT doer, status, due_date FROM delegations WHERE (due_date IS NOT NULL AND due_date BETWEEN $1 AND $2) OR (due_date IS NULL AND created_at BETWEEN $3 AND $4) ORDER BY doer ASC`, [fromDT,toDT,fromDT,toDT]), (d) => d.doer);
      const empMap={};
      for (const t of data) {
        const name=t.doer||'Unknown';
        if (!empMap[name]) empMap[name]={name,total:0,completed:0,pending:0,revised:0,delayed:0};
        const e=empMap[name]; e.total++;
        if (t.status==='done') { e.completed++; }
        else if (t.status==='revise'||t.status==='revise_requested') { e.revised++; e.pending++; if(t.due_date&&new Date(t.due_date)<now) e.delayed++; }
        else { e.pending++; if(t.due_date&&new Date(t.due_date)<now) e.delayed++; }
      }
      const rows=Object.values(empMap).map(e=>({...e,score:misScore(e)}));
      const summary={'Total Tasks':data.length,'Employees':rows.length,'Completed':data.filter(d=>d.status==='done').length,'Pending':data.filter(d=>d.status!=='done').length,'Delayed':data.filter(d=>d.status!=='done'&&d.due_date&&new Date(d.due_date)<now).length,'Period':`${fmtDate(fromDT)} – ${fmtDate(toDT)}`};
      return res.json({ rows, summary, view:'employee' });
    }
    // Row-level drill-down for a single employee. Without this, clicking a name
    // on the Checklist tab fell through to the aggregate branch below and the
    // modal rendered one blank row per employee. The date window matters as much
    // as the branch does — see inChecklistWindow.
    if (employee&&type==='Checklist MIS') {
      const [masters, completions, leaveCtx] = await Promise.all([
        q('SELECT id, task, frequency, start_date FROM masters WHERE LOWER(TRIM(assigned_to))=LOWER(TRIM($1)) AND ((start_date IS NOT NULL AND start_date BETWEEN $2 AND $3) OR (start_date IS NULL AND created_at BETWEEN $4 AND $5)) ORDER BY start_date, id', [employee,start,end,fromDT,toDT]),
        q('SELECT master_id FROM checklist_completions WHERE date BETWEEN $1 AND $2', [start,end]).catch(()=>[]),
        getLeaveDayContext(),
      ]);
      const doneSet = new Set(completions.map(c=>c.master_id));
      // An occurrence inside approved leave reads "on leave" — it is listed so the
      // drill-down matches the calendar, but it is not a pending task.
      const rows = masters.map((m,i) => ({'#':i+1,'Description':(m.task||'').substring(0,100),'Assigned By':'—','Due Date':m.start_date?fmtDate(m.start_date):(m.frequency||'—'),'Status':doneSet.has(m.id)?'done':(leaveOn(leaveCtx, employee, toDateStr(m.start_date))?'on leave':'pending')}));
      return res.json({ rows, summary:{} });
    }
    if (type==='Checklist MIS') {
      const [mastersRaw, completions, leaveCtx] = await Promise.all([
        q('SELECT id, task, assigned_to, frequency, start_date FROM masters WHERE (start_date IS NOT NULL AND start_date BETWEEN $1 AND $2) OR (start_date IS NULL AND created_at BETWEEN $3 AND $4) ORDER BY assigned_to, start_date, id', [start,end,fromDT,toDT]),
        q('SELECT master_id FROM checklist_completions WHERE date BETWEEN $1 AND $2', [start,end]).catch(()=>[]),
        getLeaveDayContext(),
      ]);
      const doneSet={};
      for (const c of completions) doneSet[c.master_id]=(doneSet[c.master_id]||0)+1;
      // Occurrences inside the doer's approved leave (and not done anyway) are
      // dropped before scoring: a week of leave must not read as a week of
      // missed checklists.
      const masters = misKeep(mastersRaw, (m) => m.assigned_to)
        .filter((m) => doneSet[m.id] > 0 || !leaveOn(leaveCtx, m.assigned_to, toDateStr(m.start_date)));
      const empMap={};
      for (const m of masters) { const name=m.assigned_to||'Unknown'; if(!empMap[name]) empMap[name]={name,total:0,completed:0,pending:0,revised:0,delayed:0}; empMap[name].total++; if(doneSet[m.id]>0) empMap[name].completed++; else empMap[name].pending++; }
      const rows=Object.values(empMap).map(e=>({...e,score:misScore(e)}));
      const summary={'Total Checklists':masters.length,'Employees':rows.length,'Completions':completions.length,'Period':`${fmtDate(fromDT)} – ${fmtDate(toDT)}`};
      return res.json({ rows, summary, view:'employee' });
    }
  } catch (err) { console.error('[MIS API]',err.message); return res.status(500).json({ error:err.message }); }
  return res.json({ rows:[], summary:{} });
});

// ── Approvals pending count ───────────────────────────────────────────────────
app.get('/api/approvals/pending-count', requireAuth, async (req, res) => {
  // Via isAdminUser rather than re-reading roles here, so the owner gets the
  // badge too — the sidebar shows it, and a count of 0 would have told the
  // one account that can approve anything that there is nothing to approve.
  const sessUser = req.session?.user;
  if (!isAdminUser(sessUser)) return res.json({ count:0 });
  // Revise Requests and Task Approvals must be counted with the exact same
  // scoping GET /api/delegations applies for these two viewers, or the badge
  // shows a company-wide number while the Approvals page — scoped to this
  // person's own team/delegated tasks — renders empty ("showing however no
  // approvals are pending"). Task Approvals in particular defaults to
  // delegated_by=me for every role, admin included (see the `mineOnly`
  // comment on that route) — an unscoped count here previously included
  // every OTHER admin's approval-required tasks too.
  const userId = sessUser?.id;
  const userName = sessUser?.name || '';
  const isHOD = isHODUser(sessUser);
  const isTrueAdmin = isTrueAdminUser(sessUser);
  try {
    if (USE_DB) {
      let reviseWhere = `status='revise_requested'`;
      const reviseParams = [];
      if (!isTrueAdmin) {
        if (isHOD) {
          reviseWhere += ` AND (doer_id IN (SELECT id FROM users WHERE LOWER(TRIM(department))=(SELECT LOWER(TRIM(department)) FROM users WHERE id=$1)) OR doer_id=$2 OR LOWER(doer)=LOWER($3) OR delegated_by=$4)`;
          reviseParams.push(userId, userId, userName, userId);
        } else {
          reviseWhere += ` AND (doer_id=$1 OR LOWER(doer)=LOWER($2) OR delegated_by=$3)`;
          reviseParams.push(userId, userName, userId);
        }
      }
      const [revise, tasks, urgent] = await Promise.all([
        q(`SELECT COUNT(*) AS cnt FROM delegations WHERE ${reviseWhere}`, reviseParams),
        q(`SELECT COUNT(*) AS cnt FROM delegations WHERE approval='Approval Required' AND status='pending' AND delegated_by=$1`, [userId]),
        q(`SELECT COUNT(*) AS cnt FROM urgent_payments WHERE status='pending'`).catch(() => []),
      ]);
      return res.json({ count:Number(revise[0]?.cnt||0)+Number(tasks[0]?.cnt||0)+Number(urgent[0]?.cnt||0) });
    }
    const store = await readStore();
    const dels = store.delegations||[];
    let reviseRows = dels.filter(d=>d.status==='revise_requested');
    if (!isTrueAdmin) {
      if (isHOD) {
        const myFreshDept = (store.users || []).find(u => u.id === userId)?.department || '';
        const teamNames = new Set((store.users || []).filter(u => normDept(u.department) === normDept(myFreshDept)).map(u => (u.name || '').toLowerCase()));
        reviseRows = reviseRows.filter(d => teamNames.has((d.doer || '').toLowerCase()) || d.doerId === userId || d.delegatedBy === userId);
      } else {
        reviseRows = reviseRows.filter(d => d.doerId === userId || (d.doer || '').toLowerCase() === userName.toLowerCase() || d.delegatedBy === userId);
      }
    }
    const taskCount = dels.filter(d=>d.approval==='Approval Required'&&d.status==='pending'&&d.delegatedBy===userId).length;
    const count = reviseRows.length + taskCount + (store.urgentPayments||[]).filter(r=>r.status==='pending').length;
    return res.json({ count });
  } catch { return res.json({ count:0 }); }
});

// ── Profile ───────────────────────────────────────────────────────────────────
app.patch('/api/profile', requireAuth, async (req, res) => {
  try {
    await ensureSchema();
    const id = req.session?.user?.id;
    if (!id) return res.status(401).json({ error:'Not authenticated' });
    const body = req.body;
    try { await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS picture TEXT DEFAULT NULL'); } catch {}
    // email is deliberately NOT updatable here. It is the login identity AND
    // the thing isSuperAdmin() matches on, so letting anyone set their own
    // meant any signed-in user could type the owner's address, sign back in and
    // hold every owner-only permission in the app. Changing a login address is
    // an admin action now (Users → Edit), which enforces the same reservation.
    // Name, phone and the notification address are no longer self-service
    // ("Profile ko editable mat rakho", 14 Sep 2026): they are the office's
    // record and change only from Users → Edit. Whatever the page sends for
    // them is ignored here, so an old cached page cannot change them either.
    // Only the photo and the password remain the person's own to change.
    if (body.picture!==undefined) {
      await pool.query('UPDATE users SET picture=$1 WHERE id=$2', [body.picture,id]);
      // Only on a real upload — clearing the photo shouldn't archive anything.
      if (body.picture) safeUploadUserPhotoToDrive(body.pictureOriginal || body.picture, { userId: id, userName: body.name || req.session.user.name || '' });
    }
    if (body.newPassword) {
      const [user] = await q('SELECT password_hash FROM users WHERE id = $1', [id]);
      if (!user) return res.status(404).json({ error:'User not found' });
      const currentOk = !user.password_hash ? body.currentPassword===DEFAULT_PASSWORD : await bcrypt.compare(body.currentPassword||'', user.password_hash);
      if (!currentOk) return res.status(400).json({ error:'Current password is incorrect' });
      const hash = await bcrypt.hash(body.newPassword, 10);
      await pool.query('UPDATE users SET password_hash=$1 WHERE id=$2', [hash,id]);
      // Changing your own password signs out your other devices but not the tab
      // you are doing it in.
      if (sessionStore) await sessionStore.destroyByUserExcept(id, req.sessionID).catch(() => {});
    }
    return res.json({ success:true });
  } catch (err) { return res.status(500).json({ error:err.message }); }
});

// ── Developer: access ─────────────────────────────────────────────────────────
app.get('/api/developer/access', async (req, res) => {
  // This is the developer panel's sign-in check, so it is the one that gets guessed at.
  if (!rateAllow('dev:' + (req.ip || ''), 10, 15 * 60 * 1000)) {
    return res.status(429).json({ error: 'Too many attempts. Please try again in 15 minutes.' });
  }
  if (!checkSecret(req)) return res.status(401).json({ error:'Unauthorized' });
  try {
    const { rows } = await pool.query(`SELECT "value" FROM app_config WHERE "key" = 'access_enabled'`);
    const enabled = !rows.length||rows[0].value!=='false';
    return res.json({ enabled });
  } catch (err) { return res.status(500).json({ error:err.message }); }
});

app.post('/api/developer/access', async (req, res) => {
  if (!checkSecret(req)) return res.status(401).json({ error:'Unauthorized' });
  const { enabled } = req.body;
  try {
    await pool.query(`INSERT INTO app_config ("key","value") VALUES ('access_enabled',$1) ON CONFLICT ("key") DO UPDATE SET "value"=$2`, [String(enabled),String(enabled)]);
    return res.json({ success:true, enabled });
  } catch (err) { return res.status(500).json({ error:err.message }); }
});

// Reads the same access_enabled flag the two routes above show/set. Every
// OTHER /api/developer/* route below now checks this too — before, turning
// "Developer access" off only changed what GET /access reported; reset,
// restore, export and reset-users stayed fully reachable behind the secret
// alone, so the toggle was cosmetic.
async function devAccessEnabled() {
  try {
    const { rows } = await pool.query(`SELECT "value" FROM app_config WHERE "key" = 'access_enabled'`);
    return !rows.length || rows[0].value !== 'false';
  } catch { return true; }
}
async function checkDevAccess(req) {
  if (!checkSecret(req)) return false;
  return await devAccessEnabled();
}

// Who/when invoked a developer route — there was previously no way to tell
// which human triggered a reset/restore/export beyond "someone with the
// secret". Best-effort: never lets a logging failure block the action itself.
async function logDevAction(req, action, detail = '') {
  try {
    await pool.query(`CREATE TABLE IF NOT EXISTS dev_audit_log (id INT AUTO_INCREMENT PRIMARY KEY, action VARCHAR(64) NOT NULL, detail VARCHAR(255) DEFAULT '', ip VARCHAR(64) DEFAULT '', created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
    await pool.query('INSERT INTO dev_audit_log (action, detail, ip) VALUES ($1,$2,$3)', [action, detail, req.ip || '']);
  } catch (e) { console.error('[dev-audit]', action, e.message); }
}

// ── Developer: reset ──────────────────────────────────────────────────────────
app.post('/api/developer/reset', async (req, res) => {
  if (!(await checkDevAccess(req))) return res.status(401).json({ error:'Unauthorized' });
  try {
    const backupId = await createBackup('Before Delete All Tasks').catch(()=>null);
    await logDevAction(req, 'reset', 'backupId=' + backupId);
    await pool.query('DELETE FROM checklist_completions');
    await pool.query('DELETE FROM delegations');
    await pool.query('DELETE FROM masters');
    return res.json({ success:true, backupId });
  } catch (err) { return res.status(500).json({ error:err.message }); }
});

// ── Developer: reset checklist masters only (leaves delegations + completion history intact) ──
app.post('/api/developer/reset-checklist', async (req, res) => {
  if (!(await checkDevAccess(req))) return res.status(401).json({ error:'Unauthorized' });
  try {
    const backupId = await createBackup('Before Delete All Checklist Tasks').catch(()=>null);
    await logDevAction(req, 'reset-checklist', 'backupId=' + backupId);
    await pool.query('DELETE FROM masters');
    return res.json({ success:true, backupId });
  } catch (err) { return res.status(500).json({ error:err.message }); }
});

// ── Developer: export ─────────────────────────────────────────────────────────
app.get('/api/developer/export', async (req, res) => {
  if (!(await checkDevAccess(req))) return res.status(401).json({ error:'Unauthorized' });
  try {
    await logDevAction(req, 'export');
    const [delegations, users, masters, holidays] = await Promise.all([
      q(`SELECT id, description, doer, due_date AS due_date, client, status, priority, url, remarks, approval, delegated_by, created_at, completed_at, transferred_from, transferred_by FROM delegations ORDER BY created_at DESC`),
      q(`SELECT id, name, email, phone, department, roles, active, created_at FROM users ORDER BY name`),
      q(`SELECT id, task, assigned_to, frequency, created_at FROM masters`),
      q(`SELECT id, date, name, type FROM holidays ORDER BY date`),
    ]);
    return res.json({ delegations, users, masters, holidays });
  } catch (err) { return res.status(500).json({ error:err.message }); }
});

// ── Developer: backups ────────────────────────────────────────────────────────
app.get('/api/developer/backups', async (req, res) => {
  if (!(await checkDevAccess(req))) return res.status(401).json({ error:'Unauthorized' });
  try {
    await ensureBackupTable();
    await pool.query('DELETE FROM dev_backups WHERE expires_at < NOW()');
    const rows = await q('SELECT id, label, created_at, expires_at FROM dev_backups ORDER BY created_at DESC LIMIT 30');
    return res.json({ backups:rows });
  } catch (err) { return res.status(500).json({ error:err.message }); }
});

// ── Developer: restore ────────────────────────────────────────────────────────
app.post('/api/developer/restore', async (req, res) => {
  if (!(await checkDevAccess(req))) return res.status(401).json({ error:'Unauthorized' });
  try {
    const { id } = req.body;
    if (!id) return res.status(400).json({ error:'Backup ID required' });
    const rows = await q('SELECT data FROM dev_backups WHERE id = $1', [id]);
    if (!rows.length) return res.status(404).json({ error:'Backup not found or expired' });
    await logDevAction(req, 'restore', 'backupId=' + id);
    const backup = JSON.parse(rows[0].data);
    await ensureSchema();
    await pool.query('DELETE FROM delegations');
    if (backup.delegations?.length) {
      for (const d of backup.delegations) {
        // completed_at / transferred_* are restored too. createBackup() does a
        // SELECT * so they were always IN the backup; leaving them out of this
        // statement meant a restore silently wiped every completion timestamp
        // and every transfer trail.
        await pool.query(`INSERT INTO delegations (id,description,doer_id,doer,delegated_by,due_date,client,status,type,priority,approval,url,remarks,created_at,completed_at,transferred_from,transferred_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) ON CONFLICT (id) DO UPDATE SET status=EXCLUDED.status`,
          [d.id||'',d.description||'',d.doer_id||null,d.doer||'',d.delegated_by||null,d.due_date||null,d.client||'',['pending','done','revise','revise_requested','approval_pending'].includes(d.status)?d.status:'pending',d.type||'delegation',d.priority||'Low',d.approval||'No Approval',d.url||'',d.remarks||'',d.created_at||new Date(),d.completed_at||null,d.transferred_from||null,d.transferred_by||null]
        ).catch(()=>{});
      }
    }
    await pool.query('DELETE FROM masters');
    if (backup.masters?.length) {
      for (const m of backup.masters) {
        await pool.query(`INSERT INTO masters (id,task,assigned_to,frequency,start_date,end_date,remarks,department,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (id) DO UPDATE SET task=EXCLUDED.task`, [m.id,m.task||'',m.assigned_to||'',m.frequency||'Daily',m.start_date||null,m.end_date||null,m.remarks||'',m.department||'',m.created_at||new Date()]).catch(()=>{});
      }
    }
    await pool.query('DELETE FROM users');
    if (backup.users?.length) {
      for (const u of backup.users) {
        // branch / leave_approver / permissions / picture are restored as well.
        // Without them a restore handed everybody back their login and took away
        // their page access, their reporting line and their photo.
        await pool.query(`INSERT INTO users (id,name,email,phone,department,branch,leave_approver,roles,active,password_hash,permissions,picture,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT (id) DO UPDATE SET name=EXCLUDED.name`,
          [u.id||'',u.name||'',u.email||'',u.phone||'',u.department||'',u.branch||'',u.leave_approver||null,u.roles||'User',u.active!=null?u.active:1,u.password_hash||null,u.permissions||null,u.picture||null,u.created_at||new Date()]
        ).catch(()=>{});
      }
    }
    return res.json({ success:true });
  } catch (err) { console.error('[Restore]',err.message); return res.status(500).json({ error:err.message }); }
});

// ── Developer: reset-users ────────────────────────────────────────────────────
app.post('/api/developer/reset-users', async (req, res) => {
  if (!(await checkDevAccess(req))) return res.status(401).json({ error:'Unauthorized' });
  try {
    // Validated against an allow-list rather than interpolated as-is: this
    // string is stored as the backup's label and later rendered by
    // developer.js — an arbitrary value here used to be a stored-XSS path
    // into the "View Backups" screen for whoever holds the developer secret.
    let { mode='all' } = req.body;
    if (!['all', 'users', 'admins'].includes(mode)) mode = 'all';
    await logDevAction(req, 'reset-users', 'mode=' + mode);
    await createBackup(`Before Delete Users (mode: ${mode})`).catch(()=>null);
    // Password is randomized per call (not a fixed string in source) since this
    // recreates the Admin@lal.com account, which is also SUPER_ADMIN_EMAIL — a
    // hardcoded password here would be a permanent, source-visible backdoor.
    const randomPassword = crypto.randomBytes(9).toString('base64').replace(/[+/=]/g, '') + '!1';
    const NEW_ADMIN = { id:'U001', name:'Admin', email:'Admin@lal.com', password:randomPassword, roles:'Admin' };

    if (!USE_DB) {
      const store = await readStore();
      const isAdmin = u => { const r=Array.isArray(u.roles)?u.roles:String(u.roles||'').split(','); return r.map(x=>x.trim()).includes('Admin'); };
      if (mode==='users') store.users=(store.users||[]).filter(isAdmin);
      if (mode==='admins') store.users=(store.users||[]).filter(u=>!isAdmin(u));
      if (mode==='all') store.users=[];
      if (mode!=='users') {
        store.users.push({ id:NEW_ADMIN.id, name:NEW_ADMIN.name, email:NEW_ADMIN.email, phone:'', department:'Administration', roles:['Admin'], active:true, createdAt:new Date().toISOString() });
        await writeStore(store);
        return res.json({ success:true, admin:{ email:NEW_ADMIN.email, password:NEW_ADMIN.password } });
      }
      await writeStore(store);
      return res.json({ success:true });
    }

    /* string_to_array()/ANY() are Postgres. On MySQL both of these threw, so
       "Delete non-admin users" and "Delete admin users" answered 500 and did
       nothing. The role test is done here instead, which also makes it exact —
       a LIKE '%Admin%' would have matched a role named "SubAdmin". */
    const roleList = (r) => String(r || '').split(',').map((s) => s.trim());
    if (mode==='users' || mode==='admins') {
      const all = await q('SELECT id, roles FROM users');
      const wantAdmin = mode === 'admins';
      const victims = all.filter((u) => roleList(u.roles).includes('Admin') === wantAdmin).map((u) => u.id);
      for (const vid of victims) {
        await pool.query('DELETE FROM users WHERE id = $1', [vid]);
        if (sessionStore) await sessionStore.destroyByUser(vid).catch(() => {});
      }
      if (mode==='users') return res.json({ success:true, deleted: victims.length });
    } else {
      await pool.query('DELETE FROM users');
      if (sessionStore) await sessionStore.destroyAllExcept(req.sessionID).catch(() => {});
    }
    const hash = await bcrypt.hash(NEW_ADMIN.password, 10);
    await pool.query('INSERT INTO users (id,name,email,phone,department,roles,active,password_hash,created_at) VALUES ($1,$2,$3,$4,$5,$6,1,$7,NOW())', [NEW_ADMIN.id,NEW_ADMIN.name,NEW_ADMIN.email,'','Administration',NEW_ADMIN.roles,hash]);
    return res.json({ success:true, admin:{ email:NEW_ADMIN.email, password:NEW_ADMIN.password } });
  } catch (err) { return res.status(500).json({ error:err.message }); }
});

// ── Google credential self-check ─────────────────────────────────────────────
// Admin-only diagnostic for "DECODER routines::unsupported"-class failures:
// reports what shape the configured key is in and whether a token can
// actually be fetched — without ever returning the key material itself.
// Deliberately builds a FRESH GoogleAuth (not getGoogleAuth's cached one) so
// it reflects the env as loaded at this boot.
// Which build is actually running. Hostinger serves new static files the
// moment a push lands, but the Node process only picks up server.js and
// backend/* when it restarts — so "is the backend up on the new code?" has
// had no answer other than trying a changed feature. This is that answer:
// the commit the process booted from and when it booted. Public and
// harmless — a short hash and a timestamp.
const BOOTED_AT = new Date().toISOString();
const BUILD_COMMIT = (() => {
  try {
    // `fs` in this file is the promises API — read synchronously here.
    const readFileSync = require('fs').readFileSync;
    const gitDir = path.join(__dirname, '.git');
    const head = readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
    const ref = head.startsWith('ref:') ? head.slice(4).trim() : '';
    const sha = ref ? readFileSync(path.join(gitDir, ref), 'utf8').trim() : head;
    return sha.slice(0, 7);
  } catch { return process.env.SOURCE_COMMIT?.slice(0, 7) || 'unknown'; }
})();
app.get('/api/version', (req, res) => res.json({ commit: BUILD_COMMIT, bootedAt: BOOTED_AT, uptimeSec: Math.round(process.uptime()) }));

app.get('/api/google-cred-check', requireAuth, requireAdmin, async (req, res) => {
  const email = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL?.trim() || '';
  const rawPem = process.env.GOOGLE_PRIVATE_KEY || '';
  const b64 = process.env.GOOGLE_PRIVATE_KEY_B64?.trim() || '';
  let b64Decoded = '';
  let b64Error = '';
  if (b64) {
    try { b64Decoded = Buffer.from(b64, 'base64').toString('utf8'); } catch (e) { b64Error = e.message; }
  }
  // What the app will actually use — including the JSON-key-file tolerance
  // in _resolveGoogleCredentials (a full-file paste is a supported shape now).
  const resolved = _resolveGoogleCredentials();
  const activeKey = resolved.key || '';
  const report = {
    email: resolved.email || email,
    keySource: b64Decoded ? 'GOOGLE_PRIVATE_KEY_B64' : (rawPem ? 'GOOGLE_PRIVATE_KEY' : 'none'),
    b64: { present: !!b64, length: b64.length, decodesToPem: b64Decoded.startsWith('-----BEGIN PRIVATE KEY-----') && b64Decoded.trimEnd().endsWith('-----END PRIVATE KEY-----'), decodesToJsonKeyFile: b64Decoded.trim().startsWith('{'), error: b64Error },
    pem: { present: !!rawPem, length: rawPem.length, hasLiteralBackslashN: rawPem.includes('\\n'), startsWithQuote: /^["']/.test(rawPem.trim()) },
    activeKey: { length: activeKey.length, validPemMarkers: activeKey.startsWith('-----BEGIN PRIVATE KEY-----') && activeKey.trimEnd().endsWith('-----END PRIVATE KEY-----'), lineCount: activeKey.split('\n').length },
    tokenFetch: 'not attempted',
  };
  if (report.email && activeKey) {
    try {
      const { google } = require('googleapis');
      const auth = new google.auth.GoogleAuth({ credentials: { client_email: report.email, private_key: activeKey }, scopes: ['https://www.googleapis.com/auth/spreadsheets'] });
      const client = await auth.getClient();
      const t = await client.getAccessToken();
      report.tokenFetch = t?.token ? 'SUCCESS — Google accepted the key' : 'no token returned';
    } catch (e) { report.tokenFetch = 'FAILED: ' + e.message; }
  }
  res.json(report);
});

// ── Sync Sheets ───────────────────────────────────────────────────────────────
app.post('/api/sync-sheets', requireAuth, requireAdmin, async (req, res) => {
  // getGoogleAuth accepts either GOOGLE_PRIVATE_KEY or GOOGLE_PRIVATE_KEY_B64
  // — checking the raw env var here rejected a B64-only configuration.
  if (!getGoogleAuth()) return res.status(500).json({ error:'Google credentials not configured' });
  try {
    await ensureSchema();
    await syncUsers_gs();
    return res.json({ success:true, message:'All tabs synced to Google Sheets' });
  } catch (err) { return res.status(500).json({ error:err.message }); }
});

// ── DB test ───────────────────────────────────────────────────────────────────
// Diagnostic tooling, same gate as /api/developer/* — this used to have NO
// guard at all: any anonymous request ran a schema check plus a live query
// and got back the exact user count (and, on failure, raw MariaDB driver
// error text), a free unauthenticated probe/DoS vector on every request.
app.get('/api/db-test', async (req, res) => {
  if (!checkSecret(req)) return res.status(401).json({ error: 'Unauthorized' });
  try {
    await ensureSchema();
    const rows = await q('SELECT COUNT(*) AS cnt FROM users');
    return res.json({ ok:true, users:Number(rows[0].cnt) });
  } catch (err) {
    console.error('[db-test]', err.message);
    return res.status(500).json({ ok:false, error:'Query failed' });
  }
});

/* REMOVED: GET /api/setup-passwords
   It took no authentication of any kind and reset EVERY user's password to a
   literal in this file, so the whole ERP could be taken over by opening one URL.
   There is no gated version of this worth keeping — a single account's password
   is set from Users → Set Password, which is admin-only. */

// ── Master control panel ──────────────────────────────────────────────────────
// No hard-coded fallback: the previous one was committed to this file, so anyone
// reading the source could disable the entire app with a single GET. Unset means
// the panel is unreachable rather than open to everybody.
const MASTER_KEY = process.env.MASTER_KEY || '';

// GET is read-only now (shows the panel + current status); the actual
// enable/disable used to happen on a GET too, with the secret key sitting in
// the query string — state-changing GETs land in proxy/server access logs
// and browser history, and can be fired unintentionally by a link-preview
// bot (Slack/Teams/WhatsApp unfurling) if the URL is ever pasted anywhere.
// The panel's own buttons now POST instead. Both verbs share the same
// IP-keyed throttle on guessing MASTER_KEY, which this route had none of
// before.
app.get('/api/master', async (req, res) => {
  const key = req.query.key;
  if (!rateAllow('master:' + (req.ip || ''), 10, 15 * 60 * 1000)) return res.status(429).json({ error: 'Too many attempts. Please try again in 15 minutes.' });
  if (!MASTER_KEY || !timingSafeEq(key, MASTER_KEY)) return res.status(401).json({ error:'Unauthorized' });
  await ensureSchema();
  const { rows } = await pool.query(`SELECT "value" FROM app_config WHERE "key" = 'app_active'`);
  const isActive = rows.length===0 ? true : rows[0].value==='true';
  const html = `<!DOCTYPE html><html><head><title>Master Control Panel</title><meta name="viewport" content="width=device-width,initial-scale=1"><style>*{box-sizing:border-box;margin:0;padding:0;font-family:Inter,system-ui,sans-serif}body{background:#0f172a;color:#f1f5f9;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:1rem}.card{background:#1e293b;border:1px solid #334155;border-radius:1rem;padding:2rem;width:100%;max-width:420px}h1{font-size:1.25rem;font-weight:700;margin-bottom:.25rem}.sub{color:#94a3b8;font-size:.8rem;margin-bottom:2rem}.status{display:flex;align-items:center;gap:.75rem;padding:1rem;border-radius:.75rem;margin-bottom:1.5rem;font-weight:600}.status.on{background:rgba(16,185,129,.1);border:1px solid rgba(16,185,129,.3);color:#34d399}.status.off{background:rgba(239,68,68,.1);border:1px solid rgba(239,68,68,.3);color:#f87171}.dot{width:10px;height:10px;border-radius:50%}.dot.on{background:#34d399}.dot.off{background:#f87171}.btn{display:block;width:100%;padding:.875rem;border:none;border-radius:.75rem;font-size:.9rem;font-weight:600;cursor:pointer;text-align:center;text-decoration:none;margin-bottom:.75rem}.btn-red{background:linear-gradient(135deg,#dc2626,#991b1b);color:white}.btn-green{background:linear-gradient(135deg,#059669,#065f46);color:white}.note{font-size:.75rem;color:#64748b;text-align:center;margin-top:1rem}</style></head><body><div class="card"><h1>Master Control Panel</h1><p class="sub">E-Marketing Task Manager</p><div class="status ${isActive?'on':'off'}"><span class="dot ${isActive?'on':'off'}"></span>App is currently <strong style="margin-left:4px">${isActive?'ACTIVE':'DISABLED'}</strong></div>${isActive
    ? `<form method="POST" action="/api/master"><input type="hidden" name="key" value="${MASTER_KEY}"><input type="hidden" name="action" value="disable"><button type="submit" class="btn btn-red">Disable App</button></form>`
    : `<form method="POST" action="/api/master"><input type="hidden" name="key" value="${MASTER_KEY}"><input type="hidden" name="action" value="enable"><button type="submit" class="btn btn-green">Enable App</button></form>`
  }<p class="note">Keep this URL secret</p></div></body></html>`;
  res.setHeader('Content-Type','text/html');
  return res.send(html);
});

app.post('/api/master', async (req, res) => {
  const key = req.body?.key;
  if (!rateAllow('master:' + (req.ip || ''), 10, 15 * 60 * 1000)) return res.status(429).json({ error: 'Too many attempts. Please try again in 15 minutes.' });
  if (!MASTER_KEY || !timingSafeEq(key, MASTER_KEY)) return res.status(401).json({ error:'Unauthorized' });
  await ensureSchema();
  const action = req.body?.action;
  if (action==='disable') {
    await pool.query(`INSERT INTO app_config ("key","value") VALUES ('app_active','false') ON CONFLICT ("key") DO UPDATE SET "value"='false'`);
    return res.redirect(303, '/api/master?key=' + encodeURIComponent(MASTER_KEY));
  }
  if (action==='enable') {
    await pool.query(`INSERT INTO app_config ("key","value") VALUES ('app_active','true') ON CONFLICT ("key") DO UPDATE SET "value"='true'`);
    return res.redirect(303, '/api/master?key=' + encodeURIComponent(MASTER_KEY));
  }
  return res.status(400).json({ error: 'Unknown action' });
});

// ── CEO Dashboard (route kept as 'company-overview') ─────────────────────────
// What the company's leadership asked to see in one place ("PO, PR CEO ke
// liye jaruri nahi hai"): tasks the admins have handed out and where they
// stand, meetings on the calendar, urgent-payment requests, who is on leave
// today. The MIS chart is drawn client-side from GET /api/mis itself, so its
// numbers can never drift from the MIS Report page. Read-only.
//
// True Admin (and the owner) only — not HOD: "this page only show while admin
// login". isAdminUser() lumps HOD in with Admin, so this can't reuse
// requireAdmin/requireAdminOrPage.
function requireTrueAdmin(req, res, next) {
  const u = req.session?.user;
  if (!(isTrueAdminUser(u) || isSuperAdmin(u))) return res.status(403).json({ error: 'Forbidden' });
  next();
}

let _companyOverviewCache = null; // { at, data }
const COMPANY_OVERVIEW_TTL_MS = 2 * 60 * 1000;

/* Export order value (Saloni, 20 Nov 2026): every Order Sheet that is not
   cancelled, at the total of the PI it was made from — grouped by currency
   (the PIs carry it on their form) for this month and this financial year. */
async function _exportOrderTotals(today) {
  const auth = getGoogleAuth();
  if (!auth) return null;
  const { google } = require('googleapis');
  const sheets = google.sheets({ version: 'v4', auth });
  const [orders, pis] = await Promise.all([
    sheets.spreadsheets.values.get({ spreadsheetId: PI_CREATION_SHEET_ID, range: `'${ORDER_LOG_TAB}'!A2:J`, valueRenderOption: 'FORMATTED_VALUE' }),
    sheets.spreadsheets.values.get({ spreadsheetId: PI_CREATION_SHEET_ID, range: `'${PI_CREATION_LOG_TAB}'!A2:K`, valueRenderOption: 'FORMATTED_VALUE' }),
  ]);
  const piByNo = new Map();
  for (const r of pis.data.values || []) {
    let form = null;
    try { form = r[9] ? JSON.parse(r[9]) : null; } catch { form = null; }
    piByNo.set(String(r[0] || '').trim(), { total: Number(String(r[3] || '').replace(/[^0-9.\-]/g, '')) || 0, currency: (form && form.currency) || 'USD' });
  }
  const fy = (() => { const [y, m] = today.split('-').map(Number); return `${m >= 4 ? y : y - 1}-04-01`; })();
  const month = today.slice(0, 7);
  const out = { month: {}, fy: {}, count: { month: 0, fy: 0 }, byStatus: {}, open: {} };
  const add = (o, cur, v) => { o[cur] = Math.round(((o[cur] || 0) + v) * 100) / 100; };
  for (const r of orders.data.values || []) {
    const status = r[9] || 'Open';
    if (/cancel/i.test(status)) continue;
    const date = _sheetDateToIso(r[1]) || '';
    const pi = piByNo.get(String(r[2] || '').trim()) || { total: 0, currency: 'USD' };
    out.byStatus[status] = (out.byStatus[status] || 0) + 1;
    if (!/^packed$/i.test(status)) add(out.open, pi.currency, pi.total);
    if (date >= fy && date <= today) { add(out.fy, pi.currency, pi.total); out.count.fy++; }
    if (date.slice(0, 7) === month) { add(out.month, pi.currency, pi.total); out.count.month++; }
  }
  return out;
}

/* CEO Dashboard: the Admin role (or the owner), or an explicit "CEO
   Dashboard" tick in Users → Access (25 Nov 2026 — Saloni: "Shival doesn't
   have access to CEO Dashboard? It's not even in the access sheet"). The tick
   is a page grant; a one-off grant may also sit in permissions.grants for a
   login whose page list is unrestricted (see grantShivalCeoDashboardOnce). */
async function canOpenCeoDashboard(user) {
  if (!user) return false;
  if (isTrueAdminUser(user) || isSuperAdmin(user)) return true;
  const perms = await getUserPermissions(user.id);
  return !!(perms && ((Array.isArray(perms.pages) && perms.pages.includes('company-overview'))
    || (Array.isArray(perms.grants) && perms.grants.includes('company-overview'))));
}
async function requireCeoDashboard(req, res, next) {
  try { if (await canOpenCeoDashboard(req.session?.user)) return next(); } catch (e) { console.error('[company-overview] access', e.message); }
  return res.status(403).json({ error: 'You do not have access to the CEO Dashboard — ask an Admin to tick it in Users → Access' });
}

// Aluminium price tracker (Saloni, 1 Dec 2026: "add this aluminium price
// tracker on the CEO dashboard — it updates every day through ChatGPT").
// Read live from that Google Sheet: 'Latest prices' rows 5+ (Source · Grade ·
// Date · ₹/kg · Change · Evidence status · Source price · Unit · URL) and
// 'Price history' (Date · Source · Grade · ₹/kg · Prior · Change · …) for
// the trend. Cached 15 min — the sheet changes once a day.
const ALU_PRICE_SHEET_ID = process.env.ALU_PRICE_SHEET_ID || '1ic7xafjieFGjAF29aZlNFxvemLZxH5L-T5pJTD7Rcio';
let _aluPriceCache = null;
app.get('/api/company-overview/aluminium', requireAuth, requireCeoDashboard, async (req, res) => {
  try {
    if (_aluPriceCache && Date.now() - _aluPriceCache.at < 15 * 60 * 1000 && !req.query.fresh) return res.json(_aluPriceCache.data);
    const auth = getGoogleAuth();
    if (!auth) return res.status(500).json({ error: 'Google Sheets is not configured on this server' });
    const { google } = require('googleapis');
    const sheets = google.sheets({ version: 'v4', auth });
    const [latestRes, histRes] = await Promise.all([
      sheets.spreadsheets.values.get({ spreadsheetId: ALU_PRICE_SHEET_ID, range: `'Latest prices'!A4:I20`, valueRenderOption: 'FORMATTED_VALUE' }),
      sheets.spreadsheets.values.get({ spreadsheetId: ALU_PRICE_SHEET_ID, range: `'Price history'!A2:J`, valueRenderOption: 'FORMATTED_VALUE' }),
    ]);
    const num = (v) => { const n = parseFloat(String(v ?? '').replace(/[,₹\s+]/g, '')); return Number.isFinite(n) ? n : null; };
    const iso = (v) => (/^\d{4}-\d{2}-\d{2}/.test(String(v || '')) ? String(v).slice(0, 10) : '');
    // The latest block ends at the first blank row (notes follow it).
    const latest = [];
    for (const r of (latestRes.data.values || []).slice(1)) {
      if (!r || !r[0] || num(r[3]) == null) break;
      latest.push({ source: r[0], grade: r[1] || '', date: iso(r[2]), price: num(r[3]), change: num(r[4]),
        status: r[5] || '', url: /^https?:\/\//.test(r[8] || '') ? r[8] : '' });
    }
    const history = (histRes.data.values || []).slice(1)
      .map((r) => ({ date: iso(r[0]), source: r[1] || '', price: num(r[3]) }))
      .filter((h) => h.date && h.source && h.price != null)
      .sort((a, b) => a.date.localeCompare(b.date));
    const data = { latest, history, sheetUrl: `https://docs.google.com/spreadsheets/d/${ALU_PRICE_SHEET_ID}/edit`, fetchedAt: new Date().toISOString() };
    _aluPriceCache = { at: Date.now(), data };
    return res.json(data);
  } catch (e) {
    console.error('[company-overview] aluminium prices failed:', e.message);
    return res.status(500).json({ error: e.message });
  }
});

app.get('/api/company-overview', requireAuth, requireCeoDashboard, async (req, res) => {
  try {
    if (_companyOverviewCache && (Date.now() - _companyOverviewCache.at) < COMPANY_OVERVIEW_TTL_MS && !req.query.fresh) {
      return res.json(_companyOverviewCache.data);
    }
    const today = todayIST();
    const weekEnd = _checklistPlusDays(today, 6);
    const data = {
      generatedAt: new Date().toISOString(), today,
      finance: { retail: [], export: null, divisions: [], errors: {} },
      stock: { ims: [] },
      meetings: { today: 0, next7Days: 0, upcoming: [] },
      leave: { onLeaveToday: [], upcoming: [], pendingRequests: 0 },
    };
    if (!USE_DB) return res.json(data); // local dev (JSON mode) has none of these tables

    // Money first — what the CEO dashboard is for ("mujhe financials dekhna hai").
    const safe = async (key, fn) => { try { return await fn(); } catch (e) { console.error('[company-overview]', key, 'failed:', e.message); data.finance.errors[key] = e.message; return null; } };
    const [retail, exp, divs] = await Promise.all([
      safe('retail', () => retailSales.summary()),
      safe('export', () => _exportOrderTotals(today)),
      safe('mis', () => misFinance.summary()),
    ]);
    data.finance.retail = retail || [];
    data.finance.export = exp;
    data.finance.divisions = divs || [];

    // Stock: each IMS book's items and quantity on hand (no rates are kept,
    // so it is a count, not a value).
    try {
      const rows = await q(`SELECT category, uom, COUNT(*) AS items, SUM(current_stock) AS qty, SUM(CASE WHEN current_stock <= moq THEN 1 ELSE 0 END) AS low
                              FROM ims_items GROUP BY category, uom`);
      const books = new Map();
      for (const r of rows) {
        const cat = r.category || 'Stores';
        const b = books.get(cat) || { category: cat, items: 0, low: 0, byUom: {} };
        b.items += Number(r.items) || 0; b.low += Number(r.low) || 0;
        const u = String(r.uom || '').trim() || 'units';
        b.byUom[u] = Math.round(((b.byUom[u] || 0) + (Number(r.qty) || 0)) * 100) / 100;
        books.set(cat, b);
      }
      data.stock.ims = [...books.values()];
    } catch (e) { console.error('[company-overview] stock failed:', e.message); }

    // Meetings — every scheduled one company-wide, today through +6 days.
    try {
      const rows = await q(`SELECT id, title, date, start_time AS "startTime", end_time AS "endTime", attendees, location, created_by AS "createdBy", created_by_name AS "organizer"
                              FROM scheduler_meetings WHERE date BETWEEN $1 AND $2 ORDER BY date ASC, start_time ASC`, [today, weekEnd]);
      const list = rows.map(m => ({ ...m, date: toDateStr(m.date) }));
      data.meetings.today = list.filter(m => m.date === today).length;
      data.meetings.next7Days = list.length;
      data.meetings.upcoming = list.slice(0, 8);
    } catch (e) { console.error('[company-overview] meetings failed:', e.message); }

    // Leave — approved leave covering today (half days included, labelled).
    try {
      const rows = await q(`SELECT l.user_name AS "userName", e.name AS "empName", l.leave_type AS "leaveType", l.type, l.half_day AS "halfDay", l.from_date AS "fromDate", l.to_date AS "toDate"
                              FROM leaves l LEFT JOIN hr_employees e ON e.id = l.employee_id
                             WHERE LOWER(l.status) = 'approved' AND l.from_date <= $1 AND l.to_date >= $2
                             ORDER BY l.from_date ASC`, [weekEnd, today]).catch((e) => { console.error('[company-overview] leaves:', e.message); return []; });
      const all = rows.map(r => ({
        name: r.empName || r.userName || '—',
        type: r.leaveType || r.type || 'Leave',
        halfDay: String(r.halfDay || 'full') !== 'full',
        from: toDateStr(r.fromDate), to: toDateStr(r.toDate),
      }));
      // Directors away (Scheduler → Management leave), 25 Nov 2026.
      const mg = await q(`SELECT name, half_day AS "halfDay", from_date AS "fromDate", to_date AS "toDate", reason FROM management_leaves WHERE from_date <= $1 AND to_date >= $2 ORDER BY from_date ASC`, [weekEnd, today]).catch(() => []);
      for (const r of mg) all.push({ name: r.name || '—', type: r.reason || 'Management', mgmt: true, halfDay: String(r.halfDay || 'full') !== 'full', from: toDateStr(r.fromDate), to: toDateStr(r.toDate) });
      data.leave.onLeaveToday = all.filter(x => x.from <= today);
      data.leave.upcoming = all.filter(x => x.from > today);
      const pend = await q(`SELECT COUNT(*) AS c FROM leaves WHERE LOWER(status) LIKE 'pending%'`);
      data.leave.pendingRequests = Number(pend[0]?.c) || 0;
    } catch (e) { console.error('[company-overview] leave failed:', e.message); }

    _companyOverviewCache = { at: Date.now(), data };
    return res.json(data);
  } catch (e) { console.error('[company-overview] failed:', e.message); return res.status(500).json({ error: e.message }); }
});

// ── Catch-all SPA ─────────────────────────────────────────────────────────────
// The shell references page scripts by a manually-bumped ?v=N — if this HTML
// response itself gets cached (by the browser or a CDN/proxy in front of the
// origin), a version bump in the file never reaches the browser because it
// never even re-requests app.html to see the new script tag. This route must
// never be cached.
app.get('*', (req, res) => {
  res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.set('Pragma', 'no-cache');
  res.set('Expires', '0');
  res.sendFile(path.join(__dirname, 'public', 'app.html'));
});

// Seed JSON store with admin user if no users exist (fallback when DB unavailable)
async function seedJsonFallback() {
  const adminEmail = process.env.ADMIN_EMAIL;
  if (!adminEmail) return;
  try {
    const store = await readStoreJson();
    if (store.users && store.users.length > 0) return;
    const hash = await bcrypt.hash(process.env.ADMIN_PASSWORD || DEFAULT_PASSWORD, 10);
    store.users = [{
      id: 'A001', name: process.env.ADMIN_NAME || 'Admin',
      email: adminEmail, roles: ['Admin'], active: true,
      password_hash: hash, phone: '', department: '', picture: null,
    }];
    await writeStoreJson(store);
    console.log('[store] Admin user seeded in JSON store:', adminEmail);
  } catch (e) {
    console.error('[store] seedJsonFallback error:', e.message);
  }
}

app.listen(process.env.PORT || 3000, async () => {
  console.log('Server on http://localhost:' + (process.env.PORT || 3000));
  await seedJsonFallback();
  shiftLeaveDayTasks().catch((e) => console.error('[leave-shift]', e.message));
  await shiftNonWorkingTasksOnce();
  // And again every 6 hours — series extended or tasks added later can land on
  // a holiday / week-off / Mumbai 2nd-4th Saturday too.
  if (USE_DB) setInterval(() => { shiftNonWorkingTasks().then((r) => { if (r.checklistShifted || r.checklistRemoved || r.delegationsShifted) console.log('[shift-nonworking]', JSON.stringify(r)); }).catch((e) => console.error('[shift-nonworking]', e.message)); }, 6 * 3600 * 1000);
  grantArchanaManagementLeaveOnce().catch((e) => console.error('[archana-mgmt-leave]', e.message));
  grantShivalCeoDashboardOnce().catch((e) => console.error('[shival-ceo]', e.message));
  extendChecklistSeries().catch((e) => console.error('[checklist-extend]', e.message));
});
