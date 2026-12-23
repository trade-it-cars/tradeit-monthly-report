// Daily update of the Trade-it report site (daily.json) straight from BO data.
// Runs on GitHub Actions (see .github/workflows/daily-update.yml), so it does not need any computer.
//
// Same rules as the BO screen "רכבים":
//   rep = "נוצר על ידי" (users.fullName || displayName), branch = "סניף" (branches.branchName),
//   day = "נוצר" (createdAt, Israel time), closed = 1 unless the sale status is active / inactive /
//   phase 2 active / fast path / deal not closed.
// Only branch cars (ALLOWED). Never "הנהלה". A car whose branch is an unknown internal id gets the
// rep's usual branch. Every day in the last WINDOW days whose cars differ from what the site shows
// is replaced in daily.json (days + rows). data.json is never touched.
// daily.json "today" = the deals closed today for the "היום" view: every branch car whose customer signed
// the deal today (BO "תאריך חתימת הלקוח" = purchasedAt), whenever it was uploaded, plus cars uploaded and
// closed today.
//
// env: BO_EMAIL, BO_PASSWORD (repo secrets), FORCE=true to skip the time-of-day guard.

import { readFileSync, writeFileSync } from 'node:fs';

const API_KEY = 'AIzaSyAi9czXc4VFqC10-BgEbPiHcPzjvBPWAfk'; // public web key of the TradeIT Firebase project
const BASE = 'https://firestore.googleapis.com/v1/projects/tradehit-aee72/databases/(default)/documents';
const WINDOW = 30;
const FIRST_HOUR = 7; // Israel time; scheduled runs before this are skipped
const ALLOWED = ['רעננה', 'הרצליה', 'חיפה', 'נתניה', 'ראשון לציון', 'תל אביב', 'חולון', 'ירושלים', 'פתח תקווה', 'באר שבע', 'טבריה', 'מודיעין', 'חדרה', 'עכו', 'כרמיאל', 'חיפה נחימוב', 'אשקלון'];

// BO sale-status labels (from the BO app) and the user's "open" rule applied to the label
const STATUS = { active: 'פעיל', phase2_active: 'שלב 2 - מכירה פעילה', waiting_for_test_file: 'ממתין לקובץ בדיקה', auction_closed: 'מכירה נסגרה', quality_check: 'בדיקת איכות', trader_selected: 'זוכה אושר', contract_requested: 'נדרש הסכם', purchased: 'נרכש', paid: 'שולם', delivered: 'הועבר', sold: 'נמכר', failed: 'נכשל', inactive: 'לא פעיל', pending: 'בהמתנה', draft: 'טיוטה', deal_not_closed: 'עסקה לא נסגרה' };
const statusLabel = s => (s ? STATUS[s] ?? s.replace(/[_-]+/g, ' ').replace(/([a-z0-9])([A-Z])/g, '$1 $2').trim() : '—');
const OPEN = s => /פעיל|active|fast|phase|לא נסגר/i.test(s || '');
const isId = b => /^[A-Za-z0-9]{15,}$/.test(b || '');
const clean = s => String(s ?? '').trim().replace(/\s+/g, ' ');

const ilDay = d => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem' }).format(d);
const ilParts = d => Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(d).map(x => [x.type, x.value]));

const val = f => (f ? f.stringValue ?? f.integerValue ?? f.doubleValue ?? f.timestampValue ?? f.booleanValue ?? null : null);

async function signIn(email, password) {
  const r = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${API_KEY}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, returnSecureToken: true }),
  });
  const j = await r.json();
  if (!r.ok) throw new Error('bo_sign_in_failed: ' + (j.error?.message || r.status));
  return j.idToken;
}

// field: 'createdAt' (cars uploaded since fromDay) or 'purchasedAt' (deals the customer signed since fromDay)
export async function fetchBoRows(token, fromDay, field = 'createdAt') {
  const H = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  const list = async (col, fields) => {
    const out = new Map(); let tok = '';
    do {
      const q = new URLSearchParams({ pageSize: '300' }); fields.forEach(f => q.append('mask.fieldPaths', f)); if (tok) q.set('pageToken', tok);
      const r = await fetch(`${BASE}/${col}?${q}`, { headers: H }); const j = await r.json();
      if (!r.ok) throw new Error(`bo_read_${col}_failed: ${j.error?.message || r.status}`);
      for (const d of j.documents || []) out.set(d.name.split('/').pop(), Object.fromEntries(Object.entries(d.fields || {}).map(([k, v]) => [k, val(v)])));
      tok = j.nextPageToken || '';
    } while (tok);
    return out;
  };
  const users = await list('users', ['fullName', 'displayName']);
  const branches = await list('branches', ['branchName']);
  const repName = id => { const u = users.get(id); return u ? (u.fullName || u.displayName || id) : id; };
  const branchName = id => branches.get(id)?.branchName ?? id;

  const since = new Date(new Date(fromDay + 'T00:00:00Z').getTime() - 86400000).toISOString(); // a day of slack; filtered by Israel day below
  const r = await fetch(`${BASE}:runQuery`, {
    method: 'POST', headers: H,
    body: JSON.stringify({ structuredQuery: {
      from: [{ collectionId: 'cars' }],
      select: { fields: ['carNumber', 'auctionStatus', 'createdBy', 'createdByBranchId', 'createdAt', 'purchasedAt'].map(fieldPath => ({ fieldPath })) },
      where: { fieldFilter: { field: { fieldPath: field }, op: 'GREATER_THAN_OR_EQUAL', value: { timestampValue: since } } },
      orderBy: [{ field: { fieldPath: field }, direction: 'DESCENDING' }],
    } }),
  });
  const j = await r.json();
  if (!r.ok || !Array.isArray(j)) throw new Error('bo_read_cars_failed: ' + (j.error?.message || j[0]?.error?.message || r.status));
  return j.filter(x => x.document).map(x => {
    const f = Object.fromEntries(Object.entries(x.document.fields || {}).map(([k, v]) => [k, val(v)]));
    return {
      plate: clean(f.carNumber ?? x.document.name.split('/').pop()),
      day: f.createdAt ? ilDay(new Date(f.createdAt)) : null,
      signed: f.purchasedAt ? ilDay(new Date(f.purchasedAt)) : null,
      rep: clean(f.createdBy ? repName(f.createdBy) : '—'),
      branch: clean(f.createdByBranchId ? branchName(f.createdByBranchId) : '—'),
      status: statusLabel(f.auctionStatus),
    };
  });
}

// all = BO rows; base = data.json; daily = daily.json; signedCars = BO rows of deals signed since yesterday.
// Returns the new daily.json object + a report.
export function computeUpdate(all, base, daily, now = new Date(), signedCars = []) {
  const TODAY = ilDay(now), FROM = ilDay(new Date(now.getTime() - WINDOW * 86400000));
  const dr = daily.rows || []; const rep = new Set((daily.days || []).concat(dr.map(r => r[0])));
  const eff = (base.rows || []).filter(r => !rep.has(r[0])).concat(dr).filter(r => ALLOWED.includes(r[2]));
  const home = {};
  eff.concat(all.filter(r => !isId(r.branch)).map(r => [r.day, r.rep, r.branch])).forEach(r => { (home[r[1]] = home[r[1]] || {}); home[r[1]][r[2]] = (home[r[1]][r[2]] || 0) + 1; });
  const homeOf = p => { const o = home[p] || {}; return Object.keys(o).sort((a, b) => o[b] - o[a])[0] || null; };
  const fixed = [];
  const bo = all.filter(r => r.day && r.day >= FROM && r.day <= TODAY).map(r => {
    let b = r.branch; if (isId(b)) { b = homeOf(r.rep); fixed.push(r.plate + ':' + r.rep + '->' + b); }
    return [r.day, r.rep, b, OPEN(r.status) ? 0 : 1];
  }).filter(r => ALLOWED.includes(r[2]));
  const key = a => a.map(r => r[1] + '|' + r[2] + '|' + r[3]).sort().join(';');
  const changed = [];
  for (let t = new Date(FROM + 'T12:00:00Z'); ilDay(t) <= TODAY; t = new Date(t.getTime() + 86400000)) {
    const d = ilDay(t);
    if (key(bo.filter(r => r[0] === d)) !== key(eff.filter(r => r[0] === d))) changed.push(d);
  }
  const C = new Set(changed);
  const add = bo.filter(r => C.has(r[0])).sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : a[3] - b[3]);
  const p = ilParts(now);
  const updated = `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
  const rows = dr.filter(r => !C.has(r[0])).concat(add).sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
  const days = [...new Set((daily.days || []).concat(changed))].sort();
  // today's closed deals: signed today (any upload day) + uploaded and closed today, one per car
  const seen = new Set(), todayClosed = [];
  for (const r of signedCars.filter(r => r.signed === TODAY).concat(all.filter(r => r.day === TODAY))) {
    if (seen.has(r.plate) || OPEN(r.status)) continue;
    seen.add(r.plate);
    const b = isId(r.branch) ? homeOf(r.rep) : r.branch;
    if (ALLOWED.includes(b)) todayClosed.push([r.rep, b]);
  }
  todayClosed.sort((a, b) => a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
  const detail = changed.map(d => { const e = eff.filter(r => r[0] === d), b = bo.filter(r => r[0] === d); return `${d}: ${e.length}/${e.reduce((a, r) => a + Number(r[3]), 0)} -> ${b.length}/${b.reduce((a, r) => a + r[3], 0)}`; });
  return { next: { updated, days, rows, today: { day: TODAY, closed: todayClosed } }, report: { TODAY, FROM, loaded: all.length, inWindow: bo.length, closedInWindow: bo.reduce((a, r) => a + r[3], 0), changedDays: changed.length, closedToday: todayClosed.length, detail, fixed } };
}

async function main() {
  const now = new Date();
  const daily = JSON.parse(readFileSync('daily.json', 'utf8'));
  const p = ilParts(now);
  if (process.env.FORCE !== 'true') {
    // hourly during the day (plus the 19:07 evening run); nothing at night
    if (+p.hour < FIRST_HOUR) { console.log(`skip: ${p.hour}:${p.minute} Israel time is before ${FIRST_HOUR}:00`); return; }
  }
  if (!process.env.BO_EMAIL || !process.env.BO_PASSWORD) {
    if (process.env.FORCE === 'true') throw new Error('missing BO_EMAIL / BO_PASSWORD repository secrets');
    console.log('::warning::BO_EMAIL / BO_PASSWORD repository secrets are not set yet - skipped'); return;
  }
  const token = await signIn(process.env.BO_EMAIL, process.env.BO_PASSWORD);
  const base = JSON.parse(readFileSync('data.json', 'utf8'));
  const from = ilDay(new Date(now.getTime() - WINDOW * 86400000));
  // assign.json: { "<plate>": { rep, branch, closed } }
  //   rep + branch: a car that management opened in BO for a branch is credited to that branch's rep;
  //   closed: 1   : a deal from the deals sheet (with a new-car order number) counts as closed.
  // The day still comes from BO.
  let assign = {};
  try { assign = JSON.parse(readFileSync('assign.json', 'utf8')); } catch (e) { /* optional file */ }
  const assigned = [];
  const applyAssign = log => r => {
    const a = assign[r.plate];
    if (!a || typeof a !== 'object') return r;
    const out = { ...r };
    if (a.rep && a.branch) { out.rep = a.rep; out.branch = a.branch; }
    if (a.closed === 1 || a.closed === true) out.status = 'נמכר';
    if (out.rep === r.rep && out.branch === r.branch && out.status === r.status) return r;
    if (log) assigned.push(r.plate);
    return out;
  };
  const all = (await fetchBoRows(token, from)).map(applyAssign(true));
  if (!all.length) throw new Error('bo_returned_no_cars');
  if (assigned.length) console.log('assigned to a branch: ' + assigned.join(', '));
  // deals the customer signed today (BO "תאריך חתימת הלקוח"), whatever day the car was uploaded
  const signedCars = (await fetchBoRows(token, ilDay(now), 'purchasedAt')).map(applyAssign(false));
  const { next, report } = computeUpdate(all, base, daily, now, signedCars);
  writeFileSync('daily.json', JSON.stringify(next, null, 1) + '\n');
  console.log(JSON.stringify(report));
  if (process.env.GITHUB_OUTPUT) writeFileSync(process.env.GITHUB_OUTPUT, `updated=${next.updated}\n`, { flag: 'a' });
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch(e => { console.error(e.message || e); process.exit(1); });
