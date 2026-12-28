// ===============================
// server.js — FULL FILE (Part 1/6)
// Copy/paste in order: Part 1 → Part 6
// ===============================

// ─── IMPORTS ─────────────────────────────────────────────────────────────────
require('dotenv').config(); // Load .env file FIRST before accessing process.env

const express    = require('express');
const cors       = require('cors');
const bodyParser = require('body-parser');
const mysql      = require('mysql2/promise');
const multer     = require('multer');
const path       = require('path');
const fs         = require('fs');
const AWS        = require('aws-sdk');    // v2 (works with multer-s3)
const multerS3   = require('multer-s3');
const bcrypt     = require('bcrypt');
const jwt        = require('jsonwebtoken');

// ✅ use axios so we don't depend on Node's global fetch() (EB can be Node < 18)
const axios      = require('axios');
const nodemailer = require('nodemailer');
const crypto     = require('crypto');

// PO PDF vendor/number detection from PDF content (with OCR support)
const { analyzePoPdf, detectSupplierFromText, detectPoNumberFromText, extractWorkOrderFields, extractTextSmart, extractTextFromPdf, extractTextFromScannedPdf } = require('./utils/poVendorDetector');
const PDFDocument = require('pdfkit');

process.env.TZ = process.env.APP_TZ || 'America/Chicago';

// ─── CONFIG ──────────────────────────────────────────────────────────────────
const {
  DB_HOST     = 'localhost',
  DB_NAME     = 'firstclassglass_crm',
  DB_USER     = 'root',
  DB_PASS     = '',
  DB_PORT     = '3306',
  JWT_SECRET  = 'supersecretjwtkey',
  S3_BUCKET,
  AWS_REGION  = 'us-east-2',
  ASSIGNEE_EXTRA_USERNAMES = 'Jeff,tech1,Mikey',
  DEFAULT_WINDOW_MINUTES = '120',
  FILES_VERBOSE = process.env.FILES_VERBOSE || '0',

  // ROUTE OPTIMIZATION
  GOOGLE_MAPS_API_KEY = process.env.GOOGLE_MAPS_API_KEY || '',
  ROUTE_START_ADDRESS = process.env.ROUTE_START_ADDRESS || '1513 Industrial Dr, Itasca, IL 60143',
  ROUTE_END_ADDRESS   = process.env.ROUTE_END_ADDRESS   || '1513 Industrial Dr, Itasca, IL 60143',

  // ROUTE: limits/timeouts (Google optimize:true max is 23 waypoints)
  ROUTE_MAX_WAYPOINTS = process.env.ROUTE_MAX_WAYPOINTS || '23',
  ROUTE_TIMEOUT_MS    = process.env.ROUTE_TIMEOUT_MS    || '20000',

  // AUTO STATUS RULE
  AUTO_NEW_TO_NEEDS_SCHEDULED_AFTER_HOURS = process.env.AUTO_NEW_TO_NEEDS_SCHEDULED_AFTER_HOURS || '48',
  // Interval: 60 minutes (less DB activity)
  AUTO_NEW_TO_NEEDS_SCHEDULED_INTERVAL_MINUTES = process.env.AUTO_NEW_TO_NEEDS_SCHEDULED_INTERVAL_MINUTES || '60',
  AUTO_NEW_TO_NEEDS_SCHEDULED_ENABLED = process.env.AUTO_NEW_TO_NEEDS_SCHEDULED_ENABLED || '1',
  STRIPE_SECRET_KEY = '',
  STRIPE_WEBHOOK_SECRET = '',
  APP_PUBLIC_URL = '',
} = process.env;

const DEFAULT_WINDOW = Math.max(15, Number(DEFAULT_WINDOW_MINUTES) || 120);
const S3_SIGNED_TTL = Number(process.env.S3_SIGNED_TTL || 900);

// Limits (env overridable)
const MAX_FILE_SIZE_MB = Number(process.env.MAX_FILE_SIZE_MB || 75);
const MAX_FILES_PER_REQUEST = Number(process.env.MAX_FILES_PER_REQUEST || process.env.MAX_FILES || 300);
const MAX_FIELDS = Number(process.env.MAX_FIELDS || 500);
const MAX_PARTS  = Number(process.env.MAX_PARTS  || 2000);

if (S3_BUCKET) AWS.config.update({ region: AWS_REGION });
else console.warn('⚠️ S3_BUCKET not set; using local disk for uploads.');
const s3 = new AWS.S3();

// Log route optimization configuration
if (GOOGLE_MAPS_API_KEY) {
  console.log('✅ GOOGLE_MAPS_API_KEY is set (route optimization enabled)');
} else {
  console.warn('⚠️ GOOGLE_MAPS_API_KEY not set; route optimization will use fallback algorithm');
}

// ─── EXPRESS ────────────────────────────────────────────────────────────────
const app = express();
app.set('trust proxy', true);
app.use(cors({ origin: true, credentials: true }));

// Stripe webhook needs raw body BEFORE global JSON parser
app.post('/api/stripe/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  await handleStripeWebhook(req, res);
});

// Parse JSON + URL-encoded as usual
app.use(bodyParser.json({ limit: '20mb' }));
app.use(bodyParser.urlencoded({ extended: true, limit: '20mb' }));

// Also accept text/plain bodies
app.use(bodyParser.text({ type: 'text/plain', limit: '1mb' }));

// Per-route timing: log any request slower than 300ms so slow routes are visible
// in eb logs without cluttering them with fast requests.
app.use((req, res, next) => {
  const t = Date.now();
  res.on('finish', () => {
    const ms = Date.now() - t;
    if (ms > 300) console.log(`[timing] ${res.statusCode} ${req.method} ${req.originalUrl} ${ms}ms`);
  });
  next();
});

// Block known vulnerability scanners by IP (return 200 to avoid EB 4xx health penalty)
app.use((req, res, next) => {
  const blockedIPs = ['217.76.55.57'];
  const clientIP = req.headers['x-forwarded-for'] || req.ip || '';
  if (blockedIPs.some(ip => clientIP.includes(ip))) {
    return res.status(200).end();
  }
  next();
});

// Block common bot scanner paths (return 200 to avoid EB 4xx health penalty)
app.use((req, res, next) => {
  if (/wp-config|wp-admin|wp-login|\.env$|phpmyadmin|xmlrpc/i.test(req.path)) {
    return res.status(200).end();
  }
  next();
});

// Coerce text bodies to objects the endpoints can use
function coerceBody(req) {
  if (req.body == null) return {};
  if (typeof req.body === 'object') return req.body;
  const str = String(req.body).trim();
  if (!str) return {};
  try { return JSON.parse(str); } catch (_) { return { text: str, value: str, notes: str }; }
}

// ─── ROUTE PARAM GUARDS ─────────────────────────────────────────────────────
function requireNumericParam(paramName) {
  return (req, res, next) => {
    const raw = String(req.params[paramName] ?? '').trim();
    if (!/^\d+$/.test(raw)) return res.status(400).json({ error: `${paramName} must be a numeric id` });
    req.params[paramName] = raw;
    next();
  };
}

// ─── MYSQL ──────────────────────────────────────────────────────────────────
const db = mysql.createPool({
  host: DB_HOST,
  user: DB_USER,
  password: DB_PASS,
  database: DB_NAME,
  port: Number(DB_PORT),
  waitForConnections: true,
  connectionLimit: 10,
  dateStrings: true,
});

// ─── SMALL UTILITIES ─────────────────────────────────────────────────────────
const pad2 = n => String(n).padStart(2, '0');

function toSqlDateTimeFromParts(Y, M, D, h = 0, m = 0, s = 0) {
  return `${Y}-${pad2(M)}-${pad2(D)} ${pad2(h)}:${pad2(m)}:${pad2(s)}`;
}

function addMinutesToSql(sqlStr, minutes) {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(sqlStr);
  if (!m) return sqlStr;
  const Y = Number(m[1]), Mo = Number(m[2]), D = Number(m[3]);
  const h = Number(m[4]), mi = Number(m[5]), s = Number(m[6] || 0);
  const d = new Date(Y, Mo - 1, D, h, mi, s);
  d.setMinutes(d.getMinutes() + minutes);
  return toSqlDateTimeFromParts(
    d.getFullYear(), d.getMonth() + 1, d.getDate(),
    d.getHours(), d.getMinutes(), d.getSeconds()
  );
}

function roundUpDateToHour(d) {
  const r = new Date(d.getTime());
  if (r.getMinutes() > 0 || r.getSeconds() > 0 || r.getMilliseconds() > 0) {
    r.setHours(r.getHours() + 1);
  }
  r.setMinutes(0, 0, 0);
  return r;
}

function roundSqlUpToHour(sqlStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(sqlStr || '');
  if (!m) return sqlStr;
  const Y = Number(m[1]), Mo = Number(m[2]), D = Number(m[3]);
  const h = Number(m[4]), mi = Number(m[5]), s = Number(m[6] || 0);
  const d = new Date(Y, Mo - 1, D, h, mi, s);
  const r = roundUpDateToHour(d);
  return toSqlDateTimeFromParts(r.getFullYear(), r.getMonth()+1, r.getDate(), r.getHours(), r.getMinutes(), r.getSeconds());
}

function parseDateTimeFlexible(input) {
  if (input == null) return null;
  const s = String(input).trim();
  if (!s) return null;

  // Date-only (no time) → default to local noon (12:00).
  let m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (m) {
    const [ , Y, Mo, D ] = m.map(Number);
    return toSqlDateTimeFromParts(Y, Mo, D, 12, 0, 0);
  }

  m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2})(?::(\d{2})(?::(\d{2}))?)?$/.exec(s);
  if (m) {
    const Y  = Number(m[1]), Mo = Number(m[2]), D  = Number(m[3]);
    let hh = Number(m[4]);
    let mi = Number(m[5] || 0), se = Number(m[6] || 0);
    // Treat 00:00 / 00:00:00 (HTML `datetime-local` default when user
    // picked a date but didn't touch the time) as "no time specified" and
    // promote to noon. Users who truly want midnight are vanishingly rare
    // for field-service scheduling.
    if (hh === 0 && mi === 0 && se === 0) hh = 12;
    return toSqlDateTimeFromParts(Y, Mo, D, hh, mi, se);
  }

  return null;
}

function parseHHmm(s) {
  if (!s) return null;
  const v = String(s).trim();

  let m = /^(\d{1,2})$/.exec(v);
  if (m) {
    const h = Number(m[1]);
    if (h >= 0 && h <= 23) return { h, m: 0 };
    return null;
  }

  m = /^(\d{1,2}):(\d{2})$/.exec(v);
  if (m) {
    const h = Number(m[1]), mi = Number(m[2]);
    if (h < 0 || h > 23 || mi < 0 || mi > 59) return null;
    return { h, m: mi };
  }

  return null;
}

function windowSql({ dateSql, endTime, timeWindow }) {
  if (!dateSql) return { startSql: null, endSql: null };

  const datePartMatch = /^(\d{4})-(\d{2})-(\d{2})/.exec(dateSql);
  const Y  = datePartMatch ? Number(datePartMatch[1]) : null;
  const Mo = datePartMatch ? Number(datePartMatch[2]) : null;
  const D  = datePartMatch ? Number(datePartMatch[3]) : null;

  let endSql = null;

  if (timeWindow && Y) {
    const tw = String(timeWindow).trim();
    const wm = /^(\d{1,2}(?::\d{2})?)\s*-\s*(\d{1,2}(?::\d{2})?)$/.exec(tw);
    if (wm) {
      const endHm   = parseHHmm(wm[2]);
      if (endHm) {
        const endD = roundUpDateToHour(new Date(Y, Mo - 1, D, endHm.h, endHm.m, 0));
        endSql = toSqlDateTimeFromParts(endD.getFullYear(), endD.getMonth()+1, endD.getDate(), endD.getHours(), 0, 0);
      }
    }
  }

  if (!endSql && endTime && Y) {
    const hm = parseHHmm(endTime);
    if (hm) {
      const endD = roundUpDateToHour(new Date(Y, Mo - 1, D, hm.h, hm.m, 0));
      endSql = toSqlDateTimeFromParts(endD.getFullYear(), endD.getMonth()+1, endD.getDate(), endD.getHours(), 0, 0);
    }
  }

  if (!endSql) {
    endSql = addMinutesToSql(dateSql, DEFAULT_WINDOW);
    endSql = roundSqlUpToHour(endSql);
  }

  return { startSql: dateSql, endSql };
}

// ─── STATUS CANONICALIZER ───────────────────────────────────────────────────
const STATUS_CANON = [
  'New',
  'Needs to be Quoted',
  'Needs to be Scheduled',
  'Scheduled',
  'Waiting for Approval',
  'Declined',
  'Approved',
  'Waiting on Parts',
  'Needs to be Invoiced',
  'Invoiced Waiting for Payment',
  'Completed',
];

function statusKey(s) {
  return String(s ?? '')
    .toLowerCase()
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const STATUS_LOOKUP = new Map(STATUS_CANON.map(s => [statusKey(s), s]));

const STATUS_SYNONYMS = new Map([
  ['part in','Needs to be Scheduled'],
  ['parts in','Needs to be Scheduled'],
  ['parts  in','Needs to be Scheduled'],
  ['parts-in','Needs to be Scheduled'],
  ['parts_in','Needs to be Scheduled'],
  ['partsin','Needs to be Scheduled'],
  ['part s in','Needs to be Scheduled'],
  ['waiting on approval','Waiting for Approval'],
  ['waiting-on-approval','Waiting for Approval'],
  ['waiting_on_approval','Waiting for Approval'],
  ['waiting on part','Waiting on Parts'],
  ['waiting on parts','Waiting on Parts'],
  ['waiting-on-parts','Waiting on Parts'],
  ['waiting_on_parts','Waiting on Parts'],
  ['waitingonparts','Waiting on Parts'],
  ['needs to be schedule','Needs to be Scheduled'],
  ['need to be scheduled','Needs to be Scheduled'],
  ['new','New'],['fresh','New'],['just created','New'],
  ['needs quote','Needs to be Quoted'],
  ['need quote','Needs to be Quoted'],
  ['quote needed','Needs to be Quoted'],
  ['to be quoted','Needs to be Quoted'],
  ['needs quotation','Needs to be Quoted'],
  ['needs-to-be-quoted','Needs to be Quoted'],
  ['needs_to_be_quoted','Needs to be Quoted'],
  ['needstobequoted','Needs to be Quoted'],
  ['needs to be invoiced','Needs to be Invoiced'],
  ['need to be invoiced','Needs to be Invoiced'],
  ['needs invoiced','Needs to be Invoiced'],
  ['needs invoicing','Needs to be Invoiced'],
  ['to be invoiced','Needs to be Invoiced'],
  ['invoice needed','Needs to be Invoiced'],
  ['needs-invoicing','Needs to be Invoiced'],
  ['needs_to_be_invoiced','Needs to be Invoiced'],
  ['needsinvoice','Needs to be Invoiced'],
  ['needsinvoiced','Needs to be Invoiced'],
  ['needs to invoice','Needs to be Invoiced'],
  ['invoiced waiting for payment','Invoiced Waiting for Payment'],
  ['invoiced-waiting-for-payment','Invoiced Waiting for Payment'],
  ['invoiced_waiting_for_payment','Invoiced Waiting for Payment'],
  ['invoiced waiting payment','Invoiced Waiting for Payment'],
  ['waiting for payment','Invoiced Waiting for Payment'],
  ['waiting on payment','Invoiced Waiting for Payment'],
  ['awaiting payment','Invoiced Waiting for Payment'],
  ['invoiced','Invoiced Waiting for Payment'],
  ['approved','Approved'],
  ['declined','Declined'],
]);

const STATUS_SHORT = new Map([
  ['ne', 'New'],
  ['sc', 'Scheduled'],
  ['ap', 'Approved'],
  ['wf', 'Waiting for Approval'],
  ['de', 'Declined'],
  ['wa', 'Waiting on Parts'],
  ['nq', 'Needs to be Quoted'],
  ['ns', 'Needs to be Scheduled'],
  ['ni', 'Needs to be Invoiced'],
  ['iw', 'Invoiced Waiting for Payment'],
  ['co', 'Completed'],
]);

function canonStatus(input) {
  const k = statusKey(input);
  return STATUS_LOOKUP.get(k) || STATUS_SYNONYMS.get(k) || STATUS_SHORT.get(k) || null;
}

function displayStatusOrDefault(s) {
  return canonStatus(s) || (String(s || '').trim() ? String(s) : 'New');
}

// ─── CENTRAL-TIME CALENDAR DAYS ─────────────────────────────────────────────
// The business runs on one clock. Day boundaries for anything the office thinks
// of as "a day's schedule" are Central, independent of the host's TZ env.
const CHICAGO_TZ = 'America/Chicago';

// Today in Central as 'YYYY-MM-DD' ('en-CA' renders ISO order).
function chicagoDayStr(d = new Date()) {
  return new Date(d).toLocaleDateString('en-CA', { timeZone: CHICAGO_TZ });
}

// Shift a 'YYYY-MM-DD' day string by whole days. Done in UTC on purpose: a
// DST-shifted local midnight can land back on the same date, UTC never does.
function addDaysToDayStr(dayStr, delta) {
  const [Y, M, D] = String(dayStr).split('-').map(Number);
  const u = new Date(Date.UTC(Y, M - 1, D));
  u.setUTCDate(u.getUTCDate() + Number(delta));
  return u.toISOString().slice(0, 10);
}

// 'YYYY-MM-DD' out of a DATETIME the driver may hand back as a string
// (dateStrings:true, the pool's setting) or, defensively, as a Date.
function dayPartOf(v) {
  if (!v) return null;
  if (v instanceof Date) {
    return `${v.getFullYear()}-${pad2(v.getMonth() + 1)}-${pad2(v.getDate())}`;
  }
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(v));
  return m ? m[1] : null;
}

// ─── DAY REVIEW BUCKETS ─────────────────────────────────────────────────────
// One source of truth for the morning-after debrief, shared by the summary
// counts and the per-row bucket in GET /work-orders/day-review. Three outcomes
// for a work order that was on a past day's schedule:
//   done   — serviced and already moved into the billing chain
//   missed — still sitting in 'Scheduled' after its day passed: either nobody
//            went or nobody closed it out. This is the reschedule list.
//   moved  — serviced, but the visit produced downstream work (parts, a quote,
//            an approval) or ended in a decline.
// 'Paid' is an invoices.status value and never appears in work_orders.status;
// it is listed only so the mapping stays correct if a WO-level Paid is added.
const DAY_REVIEW_DONE = new Set(
  ['Completed', 'Needs to be Invoiced', 'Invoiced Waiting for Payment', 'Paid'].map(statusKey)
);

/**
 * Bucket one work order for a day review.
 * `dayIsPast` must be true only when the reviewed calendar day is strictly
 * before today in Central — 'Scheduled' means *missed* only once the day is
 * gone, not while there are still hours left to run the job. The endpoint
 * rejects non-past days, so it is always true there; the argument keeps the
 * helper honest for any later caller.
 */
function dayReviewBucket(status, dayIsPast) {
  const k = statusKey(displayStatusOrDefault(status));
  if (DAY_REVIEW_DONE.has(k)) return 'done';
  if (k === statusKey('Scheduled')) return dayIsPast ? 'missed' : 'scheduled';
  return 'moved';
}

// When a WO moves to "Waiting for Approval", stamp estimateSentAt once.
// Uses COALESCE so a re-save never resets the clock (only fills when NULL).
async function stampEstimateSentIfWaiting(woId, statusCanon) {
  try {
    if (statusCanon !== 'Waiting for Approval') return;
    await db.query(
      "UPDATE work_orders SET estimateSentAt = NOW() WHERE id = ? AND status = 'Waiting for Approval' AND estimateSentAt IS NULL",
      [Number(woId)]
    );
  } catch (e) {
    console.warn('[stampEstimateSentIfWaiting] failed:', e.message);
  }
}

// Add a note as a ROW in work_order_notes (notes were migrated out of the old
// work_orders.notes TEXT blob). Timestamp uses the same UTC convention the old
// blob used (toISOString), so display stays consistent with historical notes.
async function appendWorkOrderNote(woId, text, who) {
  const createdAt = new Date().toISOString().replace('T', ' ').replace('Z', '').slice(0, 19);
  await db.execute(
    'INSERT INTO work_order_notes (workOrderId, author, noteText, createdAt) VALUES (?, ?, ?, ?)',
    [Number(woId), who || 'System', String(text), createdAt]
  );
}

// When a work order transitions INTO "Approved" (and wasn't already Approved),
// append an "Approved <M/D/YYYY>" note (Central time) attributed to the actor.
// Transition-only guard prevents duplicate notes on re-saves of an already-Approved WO.
// Never throws — a note failure must not fail the status update.
async function maybeLogApprovalNote(woId, priorStatus, newStatus, who) {
  try {
    if (canonStatus(newStatus) === 'Approved' && canonStatus(priorStatus) !== 'Approved') {
      const dateStr = new Date().toLocaleDateString('en-US', { timeZone: 'America/Chicago' });
      await appendWorkOrderNote(woId, `Approved ${dateStr}`, who || 'System');
      console.log(`[approval-note] WO ${woId}: added "Approved ${dateStr}" (by ${who || 'System'})`);
    }
  } catch (e) {
    console.error('[maybeLogApprovalNote] failed (non-fatal):', e.message);
  }
}

// Stamp work_orders.statusChangedAt when a WO actually ENTERS a new status.
// Same transition-only guard as maybeLogApprovalNote — a re-save that keeps the
// status identical must not reset the clock, or nothing would ever look stale.
// A create (priorStatus null) counts as entering its initial status.
// Never throws: an aging stamp must not fail the status update itself.
async function stampStatusChangedAt(woId, priorStatus, newStatus) {
  try {
    const prior = priorStatus == null ? null : canonStatus(priorStatus);
    const next  = canonStatus(newStatus);
    if (!next) return;
    if (prior === next) return;
    await db.execute('UPDATE work_orders SET statusChangedAt = NOW() WHERE id = ?', [Number(woId)]);
  } catch (e) {
    console.warn('[stampStatusChangedAt] failed (non-fatal):', e.message);
  }
}

// ===============================
// END Part 1/6
// Next: Part 2/6
// ===============================
// ===============================
// server.js — FULL FILE (Part 2/6)
// ===============================

// ─── SCHEMA HELPERS ─────────────────────────────────────────────────────────
const SCHEMA = {
  hasAssignedTo: false,
  columnsReady: true,
  createdAtCol: null,
};

async function columnExists(table, col) {
  const [rows] = await db.query(`SHOW COLUMNS FROM \`${table}\` LIKE ?`, [col]);
  return rows.length > 0;
}

async function getColumnType(table, col) {
  const [rows] = await db.query(`SHOW COLUMNS FROM \`${table}\` LIKE ?`, [col]);
  return rows.length ? String(rows[0].Type || '').toLowerCase() : null;
}

async function ensureCols() {
  const colsToEnsure = [
    { name: 'scheduledDate',     type: 'DATETIME NULL' },
    { name: 'scheduledEnd',      type: 'DATETIME NULL' },
    { name: 'pdfPath',           type: 'VARCHAR(255) NULL' },
    { name: 'estimatePdfPath',   type: 'VARCHAR(255) NULL' },
    { name: 'poPdfPath',         type: 'VARCHAR(255) NULL' },
    { name: 'poSupplier',        type: 'VARCHAR(128) NULL' },
    { name: 'poPickedUp',        type: 'TINYINT(1) NOT NULL DEFAULT 0' },
    { name: 'photoPath',         type: 'MEDIUMTEXT NULL' },
    { name: 'notes',             type: 'TEXT NULL' },
    { name: 'billingPhone',      type: 'VARCHAR(32) NULL' },
    { name: 'sitePhone',         type: 'VARCHAR(32) NULL' },
    { name: 'customerPhone',     type: 'VARCHAR(32) NULL' },
    { name: 'customerEmail',     type: 'VARCHAR(255) NULL' },
    // Additional per-WO contacts (office vs on-site number, extra emails):
    // JSON array of { label, phone, email }. NULL when none.
    { name: 'extraContacts',     type: 'TEXT NULL' },
    { name: 'dayOrder',          type: 'INT NULL' },
    { name: 'workOrderNumber',   type: 'VARCHAR(64) NULL' },
    { name: 'siteAddress',       type: 'VARCHAR(255) NULL' },
    { name: 'assignedTo',        type: 'INT NULL' },
    { name: 'customerId',        type: 'INT NULL' },
    { name: 'updatedAt',         type: 'DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP' },
    // When the WO last ENTERED its current status. Distinct from updatedAt, which
    // moves on any edit (a photo upload, a note) and so can't measure staleness.
    { name: 'statusChangedAt',   type: 'DATETIME NULL' },
    // Position within the WO's scheduled DAY (1 = first job of the day).
    // NULL = unsequenced; those sort after the ordered ones, by scheduled time.
    // NOTE: the older `dayOrder` column above is NOT this — it is an unwired
    // remnant of an abandoned attempt (2 stale rows from Oct 2025, no reader or
    // writer anywhere in this file). Left untouched rather than silently
    // repurposed; safe to drop separately.
    { name: 'serviceOrder',      type: 'INT NULL' },
  ];

  try {
    for (const { name, type } of colsToEnsure) {
      const [found] = await db.query(`SHOW COLUMNS FROM \`work_orders\` LIKE ?`, [name]);
      if (!found.length) {
        await db.query(`ALTER TABLE \`work_orders\` ADD COLUMN \`${name}\` ${type}`);
        console.log(`ℹ️ Added column ${name}`);
      }
    }
  } catch (e) {
    SCHEMA.columnsReady = false;
    console.warn(`⚠️ Schema ensure failed: ${e.message}`);
  }

  // Referral Source — how the job came to us (Google, referral, repeat customer, etc.).
  // Idempotent, non-destructive: NULL default so existing work orders are untouched.
  try {
    const [[{ c }]] = await db.query(
      `SELECT COUNT(*) AS c FROM information_schema.columns
         WHERE table_schema = DATABASE()
           AND table_name = 'work_orders'
           AND column_name = 'referralSource'`
    );
    if (!c) {
      await db.query(`ALTER TABLE \`work_orders\` ADD COLUMN \`referralSource\` VARCHAR(255) NULL`);
      console.log('[migration] referralSource CREATED on work_orders');
    } else {
      console.log('[migration] referralSource SKIPPED(exists) on work_orders');
    }
  } catch (e) {
    console.error(`[migration] referralSource ERROR: ${e.message}`);
  }

  try {
    const t1 = await getColumnType('work_orders', 'scheduledDate');
    if (t1 && /^date(?!time)/.test(t1)) {
      await db.query(`ALTER TABLE \`work_orders\` MODIFY COLUMN \`scheduledDate\` DATETIME NULL`);
    }
  } catch {}

  try {
    const t2 = await getColumnType('work_orders', 'scheduledEnd');
    if (t2 && /^date(?!time)/.test(t2)) {
      await db.query(`ALTER TABLE \`work_orders\` MODIFY COLUMN \`scheduledEnd\` DATETIME NULL`);
    }
  } catch {}

  try {
    const tPP = await getColumnType('work_orders', 'photoPath');
    const small = !tPP || /^varchar\(/.test(tPP) || /^tinytext$/.test(tPP) || /^text$/.test(tPP);
    if (small) {
      await db.query(`ALTER TABLE \`work_orders\` MODIFY COLUMN \`photoPath\` MEDIUMTEXT NULL`);
    }
  } catch {}

  try {
    SCHEMA.hasAssignedTo = await columnExists('work_orders', 'assignedTo');
  } catch {}

  try {
    const hasCreatedAt  = await columnExists('work_orders', 'createdAt');
    const hasCreated_at = await columnExists('work_orders', 'created_at');

    if (hasCreatedAt) {
      SCHEMA.createdAtCol = 'createdAt';
    } else if (hasCreated_at) {
      SCHEMA.createdAtCol = 'created_at';
    } else {
      await db.query(
        `ALTER TABLE \`work_orders\` ADD COLUMN \`createdAt\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP`
      );
      SCHEMA.createdAtCol = 'createdAt';
    }
  } catch {}
}

// One-time, idempotent backfill of statusChangedAt for work orders that predate
// the column. Only two of the eleven statuses can be dated honestly:
//
//   Approved             — the auto-note "Approved M/D/YYYY" is written on the
//                          transition INTO Approved, so its createdAt IS the entry time.
//   Waiting for Approval — estimateSentAt is stamped by stampEstimateSentIfWaiting
//                          only on entering that status, and only while it is NULL.
//
// Both are guarded on the WO's CURRENT status: an old Approved note on a WO that
// has since moved to Waiting on Parts dates the *previous* status, not this one.
// No other transition leaves a trace (no note mentions Waiting on Parts at all),
// so every other row stays NULL and the UI shows "—" rather than inventing a date.
// Touches only rows where statusChangedAt IS NULL, so redeploys are no-ops.
async function backfillStatusChangedAt() {
  try {
    if (!(await columnExists('work_orders', 'statusChangedAt'))) return;

    const [[before]] = await db.query(
      'SELECT COUNT(*) AS total, SUM(statusChangedAt IS NULL) AS nulls FROM work_orders'
    );
    if (Number(before.nulls) === 0) {
      console.log('[statusChangedAt backfill] nothing to do (no NULL rows)');
      return;
    }

    const [approved] = await db.query(`
      UPDATE work_orders w
        JOIN (
          SELECT workOrderId, MAX(createdAt) AS enteredAt
            FROM work_order_notes
           WHERE noteText REGEXP '^Approved [0-9]+/[0-9]+/[0-9]+'
           GROUP BY workOrderId
        ) n ON n.workOrderId = w.id
         SET w.statusChangedAt = n.enteredAt
       WHERE w.statusChangedAt IS NULL
         AND w.status = 'Approved'
    `);

    const [waiting] = await db.query(`
      UPDATE work_orders
         SET statusChangedAt = estimateSentAt
       WHERE statusChangedAt IS NULL
         AND status = 'Waiting for Approval'
         AND estimateSentAt IS NOT NULL
    `);

    const [[after]] = await db.query(
      'SELECT COUNT(*) AS total, SUM(statusChangedAt IS NOT NULL) AS derived, SUM(statusChangedAt IS NULL) AS still_null FROM work_orders'
    );
    console.log(
      `[statusChangedAt backfill] derived from Approved notes: ${approved.affectedRows}, ` +
      `from estimateSentAt: ${waiting.affectedRows} | ` +
      `total WOs: ${after.total}, dated: ${after.derived}, NULL (shown as "—"): ${after.still_null}`
    );
  } catch (e) {
    console.warn('[statusChangedAt backfill] failed (non-fatal):', e.message);
  }
}

ensureCols()
  .then(backfillStatusChangedAt)
  .catch(() => {});

// ─── WORK_ORDER_POS TABLE (multi-PO support) ────────────────────────────────
async function ensurePoTable() {
  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS work_order_pos (
        id          INT AUTO_INCREMENT PRIMARY KEY,
        workOrderId INT NOT NULL,
        poNumber    VARCHAR(64)  NULL,
        poSupplier  VARCHAR(128) NULL,
        poPdfPath   VARCHAR(255) NULL,
        poPickedUp  TINYINT(1) NOT NULL DEFAULT 0,
        createdAt   DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (workOrderId) REFERENCES work_orders(id) ON DELETE CASCADE
      )
    `);
    console.log('[PO Table] work_order_pos table ready');
  } catch (e) {
    console.warn('[PO Table] Could not create work_order_pos:', e.message);
    return;
  }

  // One-time migration: copy legacy PO data from work_orders into work_order_pos
  try {
    const [[{ cnt }]] = await db.query('SELECT COUNT(*) AS cnt FROM work_order_pos');
    if (cnt === 0) {
      const [legacyRows] = await db.query(`
        SELECT id, poNumber, poSupplier, poPdfPath, poPickedUp
        FROM work_orders
        WHERE poNumber IS NOT NULL OR poSupplier IS NOT NULL OR poPdfPath IS NOT NULL
      `);
      if (legacyRows.length) {
        for (const r of legacyRows) {
          await db.query(
            `INSERT INTO work_order_pos (workOrderId, poNumber, poSupplier, poPdfPath, poPickedUp)
             VALUES (?, ?, ?, ?, ?)`,
            [r.id, r.poNumber || null, r.poSupplier || null, r.poPdfPath || null, Number(r.poPickedUp) ? 1 : 0]
          );
        }
        console.log(`[PO Table] Migrated ${legacyRows.length} legacy PO(s) into work_order_pos`);
      } else {
        console.log('[PO Table] No legacy PO data to migrate');
      }
    }
  } catch (e) {
    console.warn('[PO Table] Migration check failed:', e.message);
  }
}

ensurePoTable().catch(() => {});

// ─── WORK_ORDER_PHOTO_PHASES TABLE (photo lifecycle phase) ──────────────────
// Photos are a comma-separated key list in work_orders.photoPath — there is no
// per-photo row to hang a photoPhase column on. This side table tags individual
// photo keys instead. A key with NO row here is unclassified (NULL = general
// Image Attachments), so every existing photo and every existing caller is
// untouched. Keys are stored normalized so a later /fix-keys pass can't desync
// the tags from photoPath.
async function ensurePhotoPhaseTable() {
  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS work_order_photo_phases (
        id          INT AUTO_INCREMENT PRIMARY KEY,
        workOrderId INT NOT NULL,
        photoKey    VARCHAR(512) NOT NULL,
        photoPhase  VARCHAR(20)  NULL,
        createdAt   DATETIME DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY uniq_wo_photo (workOrderId, photoKey(255)),
        KEY idx_wo (workOrderId),
        FOREIGN KEY (workOrderId) REFERENCES work_orders(id) ON DELETE CASCADE
      )
    `);
    console.log('[Photo Phase] work_order_photo_phases table ready');
  } catch (e) {
    console.warn('[Photo Phase] Could not create work_order_photo_phases:', e.message);
  }
}

ensurePhotoPhaseTable().catch(() => {});

const PHOTO_PHASES = new Set(['before']);

// Optional photoPhase parameter on an upload request. Absent/blank/unknown => null
// (general). ViewWorkOrder "Upload Photos" and every shipped Field-tech-app build
// send nothing, so they keep landing in general Image Attachments exactly as before.
function readPhotoPhase(req) {
  const raw = String(req?.body?.photoPhase ?? '').trim().toLowerCase();
  return PHOTO_PHASES.has(raw) ? raw : null;
}

// Tag freshly-uploaded photo keys with a phase. No-op when phase is null.
async function recordPhotoPhase(wid, keys, phase) {
  if (!phase || !Array.isArray(keys) || !keys.length) return;
  for (const k of keys) {
    const norm = normalizeStoredKey(k);
    if (!norm) continue;
    try {
      await db.execute(
        `INSERT INTO work_order_photo_phases (workOrderId, photoKey, photoPhase)
         VALUES (?, ?, ?)
         ON DUPLICATE KEY UPDATE photoPhase = VALUES(photoPhase)`,
        [wid, norm, phase]
      );
    } catch (e) {
      console.warn('[Photo Phase] tag failed:', wid, norm, e.message);
    }
  }
}

// Drop the tag for a photo key (called when the attachment itself is deleted).
async function clearPhotoPhase(wid, key) {
  const norm = normalizeStoredKey(key);
  if (!norm) return;
  try {
    await db.execute(
      'DELETE FROM work_order_photo_phases WHERE workOrderId = ? AND photoKey = ?',
      [wid, norm]
    );
  } catch (e) {
    console.warn('[Photo Phase] untag failed:', wid, norm, e.message);
  }
}

// The WO's photoPath entries carrying the given phase, returned in photoPath form
// (not normalized) so the client can string-match the list it already renders.
// Intersecting with photoPath means a stale tag for a removed photo shows nothing.
async function getPhotoKeysByPhase(wid, photoPathCsv, phase) {
  const parts = String(photoPathCsv || '').split(',').map(s => s.trim()).filter(Boolean);
  if (!parts.length) return [];
  try {
    const [rows] = await db.execute(
      'SELECT photoKey FROM work_order_photo_phases WHERE workOrderId = ? AND photoPhase = ?',
      [wid, phase]
    );
    if (!rows.length) return [];
    const tagged = new Set(rows.map(r => normalizeStoredKey(r.photoKey)).filter(Boolean));
    return parts.filter(p => tagged.has(normalizeStoredKey(p)));
  } catch (e) {
    console.warn('[Photo Phase] lookup failed:', wid, e.message);
    return [];
  }
}

// ─── WORK_ORDER_ESTIMATE_PDFS TABLE (multi estimate PDFs) ───────────────────
async function ensureEstimatePdfsTable() {
  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS work_order_estimate_pdfs (
        id           INT AUTO_INCREMENT PRIMARY KEY,
        workOrderId  INT NOT NULL,
        filename     VARCHAR(500) NULL,
        originalName VARCHAR(500) NULL,
        status       VARCHAR(50) NOT NULL DEFAULT 'Pending',
        uploadedAt   DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (workOrderId) REFERENCES work_orders(id) ON DELETE CASCADE
      )
    `);
    // Idempotent column add for pre-existing tables
    try {
      const [cols] = await db.query(
        `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'work_order_estimate_pdfs' AND COLUMN_NAME = 'status'`
      );
      if (!cols || cols.length === 0) {
        await db.query(
          `ALTER TABLE work_order_estimate_pdfs ADD COLUMN status VARCHAR(50) NOT NULL DEFAULT 'Pending'`
        );
        console.log('[Estimate PDF Table] added status column');
      }
    } catch (e) {
      console.warn('[Estimate PDF Table] Could not ensure status column:', e.message);
    }
    // QuickBooks metadata columns (folded in from the old qb_documents section)
    try {
      const qbCols = [
        { name: 'qbDocNumber', ddl: 'qbDocNumber VARCHAR(100)' },
        { name: 'amount',      ddl: 'amount DECIMAL(12,2)' },
        { name: 'docDate',     ddl: 'docDate DATE' },
      ];
      for (const { name, ddl } of qbCols) {
        const [found] = await db.query(`SHOW COLUMNS FROM \`work_order_estimate_pdfs\` LIKE ?`, [name]);
        if (!found.length) {
          await db.query(`ALTER TABLE work_order_estimate_pdfs ADD COLUMN ${ddl}`);
          console.log(`[Estimate PDF Table] added ${name} column`);
        }
      }
    } catch (e) {
      console.warn('[Estimate PDF Table] Could not ensure QB columns:', e.message);
    }
    console.log('[Estimate PDF Table] work_order_estimate_pdfs table ready');
  } catch (e) {
    console.warn('[Estimate PDF Table] Could not create work_order_estimate_pdfs:', e.message);
  }
}

ensureEstimatePdfsTable().catch(() => {});

// ─── RESIDENTIAL_CONTRACTS TABLE (one contract per work order) ─────────────
async function ensureResidentialContractsTable() {
  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS residential_contracts (
        id                  INT AUTO_INCREMENT PRIMARY KEY,
        workOrderId         INT NOT NULL,
        status              VARCHAR(50) NOT NULL DEFAULT 'Draft',
        scopeOfWork         TEXT NULL,
        contractTotal       DECIMAL(10,2) NULL,
        downPaymentPercent  DECIMAL(5,2) NULL DEFAULT 100,
        startDate           DATE NULL,
        completionDate      DATE NULL,
        generatedPdfPath    VARCHAR(500) NULL,
        signedPdfPath       VARCHAR(500) NULL,
        signerName          VARCHAR(255) NULL,
        signedAt            DATETIME NULL,
        signatureData       LONGTEXT NULL,
        sentToEmail         VARCHAR(255) NULL,
        sentAt              DATETIME NULL,
        createdAt           DATETIME DEFAULT CURRENT_TIMESTAMP,
        updatedAt           DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uk_workorder (workOrderId),
        FOREIGN KEY (workOrderId) REFERENCES work_orders(id) ON DELETE CASCADE
      )
    `);
    console.log('[Residential Contracts] residential_contracts table ready');
  } catch (e) {
    console.warn('[Residential Contracts] Could not create residential_contracts:', e.message);
  }
}
ensureResidentialContractsTable().catch(() => {});

// ─── SUPPLIER_PICKUPS TABLE ─────────────────────────────────────────────────
async function ensureSupplierPickupsTable() {
  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS supplier_pickups (
        id INT AUTO_INCREMENT PRIMARY KEY,
        supplier VARCHAR(255) NOT NULL,
        scheduledDate DATE NULL,
        notes TEXT,
        assignedTech VARCHAR(100),
        createdAt DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `);
    console.log('[Supplier Pickups Table] supplier_pickups table ready');
  } catch (e) {
    console.warn('[Supplier Pickups Table] Could not create supplier_pickups:', e.message);
  }
}

ensureSupplierPickupsTable().catch(() => {});

// Calendar entries that are not work orders: tech time off and general team
// events, shown as all-day banners on the CRM calendar.
async function ensureCalendarEventsTable() {
  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS calendar_events (
        id INT AUTO_INCREMENT PRIMARY KEY,
        type VARCHAR(16) NOT NULL DEFAULT 'event',
        title VARCHAR(255) NULL,
        userId INT NULL,
        startDate DATE NOT NULL,
        endDate DATE NOT NULL,
        notes TEXT NULL,
        createdBy VARCHAR(64) NULL,
        createdAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        KEY idx_calendar_events_range (startDate, endDate)
      )
    `);
    console.log('[Calendar Events Table] calendar_events table ready');
  } catch (e) {
    console.warn('[Calendar Events Table] Could not create calendar_events:', e.message);
  }
}

ensureCalendarEventsTable().catch(() => {});

// ─── EXPENSES (operating expenses + entered materials for the real P&L) ──────
// Fixed category list — the SINGLE SOURCE OF TRUTH, exposed at GET /expense-categories
// and consumed by both backend validation and the frontend dropdown.
const EXPENSE_CATEGORIES = [
  'Materials', 'Fuel', 'Vehicle', 'Insurance', 'Shop/Rent', 'Utilities',
  'Tools & Equipment', 'Subcontractor', 'Office/Admin', 'Marketing', 'Payroll', 'Other',
];

async function ensureExpensesTable() {
  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS expenses (
        id INT AUTO_INCREMENT PRIMARY KEY,
        expenseDate DATE NOT NULL,
        category VARCHAR(50) NOT NULL,
        vendor VARCHAR(150) NULL,
        description VARCHAR(255) NULL,
        amount DECIMAL(10,2) NOT NULL,
        workOrderId INT NULL,
        createdBy VARCHAR(100) NULL,
        createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_exp_date (expenseDate),
        INDEX idx_exp_category (category),
        INDEX idx_exp_wo (workOrderId)
      )
    `);
    console.log('[Expenses Table] expenses table ready');
  } catch (e) {
    console.warn('[Expenses Table] Could not create expenses:', e.message);
  }

  // COGS source: work_order_pos had NO amount column (POs were reference-only).
  // Add an idempotent nullable amount so POs can carry a material cost going forward.
  try {
    const [[exists]] = await db.query(
      "SELECT COUNT(*) AS cnt FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='work_order_pos' AND COLUMN_NAME='amount'"
    );
    if (!exists.cnt) {
      await db.query('ALTER TABLE work_order_pos ADD COLUMN amount DECIMAL(10,2) NULL');
      console.log('[Migration] work_order_pos.amount CREATED (PO material cost)');
    }
  } catch (e) {
    console.warn('[Migration] work_order_pos.amount failed:', e.message);
  }
}

ensureExpensesTable().catch(() => {});

// ─── WORK ORDER NOTES (migrated from work_orders.notes TEXT blob) ────────────
// Notes were historically a single TEXT column on work_orders, appended as
//   [YYYY-MM-DD HH:MM:SS.mmm] <author>: <text>   (blocks separated by \n\n)
// We migrate those blocks into rows so individual notes can be deleted by id.
// The original blob column is LEFT IN PLACE as a frozen backup (never nulled).
async function ensureWorkOrderNotesTable() {
  await db.query(`
    CREATE TABLE IF NOT EXISTS work_order_notes (
      id INT AUTO_INCREMENT PRIMARY KEY,
      workOrderId INT NOT NULL,
      author VARCHAR(100),
      noteText TEXT,
      createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_won_workOrderId (workOrderId)
    )
  `);
}

// Parse a notes blob into entries. THREE historical shapes exist in prod:
//   (A) JSON array:   [{"text":"…","createdAt":"…Z","by":"…"}, …]   (older UI)
//   (B) bracket text: [<ts>] <author>: <text>  , entries separated by blank lines
//   (C) hybrid:       a JSON array (A) FOLLOWED by bracket notes (B), e.g.
//                     [{…}]\n\n[2025-12-03 20:37:46.822] Jeff: Job completed
//       (happens when a WO's notes started in the old UI then got appended to).
// Returns [{ createdAt|null, author|null, text }]; unparseable header => nulls.
function parseNotesBlob(raw) {
  const s = String(raw || '').trim();
  if (!s) return [];

  const mapJson = (arr) => arr
    .map((n) => ({
      createdAt: n?.createdAt || n?.time || n?.date || null,
      author: n?.by || n?.author || n?.user || null,
      text: String(n?.text ?? '').trim(),
    }));

  const parseBracket = (str) => {
    const lines = String(str || '').split(/\r?\n/);
    const entries = [];
    let current = null;
    const startRe = /^\[([^\]]+)\]\s*([^:]+):\s*(.*)$/;
    for (const line of lines) {
      const m = line.match(startRe);
      if (m) {
        if (current) entries.push(current);
        current = { createdAt: (m[1] || '').trim(), author: (m[2] || '').trim(), text: m[3] || '' };
        continue;
      }
      if (/^\s*$/.test(line)) {
        if (current) { entries.push(current); current = null; }
        continue;
      }
      if (current) current.text = (current.text ? current.text + '\n' : '') + line;
      else current = { createdAt: null, author: null, text: line }; // leading junk
    }
    if (current) entries.push(current);
    return entries;
  };

  const out = [];
  let rest = s;

  if (rest[0] === '[' || rest[0] === '{') {
    // (A) whole thing is a JSON array?
    try {
      const arr = JSON.parse(rest);
      if (Array.isArray(arr)) {
        return mapJson(arr).filter((e) => e.text || e.createdAt || e.author);
      }
    } catch { /* maybe hybrid — try to peel the JSON prefix */ }

    // (C) hybrid: JSON array is the first paragraph, bracket notes follow.
    const idx = rest.indexOf('\n\n');
    if (idx !== -1) {
      const head = rest.slice(0, idx).trim();
      try {
        const arr = JSON.parse(head);
        if (Array.isArray(arr)) {
          out.push(...mapJson(arr));
          rest = rest.slice(idx + 2); // continue bracket-parsing the remainder
        }
      } catch { /* head wasn't JSON — leave rest as-is for bracket parse */ }
    }
  }

  out.push(...parseBracket(rest));
  return out.filter((e) => (e.text != null && String(e.text).length) || e.createdAt || e.author);
}

// Normalize a note timestamp (bracket "YYYY-MM-DD HH:MM:SS.mmm" or ISO "…T…Z")
// into a MySQL-friendly "YYYY-MM-DD HH:MM:SS", preserving the stored wall-clock
// (both formats stored UTC). Returns null if it can't be normalized.
function normalizeNoteTimestamp(raw) {
  if (!raw) return null;
  const s = String(raw).trim();
  let m = s.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.\d+)?/);
  if (m) return `${m[1]} ${m[2]}`;
  m = s.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})$/); // no seconds
  if (m) return `${m[1]} ${m[2]}:00`;
  const d = new Date(s);
  if (!isNaN(d.getTime())) return d.toISOString().replace('T', ' ').replace('Z', '').slice(0, 19);
  return null;
}

// One-time, non-destructive migration. Guarded: if work_order_notes already has
// any rows it does nothing (so redeploys/restarts never double-insert).
async function migrateNotesToRows() {
  const [[{ c }]] = await db.query('SELECT COUNT(*) AS c FROM work_order_notes');
  if (c > 0) {
    console.log(`[notes-migration] SKIPPED — work_order_notes already has ${c} row(s).`);
    return;
  }
  const [wos] = await db.query(
    "SELECT id, notes FROM work_orders WHERE notes IS NOT NULL AND notes <> ''"
  );
  const nowUtc = () => new Date().toISOString().replace('T', ' ').replace('Z', '').slice(0, 19);
  let migratedWOs = 0, notesCreated = 0, unparseable = 0;
  for (const wo of wos) {
    const entries = parseNotesBlob(wo.notes);
    if (!entries.length) continue;
    let anyForThisWo = false;
    for (const e of entries) {
      const text = String(e.text || '').trim();
      const author = (e.author && String(e.author).trim()) ? String(e.author).trim() : null;
      const ts = normalizeNoteTimestamp(e.createdAt);
      if (!text && !author && !ts) continue; // truly empty (e.g. "[]" element)

      const finalAuthor = author || 'Unknown';
      const finalCreatedAt = ts || nowUtc();
      if (!author || !ts) {
        unparseable++;
        console.warn(`[notes-migration] WO ${wo.id}: entry missing ${!author ? 'author' : ''}${(!author && !ts) ? '+' : ''}${!ts ? 'timestamp' : ''}, preserved (author='${finalAuthor}'): ${JSON.stringify(text.slice(0, 80))}`);
      }
      await db.execute(
        'INSERT INTO work_order_notes (workOrderId, author, noteText, createdAt) VALUES (?, ?, ?, ?)',
        [wo.id, finalAuthor, text, finalCreatedAt]
      );
      notesCreated++;
      anyForThisWo = true;
    }
    if (anyForThisWo) migratedWOs++;
  }
  console.log(`[notes-migration] DONE — ${migratedWOs} work orders migrated, ${notesCreated} notes created, ${unparseable} unparseable-but-preserved. Original blob column left intact as backup.`);
}

ensureWorkOrderNotesTable()
  .then(migrateNotesToRows)
  .catch((e) => console.error('[notes-migration] fatal:', e.message));

// Attach notes from the work_order_notes table onto WO rows for API responses.
// Rebuilds the legacy `[ts] author: text` blob string (oldest-first) into row.notes
// so existing consumers (list latest-note, dashboard, print) keep working, and —
// when withRows is set — also attaches row.notesRows (with ids) for the detail page.
async function attachNotesToWorkOrders(rows, { withRows = false } = {}) {
  if (!rows || !rows.length) return;
  const ids = rows.map((r) => r.id).filter((n) => Number.isFinite(Number(n)));
  if (!ids.length) return;
  const [noteRows] = await db.query(
    `SELECT id, workOrderId, author, noteText,
            DATE_FORMAT(createdAt, '%Y-%m-%d %H:%i:%s') AS createdAt
       FROM work_order_notes
      WHERE workOrderId IN (${ids.map(() => '?').join(',')})
      ORDER BY workOrderId ASC, createdAt ASC, id ASC`,
    ids
  );
  const byWo = new Map();
  for (const n of noteRows) {
    if (!byWo.has(n.workOrderId)) byWo.set(n.workOrderId, []);
    byWo.get(n.workOrderId).push(n);
  }
  for (const r of rows) {
    const list = byWo.get(Number(r.id)) || byWo.get(r.id) || [];
    r.notes = list.length
      ? list.map((n) => `[${n.createdAt}] ${n.author || 'System'}: ${n.noteText || ''}`).join('\n\n')
      : '';
    if (withRows) {
      r.notesRows = list.map((n) => ({ id: n.id, author: n.author, noteText: n.noteText, createdAt: n.createdAt }));
    }
  }
}

// ─── WORK ORDER TECHS (multi-tech assignment) ───────────────────────────────
async function ensureWorkOrderTechsTable() {
  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS work_order_techs (
        id INT AUTO_INCREMENT PRIMARY KEY,
        workOrderId INT NOT NULL,
        userId INT NOT NULL,
        assignedAt DATETIME DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY unique_wo_user (workOrderId, userId),
        FOREIGN KEY (workOrderId) REFERENCES work_orders(id) ON DELETE CASCADE
      )
    `);
    // Backfill: every existing assignedTo becomes a row in the junction table.
    // INSERT IGNORE skips rows that already exist (so this is idempotent across deploys).
    const [r] = await db.query(`
      INSERT IGNORE INTO work_order_techs (workOrderId, userId)
      SELECT id, assignedTo FROM work_orders
      WHERE assignedTo IS NOT NULL
    `);
    if (r && r.affectedRows > 0) {
      console.log(`[WorkOrderTechs] Backfilled ${r.affectedRows} primary-tech rows`);
    }
    console.log('[WorkOrderTechs] work_order_techs table ready');
  } catch (e) {
    console.warn('[WorkOrderTechs] Could not create work_order_techs:', e.message);
  }
}
ensureWorkOrderTechsTable().catch(() => {});

// Clean up orphaned work_orders.assignedTo values that point at non-existent users.
// The FK has ON DELETE SET NULL, but rows can become orphaned if a user was
// deleted via a path that bypassed FK actions (e.g., manual SQL with FK checks off).
// An orphan blocks every subsequent UPDATE on that row, including photo uploads.
async function cleanupOrphanedAssignedTo() {
  try {
    const [r] = await db.query(`
      UPDATE work_orders wo
      LEFT JOIN users u ON u.id = wo.assignedTo
         SET wo.assignedTo = NULL
       WHERE wo.assignedTo IS NOT NULL AND u.id IS NULL
    `);
    if (r && r.affectedRows > 0) {
      console.log(`[OrphanCleanup] Cleared ${r.affectedRows} orphaned work_orders.assignedTo`);
    }
  } catch (e) {
    console.warn('[OrphanCleanup] Failed:', e.message);
  }
}
cleanupOrphanedAssignedTo().catch(() => {});

/**
 * Hydrate `techIds` (number[]) and `techNames` (string[]) on a list of work-order rows.
 * Mutates rows in place. One query for the whole batch.
 */
async function attachTechsToWorkOrders(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return rows;
  const ids = rows.map(r => r.id).filter(n => Number.isFinite(Number(n)));
  if (ids.length === 0) return rows;
  try {
    const [techRows] = await db.query(
      `SELECT wt.workOrderId, wt.userId, u.username
         FROM work_order_techs wt
         LEFT JOIN users u ON u.id = wt.userId
        WHERE wt.workOrderId IN (?)
        ORDER BY wt.assignedAt ASC`,
      [ids]
    );
    const byWo = new Map();
    for (const r of techRows) {
      if (!byWo.has(r.workOrderId)) byWo.set(r.workOrderId, { ids: [], names: [] });
      const entry = byWo.get(r.workOrderId);
      entry.ids.push(Number(r.userId));
      if (r.username) entry.names.push(r.username);
    }
    for (const row of rows) {
      const entry = byWo.get(row.id);
      row.techIds = entry ? entry.ids : [];
      row.techNames = entry ? entry.names : [];
    }
  } catch (e) {
    console.warn('[attachTechsToWorkOrders] Failed:', e.message);
    for (const row of rows) {
      if (!Array.isArray(row.techIds)) row.techIds = [];
      if (!Array.isArray(row.techNames)) row.techNames = [];
    }
  }
  return rows;
}

/**
 * Sync the first (oldest) PO from work_order_pos back to the legacy columns
 * on work_orders so existing code that reads those columns still works.
 */
async function syncLegacyPoColumns(workOrderId) {
  try {
    const [rows] = await db.query(
      'SELECT poNumber, poSupplier, poPdfPath, poPickedUp FROM work_order_pos WHERE workOrderId = ? ORDER BY createdAt ASC LIMIT 1',
      [workOrderId]
    );
    if (rows.length) {
      const r = rows[0];
      await db.query(
        'UPDATE work_orders SET poNumber=?, poSupplier=?, poPdfPath=?, poPickedUp=? WHERE id=?',
        [r.poNumber || null, r.poSupplier || null, r.poPdfPath || null, Number(r.poPickedUp) ? 1 : 0, workOrderId]
      );
    } else {
      // No POs left — clear legacy columns
      await db.query(
        'UPDATE work_orders SET poNumber=NULL, poSupplier=NULL, poPdfPath=NULL, poPickedUp=0 WHERE id=?',
        [workOrderId]
      );
    }
  } catch (e) {
    console.warn('[PO Sync] Failed to sync legacy columns for WO', workOrderId, ':', e.message);
  }
}

// ─── CUSTOMERS TABLE SCHEMA ─────────────────────────────────────────────────
async function ensureCustomerCols() {
  const custCols = [
    { name: 'companyName',  type: 'VARCHAR(255) NULL' },
    { name: 'contactName',  type: 'VARCHAR(255) NULL' },
    { name: 'email',        type: 'VARCHAR(255) NULL' },
    { name: 'phone',        type: 'VARCHAR(50) NULL' },
    { name: 'fax',          type: 'VARCHAR(50) NULL' },
    { name: 'billingCity',  type: 'VARCHAR(100) NULL' },
    { name: 'billingState', type: 'VARCHAR(50) NULL' },
    { name: 'billingZip',   type: 'VARCHAR(20) NULL' },
    { name: 'siteAddress',  type: 'VARCHAR(255) NULL' },
    { name: 'siteCity',     type: 'VARCHAR(100) NULL' },
    { name: 'siteState',    type: 'VARCHAR(50) NULL' },
    { name: 'siteZip',      type: 'VARCHAR(20) NULL' },
    { name: 'notes',        type: 'TEXT NULL' },
    { name: 'isActive',     type: 'TINYINT(1) NOT NULL DEFAULT 1' },
    { name: 'updatedAt',    type: 'DATETIME DEFAULT CURRENT_TIMESTAMP' },
  ];

  try {
    for (const { name, type } of custCols) {
      const [found] = await db.query(`SHOW COLUMNS FROM \`customers\` LIKE ?`, [name]);
      if (!found.length) {
        await db.query(`ALTER TABLE \`customers\` ADD COLUMN \`${name}\` ${type}`);
        console.log(`[Customers] Added column ${name}`);
      }
    }
  } catch (e) {
    console.warn('[Customers] Schema ensure failed:', e.message);
    return;
  }

  // One-time migration: copy name → companyName where companyName is null
  try {
    await db.query(`UPDATE customers SET companyName = name WHERE companyName IS NULL AND name IS NOT NULL`);
  } catch (e) {
    console.warn('[Customers] name→companyName migration failed:', e.message);
  }

  // Seed/update known customers with full details
  const seeds = [
    { name: 'Clear Vision',         companyName: 'Clear Vision',   billingCity: 'Newbury Park', billingState: 'CA', billingZip: '91320' },
    { name: 'True Source',           companyName: 'True Source',    billingCity: 'Lincoln',      billingState: 'RI', billingZip: '02865-4415', phone: '800-556-6484', fax: '800-334-5277' },
    { name: 'CLM',                   companyName: 'CLM Midwest',   billingCity: 'River Grove',  billingState: 'IL', billingZip: '60171' },
    { name: 'KFM247',               companyName: 'KFM',           billingCity: 'Woodbine',     billingState: 'MD', billingZip: '21797' },
    { name: '1st Time Fixed LLC',   companyName: '1st Time Fixed', billingCity: 'Bensenville',  billingState: 'IL', billingZip: '60106' },
  ];

  for (const s of seeds) {
    try {
      const sets = [];
      const vals = [];
      if (s.companyName)  { sets.push('companyName = ?');  vals.push(s.companyName); }
      if (s.billingCity)  { sets.push('billingCity = ?');   vals.push(s.billingCity); }
      if (s.billingState) { sets.push('billingState = ?');  vals.push(s.billingState); }
      if (s.billingZip)   { sets.push('billingZip = ?');    vals.push(s.billingZip); }
      if (s.phone)        { sets.push('phone = ?');         vals.push(s.phone); }
      if (s.fax)          { sets.push('fax = ?');           vals.push(s.fax); }
      if (sets.length) {
        vals.push(s.name);
        await db.query(`UPDATE customers SET ${sets.join(', ')} WHERE name = ? AND (billingCity IS NULL OR billingCity = '')`, vals);
      }
    } catch (e) {
      // Seeded customer may not exist yet — that's fine
    }
  }

  console.log('[Customers] Schema and seed data ready');
}

ensureCustomerCols().catch(() => {});

// ─── ENSURE TECH USERS ──────────────────────────────────────────────────────
async function ensureTechUsers() {
  const requiredTechs = [
    { username: 'Mikey', password: '1234!', role: 'dispatcher' },
  ];

  for (const t of requiredTechs) {
    try {
      const [existing] = await db.execute('SELECT id FROM users WHERE username = ?', [t.username]);
      if (existing.length === 0) {
        const hash = await bcrypt.hash(t.password, 10);
        await db.execute('INSERT INTO users (username, password_hash, role) VALUES (?, ?, ?)', [t.username, hash, t.role]);
        console.log(`[Users] Created tech user: ${t.username}`);
      }
    } catch (e) {
      console.warn(`[Users] Failed to ensure tech user ${t.username}:`, e.message);
    }
  }
}

ensureTechUsers().catch(() => {});

// ─── SAFE SELECT BUILDER ────────────────────────────────────────────────────
function workOrdersSelectSQL({ whereSql = '', orderSql = 'ORDER BY w.id DESC', limitSql = '' } = {}) {
  const hasA = !!SCHEMA.hasAssignedTo;
  const join = hasA ? 'LEFT JOIN users u ON w.assignedTo = u.id' : '';
  const assignedSel = hasA ? 'u.username AS assignedToName' : 'NULL AS assignedToName';

  const createdSel =
    SCHEMA.createdAtCol === 'created_at' ? 'w.created_at AS createdAt' :
    SCHEMA.createdAtCol === 'createdAt'  ? 'w.createdAt AS createdAt'  :
    'NULL AS createdAt';

  return `
    SELECT w.*, ${assignedSel}, ${createdSel},
           poAgg.allPoNumbers,
           COALESCE(poParts.poCount, 0)        AS poCount,
           COALESCE(poParts.poPickedUpCount, 0) AS poPickedUpCount,
           poParts.firstPoCreatedAt,
           poFirst.firstPoNumber, poFirst.firstPoSupplier,
           qbAgg.qbInvoiceNumbers, qbAgg.qbAllDocNumbers,
           qbAgg.qbInvoiceAmount, qbAgg.qbInvoicePaid, qbAgg.qbInvoiceStatus
      FROM work_orders w
      ${join}
      LEFT JOIN (
        SELECT workOrderId, GROUP_CONCAT(poNumber ORDER BY createdAt ASC) AS allPoNumbers
        FROM work_order_pos
        WHERE poNumber IS NOT NULL AND poNumber <> ''
        GROUP BY workOrderId
      ) poAgg ON poAgg.workOrderId = w.id
      -- Parts state for the Waiting on Parts staleness view. Counts every PO
      -- (including un-numbered ones, unlike poAgg above, which is display-only).
      LEFT JOIN (
        SELECT workOrderId,
               COUNT(*)                        AS poCount,
               SUM(COALESCE(poPickedUp, 0))    AS poPickedUpCount,
               MIN(createdAt)                  AS firstPoCreatedAt
        FROM work_order_pos
        GROUP BY workOrderId
      ) poParts ON poParts.workOrderId = w.id
      -- The WO's first PO, for the compact "PO 585 · Chicago Tempered" label.
      -- Joined by MIN(id) rather than string-splitting a GROUP_CONCAT, so a
      -- supplier name containing a comma can't be truncated.
      LEFT JOIN (
        SELECT p.workOrderId,
               p.poNumber   AS firstPoNumber,
               p.poSupplier AS firstPoSupplier
        FROM work_order_pos p
        JOIN (SELECT workOrderId, MIN(id) AS mid FROM work_order_pos GROUP BY workOrderId) mp
          ON mp.workOrderId = p.workOrderId AND mp.mid = p.id
      ) poFirst ON poFirst.workOrderId = w.id
      LEFT JOIN (
        SELECT workOrderId,
          GROUP_CONCAT(invoiceNumber ORDER BY id SEPARATOR ', ') AS qbInvoiceNumbers,
          GROUP_CONCAT(invoiceNumber ORDER BY id SEPARATOR ', ') AS qbAllDocNumbers,
          SUM(total) AS qbInvoiceAmount,
          SUM(amountPaid) AS qbInvoicePaid,
          MAX(status) AS qbInvoiceStatus
        FROM invoices
        WHERE workOrderId IS NOT NULL
        GROUP BY workOrderId
      ) qbAgg ON qbAgg.workOrderId = w.id
      ${whereSql}
      ${orderSql}
      ${limitSql}
  `;
}

/**
 * Format a comma-separated list of PO numbers with # prefix.
 * E.g. "485,486,498" → "#485, #486, #498"
 */
function formatPoNumberList(csv) {
  if (!csv) return '';
  return csv.split(',').filter(Boolean).map(n => `#${n.trim()}`).join(', ');
}

// ─── ESTIMATES TABLES ────────────────────────────────────────────────────────
async function ensureEstimateTables() {
  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS estimates (
        id              INT AUTO_INCREMENT PRIMARY KEY,
        customerId      INT NOT NULL,
        workOrderId     INT NULL,
        status          VARCHAR(50) NOT NULL DEFAULT 'Draft',
        issueDate       DATE DEFAULT (CURRENT_DATE),
        expirationDate  DATE NULL,
        poNumber        VARCHAR(100) NULL,
        projectName     VARCHAR(255) NULL,
        projectAddress  VARCHAR(255) NULL,
        projectCity     VARCHAR(100) NULL,
        projectState    VARCHAR(50) NULL,
        projectZip      VARCHAR(20) NULL,
        subtotal        DECIMAL(10,2) DEFAULT 0,
        taxRate         DECIMAL(5,2) DEFAULT 0,
        taxAmount       DECIMAL(10,2) DEFAULT 0,
        total           DECIMAL(10,2) DEFAULT 0,
        notes           TEXT NULL,
        terms           TEXT NULL,
        billingAddress  VARCHAR(255) NULL,
        billingCity     VARCHAR(100) NULL,
        billingState    VARCHAR(50) NULL,
        billingZip      VARCHAR(20) NULL,
        pdfPath         VARCHAR(255) NULL,
        sentAt          DATETIME NULL,
        acceptedAt      DATETIME NULL,
        declinedAt      DATETIME NULL,
        createdAt       DATETIME DEFAULT CURRENT_TIMESTAMP,
        updatedAt       DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `);
    console.log('[Estimates] estimates table ready');
  } catch (e) {
    console.warn('[Estimates] Could not create estimates table:', e.message);
  }

  // Ensure billing address columns exist (for existing installs)
  try {
    const billingCols = [
      { name: 'billingAddress', type: 'VARCHAR(255) NULL' },
      { name: 'billingCity',    type: 'VARCHAR(100) NULL' },
      { name: 'billingState',   type: 'VARCHAR(50) NULL' },
      { name: 'billingZip',     type: 'VARCHAR(20) NULL' },
    ];
    for (const { name, type } of billingCols) {
      const [found] = await db.query(`SHOW COLUMNS FROM \`estimates\` LIKE ?`, [name]);
      if (!found.length) {
        await db.query(`ALTER TABLE \`estimates\` ADD COLUMN \`${name}\` ${type}`);
        console.log(`[Estimates] Added column ${name}`);
      }
    }
  } catch (e) {
    console.warn('[Estimates] Could not ensure billing columns:', e.message);
  }

  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS estimate_line_items (
        id          INT AUTO_INCREMENT PRIMARY KEY,
        estimateId  INT NOT NULL,
        sortOrder   INT DEFAULT 0,
        description VARCHAR(500) NOT NULL,
        quantity    DECIMAL(10,2) NULL,
        amount      DECIMAL(10,2) NOT NULL,
        createdAt   DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (estimateId) REFERENCES estimates(id) ON DELETE CASCADE
      )
    `);
    console.log('[Estimates] estimate_line_items table ready');
    // Add itemName column if missing
    const [estLiCols] = await db.query("SHOW COLUMNS FROM estimate_line_items LIKE 'itemName'");
    if (!estLiCols.length) {
      await db.query("ALTER TABLE estimate_line_items ADD COLUMN itemName VARCHAR(500) NULL AFTER sortOrder");
      console.log('[Estimates] Added itemName column to estimate_line_items');
    }
  } catch (e) {
    console.warn('[Estimates] Could not create estimate_line_items table:', e.message);
  }
}

ensureEstimateTables().catch(() => {});

// ─── INVOICES / PAYMENTS / SETTINGS TABLES ──────────────────────────────────
async function ensureInvoiceTables() {
  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS settings (
        settingKey   VARCHAR(100) PRIMARY KEY,
        settingValue TEXT NULL,
        updatedAt    DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await db.query("INSERT IGNORE INTO settings (settingKey, settingValue) VALUES ('nextInvoiceNumber', '1')");
    await db.query("INSERT IGNORE INTO settings (settingKey, settingValue) VALUES ('defaultInvoiceTerms', ?)", [
      'PAYMENT DUE WITHIN 30 DAYS OF INVOICE DATE. A 15% LATE FEE APPLIES AFTER 30 DAYS, PLUS 15% EVERY 15 DAYS UNTIL PAID IN FULL.'
    ]);
    // One-time flip of the stored default off the old Net 45 wording. Only
    // touches the untouched old default; a hand-edited value is left alone.
    await db.query(
      "UPDATE settings SET settingValue = ? WHERE settingKey = 'defaultInvoiceTerms' AND settingValue LIKE '%45 DAYS AFTER INVOICE DATE%'",
      ['PAYMENT DUE WITHIN 30 DAYS OF INVOICE DATE. A 15% LATE FEE APPLIES AFTER 30 DAYS, PLUS 15% EVERY 15 DAYS UNTIL PAID IN FULL.']
    );
    console.log('[Invoices] settings table ready');
  } catch (e) {
    console.warn('[Invoices] Could not create settings table:', e.message);
  }

  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS invoices (
        id              INT AUTO_INCREMENT PRIMARY KEY,
        invoiceNumber   VARCHAR(50) NOT NULL,
        customerId      INT NOT NULL,
        workOrderId     INT NULL,
        estimateId      INT NULL,
        status          VARCHAR(50) NOT NULL DEFAULT 'Draft',
        issueDate       DATE DEFAULT (CURRENT_DATE),
        dueDate         DATE NULL,
        poNumber        VARCHAR(100) NULL,
        projectName     VARCHAR(255) NULL,
        shipToAddress   VARCHAR(255) NULL,
        shipToCity      VARCHAR(100) NULL,
        shipToState     VARCHAR(50) NULL,
        shipToZip       VARCHAR(20) NULL,
        billingAddress  VARCHAR(255) NULL,
        billingCity     VARCHAR(100) NULL,
        billingState    VARCHAR(50) NULL,
        billingZip      VARCHAR(20) NULL,
        subtotal        DECIMAL(10,2) DEFAULT 0,
        taxRate         DECIMAL(5,2) DEFAULT 0,
        taxAmount       DECIMAL(10,2) DEFAULT 0,
        total           DECIMAL(10,2) DEFAULT 0,
        amountPaid      DECIMAL(10,2) DEFAULT 0,
        balanceDue      DECIMAL(10,2) DEFAULT 0,
        notes           TEXT NULL,
        terms           TEXT NULL,
        pdfPath         VARCHAR(255) NULL,
        sentAt          DATETIME NULL,
        paidAt          DATETIME NULL,
        createdAt       DATETIME DEFAULT CURRENT_TIMESTAMP,
        updatedAt       DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `);
    console.log('[Invoices] invoices table ready');
  } catch (e) {
    console.warn('[Invoices] Could not create invoices table:', e.message);
  }

  // Ensure billing address columns exist (for existing installs)
  try {
    const billingCols = [
      { name: 'billingAddress', type: 'VARCHAR(255) NULL' },
      { name: 'billingCity',    type: 'VARCHAR(100) NULL' },
      { name: 'billingState',   type: 'VARCHAR(50) NULL' },
      { name: 'billingZip',     type: 'VARCHAR(20) NULL' },
    ];
    for (const { name, type } of billingCols) {
      const [found] = await db.query(`SHOW COLUMNS FROM \`invoices\` LIKE ?`, [name]);
      if (!found.length) {
        await db.query(`ALTER TABLE \`invoices\` ADD COLUMN \`${name}\` ${type}`);
        console.log(`[Invoices] Added column ${name}`);
      }
    }
  } catch (e) {
    console.warn('[Invoices] Could not ensure billing columns:', e.message);
  }

  // QuickBooks metadata columns (folded in from the old qb_documents section)
  try {
    const qbCols = [
      { name: 'qbDocNumber', type: 'VARCHAR(100) NULL' },
      { name: 'docDate',     type: 'DATE NULL' },
    ];
    for (const { name, type } of qbCols) {
      const [found] = await db.query(`SHOW COLUMNS FROM \`invoices\` LIKE ?`, [name]);
      if (!found.length) {
        await db.query(`ALTER TABLE \`invoices\` ADD COLUMN \`${name}\` ${type}`);
        console.log(`[Invoices] Added column ${name}`);
      }
    }
  } catch (e) {
    console.warn('[Invoices] Could not ensure QB columns:', e.message);
  }

  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS invoice_line_items (
        id          INT AUTO_INCREMENT PRIMARY KEY,
        invoiceId   INT NOT NULL,
        sortOrder   INT DEFAULT 0,
        description VARCHAR(500) NOT NULL,
        quantity    DECIMAL(10,2) NULL,
        amount      DECIMAL(10,2) NOT NULL,
        createdAt   DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (invoiceId) REFERENCES invoices(id) ON DELETE CASCADE
      )
    `);
    console.log('[Invoices] invoice_line_items table ready');
    // Add itemName column if missing
    const [invLiCols] = await db.query("SHOW COLUMNS FROM invoice_line_items LIKE 'itemName'");
    if (!invLiCols.length) {
      await db.query("ALTER TABLE invoice_line_items ADD COLUMN itemName VARCHAR(500) NULL AFTER sortOrder");
      console.log('[Invoices] Added itemName column to invoice_line_items');
    }
  } catch (e) {
    console.warn('[Invoices] Could not create invoice_line_items table:', e.message);
  }

  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS payments (
        id              INT AUTO_INCREMENT PRIMARY KEY,
        invoiceId       INT NOT NULL,
        paymentDate     DATE NOT NULL,
        amount          DECIMAL(10,2) NOT NULL,
        paymentMethod   VARCHAR(50) NULL,
        referenceNumber VARCHAR(100) NULL,
        notes           TEXT NULL,
        createdAt       DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (invoiceId) REFERENCES invoices(id) ON DELETE CASCADE
      )
    `);
    console.log('[Invoices] payments table ready');
  } catch (e) {
    console.warn('[Invoices] Could not create payments table:', e.message);
  }
}
ensureInvoiceTables().catch(() => {});

// ─── payments_v2 — single source of truth for recorded customer payments ─────
// Why a NEW table instead of reusing the existing `payments`: `payments` (created
// 2026-02, 0 rows) is claimed by the Stripe checkout flow, which INSERTs
// stripeSessionId/status/customerEmail — columns the live table does not have, so
// that writer is already broken. Folding manual payments in would put two
// incompatible semantics in one table. `invoice_payments` (0 rows) was closer but
// pins paymentMethod to enum('check','credit_card','cash','other') — no ACH — and
// splits the reference across checkNumber/referenceNote. Both legacy tables are
// empty, so nothing needs migrating; every payment read below now uses payments_v2.
async function ensurePaymentsV2Table() {
  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS payments_v2 (
        id          INT AUTO_INCREMENT PRIMARY KEY,
        invoiceId   INT NOT NULL,
        amount      DECIMAL(10,2) NOT NULL,
        paymentDate DATE NOT NULL,
        method      VARCHAR(20) NULL,
        reference   VARCHAR(100) NULL,
        notes       VARCHAR(255) NULL,
        createdBy   VARCHAR(100) NULL,
        createdAt   DATETIME DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_pv2_invoiceId (invoiceId),
        INDEX idx_pv2_paymentDate (paymentDate),
        CONSTRAINT fk_pv2_invoice FOREIGN KEY (invoiceId) REFERENCES invoices(id) ON DELETE CASCADE
      )
    `);
    console.log('[Payments] payments_v2 table ready');
  } catch (e) {
    console.warn('[Payments] Could not create payments_v2 table:', e.message);
  }
}
ensurePaymentsV2Table().catch(() => {});

// ─── PERFORMANCE INDEXES (idempotent, non-destructive: ADD INDEX only) ───────
// MySQL 8 has no CREATE INDEX IF NOT EXISTS, so we check information_schema first.
// Each single-column secondary index on InnoDB builds ALGORITHM=INPLACE (online).
async function ensureIndexes() {
  const wanted = [
    { table: 'invoices',       index: 'idx_invoices_workOrderId',   col: 'workOrderId' },
    { table: 'invoices',       index: 'idx_invoices_status',        col: 'status' },
    { table: 'invoices',       index: 'idx_invoices_createdAt',     col: 'createdAt' },
    { table: 'invoices',       index: 'idx_invoices_customerId',    col: 'customerId' },
    { table: 'invoices',       index: 'idx_invoices_invoiceSentAt', col: 'invoiceSentAt' },
    { table: 'invoices',       index: 'idx_invoices_dueDate',       col: 'dueDate' },
    { table: 'work_order_pos', index: 'idx_wop_workOrderId',        col: 'workOrderId' },
    { table: 'work_orders',    index: 'idx_work_orders_customerId', col: 'customerId' },
    // Day Review / Today / calendar range scans all filter on scheduledDate.
    // Those queries use a half-open datetime range (>= day 00:00 AND < next day
    // 00:00) rather than DATE(scheduledDate) = ?, so this index is actually
    // usable — wrapping the column in DATE() would make the predicate
    // non-sargable and force a full scan.
    { table: 'work_orders',    index: 'idx_work_orders_scheduledDate', col: 'scheduledDate' },
  ];
  console.log('[ensureIndexes] starting index check…');
  for (const { table, index, col } of wanted) {
    try {
      const [[colRow]] = await db.query(
        `SELECT COUNT(*) AS c FROM information_schema.columns
          WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?`,
        [table, col]
      );
      if (!colRow || colRow.c === 0) {
        console.log(`[ensureIndexes] SKIPPED(no column) ${table}.${col} (${index})`);
        continue;
      }
      const [[idxRow]] = await db.query(
        `SELECT COUNT(*) AS c FROM information_schema.statistics
          WHERE table_schema = DATABASE() AND table_name = ? AND index_name = ?`,
        [table, index]
      );
      if (idxRow && idxRow.c > 0) {
        console.log(`[ensureIndexes] SKIPPED(exists) ${index} on ${table}`);
        continue;
      }
      try {
        await db.query(`ALTER TABLE \`${table}\` ADD INDEX \`${index}\` (\`${col}\`)`);
        console.log(`[ensureIndexes] CREATED ${index} on ${table}(${col})`);
      } catch (alterErr) {
        if (alterErr && alterErr.errno === 1061) {
          console.log(`[ensureIndexes] SKIPPED(exists/1061) ${index} on ${table}`);
        } else {
          console.error(`[ensureIndexes] ERROR ${index} on ${table}: ${alterErr.message}`);
        }
      }
    } catch (e) {
      console.error(`[ensureIndexes] ERROR checking ${index} on ${table}: ${e.message}`);
    }
  }
  console.log('[ensureIndexes] done.');
}
ensureIndexes().catch((e) => console.error('[ensureIndexes] fatal:', e.message));

// ─── ONE-TIME DATA CLEANUP: double commas in stored addresses ───────────────
// Cause: the web AddWorkOrder "Same as billing address" copy joined the billing
// textarea's lines with ", " without stripping each line's trailing comma, so a
// line typed as "168 N Gregory St," produced "168 N Gregory St,, Aurora, IL".
// The copy handler now normalizes before joining (crm-frontend/src/AddWorkOrder.js);
// this repairs the rows written before that fix.
//
// Safe to run on every boot: no legitimate address contains ",,", and once the
// rows are clean the LIKE match finds nothing and the function no-ops. The
// REPLACE loop runs until it stops changing rows so ",,,," collapses fully
// (REPLACE is non-overlapping: ",,,," -> ",," -> ",").
async function cleanDoubleCommaAddresses() {
  // Every stored free-text address column. City/state/zip are separate columns
  // and can't carry the artifact, so they're left alone.
  const targets = [
    ['work_orders', 'siteAddress'],
    ['work_orders', 'billingAddress'],
    ['customers',   'billingAddress'],
    ['customers',   'siteAddress'],
    ['estimates',   'billingAddress'],
    ['estimates',   'projectAddress'],
    ['invoices',    'billingAddress'],
    ['invoices',    'shipToAddress'],
  ];

  console.log('[addr-cleanup] starting double-comma check…');
  let grandBefore = 0, grandFixed = 0, grandAfter = 0;

  for (const [table, col] of targets) {
    try {
      // SHOW COLUMNS throws on a missing table, so this also covers that.
      if (!(await columnExists(table, col))) {
        console.log(`[addr-cleanup] SKIPPED(no column) ${table}.${col}`);
        continue;
      }

      const [[before]] = await db.query(
        `SELECT COUNT(*) AS c FROM \`${table}\` WHERE \`${col}\` LIKE '%,,%'`
      );
      const beforeCount = Number(before.c) || 0;
      if (beforeCount === 0) {
        console.log(`[addr-cleanup] clean already: ${table}.${col}`);
        continue;
      }
      grandBefore += beforeCount;

      // Sample BEFORE touching anything, so the log shows what was repaired.
      const [sample] = await db.query(
        `SELECT id, \`${col}\` AS val FROM \`${table}\` WHERE \`${col}\` LIKE '%,,%' ORDER BY id LIMIT 5`
      );
      console.log(`[addr-cleanup] ${table}.${col}: ${beforeCount} row(s) with ',,'. Sample:`);
      for (const r of sample) console.log(`[addr-cleanup]     id=${r.id}  ${JSON.stringify(r.val)}`);

      let passes = 0, fixed = 0;
      for (;;) {
        const [res] = await db.query(
          `UPDATE \`${table}\` SET \`${col}\` = REPLACE(\`${col}\`, ',,', ',') WHERE \`${col}\` LIKE '%,,%'`
        );
        passes++;
        fixed += res.affectedRows;
        if (res.affectedRows === 0 || passes >= 10) break;
      }
      grandFixed += fixed;

      const [[after]] = await db.query(
        `SELECT COUNT(*) AS c FROM \`${table}\` WHERE \`${col}\` LIKE '%,,%'`
      );
      const afterCount = Number(after.c) || 0;
      grandAfter += afterCount;

      const [verify] = await db.query(
        `SELECT id, \`${col}\` AS val FROM \`${table}\` WHERE id IN (?) ORDER BY id`,
        [sample.map((r) => r.id)]
      );
      console.log(
        `[addr-cleanup] ${table}.${col}: before=${beforeCount} after=${afterCount} ` +
        `(${passes} pass(es), ${fixed} row-update(s)). Same rows now:`
      );
      for (const r of verify) console.log(`[addr-cleanup]     id=${r.id}  ${JSON.stringify(r.val)}`);
    } catch (e) {
      console.error(`[addr-cleanup] ERROR on ${table}.${col}: ${e.message}`);
    }
  }

  console.log(
    `[addr-cleanup] done. total before=${grandBefore}, row-updates=${grandFixed}, total after=${grandAfter}` +
    (grandAfter === 0 ? ' ✓' : ' ← STILL DIRTY')
  );
}
cleanDoubleCommaAddresses().catch((e) => console.error('[addr-cleanup] fatal:', e.message));

// ─── LINE ITEM TEMPLATES TABLE ──────────────────────────────────────────────
async function ensureLineItemTemplateTable() {
  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS line_item_templates (
        id              INT AUTO_INCREMENT PRIMARY KEY,
        description     VARCHAR(500) NOT NULL,
        defaultQuantity DECIMAL(10,2) DEFAULT 1,
        defaultAmount   DECIMAL(10,2) NULL,
        category        VARCHAR(100) NULL,
        sortOrder       INT DEFAULT 0,
        isActive        TINYINT(1) DEFAULT 1,
        created_at      DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `);
    console.log('[Templates] line_item_templates table ready');

    const [[{ cnt }]] = await db.query('SELECT COUNT(*) AS cnt FROM line_item_templates');
    if (cnt === 0) {
      const seeds = [
        ['INITIAL SERVICE CALL', 1, 150.00, 'Service Calls', 1],
        ['EMERGENCY SERVICE CALL', 1, 250.00, 'Service Calls', 2],
        ['RETURN TRIP', 1, 75.00, 'Service Calls', 3],
        ['LABOR', null, null, 'Labor', 4],
      ];
      for (const [desc, qty, amt, cat, ord] of seeds) {
        await db.query(
          'INSERT INTO line_item_templates (description, defaultQuantity, defaultAmount, category, sortOrder) VALUES (?,?,?,?,?)',
          [desc, qty, amt, cat, ord]
        );
      }
      console.log('[Templates] Seeded 4 default templates');
    }
  } catch (e) {
    console.warn('[Templates] Could not create line_item_templates:', e.message);
  }
}
ensureLineItemTemplateTable().catch(() => {});

// ─── PDF TEMPLATES TABLE ────────────────────────────────────────────────────
const DEFAULT_TEMPLATE_CONFIG = {
  pageSize: 'LETTER',
  margins: { top: 40, bottom: 40, left: 50, right: 50 },
  companyInfo: {
    show: true, x: 50, y: 40, width: 220, height: 80, textAlign: 'left',
    name: 'First Class Glass & Mirror, Inc.',
    line1: '1513 Industrial Drive',
    line2: 'Itasca, IL. 60143',
    phone: '630-250-9777',
    fax: '630-250-9727',
    fontSize: 11,
    linesFontSize: 9
  },
  logo: { show: true, x: 260, y: 40, width: 72, height: 72 },
  title: { show: true, x: 400, y: 40, width: 162, height: 40, textAlign: 'right', fontSize: 22, align: 'right' },
  dateBox: { show: true, x: 400, y: 90, width: 162, height: 55, position: 'right' },
  billTo: { show: true, x: 50, y: 155, width: 245, height: 90, textAlign: 'left', label: 'BILL TO', widthPercent: 48 },
  projectBox: { show: true, x: 305, y: 155, width: 257, height: 90, textAlign: 'left', estimateLabel: 'PROJECT NAME/ADDRESS', invoiceLabel: 'SHIP TO' },
  poNumber: { show: true, x: 400, y: 255, width: 162, height: 35, label: 'P.O. No.' },
  lineItems: {
    show: true, x: 50, y: 300, width: 512, height: 130,
    displayMode: 'detailed',
    headerBgColor: '#E0E0E0',
    headerFontSize: 7,
    bodyFontSize: 8,
    qtyColumnWidth: 50,
    totalColumnWidth: 75,
    estimateHeaders: { qty: 'Qty', description: 'DESCRIPTION', total: 'TOTAL' },
    invoiceHeaders: { qty: 'QUANTITY', description: 'DESCRIPTION', total: 'AMOUNT' },
    bidDescriptionLabel: 'Scope of Work'
  },
  footer: {
    show: true, x: 50, y: 700, width: 512, height: 52,
    showTerms: true,
    termsText: '',
    termsFontSize: 8,
    termsBold: false,
    termsAlign: 'left',
    totalLabelWidth: 60,
    totalAmountWidth: 100,
    totalFontSize: 10,
    totalAmountFontSize: 11
  },
  customTextBoxes: [],
  fonts: { body: 'Helvetica', bold: 'Helvetica-Bold' },
  colors: { text: '#000000', headerBg: '#E0E0E0', lineStroke: '#000000' }
};

function deepMerge(target, source) {
  const result = { ...target };
  for (const key of Object.keys(source)) {
    if (source[key] && typeof source[key] === 'object' && !Array.isArray(source[key]) && target[key] && typeof target[key] === 'object') {
      result[key] = deepMerge(target[key], source[key]);
    } else {
      result[key] = source[key];
    }
  }
  return result;
}

async function ensurePdfTemplateTable() {
  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS pdf_templates (
        id          INT AUTO_INCREMENT PRIMARY KEY,
        name        VARCHAR(200) NOT NULL,
        type        ENUM('estimate','invoice','both') DEFAULT 'both',
        config      TEXT NOT NULL,
        isDefault   TINYINT(1) DEFAULT 0,
        isActive    TINYINT(1) DEFAULT 1,
        created_at  DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at  DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      )
    `);
    console.log('[PdfTemplates] pdf_templates table ready');

    const [[{ cnt }]] = await db.query('SELECT COUNT(*) AS cnt FROM pdf_templates');
    if (cnt === 0) {
      await db.query(
        'INSERT INTO pdf_templates (name, type, config, isDefault) VALUES (?, ?, ?, 1)',
        ['Standard', 'both', JSON.stringify(DEFAULT_TEMPLATE_CONFIG)]
      );
      console.log('[PdfTemplates] Seeded default Standard template');
    }
  } catch (e) {
    console.warn('[PdfTemplates] Could not create pdf_templates:', e.message);
  }
}
ensurePdfTemplateTable().catch(() => {});

// Add templateId column to estimates and invoices if not present
(async () => {
  try {
    const [[estCols]] = await db.query("SELECT COUNT(*) AS cnt FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='estimates' AND COLUMN_NAME='templateId'");
    if (!estCols.cnt) await db.query('ALTER TABLE estimates ADD COLUMN templateId INT NULL');
    const [[invCols]] = await db.query("SELECT COUNT(*) AS cnt FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='invoices' AND COLUMN_NAME='templateId'");
    if (!invCols.cnt) await db.query('ALTER TABLE invoices ADD COLUMN templateId INT NULL');
    console.log('[Migration] templateId columns ensured on estimates/invoices');
  } catch (e) { console.warn('[Migration] templateId columns:', e.message); }
})();

// One-time migration: set invoice template as default if not already set
(async () => {
  try {
    const [rows] = await db.query("SELECT id FROM pdf_templates WHERE isDefault = 1 AND type = 'invoice' AND isActive = 1");
    if (rows.length === 0) {
      const [result] = await db.query("UPDATE pdf_templates SET isDefault = 1 WHERE type = 'invoice' AND isActive = 1 AND name LIKE '%Invoice%' LIMIT 1");
      if (result.affectedRows) console.log('[Migration] Set invoice template as default');
    }
  } catch (e) { console.warn('[Migration] invoice default:', e.message); }
})();

// ─── EMAIL TABLES ───────────────────────────────────────────────────────────
async function ensureEmailTables() {
  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS email_settings (
        id            INT PRIMARY KEY DEFAULT 1,
        smtpHost      VARCHAR(255) DEFAULT 'smtp.mail.yahoo.com',
        smtpPort      INT DEFAULT 465,
        smtpSecure    TINYINT(1) DEFAULT 1,
        senderEmail   VARCHAR(255) NULL,
        senderPassword VARCHAR(500) NULL,
        senderName    VARCHAR(255) DEFAULT 'First Class Glass & Mirror, Inc.',
        replyTo       VARCHAR(255) NULL,
        created_at    DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at    DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      )
    `);
    await db.query('INSERT IGNORE INTO email_settings (id) VALUES (1)');

    await db.query(`
      CREATE TABLE IF NOT EXISTS email_templates (
        id          INT AUTO_INCREMENT PRIMARY KEY,
        name        VARCHAR(255) NOT NULL,
        type        VARCHAR(50) NOT NULL,
        subject     VARCHAR(500) NOT NULL,
        body        TEXT NOT NULL,
        isDefault   TINYINT(1) DEFAULT 0,
        isActive    TINYINT(1) DEFAULT 1,
        created_at  DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at  DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      )
    `);

    await db.query(`
      CREATE TABLE IF NOT EXISTS email_log (
        id              INT AUTO_INCREMENT PRIMARY KEY,
        templateId      INT NULL,
        estimateId      INT NULL,
        invoiceId       INT NULL,
        recipientEmail  VARCHAR(255) NOT NULL,
        recipientName   VARCHAR(255) NULL,
        subject         VARCHAR(500) NULL,
        body            TEXT NULL,
        attachmentPath  VARCHAR(255) NULL,
        status          VARCHAR(50) DEFAULT 'sent',
        errorMessage    TEXT NULL,
        sentAt          DATETIME DEFAULT CURRENT_TIMESTAMP,
        sentBy          VARCHAR(100) NULL
      )
    `);

    // Seed default email templates if none exist
    const [[{ cnt }]] = await db.query('SELECT COUNT(*) AS cnt FROM email_templates');
    if (cnt === 0) {
      const seeds = [
        {
          name: 'Estimate - Standard',
          type: 'estimate',
          subject: 'Estimate from First Class Glass & Mirror, Inc.',
          body: `Dear {{customerName}},

Please find attached the estimate for the following project:

Project: {{projectName}}
Location: {{projectAddress}}
P.O. Reference: {{poNumber}}
Total: {{total}}

This estimate is valid for 30 days from the date of issue.

If you have any questions or would like to proceed, please don't hesitate to contact us.

Thank you for your business.

Best regards,
First Class Glass & Mirror, Inc.
1513 Industrial Drive, Itasca, IL 60143
Phone: 630-250-9777`,
          isDefault: 1
        },
        {
          name: 'Invoice - Standard',
          type: 'invoice',
          subject: 'Invoice #{{invoiceNumber}} from First Class Glass & Mirror, Inc.',
          body: `Dear {{customerName}},

Please find attached Invoice #{{invoiceNumber}} for services rendered.

Project: {{shipToName}}
Location: {{shipToAddress}}
P.O. Reference: {{poNumber}}
Amount Due: {{total}}
Due Date: {{dueDate}}

Payment Terms: {{terms}}

Please remit payment at your earliest convenience.

Thank you for your business.

Best regards,
First Class Glass & Mirror, Inc.
1513 Industrial Drive, Itasca, IL 60143
Phone: 630-250-9777`,
          isDefault: 1
        },
        {
          name: 'Payment Reminder - Friendly',
          type: 'payment_reminder',
          subject: 'Payment Reminder - Invoice #{{invoiceNumber}}',
          body: `Dear {{customerName}},

This is a friendly reminder that Invoice #{{invoiceNumber}} for {{total}} is currently outstanding.

Invoice Date: {{issueDate}}
Due Date: {{dueDate}}
Amount Due: {{balanceDue}}

If payment has already been sent, please disregard this notice.

Please let us know if you have any questions.

Thank you,
First Class Glass & Mirror, Inc.
Phone: 630-250-9777`,
          isDefault: 1
        },
        {
          name: 'Payment Reminder - Overdue',
          type: 'payment_reminder',
          subject: 'OVERDUE: Invoice #{{invoiceNumber}} - Payment Required',
          body: `Dear {{customerName}},

Our records indicate that Invoice #{{invoiceNumber}} is past due.

Invoice Date: {{issueDate}}
Due Date: {{dueDate}}
Days Overdue: {{daysOverdue}}
Amount Due: {{balanceDue}}

Per our payment terms, a 15% late fee may be applied to overdue balances.

Please arrange payment as soon as possible. If you have any questions or need to discuss payment arrangements, please contact us immediately.

Thank you,
First Class Glass & Mirror, Inc.
Phone: 630-250-9777`,
          isDefault: 0
        }
      ];

      for (const s of seeds) {
        await db.query(
          'INSERT INTO email_templates (name, type, subject, body, isDefault) VALUES (?, ?, ?, ?, ?)',
          [s.name, s.type, s.subject, s.body, s.isDefault]
        );
      }
      console.log('[Email] Seeded 4 default email templates');
    }
  } catch (e) {
    console.warn('[Email] Could not create email tables:', e.message);
  }
}
ensureEmailTables().catch(() => {});

// ─── PUBLIC TOKEN + PAYMENT TABLES ──────────────────────────────────────────
async function ensurePublicTokenTables() {
  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS public_tokens (
        id            INT AUTO_INCREMENT PRIMARY KEY,
        token         VARCHAR(64) NOT NULL UNIQUE,
        type          ENUM('estimate_review','invoice_payment') NOT NULL,
        estimateId    INT NULL,
        invoiceId     INT NULL,
        recipientEmail VARCHAR(255) NULL,
        expiresAt     DATETIME NULL,
        usedAt        DATETIME NULL,
        response      VARCHAR(50) NULL,
        responseNotes TEXT NULL,
        respondedAt   DATETIME NULL,
        createdAt     DATETIME DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_token (token),
        INDEX idx_estimate (estimateId),
        INDEX idx_invoice (invoiceId)
      )
    `);

    await db.query(`
      CREATE TABLE IF NOT EXISTS payments (
        id                    INT AUTO_INCREMENT PRIMARY KEY,
        invoiceId             INT NOT NULL,
        amount                DECIMAL(10,2) NOT NULL,
        paymentMethod         VARCHAR(50) DEFAULT 'card',
        stripeSessionId       VARCHAR(255) NULL,
        stripePaymentIntentId VARCHAR(255) NULL,
        stripeChargeId        VARCHAR(255) NULL,
        status                VARCHAR(50) DEFAULT 'completed',
        customerEmail         VARCHAR(255) NULL,
        paidAt                DATETIME DEFAULT CURRENT_TIMESTAMP,
        notes                 TEXT NULL,
        createdAt             DATETIME DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_invoice (invoiceId)
      )
    `);

    // Add Stripe columns to email_settings
    const cols = [
      { name: 'stripePublishableKey', def: 'VARCHAR(255) NULL' },
      { name: 'stripeSecretKey', def: 'VARCHAR(500) NULL' },
      { name: 'stripeWebhookSecret', def: 'VARCHAR(255) NULL' },
      { name: 'stripeEnabled', def: "TINYINT(1) DEFAULT 0" },
      { name: 'appPublicUrl', def: 'VARCHAR(500) NULL' },
    ];
    for (const col of cols) {
      try {
        const [[exists]] = await db.query(
          "SELECT COUNT(*) AS cnt FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='email_settings' AND COLUMN_NAME=?",
          [col.name]
        );
        if (!exists.cnt) await db.query(`ALTER TABLE email_settings ADD COLUMN ${col.name} ${col.def}`);
      } catch (e) { /* column may already exist */ }
    }

    // Add publicToken/tokenExpiresAt to estimates
    const estCols = [
      { name: 'publicToken', def: 'VARCHAR(64) NULL' },
      { name: 'tokenExpiresAt', def: 'DATETIME NULL' },
    ];
    for (const col of estCols) {
      try {
        const [[exists]] = await db.query(
          "SELECT COUNT(*) AS cnt FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='estimates' AND COLUMN_NAME=?",
          [col.name]
        );
        if (!exists.cnt) await db.query(`ALTER TABLE estimates ADD COLUMN ${col.name} ${col.def}`);
      } catch (e) { /* */ }
    }

    // Add publicToken/tokenExpiresAt/payment/due-date columns to invoices
    const invCols = [
      { name: 'publicToken', def: 'VARCHAR(64) NULL' },
      { name: 'tokenExpiresAt', def: 'DATETIME NULL' },
      { name: 'stripePaymentIntentId', def: 'VARCHAR(255) NULL' },
      { name: 'paidAt', def: 'DATETIME NULL' },
      { name: 'paidAmount', def: 'DECIMAL(10,2) NULL' },
      { name: 'paymentMethod', def: "VARCHAR(50) NULL" },
      { name: 'dueDate', def: 'DATE NULL' },       // idempotent — already present on most envs
      { name: 'termsDays', def: 'INT NULL' },      // NULL = company default (Net 45)
    ];
    for (const col of invCols) {
      try {
        const [[exists]] = await db.query(
          "SELECT COUNT(*) AS cnt FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='invoices' AND COLUMN_NAME=?",
          [col.name]
        );
        if (!exists.cnt) {
          await db.query(`ALTER TABLE invoices ADD COLUMN ${col.name} ${col.def}`);
          console.log(`[Migration] invoices.${col.name} CREATED`);
        }
      } catch (e) { /* */ }
    }

    // Backfill dueDate = issueDate + 45 days for legacy invoices (NULL dueDate). Idempotent:
    // once populated, subsequent runs match 0 rows.
    try {
      const [bf] = await db.query(
        "UPDATE invoices SET dueDate = DATE_ADD(issueDate, INTERVAL 45 DAY) WHERE dueDate IS NULL AND issueDate IS NOT NULL"
      );
      console.log(`[Migration] dueDate backfill (issueDate + 45): ${bf.affectedRows} invoice(s) updated.`);
    } catch (e) {
      console.warn('[Migration] dueDate backfill failed:', e.message);
    }

    console.log('[Migration] Public token + payment tables ensured');
  } catch (e) {
    console.warn('[Migration] Public token tables:', e.message);
  }
}
ensurePublicTokenTables().catch(() => {});

// ─── PUBLIC TOKEN HELPERS ───────────────────────────────────────────────────
function generatePublicToken() {
  return crypto.randomBytes(32).toString('hex');
}

async function getAppPublicUrl(req) {
  if (APP_PUBLIC_URL) return APP_PUBLIC_URL.replace(/\/$/, '');
  try {
    const [[settings]] = await db.query('SELECT appPublicUrl FROM email_settings WHERE id = 1');
    if (settings?.appPublicUrl) return settings.appPublicUrl.replace(/\/$/, '');
  } catch (e) { /* */ }
  // Fallback: derive from the incoming request
  if (req && req.get && req.get('host')) {
    const proto = req.headers['x-forwarded-proto'] || req.protocol || 'https';
    return `${proto}://${req.get('host')}`;
  }
  return '';
}

async function getStripeInstance() {
  let key = STRIPE_SECRET_KEY;
  if (!key) {
    try {
      const [[settings]] = await db.query('SELECT stripeSecretKey FROM email_settings WHERE id = 1');
      key = settings?.stripeSecretKey || '';
    } catch (e) { /* */ }
  }
  if (!key) throw new Error('Stripe is not configured. Go to Settings → Stripe Configuration.');
  return require('stripe')(key);
}

// ─── EMAIL UTILITIES ────────────────────────────────────────────────────────

function mergeEmailFields(template, data) {
  let result = template;
  const fmtMoney = v => '$' + (Number(v) || 0).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const fmtDate = d => d ? new Date(d).toLocaleDateString('en-US') : '';
  const fields = {
    customerName: data.companyName || data.custName || '',
    projectName: data.projectName || '',
    projectAddress: [data.projectAddress, data.projectCity, data.projectState, data.projectZip].filter(Boolean).join(', '),
    poNumber: data.poNumber || '',
    total: fmtMoney(data.total),
    invoiceNumber: data.invoiceNumber || '',
    shipToName: data.shipToName || data.projectName || '',
    shipToAddress: [data.shipToAddress || data.projectAddress, data.shipToCity || data.projectCity, data.shipToState || data.projectState, data.shipToZip || data.projectZip].filter(Boolean).join(', '),
    issueDate: fmtDate(data.issueDate),
    dueDate: fmtDate(data.dueDate),
    balanceDue: fmtMoney(data.balanceDue ?? data.total),
    daysOverdue: data.daysOverdue || '0',
    terms: data.terms || '',
    companyName: 'First Class Glass & Mirror, Inc.',
    companyPhone: '630-250-9777',
    estimateLink: data.estimateLink || '',
    paymentLink: data.paymentLink || '',
  };
  for (const [key, value] of Object.entries(fields)) {
    result = result.replace(new RegExp(`\\{\\{${key}\\}\\}`, 'g'), value);
  }
  return result;
}

async function createEmailTransport() {
  const [[settings]] = await db.query('SELECT * FROM email_settings WHERE id = 1');
  if (!settings || !settings.senderEmail || !settings.senderPassword) {
    throw new Error('Email settings not configured. Go to Settings to configure Yahoo Mail.');
  }
  return { transport: nodemailer.createTransport({
    host: settings.smtpHost || 'smtp.mail.yahoo.com',
    port: settings.smtpPort || 465,
    secure: settings.smtpSecure !== 0,
    auth: { user: settings.senderEmail, pass: settings.senderPassword },
  }), settings };
}

// ─── AUTO STATUS JOB ─────────────────────────────────────────────────────────
function envOn(v, def = true) {
  if (v == null) return def;
  const s = String(v).trim().toLowerCase();
  return ['1','true','yes','y','on'].includes(s);
}

async function autoMoveNewToNeedsScheduled() {
  try {
    if (!envOn(AUTO_NEW_TO_NEEDS_SCHEDULED_ENABLED, true)) return;

    const hours = Math.max(1, Number(AUTO_NEW_TO_NEEDS_SCHEDULED_AFTER_HOURS) || 48);
    const createdCol = SCHEMA.createdAtCol || 'createdAt';
    if (!SCHEMA.createdAtCol) return;

    const sql = `
      UPDATE work_orders
         SET status = 'Needs to be Scheduled'
       WHERE status = 'New'
         AND scheduledDate IS NULL
         AND \`${createdCol}\` <= DATE_SUB(NOW(), INTERVAL ? HOUR)
    `;
    await db.execute(sql, [hours]);
  } catch {}
}

function startAutoStatusJob() {
  const minutes = Math.max(5, Number(AUTO_NEW_TO_NEEDS_SCHEDULED_INTERVAL_MINUTES) || 60);
  const ms = minutes * 60 * 1000;

  setTimeout(() => {
    autoMoveNewToNeedsScheduled().catch(() => {});
  }, 15000).unref?.();

  const t = setInterval(() => {
    autoMoveNewToNeedsScheduled().catch(() => {});
  }, ms);

  if (typeof t.unref === 'function') t.unref();
}

startAutoStatusJob();

// ===============================
// END Part 2/6
// Next: Part 3/6
// ===============================
// ===============================
// server.js — FULL FILE (Part 3/6)
// ===============================

// ─── MULTER / UPLOADS ───────────────────────────────────────────────────────
const allowMime = (fOrMime) => {
  const m = typeof fOrMime === 'string' ? fOrMime : (fOrMime?.mimetype || '');
  const name = typeof fOrMime === 'string' ? '' : ((fOrMime?.originalname || fOrMime?.key || '') + '');
  return (/^image\//.test(m)) || m === 'application/pdf' || /\.pdf$/i.test(name);
};

function sanitizeFilename(originalname) {
  const ext  = path.extname(originalname || '');
  const base = path.basename(originalname || '', ext)
    .replace(/[^a-zA-Z0-9_\-]/g, '_')
    .slice(0, 200);
  const fallback = Date.now() + '-' + Math.random().toString(36).slice(2, 8);
  return (base || fallback) + ext;
}

// Uniqueness prefix for every stored upload key.
//
// Uploads used to be keyed as `uploads/<sanitized original name>` with nothing
// unique in them, so two files that happened to share a filename — Paper_ticket.pdf,
// Sign_off_sheet.pdf, IMG_1044.jpg — silently overwrote each other in S3, and the
// bucket has no versioning to fall back on. Every upload key now carries this
// millisecond stamp.
//
// Date.now() on its own is not enough: several files inside one multipart request
// are parsed in the same millisecond, so a plain timestamp would put two same-named
// files from the SAME request back on one key. The per-process sequence disambiguates
// repeats within a millisecond, keeping the common-case key shape unchanged
// (`uploads/1787849429375_Paper_ticket.pdf`).
let __uploadStampMs = 0;
let __uploadStampSeq = 0;
function uploadStamp() {
  const now = Date.now();
  if (now === __uploadStampMs) {
    __uploadStampSeq += 1;
    return `${now}-${__uploadStampSeq}`;
  }
  __uploadStampMs = now;
  __uploadStampSeq = 0;
  return String(now);
}

function makeUploader() {
  const limits = {
    fileSize: MAX_FILE_SIZE_MB * 1024 * 1024,
    files: MAX_FILES_PER_REQUEST + 5,
    fields: MAX_FIELDS,
    parts:  MAX_PARTS,
  };
  const fileFilter = (req, file, cb) => cb(null, allowMime(file));

  if (S3_BUCKET) {
    return multer({
      storage: multerS3({
        s3,
        bucket: S3_BUCKET,
        acl: 'private',
        contentType: multerS3.AUTO_CONTENT_TYPE,
        key: (req, file, cb) => {
          cb(null, `uploads/${uploadStamp()}_${sanitizeFilename(file.originalname)}`);
        }
      }),
      limits,
      fileFilter,
    });
  }

  const localDir = path.resolve(__dirname, 'uploads');
  if (!fs.existsSync(localDir)) fs.mkdirSync(localDir, { recursive: true });

  const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, localDir),
    filename: (req, file, cb) => {
      cb(null, `${uploadStamp()}_${sanitizeFilename(file.originalname)}`);
    }
  });

  return multer({ storage, limits, fileFilter });
}

const upload = makeUploader();

// Separate uploader for temporary extraction (always uses disk, not S3)
const extractUploader = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, require('os').tmpdir()),
    filename: (req, file, cb) => cb(null, `extract-${Date.now()}-${file.originalname}`)
  }),
  limits: { fileSize: 50 * 1024 * 1024 }, // 50MB max
  fileFilter: (req, file, cb) => {
    if (file.mimetype === 'application/pdf' || file.originalname.toLowerCase().endsWith('.pdf')) {
      cb(null, true);
    } else {
      cb(new Error('Only PDF files allowed'), false);
    }
  }
});

if (!S3_BUCKET) {
  const localDir = path.resolve(__dirname, 'uploads');
  app.use('/uploads', express.static(localDir));
}

// ─── FIELDNAME NORMALIZATION (STRICT) ───────────────────────────────────────
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

const FIELD_SETS = {
  work: new Set(['workorderpdf','primarypdf','pdf']),
  est:  new Set(['estimatepdf']),
  po:   new Set(['popdf']),
};

const isPdf = (f) =>
  f?.mimetype === 'application/pdf' ||
  /\.pdf$/i.test(f?.originalname || '') ||
  /\.pdf$/i.test(f?.key || '');

const isImage = (f) => /^image\//.test(f?.mimetype || '');

const fileKey = (f) => (S3_BUCKET ? f.key : f.filename);

function pickPdfByFields(files, allowedSet) {
  for (const f of (files || [])) {
    if (!isPdf(f)) continue;
    const nf = norm(f.fieldname);
    if (allowedSet.has(nf)) return f;
  }
  return null;
}

function withMulter(handler) {
  return (req, res, next) => {
    handler(req, res, (err) => {
      if (!err) return next();

      const MULTER_413 = new Set([
        'LIMIT_FILE_SIZE','LIMIT_FILE_COUNT','LIMIT_FIELD_COUNT',
        'LIMIT_PART_COUNT','LIMIT_FIELD_VALUE','LIMIT_FIELD_KEY'
      ]);

      const msg =
        err.code === 'LIMIT_FILE_SIZE'   ? `File too large (>${MAX_FILE_SIZE_MB}MB)` :
        err.code === 'LIMIT_FILE_COUNT'  ? `Too many files in one request (max ${MAX_FILES_PER_REQUEST})` :
        err.code === 'LIMIT_PART_COUNT'  ? `Too many parts in form-data` :
        err.code === 'LIMIT_FIELD_COUNT' ? `Too many fields (max ${MAX_FIELDS})` :
        'Request too large';

      if (MULTER_413.has(err.code)) return res.status(413).json({ error: msg, code: err.code });
      if (err.code === 'LIMIT_UNEXPECTED_FILE') return res.status(400).json({ error: 'Unexpected file field', code: err.code });

      console.error('Upload error:', err);
      return res.status(400).json({ error: 'Upload failed: ' + err.message, code: err.code });
    });
  };
}

// Guard for huge photo dumps
function enforceImageCountOr413(res, images) {
  if ((images || []).length > MAX_FILES_PER_REQUEST) {
    res.status(413).json({ error: `Too many photos in one request (max ${MAX_FILES_PER_REQUEST})` });
    return false;
  }
  return true;
}

// ===============================
// END Part 3/6
// Next: Part 4/6 (Auth + Users + Customers + Work-order helpers)
// ===============================
// ===============================
// server.js — FULL FILE (Part 4/6)
// ===============================

// ─── AUTH ────────────────────────────────────────────────────────────────────
app.post('/auth/register', async (req, res) => {
  const { username, password, role } = coerceBody(req);
  if (!username || !password || !role) {
    return res.status(400).json({ error: 'username, password & role required' });
  }
  try {
    const hash = await bcrypt.hash(password, 10);
    await db.execute(
      'INSERT INTO users (username,password_hash,role) VALUES (?,?,?)',
      [username, hash, role]
    );
    res.sendStatus(201);
  } catch (err) {
    console.error('Register error:', err);
    res.status(500).json({ error: 'Failed to register user.' });
  }
});

app.post('/auth/login', async (req, res) => {
  const { username, password } = coerceBody(req);
  if (!username || !password) return res.status(400).json({ error: 'username & password required' });

  try {
    const [[user]] = await db.execute('SELECT * FROM users WHERE username = ?', [username]);
    if (!user || !(await bcrypt.compare(password, user.password_hash))) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }
    const token = jwt.sign(
      { id: user.id, username: user.username, role: user.role },
      JWT_SECRET,
      { expiresIn: '8h' }
    );
    res.json({ token });
  } catch (err) {
    console.error('Login error:', err);
    res.status(500).json({ error: 'Login failed.' });
  }
});

function authenticate(req, res, next) {
  const token = (req.headers.authorization || '').split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Missing token' });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    // keep your convenience override
    if (req.user && req.user.username && req.user.username.toLowerCase() === 'mark') {
      req.user.role = 'admin';
    }
    next();
  } catch {
    return res.status(401).json({ error: 'Invalid token' });
  }
}

function authorize(...roles) {
  return (req, res, next) => {
    if (!req.user || !roles.includes(req.user.role)) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    next();
  };
}

app.get('/auth/me', authenticate, (req, res) => res.json(req.user));

// ─── BASIC ───────────────────────────────────────────────────────────────────
app.get('/', (_, res) => res.send('API running'));
app.get('/ping', (_, res) => res.send('pong'));
app.get('/health', (_, res) => res.status(200).json({ ok: true }));

// ─── TEST PDF EXTRACTION WITH OCR (debug endpoint) ─────────────────────────
app.get('/test-pdf-extract', authenticate, async (req, res) => {
  try {
    const testKey = req.query.key; // e.g., ?key=uploads/PO_123.pdf
    if (!testKey) {
      // List available PDFs in uploads folder
      const uploadsDir = path.resolve(__dirname, 'uploads');
      let files = [];
      if (fs.existsSync(uploadsDir)) {
        files = fs.readdirSync(uploadsDir).filter(f => f.toLowerCase().endsWith('.pdf')).slice(0, 20);
      }
      return res.json({
        message: 'Pass ?key=uploads/filename.pdf to test extraction (includes OCR for scanned PDFs)',
        availablePdfs: files.map(f => `uploads/${f}`),
        s3Mode: !!S3_BUCKET,
        note: 'OCR may take 5-15 seconds for scanned documents'
      });
    }

    let pdfFilePath;
    let shouldCleanup = false;

    if (S3_BUCKET) {
      const tmpPath = path.join(require('os').tmpdir(), `test-${Date.now()}.pdf`);
      const s3Obj = await s3.getObject({ Bucket: S3_BUCKET, Key: testKey }).promise();
      fs.writeFileSync(tmpPath, s3Obj.Body);
      pdfFilePath = tmpPath;
      shouldCleanup = true;
    } else {
      const uploadsDir = path.resolve(__dirname, 'uploads');
      const filename = testKey.replace(/^uploads\//i, '');
      pdfFilePath = path.resolve(uploadsDir, filename);
    }

    if (!fs.existsSync(pdfFilePath)) {
      return res.status(404).json({ error: 'File not found', path: pdfFilePath });
    }

    // Use smart analysis with OCR fallback
    const startTime = Date.now();
    const analysis = await analyzePoPdf(pdfFilePath);
    const elapsed = Date.now() - startTime;

    // Cleanup temp file for S3
    if (shouldCleanup && fs.existsSync(pdfFilePath)) {
      try { fs.unlinkSync(pdfFilePath); } catch {}
    }

    res.json({
      key: testKey,
      processingTimeMs: elapsed,
      textLength: analysis.textLength,
      textPreview: analysis.text ? analysis.text.substring(0, 1000) : '(empty)',
      detectedSupplier: analysis.supplier || '(none)',
      detectedPoNumber: analysis.poNumber || '(none)',
      fullText: analysis.text // Include full text for debugging
    });
  } catch (err) {
    res.status(500).json({ error: err.message, stack: err.stack });
  }
});

// ─── USERS ───────────────────────────────────────────────────────────────────
app.get('/users', authenticate, async (req, res) => {
  try {
    const { role, assignees, include } = req.query;

    // Assignee list helper: techs + optional extras
    if (assignees === '1') {
      const extras = (include && String(include).length ? include : ASSIGNEE_EXTRA_USERNAMES)
        .split(',')
        .map(s => s.trim())
        .filter(Boolean);

      let sql = 'SELECT id, username, role FROM users WHERE role = ?';
      const params = ['tech'];

      if (extras.length) {
        sql += ` OR username IN (${extras.map(() => '?').join(',')})`;
        params.push(...extras);
      }

      const [rows] = await db.execute(sql, params);
      return res.json(rows);
    }

    let sql = 'SELECT id, username, role FROM users';
    const params = [];
    if (role) {
      sql += ' WHERE role = ?';
      params.push(role);
    }

    const [rows] = await db.execute(sql, params);
    res.json(rows);
  } catch (err) {
    console.error('Users list error:', err);
    res.status(500).json({ error: 'Failed to fetch users.' });
  }
});

// ─── CUSTOMERS ───────────────────────────────────────────────────────────────

// GET /customers — list all customers (active by default)
app.get('/customers', authenticate, async (req, res) => {
  try {
    const { search, includeInactive } = req.query;
    let where = '(c.isActive = 1 OR c.isActive IS NULL)';
    const params = [];

    if (includeInactive === 'true') where = '1=1';

    if (search && String(search).trim()) {
      const term = `%${String(search).trim()}%`;
      where += ` AND (c.companyName LIKE ? OR c.name LIKE ? OR c.contactName LIKE ? OR c.email LIKE ? OR c.phone LIKE ?)`;
      params.push(term, term, term, term, term);
    }

    const sql = `
      SELECT c.*,
             COALESCE(wc.cnt, 0) AS woCount
        FROM customers c
        LEFT JOIN (
          SELECT customerId, COUNT(*) AS cnt FROM work_orders WHERE customerId IS NOT NULL GROUP BY customerId
        ) wc ON wc.customerId = c.id
       WHERE ${where}
       ORDER BY COALESCE(c.companyName, c.name) ASC
    `;
    const [rows] = await db.execute(sql, params);
    res.json(rows);
  } catch (err) {
    console.error('Customers list error:', err);
    res.status(500).json({ error: 'Failed to fetch customers.' });
  }
});

// GET /customers/duplicates — find potential duplicate customers (must be before :id route)
app.get('/customers/duplicates', authenticate, async (req, res) => {
  try {
    const [all] = await db.execute('SELECT id, name, companyName, contactName, phone, email, billingAddress FROM customers WHERE isActive = 1 OR isActive IS NULL ORDER BY companyName');

    const pairs = [];
    const seen = new Set();

    for (let i = 0; i < all.length; i++) {
      const a = all[i];
      const normA = normalizeCustomerName(a.companyName || a.name);
      if (!normA) continue;

      for (let j = i + 1; j < all.length; j++) {
        const b = all[j];
        const normB = normalizeCustomerName(b.companyName || b.name);
        if (!normB) continue;

        const pairKey = `${Math.min(a.id, b.id)}-${Math.max(a.id, b.id)}`;
        if (seen.has(pairKey)) continue;

        let isDupe = false;
        if (normA === normB) {
          isDupe = true;
        } else if (normA.length >= 3 && normB.length >= 3) {
          if (normA.includes(normB) || normB.includes(normA)) {
            isDupe = true;
          }
        }

        if (isDupe) {
          seen.add(pairKey);
          pairs.push({ a, b });
        }
      }
    }

    res.json(pairs);
  } catch (err) {
    console.error('Duplicates scan error:', err);
    res.status(500).json({ error: 'Failed to scan for duplicates.' });
  }
});

// GET /customers/:id — single customer with work order count
app.get('/customers/:id', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    const id = Number(req.params.id);
    const [rows] = await db.execute('SELECT * FROM customers WHERE id = ?', [id]);
    if (!rows.length) return res.status(404).json({ error: 'Customer not found.' });

    const cust = rows[0];
    // Count WOs linked by customerId OR by name match
    const [countRows] = await db.execute(
      `SELECT COUNT(*) AS cnt FROM work_orders WHERE customerId = ? OR customer = ? OR customer = ?`,
      [id, cust.companyName || '', cust.name || '']
    );
    cust.woCount = countRows[0]?.cnt || 0;

    res.json(cust);
  } catch (err) {
    console.error('Customer get error:', err);
    res.status(500).json({ error: 'Failed to fetch customer.' });
  }
});

// POST /customers — create new customer
app.post('/customers', authenticate, async (req, res) => {
  const body = coerceBody(req);
  const companyName = body.companyName || body.name;
  if (!companyName) return res.status(400).json({ error: 'companyName is required' });

  try {
    const cols = ['name', 'companyName', 'billingAddress'];
    const vals = [companyName, companyName, body.billingAddress || null];

    const optFields = ['contactName','email','phone','fax','billingCity','billingState','billingZip',
                       'siteAddress','siteCity','siteState','siteZip','notes'];
    for (const f of optFields) {
      if (body[f] !== undefined && body[f] !== null) {
        cols.push(f);
        vals.push(body[f]);
      }
    }

    const placeholders = cols.map(() => '?').join(',');
    const [r] = await db.execute(
      `INSERT INTO customers (${cols.join(',')}) VALUES (${placeholders})`,
      vals
    );

    const [[newCust]] = await db.execute('SELECT * FROM customers WHERE id = ?', [r.insertId]);
    res.status(201).json(newCust);
  } catch (err) {
    console.error('Customer create error:', err);
    res.status(500).json({ error: 'Failed to create customer.' });
  }
});

// --- Helper: normalize customer name for fuzzy comparison ---
function normalizeCustomerName(str) {
  return (str || '').toLowerCase()
    .replace(/[.,\/#!$%\^&\*;:{}=\-_`~()'"]/g, '')
    .replace(/\b(inc|llc|ltd|corp|co|company|incorporated|limited|the)\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// --- Helper: find existing customer by name (case-insensitive + fuzzy) or create one ---
async function findOrCreateCustomer(customerName, billingInfo = {}) {
  const trimmed = (customerName || '').trim();
  if (!trimmed) throw new Error('customerName is required');

  // 1. Exact match (case-insensitive)
  const [exact] = await db.execute(
    'SELECT * FROM customers WHERE LOWER(name) = LOWER(?) OR LOWER(companyName) = LOWER(?) LIMIT 1',
    [trimmed, trimmed]
  );
  if (exact.length) return exact[0];

  // 2. Fuzzy match — check if name contains or is contained by existing customer
  const [fuzzy] = await db.execute(
    'SELECT * FROM customers WHERE LOWER(companyName) LIKE LOWER(?) OR LOWER(?) LIKE CONCAT("%", LOWER(companyName), "%") LIMIT 10',
    [`%${trimmed}%`, trimmed]
  );

  if (fuzzy.length > 0) {
    const normalizedInput = normalizeCustomerName(trimmed);
    for (const match of fuzzy) {
      const normalizedMatch = normalizeCustomerName(match.companyName || match.name);
      if (normalizedInput === normalizedMatch) {
        console.log(`[findOrCreateCustomer] Fuzzy matched "${trimmed}" to existing customer #${match.id} "${match.companyName}"`);
        return match;
      }
    }
  }

  // 3. No match found — create new customer
  console.log(`[findOrCreateCustomer] No match for "${trimmed}", creating new customer`);
  const cols = ['name', 'companyName'];
  const vals = [trimmed, trimmed];
  for (const [col, val] of Object.entries(billingInfo)) {
    if (val != null && String(val).trim()) {
      cols.push(col);
      vals.push(String(val).trim());
    }
  }

  try {
    const [r] = await db.execute(
      `INSERT INTO customers (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`, vals
    );
    const [[newCust]] = await db.execute('SELECT * FROM customers WHERE id = ?', [r.insertId]);
    return newCust;
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') {
      const [retry] = await db.execute('SELECT * FROM customers WHERE LOWER(name) = LOWER(?) LIMIT 1', [trimmed]);
      if (retry.length) return retry[0];
    }
    throw err;
  }
}

// PUT /customers/:id — update customer
app.put('/customers/:id', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    const id = Number(req.params.id);
    const [[existing]] = await db.execute('SELECT id FROM customers WHERE id = ?', [id]);
    if (!existing) return res.status(404).json({ error: 'Customer not found.' });

    const body = coerceBody(req);
    const allowed = ['companyName','contactName','email','phone','fax',
                     'billingAddress','billingCity','billingState','billingZip',
                     'siteAddress','siteCity','siteState','siteZip','notes','isActive'];
    const sets = [];
    const vals = [];

    for (const f of allowed) {
      if (body[f] !== undefined) {
        sets.push(`\`${f}\` = ?`);
        vals.push(body[f]);
      }
    }

    // Keep name in sync with companyName
    if (body.companyName) {
      sets.push('`name` = ?');
      vals.push(body.companyName);
    }

    sets.push('`updatedAt` = NOW()');

    if (sets.length <= 1) return res.status(400).json({ error: 'No fields to update.' });

    vals.push(id);
    await db.execute(`UPDATE customers SET ${sets.join(', ')} WHERE id = ?`, vals);

    const [[updated]] = await db.execute('SELECT * FROM customers WHERE id = ?', [id]);
    res.json(updated);
  } catch (err) {
    console.error('Customer update error:', err);
    res.status(500).json({ error: 'Failed to update customer.' });
  }
});

// DELETE /customers/:id — soft delete
app.delete('/customers/:id', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    const id = Number(req.params.id);
    await db.execute('UPDATE customers SET isActive = 0, updatedAt = NOW() WHERE id = ?', [id]);
    res.json({ success: true });
  } catch (err) {
    console.error('Customer delete error:', err);
    res.status(500).json({ error: 'Failed to deactivate customer.' });
  }
});

// GET /customers/:id/work-orders — work orders for a customer
app.get('/customers/:id/work-orders', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    const id = Number(req.params.id);
    const [[cust]] = await db.execute('SELECT companyName, name FROM customers WHERE id = ?', [id]);
    if (!cust) return res.status(404).json({ error: 'Customer not found.' });

    const [rows] = await db.execute(
      workOrdersSelectSQL({
        whereSql: 'WHERE w.customerId = ? OR w.customer = ? OR w.customer = ?',
        orderSql: 'ORDER BY w.id DESC',
      }),
      [id, cust.companyName || '', cust.name || '']
    );
    const formatted = rows.map(r => ({
      ...r,
      status: displayStatusOrDefault(r.status),
      allPoNumbersFormatted: formatPoNumberList(r.allPoNumbers),
    }));
    res.json(formatted);
  } catch (err) {
    console.error('Customer work-orders error:', err);
    res.status(500).json({ error: 'Failed to fetch work orders for customer.' });
  }
});

// POST /customers/:targetId/merge — merge source customer into target
app.post('/customers/:targetId/merge', authenticate, requireNumericParam('targetId'), async (req, res) => {
  try {
    const targetId = Number(req.params.targetId);
    const body = coerceBody(req);
    const sourceId = Number(body.sourceId);
    if (!sourceId || sourceId === targetId) {
      return res.status(400).json({ error: 'Valid sourceId is required and must differ from targetId.' });
    }

    const [[target]] = await db.execute('SELECT * FROM customers WHERE id = ?', [targetId]);
    const [[source]] = await db.execute('SELECT * FROM customers WHERE id = ?', [sourceId]);
    if (!target) return res.status(404).json({ error: 'Target customer not found.' });
    if (!source) return res.status(404).json({ error: 'Source customer not found.' });

    // Update all foreign keys from source to target
    const [woResult] = await db.execute('UPDATE work_orders SET customerId = ? WHERE customerId = ?', [targetId, sourceId]);
    const [estResult] = await db.execute('UPDATE estimates SET customerId = ? WHERE customerId = ?', [targetId, sourceId]);
    const [invResult] = await db.execute('UPDATE invoices SET customerId = ? WHERE customerId = ?', [targetId, sourceId]);

    // Also update legacy string-based customer field on work orders
    if (source.companyName || source.name) {
      const srcName = source.companyName || source.name;
      const tgtName = target.companyName || target.name;
      await db.execute('UPDATE work_orders SET customer = ? WHERE customer = ?', [tgtName, srcName]);
    }

    // Smart merge: fill in target's empty fields with source's data
    const isEmpty = (v) => !v || !String(v).trim() || String(v).trim() === '—' || String(v).trim() === '-';
    const copyFields = ['contactName', 'phone', 'email', 'fax', 'billingAddress', 'billingCity', 'billingState', 'billingZip', 'siteAddress', 'siteCity', 'siteState', 'siteZip'];
    const sets = [];
    const vals = [];
    const fieldsFilled = [];
    for (const f of copyFields) {
      if (isEmpty(target[f]) && !isEmpty(source[f])) {
        sets.push(`\`${f}\` = ?`);
        vals.push(source[f]);
        fieldsFilled.push(f);
      }
    }
    // Append source notes to target if source has notes
    if (!isEmpty(source.notes)) {
      const combined = [target.notes, `[Merged from ${source.companyName || source.name}]: ${source.notes}`].filter(Boolean).join('\n');
      sets.push('`notes` = ?');
      vals.push(combined);
    }
    if (sets.length > 0) {
      sets.push('`updatedAt` = NOW()');
      vals.push(targetId);
      await db.execute(`UPDATE customers SET ${sets.join(', ')} WHERE id = ?`, vals);
    }
    if (fieldsFilled.length > 0) {
      console.log(`[Merge] Filled empty fields on target: ${fieldsFilled.join(', ')}`);
    }

    // Delete the source customer
    await db.execute('DELETE FROM customers WHERE id = ?', [sourceId]);

    const woCount = woResult.affectedRows || 0;
    const estCount = estResult.affectedRows || 0;
    const invCount = invResult.affectedRows || 0;
    console.log(`[Merge] Merged customer #${sourceId} "${source.companyName}" into #${targetId} "${target.companyName}", updated ${woCount} work orders, ${estCount} estimates, ${invCount} invoices`);

    res.json({
      success: true,
      merged: { sourceId, targetId },
      updated: { workOrders: woCount, estimates: estCount, invoices: invCount },
    });
  } catch (err) {
    console.error('Customer merge error:', err);
    res.status(500).json({ error: 'Failed to merge customers.' });
  }
});

// GET /customers/:id/merge-preview — preview what a merge would affect
app.get('/customers/:id/merge-preview', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    const id = Number(req.params.id);
    const [[customer]] = await db.execute('SELECT * FROM customers WHERE id = ?', [id]);
    if (!customer) return res.status(404).json({ error: 'Customer not found.' });
    const [[woCount]] = await db.execute('SELECT COUNT(*) as cnt FROM work_orders WHERE customerId = ?', [id]);
    const [[estCount]] = await db.execute('SELECT COUNT(*) as cnt FROM estimates WHERE customerId = ?', [id]);
    const [[invCount]] = await db.execute('SELECT COUNT(*) as cnt FROM invoices WHERE customerId = ?', [id]);
    res.json({
      customer,
      workOrders: woCount?.cnt || 0,
      estimates: estCount?.cnt || 0,
      invoices: invCount?.cnt || 0,
    });
  } catch (err) {
    console.error('Merge preview error:', err);
    res.status(500).json({ error: 'Failed to get merge preview.' });
  }
});

// ─── ESTIMATES ──────────────────────────────────────────────────────────────

const DEFAULT_TERMS = 'PAYMENT DUE WITHIN 30 DAYS OF INVOICE DATE. A 15% LATE FEE APPLIES AFTER 30 DAYS, PLUS 15% EVERY 15 DAYS UNTIL PAID IN FULL.';

// Upload a local file to S3 if S3_BUCKET is configured (used for generated PDFs)
async function uploadToS3IfConfigured(localFilePath, s3Key) {
  if (!S3_BUCKET) return;
  try {
    const fileBuffer = fs.readFileSync(localFilePath);
    await s3.putObject({
      Bucket: S3_BUCKET,
      Key: s3Key,
      Body: fileBuffer,
      ContentType: 'application/pdf',
    }).promise();
    console.log(`Uploaded PDF to S3: ${s3Key}`);
  } catch (err) {
    console.error(`Failed to upload PDF to S3 (${s3Key}):`, err.message);
  }
}

async function recalcEstimateTotals(estimateId) {
  const [[{ s }]] = await db.query(
    'SELECT COALESCE(SUM(amount), 0) AS s FROM estimate_line_items WHERE estimateId = ?',
    [estimateId]
  );
  const subtotal = Number(s) || 0;
  const [[est]] = await db.query('SELECT taxRate FROM estimates WHERE id = ?', [estimateId]);
  const taxRate = Number(est?.taxRate) || 0;
  const taxAmount = Math.round(subtotal * taxRate) / 100;
  const total = subtotal + taxAmount;
  await db.query(
    'UPDATE estimates SET subtotal=?, taxAmount=?, total=?, updatedAt=NOW() WHERE id=?',
    [subtotal, taxAmount, total, estimateId]
  );
}

// Format amount to $X,XXX.XX
function fmtMoney(val) {
  const n = Number(val) || 0;
  return '$' + n.toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

// --- Shared PDF generation with template config ---
async function loadTemplateConfig(templateId, docType) {
  let tplConfig = JSON.parse(JSON.stringify(DEFAULT_TEMPLATE_CONFIG));
  console.log('[PDF Gen] loadTemplateConfig called — templateId:', templateId, 'docType:', docType);
  try {
    if (templateId) {
      const [[tpl]] = await db.query('SELECT id, config FROM pdf_templates WHERE id = ? AND isActive = 1', [templateId]);
      console.log('[PDF Gen] Looked up template id=' + templateId + ' — found:', tpl ? 'YES (config length=' + (tpl.config || '').length + ')' : 'NO');
      if (tpl && tpl.config) {
        const parsed = JSON.parse(tpl.config);
        console.log('[PDF Gen] Parsed template config keys:', Object.keys(parsed));
        console.log('[PDF Gen] Template companyInfo.name:', parsed.companyInfo?.name || '(not set)');
        console.log('[PDF Gen] Template lineItems.displayMode:', parsed.lineItems?.displayMode || '(not set)');
        tplConfig = deepMerge(DEFAULT_TEMPLATE_CONFIG, parsed);
      }
    } else {
      const [[defTpl]] = await db.query(
        "SELECT id, config FROM pdf_templates WHERE isDefault = 1 AND isActive = 1 AND type IN (?, 'both') ORDER BY CASE WHEN type = ? THEN 0 ELSE 1 END LIMIT 1",
        [docType, docType]
      );
      console.log('[PDF Gen] Looked up default template — found:', defTpl ? 'YES (id=' + defTpl.id + ', config length=' + (defTpl.config || '').length + ')' : 'NO');
      if (defTpl && defTpl.config) {
        const parsed = JSON.parse(defTpl.config);
        console.log('[PDF Gen] Default template companyInfo.name:', parsed.companyInfo?.name || '(not set)');
        tplConfig = deepMerge(DEFAULT_TEMPLATE_CONFIG, parsed);
      }
    }
  } catch (e) {
    console.warn('[PDF Gen] Error loading template config, using defaults:', e.message, e.stack);
  }
  console.log('[PDF Gen] Final config companyInfo.name:', tplConfig.companyInfo?.name);
  console.log('[PDF Gen] Final config lineItems.displayMode:', tplConfig.lineItems?.displayMode);
  return tplConfig;
}

/* ════════════════════════════════════════════════════════════════
   ZONE-BASED PDF RENDERER
   Used by the rebuilt PdfTemplateBuilder. Templates store an array of
   elements per named zone. We render zones top-to-bottom, applying the
   selected font theme and color scheme. Live data values are
   substituted in for `data` elements.
   ════════════════════════════════════════════════════════════════ */

const ZONE_FONT_THEMES = {
  modern:  { body: 'Helvetica',  bold: 'Helvetica-Bold' },
  classic: { body: 'Times-Roman', bold: 'Times-Bold' },
  clean:   { body: 'Helvetica',  bold: 'Helvetica-Bold' },
};

const ZONE_COLOR_SCHEMES = {
  default: { primary: '#000000', tableHeader: '#e5e7eb', titleColor: '#000000' },
  blue:    { primary: '#1a56db', tableHeader: '#e8f0fe', titleColor: '#1a56db' },
  green:   { primary: '#166534', tableHeader: '#dcfce7', titleColor: '#166534' },
  gray:    { primary: '#374151', tableHeader: '#f3f4f6', titleColor: '#374151' },
  navy:    { primary: '#1e3a5f', tableHeader: '#dbeafe', titleColor: '#1e3a5f' },
  custom:  { primary: '#000000', tableHeader: '#e5e7eb', titleColor: '#000000' },
};

function generateZonePdf(data, lineItems, cfg, docType) {
  return new Promise((resolve, reject) => {
    try {
      const PAGE_W = 612;
      const PAGE_H = 792;
      const MARGIN_X = 50;
      const MARGIN_TOP = 40;
      const MARGIN_BOTTOM = 40;
      const COL_GAP = 20;
      const CONTENT_W = PAGE_W - MARGIN_X * 2;
      const COL_W = (CONTENT_W - COL_GAP) / 2;

      const doc = new PDFDocument({ size: 'LETTER', margins: { top: MARGIN_TOP, bottom: MARGIN_BOTTOM, left: MARGIN_X, right: MARGIN_X } });
      const chunks = [];
      doc.on('data', (c) => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      const theme = ZONE_FONT_THEMES[cfg.fontTheme] || ZONE_FONT_THEMES.modern;
      const baseScheme = ZONE_COLOR_SCHEMES[cfg.colorScheme] || ZONE_COLOR_SCHEMES.default;
      const scheme = cfg.colorScheme === 'custom' && cfg.customColors
        ? { ...baseScheme, primary: cfg.customColors.primary || baseScheme.primary, titleColor: cfg.customColors.primary || baseScheme.titleColor }
        : baseScheme;

      const zones = cfg.zones || {};
      const isInvoice = docType === 'invoice';

      // ───── data lookup ─────
      const fmtMoneyZ = (v) => '$' + (Number(v) || 0).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
      const fmtDate = (d) => {
        if (!d) return new Date().toLocaleDateString('en-US', { month: 'numeric', day: 'numeric', year: 'numeric' });
        return new Date(d).toLocaleDateString('en-US', { month: 'numeric', day: 'numeric', year: 'numeric' });
      };

      const billToBlock = () => {
        const out = [];
        const name = (data.companyName || data.custName || '').toUpperCase();
        if (name) out.push(name);
        const addr = (data.effectiveBillingAddress || data.billingAddress || '').trim();
        if (addr) out.push(addr.toUpperCase());
        const csz = [data.effectiveBillingCity || data.billingCity, data.effectiveBillingState || data.billingState].filter(Boolean).join(', ');
        const zip = data.effectiveBillingZip || data.billingZip;
        const cszLine = (csz + (zip ? ' ' + zip : '')).trim();
        if (cszLine) out.push(cszLine.toUpperCase());
        if (data.custPhone) out.push(data.custPhone);
        return out.join('\n');
      };

      const shipToBlock = () => {
        const out = [];
        if (isInvoice) {
          if (data.projectName) out.push(String(data.projectName).toUpperCase());
          if (data.shipToAddress) out.push(String(data.shipToAddress).toUpperCase());
          const csz = [data.shipToCity, data.shipToState].filter(Boolean).join(' ');
          if (csz || data.shipToZip) out.push(((csz || '') + (data.shipToZip ? ' ' + data.shipToZip : '')).toUpperCase());
        } else {
          if (data.projectName) out.push(String(data.projectName).toUpperCase());
          if (data.projectAddress) out.push(String(data.projectAddress).toUpperCase());
          const csz = [data.projectCity, data.projectState].filter(Boolean).join(' ');
          if (csz || data.projectZip) out.push(((csz || '') + (data.projectZip ? ' ' + data.projectZip : '')).toUpperCase());
        }
        return out.join('\n');
      };

      const dataValue = (key) => {
        switch (key) {
          case 'companyName':    return 'First Class Glass & Mirror, Inc.';
          case 'companyAddress': return '1513 Industrial Drive\nItasca, IL 60143';
          case 'companyPhoneFax':return 'Phone: 630-250-9777\nFax: 630-250-9727';
          case 'companyEmail':   return 'office@firstclassglass.com';
          case 'documentTitle':  return isInvoice ? 'INVOICE' : 'ESTIMATE';
          case 'documentNumber': return String(isInvoice ? (data.invoiceNumber || '') : (data.id || data.estimateNumber || ''));
          case 'date':           return fmtDate(data.issueDate);
          case 'dueDate':        return fmtDate(data.expirationDate || data.dueDate);
          case 'poNumber':       return String(data.poNumber || '');
          case 'billToBlock':    return billToBlock();
          case 'shipToBlock':    return shipToBlock();
          case 'paymentTerms':   return String(data.terms || '');
          case 'notes':          return String(data.notes || '');
          default: return '';
        }
      };

      const totals = {
        subtotal: Number(data.subtotal || data.total || 0),
        tax:      Number(data.taxAmount || 0),
        total:    Number(data.total || 0),
        balance:  Number(data.balance ?? data.total ?? 0),
      };

      // ───── element renderer ─────
      // Returns the height (in pt) consumed by this element.
      const renderElement = (el, x, y, w) => {
        const padTop = el.paddingTop ?? 4;
        const padBot = el.paddingBottom ?? 4;
        const fontSize = el.fontSize || 10;
        const fontName = el.bold ? theme.bold : theme.body;
        const align = el.align || 'left';
        const color = el.color || '#000000';

        let drawn = 0;

        if (el.type === 'text') {
          doc.font(fontName).fontSize(fontSize).fillColor(color);
          const txt = el.text || '';
          const h = doc.heightOfString(txt, { width: w, align });
          doc.text(txt, x, y + padTop, { width: w, align });
          drawn = h;
        } else if (el.type === 'data') {
          let val = dataValue(el.dataKey);
          if (el.dataKey === 'documentTitle') {
            doc.font(theme.bold).fontSize(Math.max(fontSize, 18)).fillColor(scheme.titleColor);
            const h = doc.heightOfString(val, { width: w, align });
            doc.text(val, x, y + padTop, { width: w, align });
            drawn = h;
          } else {
            let labelH = 0;
            if (el.showLabel && el.label) {
              doc.font(theme.bold).fontSize(Math.max(7, fontSize - 2)).fillColor(scheme.primary);
              const lh = doc.heightOfString(String(el.label).toUpperCase(), { width: w, align });
              doc.text(String(el.label).toUpperCase(), x, y + padTop, { width: w, align });
              labelH = lh + 1;
            }
            doc.font(fontName).fontSize(fontSize).fillColor(color);
            const h = doc.heightOfString(val, { width: w, align });
            doc.text(val, x, y + padTop + labelH, { width: w, align });
            drawn = labelH + h;
          }
        } else if (el.type === 'logo' || el.type === 'image') {
          const logoPath = path.resolve(__dirname, 'assets', 'logo.png');
          if (fs.existsSync(logoPath)) {
            const iw = el.width || 90;
            const ih = el.height || 90;
            let ix = x;
            if (align === 'center') ix = x + (w - iw) / 2;
            if (align === 'right')  ix = x + (w - iw);
            try { doc.image(logoPath, ix, y + padTop, { width: iw, height: ih }); } catch (e) {}
            drawn = ih;
          }
        } else if (el.type === 'divider') {
          const yy = y + padTop + 1;
          doc.lineWidth(el.thickness || 1).strokeColor(el.color || '#000000');
          doc.moveTo(x, yy).lineTo(x + w, yy).stroke();
          doc.strokeColor('#000000').lineWidth(0.75);
          drawn = (el.thickness || 1) + 2;
        } else if (el.type === 'colorBar') {
          const t = el.thickness || 8;
          doc.save();
          doc.rect(x, y + padTop, w, t).fill(el.color || scheme.primary);
          doc.restore();
          drawn = t;
        } else if (el.type === 'borderBox') {
          const h = el.height || 60;
          doc.lineWidth(el.borderWidth || 1).strokeColor(el.borderColor || '#000000');
          doc.rect(x, y + padTop, w, h).stroke();
          doc.strokeColor('#000000').lineWidth(0.75);
          drawn = h;
        } else if (el.type === 'spacer') {
          drawn = el.height || 12;
        } else if (el.type === 'signature') {
          const lineY = y + padTop + 18;
          doc.lineWidth(0.75).strokeColor('#000000');
          doc.moveTo(x, lineY).lineTo(x + Math.min(w, 240), lineY).stroke();
          doc.font(theme.body).fontSize(fontSize || 9).fillColor('#000000');
          doc.text(el.signatureLabel || 'Authorized Signature', x, lineY + 4, { width: w });
          drawn = 30;
        } else if (el.type === 'totals') {
          const lines = [];
          if (el.totalsKind === 'subtotal' || el.totalsKind === 'block') lines.push(['Subtotal', totals.subtotal]);
          if (el.totalsKind === 'tax'      || el.totalsKind === 'block') lines.push(['Tax',      totals.tax]);
          if (el.totalsKind === 'total'    || el.totalsKind === 'block') lines.push(['Total',    totals.total]);
          if (el.totalsKind === 'balance') lines.push(['Balance Due', totals.balance]);
          doc.font(fontName).fontSize(fontSize).fillColor(color);
          let yy = y + padTop;
          for (const [k, v] of lines) {
            doc.text(k, x, yy, { width: w / 2 });
            doc.text(fmtMoneyZ(v), x + w / 2, yy, { width: w / 2, align: 'right' });
            yy += fontSize + 4;
          }
          drawn = yy - (y + padTop);
        } else if (el.type === 'table') {
          const cols = el.columns || { qty: true, description: true, amount: true };
          const labels = el.columnLabels || {};
          const colList = [];
          if (cols.qty)         colList.push({ key: 'qty',         label: labels.qty || 'QTY',                 width: 50,  align: 'center' });
          if (cols.description) colList.push({ key: 'description', label: labels.description || 'DESCRIPTION', width: null, align: 'left' });
          if (cols.unitPrice)   colList.push({ key: 'unitPrice',   label: labels.unitPrice || 'UNIT PRICE',    width: 75,  align: 'right' });
          if (cols.amount)      colList.push({ key: 'amount',      label: labels.amount || 'AMOUNT',           width: 75,  align: 'right' });

          const fixedW = colList.reduce((s, c) => s + (c.width || 0), 0);
          const flexCols = colList.filter((c) => c.width == null);
          const flexW = Math.max(80, w - fixedW);
          flexCols.forEach((c) => { c.width = flexW / flexCols.length; });

          const headerH = 18;
          const headerBg = el.headerBgColor || scheme.tableHeader;
          let cx = x;
          doc.save();
          doc.rect(x, y + padTop, w, headerH).fill(headerBg);
          doc.restore();
          if (el.showBorders !== false) {
            doc.lineWidth(0.75).strokeColor('#000000');
            doc.rect(x, y + padTop, w, headerH).stroke();
          }
          doc.font(theme.bold).fontSize(8).fillColor('#000000');
          for (const c of colList) {
            doc.text(c.label, cx + 4, y + padTop + 5, { width: c.width - 8, align: c.align });
            cx += c.width;
          }

          let ry = y + padTop + headerH;
          doc.font(theme.body).fontSize(9).fillColor(color);
          (lineItems || []).forEach((row, i) => {
            const desc = String(row.description || '').toUpperCase();
            const descCol = colList.find((c) => c.key === 'description');
            const descW = descCol ? descCol.width - 8 : w - 8;
            const rowH = Math.max(16, doc.heightOfString(desc, { width: descW }) + 6);
            if (el.altRowColor && i % 2 === 1) {
              doc.save();
              doc.rect(x, ry, w, rowH).fill('#f9fafb');
              doc.restore();
            }
            if (el.showBorders !== false) {
              doc.lineWidth(0.5).strokeColor('#e5e7eb');
              doc.rect(x, ry, w, rowH).stroke();
            }
            let ccx = x;
            doc.fillColor(color).font(theme.body).fontSize(9);
            for (const c of colList) {
              let val = '';
              if (c.key === 'qty')         val = row.qty != null ? String(row.qty) : (row.quantity != null ? String(row.quantity) : '');
              else if (c.key === 'description') val = desc;
              else if (c.key === 'unitPrice')   val = row.unitPrice != null ? fmtMoneyZ(row.unitPrice) : '';
              else if (c.key === 'amount')      val = fmtMoneyZ(row.amount || 0);
              doc.text(val, ccx + 4, ry + 3, { width: c.width - 8, align: c.align });
              ccx += c.width;
            }
            ry += rowH;
          });
          drawn = ry - (y + padTop);
        }

        doc.fillColor('#000000');
        return padTop + drawn + padBot;
      };

      // ───── render zone(s) at given x/y/width — return new y ─────
      const renderZone = (zoneId, x, y, w) => {
        const list = zones[zoneId] || [];
        let yy = y;
        for (const el of list) {
          const h = renderElement(el, x, yy, w);
          yy += h;
        }
        return yy;
      };

      // ───── lay out the document top to bottom ─────
      let y = MARGIN_TOP;

      // Header row — left/right columns share the same starting y, advance to max
      const leftEnd  = renderZone('header-left',  MARGIN_X,                          y, COL_W);
      const rightEnd = renderZone('header-right', MARGIN_X + COL_W + COL_GAP,        y, COL_W);
      y = Math.max(leftEnd, rightEnd) + 12;

      // Bill-to / ship-to row
      const billEnd = renderZone('bill-to', MARGIN_X,                       y, COL_W);
      const shipEnd = renderZone('ship-to', MARGIN_X + COL_W + COL_GAP,     y, COL_W);
      y = Math.max(billEnd, shipEnd) + 12;

      // Line items — full width
      y = renderZone('line-items', MARGIN_X, y, CONTENT_W) + 8;

      // Totals — right-aligned column
      const TOTAL_W = 240;
      y = renderZone('totals', MARGIN_X + CONTENT_W - TOTAL_W, y, TOTAL_W) + 8;

      // Footer — full width
      renderZone('footer', MARGIN_X, y, CONTENT_W);

      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

function generatePdfWithConfig(data, lineItems, cfg, docType) {
  // ─── New zone-based templates (QuickBooks-style designer) ───
  // Templates created in the rebuilt PdfTemplateBuilder are saved with
  // `layoutMode: "zones"`. They are rendered by a separate top-to-bottom
  // zone renderer. Legacy free-form templates fall through to the
  // original absolute-coordinate code path below.
  if (cfg && cfg.layoutMode === 'zones' && cfg.zones) {
    return generateZonePdf(data, lineItems, cfg, docType);
  }

  // ============ TEMPORARY DEBUG LOGGING ============
  console.log('============ PDF GENERATION DEBUG START ============');
  console.log('FULL CONFIG:', JSON.stringify(cfg, null, 2));
  console.log('CONFIG KEYS:', Object.keys(cfg));
  console.log('COMPANY INFO:', JSON.stringify({
    readingFrom: cfg.companyInfo ? 'cfg.companyInfo' : cfg.companyHeader ? 'cfg.companyHeader' : 'NEITHER',
    name: cfg.companyInfo?.name || cfg.companyHeader?.companyName || 'FALLBACK',
    x: cfg.companyInfo?.x ?? cfg.companyHeader?.x ?? 'NOT SET',
    y: cfg.companyInfo?.y ?? cfg.companyHeader?.y ?? 'NOT SET',
    width: cfg.companyInfo?.width ?? cfg.companyHeader?.width ?? 'NOT SET',
    height: cfg.companyInfo?.height ?? cfg.companyHeader?.height ?? 'NOT SET',
  }));
  console.log('LOGO:', JSON.stringify({
    x: cfg.logo?.x ?? 'NOT SET', y: cfg.logo?.y ?? 'NOT SET',
    width: cfg.logo?.width ?? 'NOT SET', height: cfg.logo?.height ?? 'NOT SET',
  }));
  console.log('TITLE:', JSON.stringify({
    fromTitle: { x: cfg.title?.x, y: cfg.title?.y, width: cfg.title?.width, fontSize: cfg.title?.fontSize, align: cfg.title?.align },
    fromDocTitle: { x: cfg.documentTitle?.x, y: cfg.documentTitle?.y, fontSize: cfg.documentTitle?.fontSize },
  }));
  console.log('DATE BOX:', JSON.stringify(cfg.dateBox));
  console.log('BILL TO:', JSON.stringify(cfg.billTo));
  console.log('PROJECT BOX:', JSON.stringify(cfg.projectBox));
  console.log('PO NUMBER:', JSON.stringify(cfg.poNumber));
  console.log('LINE ITEMS:', JSON.stringify(cfg.lineItems));
  console.log('FOOTER:', JSON.stringify(cfg.footer));
  console.log('============ PDF GENERATION DEBUG END ============');
  // ============ END DEBUG LOGGING ============

  const logoPath = path.resolve(__dirname, 'assets', 'logo.png');
  const hasLogo = fs.existsSync(logoPath);

  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: cfg.pageSize || 'LETTER',
      margins: {
        top: cfg.margins?.top ?? 40,
        bottom: cfg.margins?.bottom ?? 40,
        left: cfg.margins?.left ?? 50,
        right: cfg.margins?.right ?? 50
      }
    });
    const chunks = [];
    doc.on('data', c => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const U = s => (s || '').toUpperCase();
    const fmtMoney = v => '$' + (Number(v) || 0).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    // Template builder canvas is 612×792 (same as PDF Letter), so no scaling needed
    const pageW = 612;
    const pageH = cfg.pageSize === 'LEGAL' ? 1008 : 792;
    const stroke = 0.75;
    const bodyFont = cfg.fonts?.body || 'Helvetica';
    const boldFont = cfg.fonts?.bold || 'Helvetica-Bold';
    const textColor = cfg.colors?.text || '#000000';

    // ═══════════════════════════════════════════════════════════════
    // All positions come from cfg (template config) — absolute coords
    // ═══════════════════════════════════════════════════════════════

    // --- COMPANY INFO — use cfg.companyInfo.x, y, width ---
    if (cfg.companyInfo?.show !== false) {
      const ciX = cfg.companyInfo?.x ?? 50;
      const ciY = cfg.companyInfo?.y ?? 40;
      const ciW = cfg.companyInfo?.width ?? 220;
      doc.font(boldFont).fontSize(cfg.companyInfo?.fontSize || 11).fillColor(textColor);
      doc.text(cfg.companyInfo?.name || 'First Class Glass & Mirror, Inc.', ciX, ciY, { width: ciW });
      doc.font(bodyFont).fontSize(cfg.companyInfo?.linesFontSize || 9);
      doc.text(cfg.companyInfo?.line1 || '1513 Industrial Drive', ciX, ciY + 14, { width: ciW });
      doc.text(cfg.companyInfo?.line2 || 'Itasca, IL. 60143', ciX, ciY + 25, { width: ciW });
      doc.text(cfg.companyInfo?.phone || '630-250-9777', ciX, ciY + 36, { width: ciW });
      doc.text(cfg.companyInfo?.fax || '630-250-9727', ciX, ciY + 47, { width: ciW });
    }

    // --- LOGO — use cfg.logo.x, y, width, height ---
    if (cfg.logo?.show !== false && hasLogo) {
      doc.image(logoPath, cfg.logo?.x ?? 260, cfg.logo?.y ?? 40, {
        width: cfg.logo?.width ?? 72,
        height: cfg.logo?.height ?? 72
      });
    }

    // --- TITLE — use cfg.title.x, y, width ---
    if (cfg.title?.show !== false) {
      const ttX = cfg.title?.x ?? 400;
      const ttY = cfg.title?.y ?? 40;
      const ttW = cfg.title?.width ?? 162;
      doc.font(boldFont).fontSize(cfg.title?.fontSize || 22).fillColor(textColor);
      const titleText = docType === 'invoice' ? 'Invoice' : 'Estimate';
      doc.text(titleText, ttX, ttY, { width: ttW, align: cfg.title?.textAlign || cfg.title?.align || 'right' });
    }

    // --- DATE BOX — use cfg.dateBox.x, y, width, height ---
    if (cfg.dateBox?.show !== false) {
      const dbX = cfg.dateBox?.x ?? 400;
      const dbY = cfg.dateBox?.y ?? 90;
      const dbW = cfg.dateBox?.width ?? 162;
      const isInvoice = docType === 'invoice';
      const issueDateStr = data.issueDate
        ? new Date(data.issueDate).toLocaleDateString('en-US', { month: 'numeric', day: 'numeric', year: 'numeric' })
        : new Date().toLocaleDateString('en-US', { month: 'numeric', day: 'numeric', year: 'numeric' });

      if (isInvoice) {
        const dateColW = Math.floor(dbW / 2);
        const invColW = dbW - dateColW;
        const dbH = 16;
        doc.lineWidth(stroke);
        doc.rect(dbX, dbY, dateColW, dbH).stroke();
        doc.rect(dbX + dateColW, dbY, invColW, dbH).stroke();
        doc.font(boldFont).fontSize(7).fillColor(textColor);
        doc.text('DATE', dbX + 4, dbY + 4, { width: dateColW - 8, align: 'center' });
        doc.text('INVOICE #', dbX + dateColW + 4, dbY + 4, { width: invColW - 8, align: 'center' });
        doc.rect(dbX, dbY + dbH, dateColW, dbH).stroke();
        doc.rect(dbX + dateColW, dbY + dbH, invColW, dbH).stroke();
        doc.font(bodyFont).fontSize(8);
        doc.text(issueDateStr, dbX + 4, dbY + dbH + 4, { width: dateColW - 8, align: 'center' });
        doc.text(String(data.invoiceNumber || ''), dbX + dateColW + 4, dbY + dbH + 4, { width: invColW - 8, align: 'center' });
      } else {
        const dbH = 16;
        doc.lineWidth(stroke);
        doc.rect(dbX, dbY, dbW, dbH).stroke();
        doc.font(boldFont).fontSize(7).fillColor(textColor);
        doc.text('DATE', dbX + 4, dbY + 4, { width: dbW - 8, align: 'center' });
        doc.rect(dbX, dbY + dbH, dbW, dbH).stroke();
        doc.font(bodyFont).fontSize(8);
        doc.text(issueDateStr, dbX + 4, dbY + dbH + 4, { width: dbW - 8, align: 'center' });
      }
    }

    // --- BILL TO — use cfg.billTo.x, y, width, height ---
    const billToShow = cfg.billTo?.show !== false;
    const projShow = cfg.projectBox?.show !== false;
    if (billToShow || projShow) {
      // Gather bill-to data
      const custName = U(data.companyName || data.custName || '');
      const billLines = [];
      if (custName) billLines.push(custName);
      const rawAddr = (data.billingAddress || '').trim();
      const bCity = (data.billingCity || '').trim();
      const bState = (data.billingState || '').trim();
      const bZip = (data.billingZip || '').trim();
      const cityStateZip = [bCity, bState].filter(Boolean).join(', ') + (bZip ? ' ' + bZip : '');
      if (rawAddr) {
        // Split address on newlines or commas to prevent text stacking/overlap
        const addrParts = rawAddr.split(/[\n\r]+|,\s*/).map(s => s.trim()).filter(Boolean);
        const addrUpper = rawAddr.toUpperCase();
        const hasCityZipInAddr = cityStateZip && bCity && addrUpper.includes(bCity.toUpperCase()) && bZip && addrUpper.includes(bZip);
        for (const part of addrParts) billLines.push(U(part));
        if (!hasCityZipInAddr && cityStateZip) billLines.push(U(cityStateZip));
      } else if (cityStateZip) {
        billLines.push(U(cityStateZip));
      }
      if (data.custPhone) billLines.push(data.custPhone);
      if (data.custFax) billLines.push('FAX# ' + data.custFax);

      // Gather project/ship-to data
      const projLabel = docType === 'invoice'
        ? (cfg.projectBox?.invoiceLabel || 'SHIP TO')
        : (cfg.projectBox?.estimateLabel || 'PROJECT NAME/ADDRESS');
      const projLines = [];
      if (docType === 'invoice') {
        if (data.projectName) projLines.push(U(data.projectName));
        if (data.shipToAddress) projLines.push(U(data.shipToAddress));
        const shipCSZ = [data.shipToCity, data.shipToState].filter(Boolean).join(' ') + (data.shipToZip ? ' ' + data.shipToZip : '');
        if (shipCSZ.trim()) projLines.push(U(shipCSZ));
      } else {
        if (data.projectName) projLines.push(U(data.projectName));
        if (data.projectAddress) projLines.push(U(data.projectAddress));
        const projCSZ = [data.projectCity, data.projectState].filter(Boolean).join(' ') + (data.projectZip ? ' ' + data.projectZip : '');
        if (projCSZ.trim()) projLines.push(U(projCSZ));
      }

      const lineH = 12;
      const hdrH = 15;

      // Bill To — absolute position from config
      if (billToShow) {
        const btX = cfg.billTo?.x ?? 50;
        const btY = cfg.billTo?.y ?? 155;
        const btW = cfg.billTo?.width ?? 245;
        const cfgH = cfg.billTo?.height ?? 90;
        // Ensure box is tall enough for all content lines
        const contentH = hdrH + 3 + billLines.length * lineH + 4;
        const btH = Math.max(cfgH, contentH);
        doc.lineWidth(stroke);
        doc.rect(btX, btY, btW, btH).stroke();
        doc.font(boldFont).fontSize(7).fillColor(textColor);
        doc.text(cfg.billTo?.label || 'BILL TO', btX + 4, btY + 4);
        doc.moveTo(btX, btY + hdrH).lineTo(btX + btW, btY + hdrH).lineWidth(0.5).stroke();
        doc.font(bodyFont).fontSize(8);
        let bY = btY + hdrH + 3;
        for (const line of billLines) {
          doc.text(line, btX + 4, bY, { width: btW - 8, lineBreak: false, ellipsis: true });
          bY += lineH;
        }
      }

      // Project Box — absolute position from config
      if (projShow) {
        const pbX = cfg.projectBox?.x ?? 305;
        const pbY = cfg.projectBox?.y ?? 155;
        const pbW = cfg.projectBox?.width ?? 257;
        const pbH = cfg.projectBox?.height ?? 90;
        doc.lineWidth(stroke);
        doc.rect(pbX, pbY, pbW, pbH).stroke();
        doc.font(boldFont).fontSize(7).fillColor(textColor);
        doc.text(projLabel, pbX + 4, pbY + 4);
        doc.moveTo(pbX, pbY + hdrH).lineTo(pbX + pbW, pbY + hdrH).lineWidth(0.5).stroke();
        doc.font(bodyFont).fontSize(8);
        let pY = pbY + hdrH + 3;
        for (const line of projLines) { doc.text(line, pbX + 4, pY, { width: pbW - 8 }); pY += lineH; }
      }

      // --- P.O. NUMBER — absolute position from config ---
      if (cfg.poNumber?.show !== false && data.poNumber) {
        const poX = cfg.poNumber?.x ?? 400;
        const poY = cfg.poNumber?.y ?? 255;
        const poW = cfg.poNumber?.width ?? 162;
        const poH = cfg.poNumber?.height ?? 35;
        doc.lineWidth(stroke);
        doc.rect(poX, poY, poW, poH).stroke();
        doc.font(boldFont).fontSize(7).fillColor(textColor);
        doc.text(cfg.poNumber?.label || 'P.O. No.', poX + 4, poY + 4);
        doc.moveTo(poX, poY + hdrH).lineTo(poX + poW, poY + hdrH).lineWidth(0.5).stroke();
        doc.font(bodyFont).fontSize(8);
        doc.text(U(data.poNumber), poX + 4, poY + hdrH + 3, { width: poW - 8 });
      }
    }

    // --- LINE ITEMS TABLE — use cfg.lineItems.x, y, width ---
    const displayMode = cfg.lineItems?.displayMode || 'detailed';
    if (cfg.lineItems?.show !== false) {
      const liX = cfg.lineItems?.x ?? 50;
      const liY = cfg.lineItems?.y ?? 300;
      const liW = cfg.lineItems?.width ?? 512;
      const tableTop = liY;
      const colEnd = liX + liW;
      const footerH = cfg.footer?.height || 52;
      const footerGap = 8;
      const bottomLimit = pageH - (cfg.margins?.bottom ?? 40);
      const maxTableBottom = bottomLimit - footerH - footerGap;
      const bodyFontSize = cfg.lineItems?.bodyFontSize || 8;
      let rowY = tableTop;

      if (displayMode === 'bid') {
        const bidLabel = cfg.lineItems?.bidDescriptionLabel || 'Scope of Work';
        doc.font(boldFont).fontSize(cfg.lineItems?.headerFontSize || 9).fillColor(textColor);
        doc.text(bidLabel + ':', liX, tableTop);
        rowY = tableTop + 16;
        let bidDesc = lineItems.map(item => U(item.description || '')).filter(Boolean).join(', ');
        if (data.notes && data.notes.trim()) {
          bidDesc += (bidDesc ? '\n\n' : '') + U(data.notes.trim());
        }
        doc.font(bodyFont).fontSize(bodyFontSize);
        const descH = doc.heightOfString(bidDesc, { width: liW - 8 });
        doc.text(bidDesc, liX, rowY, { width: liW });
        rowY += descH + 14;
        const totalStr = fmtMoney(data.total);
        doc.font(boldFont).fontSize(cfg.footer?.totalAmountFontSize || 12).fillColor(textColor);
        doc.text('TOTAL: ' + totalStr, liX, rowY, { width: liW, align: 'right' });
        rowY += 20;
      } else if (displayMode === 'summary') {
        const tHeaderH = 18;
        const headerBg = cfg.lineItems?.headerBgColor || cfg.colors?.headerBg || '#E0E0E0';
        const headers = docType === 'invoice'
          ? (cfg.lineItems?.invoiceHeaders || { description: 'DESCRIPTION' })
          : (cfg.lineItems?.estimateHeaders || { description: 'DESCRIPTION' });

        // Build items including notes
        const summaryItems = [...lineItems];
        if (data.notes && data.notes.trim()) {
          summaryItems.push({ description: data.notes.trim() });
        }

        doc.font(bodyFont).fontSize(bodyFontSize);
        const itemHeights = summaryItems.map(item => {
          const desc = U(item.description || '');
          const descH = doc.heightOfString(desc, { width: liW - 8 });
          return Math.max(descH + 6, 16);
        });
        doc.lineWidth(stroke);
        doc.save();
        doc.rect(liX, tableTop, liW, tHeaderH).fill(headerBg);
        doc.restore();
        doc.rect(liX, tableTop, liW, tHeaderH).stroke();
        doc.font(boldFont).fontSize(cfg.lineItems?.headerFontSize || 7).fillColor(textColor);
        doc.text(headers.description || 'DESCRIPTION', liX + 4, tableTop + 5);
        rowY = tableTop + tHeaderH;
        doc.font(bodyFont).fontSize(bodyFontSize);
        for (let i = 0; i < summaryItems.length; i++) {
          const item = summaryItems[i];
          const cellH = Math.max(itemHeights[i], 14);
          doc.lineWidth(0.5);
          doc.rect(liX, rowY, liW, cellH).stroke();
          doc.text(U(item.description || ''), liX + 4, rowY + 3, { width: liW - 8 });
          rowY += cellH;
        }
      } else {
        // ── DETAILED MODE ──
        const qtyW = cfg.lineItems?.qtyColumnWidth || 50;
        const totalW = cfg.lineItems?.totalColumnWidth || 75;
        const colQty = liX;
        const colDesc = liX + qtyW;
        const colTotal = liX + liW - totalW;
        const tHeaderH = 18;

        // Build items list including notes as a final row if present
        const allItems = [...lineItems];
        if (data.notes && data.notes.trim()) {
          allItems.push({ description: data.notes.trim(), quantity: null, amount: 0, _isNote: true });
        }

        doc.font(bodyFont).fontSize(bodyFontSize);
        const itemHeights = allItems.map(item => {
          const desc = U(item.description || '');
          const descH = doc.heightOfString(desc, { width: colTotal - colDesc - 8 });
          return Math.max(descH + 6, 16);
        });
        const totalItemsH = itemHeights.reduce((s, h) => s + h, 0);
        const neededH = tHeaderH + totalItemsH;
        const availH = maxTableBottom - tableTop;

        let scale = 1;
        if (neededH > availH && totalItemsH > 0) {
          const targetItemsH = availH - tHeaderH;
          scale = Math.max(targetItemsH / totalItemsH, 0.6);
        }

        const headerBg = cfg.lineItems?.headerBgColor || cfg.colors?.headerBg || '#E0E0E0';
        doc.lineWidth(stroke);
        doc.save();
        doc.rect(colQty, tableTop, colEnd - colQty, tHeaderH).fill(headerBg);
        doc.restore();
        doc.rect(colQty, tableTop, colEnd - colQty, tHeaderH).stroke();
        doc.moveTo(colDesc, tableTop).lineTo(colDesc, tableTop + tHeaderH).stroke();
        doc.moveTo(colTotal, tableTop).lineTo(colTotal, tableTop + tHeaderH).stroke();

        const headers = docType === 'invoice'
          ? (cfg.lineItems?.invoiceHeaders || { qty: 'QUANTITY', description: 'DESCRIPTION', total: 'AMOUNT' })
          : (cfg.lineItems?.estimateHeaders || { qty: 'Qty', description: 'DESCRIPTION', total: 'TOTAL' });

        doc.font(boldFont).fontSize(cfg.lineItems?.headerFontSize || 7).fillColor(textColor);
        doc.text(headers.qty, colQty + 2, tableTop + 5, { width: colDesc - colQty - 4, align: 'center' });
        doc.text(headers.description, colDesc + 4, tableTop + 5);
        doc.text(headers.total, colTotal + 4, tableTop + 5, { width: colEnd - colTotal - 8, align: 'right' });

        rowY = tableTop + tHeaderH;
        doc.font(bodyFont).fontSize(bodyFontSize);
        for (let i = 0; i < allItems.length; i++) {
          const item = allItems[i];
          const cellH = Math.max(itemHeights[i] * scale, 14);
          const desc = U(item.description || '');

          doc.lineWidth(0.5);
          doc.rect(colQty, rowY, colDesc - colQty, cellH).stroke();
          doc.rect(colDesc, rowY, colTotal - colDesc, cellH).stroke();
          doc.rect(colTotal, rowY, colEnd - colTotal, cellH).stroke();

          if (item.quantity != null && Number(item.quantity) > 0) {
            const qtyStr = Number(item.quantity) === Math.floor(Number(item.quantity))
              ? String(Math.floor(Number(item.quantity)))
              : Number(item.quantity).toFixed(2);
            doc.text(qtyStr, colQty + 2, rowY + 3, { width: colDesc - colQty - 4, align: 'center' });
          }
          doc.text(desc, colDesc + 4, rowY + 3, { width: colTotal - colDesc - 8 });
          const amt = Number(item.amount) || 0;
          if (amt > 0) {
            doc.text(amt.toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ','), colTotal + 4, rowY + 3, { width: colEnd - colTotal - 8, align: 'right' });
          }
          rowY += cellH;
        }
      }

      // --- FOOTER — use cfg.footer.x, y, width, height ---
      if (cfg.footer?.show !== false) {
        const ftX = cfg.footer?.x ?? 50;
        const ftW = cfg.footer?.width ?? 512;
        // Footer y: use config position, but push down if line items extend past it
        const ftY = Math.max(cfg.footer?.y ?? 700, rowY + footerGap);
        const ftH = cfg.footer?.height || 52;
        const totalAmountW = cfg.footer?.totalAmountWidth || 100;
        const totalLabelW = cfg.footer?.totalLabelWidth || 60;
        const termsColW = ftW - totalLabelW - totalAmountW;
        const totalLabelX = ftX + termsColW;
        const totalAmountX = totalLabelX + totalLabelW;

        // Terms text: prefer template config termsText, fall back to data.terms
        const termsFontSize = cfg.footer?.termsFontSize || 8;
        const termsBold = cfg.footer?.termsBold || false;
        const termsAlign = cfg.footer?.termsAlign || 'left';
        const termsFont = termsBold ? boldFont : bodyFont;

        if (displayMode === 'bid') {
          if (cfg.footer?.showTerms !== false) {
            const termsText = (cfg.footer?.termsText || data.terms || '').toUpperCase();
            if (termsText) {
              doc.lineWidth(stroke);
              doc.rect(ftX, ftY, ftW, ftH).stroke();
              doc.font(termsFont).fontSize(termsFontSize).fillColor(textColor);
              doc.text(termsText, ftX + 4, ftY + 5, { width: ftW - 8, lineGap: 1.5, align: termsAlign });
            }
          }
        } else {
          doc.lineWidth(stroke);
          doc.rect(ftX, ftY, termsColW, ftH).stroke();
          doc.rect(totalLabelX, ftY, totalLabelW, ftH).stroke();
          doc.rect(totalAmountX, ftY, totalAmountW, ftH).stroke();

          if (cfg.footer?.showTerms !== false) {
            const termsText = (cfg.footer?.termsText || data.terms || '').toUpperCase();
            if (termsText) {
              doc.font(termsFont).fontSize(termsFontSize).fillColor(textColor);
              doc.text(termsText, ftX + 4, ftY + 5, { width: termsColW - 8, lineGap: 1.5, align: termsAlign });
            }
          }

          const totalStr = fmtMoney(data.total);
          doc.font(boldFont).fontSize(cfg.footer?.totalFontSize || 10).fillColor(textColor);
          doc.text('TOTAL', totalLabelX + 4, ftY + (ftH / 2) - 6, { width: totalLabelW - 8, align: 'center' });
          doc.fontSize(cfg.footer?.totalAmountFontSize || 11);
          doc.text(totalStr, totalAmountX + 4, ftY + (ftH / 2) - 6, { width: totalAmountW - 8, align: 'right' });
        }
      }
    }

    // --- CUSTOM TEXT BOXES ---
    if (cfg.customTextBoxes && cfg.customTextBoxes.length > 0) {
      for (const tb of cfg.customTextBoxes) {
        const tbX = tb.x || 0;
        const tbY = tb.y || 0;
        const tbW = tb.width || 200;
        const tbH = tb.height || 40;

        if (tb.backgroundColor && tb.backgroundColor !== '#ffffff' && tb.backgroundColor !== 'transparent') {
          doc.save();
          doc.rect(tbX, tbY, tbW, tbH).fill(tb.backgroundColor);
          doc.restore();
        }

        if (tb.showBorder) {
          doc.lineWidth(tb.borderWidth || 1);
          doc.rect(tbX, tbY, tbW, tbH).stroke();
          doc.lineWidth(stroke); // reset
        }

        doc.fontSize(tb.fontSize || 10)
           .font(tb.bold ? boldFont : bodyFont)
           .fillColor(tb.textColor || '#000000')
           .text(tb.text || '', tbX + 4, tbY + 4, {
             width: tbW - 8,
             align: tb.textAlign || 'left',
           });

        doc.fillColor(textColor); // reset
      }
    }

    doc.end();
  });
}

// --- Generate professional PDF matching QuickBooks format ---
async function generateEstimatePdf(estimateId, templateId = null) {
  console.log('[PDF Gen] generateEstimatePdf called — estimateId:', estimateId, 'templateId param:', templateId);
  const [[estimate]] = await db.query(`
    SELECT e.*,
           c.companyName, c.name AS custName,
           c.phone AS custPhone, c.fax AS custFax, c.email AS custEmail,
           c.billingAddress AS custBillingAddress, c.billingCity AS custBillingCity,
           c.billingState AS custBillingState, c.billingZip AS custBillingZip
    FROM estimates e LEFT JOIN customers c ON e.customerId = c.id
    WHERE e.id = ?
  `, [estimateId]);
  if (!estimate) throw new Error('Estimate not found');
  console.log('[PDF Gen] Estimate loaded — estimate.templateId stored in DB:', estimate.templateId);

  // Use explicit templateId param, fall back to estimate's stored templateId
  const effectiveTemplateId = templateId || estimate.templateId || null;
  console.log('[PDF Gen] Effective templateId:', effectiveTemplateId);

  estimate.billingAddress = estimate.billingAddress || estimate.custBillingAddress;
  estimate.billingCity = estimate.billingCity || estimate.custBillingCity;
  estimate.billingState = estimate.billingState || estimate.custBillingState;
  estimate.billingZip = estimate.billingZip || estimate.custBillingZip;

  const [lineItems] = await db.query(
    'SELECT * FROM estimate_line_items WHERE estimateId = ? ORDER BY sortOrder ASC, id ASC',
    [estimateId]
  );

  const cfg = await loadTemplateConfig(effectiveTemplateId, 'estimate');
  return generatePdfWithConfig(estimate, lineItems, cfg, 'estimate');
}

// GET /estimates - list all estimates
app.get('/estimates', authenticate, async (req, res) => {
  try {
    const { status, customerId, workOrderId, search } = req.query;
    let sql = `
      SELECT e.*, c.companyName, c.name AS custName, c.phone AS custPhone, c.email AS custEmail
      FROM estimates e
      LEFT JOIN customers c ON e.customerId = c.id
    `;
    const conditions = [];
    const params = [];

    if (status) { conditions.push('e.status = ?'); params.push(status); }
    if (customerId) { conditions.push('e.customerId = ?'); params.push(Number(customerId)); }
    if (workOrderId) { conditions.push('e.workOrderId = ?'); params.push(Number(workOrderId)); }
    if (search) {
      conditions.push('(c.companyName LIKE ? OR c.name LIKE ? OR e.projectName LIKE ? OR e.poNumber LIKE ?)');
      const s = `%${search}%`;
      params.push(s, s, s, s);
    }

    if (conditions.length) sql += ' WHERE ' + conditions.join(' AND ');
    sql += ' ORDER BY e.createdAt DESC';

    const [rows] = await db.query(sql, params);
    res.json(rows);
  } catch (err) {
    console.error('Error fetching estimates:', err);
    res.status(500).json({ error: 'Failed to fetch estimates.' });
  }
});

// GET /estimates/:id - single estimate with line items
app.get('/estimates/:id', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    const [[estimate]] = await db.query(`
      SELECT e.*,
             c.companyName, c.name AS custName,
             c.phone AS custPhone, c.fax AS custFax, c.email AS custEmail,
             c.billingAddress AS custBillingAddress, c.billingCity AS custBillingCity,
             c.billingState AS custBillingState, c.billingZip AS custBillingZip
      FROM estimates e LEFT JOIN customers c ON e.customerId = c.id
      WHERE e.id = ?
    `, [req.params.id]);
    if (!estimate) return res.status(404).json({ error: 'Estimate not found.' });

    // Effective billing: use estimate override if set, else customer's
    estimate.effectiveBillingAddress = estimate.billingAddress || estimate.custBillingAddress;
    estimate.effectiveBillingCity = estimate.billingCity || estimate.custBillingCity;
    estimate.effectiveBillingState = estimate.billingState || estimate.custBillingState;
    estimate.effectiveBillingZip = estimate.billingZip || estimate.custBillingZip;

    const [lineItems] = await db.query(
      'SELECT * FROM estimate_line_items WHERE estimateId = ? ORDER BY sortOrder ASC, id ASC',
      [req.params.id]
    );
    estimate.lineItems = lineItems;
    res.json(estimate);
  } catch (err) {
    console.error('Error fetching estimate:', err);
    res.status(500).json({ error: 'Failed to fetch estimate.' });
  }
});

// POST /estimates - create new estimate
app.post('/estimates', authenticate, async (req, res) => {
  try {
    const body = coerceBody(req);

    // Resolve customerId: use provided ID, or find/create by name
    let resolvedCustomerId = body.customerId ? Number(body.customerId) : null;
    if (!resolvedCustomerId) {
      const customerName = body.customerName || body.customerSearch;
      if (!customerName || !String(customerName).trim()) {
        return res.status(400).json({ error: 'customerId or customerName is required.' });
      }
      const cust = await findOrCreateCustomer(customerName, {
        billingAddress: body.billingAddress, billingCity: body.billingCity,
        billingState: body.billingState, billingZip: body.billingZip,
      });
      resolvedCustomerId = cust.id;
    }

    const cols = ['customerId'];
    const vals = [resolvedCustomerId];
    const fields = ['workOrderId','status','issueDate','expirationDate','poNumber','projectName',
      'projectAddress','projectCity','projectState','projectZip',
      'billingAddress','billingCity','billingState','billingZip',
      'subtotal','taxRate','taxAmount','total','notes','pdfPath','templateId'];

    for (const f of fields) {
      if (body[f] !== undefined) {
        cols.push(f);
        vals.push(body[f]);
      }
    }

    // Default terms
    cols.push('terms');
    vals.push(body.terms || DEFAULT_TERMS);

    const placeholders = cols.map(() => '?').join(',');
    const [result] = await db.query(
      `INSERT INTO estimates (${cols.join(',')}) VALUES (${placeholders})`,
      vals
    );
    const [[newEst]] = await db.query('SELECT * FROM estimates WHERE id = ?', [result.insertId]);

    // Auto-update linked work order status to "Waiting for Approval"
    if (body.workOrderId) {
      try {
        await db.query("UPDATE work_orders SET status='Waiting for Approval' WHERE id=?", [Number(body.workOrderId)]);
        await stampEstimateSentIfWaiting(Number(body.workOrderId), 'Waiting for Approval');
      } catch (woErr) {
        console.error('Failed to update WO status on estimate create:', woErr.message);
      }
    }

    res.status(201).json(newEst);
  } catch (err) {
    console.error('Error creating estimate:', err);
    res.status(500).json({ error: 'Failed to create estimate.' });
  }
});

// PUT /estimates/:id - update estimate
app.put('/estimates/:id', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    const body = coerceBody(req);
    const sets = [];
    const params = [];
    const fields = ['customerId','workOrderId','status','issueDate','expirationDate','poNumber',
      'projectName','projectAddress','projectCity','projectState','projectZip',
      'billingAddress','billingCity','billingState','billingZip',
      'subtotal','taxRate','taxAmount','total','notes','terms','pdfPath','templateId'];

    for (const f of fields) {
      if (body[f] !== undefined) {
        sets.push(`${f}=?`);
        params.push(body[f]);
      }
    }

    if (sets.length === 0) return res.status(400).json({ error: 'No fields to update.' });
    sets.push('updatedAt=NOW()');
    params.push(req.params.id);

    await db.query(`UPDATE estimates SET ${sets.join(',')} WHERE id=?`, params);

    // Recalculate if taxRate changed
    if (body.taxRate !== undefined) await recalcEstimateTotals(req.params.id);

    const [[updated]] = await db.query('SELECT * FROM estimates WHERE id = ?', [req.params.id]);
    res.json(updated);
  } catch (err) {
    console.error('Error updating estimate:', err);
    res.status(500).json({ error: 'Failed to update estimate.' });
  }
});

// DELETE /estimates/:id
app.delete('/estimates/:id', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    await db.query('DELETE FROM estimates WHERE id = ?', [req.params.id]);
    res.json({ success: true });
  } catch (err) {
    console.error('Error deleting estimate:', err);
    res.status(500).json({ error: 'Failed to delete estimate.' });
  }
});

// POST /estimates/:id/line-items - add line item
app.post('/estimates/:id/line-items', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    const body = coerceBody(req);
    if (!body.description && !body.itemName) return res.status(400).json({ error: 'description or itemName is required.' });
    if (body.amount === undefined) return res.status(400).json({ error: 'amount is required.' });

    await db.query(
      'INSERT INTO estimate_line_items (estimateId, itemName, description, quantity, amount, sortOrder) VALUES (?,?,?,?,?,?)',
      [req.params.id, body.itemName || null, body.description || '', body.quantity ?? null, Number(body.amount), body.sortOrder || 0]
    );
    await recalcEstimateTotals(req.params.id);

    const [[estimate]] = await db.query('SELECT * FROM estimates WHERE id = ?', [req.params.id]);
    const [lineItems] = await db.query(
      'SELECT * FROM estimate_line_items WHERE estimateId = ? ORDER BY sortOrder ASC, id ASC',
      [req.params.id]
    );
    estimate.lineItems = lineItems;
    res.status(201).json(estimate);
  } catch (err) {
    console.error('Error adding line item:', err);
    res.status(500).json({ error: 'Failed to add line item.' });
  }
});

// PUT /estimates/:id/line-items/:itemId - update line item
app.put('/estimates/:id/line-items/:itemId', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    const body = coerceBody(req);
    const sets = [];
    const params = [];

    if (body.itemName !== undefined) { sets.push('itemName=?'); params.push(body.itemName || null); }
    if (body.description !== undefined) { sets.push('description=?'); params.push(body.description); }
    if (body.quantity !== undefined) { sets.push('quantity=?'); params.push(body.quantity); }
    if (body.amount !== undefined) { sets.push('amount=?'); params.push(Number(body.amount)); }
    if (body.sortOrder !== undefined) { sets.push('sortOrder=?'); params.push(Number(body.sortOrder)); }

    if (sets.length === 0) return res.status(400).json({ error: 'No fields to update.' });
    params.push(req.params.itemId, req.params.id);

    await db.query(`UPDATE estimate_line_items SET ${sets.join(',')} WHERE id=? AND estimateId=?`, params);
    await recalcEstimateTotals(req.params.id);
    res.json({ success: true });
  } catch (err) {
    console.error('Error updating line item:', err);
    res.status(500).json({ error: 'Failed to update line item.' });
  }
});

// DELETE /estimates/:id/line-items/:itemId
app.delete('/estimates/:id/line-items/:itemId', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    await db.query('DELETE FROM estimate_line_items WHERE id=? AND estimateId=?', [req.params.itemId, req.params.id]);
    await recalcEstimateTotals(req.params.id);
    res.json({ success: true });
  } catch (err) {
    console.error('Error deleting line item:', err);
    res.status(500).json({ error: 'Failed to delete line item.' });
  }
});

// PUT /estimates/:id/line-items/reorder
app.put('/estimates/:id/line-items/reorder', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    const body = coerceBody(req);
    const items = body.items || [];
    for (const item of items) {
      if (item.id && item.sortOrder !== undefined) {
        await db.query('UPDATE estimate_line_items SET sortOrder=? WHERE id=? AND estimateId=?',
          [Number(item.sortOrder), Number(item.id), req.params.id]);
      }
    }
    res.json({ success: true });
  } catch (err) {
    console.error('Error reordering line items:', err);
    res.status(500).json({ error: 'Failed to reorder line items.' });
  }
});

// PUT /estimates/:id/status - update status
app.put('/estimates/:id/status', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    const body = coerceBody(req);
    const { status } = body;
    const valid = ['Draft', 'Sent', 'Accepted', 'Declined'];
    if (!valid.includes(status)) return res.status(400).json({ error: `Invalid status. Must be one of: ${valid.join(', ')}` });

    const sets = ['status=?', 'updatedAt=NOW()'];
    const params = [status];

    if (status === 'Sent') { sets.push('sentAt=NOW()'); }
    if (status === 'Accepted') { sets.push('acceptedAt=NOW()'); }
    if (status === 'Declined') { sets.push('declinedAt=NOW()'); }

    params.push(req.params.id);
    await db.query(`UPDATE estimates SET ${sets.join(',')} WHERE id=?`, params);

    // Sync status to linked work order (only on Accept)
    if (status === 'Accepted') {
      const [[est]] = await db.query('SELECT workOrderId FROM estimates WHERE id=?', [req.params.id]);
      if (est?.workOrderId) {
        try {
          const [[prevWo]] = await db.query('SELECT status FROM work_orders WHERE id=?', [est.workOrderId]);
          await db.query("UPDATE work_orders SET status='Approved' WHERE id=?", [est.workOrderId]);
          console.log('[Estimate] Accepted - Updated WO #' + est.workOrderId + ' status to Approved');
          await maybeLogApprovalNote(est.workOrderId, prevWo?.status, 'Approved', req.user?.username || 'System');
          await stampStatusChangedAt(est.workOrderId, prevWo?.status, 'Approved');
        } catch (woErr) {
          console.warn('[PUT /estimates] Failed to sync WO status:', woErr.message);
        }
      }
    }

    const [[updated]] = await db.query('SELECT * FROM estimates WHERE id = ?', [req.params.id]);
    res.json(updated);
  } catch (err) {
    console.error('Error updating estimate status:', err);
    res.status(500).json({ error: 'Failed to update status.' });
  }
});

// POST /estimates/:id/generate-pdf
app.post('/estimates/:id/generate-pdf', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    const b = coerceBody(req);
    console.log('[PDF Gen] POST /estimates/' + req.params.id + '/generate-pdf — body keys:', Object.keys(b), 'templateId:', b.templateId);
    const pdfBuffer = await generateEstimatePdf(req.params.id, b.templateId || null);
    const filename = `estimate_${req.params.id}_${Date.now()}.pdf`;
    const localDir = path.resolve(__dirname, 'uploads');
    if (!fs.existsSync(localDir)) fs.mkdirSync(localDir, { recursive: true });
    const filePath = path.join(localDir, filename);
    fs.writeFileSync(filePath, pdfBuffer);

    const pdfPath = `uploads/${filename}`;
    const tplId = b.templateId || null;
    await db.query('UPDATE estimates SET pdfPath=?, templateId=COALESCE(?,templateId), updatedAt=NOW() WHERE id=?', [pdfPath, tplId, req.params.id]);
    await uploadToS3IfConfigured(filePath, pdfPath);

    res.json({ pdfPath });
  } catch (err) {
    console.error('Error generating estimate PDF:', err);
    res.status(500).json({ error: 'Failed to generate PDF.' });
  }
});

// POST /estimates/:id/send-email (placeholder)
app.post('/estimates/:id/send-email', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    // Generate PDF if not already generated
    const [[est]] = await db.query('SELECT pdfPath FROM estimates WHERE id = ?', [req.params.id]);
    if (!est) return res.status(404).json({ error: 'Estimate not found.' });

    let pdfPath = est.pdfPath;
    if (!pdfPath) {
      const pdfBuffer = await generateEstimatePdf(req.params.id);
      const filename = `estimate_${req.params.id}_${Date.now()}.pdf`;
      const localDir = path.resolve(__dirname, 'uploads');
      if (!fs.existsSync(localDir)) fs.mkdirSync(localDir, { recursive: true });
      const localPath = path.join(localDir, filename);
      fs.writeFileSync(localPath, pdfBuffer);
      pdfPath = `uploads/${filename}`;
      await db.query('UPDATE estimates SET pdfPath=?, updatedAt=NOW() WHERE id=?', [pdfPath, req.params.id]);
      await uploadToS3IfConfigured(localPath, pdfPath);
    }

    // Update status to Sent
    await db.query('UPDATE estimates SET status=?, sentAt=NOW(), updatedAt=NOW() WHERE id=?', ['Sent', req.params.id]);

    res.json({ message: 'Email sending will be configured soon. PDF has been generated.', pdfPath });
  } catch (err) {
    console.error('Error sending estimate email:', err);
    res.status(500).json({ error: 'Failed to send estimate.' });
  }
});

// ─── INVOICES ───────────────────────────────────────────────────────────────

async function getNextInvoiceNumber() {
  const [[row]] = await db.query("SELECT settingValue FROM settings WHERE settingKey = 'nextInvoiceNumber'");
  const current = Number(row?.settingValue) || 1;
  await db.query("UPDATE settings SET settingValue = ?, updatedAt = NOW() WHERE settingKey = 'nextInvoiceNumber'", [String(current + 1)]);
  return String(current);
}

// ─── PAYMENT RECORDING (payments_v2) ────────────────────────────────────────
const PAYMENT_METHODS = ['Check', 'ACH', 'Card', 'Cash', 'Other'];
const money2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

// Accept 'YYYY-MM-DD' (what the date input posts). Anything unparseable is rejected
// by the caller rather than silently defaulted, so a bad date can't land in the P&L.
function normalizePaymentDate(v) {
  if (v == null || v === '') return new Date().toISOString().slice(0, 10);
  const s = String(v).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const d = new Date(s + 'T00:00:00Z');
  return Number.isNaN(d.getTime()) ? null : s;
}

// Recompute an invoice's money columns from the payments_v2 sum. Runs on the
// caller's transaction connection with the invoice row already locked.
//
// Deliberately does NOT recompute `total` the way recalcInvoiceTotals does: these
// invoices come from QuickBooks PDFs and carry no invoice_line_items rows, so
// deriving the total from line items would zero every one of them out.
async function syncInvoiceFromPayments(conn, invoiceId, { paymentDate = null } = {}) {
  const [[inv]] = await conn.query(
    'SELECT id, total, status, paidAt FROM invoices WHERE id = ?', [invoiceId]
  );
  if (!inv) return null;
  const [[{ paid }]] = await conn.query(
    'SELECT COALESCE(SUM(amount),0) AS paid FROM payments_v2 WHERE invoiceId = ?', [invoiceId]
  );
  const total = money2(inv.total);
  const amountPaid = money2(paid);
  const balanceDue = money2(Math.max(0, total - amountPaid));
  const paymentStatus = amountPaid <= 0 ? 'Unpaid' : (balanceDue <= 0 ? 'Paid' : 'Partial');

  // Aging reads balanceDue; Collections reads (total - amountPaid). Both are set
  // here so the two pages can never disagree about the same invoice.
  const sets = ['amountPaid=?', 'balanceDue=?', 'paymentStatus=?', 'updatedAt=NOW()'];
  const params = [amountPaid, balanceDue, paymentStatus];

  // Draft/Void invoices keep their workflow status regardless of money movement.
  if (inv.status !== 'Draft' && inv.status !== 'Void') {
    if (balanceDue <= 0 && amountPaid > 0) {
      sets.push("status='Paid'");
      // paidAt is the cash-basis date the P&L groups revenue by — stamp it once
      // from the payment that cleared the balance and never overwrite it after.
      if (!inv.paidAt) { sets.push('paidAt=?'); params.push(paymentDate || new Date().toISOString().slice(0, 10)); }
    } else if (inv.status === 'Paid') {
      // A deleted payment un-zeroed the balance: reverse the flip so the invoice
      // returns to Collections/Aging and drops back out of cash-basis revenue.
      sets.push("status='Sent'", 'paidAt=NULL');
    }
    // Partial on a still-open invoice: status untouched. That is what keeps the
    // row in Collections (which matches Sent/Partial/Overdue/Unpaid) at its new balance.
  }

  await conn.query(`UPDATE invoices SET ${sets.join(',')} WHERE id=?`, [...params, invoiceId]);
  const [[updated]] = await conn.query(
    `SELECT id, invoiceNumber, qbDocNumber, workOrderId, total, amountPaid, balanceDue,
            status, paymentStatus, paidAt, dueDate
       FROM invoices WHERE id=?`, [invoiceId]
  );
  return updated;
}

async function recalcInvoiceTotals(invoiceId) {
  const [[{ s }]] = await db.query(
    'SELECT COALESCE(SUM(amount), 0) AS s FROM invoice_line_items WHERE invoiceId = ?',
    [invoiceId]
  );
  const subtotal = Number(s) || 0;
  const [[inv]] = await db.query('SELECT taxRate, status FROM invoices WHERE id = ?', [invoiceId]);
  const taxRate = Number(inv?.taxRate) || 0;
  const taxAmount = Math.round(subtotal * taxRate) / 100;
  const total = subtotal + taxAmount;
  const [[{ paid }]] = await db.query(
    'SELECT COALESCE(SUM(amount), 0) AS paid FROM payments_v2 WHERE invoiceId = ?',
    [invoiceId]
  );
  const amountPaid = Number(paid) || 0;
  const balanceDue = Math.round((total - amountPaid) * 100) / 100;

  let paymentStatus = 'Unpaid';
  if (amountPaid >= total && total > 0) paymentStatus = 'Paid';
  else if (amountPaid > 0) paymentStatus = 'Partial';

  const sets = ['subtotal=?', 'taxAmount=?', 'total=?', 'amountPaid=?', 'balanceDue=?', 'paymentStatus=?', 'updatedAt=NOW()'];
  const params = [subtotal, taxAmount, total, amountPaid, balanceDue, paymentStatus];

  if (balanceDue <= 0 && amountPaid > 0 && inv?.status !== 'Draft' && inv?.status !== 'Void') {
    sets.push("status='Paid'", 'paidAt=NOW()');
  } else if (amountPaid > 0 && balanceDue > 0 && inv?.status !== 'Draft' && inv?.status !== 'Void') {
    sets.push("status='Partial'");
  }

  await db.query(`UPDATE invoices SET ${sets.join(',')} WHERE id=?`, [...params, invoiceId]);
}

// --- Generate professional Invoice PDF matching QuickBooks format ---
async function generateInvoicePdf(invoiceId, templateId = null) {
  console.log('[PDF Gen] generateInvoicePdf called — invoiceId:', invoiceId, 'templateId param:', templateId);
  const [[invoice]] = await db.query(`
    SELECT i.*,
           c.companyName, c.name AS custName,
           c.phone AS custPhone, c.fax AS custFax, c.email AS custEmail,
           c.billingAddress AS custBillingAddress, c.billingCity AS custBillingCity,
           c.billingState AS custBillingState, c.billingZip AS custBillingZip
    FROM invoices i LEFT JOIN customers c ON i.customerId = c.id
    WHERE i.id = ?
  `, [invoiceId]);
  if (!invoice) throw new Error('Invoice not found');
  console.log('[PDF Gen] Invoice loaded — invoice.templateId stored in DB:', invoice.templateId);

  // Use explicit templateId param, fall back to invoice's stored templateId
  const effectiveTemplateId = templateId || invoice.templateId || null;
  console.log('[PDF Gen] Effective templateId:', effectiveTemplateId);

  invoice.billingAddress = invoice.billingAddress || invoice.custBillingAddress;
  invoice.billingCity = invoice.billingCity || invoice.custBillingCity;
  invoice.billingState = invoice.billingState || invoice.custBillingState;
  invoice.billingZip = invoice.billingZip || invoice.custBillingZip;

  const [lineItems] = await db.query(
    'SELECT * FROM invoice_line_items WHERE invoiceId = ? ORDER BY sortOrder ASC, id ASC',
    [invoiceId]
  );

  const cfg = await loadTemplateConfig(effectiveTemplateId, 'invoice');
  return generatePdfWithConfig(invoice, lineItems, cfg, 'invoice');
}

// GET /invoices/overdue-summary (must be before :id route)
app.get('/invoices/overdue-summary', authenticate, async (req, res) => {
  try {
    const [[row]] = await db.query(
      "SELECT COUNT(*) AS cnt, COALESCE(SUM(balanceDue), 0) AS total FROM invoices WHERE status IN ('Sent','Overdue') AND dueDate < CURDATE() AND balanceDue > 0"
    );
    res.json({ count: row.cnt || 0, total: Number(row.total) || 0 });
  } catch (err) {
    console.error('Error fetching overdue summary:', err);
    res.status(500).json({ error: 'Failed to fetch overdue summary.' });
  }
});

// GET /invoices - list all invoices
app.get('/invoices', authenticate, async (req, res) => {
  try {
    const { status, customerId, workOrderId, search } = req.query;
    let sql = `
      SELECT i.*, c.companyName, c.name AS custName, c.billingAddress, c.phone AS custPhone, c.email AS custEmail
      FROM invoices i
      LEFT JOIN customers c ON i.customerId = c.id
    `;
    const wheres = [];
    const params = [];

    if (status && status !== 'All') {
      if (status === 'Overdue') {
        wheres.push("(i.status IN ('Sent','Overdue') AND i.dueDate < CURDATE() AND i.balanceDue > 0)");
      } else {
        wheres.push('i.status = ?');
        params.push(status);
      }
    }
    if (customerId) { wheres.push('i.customerId = ?'); params.push(customerId); }
    if (workOrderId) { wheres.push('i.workOrderId = ?'); params.push(workOrderId); }
    if (search) {
      wheres.push("(i.invoiceNumber LIKE ? OR c.companyName LIKE ? OR c.name LIKE ? OR i.projectName LIKE ? OR i.poNumber LIKE ?)");
      const s = `%${search}%`;
      params.push(s, s, s, s, s);
    }
    if (wheres.length) sql += ' WHERE ' + wheres.join(' AND ');
    sql += ' ORDER BY i.createdAt DESC';

    const [rows] = await db.query(sql, params);
    // Auto-detect overdue
    for (const r of rows) {
      if (r.status === 'Sent' && r.dueDate && new Date(r.dueDate) < new Date() && Number(r.balanceDue) > 0) {
        r.status = 'Overdue';
      }
    }
    res.json(rows);
  } catch (err) {
    console.error('Error fetching invoices:', err);
    res.status(500).json({ error: 'Failed to fetch invoices.' });
  }
});

// GET /invoices/collections — all chaseable invoices with computed overdue/late-fee
// info. MUST be declared before /invoices/:id so "collections" isn't treated as an id.
// (Helpers computeCollections/etc. are hoisted function declarations defined below.)
app.get('/invoices/collections', authenticate, async (req, res) => {
  try {
    const [rows] = await db.query(`
      SELECT i.*, c.companyName, c.name AS custName, c.email AS custEmail, c.phone AS custPhone,
             w.workOrderNumber
      FROM invoices i
      LEFT JOIN customers c ON i.customerId = c.id
      LEFT JOIN work_orders w ON i.workOrderId = w.id
      WHERE i.status IN ('Sent','Partial','Overdue','Unpaid')
        AND (COALESCE(i.total,0) - COALESCE(i.amountPaid,0)) > 0
    `);

    const list = rows.map((inv) => {
      const comp = computeCollections(inv);
      return {
        id: inv.id,
        invoiceNumber: inv.invoiceNumber,
        qbDocNumber: inv.qbDocNumber || null,
        workOrderId: inv.workOrderId || null,
        workOrderNumber: inv.workOrderNumber || null,
        customer: inv.companyName || inv.custName || '—',
        customerEmail: inv.custEmail || '',
        status: inv.status,
        total: Number(inv.total) || 0,
        amountPaid: Number(inv.amountPaid) || 0,
        outstanding: comp.outstanding,
        daysOverdue: comp.daysOverdue,
        dueDate: comp.dueDate,
        reminderStage: comp.reminderStage,
        lateFee: comp.lateFee,
        termsNetDays: comp.termsNetDays,
        termsEscalateEveryDays: comp.termsEscalateEveryDays,
        termsLabel: comp.termsLabel,
        lastReminderAt: inv.lastReminderAt || null,
        storedReminderStage: inv.reminderStage || 'None',
      };
    });

    // Most overdue first
    list.sort((a, b) => b.daysOverdue - a.daysOverdue);
    res.json(list);
  } catch (err) {
    console.error('Collections list error:', err);
    res.status(500).json({ error: 'Failed to load collections.' });
  }
});

// GET /invoices/:id - single invoice with line items and payments
app.get('/invoices/:id', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    const [[invoice]] = await db.query(`
      SELECT i.*,
             c.companyName, c.name AS custName,
             c.phone AS custPhone, c.fax AS custFax, c.email AS custEmail,
             c.billingAddress AS custBillingAddress, c.billingCity AS custBillingCity,
             c.billingState AS custBillingState, c.billingZip AS custBillingZip
      FROM invoices i LEFT JOIN customers c ON i.customerId = c.id
      WHERE i.id = ?
    `, [req.params.id]);
    if (!invoice) return res.status(404).json({ error: 'Invoice not found' });

    // Effective billing: use invoice override if set, else customer's
    invoice.effectiveBillingAddress = invoice.billingAddress || invoice.custBillingAddress;
    invoice.effectiveBillingCity = invoice.billingCity || invoice.custBillingCity;
    invoice.effectiveBillingState = invoice.billingState || invoice.custBillingState;
    invoice.effectiveBillingZip = invoice.billingZip || invoice.custBillingZip;

    // Auto-detect overdue
    if (invoice.status === 'Sent' && invoice.dueDate && new Date(invoice.dueDate) < new Date() && Number(invoice.balanceDue) > 0) {
      invoice.status = 'Overdue';
    }

    const [lineItems] = await db.query(
      'SELECT * FROM invoice_line_items WHERE invoiceId = ? ORDER BY sortOrder ASC, id ASC',
      [req.params.id]
    );
    const [payments] = await db.query(
      'SELECT * FROM payments_v2 WHERE invoiceId = ? ORDER BY paymentDate DESC, id DESC',
      [req.params.id]
    );
    invoice.lineItems = lineItems;
    invoice.payments = payments;
    res.json(invoice);
  } catch (err) {
    console.error('Error fetching invoice:', err);
    res.status(500).json({ error: 'Failed to fetch invoice.' });
  }
});

// POST /invoices - create invoice
// Resolution rule used EVERYWHERE a due date is set:
//   dueDate = explicit dueDate if provided, else issueDate + termsDays.
// When termsDays is not stored, the default comes from the payment-terms
// regime (termsFor): Net 30 for invoices entering the system on/after
// 2026-11-30, Net 45 before. Pass `enteredAt` (invoices.createdAt) when
// recomputing an EXISTING invoice so a legacy invoice edited after the
// cutoff keeps its Net 45 default; omitted, the regime is judged as of now
// (correct for newly created invoices).
function computeDueDate(issueDate, termsDays, explicitDueDate, enteredAt = null) {
  if (explicitDueDate && /^\d{4}-\d{2}-\d{2}/.test(String(explicitDueDate))) {
    return String(explicitDueDate).slice(0, 10);
  }
  if (!issueDate) return null;
  const base = new Date(String(issueDate).slice(0, 10) + 'T00:00:00Z');
  if (isNaN(base.getTime())) return null;
  const days = (termsDays != null && termsDays !== '' && Number.isFinite(Number(termsDays)))
    ? Number(termsDays)
    : termsFor({ createdAt: enteredAt || new Date() }).netDays;
  base.setUTCDate(base.getUTCDate() + days);
  return base.toISOString().split('T')[0];
}

app.post('/invoices', authenticate, async (req, res) => {
  try {
    const b = coerceBody(req);

    // Resolve customerId: use provided ID, or find/create by name
    let resolvedCustomerId = b.customerId ? Number(b.customerId) : null;
    if (!resolvedCustomerId) {
      const customerName = b.customerName || b.customerSearch;
      if (!customerName || !String(customerName).trim()) {
        return res.status(400).json({ error: 'customerId or customerName is required.' });
      }
      const cust = await findOrCreateCustomer(customerName, {
        billingAddress: b.billingAddress, billingCity: b.billingCity,
        billingState: b.billingState, billingZip: b.billingZip,
      });
      resolvedCustomerId = cust.id;
    }

    const invoiceNumber = await getNextInvoiceNumber();
    const issueDate = b.issueDate || new Date().toISOString().split('T')[0];
    const termsDays = (b.termsDays != null && b.termsDays !== '' && Number.isFinite(Number(b.termsDays))) ? Number(b.termsDays) : null;
    const dueDate = computeDueDate(issueDate, termsDays, b.dueDate);

    // Get default terms from settings if not provided
    let terms = b.terms;
    if (terms === undefined || terms === null) {
      const [[ts]] = await db.query("SELECT settingValue FROM settings WHERE settingKey = 'defaultInvoiceTerms'");
      terms = ts?.settingValue || DEFAULT_TERMS;
    }

    const [result] = await db.query(
      `INSERT INTO invoices (invoiceNumber, customerId, workOrderId, estimateId, status, issueDate, dueDate, termsDays,
        poNumber, projectName, shipToAddress, shipToCity, shipToState, shipToZip,
        billingAddress, billingCity, billingState, billingZip,
        subtotal, taxRate, taxAmount, total, amountPaid, balanceDue, notes, terms, templateId)
       VALUES (?, ?, ?, ?, 'Draft', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
      [
        invoiceNumber, resolvedCustomerId, b.workOrderId || null, b.estimateId || null,
        issueDate, dueDate, termsDays,
        b.poNumber || null, b.projectName || null,
        b.shipToAddress || null, b.shipToCity || null, b.shipToState || null, b.shipToZip || null,
        b.billingAddress || null, b.billingCity || null, b.billingState || null, b.billingZip || null,
        Number(b.subtotal) || 0, Number(b.taxRate) || 0, Number(b.taxAmount) || 0, Number(b.total) || 0,
        Number(b.total) || 0,
        b.notes || null, terms, b.templateId || null
      ]
    );

    if (b.workOrderId) {
      await db.query("UPDATE work_orders SET status = 'Invoiced Waiting for Payment' WHERE id = ?", [b.workOrderId]);
    }

    const [[created]] = await db.query('SELECT * FROM invoices WHERE id = ?', [result.insertId]);
    res.status(201).json(created);
  } catch (err) {
    console.error('Error creating invoice:', err);
    res.status(500).json({ error: 'Failed to create invoice.' });
  }
});

// PUT /invoices/:id - update invoice
app.put('/invoices/:id', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    const b = coerceBody(req);
    const fields = ['customerId', 'workOrderId', 'estimateId', 'issueDate', 'dueDate', 'termsDays', 'poNumber', 'projectName',
      'shipToAddress', 'shipToCity', 'shipToState', 'shipToZip',
      'billingAddress', 'billingCity', 'billingState', 'billingZip',
      'taxRate', 'notes', 'terms', 'templateId'];
    const sets = [];
    const params = [];
    for (const f of fields) {
      if (b[f] !== undefined) { sets.push(`${f}=?`); params.push(b[f]); }
    }
    if (!sets.length) return res.status(400).json({ error: 'No fields to update' });

    // Recompute dueDate when issueDate/termsDays change and no explicit dueDate was given.
    if (b.dueDate === undefined && (b.issueDate !== undefined || b.termsDays !== undefined)) {
      const [[cur]] = await db.query('SELECT issueDate, termsDays, createdAt FROM invoices WHERE id = ?', [req.params.id]);
      const issueDate = b.issueDate !== undefined ? b.issueDate : cur?.issueDate;
      const termsDays = b.termsDays !== undefined ? b.termsDays : cur?.termsDays;
      const newDue = computeDueDate(issueDate, termsDays, null, cur?.createdAt);
      if (newDue) { sets.push('dueDate=?'); params.push(newDue); }
    }

    sets.push('updatedAt=NOW()');
    params.push(req.params.id);
    await db.query(`UPDATE invoices SET ${sets.join(',')} WHERE id=?`, params);

    if (b.taxRate !== undefined) await recalcInvoiceTotals(req.params.id);

    const [[updated]] = await db.query('SELECT * FROM invoices WHERE id = ?', [req.params.id]);
    res.json(updated);
  } catch (err) {
    console.error('Error updating invoice:', err);
    res.status(500).json({ error: 'Failed to update invoice.' });
  }
});

// DELETE /invoices/:id
app.delete('/invoices/:id', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    const [[inv]] = await db.query('SELECT id FROM invoices WHERE id = ?', [req.params.id]);
    if (!inv) return res.status(404).json({ error: 'Invoice not found' });
    await db.query('DELETE FROM invoices WHERE id = ?', [req.params.id]);
    res.json({ success: true });
  } catch (err) {
    console.error('Error deleting invoice:', err);
    res.status(500).json({ error: 'Failed to delete invoice.' });
  }
});

// POST /invoices/:id/line-items
app.post('/invoices/:id/line-items', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    const b = coerceBody(req);
    await db.query(
      'INSERT INTO invoice_line_items (invoiceId, itemName, description, quantity, amount, sortOrder) VALUES (?, ?, ?, ?, ?, ?)',
      [req.params.id, b.itemName || null, b.description || '', b.quantity != null ? b.quantity : null, Number(b.amount) || 0, Number(b.sortOrder) || 0]
    );
    await recalcInvoiceTotals(req.params.id);
    const [[invoice]] = await db.query('SELECT * FROM invoices WHERE id = ?', [req.params.id]);
    const [lineItems] = await db.query('SELECT * FROM invoice_line_items WHERE invoiceId = ? ORDER BY sortOrder ASC, id ASC', [req.params.id]);
    invoice.lineItems = lineItems;
    res.json(invoice);
  } catch (err) {
    console.error('Error adding invoice line item:', err);
    res.status(500).json({ error: 'Failed to add line item.' });
  }
});

// PUT /invoices/:id/line-items/:itemId
app.put('/invoices/:id/line-items/:itemId', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    const b = coerceBody(req);
    const sets = [];
    const params = [];
    if (b.itemName !== undefined) { sets.push('itemName=?'); params.push(b.itemName || null); }
    if (b.description !== undefined) { sets.push('description=?'); params.push(b.description); }
    if (b.quantity !== undefined) { sets.push('quantity=?'); params.push(b.quantity); }
    if (b.amount !== undefined) { sets.push('amount=?'); params.push(Number(b.amount) || 0); }
    if (b.sortOrder !== undefined) { sets.push('sortOrder=?'); params.push(Number(b.sortOrder) || 0); }
    if (!sets.length) return res.status(400).json({ error: 'No fields to update' });
    params.push(req.params.itemId, req.params.id);
    await db.query(`UPDATE invoice_line_items SET ${sets.join(',')} WHERE id=? AND invoiceId=?`, params);
    await recalcInvoiceTotals(req.params.id);
    res.json({ success: true });
  } catch (err) {
    console.error('Error updating invoice line item:', err);
    res.status(500).json({ error: 'Failed to update line item.' });
  }
});

// DELETE /invoices/:id/line-items/:itemId
app.delete('/invoices/:id/line-items/:itemId', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    await db.query('DELETE FROM invoice_line_items WHERE id = ? AND invoiceId = ?', [req.params.itemId, req.params.id]);
    await recalcInvoiceTotals(req.params.id);
    res.json({ success: true });
  } catch (err) {
    console.error('Error deleting invoice line item:', err);
    res.status(500).json({ error: 'Failed to delete line item.' });
  }
});

// PUT /invoices/:id/line-items/reorder
app.put('/invoices/:id/line-items/reorder', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    const { items } = coerceBody(req);
    if (!Array.isArray(items)) return res.status(400).json({ error: 'items array required' });
    for (const it of items) {
      await db.query('UPDATE invoice_line_items SET sortOrder=? WHERE id=? AND invoiceId=?',
        [Number(it.sortOrder) || 0, it.id, req.params.id]);
    }
    res.json({ success: true });
  } catch (err) {
    console.error('Error reordering invoice line items:', err);
    res.status(500).json({ error: 'Failed to reorder line items.' });
  }
});

// PUT /invoices/:id/status
app.put('/invoices/:id/status', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    const { status } = coerceBody(req);
    const valid = ['Draft', 'Sent', 'Partial', 'Paid', 'Overdue', 'Void'];
    if (!valid.includes(status)) return res.status(400).json({ error: `Invalid status. Must be one of: ${valid.join(', ')}` });

    const sets = ['status=?', 'updatedAt=NOW()'];
    const params = [status];
    if (status === 'Sent') sets.push('sentAt=NOW()');
    if (status === 'Paid') sets.push('paidAt=NOW()');

    params.push(req.params.id);
    await db.query(`UPDATE invoices SET ${sets.join(',')} WHERE id=?`, params);
    const [[updated]] = await db.query('SELECT * FROM invoices WHERE id = ?', [req.params.id]);
    res.json(updated);
  } catch (err) {
    console.error('Error updating invoice status:', err);
    res.status(500).json({ error: 'Failed to update status.' });
  }
});

// POST /invoices/:id/generate-pdf
app.post('/invoices/:id/generate-pdf', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    const b = coerceBody(req);
    console.log('[PDF Gen] POST /invoices/' + req.params.id + '/generate-pdf — body keys:', Object.keys(b), 'templateId:', b.templateId);
    const pdfBuffer = await generateInvoicePdf(req.params.id, b.templateId || null);
    const filename = `invoice_${req.params.id}_${Date.now()}.pdf`;
    const localDir = path.resolve(__dirname, 'uploads');
    if (!fs.existsSync(localDir)) fs.mkdirSync(localDir, { recursive: true });
    const filePath = path.join(localDir, filename);
    fs.writeFileSync(filePath, pdfBuffer);

    const pdfPath = `uploads/${filename}`;
    const tplId = b.templateId || null;
    await db.query('UPDATE invoices SET pdfPath=?, templateId=COALESCE(?,templateId), updatedAt=NOW() WHERE id=?', [pdfPath, tplId, req.params.id]);
    await uploadToS3IfConfigured(filePath, pdfPath);
    res.json({ pdfPath });
  } catch (err) {
    console.error('Error generating invoice PDF:', err);
    res.status(500).json({ error: 'Failed to generate PDF.' });
  }
});

// POST /invoices/:id/send-email (placeholder)
app.post('/invoices/:id/send-email', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    const [[inv]] = await db.query('SELECT pdfPath FROM invoices WHERE id = ?', [req.params.id]);
    if (!inv) return res.status(404).json({ error: 'Invoice not found' });

    let pdfPath = inv.pdfPath;
    if (!pdfPath) {
      const pdfBuffer = await generateInvoicePdf(req.params.id);
      const filename = `invoice_${req.params.id}_${Date.now()}.pdf`;
      const localDir = path.resolve(__dirname, 'uploads');
      if (!fs.existsSync(localDir)) fs.mkdirSync(localDir, { recursive: true });
      const localPath = path.join(localDir, filename);
      fs.writeFileSync(localPath, pdfBuffer);
      pdfPath = `uploads/${filename}`;
      await db.query('UPDATE invoices SET pdfPath=?, updatedAt=NOW() WHERE id=?', [pdfPath, req.params.id]);
      await uploadToS3IfConfigured(localPath, pdfPath);
    }

    await db.query("UPDATE invoices SET status='Sent', sentAt=NOW(), updatedAt=NOW() WHERE id=?", [req.params.id]);
    res.json({ message: 'Email sending will be configured soon. PDF has been generated.', pdfPath });
  } catch (err) {
    console.error('Error sending invoice email:', err);
    res.status(500).json({ error: 'Failed to send invoice.' });
  }
});

// GET /invoices/:id/payments — payment history, oldest first.
app.get('/invoices/:id/payments', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    const [rows] = await db.query(
      'SELECT * FROM payments_v2 WHERE invoiceId = ? ORDER BY paymentDate ASC, id ASC',
      [req.params.id]
    );
    res.json(rows);
  } catch (err) {
    console.error('Error fetching payments:', err);
    res.status(500).json({ error: 'Failed to fetch payments.' });
  }
});

// POST /invoices/:id/payments — record a customer payment.
// One transaction: lock the invoice, validate against the live outstanding balance,
// insert the payment, then recompute amountPaid/balanceDue/status/paidAt from the
// payments_v2 sum. Overpayments are rejected — no negative balances, no credits.
app.post('/invoices/:id/payments', authenticate, requireNumericParam('id'), async (req, res) => {
  const invoiceId = req.params.id;
  const b = coerceBody(req);
  const amount = money2(b.amount);
  if (!Number.isFinite(amount) || amount <= 0) {
    return res.status(400).json({ error: 'Payment amount is required and must be greater than $0.00.' });
  }
  const paymentDate = normalizePaymentDate(b.paymentDate);
  if (!paymentDate) return res.status(400).json({ error: 'Payment date must be a valid YYYY-MM-DD date.' });
  const method = PAYMENT_METHODS.includes(b.method) ? b.method : 'Other';
  const reference = String(b.reference ?? '').trim().slice(0, 100) || null;
  const notes = String(b.notes ?? '').trim().slice(0, 255) || null;
  const createdBy = req.user?.name || req.user?.username || 'Unknown';

  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const [[inv]] = await conn.query(
      'SELECT id, invoiceNumber, total, status FROM invoices WHERE id = ? FOR UPDATE', [invoiceId]
    );
    if (!inv) { await conn.rollback(); return res.status(404).json({ error: 'Invoice not found' }); }
    if (inv.status === 'Void') {
      await conn.rollback();
      return res.status(400).json({ error: 'Cannot record a payment against a voided invoice.' });
    }

    const [[{ paid }]] = await conn.query(
      'SELECT COALESCE(SUM(amount),0) AS paid FROM payments_v2 WHERE invoiceId = ?', [invoiceId]
    );
    const total = money2(inv.total);
    const outstanding = money2(Math.max(0, total - money2(paid)));

    if (outstanding <= 0) {
      await conn.rollback();
      return res.status(400).json({
        error: `Invoice #${inv.invoiceNumber} is already paid in full — there is nothing outstanding to apply a payment to.`,
        outstanding: 0,
      });
    }
    // Half-cent tolerance so a legitimate exact-balance payment can't be tripped
    // up by float noise, while a real overpayment still fails.
    if (amount > outstanding + 0.004) {
      await conn.rollback();
      return res.status(400).json({
        error: `Payment of ${fmtMoney(amount)} exceeds the ${fmtMoney(outstanding)} outstanding on invoice #${inv.invoiceNumber}. Record ${fmtMoney(outstanding)} or less.`,
        outstanding,
      });
    }

    const [ins] = await conn.query(
      `INSERT INTO payments_v2 (invoiceId, amount, paymentDate, method, reference, notes, createdBy)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [invoiceId, amount, paymentDate, method, reference, notes, createdBy]
    );
    const invoice = await syncInvoiceFromPayments(conn, invoiceId, { paymentDate });
    await conn.commit();

    const [payments] = await db.query(
      'SELECT * FROM payments_v2 WHERE invoiceId = ? ORDER BY paymentDate ASC, id ASC', [invoiceId]
    );
    console.log(`[Payment] Invoice #${inv.invoiceNumber} (id ${invoiceId}) +${fmtMoney(amount)} ${method} by ${createdBy} → status ${invoice.status}, balance ${fmtMoney(invoice.balanceDue)}`);
    res.json({ success: true, paymentId: ins.insertId, invoice, payments });
  } catch (err) {
    try { await conn.rollback(); } catch (_) { /* connection already gone */ }
    console.error('[Payment] record error:', err);
    res.status(500).json({ error: 'Failed to record payment: ' + err.message });
  } finally {
    conn.release();
  }
});

// DELETE /invoices/:id/payments/:paymentId — mistake-fix. Removes the payment and
// recomputes the balance from total minus the REMAINING payments; if that un-zeros
// the balance, the Paid status and paidAt stamp are reversed (dropping the invoice
// back out of cash-basis revenue and back into Collections/Aging).
app.delete('/invoices/:id/payments/:paymentId', authenticate, requireNumericParam('id'), requireNumericParam('paymentId'), async (req, res) => {
  const invoiceId = req.params.id;
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const [[inv]] = await conn.query('SELECT id, invoiceNumber FROM invoices WHERE id = ? FOR UPDATE', [invoiceId]);
    if (!inv) { await conn.rollback(); return res.status(404).json({ error: 'Invoice not found' }); }

    const [del] = await conn.query(
      'DELETE FROM payments_v2 WHERE id = ? AND invoiceId = ?', [req.params.paymentId, invoiceId]
    );
    if (!del.affectedRows) {
      await conn.rollback();
      return res.status(404).json({ error: 'Payment not found on this invoice.' });
    }
    const invoice = await syncInvoiceFromPayments(conn, invoiceId);
    await conn.commit();

    const [payments] = await db.query(
      'SELECT * FROM payments_v2 WHERE invoiceId = ? ORDER BY paymentDate ASC, id ASC', [invoiceId]
    );
    console.log(`[Payment] Deleted payment ${req.params.paymentId} from invoice #${inv.invoiceNumber} → status ${invoice.status}, balance ${fmtMoney(invoice.balanceDue)}`);
    res.json({ success: true, invoice, payments });
  } catch (err) {
    try { await conn.rollback(); } catch (_) { /* connection already gone */ }
    console.error('[Payment] delete error:', err);
    res.status(500).json({ error: 'Failed to delete payment: ' + err.message });
  } finally {
    conn.release();
  }
});

// POST /invoices/:id/duplicate
app.post('/invoices/:id/duplicate', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    const [[orig]] = await db.query('SELECT * FROM invoices WHERE id = ?', [req.params.id]);
    if (!orig) return res.status(404).json({ error: 'Invoice not found' });

    const invoiceNumber = await getNextInvoiceNumber();
    const issueDate = new Date().toISOString().split('T')[0];
    const dueDate = (() => { const d = new Date(); d.setDate(d.getDate() + 45); return d.toISOString().split('T')[0]; })();

    const [result] = await db.query(
      `INSERT INTO invoices (invoiceNumber, customerId, workOrderId, estimateId, status, issueDate, dueDate,
        poNumber, projectName, shipToAddress, shipToCity, shipToState, shipToZip,
        taxRate, notes, terms)
       VALUES (?, ?, ?, ?, 'Draft', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        invoiceNumber, orig.customerId, orig.workOrderId, orig.estimateId,
        issueDate, dueDate,
        orig.poNumber, orig.projectName, orig.shipToAddress, orig.shipToCity, orig.shipToState, orig.shipToZip,
        orig.taxRate, orig.notes, orig.terms
      ]
    );
    const newId = result.insertId;

    const [origItems] = await db.query('SELECT * FROM invoice_line_items WHERE invoiceId = ? ORDER BY sortOrder ASC', [req.params.id]);
    for (const li of origItems) {
      await db.query(
        'INSERT INTO invoice_line_items (invoiceId, sortOrder, itemName, description, quantity, amount) VALUES (?, ?, ?, ?, ?, ?)',
        [newId, li.sortOrder, li.itemName || null, li.description, li.quantity, li.amount]
      );
    }
    await recalcInvoiceTotals(newId);

    const [[created]] = await db.query('SELECT * FROM invoices WHERE id = ?', [newId]);
    res.status(201).json(created);
  } catch (err) {
    console.error('Error duplicating invoice:', err);
    res.status(500).json({ error: 'Failed to duplicate invoice.' });
  }
});

// POST /estimates/:id/convert-to-invoice
app.post('/estimates/:id/convert-to-invoice', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    const [[estimate]] = await db.query(`
      SELECT e.*, c.companyName, c.name AS custName
      FROM estimates e LEFT JOIN customers c ON e.customerId = c.id
      WHERE e.id = ?
    `, [req.params.id]);
    if (!estimate) return res.status(404).json({ error: 'Estimate not found' });

    const invoiceNumber = await getNextInvoiceNumber();
    const issueDate = new Date().toISOString().split('T')[0];
    const dueDate = (() => { const d = new Date(); d.setDate(d.getDate() + 45); return d.toISOString().split('T')[0]; })();

    const [result] = await db.query(
      `INSERT INTO invoices (invoiceNumber, customerId, workOrderId, estimateId, status, issueDate, dueDate,
        poNumber, projectName, shipToAddress, shipToCity, shipToState, shipToZip,
        taxRate, notes, terms)
       VALUES (?, ?, ?, ?, 'Draft', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        invoiceNumber, estimate.customerId, estimate.workOrderId || null, estimate.id,
        issueDate, dueDate,
        estimate.poNumber || null, estimate.projectName || null,
        estimate.projectAddress || null, estimate.projectCity || null, estimate.projectState || null, estimate.projectZip || null,
        estimate.taxRate || 0, estimate.notes || null, estimate.terms || DEFAULT_TERMS
      ]
    );
    const newId = result.insertId;

    const [estItems] = await db.query('SELECT * FROM estimate_line_items WHERE estimateId = ? ORDER BY sortOrder ASC', [req.params.id]);
    for (const li of estItems) {
      await db.query(
        'INSERT INTO invoice_line_items (invoiceId, sortOrder, itemName, description, quantity, amount) VALUES (?, ?, ?, ?, ?, ?)',
        [newId, li.sortOrder, li.itemName || null, li.description, li.quantity, li.amount]
      );
    }
    await recalcInvoiceTotals(newId);

    // Update estimate status to Accepted if Draft or Sent
    if (estimate.status === 'Draft' || estimate.status === 'Sent') {
      await db.query("UPDATE estimates SET status='Accepted', acceptedAt=NOW(), updatedAt=NOW() WHERE id=?", [req.params.id]);
    }

    if (estimate.workOrderId) {
      await db.query(
        "UPDATE work_orders SET status = 'Invoiced Waiting for Payment' WHERE id = ?",
        [estimate.workOrderId]
      );
    }

    const [[created]] = await db.query('SELECT * FROM invoices WHERE id = ?', [newId]);
    console.log('[Estimate] Converted estimate #' + req.params.id + ' to invoice #' + newId);
    res.json({ invoiceId: newId, invoice: created });
  } catch (err) {
    console.error('Error converting estimate to invoice:', err);
    res.status(500).json({ error: 'Failed to convert estimate to invoice.' });
  }
});

// GET /settings
app.get('/settings', authenticate, async (req, res) => {
  try {
    const [rows] = await db.query('SELECT settingKey, settingValue FROM settings');
    const obj = {};
    for (const r of rows) obj[r.settingKey] = r.settingValue;
    res.json(obj);
  } catch (err) {
    console.error('Error fetching settings:', err);
    res.status(500).json({ error: 'Failed to fetch settings.' });
  }
});

// PUT /settings
app.put('/settings', authenticate, async (req, res) => {
  try {
    const b = coerceBody(req);
    for (const [key, value] of Object.entries(b)) {
      await db.query(
        'INSERT INTO settings (settingKey, settingValue, updatedAt) VALUES (?, ?, NOW()) ON DUPLICATE KEY UPDATE settingValue=?, updatedAt=NOW()',
        [key, String(value), String(value)]
      );
    }
    const [rows] = await db.query('SELECT settingKey, settingValue FROM settings');
    const obj = {};
    for (const r of rows) obj[r.settingKey] = r.settingValue;
    res.json(obj);
  } catch (err) {
    console.error('Error updating settings:', err);
    res.status(500).json({ error: 'Failed to update settings.' });
  }
});

// ─── LINE ITEM TEMPLATE ENDPOINTS ───────────────────────────────────────────

// GET /line-item-templates
app.get('/line-item-templates', authenticate, async (req, res) => {
  try {
    const { search } = req.query;
    let sql = 'SELECT * FROM line_item_templates WHERE isActive = 1';
    const params = [];
    if (search) {
      sql += ' AND description LIKE ?';
      params.push(`%${search}%`);
    }
    sql += ' ORDER BY category ASC, sortOrder ASC, description ASC';
    const [rows] = await db.query(sql, params);
    res.json(rows);
  } catch (err) {
    console.error('Error fetching line item templates:', err);
    res.status(500).json({ error: 'Failed to fetch templates.' });
  }
});

// POST /line-item-templates
app.post('/line-item-templates', authenticate, async (req, res) => {
  try {
    const b = coerceBody(req);
    if (!b.description || !String(b.description).trim()) {
      return res.status(400).json({ error: 'description is required' });
    }
    const [r] = await db.query(
      'INSERT INTO line_item_templates (description, defaultQuantity, defaultAmount, category) VALUES (?,?,?,?)',
      [String(b.description).trim(), b.defaultQuantity ?? 1, b.defaultAmount ?? null, b.category ? String(b.category).trim() : null]
    );
    const [[created]] = await db.query('SELECT * FROM line_item_templates WHERE id = ?', [r.insertId]);
    res.status(201).json(created);
  } catch (err) {
    console.error('Error creating line item template:', err);
    res.status(500).json({ error: 'Failed to create template.' });
  }
});

// PUT /line-item-templates/:id
app.put('/line-item-templates/:id', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    const b = coerceBody(req);
    const sets = [], params = [];
    for (const f of ['description', 'defaultQuantity', 'defaultAmount', 'category', 'sortOrder']) {
      if (b[f] !== undefined) { sets.push(`${f}=?`); params.push(b[f]); }
    }
    if (!sets.length) return res.status(400).json({ error: 'No fields to update.' });
    params.push(req.params.id);
    await db.query(`UPDATE line_item_templates SET ${sets.join(',')} WHERE id=?`, params);
    const [[updated]] = await db.query('SELECT * FROM line_item_templates WHERE id = ?', [req.params.id]);
    res.json(updated);
  } catch (err) {
    console.error('Error updating line item template:', err);
    res.status(500).json({ error: 'Failed to update template.' });
  }
});

// DELETE /line-item-templates/:id (soft delete)
app.delete('/line-item-templates/:id', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    await db.query('UPDATE line_item_templates SET isActive = 0 WHERE id = ?', [req.params.id]);
    res.json({ success: true });
  } catch (err) {
    console.error('Error deleting line item template:', err);
    res.status(500).json({ error: 'Failed to delete template.' });
  }
});

// ─── PDF TEMPLATE ENDPOINTS ─────────────────────────────────────────────────

// GET /pdf-templates
app.get('/pdf-templates', authenticate, async (req, res) => {
  try {
    const { type } = req.query;
    let sql = 'SELECT * FROM pdf_templates WHERE isActive = 1';
    const params = [];
    if (type) {
      sql += " AND type IN (?, 'both')";
      params.push(type);
    }
    sql += ' ORDER BY isDefault DESC, name ASC';
    const [rows] = await db.query(sql, params);

    // If a specific type was requested, mark which template is the effective default
    // Priority: type-specific default > "both" default
    if (type) {
      const typeSpecificDefault = rows.find(r => r.isDefault === 1 && r.type === type);
      const bothDefault = rows.find(r => r.isDefault === 1 && r.type === 'both');
      const effectiveDefaultId = typeSpecificDefault?.id || bothDefault?.id || null;
      for (const r of rows) {
        r.isEffectiveDefault = r.id === effectiveDefaultId ? 1 : 0;
      }
    }

    res.json(rows);
  } catch (err) {
    console.error('Error fetching pdf templates:', err);
    res.status(500).json({ error: 'Failed to fetch PDF templates.' });
  }
});

// GET /pdf-templates/debug — diagnostic endpoint (temporarily public for diagnosis)
app.get('/pdf-templates/debug', async (req, res) => {
  try {
    const [templates] = await db.query(
      'SELECT id, name, type, isDefault, isActive, LENGTH(config) as config_length, config FROM pdf_templates'
    );
    const [recentEstimates] = await db.query(
      'SELECT id, templateId FROM estimates ORDER BY id DESC LIMIT 5'
    );
    const [recentInvoices] = await db.query(
      'SELECT id, templateId FROM invoices ORDER BY id DESC LIMIT 5'
    );
    // Also show the estimates table columns to verify templateId exists
    const [estColumns] = await db.query("SHOW COLUMNS FROM estimates LIKE '%template%'");
    res.json({ templates, recentEstimates, recentInvoices, estimateColumns: estColumns });
  } catch (err) {
    console.error('Error in pdf-templates debug:', err);
    res.status(500).json({ error: err.message });
  }
});

// GET /pdf-templates/:id
app.get('/pdf-templates/:id', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    const [[tpl]] = await db.query('SELECT * FROM pdf_templates WHERE id = ? AND isActive = 1', [req.params.id]);
    if (!tpl) return res.status(404).json({ error: 'Template not found.' });
    res.json(tpl);
  } catch (err) {
    console.error('Error fetching pdf template:', err);
    res.status(500).json({ error: 'Failed to fetch PDF template.' });
  }
});

// POST /pdf-templates
app.post('/pdf-templates', authenticate, async (req, res) => {
  try {
    const b = coerceBody(req);
    if (!b.name?.trim()) return res.status(400).json({ error: 'name is required' });
    const configStr = typeof b.config === 'string' ? b.config : JSON.stringify(b.config || DEFAULT_TEMPLATE_CONFIG);
    console.log('[PDF Templates] Creating template — name:', b.name, 'type:', b.type, 'config length:', configStr.length);
    const [r] = await db.query(
      'INSERT INTO pdf_templates (name, type, config, isDefault) VALUES (?, ?, ?, 0)',
      [b.name.trim(), b.type || 'both', configStr]
    );
    const [[created]] = await db.query('SELECT * FROM pdf_templates WHERE id = ?', [r.insertId]);
    console.log('[PDF Templates] Created template id:', created.id);
    res.status(201).json(created);
  } catch (err) {
    console.error('Error creating pdf template:', err);
    res.status(500).json({ error: 'Failed to create PDF template.' });
  }
});

// PUT /pdf-templates/:id
app.put('/pdf-templates/:id', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    const b = coerceBody(req);
    const sets = [], params = [];
    if (b.name !== undefined) { sets.push('name=?'); params.push(b.name); }
    if (b.type !== undefined) { sets.push('type=?'); params.push(b.type); }
    if (b.config !== undefined) {
      const configStr = typeof b.config === 'string' ? b.config : JSON.stringify(b.config);
      console.log('[PDF Templates] PUT /pdf-templates/' + req.params.id + ' — config length:', configStr.length);
      // Parse to verify it's valid JSON and log key info
      try {
        const parsed = JSON.parse(configStr);
        console.log('[PDF Templates] Config companyInfo.name:', parsed.companyInfo?.name || '(not set)');
        console.log('[PDF Templates] Config lineItems.displayMode:', parsed.lineItems?.displayMode || '(not set)');
      } catch (pe) { console.warn('[PDF Templates] Config is not valid JSON:', pe.message); }
      sets.push('config=?'); params.push(configStr);
    }
    if (b.isDefault !== undefined) {
      sets.push('isDefault=?'); params.push(b.isDefault ? 1 : 0);
      if (b.isDefault) {
        // Get this template's type to scope the default clearing
        const [[thisTpl]] = await db.query('SELECT type FROM pdf_templates WHERE id = ?', [req.params.id]);
        const tplType = thisTpl?.type || 'both';
        // Only clear defaults of the same type
        await db.query('UPDATE pdf_templates SET isDefault = 0 WHERE type = ? AND id != ?', [tplType, req.params.id]);
      }
    }
    if (!sets.length) return res.status(400).json({ error: 'No fields to update.' });
    params.push(req.params.id);
    await db.query(`UPDATE pdf_templates SET ${sets.join(', ')} WHERE id = ?`, params);
    const [[updated]] = await db.query('SELECT * FROM pdf_templates WHERE id = ?', [req.params.id]);
    console.log('[PDF Templates] Updated template id:', req.params.id, '— stored config length:', (updated.config || '').length);
    res.json(updated);
  } catch (err) {
    console.error('Error updating pdf template:', err);
    res.status(500).json({ error: 'Failed to update PDF template.' });
  }
});

// DELETE /pdf-templates/:id (soft delete)
app.delete('/pdf-templates/:id', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    const [[tpl]] = await db.query('SELECT isDefault FROM pdf_templates WHERE id = ?', [req.params.id]);
    if (!tpl) return res.status(404).json({ error: 'Template not found.' });
    if (tpl.isDefault) return res.status(400).json({ error: 'Cannot delete the default template.' });
    await db.query('UPDATE pdf_templates SET isActive = 0 WHERE id = ?', [req.params.id]);
    res.json({ success: true });
  } catch (err) {
    console.error('Error deleting pdf template:', err);
    res.status(500).json({ error: 'Failed to delete PDF template.' });
  }
});

// POST /pdf-templates/:id/duplicate
app.post('/pdf-templates/:id/duplicate', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    const [[orig]] = await db.query('SELECT * FROM pdf_templates WHERE id = ? AND isActive = 1', [req.params.id]);
    if (!orig) return res.status(404).json({ error: 'Template not found.' });
    const [r] = await db.query(
      'INSERT INTO pdf_templates (name, type, config, isDefault) VALUES (?, ?, ?, 0)',
      [orig.name + ' (Copy)', orig.type, orig.config]
    );
    const [[created]] = await db.query('SELECT * FROM pdf_templates WHERE id = ?', [r.insertId]);
    res.status(201).json(created);
  } catch (err) {
    console.error('Error duplicating pdf template:', err);
    res.status(500).json({ error: 'Failed to duplicate PDF template.' });
  }
});

// POST /pdf-templates/preview — generate sample PDF with given config
app.post('/pdf-templates/preview', authenticate, async (req, res) => {
  try {
    const b = coerceBody(req);
    let config = DEFAULT_TEMPLATE_CONFIG;
    if (b.config) {
      const parsed = typeof b.config === 'string' ? JSON.parse(b.config) : b.config;
      config = deepMerge(DEFAULT_TEMPLATE_CONFIG, parsed);
    }
    const previewType = b.previewType || 'estimate';

    const sampleData = {
      companyName: 'SAMPLE CUSTOMER INC.',
      custName: 'John Smith',
      custPhone: '555-123-4567',
      custFax: '555-123-4568',
      custEmail: 'john@sample.com',
      billingAddress: '123 Main Street',
      billingCity: 'Chicago',
      billingState: 'IL',
      billingZip: '60601',
      projectName: 'OFFICE RENOVATION',
      projectAddress: '456 Oak Avenue',
      projectCity: 'Chicago',
      projectState: 'IL',
      projectZip: '60602',
      shipToAddress: '456 Oak Avenue',
      shipToCity: 'Chicago',
      shipToState: 'IL',
      shipToZip: '60602',
      poNumber: 'PO-12345',
      issueDate: new Date(),
      invoiceNumber: 'INV-1001',
      terms: 'Net 30. All prices valid for 30 days.',
      total: 2150.00,
      subtotal: 2150.00,
      taxRate: 0,
      taxAmount: 0
    };
    const sampleLineItems = [
      { quantity: 1, description: 'INITIAL SERVICE CALL', amount: 150.00 },
      { quantity: 2, description: 'TEMPERED GLASS PANEL 48" X 72"', amount: 850.00 },
      { quantity: 4, description: 'LABOR - INSTALLATION', amount: 300.00 },
    ];

    const pdfBuffer = await generatePdfWithConfig(sampleData, sampleLineItems, config, previewType);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline; filename="template-preview.pdf"');
    res.send(pdfBuffer);
  } catch (err) {
    console.error('Error generating template preview:', err);
    res.status(500).json({ error: 'Failed to generate preview.' });
  }
});

// GET /assets/logo — serve the company logo (black/white)
app.get('/assets/logo', (req, res) => {
  const logoPath = path.resolve(__dirname, 'assets', 'logo.png');
  if (fs.existsSync(logoPath)) {
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.sendFile(logoPath);
  } else {
    res.status(404).json({ error: 'Logo not found' });
  }
});

// GET /assets/logo-green — serve the green company logo
app.get('/assets/logo-green', (req, res) => {
  const logoPath = path.resolve(__dirname, 'assets', 'logo-green.png');
  if (fs.existsSync(logoPath)) {
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.sendFile(logoPath);
  } else {
    res.status(404).json({ error: 'Logo not found' });
  }
});

// ─── EMAIL SETTINGS ENDPOINTS ───────────────────────────────────────────────

// GET /email-settings
app.get('/email-settings', authenticate, async (req, res) => {
  try {
    const [[settings]] = await db.query('SELECT * FROM email_settings WHERE id = 1');
    if (settings) {
      if (settings.senderPassword) settings.senderPassword = '••••••••';
      if (settings.stripeSecretKey) settings.stripeSecretKey = '••••••••';
      if (settings.stripeWebhookSecret) settings.stripeWebhookSecret = '••••••••';
    }
    res.json(settings || {});
  } catch (err) {
    console.error('Error fetching email settings:', err);
    res.status(500).json({ error: 'Failed to fetch email settings.' });
  }
});

// PUT /email-settings
app.put('/email-settings', authenticate, async (req, res) => {
  try {
    const b = coerceBody(req);
    const fields = [];
    const params = [];
    if (b.smtpHost !== undefined)      { fields.push('smtpHost=?');      params.push(b.smtpHost); }
    if (b.smtpPort !== undefined)      { fields.push('smtpPort=?');      params.push(Number(b.smtpPort) || 465); }
    if (b.smtpSecure !== undefined)    { fields.push('smtpSecure=?');    params.push(b.smtpSecure ? 1 : 0); }
    if (b.senderEmail !== undefined)   { fields.push('senderEmail=?');   params.push(b.senderEmail); }
    if (b.senderPassword !== undefined && b.senderPassword !== '••••••••') {
      fields.push('senderPassword=?'); params.push(b.senderPassword);
    }
    if (b.senderName !== undefined)    { fields.push('senderName=?');    params.push(b.senderName); }
    if (b.replyTo !== undefined)       { fields.push('replyTo=?');       params.push(b.replyTo || null); }
    if (b.stripePublishableKey !== undefined) { fields.push('stripePublishableKey=?'); params.push(b.stripePublishableKey || null); }
    if (b.stripeSecretKey !== undefined && b.stripeSecretKey !== '••••••••') {
      fields.push('stripeSecretKey=?'); params.push(b.stripeSecretKey || null);
    }
    if (b.stripeWebhookSecret !== undefined && b.stripeWebhookSecret !== '••••••••') {
      fields.push('stripeWebhookSecret=?'); params.push(b.stripeWebhookSecret || null);
    }
    if (b.stripeEnabled !== undefined) { fields.push('stripeEnabled=?'); params.push(b.stripeEnabled ? 1 : 0); }
    if (b.appPublicUrl !== undefined)  { fields.push('appPublicUrl=?');  params.push(b.appPublicUrl || null); }

    if (fields.length === 0) return res.json({ message: 'No changes.' });
    await db.query(`UPDATE email_settings SET ${fields.join(', ')} WHERE id = 1`, params);
    res.json({ message: 'Email settings updated.' });
  } catch (err) {
    console.error('Error updating email settings:', err);
    res.status(500).json({ error: 'Failed to update email settings.' });
  }
});

// POST /email-settings/test
app.post('/email-settings/test', authenticate, async (req, res) => {
  try {
    const { transport, settings } = await createEmailTransport();
    await transport.sendMail({
      from: `"${settings.senderName || 'First Class Glass'}" <${settings.senderEmail}>`,
      to: settings.senderEmail,
      subject: 'Test Email from First Class Glass CRM',
      text: 'This is a test email to verify your SMTP settings are working correctly.\n\nIf you received this, your email configuration is set up properly!',
    });
    res.json({ message: 'Test email sent successfully!' });
  } catch (err) {
    console.error('Error sending test email:', err);
    res.status(500).json({ error: err.message || 'Failed to send test email.' });
  }
});

// ─── EMAIL TEMPLATE ENDPOINTS ──────────────────────────────────────────────

// GET /email-templates
app.get('/email-templates', authenticate, async (req, res) => {
  try {
    let sql = 'SELECT * FROM email_templates WHERE isActive = 1';
    const params = [];
    if (req.query.type) {
      sql += ' AND type = ?';
      params.push(req.query.type);
    }
    sql += ' ORDER BY type, isDefault DESC, name';
    const [rows] = await db.query(sql, params);
    res.json(rows);
  } catch (err) {
    console.error('Error fetching email templates:', err);
    res.status(500).json({ error: 'Failed to fetch email templates.' });
  }
});

// GET /email-templates/:id
app.get('/email-templates/:id', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    const [[row]] = await db.query('SELECT * FROM email_templates WHERE id = ? AND isActive = 1', [req.params.id]);
    if (!row) return res.status(404).json({ error: 'Template not found.' });
    res.json(row);
  } catch (err) {
    console.error('Error fetching email template:', err);
    res.status(500).json({ error: 'Failed to fetch email template.' });
  }
});

// POST /email-templates
app.post('/email-templates', authenticate, async (req, res) => {
  try {
    const b = coerceBody(req);
    if (!b.name || !b.type || !b.subject || !b.body) {
      return res.status(400).json({ error: 'name, type, subject, and body are required.' });
    }
    if (b.isDefault) {
      await db.query('UPDATE email_templates SET isDefault = 0 WHERE type = ? AND isActive = 1', [b.type]);
    }
    const [r] = await db.query(
      'INSERT INTO email_templates (name, type, subject, body, isDefault) VALUES (?, ?, ?, ?, ?)',
      [b.name, b.type, b.subject, b.body, b.isDefault ? 1 : 0]
    );
    const [[created]] = await db.query('SELECT * FROM email_templates WHERE id = ?', [r.insertId]);
    res.status(201).json(created);
  } catch (err) {
    console.error('Error creating email template:', err);
    res.status(500).json({ error: 'Failed to create email template.' });
  }
});

// PUT /email-templates/:id
app.put('/email-templates/:id', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    const b = coerceBody(req);
    const fields = [];
    const params = [];
    if (b.name !== undefined)    { fields.push('name=?');    params.push(b.name); }
    if (b.type !== undefined)    { fields.push('type=?');    params.push(b.type); }
    if (b.subject !== undefined) { fields.push('subject=?'); params.push(b.subject); }
    if (b.body !== undefined)    { fields.push('body=?');    params.push(b.body); }
    if (b.isDefault !== undefined) {
      fields.push('isDefault=?'); params.push(b.isDefault ? 1 : 0);
      if (b.isDefault) {
        const type = b.type || (await db.query('SELECT type FROM email_templates WHERE id = ?', [req.params.id]))?.[0]?.[0]?.type;
        if (type) await db.query('UPDATE email_templates SET isDefault = 0 WHERE type = ? AND id != ? AND isActive = 1', [type, req.params.id]);
      }
    }
    if (fields.length === 0) return res.json({ message: 'No changes.' });
    params.push(req.params.id);
    await db.query(`UPDATE email_templates SET ${fields.join(', ')} WHERE id = ?`, params);
    const [[updated]] = await db.query('SELECT * FROM email_templates WHERE id = ?', [req.params.id]);
    res.json(updated);
  } catch (err) {
    console.error('Error updating email template:', err);
    res.status(500).json({ error: 'Failed to update email template.' });
  }
});

// DELETE /email-templates/:id
app.delete('/email-templates/:id', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    await db.query('UPDATE email_templates SET isActive = 0 WHERE id = ?', [req.params.id]);
    res.json({ message: 'Template deleted.' });
  } catch (err) {
    console.error('Error deleting email template:', err);
    res.status(500).json({ error: 'Failed to delete email template.' });
  }
});

// ─── EMAIL SEND ENDPOINTS ──────────────────────────────────────────────────

// Helper: resolve a pdfPath to a local file buffer for attachment
async function resolvePdfAttachment(pdfPath) {
  const localPath = path.resolve(__dirname, pdfPath);
  if (fs.existsSync(localPath)) {
    return { buffer: fs.readFileSync(localPath), filename: path.basename(localPath) };
  }
  // Try S3
  if (S3_BUCKET) {
    try {
      const obj = await s3.getObject({ Bucket: S3_BUCKET, Key: pdfPath }).promise();
      return { buffer: obj.Body, filename: path.basename(pdfPath) };
    } catch (e) {
      // Try with uploads/ prefix
      const key2 = `uploads/${path.basename(pdfPath)}`;
      const obj = await s3.getObject({ Bucket: S3_BUCKET, Key: key2 }).promise();
      return { buffer: obj.Body, filename: path.basename(pdfPath) };
    }
  }
  throw new Error('PDF file not found locally or in S3');
}

// POST /email/send-estimate/:estimateId
app.post('/email/send-estimate/:estimateId', authenticate, requireNumericParam('estimateId'), async (req, res) => {
  try {
    const b = coerceBody(req);
    const estimateId = Number(req.params.estimateId);

    // Load estimate + customer
    const [[est]] = await db.query(`
      SELECT e.*, c.companyName, c.name AS custName, c.phone AS custPhone, c.email AS custEmail
      FROM estimates e LEFT JOIN customers c ON e.customerId = c.id
      WHERE e.id = ?
    `, [estimateId]);
    if (!est) return res.status(404).json({ error: 'Estimate not found.' });

    const recipientEmail = b.recipientEmail || est.custEmail;
    if (!recipientEmail) return res.status(400).json({ error: 'Recipient email is required.' });

    // Save email to customer if requested
    if (b.saveEmail && b.recipientEmail && est.customerId) {
      await db.query('UPDATE customers SET email = ? WHERE id = ?', [b.recipientEmail, est.customerId]);
    }

    // Generate PDF if needed
    let pdfPath = est.pdfPath;
    if (!pdfPath) {
      const pdfBuffer = await generateEstimatePdf(estimateId);
      const filename = `estimate_${estimateId}_${Date.now()}.pdf`;
      const localDir = path.resolve(__dirname, 'uploads');
      if (!fs.existsSync(localDir)) fs.mkdirSync(localDir, { recursive: true });
      const localPath = path.join(localDir, filename);
      fs.writeFileSync(localPath, pdfBuffer);
      pdfPath = `uploads/${filename}`;
      await db.query('UPDATE estimates SET pdfPath=?, updatedAt=NOW() WHERE id=?', [pdfPath, estimateId]);
      await uploadToS3IfConfigured(localPath, pdfPath);
    }

    // Resolve PDF for attachment
    const attachment = await resolvePdfAttachment(pdfPath);

    // Generate public review token — delete any existing unused tokens first to prevent duplicates
    const pubToken = generatePublicToken();
    const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    await db.query(
      "DELETE FROM public_tokens WHERE estimateId = ? AND type = 'estimate_review' AND usedAt IS NULL",
      [estimateId]
    );
    await db.query(
      'INSERT INTO public_tokens (token, type, estimateId, recipientEmail, expiresAt) VALUES (?, ?, ?, ?, ?)',
      [pubToken, 'estimate_review', estimateId, recipientEmail, expiresAt]
    );
    await db.query('UPDATE estimates SET publicToken=?, tokenExpiresAt=? WHERE id=?', [pubToken, expiresAt, estimateId]);

    const appUrl = await getAppPublicUrl(req);
    const reviewUrl = appUrl ? `${appUrl}/public/estimate/${pubToken}` : '';
    console.log('[Email] Estimate review URL:', reviewUrl || '(empty — no appUrl)', '| appUrl:', appUrl || '(empty)');
    est.estimateLink = reviewUrl;

    // Get subject/body from request (already merged by frontend) or merge now
    let subject = b.subject;
    let body = b.body;
    if (!subject || !body) {
      const [[tmpl]] = b.templateId
        ? await db.query('SELECT * FROM email_templates WHERE id = ?', [b.templateId])
        : await db.query("SELECT * FROM email_templates WHERE type = 'estimate' AND isDefault = 1 AND isActive = 1 LIMIT 1");
      if (tmpl) {
        subject = subject || mergeEmailFields(tmpl.subject, est);
        body = body || mergeEmailFields(tmpl.body, est);
      } else {
        subject = subject || 'Estimate from First Class Glass & Mirror, Inc.';
        body = body || 'Please find attached the estimate.';
      }
    }

    // Build branded HTML email with green header
    const logoUrl = appUrl ? `${appUrl}/assets/logo-green` : '';
    let htmlBody = `
      <div style="max-width:600px;margin:0 auto;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif">
        <div style="background:white;padding:30px 20px;text-align:center;border-bottom:3px solid #1b5e20;border-radius:12px 12px 0 0">
          ${logoUrl ? `<img src="${logoUrl}" alt="First Class Glass" style="height:100px;margin-bottom:16px" onerror="this.style.display='none'">` : ''}
          <div style="color:#1b5e20;font-size:20px;font-weight:700;letter-spacing:2px;text-transform:uppercase">ESTIMATE</div>
        </div>
        <div style="background:white;padding:30px;border:1px solid #e0e0e0;border-top:none;border-radius:0 0 12px 12px">
          ${body.replace(/\n/g, '<br>')}
    `;
    if (reviewUrl) {
      htmlBody += `
          <div style="text-align:center;margin:24px 0">
            <a href="${reviewUrl}" style="display:inline-block;padding:14px 40px;background:#1b5e20;color:white;text-decoration:none;border-radius:8px;font-size:16px;font-weight:600">
              View &amp; Respond to Estimate
            </a>
          </div>
          <p style="text-align:center;font-size:12px;color:#999">Or copy this link: ${reviewUrl}</p>
      `;
    }
    htmlBody += `
        </div>
        <div style="text-align:center;padding:16px;color:#999;font-size:11px">
          First Class Glass &amp; Mirror, Inc. | 1513 Industrial Drive, Itasca, IL 60143 | 630-250-9777
        </div>
      </div>
    `;

    // Send email
    const { transport, settings } = await createEmailTransport();
    await transport.sendMail({
      from: `"${settings.senderName || 'First Class Glass'}" <${settings.senderEmail}>`,
      replyTo: settings.replyTo || settings.senderEmail,
      to: recipientEmail,
      subject,
      text: body + (reviewUrl ? `\n\nView & respond to this estimate: ${reviewUrl}` : ''),
      html: htmlBody,
      attachments: [{
        filename: attachment.filename,
        content: attachment.buffer,
        contentType: 'application/pdf',
      }],
    });

    // Log
    await db.query(
      'INSERT INTO email_log (templateId, estimateId, recipientEmail, recipientName, subject, body, attachmentPath, status, sentBy) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [b.templateId || null, estimateId, recipientEmail, b.recipientName || est.companyName || est.custName || null, subject, body, pdfPath, 'sent', req.user?.username || null]
    );

    // Update status
    await db.query("UPDATE estimates SET status='Sent', sentAt=NOW(), updatedAt=NOW() WHERE id=?", [estimateId]);

    res.json({ message: 'Email sent successfully!' });
  } catch (err) {
    console.error('Error sending estimate email:', err);
    // Log the failure
    try {
      const b = coerceBody(req);
      await db.query(
        'INSERT INTO email_log (estimateId, recipientEmail, subject, status, errorMessage, sentBy) VALUES (?, ?, ?, ?, ?, ?)',
        [req.params.estimateId, b.recipientEmail || '', b.subject || '', 'failed', err.message, req.user?.username || null]
      );
    } catch (logErr) { /* ignore */ }
    res.status(500).json({ error: err.message || 'Failed to send email.' });
  }
});

// POST /email/send-invoice/:invoiceId
app.post('/email/send-invoice/:invoiceId', authenticate, requireNumericParam('invoiceId'), async (req, res) => {
  try {
    const b = coerceBody(req);
    const invoiceId = Number(req.params.invoiceId);

    const [[inv]] = await db.query(`
      SELECT i.*, c.companyName, c.name AS custName, c.phone AS custPhone, c.email AS custEmail
      FROM invoices i LEFT JOIN customers c ON i.customerId = c.id
      WHERE i.id = ?
    `, [invoiceId]);
    if (!inv) return res.status(404).json({ error: 'Invoice not found.' });

    const recipientEmail = b.recipientEmail || inv.custEmail;
    if (!recipientEmail) return res.status(400).json({ error: 'Recipient email is required.' });

    if (b.saveEmail && b.recipientEmail && inv.customerId) {
      await db.query('UPDATE customers SET email = ? WHERE id = ?', [b.recipientEmail, inv.customerId]);
    }

    let pdfPath = inv.pdfPath;
    if (!pdfPath) {
      const pdfBuffer = await generateInvoicePdf(invoiceId);
      const filename = `invoice_${invoiceId}_${Date.now()}.pdf`;
      const localDir = path.resolve(__dirname, 'uploads');
      if (!fs.existsSync(localDir)) fs.mkdirSync(localDir, { recursive: true });
      const localPath = path.join(localDir, filename);
      fs.writeFileSync(localPath, pdfBuffer);
      pdfPath = `uploads/${filename}`;
      await db.query('UPDATE invoices SET pdfPath=?, updatedAt=NOW() WHERE id=?', [pdfPath, invoiceId]);
      await uploadToS3IfConfigured(localPath, pdfPath);
    }

    const attachment = await resolvePdfAttachment(pdfPath);

    // Generate public payment token
    const pubToken = generatePublicToken();
    const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    await db.query(
      'INSERT INTO public_tokens (token, type, invoiceId, recipientEmail, expiresAt) VALUES (?, ?, ?, ?, ?)',
      [pubToken, 'invoice_payment', invoiceId, recipientEmail, expiresAt]
    );
    await db.query('UPDATE invoices SET publicToken=?, tokenExpiresAt=? WHERE id=?', [pubToken, expiresAt, invoiceId]);

    const appUrl = await getAppPublicUrl(req);
    const paymentUrl = appUrl ? `${appUrl}/public/invoice/${pubToken}` : '';
    inv.paymentLink = paymentUrl;

    // Calculate daysOverdue for merge
    if (inv.dueDate) {
      const due = new Date(inv.dueDate);
      const now = new Date();
      const diff = Math.floor((now - due) / (1000 * 60 * 60 * 24));
      inv.daysOverdue = diff > 0 ? String(diff) : '0';
    }

    let subject = b.subject;
    let body = b.body;
    if (!subject || !body) {
      const [[tmpl]] = b.templateId
        ? await db.query('SELECT * FROM email_templates WHERE id = ?', [b.templateId])
        : await db.query("SELECT * FROM email_templates WHERE type = 'invoice' AND isDefault = 1 AND isActive = 1 LIMIT 1");
      if (tmpl) {
        subject = subject || mergeEmailFields(tmpl.subject, inv);
        body = body || mergeEmailFields(tmpl.body, inv);
      } else {
        subject = subject || `Invoice #${inv.invoiceNumber} from First Class Glass & Mirror, Inc.`;
        body = body || 'Please find attached the invoice.';
      }
    }

    // Build branded HTML email with green header
    const invoiceLogoUrl = appUrl ? `${appUrl}/assets/logo-green` : '';
    let htmlBody = `
      <div style="max-width:600px;margin:0 auto;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif">
        <div style="background:white;padding:30px 20px;text-align:center;border-bottom:3px solid #1b5e20;border-radius:12px 12px 0 0">
          ${invoiceLogoUrl ? `<img src="${invoiceLogoUrl}" alt="First Class Glass" style="height:100px;margin-bottom:16px" onerror="this.style.display='none'">` : ''}
          <div style="color:#1b5e20;font-size:20px;font-weight:700;letter-spacing:2px;text-transform:uppercase">INVOICE #${escHtml(inv.invoiceNumber)}</div>
        </div>
        <div style="background:white;padding:30px;border:1px solid #e0e0e0;border-top:none;border-radius:0 0 12px 12px">
          ${body.replace(/\n/g, '<br>')}
    `;
    if (paymentUrl) {
      htmlBody += `
          <div style="text-align:center;margin:24px 0">
            <a href="${paymentUrl}" style="display:inline-block;padding:14px 40px;background:#1b5e20;color:white;text-decoration:none;border-radius:8px;font-size:16px;font-weight:600">
              View Invoice
            </a>
          </div>
          <p style="text-align:center;font-size:12px;color:#999">Or copy this link: ${paymentUrl}</p>
      `;
    }
    // Close the branded email wrapper
    htmlBody += `
        </div>
        <div style="text-align:center;padding:16px;color:#999;font-size:11px">
          First Class Glass &amp; Mirror, Inc. | 1513 Industrial Drive, Itasca, IL 60143 | 630-250-9777
        </div>
      </div>
    `;

    const { transport, settings } = await createEmailTransport();
    await transport.sendMail({
      from: `"${settings.senderName || 'First Class Glass'}" <${settings.senderEmail}>`,
      replyTo: settings.replyTo || settings.senderEmail,
      to: recipientEmail,
      subject,
      text: body + (paymentUrl ? `\n\nView this invoice: ${paymentUrl}` : ''),
      html: htmlBody,
      attachments: [{
        filename: attachment.filename,
        content: attachment.buffer,
        contentType: 'application/pdf',
      }],
    });

    await db.query(
      'INSERT INTO email_log (templateId, invoiceId, recipientEmail, recipientName, subject, body, attachmentPath, status, sentBy) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [b.templateId || null, invoiceId, recipientEmail, b.recipientName || inv.companyName || inv.custName || null, subject, body, pdfPath, 'sent', req.user?.username || null]
    );

    await db.query("UPDATE invoices SET status='Sent', sentAt=NOW(), updatedAt=NOW() WHERE id=?", [invoiceId]);

    res.json({ message: 'Email sent successfully!' });
  } catch (err) {
    console.error('Error sending invoice email:', err);
    try {
      const b = coerceBody(req);
      await db.query(
        'INSERT INTO email_log (invoiceId, recipientEmail, subject, status, errorMessage, sentBy) VALUES (?, ?, ?, ?, ?, ?)',
        [req.params.invoiceId, b.recipientEmail || '', b.subject || '', 'failed', err.message, req.user?.username || null]
      );
    } catch (logErr) { /* ignore */ }
    res.status(500).json({ error: err.message || 'Failed to send email.' });
  }
});

// POST /email/send-reminder/:invoiceId
app.post('/email/send-reminder/:invoiceId', authenticate, requireNumericParam('invoiceId'), async (req, res) => {
  try {
    const b = coerceBody(req);
    const invoiceId = Number(req.params.invoiceId);

    const [[inv]] = await db.query(`
      SELECT i.*, c.companyName, c.name AS custName, c.phone AS custPhone, c.email AS custEmail
      FROM invoices i LEFT JOIN customers c ON i.customerId = c.id
      WHERE i.id = ?
    `, [invoiceId]);
    if (!inv) return res.status(404).json({ error: 'Invoice not found.' });

    const recipientEmail = b.recipientEmail || inv.custEmail;
    if (!recipientEmail) return res.status(400).json({ error: 'Recipient email is required.' });

    if (b.saveEmail && b.recipientEmail && inv.customerId) {
      await db.query('UPDATE customers SET email = ? WHERE id = ?', [b.recipientEmail, inv.customerId]);
    }

    // Generate PDF if needed
    let pdfPath = inv.pdfPath;
    if (!pdfPath) {
      const pdfBuffer = await generateInvoicePdf(invoiceId);
      const filename = `invoice_${invoiceId}_${Date.now()}.pdf`;
      const localDir = path.resolve(__dirname, 'uploads');
      if (!fs.existsSync(localDir)) fs.mkdirSync(localDir, { recursive: true });
      const localPath = path.join(localDir, filename);
      fs.writeFileSync(localPath, pdfBuffer);
      pdfPath = `uploads/${filename}`;
      await db.query('UPDATE invoices SET pdfPath=?, updatedAt=NOW() WHERE id=?', [pdfPath, invoiceId]);
      await uploadToS3IfConfigured(localPath, pdfPath);
    }

    const attachment = await resolvePdfAttachment(pdfPath);

    // Calculate daysOverdue
    if (inv.dueDate) {
      const due = new Date(inv.dueDate);
      const now = new Date();
      const diff = Math.floor((now - due) / (1000 * 60 * 60 * 24));
      inv.daysOverdue = diff > 0 ? String(diff) : '0';
    }

    let subject = b.subject;
    let body = b.body;
    if (!subject || !body) {
      const [[tmpl]] = b.templateId
        ? await db.query('SELECT * FROM email_templates WHERE id = ?', [b.templateId])
        : await db.query("SELECT * FROM email_templates WHERE type = 'payment_reminder' AND isDefault = 1 AND isActive = 1 LIMIT 1");
      if (tmpl) {
        subject = subject || mergeEmailFields(tmpl.subject, inv);
        body = body || mergeEmailFields(tmpl.body, inv);
      } else {
        subject = subject || `Payment Reminder - Invoice #${inv.invoiceNumber}`;
        body = body || 'This is a reminder about your outstanding invoice.';
      }
    }

    // Build branded HTML email
    const reminderAppUrl = await getAppPublicUrl(req);
    const reminderLogoUrl = reminderAppUrl ? `${reminderAppUrl}/assets/logo-green` : '';
    const reminderHtml = `
      <div style="max-width:600px;margin:0 auto;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif">
        <div style="background:white;padding:30px 20px;text-align:center;border-bottom:3px solid #1b5e20;border-radius:12px 12px 0 0">
          ${reminderLogoUrl ? `<img src="${reminderLogoUrl}" alt="First Class Glass" style="height:100px;margin-bottom:16px" onerror="this.style.display='none'">` : ''}
          <div style="color:#1b5e20;font-size:20px;font-weight:700;letter-spacing:2px;text-transform:uppercase">PAYMENT REMINDER</div>
        </div>
        <div style="background:white;padding:30px;border:1px solid #e0e0e0;border-top:none;border-radius:0 0 12px 12px">
          ${body.replace(/\n/g, '<br>')}
        </div>
        <div style="text-align:center;padding:16px;color:#999;font-size:11px">
          First Class Glass &amp; Mirror, Inc. | 1513 Industrial Drive, Itasca, IL 60143 | 630-250-9777
        </div>
      </div>
    `;

    const { transport, settings } = await createEmailTransport();
    await transport.sendMail({
      from: `"${settings.senderName || 'First Class Glass'}" <${settings.senderEmail}>`,
      replyTo: settings.replyTo || settings.senderEmail,
      to: recipientEmail,
      subject,
      text: body,
      html: reminderHtml,
      attachments: [{
        filename: attachment.filename,
        content: attachment.buffer,
        contentType: 'application/pdf',
      }],
    });

    await db.query(
      'INSERT INTO email_log (templateId, invoiceId, recipientEmail, recipientName, subject, body, attachmentPath, status, sentBy) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [b.templateId || null, invoiceId, recipientEmail, b.recipientName || inv.companyName || inv.custName || null, subject, body, pdfPath, 'sent', req.user?.username || null]
    );

    // Don't change invoice status for reminders
    res.json({ message: 'Reminder sent successfully!' });
  } catch (err) {
    console.error('Error sending reminder email:', err);
    try {
      const b = coerceBody(req);
      await db.query(
        'INSERT INTO email_log (invoiceId, recipientEmail, subject, status, errorMessage, sentBy) VALUES (?, ?, ?, ?, ?, ?)',
        [req.params.invoiceId, b.recipientEmail || '', b.subject || '', 'failed', err.message, req.user?.username || null]
      );
    } catch (logErr) { /* ignore */ }
    res.status(500).json({ error: err.message || 'Failed to send reminder.' });
  }
});

// ════════════════════════════════════════════════════════════════════════════
// INVOICE COLLECTIONS / PAYMENT REMINDERS (review-before-send)
// QuickBooks Desktop stays the source of truth. The CRM only tracks overdue
// status, computes late fees, and drafts reminder emails for the user to approve.
// ════════════════════════════════════════════════════════════════════════════

const COLLECTIONS_CHASEABLE = ['Sent', 'Partial', 'Overdue', 'Unpaid'];
const LATE_FEE_RATE = 0.15;       // 15%

// ── Payment-terms regimes ───────────────────────────────────────────────────
// Invoices keep the terms they were issued under. The regime is decided by the
// date the invoice ENTERED THE SYSTEM (invoices.createdAt; issue/doc date as
// fallback):
//   before 2026-11-30  -> LEGACY:  Net 45; 15% at due, +15% every 30 days
//   2026-11-30 onward  -> CURRENT: Net 30; 15% at due, +15% every 15 days
// An undatable invoice gets LEGACY — never apply the harsher cadence to a row
// we cannot date.
const NEW_TERMS_CUTOFF = '2026-11-30';
const TERMS_LEGACY = {
  netDays: 45,
  escalateEveryDays: 30,
  label: 'Net 45 (legacy)',
  sentence: 'Per our terms, a 15% late fee applies once an invoice is 45 days past the invoice date.',
};
const TERMS_CURRENT = {
  netDays: 30,
  escalateEveryDays: 15,
  label: 'Net 30',
  sentence: 'Payment is due within thirty (30) days of the invoice date. Past-due balances incur a 15% late fee, with an additional 15% added every fifteen (15) days thereafter until paid in full.',
};
function dateKeyForTerms(v) {
  if (!v) return null;
  if (v instanceof Date) return isNaN(v.getTime()) ? null : v.toISOString().slice(0, 10);
  const s = String(v);
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : null;
}
function termsFor(inv) {
  const entered = dateKeyForTerms(inv && inv.createdAt)
    || dateKeyForTerms(inv && inv.issueDate)
    || dateKeyForTerms(inv && inv.docDate);
  return entered && entered >= NEW_TERMS_CUTOFF ? TERMS_CURRENT : TERMS_LEGACY;
}

function round2(n) { return Math.round((Number(n) || 0) * 100) / 100; }

// Calendar-day number (UTC) for a date — used for exact whole-day differences
// that do NOT drift across daylight-saving boundaries.
function dayNumber(d) {
  const x = new Date(d);
  return Math.floor(Date.UTC(x.getFullYear(), x.getMonth(), x.getDate()) / (24 * 60 * 60 * 1000));
}

// Compute collections fields for an invoice row.
// Returns { daysOverdue, daysSinceInvoice, dueDate, outstanding, lateFee, reminderStage }.
function computeCollections(inv, now = new Date()) {
  const total = Number(inv.total) || 0;
  const amountPaid = Number(inv.amountPaid) || 0;
  const outstanding = round2(Math.max(0, total - amountPaid));
  const terms = termsFor(inv);

  const todayNum = dayNumber(now);
  // Collections clock start: when the invoice was emailed to the customer
  // (invoiceSentAt) takes precedence — the net term runs from the send.
  // Fall back to invoice date / docDate / createdAt for invoices never sent here.
  const clockStartObj = inv.invoiceSentAt
    ? new Date(inv.invoiceSentAt)
    : (inv.issueDate ? new Date(inv.issueDate)
      : (inv.docDate ? new Date(inv.docDate)
        : (inv.createdAt ? new Date(inv.createdAt) : new Date(now))));
  const issueNum = dayNumber(clockStartObj);

  // dueDate = clockStart + netDays when sent; else explicit invoices.dueDate; else invoice date + netDays
  let dueNum, dueLabel;
  if (inv.invoiceSentAt) {
    dueNum = issueNum + terms.netDays;
    dueLabel = new Date(clockStartObj);
    dueLabel.setDate(dueLabel.getDate() + terms.netDays);
  } else if (inv.dueDate) {
    dueNum = dayNumber(inv.dueDate);
    dueLabel = new Date(inv.dueDate);
  } else {
    dueNum = issueNum + terms.netDays;
    dueLabel = new Date(clockStartObj);
    dueLabel.setDate(dueLabel.getDate() + terms.netDays);
  }

  const daysOverdue = todayNum - dueNum;          // negative => not yet due
  const daysSinceInvoice = todayNum - issueNum;

  // ── Late fee policy (auditable) ──────────────────────────────────────────
  //   Let B = outstanding balance (total - amountPaid).
  //   When the invoice reaches its due date (daysOverdue >= 0, i.e. netDays
  //   after the invoice date), a 15% late fee is applied to B.
  //   Then for every additional full escalation period it remains unpaid, another 15%
  //   is applied to the *running* (fee-inclusive) balance — i.e. it COMPOUNDS:
  //       balance *= 1.15  at the due date, then *= 1.15 again each period.
  //   Number of 15% applications:  n = 1 + floor(daysOverdue / escalateEveryDays).
  //   Total owed with fees = B * (1.15 ^ n).
  //   lateFee = totalOwed - B = B * (1.15^n - 1).
  let lateFee = 0;
  if (daysOverdue >= 0 && outstanding > 0) {
    const n = 1 + Math.floor(daysOverdue / terms.escalateEveryDays);
    lateFee = round2(outstanding * (Math.pow(1 + LATE_FEE_RATE, n) - 1));
  }

  // ── Reminder stage ───────────────────────────────────────────────────────
  let reminderStage;
  if (daysOverdue >= 0) {
    const level = Math.floor(daysOverdue / terms.escalateEveryDays); // 0 at due, 1 after one period, ...
    reminderStage = level === 0 ? 'Past Due' : `Escalation +${level * terms.escalateEveryDays}`;
  } else if (daysSinceInvoice >= 0) {
    reminderStage = 'Due Soon';   // issued, inside the pre-due window (gentle nudge)
  } else {
    reminderStage = 'None';       // future-dated / not yet issued
  }

  const pad = (n) => String(n).padStart(2, '0');
  const dueDateStr = `${dueLabel.getFullYear()}-${pad(dueLabel.getMonth() + 1)}-${pad(dueLabel.getDate())}`;

  return {
    daysOverdue,
    daysSinceInvoice,
    dueDate: dueDateStr,
    outstanding,
    lateFee,
    reminderStage,
    termsNetDays: terms.netDays,
    termsEscalateEveryDays: terms.escalateEveryDays,
    termsLabel: terms.label,
    termsSentence: terms.sentence,
  };
}

function fmtMoneyServer(n) {
  return '$' + (Number(n) || 0).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

// Build the reminder email draft (subject/body/to) for an invoice's current stage.
function buildReminderDraft(inv, comp) {
  const custName = inv.companyName || inv.custName || 'Customer';
  const invNo = inv.invoiceNumber || inv.qbDocNumber || inv.id;
  const total = Number(inv.total) || 0;
  const amountPaid = Number(inv.amountPaid) || 0;
  const isPartial = amountPaid > 0 && amountPaid < total;

  let subject;
  if (comp.reminderStage === 'Due Soon') {
    subject = `Upcoming payment — Invoice #${invNo}`;
  } else if (comp.reminderStage === 'Past Due') {
    subject = `Past due: Invoice #${invNo} — ${fmtMoneyServer(comp.outstanding)} outstanding`;
  } else {
    subject = `FINAL NOTICE — Invoice #${invNo} is ${comp.daysOverdue} days past due`;
  }

  const lines = [];
  lines.push(`Hello ${custName},`);
  lines.push('');
  if (comp.reminderStage === 'Due Soon') {
    lines.push(`This is a friendly reminder that Invoice #${invNo} is coming due.`);
  } else {
    lines.push(`Our records show that Invoice #${invNo} is currently ${comp.daysOverdue} day(s) past due.`);
  }
  lines.push('');
  lines.push(`Invoice #: ${invNo}`);
  lines.push(`Original amount: ${fmtMoneyServer(total)}`);
  if (isPartial) {
    lines.push(`Amount paid: ${fmtMoneyServer(amountPaid)}`);
  }
  lines.push(`Outstanding balance: ${fmtMoneyServer(comp.outstanding)}`);
  if (comp.daysOverdue >= 0) {
    lines.push(`Days past due: ${comp.daysOverdue}`);
  }
  // Policy sentence only — no computed fee amounts go in the email.
  if (comp.daysOverdue >= 0) {
    lines.push('');
    lines.push(comp.termsSentence);
  }
  lines.push('');
  lines.push('Reply to this email or call us at 630-250-9777 to arrange payment.');
  lines.push('');
  lines.push('Thank you,');
  lines.push('First Class Glass & Mirror, Inc.');

  return {
    subject,
    body: lines.join('\n'),
    to: inv.custEmail || '',
    lateFee: comp.lateFee,
    outstanding: comp.outstanding,
    reminderStage: comp.reminderStage,
    daysOverdue: comp.daysOverdue,
  };
}

async function getInvoiceWithCustomer(id) {
  const [[inv]] = await db.query(`
    SELECT i.*, c.companyName, c.name AS custName, c.email AS custEmail, c.phone AS custPhone
    FROM invoices i LEFT JOIN customers c ON i.customerId = c.id
    WHERE i.id = ?
  `, [id]);
  return inv || null;
}

// Reminder attachment: the invoice row's stored PDF (same file + same
// resolvePdfAttachment local/S3 fetch the ViewWorkOrder invoice-send uses).
// Never throws — a missing/unreadable/oversized PDF yields { attachment: null,
// warning } so the reminder still sends without it.
const REMINDER_ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024;
async function resolveReminderAttachment(inv) {
  const invNo = inv.invoiceNumber || inv.qbDocNumber || inv.id;
  const filename = `INVOICE-${String(invNo).replace(/[^A-Za-z0-9_-]/g, '')}.pdf`;
  if (!inv.pdfPath) {
    return { attachment: null, filename: null, warning: 'No invoice PDF on file — reminder will send without attachment.' };
  }
  try {
    const a = await resolvePdfAttachment(inv.pdfPath);
    const size = a.buffer ? a.buffer.length : 0;
    if (!size) {
      return { attachment: null, filename: null, warning: 'Invoice PDF on file is empty — reminder will send without attachment.' };
    }
    if (size > REMINDER_ATTACHMENT_MAX_BYTES) {
      return { attachment: null, filename: null, warning: `Invoice PDF is too large to attach (${(size / 1024 / 1024).toFixed(1)} MB, limit 10 MB) — reminder will send without attachment.` };
    }
    return { attachment: { filename, content: a.buffer, contentType: 'application/pdf' }, filename, size, warning: null };
  } catch (e) {
    console.warn('[reminder] invoice PDF attach failed:', inv.pdfPath, e.message);
    return { attachment: null, filename: null, warning: 'Invoice PDF on file could not be loaded — reminder will send without attachment.' };
  }
}

// Branded HTML wrapper (matches the existing reminder email styling). Shared by
// /reminder/send and /reminder/send-test so the test is byte-identical to a real send.
function buildReminderHtml(body) {
  return `
      <div style="max-width:600px;margin:0 auto;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif">
        <div style="background:white;padding:30px 20px;text-align:center;border-bottom:3px solid #1b5e20;border-radius:12px 12px 0 0">
          <div style="color:#1b5e20;font-size:20px;font-weight:700;letter-spacing:2px;text-transform:uppercase">PAYMENT REMINDER</div>
        </div>
        <div style="background:white;padding:30px;border:1px solid #e0e0e0;border-top:none;border-radius:0 0 12px 12px">
          ${String(body).replace(/\n/g, '<br>')}
        </div>
        <div style="text-align:center;padding:16px;color:#999;font-size:11px">
          First Class Glass &amp; Mirror, Inc. | 1513 Industrial Drive, Itasca, IL 60143 | 630-250-9777
        </div>
      </div>`;
}

// POST /invoices/:id/reminder/draft — build (do NOT send) the reminder for review
app.post('/invoices/:id/reminder/draft', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    const inv = await getInvoiceWithCustomer(Number(req.params.id));
    if (!inv) return res.status(404).json({ error: 'Invoice not found.' });
    const comp = computeCollections(inv);
    const draft = buildReminderDraft(inv, comp);
    const att = await resolveReminderAttachment(inv);
    res.json({
      ...draft,
      invoiceNumber: inv.invoiceNumber,
      attachmentName: att.filename,
      attachmentSize: att.size || null,
      attachmentWarning: att.warning,
    });
  } catch (err) {
    console.error('Reminder draft error:', err);
    res.status(500).json({ error: 'Failed to draft reminder.' });
  }
});

// POST /invoices/:id/reminder/send — send the (possibly edited) reminder
app.post('/invoices/:id/reminder/send', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    const invoiceId = Number(req.params.id);
    const b = coerceBody(req);
    const inv = await getInvoiceWithCustomer(invoiceId);
    if (!inv) return res.status(404).json({ error: 'Invoice not found.' });

    const comp = computeCollections(inv);
    const stage = comp.reminderStage;
    const to = (b.to || inv.custEmail || '').trim();
    const subject = (b.subject || '').trim();
    const body = b.body || '';
    if (!to) return res.status(400).json({ error: 'Recipient email is required.' });
    if (!subject || !body) return res.status(400).json({ error: 'Subject and body are required.' });

    // Atomic double-send guard: refuse if a 'Sent' reminder already exists for
    // this invoice + stage within the last 12 hours (blocks double-click).
    const [[recent]] = await db.query(
      `SELECT id FROM invoice_reminders
        WHERE invoiceId = ? AND stage = ? AND status = 'Sent'
          AND createdAt >= DATE_SUB(NOW(), INTERVAL 12 HOUR)
        LIMIT 1`,
      [invoiceId, stage]
    );
    if (recent) {
      return res.status(409).json({ error: `A "${stage}" reminder for this invoice was already sent in the last 12 hours.` });
    }

    const html = buildReminderHtml(body);

    const att = await resolveReminderAttachment(inv);
    const attachments = att.attachment ? [att.attachment] : [];

    const { transport, settings } = await createEmailTransport();
    console.log('[reminder] sending -> to:', to, '| invoice:', invoiceId, '| attachment:', att.filename || `none (${att.warning})`);
    await transport.sendMail({
      from: `"${settings.senderName || 'First Class Glass'}" <${settings.senderEmail}>`,
      replyTo: settings.replyTo || settings.senderEmail,
      to,
      subject,
      text: body,
      html,
      attachments,
    });

    await db.query(
      `INSERT INTO invoice_reminders (invoiceId, stage, daysOverdue, lateFeeAtSend, sentBy, sentTo, emailSubject, emailBody, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'Sent')`,
      [invoiceId, stage, comp.daysOverdue, comp.lateFee, req.user?.username || null, to, subject, body]
    );
    await db.query(
      'UPDATE invoices SET reminderStage = ?, lastReminderAt = NOW(), lateFeeAmount = ?, updatedAt = NOW() WHERE id = ?',
      [stage, comp.lateFee, invoiceId]
    );

    res.json({ ok: true, stage, lateFee: comp.lateFee, sentTo: to, attachment: att.filename || null });
  } catch (err) {
    console.error('Reminder send error:', err);
    res.status(500).json({ error: err.message || 'Failed to send reminder.' });
  }
});

// POST /invoices/:id/reminder/send-test — send the EXACT reminder the real send
// would (same body/HTML/attachment/transport) to testRecipient only, subject
// prefixed "[TEST] ". Writes NOTHING: no invoice_reminders row, no stage /
// lastReminderAt / status change, and no double-send guard (it isn't a send).
app.post('/invoices/:id/reminder/send-test', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    const invoiceId = Number(req.params.id);
    const b = coerceBody(req);
    const inv = await getInvoiceWithCustomer(invoiceId);
    if (!inv) return res.status(404).json({ error: 'Invoice not found.' });

    const to = String(b.testRecipient || '').trim();
    const subject = (b.subject || '').trim();
    const body = b.body || '';
    if (!/^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(to)) {
      return res.status(400).json({ error: 'A single valid test recipient email is required.' });
    }
    if (!subject || !body) return res.status(400).json({ error: 'Subject and body are required.' });

    const html = buildReminderHtml(body);
    const att = await resolveReminderAttachment(inv);
    const attachments = att.attachment ? [att.attachment] : [];

    const { transport, settings } = await createEmailTransport();
    console.log('[reminder] TEST sending -> to:', to, '| invoice:', invoiceId, '| attachment:', att.filename || `none (${att.warning})`);
    const info = await transport.sendMail({
      from: `"${settings.senderName || 'First Class Glass'}" <${settings.senderEmail}>`,
      replyTo: settings.replyTo || settings.senderEmail,
      to,
      subject: `[TEST] ${subject}`,
      text: body,
      html,
      attachments,
    });

    res.json({
      ok: true,
      test: true,
      sentTo: to,
      subject: `[TEST] ${subject}`,
      attachment: att.filename || null,
      attachmentWarning: att.warning,
      messageId: info?.messageId || null,
      response: info?.response || null,
    });
  } catch (err) {
    console.error('Reminder test-send error:', err);
    res.status(500).json({ error: err.message || 'Failed to send test reminder.' });
  }
});

// POST /invoices/collections/bulk-send — send the STANDARD stage reminder for
// several invoices in one pass. Per-invoice editing stays in the single Draft
// Reminder flow; the bulk modal is the review step here. Body:
//   { items: [{ invoiceId, to? }] }   (max 50)
// `to` fills in / overrides the recipient for that invoice. When the customer
// has NO email on file, a provided address is also saved to the customer
// record (never overwrites an existing one). Each send is identical to the
// single /reminder/send path: same draft builder, HTML, attachment, 12h
// duplicate guard, invoice_reminders row and stage advance. Sends run
// sequentially with a small gap; one failure never aborts the batch.
app.post('/invoices/collections/bulk-send', authenticate, async (req, res) => {
  const b = coerceBody(req);
  const items = Array.isArray(b.items) ? b.items : [];
  if (!items.length) return res.status(400).json({ error: 'No invoices selected.' });
  if (items.length > 50) return res.status(400).json({ error: 'At most 50 reminders per batch.' });

  let transport, settings;
  try {
    ({ transport, settings } = await createEmailTransport());
  } catch (err) {
    return res.status(500).json({ error: 'Email transport unavailable: ' + (err.message || err) });
  }

  const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  const results = [];
  for (const item of items) {
    const invoiceId = Number(item.invoiceId);
    const r = { invoiceId, invoiceNumber: null, status: 'failed', error: null, sentTo: null, stage: null, emailSaved: false };
    results.push(r);
    try {
      if (!Number.isFinite(invoiceId)) { r.error = 'Bad invoice id.'; continue; }
      const inv = await getInvoiceWithCustomer(invoiceId);
      if (!inv) { r.error = 'Invoice not found.'; continue; }
      r.invoiceNumber = inv.invoiceNumber;

      const to = String(item.to || inv.custEmail || '').trim();
      if (!EMAIL_RE.test(to)) {
        r.status = 'no_email';
        r.error = to ? 'Invalid email address.' : 'No email on file.';
        continue;
      }

      const comp = computeCollections(inv);
      const stage = comp.reminderStage;
      r.stage = stage;

      const [[recent]] = await db.query(
        `SELECT id FROM invoice_reminders
          WHERE invoiceId = ? AND stage = ? AND status = 'Sent'
            AND createdAt >= DATE_SUB(NOW(), INTERVAL 12 HOUR)
          LIMIT 1`,
        [invoiceId, stage]
      );
      if (recent) {
        r.status = 'skipped_recent';
        r.error = `"${stage}" reminder already sent in the last 12 hours.`;
        continue;
      }

      const draft = buildReminderDraft(inv, comp);
      const att = await resolveReminderAttachment(inv);
      const attachments = att.attachment ? [att.attachment] : [];

      console.log('[reminder:bulk] sending -> to:', to, '| invoice:', invoiceId, '| attachment:', att.filename || `none (${att.warning})`);
      await transport.sendMail({
        from: `"${settings.senderName || 'First Class Glass'}" <${settings.senderEmail}>`,
        replyTo: settings.replyTo || settings.senderEmail,
        to,
        subject: draft.subject,
        text: draft.body,
        html: buildReminderHtml(draft.body),
        attachments,
      });

      await db.query(
        `INSERT INTO invoice_reminders (invoiceId, stage, daysOverdue, lateFeeAtSend, sentBy, sentTo, emailSubject, emailBody, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'Sent')`,
        [invoiceId, stage, comp.daysOverdue, comp.lateFee, req.user?.username || null, to, draft.subject, draft.body]
      );
      await db.query(
        'UPDATE invoices SET reminderStage = ?, lastReminderAt = NOW(), lateFeeAmount = ?, updatedAt = NOW() WHERE id = ?',
        [stage, comp.lateFee, invoiceId]
      );

      // Save a newly supplied address onto the customer, but only into an
      // EMPTY slot — a one-off override never rewrites an existing address.
      if (item.to && inv.customerId && !(inv.custEmail || '').trim()) {
        const [upd] = await db.query(
          `UPDATE customers SET email = ? WHERE id = ? AND (email IS NULL OR email = '')`,
          [to, inv.customerId]
        );
        r.emailSaved = !!(upd && upd.affectedRows > 0);
      }

      r.status = 'sent';
      r.sentTo = to;
      r.error = null;
      await new Promise((rs) => setTimeout(rs, 400));
    } catch (err) {
      console.error('[reminder:bulk] invoice', invoiceId, 'failed:', err.message);
      r.error = err.message || 'Send failed.';
    }
  }

  res.json({
    ok: true,
    sent: results.filter((x) => x.status === 'sent').length,
    skipped: results.filter((x) => x.status === 'skipped_recent').length,
    noEmail: results.filter((x) => x.status === 'no_email').length,
    failed: results.filter((x) => x.status === 'failed').length,
    results,
  });
});

// POST /invoices/:id/reminder/skip — log that the user chose not to chase this cycle
app.post('/invoices/:id/reminder/skip', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    const invoiceId = Number(req.params.id);
    const inv = await getInvoiceWithCustomer(invoiceId);
    if (!inv) return res.status(404).json({ error: 'Invoice not found.' });
    const comp = computeCollections(inv);
    await db.query(
      `INSERT INTO invoice_reminders (invoiceId, stage, daysOverdue, lateFeeAtSend, sentBy, status)
       VALUES (?, ?, ?, ?, ?, 'Skipped')`,
      [invoiceId, comp.reminderStage, comp.daysOverdue, comp.lateFee, req.user?.username || null]
    );
    await db.query('UPDATE invoices SET lastReminderAt = NOW(), updatedAt = NOW() WHERE id = ?', [invoiceId]);
    res.json({ ok: true });
  } catch (err) {
    console.error('Reminder skip error:', err);
    res.status(500).json({ error: 'Failed to skip reminder.' });
  }
});

// POST /email/preview
app.post('/email/preview', authenticate, async (req, res) => {
  try {
    const b = coerceBody(req);
    const { templateId, type, entityId } = b;

    let tmpl;
    if (templateId) {
      const [[t]] = await db.query('SELECT * FROM email_templates WHERE id = ? AND isActive = 1', [templateId]);
      tmpl = t;
    }
    if (!tmpl && type) {
      const [[t]] = await db.query('SELECT * FROM email_templates WHERE type = ? AND isDefault = 1 AND isActive = 1 LIMIT 1', [type]);
      tmpl = t;
    }
    if (!tmpl) return res.status(404).json({ error: 'No template found.' });

    let data = {};
    let recipientEmail = '';
    let recipientName = '';
    let attachmentName = '';

    if ((type === 'estimate' || tmpl.type === 'estimate') && entityId) {
      const [[est]] = await db.query(`
        SELECT e.*, c.companyName, c.name AS custName, c.email AS custEmail
        FROM estimates e LEFT JOIN customers c ON e.customerId = c.id WHERE e.id = ?
      `, [entityId]);
      if (est) {
        data = est;
        recipientEmail = est.custEmail || '';
        recipientName = est.companyName || est.custName || '';
        attachmentName = est.pdfPath ? path.basename(est.pdfPath) : `estimate_${entityId}.pdf`;
      }
    } else if (entityId) {
      const [[inv]] = await db.query(`
        SELECT i.*, c.companyName, c.name AS custName, c.email AS custEmail
        FROM invoices i LEFT JOIN customers c ON i.customerId = c.id WHERE i.id = ?
      `, [entityId]);
      if (inv) {
        if (inv.dueDate) {
          const diff = Math.floor((new Date() - new Date(inv.dueDate)) / (1000 * 60 * 60 * 24));
          inv.daysOverdue = diff > 0 ? String(diff) : '0';
        }
        data = inv;
        recipientEmail = inv.custEmail || '';
        recipientName = inv.companyName || inv.custName || '';
        attachmentName = inv.pdfPath ? path.basename(inv.pdfPath) : `invoice_${entityId}.pdf`;
      }
    }

    const subject = mergeEmailFields(tmpl.subject, data);
    const body = mergeEmailFields(tmpl.body, data);

    res.json({ subject, body, recipientEmail, recipientName, attachmentName, templateId: tmpl.id });
  } catch (err) {
    console.error('Error previewing email:', err);
    res.status(500).json({ error: 'Failed to generate preview.' });
  }
});

// GET /email-log
app.get('/email-log', authenticate, async (req, res) => {
  try {
    let sql = 'SELECT * FROM email_log WHERE 1=1';
    const params = [];
    if (req.query.estimateId) { sql += ' AND estimateId = ?'; params.push(Number(req.query.estimateId)); }
    if (req.query.invoiceId) { sql += ' AND invoiceId = ?'; params.push(Number(req.query.invoiceId)); }
    sql += ' ORDER BY sentAt DESC LIMIT 100';
    const [rows] = await db.query(sql, params);
    res.json(rows);
  } catch (err) {
    console.error('Error fetching email log:', err);
    res.status(500).json({ error: 'Failed to fetch email log.' });
  }
});

// ─── REPORTS ENDPOINTS ──────────────────────────────────────────────────────

// GET /reports/dashboard — single call for Home page dashboard
app.get('/reports/dashboard', authenticate, async (req, res) => {
  try {
    const now = new Date();
    const curYear = now.getFullYear();
    const curMonth = now.getMonth() + 1;
    const prevMonth = curMonth === 1 ? 12 : curMonth - 1;
    const prevYear = curMonth === 1 ? curYear - 1 : curYear;

    // Current month revenue (paid invoices)
    const [[cmRev]] = await db.query(
      "SELECT COALESCE(SUM(total), 0) AS rev FROM invoices WHERE status = 'Paid' AND YEAR(paidAt) = ? AND MONTH(paidAt) = ?",
      [curYear, curMonth]
    );
    const currentMonthRevenue = Number(cmRev.rev) || 0;

    // Last month revenue
    const [[lmRev]] = await db.query(
      "SELECT COALESCE(SUM(total), 0) AS rev FROM invoices WHERE status = 'Paid' AND YEAR(paidAt) = ? AND MONTH(paidAt) = ?",
      [prevYear, prevMonth]
    );
    const lastMonthRevenue = Number(lmRev.rev) || 0;

    // Revenue by month (last 6 months for sparkline)
    const [revByMonth] = await db.query(
      `SELECT DATE_FORMAT(paidAt, '%Y-%m') AS month, COALESCE(SUM(total), 0) AS revenue
       FROM invoices WHERE status = 'Paid' AND paidAt >= DATE_SUB(CURDATE(), INTERVAL 6 MONTH)
       GROUP BY month ORDER BY month`
    );
    const revenueByMonth = revByMonth.map(r => ({ month: r.month, revenue: Number(r.revenue) || 0 }));

    // Outstanding totals
    const [[outst]] = await db.query(
      "SELECT COUNT(*) AS cnt, COALESCE(SUM(balanceDue), 0) AS total FROM invoices WHERE balanceDue > 0 AND status NOT IN ('Void','Paid','Draft')"
    );
    const outstandingTotal = Number(outst.total) || 0;
    const unpaidCount = Number(outst.cnt) || 0;

    // Overdue
    const [[ovrd]] = await db.query(
      "SELECT COUNT(*) AS cnt, COALESCE(SUM(balanceDue), 0) AS total FROM invoices WHERE status IN ('Sent','Overdue') AND dueDate < CURDATE() AND balanceDue > 0"
    );
    const overdueCount = Number(ovrd.cnt) || 0;
    const overdueTotal = Number(ovrd.total) || 0;
    const hasOverdue = overdueCount > 0;

    // Overdue invoice list (max 10)
    const [overdueInvoices] = await db.query(
      `SELECT i.id, i.invoiceNumber, c.companyName AS customerName, i.total, i.balanceDue, i.dueDate
       FROM invoices i LEFT JOIN customers c ON c.id = i.customerId
       WHERE i.status IN ('Sent','Overdue') AND i.dueDate < CURDATE() AND i.balanceDue > 0
       ORDER BY i.dueDate ASC LIMIT 10`
    );

    // Estimates pipeline
    const [[estPipe]] = await db.query(
      "SELECT COUNT(*) AS cnt, COALESCE(SUM(total), 0) AS val FROM estimates WHERE status = 'Sent'"
    );
    const estimatesPendingCount = Number(estPipe.cnt) || 0;
    const estimatesPendingValue = Number(estPipe.val) || 0;

    const [[estConv]] = await db.query(
      "SELECT COUNT(CASE WHEN status='Accepted' THEN 1 END) AS accepted, COUNT(CASE WHEN status='Declined' THEN 1 END) AS declined FROM estimates WHERE status IN ('Accepted','Declined')"
    );
    const accepted = Number(estConv.accepted) || 0;
    const declined = Number(estConv.declined) || 0;
    const estimatesConversionRate = (accepted + declined) > 0 ? Math.round((accepted / (accepted + declined)) * 1000) / 10 : 0;

    // Work orders
    const [[woActive]] = await db.query(
      "SELECT COUNT(*) AS cnt FROM work_orders WHERE status NOT IN ('Completed')"
    );
    const [[woWaiting]] = await db.query(
      "SELECT COUNT(*) AS cnt FROM work_orders WHERE status = 'Waiting on Parts'"
    );
    const dateCol = SCHEMA.createdAtCol || 'created_at';
    const [[woCompleted]] = await db.query(
      `SELECT COUNT(*) AS cnt FROM work_orders WHERE status = 'Completed' AND YEAR(${dateCol}) = ? AND MONTH(${dateCol}) = ?`,
      [curYear, curMonth]
    );

    // Expiring estimates (within 7 days)
    const [expiringEstimates] = await db.query(
      `SELECT e.id, e.projectName, c.companyName AS customerName, e.total, e.expirationDate
       FROM estimates e LEFT JOIN customers c ON c.id = e.customerId
       WHERE e.status = 'Sent' AND e.expirationDate IS NOT NULL
       AND e.expirationDate BETWEEN CURDATE() AND DATE_ADD(CURDATE(), INTERVAL 7 DAY)
       ORDER BY e.expirationDate ASC`
    );

    // Monthly revenue (last 12 months for bar chart)
    const [monthlyRevenue] = await db.query(
      `SELECT DATE_FORMAT(paidAt, '%Y-%m') AS month, COALESCE(SUM(total), 0) AS revenue
       FROM invoices WHERE status = 'Paid' AND paidAt >= DATE_SUB(CURDATE(), INTERVAL 12 MONTH)
       GROUP BY month ORDER BY month`
    );
    const monthLabels = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
    const monthlyRevenueData = monthlyRevenue.map(r => {
      const [y, m] = r.month.split('-');
      return { month: r.month, label: monthLabels[parseInt(m, 10) - 1] + ' ' + y, revenue: Number(r.revenue) || 0 };
    });

    // Invoice status breakdown
    const [statusBreak] = await db.query(
      `SELECT
         CASE WHEN status IN ('Sent') AND dueDate < CURDATE() AND balanceDue > 0 THEN 'Overdue' ELSE status END AS displayStatus,
         COUNT(*) AS count, COALESCE(SUM(total), 0) AS total
       FROM invoices GROUP BY displayStatus`
    );
    const invoiceStatusBreakdown = statusBreak.map(r => ({ status: r.displayStatus, count: Number(r.count), total: Number(r.total) || 0 }));

    // Recent invoices
    const [recentInvoices] = await db.query(
      `SELECT i.id, i.invoiceNumber, c.companyName AS customerName, i.total, i.balanceDue, i.status, i.issueDate, i.dueDate
       FROM invoices i LEFT JOIN customers c ON c.id = i.customerId
       ORDER BY i.updatedAt DESC LIMIT 5`
    );

    // Recent estimates
    const [recentEstimates] = await db.query(
      `SELECT e.id, e.projectName, c.companyName AS customerName, e.total, e.status, e.issueDate
       FROM estimates e LEFT JOIN customers c ON c.id = e.customerId
       ORDER BY e.updatedAt DESC LIMIT 5`
    );

    res.json({
      currentMonthRevenue, lastMonthRevenue, revenueByMonth,
      outstandingTotal, unpaidCount, hasOverdue, overdueCount, overdueTotal, overdueInvoices,
      estimatesPendingCount, estimatesPendingValue, estimatesConversionRate,
      activeWorkOrders: Number(woActive.cnt) || 0,
      waitingOnParts: Number(woWaiting.cnt) || 0,
      completedThisMonth: Number(woCompleted.cnt) || 0,
      expiringEstimates,
      monthlyRevenue: monthlyRevenueData,
      invoiceStatusBreakdown,
      recentInvoices, recentEstimates,
    });
  } catch (err) {
    console.error('Error fetching dashboard:', err);
    res.status(500).json({ error: 'Failed to fetch dashboard data.' });
  }
});

// GET /reports/revenue — monthly revenue breakdown for date range
app.get('/reports/revenue', authenticate, async (req, res) => {
  try {
    const { from, to } = req.query;
    const params = [];
    let where = '1=1';
    if (from) { where += ' AND i.issueDate >= ?'; params.push(from); }
    if (to) { where += ' AND i.issueDate <= ?'; params.push(to); }

    const [rows] = await db.query(
      `SELECT DATE_FORMAT(i.issueDate, '%Y-%m') AS month,
        COUNT(*) AS totalInvoices,
        COUNT(CASE WHEN i.status IN ('Sent','Overdue') THEN 1 END) AS invoicesSent,
        COUNT(CASE WHEN i.status = 'Paid' THEN 1 END) AS invoicesPaid,
        COALESCE(SUM(CASE WHEN i.status = 'Paid' THEN i.total ELSE 0 END), 0) AS revenue,
        COALESCE(SUM(CASE WHEN i.status NOT IN ('Paid','Void','Draft') THEN i.balanceDue ELSE 0 END), 0) AS outstanding
       FROM invoices i WHERE ${where}
       GROUP BY DATE_FORMAT(i.issueDate, '%Y-%m')
       ORDER BY month`, params
    );

    const monthLabels = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
    const months = rows.map(r => {
      const rev = Number(r.revenue) || 0;
      const out = Number(r.outstanding) || 0;
      const [y, m] = r.month.split('-');
      return {
        month: r.month,
        label: monthLabels[parseInt(m, 10) - 1] + ' ' + y,
        totalInvoices: Number(r.totalInvoices) || 0,
        invoicesSent: Number(r.invoicesSent) || 0,
        invoicesPaid: Number(r.invoicesPaid) || 0,
        revenue: rev,
        outstanding: out,
        collectionRate: (rev + out) > 0 ? Math.round((rev / (rev + out)) * 1000) / 10 : 0,
      };
    });

    const totals = months.reduce((acc, m) => {
      acc.totalInvoices += m.totalInvoices;
      acc.invoicesSent += m.invoicesSent;
      acc.invoicesPaid += m.invoicesPaid;
      acc.revenue += m.revenue;
      acc.outstanding += m.outstanding;
      return acc;
    }, { totalInvoices: 0, invoicesSent: 0, invoicesPaid: 0, revenue: 0, outstanding: 0 });
    totals.collectionRate = (totals.revenue + totals.outstanding) > 0
      ? Math.round((totals.revenue / (totals.revenue + totals.outstanding)) * 1000) / 10 : 0;

    res.json({ months, totals });
  } catch (err) {
    console.error('Error fetching revenue report:', err);
    res.status(500).json({ error: 'Failed to fetch revenue report.' });
  }
});

// GET /reports/aging — accounts receivable aging
app.get('/reports/aging', authenticate, async (req, res) => {
  try {
    const [rows] = await db.query(
      `SELECT i.id, i.invoiceNumber, c.companyName AS customerName,
        i.issueDate, i.dueDate, i.total, i.balanceDue,
        DATEDIFF(CURDATE(), i.dueDate) AS daysOverdue
       FROM invoices i LEFT JOIN customers c ON c.id = i.customerId
       WHERE i.balanceDue > 0 AND i.status NOT IN ('Void','Draft','Paid')
       ORDER BY i.dueDate ASC`
    );

    const buckets = [
      { label: 'Current', min: -999999, max: 0, count: 0, total: 0, invoices: [] },
      { label: '1-30 Days', min: 1, max: 30, count: 0, total: 0, invoices: [] },
      { label: '31-60 Days', min: 31, max: 60, count: 0, total: 0, invoices: [] },
      { label: '61-90 Days', min: 61, max: 90, count: 0, total: 0, invoices: [] },
      { label: '90+ Days', min: 91, max: 999999, count: 0, total: 0, invoices: [] },
    ];

    for (const inv of rows) {
      const days = Number(inv.daysOverdue) || 0; // negative when not yet due (bucketed as Current)
      const daysPastDue = Math.max(0, days);      // never negative for display/CSV
      const bal = Number(inv.balanceDue) || 0;
      for (const b of buckets) {
        if (days >= b.min && days <= b.max) {
          b.count++;
          b.total += bal;
          b.invoices.push({
            id: inv.id, invoiceNumber: inv.invoiceNumber, customerName: inv.customerName,
            issueDate: inv.issueDate, dueDate: inv.dueDate, total: Number(inv.total) || 0, balanceDue: bal,
            daysOverdue: days, daysPastDue
          });
          break;
        }
      }
    }

    // Clean up min/max from response
    const result = buckets.map(({ min, max, ...rest }) => rest);
    res.json({ buckets: result, totalOutstanding: rows.reduce((s, r) => s + (Number(r.balanceDue) || 0), 0) });
  } catch (err) {
    console.error('Error fetching aging report:', err);
    res.status(500).json({ error: 'Failed to fetch aging report.' });
  }
});

// GET /reports/customers — customer revenue breakdown
app.get('/reports/customers', authenticate, async (req, res) => {
  try {
    const { from, to } = req.query;
    const params = [];
    let invoiceDateFilter = '';
    if (from && to) {
      invoiceDateFilter = 'AND i.issueDate BETWEEN ? AND ?';
      params.push(from, to);
    } else if (from) {
      invoiceDateFilter = 'AND i.issueDate >= ?';
      params.push(from);
    } else if (to) {
      invoiceDateFilter = 'AND i.issueDate <= ?';
      params.push(to);
    }

    const [rows] = await db.query(
      `SELECT c.id, c.companyName AS customerName,
        COUNT(DISTINCT i.id) AS invoiceCount,
        COALESCE(SUM(i.total), 0) AS totalInvoiced,
        COALESCE(SUM(i.amountPaid), 0) AS totalPaid,
        COALESCE(SUM(i.balanceDue), 0) AS outstanding,
        (SELECT COUNT(*) FROM work_orders wo WHERE wo.customerId = c.id) AS workOrderCount
       FROM customers c
       LEFT JOIN invoices i ON i.customerId = c.id ${invoiceDateFilter}
       WHERE c.isActive = 1
       GROUP BY c.id
       HAVING invoiceCount > 0
       ORDER BY totalInvoiced DESC`, params
    );

    const customers = rows.map(r => ({
      id: r.id, customerName: r.customerName,
      invoiceCount: Number(r.invoiceCount) || 0,
      totalInvoiced: Number(r.totalInvoiced) || 0,
      totalPaid: Number(r.totalPaid) || 0,
      outstanding: Number(r.outstanding) || 0,
      workOrderCount: Number(r.workOrderCount) || 0,
    }));

    res.json({ customers });
  } catch (err) {
    console.error('Error fetching customer report:', err);
    res.status(500).json({ error: 'Failed to fetch customer report.' });
  }
});

// GET /reports/estimates — estimate statistics
app.get('/reports/estimates', authenticate, async (req, res) => {
  try {
    const { from, to } = req.query;
    const params = [];
    let where = '1=1';
    if (from) { where += ' AND e.issueDate >= ?'; params.push(from); }
    if (to) { where += ' AND e.issueDate <= ?'; params.push(to); }

    const [rows] = await db.query(
      `SELECT e.id, e.projectName, c.companyName AS customerName, e.total, e.status, e.issueDate,
        e.acceptedAt, e.declinedAt, e.sentAt
       FROM estimates e LEFT JOIN customers c ON c.id = e.customerId
       WHERE ${where}
       ORDER BY e.issueDate DESC`, params
    );

    const totalCount = rows.length;
    const totalValue = rows.reduce((s, r) => s + (Number(r.total) || 0), 0);
    const byStatus = {};
    for (const r of rows) {
      const st = r.status || 'Draft';
      if (!byStatus[st]) byStatus[st] = { status: st, count: 0, value: 0 };
      byStatus[st].count++;
      byStatus[st].value += Number(r.total) || 0;
    }

    const accepted = (byStatus['Accepted'] || {}).count || 0;
    const declined = (byStatus['Declined'] || {}).count || 0;
    const conversionRate = (accepted + declined) > 0 ? Math.round((accepted / (accepted + declined)) * 1000) / 10 : 0;
    const avgValue = totalCount > 0 ? Math.round(totalValue / totalCount * 100) / 100 : 0;

    res.json({
      totalCount, totalValue, avgValue, conversionRate,
      byStatus: Object.values(byStatus),
      estimates: rows.map(r => ({
        id: r.id, projectName: r.projectName, customerName: r.customerName,
        total: Number(r.total) || 0, status: r.status || 'Draft', issueDate: r.issueDate,
      })),
    });
  } catch (err) {
    console.error('Error fetching estimates report:', err);
    res.status(500).json({ error: 'Failed to fetch estimates report.' });
  }
});

// GET /reports/work-orders — work order statistics
app.get('/reports/work-orders', authenticate, async (req, res) => {
  try {
    const { from, to } = req.query;
    const params = [];
    // The physical column is `created_at` here; other installs have `createdAt`.
    // COALESCE can NOT paper over that — MySQL resolves identifiers at parse
    // time, so naming a column that doesn't exist is ER_BAD_FIELD_ERROR before
    // any row is read. Resolve the real name once, the same way the dashboard
    // and workOrdersSelectSQL do.
    const createdCol = SCHEMA.createdAtCol || 'created_at';
    let where = '1=1';
    if (from) { where += ` AND wo.\`${createdCol}\` >= ?`; params.push(from); }
    if (to) { where += ` AND wo.\`${createdCol}\` <= ?`; params.push(to); }

    const [rows] = await db.query(
      `SELECT wo.status, COUNT(*) AS cnt FROM work_orders wo WHERE ${where} GROUP BY wo.status`, params
    );

    const totalCount = rows.reduce((s, r) => s + (Number(r.cnt) || 0), 0);
    const byStatus = rows.map(r => ({ status: r.status || 'Unknown', count: Number(r.cnt) || 0 }));
    const completedCount = byStatus.find(b => b.status === 'Completed')?.count || 0;

    // Average completion days for completed work orders
    const completedParams = [...params];
    const [[avgRow]] = await db.query(
      // COALESCE(updatedAt, created) IS a real null fallback — updatedAt is
      // nullable — so it stays. Only the bogus column name is removed.
      `SELECT AVG(DATEDIFF(COALESCE(wo.updatedAt, wo.\`${createdCol}\`), wo.\`${createdCol}\`)) AS avgDays
       FROM work_orders wo WHERE wo.status = 'Completed' AND ${where}`, completedParams
    );
    const avgCompletionDays = Math.round(Number(avgRow?.avgDays) || 0);

    // PO counts
    const [[withPOsRow]] = await db.query(
      `SELECT COUNT(DISTINCT wop.workOrderId) AS cnt FROM work_order_pos wop
       JOIN work_orders wo ON wo.id = wop.workOrderId WHERE ${where}`, params
    );
    const withPOs = Number(withPOsRow?.cnt) || 0;
    const withoutPOs = totalCount - withPOs;

    res.json({ totalCount, byStatus, completedCount, avgCompletionDays, withPOs, withoutPOs });
  } catch (err) {
    console.error('Error fetching work orders report:', err);
    res.status(500).json({ error: 'Failed to fetch work orders report.' });
  }
});

// GET /reports/profit-loss — simple P&L (revenue only)
const PNL_MONTH_LABELS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const round2p = (n) => Math.round((Number(n) || 0) * 100) / 100;
const pct1 = (num, den) => (den > 0 ? Math.round((num / den) * 1000) / 10 : 0);

// Operating P&L for a date range. Single source used by /reports/profit-loss and
// /api/reports/pnl-monthly so both stay consistent.
//   REVENUE  = paid invoices (i.total WHERE Paid) by paidAt — cash basis.
//   COGS     = PO materials (work_order_pos.amount by createdAt) + entered Materials expenses.
//   OPEX     = expenses (excluding Materials) grouped by category.
async function computePnL(from, to) {
  // Revenue by month (cash basis, paidAt) — inclusive full day on `to`.
  const revP = [];
  let revW = "i.status = 'Paid' AND i.paidAt IS NOT NULL";
  if (from) { revW += ' AND DATE(i.paidAt) >= ?'; revP.push(from); }
  if (to)   { revW += ' AND DATE(i.paidAt) <= ?'; revP.push(to); }
  const [revRows] = await db.query(
    `SELECT DATE_FORMAT(i.paidAt,'%Y-%m') AS month, COALESCE(SUM(i.total),0) AS revenue
     FROM invoices i WHERE ${revW} GROUP BY month`, revP
  );

  // PO materials by month (createdAt = the only PO date field).
  const poP = [];
  let poW = 'amount IS NOT NULL';
  if (from) { poW += ' AND DATE(createdAt) >= ?'; poP.push(from); }
  if (to)   { poW += ' AND DATE(createdAt) <= ?'; poP.push(to); }
  const [poRows] = await db.query(
    `SELECT DATE_FORMAT(createdAt,'%Y-%m') AS month, COALESCE(SUM(amount),0) AS po
     FROM work_order_pos WHERE ${poW} GROUP BY month`, poP
  );

  // Expenses by month + category.
  const expP = [];
  let expW = '1=1';
  if (from) { expW += ' AND expenseDate >= ?'; expP.push(from); }
  if (to)   { expW += ' AND expenseDate <= ?'; expP.push(to); }
  const [expRows] = await db.query(
    `SELECT DATE_FORMAT(expenseDate,'%Y-%m') AS month, category, COALESCE(SUM(amount),0) AS amt
     FROM expenses WHERE ${expW} GROUP BY month, category`, expP
  );

  const map = new Map();
  const bucket = (mo) => {
    if (!map.has(mo)) map.set(mo, { month: mo, revenue: 0, poMaterials: 0, enteredMaterials: 0, byCat: {} });
    return map.get(mo);
  };
  for (const r of revRows) bucket(r.month).revenue = round2p(r.revenue);
  for (const r of poRows) bucket(r.month).poMaterials = round2p(r.po);
  for (const r of expRows) {
    const g = bucket(r.month);
    const amt = round2p(r.amt);
    if (r.category === 'Materials') g.enteredMaterials = round2p(g.enteredMaterials + amt);
    else g.byCat[r.category] = round2p((g.byCat[r.category] || 0) + amt);
  }

  const monthly = [...map.values()].sort((a, b) => a.month.localeCompare(b.month)).map((g) => {
    const cogsTotal = round2p(g.poMaterials + g.enteredMaterials);
    const totalExpenses = round2p(Object.values(g.byCat).reduce((s, v) => s + v, 0));
    const grossProfit = round2p(g.revenue - cogsTotal);
    const netOperatingIncome = round2p(grossProfit - totalExpenses);
    const [y, mm] = g.month.split('-');
    return {
      month: g.month,
      label: PNL_MONTH_LABELS[parseInt(mm, 10) - 1] + ' ' + y,
      revenue: g.revenue,
      cogs: { poMaterials: g.poMaterials, enteredMaterials: g.enteredMaterials, total: cogsTotal },
      grossProfit,
      grossMarginPct: pct1(grossProfit, g.revenue),
      expensesByCategory: Object.entries(g.byCat).map(([category, amount]) => ({ category, amount })),
      totalExpenses,
      netOperatingIncome,
      netMarginPct: pct1(netOperatingIncome, g.revenue),
    };
  });

  const revenue = round2p(monthly.reduce((s, m) => s + m.revenue, 0));
  const poMaterials = round2p(monthly.reduce((s, m) => s + m.cogs.poMaterials, 0));
  const enteredMaterials = round2p(monthly.reduce((s, m) => s + m.cogs.enteredMaterials, 0));
  const cogsTotal = round2p(poMaterials + enteredMaterials);
  const grossProfit = round2p(revenue - cogsTotal);

  const catMap = {};
  for (const m of monthly) for (const e of m.expensesByCategory) catMap[e.category] = round2p((catMap[e.category] || 0) + e.amount);
  const expensesByCategory = Object.entries(catMap).map(([category, amount]) => ({ category, amount })).sort((a, b) => b.amount - a.amount);
  const totalExpenses = round2p(Object.values(catMap).reduce((s, v) => s + v, 0));
  const netOperatingIncome = round2p(grossProfit - totalExpenses);

  return {
    revenue,
    revenueBasis: 'cash basis - paid invoices',
    cogs: {
      poMaterials, enteredMaterials, total: cogsTotal,
      note: 'POs are the primary material source; "Entered materials" are Materials-category expenses (supplemental — not double-counted).',
    },
    grossProfit,
    grossMarginPct: pct1(grossProfit, revenue),
    expensesByCategory,
    totalExpenses,
    netOperatingIncome,
    netMarginPct: pct1(netOperatingIncome, revenue),
    monthly,
  };
}

app.get('/reports/profit-loss', authenticate, async (req, res) => {
  try {
    const { from, to } = req.query;
    const pnl = await computePnL(from || null, to || null);
    res.json({
      ...pnl,
      note: 'Operating P&L — cash-basis revenue, PO-based materials. Payroll/taxes/depreciation live in QuickBooks.',
    });
  } catch (err) {
    console.error('Error fetching P&L report:', err);
    res.status(500).json({ error: 'Failed to fetch P&L report.' });
  }
});

// ─── EXPENSES CRUD ───────────────────────────────────────────────────────────
// Shared category list (single source of truth) for the frontend dropdown.
app.get('/expense-categories', authenticate, (req, res) => res.json({ categories: EXPENSE_CATEGORIES }));

app.get('/expenses', authenticate, async (req, res) => {
  try {
    const { from, to, category } = req.query;
    const wheres = [];
    const params = [];
    if (from) { wheres.push('e.expenseDate >= ?'); params.push(from); }
    if (to) { wheres.push('e.expenseDate <= ?'); params.push(to); }
    if (category && category !== 'All') { wheres.push('e.category = ?'); params.push(category); }
    const where = wheres.length ? 'WHERE ' + wheres.join(' AND ') : '';
    const [rows] = await db.query(
      `SELECT e.*, w.workOrderNumber
         FROM expenses e LEFT JOIN work_orders w ON w.id = e.workOrderId
         ${where}
         ORDER BY e.expenseDate DESC, e.id DESC`, params
    );
    const total = rows.reduce((s, r) => s + (Number(r.amount) || 0), 0);
    res.json({ expenses: rows, total: round2p(total), count: rows.length });
  } catch (err) {
    console.error('Error listing expenses:', err);
    res.status(500).json({ error: 'Failed to list expenses.' });
  }
});

app.post('/expenses', authenticate, async (req, res) => {
  try {
    const b = coerceBody(req);
    const expenseDate = b.expenseDate && /^\d{4}-\d{2}-\d{2}/.test(String(b.expenseDate)) ? String(b.expenseDate).slice(0, 10) : null;
    const category = String(b.category || '').trim();
    const amount = Number(b.amount);
    if (!expenseDate) return res.status(400).json({ error: 'A valid expenseDate (YYYY-MM-DD) is required.' });
    if (!EXPENSE_CATEGORIES.includes(category)) return res.status(400).json({ error: `category must be one of: ${EXPENSE_CATEGORIES.join(', ')}` });
    if (!Number.isFinite(amount) || amount < 0) return res.status(400).json({ error: 'A valid amount is required.' });
    const workOrderId = b.workOrderId != null && b.workOrderId !== '' && Number.isFinite(Number(b.workOrderId)) ? Number(b.workOrderId) : null;
    const [result] = await db.query(
      `INSERT INTO expenses (expenseDate, category, vendor, description, amount, workOrderId, createdBy)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [expenseDate, category, b.vendor ? String(b.vendor).slice(0, 150) : null,
       b.description ? String(b.description).slice(0, 255) : null, round2p(amount), workOrderId, req.user?.username || null]
    );
    const [[row]] = await db.query('SELECT * FROM expenses WHERE id = ?', [result.insertId]);
    res.status(201).json(row);
  } catch (err) {
    console.error('Error creating expense:', err);
    res.status(500).json({ error: 'Failed to create expense.' });
  }
});

app.put('/expenses/:id', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    const b = coerceBody(req);
    const sets = [];
    const params = [];
    if (b.expenseDate !== undefined) {
      if (!/^\d{4}-\d{2}-\d{2}/.test(String(b.expenseDate || ''))) return res.status(400).json({ error: 'Invalid expenseDate.' });
      sets.push('expenseDate=?'); params.push(String(b.expenseDate).slice(0, 10));
    }
    if (b.category !== undefined) {
      const c = String(b.category).trim();
      if (!EXPENSE_CATEGORIES.includes(c)) return res.status(400).json({ error: 'Invalid category.' });
      sets.push('category=?'); params.push(c);
    }
    if (b.vendor !== undefined) { sets.push('vendor=?'); params.push(b.vendor ? String(b.vendor).slice(0, 150) : null); }
    if (b.description !== undefined) { sets.push('description=?'); params.push(b.description ? String(b.description).slice(0, 255) : null); }
    if (b.amount !== undefined) {
      const a = Number(b.amount);
      if (!Number.isFinite(a) || a < 0) return res.status(400).json({ error: 'Invalid amount.' });
      sets.push('amount=?'); params.push(round2p(a));
    }
    if (b.workOrderId !== undefined) {
      const w = b.workOrderId != null && b.workOrderId !== '' && Number.isFinite(Number(b.workOrderId)) ? Number(b.workOrderId) : null;
      sets.push('workOrderId=?'); params.push(w);
    }
    if (!sets.length) return res.status(400).json({ error: 'No fields to update.' });
    params.push(req.params.id);
    await db.query(`UPDATE expenses SET ${sets.join(', ')} WHERE id = ?`, params);
    const [[row]] = await db.query('SELECT * FROM expenses WHERE id = ?', [req.params.id]);
    if (!row) return res.status(404).json({ error: 'Expense not found.' });
    res.json(row);
  } catch (err) {
    console.error('Error updating expense:', err);
    res.status(500).json({ error: 'Failed to update expense.' });
  }
});

app.delete('/expenses/:id', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    const [result] = await db.query('DELETE FROM expenses WHERE id = ?', [req.params.id]);
    if (!result.affectedRows) return res.status(404).json({ error: 'Expense not found.' });
    res.json({ ok: true, deleted: Number(req.params.id) });
  } catch (err) {
    console.error('Error deleting expense:', err);
    res.status(500).json({ error: 'Failed to delete expense.' });
  }
});

// PUT /work-orders/:id/pos/:poId — set/edit a PO's material cost (amount) + fields.
app.put('/work-orders/:id/pos/:poId', authenticate, requireNumericParam('id'), requireNumericParam('poId'), async (req, res) => {
  try {
    const wid = Number(req.params.id);
    const poId = Number(req.params.poId);
    const [[po]] = await db.query('SELECT id FROM work_order_pos WHERE id = ? AND workOrderId = ?', [poId, wid]);
    if (!po) return res.status(404).json({ error: 'PO not found on this work order.' });
    const b = coerceBody(req);
    const sets = [];
    const params = [];
    if (b.amount !== undefined) {
      const a = (b.amount === '' || b.amount == null) ? null : Number(b.amount);
      if (a !== null && (!Number.isFinite(a) || a < 0)) return res.status(400).json({ error: 'Invalid amount.' });
      sets.push('amount=?'); params.push(a === null ? null : round2p(a));
    }
    if (b.poNumber !== undefined) { sets.push('poNumber=?'); params.push(b.poNumber ? String(b.poNumber).trim() : null); }
    if (b.poSupplier !== undefined) { sets.push('poSupplier=?'); params.push(b.poSupplier ? String(b.poSupplier).trim() : null); }
    if (!sets.length) return res.status(400).json({ error: 'No fields to update.' });
    params.push(poId, wid);
    await db.query(`UPDATE work_order_pos SET ${sets.join(', ')} WHERE id = ? AND workOrderId = ?`, params);
    const [[row]] = await db.query('SELECT * FROM work_order_pos WHERE id = ?', [poId]);
    res.json(row);
  } catch (err) {
    console.error('PO update error:', err);
    res.status(500).json({ error: 'Failed to update PO.' });
  }
});

// ─── EXCEL / POWER QUERY ENDPOINTS (read-only, JWT-auth like the other reports) ──
// GET /api/reports/pnl-monthly — flat monthly P&L series for the workbook.
app.get('/api/reports/pnl-monthly', authenticate, async (req, res) => {
  try {
    const { from, to } = req.query;
    const pnl = await computePnL(from || null, to || null);
    const rows = pnl.monthly.map((m) => {
      const flatCats = {};
      for (const e of m.expensesByCategory) flatCats['exp_' + e.category.replace(/[^A-Za-z0-9]+/g, '_')] = e.amount;
      return {
        month: m.month,
        revenue: m.revenue,
        cogs: m.cogs.total,
        poMaterials: m.cogs.poMaterials,
        enteredMaterials: m.cogs.enteredMaterials,
        grossProfit: m.grossProfit,
        totalExpenses: m.totalExpenses,
        netOperatingIncome: m.netOperatingIncome,
        ...flatCats,
      };
    });
    res.json({ months: rows, generatedAt: new Date().toISOString() });
  } catch (err) {
    console.error('pnl-monthly error:', err);
    res.status(500).json({ error: 'Failed to build pnl-monthly.' });
  }
});

// GET /api/reports/aging-summary — bucket totals + per-invoice rows for the workbook.
app.get('/api/reports/aging-summary', authenticate, async (req, res) => {
  try {
    const [rows] = await db.query(
      `SELECT i.id, i.invoiceNumber, c.companyName AS customerName,
        i.issueDate, i.dueDate, i.total, i.balanceDue,
        DATEDIFF(CURDATE(), i.dueDate) AS daysOverdue
       FROM invoices i LEFT JOIN customers c ON c.id = i.customerId
       WHERE i.balanceDue > 0 AND i.status NOT IN ('Void','Draft','Paid')
       ORDER BY i.dueDate ASC`
    );
    const bucketOf = (d) => (d <= 0 ? 'Current' : d <= 30 ? '1-30 Days' : d <= 60 ? '31-60 Days' : d <= 90 ? '61-90 Days' : '90+ Days');
    const summary = { 'Current': 0, '1-30 Days': 0, '31-60 Days': 0, '61-90 Days': 0, '90+ Days': 0 };
    const invoices = rows.map((r) => {
      const days = Number(r.daysOverdue) || 0;
      const bal = Number(r.balanceDue) || 0;
      const bucket = bucketOf(days);
      summary[bucket] = round2p(summary[bucket] + bal);
      return {
        id: r.id, invoiceNumber: r.invoiceNumber, customerName: r.customerName,
        issueDate: r.issueDate, dueDate: r.dueDate, total: Number(r.total) || 0,
        balanceDue: bal, daysPastDue: Math.max(0, days), bucket,
      };
    });
    const buckets = Object.entries(summary).map(([bucket, total]) => ({ bucket, total }));
    res.json({ buckets, invoices, totalOutstanding: round2p(invoices.reduce((s, r) => s + r.balanceDue, 0)), generatedAt: new Date().toISOString() });
  } catch (err) {
    console.error('aging-summary error:', err);
    res.status(500).json({ error: 'Failed to build aging-summary.' });
  }
});

// ─── WORK ORDERS HELPERS ────────────────────────────────────────────────────
function pickPdfKeyFromRow(r) {
  if (r?.pdfPath && /\.pdf$/i.test(r.pdfPath)) return r.pdfPath;
  const list = (r?.photoPath || '').split(',').map(s => s.trim()).filter(Boolean);
  for (const k of list) {
    if (/\.pdf$/i.test(k)) return k;
  }
  return null;
}

const isTruthy = (v) => {
  if (v === true) return true;
  const s = String(v || '').trim().toLowerCase();
  return ['1','true','on','yes','y','checked'].includes(s);
};

const uniq = (arr) => Array.from(new Set((arr || []).filter(Boolean)));

function poStatusFromRow(r) {
  return Number(r.poPickedUp || 0) ? 'Picked Up' : 'On Order';
}

// ===============================
// END Part 4/6
// Next: Part 5/6 (Work Orders routes: list/search/get/create/edit/notes/status/delete + Purchase Orders)
// ===============================
// ===============================
// server.js — FULL FILE (Part 5/6)
// ===============================

// ─── WORK ORDERS SEARCH/LIST/CRUD ───────────────────────────────────────────

// DEBUG: Show all distinct status values in database (temporary endpoint)
app.get('/debug/status-values', authenticate, async (req, res) => {
  try {
    const [rawStatus] = await db.execute('SELECT DISTINCT status FROM work_orders ORDER BY status');
    const [waitingRows] = await db.execute(
      `SELECT id, workOrderNumber, status, poNumber, poSupplier, poPdfPath FROM work_orders
       WHERE LOWER(status) LIKE '%waiting%' OR LOWER(status) LIKE '%parts%'
       ORDER BY id DESC LIMIT 20`
    );
    const [totalCount] = await db.execute('SELECT COUNT(*) as total FROM work_orders');

    console.log('=== DEBUG: Status Values ===');
    console.log('Total work orders:', totalCount[0]?.total);
    console.log('Distinct raw status values:', rawStatus.map(r => r.status));
    console.log('Work orders with waiting/parts in status:', waitingRows.length);
    waitingRows.forEach(r => {
      console.log(`  - WO ${r.id}: "${r.status}" (normalized: "${displayStatusOrDefault(r.status)}")`);
    });

    res.json({
      totalWorkOrders: totalCount[0]?.total || 0,
      distinctStatuses: rawStatus.map(r => r.status),
      waitingOnPartsCount: waitingRows.length,
      waitingOnPartsWorkOrders: waitingRows.map(r => ({
        id: r.id,
        workOrderNumber: r.workOrderNumber,
        rawStatus: r.status,
        normalizedStatus: displayStatusOrDefault(r.status),
        poNumber: r.poNumber || null,
        poSupplier: r.poSupplier || null,
        hasPoPdf: !!r.poPdfPath
      }))
    });
  } catch (err) {
    console.error('Debug status-values error:', err);
    res.status(500).json({ error: err.message });
  }
});

// DEBUG: Check a specific work order by ID
app.get('/debug/work-order/:id', authenticate, async (req, res) => {
  try {
    const wid = Number(req.params.id);
    const [[row]] = await db.execute('SELECT * FROM work_orders WHERE id = ?', [wid]);

    if (!row) {
      return res.status(404).json({ error: 'Work order not found' });
    }

    console.log(`=== DEBUG: Work Order ${wid} ===`);
    console.log('Raw status:', row.status);
    console.log('Normalized status:', displayStatusOrDefault(row.status));
    console.log('PO Number:', row.poNumber);
    console.log('PO Supplier:', row.poSupplier);
    console.log('PO PDF Path:', row.poPdfPath);

    res.json({
      id: row.id,
      workOrderNumber: row.workOrderNumber,
      customer: row.customer,
      rawStatus: row.status,
      normalizedStatus: displayStatusOrDefault(row.status),
      poNumber: row.poNumber || null,
      poSupplier: row.poSupplier || null,
      poPdfPath: row.poPdfPath || null,
      poPickedUp: !!row.poPickedUp,
      createdAt: row.createdAt || row.created_at || null
    });
  } catch (err) {
    console.error('Debug work-order error:', err);
    res.status(500).json({ error: err.message });
  }
});

// LIST ALL
app.get('/work-orders', authenticate, async (req, res) => {
  try {
    // ?mine=true scopes the list to the authenticated user, using either the
    // primary assignedTo or the multi-tech junction table. Used by the field
    // app so techs only see their own WOs; web CRM omits the param to see all.
    const onlyMine = req.query.mine === 'true' || req.query.mine === '1';
    let whereSql = '';
    let params = [];
    if (onlyMine && req.user && Number.isFinite(Number(req.user.id))) {
      const uid = Number(req.user.id);
      whereSql = `WHERE (w.assignedTo = ? OR w.id IN (SELECT workOrderId FROM work_order_techs WHERE userId = ?))`;
      params = [uid, uid];
    }
    const [raw] = await db.query(
      workOrdersSelectSQL({ whereSql, orderSql: 'ORDER BY w.id DESC' }),
      params
    );
    let rows = raw.map(r => ({ ...r, status: displayStatusOrDefault(r.status), allPoNumbersFormatted: formatPoNumberList(r.allPoNumbers) }));
    await attachTechsToWorkOrders(rows);
    await attachNotesToWorkOrders(rows); // notes now come from work_order_notes (blob is a backup)

    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    rows = rows.map(r => {
      let isPastDue = false;
      if (r.status === 'Scheduled' && r.scheduledDate) {
        const scheduled = new Date(r.scheduledDate);
        scheduled.setHours(0, 0, 0, 0);
        isPastDue = scheduled < startOfToday;
      }
      return { ...r, pastDue: isPastDue };
    });

    if (req.query.pastDue === 'true') {
      rows = rows.filter(r => r.pastDue);
    }

    // DEBUG: Log count of "Waiting on Parts" work orders
    const waitingCount = rows.filter(r => r.status === 'Waiting on Parts').length;
    console.log(`[WORK-ORDERS-LIST] Total: ${rows.length}, Waiting on Parts: ${waitingCount}`);
    if (waitingCount > 0) {
      const waitingIds = rows.filter(r => r.status === 'Waiting on Parts').map(r => r.id);
      console.log(`[WORK-ORDERS-LIST] Waiting on Parts IDs: ${waitingIds.join(', ')}`);
    }

    res.json(rows);
  } catch (err) {
    console.error('Work-orders list error:', err);
    res.status(500).json({ error: 'Failed to fetch work orders.' });
  }
});

// Work orders filtered by canonical status (used by Ready-to-Quote / Ready-to-Invoice)
app.get('/work-orders/by-status/:status', authenticate, async (req, res) => {
  try {
    const target = canonStatus(req.params.status);
    if (!target) return res.status(400).json({ error: 'Unknown status.' });

    // Get all work orders, filter by canonical status
    const [raw] = await db.execute(workOrdersSelectSQL({ orderSql: 'ORDER BY w.id DESC' }));
    const rows = raw
      .map(r => ({ ...r, status: displayStatusOrDefault(r.status), allPoNumbersFormatted: formatPoNumberList(r.allPoNumbers) }))
      .filter(r => r.status === target);

    // For "Needs to be Invoiced", attach linked accepted estimate info
    if (target === 'Needs to be Invoiced' && rows.length > 0) {
      const woIds = rows.map(r => r.id);
      const [estimates] = await db.query(
        `SELECT e.id, e.workOrderId, e.status, e.total, e.projectName
         FROM estimates e WHERE e.workOrderId IN (${woIds.map(() => '?').join(',')})`,
        woIds
      );
      const estMap = {};
      for (const e of estimates) {
        if (!estMap[e.workOrderId]) estMap[e.workOrderId] = [];
        estMap[e.workOrderId].push(e);
      }
      for (const r of rows) {
        r.linkedEstimates = estMap[r.id] || [];
        const accepted = r.linkedEstimates.find(e => e.status === 'Accepted');
        r.acceptedEstimate = accepted || null;
      }
    }

    res.json(rows);
  } catch (err) {
    console.error('Work-orders by-status error:', err);
    res.status(500).json({ error: 'Failed to fetch work orders by status.' });
  }
});

// Unscheduled bar
app.get('/work-orders/unscheduled', authenticate, async (req, res) => {
  try {
    const [rows] = await db.execute(
      'SELECT * FROM work_orders WHERE scheduledDate IS NULL ORDER BY id DESC'
    );
    const normalized = rows.map(r => ({ ...r, status: displayStatusOrDefault(r.status) }));
    const ALLOWED = new Set(['New','Scheduled','Needs to be Scheduled']);
    const filtered = normalized.filter(r => ALLOWED.has(r.status));
    res.json(filtered);
  } catch (err) {
    console.error('Unscheduled list error:', err);
    res.status(500).json({ error: 'Failed to fetch unscheduled.' });
  }
});

app.get('/work-orders/search', authenticate, async (req, res) => {
  const {
    customer = '',
    poNumber = '',
    siteLocation = '',
    siteAddress = '',
    workOrderNumber = '',
    status = '',
    qbDocNumber = '',
  } = req.query || {};

  try {
    const terms = [];
    const params = [];

    terms.push(`COALESCE(w.customer,'')      LIKE ?`); params.push(`%${customer}%`);
    terms.push(`COALESCE(w.siteLocation,'')  LIKE ?`); params.push(`%${siteLocation}%`);
    terms.push(`COALESCE(w.siteAddress,'')   LIKE ?`); params.push(`%${siteAddress}%`);

    if (String(status).trim()) {
      terms.push(`COALESCE(w.status,'') LIKE ?`);
      params.push(`%${status}%`);
    }

    // Find a work order by its QuickBooks invoice/estimate number.
    // Invoice numbers live in `invoices`; estimate QB numbers in work_order_estimate_pdfs.
    const qbExists = (alias) =>
      `(EXISTS (SELECT 1 FROM invoices iv WHERE iv.workOrderId = w.id AND (COALESCE(iv.invoiceNumber,'') LIKE ${alias} OR COALESCE(iv.qbDocNumber,'') LIKE ${alias}))
        OR EXISTS (SELECT 1 FROM work_order_estimate_pdfs ep WHERE ep.workOrderId = w.id AND COALESCE(ep.qbDocNumber,'') LIKE ${alias}))`;

    const qbNeedle = String(qbDocNumber || '').trim();
    if (qbNeedle) {
      terms.push(qbExists('?'));
      params.push(`%${qbNeedle}%`, `%${qbNeedle}%`, `%${qbNeedle}%`);
    }

    const combined = String(poNumber || '').trim();
    const woOnly   = String(workOrderNumber || '').trim();

    if (combined || woOnly) {
      const needle = combined || woOnly;
      // Match PO, WO number, OR a captured QuickBooks invoice/estimate number so the
      // generic PO/WO search box also finds work orders by QB number.
      terms.push(`(COALESCE(w.poNumber,'') LIKE ? OR COALESCE(w.workOrderNumber,'') LIKE ? OR ${qbExists('?')})`);
      params.push(`%${needle}%`, `%${needle}%`, `%${needle}%`, `%${needle}%`, `%${needle}%`);
    }

    if (combined && woOnly && combined !== woOnly) {
      terms.push(`COALESCE(w.workOrderNumber,'') LIKE ?`); params.push(`%${woOnly}%`);
      terms.push(`COALESCE(w.poNumber,'') LIKE ?`);       params.push(`%${combined}%`);
    }

    const where = terms.length ? `WHERE ${terms.join(' AND ')}` : '';

    const [rows] = await db.execute(
      workOrdersSelectSQL({ whereSql: where, orderSql: 'ORDER BY w.id DESC' }),
      params
    );

    res.json(rows.map(r => ({ ...r, status: displayStatusOrDefault(r.status) })));
  } catch (err) {
    console.error('Work-orders search error:', err);
    res.status(500).json({ error: 'Search failed.' });
  }
});

// Lookup by PO (list)
app.get('/work-orders/by-po/:poNumber', authenticate, async (req, res) => {
  try {
    const po = decodeURIComponent(String(req.params.poNumber || '').trim());
    const useLike = String(req.query.like || '').trim() === '1';
    if (!po) return res.status(400).json({ error: 'poNumber is required' });

    let where = 'WHERE ';
    const params = [];
    if (useLike) { where += 'COALESCE(w.poNumber, \'\') LIKE ?'; params.push(`%${po}%`); }
    else         { where += 'COALESCE(w.poNumber, \'\') = ?';     params.push(po); }

    const [rows] = await db.execute(
      workOrdersSelectSQL({ whereSql: where, orderSql: 'ORDER BY w.id DESC' }),
      params
    );

    res.json(rows.map(r => ({ ...r, status: displayStatusOrDefault(r.status) })));
  } catch (err) {
    console.error('By-PO lookup error:', err);
    res.status(500).json({ error: 'Failed to lookup by PO number.' });
  }
});

// Lookup by PO -> redirect to PDF (or return JSON)
app.get('/work-orders/by-po/:poNumber/pdf', authenticate, async (req, res) => {
  try {
    const po = decodeURIComponent(String(req.params.poNumber || '').trim());
    const useLike = String(req.query.like || '').trim() === '1';
    const format = String(req.query.format || '').trim().toLowerCase();
    if (!po) return res.status(400).json({ error: 'poNumber is required' });

    let where = 'WHERE ';
    const params = [];
    if (useLike) { where += 'COALESCE(w.poNumber, \'\') LIKE ?'; params.push(`%${po}%`); }
    else         { where += 'COALESCE(w.poNumber, \'\') = ?';     params.push(po); }

    const [rows] = await db.execute(
      workOrdersSelectSQL({ whereSql: where, orderSql: 'ORDER BY w.id DESC', limitSql: 'LIMIT 1' }),
      params
    );

    if (!rows.length) return res.status(404).json({ error: 'No work order found for that PO.' });

    const row = rows[0];
    const key = pickPdfKeyFromRow(row);
    if (!key) return res.status(404).json({ error: 'No PDF found for that PO.' });

    const href = `/files?key=${encodeURIComponent(key)}`;

    if (format === 'json') {
      return res.json({
        workOrderId: row.id,
        key,
        href,
        customer: row.customer || null,
        siteLocation: row.siteLocation || null,
        siteAddress: row.siteAddress || null,
        status: displayStatusOrDefault(row.status),
      });
    }

    return res.redirect(302, href);
  } catch (err) {
    console.error('PDF-by-PO error:', err);
    res.status(500).json({ error: 'Failed to resolve PDF by PO.' });
  }
});

// ─── FOLLOW-UP LIST ─────────────────────────────────────────────────────────
// Work orders in "Waiting for Approval", excluding national accounts,
// sorted by days-since-estimate-sent (oldest first). MUST be declared before
// the /:id route so "followup" isn't captured as a numeric id.
app.get('/work-orders/followup', authenticate, async (req, res) => {
  try {
    // National accounts to exclude (case-insensitive substring match).
    // Patterns confirmed against live DISTINCT customer values so no legitimate
    // direct customer is hidden and no national account leaks through.
    const NATIONAL_PATTERNS = [
      '%true source%',
      '%clm%',
      '%clear vision%',
      '%1st time%',
      '%countrywide%',
    ];
    const excludeSql = NATIONAL_PATTERNS.map(() => 'LOWER(w.customer) NOT LIKE ?').join(' AND ');

    const [rows] = await db.query(
      `SELECT
          w.id, w.customer, w.siteLocation, w.siteAddress, w.billingAddress,
          w.problemDescription, w.customerPhone, w.sitePhone, w.billingPhone,
          w.customerEmail, w.estimateSentAt, w.created_at, w.updatedAt,
          COALESCE(w.estimateSentAt, w.updatedAt, w.created_at) AS effectiveSentAt,
          DATEDIFF(NOW(), COALESCE(w.estimateSentAt, w.updatedAt, w.created_at)) AS daysSinceSent,
          (SELECT COUNT(*) FROM followup_calls fc WHERE fc.workOrderId = w.id) AS callCount,
          (SELECT fc2.outcome FROM followup_calls fc2 WHERE fc2.workOrderId = w.id ORDER BY fc2.calledAt DESC, fc2.id DESC LIMIT 1) AS lastOutcome,
          (SELECT fc3.calledAt FROM followup_calls fc3 WHERE fc3.workOrderId = w.id ORDER BY fc3.calledAt DESC, fc3.id DESC LIMIT 1) AS lastCalledAt
       FROM work_orders w
       WHERE w.status = 'Waiting for Approval'
         AND ${excludeSql}
       ORDER BY (w.estimateSentAt IS NULL) ASC,
                COALESCE(w.estimateSentAt, w.updatedAt, w.created_at) ASC`,
      NATIONAL_PATTERNS
    );

    res.json(rows.map(r => ({
      id: r.id,
      customer: r.customer,
      siteLocation: r.siteLocation,
      siteAddress: r.siteAddress || r.billingAddress || null,
      problemDescription: r.problemDescription,
      phone: r.customerPhone || r.sitePhone || r.billingPhone || null,
      email: r.customerEmail || null,
      estimateSentAt: r.estimateSentAt || null,
      effectiveSentAt: r.effectiveSentAt || null,
      daysSinceSent: r.daysSinceSent == null ? null : Number(r.daysSinceSent),
      callCount: Number(r.callCount) || 0,
      lastOutcome: r.lastOutcome || null,
      lastCalledAt: r.lastCalledAt || null,
    })));
  } catch (err) {
    console.error('Follow-up list error:', err);
    res.status(500).json({ error: 'Failed to load follow-up list.' });
  }
});

// ─── DAY REVIEW ─────────────────────────────────────────────────────────────
// Morning-after debrief of one past day's schedule: what got done, what was
// missed and needs rescheduling, what moved to a downstream status. MUST be
// declared before the /:id route so "day-review" isn't captured as an id.
//
// TIMEZONE — work_orders.scheduledDate is a DATETIME holding *Central
// wall-clock components exactly as the scheduler typed them*: the write path
// (parseDateTimeFlexible -> toSqlDateTimeFromParts) formats the picked Y/M/D
// H:M:S into a literal 'YYYY-MM-DD HH:MM:SS' string, and the pool runs
// dateStrings:true so nothing is re-interpreted on the way back out. There is
// no UTC instant here to convert. The Central calendar day is therefore just
// the date part, and a half-open range over it keeps a 19:00 job on its own
// day. Running this through CONVERT_TZ(..., 'UTC', 'America/Chicago') would
// shift every evening job back a day — it would *introduce* the off-by-one
// bug, not fix one.
app.get('/work-orders/day-review', authenticate, async (req, res) => {
  try {
    const today = chicagoDayStr();
    const todayStart = `${today} 00:00:00`;
    const requested = String(req.query.date || '').trim();

    // No date -> the most recent past day that actually had jobs on it. That is
    // yesterday on a normal weekday and skips empty weekends and holidays, so
    // the tab opens on something worth reading instead of an empty Sunday.
    let date = requested;
    if (!date) {
      const [[landing]] = await db.query(
        `SELECT MAX(scheduledDate) AS d FROM work_orders WHERE scheduledDate < ?`,
        [todayStart]
      );
      date = dayPartOf(landing && landing.d) || addDaysToDayStr(today, -1);
    }

    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return res.status(400).json({ error: 'date must be YYYY-MM-DD.' });
    }
    // A debrief only makes sense once the day is over. Allowing today would
    // make every not-yet-run job read as "missed", which is the one number on
    // this screen that has to be trustworthy.
    if (date >= today) {
      return res.status(400).json({ error: 'Day Review only covers days before today.' });
    }

    const dayStart = `${date} 00:00:00`;
    const dayEnd = `${addDaysToDayStr(date, 1)} 00:00:00`;

    // Same column set the work-orders list renders from (w.* carries status,
    // statusChangedAt and scheduledDate), ordered by the day's arranged run.
    const [raw] = await db.query(
      workOrdersSelectSQL({
        whereSql: 'WHERE w.scheduledDate >= ? AND w.scheduledDate < ?',
        orderSql:
          'ORDER BY (w.serviceOrder IS NULL), w.serviceOrder ASC, w.scheduledDate ASC, w.id ASC',
      }),
      [dayStart, dayEnd]
    );

    let rows = raw.map((r) => ({
      ...r,
      status: displayStatusOrDefault(r.status),
      allPoNumbersFormatted: formatPoNumberList(r.allPoNumbers),
    }));
    await attachTechsToWorkOrders(rows);
    await attachNotesToWorkOrders(rows); // latest note is parsed off this blob

    rows = rows.map((r) => ({ ...r, bucket: dayReviewBucket(r.status, true) }));

    // Counted from the same per-row buckets the sections render, so the header
    // strip and the sections can never disagree.
    const byBucket = { done: 0, missed: 0, moved: 0 };
    for (const r of rows) {
      if (Object.prototype.hasOwnProperty.call(byBucket, r.bucket)) byBucket[r.bucket] += 1;
    }

    // Adjacent days that actually have jobs, so the prev/next arrows skip empty
    // weekends the same way the default landing day does. Capped below today.
    const [[prevRow]] = await db.query(
      `SELECT MAX(scheduledDate) AS d FROM work_orders WHERE scheduledDate < ?`,
      [dayStart]
    );
    const [[nextRow]] = await db.query(
      `SELECT MIN(scheduledDate) AS d FROM work_orders
         WHERE scheduledDate >= ? AND scheduledDate < ?`,
      [dayEnd, todayStart]
    );

    res.json({
      date,
      today,
      prevDay: dayPartOf(prevRow && prevRow.d),
      nextDay: dayPartOf(nextRow && nextRow.d),
      summary: { scheduled: rows.length, byBucket },
      workOrders: rows,
    });
  } catch (err) {
    console.error('Day-review error:', err);
    res.status(500).json({ error: 'Failed to load the day review.' });
  }
});

// GET single by ID
app.get('/work-orders/:id', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    const id = Number(req.params.id);
    const where = 'WHERE w.id = ?';

    const [rows] = await db.execute(
      workOrdersSelectSQL({ whereSql: where, orderSql: '', limitSql: 'LIMIT 1' }),
      [id]
    );

    const row = rows[0];
    if (!row) return res.status(404).json({ error: 'Not found.' });

    row.status = (row.status && canonStatus(row.status))
      ? canonStatus(row.status)
      : displayStatusOrDefault(row.status);
    row.allPoNumbersFormatted = formatPoNumberList(row.allPoNumbers);
    await attachTechsToWorkOrders([row]);
    await attachNotesToWorkOrders([row], { withRows: true }); // notesRows carries ids for per-note delete

    // Which of this WO's photos were captured at creation time. Everything not
    // listed here is a general Image Attachment (the default for all old photos).
    row.beforePhotoKeys = await getPhotoKeysByPhase(id, row.photoPath, 'before');

    // Attach captured QuickBooks documents (read-only) so the field app
    // Documents section can list the QB invoice/estimate PDFs too.
    try {
      const [qbDocs] = await db.query(
        'SELECT id, workOrderId, docType, qbDocNumber, amount, docDate, status, amountPaid, pdfPath, notes, createdAt FROM qb_documents WHERE workOrderId = ? ORDER BY docDate DESC, id DESC',
        [id]
      );
      row.qbDocuments = qbDocs;
    } catch (qbErr) {
      console.warn('[work-order get] qb_documents attach failed:', qbErr.message);
      row.qbDocuments = [];
    }

    // Attach the residential contract (Phase 3) so the field app can show the
    // contract tile + Sign button. Null when the WO is not a residential job.
    try {
      const [[rc]] = await db.query(
        'SELECT id, workOrderId, status, generatedPdfPath, signedPdfPath, signerName, signedAt FROM residential_contracts WHERE workOrderId = ? LIMIT 1',
        [id]
      );
      row.residentialContract = rc || null;
    } catch (rcErr) {
      console.warn('[work-order get] residential_contract attach failed:', rcErr.message);
      row.residentialContract = null;
    }

    // Resolved sign-off document (contract for residential, else pdfPath sign-off sheet).
    try {
      row.signOff = await resolveSignOffDoc(id, row);
    } catch (soErr) {
      console.warn('[work-order get] signOff resolve failed:', soErr.message);
      row.signOff = null;
    }

    res.json(row);
  } catch (err) {
    console.error('Work-order get-by-id error:', err);
    res.status(500).json({ error: 'Failed to fetch work order.' });
  }
});

// ─── MULTI-TECH ASSIGNMENT ───────────────────────────────────────────────────
// GET techs assigned to a work order: [{ userId, username }]
app.get('/work-orders/:id/techs', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    const id = Number(req.params.id);
    const [rows] = await db.query(
      `SELECT wt.userId, u.username
         FROM work_order_techs wt
         LEFT JOIN users u ON u.id = wt.userId
        WHERE wt.workOrderId = ?
        ORDER BY wt.assignedAt ASC`,
      [id]
    );
    res.json(rows.map(r => ({ userId: Number(r.userId), username: r.username || '' })));
  } catch (err) {
    console.error('Get work-order techs error:', err);
    res.status(500).json({ error: 'Failed to fetch techs.' });
  }
});

// PUT replace assigned techs. Body: { userIds: number[] }
// First entry becomes the primary tech (work_orders.assignedTo).
app.put('/work-orders/:id/techs', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    const id = Number(req.params.id);
    const raw = Array.isArray(req.body?.userIds) ? req.body.userIds : [];
    const userIds = Array.from(new Set(
      raw.map(v => Number(v)).filter(v => Number.isFinite(v) && v > 0)
    ));

    await db.query('DELETE FROM work_order_techs WHERE workOrderId = ?', [id]);
    if (userIds.length > 0) {
      const values = userIds.map(uid => [id, uid]);
      await db.query('INSERT INTO work_order_techs (workOrderId, userId) VALUES ?', [values]);
    }

    if (SCHEMA.hasAssignedTo) {
      const primary = userIds[0] ?? null;
      await db.query('UPDATE work_orders SET assignedTo = ? WHERE id = ?', [primary, id]);
    }

    const [rows] = await db.query(
      `SELECT wt.userId, u.username
         FROM work_order_techs wt
         LEFT JOIN users u ON u.id = wt.userId
        WHERE wt.workOrderId = ?
        ORDER BY wt.assignedAt ASC`,
      [id]
    );
    res.json({
      success: true,
      techs: rows.map(r => ({ userId: Number(r.userId), username: r.username || '' })),
    });
  } catch (err) {
    console.error('Put work-order techs error:', err);
    res.status(500).json({ error: 'Failed to update techs.' });
  }
});

// EXTRACT work order fields from PDF (OCR)
// Uses extractUploader (disk-based) instead of upload (S3) so we can read the file directly
app.post('/work-orders/extract-pdf', authenticate, extractUploader.single('pdf'), async (req, res) => {
  console.log("\n" + "=".repeat(60));
  console.log("=== PDF EXTRACTION ENDPOINT HIT ===");
  console.log("=".repeat(60));
  console.log("[EXTRACT-PDF] Timestamp:", new Date().toISOString());
  console.log("[EXTRACT-PDF] req.file exists:", !!req.file);
  if (req.file) {
    console.log("[EXTRACT-PDF] File details:", JSON.stringify({
      fieldname: req.file.fieldname,
      originalname: req.file.originalname,
      encoding: req.file.encoding,
      mimetype: req.file.mimetype,
      destination: req.file.destination,
      filename: req.file.filename,
      path: req.file.path,
      size: req.file.size
    }, null, 2));
  }

  let filePath = null;

  try {
    // Step 1: Check if file was uploaded
    console.log("[EXTRACT-PDF] Step 1: Checking file upload...");
    if (!req.file) {
      console.log("[EXTRACT-PDF] FAILED: No file in request");
      return res.status(400).json({
        success: false,
        error: 'No PDF file uploaded. Use field name "pdf".'
      });
    }
    console.log("[EXTRACT-PDF] Step 1: PASSED - File received");

    const file = req.file;
    filePath = file.path;

    // Step 2: Verify file exists on disk
    console.log("[EXTRACT-PDF] Step 2: Checking file exists at:", filePath);
    const fileExists = fs.existsSync(filePath);
    console.log("[EXTRACT-PDF] File exists:", fileExists);
    if (!fileExists) {
      console.error("[EXTRACT-PDF] FAILED: File not found at path:", filePath);
      return res.status(500).json({
        success: false,
        error: 'Uploaded file not found on server'
      });
    }

    // Get file stats
    const stats = fs.statSync(filePath);
    console.log("[EXTRACT-PDF] File stats:", {
      size: stats.size,
      created: stats.birthtime,
      modified: stats.mtime
    });
    console.log("[EXTRACT-PDF] Step 2: PASSED - File exists on disk");

    // Step 3: Extract text from PDF (uses OCR if needed)
    console.log("[EXTRACT-PDF] Step 3: Starting OCR extraction...");
    console.log("[EXTRACT-PDF] Calling extractTextSmart() on:", filePath);

    const text = await extractTextSmart(filePath);

    console.log("[EXTRACT-PDF] OCR Result:");
    console.log("[EXTRACT-PDF]   - Text length:", text.length, "characters");
    console.log("[EXTRACT-PDF]   - First 500 chars:", text.substring(0, 500));
    console.log("[EXTRACT-PDF] Step 3: PASSED - Text extracted");

    // Step 4: Extract work order fields from text
    console.log("[EXTRACT-PDF] Step 4: Extracting fields from text...");
    const extracted = extractWorkOrderFields(text, { filename: file.originalname });
    console.log("[EXTRACT-PDF] Extracted fields:", JSON.stringify(extracted, null, 2));
    console.log("[EXTRACT-PDF] Step 4: PASSED - Fields extracted");

    // Step 5: Clean up temp file
    console.log("[EXTRACT-PDF] Step 5: Cleaning up temp file...");
    try {
      fs.unlinkSync(filePath);
      console.log("[EXTRACT-PDF] Step 5: PASSED - Temp file deleted");
      filePath = null;
    } catch (e) {
      console.warn("[EXTRACT-PDF] Step 5: WARNING - Could not delete temp file:", e.message);
    }

    const responsePayload = {
      success: true,
      extracted: {
        customer: extracted.customer,
        billingAddress: extracted.billingAddress,
        customerPhone: extracted.customerPhone,
        customerEmail: extracted.customerEmail,
        poNumber: extracted.poNumber,
        workOrderNumber: extracted.workOrderNumber,
        siteLocation: extracted.siteLocation,
        siteAddress: extracted.siteAddress,
        problemDescription: extracted.problemDescription
      },
      rawText: extracted.rawText,
      textLength: text.length
    };

    console.log("=".repeat(60));
    console.log("=== PDF EXTRACTION COMPLETE - SUCCESS ===");
    console.log("[EXTRACT-PDF] Response workOrderNumber:", JSON.stringify(extracted.workOrderNumber));
    console.log("[EXTRACT-PDF] Response payload keys:", Object.keys(responsePayload.extracted));
    console.log("[EXTRACT-PDF] Full extracted:", JSON.stringify(responsePayload.extracted, null, 2));
    console.log("=".repeat(60) + "\n");

    res.json(responsePayload);

  } catch (err) {
    console.error("=".repeat(60));
    console.error("=== PDF EXTRACTION FAILED ===");
    console.error("=".repeat(60));
    console.error("[EXTRACT-PDF] Error message:", err.message);
    console.error("[EXTRACT-PDF] Error stack:", err.stack);
    console.error("[EXTRACT-PDF] Full error:", err);

    // Clean up temp file on error
    if (filePath && fs.existsSync(filePath)) {
      try {
        fs.unlinkSync(filePath);
        console.log("[EXTRACT-PDF] Cleaned up temp file after error");
      } catch (e) {
        // Ignore cleanup errors
      }
    }

    res.status(500).json({
      success: false,
      error: 'Failed to extract PDF content: ' + err.message
    });
  }
});

// DEBUG ENDPOINT: Full raw text extraction + field detection for debugging
app.post('/api/debug-extract-pdf', authenticate, extractUploader.single('pdf'), async (req, res) => {
  console.log("\n" + "=".repeat(60));
  console.log("=== DEBUG PDF EXTRACTION ===");
  console.log("=".repeat(60));

  let filePath = null;

  try {
    if (!req.file) {
      return res.status(400).json({ success: false, error: 'No PDF file uploaded. Use field name "pdf".' });
    }

    filePath = req.file.path;
    console.log("[DEBUG-PDF] File:", req.file.originalname, "Size:", req.file.size);

    // Step 1: Try digital extraction first
    let digitalText = "";
    let ocrText = "";
    let extractionMethod = "none";

    try {
      digitalText = await extractTextFromPdf(filePath);
      console.log("[DEBUG-PDF] Digital extraction: " + digitalText.length + " chars");
    } catch (err) {
      console.log("[DEBUG-PDF] Digital extraction FAILED:", err.message);
    }

    if (digitalText.length < 50) {
      console.log("[DEBUG-PDF] Digital text too short, trying OCR...");
      try {
        ocrText = await extractTextFromScannedPdf(filePath);
        console.log("[DEBUG-PDF] OCR extraction: " + ocrText.length + " chars");
      } catch (err) {
        console.log("[DEBUG-PDF] OCR extraction FAILED:", err.message);
      }
      extractionMethod = ocrText.length > digitalText.length ? "ocr" : "digital";
    } else {
      extractionMethod = "digital";
    }

    const finalText = extractionMethod === "ocr" ? ocrText : digitalText;

    // Step 2: Run field extraction
    const extracted = extractWorkOrderFields(finalText, { filename: req.file?.originalname });

    // Step 3: Clean up
    try { fs.unlinkSync(filePath); filePath = null; } catch (e) {}

    // Return FULL raw text (not truncated)
    res.json({
      success: true,
      extractionMethod,
      digitalTextLength: digitalText.length,
      ocrTextLength: ocrText.length,
      finalTextLength: finalText.length,
      rawText: finalText,
      rawTextFirst2000: finalText.substring(0, 2000),
      detectedCustomer: extracted.customer,
      detectedCustomerProfile: extracted.detectedCustomerProfile,
      extractedFields: {
        customer: extracted.customer,
        billingAddress: extracted.billingAddress,
        workOrderNumber: extracted.workOrderNumber,
        poNumber: extracted.poNumber,
        siteLocation: extracted.siteLocation,
        siteAddress: extracted.siteAddress,
        problemDescription: extracted.problemDescription,
      },
      // Show character codes for first 500 chars (helps debug hidden chars)
      charCodes: finalText.substring(0, 500).split('').map((c, i) => ({
        pos: i,
        char: c === '\n' ? '\\n' : c === '\r' ? '\\r' : c === '\t' ? '\\t' : c,
        code: c.charCodeAt(0)
      }))
    });

  } catch (err) {
    console.error("[DEBUG-PDF] Error:", err.message);
    if (filePath && fs.existsSync(filePath)) {
      try { fs.unlinkSync(filePath); } catch (e) {}
    }
    res.status(500).json({ success: false, error: err.message });
  }
});

// TEST ENDPOINT: Test PDF extraction on an existing file
app.get('/test-extract-pdf', authenticate, async (req, res) => {
  console.log("\n=== TEST PDF EXTRACTION ===");

  try {
    // Check if GraphicsMagick/ImageMagick are available
    const { execSync } = require('child_process');
    let gmVersion = null, imVersion = null, gsVersion = null;

    try {
      gmVersion = execSync('gm -version 2>&1').toString().split('\n')[0];
      console.log("[TEST] GraphicsMagick:", gmVersion);
    } catch (e) {
      console.log("[TEST] GraphicsMagick: NOT INSTALLED");
    }

    try {
      imVersion = execSync('convert -version 2>&1').toString().split('\n')[0];
      console.log("[TEST] ImageMagick:", imVersion);
    } catch (e) {
      console.log("[TEST] ImageMagick: NOT INSTALLED");
    }

    try {
      gsVersion = execSync('gs --version 2>&1').toString().trim();
      console.log("[TEST] Ghostscript:", gsVersion);
    } catch (e) {
      console.log("[TEST] Ghostscript: NOT INSTALLED");
    }

    // Find a PDF file to test with
    const uploadsDir = path.resolve(__dirname, 'uploads');
    let testFile = req.query.file;

    if (!testFile) {
      // Find first PDF in uploads
      if (fs.existsSync(uploadsDir)) {
        const files = fs.readdirSync(uploadsDir).filter(f => f.toLowerCase().endsWith('.pdf'));
        if (files.length > 0) {
          testFile = path.join(uploadsDir, files[0]);
          console.log("[TEST] Using first PDF found:", testFile);
        }
      }
    }

    if (!testFile) {
      return res.json({
        success: false,
        error: 'No PDF file to test. Pass ?file=/path/to/file.pdf or add PDFs to uploads folder',
        dependencies: { graphicsmagick: gmVersion, imagemagick: imVersion, ghostscript: gsVersion }
      });
    }

    if (!fs.existsSync(testFile)) {
      return res.json({
        success: false,
        error: 'Test file not found: ' + testFile,
        dependencies: { graphicsmagick: gmVersion, imagemagick: imVersion, ghostscript: gsVersion }
      });
    }

    console.log("[TEST] Testing extraction on:", testFile);

    // Run extraction
    const text = await extractTextSmart(testFile);
    console.log("[TEST] Extracted", text.length, "characters");
    console.log("[TEST] First 500 chars:", text.substring(0, 500));

    const extracted = extractWorkOrderFields(text, { filename: path.basename(testFile) });
    console.log("[TEST] Extracted fields:", extracted);

    res.json({
      success: true,
      testFile,
      dependencies: {
        graphicsmagick: gmVersion || 'NOT INSTALLED',
        imagemagick: imVersion || 'NOT INSTALLED',
        ghostscript: gsVersion || 'NOT INSTALLED'
      },
      textLength: text.length,
      rawText: text.substring(0, 1000),
      extracted
    });

  } catch (err) {
    console.error("[TEST] Error:", err);
    res.json({
      success: false,
      error: err.message,
      stack: err.stack
    });
  }
});

// CREATE work order
// Additional contacts: JSON array of { label, phone, email }. Accepts an
// array or a JSON string (FormData sends strings). Returns a clean JSON
// string, or NULL when nothing usable remains — so an emptied list clears
// the column instead of storing '[]'.
function normalizeExtraContacts(raw) {
  if (raw == null || raw === '') return null;
  let arr = raw;
  if (typeof raw === 'string') {
    try { arr = JSON.parse(raw); } catch { return null; }
  }
  if (!Array.isArray(arr)) return null;
  const clean = arr.slice(0, 10).map((c) => ({
    label: String(c?.label ?? '').trim().slice(0, 100),
    phone: String(c?.phone ?? '').trim().slice(0, 32),
    email: String(c?.email ?? '').trim().slice(0, 255),
  })).filter((c) => c.phone || c.email);
  return clean.length ? JSON.stringify(clean) : null;
}

app.post('/work-orders', authenticate, withMulter(upload.any()), async (req, res) => {
  try {
    if (!SCHEMA.columnsReady) {
      return res.status(500).json({ error: 'Database columns missing (estimatePdfPath/poPdfPath). Check DB privileges.' });
    }

    const {
      workOrderNumber = '',
      poNumber = '',
      customer,
      siteLocation = '',
      siteAddress = null,
      billingAddress,
      problemDescription,
      status = 'New',
      assignedTo,

      billingPhone = null,
      sitePhone = null,
      customerPhone = null,
      customerEmail = null,
      extraContacts = null,
      notes = null,

      poSupplier = null,
      poPickedUp = 0,

      scheduledDate: scheduledDateRaw = null,
      endTime = null,
      timeWindow = null,
      customerId = null,
      referralSource = null,
    } = req.body;

    if (!customer || !billingAddress || !problemDescription) {
      return res.status(400).json({ error: 'Missing required fields' });
    }

    let startSqlMaybe = (scheduledDateRaw === '') ? null : parseDateTimeFlexible(scheduledDateRaw);
    const { startSql, endSql } = windowSql({ dateSql: startSqlMaybe, endTime, timeWindow });
    const scheduledDate = startSql || null;
    const scheduledEnd  = endSql   || null;

    const files = req.files || [];
    const primaryPdf   = pickPdfByFields(files, FIELD_SETS.work);
    const estimatePdf  = pickPdfByFields(files, FIELD_SETS.est);
    const poPdf        = pickPdfByFields(files, FIELD_SETS.po);
    const otherPdfs    = files.filter(f => isPdf(f) && ![primaryPdf, estimatePdf, poPdf].includes(f));
    const images       = files.filter(isImage);

    if (!enforceImageCountOr413(res, images)) return;

    const pdfPath         = primaryPdf  ? fileKey(primaryPdf)  : null;
    const estimatePdfPath = estimatePdf ? fileKey(estimatePdf) : null;
    const poPdfPath       = poPdf       ? fileKey(poPdf)       : null;

    const firstImg = images[0] ? fileKey(images[0]) : null;
    const extraPdfKeys = otherPdfs.map(fileKey);
    const initialAttachments = [firstImg, ...extraPdfKeys].filter(Boolean).join(',');

    const cStatus = canonStatus(status) || 'New';

    const cols = [
      'workOrderNumber','poNumber','customer','siteLocation','siteAddress','billingAddress',
      'problemDescription','status',
      'pdfPath','estimatePdfPath','poPdfPath','photoPath',
      'billingPhone','sitePhone','customerPhone','customerEmail','extraContacts','notes',
      'poSupplier','poPickedUp',
      'scheduledDate','scheduledEnd',
      'referralSource'
    ];

    const vals = [
      workOrderNumber || null,
      poNumber || null,
      customer,
      siteLocation,
      siteAddress || null,
      billingAddress,
      problemDescription,
      cStatus,
      pdfPath,
      estimatePdfPath,
      poPdfPath,
      initialAttachments,
      billingPhone || null,
      sitePhone || null,
      customerPhone || null,
      customerEmail || null,
      normalizeExtraContacts(extraContacts),
      notes,
      poSupplier || null,
      Number(poPickedUp) ? 1 : 0,
      scheduledDate,
      scheduledEnd,
      (typeof referralSource === 'string' && referralSource.trim()) ? referralSource.trim() : null
    ];

    if (SCHEMA.hasAssignedTo && assignedTo !== undefined && assignedTo !== '') {
      const assignedToVal = Number.isFinite(Number(assignedTo)) ? Number(assignedTo) : null;
      cols.push('assignedTo');
      vals.push(assignedToVal);
    }

    if (customerId && Number.isFinite(Number(customerId))) {
      cols.push('customerId');
      vals.push(Number(customerId));
    }

    const placeholders = cols.map(() => '?').join(',');
    const [r] = await db.execute(
      `INSERT INTO work_orders (${cols.join(',')}) VALUES (${placeholders})`,
      vals
    );

    // If a WO is created already in Approved status, record the approval note (no prior status).
    await maybeLogApprovalNote(r.insertId, null, cStatus, req.user?.username || 'System');
    await stampStatusChangedAt(r.insertId, null, cStatus);

    // If more than 1 image uploaded, append remaining to photoPath
    if (images.length > 1) {
      const wid = r.insertId;
      const moreKeys = images.slice(1).map(fileKey);
      const [[existing]] = await db.execute('SELECT photoPath FROM work_orders WHERE id = ?', [wid]);
      const current = (existing?.photoPath || '').split(',').filter(Boolean);
      await db.execute(
        'UPDATE work_orders SET photoPath = ? WHERE id = ?',
        [[...current, ...moreKeys].join(','), wid]
      );
    }

    // Photos sent inline with the create request are "before" photos only when the
    // caller says so (web AddWorkOrder). Without the flag they stay unclassified —
    // that keeps the Field-tech-app's create-with-photo path landing in general.
    await recordPhotoPhase(r.insertId, images.map(fileKey), readPhotoPhase(req));

    // Auto-create customer and link to work order if no customerId was provided
    if (!customerId || !Number.isFinite(Number(customerId))) {
      try {
        const cust = await findOrCreateCustomer(customer, {
          billingAddress, phone: customerPhone, email: customerEmail,
        });
        await db.execute('UPDATE work_orders SET customerId = ? WHERE id = ?', [cust.id, r.insertId]);
      } catch (autoErr) {
        console.warn('[POST /work-orders] Auto-create customer failed:', autoErr.message);
      }
    }

    // Sync multi-tech junction. Prefer explicit techIds (JSON string or array)
    // from the create form; fall back to the primary assignedTo so single-tech
    // creators (e.g. field-app submit-for-self) still land a junction row.
    try {
      let techIds = [];
      const rawTechIds = req.body.techIds;
      if (Array.isArray(rawTechIds)) {
        techIds = rawTechIds;
      } else if (typeof rawTechIds === 'string' && rawTechIds.trim()) {
        try {
          const parsed = JSON.parse(rawTechIds);
          if (Array.isArray(parsed)) techIds = parsed;
        } catch {
          // Not JSON — accept comma-separated form: "1,2,3"
          techIds = rawTechIds.split(',').map(s => s.trim()).filter(Boolean);
        }
      }
      const uniqueIds = Array.from(new Set(
        techIds.map(v => Number(v)).filter(v => Number.isFinite(v) && v > 0)
      ));
      const fallbackId = Number(assignedTo);
      if (uniqueIds.length === 0 && Number.isFinite(fallbackId) && fallbackId > 0) {
        uniqueIds.push(fallbackId);
      }
      if (uniqueIds.length > 0) {
        const values = uniqueIds.map(uid => [r.insertId, uid]);
        await db.query('INSERT IGNORE INTO work_order_techs (workOrderId, userId) VALUES ?', [values]);
        if (SCHEMA.hasAssignedTo) {
          await db.execute('UPDATE work_orders SET assignedTo = ? WHERE id = ?', [uniqueIds[0], r.insertId]);
        }
      }
    } catch (techErr) {
      console.warn('[POST /work-orders] Tech junction sync failed:', techErr.message);
    }

    res.status(201).json({ id: r.insertId, workOrderId: r.insertId });
  } catch (err) {
    console.error('Work-order create error:', err);
    res.status(500).json({ error: 'Failed to save work order.' });
  }
});

// EDIT work order
app.put('/work-orders/:id/edit', authenticate, requireNumericParam('id'), withMulter(upload.any()), async (req, res) => {
  try {
    if (!SCHEMA.columnsReady) {
      return res.status(500).json({ error: 'Database columns missing (estimatePdfPath/poPdfPath). Check DB privileges.' });
    }

    const wid = Number(req.params.id);
    const [[existing]] = await db.execute('SELECT * FROM work_orders WHERE id = ?', [wid]);
    if (!existing) return res.status(404).json({ error: 'Not found.' });

    const files = req.files || [];
    const primaryPdf   = pickPdfByFields(files, FIELD_SETS.work);
    const estimatePdf  = pickPdfByFields(files, FIELD_SETS.est);
    const poPdf        = pickPdfByFields(files, FIELD_SETS.po);
    const otherPdfs    = files.filter(f => isPdf(f) && ![primaryPdf, estimatePdf, poPdf].includes(f));
    const images       = files.filter(isImage);

    if (!enforceImageCountOr413(res, images)) return;

    let attachments = existing.photoPath ? existing.photoPath.split(',').filter(Boolean) : [];

    const moveOldPdf      = isTruthy(req.body.keepOldInAttachments) ||
                            isTruthy(req.body.keepOldPdfInAttachments) ||
                            isTruthy(req.body.moveOldPdfToAttachments) ||
                            isTruthy(req.body.moveOldPdf) ||
                            isTruthy(req.body.moveExistingPdfToAttachments);

    const wantReplacePdf  = isTruthy(req.body.replacePdf) ||
                            isTruthy(req.body.setAsPrimaryPdf) ||
                            isTruthy(req.body.isPdfReplacement);

    const moveOldEstimate = isTruthy(req.body.moveOldEstimatePdfToAttachments) ||
                            isTruthy(req.body.keepOldEstimateInAttachments);

    const wantReplaceEst  = isTruthy(req.body.replaceEstimatePdf) ||
                            isTruthy(req.body.setAsEstimatePdf);

    const moveOldPo       = isTruthy(req.body.moveOldPoPdfToAttachments) ||
                            isTruthy(req.body.keepOldPoInAttachments);

    const wantReplacePo   = isTruthy(req.body.replacePoPdf) ||
                            isTruthy(req.body.setAsPoPdf);

    let pdfPath         = existing.pdfPath;
    let estimatePdfPath = existing.estimatePdfPath;
    let poPdfPath       = existing.poPdfPath;

    const fileKeySafe = (f) => (S3_BUCKET ? f.key : f.filename);

    if (primaryPdf) {
      const newPath = fileKeySafe(primaryPdf);
      const oldPath = existing.pdfPath;
      if (wantReplacePdf || !oldPath) {
        if (oldPath && moveOldPdf && !attachments.includes(oldPath)) attachments.push(oldPath);
        pdfPath = newPath;
      } else {
        attachments.push(newPath);
      }
    }

    if (estimatePdf) {
      const newPath = fileKeySafe(estimatePdf);
      const oldPath = existing.estimatePdfPath;
      if (wantReplaceEst || !oldPath) {
        if (oldPath && moveOldEstimate && !attachments.includes(oldPath)) attachments.push(oldPath);
        estimatePdfPath = newPath;
      } else {
        attachments.push(newPath);
      }
    }

    // Allow the frontend to clear an existing estimate PDF without uploading
    // a replacement. Best-effort delete the underlying file.
    if (!estimatePdf && isTruthy(req.body.removeEstimatePdf)) {
      const oldPath = existing.estimatePdfPath;
      if (oldPath) {
        try { await deleteStoredFileByKey(oldPath); } catch (e) {
          console.warn('[Estimate PDF Remove] Failed to delete file:', e.message);
        }
      }
      estimatePdfPath = null;
    }

    // Track if we're setting a new PO PDF for vendor detection
    let newPoPdfFile = null;
    if (poPdf) {
      const newPath = fileKeySafe(poPdf);
      const oldPath = existing.poPdfPath;
      if (wantReplacePo || !oldPath) {
        if (oldPath && moveOldPo && !attachments.includes(oldPath)) attachments.push(oldPath);
        poPdfPath = newPath;
        newPoPdfFile = poPdf; // Save reference for PDF analysis
      } else {
        attachments.push(newPath);
      }
    }

    // ----- PO PDF Content Analysis (with OCR support) -----
    // If a new PO PDF was set, extract text and auto-detect vendor/PO number
    let detectedSupplier = null;
    let detectedPoNumber = null;
    if (newPoPdfFile && wantReplacePo) {
      console.log('[PO Upload] === PO PDF UPLOAD DETECTED ===');
      console.log('[PO Upload] Received PO PDF for work order:', wid);
      console.log('[PO Upload] File info:', {
        originalname: newPoPdfFile.originalname,
        filename: newPoPdfFile.filename,
        key: newPoPdfFile.key,
        mimetype: newPoPdfFile.mimetype,
        size: newPoPdfFile.size
      });

      try {
        // Get the file path for PDF analysis
        let pdfFilePath;
        let shouldCleanup = false;

        if (S3_BUCKET) {
          // For S3: download to temp file first
          const tmpPath = path.join(require('os').tmpdir(), `po-${Date.now()}.pdf`);
          console.log('[PO Upload] S3 mode: downloading to temp file:', tmpPath);
          const s3Obj = await s3.getObject({ Bucket: S3_BUCKET, Key: newPoPdfFile.key }).promise();
          fs.writeFileSync(tmpPath, s3Obj.Body);
          pdfFilePath = tmpPath;
          shouldCleanup = true;
        } else {
          // Local disk: use the uploaded file path directly
          pdfFilePath = path.resolve(__dirname, 'uploads', newPoPdfFile.filename);
          console.log('[PO Upload] Local mode: reading from:', pdfFilePath);
          console.log('[PO Upload] File exists:', fs.existsSync(pdfFilePath));
        }

        console.log('[PO Upload] File path:', pdfFilePath);
        console.log('[PO Upload] Starting OCR/text extraction...');

        // Run smart PDF analysis (digital extraction + OCR fallback)
        const analysis = await analyzePoPdf(pdfFilePath);
        detectedSupplier = analysis.supplier;
        detectedPoNumber = analysis.poNumber;

        console.log('[PO Upload] Extracted text:', (analysis.text || '').substring(0, 500));
        console.log('[PO Upload] Detected supplier:', detectedSupplier || '(none)');
        console.log('[PO Upload] Detected PO#:', detectedPoNumber || '(none)');

        console.log('[PO Upload] === DETECTION SUMMARY ===');
        console.log('[PO Upload] Text extracted:', analysis.textLength, 'chars');
        console.log('[PO Upload] Frontend supplier:', req.body.poSupplier || '(none)');
        console.log('[PO Upload] Frontend PO number:', req.body.poNumber || '(none)');
        console.log('[PO Upload] Existing DB supplier:', existing.poSupplier || '(none)');
        console.log('[PO Upload] Existing DB poNumber:', existing.poNumber || '(none)');
        const finalSupplierPreview = detectedSupplier || req.body.poSupplier || existing.poSupplier || '(none)';
        const finalPoPreview = detectedPoNumber || req.body.poNumber || existing.poNumber || '(none)';
        console.log('[PO Upload] FINAL supplier will be:', finalSupplierPreview);
        console.log('[PO Upload] FINAL PO# will be:', finalPoPreview);
        console.log('[PO Upload] Updating work order with supplier:', finalSupplierPreview, 'poNumber:', finalPoPreview);
        console.log('[PO Upload] =========================');

        // Clean up temp file for S3 mode
        if (shouldCleanup && fs.existsSync(pdfFilePath)) {
          try { fs.unlinkSync(pdfFilePath); } catch {}
        }
      } catch (pdfErr) {
        console.error('[PO Upload] === PO PDF ANALYSIS ERROR ===');
        console.error('[PO Upload] Error:', pdfErr.message);
        console.error('[PO Upload] Stack:', pdfErr.stack);
        console.error('[PO Upload] (Continuing without auto-detection)');
        console.error('[PO Upload] =============================');
      }
    } else if (newPoPdfFile && !wantReplacePo) {
      console.log('[PO Upload] WARNING: PO PDF uploaded but wantReplacePo is FALSE');
      console.log('[PO Upload] setAsPoPdf:', req.body.setAsPoPdf, 'replacePoPdf:', req.body.replacePoPdf);
      console.log('[PO Upload] PO PDF will be added as attachment, NOT analyzed for vendor');
    }

    const newPhotos    = images.map(fileKeySafe);
    let   extraPdfKeys = (otherPdfs || []).map(fileKeySafe);
    if (newPhotos.length) {
      console.log('[Photo Upload] WO ID:', wid, '| New photos:', JSON.stringify(newPhotos));
    }

    // Idempotency for signed documents. multer-s3 has already streamed the body to
    // S3 by the time we get here, so a duplicate is discarded rather than prevented —
    // the effect is the same: the work order keeps exactly one copy, and the client
    // still gets a 2xx so a retry-after-lost-response settles instead of looping.
    const suppressedDuplicates = [];
    if (extraPdfKeys.length) {
      const kept = [];
      for (const key of extraPdfKeys) {
        if (!SIGNOFF_KEY_RE.test(key)) { kept.push(key); continue; }  // ordinary attachment
        try {
          const dup = await findDuplicateSignoffOnWo(wid, key);
          if (dup.duplicate) {
            console.log(`[Signoffs] duplicate suppressed on WO ${wid}: ${key} is byte-identical to ${dup.existingKey}`);
            await discardRedundantUpload(key);
            suppressedDuplicates.push({ discardedKey: key, existingKey: dup.existingKey, sha256: dup.sha });
            continue;
          }
        } catch (e) {
          // If the check itself fails, keep the upload — losing a document is far
          // worse than storing a second copy of one.
          console.warn(`[Signoffs] dedupe check failed for ${key}, keeping it: ${e.message}`);
        }
        kept.push(key);
      }
      extraPdfKeys = kept;
    }

    attachments = uniq([...attachments, ...newPhotos, ...extraPdfKeys]);

    const body = { ...existing, ...req.body };
    const {
      workOrderNumber = existing.workOrderNumber,
      poNumber = existing.poNumber,
      customer = existing.customer,
      siteLocation = existing.siteLocation,
      siteAddress = existing.siteAddress,
      billingAddress = existing.billingAddress,
      problemDescription = existing.problemDescription,
      status = existing.status,
      assignedTo = existing.assignedTo,

      billingPhone = existing.billingPhone,
      sitePhone = existing.sitePhone,
      customerPhone = existing.customerPhone,
      customerEmail = existing.customerEmail,
      notes = existing.notes,

      poSupplier: bodyPoSupplier = existing.poSupplier,
      poPickedUp = existing.poPickedUp,

      scheduledDate: scheduledDateRaw = undefined,
      endTime = null,
      timeWindow = null
    } = body;

    // Priority: PDF content detection > frontend-supplied > existing value
    const poSupplier = detectedSupplier || bodyPoSupplier || existing.poSupplier;
    const finalPoNumber = detectedPoNumber || poNumber || existing.poNumber;

    // Log final PO fields being saved to DB
    if (detectedSupplier || detectedPoNumber || bodyPoSupplier || req.body.poNumber) {
      console.log('[PO Upload] DB SAVE - WO#', wid, '| poSupplier:', JSON.stringify(poSupplier), '| poNumber:', JSON.stringify(finalPoNumber), '| poPdfPath:', JSON.stringify(poPdfPath));
    }

    // Insert into work_order_pos table for multi-PO support
    if (newPoPdfFile && wantReplacePo && poPdfPath) {
      try {
        await db.query(
          `INSERT INTO work_order_pos (workOrderId, poNumber, poSupplier, poPdfPath)
           VALUES (?, ?, ?, ?)`,
          [wid, finalPoNumber || null, poSupplier || null, poPdfPath]
        );
        console.log('[PO Upload] Inserted new PO record into work_order_pos for WO#', wid);
      } catch (poInsertErr) {
        console.warn('[PO Upload] Failed to insert into work_order_pos:', poInsertErr.message);
      }
    }

    const cStatus = canonStatus(status) || existing.status;

    // DEBUG: Log status processing for "Waiting on Parts" investigation
    if (status !== existing.status || (status && status.toLowerCase().includes('waiting'))) {
      console.log(`[STATUS-DEBUG] WO ${wid}: incoming="${status}", canonStatus="${canonStatus(status)}", final="${cStatus}", existing="${existing.status}"`);
    }

    let scheduledDate = existing.scheduledDate || null;
    let scheduledEnd  = existing.scheduledEnd  || null;

    if (scheduledDateRaw !== undefined) {
      if (scheduledDateRaw === '') {
        scheduledDate = null;
        scheduledEnd = null;
      } else {
        const startSqlMaybe = parseDateTimeFlexible(scheduledDateRaw);
        const win = windowSql({ dateSql: startSqlMaybe, endTime, timeWindow });
        scheduledDate = win.startSql || startSqlMaybe || null;
        scheduledEnd  = win.endSql || null;
      }
    }

    // A work order's service position is meaningful only within the day it is
    // scheduled on. If this edit moves it to a different day (or unschedules it),
    // the old position is stale — clear it so it lands unsequenced at the end of
    // the new day instead of jumping into someone else's slot.
    const dayOf = (v) => {
      if (!v) return null;
      const s = String(v);
      const m = /^(\d{4}-\d{2}-\d{2})/.exec(s);
      if (m) return m[1];
      const d = new Date(s);
      return isNaN(d) ? null : d.toISOString().slice(0, 10);
    };
    const dayChanged = dayOf(scheduledDate) !== dayOf(existing.scheduledDate);

    let sql = `
      UPDATE work_orders
         SET workOrderNumber=?,poNumber=?,customer=?,siteLocation=?,siteAddress=?,billingAddress=?,
             problemDescription=?,status=?,pdfPath=?,estimatePdfPath=?,poPdfPath=?,photoPath=?,
             billingPhone=?,sitePhone=?,customerPhone=?,customerEmail=?,notes=?,
             poSupplier=?,poPickedUp=?,
             scheduledDate=?,scheduledEnd=?
             ${dayChanged ? ',serviceOrder=NULL' : ''}
    `;
    const params = [
      workOrderNumber || null,
      finalPoNumber || null,
      customer,
      siteLocation,
      siteAddress || null,
      billingAddress,
      problemDescription,
      cStatus,
      pdfPath || null,
      estimatePdfPath || null,
      poPdfPath || null,
      attachments.join(','),
      billingPhone || null,
      sitePhone || null,
      customerPhone || null,
      customerEmail || null,
      notes,
      poSupplier || null,
      Number(poPickedUp) ? 1 : 0,
      scheduledDate,
      scheduledEnd
    ];

    // Only touch assignedTo when the request explicitly included it.
    // Without this guard, a photo-only edit would re-write the existing value,
    // and an orphaned FK (assignedTo pointing at a deleted user) would make
    // MySQL reject the entire UPDATE with ER_NO_REFERENCED_ROW_2.
    if (SCHEMA.hasAssignedTo && Object.prototype.hasOwnProperty.call(req.body, 'assignedTo')) {
      const v = req.body.assignedTo;
      sql += `, assignedTo=?`;
      params.push((v === '' || v == null) ? null : Number(v));
    }

    // Referral Source — only touch when the request explicitly included it, so a
    // photo-only or partial edit never wipes an existing value. Trim; store NULL if empty.
    // Additional contacts — only touch when the request included the field,
    // so a photo-only or partial edit never wipes the saved list.
    if (Object.prototype.hasOwnProperty.call(req.body, 'extraContacts')) {
      sql += `, extraContacts=?`;
      params.push(normalizeExtraContacts(req.body.extraContacts));
    }

    if (Object.prototype.hasOwnProperty.call(req.body, 'referralSource')) {
      const rs = req.body.referralSource;
      sql += `, referralSource=?`;
      params.push((typeof rs === 'string' && rs.trim()) ? rs.trim() : null);
    }

    // customerId linking
    if (req.body.customerId !== undefined) {
      sql += `, customerId=?`;
      const cid = req.body.customerId;
      params.push(cid && Number.isFinite(Number(cid)) ? Number(cid) : null);
    } else if (customer) {
      // Auto-create customer if no customerId was explicitly provided
      try {
        const cust = await findOrCreateCustomer(customer, {
          billingAddress, phone: customerPhone, email: customerEmail,
        });
        sql += `, customerId=?`;
        params.push(cust.id);
      } catch (autoErr) {
        console.warn('[PUT /work-orders] Auto-create customer failed:', autoErr.message);
      }
    }

    sql += ` WHERE id=?`;
    params.push(wid);

    await db.execute(sql, params);
    await stampEstimateSentIfWaiting(wid, cStatus);
    await maybeLogApprovalNote(wid, existing.status, cStatus, req.user?.username || 'System');
    await stampStatusChangedAt(wid, existing.status, cStatus);

    // Tag this batch's photos only if the caller passed photoPhase. The web
    // AddWorkOrder uploads its creation photos through here one at a time with
    // photoPhase=before; ViewWorkOrder "Upload Photos" and the Field-tech-app
    // send nothing, so their photos stay general. Tagged after the UPDATE so a
    // failed write never leaves a tag behind.
    await recordPhotoPhase(wid, newPhotos, readPhotoPhase(req));

    // Sync legacy PO columns from work_order_pos if a PO was added
    if (newPoPdfFile && wantReplacePo) {
      await syncLegacyPoColumns(wid);
    }

    const [[updated]] = await db.execute('SELECT * FROM work_orders WHERE id = ?', [wid]);
    res.json({
      ...updated,
      status: displayStatusOrDefault(updated.status),
      // Present only when an identical signed document was already on this WO. The
      // request still succeeded from the client's point of view — that is the whole
      // point — but this says plainly that nothing new was stored.
      ...(suppressedDuplicates.length ? { duplicateSuppressed: suppressedDuplicates } : {}),
    });
  } catch (err) {
    console.error('Work-order edit error:', err.message, err.code, err.stack);
    const detail = err && err.code ? `${err.code}: ${err.message}` : (err?.message || 'Failed to update work order.');
    res.status(500).json({ error: detail });
  }
});

// NOTES
app.put('/work-orders/:id/notes', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    const wid = Number(req.params.id);
    const b = coerceBody(req);
    const notes = b.notes ?? b.note ?? b.text ?? b.message;

    if (notes == null || String(notes).trim() === '') {
      return res.status(400).json({ error: 'notes is required.' });
    }

    const [[wo]] = await db.execute('SELECT id FROM work_orders WHERE id = ?', [wid]);
    if (!wo) return res.status(404).json({ error: 'Not found.' });

    // Notes are now rows in work_order_notes (append semantics; the old TEXT blob
    // is a frozen backup and is not written here anymore).
    const who = req.user?.username || 'system';
    await appendWorkOrderNote(wid, String(notes), who);

    // Return the updated WO with notes re-attached from the table.
    const [rows] = await db.execute(
      workOrdersSelectSQL({ whereSql: 'WHERE w.id = ?', orderSql: '', limitSql: 'LIMIT 1' }),
      [wid]
    );
    const row = rows[0];
    if (row) {
      row.status = displayStatusOrDefault(row.status);
      await attachNotesToWorkOrders([row], { withRows: true });
    }
    res.json(row || { ok: true });
  } catch (err) {
    console.error('Work-order notes update error:', err);
    res.status(500).json({ error: 'Failed to update notes.' });
  }
});

// DELETE a single note row (verifies it belongs to this work order).
app.delete('/work-orders/:id/notes/:noteId', authenticate, requireNumericParam('id'), requireNumericParam('noteId'), async (req, res) => {
  try {
    const wid = Number(req.params.id);
    const noteId = Number(req.params.noteId);
    const [result] = await db.execute(
      'DELETE FROM work_order_notes WHERE id = ? AND workOrderId = ?',
      [noteId, wid]
    );
    if (!result.affectedRows) {
      return res.status(404).json({ error: 'Note not found on this work order.' });
    }
    res.json({ ok: true, deleted: noteId });
  } catch (err) {
    console.error('Delete note error:', err);
    res.status(500).json({ error: 'Failed to delete note.' });
  }
});

// STATUS
app.put('/work-orders/:id/status', authenticate, requireNumericParam('id'), async (req, res) => {
  const b = coerceBody(req);
  const incoming = b.status ?? b.value ?? b.newStatus ?? b.s ?? b.text;
  if (incoming == null || String(incoming).trim() === '') {
    return res.status(400).json({ error: 'status is required.' });
  }

  try {
    const c = canonStatus(incoming);
    if (!c) return res.status(400).json({ error: 'Invalid status value' });

    const [[prevRow]] = await db.execute('SELECT status FROM work_orders WHERE id = ?', [Number(req.params.id)]);
    await db.execute('UPDATE work_orders SET status = ? WHERE id = ?', [c, Number(req.params.id)]);
    await stampEstimateSentIfWaiting(Number(req.params.id), c);
    await maybeLogApprovalNote(Number(req.params.id), prevRow?.status, c, req.user?.username || 'System');
    await stampStatusChangedAt(Number(req.params.id), prevRow?.status, c);
    const [[updated]] = await db.execute('SELECT * FROM work_orders WHERE id = ?', [Number(req.params.id)]);
    if (!updated) return res.status(404).json({ error: 'Not found.' });

    res.json({ ...updated, status: displayStatusOrDefault(updated.status) });
  } catch (err) {
    console.error('Work-order status update error:', err);
    res.status(500).json({ error: 'Failed to update status.' });
  }
});

// ─── WORK ORDERS: DELETE (and optional file cleanup) ─────────────────────────

// Delete a file from S3 or local disk (best-effort, does not throw)
async function deleteStoredFileByKey(rawKey) {
  const key = normalizeStoredKey(rawKey);
  if (!key) return;

  // Safety: only allow deletes inside uploads/
  if (!key.toLowerCase().startsWith('uploads/')) return;

  // S3 mode
  if (S3_BUCKET) {
    try {
      await s3.deleteObject({ Bucket: S3_BUCKET, Key: key }).promise();
    } catch (e) {
      console.warn('⚠️ S3 deleteObject failed:', key, e?.message || e);
    }
    return;
  }

  // Local mode
  try {
    const uploadsDir = path.resolve(__dirname, 'uploads');
    const candidates = localCandidatesFromKey(key); // returns [rel1, base]
    for (const rel of candidates) {
      const p = path.resolve(uploadsDir, rel);
      if (p.startsWith(uploadsDir) && fs.existsSync(p)) {
        fs.unlinkSync(p);
        return;
      }
    }
  } catch (e) {
    console.warn('⚠️ Local file delete failed:', key, e?.message || e);
  }
}

// ─── PER-DAY SERVICE ORDER ──────────────────────────────────────────────────
// PUT /work-orders/day-order
//   body { date: 'YYYY-MM-DD', orderedIds: [12, 45, 7] }
// Writes serviceOrder = 1..N across those work orders, in the order given.
//
// Declared BEFORE nothing conflicting: every other /work-orders/* PUT has a
// second path segment (/edit, /status, /techs), so the single-segment
// "day-order" can't be swallowed by a :id route.
//
// Work orders scheduled that day but NOT in orderedIds are left alone rather
// than nulled — a client sending a filtered subset should never silently wipe
// the rest of the day's sequence. Unsequenced rows are NULL and sort last.
app.put('/work-orders/day-order', authenticate, async (req, res) => {
  const b = coerceBody(req);
  const date = String(b?.date || '').trim();
  const rawIds = Array.isArray(b?.orderedIds) ? b.orderedIds : [];
  const orderedIds = rawIds.map(Number).filter(Number.isFinite);

  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return res.status(400).json({ error: 'date must be YYYY-MM-DD.' });
  }
  if (!orderedIds.length || orderedIds.length !== rawIds.length) {
    return res.status(400).json({ error: 'orderedIds must be a non-empty array of numeric work order ids.' });
  }
  if (new Set(orderedIds).size !== orderedIds.length) {
    return res.status(400).json({ error: 'orderedIds contains duplicate ids.' });
  }

  let conn;
  try {
    conn = await db.getConnection();
    await conn.beginTransaction();

    // Every id must really be scheduled on that date. If not, the caller is
    // working from a stale list and would stamp a sequence onto the wrong day.
    const ph = orderedIds.map(() => '?').join(',');
    const [rows] = await conn.query(
      `SELECT id FROM work_orders WHERE id IN (${ph}) AND DATE(scheduledDate) = ?`,
      [...orderedIds, date]
    );
    const onDate = new Set(rows.map((r) => Number(r.id)));
    const strays = orderedIds.filter((id) => !onDate.has(id));
    if (strays.length) {
      await conn.rollback();
      return res.status(409).json({
        error: 'Some work orders are not scheduled on that date.',
        date,
        notOnDate: strays,
      });
    }

    for (let i = 0; i < orderedIds.length; i++) {
      await conn.execute('UPDATE work_orders SET serviceOrder = ? WHERE id = ?', [i + 1, orderedIds[i]]);
    }

    await conn.commit();

    // Return the authoritative day sequence so the client can re-render from
    // the server rather than trusting its optimistic local order.
    const [day] = await db.query(
      `SELECT id, serviceOrder, scheduledDate, customer, status
         FROM work_orders
        WHERE DATE(scheduledDate) = ?
        ORDER BY (serviceOrder IS NULL), serviceOrder ASC, scheduledDate ASC, id ASC`,
      [date]
    );
    console.log(`[day-order] ${date}: sequenced ${orderedIds.length} work order(s) -> ${orderedIds.join(',')}`);
    return res.json({ ok: true, date, count: orderedIds.length, day });
  } catch (err) {
    if (conn) { try { await conn.rollback(); } catch {} }
    console.error('Day-order update error:', err);
    return res.status(500).json({ error: 'Failed to save the day order.' });
  } finally {
    if (conn) { try { conn.release(); } catch {} }
  }
});

// DELETE /work-orders/:id
// Optional: pass ?deleteFiles=1 to also delete stored uploads linked to the work order
app.delete(
  '/work-orders/:id',
  authenticate,
  authorize('admin', 'dispatcher'),
  requireNumericParam('id'),
  async (req, res) => {
    const wid = Number(req.params.id);
    const deleteFiles = String(req.query.deleteFiles || '').trim() === '1';

    let conn;
    try {
      conn = await db.getConnection();
      await conn.beginTransaction();

      const [[row]] = await conn.execute('SELECT * FROM work_orders WHERE id = ? LIMIT 1', [wid]);
      if (!row) {
        await conn.rollback();
        return res.status(404).json({ error: 'Work order not found.' });
      }

      const [del] = await conn.execute('DELETE FROM work_orders WHERE id = ?', [wid]);
      if (!del.affectedRows) {
        await conn.rollback();
        return res.status(404).json({ error: 'Work order not found.' });
      }

      await conn.commit();

      // Best-effort file cleanup AFTER commit
      if (deleteFiles) {
        const keys = [];

        if (row.pdfPath) keys.push(row.pdfPath);
        if (row.estimatePdfPath) keys.push(row.estimatePdfPath);
        if (row.poPdfPath) keys.push(row.poPdfPath);

        if (row.photoPath) {
          const parts = String(row.photoPath).split(',').map(s => s.trim()).filter(Boolean);
          keys.push(...parts);
        }

        const uniqKeys = Array.from(new Set(keys.map(normalizeStoredKey).filter(Boolean)));
        await Promise.all(uniqKeys.map(k => deleteStoredFileByKey(k)));
      }

      return res.status(200).json({ ok: true, deletedId: wid, deletedFiles: deleteFiles });
    } catch (err) {
      try { if (conn) await conn.rollback(); } catch {}
      console.error('Work-order delete error:', err);
      return res.status(500).json({ error: 'Failed to delete work order.' });
    } finally {
      try { if (conn) conn.release(); } catch {}
    }
  }
);

// DELETE /work-orders/:id/attachments
// Removes a single attachment (photo/pdf) from the work order's photoPath list and deletes the file.
// Body: { key: "uploads/Photo-12345-2025-02-05-1703345678901.jpg" }
app.delete(
  '/work-orders/:id/attachments',
  authenticate,
  requireNumericParam('id'),
  async (req, res) => {
    const wid = Number(req.params.id);
    const key = String(req.body?.key || '').trim();

    if (!key) {
      return res.status(400).json({ error: 'Missing attachment key.' });
    }

    try {
      const [[existing]] = await db.execute('SELECT photoPath FROM work_orders WHERE id = ?', [wid]);
      if (!existing) return res.status(404).json({ error: 'Work order not found.' });

      const attachments = existing.photoPath
        ? existing.photoPath.split(',').filter(Boolean)
        : [];

      const normalizedKey = normalizeStoredKey(key);
      const updated = attachments.filter(
        (a) => normalizeStoredKey(a) !== normalizedKey
      );

      if (updated.length === attachments.length) {
        return res.status(404).json({ error: 'Attachment not found on this work order.' });
      }

      await db.execute('UPDATE work_orders SET photoPath = ? WHERE id = ?', [
        updated.join(','),
        wid,
      ]);

      // Drop any phase tag for this key so it can't outlive the photo
      await clearPhotoPhase(wid, key);

      // Best-effort file deletion
      await deleteStoredFileByKey(key);

      return res.json({ ok: true, remaining: updated.length });
    } catch (err) {
      console.error('Attachment delete error:', err);
      return res.status(500).json({ error: 'Failed to delete attachment.' });
    }
  }
);

// ─── WORK ORDER POs (multi-PO per work order) ──────────────────────────────

// GET /work-orders/:id/pos — list all POs for a work order
app.get('/work-orders/:id/pos', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    const wid = Number(req.params.id);
    const [rows] = await db.query(
      'SELECT * FROM work_order_pos WHERE workOrderId = ? ORDER BY createdAt ASC',
      [wid]
    );
    res.json(rows);
  } catch (err) {
    console.error('Work-order POs list error:', err);
    res.status(500).json({ error: 'Failed to fetch POs for this work order.' });
  }
});

// DELETE /work-orders/:id/pos/:poId — delete a specific PO
app.delete('/work-orders/:id/pos/:poId', authenticate, requireNumericParam('id'), requireNumericParam('poId'), async (req, res) => {
  try {
    const wid = Number(req.params.id);
    const poId = Number(req.params.poId);

    const [[row]] = await db.query(
      'SELECT * FROM work_order_pos WHERE id = ? AND workOrderId = ?',
      [poId, wid]
    );
    if (!row) return res.status(404).json({ error: 'PO not found on this work order.' });

    await db.query('DELETE FROM work_order_pos WHERE id = ?', [poId]);
    await syncLegacyPoColumns(wid);

    res.json({ ok: true });
  } catch (err) {
    console.error('Work-order PO delete error:', err);
    res.status(500).json({ error: 'Failed to delete PO.' });
  }
});

// PUT /work-orders/:id/pos/:poId/mark-picked-up — mark a specific PO as picked up
app.put('/work-orders/:id/pos/:poId/mark-picked-up', authenticate, requireNumericParam('id'), requireNumericParam('poId'), async (req, res) => {
  try {
    const wid = Number(req.params.id);
    const poId = Number(req.params.poId);

    const [[po]] = await db.query(
      'SELECT * FROM work_order_pos WHERE id = ? AND workOrderId = ?',
      [poId, wid]
    );
    if (!po) return res.status(404).json({ error: 'PO not found on this work order.' });

    await db.query('UPDATE work_order_pos SET poPickedUp = 1 WHERE id = ?', [poId]);

    // Append note to work order (now a row in work_order_notes)
    const who = req.user?.username || 'system';
    await appendWorkOrderNote(wid, `PO ${po.poNumber || '(no PO #)'}${po.poSupplier ? ` (${po.poSupplier})` : ''} marked PICKED UP.`, who);

    await syncLegacyPoColumns(wid);

    const [[updated]] = await db.query('SELECT * FROM work_order_pos WHERE id = ?', [poId]);
    res.json(updated);
  } catch (err) {
    console.error('Work-order PO mark-picked-up error:', err);
    res.status(500).json({ error: 'Failed to mark PO as picked up.' });
  }
});

// ─── FOLLOW-UP CALL LOG ───────────────────────────────────────────────────
// GET /work-orders/:id/followup-calls — all call log rows, newest first
app.get('/work-orders/:id/followup-calls', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    const wid = Number(req.params.id);
    const [rows] = await db.query(
      'SELECT id, workOrderId, calledBy, outcome, notes, calledAt FROM followup_calls WHERE workOrderId = ? ORDER BY calledAt DESC, id DESC',
      [wid]
    );
    res.json(rows);
  } catch (err) {
    console.error('Follow-up calls list error:', err);
    res.status(500).json({ error: 'Failed to fetch follow-up calls.' });
  }
});

// POST /work-orders/:id/followup-calls — log a new follow-up call attempt
app.post('/work-orders/:id/followup-calls', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    const wid = Number(req.params.id);
    const b = coerceBody(req);
    const outcome = String(b.outcome || '').trim();
    const notes = b.notes == null ? null : String(b.notes);
    if (!outcome) return res.status(400).json({ error: 'outcome is required.' });

    const calledBy = (req.user && req.user.username) ? req.user.username : null;
    const [result] = await db.query(
      'INSERT INTO followup_calls (workOrderId, calledBy, outcome, notes) VALUES (?, ?, ?, ?)',
      [wid, calledBy, outcome, notes]
    );
    const [[row]] = await db.query('SELECT id, workOrderId, calledBy, outcome, notes, calledAt FROM followup_calls WHERE id = ?', [result.insertId]);
    res.status(201).json(row);
  } catch (err) {
    console.error('Follow-up call create error:', err);
    res.status(500).json({ error: 'Failed to log follow-up call.' });
  }
});

// ─── WORK ORDER ESTIMATE PDFS (multiple uploaded estimate PDFs per WO) ─────

// GET /work-orders/:id/estimate-pdfs — list all uploaded estimate PDFs
// ─── SEND ESTIMATE TO CUSTOMER (review-before-send, CRM-sent via nodemailer) ──

function firstNameFrom(name) {
  const s = String(name || '').trim();
  if (!s) return '';
  // "Last, First" -> First ; otherwise first token
  if (s.includes(',')) return s.split(',')[1]?.trim().split(/\s+/)[0] || '';
  return s.split(/\s+/)[0] || '';
}

// GET /work-orders/:id/estimate-send/draft — prefilled compose data (no send)
app.get('/work-orders/:id/estimate-send/draft', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    const wid = Number(req.params.id);
    const [[wo]] = await db.query(
      `SELECT w.*, c.email AS custEmail2, c.name AS custName2, c.companyName AS custCompany2
         FROM work_orders w LEFT JOIN customers c ON w.customerId = c.id WHERE w.id = ?`,
      [wid]
    );
    if (!wo) return res.status(404).json({ error: 'Work order not found.' });

    const to = wo.customerEmail || wo.custEmail2 || '';
    const siteLabel = wo.siteLocation || wo.customer || '';
    const siteAddr = wo.siteAddress || wo.siteLocation || wo.billingAddress || '';
    const firstName = firstNameFrom(wo.customer || wo.custName2 || '') || 'there';

    const subject = `Your Estimate from First Class Glass & Mirror — ${siteLabel || 'your project'}`;
    const body =
`Hi ${firstName},

Thank you for the opportunity to provide an estimate for your project${siteAddr ? ` at ${siteAddr}` : ''}. Please find your estimate attached.

If you have any questions or would like to move forward, feel free to reach out anytime — we're happy to help.

Best regards,
First Class Glass & Mirror, Inc.
1513 Industrial Dr, Itasca, IL 60143
630-250-9777`;

    // Estimate PDFs on this WO
    const [estPdfs] = await db.query(
      'SELECT id, filename, originalName FROM work_order_estimate_pdfs WHERE workOrderId = ? ORDER BY uploadedAt ASC, id ASC',
      [wid]
    );
    const backendBase = `${req.headers['x-forwarded-proto'] || req.protocol || 'https'}://${req.get('host')}`;
    const fileUrl = (k) => `${backendBase}/files?key=${encodeURIComponent(k)}`;

    const estimatePdfs = estPdfs.map((p) => ({
      id: p.id,
      filename: p.originalName || (p.filename || '').split('/').pop() || 'estimate.pdf',
      url: fileUrl(p.filename),
    }));

    // Photos = comma-separated keys in work_orders.photoPath (exclude any PDFs)
    const photoKeys = String(wo.photoPath || '').split(',').map((s) => s.trim()).filter(Boolean)
      .filter((k) => !/\.pdf$/i.test(k));
    const photos = photoKeys.map((k, idx) => ({
      id: idx,
      key: k,
      filename: k.split('/').pop() || `photo_${idx}`,
      thumbnailUrl: fileUrl(k),
    }));

    // Sign-off document (resolver: residential contract, else pdfPath sign-off sheet)
    const signOff = await resolveSignOffDoc(wid, wo);
    const hasSignoff = signOff.hasDoc;

    res.json({
      to,
      subject,
      body,
      estimatePdfs,
      photos,
      hasSignoff,
      signoffName: hasSignoff ? signOff.name : null,
      signoffKind: signOff.kind, // 'contract' | 'sheet' — lets the composer label it
    });
  } catch (err) {
    console.error('Estimate-send draft error:', err);
    res.status(500).json({ error: 'Failed to build estimate email draft.' });
  }
});

// POST /work-orders/:id/estimate-send — send the (edited) estimate email
app.post('/work-orders/:id/estimate-send', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    const wid = Number(req.params.id);
    const b = coerceBody(req);

    const to = String(b.to || '').trim();
    const subject = String(b.subject || '').trim();
    const body = String(b.body || '');
    if (!to || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
      return res.status(400).json({ error: 'A valid recipient email is required.' });
    }
    if (!subject) return res.status(400).json({ error: 'Subject is required.' });

    const [[wo]] = await db.query('SELECT * FROM work_orders WHERE id = ?', [wid]);
    if (!wo) return res.status(404).json({ error: 'Work order not found.' });

    const estimatePdfIds = Array.isArray(b.estimatePdfIds) ? b.estimatePdfIds.map(Number).filter(Number.isFinite) : [];
    const photoIds = Array.isArray(b.photoIds) ? b.photoIds.map(Number).filter(Number.isFinite) : [];
    const includeSignoff = !!b.includeSignoff;
    const primaryEstId = estimatePdfIds.length ? estimatePdfIds[0] : null;

    // ── ATOMIC CLAIM (INSERT-as-lock) ────────────────────────────────────────
    // Insert the estimate_sends row FIRST, only if no row for this WO+recipient
    // exists in the last 30s. The NOT EXISTS check + INSERT are a single atomic
    // statement, so two concurrent requests (double-fire) can't both claim — the
    // loser gets affectedRows=0 and we skip its send. Mirrors the public_tokens
    // UPDATE-as-lock that fixed the earlier duplicate-notification bug.
    const [claim] = await db.query(
      `INSERT INTO estimate_sends (workOrderId, estimatePdfId, sentTo, sentBy, subject, body, attachmentCount)
       SELECT ?, ?, ?, ?, ?, ?, 0
       WHERE NOT EXISTS (
         SELECT 1 FROM estimate_sends WHERE workOrderId = ? AND sentTo = ? AND sentAt >= DATE_SUB(NOW(), INTERVAL 30 SECOND)
       )`,
      [wid, primaryEstId, to, req.user?.username || null, subject, body, wid, to]
    );
    if (!claim.affectedRows) {
      // A concurrent/duplicate send already claimed this WO+recipient — make the
      // double-fire harmless: don't send again, return the existing result.
      const [[existing]] = await db.query(
        'SELECT id, attachmentCount FROM estimate_sends WHERE workOrderId = ? AND sentTo = ? ORDER BY id DESC LIMIT 1',
        [wid, to]
      );
      console.log('[estimate-send] duplicate suppressed (atomic guard) for WO', wid, 'to', to);
      return res.json({ ok: true, sentTo: to, attachmentCount: existing?.attachmentCount ?? 0, deduped: true });
    }
    const sendRowId = claim.insertId;

    try {
      const attachments = [];

      // Estimate PDFs
      if (estimatePdfIds.length) {
        const [estRows] = await db.query(
          `SELECT id, filename, originalName FROM work_order_estimate_pdfs WHERE workOrderId = ? AND id IN (${estimatePdfIds.map(() => '?').join(',')})`,
          [wid, ...estimatePdfIds]
        );
        for (const r of estRows) {
          try {
            const a = await resolvePdfAttachment(r.filename);
            attachments.push({ filename: r.originalName || a.filename, content: a.buffer });
          } catch (e) { console.warn('[estimate-send] estimate attach failed:', r.filename, e.message); }
        }
      }

      // Sign-off document (resolver: residential contract, else pdfPath sign-off sheet)
      if (includeSignoff) {
        try {
          const signOff = await resolveSignOffDoc(wid, wo);
          if (signOff.key) {
            const a = await resolvePdfAttachment(signOff.key);
            attachments.push({ filename: signOff.name || a.filename, content: a.buffer });
          }
        } catch (e) { console.warn('[estimate-send] signoff attach failed:', e.message); }
      }

      // Photos (resolve selected indices against the WO's photoPath CSV, PDFs excluded)
      if (photoIds.length) {
        const photoKeys = String(wo.photoPath || '').split(',').map((s) => s.trim()).filter(Boolean)
          .filter((k) => !/\.pdf$/i.test(k));
        for (const idx of photoIds) {
          const key = photoKeys[idx];
          if (!key) continue;
          try {
            const a = await resolvePdfAttachment(key);
            attachments.push({ filename: a.filename, content: a.buffer });
          } catch (e) { console.warn('[estimate-send] photo attach failed:', key, e.message); }
        }
      }

      // Accept/Decline response token (one per WO+estimate). DELETE-before-INSERT.
      const respToken = generatePublicToken();
      // The response page is a React route on the Amplify FRONTEND (not the backend),
      // so use the frontend base. getAppPublicUrl falls back to the request host
      // (the backend), which would break the customer link — so don't use it here.
      const appUrl = (process.env.FRONTEND_PUBLIC_URL || 'https://main.d2c3mwinxmekdi.amplifyapp.com').replace(/\/$/, '');
      const respUrl = `${appUrl}/estimate-response/${respToken}`;
      const acceptUrl = `${respUrl}?action=accept`;
      const declineUrl = `${respUrl}?action=decline`;

      // Send via existing transport (branded HTML, matches other CRM emails)
      const { transport, settings } = await createEmailTransport();
      const html = `
        <div style="max-width:600px;margin:0 auto;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif">
          <div style="background:white;padding:30px 20px;text-align:center;border-bottom:3px solid #1b5e20;border-radius:12px 12px 0 0">
            <div style="color:#1b5e20;font-size:20px;font-weight:700;letter-spacing:2px;text-transform:uppercase">ESTIMATE</div>
          </div>
          <div style="background:white;padding:30px;border:1px solid #e0e0e0;border-top:none;border-radius:0 0 12px 12px">
            ${String(body).replace(/\n/g, '<br>')}
            <div style="text-align:center;margin:28px 0 8px">
              <a href="${acceptUrl}" style="display:inline-block;padding:14px 30px;margin:6px;background:#16a34a;color:#fff;text-decoration:none;border-radius:8px;font-size:16px;font-weight:700">✓ Accept Estimate</a>
              <a href="${declineUrl}" style="display:inline-block;padding:14px 30px;margin:6px;background:#dc2626;color:#fff;text-decoration:none;border-radius:8px;font-size:16px;font-weight:700">✕ Decline Estimate</a>
            </div>
            <p style="text-align:center;font-size:12px;color:#999;margin-top:8px">Or review and respond here: <a href="${respUrl}">${respUrl}</a></p>
          </div>
          <div style="text-align:center;padding:16px;color:#999;font-size:11px">First Class Glass &amp; Mirror, Inc. | 1513 Industrial Drive, Itasca, IL 60143 | 630-250-9777</div>
        </div>`;
      const textBody = `${body}\n\nAccept this estimate: ${acceptUrl}\nDecline this estimate: ${declineUrl}\n\nOr review here: ${respUrl}`;

      console.log('[estimate-send] sending ONE email -> to:', to, '| WO:', wid, '| attachments:', attachments.length);
      await transport.sendMail({
        from: `"${settings.senderName || 'First Class Glass'}" <${settings.senderEmail}>`,
        replyTo: settings.replyTo || settings.senderEmail,
        to,
        subject,
        text: textBody,
        html,
        attachments,
      });

      // Persist the response token only after a successful send (DELETE-before-INSERT)
      const tokenExpiry = new Date(Date.now() + 60 * 24 * 60 * 60 * 1000); // 60 days
      await db.query(
        "DELETE FROM public_tokens WHERE type='estimate_response' AND workOrderId=? AND (estimatePdfId <=> ?) AND usedAt IS NULL",
        [wid, primaryEstId]
      );
      await db.query(
        "INSERT INTO public_tokens (token, type, workOrderId, estimatePdfId, recipientEmail, expiresAt) VALUES (?, 'estimate_response', ?, ?, ?, ?)",
        [respToken, wid, primaryEstId, to, tokenExpiry]
      );

      // Finalize the claimed estimate_sends row with the real attachment count
      await db.query('UPDATE estimate_sends SET attachmentCount = ? WHERE id = ?', [attachments.length, sendRowId]);

      // Start the follow-up clock once (preserve original if re-sent)
      await db.query(
        'UPDATE work_orders SET estimateSentAt = NOW(), updatedAt = NOW() WHERE id = ? AND estimateSentAt IS NULL',
        [wid]
      );
      // Persist the typed email if the WO had none
      if (!wo.customerEmail) {
        await db.query('UPDATE work_orders SET customerEmail = ? WHERE id = ? AND (customerEmail IS NULL OR customerEmail = "")', [to, wid]);
      }

      res.json({ ok: true, sentTo: to, attachmentCount: attachments.length, respondUrl: respUrl });
    } catch (sendErr) {
      // Send failed — release the claim so a retry can proceed.
      await db.query('DELETE FROM estimate_sends WHERE id = ?', [sendRowId]).catch(() => {});
      throw sendErr;
    }
  } catch (err) {
    console.error('Estimate-send error:', err);
    res.status(500).json({ error: err.message || 'Failed to send estimate.' });
  }
});

// GET /work-orders/:id/estimate-sends — send history (for "Sent to X on DATE" on cards)
app.get('/work-orders/:id/estimate-sends', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    const [rows] = await db.query(
      'SELECT id, workOrderId, estimatePdfId, sentTo, sentBy, attachmentCount, sentAt FROM estimate_sends WHERE workOrderId = ? ORDER BY sentAt DESC, id DESC',
      [Number(req.params.id)]
    );
    res.json(rows);
  } catch (err) {
    console.error('Estimate-sends list error:', err);
    res.status(500).json({ error: 'Failed to fetch estimate send history.' });
  }
});

// ─── SEND INVOICE TO CUSTOMER (mirrors estimate-send; CRM-sent, no pay link) ──

// GET /work-orders/:id/invoice-send/draft — prefilled compose data (no send)
app.get('/work-orders/:id/invoice-send/draft', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    const wid = Number(req.params.id);
    const [[wo]] = await db.query(
      `SELECT w.*, c.email AS custEmail2, c.name AS custName2, c.companyName AS custCompany2
         FROM work_orders w LEFT JOIN customers c ON w.customerId = c.id WHERE w.id = ?`,
      [wid]
    );
    if (!wo) return res.status(404).json({ error: 'Work order not found.' });

    const to = wo.customerEmail || wo.custEmail2 || '';
    const siteLabel = wo.siteLocation || wo.customer || '';
    const siteAddr = wo.siteAddress || wo.siteLocation || wo.billingAddress || '';
    const firstName = firstNameFrom(wo.customer || wo.custName2 || '') || 'there';

    const subject = `Invoice from First Class Glass & Mirror — ${siteLabel || 'your project'}`;
    const body =
`Hi ${firstName},

Thank you for your business. Please find your invoice attached for the work completed${siteAddr ? ` at ${siteAddr}` : ''}.

Payment is due within 30 days of the invoice date. Please let us know if you would like to use a credit card for this payment, and we'll send you a secure payment link.

If you have any questions, feel free to reach out anytime.

Best regards,
First Class Glass & Mirror, Inc.
1513 Industrial Dr, Itasca, IL 60143
630-250-9777`;

    // Invoice PDFs on this WO (CRM-generated or uploaded QB invoices — those with a stored PDF)
    const [invRows] = await db.query(
      "SELECT id, invoiceNumber, qbDocNumber, total, pdfPath FROM invoices WHERE workOrderId = ? AND pdfPath IS NOT NULL AND pdfPath <> '' ORDER BY id DESC",
      [wid]
    );
    const backendBase = `${req.headers['x-forwarded-proto'] || req.protocol || 'https'}://${req.get('host')}`;
    const fileUrl = (k) => `${backendBase}/files?key=${encodeURIComponent(k)}`;
    const invoicePdfs = invRows.map((p) => ({
      id: p.id,
      number: p.qbDocNumber || p.invoiceNumber || String(p.id),
      amount: Number(p.total) || 0,
      filename: `Invoice #${p.qbDocNumber || p.invoiceNumber || p.id}`,
      url: fileUrl(p.pdfPath),
    }));

    // Photos = comma-separated keys in work_orders.photoPath (exclude PDFs)
    const photoKeys = String(wo.photoPath || '').split(',').map((s) => s.trim()).filter(Boolean)
      .filter((k) => !/\.pdf$/i.test(k));
    const photos = photoKeys.map((k, idx) => ({
      id: idx, key: k, filename: k.split('/').pop() || `photo_${idx}`, thumbnailUrl: fileUrl(k),
    }));

    const signOff = await resolveSignOffDoc(wid, wo);
    const hasSignoff = signOff.hasDoc;

    res.json({
      to, subject, body, invoicePdfs, photos, hasSignoff,
      // Ingredients so the composer can rebuild the subject/body when MULTIPLE invoices are selected.
      firstName, siteLabel, siteAddr,
      signoffName: hasSignoff ? signOff.name : null,
      signoffKind: signOff.kind,
    });
  } catch (err) {
    console.error('Invoice-send draft error:', err);
    res.status(500).json({ error: 'Failed to build invoice email draft.' });
  }
});

// POST /work-orders/:id/invoice-send — send the (edited) invoice email
app.post('/work-orders/:id/invoice-send', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    const wid = Number(req.params.id);
    const b = coerceBody(req);

    const to = String(b.to || '').trim();
    const subject = String(b.subject || '').trim();
    const body = String(b.body || '');
    if (!to || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
      return res.status(400).json({ error: 'A valid recipient email is required.' });
    }
    if (!subject) return res.status(400).json({ error: 'Subject is required.' });

    const [[wo]] = await db.query('SELECT * FROM work_orders WHERE id = ?', [wid]);
    if (!wo) return res.status(404).json({ error: 'Work order not found.' });

    const invoicePdfIds = Array.isArray(b.invoicePdfIds) ? b.invoicePdfIds.map(Number).filter(Number.isFinite) : [];
    const photoIds = Array.isArray(b.photoIds) ? b.photoIds.map(Number).filter(Number.isFinite) : [];
    const includeSignoff = !!b.includeSignoff;
    const primaryInvId = invoicePdfIds.length ? invoicePdfIds[0] : null;

    // ── ATOMIC CLAIM (INSERT-as-lock) — same single-send guard as estimate-send ──
    const [claim] = await db.query(
      `INSERT INTO invoice_sends (workOrderId, invoiceId, sentTo, sentBy, subject, body, attachmentCount)
       SELECT ?, ?, ?, ?, ?, ?, 0
       WHERE NOT EXISTS (
         SELECT 1 FROM invoice_sends WHERE workOrderId = ? AND sentTo = ? AND sentAt >= DATE_SUB(NOW(), INTERVAL 30 SECOND)
       )`,
      [wid, primaryInvId, to, req.user?.username || null, subject, body, wid, to]
    );
    if (!claim.affectedRows) {
      const [[existing]] = await db.query(
        'SELECT id, attachmentCount FROM invoice_sends WHERE workOrderId = ? AND sentTo = ? ORDER BY id DESC LIMIT 1',
        [wid, to]
      );
      console.log('[invoice-send] duplicate suppressed (atomic guard) for WO', wid, 'to', to);
      return res.json({ ok: true, sentTo: to, attachmentCount: existing?.attachmentCount ?? 0, deduped: true });
    }
    const sendRowId = claim.insertId;

    try {
      const attachments = [];

      // Invoice PDFs (validate they belong to this WO)
      if (invoicePdfIds.length) {
        const [invRows] = await db.query(
          `SELECT id, invoiceNumber, qbDocNumber, pdfPath FROM invoices WHERE workOrderId = ? AND id IN (${invoicePdfIds.map(() => '?').join(',')})`,
          [wid, ...invoicePdfIds]
        );
        for (const r of invRows) {
          if (!r.pdfPath) continue;
          try {
            const a = await resolvePdfAttachment(r.pdfPath);
            attachments.push({ filename: `Invoice_${r.invoiceNumber || r.qbDocNumber || r.id}.pdf`, content: a.buffer });
          } catch (e) { console.warn('[invoice-send] invoice attach failed:', r.pdfPath, e.message); }
        }
      }

      // Sign-off document (resolver: residential contract, else pdfPath sign-off sheet)
      if (includeSignoff) {
        try {
          const signOff = await resolveSignOffDoc(wid, wo);
          if (signOff.key) {
            const a = await resolvePdfAttachment(signOff.key);
            attachments.push({ filename: signOff.name || a.filename, content: a.buffer });
          }
        } catch (e) { console.warn('[invoice-send] signoff attach failed:', e.message); }
      }

      // Photos (resolve selected indices against the WO's photoPath CSV, PDFs excluded)
      if (photoIds.length) {
        const photoKeys = String(wo.photoPath || '').split(',').map((s) => s.trim()).filter(Boolean)
          .filter((k) => !/\.pdf$/i.test(k));
        for (const idx of photoIds) {
          const key = photoKeys[idx];
          if (!key) continue;
          try {
            const a = await resolvePdfAttachment(key);
            attachments.push({ filename: a.filename, content: a.buffer });
          } catch (e) { console.warn('[invoice-send] photo attach failed:', key, e.message); }
        }
      }

      // Send via existing transport (branded HTML; no pay link — credit-card handled manually)
      const { transport, settings } = await createEmailTransport();
      const html = `
        <div style="max-width:600px;margin:0 auto;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif">
          <div style="background:white;padding:30px 20px;text-align:center;border-bottom:3px solid #1b5e20;border-radius:12px 12px 0 0">
            <div style="color:#1b5e20;font-size:20px;font-weight:700;letter-spacing:2px;text-transform:uppercase">INVOICE</div>
          </div>
          <div style="background:white;padding:30px;border:1px solid #e0e0e0;border-top:none;border-radius:0 0 12px 12px">
            ${String(body).replace(/\n/g, '<br>')}
          </div>
          <div style="text-align:center;padding:16px;color:#999;font-size:11px">First Class Glass &amp; Mirror, Inc. | 1513 Industrial Drive, Itasca, IL 60143 | 630-250-9777</div>
        </div>`;

      console.log('[invoice-send] sending ONE email -> to:', to, '| WO:', wid, '| attachments:', attachments.length);
      await transport.sendMail({
        from: `"${settings.senderName || 'First Class Glass'}" <${settings.senderEmail}>`,
        replyTo: settings.replyTo || settings.senderEmail,
        to, subject, text: body, html, attachments,
      });

      // Finalize the claimed row with the real attachment count
      await db.query('UPDATE invoice_sends SET attachmentCount = ? WHERE id = ?', [attachments.length, sendRowId]);

      // Log ONE invoice_sends row PER invoice included in this email. The atomic claim
      // above already created the row for the primary invoice; add rows for the rest so
      // every sent invoice's card shows its "✉ Sent to X" badge (the card history read
      // matches invoice_sends.invoiceId === invoice.id).
      const extraInvIds = invoicePdfIds.filter((iid) => iid !== primaryInvId);
      if (extraInvIds.length) {
        const placeholders = extraInvIds.map(() => '(?, ?, ?, ?, ?, ?, ?)').join(', ');
        const extraParams = [];
        for (const iid of extraInvIds) extraParams.push(wid, iid, to, req.user?.username || null, subject, body, attachments.length);
        await db.query(
          `INSERT INTO invoice_sends (workOrderId, invoiceId, sentTo, sentBy, subject, body, attachmentCount) VALUES ${placeholders}`,
          extraParams
        );
      }

      // Start the collections clock once (preserve original on re-send) + mark Sent if unset
      if (invoicePdfIds.length) {
        await db.query(
          `UPDATE invoices
              SET invoiceSentAt = COALESCE(invoiceSentAt, NOW()),
                  status = CASE WHEN status IS NULL OR status = '' OR status = 'Draft' THEN 'Sent' ELSE status END,
                  updatedAt = NOW()
            WHERE workOrderId = ? AND id IN (${invoicePdfIds.map(() => '?').join(',')})`,
          [wid, ...invoicePdfIds]
        );
      }
      // Persist the typed email if the WO had none
      if (!wo.customerEmail) {
        await db.query('UPDATE work_orders SET customerEmail = ? WHERE id = ? AND (customerEmail IS NULL OR customerEmail = "")', [to, wid]);
      }

      res.json({ ok: true, sentTo: to, attachmentCount: attachments.length });
    } catch (sendErr) {
      await db.query('DELETE FROM invoice_sends WHERE id = ?', [sendRowId]).catch(() => {});
      throw sendErr;
    }
  } catch (err) {
    console.error('Invoice-send error:', err);
    res.status(500).json({ error: err.message || 'Failed to send invoice.' });
  }
});

// GET /work-orders/:id/invoice-payments — every payment across this WO's invoices,
// in one call, so the invoice cards can each render their own history line without
// N round-trips. Keyed by invoiceId on the client; the multi-invoice model holds
// because each payment carries the single invoice it was applied to.
app.get('/work-orders/:id/invoice-payments', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    const [rows] = await db.query(
      `SELECT p.* FROM payments_v2 p
         JOIN invoices i ON i.id = p.invoiceId
        WHERE i.workOrderId = ?
        ORDER BY p.invoiceId ASC, p.paymentDate ASC, p.id ASC`,
      [req.params.id]
    );
    res.json(rows);
  } catch (err) {
    console.error('Error fetching work order payments:', err);
    res.status(500).json({ error: 'Failed to fetch payments.' });
  }
});

// GET /work-orders/:id/invoice-sends — send history (for "Sent to X on DATE" on cards)
app.get('/work-orders/:id/invoice-sends', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    const [rows] = await db.query(
      'SELECT id, workOrderId, invoiceId, sentTo, sentBy, attachmentCount, sentAt FROM invoice_sends WHERE workOrderId = ? ORDER BY sentAt DESC, id DESC',
      [Number(req.params.id)]
    );
    res.json(rows);
  } catch (err) {
    console.error('Invoice-sends list error:', err);
    res.status(500).json({ error: 'Failed to fetch invoice send history.' });
  }
});

app.get('/work-orders/:id/estimate-pdfs', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    const wid = Number(req.params.id);
    const [rows] = await db.query(
      'SELECT id, workOrderId, filename, originalName, status, qbDocNumber, amount, docDate, uploadedAt FROM work_order_estimate_pdfs WHERE workOrderId = ? ORDER BY uploadedAt ASC, id ASC',
      [wid]
    );
    res.json(rows);
  } catch (err) {
    console.error('Estimate PDFs list error:', err);
    res.status(500).json({ error: 'Failed to fetch estimate PDFs for this work order.' });
  }
});

// POST /work-orders/:id/estimate-pdfs — upload a new estimate PDF (adds, does not replace)
app.post(
  '/work-orders/:id/estimate-pdfs',
  authenticate,
  requireNumericParam('id'),
  withMulter(upload.any()),
  async (req, res) => {
    try {
      const wid = Number(req.params.id);

      const [[wo]] = await db.query('SELECT id FROM work_orders WHERE id = ?', [wid]);
      if (!wo) return res.status(404).json({ error: 'Work order not found.' });

      const files = Array.isArray(req.files) ? req.files : [];
      const pdfFile = files.find((f) => isPdf(f));
      if (!pdfFile) return res.status(400).json({ error: 'Please upload a PDF file.' });

      const key = fileKey(pdfFile);
      const originalName = pdfFile.originalname || '';

      // Optional QuickBooks metadata captured alongside the estimate PDF
      const body = coerceBody(req);
      const qbDocNumber = body.qbDocNumber ? String(body.qbDocNumber).trim() : null;
      const amount = body.amount !== undefined && body.amount !== '' && Number.isFinite(Number(body.amount)) ? Number(body.amount) : null;
      const docDate = body.docDate && /^\d{4}-\d{2}-\d{2}/.test(String(body.docDate)) ? String(body.docDate).slice(0, 10) : null;
      const allowedStatus = ['Pending', 'Approved', 'Declined'];
      const status = allowedStatus.includes(String(body.status || '').trim()) ? String(body.status).trim() : 'Pending';

      const [result] = await db.query(
        'INSERT INTO work_order_estimate_pdfs (workOrderId, filename, originalName, status, qbDocNumber, amount, docDate) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [wid, key, originalName, status, qbDocNumber, amount, docDate]
      );

      const [[row]] = await db.query(
        'SELECT id, workOrderId, filename, originalName, status, qbDocNumber, amount, docDate, uploadedAt FROM work_order_estimate_pdfs WHERE id = ?',
        [result.insertId]
      );
      res.status(201).json(row);
    } catch (err) {
      console.error('Estimate PDF upload error:', err);
      res.status(500).json({ error: 'Failed to upload estimate PDF.' });
    }
  }
);

// DELETE /work-orders/:id/estimate-pdfs/:pdfId — remove one estimate PDF
app.delete(
  '/work-orders/:id/estimate-pdfs/:pdfId',
  authenticate,
  requireNumericParam('id'),
  requireNumericParam('pdfId'),
  async (req, res) => {
    try {
      const wid = Number(req.params.id);
      const pdfId = Number(req.params.pdfId);

      const [[row]] = await db.query(
        'SELECT * FROM work_order_estimate_pdfs WHERE id = ? AND workOrderId = ?',
        [pdfId, wid]
      );
      if (!row) return res.status(404).json({ error: 'Estimate PDF not found on this work order.' });

      await db.query('DELETE FROM work_order_estimate_pdfs WHERE id = ?', [pdfId]);

      if (row.filename) {
        await deleteStoredFileByKey(row.filename);
      }

      res.json({ ok: true });
    } catch (err) {
      console.error('Estimate PDF delete error:', err);
      res.status(500).json({ error: 'Failed to delete estimate PDF.' });
    }
  }
);

// PUT /work-orders/:id/estimate-pdfs/:pdfId/status — update approval status
app.put(
  '/work-orders/:id/estimate-pdfs/:pdfId/status',
  authenticate,
  requireNumericParam('id'),
  requireNumericParam('pdfId'),
  async (req, res) => {
    try {
      const wid = Number(req.params.id);
      const pdfId = Number(req.params.pdfId);
      const allowed = ['Pending', 'Approved', 'Declined'];
      const status = String(req.body?.status || '').trim();
      if (!allowed.includes(status)) {
        return res.status(400).json({ error: `Status must be one of: ${allowed.join(', ')}` });
      }

      const [result] = await db.query(
        'UPDATE work_order_estimate_pdfs SET status = ? WHERE id = ? AND workOrderId = ?',
        [status, pdfId, wid]
      );
      if (!result || result.affectedRows === 0) {
        return res.status(404).json({ error: 'Estimate PDF not found on this work order.' });
      }
      res.json({ success: true, status });
    } catch (err) {
      console.error('Estimate PDF status update error:', err);
      res.status(500).json({ error: 'Failed to update estimate PDF status.' });
    }
  }
);

// ─── INVOICE PDF UPLOAD (QuickBooks invoice captured as a real invoice row) ──
// Mirrors the estimate-PDF upload: attach a QBO-exported invoice PDF + metadata.
// Creates a row in the existing `invoices` table (distinguished by qbDocNumber).

// POST /work-orders/:id/invoices/upload — create an invoice from a QB PDF + fields
app.post(
  '/work-orders/:id/invoices/upload',
  authenticate,
  requireNumericParam('id'),
  withMulter(upload.any()),
  async (req, res) => {
    try {
      const wid = Number(req.params.id);
      const [[wo]] = await db.query('SELECT id, customerId, customer, billingAddress FROM work_orders WHERE id = ?', [wid]);
      if (!wo) return res.status(404).json({ error: 'Work order not found.' });

      const body = coerceBody(req);
      const files = Array.isArray(req.files) ? req.files : [];
      const pdfFile = files.find((f) => isPdf(f));
      const pdfPath = pdfFile ? fileKey(pdfFile) : null;

      // Resolve a customerId (NOT NULL on invoices): WO link, else find/create by name.
      let customerId = wo.customerId || null;
      if (!customerId && wo.customer) {
        try {
          const cust = await findOrCreateCustomer(wo.customer, { billingAddress: wo.billingAddress });
          customerId = cust.id;
        } catch (e) {
          console.warn('[invoice upload] customer resolve failed:', e.message);
        }
      }
      if (!customerId) return res.status(400).json({ error: 'Could not resolve a customer for this work order.' });

      const qbDocNumber = body.qbDocNumber ? String(body.qbDocNumber).trim() : '';
      const invoiceNumber = qbDocNumber || (await getNextInvoiceNumber());
      const total = body.amount !== undefined && body.amount !== '' && Number.isFinite(Number(body.amount)) ? Number(body.amount) : 0;
      const amountPaid = body.amountPaid !== undefined && body.amountPaid !== '' && Number.isFinite(Number(body.amountPaid)) ? Number(body.amountPaid) : 0;
      const allowedStatus = ['Sent', 'Partial', 'Paid'];
      const status = allowedStatus.includes(String(body.status || '').trim()) ? String(body.status).trim() : 'Sent';
      const docDate = body.docDate && /^\d{4}-\d{2}-\d{2}/.test(String(body.docDate)) ? String(body.docDate).slice(0, 10) : null;
      const issueDate = docDate || new Date().toISOString().split('T')[0];
      const balanceDue = Math.max(0, total - amountPaid);
      const termsDays = (body.termsDays != null && body.termsDays !== '' && Number.isFinite(Number(body.termsDays))) ? Number(body.termsDays) : null;
      const dueDate = computeDueDate(issueDate, termsDays, body.dueDate);

      const [result] = await db.query(
        `INSERT INTO invoices
           (invoiceNumber, customerId, workOrderId, status, issueDate, dueDate, termsDays, docDate, qbDocNumber,
            subtotal, total, amountPaid, balanceDue, pdfPath, notes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [invoiceNumber, customerId, wid, status, issueDate, dueDate, termsDays, docDate, qbDocNumber || null,
         total, total, amountPaid, balanceDue, pdfPath, body.notes || null]
      );

      const [[row]] = await db.query('SELECT * FROM invoices WHERE id = ?', [result.insertId]);
      res.status(201).json(row);
    } catch (err) {
      console.error('Invoice upload error:', err);
      res.status(500).json({ error: 'Failed to upload invoice.' });
    }
  }
);

// PUT /work-orders/:id/invoices/:invId/qb — edit captured QB invoice fields
app.put(
  '/work-orders/:id/invoices/:invId/qb',
  authenticate,
  requireNumericParam('id'),
  requireNumericParam('invId'),
  async (req, res) => {
    try {
      const wid = Number(req.params.id);
      const invId = Number(req.params.invId);
      const [[inv]] = await db.query('SELECT * FROM invoices WHERE id = ? AND workOrderId = ?', [invId, wid]);
      if (!inv) return res.status(404).json({ error: 'Invoice not found on this work order.' });

      const b = coerceBody(req);
      const sets = [];
      const params = [];
      if (b.qbDocNumber !== undefined) { sets.push('qbDocNumber=?', 'invoiceNumber=?'); const v = String(b.qbDocNumber).trim() || null; params.push(v, v || inv.invoiceNumber); }
      let effIssueDate = inv.issueDate; // track for dueDate recompute
      if (b.docDate !== undefined) { const d = /^\d{4}-\d{2}-\d{2}/.test(String(b.docDate || '')) ? String(b.docDate).slice(0,10) : null; sets.push('docDate=?', 'issueDate=?'); params.push(d, d || inv.issueDate); effIssueDate = d || inv.issueDate; }
      if (b.status !== undefined) {
        const allowed = ['Sent', 'Partial', 'Paid', 'Draft', 'Overdue', 'Void'];
        const s = allowed.includes(String(b.status).trim()) ? String(b.status).trim() : inv.status;
        sets.push('status=?'); params.push(s);
      }
      // total / amountPaid -> recompute balanceDue
      const newTotal = b.amount !== undefined && b.amount !== '' ? Number(b.amount) : Number(inv.total) || 0;
      const newPaid = b.amountPaid !== undefined && b.amountPaid !== '' ? Number(b.amountPaid) : Number(inv.amountPaid) || 0;
      if (b.amount !== undefined) { sets.push('total=?', 'subtotal=?'); params.push(newTotal, newTotal); }
      if (b.amountPaid !== undefined) { sets.push('amountPaid=?'); params.push(newPaid); }
      if (b.amount !== undefined || b.amountPaid !== undefined) { sets.push('balanceDue=?'); params.push(Math.max(0, newTotal - newPaid)); }
      if (b.notes !== undefined) { sets.push('notes=?'); params.push(b.notes == null ? null : String(b.notes)); }

      // Payment terms: store termsDays and/or an explicit dueDate; recompute due date otherwise.
      let effTermsDays = inv.termsDays;
      if (b.termsDays !== undefined) {
        effTermsDays = (b.termsDays === '' || b.termsDays == null) ? null : Number(b.termsDays);
        sets.push('termsDays=?'); params.push(effTermsDays);
      }
      if (b.dueDate !== undefined && b.dueDate) {
        const dd = /^\d{4}-\d{2}-\d{2}/.test(String(b.dueDate)) ? String(b.dueDate).slice(0, 10) : null;
        if (dd) { sets.push('dueDate=?'); params.push(dd); }
      } else if (b.docDate !== undefined || b.termsDays !== undefined) {
        const newDue = computeDueDate(effIssueDate, effTermsDays, null, inv.createdAt);
        if (newDue) { sets.push('dueDate=?'); params.push(newDue); }
      }

      if (!sets.length) return res.json(inv);
      sets.push('updatedAt=NOW()');
      params.push(invId, wid);
      await db.query(`UPDATE invoices SET ${sets.join(', ')} WHERE id = ? AND workOrderId = ?`, params);

      const [[row]] = await db.query('SELECT * FROM invoices WHERE id = ?', [invId]);
      res.json(row);
    } catch (err) {
      console.error('Invoice QB update error:', err);
      res.status(500).json({ error: 'Failed to update invoice.' });
    }
  }
);

// DELETE /work-orders/:id/invoices/:invId — remove invoice + stored PDF
app.delete(
  '/work-orders/:id/invoices/:invId',
  authenticate,
  requireNumericParam('id'),
  requireNumericParam('invId'),
  async (req, res) => {
    try {
      const wid = Number(req.params.id);
      const invId = Number(req.params.invId);
      const [[inv]] = await db.query('SELECT * FROM invoices WHERE id = ? AND workOrderId = ?', [invId, wid]);
      if (!inv) return res.status(404).json({ error: 'Invoice not found on this work order.' });

      await db.query('DELETE FROM invoices WHERE id = ?', [invId]);
      if (inv.pdfPath) await deleteStoredFileByKey(inv.pdfPath);
      res.json({ ok: true });
    } catch (err) {
      console.error('Invoice delete error:', err);
      res.status(500).json({ error: 'Failed to delete invoice.' });
    }
  }
);

// ─── QUICKBOOKS DOCUMENTS (read-only capture of QBO-exported invoices/estimates) ──
// QuickBooks Desktop stays the source of truth. We only capture the PDF + key
// fields (doc number / amount / date / status / amount paid) as searchable CRM data.

const QB_DOC_TYPES = ['Invoice', 'Estimate'];
const QB_ESTIMATE_STATUSES = ['Sent', 'Approved', 'Declined'];
const QB_INVOICE_STATUSES = ['Sent', 'Partial', 'Paid'];

function normalizeQbFields(body, existing = {}) {
  const out = {};
  const b = body || {};

  if (b.docType !== undefined) {
    const t = String(b.docType).trim();
    out.docType = QB_DOC_TYPES.find((x) => x.toLowerCase() === t.toLowerCase()) || null;
  }
  if (b.qbDocNumber !== undefined) {
    out.qbDocNumber = String(b.qbDocNumber).trim() || null;
  }
  if (b.amount !== undefined) {
    const n = Number(b.amount);
    out.amount = Number.isFinite(n) ? n : null;
  }
  if (b.amountPaid !== undefined) {
    const n = Number(b.amountPaid);
    out.amountPaid = Number.isFinite(n) ? n : 0;
  }
  if (b.docDate !== undefined) {
    const d = String(b.docDate).trim();
    out.docDate = /^\d{4}-\d{2}-\d{2}/.test(d) ? d.slice(0, 10) : null;
  }
  if (b.notes !== undefined) {
    out.notes = b.notes == null ? null : String(b.notes);
  }
  if (b.status !== undefined) {
    const s = String(b.status).trim();
    const docType = out.docType || existing.docType;
    const allowed = docType === 'Estimate' ? QB_ESTIMATE_STATUSES : QB_INVOICE_STATUSES;
    out.status = allowed.find((x) => x.toLowerCase() === s.toLowerCase()) || s || null;
  }
  return out;
}

// GET /work-orders/:id/qb-documents — list all QB docs for a WO
app.get('/work-orders/:id/qb-documents', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    const wid = Number(req.params.id);
    const [rows] = await db.query(
      'SELECT id, workOrderId, docType, qbDocNumber, amount, docDate, status, amountPaid, pdfPath, notes, createdAt FROM qb_documents WHERE workOrderId = ? ORDER BY docDate DESC, id DESC',
      [wid]
    );
    res.json(rows);
  } catch (err) {
    console.error('QB documents list error:', err);
    res.status(500).json({ error: 'Failed to fetch QuickBooks documents.' });
  }
});

// POST /work-orders/:id/qb-documents — attach a QB invoice/estimate PDF + capture fields
app.post(
  '/work-orders/:id/qb-documents',
  authenticate,
  requireNumericParam('id'),
  withMulter(upload.any()),
  async (req, res) => {
    try {
      const wid = Number(req.params.id);
      const [[wo]] = await db.query('SELECT id FROM work_orders WHERE id = ?', [wid]);
      if (!wo) return res.status(404).json({ error: 'Work order not found.' });

      const body = coerceBody(req);
      const f = normalizeQbFields(body);
      if (!f.docType) {
        return res.status(400).json({ error: `docType is required and must be one of: ${QB_DOC_TYPES.join(', ')}` });
      }

      const files = Array.isArray(req.files) ? req.files : [];
      const pdfFile = files.find((x) => isPdf(x));
      const pdfPath = pdfFile ? fileKey(pdfFile) : null;

      const status = f.status || (f.docType === 'Estimate' ? 'Sent' : 'Sent');

      const [result] = await db.query(
        `INSERT INTO qb_documents
           (workOrderId, docType, qbDocNumber, amount, docDate, status, amountPaid, pdfPath, notes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          wid,
          f.docType,
          f.qbDocNumber ?? null,
          f.amount ?? null,
          f.docDate ?? null,
          status,
          f.amountPaid ?? 0,
          pdfPath,
          f.notes ?? null,
        ]
      );

      const [[row]] = await db.query(
        'SELECT id, workOrderId, docType, qbDocNumber, amount, docDate, status, amountPaid, pdfPath, notes, createdAt FROM qb_documents WHERE id = ?',
        [result.insertId]
      );
      res.status(201).json(row);
    } catch (err) {
      console.error('QB document upload error:', err);
      res.status(500).json({ error: 'Failed to attach QuickBooks document.' });
    }
  }
);

// PUT /work-orders/:id/qb-documents/:docId — update fields (mark Paid, amountPaid, etc.)
app.put(
  '/work-orders/:id/qb-documents/:docId',
  authenticate,
  requireNumericParam('id'),
  requireNumericParam('docId'),
  async (req, res) => {
    try {
      const wid = Number(req.params.id);
      const docId = Number(req.params.docId);

      const [[existing]] = await db.query(
        'SELECT * FROM qb_documents WHERE id = ? AND workOrderId = ?',
        [docId, wid]
      );
      if (!existing) return res.status(404).json({ error: 'QuickBooks document not found on this work order.' });

      const f = normalizeQbFields(coerceBody(req), existing);
      const cols = [];
      const params = [];
      for (const key of ['docType', 'qbDocNumber', 'amount', 'docDate', 'status', 'amountPaid', 'notes']) {
        if (f[key] !== undefined) { cols.push(`${key} = ?`); params.push(f[key]); }
      }
      if (!cols.length) return res.json(existing);

      params.push(docId, wid);
      await db.query(`UPDATE qb_documents SET ${cols.join(', ')} WHERE id = ? AND workOrderId = ?`, params);

      const [[row]] = await db.query(
        'SELECT id, workOrderId, docType, qbDocNumber, amount, docDate, status, amountPaid, pdfPath, notes, createdAt FROM qb_documents WHERE id = ?',
        [docId]
      );
      res.json(row);
    } catch (err) {
      console.error('QB document update error:', err);
      res.status(500).json({ error: 'Failed to update QuickBooks document.' });
    }
  }
);

// DELETE /work-orders/:id/qb-documents/:docId — remove row + stored PDF
app.delete(
  '/work-orders/:id/qb-documents/:docId',
  authenticate,
  requireNumericParam('id'),
  requireNumericParam('docId'),
  async (req, res) => {
    try {
      const wid = Number(req.params.id);
      const docId = Number(req.params.docId);

      const [[row]] = await db.query(
        'SELECT * FROM qb_documents WHERE id = ? AND workOrderId = ?',
        [docId, wid]
      );
      if (!row) return res.status(404).json({ error: 'QuickBooks document not found on this work order.' });

      await db.query('DELETE FROM qb_documents WHERE id = ?', [docId]);
      if (row.pdfPath) {
        await deleteStoredFileByKey(row.pdfPath);
      }
      res.json({ ok: true });
    } catch (err) {
      console.error('QB document delete error:', err);
      res.status(500).json({ error: 'Failed to delete QuickBooks document.' });
    }
  }
);

// ─── RESIDENTIAL CONTRACTS (one per work order) ────────────────────────────

// Company constants (matches the rest of the app: 1513 Industrial Dr, Itasca, IL 60143)
const FCG_COMPANY = {
  name: 'First Class Glass & Mirror, Inc.',
  address: '1513 Industrial Drive, Itasca, IL 60143',
  phone: '630-250-9777',
  cancelEmail: 'Jefflawson360@yahoo.com',
};

function rcFmtDate(d) {
  if (!d) return '';
  try {
    return new Date(d).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
  } catch { return String(d); }
}
function rcFmtMoney(v) {
  if (v === null || v === undefined || v === '' || !Number.isFinite(Number(v))) return '';
  return '$' + Number(v).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/**
 * Render the First Class Glass Residential Sales Order Agreement to a PDF Buffer.
 * Illinois Home Repair and Remodeling Act compliant. Merge fields + scope are the
 * only dynamic content; the legal body is fixed. Blank merge fields render as
 * underscored fill-in lines.
 *
 * NOTE: the section prose below implements the clause spec provided for this contract
 * (10 sections + Section 1A + detachable Notice of Cancellation, 815 ILCS 505/2B
 * 3-business-day cooling-off, 50% cancellation fee, DuPage venue, notices to the
 * Itasca address). It is isolated here so attorney-verbatim text can be dropped in
 * by editing this one function.
 */
function renderResidentialContractPdf(data) {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({ size: 'LETTER', margins: { top: 54, bottom: 54, left: 54, right: 54 } });
      const chunks = [];
      doc.on('data', (c) => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      const CONTENT_W = doc.page.width - 108; // 612 - 54*2
      const LEFT = 54;

      const heading = (t) => { doc.moveDown(0.6); doc.font('Helvetica-Bold').fontSize(10.5).fillColor('#111').text(t); doc.moveDown(0.2); };
      const body = (t) => { doc.font('Helvetica').fontSize(9).fillColor('#222').text(t, { align: 'justify', lineGap: 1.5 }); };
      // Inline label + value (value underlined; blank => underscored fill line)
      const field = (label, value, lineW = 230) => {
        const startY = doc.y;
        doc.font('Helvetica-Bold').fontSize(9).fillColor('#111').text(label + '  ', { continued: true });
        const v = (value === null || value === undefined) ? '' : String(value);
        doc.font('Helvetica').fillColor('#222').text(v || '__________________________________', { continued: false });
        return startY;
      };

      // ── Title block ─────────────────────────────────────────────────────────
      doc.font('Helvetica-Bold').fontSize(15).fillColor('#0b3d2e').text('RESIDENTIAL SALES ORDER AGREEMENT', { align: 'center' });
      doc.font('Helvetica').fontSize(9.5).fillColor('#333')
         .text(`(Illinois Home Repair and Remodeling Compliant – ${data.county || 'DuPage'} County)`, { align: 'center' });
      doc.moveDown(0.4);
      doc.font('Helvetica-Bold').fontSize(10).fillColor('#111').text(FCG_COMPANY.name, { align: 'center' });
      doc.font('Helvetica').fontSize(8.5).fillColor('#444')
         .text(`${FCG_COMPANY.address}  •  ${FCG_COMPANY.phone}`, { align: 'center' });
      doc.moveDown(0.5);
      doc.moveTo(LEFT, doc.y).lineTo(LEFT + CONTENT_W, doc.y).strokeColor('#0b3d2e').lineWidth(1).stroke();
      doc.moveDown(0.5);

      // ── Header fields ────────────────────────────────────────────────────────
      field('Contract No.:', data.contractNumber);
      field('Effective Date:', rcFmtDate(data.effectiveDate));
      field('Customer:', data.customer);
      field('Service / Job Address:', data.siteAddress);
      field('Billing Address:', data.billingAddress);
      field('Phone:', data.customerPhone);
      field('Email:', data.customerEmail);
      doc.moveDown(0.3);
      field('Contract Total:', rcFmtMoney(data.contractTotal));
      field('Down Payment:', (data.downPaymentPercent === null || data.downPaymentPercent === undefined || data.downPaymentPercent === '')
        ? '' : `${Number(data.downPaymentPercent)}% of Contract Total`);
      field('Estimated Start Date:', rcFmtDate(data.startDate));
      field('Estimated Completion Date:', rcFmtDate(data.completionDate));

      // ── Section 1A — Work Order Acknowledgment (scope) ────────────────────────
      heading('SECTION 1A — WORK ORDER ACKNOWLEDGMENT (SCOPE OF WORK)');
      body('The Customer acknowledges and authorizes the following scope of work to be performed by the Contractor at the Service/Job Address identified above:');
      doc.moveDown(0.2);
      doc.font('Helvetica').fontSize(9).fillColor('#000')
         .text(data.scopeOfWork && String(data.scopeOfWork).trim() ? String(data.scopeOfWork).trim() : '__________________________________________________________________________________________', { align: 'left', lineGap: 2 });

      // ── Sections 1–10 ─────────────────────────────────────────────────────────
      heading('1. SCOPE OF WORK AND MATERIALS');
      body(`The Contractor agrees to furnish the labor, materials, and equipment necessary to complete the work described in Section 1A in a good and workmanlike manner. Any work not expressly described in Section 1A is excluded and shall require a written change order signed by both parties.`);

      heading('2. CONTRACT PRICE AND PAYMENT TERMS');
      body(`The Customer agrees to pay the Contract Total stated above. A down payment of the percentage stated above is due upon execution of this Agreement, with the balance due upon substantial completion of the work, unless otherwise stated in writing. Payments not received when due may be subject to a service charge as permitted by law.`);

      heading('3. CHANGE ORDERS');
      body(`Any change to the scope of work, materials, or price must be documented in a written change order signed by both the Customer and the Contractor before the additional work is performed. Verbal change orders are not binding.`);

      heading('4. PERMITS AND CODE COMPLIANCE');
      body(`The Contractor shall perform the work in compliance with applicable building codes. Unless otherwise agreed in writing, the Contractor will obtain permits required for the work, the cost of which may be included in or added to the Contract Total.`);

      heading('5. WARRANTY');
      body(`The Contractor warrants that the work will be free from defects in workmanship for a period of one (1) year from the date of substantial completion. Manufacturer warranties on materials, where applicable, are passed through to the Customer. This warranty does not cover damage caused by misuse, neglect, alteration, or ordinary wear and tear.`);

      heading('6. INSURANCE');
      body(`The Contractor maintains general liability insurance and, where required, workers’ compensation insurance. A certificate of insurance is available to the Customer upon request.`);

      heading('7. DELAYS AND FORCE MAJEURE');
      body(`The Contractor shall not be liable for delays caused by events beyond its reasonable control, including weather, supplier delays, acts of God, or Customer-caused delays. Estimated start and completion dates are good-faith estimates and not guarantees.`);

      heading('8. CANCELLATION AND RIGHT TO CANCEL');
      body(`You, the Customer, may cancel this transaction at any time prior to midnight of the third (3rd) business day after the date of this transaction, pursuant to 815 ILCS 505/2B. To cancel, deliver a signed and dated written notice of cancellation, or any other written notice, to ${FCG_COMPANY.name}, ${FCG_COMPANY.address}, or by email to ${FCG_COMPANY.cancelEmail}, prior to midnight of the third business day. See the detachable Notice of Cancellation provided on the final page of this Agreement.`);
      doc.moveDown(0.2);
      body(`If the Customer cancels after the three (3) business day cooling-off period, or otherwise breaches this Agreement after work or material procurement has begun, the Customer shall be responsible for a cancellation fee equal to fifty percent (50%) of the Contract Total to cover labor, materials, restocking, and administrative costs incurred.`);

      heading('9. GOVERNING LAW AND VENUE');
      body(`This Agreement shall be governed by the laws of the State of Illinois. The parties agree that exclusive venue for any dispute arising under this Agreement shall lie in the Circuit Court of DuPage County, Illinois.`);

      heading('10. ENTIRE AGREEMENT AND NOTICES');
      body(`This Agreement, including Section 1A, constitutes the entire agreement between the parties and supersedes all prior oral or written representations. Any modification must be in writing and signed by both parties. All notices to the Contractor shall be sent to ${FCG_COMPANY.name}, ${FCG_COMPANY.address}.`);

      // ── Signature block ────────────────────────────────────────────────────────
      doc.moveDown(0.8);
      doc.font('Helvetica-Bold').fontSize(9.5).fillColor('#111')
         .text('You are entitled to a completely filled-in copy of this Agreement at the time you sign it.');
      doc.moveDown(1.4);
      const sigY = doc.y;
      // If signed, draw the captured signature image just above the customer line
      const sig = data.signature;
      if (sig && sig.imageBuffer) {
        try { doc.image(sig.imageBuffer, LEFT, sigY - 32, { fit: [180, 30] }); } catch (e) { /* bad image, fall through */ }
      }
      doc.font('Helvetica').fontSize(9).fillColor('#000');
      doc.text('______________________________', LEFT, sigY);
      doc.text('______________________________', LEFT + CONTENT_W / 2, sigY);
      if (sig && sig.signerName) {
        doc.font('Helvetica-Bold').fontSize(9).fillColor('#000')
           .text(`${sig.signerName}  —  ${rcFmtDate(sig.signedAt)}`, LEFT, sigY + 14);
      } else {
        doc.text('Customer Signature / Date', LEFT, sigY + 14);
      }
      doc.font('Helvetica').fontSize(9).fillColor('#000')
         .text(`${FCG_COMPANY.name} (Authorized Rep) / Date`, LEFT + CONTENT_W / 2, sigY + 14);

      // ── Detachable Notice of Cancellation page ──────────────────────────────────
      doc.addPage();
      doc.font('Helvetica-Bold').fontSize(13).fillColor('#0b3d2e').text('NOTICE OF CANCELLATION', { align: 'center' });
      doc.font('Helvetica').fontSize(9).fillColor('#333')
         .text(`(Detach and return to cancel — 815 ILCS 505/2B)`, { align: 'center' });
      doc.moveDown(0.6);
      field('Date of Transaction:', rcFmtDate(data.effectiveDate));
      doc.moveDown(0.4);
      doc.font('Helvetica').fontSize(9.5).fillColor('#000').text(
        `You may cancel this transaction, without any penalty or obligation, within three (3) business days from the above date.\n\n` +
        `If you cancel, any property traded in, any payments made by you under the contract, and any negotiable instrument executed by you will be returned within ten (10) business days following receipt by the seller of your cancellation notice, and any security interest arising out of the transaction will be cancelled.\n\n` +
        `To cancel this transaction, mail or deliver a signed and dated copy of this Cancellation Notice, or any other written notice, or send a telegram/email to ${FCG_COMPANY.name}, at ${FCG_COMPANY.address}, or ${FCG_COMPANY.cancelEmail}, NOT LATER THAN MIDNIGHT OF the third business day following the date of this transaction.`,
        { align: 'left', lineGap: 2 }
      );
      doc.moveDown(1.2);
      doc.text('I HEREBY CANCEL THIS TRANSACTION.');
      doc.moveDown(1.4);
      const cY = doc.y;
      doc.text('______________________________', LEFT, cY);
      doc.text('Customer Signature', LEFT, cY + 14);
      doc.moveDown(1.0);
      doc.text('______________________________', LEFT, doc.y);
      doc.text('Date', LEFT, doc.y + 2);

      doc.end();
    } catch (err) { reject(err); }
  });
}

/**
 * Build (or rebuild) the residential contract PDF for a work order.
 * Ensures a residential_contracts row exists, renders the PDF, stores it using
 * the same uploads/ + S3 method as estimates/invoices, writes generatedPdfPath,
 * and returns the stored path.
 */
// Shared loader: returns { wo, contract, data } for the contract render.
// Ensures a residential_contracts row exists (Phase 1 normally seeds it).
async function loadResidentialContractData(workOrderId, opts = {}) {
  const wid = Number(workOrderId);

  const [[wo]] = await db.query(
    `SELECT w.*, c.companyName, c.name AS custName, c.email AS custEmail2, c.phone AS custPhone2
       FROM work_orders w LEFT JOIN customers c ON w.customerId = c.id WHERE w.id = ?`,
    [wid]
  );
  if (!wo) throw new Error('Work order not found');

  let [[contract]] = await db.query('SELECT * FROM residential_contracts WHERE workOrderId = ? LIMIT 1', [wid]);
  if (!contract) {
    await db.query(
      `INSERT INTO residential_contracts (workOrderId, status, downPaymentPercent) VALUES (?, 'Draft', 100.00)`,
      [wid]
    );
    [[contract]] = await db.query('SELECT * FROM residential_contracts WHERE workOrderId = ? LIMIT 1', [wid]);
  }

  // Scope priority: explicit contract scopeOfWork -> most recent CRM estimate line items -> WO problem description
  let scope = contract.scopeOfWork && String(contract.scopeOfWork).trim() ? String(contract.scopeOfWork).trim() : '';
  if (!scope) {
    try {
      const [[est]] = await db.query('SELECT id FROM estimates WHERE workOrderId = ? ORDER BY id DESC LIMIT 1', [wid]);
      if (est) {
        const [items] = await db.query(
          'SELECT description, quantity, amount FROM estimate_line_items WHERE estimateId = ? ORDER BY sortOrder ASC, id ASC',
          [est.id]
        );
        if (items.length) {
          scope = items.map((it) => {
            const qty = (it.quantity !== null && it.quantity !== undefined && it.quantity !== '') ? `${Number(it.quantity)} x ` : '';
            return `• ${qty}${it.description}`;
          }).join('\n');
        }
      }
    } catch (e) { console.warn('[ResContract] scope from estimate failed:', e.message); }
  }
  if (!scope) scope = wo.problemDescription || '';

  const data = {
    county: opts.county || 'DuPage',
    contractNumber: wo.workOrderNumber || `RC-${wid}`,
    effectiveDate: contract.createdAt || new Date(),
    customer: wo.customer || wo.companyName || wo.custName || '',
    siteAddress: wo.siteAddress || wo.siteLocation || '',
    billingAddress: wo.billingAddress || '',
    customerPhone: wo.customerPhone || wo.custPhone2 || wo.sitePhone || '',
    customerEmail: wo.customerEmail || wo.custEmail2 || '',
    contractTotal: contract.contractTotal,
    downPaymentPercent: (contract.downPaymentPercent === null || contract.downPaymentPercent === undefined) ? 100 : contract.downPaymentPercent,
    startDate: contract.startDate,
    completionDate: contract.completionDate,
    scopeOfWork: scope,
  };
  return { wo, contract, data };
}

// Store a rendered PDF buffer using the SAME method as estimates/invoices.
async function storeContractPdf(wid, prefix, pdfBuffer) {
  const filename = `${prefix}_${wid}_${Date.now()}.pdf`;
  const localDir = path.resolve(__dirname, 'uploads');
  if (!fs.existsSync(localDir)) fs.mkdirSync(localDir, { recursive: true });
  const filePath = path.join(localDir, filename);
  fs.writeFileSync(filePath, pdfBuffer);
  const storedPath = `uploads/${filename}`;
  await uploadToS3IfConfigured(filePath, storedPath);
  return storedPath;
}

async function generateResidentialContractPdf(workOrderId, opts = {}) {
  const wid = Number(workOrderId);
  const { data } = await loadResidentialContractData(wid, opts);
  const pdfBuffer = await renderResidentialContractPdf(data);
  const generatedPdfPath = await storeContractPdf(wid, 'residential_contract', pdfBuffer);

  // Keep status as-is if further along than Draft; otherwise ensure 'Draft'
  await db.query(
    `UPDATE residential_contracts
        SET generatedPdfPath = ?,
            status = CASE WHEN status IN ('Signed','Sent') THEN status ELSE 'Draft' END,
            updatedAt = NOW()
      WHERE workOrderId = ?`,
    [generatedPdfPath, wid]
  );
  return generatedPdfPath;
}

// Phase 3: render the SIGNED contract (signature image + signer name + date drawn
// into the customer signature line). Reuses renderResidentialContractPdf via the
// data.signature hook. Reads signerName/signedAt/signatureData from the row.
// Saves signedPdfPath using the same storage method. Returns the stored path.
async function renderSignedResidentialContractPdf(workOrderId) {
  const wid = Number(workOrderId);
  const { contract, data } = await loadResidentialContractData(wid);

  let imageBuffer = null;
  const sd = contract.signatureData;
  if (sd && typeof sd === 'string') {
    try {
      const b64 = sd.includes(',') ? sd.split(',').pop() : sd;
      imageBuffer = Buffer.from(b64, 'base64');
      if (!imageBuffer.length) imageBuffer = null;
    } catch (e) { imageBuffer = null; }
  }
  data.signature = {
    signerName: contract.signerName || '',
    signedAt: contract.signedAt || new Date(),
    imageBuffer,
  };

  const pdfBuffer = await renderResidentialContractPdf(data);
  const signedPdfPath = await storeContractPdf(wid, 'residential_contract_signed', pdfBuffer);
  await db.query(
    'UPDATE residential_contracts SET signedPdfPath = ?, updatedAt = NOW() WHERE workOrderId = ?',
    [signedPdfPath, wid]
  );
  return signedPdfPath;
}

// ─── SIGN-OFF DOCUMENT RESOLVER (single source of truth) ─────────────────────
// The "sign-off document" for a WO is:
//   • Residential job (has a residential_contracts row): the CONTRACT is the
//     sign-off doc — the signed contract if signed, else the generated contract PDF.
//   • Everything else: work_orders.pdfPath (the classic sign-off sheet).
// Everything that references "the sign-off document" (send-flow attachments,
// ViewWorkOrder display) goes through this so residential behaviour lives in ONE place.
// Pass an already-loaded `wo` row to avoid a re-query, or omit it to load fresh.
async function resolveSignOffDoc(wid, wo) {
  let contract = null;
  try {
    const [[rc]] = await db.query(
      'SELECT status, generatedPdfPath, signedPdfPath FROM residential_contracts WHERE workOrderId = ? LIMIT 1',
      [Number(wid)]
    );
    contract = rc || null;
  } catch { contract = null; }

  if (contract) {
    const key = contract.signedPdfPath || contract.generatedPdfPath || null;
    return {
      kind: 'contract',
      isResidential: true,
      key,
      hasDoc: !!key,
      signed: !!contract.signedPdfPath,
      status: contract.status || 'Draft',
      name: key ? (key.split('/').pop() || 'residential-contract.pdf') : null,
    };
  }

  let woRow = wo;
  if (!woRow) {
    const [[r]] = await db.query('SELECT pdfPath FROM work_orders WHERE id = ? LIMIT 1', [Number(wid)]);
    woRow = r || {};
  }
  const key = (woRow.pdfPath && /\.pdf$/i.test(woRow.pdfPath)) ? woRow.pdfPath : null;
  return {
    kind: 'sheet',
    isResidential: false,
    key,
    hasDoc: !!key,
    signed: !!key,
    status: null,
    name: key ? (key.split('/').pop() || 'work-order.pdf') : null,
  };
}

// POST /work-orders/:id/residential-contract/upload-signed — attach an externally
// signed contract PDF as the WO's signed sign-off document (stored in the contract's
// signedPdfPath, status -> Signed). Mirrors how a signed sign-off sheet is attached.
app.post(
  '/work-orders/:id/residential-contract/upload-signed',
  authenticate,
  requireNumericParam('id'),
  withMulter(upload.any()),
  async (req, res) => {
    try {
      const wid = Number(req.params.id);
      const [[wo]] = await db.query('SELECT id FROM work_orders WHERE id = ?', [wid]);
      if (!wo) return res.status(404).json({ error: 'Work order not found.' });

      const files = Array.isArray(req.files) ? req.files : [];
      const pdfFile = files.find((f) => isPdf(f));
      if (!pdfFile) return res.status(400).json({ error: 'Please upload a PDF file.' });
      const key = fileKey(pdfFile);

      // Same idempotency rule as the annotator path: re-uploading byte-identical
      // signed content is a retry, not a new document.
      try {
        const dup = await findDuplicateSignoffOnWo(wid, key);
        if (dup.duplicate) {
          console.log(`[Signoffs] duplicate suppressed on WO ${wid}: ${key} is byte-identical to ${dup.existingKey}`);
          await discardRedundantUpload(key);
          const [[row]] = await db.query('SELECT * FROM residential_contracts WHERE workOrderId = ? LIMIT 1', [wid]);
          return res.json({
            ok: true,
            contract: row,
            duplicateSuppressed: [{ discardedKey: key, existingKey: dup.existingKey, sha256: dup.sha }],
          });
        }
      } catch (e) {
        console.warn(`[Signoffs] contract dedupe check failed for ${key}, keeping it: ${e.message}`);
      }

      // Ensure a contract row exists (residential WOs normally already have one).
      const [[existing]] = await db.query('SELECT id FROM residential_contracts WHERE workOrderId = ? LIMIT 1', [wid]);
      if (!existing) {
        await db.query(
          `INSERT INTO residential_contracts (workOrderId, status, downPaymentPercent) VALUES (?, 'Draft', 100.00)`,
          [wid]
        );
      }
      await db.query(
        `UPDATE residential_contracts
            SET signedPdfPath = ?, status = 'Signed', signedAt = COALESCE(signedAt, NOW()), updatedAt = NOW()
          WHERE workOrderId = ?`,
        [key, wid]
      );

      const [[row]] = await db.query('SELECT * FROM residential_contracts WHERE workOrderId = ? LIMIT 1', [wid]);
      res.json({ ok: true, contract: row });
    } catch (err) {
      console.error('Upload signed contract error:', err);
      res.status(500).json({ error: 'Failed to upload signed contract.' });
    }
  }
);

// GET /work-orders/:id/residential-contract — returns the contract row or null
app.get('/work-orders/:id/residential-contract', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    const wid = Number(req.params.id);
    const [[row]] = await db.query(
      'SELECT * FROM residential_contracts WHERE workOrderId = ? LIMIT 1',
      [wid]
    );
    res.json(row || null);
  } catch (err) {
    console.error('Residential contract get error:', err);
    res.status(500).json({ error: 'Failed to fetch residential contract.' });
  }
});

// PUT /work-orders/:id/residential-contract — upsert draft fields. Signed contracts
// are read-only; sending/signing is handled by dedicated routes (Phase 3).
app.put('/work-orders/:id/residential-contract', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    const wid = Number(req.params.id);

    const [[wo]] = await db.query('SELECT id FROM work_orders WHERE id = ?', [wid]);
    if (!wo) return res.status(404).json({ error: 'Work order not found.' });

    const [[existing]] = await db.query(
      'SELECT id, status FROM residential_contracts WHERE workOrderId = ? LIMIT 1',
      [wid]
    );
    if (existing && existing.status === 'Signed') {
      return res.status(409).json({ error: 'Signed contracts cannot be edited.' });
    }

    const body = req.body || {};
    const toNullableStr = (v) => (v === undefined || v === null || v === '' ? null : String(v));
    const toNullableNum = (v) => {
      if (v === undefined || v === null || v === '') return null;
      const n = Number(v);
      return Number.isFinite(n) ? n : null;
    };
    const toNullableDate = (v) => {
      if (!v) return null;
      // Accept "YYYY-MM-DD" or full ISO; store as DATE
      const s = String(v);
      const m = s.match(/^(\d{4}-\d{2}-\d{2})/);
      return m ? m[1] : null;
    };

    const fields = {
      scopeOfWork:        toNullableStr(body.scopeOfWork),
      contractTotal:      toNullableNum(body.contractTotal),
      downPaymentPercent: toNullableNum(body.downPaymentPercent),
      startDate:          toNullableDate(body.startDate),
      completionDate:     toNullableDate(body.completionDate),
    };

    if (existing) {
      await db.query(
        `UPDATE residential_contracts
            SET scopeOfWork = ?, contractTotal = ?, downPaymentPercent = ?,
                startDate = ?, completionDate = ?
          WHERE id = ?`,
        [fields.scopeOfWork, fields.contractTotal, fields.downPaymentPercent,
         fields.startDate, fields.completionDate, existing.id]
      );
    } else {
      await db.query(
        `INSERT INTO residential_contracts
           (workOrderId, status, scopeOfWork, contractTotal, downPaymentPercent, startDate, completionDate)
         VALUES (?, 'Draft', ?, ?, ?, ?, ?)`,
        [wid, fields.scopeOfWork, fields.contractTotal, fields.downPaymentPercent,
         fields.startDate, fields.completionDate]
      );
    }

    // Auto-fire PDF generation: this PUT is the moment a residential WO's contract
    // is seeded on create (AddWorkOrder) and the moment draft fields are edited.
    // Wrapped in try/catch so a render failure logs but never blocks the save.
    try {
      await generateResidentialContractPdf(wid);
    } catch (genErr) {
      console.warn('[ResContract] auto-generate after upsert failed (non-fatal):', genErr.message);
    }

    const [[row]] = await db.query(
      'SELECT * FROM residential_contracts WHERE workOrderId = ? LIMIT 1',
      [wid]
    );
    res.json(row);
  } catch (err) {
    console.error('Residential contract upsert error:', err);
    res.status(500).json({ error: 'Failed to save residential contract.' });
  }
});

// POST /work-orders/:id/residential-contract/generate — (re)build the contract PDF
app.post('/work-orders/:id/residential-contract/generate', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    const wid = Number(req.params.id);
    const b = (req.body && typeof req.body === 'object') ? req.body : {};
    const generatedPdfPath = await generateResidentialContractPdf(wid, { county: b.county });
    const [[row]] = await db.query('SELECT * FROM residential_contracts WHERE workOrderId = ? LIMIT 1', [wid]);
    res.json({ ok: true, generatedPdfPath, contract: row });
  } catch (err) {
    console.error('Residential contract generate error:', err);
    res.status(500).json({ error: err.message || 'Failed to generate residential contract PDF.' });
  }
});

// ─── PHASE 3: SIGNING ───────────────────────────────────────────────────────

// POST /work-orders/:id/residential-contract/sign-infield (authenticate)
// In-field signing by the technician (no token — the tech is authenticated).
app.post('/work-orders/:id/residential-contract/sign-infield', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    const wid = Number(req.params.id);
    const b = coerceBody(req);
    const signerName = (b.signerName || '').trim();
    const signatureData = b.signatureData || '';
    if (!signerName || !signatureData) {
      return res.status(400).json({ error: 'signerName and signatureData are required.' });
    }

    const [[contract]] = await db.query('SELECT id, status FROM residential_contracts WHERE workOrderId = ? LIMIT 1', [wid]);
    if (!contract) return res.status(404).json({ error: 'No residential contract on this work order.' });
    if (contract.status === 'Signed') return res.status(409).json({ error: 'This contract is already signed.' });

    await db.query(
      "UPDATE residential_contracts SET status='Signed', signerName=?, signedAt=NOW(), signatureData=?, updatedAt=NOW() WHERE workOrderId=?",
      [signerName, signatureData, wid]
    );
    const signedPdfPath = await renderSignedResidentialContractPdf(wid);
    const [[row]] = await db.query('SELECT * FROM residential_contracts WHERE workOrderId = ? LIMIT 1', [wid]);
    res.json({ ok: true, signedPdfPath, contract: row });
  } catch (err) {
    console.error('Residential contract sign-infield error:', err);
    res.status(500).json({ error: err.message || 'Failed to sign contract.' });
  }
});

// POST /work-orders/:id/residential-contract/send (authenticate)
// Email-for-signature: ensure a generated PDF exists, mint a public 'contract'
// token (DELETE-before-INSERT dup prevention), email the customer the sign link.
app.post('/work-orders/:id/residential-contract/send', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    const wid = Number(req.params.id);
    const b = coerceBody(req);

    const [[wo]] = await db.query(
      `SELECT w.*, c.companyName, c.name AS custName, c.email AS custEmail2
         FROM work_orders w LEFT JOIN customers c ON w.customerId = c.id WHERE w.id = ?`,
      [wid]
    );
    if (!wo) return res.status(404).json({ error: 'Work order not found.' });

    let [[contract]] = await db.query('SELECT * FROM residential_contracts WHERE workOrderId = ? LIMIT 1', [wid]);
    if (!contract) return res.status(404).json({ error: 'No residential contract on this work order.' });
    if (contract.status === 'Signed') return res.status(409).json({ error: 'This contract is already signed.' });

    const recipientEmail = (b.recipientEmail || b.email || wo.customerEmail || wo.custEmail2 || '').trim();
    if (!recipientEmail) return res.status(400).json({ error: 'Recipient email is required.' });

    // Ensure a generated contract PDF exists
    if (!contract.generatedPdfPath) {
      await generateResidentialContractPdf(wid);
      [[contract]] = await db.query('SELECT * FROM residential_contracts WHERE workOrderId = ? LIMIT 1', [wid]);
    }

    // DELETE-before-INSERT: clear any existing unused contract tokens for this WO
    const pubToken = generatePublicToken();
    const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    await db.query(
      "DELETE FROM public_tokens WHERE workOrderId = ? AND type = 'contract' AND usedAt IS NULL",
      [wid]
    );
    await db.query(
      "INSERT INTO public_tokens (token, type, workOrderId, recipientEmail, expiresAt) VALUES (?, 'contract', ?, ?, ?)",
      [pubToken, wid, recipientEmail, expiresAt]
    );

    const appUrl = (await getAppPublicUrl(req)) || 'https://main.d2c3mwinxmekdi.amplifyapp.com';
    const signUrl = `${appUrl.replace(/\/$/, '')}/sign-contract/${pubToken}`;

    // Email the customer
    try {
      const { transport, settings } = await createEmailTransport();
      const custName = wo.customer || wo.companyName || wo.custName || 'Customer';
      const html = `
        <div style="max-width:600px;margin:0 auto;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif">
          <div style="background:white;padding:30px 20px;text-align:center;border-bottom:3px solid #1b5e20;border-radius:12px 12px 0 0">
            <div style="color:#1b5e20;font-size:20px;font-weight:700;letter-spacing:2px;text-transform:uppercase">RESIDENTIAL CONTRACT</div>
          </div>
          <div style="background:white;padding:30px;border:1px solid #e0e0e0;border-top:none;border-radius:0 0 12px 12px">
            <p>Hello ${custName},</p>
            <p>Please review and sign your Residential Sales Order Agreement with First Class Glass &amp; Mirror, Inc.</p>
            <div style="text-align:center;margin:24px 0">
              <a href="${signUrl}" style="display:inline-block;padding:14px 40px;background:#1b5e20;color:white;text-decoration:none;border-radius:8px;font-size:16px;font-weight:600">Review &amp; Sign Contract</a>
            </div>
            <p style="text-align:center;font-size:12px;color:#999">Or copy this link: ${signUrl}</p>
          </div>
          <div style="text-align:center;padding:16px;color:#999;font-size:11px">First Class Glass &amp; Mirror, Inc. | 1513 Industrial Drive, Itasca, IL 60143 | 630-250-9777</div>
        </div>`;
      await transport.sendMail({
        from: `"${settings.senderName || 'First Class Glass'}" <${settings.senderEmail}>`,
        replyTo: settings.replyTo || settings.senderEmail,
        to: recipientEmail,
        subject: 'Please sign your Residential Contract — First Class Glass & Mirror, Inc.',
        text: `Review and sign your contract: ${signUrl}`,
        html,
      });
    } catch (mailErr) {
      console.error('[ResContract send] email failed:', mailErr.message);
      return res.status(500).json({ error: 'Token created but email failed: ' + mailErr.message });
    }

    await db.query(
      "UPDATE residential_contracts SET status = CASE WHEN status='Signed' THEN status ELSE 'Sent' END, sentToEmail=?, sentAt=NOW(), updatedAt=NOW() WHERE workOrderId=?",
      [recipientEmail, wid]
    );
    const [[row]] = await db.query('SELECT * FROM residential_contracts WHERE workOrderId = ? LIMIT 1', [wid]);
    res.json({ ok: true, sentTo: recipientEmail, signUrl, contract: row });
  } catch (err) {
    console.error('Residential contract send error:', err);
    res.status(500).json({ error: err.message || 'Failed to send contract.' });
  }
});

// ─── PURCHASE ORDERS (derived from work_order_pos) ──────────────────────────

// GET /purchase-orders?supplier=Chicago%20Tempered&status=on-order|picked-up
// Now reads from work_order_pos joined with work_orders for multi-PO support
app.get('/purchase-orders', authenticate, async (req, res) => {
  try {
    const supplierQ = String(req.query.supplier || '').trim();
    const statusQ   = String(req.query.status || '').trim().toLowerCase();

    const whereParts = ['1=1'];
    const params = [];

    if (supplierQ) {
      whereParts.push(`COALESCE(p.poSupplier,'') LIKE ?`);
      params.push(`%${supplierQ}%`);
    }

    if (statusQ === 'on-order' || statusQ === 'on' || statusQ === 'open') {
      whereParts.push(`COALESCE(p.poPickedUp,0) = 0`);
    } else if (statusQ === 'picked-up' || statusQ === 'picked' || statusQ === 'closed') {
      whereParts.push(`COALESCE(p.poPickedUp,0) = 1`);
    }

    const sql = `
      SELECT p.id AS poId, p.workOrderId, p.poNumber, p.poSupplier, p.poPdfPath, p.poPickedUp, p.amount, p.createdAt AS poCreatedAt,
             w.customer, w.siteLocation, w.siteAddress, w.workOrderNumber, w.status,
             poAgg.allPoNumbers
      FROM work_order_pos p
      JOIN work_orders w ON p.workOrderId = w.id
      LEFT JOIN (
        SELECT workOrderId, GROUP_CONCAT(poNumber ORDER BY createdAt ASC) AS allPoNumbers
        FROM work_order_pos
        WHERE poNumber IS NOT NULL AND poNumber <> ''
        GROUP BY workOrderId
      ) poAgg ON poAgg.workOrderId = p.workOrderId
      WHERE ${whereParts.join(' AND ')}
      ORDER BY p.poSupplier ASC, p.id DESC
    `;

    const [rows] = await db.execute(sql, params);

    const out = rows.map(r => ({
      id: r.poId,
      poId: r.poId,
      workOrderId: r.workOrderId,
      workOrderNumber: r.workOrderNumber || null,
      poNumber: r.poNumber || null,
      allPoNumbers: r.allPoNumbers || null,
      allPoNumbersFormatted: formatPoNumberList(r.allPoNumbers),
      supplier: r.poSupplier || '',
      customer: r.customer || '',
      siteLocation: r.siteLocation || '',
      siteAddress: r.siteAddress || '',
      poPdfPath: r.poPdfPath || null,
      poPickedUp: !!Number(r.poPickedUp || 0),
      poStatus: Number(r.poPickedUp || 0) ? 'Picked Up' : 'On Order',
      // Material cost for this PO. Feeds the COGS side of the P&L, and is now
      // editable inline from the Purchase Orders table — so the list has to
      // return it, not just the per-work-order PO endpoints.
      amount: r.amount == null ? null : Number(r.amount),
      createdAt: r.poCreatedAt || null,
      workOrderStatus: displayStatusOrDefault(r.status),
    }));

    res.json(out);
  } catch (err) {
    console.error('Purchase-orders list error:', err);
    res.status(500).json({ error: 'Failed to fetch purchase orders.' });
  }
});

// PUT /purchase-orders/:id/mark-picked-up   (id = work_order_pos.id)
app.put('/purchase-orders/:id/mark-picked-up', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    const poId = Number(req.params.id);

    // Try work_order_pos first (new multi-PO path)
    const [[po]] = await db.query('SELECT * FROM work_order_pos WHERE id = ?', [poId]);

    if (po) {
      // New path: mark specific PO record
      await db.query('UPDATE work_order_pos SET poPickedUp = 1 WHERE id = ?', [poId]);

      const wid = po.workOrderId;
      const [[wo]] = await db.query('SELECT * FROM work_orders WHERE id = ?', [wid]);

      const who = req.user?.username || 'system';
      await appendWorkOrderNote(wid, `PO ${po.poNumber || '(no PO #)'}${po.poSupplier ? ` (${po.poSupplier})` : ''} marked PICKED UP.`, who);

      await syncLegacyPoColumns(wid);

      const noteHolder = { id: wid };
      await attachNotesToWorkOrders([noteHolder]);

      const [[updated]] = await db.query('SELECT * FROM work_order_pos WHERE id = ?', [poId]);
      return res.json({
        id: updated.id,
        poId: updated.id,
        workOrderId: updated.workOrderId,
        workOrderNumber: wo?.workOrderNumber || null,
        poNumber: updated.poNumber || null,
        supplier: updated.poSupplier || '',
        poPickedUp: !!Number(updated.poPickedUp || 0),
        poStatus: Number(updated.poPickedUp || 0) ? 'Picked Up' : 'On Order',
        notes: noteHolder.notes || '',
        workOrderStatus: displayStatusOrDefault(wo?.status),
      });
    }

    // Fallback: legacy path using work_orders.id (for backwards compat)
    const [[row]] = await db.execute('SELECT * FROM work_orders WHERE id = ?', [poId]);
    if (!row) return res.status(404).json({ error: 'PO / Work order not found.' });

    const who = req.user?.username || 'system';
    const poNumber = row.poNumber || '';
    const supplier = row.poSupplier || '';

    await db.execute('UPDATE work_orders SET poPickedUp = 1 WHERE id = ?', [poId]);
    await appendWorkOrderNote(poId, `Purchase order ${poNumber || '(no PO #)'}${supplier ? ` (${supplier})` : ''} marked PICKED UP.`, who);

    const [[updated]] = await db.execute('SELECT * FROM work_orders WHERE id = ?', [poId]);
    const noteHolder = { id: Number(poId) };
    await attachNotesToWorkOrders([noteHolder]);

    res.json({
      id: updated.id,
      workOrderId: updated.id,
      workOrderNumber: updated.workOrderNumber || null,
      poNumber: updated.poNumber || null,
      supplier: updated.poSupplier || '',
      poPickedUp: !!Number(updated.poPickedUp || 0),
      poStatus: poStatusFromRow(updated),
      notes: noteHolder.notes || '',
      workOrderStatus: displayStatusOrDefault(updated.status),
    });
  } catch (err) {
    console.error('Purchase-order mark-picked-up error:', err);
    res.status(500).json({ error: 'Failed to mark purchase order as picked up.' });
  }
});

// ─── SUPPLIER PICKUPS (calendar event type) ─────────────────────────────────

// GET /supplier-pickups?date=YYYY-MM-DD  (date is optional)
/* =========================================================================
 * CUSTOM CALENDAR EVENTS (time off + team events)
 * ======================================================================= */

// List entries overlapping [start, end] (dates inclusive).
app.get('/calendar/custom-events', authenticate, async (req, res) => {
  try {
    const { start, end } = req.query;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(start)) || !/^\d{4}-\d{2}-\d{2}$/.test(String(end))) {
      return res.status(400).json({ error: 'start and end (YYYY-MM-DD) are required' });
    }
    const [rows] = await db.query(
      `SELECT ce.*, u.username AS userName
         FROM calendar_events ce
         LEFT JOIN users u ON ce.userId = u.id
        WHERE ce.startDate <= ? AND ce.endDate >= ?
        ORDER BY ce.startDate ASC, ce.id ASC`,
      [end, start]
    );
    res.json(rows);
  } catch (e) {
    console.error('[calendar custom-events list]', e.message);
    res.status(500).json({ error: 'Failed to load calendar events.' });
  }
});

app.post('/calendar/custom-events', authenticate, async (req, res) => {
  try {
    const { type = 'event', title = '', userId = null, startDate, endDate, notes = null } = req.body || {};
    const t = type === 'timeoff' ? 'timeoff' : 'event';
    const sd = String(startDate || '').slice(0, 10);
    const ed = String(endDate || startDate || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(sd) || !/^\d{4}-\d{2}-\d{2}$/.test(ed)) {
      return res.status(400).json({ error: 'A valid start date is required.' });
    }
    if (ed < sd) return res.status(400).json({ error: 'End date is before start date.' });
    const cleanTitle = String(title || '').trim().slice(0, 255);
    if (t === 'event' && !cleanTitle) return res.status(400).json({ error: 'A title is required for events.' });
    if (t === 'timeoff' && !Number.isFinite(Number(userId))) {
      return res.status(400).json({ error: 'Pick who is taking time off.' });
    }
    const [r] = await db.execute(
      'INSERT INTO calendar_events (type, title, userId, startDate, endDate, notes, createdBy) VALUES (?,?,?,?,?,?,?)',
      [t, cleanTitle || null, t === 'timeoff' ? Number(userId) : null, sd, ed,
       (typeof notes === 'string' && notes.trim()) ? notes.trim() : null,
       req.user?.username || null]
    );
    const [[row]] = await db.query(
      'SELECT ce.*, u.username AS userName FROM calendar_events ce LEFT JOIN users u ON ce.userId = u.id WHERE ce.id = ?',
      [r.insertId]
    );
    res.json(row);
  } catch (e) {
    console.error('[calendar custom-events create]', e.message);
    res.status(500).json({ error: 'Failed to save calendar event.' });
  }
});

app.delete('/calendar/custom-events/:id', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    await db.execute('DELETE FROM calendar_events WHERE id = ?', [Number(req.params.id)]);
    res.json({ ok: true });
  } catch (e) {
    console.error('[calendar custom-events delete]', e.message);
    res.status(500).json({ error: 'Failed to delete calendar event.' });
  }
});

app.get('/supplier-pickups', authenticate, async (req, res) => {
  try {
    const dateQ = String(req.query.date || '').trim();
    let sql = `SELECT id, supplier, scheduledDate, notes, assignedTech, createdAt
               FROM supplier_pickups`;
    const params = [];
    if (/^\d{4}-\d{2}-\d{2}$/.test(dateQ)) {
      sql += ` WHERE DATE(scheduledDate) = ?`;
      params.push(dateQ);
    }
    sql += ` ORDER BY scheduledDate IS NULL, scheduledDate ASC, id DESC`;
    const [rows] = await db.execute(sql, params);
    res.json(rows);
  } catch (err) {
    console.error('Supplier pickups list error:', err);
    res.status(500).json({ error: 'Failed to fetch supplier pickups.' });
  }
});

// GET /supplier-pickups/suppliers — distinct supplier list (from work_order_pos.poSupplier)
app.get('/supplier-pickups/suppliers', authenticate, async (req, res) => {
  try {
    const [rows] = await db.execute(`
      SELECT DISTINCT TRIM(poSupplier) AS supplier
      FROM work_order_pos
      WHERE poSupplier IS NOT NULL AND TRIM(poSupplier) <> ''
      ORDER BY supplier ASC
    `);
    res.json(rows.map((r) => r.supplier));
  } catch (err) {
    console.error('Supplier list error:', err);
    res.status(500).json({ error: 'Failed to fetch supplier list.' });
  }
});

// POST /supplier-pickups  { supplier, scheduledDate, notes, assignedTech }
app.post('/supplier-pickups', authenticate, async (req, res) => {
  try {
    const supplier = String(req.body?.supplier || '').trim();
    const scheduledDateRaw = String(req.body?.scheduledDate || '').trim();
    const notes = req.body?.notes != null ? String(req.body.notes) : null;
    const assignedTech = req.body?.assignedTech != null ? String(req.body.assignedTech) : null;

    if (!supplier) {
      return res.status(400).json({ error: 'supplier is required.' });
    }
    const scheduledDate = /^\d{4}-\d{2}-\d{2}$/.test(scheduledDateRaw) ? scheduledDateRaw : null;

    const [result] = await db.execute(
      `INSERT INTO supplier_pickups (supplier, scheduledDate, notes, assignedTech)
       VALUES (?, ?, ?, ?)`,
      [supplier, scheduledDate, notes, assignedTech]
    );
    const [[row]] = await db.query('SELECT * FROM supplier_pickups WHERE id = ?', [result.insertId]);
    res.status(201).json(row);
  } catch (err) {
    console.error('Supplier pickup create error:', err);
    res.status(500).json({ error: 'Failed to create supplier pickup.' });
  }
});

// PUT /supplier-pickups/:id  (used for drag-and-drop reschedule; partial update)
app.put('/supplier-pickups/:id', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    const id = Number(req.params.id);
    const fields = [];
    const params = [];

    if (Object.prototype.hasOwnProperty.call(req.body, 'supplier')) {
      fields.push('supplier = ?');
      params.push(String(req.body.supplier || '').trim());
    }
    if (Object.prototype.hasOwnProperty.call(req.body, 'scheduledDate')) {
      const raw = String(req.body.scheduledDate || '').trim();
      const v = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : null;
      fields.push('scheduledDate = ?');
      params.push(v);
    }
    if (Object.prototype.hasOwnProperty.call(req.body, 'notes')) {
      fields.push('notes = ?');
      params.push(req.body.notes != null ? String(req.body.notes) : null);
    }
    if (Object.prototype.hasOwnProperty.call(req.body, 'assignedTech')) {
      fields.push('assignedTech = ?');
      params.push(req.body.assignedTech != null ? String(req.body.assignedTech) : null);
    }

    if (!fields.length) {
      return res.status(400).json({ error: 'No fields to update.' });
    }

    params.push(id);
    await db.execute(`UPDATE supplier_pickups SET ${fields.join(', ')} WHERE id = ?`, params);
    const [[row]] = await db.query('SELECT * FROM supplier_pickups WHERE id = ?', [id]);
    if (!row) return res.status(404).json({ error: 'Supplier pickup not found.' });
    res.json(row);
  } catch (err) {
    console.error('Supplier pickup update error:', err);
    res.status(500).json({ error: 'Failed to update supplier pickup.' });
  }
});

// DELETE /supplier-pickups/:id
app.delete('/supplier-pickups/:id', authenticate, requireNumericParam('id'), async (req, res) => {
  try {
    const id = Number(req.params.id);
    const [result] = await db.execute('DELETE FROM supplier_pickups WHERE id = ?', [id]);
    if (!result.affectedRows) return res.status(404).json({ error: 'Supplier pickup not found.' });
    res.json({ ok: true });
  } catch (err) {
    console.error('Supplier pickup delete error:', err);
    res.status(500).json({ error: 'Failed to delete supplier pickup.' });
  }
});

// ===============================
// END Part 5/6
// Next: Part 6/6 (calendar feed + route optimizer + key fixing + /files resolver + global error + listen)
// ===============================
// ===============================
// server.js — FULL FILE (Part 6/6)
// ===============================

// ─── CALENDAR FEED ──────────────────────────────────────────────────────────
app.get('/calendar/events', authenticate, async (req, res) => {
  try {
    const startQ = String(req.query.start || '').trim();
    const endQ   = String(req.query.end   || '').trim();

    const asSqlDayStart = (dStr) => {
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dStr);
      if (m) return `${m[1]}-${m[2]}-${m[3]} 00:00:00`;
      return parseDateTimeFlexible(dStr) || null;
    };
    const asSqlDayEnd = (dStr) => {
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dStr);
      if (m) return `${m[1]}-${m[2]}-${m[3]} 23:59:59`;
      const p = parseDateTimeFlexible(dStr);
      if (!p) return null;
      return p;
    };

    const today = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const defaultStart = `${today.getFullYear()}-${pad(today.getMonth()+1)}-${pad(today.getDate())} 00:00:00`;
    const d60 = new Date(today); d60.setDate(d60.getDate() + 60);
    const defaultEnd = `${d60.getFullYear()}-${pad(d60.getMonth()+1)}-${pad(d60.getDate())} 23:59:59`;

    const startSql = startQ ? asSqlDayStart(startQ) : defaultStart;
    const endSql   = endQ   ? asSqlDayEnd(endQ)     : defaultEnd;

    const hasA = !!SCHEMA.hasAssignedTo;
    const assignedSel = hasA ? ', u.username AS assignedToName, w.assignedTo' : '';
    const assignedJoin = hasA ? 'LEFT JOIN users u ON w.assignedTo = u.id' : '';

    const [rows] = await db.execute(
      `SELECT w.id, w.workOrderNumber, w.poNumber, w.customer, w.siteLocation, w.siteAddress, w.problemDescription, w.status,
              w.scheduledDate, w.scheduledEnd, w.serviceOrder${assignedSel}
         FROM work_orders w
         ${assignedJoin}
        WHERE w.scheduledDate IS NOT NULL
          AND w.scheduledDate <= ?
          AND (w.scheduledEnd IS NULL OR w.scheduledEnd >= ?)
        ORDER BY w.scheduledDate ASC`,
      [endSql, startSql]
    );

    // One extra round trip for every tech assignment in range, instead of a
    // per-event query or a full-table download on the client.
    const techsByWo = {};
    if (rows.length) {
      try {
        const ids = rows.map(r => r.id);
        const ph = ids.map(() => '?').join(',');
        const [tRows] = await db.query(
          `SELECT t.workOrderId, t.userId, u.username
             FROM work_order_techs t
             LEFT JOIN users u ON u.id = t.userId
            WHERE t.workOrderId IN (${ph})`,
          ids
        );
        for (const t of tRows) {
          const b = (techsByWo[t.workOrderId] ||= { ids: [], names: [] });
          b.ids.push(Number(t.userId));
          if (t.username) b.names.push(t.username);
        }
      } catch (e) {
        console.warn('[calendar/events] tech attach failed:', e.message);
      }
    }

    const events = rows.map(r => ({
      id: r.id,
      workOrderNumber: r.workOrderNumber || null,
      poNumber: r.poNumber || null,
      title: [
        r.customer || null,
        (r.workOrderNumber ? `WO #${r.workOrderNumber}` : (r.poNumber ? `PO #${r.poNumber}` : null)),
        r.siteLocation || r.siteAddress || null
      ].filter(Boolean).join(' — '),
      start: r.scheduledDate,
      end:   r.scheduledEnd || null,
      allDay: false,
      meta: {
        status: displayStatusOrDefault(r.status),
        customer: r.customer,
        siteLocation: r.siteLocation,
        siteAddress: r.siteAddress,
        problemDescription: r.problemDescription,
        workOrderNumber: r.workOrderNumber || null,
        poNumber: r.poNumber || null,
        assignedTo: r.assignedTo || null,
        assignedToName: r.assignedToName || null,
        // Multi-tech + per-day sequence. Carried here so the Calendar page can
        // render its day modal without also downloading the ENTIRE work-orders
        // table (~900KB / 597 rows) purely to look these three fields up.
        techIds: techsByWo[r.id]?.ids || [],
        techNames: techsByWo[r.id]?.names || [],
        serviceOrder: r.serviceOrder ?? null,
      }
    }));

    res.json(events);
  } catch (err) {
    console.error('Calendar events error:', err);
    res.status(500).json({ error: 'Failed to load calendar events.' });
  }
});

// ─── ROUTE OPTIMIZER (BEST ROUTE) ───────────────────────────────────────────
function sqlDayRange(dateStrYYYYMMDD) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStrYYYYMMDD || '').trim());
  const d = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : new Date();
  const Y = d.getFullYear();
  const Mo = d.getMonth() + 1;
  const Da = d.getDate();
  const start = toSqlDateTimeFromParts(Y, Mo, Da, 0, 0, 0);
  const end   = toSqlDateTimeFromParts(Y, Mo, Da, 23, 59, 59);
  return { start, end, ymd: `${Y}-${pad2(Mo)}-${pad2(Da)}` };
}

function cleanAddr(a) {
  const s = String(a || '').trim();
  return s.replace(/\s+/g, ' ');
}

function mapsUrlForStops(origin, destination, waypointsArr) {
  const o = encodeURIComponent(origin);
  const d = encodeURIComponent(destination);
  const wp = waypointsArr && waypointsArr.length
    ? `&waypoints=${encodeURIComponent(waypointsArr.join('|'))}`
    : '';
  return `https://www.google.com/maps/dir/?api=1&origin=${o}&destination=${d}${wp}&travelmode=driving`;
}

function normalizeStops(arr) {
  const raw = Array.isArray(arr) ? arr : [];
  const seen = new Set();
  const out = [];
  for (const s of raw) {
    const id = s?.id;
    const address = cleanAddr(s?.address || '');
    if (!address) continue;
    const k = address.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ id, address, label: s?.label || null, lat: s?.lat, lng: s?.lng });
  }
  return out;
}

// ─── FALLBACK ROUTE OPTIMIZATION (when no Google API key) ───────────────────
// Uses nearest-neighbor algorithm with geocoding

function toRad(deg) {
  return deg * (Math.PI / 180);
}

// Haversine formula for distance between two lat/lng points (returns miles)
function haversineDistance(lat1, lng1, lat2, lng2) {
  const R = 3959; // Earth's radius in miles
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
    Math.sin(dLng / 2) * Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

// Geocode an address using Google Geocoding API
async function geocodeAddress(address) {
  if (!GOOGLE_MAPS_API_KEY || !address) return null;
  try {
    const url = `https://maps.googleapis.com/maps/api/geocode/json?address=${encodeURIComponent(address)}&key=${GOOGLE_MAPS_API_KEY}`;
    const resp = await axios.get(url, { timeout: 5000 });
    const data = resp?.data;
    if (data?.status === 'OK' && data.results?.length > 0) {
      const loc = data.results[0].geometry.location;
      return { lat: loc.lat, lng: loc.lng };
    }
  } catch (e) {
    console.warn('[ROUTE] Geocoding failed for:', address, e?.message);
  }
  return null;
}

// Nearest-neighbor algorithm for route optimization
async function nearestNeighborOptimize(stops, startAddress) {
  console.log('[ROUTE] Using nearest-neighbor fallback optimization');

  // Try to geocode all addresses
  const stopsWithCoords = [];
  for (const stop of stops) {
    let lat = stop.lat;
    let lng = stop.lng;

    // If no coordinates, try to geocode (only if we have API key)
    if ((!lat || !lng) && GOOGLE_MAPS_API_KEY) {
      const coords = await geocodeAddress(stop.address);
      if (coords) {
        lat = coords.lat;
        lng = coords.lng;
      }
    }

    stopsWithCoords.push({ ...stop, lat, lng });
  }

  // Check how many have valid coordinates
  const withCoords = stopsWithCoords.filter(s => s.lat && s.lng);
  console.log(`[ROUTE] ${withCoords.length}/${stops.length} stops have coordinates`);

  if (withCoords.length < 2) {
    console.log('[ROUTE] Not enough geocoded stops for optimization, returning original order');
    return { orderedStops: stops, optimized: false, method: 'none' };
  }

  // Get start coordinates
  let currentLat, currentLng;
  if (startAddress && GOOGLE_MAPS_API_KEY) {
    const startCoords = await geocodeAddress(startAddress);
    if (startCoords) {
      currentLat = startCoords.lat;
      currentLng = startCoords.lng;
    }
  }

  // If no start coords, use first stop
  if (!currentLat || !currentLng) {
    const first = withCoords[0];
    currentLat = first.lat;
    currentLng = first.lng;
  }

  // Nearest-neighbor algorithm
  const remaining = [...withCoords];
  const ordered = [];
  let totalDistance = 0;

  while (remaining.length > 0) {
    let nearestIdx = 0;
    let nearestDist = Infinity;

    for (let i = 0; i < remaining.length; i++) {
      const stop = remaining[i];
      if (stop.lat && stop.lng) {
        const dist = haversineDistance(currentLat, currentLng, stop.lat, stop.lng);
        if (dist < nearestDist) {
          nearestDist = dist;
          nearestIdx = i;
        }
      }
    }

    const nearest = remaining.splice(nearestIdx, 1)[0];
    ordered.push(nearest);
    totalDistance += nearestDist;
    currentLat = nearest.lat;
    currentLng = nearest.lng;
  }

  // Add back any stops without coordinates at the end
  const withoutCoords = stopsWithCoords.filter(s => !s.lat || !s.lng);
  ordered.push(...withoutCoords);

  console.log('[ROUTE] Nearest-neighbor optimization complete');
  console.log('[ROUTE] Estimated total distance:', totalDistance.toFixed(1), 'miles (straight-line)');

  return {
    orderedStops: ordered,
    optimized: true,
    method: 'nearest-neighbor',
    estimatedDistanceMiles: totalDistance,
  };
}

async function handleBestRoute(req, res) {
  try {
    // Debug API key configuration
    console.log('[ROUTE] ==========================================');
    console.log('[ROUTE] API Key Debug:');
    console.log('[ROUTE]   - Loaded from env:', !!GOOGLE_MAPS_API_KEY);
    console.log('[ROUTE]   - Length:', GOOGLE_MAPS_API_KEY?.length);
    console.log('[ROUTE]   - Starts with:', GOOGLE_MAPS_API_KEY?.substring(0, 12) + '...');
    console.log('[ROUTE]   - Ends with:', '...' + GOOGLE_MAPS_API_KEY?.slice(-8));
    console.log('[ROUTE] ==========================================');

    const b = coerceBody(req);

    const startIn = (b.start ?? req.query.start ?? ROUTE_START_ADDRESS);
    const endIn   = (b.end   ?? req.query.end   ?? ROUTE_END_ADDRESS);
    const travelMode = String(b.travelMode || req.query.travelMode || 'driving').toLowerCase();

    const startAddress = cleanAddr(startIn || ROUTE_START_ADDRESS);
    const endAddress   = cleanAddr(endIn   || ROUTE_END_ADDRESS);

    let stops = [];
    if (Array.isArray(b.stops) && b.stops.length) {
      stops = normalizeStops(b.stops).filter(s => s.address);
    } else {
      const dateQ = String((b.date ?? req.query.date) || '').trim();
      const { start, end, ymd } = sqlDayRange(dateQ);

      const [rows] = await db.execute(
        `SELECT id, workOrderNumber, poNumber, customer, siteLocation, siteAddress, scheduledDate
           FROM work_orders
          WHERE scheduledDate IS NOT NULL
            AND scheduledDate >= ?
            AND scheduledDate <= ?
          ORDER BY scheduledDate ASC, id ASC`,
        [start, end]
      );

      const list = [];
      for (const r of rows) {
        const addr = cleanAddr(r.siteAddress || r.siteLocation || '');
        if (!addr) continue;

        const lk = addr.toLowerCase();
        if (lk === startAddress.toLowerCase()) continue;
        if (lk === endAddress.toLowerCase()) continue;

        const labelParts = [];
        if (r.workOrderNumber) labelParts.push(`WO ${r.workOrderNumber}`);
        if (r.poNumber) labelParts.push(`PO ${r.poNumber}`);
        if (r.customer) labelParts.push(r.customer);
        if (r.siteLocation) labelParts.push(r.siteLocation);

        list.push({
          id: r.id,
          address: addr,
          label: labelParts.join(' • ') || null,
        });
      }
      stops = normalizeStops(list);
      res.setHeader('X-Route-Date', ymd);
    }

    const fallbackMapsUrl = mapsUrlForStops(startAddress, endAddress, stops.map(s => s.address));

    if (stops.length < 2) {
      return res.json({
        ok: true,
        optimized: false,
        message: stops.length === 0 ? 'No usable stops provided.' : 'Need at least 2 stops to optimize.',
        start: startAddress,
        end: endAddress,
        stops,
        orderedStops: stops,
        orderedIds: stops.map(s => s.id),
        totalDistanceMeters: null,
        totalDurationSeconds: null,
        googleMapsUrl: fallbackMapsUrl,
      });
    }

    const maxWpts = Math.max(1, Number(ROUTE_MAX_WAYPOINTS) || 23);
    let trimmed = false;
    if (stops.length > maxWpts) {
      stops = stops.slice(0, maxWpts);
      trimmed = true;
    }

    if (!GOOGLE_MAPS_API_KEY) {
      console.warn('[ROUTE] GOOGLE_MAPS_API_KEY not set - using fallback optimization');

      // Try nearest-neighbor with any stored coordinates
      const fallbackResult = await nearestNeighborOptimize(stops, startAddress);

      if (fallbackResult.optimized) {
        const orderedStops = fallbackResult.orderedStops;
        return res.json({
          ok: true,
          optimized: true,
          method: fallbackResult.method,
          warning: 'Using nearest-neighbor fallback (no Google API key). Distance is straight-line estimate.',
          start: startAddress,
          end: endAddress,
          stops,
          orderedStops,
          orderedIds: orderedStops.map(s => s.id),
          totalDistanceMeters: fallbackResult.estimatedDistanceMiles ? Math.round(fallbackResult.estimatedDistanceMiles * 1609.34) : null,
          totalDurationSeconds: null,
          googleMapsUrl: mapsUrlForStops(startAddress, endAddress, orderedStops.map(s => s.address)),
        });
      }

      // If fallback also failed, return original order
      return res.json({
        ok: true,
        optimized: false,
        warning: 'GOOGLE_MAPS_API_KEY not set and no coordinates available. Returning stops in current order.',
        start: startAddress,
        end: endAddress,
        stops,
        orderedStops: stops,
        orderedIds: stops.map(s => s.id),
        totalDistanceMeters: null,
        totalDurationSeconds: null,
        googleMapsUrl: mapsUrlForStops(startAddress, endAddress, stops.map(s => s.address)),
      });
    }

    // Encode each address individually, NOT the entire waypoints string
    // Otherwise optimize:true becomes optimize%3Atrue and Google ignores it!
    const encodedAddresses = stops.map(s => encodeURIComponent(s.address));
    const wpParam = `optimize:true|${encodedAddresses.join('|')}`;

    console.log('[ROUTE] Calling Google Directions API...');
    console.log('[ROUTE] Origin:', startAddress);
    console.log('[ROUTE] Destination:', endAddress);
    console.log('[ROUTE] Waypoints:', stops.map(s => s.address));

    const url =
      `https://maps.googleapis.com/maps/api/directions/json` +
      `?origin=${encodeURIComponent(startAddress)}` +
      `&destination=${encodeURIComponent(endAddress)}` +
      `&waypoints=${wpParam}` +
      `&mode=${travelMode}` +
      `&departure_time=now` +
      `&traffic_model=best_guess` +
      `&alternatives=false` +
      `&key=${GOOGLE_MAPS_API_KEY}`;

    let data = null;
    try {
      const resp = await axios.get(url, { timeout: Math.max(2000, Number(ROUTE_TIMEOUT_MS) || 20000) });
      data = resp?.data || null;
    } catch (e) {
      console.warn('⚠️ Google Directions call failed:', e?.message || e);
      return res.json({
        ok: true,
        optimized: false,
        warning: 'Route service failed; returning current order.',
        start: startAddress,
        end: endAddress,
        stops,
        orderedStops: stops,
        orderedIds: stops.map(s => s.id),
        totalDistanceMeters: null,
        totalDurationSeconds: null,
        googleMapsUrl: mapsUrlForStops(startAddress, endAddress, stops.map(s => s.address)),
        error: { message: String(e?.message || 'Route service error') },
      });
    }

    if (!data || data.status !== 'OK' || !Array.isArray(data.routes) || !data.routes.length) {
      // Log detailed error for debugging
      console.error('[ROUTE] ❌ Google Directions API Error:');
      console.error('[ROUTE] Status:', data?.status);
      console.error('[ROUTE] Error Message:', data?.error_message);
      console.error('[ROUTE] Full Response:', JSON.stringify(data, null, 2));

      // Provide helpful troubleshooting info based on error
      let troubleshooting = '';
      if (data?.status === 'REQUEST_DENIED') {
        troubleshooting = 'Check: 1) Directions API enabled in Google Cloud Console, 2) API key restrictions, 3) Billing enabled';
      } else if (data?.status === 'OVER_QUERY_LIMIT') {
        troubleshooting = 'API quota exceeded. Check billing or wait and retry.';
      } else if (data?.status === 'INVALID_REQUEST') {
        troubleshooting = 'Invalid addresses or parameters in request.';
      }

      return res.json({
        ok: true,
        optimized: false,
        warning: `Google Directions returned status=${data?.status || 'UNKNOWN'}. ${data?.error_message || ''} ${troubleshooting}`,
        start: startAddress,
        end: endAddress,
        stops,
        orderedStops: stops,
        orderedIds: stops.map(s => s.id),
        totalDistanceMeters: null,
        totalDurationSeconds: null,
        googleMapsUrl: mapsUrlForStops(startAddress, endAddress, stops.map(s => s.address)),
        google: { status: data?.status || 'UNKNOWN', error_message: data?.error_message || null },
        ...(trimmed ? { trimmed: true, trimmedTo: maxWpts } : {}),
      });
    }

    const route = data.routes[0];
    const orderIdx = Array.isArray(route.waypoint_order) ? route.waypoint_order : [];

    console.log('[ROUTE] Google API returned OK');
    console.log('[ROUTE] Original order:', stops.map((s, i) => `${i}: ${s.address.substring(0, 30)}...`));
    console.log('[ROUTE] Google waypoint_order:', orderIdx);

    const orderedStopsBase = orderIdx.length
      ? orderIdx.map(i => stops[i]).filter(Boolean)
      : stops;

    console.log('[ROUTE] Optimized order:', orderedStopsBase.map((s, i) => `${i}: ${s.address.substring(0, 30)}...`));

    const legs = Array.isArray(route.legs) ? route.legs : [];

    const orderedStops = orderedStopsBase.map((s, idx) => {
      const leg = legs[idx];
      return {
        ...s,
        legDistanceMeters: leg?.distance?.value ?? null,
        legDurationSeconds: leg?.duration?.value ?? null,
        legDurationInTrafficSeconds: leg?.duration_in_traffic?.value ?? null,
      };
    });

    const totalDistanceMeters = legs.reduce((sum, l) => sum + (l?.distance?.value || 0), 0) || null;
    const totalDurationSeconds = legs.reduce((sum, l) => sum + (l?.duration?.value || 0), 0) || null;
    const totalDurationInTrafficSeconds = legs.reduce((sum, l) => sum + (l?.duration_in_traffic?.value || 0), 0) || null;

    const orderedWaypointAddresses = orderedStops.map(s => s.address);

    const totalMiles = totalDistanceMeters ? (totalDistanceMeters / 1609.34).toFixed(1) : null;
    const totalMins = totalDurationSeconds ? Math.round(totalDurationSeconds / 60) : null;
    const totalMinsTraffic = totalDurationInTrafficSeconds ? Math.round(totalDurationInTrafficSeconds / 60) : null;
    console.log(`[ROUTE] Totals: ${totalMiles} mi, ${totalMins} min (${totalMinsTraffic} min w/ traffic)`);

    return res.json({
      ok: true,
      optimized: true,
      start: startAddress,
      end: endAddress,
      stops,
      orderedStops,
      orderedIds: orderedStops.map(s => s.id),
      totalDistanceMeters,
      totalDurationSeconds,
      totalDurationInTrafficSeconds,
      googleMapsUrl: mapsUrlForStops(startAddress, endAddress, orderedWaypointAddresses),
      google: { status: data.status, waypoint_order: orderIdx },
      ...(trimmed ? { trimmed: true, trimmedTo: maxWpts } : {}),
    });
  } catch (e) {
    console.error('Best route error:', e);
    res.status(500).json({ error: 'Failed to generate best route.' });
  }
}

app.get('/routes/best', authenticate, handleBestRoute);
app.post('/routes/best', authenticate, handleBestRoute);

// ─── GOOGLE API TEST ENDPOINT ────────────────────────────────────────────────
app.get('/routes/test-google-api', authenticate, async (req, res) => {
  console.log('[TEST] Testing Google Maps API configuration...');
  console.log('[TEST] API Key exists:', !!GOOGLE_MAPS_API_KEY);
  console.log('[TEST] API Key length:', GOOGLE_MAPS_API_KEY?.length);
  console.log('[TEST] API Key prefix:', GOOGLE_MAPS_API_KEY?.substring(0, 10) + '...');

  if (!GOOGLE_MAPS_API_KEY) {
    return res.json({
      success: false,
      error: 'GOOGLE_MAPS_API_KEY not set in environment',
      troubleshooting: [
        '1. Check .env file has GOOGLE_MAPS_API_KEY=your_key',
        '2. For Elastic Beanstalk: Add env var in Configuration → Software → Environment properties',
        '3. Restart the server after adding the key'
      ]
    });
  }

  // Test with a simple directions request
  const testUrl = `https://maps.googleapis.com/maps/api/directions/json?origin=Chicago,IL&destination=Milwaukee,WI&key=${GOOGLE_MAPS_API_KEY}`;

  try {
    const resp = await axios.get(testUrl, { timeout: 10000 });
    const data = resp?.data;

    console.log('[TEST] Google Response Status:', data?.status);
    if (data?.error_message) {
      console.log('[TEST] Error Message:', data.error_message);
    }

    if (data?.status === 'OK') {
      const route = data.routes?.[0];
      const leg = route?.legs?.[0];
      return res.json({
        success: true,
        status: data.status,
        testRoute: {
          from: 'Chicago, IL',
          to: 'Milwaukee, WI',
          distance: leg?.distance?.text,
          duration: leg?.duration?.text
        },
        message: '✅ Google Directions API is working correctly!'
      });
    } else {
      // API returned an error
      let troubleshooting = [];
      let diagnosis = '';

      const errorMsg = (data?.error_message || '').toLowerCase();

      if (errorMsg.includes('referer restriction')) {
        diagnosis = 'YOUR API KEY HAS HTTP REFERRER RESTRICTIONS - This prevents server-side use!';
        troubleshooting = [
          '⚠️ THE PROBLEM: Your API key has "HTTP referrers" restriction which ONLY works in browsers.',
          '',
          'TO FIX - Go to Google Cloud Console:',
          '1. https://console.cloud.google.com/apis/credentials',
          '2. Click on your API key (the one ending in: ...' + GOOGLE_MAPS_API_KEY?.slice(-8) + ')',
          '3. Under "Application restrictions" section:',
          '   - Change FROM: "HTTP referrers (web sites)"',
          '   - Change TO: "None" (or "IP addresses" if you want to restrict by server IP)',
          '4. Click SAVE',
          '5. Wait 5 minutes for changes to propagate',
          '6. Retry the route optimization',
          '',
          'ALTERNATIVE: Create a NEW API key specifically for server use:',
          '1. Click "Create Credentials" → "API Key"',
          '2. Set "Application restrictions" to "None"',
          '3. Set "API restrictions" to "Directions API" only',
          '4. Update your .env file with the new key'
        ];
      } else if (data?.status === 'REQUEST_DENIED') {
        diagnosis = 'API request was denied - check API enablement and restrictions';
        troubleshooting = [
          '1. Go to Google Cloud Console: https://console.cloud.google.com/',
          '2. APIs & Services → Library → Search "Directions API" → ENABLE it',
          '3. APIs & Services → Credentials → Click your API key',
          '4. Under "API restrictions": Add "Directions API" or select "Don\'t restrict key"',
          '5. Under "Application restrictions": Select "None" for server use',
          '6. Billing → Make sure billing is enabled (required even for free tier)'
        ];
      } else if (data?.status === 'OVER_QUERY_LIMIT') {
        diagnosis = 'API quota exceeded';
        troubleshooting = [
          '1. Check your Google Cloud billing status',
          '2. You may have exceeded your daily quota',
          '3. Wait a few minutes and try again'
        ];
      }

      return res.json({
        success: false,
        status: data?.status,
        errorMessage: data?.error_message,
        diagnosis,
        apiKeyUsed: '...' + GOOGLE_MAPS_API_KEY?.slice(-8),
        troubleshooting
      });
    }
  } catch (e) {
    console.error('[TEST] Request failed:', e?.message);
    return res.json({
      success: false,
      error: 'Failed to connect to Google API',
      details: e?.message
    });
  }
});

// ─── ROUTE BUILDER / DAY PLANNER ────────────────────────────────────────────

// POST /route-builder/find-nearby — find unscheduled WOs near an anchor
app.post('/route-builder/find-nearby', authenticate, async (req, res) => {
  try {
    console.log('[Route Builder] ===== Find Nearby Started =====');
    const b = coerceBody(req);
    const anchorId = b.anchorWorkOrderId ? Number(b.anchorWorkOrderId) : null;
    const maxMinutes = Math.min(Number(b.maxDriveMinutes) || 60, 120);
    let anchorAddress = '';
    let anchorInfo = {};

    console.log('[Route Builder] Anchor work order ID:', anchorId);
    console.log('[Route Builder] Max drive minutes:', maxMinutes);

    // Resolve anchor address — also pull customer address fields as fallback
    if (anchorId) {
      const [[row]] = await db.execute(
        `SELECT w.id, w.workOrderNumber, w.customer, w.siteAddress, w.siteLocation, w.customerId,
                c.siteAddress AS custSiteAddress, c.siteCity AS custSiteCity,
                c.siteState AS custSiteState, c.siteZip AS custSiteZip
           FROM work_orders w
           LEFT JOIN customers c ON w.customerId = c.id
          WHERE w.id = ?`,
        [anchorId]
      );
      if (!row) return res.status(404).json({ error: 'Anchor work order not found.' });

      // Build best address: prefer WO siteAddress, then siteLocation, then customer fields
      anchorAddress = cleanAddr(row.siteAddress || row.siteLocation || '');
      if (!anchorAddress || anchorAddress.length < 5) {
        const custFull = [row.custSiteAddress, row.custSiteCity, row.custSiteState, row.custSiteZip].filter(Boolean).join(', ');
        if (custFull) anchorAddress = cleanAddr(custFull);
      }
      anchorInfo = { workOrderId: row.id, workOrderNumber: row.workOrderNumber, customer: row.customer, address: anchorAddress };
      console.log('[Route Builder] Anchor WO:', row.workOrderNumber, '| siteAddress:', row.siteAddress, '| siteLocation:', row.siteLocation);
      console.log('[Route Builder] Resolved anchor address:', anchorAddress);
    } else if (b.anchorAddress) {
      anchorAddress = cleanAddr(b.anchorAddress);
      anchorInfo = { workOrderId: null, address: anchorAddress };
      console.log('[Route Builder] Using provided anchor address:', anchorAddress);
    }

    if (!anchorAddress) {
      console.log('[Route Builder] ERROR: No valid anchor address');
      return res.status(400).json({ error: 'No valid anchor address provided.' });
    }

    // FIX: Fetch ALL work orders (not just exact status match) then filter using canonStatus()
    // The DB may store status variants like "Parts In", "NS", "needs to be scheduled", etc.
    const [allWOs] = await db.execute(
      `SELECT w.id, w.workOrderNumber, w.poNumber, w.customer, w.siteLocation, w.siteAddress,
              w.problemDescription, w.status, w.customerId,
              c.siteAddress AS custSiteAddress, c.siteCity AS custSiteCity,
              c.siteState AS custSiteState, c.siteZip AS custSiteZip
         FROM work_orders w
         LEFT JOIN customers c ON w.customerId = c.id
        ORDER BY w.id DESC`
    );

    // Filter to "Needs to be Scheduled" using canonical status normalization
    const candidates = allWOs.filter(r => {
      const canon = canonStatus(r.status);
      return canon === 'Needs to be Scheduled';
    });

    console.log('[Route Builder] Total work orders in DB:', allWOs.length);
    console.log('[Route Builder] Distinct raw statuses:', [...new Set(allWOs.map(r => r.status))].join(', '));
    console.log('[Route Builder] "Needs to be Scheduled" (after canonStatus):', candidates.length);
    if (candidates.length > 0 && candidates.length <= 5) {
      candidates.forEach(c => console.log(`[Route Builder]   WO #${c.workOrderNumber || c.id}: siteAddr="${c.siteAddress}", siteLoc="${c.siteLocation}", custAddr="${c.custSiteAddress}, ${c.custSiteCity}, ${c.custSiteState}"`));
    } else if (candidates.length > 5) {
      candidates.slice(0, 5).forEach(c => console.log(`[Route Builder]   WO #${c.workOrderNumber || c.id}: siteAddr="${c.siteAddress}", siteLoc="${c.siteLocation}", custAddr="${c.custSiteAddress}, ${c.custSiteCity}, ${c.custSiteState}"`));
      console.log(`[Route Builder]   ... and ${candidates.length - 5} more`);
    }

    // Build full address for each candidate, using customer fields as fallback
    const anchorLower = anchorAddress.toLowerCase();
    const withAddr = [];
    let skippedNoAddress = 0;
    for (const c of candidates) {
      // Try WO fields first, then build from customer address fields
      let addr = cleanAddr(c.siteAddress || c.siteLocation || '');
      if (!addr || addr.length < 5) {
        const custFull = [c.custSiteAddress, c.custSiteCity, c.custSiteState, c.custSiteZip].filter(Boolean).join(', ');
        if (custFull) addr = cleanAddr(custFull);
      }
      if (!addr || addr.length < 5) { skippedNoAddress++; continue; }
      if (addr.toLowerCase() === anchorLower) continue;
      if (anchorId && c.id === anchorId) continue;
      withAddr.push({ ...c, _addr: addr });
    }

    console.log('[Route Builder] Candidates with valid addresses:', withAddr.length);
    console.log('[Route Builder] Skipped (no address):', skippedNoAddress);

    if (withAddr.length === 0) {
      console.log('[Route Builder] No candidates with addresses — returning empty tiers');
      return res.json({
        ok: true, anchor: anchorInfo,
        tiers: { closest: [], near: [], moderate: [], further: [] },
        totalCandidates: 0, skippedNoAddress, maxDriveMinutes: maxMinutes,
      });
    }

    // Calculate drive times — try Distance Matrix first, fallback to haversine
    const results = [];
    let method = 'none';
    let distanceMatrixFailed = false;

    if (GOOGLE_MAPS_API_KEY) {
      console.log('[Route Builder] API Key exists: true, length:', GOOGLE_MAPS_API_KEY.length);
      console.log('[Route Builder] Attempting Distance Matrix API...');
      const BATCH = 25;
      for (let i = 0; i < withAddr.length; i += BATCH) {
        const batch = withAddr.slice(i, i + BATCH);
        const destinations = batch.map(c => c._addr).join('|');
        const url = `https://maps.googleapis.com/maps/api/distancematrix/json`
          + `?origins=${encodeURIComponent(anchorAddress)}`
          + `&destinations=${encodeURIComponent(destinations)}`
          + `&mode=driving&units=imperial`
          + `&key=${GOOGLE_MAPS_API_KEY}`;

        console.log(`[Route Builder] Distance Matrix batch ${Math.floor(i / BATCH) + 1}: ${batch.length} destinations`);
        console.log('[Route Builder]   Origin:', anchorAddress);
        if (batch.length <= 3) {
          batch.forEach(c => console.log(`[Route Builder]   Dest: "${c._addr}"`));
        }

        try {
          const resp = await axios.get(url, { timeout: Number(ROUTE_TIMEOUT_MS) || 20000 });
          const data = resp?.data;
          console.log('[Route Builder]   API response status:', data?.status);

          if (data?.status === 'OK' && data.rows?.[0]?.elements) {
            method = 'distance_matrix';
            const elements = data.rows[0].elements;
            let okCount = 0, failCount = 0;
            for (let j = 0; j < batch.length; j++) {
              const el = elements[j];
              if (el?.status === 'OK') {
                okCount++;
                const mins = Math.round((el.duration?.value || 0) / 60);
                results.push({
                  id: batch[j].id, workOrderNumber: batch[j].workOrderNumber,
                  poNumber: batch[j].poNumber, customer: batch[j].customer,
                  siteAddress: batch[j]._addr, siteLocation: batch[j].siteLocation,
                  problemDescription: batch[j].problemDescription,
                  driveMinutes: mins,
                  driveDistanceMeters: el.distance?.value || 0,
                  driveDistanceText: el.distance?.text || '',
                  driveDurationText: el.duration?.text || '',
                });
              } else {
                failCount++;
                console.log(`[Route Builder]   Element ${j} status: ${el?.status} for "${batch[j]._addr}"`);
              }
            }
            console.log(`[Route Builder]   Batch results: ${okCount} OK, ${failCount} failed`);
          } else {
            console.warn(`[Route Builder]   API returned non-OK status: ${data?.status}, error: ${data?.error_message || 'none'}`);
            distanceMatrixFailed = true;
          }
        } catch (e) {
          console.warn(`[Route Builder]   Distance Matrix batch error: ${e?.message}`);
          distanceMatrixFailed = true;
        }
      }
    }

    // Fallback: haversine estimate if no API key OR Distance Matrix failed with no results
    if (results.length === 0) {
      console.log('[Route Builder] Distance Matrix produced 0 results — falling back to haversine estimate');
      if (GOOGLE_MAPS_API_KEY) {
        // Try geocoding + haversine with 1.4x multiplier for road distance
        const anchorCoords = await geocodeAddress(anchorAddress);
        console.log('[Route Builder] Anchor geocode:', anchorCoords ? `${anchorCoords.lat},${anchorCoords.lng}` : 'FAILED');
        if (anchorCoords) {
          method = 'haversine_estimate';
          for (const c of withAddr) {
            const coords = await geocodeAddress(c._addr);
            if (coords) {
              const straightMiles = haversineDistance(anchorCoords.lat, anchorCoords.lng, coords.lat, coords.lng);
              const estMiles = straightMiles * 1.4; // road distance ~1.4x straight-line
              const mins = Math.round((estMiles / 30) * 60);
              results.push({
                id: c.id, workOrderNumber: c.workOrderNumber, poNumber: c.poNumber,
                customer: c.customer, siteAddress: c._addr, siteLocation: c.siteLocation,
                problemDescription: c.problemDescription,
                driveMinutes: mins, driveDistanceMeters: Math.round(estMiles * 1609.34),
                driveDistanceText: estMiles.toFixed(1) + ' mi', driveDurationText: mins + ' mins',
              });
            }
          }
          console.log('[Route Builder] Haversine results:', results.length);
        }
      } else {
        console.log('[Route Builder] No API key — trying geocode fallback');
        const anchorCoords = await geocodeAddress(anchorAddress);
        if (anchorCoords) {
          method = 'haversine_estimate';
          for (const c of withAddr) {
            const coords = await geocodeAddress(c._addr);
            if (coords) {
              const straightMiles = haversineDistance(anchorCoords.lat, anchorCoords.lng, coords.lat, coords.lng);
              const estMiles = straightMiles * 1.4;
              const mins = Math.round((estMiles / 30) * 60);
              results.push({
                id: c.id, workOrderNumber: c.workOrderNumber, poNumber: c.poNumber,
                customer: c.customer, siteAddress: c._addr, siteLocation: c.siteLocation,
                problemDescription: c.problemDescription,
                driveMinutes: mins, driveDistanceMeters: Math.round(estMiles * 1609.34),
                driveDistanceText: estMiles.toFixed(1) + ' mi', driveDurationText: mins + ' mins',
              });
            }
          }
          console.log('[Route Builder] Haversine results:', results.length);
        }
      }
    }

    console.log('[Route Builder] Total results with drive times:', results.length, '| method:', method);

    // Group into tiers
    const tiers = { closest: [], near: [], moderate: [], further: [] };
    for (const r of results) {
      if (r.driveMinutes > maxMinutes) continue;
      if (r.driveMinutes < 15) tiers.closest.push(r);
      else if (r.driveMinutes < 30) tiers.near.push(r);
      else if (r.driveMinutes < 45) tiers.moderate.push(r);
      else tiers.further.push(r);
    }
    for (const key of Object.keys(tiers)) {
      tiers[key].sort((a, b) => a.driveMinutes - b.driveMinutes);
    }

    const totalInTiers = tiers.closest.length + tiers.near.length + tiers.moderate.length + tiers.further.length;
    const beyondMax = results.length - totalInTiers;
    console.log(`[Route Builder] Tiers: closest=${tiers.closest.length}, near=${tiers.near.length}, moderate=${tiers.moderate.length}, further=${tiers.further.length}`);
    if (beyondMax > 0) console.log(`[Route Builder] ${beyondMax} results beyond ${maxMinutes} min max`);
    console.log('[Route Builder] ===== Find Nearby Complete =====');

    let warning;
    if (method === 'haversine_estimate') {
      warning = 'Using estimated drive times (straight-line distance). Actual drive times may differ.';
    } else if (distanceMatrixFailed && results.length > 0) {
      warning = 'Some Distance Matrix API calls failed. Results may be incomplete.';
    }

    res.json({
      ok: true, anchor: anchorInfo, tiers,
      totalCandidates: withAddr.length, skippedNoAddress,
      maxDriveMinutes: maxMinutes, method,
      warning,
    });
  } catch (err) {
    console.error('[Route Builder] Error in find-nearby:', err);
    res.status(500).json({ error: 'Failed to find nearby work orders.' });
  }
});

// POST /route-builder/confirm-route — bulk schedule work orders
app.post('/route-builder/confirm-route', authenticate, async (req, res) => {
  try {
    const b = coerceBody(req);
    const ids = Array.isArray(b.workOrderIds) ? b.workOrderIds.map(Number).filter(n => n > 0) : [];
    if (ids.length === 0) return res.status(400).json({ error: 'No work order IDs provided.' });

    const rawDate = String(b.scheduledDate || '').trim();
    if (!rawDate) return res.status(400).json({ error: 'scheduledDate is required.' });

    const scheduledDate = parseDateTimeFlexible(rawDate);
    if (!scheduledDate) return res.status(400).json({ error: 'Invalid scheduledDate format.' });

    const scheduledEnd = addMinutesToSql(scheduledDate, DEFAULT_WINDOW);
    const assignedTo = b.assignedTo ? Number(b.assignedTo) : null;

    const updated = [];
    const skipped = [];

    for (const id of ids) {
      const [[current]] = await db.execute('SELECT id, status FROM work_orders WHERE id = ?', [id]);
      if (!current) { skipped.push({ id, reason: 'not found' }); continue; }

      await db.execute(
        `UPDATE work_orders SET status = 'Scheduled', scheduledDate = ?, scheduledEnd = ?, assignedTo = ? WHERE id = ?`,
        [scheduledDate, scheduledEnd, assignedTo, id]
      );
      updated.push(id);
    }

    // Fetch updated rows
    let workOrders = [];
    if (updated.length > 0) {
      const placeholders = updated.map(() => '?').join(',');
      const [rows] = await db.execute(
        `SELECT id, workOrderNumber, customer, siteAddress, siteLocation, status, scheduledDate, assignedTo
         FROM work_orders WHERE id IN (${placeholders})`, updated
      );
      workOrders = rows;
    }

    res.json({ ok: true, updated: updated.length, skipped, scheduledDate, assignedTo, workOrders });
  } catch (err) {
    console.error('Error in confirm-route:', err);
    res.status(500).json({ error: 'Failed to confirm route.' });
  }
});

// ─── KEY NORMALIZATION / FIXERS ──────────────────────────────────────────────
function logFiles(...args){ if (FILES_VERBOSE === '1') console.log('[files]', ...args); }

function normalizeStoredKey(raw) {
  if (!raw) return null;
  let v = String(raw).trim();
  try { v = decodeURIComponent(v); } catch {}
  if (/^https?:\/\//i.test(v)) {
    try {
      const u = new URL(v);
      const p = u.pathname || '';
      const idx = p.toLowerCase().lastIndexOf('/uploads/');
      if (idx >= 0) v = p.slice(idx + 1);
      else v = `uploads/${path.posix.basename(p)}`;
    } catch {}
  }
  v = v.replace(/^\/+/, '');
  if (!v.toLowerCase().startsWith('uploads/')) v = `uploads/${path.posix.basename(v)}`;
  v = v.split('\\').join('/');
  return v;
}

function localCandidatesFromKey(key) {
  const n = normalizeStoredKey(key);
  const base = path.posix.basename(n);
  const rel1 = n.replace(/^uploads\//i, '');
  return [rel1, base];
}

async function s3HeadKey(Key) {
  try {
    const meta = await s3.headObject({ Bucket: S3_BUCKET, Key }).promise();
    return { ok: true, meta };
  } catch (e) { return { ok: false, err: e }; }
}

async function fixRowKeys(row) {
  const upd = {};
  const fields = ['pdfPath','estimatePdfPath','poPdfPath'];
  for (const f of fields) {
    if (row[f]) {
      const fixed = normalizeStoredKey(row[f]);
      if (fixed !== row[f]) upd[f] = fixed;
    }
  }
  if (row.photoPath) {
    const parts = String(row.photoPath).split(',').map(s => s.trim()).filter(Boolean);
    const fixedParts = parts.map(normalizeStoredKey);
    if (fixedParts.join(',') !== parts.join(',')) upd.photoPath = fixedParts.join(',');
  }
  return upd;
}

app.post('/work-orders/:id/fix-keys', authenticate, authorize('admin','dispatcher'), requireNumericParam('id'), async (req, res) => {
  try {
    const wid = Number(req.params.id);
    const [[row]] = await db.execute('SELECT * FROM work_orders WHERE id = ?', [wid]);
    if (!row) return res.status(404).json({ error: 'Not found.' });
    const upd = await fixRowKeys(row);
    if (Object.keys(upd).length === 0) return res.json({ ok: true, changed: 0 });
    const sets = Object.keys(upd).map(k => `${k}=?`).join(',');
    await db.execute(`UPDATE work_orders SET ${sets} WHERE id = ?`, [...Object.values(upd), wid]);
    res.json({ ok: true, changed: Object.keys(upd) });
  } catch (e) { console.error('fix-keys error:', e); res.status(500).json({ error: 'Failed to fix keys' }); }
});

app.post('/work-orders/fix-keys', authenticate, authorize('admin','dispatcher'), async (req, res) => {
  try {
    const [rows] = await db.execute('SELECT id,pdfPath,estimatePdfPath,poPdfPath,photoPath FROM work_orders');
    let changed = 0;
    for (const r of rows) {
      const upd = await fixRowKeys(r);
      if (Object.keys(upd).length) {
        const sets = Object.keys(upd).map(k => `${k}=?`).join(',');
        await db.execute(`UPDATE work_orders SET ${sets} WHERE id = ?`, [...Object.values(upd), r.id]);
        changed++;
      }
    }
    res.json({ ok: true, changed });
  } catch (e) { console.error('bulk fix-keys error:', e); res.status(500).json({ error: 'Failed to bulk fix keys' }); }
});

// ─── FILE RESOLVER (S3 or local) ────────────────────────────────────────────
app.get('/files', async (req, res) => {
  try {
    const raw = req.query.key;
    if (!raw) return res.status(400).json({ error: 'Missing ?key=' });

    let key = normalizeStoredKey(raw);
    const ext = path.extname(key).toLowerCase();
    const mimeMap = {
      '.pdf': 'application/pdf', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
      '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp', '.heic': 'image/heic'
    };
    const fallbackCT = mimeMap[ext] || 'application/octet-stream';
    const filename = path.basename(key);

    // S3 mode
    if (S3_BUCKET) {
      const range = req.headers.range;

      const primaryKey = key;
      let head = await s3HeadKey(primaryKey);
      logFiles('S3 head primary', primaryKey, head.ok ? 'OK' : 'MISS');

      if (!head.ok) {
        const base = path.posix.basename(primaryKey);
        const alt1 = `uploads/${base}`;
        if (alt1 !== primaryKey) {
          const h2 = await s3HeadKey(alt1);
          logFiles('S3 head alt1', alt1, h2.ok ? 'OK' : 'MISS');
          if (h2.ok) { key = alt1; head = h2; }
        }
      }

      if (!head.ok) {
        const base = path.posix.basename(primaryKey);
        const alt2 = base;
        if (alt2 !== primaryKey) {
          const h3 = await s3HeadKey(alt2);
          logFiles('S3 head alt2', alt2, h3.ok ? 'OK' : 'MISS');
          if (h3.ok) { key = alt2; head = h3; }
        }
      }

      if (!head.ok) return res.status(404).json({ error: 'File not found' });

      const size = head.meta.ContentLength;
      const ct   = head.meta.ContentType || fallbackCT;

      if (range) {
        const m = /^bytes=(\d*)-(\d*)$/.exec(range);
        if (!m) return res.status(416).end();
        const start = m[1] ? parseInt(m[1], 10) : 0;
        const end   = m[2] ? parseInt(m[2], 10) : size - 1;
        if (isNaN(start) || isNaN(end) || start > end || end >= size) return res.status(416).end();

        res.status(206).set({
          'Content-Range': `bytes ${start}-${end}/${size}`,
          'Accept-Ranges': 'bytes',
          'Content-Length': end - start + 1,
          'Content-Type': ct,
          'Content-Disposition': `inline; filename="${filename}"`,
          'Cache-Control': `private, max-age=${S3_SIGNED_TTL}`,
        });

        return s3.getObject({ Bucket: S3_BUCKET, Key: key, Range: `bytes=${start}-${end}` })
          .createReadStream()
          .on('error', () => { if (!res.headersSent) res.status(500).end(); })
          .pipe(res);
      }

      res.status(200).set({
        'Content-Type': ct,
        'Content-Length': size,
        'Accept-Ranges': 'bytes',
        'Content-Disposition': `inline; filename="${filename}"`,
        'Cache-Control': `private, max-age=${S3_SIGNED_TTL}`,
      });

      return s3.getObject({ Bucket: S3_BUCKET, Key: key })
        .createReadStream()
        .on('error', () => { if (!res.headersSent) res.status(500).end(); })
        .pipe(res);
    }

    // Local mode
    const uploadsDir = path.resolve(__dirname, 'uploads');
    const candidateRels = localCandidatesFromKey(key);
    let chosenPath = null;

    for (const rel of candidateRels) {
      const p = path.resolve(uploadsDir, rel);
      if (p.startsWith(uploadsDir) && fs.existsSync(p)) { chosenPath = p; break; }
    }

    if (!chosenPath) {
      const base = path.basename(key);
      const p = path.resolve(uploadsDir, base);
      if (p.startsWith(uploadsDir) && fs.existsSync(p)) chosenPath = p;
    }

    if (!chosenPath) return res.sendStatus(404);

    const stat = fs.statSync(chosenPath);
    res.setHeader('Content-Disposition', `inline; filename="${filename}"`);

    const rangeLocal = req.headers.range;
    if (rangeLocal) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(rangeLocal);
      if (!m) return res.status(416).end();
      const start = m[1] ? parseInt(m[1], 10) : 0;
      const end   = m[2] ? parseInt(m[2], 10) : stat.size - 1;
      if (start > end || end >= stat.size) return res.status(416).end();

      res.status(206).set({
        'Content-Range': `bytes ${start}-${end}/${stat.size}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': end - start + 1,
        'Content-Type': fallbackCT,
      });

      return fs.createReadStream(chosenPath, { start, end }).pipe(res);
    }

    res.setHeader('Content-Type', fallbackCT);
    res.setHeader('Content-Length', stat.size);
    return fs.createReadStream(chosenPath).pipe(res);
  } catch (err) {
    console.error('File resolver error:', err);
    res.status(500).json({ error: 'Failed to resolve file' });
  }
});

// ─── PUBLIC PAGES (NO AUTH) ──────────────────────────────────────────────────

function fmtPublicDate(d) {
  if (!d) return '';
  return new Date(d).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
}
function fmtPublicMoney(v) {
  return '$' + (Number(v) || 0).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}
function escHtml(s) { return String(s || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }

function publicPageShell(title, bodyContent, headerTitle) {
  return `<!DOCTYPE html>
<html><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escHtml(title)}</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#f5f5f5;color:#333}
.green-header{background:white;padding:30px 20px;text-align:center;border-bottom:3px solid #1b5e20}
.green-header img{height:100px;margin-bottom:12px}
.green-header h2{color:#1b5e20;font-size:20px;font-weight:600}
.green-header .subtext{color:#666;font-size:14px;margin-top:4px}
.container{max-width:700px;margin:24px auto 40px;padding:0 16px}
.card{background:white;border-radius:12px;padding:32px;box-shadow:0 4px 20px rgba(0,0,0,0.1);margin-bottom:20px}
.subtitle{text-align:center;color:#666;margin-bottom:24px;font-size:15px}
.section{margin-bottom:20px}
.section-title{font-size:11px;font-weight:700;color:#1b5e20;text-transform:uppercase;letter-spacing:1px;margin-bottom:10px;padding-bottom:6px;border-bottom:2px solid #e8f5e9}
.detail-grid{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-bottom:20px}
.detail-item .label{font-size:12px;color:#999;text-transform:uppercase}
.detail-item .value{font-size:15px;font-weight:500;margin-top:2px}
.detail-row{display:flex;justify-content:space-between;padding:8px 0;border-bottom:1px solid #f0f0f0}
.detail-label{color:#666;font-size:14px}
.detail-value{font-weight:500;font-size:14px}
table{width:100%;border-collapse:collapse;margin:16px 0}
th{background:#e8f5e9;padding:10px 12px;text-align:left;font-size:11px;font-weight:700;text-transform:uppercase;color:#1b5e20;letter-spacing:0.5px}
td{padding:12px;border-bottom:1px solid #f0f0f0;font-size:14px}
th:last-child,td:last-child{text-align:right}
.total-row{text-align:right;padding:20px 0;border-top:3px solid #1b5e20;font-size:22px;font-weight:700;color:#1b5e20}
.buttons{display:flex;gap:16px;justify-content:center;margin-top:24px;flex-wrap:wrap}
.btn{padding:14px 36px;border-radius:10px;font-size:16px;font-weight:600;cursor:pointer;border:none;transition:all 0.2s;text-decoration:none;display:inline-block;text-align:center;min-width:180px}
.btn-accept{background:#1b5e20;color:white}
.btn-accept:hover{background:#2e7d32;transform:translateY(-1px);box-shadow:0 4px 12px rgba(27,94,32,0.3)}
.btn-decline{background:white;color:#c62828;border:2px solid #c62828}
.btn-decline:hover{background:#ffebee}
.btn:disabled{opacity:0.5;cursor:not-allowed;transform:none}
.status-badge{display:inline-block;padding:6px 16px;border-radius:20px;font-size:14px;font-weight:600}
.status-accepted{background:#e8f5e9;color:#1b5e20}
.status-declined{background:#ffebee;color:#c62828}
.status-sent{background:#fff8e1;color:#f57f17}
.status-paid{background:#e8f5e9;color:#1b5e20}
.status-overdue{background:#ffebee;color:#c62828}
.notes-input{width:100%;padding:12px;border:1px solid #ddd;border-radius:8px;font-size:14px;margin-top:8px;resize:vertical;min-height:60px;font-family:inherit}
.page-footer{text-align:center;color:#999;font-size:12px;padding:20px}
.msg{text-align:center;padding:40px;font-size:16px}
.msg.success{color:#1b5e20}
.msg.error{color:#c62828}
.contact-card{text-align:center;border:2px solid #e8f5e9;border-radius:12px;padding:28px;margin-top:24px}
.contact-card .contact-title{font-size:18px;font-weight:600;color:#1b5e20;margin-bottom:8px}
.contact-card .contact-desc{color:#666;font-size:14px;margin-bottom:16px}
.contact-card .contact-phone{font-size:20px;font-weight:700;color:#1b5e20;margin-bottom:8px}
.contact-card .contact-email{color:#666;font-size:13px}
.contact-card .contact-note{color:#999;font-size:12px;margin-top:16px}
@media(max-width:600px){.buttons{flex-direction:column}.btn{width:100%}.detail-grid{grid-template-columns:1fr}.card{padding:20px}.green-header{padding:30px 16px 20px}.green-header img{height:80px}}
</style>
</head><body>
<div class="green-header">
<img src="/assets/logo-green" alt="First Class Glass & Mirror" onerror="this.style.display='none'">
<h2>First Class Glass &amp; Mirror, Inc.</h2>
<div class="subtext">1513 Industrial Drive, Itasca, IL 60143 | 630-250-9777</div>
</div>
<div class="container">
${bodyContent}
<div class="page-footer">First Class Glass &amp; Mirror, Inc. | 1513 Industrial Drive, Itasca, IL 60143 | 630-250-9777</div>
</div>
</body></html>`;
}

// GET /public/estimate/:token — view estimate + accept/decline
app.get('/public/estimate/:token', async (req, res) => {
  try {
    const [[tok]] = await db.query(
      "SELECT * FROM public_tokens WHERE token = ? AND type = 'estimate_review' AND expiresAt > NOW()",
      [req.params.token]
    );
    if (!tok) return res.status(404).send(publicPageShell('Estimate Not Found',
      '<div class="card"><div class="msg error">This estimate link has expired or is no longer valid.</div></div>'));

    const [[est]] = await db.query(`
      SELECT e.*, c.companyName, c.name AS custName
      FROM estimates e LEFT JOIN customers c ON e.customerId = c.id
      WHERE e.id = ?
    `, [tok.estimateId]);
    if (!est) return res.status(404).send(publicPageShell('Estimate Not Found',
      '<div class="card"><div class="msg error">Estimate not found.</div></div>'));

    const [lineItems] = await db.query('SELECT * FROM estimate_line_items WHERE estimateId = ? ORDER BY sortOrder ASC, id ASC', [tok.estimateId]);

    const alreadyResponded = est.status === 'Accepted' || est.status === 'Declined';
    const statusBadge = alreadyResponded
      ? `<div style="text-align:center;margin:20px 0"><span class="status-badge ${est.status === 'Accepted' ? 'status-accepted' : 'status-declined'}" style="font-size:16px;padding:10px 24px">${est.status === 'Accepted' ? '✓ Estimate Accepted' : '✗ Estimate Declined'}</span></div>`
      : '';

    const lineItemsHtml = lineItems.map(li =>
      `<tr><td>${escHtml(li.quantity)}</td><td>${escHtml(li.description)}</td><td>${fmtPublicMoney(li.amount)}</td></tr>`
    ).join('');

    const actionsHtml = alreadyResponded ? '' : `
      <div style="margin-top:24px">
        <div class="section-title">Notes (optional)</div>
        <textarea id="notes" class="notes-input" placeholder="Add any notes or comments..."></textarea>
      </div>
      <div class="buttons">
        <button class="btn btn-accept" onclick="respond('accepted')">Accept Estimate</button>
        <button class="btn btn-decline" onclick="respond('declined')">Decline Estimate</button>
      </div>
      <script>
        var _submitting = false;
        async function respond(response) {
          if (_submitting) return;
          _submitting = true;
          var notes = document.getElementById('notes').value;
          var btns = document.querySelectorAll('.btn');
          btns.forEach(function(b){b.disabled=true;b.style.opacity='0.5'});
          try {
            var res = await fetch('/public/estimate/${req.params.token}/respond', {
              method:'POST', headers:{'Content-Type':'application/json'},
              body:JSON.stringify({response:response,notes:notes})
            });
            var data = await res.json();
            if (data.success) {
              document.querySelector('.buttons').innerHTML =
                response === 'accepted'
                  ? '<span class="status-badge status-accepted" style="font-size:18px;padding:12px 24px">✓ Estimate Accepted — Thank you!</span>'
                  : '<span class="status-badge status-declined" style="font-size:18px;padding:12px 24px">Estimate Declined</span>';
              var noteDiv = document.querySelector('.notes-input');
              if(noteDiv && noteDiv.parentNode) noteDiv.parentNode.style.display='none';
            } else { alert(data.error||'Error'); _submitting=false; btns.forEach(function(b){b.disabled=false;b.style.opacity='1'}); }
          } catch(e) { alert('Error submitting response. Please try again.'); _submitting=false; btns.forEach(function(b){b.disabled=false;b.style.opacity='1'}); }
        }
      </script>
    `;

    res.send(publicPageShell('Estimate from First Class Glass & Mirror', `
      <div class="card">
        <div class="subtitle" style="margin-top:8px">Date: ${fmtPublicDate(est.issueDate)}${est.poNumber ? ' | P.O. #' + escHtml(est.poNumber) : ''}</div>
        ${statusBadge}
        <div class="section">
          <div class="section-title">Customer</div>
          <div class="detail-grid">
            <div class="detail-item"><div class="label">Company</div><div class="value">${escHtml(est.companyName || est.custName || '')}</div></div>
            <div class="detail-item"><div class="label">Project</div><div class="value">${escHtml(est.projectName || '')}</div></div>
            <div class="detail-item" style="grid-column:1/-1"><div class="label">Location</div><div class="value">${escHtml([est.projectAddress, est.projectCity, est.projectState, est.projectZip].filter(Boolean).join(', ') || 'N/A')}</div></div>
          </div>
        </div>
        <div class="section-title">Line Items</div>
        <table>
          <thead><tr><th>Qty</th><th>Description</th><th>Amount</th></tr></thead>
          <tbody>${lineItemsHtml}</tbody>
        </table>
        ${est.taxAmount && Number(est.taxAmount) > 0 ? `<div class="detail-row"><span class="detail-label">Subtotal</span><span class="detail-value">${fmtPublicMoney(est.subtotal)}</span></div><div class="detail-row"><span class="detail-label">Tax</span><span class="detail-value">${fmtPublicMoney(est.taxAmount)}</span></div>` : ''}
        <div class="total-row">Total: ${fmtPublicMoney(est.total)}</div>
        ${actionsHtml}
      </div>
    `, 'ESTIMATE'));
  } catch (err) {
    console.error('Error rendering public estimate:', err);
    res.status(500).send(publicPageShell('Error', '<div class="card"><div class="msg error">An error occurred. Please try again later.</div></div>'));
  }
});

// POST /public/estimate/:token/respond — accept or decline
app.post('/public/estimate/:token/respond', async (req, res) => {
  try {
    const [[tok]] = await db.query(
      "SELECT * FROM public_tokens WHERE token = ? AND type = 'estimate_review' AND expiresAt > NOW()",
      [req.params.token]
    );
    if (!tok) return res.status(404).json({ error: 'Token expired or invalid.' });

    const { response, notes } = req.body || {};
    if (!response || !['accepted', 'declined'].includes(response)) {
      return res.status(400).json({ error: 'Invalid response.' });
    }

    const newStatus = response === 'accepted' ? 'Accepted' : 'Declined';

    // ═══════════════════════════════════════════════════════════════════════
    // Mark token as used IMMEDIATELY — this is the real race-condition lock
    // ═══════════════════════════════════════════════════════════════════════
    const [tokenLock] = await db.query(
      "UPDATE public_tokens SET usedAt=NOW() WHERE id=? AND usedAt IS NULL",
      [tok.id]
    );

    if (tokenLock.affectedRows === 0) {
      // Another request already claimed this token
      console.log('[Public] Token already used — duplicate request blocked');
      const [[est]] = await db.query('SELECT status FROM estimates WHERE id = ?', [tok.estimateId]);
      return res.json({ success: true, status: est?.status || newStatus, message: 'Already responded' });
    }

    // Token claimed — now update estimate status
    const [updateResult] = await db.query(
      "UPDATE estimates SET status=?, updatedAt=NOW() WHERE id=? AND status NOT IN ('Accepted','Declined')",
      [newStatus, tok.estimateId]
    );

    // Save response details on the token
    try {
      await db.query('UPDATE public_tokens SET response=?, responseNotes=?, respondedAt=NOW() WHERE id=?',
        [response, notes || null, tok.id]);
    } catch (e) { /* non-fatal */ }

    if (updateResult.affectedRows === 0) {
      // Estimate was already accepted or declined — do NOT send another email
      console.log('[Public] Estimate', tok.estimateId, 'already has final status. Skipping. (token:', req.params.token.substring(0, 8) + '...)');
      const [[est]] = await db.query('SELECT status FROM estimates WHERE id = ?', [tok.estimateId]);
      return res.json({ success: true, status: est?.status || newStatus, message: 'Already responded' });
    }

    // ═══════════════════════════════════════════════════════════════════════
    // If we reach here, THIS request is the ONE that changed the status.
    // Only THIS request sends the notification email.
    // ═══════════════════════════════════════════════════════════════════════
    console.log('[Public] Processing estimate response:', response, 'for estimateId:', tok.estimateId, '(this request won the race)');

    // Mark ALL tokens for this estimate as used (prevents other email links from triggering)
    try {
      await db.query("UPDATE public_tokens SET usedAt=COALESCE(usedAt,NOW()), response=COALESCE(response,?) WHERE estimateId=? AND type='estimate_review'",
        [response, tok.estimateId]);
    } catch (e) { /* non-fatal */ }

    // If accepted, update work order to Approved
    try {
      if (response === 'accepted') {
        const [[est]] = await db.query('SELECT id, workOrderId, status FROM estimates WHERE id = ?', [tok.estimateId]);
        const woId = est?.workOrderId;
        console.log('[DEBUG] Estimate row:', JSON.stringify(est));
        console.log('[DEBUG] woId resolved to:', woId);
        if (woId) {
          const [[prevWo]] = await db.query('SELECT status FROM work_orders WHERE id=?', [woId]);
          const [woResult] = await db.query("UPDATE work_orders SET status='Approved' WHERE id=?", [woId]);
          console.log('[DEBUG] WO update affectedRows:', woResult.affectedRows);
          await maybeLogApprovalNote(woId, prevWo?.status, 'Approved', 'System');
          await stampStatusChangedAt(woId, prevWo?.status, 'Approved');
        } else {
          console.log('[DEBUG] No workOrderId on estimate — work order NOT updated');
        }
      }
    } catch (woErr) {
      console.error('[Public Estimate] Work order update FAILED:', woErr.message, woErr.stack);
    }

    // Send exactly ONE notification email
    try {
      const [[est]] = await db.query(`
        SELECT e.*, c.companyName, c.name AS custName
        FROM estimates e LEFT JOIN customers c ON e.customerId = c.id WHERE e.id = ?
      `, [tok.estimateId]);
      const { transport, settings } = await createEmailTransport();
      const custLabel = est.companyName || est.custName || tok.recipientEmail;
      await transport.sendMail({
        from: `"CRM Notification" <${settings.senderEmail}>`,
        to: settings.senderEmail,
        subject: `Estimate ${newStatus} — ${custLabel} — ${est.projectName || 'N/A'}`,
        text: `${custLabel} has ${response} the estimate for ${est.projectName || 'N/A'}.\n\nTotal: $${Number(est.total || 0).toFixed(2)}\nDate: ${new Date().toLocaleString()}\n${notes ? 'Customer Notes: ' + notes : ''}`,
      });
      console.log('[Public] Notification email sent for estimate', tok.estimateId, '- response:', response);
    } catch (emailErr) {
      console.warn('[Public] Failed to send notification email (non-fatal):', emailErr.message);
    }

    res.json({ success: true, status: newStatus });
  } catch (err) {
    console.error('[Public] Error processing estimate response:', err.message, err.stack);
    res.status(500).json({ error: 'Failed to process response.' });
  }
});

// ─── PHASE 3: PUBLIC CONTRACT SIGNING (no auth, tokenized) ──────────────────
// Registered at both /public/... and /api/public/... so the SignContract page
// works regardless of which prefix the frontend calls.

// GET contract display data (does NOT mark the token used)
app.get(['/public/contract/:token', '/api/public/contract/:token'], async (req, res) => {
  try {
    const [[tok]] = await db.query(
      "SELECT * FROM public_tokens WHERE token = ? AND type = 'contract'",
      [req.params.token]
    );
    if (!tok) return res.json({ status: 'invalid' });
    if (tok.usedAt) return res.json({ status: 'already_signed' });
    if (tok.expiresAt && new Date(tok.expiresAt) < new Date()) return res.json({ status: 'invalid' });

    const { contract, data } = await loadResidentialContractData(tok.workOrderId);
    const backendBase = `${req.headers['x-forwarded-proto'] || req.protocol || 'https'}://${req.get('host')}`;
    const pdfUrl = contract.generatedPdfPath
      ? `${backendBase}/files?key=${encodeURIComponent(contract.generatedPdfPath)}`
      : null;

    res.json({
      status: 'ok',
      workOrderId: tok.workOrderId,
      pdfUrl,
      contractNumber: data.contractNumber,
      customer: data.customer,
      siteAddress: data.siteAddress,
      billingAddress: data.billingAddress,
      projectAddress: data.siteAddress,
      scopeOfWork: data.scopeOfWork,
      county: data.county,
      downPaymentPercent: data.downPaymentPercent,
      contractTotal: data.contractTotal,
      startDate: data.startDate,
      completionDate: data.completionDate,
    });
  } catch (err) {
    console.error('[Public] contract get error:', err.message);
    res.status(500).json({ status: 'error', error: 'Failed to load contract.' });
  }
});

// POST sign — ATOMIC LOCK FIRST, then sign + render + confirmation emails
app.post(['/public/contract/:token/sign', '/api/public/contract/:token/sign'], async (req, res) => {
  try {
    const token = req.params.token;
    const [[tok]] = await db.query(
      "SELECT * FROM public_tokens WHERE token = ? AND type = 'contract'",
      [token]
    );
    if (!tok) return res.status(404).json({ error: 'This contract link is invalid.' });
    if (tok.expiresAt && new Date(tok.expiresAt) < new Date()) {
      return res.status(410).json({ error: 'This contract link has expired.' });
    }

    // ── ATOMIC LOCK ──────────────────────────────────────────────────────────
    const [lock] = await db.query(
      "UPDATE public_tokens SET usedAt=NOW() WHERE token=? AND type='contract' AND usedAt IS NULL",
      [token]
    );
    if (lock.affectedRows === 0) {
      return res.status(409).json({ error: 'This contract has already been signed.' });
    }

    const b = req.body || {};
    const signerName = (b.signerName || '').trim();
    const signatureData = b.signatureData || '';
    if (!signerName || !signatureData) {
      // release the lock so a valid retry can proceed
      await db.query("UPDATE public_tokens SET usedAt=NULL WHERE token=? AND type='contract'", [token]);
      return res.status(400).json({ error: 'Full legal name and signature are required.' });
    }

    const wid = tok.workOrderId;
    await db.query(
      "UPDATE residential_contracts SET status='Signed', signerName=?, signedAt=NOW(), signatureData=?, updatedAt=NOW() WHERE workOrderId=?",
      [signerName, signatureData, wid]
    );
    const signedPdfPath = await renderSignedResidentialContractPdf(wid);
    await db.query('UPDATE public_tokens SET response=?, respondedAt=NOW() WHERE id=?', ['signed', tok.id]);

    // Confirmation emails (customer + office), once
    try {
      const { transport, settings } = await createEmailTransport();
      const [[wo]] = await db.query('SELECT customer, customerEmail FROM work_orders WHERE id = ?', [wid]);
      const office = settings.senderEmail;
      const recipients = [tok.recipientEmail, office].filter(Boolean);
      if (recipients.length) {
        await transport.sendMail({
          from: `"${settings.senderName || 'First Class Glass'}" <${settings.senderEmail}>`,
          to: recipients.join(','),
          subject: `Residential Contract signed — ${wo?.customer || 'Customer'}`,
          text: `The residential contract for ${wo?.customer || 'the work order'} was signed by ${signerName} on ${new Date().toLocaleString()}.`,
        });
      }
    } catch (mailErr) {
      console.warn('[Public] contract confirmation email failed (non-fatal):', mailErr.message);
    }

    res.json({ success: true, signedPdfPath });
  } catch (err) {
    console.error('[Public] contract sign error:', err.message, err.stack);
    res.status(500).json({ error: 'Failed to sign contract.' });
  }
});

// ─── PUBLIC ESTIMATE ACCEPT/DECLINE (no auth, tokenized) ────────────────────
// GET display data for the response page (does NOT mark the token used)
app.get(['/public/estimate-response/:token', '/api/public/estimate-response/:token'], async (req, res) => {
  try {
    const [[tok]] = await db.query(
      "SELECT * FROM public_tokens WHERE token = ? AND type = 'estimate_response'",
      [req.params.token]
    );
    if (!tok) return res.json({ status: 'invalid' });
    if (tok.expiresAt && new Date(tok.expiresAt) < new Date()) return res.json({ status: 'invalid' });
    if (tok.usedAt) {
      const resp = tok.response === 'accept' ? 'Accepted' : (tok.response === 'decline' ? 'Declined' : 'Responded');
      return res.json({ status: 'already_responded', response: resp });
    }

    const [[wo]] = await db.query(
      'SELECT id, customer, siteLocation, siteAddress, billingAddress, workOrderNumber FROM work_orders WHERE id = ?',
      [tok.workOrderId]
    );
    let pdfUrl = null, amount = null;
    if (tok.estimatePdfId) {
      const [[pdf]] = await db.query('SELECT filename, amount FROM work_order_estimate_pdfs WHERE id = ?', [tok.estimatePdfId]);
      if (pdf) {
        const backendBase = `${req.headers['x-forwarded-proto'] || req.protocol || 'https'}://${req.get('host')}`;
        pdfUrl = `${backendBase}/files?key=${encodeURIComponent(pdf.filename)}`;
        amount = pdf.amount;
      }
    }

    res.json({
      status: 'ok',
      workOrderId: tok.workOrderId,
      workOrderNumber: wo?.workOrderNumber || null,
      customer: wo?.customer || '',
      siteAddress: wo?.siteAddress || wo?.siteLocation || wo?.billingAddress || '',
      amount,
      pdfUrl,
    });
  } catch (err) {
    console.error('[Public] estimate-response get error:', err.message);
    res.status(500).json({ status: 'error', error: 'Failed to load estimate.' });
  }
});

// POST accept/decline — ATOMIC LOCK FIRST, then WO status + estimate status + office email
app.post(['/public/estimate-response/:token', '/api/public/estimate-response/:token'], async (req, res) => {
  try {
    const token = req.params.token;
    const action = String((req.body && req.body.action) || '').toLowerCase();
    if (!['accept', 'decline'].includes(action)) {
      return res.status(400).json({ error: 'Invalid action.' });
    }

    const [[tok]] = await db.query(
      "SELECT * FROM public_tokens WHERE token = ? AND type = 'estimate_response'",
      [token]
    );
    if (!tok) return res.status(404).json({ error: 'This estimate link is invalid.' });
    if (tok.expiresAt && new Date(tok.expiresAt) < new Date()) {
      return res.status(410).json({ error: 'This estimate link has expired.' });
    }

    // ── ATOMIC LOCK ──────────────────────────────────────────────────────────
    const [lock] = await db.query(
      "UPDATE public_tokens SET usedAt=NOW(), response=? WHERE token=? AND type='estimate_response' AND usedAt IS NULL",
      [action, token]
    );
    if (lock.affectedRows === 0) {
      return res.status(409).json({ error: 'This estimate has already been responded to.' });
    }
    await db.query('UPDATE public_tokens SET respondedAt=NOW() WHERE id=?', [tok.id]);

    const wid = tok.workOrderId;
    // Use the SAME working status-update form as /work-orders/:id/status
    // (plain `UPDATE work_orders SET status = ? WHERE id = ?`, no updatedAt — avoids the old bug)
    const newWoStatus = action === 'accept' ? canonStatus('Approved') : canonStatus('Declined');
    const [[prevWo]] = await db.execute('SELECT status FROM work_orders WHERE id = ?', [wid]);
    await db.execute('UPDATE work_orders SET status = ? WHERE id = ?', [newWoStatus, wid]);
    await maybeLogApprovalNote(wid, prevWo?.status, newWoStatus, 'System');
    await stampStatusChangedAt(wid, prevWo?.status, newWoStatus);

    // Mark this estimate PDF Approved/Declined (same column the per-card dropdown uses)
    if (tok.estimatePdfId) {
      const pdfStatus = action === 'accept' ? 'Approved' : 'Declined';
      await db.query(
        'UPDATE work_order_estimate_pdfs SET status = ? WHERE id = ? AND workOrderId = ?',
        [pdfStatus, tok.estimatePdfId, wid]
      );
    }

    // Office notification (one only — the atomic lock above guarantees only the
    // request that won usedAt reaches here; the GET route never sends).
    try {
      const { transport, settings } = await createEmailTransport();
      const [[wo]] = await db.query('SELECT customer, workOrderNumber FROM work_orders WHERE id = ?', [wid]);
      console.log(`[estimate-response] sending ONE office notification — action=${action} WO=${wid} (won atomic lock)`);
      await transport.sendMail({
        from: `"CRM Notification" <${settings.senderEmail}>`,
        to: settings.senderEmail,
        subject: `Estimate ${action === 'accept' ? 'ACCEPTED' : 'DECLINED'} — ${wo?.customer || 'Customer'} (WO ${wo?.workOrderNumber || wid})`,
        text: `The customer ${action === 'accept' ? 'ACCEPTED' : 'DECLINED'} the estimate for ${wo?.customer || 'this work order'} (WO ${wo?.workOrderNumber || wid}) on ${new Date().toLocaleString()}.\nWork order status set to ${newWoStatus}.`,
      });
    } catch (mailErr) {
      console.warn('[Public] estimate-response office email failed (non-fatal):', mailErr.message);
    }

    res.json({ success: true, action, status: newWoStatus });
  } catch (err) {
    console.error('[Public] estimate-response error:', err.message, err.stack);
    res.status(500).json({ error: 'Failed to record response.' });
  }
});

// GET /public/invoice/:token — view invoice + pay
app.get('/public/invoice/:token', async (req, res) => {
  try {
    const [[tok]] = await db.query(
      "SELECT * FROM public_tokens WHERE token = ? AND type = 'invoice_payment' AND expiresAt > NOW()",
      [req.params.token]
    );
    if (!tok) return res.status(404).send(publicPageShell('Invoice Not Found',
      '<div class="card"><div class="msg error">This invoice link has expired or is no longer valid.</div></div>'));

    const [[inv]] = await db.query(`
      SELECT i.*, c.companyName, c.name AS custName
      FROM invoices i LEFT JOIN customers c ON i.customerId = c.id
      WHERE i.id = ?
    `, [tok.invoiceId]);
    if (!inv) return res.status(404).send(publicPageShell('Invoice Not Found',
      '<div class="card"><div class="msg error">Invoice not found.</div></div>'));

    const [lineItems] = await db.query('SELECT * FROM invoice_line_items WHERE invoiceId = ? ORDER BY sortOrder ASC, id ASC', [tok.invoiceId]);

    const isPaid = inv.status === 'Paid';
    const balanceDue = Number(inv.balanceDue ?? inv.total) || 0;
    const isOverdue = inv.dueDate && new Date(inv.dueDate) < new Date() && !isPaid;

    const paymentSuccess = req.query.payment === 'success';

    let statusHtml = '';
    if (isPaid || paymentSuccess) {
      statusHtml = `<div style="text-align:center;margin:20px 0"><span class="status-badge status-paid" style="font-size:16px;padding:10px 24px">✓ Paid${inv.paidAt ? ' on ' + fmtPublicDate(inv.paidAt) : ''} — Thank you!</span></div>`;
    } else if (isOverdue) {
      statusHtml = `<div style="text-align:center;margin:20px 0"><span class="status-badge status-overdue" style="font-size:16px;padding:10px 24px">Overdue</span></div>`;
    }

    const lineItemsHtml = lineItems.map(li =>
      `<tr><td>${escHtml(li.quantity)}</td><td>${escHtml(li.description)}</td><td>${fmtPublicMoney(li.amount)}</td></tr>`
    ).join('');

    const showContactPay = !isPaid && !paymentSuccess && balanceDue > 0;

    const payHtml = showContactPay ? `
      <div class="contact-card">
        <div class="contact-title">Ready to pay?</div>
        <div class="contact-desc">To arrange payment, please contact us:</div>
        <div class="contact-phone">630-250-9777</div>
        <div class="contact-email">jefflawson360@yahoo.com</div>
        <div class="contact-note">We accept checks, ACH bank transfers, and credit cards.<br>Online payment coming soon.</div>
      </div>
    ` : '';

    res.send(publicPageShell('Invoice from First Class Glass & Mirror', `
      <div class="card">
        <div class="subtitle" style="margin-top:8px">Date: ${fmtPublicDate(inv.issueDate)}${inv.dueDate ? ' | Due: ' + fmtPublicDate(inv.dueDate) : ''}</div>
        ${statusHtml}
        <div class="section">
          <div class="section-title">Customer</div>
          <div class="detail-grid">
            <div class="detail-item"><div class="label">Company</div><div class="value">${escHtml(inv.companyName || inv.custName || '')}</div></div>
            <div class="detail-item"><div class="label">Project</div><div class="value">${escHtml(inv.projectName || inv.shipToName || '')}</div></div>
            <div class="detail-item" style="grid-column:1/-1"><div class="label">Location</div><div class="value">${escHtml([inv.shipToAddress || inv.projectAddress, inv.shipToCity || inv.projectCity, inv.shipToState || inv.projectState, inv.shipToZip || inv.projectZip].filter(Boolean).join(', ') || 'N/A')}</div></div>
            ${inv.poNumber ? `<div class="detail-item"><div class="label">P.O. #</div><div class="value">${escHtml(inv.poNumber)}</div></div>` : ''}
          </div>
        </div>
        <div class="section-title">Line Items</div>
        <table>
          <thead><tr><th>Qty</th><th>Description</th><th>Amount</th></tr></thead>
          <tbody>${lineItemsHtml}</tbody>
        </table>
        ${inv.taxAmount && Number(inv.taxAmount) > 0 ? `<div class="detail-row"><span class="detail-label">Subtotal</span><span class="detail-value">${fmtPublicMoney(inv.subtotal)}</span></div><div class="detail-row"><span class="detail-label">Tax</span><span class="detail-value">${fmtPublicMoney(inv.taxAmount)}</span></div>` : ''}
        <div class="total-row">Total: ${fmtPublicMoney(inv.total)}</div>
        ${!isPaid && !paymentSuccess && balanceDue > 0 && balanceDue !== Number(inv.total) ? `<div style="text-align:right;font-size:16px;font-weight:600;color:#c62828;margin-top:8px">Balance Due: ${fmtPublicMoney(balanceDue)}</div>` : ''}
        ${inv.terms ? `<div class="section" style="margin-top:16px"><div class="section-title">Terms</div><p style="font-size:13px;color:#666;line-height:1.5">${escHtml(inv.terms)}</p></div>` : ''}
        ${payHtml}
      </div>
    `, `INVOICE #${escHtml(inv.invoiceNumber)}`));
  } catch (err) {
    console.error('Error rendering public invoice:', err);
    res.status(500).send(publicPageShell('Error', '<div class="card"><div class="msg error">An error occurred. Please try again later.</div></div>'));
  }
});

// POST /public/invoice/:token/pay — create Stripe Checkout Session with card or ACH
app.post('/public/invoice/:token/pay', async (req, res) => {
  try {
    const [[tok]] = await db.query(
      "SELECT * FROM public_tokens WHERE token = ? AND type = 'invoice_payment' AND expiresAt > NOW()",
      [req.params.token]
    );
    if (!tok) return res.status(404).json({ error: 'This payment link has expired or is no longer valid.' });

    const [[inv]] = await db.query(`
      SELECT i.*, c.companyName, c.name AS custName
      FROM invoices i LEFT JOIN customers c ON i.customerId = c.id WHERE i.id = ?
    `, [tok.invoiceId]);
    if (!inv) return res.status(404).json({ error: 'Invoice not found.' });

    if (inv.status === 'Paid') return res.json({ url: `/public/invoice/${req.params.token}?payment=success` });

    const paymentMethod = req.body?.paymentMethod || 'card';
    const stripe = await getStripeInstance();
    const balanceDue = Number(inv.balanceDue ?? inv.total) || 0;
    const appUrl = await getAppPublicUrl(req);

    // Calculate processing fee
    let processingFee;
    let paymentMethodTypes;
    if (paymentMethod === 'ach') {
      processingFee = Math.round(Math.min(balanceDue * 0.008, 5.00) * 100) / 100;
      paymentMethodTypes = ['us_bank_account'];
    } else {
      processingFee = Math.round((balanceDue * 0.029 + 0.30) * 100) / 100;
      paymentMethodTypes = ['card'];
    }
    const totalCharge = Math.round((balanceDue + processingFee) * 100) / 100;

    const lineItems = [
      {
        price_data: {
          currency: 'usd',
          product_data: {
            name: `Invoice #${inv.invoiceNumber} — First Class Glass & Mirror`,
            description: inv.projectName || inv.shipToName || 'Services rendered',
          },
          unit_amount: Math.round(balanceDue * 100),
        },
        quantity: 1,
      },
      {
        price_data: {
          currency: 'usd',
          product_data: {
            name: 'Processing Fee',
            description: paymentMethod === 'ach' ? 'ACH processing fee (0.8%, max $5)' : 'Card processing fee (2.9% + $0.30)',
          },
          unit_amount: Math.round(processingFee * 100),
        },
        quantity: 1,
      },
    ];

    const sessionParams = {
      payment_method_types: paymentMethodTypes,
      line_items: lineItems,
      mode: 'payment',
      success_url: `${appUrl}/public/invoice/${req.params.token}?payment=success`,
      cancel_url: `${appUrl}/public/invoice/${req.params.token}`,
      customer_email: tok.recipientEmail || undefined,
      metadata: {
        invoiceId: String(inv.id),
        invoiceNumber: inv.invoiceNumber || '',
        token: req.params.token,
        paymentMethod,
        processingFee: String(processingFee),
        invoiceAmount: String(balanceDue),
      },
    };

    // ACH requires additional options
    if (paymentMethod === 'ach') {
      sessionParams.payment_method_options = {
        us_bank_account: {
          financial_connections: { permissions: ['payment_method'] },
        },
      };
    }

    const session = await stripe.checkout.sessions.create(sessionParams);

    // Record pending payment
    await db.query(
      'INSERT INTO payments (invoiceId, amount, paymentMethod, stripeSessionId, status, customerEmail) VALUES (?, ?, ?, ?, ?, ?)',
      [inv.id, totalCharge, paymentMethod, session.id, 'pending', tok.recipientEmail || null]
    );

    res.json({ url: session.url });
  } catch (err) {
    console.error('Error creating Stripe session:', err);
    res.status(500).json({ error: 'Failed to start payment: ' + err.message });
  }
});


// ─── SIGNED-DOCUMENT HASH INDEX ─────────────────────────────────────────────
//
// Backs the field app's "recovered sign-offs" dedupe. The pre-failsafe app wrote
// every signed PDF to the OS cache and never cleaned up — success or failure — so
// the recovery sweep surfaced ~10 months of signed documents, the overwhelming
// majority of which uploaded fine at the time and are already on the server. The app
// SHA-256s each recovered file and asks here whether those exact bytes already exist.
// A match is the only thing that authorises deleting a local copy, so this must be
// exact-bytes, never heuristic.
//
// WHERE SIGNED PDFS LIVE (audited against prod):
//   • work_orders.photoPath — a CSV of keys; the annotator's output lands here as
//     uploads/WO-<tag>_<YYYY-MM-DD>_SIGNED_<epochMs>.pdf. 131 refs across 104 rows;
//     this is the only column carrying sign-off sheets.
//   • residential_contracts.signedPdfPath — where POST /residential-contract/
//     sign-infield stores uploads/residential_contract_signed_<woId>_<ts>.pdf.
//     Currently 0 rows (10 contracts, all Draft), but the path is live code.
//   • work_orders.pdfPath / estimatePdfPath / poPdfPath / signaturePath and
//     work_order_estimate_pdfs / invoices hold NO signed documents (verified 0).
// Plus an S3 key-shape sweep, so a signed PDF whose DB row was lost is still
// recognised as present on the server. Widening the index can only ever turn a
// "genuine orphan" into a confirmed duplicate — it can never cause a false match,
// because matching is on full content hash.
const SIGNOFF_KEY_RE = /(_SIGNED_|-signed\.pdf$|residential_contract_signed_)/i;

async function ensureSignoffHashTable() {
  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS signoff_hashes (
        id          INT AUTO_INCREMENT PRIMARY KEY,
        s3Key       VARCHAR(512) NOT NULL,
        sha256      CHAR(64) NOT NULL,
        size        BIGINT NOT NULL,
        workOrderId INT NULL,
        source      VARCHAR(40) NULL,
        hashedAt    DATETIME DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY uniq_signoff_key (s3Key(255)),
        INDEX idx_signoff_sha (sha256),
        INDEX idx_signoff_wo (workOrderId)
      )
    `);
    console.log('[Signoffs] signoff_hashes table ready');
  } catch (e) {
    console.warn('[Signoffs] Could not create signoff_hashes table:', e.message);
  }
}
ensureSignoffHashTable().catch(() => {});

// Every signed-document key we know about, with the work order it belongs to.
async function collectSignoffKeys() {
  const out = new Map(); // key -> { workOrderId, source }
  const add = (key, workOrderId, source) => {
    if (!key) return;
    const k = String(key).trim();
    if (!k) return;
    const prev = out.get(k);
    // A DB-derived work order beats a key-name guess.
    if (!prev || (prev.workOrderId == null && workOrderId != null)) out.set(k, { workOrderId, source });
  };

  try {
    const [rows] = await db.query(
      "SELECT id, photoPath FROM work_orders WHERE photoPath LIKE '%\\_SIGNED\\_%' OR photoPath LIKE '%-signed.pdf%' OR photoPath LIKE '%residential\\_contract\\_signed\\_%'"
    );
    for (const r of rows) {
      for (const raw of String(r.photoPath || '').split(',')) {
        const k = raw.trim();
        if (k && SIGNOFF_KEY_RE.test(k)) add(k, r.id, 'work_orders.photoPath');
      }
    }
  } catch (e) { console.warn('[Signoffs] photoPath scan failed:', e.message); }

  try {
    const [rows] = await db.query('SELECT workOrderId, signedPdfPath FROM residential_contracts WHERE signedPdfPath IS NOT NULL');
    for (const r of rows) add(r.signedPdfPath, r.workOrderId, 'residential_contracts.signedPdfPath');
  } catch (e) { console.warn('[Signoffs] contract scan failed:', e.message); }

  // S3 key-shape sweep — catches signed PDFs whose DB reference was lost.
  if (S3_BUCKET) {
    try {
      let token;
      do {
        const page = await s3.listObjectsV2({ Bucket: S3_BUCKET, Prefix: 'uploads/', ContinuationToken: token }).promise();
        for (const o of page.Contents || []) {
          if (!SIGNOFF_KEY_RE.test(o.Key)) continue;
          if (out.has(o.Key)) continue;
          // Best-effort work order from uploads/WO-<tag>_..., where <tag> may be a
          // work order id or a PO/customer reference.
          let woId = null;
          const m = /uploads\/WO-([^_]+)_/i.exec(o.Key);
          if (m && /^\d+$/.test(m[1])) {
            const [[hit]] = await db.query('SELECT id FROM work_orders WHERE id = ?', [Number(m[1])]);
            if (hit) woId = hit.id;
          }
          add(o.Key, woId, 's3-prefix-sweep');
        }
        token = page.IsTruncated ? page.NextContinuationToken : null;
      } while (token);
    } catch (e) { console.warn('[Signoffs] S3 sweep failed:', e.message); }
  }

  return out;
}

// Fetch + hash anything not already cached. Runs once per key, ever.
async function refreshSignoffHashes() {
  const keys = await collectSignoffKeys();
  const [cached] = await db.query('SELECT s3Key FROM signoff_hashes');
  const have = new Set(cached.map((r) => r.s3Key));
  const todo = [...keys.entries()].filter(([k]) => !have.has(k));

  let hashed = 0, failed = 0;
  for (const [key, meta] of todo) {
    try {
      let buf;
      if (S3_BUCKET) {
        const obj = await s3.getObject({ Bucket: S3_BUCKET, Key: key }).promise();
        buf = obj.Body;
      } else {
        buf = fs.readFileSync(path.resolve(__dirname, key));
      }
      const sha = crypto.createHash('sha256').update(buf).digest('hex');
      await db.query(
        `INSERT INTO signoff_hashes (s3Key, sha256, size, workOrderId, source)
         VALUES (?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE sha256=VALUES(sha256), size=VALUES(size),
                                 workOrderId=COALESCE(VALUES(workOrderId), workOrderId),
                                 source=VALUES(source), hashedAt=NOW()`,
        [key, sha, buf.length, meta.workOrderId, meta.source]
      );
      hashed += 1;
    } catch (e) {
      failed += 1;
      if (failed <= 5) console.warn(`[Signoffs] could not hash ${key}: ${e.message}`);
    }
  }
  // Prune rows whose object no longer exists — a cached hash MUST NOT outlive the
  // file it describes. A stale row would report "already uploaded" for a document
  // that is no longer on the server, and the app treats a match as authorisation to
  // delete the local copy. That would destroy the only remaining copy of a genuine
  // sign-off. Observed for real: a key uploaded and removed again minutes later.
  let pruned = 0;
  try {
    const live = [...keys.keys()];
    if (live.length) {
      const [del] = await db.query(
        `DELETE FROM signoff_hashes WHERE s3Key NOT IN (${live.map(() => '?').join(',')})`,
        live
      );
      pruned = del.affectedRows || 0;
    } else {
      const [del] = await db.query('DELETE FROM signoff_hashes');
      pruned = del.affectedRows || 0;
    }
  } catch (e) { console.warn('[Signoffs] prune failed:', e.message); }

  if (hashed || failed || pruned) {
    console.log(`[Signoffs] hash index refreshed: +${hashed} hashed, -${pruned} pruned, ${failed} unreadable, ${keys.size} known keys`);
  }
  return { known: keys.size, hashed, pruned, failed };
}


// ─── IDEMPOTENT SIGNED-PDF UPLOADS ──────────────────────────────────────────
//
// The field app retries an upload whenever it doesn't see a 2xx — including the case
// where the upload actually succeeded and only the RESPONSE was lost (dead spot,
// backgrounded app, timeout after the body was accepted). Without a content check
// that produces a second identical sign-off on the work order, which is exactly the
// duplication Mark is seeing.
//
// So: hash the incoming bytes and compare against the signed documents already on
// THAT work order. Identical content -> report success with the existing document and
// store nothing new, which makes retry-after-lost-response safe and lets the queue
// clear normally. Different content is a genuinely new or re-signed document and is
// stored as usual.
//
// Scoped to signed documents (SIGNOFF_KEY_RE). Ordinary attachments may legitimately
// be re-uploaded and are left alone.

async function sha256OfKey(key) {
  if (S3_BUCKET) {
    const obj = await s3.getObject({ Bucket: S3_BUCKET, Key: key }).promise();
    return { sha: crypto.createHash('sha256').update(obj.Body).digest('hex'), size: obj.Body.length };
  }
  const buf = fs.readFileSync(path.resolve(__dirname, key));
  return { sha: crypto.createHash('sha256').update(buf).digest('hex'), size: buf.length };
}

// Hash for a key, using the cache and filling it on a miss.
async function cachedHashForKey(key, workOrderId = null) {
  const [[hit]] = await db.query('SELECT sha256, size FROM signoff_hashes WHERE s3Key = ? LIMIT 1', [key]);
  if (hit) return hit.sha256;
  try {
    const { sha, size } = await sha256OfKey(key);
    await db.query(
      `INSERT INTO signoff_hashes (s3Key, sha256, size, workOrderId, source)
       VALUES (?, ?, ?, ?, 'upload-dedupe')
       ON DUPLICATE KEY UPDATE sha256=VALUES(sha256), size=VALUES(size),
                               workOrderId=COALESCE(VALUES(workOrderId), workOrderId), hashedAt=NOW()`,
      [key, sha, size, workOrderId]
    );
    return sha;
  } catch (e) {
    console.warn(`[Signoffs] could not hash ${key}: ${e.message}`);
    return null;
  }
}

/** Every signed-document key currently attached to a work order. */
async function existingSignoffKeysForWo(wid) {
  const keys = [];
  const [[wo]] = await db.query('SELECT photoPath FROM work_orders WHERE id = ?', [wid]);
  for (const raw of String(wo?.photoPath || '').split(',')) {
    const k = raw.trim();
    if (k && SIGNOFF_KEY_RE.test(k)) keys.push(k);
  }
  const [[rc]] = await db.query('SELECT signedPdfPath FROM residential_contracts WHERE workOrderId = ? LIMIT 1', [wid]);
  if (rc?.signedPdfPath) keys.push(rc.signedPdfPath);
  return keys;
}

/**
 * Is `newKey`'s content already on this work order?
 * @returns {Promise<{duplicate:boolean, existingKey?:string, sha?:string}>}
 */
async function findDuplicateSignoffOnWo(wid, newKey) {
  const newSha = await cachedHashForKey(newKey, wid);
  if (!newSha) return { duplicate: false };
  for (const k of await existingSignoffKeysForWo(wid)) {
    if (k === newKey) continue;
    const sha = await cachedHashForKey(k, wid);
    if (sha && sha === newSha) return { duplicate: true, existingKey: k, sha: newSha };
  }
  return { duplicate: false, sha: newSha };
}

/** Drop a redundant just-uploaded object and forget its cache row. */
async function discardRedundantUpload(key) {
  try { await deleteStoredFileByKey(key); } catch (e) { console.warn('[Signoffs] discard failed:', e.message); }
  try { await db.query('DELETE FROM signoff_hashes WHERE s3Key = ?', [key]); } catch {}
}

// POST /api/signoffs/hashes
// Body: [{ hash, size }]  (or { hashes: [...] })
// Returns one row per input: { hash, matched, workOrderId, workOrderLabel, s3Key }
app.post('/api/signoffs/hashes', authenticate, async (req, res) => {
  try {
    const body = coerceBody(req);
    const list = Array.isArray(body) ? body : Array.isArray(body?.hashes) ? body.hashes : null;
    if (!list) return res.status(400).json({ error: 'Body must be an array of { hash, size }.' });
    if (list.length > 1000) return res.status(413).json({ error: 'Too many hashes in one request (max 1000).' });

    const stats = await refreshSignoffHashes();

    const wanted = list
      .map((x) => String(x?.hash || '').trim().toLowerCase())
      .filter((h) => /^[0-9a-f]{64}$/.test(h));

    let byHash = new Map();
    if (wanted.length) {
      const [rows] = await db.query(
        `SELECT h.sha256, h.s3Key, h.size, h.workOrderId, w.customer, w.siteLocation
           FROM signoff_hashes h
           LEFT JOIN work_orders w ON w.id = h.workOrderId
          WHERE h.sha256 IN (${wanted.map(() => '?').join(',')})`,
        wanted
      );
      for (const r of rows) if (!byHash.has(r.sha256)) byHash.set(r.sha256, r);
    }

    const results = list.map((x) => {
      const hash = String(x?.hash || '').trim().toLowerCase();
      const hit = byHash.get(hash);
      if (!hit) return { hash, matched: false, workOrderId: null, workOrderLabel: null, s3Key: null };
      const label = hit.workOrderId
        ? `#${hit.workOrderId}${hit.customer ? ` — ${hit.customer}` : ''}${hit.siteLocation ? ` (${hit.siteLocation})` : ''}`
        : 'on server (not linked to a work order)';
      return {
        hash,
        matched: true,
        workOrderId: hit.workOrderId ?? null,
        workOrderLabel: label,
        s3Key: hit.s3Key,
      };
    });

    const matched = results.filter((r) => r.matched).length;
    console.log(`[Signoffs] hash check: ${list.length} submitted, ${matched} matched (index: ${stats.known} keys)`);
    res.json({ index: stats, checked: list.length, matched, results });
  } catch (err) {
    console.error('[Signoffs] hash check error:', err);
    res.status(500).json({ error: 'Failed to check signed-document hashes: ' + err.message });
  }
});

// GET /api/work-orders/near?date=YYYY-MM-DD&days=5
// Work orders whose scheduledDate or statusChangedAt sits within ±days of a capture
// date, nearest first. Lets a recovered sign-off be identified from when it was
// captured instead of by scrolling the whole work-order list.
app.get('/api/work-orders/near', authenticate, async (req, res) => {
  try {
    const date = String(req.query.date || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'date must be YYYY-MM-DD' });
    const days = Math.min(Math.max(parseInt(req.query.days, 10) || 5, 1), 60);

    const [rows] = await db.query(
      `SELECT w.id, w.customer, w.siteLocation, w.siteAddress, w.poNumber, w.status,
              w.scheduledDate, w.statusChangedAt,
              LEAST(
                COALESCE(ABS(DATEDIFF(w.scheduledDate, ?)), 9999),
                COALESCE(ABS(DATEDIFF(w.statusChangedAt, ?)), 9999)
              ) AS daysAway
         FROM work_orders w
        WHERE ABS(DATEDIFF(w.scheduledDate, ?)) <= ?
           OR ABS(DATEDIFF(w.statusChangedAt, ?)) <= ?
        ORDER BY daysAway ASC, w.scheduledDate DESC
        LIMIT 40`,
      [date, date, date, days, date, days]
    );
    res.json(rows.map((r) => ({ ...r, daysAway: Number(r.daysAway) })));
  } catch (err) {
    console.error('[Signoffs] near-date lookup error:', err);
    res.status(500).json({ error: 'Failed to load nearby work orders: ' + err.message });
  }
});

// ─── STRIPE WEBHOOK HANDLER ────────────────────────────────────────────────
async function handleStripeWebhook(req, res) {
  let event;
  try {
    const stripe = await getStripeInstance();
    const sig = req.headers['stripe-signature'];
    const webhookSecret = STRIPE_WEBHOOK_SECRET || (await (async () => {
      try {
        const [[s]] = await db.query('SELECT stripeWebhookSecret FROM email_settings WHERE id = 1');
        return s?.stripeWebhookSecret || '';
      } catch (e) { return ''; }
    })());

    if (webhookSecret) {
      event = stripe.webhooks.constructEvent(req.body, sig, webhookSecret);
    } else {
      // No webhook secret configured, parse raw body
      event = JSON.parse(req.body.toString());
      console.warn('[Stripe] No webhook secret configured — skipping signature verification');
    }
  } catch (err) {
    console.error('[Stripe] Webhook signature verification failed:', err.message);
    return res.status(400).json({ error: 'Webhook verification failed.' });
  }

  try {
    if (event.type === 'checkout.session.completed') {
      const session = event.data.object;
      const invoiceId = session.metadata?.invoiceId;
      if (!invoiceId) {
        console.warn('[Stripe] checkout.session.completed without invoiceId in metadata');
        return res.json({ received: true });
      }

      const amountPaid = (session.amount_total || 0) / 100;
      const paymentIntent = session.payment_intent || null;
      const paidVia = session.metadata?.paymentMethod || 'card';

      // Update invoice — paidAmount is the invoice amount (without fee)
      const invoiceAmount = Number(session.metadata?.invoiceAmount || amountPaid);
      await db.query(
        "UPDATE invoices SET status='Paid', paidAt=NOW(), paidAmount=?, stripePaymentIntentId=?, paymentMethod=?, updatedAt=NOW() WHERE id=?",
        [invoiceAmount, paymentIntent, paidVia, invoiceId]
      );

      // Update balanceDue based on the invoice amount (not including processing fee)
      await db.query('UPDATE invoices SET balanceDue = GREATEST(0, COALESCE(total,0) - ?) WHERE id = ?', [invoiceAmount, invoiceId]);

      // Update payment record
      await db.query(
        "UPDATE payments SET status='completed', stripePaymentIntentId=?, paidAt=NOW() WHERE stripeSessionId=?",
        [paymentIntent, session.id]
      );

      // Mark token as used
      if (session.metadata?.token) {
        await db.query('UPDATE public_tokens SET usedAt=NOW() WHERE token=?', [session.metadata.token]);
      }

      // Send notification email
      try {
        const [[inv]] = await db.query(`
          SELECT i.*, c.companyName, c.name AS custName
          FROM invoices i LEFT JOIN customers c ON i.customerId = c.id WHERE i.id = ?
        `, [invoiceId]);
        const { transport, settings } = await createEmailTransport();
        const custLabel = inv?.companyName || inv?.custName || 'Unknown';
        await transport.sendMail({
          from: `"CRM Notification" <${settings.senderEmail}>`,
          to: settings.senderEmail,
          subject: `Payment Received — Invoice #${inv?.invoiceNumber || invoiceId} — ${fmtPublicMoney(amountPaid)}`,
          text: `Payment of ${fmtPublicMoney(amountPaid)} received from ${custLabel} for Invoice #${inv?.invoiceNumber || invoiceId}.\n\nProject: ${inv?.projectName || 'N/A'}\nDate: ${new Date().toLocaleString()}`,
        });
      } catch (emailErr) {
        console.warn('[Stripe] Failed to send payment notification:', emailErr.message);
      }

      console.log(`[Stripe] Payment completed: Invoice #${invoiceId}, $${amountPaid}`);
    }
  } catch (err) {
    console.error('[Stripe] Error processing webhook event:', err);
  }

  res.json({ received: true });
}

// ─── GLOBAL ERROR HANDLER ────────────────────────────────────────────────────
app.use((err, req, res, next) => {
  if (err && (err.type === 'entity.too.large' || err.status === 413)) {
    return res.status(413).json({ error: 'Payload too large' });
  }
  if (err && err instanceof SyntaxError && 'body' in err) {
    return res.status(400).json({ error: 'Invalid JSON body' });
  }
  if (err) {
    console.error('Unhandled error:', err);
    return res.status(500).json({ error: 'Server error' });
  }
  next();
});

// ─── AUTO-DECLINE STALE WORK ORDERS ──────────────────────────────────────────
// Move work orders that have been "Waiting for Approval" for 60+ days to "Declined".
const autoDeclineStaleWorkOrders = async () => {
  try {
    const [result] = await db.query(`
      UPDATE work_orders
      SET status = 'Declined', updatedAt = NOW()
      WHERE status = 'Waiting for Approval'
      AND updatedAt <= DATE_SUB(NOW(), INTERVAL 60 DAY)
    `);
    if (result.affectedRows > 0) {
      console.log(`[AutoDecline] Moved ${result.affectedRows} stale work orders to Declined`);
    }
  } catch (err) {
    console.error('[AutoDecline] Failed:', err.message);
  }
};
autoDeclineStaleWorkOrders();
setInterval(autoDeclineStaleWorkOrders, 24 * 60 * 60 * 1000);

// ─── DAILY COLLECTIONS RECOMPUTE (NO AUTO-SEND) ──────────────────────────────
// Keeps reminderStage + lateFeeAmount current for unpaid/partial invoices so the
// Collections list and late fees are fresh each morning. This NEVER sends email —
// all reminders are review-before-send via the /reminder/draft + /reminder/send flow.
const recomputeInvoiceCollections = async () => {
  try {
    const [rows] = await db.query(
      `SELECT id, total, amountPaid, issueDate, dueDate, createdAt
         FROM invoices
        WHERE status IN ('Sent','Partial','Overdue','Unpaid')
          AND (COALESCE(total,0) - COALESCE(amountPaid,0)) > 0`
    );
    let updated = 0;
    for (const inv of rows) {
      const comp = computeCollections(inv);
      await db.query(
        'UPDATE invoices SET reminderStage = ?, lateFeeAmount = ?, updatedAt = NOW() WHERE id = ?',
        [comp.reminderStage, comp.lateFee, inv.id]
      );
      updated++;
    }
    if (updated > 0) {
      console.log(`[Collections] Recomputed ${updated} invoice(s): overdue stage + late fees updated (no emails sent)`);
    }
  } catch (err) {
    console.error('[Collections] Recompute failed:', err.message);
  }
};
recomputeInvoiceCollections();
setInterval(recomputeInvoiceCollections, 24 * 60 * 60 * 1000);

// ─── START ───────────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 80;
app.listen(PORT, '0.0.0.0', () => console.log(`✅ Server listening on 0.0.0.0:${PORT}`));

// ===============================
// END Part 6/6
// ===============================
