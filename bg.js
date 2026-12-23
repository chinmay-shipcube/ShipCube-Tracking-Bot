// ShipCube Tracking Bot - background = the "dispatcher"
//
//  * At Start it reads the WHOLE row range from the sheet once (one call) into a queue.
//  * Every Track123 tab ("worker") takes the next free 100 from that queue - instantly, no sheet call,
//    no waiting for the other tabs. 1, 2, 3 or 4 tabs all really work at the same time.
//  * Results come back here and ONE writer pastes them into the sheet in big blocks, in the background,
//    while the tabs already track their next 100. The tabs never wait for Google Sheets.
//  * Numbers without a status yet are tracked again at the end (up to 3 tries).
//
// Also: talks to the Apps Script web app (only Apps Script /exec links), keeps the shared log.

// ===== TWO BOTS IN ONE: makeBot("m") = Track123 + AfterShip, makeBot("u") = USPS bot (usps.com). Each has its own state, log,
// tabs, 24/7 run, timer and auto-restart - they work at the same time and never touch each other's tabs. =====
function makeBot(BOT) {
const SFX = BOT === "u" ? "_u" : "";
const ALLOWED = /^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec(\?.*)?$/;
const TRACK_URLS = ["https://www.track123.com/*", "https://track123.com/*"];
const TRACK_URL = "https://www.track123.com/track?trackNos=";
const JOB_KEY = ("sctrk_job" + SFX), Q_KEY = ("sctrk_q" + SFX), LOG_KEY = ("sctrk_log" + SFX);
const VALID_TN = /^[A-Za-z0-9-]{5,50}$/;
const MAX_BLANK = 8;      // a USPS number is put back this many times when usps.com shows a blank page
const RETRY_WAIT = 0;      // a number with no status waits 5 min before its next try: Track123 keeps asking the carrier in the background and has the answer by then
const BATCH = 100, MAX_TRIES = 5, WRITE_CHUNK = 400, MAX_TABS = 10;
// USPS rows (Carrier column = USPS / shippo__usps / endicia) are tracked on usps.com, 35 per page
const USPS_URL = "https://tools.usps.com/go/TrackConfirmAction?tLabels=", USPS_BATCH = 35, USPS_HOME = "https://tools.usps.com/tracking/";
// AfterShip: numbers Track123 said "Not found" twice - 40 per page, one tab
const T17_URL = "https://www.aftership.com/track?t=", T17_BATCH = 20, T17_HOME = "https://www.aftership.com/track", T17_MAX = 2;   // "t17" = the Not found site: AfterShip, 20 numbers per page

// ---------------- state (kept in memory, saved so a sleeping service worker picks up where it was) ----------------
let S = null;
const fresh = () => ({
  running: false, paused: false, pausedBy: "", finishing: false, mode: "auto", tabs: 2,
  req: null, sheetName: "", sheetId: "", rangeText: "",
  queue: [], pos: 0, left: [], inflight: {}, buffer: [], writing: false,
  workers: {},          // tabId -> worker number (1..4)
  wstate: {},           // worker number -> { state, rows, n, at }
  total: 0, written: 0, round: 1, totals: { checked: 0, delivered: 0, notDelivered: 0, notFound: 0, changed: 0 },
  note: "", alert: "", startedAt: 0, finishedAt: 0, gaveUp: [],
  gentle: true, rest: {}, active: 2, cool: { until: 0, level: 0, clean: 0 },   // pacing: pauses + automatic slow-down
  uq: [], upos: 0, utabs: 1, ucool: 0, wsite: {},     // the USPS queue + which site each worker tab is on
  db: false, dbLeft: [], dbSynced: 0, dbAlert: "", dbBusy: false,   // database sync: rows still to write, rows written
  q17: [], q17pos: 0, uspsOff: false,                 // AfterShip queue · usps.com switched off for this run (panel switch)
  ucap: 0, ublank: 0, ustop: "", ubudget: 3000,          // USPS pacing: tab ceiling, blank pages in a row, why usps.com was stopped, daily limit
});
const canRetry = (x) => (x.tries || 0) < MAX_TRIES && (x.blank || 0) < MAX_BLANK && !(S.ustop && x.site === "usps");
const qLeft = () => Math.max(0, S.queue.length - S.pos) + (S.ustop ? 0 : Math.max(0, (S.uq || []).length - (S.upos || 0))) + Math.max(0, (S.q17 || []).length - (S.q17pos || 0));
const rand = (a, b) => a + Math.round(Math.random() * (b - a));

// ---------------- results: totals, "never back from Delivered", problem shipments ----------------
// v3.8: how far along a status is. "Pre-Transit" / "Label created" are checked BEFORE "transit" (pre-transit contains the word transit).
function stRank(st) {
  const t = String(st == null ? "" : st).toLowerCase().trim();
  if (!t) return -1;
  if (/^delivered/.test(t)) return 5;
  if (/pre.?transit|pre.?shipment|label|info received|awaiting|pending|booked|shipping partner/.test(t)) return 2;
  if (/out for delivery|available for pickup|ready for pickup|failed attempt|attempt|exception|alert|return|undeliver/.test(t)) return 4;
  if (/transit|expired|accepted|arrived|departed|on the way|moving/.test(t)) return 3;
  if (/not found/.test(t)) return 0;
  return 1;
}
function addTotal(st, n) {
  n = n || 1;
  { const k = String(st || "").trim() || "(blank)"; S.totals.by = S.totals.by || {}; S.totals.by[k] = (S.totals.by[k] || 0) + n; }   // v3.8: every status, for the panel
  if (/^delivered$/i.test(st)) S.totals.delivered += n; else if (/^not found$/i.test(st)) S.totals.notFound += n; else S.totals.notDelivered += n;
  S.totals.checked += n;
}
// ---- tracking counter (⚙ Settings > Counter): how many numbers got a status, per day, Track123 and usps.com apart. Only the last 31 days are kept, older days are deleted. Survives restarts.
const CT_KEY = "sctrk_counter";
let ctr = { since: Date.now(), days: {} };
chrome.storage.local.get(CT_KEY).then((r) => {
  if (r[CT_KEY] && r[CT_KEY].days) ctr = r[CT_KEY];
  const keys = Object.keys(ctr.days).sort(); while (keys.length > 31) delete ctr.days[keys.shift()];      // trim old days when the bot starts, too
}).catch(() => {});
let ctrT = 0;
function ctrAdd(site, st, n) {
  const day = new Date().toLocaleDateString("en-CA"), s = site === "usps" ? "usps" : "track";
  const d = ctr.days[day] || (ctr.days[day] = { track: { n: 0, del: 0, nf: 0 }, usps: { n: 0, del: 0, nf: 0 } });
  d[s].n += n; if (/^delivered$/i.test(st)) d[s].del += n; else if (/^not found$/i.test(st)) d[s].nf += n;
  if (!ctrT) ctrT = setTimeout(() => {
    ctrT = 0; const keys = Object.keys(ctr.days).sort(); while (keys.length > 31) delete ctr.days[keys.shift()];
    chrome.storage.local.set({ [CT_KEY]: ctr }).catch(() => {});
  }, 3000);
}
const PROB_KEY = ("sctrk_problems" + SFX), STUCK_DAYS = 7;
const daysSince = (d) => { const m = String(d || "").match(/^(\d{4})-(\d{2})-(\d{2})/); if (!m) return 0; return Math.floor((Date.now() - new Date(+m[1], +m[2] - 1, +m[3]).getTime()) / 864e5); };
// a written row worth a look: Exception / Failed attempt / Expired / returned, or no movement for 7+ days
function checkProblem(w) {
  const st = String(w.st || w.status || "");
  if (!st || /^(delivered|not found)$/i.test(st)) return;
  let why = "";
  if (/exception|alert|return|undeliverable|refused/i.test(st)) why = st;
  else if (/failed attempt|attempt/i.test(st)) why = "Failed attempt";
  else if (/expired/i.test(st)) why = "Expired (no updates for a long time)";
  else { const d = daysSince(w.date); if (d >= STUCK_DAYS) why = `No movement for ${d} days`; }
  if (why && (S.problems = S.problems || []).length < 2000) S.problems.push({ row: w.row, tn: w.tn, st, date: w.date || "", why });
}
// rows that were Delivered in the sheet are never set back to an earlier status (a flaky page can't undo a delivery)
// every write goes through here: count the rows whose status CHANGED in this run (old status in the sheet -> a different new one)
// 4.0.6: "Changed statuses" in the panel: how many rows went from which status to which
function chgAdd(from, to) {
  const nice = (s) => { s = String(s || "").trim(); if (/^awaiting processing$/i.test(s)) s = "Awaiting status"; return s.charAt(0).toUpperCase() + s.slice(1).toLowerCase(); };
  const k = nice(from) + " → " + nice(to);
  S.totals.chg = S.totals.chg || {}; S.totals.chg[k] = (S.totals.chg[k] || 0) + 1;
}
function guard(writes) {
  const out = guard0(writes);
  if (S.runCode && S.totals) out.forEach((w) => {
    if (w.dateOnly) return;
    const c = S.runCode[w.row], old = c ? c[6] : undefined; if (old) w.old = c[7] || old;      // (the sheet script writes the Status History from it)
    const nw = String(w.st || w.status || "").toLowerCase().trim();
    const same = /^awaiting (status|processing)$/.test(old || "") && nw === "awaiting status";      // only the new name of the same status - not a change
    if (old && nw && nw !== old && !same) { S.totals.changed = (S.totals.changed || 0) + 1; chgAdd(c[7] || old, w.st || w.status); if (S.totals.changed <= 3) log(`Changed (example): row ${w.row} “${old}” → “${nw}”.`); }
    else if (!c) { S.noOldSt = (S.noOldSt || 0) + 1; if (S.noOldSt === 1 || S.noOldSt % 500 === 0) log(`(check) ${S.noOldSt} written row(s) have no record of their old status in this run - they can't be counted as changed.`, "warn"); }
  });
  return out;
}
function guard0(writes) {
  if (!S.runCode || !S.guardOn) return writes;
  return writes.map((w) => {
    const c = S.runCode[w.row];
    // keep the status it already had - but the Status Date / checked time is still written (dateOnly, sheet script v21), so the date never stays blank
    if (c && c[5] && /^not found$/i.test(String(w.st || w.status || ""))) { S.keptNF = (S.keptNF || 0) + 1; return { row: w.row, tn: w.tn, dateOnly: true, date: w.date, checked: w.checked }; }
    // v3.8 FIX: a row that was already In transit / Out for delivery / Exception … is never set BACK to Info received / Label created / Pre-Transit
    // (a usps.com "Awaiting Item" page or a wrong auto-detected carrier used to do that - the main reason "label created" kept growing)
    // 4.0.3: a row that already reached "Awaiting status" (it left us) is never set back to Info received / Label created either
    const backFromAwaiting = c && /^awaiting (status|processing)$/.test(c[6] || "") && /^(info received|label.?created|pre.?transit|pre.?shipment)$/i.test(String(w.st || w.status || "").trim());
    if (backFromAwaiting || (c && !w.del && stRank(w.st || w.status) === 2 && stRank(c[6]) >= 3 && stRank(c[6]) <= 4)) {
      S.keptBack = (S.keptBack || 0) + 1; if ((S.keptBackRows = S.keptBackRows || []).length < 50) S.keptBackRows.push(w.row);
      return { row: w.row, tn: w.tn, dateOnly: true, checked: w.checked };
    }
    return w;
  }).filter((w) => {
    if (w.dateOnly) return true;
    const c = S.runCode[w.row];
    if (!c || !c[4] || w.del) return true;
    (S.kept = S.kept || []).push(w.row);
    if ((S.problems = S.problems || []).length < 2000) S.problems.push({ row: w.row, tn: w.tn, st: String(w.st || w.status || ""), date: w.date || "", why: `Was Delivered, now shows “${w.st || w.status}” - kept Delivered` });
    return false;
  });
}

// ---------------- usps.com daily limit (counted per PC per calendar day, kept across runs) ----------------
const UB_KEY = "sctrk_ubud";
let ubud = { day: "", n: 0 };
chrome.storage.local.get(UB_KEY).then((r) => { if (r[UB_KEY]) ubud = r[UB_KEY]; }).catch(() => {});
const today = () => new Date().toLocaleDateString("en-CA");
function budgetLeft() {
  if (ubud.day !== today()) ubud = { day: today(), n: 0 };
  return S.ubudget > 0 ? Math.max(0, S.ubudget - ubud.n) : Infinity;
}
function spendBudget(k) { budgetLeft(); ubud.n += k; chrome.storage.local.set({ [UB_KEY]: ubud }).catch(() => {}); }
// the usps.com part stops for now (blocked twice in a row, or today's limit reached): Track123 carries on,
// the USPS rows not done yet stay EMPTY in the sheet - an "Only blank" run later picks them up
function parkUsps(why) {
  if (S.ustop) return;
  S.ustop = why;
  const n = Math.max(0, (S.uq || []).length - (S.upos || 0)) + S.left.filter((x) => x.site === "usps").length;
  const t123 = S.queue.length > S.pos || Object.values(S.wsite || {}).some((x) => x !== "usps") ? " (Track123 carries on)" : "";
  log(why === "denied" && S.nonstop
    ? `usps.com answered “Access Denied” - usps.com is stopped for this 24/7 round (Track123 carries on). ${n} USPS row(s) stay as they are; the next round tries usps.com again.`
    : why === "denied"
    ? `usps.com answered “Access Denied” - it has blocked this PC's internet connection for now. It was still denied after resting 30 min + 1 h + 1 h + 1 h, so usps.com is stopped for this run. ${n} USPS row(s) stay empty: wait a few hours (best: until tomorrow), check that tools.usps.com opens normally, then run “Only blank” on the Careful speed${t123}.`
    : why === "budget"
    ? `usps.com: today's limit of ${S.ubudget} lookups is reached - stopping usps.com for today. ${n} USPS row(s) stay empty; run “Only blank” tomorrow${t123}.`
    : `usps.com was still blocking after resting 2 + 10 + 20 + 30 min - stopping usps.com for now so it doesn't get worse. ${n} USPS row(s) stay empty; run “Only blank” later${t123}.`, "warn");
  save(true); checkFinish();
}
const RC_KEY = ("sctrk_rc" + SFX);     // this run's rows (for the final sweep) - kept apart, it's big and doesn't change
const ready = chrome.storage.local.get([Q_KEY, RC_KEY]).then((r) => { S = Object.assign(fresh(), r[Q_KEY] || {}); S.runCode = r[RC_KEY] || null; S.writing = false; if (S.stopping) { S.stopping = false; S.running = false; S.paused = false; S.pausedBy = ""; S.note = "Stopped"; S.queue = []; S.pos = 0; S.uq = []; S.upos = 0; S.inflight = {}; setTimeout(() => { try { closeWorkers(); } catch {} }, 1000); } if (S.buffer.length) { if (S.buffer.length > WRITE_CHUNK) S.needFix = true; flush(); } })   // a Stop that was cut off (Chrome put the bot to sleep) is finished now - before, it blocked Stop / Start for good;
let saveT = null, lastHeavy = 0;
// The run's whole list (up to 100k+ rows) is big: writing it on every change keeps Chrome's disk and CPU busy.
// Big runs save the list at most every 20 s (and always on Start / Pause / Stop); the small numbers for the panel are saved every time.
function save(now) {
  if (!now && saveT && big_()) return;        // big run: one save is already planned - don't push it back every time
  clearTimeout(saveT);
  const go = () => {
    saveT = null;
    const big = (S.queue || []).length + (S.uq || []).length > 20000;
    const heavy = !big || now || Date.now() - lastHeavy > 20000;
    if (heavy) {
      lastHeavy = Date.now();
      const { runCode, ...rest } = S; void runCode;
      chrome.storage.local.set({ [Q_KEY]: rest, [JOB_KEY]: summary() }).catch((e) => {
        if (!S.storeWarned) { S.storeWarned = true; log("⚠ Chrome couldn't save the run (" + (e && e.message ? e.message : e) + "). The panel may look frozen - the run itself keeps going. Stop and start again after updating the bot.", "bad"); }
        chrome.storage.local.set({ [JOB_KEY]: summary() }).catch(() => {});
      });
    } else chrome.storage.local.set({ [JOB_KEY]: summary() }).catch(() => {});
  };
  if (now) go(); else saveT = setTimeout(go, big_() ? 1000 : 150);
}
const big_ = () => (S && ((S.queue || []).length + (S.uq || []).length > 20000));
// small summary for the panels (they redraw when it changes)
function summary() {
  const inflight = Object.keys(S.inflight).length;
  return {
    running: S.running, paused: S.paused, pausedBy: S.pausedBy, finishing: S.finishing, mode: S.mode, tabs: S.tabs,
    sheetName: S.sheetName, sheetId: S.sheetId, gid: (S.req && S.req.base && S.req.base.gid) || "", rangeText: S.rangeText,
    total: S.total, left: qLeft(), uLeft: Math.max(0, (S.uq || []).length - (S.upos || 0)), retryLeft: S.left.filter(canRetry).length, retryAt: S.retryAt || 0,
    inflight, pending: S.buffer.length, writing: S.writing, written: S.written, round: S.round,
    totals: S.totals, wstate: S.wstate, note: S.note, alert: S.alert, gaveUp: S.gaveUp.length,
    active: S.active, coolUntil: S.cool ? S.cool.until : 0, uactive: S.uactive, utabs: S.utabs, ucool: S.ucool || 0,
    ucap: S.ucap || S.utabs, ustop: S.ustop || "", uday: ubud.day === today() ? ubud.n : 0, ubudget: S.ubudget,
    uspsOff: !!S.uspsOff, q17Left: Math.max(0, (S.q17 || []).length - (S.q17pos || 0)),
    nonstop: !!S.nonstop, timed: !!S.timed, nsRoundNo: S.nsRoundNo || 0, nsPartNo: S.nsPartNo || 0, nsPartOf: S.nsPartOf || 0, nsBetween: !!S.nsBetween, nsNextAt: S.nsNextAt || 0,
    canResume: !S.running && !S.nonstop && qLeft() > 0, startedAt: S.startedAt, finishedAt: S.finishedAt, at: Date.now(),
  };
}

// ---------------- shared log (only the background writes it, so no line is ever lost) ----------------
let logChain = Promise.resolve();
// Math.max(...list) / Math.min(...list) crash with "Maximum call stack size exceeded" on a very long list (100k+ rows) - these loop instead
const maxOf = (a) => { let m = -Infinity; for (let i = 0; i < a.length; i++) if (a[i] > m) m = a[i]; return m; };
const minOf = (a) => { let m = Infinity; for (let i = 0; i < a.length; i++) if (a[i] < m) m = a[i]; return m; };
function log(m, c) {
  const line = { t: new Date().toTimeString().slice(0, 8), m: String(m), c: c || "" };
  logChain = logChain.then(async () => {
    const cur = (await chrome.storage.local.get(LOG_KEY))[LOG_KEY] || [];
    await chrome.storage.local.set({ [LOG_KEY]: cur.concat([line]).slice(-150) });
  }).catch(() => {});
}

// ---------------- Google Sheet (Apps Script web app) ----------------
const pageText = (t) => {
  const title = (t.match(/<title[^>]*>([^<]*)/i) || [])[1] || "";
  const body = t.replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/gi, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  return (title + " - " + body).slice(0, 220);
};
// Google sometimes answers with a web page instead of the result (busy / hiccup / signed-in-account mix-up):
// send without cookies first, retry a few times, and say what Google's page said if it still fails.
const NEW_LINK = "https://script.google.com/macros/s/AKfycbxobS3xyj5rXy_OCo97WDJyVj2gXmUd9PVmgY3cFPzBu6b79_KTMdiJAV0pJA9I0L3qbA/exec";
const OLD_LINKS = /\/macros\/s\/(AKfycbyG0dzcVvyhZ0dTgKEVz7jS5oCX213|AKfycby6Orf_rMgTwqXjPt)/;   // 4.0.1: ShipCube's earlier script links -> the new one
const newLink = (u) => (OLD_LINKS.test(String(u || "")) ? NEW_LINK : u);
async function callSheet(url, body) {
  url = newLink(url);        // a timer or a 24/7 run saved with an earlier link uses the new one too
  if (!ALLOWED.test(url || "")) return { ok: false, error: "That isn't an Apps Script web app link (it must end with /exec)" };
  let last = "";
  for (let i = 0; i < 5; i++) {
    try {
      const r = await fetch(url, { method: "POST", headers: { "Content-Type": "text/plain;charset=utf-8" }, body, redirect: "follow", credentials: i % 2 === 0 ? "omit" : "include" });
      const t = await r.text();
      try { return JSON.parse(t); } catch {}
      last = /<html/i.test(t) ? "Google returned a web page: " + pageText(t) : "Unexpected reply: " + t.slice(0, 150);
    } catch (e) { last = "Network error: " + e.message; }
    await new Promise((res) => setTimeout(res, [800, 1500, 3000, 5000, 0][i]));
  }
  if (/authoriz|permission|access/i.test(last)) last += " - open the script, Deploy > Manage deployments > edit > New version > Deploy, allow access, and check 'Who has access: Anyone'.";
  return { ok: false, error: last };
}
// "The sheet is busy" (another write - maybe another PC or profile - has its turn): wait and try again, up to ~2 min
async function sheetCall(action, extra) {
  const body = JSON.stringify(Object.assign({}, S.req.base, { action }, extra || {}));
  let r;
  for (let i = 0; i < 8; i++) {
    r = await callSheet(S.req.url, body);
    if (r.ok || !(r.busy || /sheet is busy|lock|too many simultaneous|service invoked too many times/i.test(r.error || ""))) return r;
    if (S.running) S.alert = "The sheet is busy (a write is still running - another PC, or this bot\u2019s previous write) - the bot waits its turn, nothing is lost.";
    await new Promise((res) => setTimeout(res, [3000, 5000, 8000, 10000, 15000, 20000, 25000, 30000][i]));
  }
  return r;
}

// read the whole range at once ('list'); an older script without 'list' is read 100 at a time instead
// 4.0.4: CARRIER FILTER - the group an order belongs to: the sheet's Carrier column, or (when that cell is empty) the tracking number
function carFam(car, tn) {
  const v = String(car || "").toLowerCase().replace(/[_\-]+/g, " ").replace(/\s+/g, " ").trim(), t = String(tn || "").toUpperCase();
  if (v) return /amazon/.test(v) ? "amazon" : /dhl/.test(v) ? "dhl" : /usps|endicia|stamps/.test(v) ? "usps" : /\bups\b/.test(v) ? "ups" : /fed ?ex/.test(v) ? "fedex"
    : /uni ?uni/.test(v) ? "uniuni" : /gofo/.test(v) ? "gofo" : /on ?trac/.test(v) ? "ontrac" : "other";
  return /^TBA/.test(t) ? "amazon" : /^1Z/.test(t) ? "ups" : /^UUS|^UNI/.test(t) ? "uniuni" : /^GF/.test(t) ? "gofo" : /^9[1-5]\d{18,24}$/.test(t) ? "usps" : "other";
}
// every read of the sheet goes through here, so parts, rounds, new rows and range changes all keep to the chosen carriers
async function readRange(o) {
  const r = await readRange0(o);
  if (r && r.ok && Array.isArray(o.cars) && o.cars.length) {
    const want = new Set(o.cars), n0 = (r.items || []).length;
    r.items = (r.items || []).filter((x) => want.has(carFam(x.carrier, x.tn)));
    r.carOut = n0 - r.items.length;
  }
  return r;
}
// 4.0.9: a big range is read in PARTS of 20,000 rows (3 at a time) instead of one huge request.
// One request over 100,000+ rows of a big sheet can run past Google's 6-minute limit / Chrome's 5-minute limit for the
// bot's background page - it then failed ("Network error: Failed to fetch") and was tried again and again, so the bot
// stayed on "reading the rows…" for 10+ minutes.
const LIST_PART = 20000, LIST_PAR = 3;
// 4.1.1: FAST READ - the rows are downloaded straight from Google Sheets as CSV (like File > Download), in parts of
// 50,000 rows, and filtered here exactly like the sheet script does. The script read 20,000 rows in ~2.5 min on a
// 500,000-row sheet; the download takes seconds. If the download isn't possible (signed out, no access, a date the bot
// can't read…), the bot reads through the sheet script as before.
const CSV_PART = 50000, CSV_PAR = 3;
function parseCsv(t) {
  const rows = []; let row = [], cell = "", q = false;
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (q) { if (ch === '"') { if (t[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch; continue; }
    if (ch === '"') q = true;
    else if (ch === ",") { row.push(cell); cell = ""; }
    else if (ch === "\n") { row.push(cell); rows.push(row); row = []; cell = ""; }
    else if (ch !== "\r") cell += ch;
  }
  if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
  return rows;
}
const colNumOf = (L) => String(L || "").toUpperCase().replace(/[^A-Z]/g, "").split("").reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0);
const colLetterOf = (n) => { let s = ""; while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); } return s; };
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
// a date cell's TEXT -> 'yyyy-MM-dd' ('' = not a date), same rules as the sheet script's dayKey_
function dayKeyText(v) {
  const s = String(v == null ? "" : v).trim(); if (!s) return "";
  const p2 = (n) => ("0" + n).slice(-2);
  let m = s.match(/^(\d{4})[-\/.](\d{1,2})[-\/.](\d{1,2})/);
  if (m) return m[1] + "-" + p2(m[2]) + "-" + p2(m[3]);
  m = s.match(/^(\d{1,2})[-\/.](\d{1,2})[-\/.](\d{2,4})/);
  if (m) { let a = +m[1], b = +m[2], y = +m[3]; if (y < 100) y += 2000; const mon = a > 12 ? b : a, day = a > 12 ? a : b; if (mon < 1 || mon > 12 || day < 1 || day > 31) return ""; return y + "-" + p2(mon) + "-" + p2(day); }
  m = s.match(/^(\d{1,2})[\s\-\/.,]+([A-Za-z]{3,})[\s\-\/.,]+(\d{2,4})/) || null;                       // 21-December-2026, 21 Dec 2026
  if (m && MONTHS[m[2].slice(0, 3).toLowerCase()]) { let y = +m[3]; if (y < 100) y += 2000; return y + "-" + p2(MONTHS[m[2].slice(0, 3).toLowerCase()]) + "-" + p2(+m[1]); }
  m = s.match(/^([A-Za-z]{3,})[\s\-\/.,]+(\d{1,2})[\s\-\/.,]+(\d{2,4})/);                               // December 21, 2026
  if (m && MONTHS[m[1].slice(0, 3).toLowerCase()]) { let y = +m[3]; if (y < 100) y += 2000; return y + "-" + p2(MONTHS[m[1].slice(0, 3).toLowerCase()]) + "-" + p2(+m[2]); }
  return "";
}
async function csvFetch(sheetId, gid, range) {
  const url = `https://docs.google.com/spreadsheets/d/${encodeURIComponent(sheetId)}/export?format=csv&gid=${encodeURIComponent(gid)}&range=${encodeURIComponent(range)}`;
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(url, { credentials: "include", redirect: "follow" });
      const ct = r.headers.get("content-type") || "";
      if (r.ok && /csv|text\/plain|octet/i.test(ct)) return await r.text();
      if (r.ok && /html/i.test(ct)) return null;                                 // a sign-in / no-access page: not possible here
    } catch (e) {}
    await new Promise((res) => setTimeout(res, [1500, 4000, 0][i]));
  }
  return null;
}
async function fastList(ask, p) {
  const b = (S.req && S.req.base) || {};
  if (!b.sheetId || b.gid === undefined || b.gid === null || b.gid === "") return null;
  if (+ask.fresh > 0) return null;                                              // "skip rows checked in the last N hours" needs the exact times: the script does it
  const cols = {}; Object.keys(p.columns || {}).forEach((f) => { const L = String(p.columns[f]).split("=")[0].trim(); if (/^[A-Z]+$/.test(L) && !/will be added/.test(p.columns[f])) cols[f] = colNumOf(L); });
  if (!cols.tracking || !cols.status) return null;
  const hasDate = !!(ask.dateFrom || ask.dateTo);
  const dKind = ask.dateKind === "status" ? "date" : ask.dateKind === "checked" ? "checked" : "orderDate";
  if (hasDate && !cols[dKind]) return null;                                     // the script gives the right message
  const first = +p.firstRow, last = +p.lastRow;
  const f0 = +ask.from || 0, t0 = +ask.to || 0;
  const dir = f0 && t0 ? (f0 > t0 ? -1 : 1) : (+ask.dir === -1 ? -1 : 1);
  const clamp = (r) => Math.max(first, Math.min(last, r));
  const from = clamp(f0 || (dir > 0 ? first : last)), to = clamp(t0 || (dir > 0 ? last : first));
  const lo = Math.min(from, to), hi = Math.max(from, to);
  if ((to - from) * dir < 0) return null;
  const need = [cols.tracking, cols.status, cols.carrier, hasDate ? cols[dKind] : 0].filter(Boolean);
  const c1 = Math.min(...need), c2 = Math.max(...need);
  const parts = []; for (let a = lo; a <= hi; a += CSV_PART) parts.push([a, Math.min(hi, a + CSV_PART - 1)]);
  log(`Fast read: downloading rows ${lo}–${hi} (${parts.length} part${parts.length > 1 ? "s" : ""})…`, "muted");
  const got = new Array(parts.length); let next = 0, bad = false;
  await Promise.all(Array.from({ length: Math.min(CSV_PAR, parts.length) }, async () => {
    while (!bad && next < parts.length) {
      const k = next++, [a, z] = parts[k];
      const t = await csvFetch(b.sheetId, b.gid, `${colLetterOf(c1)}${a}:${colLetterOf(c2)}${z}`);
      if (t == null) { bad = true; return; }
      got[k] = parseCsv(t);
    }
  }));
  if (bad) return null;
  const width = c2 - c1 + 1;
  if (got.some((g) => g.some((row) => row.length > width && row.slice(width).some((x) => x !== "")))) return null;   // more columns than asked: not trusted
  const grid = [].concat(...got);                                               // row lo + i
  const at = (i, c) => { const r = grid[i]; return r ? String(r[c - c1] == null ? "" : r[c - c1]) : ""; };
  // the dates must be readable, else the script decides (it reads the real date values)
  const fD = String(ask.dateFrom || "").slice(0, 10), tD = String(ask.dateTo || "").slice(0, 10);
  if (hasDate) {
    let filled = 0, unread = 0;
    for (let i = 0; i < grid.length; i += Math.max(1, Math.floor(grid.length / 3000))) { const v = at(i, cols[dKind]).trim(); if (!v) continue; filled++; if (!dayKeyText(v)) unread++; }
    if (filled && unread / filled > 0.02) { log("Fast read: the date column's format can't be read here — reading through the sheet script instead.", "warn"); return null; }
  }
  const skip = (ask.skip || []).map((x) => String(x).toLowerCase().trim()).filter(String);
  const only = (ask.only || []).map((x) => String(x).toLowerCase().trim()).filter(String);
  const items = [], broken = [], invalid = []; let skipped = 0, skippedDate = 0;
  for (let r = from; dir > 0 ? r <= to : r >= to; r += dir) {
    const i = r - lo;
    const tn = at(i, cols.tracking).replace(/\s+/g, "").trim();
    if (!tn || !/\d/.test(tn)) continue;
    if (/^\d+(\.\d+)?E\+\d+$/i.test(tn)) { broken.push(r); continue; }
    if (!/^[A-Za-z0-9-]{5,50}$/.test(tn)) { invalid.push(r); continue; }
    const st = at(i, cols.status), stl = st.toLowerCase().trim();
    if (skip.indexOf(stl) !== -1) { skipped++; continue; }
    if (only.length && only.indexOf(stl) === -1) continue;
    if (ask.onlyBlank && st.trim() !== "") continue;
    if (hasDate) { const k = dayKeyText(at(i, cols[dKind])); if (!(k && (!fD || k >= fD) && (!tD || k <= tD))) { skippedDate++; continue; } }
    items.push({ row: r, tn, carrier: cols.carrier ? at(i, cols.carrier).trim() : "", status: st });
  }
  log(`Fast read ✓ ${(hi - lo + 1).toLocaleString()} rows read, ${items.length.toLocaleString()} to track.`, "ok");
  return { ok: true, items, broken, invalid, skipped, skippedFresh: 0, skippedDate, from, to, dir, firstRow: first, lastRow: last, nextRow: to + dir, remaining: 0,
    freshApplied: false, onlyApplied: true, blankApplied: true, dateApplied: true, freshNoColumn: false, done: !items.length, fast: true };
}
async function listInParts(ask) {
  const p = await sheetCall("ping", {});
  if (!p || !p.ok || !(+p.firstRow) || !(+p.lastRow)) return sheetCall("list", ask);         // can't tell the size: one request, as before
  if (+p.lastRow - +p.firstRow > 3000) { try { const f = await fastList(ask, p); if (f) return f; } catch (e) { log("Fast read failed (" + e.message + ") — reading through the sheet script.", "warn"); } }
  const first = +p.firstRow, last = +p.lastRow;
  const f0 = +ask.from || 0, t0 = +ask.to || 0;
  const dir = f0 && t0 ? (f0 > t0 ? -1 : 1) : (+ask.dir === -1 ? -1 : 1);
  const clamp = (r) => Math.max(first, Math.min(last, r));
  const from = clamp(f0 || (dir > 0 ? first : last)), to = clamp(t0 || (dir > 0 ? last : first));
  const lo = Math.min(from, to), hi = Math.max(from, to);
  if ((to - from) * dir < 0 || hi - lo + 1 <= LIST_PART) return sheetCall("list", ask);
  const parts = [];                                   // in the order the run goes (top to bottom, or bottom to top)
  if (dir > 0) for (let a = lo; a <= hi; a += LIST_PART) parts.push([a, Math.min(hi, a + LIST_PART - 1)]);
  else for (let b = hi; b >= lo; b -= LIST_PART) parts.push([b, Math.max(lo, b - LIST_PART + 1)]);
  log(`Reading rows ${from}–${to} in ${parts.length} parts of ${LIST_PART.toLocaleString()} rows…`, "muted");
  const res = new Array(parts.length); let next = 0, done = 0, fail = null;
  const worker = async () => {
    while (!fail && next < parts.length) {
      const k = next++, [a, b] = parts[k];
      let r = await sheetCall("list", Object.assign({}, ask, { from: String(a), to: String(b), dir }));
      if (!r.ok && !fail) r = await sheetCall("list", Object.assign({}, ask, { from: String(a), to: String(b), dir }));   // one more try for this part
      if (!r.ok) { fail = fail || r; return; }
      res[k] = r; done++;
      if (done % 3 === 0 || done === parts.length) log(`Reading the sheet: ${done}/${parts.length} parts read…`, "muted");
    }
  };
  await Promise.all(Array.from({ length: Math.min(LIST_PAR, parts.length) }, worker));
  if (fail) return fail;
  const all = { ok: true, items: [], broken: [], invalid: [], skipped: 0, skippedFresh: 0, skippedDate: 0, from, to, dir, firstRow: first, lastRow: last, nextRow: to + dir, remaining: 0 };
  ["freshApplied", "onlyApplied", "blankApplied", "dateApplied", "freshNoColumn"].forEach((k) => { all[k] = res.every((r) => r[k]); });
  res.forEach((r) => {
    all.items = all.items.concat(r.items || []); all.broken = all.broken.concat(r.broken || []); all.invalid = all.invalid.concat(r.invalid || []);
    all.skipped += r.skipped || 0; all.skippedFresh += r.skippedFresh || 0; all.skippedDate += r.skippedDate || 0;
  });
  all.done = !all.items.length;
  return all;
}
async function readRange0(o) {
  const ask = { from: o.from || "", to: o.to || "", dir: o.dir, skip: o.skip || [], only: o.only || [], onlyBlank: !!o.onlyBlank, fresh: +o.fresh || 0, now: o.now || "",
    dateFrom: o.dateFrom || "", dateTo: o.dateTo || "", dateKind: o.dateKind || "order" };   // v3.8: date filter (sheet script v25)
  let r = await listInParts(ask);
  if (r.ok) return r;
  if (!/unknown action/i.test(r.error || "")) return r;
  log("Your sheet script is an older version - reading the rows 100 at a time (update the script for an instant start).", "warn");
  const all = { ok: true, items: [], broken: [], invalid: [], skipped: 0 };
  let cursor = "";
  for (let i = 0; i < 1000; i++) {
    r = await sheetCall("next", Object.assign({ limit: 100, cursor }, ask));
    if (!r.ok) return r;
    all.items = all.items.concat(r.items || []); all.broken = all.broken.concat(r.broken || []); all.invalid = all.invalid.concat(r.invalid || []); all.skipped += r.skipped || 0;
    Object.assign(all, { from: r.from, to: r.to, dir: r.dir });
    if (!r.items || !r.items.length || !(r.remaining > 0)) break;
    cursor = r.nextRow; ask.from = r.from; ask.to = r.to;
  }
  return all;
}

// ---------------- carriers: the sheet's Carrier column -> Track123 carrier code ('' = auto-detect) ----------------
//   1. your rules in Settings (they win - e.g. "dhl = dhlglobalmail")
//   2. otherwise Track123's own list of ~2,400 carriers: "Uni_Uni", "UNIUNI", "uni uni" -> uniuni, "OnTrac" -> ontrac …
//   3. not recognised -> auto-detect (and the log names it, so you can add a rule)
const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
const FILLER = /\b(inc|llc|ltd|co|corp|company|shipping|logistics|courier|delivery|deliveries|services?|group|carrier|parcel|post)\b/g;
function courierIndex(list) {
  const byCode = new Map(), byName = new Map(), names = [];
  (list || []).forEach(([code, name, type]) => {
    const pri = type === 1 ? 0 : 1;          // 1 = parcel carrier (preferred over airlines / shipping lines)
    const k1 = norm(code), k2 = norm(name);
    if (k1 && (!byCode.has(k1) || byCode.get(k1).pri > pri)) byCode.set(k1, { code, pri });
    if (k2 && (!byName.has(k2) || byName.get(k2).pri > pri)) byName.set(k2, { code, pri });
    if (k2 && type === 1) names.push([k2, code]);
  });
  return { byCode, byName, names, size: (list || []).length, codes: new Set((list || []).map((x) => x[0])) };
}
// ShipCube's main carriers, exactly as they come in the sheet (used when no rule in Settings matches)
const MAIN = { usps: "usps", shippousps: "usps", uspsmodern: "usps", endicia: "usps", stampscom: "usps", uniuni: "uniuni", gofo: "gofo-express", dhlecommerce: "dhlglobalmail", ups: "ups", fedex: "fedex" };
// Amazon: Track123 has several "Amazon shipping" carriers (India, UK, Italy …). ShipCube's are always the US one,
// "Amazon Shipping + Amazon MCF" - found by its NAME in Track123's own list, so no code is hard-coded.
function amazonCode(idx) {
  if (!idx || !idx.byName) return "";
  const h = idx.byName.get("amazonshippingamazonmcf");
  if (h) return h.code;
  for (const [k, x] of idx.byName) if (/^amazon/.test(k) && /mcf/.test(k)) return x.code;
  return "";
}
// a carrier typed by a person (Settings rule, prefix line): a Track123 code OR a carrier name -> the Track123 code
function resolveCarrier(val, idx) {
  const raw = String(val || "").trim();
  if (!raw || /^auto$/i.test(raw)) return "";
  const v = norm(raw);
  if (/^amazon/.test(v)) return amazonCode(idx);                 // any "amazon…" = Amazon Shipping + Amazon MCF ("" = auto-detect if the list isn't loaded)
  if (!idx || !idx.size) return raw;
  if (idx.codes.has(raw)) return raw;
  const h = idx.byCode.get(v) || idx.byName.get(v);
  return h ? h.code : raw;
}
function codeFor(carrier, rules, idx, tn, prefixRules) {
  const raw = String(carrier || "").trim();
  const v = norm(raw);
  // Carrier column is empty: try the tracking-number prefix (e.g. TBA… → amazon)
  if (!v && tn && prefixRules && prefixRules.length) {
    const up = String(tn).toUpperCase();
    for (const [pfx, code] of prefixRules) { if (pfx && up.startsWith(pfx)) return { code: resolveCarrier(code, idx), how: "prefix", pfx }; }
  }
  if (!v) return { code: "", how: "empty" };
  for (const [pat, code] of rules || []) { const p = norm(pat); if (p && v.includes(p)) return { code: resolveCarrier(code, idx), how: "rule" }; }
  if (Object.prototype.hasOwnProperty.call(MAIN, v)) return { code: MAIN[v], how: "main" };
  if (/^amazon/.test(v)) return { code: amazonCode(idx), how: "main" };    // amazon_shipping_api_v2, Amazon, Amazon Shipping … (never India / UK / Italy)
  if (!idx || !idx.size) return { code: "", how: "unknown" };
  const exact = (k) => k && (idx.byCode.get(k) || idx.byName.get(k));
  let hit = exact(v) || exact(norm(raw.toLowerCase().replace(/[_\-]+/g, " ").replace(FILLER, " ")));
  if (!hit && v.length >= 4) {                 // "GOFO Express" ~ "GOFO" - only if exactly one carrier fits
    const c = idx.names.filter(([k]) => k.length >= 4 && (k.startsWith(v) || v.startsWith(k)));
    const codes = [...new Set(c.map((x) => x[1]))];
    if (codes.length === 1) hit = { code: codes[0] };
  }
  return hit ? { code: hit.code, how: "list" } : { code: "", how: "unknown" };
}
// same-carrier rows go together (one Track123 page = one carrier); row order is kept inside each carrier
function byCarrier(list) {
  const groups = new Map();
  list.forEach((x) => { const k = x.code || ""; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(x); });
  return [...groups.values()].flat();
}

// ---------------- the writer: pastes results into the sheet in big blocks, one call at a time ----------------
// 4.1.0: FIX ROW NUMBERS before writing. When rows of the sheet moved (sorted, inserted, old rows trimmed) the sheet script
// searched the WHOLE tracking column for every write - on a 500,000-row sheet that ran past Google's time limit, the write
// failed and was tried again and again, so thousands of results stayed "being written". Now the bot downloads the tracking
// column (fast read) and puts the right row number on every waiting result itself; results whose number isn't in the sheet
// any more are dropped (as the script did).
async function fixRows() {
  const b = (S.req && S.req.base) || {};
  if (!b.sheetId || b.gid === undefined || b.gid === null || b.gid === "" || !S.buffer.length) return false;
  const p = await sheetCall("ping", {});
  if (!p || !p.ok || !p.columns || !p.columns.tracking) return false;
  const L = String(p.columns.tracking).split("=")[0].trim(), first = +p.firstRow, last = +p.lastRow;
  if (!/^[A-Z]+$/.test(L) || !(last >= first)) return false;
  const parts = []; for (let a = first; a <= last; a += 100000) parts.push([a, Math.min(last, a + 99999)]);
  const got = new Array(parts.length); let next = 0, bad = false;
  await Promise.all(Array.from({ length: Math.min(3, parts.length) }, async () => {
    while (!bad && next < parts.length) { const k = next++; const t = await csvFetch(b.sheetId, b.gid, `${L}${parts[k][0]}:${L}${parts[k][1]}`); if (t == null) { bad = true; return; } got[k] = parseCsv(t); }
  }));
  if (bad) return false;
  if (got.some((g) => g.some((row) => row.length > 1 && row.slice(1).some((x) => x !== "")))) return false;   // more than the one column came back: not trusted
  const at = new Map(), index = new Map(); let r = first;
  got.forEach((g) => g.forEach((row) => { const k = String(row[0] || "").replace(/\s+/g, "").toUpperCase(); if (k) { at.set(r, k); (index.get(k) || index.set(k, []).get(k)).push(r); } r++; }));
  const n = S.buffer.length, out = []; let moved = 0, missing = 0;
  for (const it of S.buffer.slice(0, n)) {
    const k = String(it.tn || "").replace(/\s+/g, "").toUpperCase();
    if (!k || at.get(+it.row) === k) { out.push(it); continue; }
    const rows = index.get(k);
    if (!rows) { missing++; continue; }
    moved++; rows.forEach((rr) => out.push(Object.assign({}, it, { row: rr })));
  }
  // safety: if many numbers "aren't in the sheet", the download is probably wrong (other tab, other account…): drop NOTHING
  if (missing > 20 && missing > n * 0.05) { log(`Row check skipped: ${missing.toLocaleString()} of ${n.toLocaleString()} numbers weren't found in the downloaded column - writing them as they are.`, "warn"); return false; }
  S.buffer = out.concat(S.buffer.slice(n));                                  // results that arrived meanwhile stay at the end
  log(`Row check ✓ ${n.toLocaleString()} waiting result(s): ${moved ? `${moved.toLocaleString()} moved to their new row` : "all on their rows"}${missing ? `, ${missing.toLocaleString()} not in the sheet any more (dropped)` : ""}.`, moved || missing ? "warn" : "ok");
  return true;
}
async function flush() {
  if (!S || S.writing || !S.buffer.length || !S.req) return;
  S.writing = true; save();
  if (S.needFix) { S.needFix = false; try { await fixRows(); } catch (e) { log("Row check failed (" + e.message + ") - writing anyway.", "warn"); } if (!S.buffer.length) { S.writing = false; save(); checkFinish(); return; } }
  if (S.buffer.length > WRITE_CHUNK) S.buffer.sort((a, b) => a.row - b.row);      // rows that are close together go in one write (much quicker for the sheet)
  const size = Math.max(25, Math.min(WRITE_CHUNK, S.wchunk || WRITE_CHUNK));        // smaller writes after a failure
  const chunk = S.buffer.slice(0, size);
  const r = await sheetCall("update", { items: chunk, history: !!(S.nonstop || S.hist) });      // Status History: always in 24/7, in Normal mode when "Write status history" is ticked
  if (r.ok) {
    S.buffer.splice(0, chunk.length);
    S.wfails = 0; S.wchunk = Math.min(WRITE_CHUNK, (S.wchunk || WRITE_CHUNK) * 2);
    if (r.moved > 0 && S.buffer.length > 50) S.needFix = true;              // rows have moved: fix the rest before the next write
    S.written += r.written || 0;
    if ((S.nonstop || S.hist) && !S.histWarned) {      // the Status History must really arrive - say it when it can't
      if (!(+r.v >= 28)) { S.histWarned = 1; log(`⚠ The LIVE sheet script is ${r.v ? "v" + r.v : "an old version"} - v28 is needed, or the Status History column can stay empty. Paste Tracking_Sheet_Script.gs.txt into the script project of THIS link and deploy a new version there (Manage deployments > ✏): …${String((S.req || {}).url || "").replace(/\/exec.*$/, "").replace(/^.*\/s\//, "").slice(0, 16)}…`, "bad"); }
      else if (r.histErr) { S.histWarned = 1; log("Status History couldn't be written: " + r.histErr, "bad"); }
    }
    if (S.alert && /sheet/i.test(S.alert)) S.alert = "";
    if (r.missing && r.missing.length) log(`${r.missing.length} number(s) were not found in the sheet any more (rows deleted?) - skipped.`, "warn");
    if (S.db) S.dbLeft = (S.dbLeft || []).concat(chunk.map((x) => x.row));
    S.writing = false; save();
    if (S.db && S.dbLeft.length) await dbFlush();
  } else {
    S.writing = false;
    S.wfails = (S.wfails || 0) + 1; S.wchunk = Math.max(25, Math.floor(size / 2));
    if (S.wfails === 1 || S.wfails % 5 === 0) S.needFix = true;              // rows may have moved: check them before the next try
    S.alert = "Can't write to the sheet right now - retrying: " + r.error;
    log("Sheet: " + r.error + " - retrying in 10 s (nothing is lost).", "bad");
    save();
    await new Promise((res) => setTimeout(res, 10000));
  }
  if (S.buffer.length) return flush();
  checkFinish();
}

// ---------------- Firebase (database) ----------------
// After every sheet write the bot reads back EVERY column of those rows ('rows' action) and sends them to the
// Cloud Function "sync", which writes Firestore (shipments + history). The sheet stays the same as before.
// Settings kept in chrome.storage.local: { url, apiKey, refresh, email, idToken, exp }.  The password is never stored.
const DB_KEY = "sctrk_db";
async function dbCfg() { return ((await chrome.storage.local.get(DB_KEY))[DB_KEY]) || null; }
async function dbSaveCfg(c) { await chrome.storage.local.set({ [DB_KEY]: c }); }
async function dbLogin(email, password, url, apiKey) {
  if (!url || !apiKey) return { ok: false, error: "Enter the database link and the Firebase Web API key" };
  const r = await fetch("https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=" + encodeURIComponent(apiKey), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password, returnSecureToken: true }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) return { ok: false, error: (j.error && j.error.message) || "Sign-in failed" };
  if (!/@shipcube\.com$/i.test(j.email || "")) return { ok: false, error: "Only @shipcube.com accounts can use the database" };
  await dbSaveCfg({ url: String(url).replace(/\/+$/, ""), apiKey, refresh: j.refreshToken, email: j.email, idToken: j.idToken, exp: Date.now() + (+j.expiresIn || 3600) * 1000 - 60000 });
  log("Database: signed in as " + j.email + ".", "ok");
  return { ok: true, email: j.email };
}
async function dbToken(c) {
  if (c.idToken && c.exp > Date.now()) return c.idToken;
  const r = await fetch("https://securetoken.googleapis.com/v1/token?key=" + encodeURIComponent(c.apiKey), { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "grant_type=refresh_token&refresh_token=" + encodeURIComponent(c.refresh) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.id_token) throw new Error("database sign-in expired - sign in again in the bot's Settings");
  c.idToken = j.id_token; c.refresh = j.refresh_token || c.refresh; c.exp = Date.now() + (+j.expires_in || 3600) * 1000 - 60000;
  await dbSaveCfg(c);
  return c.idToken;
}
async function dbCall(c, path, body) {
  const tok = await dbToken(c);
  const r = await fetch(c.url + "/" + path, { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + tok }, body: JSON.stringify(body) });
  let j; try { j = await r.json(); } catch { j = { ok: false, error: "database replied " + r.status }; }
  return j;
}
// writes the rows waiting in S.dbLeft: read all columns from the sheet, then send them to the database
async function dbFlush() {
  if (!S || !S.db || !S.dbLeft || !S.dbLeft.length || S.dbBusy) return;
  S.dbBusy = true; save();
  let tries = 0;
  try {
    const c = await dbCfg();
    if (!c || !c.refresh) throw new Error("not signed in to the database");
    while (S.dbLeft.length && tries < 3) {
      const rows = [...new Set(S.dbLeft)].slice(0, 200);
      const sr = await sheetCall("rows", { rows });                       // every column of these rows, after the status write
      if (!sr.ok) throw new Error("reading the sheet rows: " + sr.error);
      const dr = await dbCall(c, "sync", { source: (S.req && S.req.base && S.req.base.tab) || "", headers: sr.headers, rows: sr.rows });
      if (!dr.ok) throw new Error("database: " + (dr.error || "write failed"));
      S.dbLeft = S.dbLeft.filter((r) => rows.indexOf(r) === -1);
      S.dbSynced = (S.dbSynced || 0) + (dr.written || rows.length);
      S.dbAlert = ""; save();
    }
  } catch (e) {
    tries++;
    S.dbAlert = "Database write paused: " + e.message + " - the sheet is already up to date; the bot retries on the next run.";
    log("Database: " + e.message, "bad");
  } finally { S.dbBusy = false; save(); }
}

// ---------------- the queue ----------------
// ---------------- two PCs (or a person) on the same Blank / Not found rows ----------------
// Before a batch goes out, the next rows are read from the sheet again (up to 300 at a time). A row that is no
// longer blank / "Not found" - another PC or a person already filled it - is dropped, so when two PCs meet in the
// middle they skip what the other did and finish. Needs the sheet script v15 ("rows").
function stillWanted(st) {
  st = String(st || "").trim();
  if (S.onlyKind === "blank") return !st;
  if (S.onlyKind === "nf") return /^not found$/i.test(st);
  if (S.onlyKind === "bnf") return !st || /^not found$/i.test(st);
  return true;
}
let prechecking = false;
async function precheck(site) {
  if (!S.onlyKind || S.noRowsAction || prechecking) return;
  const q = site === "usps" ? S.uq : S.queue, pos = site === "usps" ? S.upos : S.pos, now = Date.now(), FRESH = 90000;
  let need = false, seen = 0;
  for (let i = pos; i < q.length && seen < 100; i++) { if (q[i].done) continue; seen++; if (!q[i].chk || now - q[i].chk > FRESH) { need = true; break; } }
  if (!need) return;
  const pick = []; let lo = Infinity, hi = -Infinity;
  for (let i = pos; i < q.length && pick.length < 300; i++) {
    const x = q[i];
    if (x.done || (x.chk && now - x.chk <= FRESH)) continue;
    const a = Math.min(lo, x.row), b = Math.max(hi, x.row);
    if (pick.length && b - a > 6000) break;          // keep one sheet read small
    lo = a; hi = b; pick.push(x);
  }
  if (!pick.length) return;
  prechecking = true;
  let r;
  try { r = await sheetCall("rows", { rows: pick.map((x) => x.row) }); } catch { r = null; } finally { prechecking = false; }
  if (!r || !r.ok || !Array.isArray(r.rows)) {
    if (r && /unknown action/i.test(r.error || "")) { S.noRowsAction = 1; log("Tip: update the sheet script to v15 - then two PCs on the same Blank / Not found rows skip what the other one already did.", "warn"); }
    return;
  }
  const by = {}; r.rows.forEach((y) => { by[y.row] = y; });
  let gone = 0, from = Infinity, to = -Infinity;
  pick.forEach((x) => {
    x.chk = now;
    const y = by[x.row];
    if (!y) return;
    if ((y.tn && y.tn.toUpperCase() !== String(x.tn).toUpperCase()) || !stillWanted(y.status)) { x.done = 1; gone++; from = Math.min(from, x.row); to = Math.max(to, x.row); }
  });
  if (gone) {
    S.total = Math.max(0, (S.total || 0) - gone); S.othersDid = (S.othersDid || 0) + gone;
    log(`${gone} row${gone > 1 ? "s" : ""} between ${from} and ${to} ${gone > 1 ? "were" : "was"} already filled in the sheet (another PC or a person) - skipped${S.othersDid > gone ? ` (${S.othersDid} so far)` : ""}.`);
    save();
  }
}

// numbers that came back without a status are tried again DURING the run (a full page of them, or any that waited
// 10 min) - not only at the very end, so a long run doesn't leave blank rows behind for hours.
function pullRetries(site) {
  const isU = site === "usps", size = isU ? USPS_BATCH : BATCH, now = Date.now();
  const mine = S.left.filter((x) => (x.site === "usps") === isU && canRetry(x) && now - (x.leftAt || 0) >= RETRY_WAIT);
  if (!mine.length) return;
  const oldest = minOf(mine.map((x) => x.leftAt || now));
  if (mine.length < size && now - oldest < 600000) return;
  // grouped by carrier: a Track123 page takes ONE carrier, so a mixed list made pages of 1-2 numbers
  const take = isU ? mine.slice(0, size) : byCarrier(byCarrier(mine).slice(0, size));
  S.left = S.left.filter((x) => !take.includes(x));
  if (isU) S.uq.splice(S.upos, 0, ...take); else S.queue.splice(S.pos, 0, ...take);
  log(`Trying ${take.length} number${take.length > 1 ? "s" : ""} again that had no status yet (rows ${rowsText(take)}).`);
}

function nextBatch(site, max) {
  if (site === "usps") {
    const items = [], seen = new Set(), cap = Math.max(1, Math.min(USPS_BATCH, max || USPS_BATCH));
    while (S.upos < S.uq.length) {
      const it = S.uq[S.upos], k = it.tn.toUpperCase();
      if (it.done) { S.upos++; continue; }           // already filled by another PC / person
      const own = notUsps(it.car || "", k);
      if (own) {              // only USPS numbers (9…, USPS carriers) are ever searched on usps.com - in any mode or round
        S.upos++; S.ugated = (S.ugated || 0) + 1; S.total = Math.max(0, (S.total || 0) - 1);
        if (S.ugated === 1 || S.ugated % 100 === 0) log(`Not sent to usps.com: row ${it.row} (${k.slice(0, 4)}… · ${own})${S.ugated > 1 ? ` - ${S.ugated} so far` : ""}. Left as it is in the sheet.`);
        continue;
      }
      if (!seen.has(k) && seen.size >= cap) break;
      seen.add(k); items.push(it); S.upos++;
    }
    if (!items.length) return null;
    return { items, tns: [...seen], url: USPS_URL + [...seen].join(","), code: "", site: "usps" };
  }
  const items = [], seen = new Set();
  while (S.pos < S.queue.length && S.queue[S.pos].done) S.pos++;
  const code = S.pos < S.queue.length ? S.queue[S.pos].code || "" : "";
  while (S.pos < S.queue.length) {
    const it = S.queue[S.pos], k = it.tn.toUpperCase();
    if (it.done) { S.pos++; continue; }              // already filled by another PC / person
    if ((it.code || "") !== code) break;                    // one carrier per Track123 page
    if (!seen.has(k) && seen.size >= BATCH) break;
    seen.add(k); items.push(it); S.pos++;
  }
  if (!items.length) return null;
  const url = TRACK_URL + [...seen].map(encodeURIComponent).join(",") + (code ? "&code=" + encodeURIComponent(code) : "");
  return { items, tns: [...seen], url, code };
}
// how many Track123 pages the queue still needs (a page = up to 100 numbers, one carrier per page - same rule as nextBatch)
// 24/7: the first part had little work, so fewer Track123 tabs were opened - a later part / round with more work opens the rest
async function topUpTrackTabs() {
  if (!S.running || S.stopping || BOT === "u") return;      // the USPS bot never opens Track123 tabs
  const wanted = Math.max(1, Math.min(MAX_TABS, +S.tabsWanted || +S.tabs || 1));
  const cur = Object.entries(S.workers || {}).filter(([, w]) => ((S.wsite || {})[w] || "track") === "track" && !(S.retire || {})[w]).length;
  const want = Math.min(wanted, Math.max(1, trackBatches()));
  if (want <= cur) return;
  S.tabs = want; S.active = Math.max(S.active || 0, want);
  let next = Math.max(0, ...Object.values(S.workers || {}).map(Number)) + 1;
  const ids = [];
  for (let k = 0; k < want - cur; k++) {
    const id = await newTab("https://www.track123.com/track"), w = next++;
    S.workers[id] = w; S.wsite[w] = "track"; S.wstate[w] = { state: "starting", rows: "", n: 0, at: Date.now(), site: "track" };
    chrome.tabs.update(id, { autoDiscardable: false }).catch(() => {});
    ids.push(id);
  }
  lightAll();
  log(`More work now - Track123 tabs: ${cur} → ${want}.`, "ok");
  save(true); ids.forEach((id) => kick(id));
}
function trackBatches() {
  let n = 0, seen = new Set(), code = null;
  for (let i = S.pos; i < S.queue.length; i++) {
    const it = S.queue[i], c = it.code || "", k = it.tn.toUpperCase();
    if (c !== code || (!seen.has(k) && seen.size >= BATCH)) { n++; code = c; seen = new Set(); }
    seen.add(k);
  }
  return n;
}
const rowsText = (items) => { const r = items.map((x) => x.row); return `${Math.min(...r)}–${Math.max(...r)}`; };

// a timed run ends like a Normal run on its last (or only) part; 24/7 keeps going (next part / round)
const timedLast = () => !!S.timed && !(+S.nsPartNext > 0);
const nsKeep = () => !!S.nonstop && !timedLast();
function checkFinish() {
  if (S.nsBetween || S.nsBusy) return;     // 24/7: between two rounds
  if (S.running && nsKeep()) {          // 24/7: fewer than 40 Not found numbers left - they wait (next round / part) for a full AfterShip page
    const pend = Math.max(0, (S.q17 || []).length - (S.q17pos || 0));
    if (pend > 0 && +S.nsPartNext > 0 && track123Left() === 0 && !Object.keys(S.inflight).some((k) => (S.wsite || {})[k] === "t17")) {   // more parts follow: AfterShip does them at the end of the round
      S.q17carry = (S.q17carry || []).concat(S.q17.slice(S.q17pos)); S.q17pos = S.q17.length;
      S.total = Math.max(0, (S.total || 0) - pend);
      log(`${pend} Not found number${pend > 1 ? "s wait" : " waits"} for AfterShip until 40 are collected (next part / round).`);
    }
  }
  if (!S.running || qLeft() > 0 || Object.keys(S.inflight).length) return;
  const todo0 = S.left.filter(canRetry), nowT = Date.now();
  // as soon as the oldest has waited the full time, take every number that has waited at least a third of it too - otherwise the
  // end of a run trickles: 10-12 numbers per round, each round waiting for the next few to "age"
  const ripe = todo0.some((x) => nowT - (x.leftAt || 0) >= RETRY_WAIT);
  const todo = todo0.filter((x) => nowT - (x.leftAt || 0) >= (ripe ? RETRY_WAIT / 3 : RETRY_WAIT));
  if (todo0.length && !todo.length) {     // all of them tried a moment ago: give Track123 time to finish asking the carriers
    S.retryAt = minOf(todo0.map((x) => (x.leftAt || 0) + RETRY_WAIT));
    if (!S.retryLogged) { S.retryLogged = 1; log(`${todo0.length} number${todo0.length > 1 ? "s" : ""} had no status yet - waiting ${Math.ceil((S.retryAt - nowT) / 60000)} min so Track123 can finish asking the carriers, then trying them again.`, "warn"); }
    return;
  }
  if (todo.length) {                      // a retry round for the numbers that had no status yet
    S.retryLogged = 0; S.retryAt = 0;
    S.left = S.left.filter((x) => !todo.includes(x));
    S.queue = byCarrier(todo.filter((x) => x.site !== "usps")); S.pos = 0; S.round++;
    S.uq = todo.filter((x) => x.site === "usps"); S.upos = 0;
    const viaT = S.uq.filter((x) => x.viaT123).length;
    if (viaT) log(`${viaT} USPS number(s) Track123 couldn't find - checking them on usps.com.`);
    if (S.uq.length && !S.ustop) ensureUspsTabs();
    log(`Retrying ${todo.length} number(s) that had no status yet (round ${S.round})…`, "warn");
    save(true); kickAll(); return;
  }
  if (S.buffer.length || S.writing) { S.finishing = true; save(); return; }   // wait for the last write
  if (S.sweeping) return;
  if (!S.swept && S.runCode && S.rng) { sweep(); return; }   // last check: anything of this run still empty in the sheet?
  if (S.ustop) {
    const parked = S.left.filter((x) => x.site === "usps").length + Math.max(0, (S.uq || []).length - (S.upos || 0));
    S.left = S.left.filter((x) => x.site !== "usps");
    if (parked) log(`${parked} USPS row(s) were left empty because usps.com was stopped (${S.ustop === "budget" ? "daily limit" : "blocked"}) - run “Only blank” on this range later.`, "warn");
  }
  S.gaveUp = S.left;
  if (S.left.length) log(`Still no status after all tries (left unchanged): sheet rows ${S.left.slice(0, 15).map((x) => x.row).join(", ")}${S.left.length > 15 ? "…" : ""}`, "warn");
  if (S.keptBack) { log(`Kept the old status on ${S.keptBack} row(s) that were already further along (Awaiting status, In transit, Out for delivery…) but now showed only “Info received / Label created”: rows ${(S.keptBackRows || []).slice(0, 15).join(", ")}${S.keptBack > 15 ? "…" : ""}`, "warn"); S.keptBack = 0; S.keptBackRows = []; }
  if (S.keptNF) { log(`Kept the old status on ${S.keptNF} row(s) where the check now said “Not found” (a row that already had a status is never set back to Not found).`, "warn"); S.keptNF = 0; }
  if (S.kept && S.kept.length) log(`Kept “Delivered” on ${S.kept.length} row(s) where the check now showed an earlier status: rows ${S.kept.slice(0, 15).join(", ")}${S.kept.length > 15 ? "…" : ""}`, "warn");
  const probs = S.problems || [];
  chrome.storage.local.set({ [PROB_KEY]: { at: Date.now(), sheet: S.sheetName || "", list: probs } }).catch(() => {});
  if (probs.length) log(`⚠ ${probs.length} problem shipment(s) - Exception / Failed attempt / Expired / no movement for ${STUCK_DAYS}+ days. See “Problem shipments” in the panel.`, "warn");
  const secs = Math.max(1, Math.round((Date.now() - S.startedAt) / 1000));
  const dur = secs >= 3600 ? `${Math.floor(secs / 3600)} h ${Math.round((secs % 3600) / 60)} min` : secs >= 60 ? `${Math.floor(secs / 60)} min ${secs % 60} s` : `${secs} s`;
  const T = S.totals, perMin = Math.round(T.checked / secs * 60);
  S.doneText = `Did ${T.checked} in ${dur} (${perMin}/min)`;
  if (!nsKeep()) notify(S.scheduled ? "Scheduled tracking run finished" : "ShipCube Tracking Bot - run finished",
    `${S.sheetName ? S.sheetName + " · " : ""}Did ${T.checked} in ${dur} · ${T.delivered} delivered · ${T.notDelivered} on the way · ${T.notFound} not found · ${T.changed || 0} changed${probs.length ? ` · ${probs.length} problem shipment(s)` : ""}${S.gaveUp.length ? ` · ${S.gaveUp.length} without a status` : ""}`);
  { const cg = Object.entries(T.chg || {}).sort((x, y) => y[1] - x[1]); if (cg.length) log(`Changed statuses: ${cg.map(([k, v]) => `${k} ${v}`).join(" · ")}`, "ok"); }
  log(`✓ Finished - did ${T.checked} tracking numbers in ${dur} (${perMin} per minute) · ${T.delivered} delivered · ${T.notDelivered} on the way · ${T.notFound} not found · ${T.changed || 0} status changed${S.gaveUp.length ? ` · ${S.gaveUp.length} without a status` : ""}${S.othersDid ? ` · ${S.othersDid} already done by another PC` : ""}.`, "ok");
  if (nsKeep() && !S.stopping) {        // 24/7: the tabs stay open, the next round starts by itself
    S.nsBetween = true; S.finishing = false; S.nsEndChecked = 0; S.nsBetweenAt = Date.now(); S.nsNextAt = Date.now() + Math.max(0, +S.nsBreak || 0) * 60000;   // the break you chose (0 = next round straight away)
    if (!(+S.nsBreak > 0)) setTimeout(() => { nsTick().catch(() => {}); }, 1000);   // no break: do not wait for the 30 s alarm - new rows are checked and the next round starts at once
    S.queue = []; S.pos = 0; S.uq = []; S.upos = 0;
    if (+S.nsPartNext > 0) {      // 24/7 parts: more parts of this round follow - no break, no new-row check, straight to the next part
      S.nsEndChecked = 1; S.nsNextAt = 0; setTimeout(() => { nsTick().catch(() => {}); }, 1000);
      log(`🔁 24/7: part ${S.nsPartNo} of ${S.nsPartOf} of round ${S.nsRoundNo} done (${S.doneText}). The next part (rows from ${S.nsPartNext}) starts now.`, "ok");
      save(true); return;
    }
    log(`🔁 24/7: round ${S.nsRoundNo} done (${S.doneText}). ${S.nsBreak > 0 ? `Break of ${S.nsBreak} min - next round at ${new Date(S.nsNextAt).toTimeString().slice(0, 5)}` : "Next round starts now"} (by itself).`, "ok");
    save(true); return;
  }
  lightPages([]);
  closeWorkers();
  const wasTimed = !!S.timed;
  S.running = false; S.finishing = false; S.note = "Finished ✓ - " + (S.doneText || ""); S.finishedAt = Date.now(); S.queue = []; S.pos = 0; S.uq = []; S.upos = 0; S.wstate = {};
  if (wasTimed) { arSet({ want: false }); S.nonstop = false; planTimer().then((w) => { log(w ? `⏱ Timed run finished - tabs closed. Next start: ${new Date(w).toLocaleString([], { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })} (this PC's time).` : "⏱ Timed run finished - tabs closed. The timer is off.", "ok"); }).catch(() => {}); }
  save(true);
}

// ---------------- final sweep: re-read the sheet, every row of this run that is still EMPTY is tracked once more ----------------
// (catches anything lost on the way - a page that showed the status too late, a write that didn't land ...)
async function sweep() {
  S.sweeping = true; S.swept = true; save(true);
  let r = null;
  try { r = await listInParts({ from: S.rng.from, to: S.rng.to, dir: S.rng.dir, skip: [], only: [], onlyBlank: true }); } catch {}
  S.sweeping = false;
  if (!S.running) return;
  const again = [];
  if (r && r.ok && r.blankApplied) {
    (r.items || []).forEach((x) => {
      const c = S.runCode[x.row];
      if (!c || !VALID_TN.test(x.tn)) return;
      if (S.ustop && (c[2] === "usps" || c[3])) return;      // usps.com is stopped: these stay empty for a later run
      again.push(c[2] === "usps" || c[3] ? { row: x.row, tn: x.tn, code: "", site: "usps" } : { row: x.row, tn: x.tn, code: c[0] || "", cc: c[1] || "" });
    });
  }
  if (again.length) {
    S.left = S.left.filter((x) => !again.some((y) => y.row === x.row));
    S.queue = byCarrier(again.filter((x) => x.site !== "usps")); S.pos = 0;
    S.uq = again.filter((x) => x.site === "usps"); S.upos = 0; S.round++;
    if (S.uq.length && !S.ustop) ensureUspsTabs();
    log(`${again.length} row(s) of this run are still empty in the sheet - checking them once more…`, "warn");
    save(true); kickAll(); return;
  }
  checkFinish();
}

// "USPS only" runs: which numbers belong on usps.com. Lines "carrier = prefixes" (1-8 = digits 1 to 8).
const unorm = (s) => String(s || "").toLowerCase().replace(/[_\-]+/g, " ").replace(/\s+/g, " ").trim();
function parseUspsFilter(txt) {
  return String(txt || "").split(/\n/).map((l) => l.split("=")).filter((p) => p.length >= 2).map((p) => {
    const name = unorm(p[0]), pre = [];
    p.slice(1).join("=").split(/[,;]/).map((s) => s.trim().toUpperCase()).filter(Boolean).forEach((t) => {
      const m = t.match(/^(\d)-(\d)$/);
      if (m) for (let d = +m[1]; d <= +m[2]; d++) pre.push(String(d)); else pre.push(t);
    });
    return { name, usps: /usps|endicia/.test(name), pre };
  }).filter((r) => r.name && r.pre.length);
}
const UF_DEFAULT = "usps = 9\nusps modem = 9\nendicia = 9\nshippo usps = 9\namazon shipping api v2 = TBA\ndhl ecommerce = 1-8\nuniuni = U\nups = 1Z";
// usps.com gets ONLY: a number starting with a USPS prefix (9) whose Carrier is empty or a USPS carrier
// (usps, usps modem, endicia, shippo usps). Everything else -> "" is fine, otherwise why it is not sent.
const isUspsCar = (car) => /usps|endicia/.test(unorm(car));
function notUsps(car, tn, rules) {
  rules = rules && rules.length ? rules : (S.ufilter || (S.ufilter = parseUspsFilter(UF_DEFAULT)));
  car = unorm(car); tn = String(tn || "").toUpperCase();
  if (car && !isUspsCar(car)) return car;                                   // the sheet names another carrier
  const usPre = [].concat(...rules.filter((r) => r.usps).map((r) => r.pre));
  if (usPre.length && !usPre.some((p) => tn.startsWith(p))) {               // not a USPS number: say whose it is
    let best = "", len = 0;
    rules.filter((r) => !r.usps).forEach((r) => r.pre.forEach((p) => { if (tn.startsWith(p) && p.length > len) { len = p.length; best = r.name; } }));
    return best || "not a 9… number";
  }
  return "";
}

// ---------------- pacing: gentle pauses + automatic slow-down when Track123 pushes back ----------------
const COOL_S = [0, 10, 10, 10];
// usps.com pace: seconds between two usps.com pages of the same tab, and the most USPS tabs that pace allows
const UPACE = { normal: { lo: 15, hi: 45, tabs: 4, name: "Fast" }, slow: { lo: 60, hi: 120, tabs: 2, name: "Balanced" }, steady: { lo: 150, hi: 300, tabs: 1, name: "Careful" } };
const UBLOCK_MIN = [2, 10, 20, 30];      // usps.com showed its bot check: rest 2 min, then 10, 20, 30 min - stopped only after that
function setUspsPace(p) {
  S.upace = UPACE[p] ? p : "slow";
  const P = UPACE[S.upace];
  if ((S.utabs || 1) > P.tabs) { log(`usps.com pace “${P.name}”: ${P.tabs} USPS tab${P.tabs > 1 ? "s" : ""} at most (you chose ${S.utabs}).`); S.utabs = P.tabs; }
  S.uactive = Math.min(S.uactive || S.utabs, S.utabs); S.ucap = Math.min(S.ucap || S.utabs, S.utabs);
}      // break length (s) - the tabs are also halved, so a short break is enough
function pace(w, sig, tookAt) {
  if (!S.rest) S.rest = {};
  if (!S.cool) S.cool = { until: 0, level: 0, clean: 0 };
  if (S.active === undefined) S.active = S.tabs;
  if (S.gentle && S.mode !== "manual" && ((S.wsite || {})[w] || "track") === "usps") S.rest[w] = Date.now() + 3000 + Math.round(Math.random() * 7000);   // 3-10 s, different every time
  if (S.mode === "manual") return;
  if (((S.wsite || {})[w] || "track") === "usps") {          // USPS: its own pacing, the Track123 tabs carry on
    const un = S.utabs || 1;
    if (!S.ucap) S.ucap = un;
    const P = UPACE[S.upace] || UPACE.slow;
    S.rest[w] = Date.now() + rand(P.lo * 1000, P.hi * 1000);   // time between usps.com pages (the pace you chose), different every time
    if (sig.denied) {                                          // "Access Denied": usps.com rests 30 min, then 1 h, 1 h, 1 h (Track123 carries on); still denied -> usps.com stops for this run / round
      if (tookAt && tookAt < (S.usince || 0)) return;
      const k = (S.udenied = (S.udenied || 0) + 1), mins = 45;      // usps.com rests 45 min and tries again - as often as needed (it never gives up by itself)
      S.ucap = 1; S.uactive = 1; S.uclean = 0; S.usince = Date.now(); S.uresume = 1; S.ucool = Date.now() + mins * 60000 + rand(0, 120000);
      S.upace = "steady";
      log(`🚫 usps.com answered “Access Denied” - it has blocked this connection for now. usps.com rests ${mins >= 60 ? "1 hour" : mins + " min"}, then 1 USPS tab tries one page on the Careful speed and carries on by itself if it loads (try ${k}). Nothing is lost.`, "warn");
      return;
    }
    if (sig.blank) {                                           // the page stayed blank (even after the tab reloaded it once)
      if (tookAt && tookAt < (S.usince || 0)) return;        // started before the last slow-down: already counted
      // usually the TAB is broken, not usps.com: a brand-new tab fixes it (what a manual restart did). Up to 2 fresh
      // tabs in a row, the batch goes straight back to the front of the queue - no long break.
      const f = (S.ufresh = (S.ufresh || 0) + 1);
      if (f <= 2) {
        const back = S.left.filter((x) => x.site === "usps" && canRetry(x));
        S.left = S.left.filter((x) => !back.includes(x));
        S.uq.splice(S.upos, 0, ...back);
        S.rest[w] = Date.now() + rand(8000, 20000);
        log(`USPS tab ${w}: page stayed blank even after 3 reloads - closing it and opening a fresh tab (${f}/2); its ${back.length} numbers are tried again right away.`, "warn");
        replaceWorker(w, USPS_HOME);
        return;
      }
      const k = (S.ublocks = (S.ublocks || 0) + 1);
      if (k > UBLOCK_MIN.length) { parkUsps("blocked"); return; }    // still blocked after ~1 hour of resting: stop usps.com for now
      const mins = UBLOCK_MIN[k - 1], r = mins * 60000 + rand(0, 60000);
      S.ucap = 1; S.uactive = 1; S.uclean = 0; S.usince = Date.now(); S.uresume = 1; S.ucool = Date.now() + r;
      log(`usps.com showed a blank page (its bot check) - resting usps.com ${mins} min, then 1 USPS tab carries on${k < UBLOCK_MIN.length ? "" : " (last try - if it is still blocked, usps.com stops for now and the rows stay for an “Only blank” run)"}. Nothing is lost.`, "warn");
      return;
    }
    if (sig.captcha || sig.empty) {                            // page loaded but most numbers had no status
      if (tookAt && tookAt < (S.usince || 0)) return;
      S.ucap = Math.max(1, Math.ceil(S.ucap / 2)); S.uclean = 0; S.usince = Date.now(); S.ucool = Date.now() + 30000;
      log(`usps.com gave back mostly empty results - slowing down to ${S.ucap} USPS tab${S.ucap > 1 ? "s" : ""}, 30 s rest.`, "warn");
    } else {
      S.udenied = 0; S.ublank = 0; S.ublocks = 0; S.ufresh = 0;              // a good page: fresh-tab tries and the rest ladder start again
      if (S.ucap < un && tookAt >= (S.usince || 0) && ++S.uclean >= 5) { S.uclean = 0; S.ucap++; log(`usps.com is fine again - up to ${S.ucap} of ${un} USPS tabs.`, "ok"); }
    }
    S.uactive = S.ucap;                                        // every allowed USPS tab works (each still waits its own random time between pages)
    kickAll();
    return;
  }
  if (sig.frequent) {
    // Track123's "operation is too frequent" note: a long rest and down to 1 tab
    const c = S.cool;
    if (tookAt && tookAt < (c.since || 0)) return;
    const wait = 180000 + Math.round(Math.random() * 60000);   // 3-4 min
    c.level = 3; c.clean = 0; c.until = Date.now() + wait; c.since = Date.now();
    S.active = 1;
    log(`Track123 said "too frequent, restricted" (tab ${w}) - pausing all tabs ${Math.round(wait / 1000)} s and dropping to 1 of ${S.tabs} tabs. The bot speeds back up by itself after 4 clean batches.`, "warn");
  } else if (sig.captcha || sig.empty) {
    const c = S.cool;
    if (tookAt && tookAt < (c.since || 0)) return;             // started before the last slow-down: already counted
    c.level = Math.min(3, c.level + 1); c.clean = 0;
    c.until = Date.now() + COOL_S[c.level] * 1000; c.since = Date.now();
    S.active = Math.max(1, Math.ceil(S.active / 2));
    log(`Track123 is pushing back (${sig.captcha ? "security check" : "many numbers came back empty"}) tab ${w} - slowing down: ${S.active} of ${S.tabs} tab${S.tabs > 1 ? "s" : ""}, short break of ${COOL_S[c.level]} s.`, "warn");
  } else {
    const c = S.cool;
    if ((S.active < S.tabs || c.level > 0) && tookAt >= (c.since || 0)) {   // only batches started after the slow-down count
      c.clean++;
      if (c.clean >= 4) {                       // 4 clean batches in a row: speed up one step
        c.clean = 0; c.level = Math.max(0, c.level - 1);
        if (S.active < S.tabs) { S.active++; log(`Track123 is fine again - speeding up: ${S.active} of ${S.tabs} tabs.`, "ok"); kickAll(); }
      }
    }
  }
}

// swap a worker's tab for a brand-new one (same worker number, same place in the queue)
async function replaceWorker(w, home) {
  const tid = Object.keys(S.workers || {}).find((k) => S.workers[k] === w);
  if (!tid) return;
  S.replacing = S.replacing || {}; S.replacing[tid] = true;
  try {
    const nid = await newTab(home);
    delete S.workers[tid]; S.workers[nid] = w; lightAll();
    chrome.tabs.update(nid, S.ownWindow !== false ? { autoDiscardable: false, active: true } : { autoDiscardable: false }).catch(() => {});   // in the bot's own window: the fresh tab is the one shown
    const gone = async () => { try { await chrome.tabs.remove(+tid); } catch {} return !(await chrome.tabs.get(+tid).catch(() => null)); };
    if (!(await gone())) setTimeout(gone, 3000);           // the old tab must really be gone (a hung page can ignore the first close)
    save(); setTimeout(() => kick(nid), 4000);
  } catch (e) { log(`Couldn't open a fresh tab for tab ${w}: ${e.message}`, "bad"); }
}

// ---------------- watchdog: a tab that went quiet with a batch (page didn't load, site hung) is reloaded ----------------
// a worker tab that stops talking to the bot (page never loaded, site hung, tab frozen) is brought back:
//   1st: opened fresh (like typing the address again)  2nd: replaced by a brand-new tab  3rd: its rows are
//   handed back (tracked again later) and the tab is replaced again. USPS tabs are checked after 35 s, Track123 after 60 s.
const STALE = { usps: 35000, track: 60000, t17: 200000 };
const contact = {};          // worker -> last time its tab talked to the bot (not saved - it's only for the watchdog)
const touch = (tabId) => { if (S && S.workers && tabId && S.workers[tabId]) contact[S.workers[tabId]] = Date.now(); };
let fixing = false;
async function watchdog() {
  if (!S || !S.running || S.paused || fixing) return;
  fixing = true;
  try {
    const t = Date.now();
    if (!S.fix) S.fix = {};
    for (const [tid, w] of Object.entries(S.workers || {})) {
      const site = (S.wsite || {})[w] || "track", b = S.inflight[w];
      const last = Math.max(contact[w] || 0, b ? b.seen || b.at || 0 : 0, S.startedAt || 0, S.resumedAt || 0);
      if (t - last < STALE[site]) continue;
      const name = `${site === "usps" ? "USPS tab" : site === "t17" ? "AfterShip tab" : "Tab"} ${w}`, home = site === "usps" ? USPS_HOME : site === "t17" ? T17_HOME : "https://www.track123.com/track";
      const n = (S.fix[w] = (S.fix[w] || 0) + 1);
      contact[w] = t; if (b) b.seen = t;
      if (n >= 3 && b) {          // still nothing: hand the rows back so other tabs / a later round do them
        delete S.inflight[w];
        if (site === "t17") b.items.forEach((x) => q17Add(Object.assign({}, x, { t17tries: (x.t17tries || 0) + 1 })));
        else b.items.forEach((x) => {
          const y = Object.assign({}, x, site === "usps" ? { blank: (x.blank || 0) + 1 } : { tries: (x.tries || 0) + 1 });
          S.left = S.left.filter((z) => z.row !== y.row); S.left.push(y);
        });
        log(`${name} still didn't load - rows ${rowsText(b.items)} are tracked again later.`, "warn");
        S.fix[w] = 1;
      }
      if (n === 1) {
        log(`${name} didn't load${b ? ` (rows ${rowsText(b.items)})` : ""} - opening it fresh.`, "warn");
        chrome.tabs.update(+tid, { url: home }).catch(() => {});
      } else {
        log(`${name} still didn't load - replacing it with a new tab.`, "warn");
        try {
          S.replacing = S.replacing || {}; S.replacing[tid] = true;
          const nid = await newTab(home);
          delete S.workers[tid]; S.workers[nid] = w;
          chrome.tabs.update(nid, { autoDiscardable: false }).catch(() => {});
          chrome.tabs.remove(+tid).catch(() => {});
          lightAll();
        } catch (e) { log(`Couldn't replace ${name}: ${e.message}`, "bad"); }
      }
      save();
      checkFinish();
    }
  } finally { fixing = false; }
}
setInterval(() => { ready.then(watchdog); }, 15000);
try { chrome.alarms.create("sctrk_watch", { periodInMinutes: 0.5 }); chrome.alarms.onAlarm.addListener((a) => { if (a.name === "sctrk_watch") { ready.then(watchdog); ready.then(nsTick); tabJanitor(); autoRestart().catch(() => {}); timerCheck().catch(() => {}); } }); } catch {}

// ---------------- 24/7 mode: the whole sheet in rounds, every row once per round, new rows picked up within ~5 min ----------------
const NS_KEY = ("sctrk_nsmsg" + SFX), NS_MIN_ROUND = 0, NS_NEWROWS = 5 * 60000, PART_SIZE = 100000;   // 24/7 "work in parts": 100,000 rows that NEED a check at a time
async function nsMsg() { try { return (await chrome.storage.local.get(NS_KEY))[NS_KEY] || null; } catch { return null; } }
// one 24/7 tick at a time: the 30 s alarm and the "no break" timer could both start the next part / round at the same moment
// (that started a part twice - "part 3 of 2")
let nsTicking = false;
async function nsTick() {
  if (nsTicking) return;
  nsTicking = true;
  try { await nsTick0(); } finally { nsTicking = false; }
}
async function nsTick0() {
  if (!S || !S.running || !S.nonstop || S.paused || S.stopping || S.nsBusy) return;
  const t = Date.now();
  if (S.nsBetween) {
    const m = await nsMsg(); if (!m) return;
    // the round is done: first new rows at the bottom (if no To row is set) - they are tracked now (also during the break,
    // checked every 5 min), THEN the next round starts when the break is over
    const more = +S.nsPartNext > 0;          // 24/7 parts: the next part of the same round
    if (!more && !+m.to && S.nsLast && (!S.nsEndChecked || t - (S.nsChecked || 0) >= NS_NEWROWS)) {
      S.nsEndChecked = 1;
      S.nsBusy = 1; S.nsAdded = 0;
      try { await startRun(Object.assign({}, m, { rerange: true, append: true, from: String(S.nsLast + 1), to: "", dir: 1 })); } catch {} finally { S.nsBusy = 0; }
      S.nsChecked = Date.now();
      if (S.nsAdded > 0) { S.nsBetween = false; S.swept = false; save(true); kickAll(); return; }
    }
    if (!more && t < (S.nsNextAt || 0)) return;          // the break between rounds isn't over yet
    S.nsBusy = 1;
    try {
      S.nsBetween = false; if (!more) S.nsRoundNo = (S.nsRoundNo || 1) + 1; S.round = 1; S.left = []; S.gaveUp = []; S.swept = false; S.sweeping = false;
      S.totals = { checked: 0, delivered: 0, notDelivered: 0, notFound: 0, changed: 0 }; S.startedAt = t; S.total = 0; S.nsChecked = t;
      S.ustop = S.uspsOff ? "off" : ""; S.q17 = []; S.q17pos = 0; S.udenied = 0; S.ublocks = 0; S.ublank = 0; S.ucool = 0; S.problems = []; S.kept = [];
      if (!more) { logChain = logChain.then(() => chrome.storage.local.set({ [LOG_KEY]: [] })).catch(() => {}); await logChain; }   // a clean log for every new round
      await startRun(Object.assign({}, m, { rerange: true, nsRound: true, nsPartFrom: more ? +S.nsPartNext : 0 }));
      const carry = S.q17carry || []; S.q17carry = [];
      if (carry.length) { const n0 = (S.q17 || []).length; carry.forEach((x) => q17Add(x)); S.total = (S.total || 0) + Math.max(0, (S.q17 || []).length - n0); }
    } finally { S.nsBusy = 0; save(true); }
    return;
  }
  if (t - (S.nsChecked || 0) < NS_NEWROWS || !S.nsLast || +S.nsPartNext > 0) return;      // (parts left: no new-row check yet)
  S.nsChecked = t;
  const m = await nsMsg(); if (!m || +m.to) return;      // a To row is set: no new rows beyond it
  S.nsBusy = 1;
  try { await startRun(Object.assign({}, m, { rerange: true, append: true, from: String(S.nsLast + 1), to: "", dir: 1 })); } catch {} finally { S.nsBusy = 0; }
}

// USPS tabs opened only when they're needed (Track123-first: for the numbers Track123 couldn't find)
let openingUsps = false;
async function ensureUspsTabs() {
  if (openingUsps || S.ustop || Object.values(S.wsite || {}).includes("usps")) return;
  openingUsps = true;
  try {
    const need = Math.max(1, Math.min(6, S.utabs || 1, Math.ceil((S.uq.length - S.upos) / USPS_BATCH) || 1));
    let next = Math.max(0, ...Object.values(S.workers || {})) + 1;
    for (let i = 0; i < need; i++) {
      const id = await newTab(USPS_HOME), w = next++;
      S.workers[id] = w; S.wsite[w] = "usps"; S.wstate[w] = { state: "starting", rows: "", n: 0, at: Date.now(), site: "usps" };
      if (i) S.rest[w] = Date.now() + 6000 * i;
      chrome.tabs.update(id, { autoDiscardable: false }).catch(() => {});
      kick(id);
    }
    S.uactive = need; lightAll(); save(true);
  } finally { openingUsps = false; }
}

// ---------------- AfterShip queue + its tab ----------------
const nowStr = () => { const d = new Date(), p = (n) => String(n).padStart(2, "0"); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`; };
// a number for AfterShip; after T17_MAX tries without an answer it keeps Track123's "Not found" (no red - AfterShip never really said so)
// AfterShip already said "Not found" for these numbers: they are not sent there again for T17_RECHECK_DAYS days (remembered on this PC)
const T17_SEEN_KEY = "sctrk_t17seen", T17_RECHECK_DAYS = 3;
let t17seen = {}, t17saveT = 0;
chrome.storage.local.get(T17_SEEN_KEY).then((r) => { t17seen = Object.assign(r[T17_SEEN_KEY] || {}, t17seen); }).catch(() => {});
const dayNo = () => Math.floor(Date.now() / 86400000);
const t17Seen = (tn) => { const v = t17seen[String(tn || "").toUpperCase()]; return !!v && dayNo() - v < T17_RECHECK_DAYS; };
function t17Mark(tn) {
  t17seen[String(tn || "").toUpperCase()] = dayNo();
  clearTimeout(t17saveT);
  t17saveT = setTimeout(() => {
    const keep = dayNo() - 14; const ks = Object.keys(t17seen);
    if (ks.length > 30000) ks.forEach((k) => { if (t17seen[k] < keep) delete t17seen[k]; });
    chrome.storage.local.set({ [T17_SEEN_KEY]: t17seen }).catch(() => {});
  }, 3000);
}
// USPS numbers (also DHL eCommerce / others with a 420+ZIP prefix, delivered by USPS): AfterShip only shows "Access Restricted" for them
const usps17 = (tn) => { const t = String(tn || "").toUpperCase().replace(/\s+/g, ""); return /^(420\d{5}(\d{4})?)?9[1-5]\d{18,26}$/.test(t) || /^420\d{20,}$/.test(t); };
function q17Add(x) {
  if (!S.q17) { S.q17 = []; S.q17pos = 0; }
  if (BOT === "u" || (x.t17tries || 0) >= T17_MAX || usps17(x.tn) || t17Seen(x.tn)) {   // (USPS bot: never AfterShip)      // tried enough, a USPS number, or AfterShip said Not found a short while ago: it keeps "Not found" (a row with a real status keeps it)
    const w = { row: x.row, tn: x.tn, status: "Not found", t123: "Not found", st: "Not found", del: false, checked: nowStr(), date: nowStr() };
    addTotal("Not found"); S.buffer.push(...guard([w])); return;
  }
  if (S.q17.slice(S.q17pos).some((y) => y.row === x.row)) return;
  S.q17.push({ row: x.row, tn: x.tn, code: "", site: "t17", t17tries: x.t17tries || 0 });
  ensure17Tab();
}
let opening17 = false;
const track123Left = () => Math.max(0, S.queue.length - S.pos) + S.left.filter((x) => x.site !== "usps" && canRetry(x)).length
  + Object.keys(S.inflight).filter((k) => ((S.wsite || {})[k] || "track") === "track").length;
async function ensure17Tab() {
  if (opening17 || !S.running || Object.values(S.wsite || {}).includes("t17")) return;
  const pend = Math.max(0, (S.q17 || []).length - (S.q17pos || 0));
  if (!pend || track123Left() > 0) return;                // AfterShip starts when Track123 has finished the round
  if (nsKeep() && +S.nsPartNext > 0) return;                // 24/7 parts: the Not found numbers wait for the end of the round
  opening17 = true;
  try {
    const id = await newTab(T17_HOME), w = Math.max(0, ...Object.values(S.workers || {})) + 1;
    S.workers[id] = w; S.wsite[w] = "t17"; S.wstate[w] = { state: "starting", rows: "", n: 0, at: Date.now(), site: "t17" };
    chrome.tabs.update(id, { autoDiscardable: false }).catch(() => {});
    log("Opened an AfterShip tab for the Not found numbers (20 at a time).");
    lightAll(); save(true); kick(id);
  } catch {} finally { opening17 = false; }
}
function nextBatch17() {
  const items = [], seen = new Set();
  while ((S.q17pos || 0) < (S.q17 || []).length) {
    const it = S.q17[S.q17pos], k = it.tn.toUpperCase();
    if (!seen.has(k) && seen.size >= T17_BATCH) break;
    seen.add(k); items.push(it); S.q17pos++;
  }
  if (!items.length) return null;
  return { items, tns: [...seen], url: T17_URL + [...seen].map(encodeURIComponent).join("%2C"), code: "", site: "t17" };
}
// usps.com switch (panel, also during a run): Off = the USPS rows still waiting go to Track123, the usps.com tabs close; On = usps.com starts again
async function setUsps(on) {
  S.uspsOff = !on;
  if (!S.running) { save(true); return; }
  if (!on) {
    const rest = (S.uq || []).slice(S.upos || 0).concat(S.left.filter((x) => x.site === "usps"));
    S.left = S.left.filter((x) => x.site !== "usps");
    S.uq = (S.uq || []).slice(0, S.upos || 0);
    S.total = Math.max(0, (S.total || 0) - rest.length);       // left for the USPS run - never sent to Track123
    S.ustop = "off";
    for (const [tid, w] of Object.entries(S.workers || {})) if ((S.wsite || {})[w] === "usps" && !S.inflight[w]) {
      delete S.workers[tid]; delete S.wstate[w]; delete S.wsite[w]; chrome.tabs.remove(+tid).catch(() => {});
    }
    log(`usps.com switched OFF - ${rest.length} USPS row${rest.length === 1 ? "" : "s"} still waiting are left as they are for the USPS run; the usps.com tabs close.`, "warn");
    save(true); kickAll();
  } else {
    S.ustop = ""; S.udenied = 0; S.ucool = 0; S.ublocks = 0; S.ublank = 0;
    log("usps.com switched ON - USPS rows go to usps.com again (new rows and the next 24/7 round).", "ok");
    if ((S.uq || []).length > (S.upos || 0)) ensureUspsTabs();
    save(true);
  }
}

// ---------------- job finished: close the bot's tabs (and its own window) ----------------
// close Track123 / usps.com tabs in the bot's window that are NOT current workers (strays left by an earlier run)
async function closeStrays(winId) {
  if (!winId) return;      // only ever touch the bot's own window - never a tab the person opened themselves
  try {
    const keep = new Set(Object.keys(S.workers || {}).map(Number));
    const tabs = await chrome.tabs.query({ url: TRACK_URLS.concat(["https://tools.usps.com/*"]), windowId: winId });
    const stray = tabs.filter((t) => !keep.has(t.id)).map((t) => t.id);
    if (stray.length) { await chrome.tabs.remove(stray).catch(() => {}); log(`Closed ${stray.length} leftover tracking tab${stray.length > 1 ? "s" : ""} from an earlier run.`); }
  } catch {}
}
async function closeWorkers() {
  const ids = Object.keys(S.workers || {}).map(Number);
  // also every other tab the bot opened that is still around (replaced / lost / left over) - those were what stayed open before
  const all = ids.concat(Object.keys(botTabs).map(Number).filter((id) => !ids.includes(id)));
  S.workers = {}; S.wsite = {};            // forget them first, so closing them doesn't look like "a tab was closed"
  botTabs = {}; chrome.storage.local.set({ [BT_KEY]: {} }).catch(() => {});
  try {
    if (S.winId) {
      const w = await chrome.windows.get(S.winId, { populate: true }).catch(() => null);
      const other = w ? w.tabs.filter((t) => !all.includes(t.id) && !/^(about:blank|chrome:\/\/newtab)/.test(t.url || "")) : [];
      if (w && !other.length) { await chrome.windows.remove(S.winId).catch(() => {}); S.winId = null; save(); return; }
    }
    await Promise.all(all.map((id) => chrome.tabs.remove(id).catch(() => {})));     // one by one: a tab that is already gone doesn't stop the others
  } catch {}
  save();
}
// bot tabs that are not workers any more (lost track of after a restart / replace) - closed straight away
async function closeOrphans() {
  const keep = new Set(Object.keys(S.workers || {}).map(Number)); if (S.winBlank) keep.add(S.winBlank);
  const now = Date.now(), kill = Object.keys(botTabs).map(Number).filter((id) => !keep.has(id) && now - botTabs[id] > 20000);
  for (const id of kill) { delete botTabs[id]; await chrome.tabs.remove(id).catch(() => {}); }
  if (kill.length) { chrome.storage.local.set({ [BT_KEY]: botTabs }).catch(() => {}); log(`Closed ${kill.length} old bot tab${kill.length > 1 ? "s" : ""} that were not working any more.`); }
  return kill.length;
}

// ---------------- light pages: the Track123 tabs load without pictures / videos / fonts ----------------
// (only the bot's own Track123 tabs; security-check pictures and usps.com are never touched)
const LIGHT_RULE = BOT === "u" ? 9102 : 9101;      // each bot has its own "light pages" rule
// light pages: no images / video / fonts in the bot's Track123 AND usps.com tabs (text is all the bot reads) - much faster to load
const lightAll = () => { if (!S || S.light === false) return; return lightPages(Object.keys(S.workers || {}).map(Number)); };
async function lightPages(tabIds) {
  try {
    const add = tabIds && tabIds.length ? [{
      id: LIGHT_RULE, priority: 1, action: { type: "block" },
      condition: { tabIds, resourceTypes: ["image", "media", "font"],
        excludedRequestDomains: ["qcloud.com", "gtimg.com", "qq.com", "tencent.com", "tencent-cloud.com", "recaptcha.net", "google.com", "gstatic.com", "hcaptcha.com", "cloudflare.com", "geetest.com"] },
    }] : [];
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [LIGHT_RULE], addRules: add });
  } catch (e) { /* older Chrome: pages just load normally */ }
}

// ---------------- tabs ----------------
const ping = (id, site) => new Promise((res) => chrome.tabs.sendMessage(id, { type: "ping" }, (r) => { void chrome.runtime.lastError; res(!!(r && r.ok && r.site === (site || "track"))); }));
const kick = (id) => new Promise((res) => chrome.tabs.sendMessage(id, { type: "kick" }, () => { void chrome.runtime.lastError; res(); }));
function kickAll() { Object.keys(S.workers).forEach((id) => kick(+id)); }
// The bot's tabs live in their OWN Chrome window, so the team can keep working in their window
// (other sheets, other Track123 / USPS tabs) without touching - or being slowed by - the bot's tabs.
async function botWindow() {
  if (S.ownWindow === false) return null;
  if (S.winId) { try { await chrome.windows.get(S.winId); return S.winId; } catch { S.winId = null; } }
  const w = await chrome.windows.create({ url: "about:blank", focused: false, state: "normal", width: 1100, height: 800 });
  S.winId = w.id; S.winBlank = w.tabs && w.tabs[0] ? w.tabs[0].id : null;
  return S.winId;
}
async function newTab(url) {
  const winId = await botWindow();
  if (winId && S.winBlank) {         // reuse the window's first (blank) tab
    const id = S.winBlank; S.winBlank = null;
    try { await chrome.tabs.update(id, { url }); botTabNote(id); return id; } catch {}
  }
  const nid = (await chrome.tabs.create(winId ? { url, active: false, windowId: winId } : { url, active: false })).id;
  botTabNote(nid);
  return nid;
}
// every tab the bot opens is remembered (even when it opens in YOUR window); a tab that does no work any more is closed by tabJanitor
const BT_KEY = ("sctrk_bottabs" + SFX);
let botTabs = {};
chrome.storage.local.get(BT_KEY).then((r) => { botTabs = Object.assign(r[BT_KEY] || {}, botTabs); }).catch(() => {});
function botTabNote(id) { if (!id) return; botTabs[id] = Date.now(); chrome.storage.local.set({ [BT_KEY]: botTabs }).catch(() => {}); }
let janitoring = false;
async function tabJanitor() {
  if (janitoring) return;
  janitoring = true;
  try {
    await ready;
    const ids = Object.keys(botTabs).map(Number);
    if (!ids.length) return;
    const keep = new Set(S && S.running ? Object.keys(S.workers || {}).map(Number) : []);
    if (S && S.winBlank) keep.add(S.winBlank);
    const now = Date.now(), kill = [], gone = [];
    for (const id of ids) {
      const t = await chrome.tabs.get(id).catch(() => null);
      if (!t) { gone.push(id); continue; }
      if (!keep.has(id) && now - botTabs[id] > 120000) kill.push(id);
    }
    if (kill.length) { await chrome.tabs.remove(kill).catch(() => {}); kill.forEach((id) => delete botTabs[id]); log(`Closed ${kill.length} bot tab${kill.length > 1 ? "s" : ""} that were not doing any work (saves memory).`); }
    if (gone.length || kill.length) { gone.forEach((id) => delete botTabs[id]); chrome.storage.local.set({ [BT_KEY]: botTabs }).catch(() => {}); }
  } catch {} finally { janitoring = false; }
}
// 4.0.8: tabs the bot opened earlier that no longer belong to this run (after a reload of the extension, a restart ...) are closed at once, not minutes later
async function closeOldBotTabs() {
  const keep = new Set(Object.keys(S.workers || {}).map(Number)); if (S.winBlank) keep.add(S.winBlank);
  const old = Object.keys(botTabs).map(Number).filter((id) => !keep.has(id));
  let n = 0;
  for (const id of old) {
    const t = await chrome.tabs.get(id).catch(() => null), u = t ? String(t.url || t.pendingUrl || "") : "";
    delete botTabs[id];
    if (!t || (u && !/^(about:blank|chrome:\/\/newtab|https:\/\/([^/]*\.)?(track123\.com|usps\.com|aftership\.com|17track\.net)\/)/i.test(u))) continue;      // gone, or you use that tab for something else now
    try { await chrome.tabs.remove(id); n++; } catch {}
  }
  if (old.length) chrome.storage.local.set({ [BT_KEY]: botTabs }).catch(() => {});
  if (n) log(`Closed ${n} leftover bot tab${n > 1 ? "s" : ""} from before.`);
}
async function openWorkers(n, selfTab) {
  const winId = await botWindow();
  // only tabs in the bot's window are reused - never a Track123/USPS tab someone is working in
  const tabs = (await chrome.tabs.query({ url: TRACK_URLS })).filter((t) => !winId || t.windowId === winId);
  const alive = [];
  for (const t of tabs) if (t.id !== selfTab && (await ping(t.id))) alive.push(t.id);
  if (winId) selfTab = null;
  const ids = [];
  if (!(S.queue.length > S.pos) && !S.left.some((x) => x.site !== "usps") && (S.uq || []).length) n = 0;   // only USPS rows: no Track123 tabs
  if (selfTab && n > 0) ids.push(selfTab);
  while (ids.length < n && alive.length) ids.push(alive.shift());
  while (ids.length < n) ids.push(await newTab("https://www.track123.com/track"));
  // USPS tabs (only when there are USPS rows)
  const uids = [];
  // smart USPS tab count: one usps.com page = 35 numbers, so 88 numbers = 3 tabs even with 6 chosen
  const usWork = Math.max(0, (S.uq || []).length - (S.upos || 0)) + S.left.filter((x) => x.site === "usps").length;
  const usNeed = usWork ? Math.max(1, Math.min(6, S.utabs || 1, Math.ceil(usWork / USPS_BATCH))) : 0;
  if (usNeed && usNeed < (S.utabs || 1)) {
    log(`Only ${usWork} USPS number${usWork > 1 ? "s" : ""} (${usNeed} usps.com page${usNeed > 1 ? "s" : ""}) - opening ${usNeed} USPS tab${usNeed > 1 ? "s" : ""} instead of ${S.utabs}.`);
    S.utabs = usNeed; S.ucap = Math.min(S.ucap || usNeed, usNeed); S.uactive = Math.min(S.uactive || usNeed, usNeed);
  }
  if (usNeed) {
    const ut = (await chrome.tabs.query({ url: ["https://tools.usps.com/*"] })).filter((t) => !winId || t.windowId === winId);
    for (const t of ut) if (uids.length < usNeed && (await ping(t.id, "usps"))) uids.push(t.id);
    while (uids.length < usNeed) uids.push(await newTab(USPS_HOME));
  }
  S.workers = {}; S.wsite = {};
  ids.concat(uids).forEach((id) => { if (id !== selfTab) botTabNote(id); });     // reused tabs are the bot's now too (closed at the end)
  ids.concat(uids).forEach((id, i) => {
    const site = i < ids.length ? "track" : "usps";
    S.workers[id] = i + 1; S.wsite[i + 1] = site;
    S.wstate[i + 1] = { state: "starting", rows: "", n: 0, at: Date.now(), site };
    chrome.tabs.update(id, { autoDiscardable: false }).catch(() => {});   // Chrome must not put the tab to sleep
  });
  save(true);
  lightAll();
  await closeOldBotTabs();
  await closeStrays(winId);          // leftover Track123/usps.com tabs from an earlier run (crash, restart…) are closed
  uids.slice(1).forEach((id, i) => { S.rest[S.workers[id]] = Date.now() + 6000 * (i + 1); });   // USPS tabs start a few seconds apart
  ids.concat(uids).forEach((id) => kick(id));
}

// ---------------- start / stop / resume ----------------
async function startRun(m, sender) {
  await ready;
  // two separate bots: "m" = Track123 + AfterShip (USPS rows are left to the USPS bot), "u" = USPS bot (usps.com only, 35 per page)
  m = Object.assign({}, m);
  if (BOT !== "u") { m.uspsOff = true; }
  if (BOT === "u") { if (m.nonstop) { m.uspsOnly = true; m.uspsOff = false; } else { m.sites = "usps"; m.uspsSite = true; m.uspsMode = "site"; } m.carrierFirst = false; m.useCarrier = true; }
  else { if (m.nonstop) { m.uspsOff = true; m.uspsOnly = false; } else { m.sites = "track"; m.uspsSite = false; m.uspsMode = "t123"; } }
  if (S.running && !m.rerange) return { ok: false, error: "Already running" };
  const rr = !!m.rerange && S.running;          // new range while the run goes on: the tabs keep working
  if (m.rerange && !rr) return { ok: false, error: "Not running" };
  const app = rr && !!m.append, nr = rr && !!m.nsRound;     // 24/7: app = new rows at the bottom, nr = the next round over the whole sheet
  const keepLog = !rr && m.resume && S.queue.length > S.pos;
  if (!keepLog) {
    const old = S;
    if (rr) {
      S.req = Object.assign({}, m.req, { base: Object.assign({}, m.req.base, { ensureChecked: !!(S.req && S.req.base && S.req.base.ensureChecked) }) });
      S.sheetName = m.sheetName || S.sheetName; if (!app) S.rangeText = m.rangeText || "";
      if (nr) log(`🔁 24/7 round ${S.nsRoundNo} - reading the whole sheet…`);
      else if (!app) log(`↻ New range: ${S.rangeText} - reading the rows (the tabs keep working)…`);
    } else {
    S = fresh(); S.winId = old.winId || null;      // keep using the bot's window
    if (old.buffer && old.buffer.length) {          // 4.1.0: results of the last run not written yet are KEPT (before, a new ▶ Start threw them away)
      S.buffer = old.buffer; S.writing = !!old.writing; S.needFix = old.buffer.length > WRITE_CHUNK; S.wchunk = old.wchunk; S.wfails = old.wfails;
      log(`${old.buffer.length.toLocaleString()} result(s) of the last run are still being written to the sheet - kept.`, "muted");
    }
    S.req = m.req; S.mode = m.mode; S.db = !!(m.db && await dbCfg()); S.tabs = m.mode === "manual" ? 1 : Math.max(1, Math.min(MAX_TABS, +m.tabs || 2)); S.tabsWanted = S.tabs;   // the speed you chose - a small first part may open fewer tabs, later parts / rounds open the rest
    S.gentle = m.gentle !== false; S.active = S.tabs; S.light = true; S.ownWindow = m.ownWindow !== false;
    if (m.fresh > 0) S.req = Object.assign({}, S.req, { base: Object.assign({}, S.req.base, { ensureChecked: true }) });
    S.sheetName = m.sheetName || ""; S.sheetId = m.sheetId || ""; S.rangeText = m.rangeText || "";
    S.running = true; S.startedAt = Date.now(); S.note = "";
    S.timed = !!m.timed; S.timedStart = Date.now(); S.timedMaxMs = Math.max(0, +m.timedMaxH || 0) * 3600000;
    S.nonstop = !!m.nonstop; S.hist = !!m.hist; S.nsBreak = Math.max(0, +m.nsBreak || 0); S.uspsOff = !!m.uspsOff; S.q17 = []; S.q17pos = 0; S.nsRoundNo = 1; S.nsBetween = false; S.nsChecked = Date.now();
    if (S.nonstop) { chrome.storage.local.set({ [NS_KEY]: Object.assign({}, m, { type: "startRun", resume: false, selfTab: null }) }).catch(() => {}); arSet({ want: true, since: 0 }); } else arSet({ want: false });
    S.lastProgress = Date.now();
    S.onlyKind = m.onlyBNF ? "bnf" : m.onlyNF ? "nf" : m.onlyBlank ? "blank" : ""; S.othersDid = 0; S.noRowsAction = 0; S.stopping = false;
    save(true);
    log(`▶ ${m.onlyBNF ? "Blank + Not found run · " : m.onlyNF ? "Not found run · " : m.onlyBlank ? "Blank run · " : ""}${S.tabs} tab${S.tabs > 1 ? "s" : ""} · ${S.sheetName || "sheet"} · ${S.rangeText} - reading the rows…`);
    }
    // 24/7 "work in parts": read and track PART_SIZE sheet rows at a time (the next part starts when this one is done)
    let mRead = m, part = null;
    if (m.parts && (m.nonstop || S.nonstop) && !app) {
      const rv = +m.dir === -1, uFrom = +(rv ? m.to : m.from) || 0, uTo = +(rv ? m.from : m.to) || 0, pFrom = +m.nsPartFrom || uFrom || 1;
      let pTo = pFrom + PART_SIZE - 1; if (uTo && uTo < pTo) pTo = uTo;
      mRead = Object.assign({}, m, { from: String(pFrom), to: String(pTo), dir: 1 }); part = { uFrom, uTo, pFrom, first: !+m.nsPartFrom };   // (parts always go top → bottom, also with Reverse)
    }
    let r = await readRange(mRead);
    if (part && r.ok) {
      // v3.9.4: a part = PART_SIZE rows that really NEED a check (not PART_SIZE sheet rows). If the sheet window has fewer (most rows are
      // Delivered / filtered out), the bot reads on down the sheet until it has PART_SIZE rows to check or the sheet ends.
      let acc = r, extended = 0;
      const endRow = () => part.uTo || +acc.lastRow || 0;
      while (acc.ok && S.running && (acc.items || []).length < PART_SIZE && +acc.to > 0 && +acc.to < endRow()) {
        const nf = +acc.to + 1, nt = part.uTo ? Math.min(part.uTo, nf + PART_SIZE - 1) : nf + PART_SIZE - 1;
        const r2 = await readRange(Object.assign({}, mRead, { from: String(nf), to: String(nt) }));
        if (!r2.ok) break;                               // keep what is read so far - the rest comes in the next part
        acc = Object.assign({}, r2, { items: (acc.items || []).concat(r2.items || []), from: acc.from, skipped: (acc.skipped || 0) + (r2.skipped || 0), carOut: (acc.carOut || 0) + (r2.carOut || 0) }); extended++;
      }
      if ((acc.items || []).length > PART_SIZE) { acc.items = acc.items.slice(0, PART_SIZE); acc.to = +acc.items[PART_SIZE - 1].row; }
      if (extended) log(`Part of ${acc.items.length} rows to check: read on to sheet row ${acc.to} (most rows before it were already done or filtered out).`);
      r = acc;
    }
    if (r.ok && r.carOut !== undefined && !app) log(`Carrier filter (${m.cars.join(", ")}): ${(r.items || []).length} orders match, ${r.carOut} of other carriers are left as they are.`);
    if (S.alert && /sheet/i.test(S.alert)) S.alert = "";
    if (!S.running) return { ok: true };                 // stopped meanwhile
    if (!r.ok && app) return { ok: false, error: r.error };         // no new rows / sheet busy: tried again in 5 min
    if (app) r.items = (r.items || []).filter((x) => +x.row > (+m.from || 0) - 1);   // the sheet script clamps to its last row - only rows below the old end are new
    if (!r.ok && rr) { log((nr ? "24/7 round not started - sheet error: " : "New range not applied - sheet error: ") + r.error, "bad"); if (nr) { S.nsBetween = true; S.nsNextAt = Date.now() + 5 * 60000; save(true); } return { ok: false, error: r.error }; }
    if (!r.ok) { S.running = false; S.note = "Sheet error - " + r.error; log("Sheet: " + r.error, "bad"); save(true); return { ok: false, error: r.error }; }
    if (r.broken && r.broken.length) log(`Sheet rows ${r.broken.slice(0, 8).join(", ")}${r.broken.length > 8 ? "…" : ""}: tracking number shows as 9.36E+21 - format the column as Plain text and retype it. Skipped.`, "warn");
    if (r.invalid && r.invalid.length) log(`Skipped sheet rows ${r.invalid.slice(0, 8).join(", ")}${r.invalid.length > 8 ? "…" : ""}: tracking number has characters Track123 doesn't accept (like _ ).`, "warn");
    const bad = (r.items || []).filter((x) => !VALID_TN.test(x.tn));
    if (bad.length) log(`Skipped ${bad.length} tracking number(s) Track123 can't take: ${bad.slice(0, 5).map((x) => "row " + x.row).join(", ")}`, "warn");
    void old;
    if ((m.dateFrom || m.dateTo) && !r.dateApplied) {      // v3.8: date filter needs sheet script v25
      S.running = false; S.note = "Update the sheet script (v25) for the date filter";
      log("The date filter needs the new sheet script v25 - paste Tracking_Sheet_Script.gs.txt into Apps Script and deploy a new version, then try again.", "bad");
      save(true); return { ok: false, error: S.note };
    }
    if ((m.dateFrom || m.dateTo) && (!rr || nr) && r.skippedDate) log(`Date filter (${m.dateKind === "status" ? "status date" : m.dateKind === "checked" ? "checked on" : "order date"} ${m.dateFrom || "…"} → ${m.dateTo || "…"}): ${r.skippedDate} row(s) outside these dates were left out.`);
    if (m.onlyNF && !r.onlyApplied) {          // older script: it doesn't know the "only Not found" filter
      if ((r.items || []).every((x) => x.status !== undefined)) r.items = r.items.filter((x) => /^not found$/i.test(String(x.status).trim()));
      else { S.running = false; S.note = "Update the sheet script for the Not found run"; log("The 'Only Not found' run needs the new sheet script - paste it and deploy a new version, then try again.", "bad"); save(true); return { ok: false, error: S.note }; }
    }
    if (m.onlyBNF) {                            // "Blank + Not found": keep rows whose Status is empty or says Not found
      if ((r.items || []).every((x) => x.status !== undefined)) {
        const n0 = (r.items || []).length;
        r.items = (r.items || []).filter((x) => /^(not found)?$/i.test(String(x.status).trim()));
        log(`Blank + Not found: ${r.items.length} of ${n0} rows have an empty Status or “Not found”.`);
      } else { S.running = false; S.note = "Update the sheet script for the Blank + Not found run"; log("“Blank + Not found” needs the sheet script v14 or newer - paste Tracking_Sheet_Script.gs.txt into Apps Script and deploy a new version, then try again.", "bad"); save(true); return { ok: false, error: S.note }; }
    }
    if (Array.isArray(m.stSet) && m.stSet.length) {      // Status-wise run with "Blank" + other statuses: picked out here
      const want = new Set(m.stSet.map((x) => String(x).toLowerCase().trim())), n0 = (r.items || []).length;
      r.items = (r.items || []).filter((x) => want.has(String(x.status == null ? "" : x.status).toLowerCase().trim()));
      if (!rr || nr) log(`Status-wise run: ${r.items.length} of ${n0} rows have the chosen statuses.`);
    }
    if (m.onlyBlank && !r.blankApplied) {        // older sheet script: it doesn't know "only blank"
      S.running = false; S.note = "Update the sheet script for the Blank run";
      log("“Only blank” needs the new sheet script (v11) - paste Tracking_Sheet_Script.gs.txt into Apps Script and deploy a new version, then try again.", "bad");
      save(true); return { ok: false, error: S.note };
    }
    if (m.fresh > 0) {
      if (!r.freshApplied) log("“Skip rows checked recently” needs the new sheet script (v10) - this run checks every row.", "warn");
      else if (r.freshNoColumn) log("No “Checked On” column yet - the bot adds it now; from the next run, recently checked rows are skipped.", "warn");
      else if (r.skippedFresh) log(`${r.skippedFresh} rows were checked in the last ${m.fresh} h - skipped.`);
    }
    const idx = m.useCarrier ? courierIndex(m.couriers) : null, memo = new Map(), unknown = {}, prefixHits = {};
    const pfx = m.prefixRules || [];
    const pick = (c, tn) => {
      if (!m.useCarrier) return "";
      const k = (c || "") + "|" + ((c || "") ? "" : (tn || "").toUpperCase().slice(0, 6));
      if (!memo.has(k)) memo.set(k, codeFor(c, m.carrierRules, idx, tn, pfx));
      const h = memo.get(k);
      if (h.how === "unknown") unknown[c] = (unknown[c] || 0) + 1;
      if (h.how === "prefix") prefixHits[h.pfx] = (prefixHits[h.pfx] || 0) + 1;
      return h.code;
    };
    // carrier first (tick box, and always in the Not found run): grouped by carrier, each chosen on Track123.
    // otherwise (fast): row order, auto-detect; a number auto-detect can't find is re-checked with its sheet carrier at the end.
    const first = !!(m.carrierFirst || m.onlyNF || m.onlyBNF);
    const list = (r.items || []).filter((x) => VALID_TN.test(x.tn)).map((x) => { const c = pick(x.carrier, x.tn); return first ? { row: x.row, tn: x.tn, code: c, car: x.carrier || "" } : { row: x.row, tn: x.tn, code: "", cc: c, car: x.carrier || "" }; });
    // two (or three) PCs on the same sheet: each PC takes its own share of the rows (PC 1 = rows 1, 3, 5… of 2) - they never track the same row
    const pcN = Math.max(1, Math.min(4, +m.pcOf || 1)), pcK = Math.max(1, Math.min(pcN, +m.pcIdx || 1));
    if (pcN > 1) {
      const n0 = list.length;
      for (let i = list.length - 1; i >= 0; i--) if (((list[i].row - 1) % pcN) + 1 !== pcK) list.splice(i, 1);
      if (!app) log(`This is PC ${pcK} of ${pcN}: ${list.length} of ${n0} rows are this PC's share (the other PC${pcN > 2 ? "s do" : " does"} the rest).`);
    }
    // "USPS only": the sheet is a USPS sheet - every row goes to usps.com, the Carrier column isn't looked at
    const usRow = m.sites === "usps" ? () => true : (x) => (first ? x.code : x.cc) === "usps";
    // USPS rows: "t123first" = Track123 first, what it can't find goes to usps.com · "site" = straight to usps.com · "t123" = Track123 only
    // "USPS only" = everything goes straight to usps.com (Track123 is never used, whatever the USPS-rows box says)
    const umode = m.sites === "usps" ? "site" : (rr ? S.uspsOff : m.uspsOff) ? "t123" : m.uspsMode || (m.uspsSite === false ? "t123" : "t123first");
    const isUsps = (x) => x.nsU ? true : umode === "site" && usRow(x);
    if (umode === "t123first") list.forEach((x) => { if (usRow(x)) { x.usps = true; if (first && !x.code) x.code = "usps"; if (!first) x.cc = x.cc || "usps"; } });
    // "Sites" switch: one Chrome profile can do only the Track123 rows while another profile does only the USPS rows
    const only = m.sites === "track" ? (x) => !usRow(x) : m.sites === "usps" ? usRow : null;
    S.ufilter = parseUspsFilter(m.uspsFilter || UF_DEFAULT); S.ugated = 0;
    if (!S.ufilter.length) S.ufilter = parseUspsFilter(UF_DEFAULT);
    // 3-pass routine: 1) Track123 auto-detect (USPS rows get tracked here too) · 2) Track123 "Several carriers" - USPS rows are
    // skipped, they have nothing to gain there · 3) USPS only on usps.com. So a carrier-first Track123 run leaves USPS rows out.
    if (first && m.sites === "track") {
      let n = 0;
      for (let i = list.length - 1; i >= 0; i--) { if (!notUsps(list[i].car, list[i].tn)) { list.splice(i, 1); n++; } }
      if (n) log(`Several carriers: ${n} USPS row${n > 1 ? "s" : ""} skipped (carrier usps / usps modem / endicia / shippo usps, or a 9… number with no carrier) - they are done by Track123 auto-detect and by the USPS only run.`);
    }
    if (m.sites === "usps") {       // USPS only: numbers of other carriers (TBA, UPS, UniUni, DHL…) are never searched on usps.com
      const fr = S.ufilter, skipped = {};
      if (fr.length) {
        for (let i = list.length - 1; i >= 0; i--) { const w = notUsps(list[i].car, list[i].tn, fr); if (w) { skipped[w] = (skipped[w] || 0) + 1; list.splice(i, 1); } }
        const nSk = Object.values(skipped).reduce((a, b) => a + b, 0);
        if (nSk) log(`USPS only: ${nSk} row${nSk > 1 ? "s are" : " is"} not USPS numbers - not searched on usps.com, left as they are: ${Object.entries(skipped).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(" · ")}.`);
      }
    }
    if (only) {
      const n0 = list.length; for (let i = list.length - 1; i >= 0; i--) if (!only(list[i])) list.splice(i, 1);
      log(m.sites === "usps" ? `Sites: USPS only - all ${list.length} rows are USPS rows (Carrier column not used).`
        : `Sites: only Track123 rows - ${n0 - list.length} USPS rows left for the other run.`);
    }
    // 24/7 rules (same as the normal Track123 / USPS runs): USPS rows never go to Track123 - usps.com does them (or, with usps.com
    // Off, they are left for the USPS run). Rows that already say "Not found" go straight to AfterShip at the END of the round
    // (never Track123), and only in round 1 - later rounds leave them alone.
    const NS = !!(m.nonstop || S.nonstop), nfHold = [];
    if (NS && m.sites !== "usps") {
      const stOf = {}; (r.items || []).forEach((x) => { stOf[x.row] = String(x.status == null ? "" : x.status).toLowerCase().trim(); });
      const uOff = BOT !== "u" || (rr ? S.uspsOff : m.uspsOff),   // the Track123 bot never opens usps.com - USPS rows are left for the USPS page
         later = (S.nsRoundNo || 1) > 1;
      let nU = 0, nNF = 0, nSkip = 0, nSeen = 0, nOther = 0, nNFc = 0, nNFr = 0;
      for (let i = list.length - 1; i >= 0; i--) {
        const x = list[i], isU = usRow(x) || !notUsps(x.car || "", x.tn);
        if (isU) { if (uOff) { list.splice(i, 1); nU++; } else x.nsU = 1; continue; }
        if (m.uspsOnly) { list.splice(i, 1); nOther++; continue; }      // USPS only run: every other carrier is left alone (no Track123, no AfterShip)
        if (stOf[x.row] === "not found") {
          // v3.8: "Not found" rows are NOT given up any more - every round they are checked on Track123 again (with the sheet's carrier
          // when there is one, else auto-detect) until they clear. AfterShip only once every few days (t17Seen), so it isn't overloaded.
          const cc = first ? x.code : x.cc;
          if (later || t17Seen(x.tn)) {
            if (cc && cc !== "usps") { x.code = cc; x.cc = cc; x.ccTried = true; x.autoTried = true; }
            else { x.ccTried = true; x.autoTried = true; }
            nNFr++; continue;
          }
          if (cc && cc !== "usps" && !m.uspsOnly) { x.code = cc; x.cc = cc; x.ccTried = true; x.autoTried = true; nNFc++; continue; }   // Track123 with the sheet's carrier; still Not found -> AfterShip
          list.splice(i, 1); nfHold.push(x); nNF++;
        }
      }
      if (nOther && !app) log(`USPS only run: ${nOther} row${nOther > 1 ? "s" : ""} of other carriers are left as they are (Track123 is not used).`);
      if (nU) log(`usps.com is Off: ${nU} USPS row${nU > 1 ? "s" : ""} left as they are for the USPS run (not tracked on Track123).`);
      if (nNFr) log(`${nNFr} “Not found” row${nNFr > 1 ? "s are" : " is"} checked on Track123 again this round (not given up) - a row that had a status before keeps it until the number is found.`);
      if (nNFc) log(`${nNFc} row${nNFc > 1 ? "s" : ""} already say “Not found” - checked on Track123 again WITH their carrier; still Not found → AfterShip.`);
      if (nNF) log(`${nNF} row${nNF > 1 ? "s" : ""} already say “Not found” - they go to AfterShip at the end of this round (not Track123).`);
      if (nSeen) log(`${nSeen} “Not found” row${nSeen > 1 ? "s were" : " was"} already checked on AfterShip in the last ${T17_RECHECK_DAYS} days - not searched again.`);
      if (nSkip) log(`${nSkip} “Not found” row${nSkip > 1 ? "s" : ""} skipped this round (AfterShip already checked them in round 1).`);
    }
    let rrDone = 0;
    const oldQ = app ? S.queue.slice(S.pos) : null, oldU = app ? (S.uq || []).slice(S.upos || 0) : null, oldTotal = S.total || 0;
    if (rr && !app && !nr) {        // rows already handled in this run (sent to a tab, being tracked, or waiting for a retry) are not queued again
      const hs = new Set();
      S.queue.slice(0, S.pos).forEach((x) => hs.add(x.row)); (S.uq || []).slice(0, S.upos || 0).forEach((x) => hs.add(x.row));
      Object.values(S.inflight || {}).forEach((bt) => (bt.items || []).forEach((x) => hs.add(x.row))); (S.left || []).forEach((x) => hs.add(x.row));
      rrDone = Math.max(0, (S.total || 0) - qLeft());
      let drop = 0; for (let i = list.length - 1; i >= 0; i--) if (hs.has(list[i].row)) { list.splice(i, 1); drop++; }
      if (drop) log(`${drop} row${drop > 1 ? "s" : ""} of the new range were already done in this run - skipped.`);
    }
    S.uq = list.filter(isUsps).map((x) => ({ row: x.row, tn: x.tn, code: "", site: "usps", car: x.car || "" })); S.upos = 0;
    S.umode = umode;
    const nUs = list.filter((x) => x.usps).length;
    if (nUs) log(`USPS: ${nUs} USPS rows are tracked on Track123 first - the ones it can't find go on to usps.com at the end.`);
    if (!rr) { S.utabs = Math.max(1, Math.min(6, +m.uspsTabs || 1)); S.uactive = S.utabs; S.ucap = S.utabs; S.ublank = 0; S.ublocks = 0; S.ufresh = 0; S.udenied = 0; S.ustop = ""; }
    setUspsPace(m.uspsPace);
    S.ubudget = m.uspsBudget === undefined || m.uspsBudget === "" ? 3000 : Math.max(0, +m.uspsBudget || 0);
    if (S.ubudget && (list.some((x) => x.usps) || list.some(isUsps))) log(`usps.com limit: ${S.ubudget} lookups per day on this PC (${ubud.day === today() ? ubud.n : 0} used today).`);
    const rest = list.filter((x) => !isUsps(x));
    rest.forEach((x) => { delete x.car; });          // only usps.com rows need the carrier text later - keeps the saved run small
    // carrier-wise rows (a carrier-first run, or "Not found" rows checked with their carrier) are grouped by carrier -
    // one Track123 page = one carrier, so mixed in row order they made pages of only 1-2 numbers (v3.7.1 fix)
    S.queue = first || rest.some((x) => x.code) ? byCarrier(rest) : rest; S.pos = 0;
    S.total = rrDone + S.queue.length + S.uq.length;
    nfHold.forEach((x) => q17Add({ row: x.row, tn: x.tn, t17tries: 0 })); S.total += nfHold.length;
    const added = S.queue.length + S.uq.length + nfHold.length;
    if (app) S.nsAdded = added;
    if (app) { S.queue = S.queue.concat(oldQ); S.uq = S.uq.concat(oldU); S.total = oldTotal + added; }   // new rows go first, then the rest of the round
    if (part && r.ok) {
      const end = part.uTo || +r.lastRow || 0;
      S.nsPartNext = +r.to < end ? +r.to + 1 : 0;
      S.nsPartNo = part.first ? 1 : (S.nsPartNo || 1) + 1;
      { // how many parts are left: the sheet rows still to read x how many of the rows so far needed a check
        const scanned = Math.max(1, +r.to - (part.pFrom || 1) + 1), ratio = Math.min(1, (r.items || []).length / scanned);
        const more = S.nsPartNext ? Math.max(1, Math.ceil(Math.max(0, end - +r.to) * ratio / PART_SIZE)) : 0;
        S.nsPartOf = S.nsPartNo + more;                  // (an estimate - parts hold PART_SIZE rows that need a check, so it can change)
      }
    } else if (!app) { S.nsPartNext = 0; S.nsPartNo = 0; S.nsPartOf = 0; }
    if (S.nonstop || m.nonstop) S.nsLast = Math.max(app ? S.nsLast || 0 : 0, +r.to || 0, +r.from || 0, maxOf((r.items || []).map((x) => +x.row || 0)));
    // remember this run's rows (for the final sweep): row -> [code, carrier code, site]
    if (!rr || nr) S.runCode = {}; S.swept = false; S.sweeping = false;
    // [code, carrier code, site, usps-first, was Delivered in the sheet]
    const delTxt = String(m.deliveredText || "Delivered").toLowerCase().trim();
    const wasDel = {};
    (r.items || []).forEach((x) => { if (x.status !== undefined) { const t = String(x.status).toLowerCase().trim(); if (t === "delivered" || t === delTxt) wasDel[x.row] = 1; } });
    S.guardOn = (app && S.guardOn) || (r.items || []).some((x) => x.status !== undefined);
    // [5] = the row already has a real status (In transit, Info received…): a later "Not found" never replaces it
    const hadSt = {};
    (r.items || []).forEach((x) => { const t = String(x.status == null ? "" : x.status).toLowerCase().trim(); if (t && t !== "not found" && t !== "change tracking number") hadSt[x.row] = 1; });
    const oldSt = {};      // [6] = the status the row had when the run read it (for the "changed" counter)
    // a script that doesn't send the statuses: a run on ONE status ("Info received") still knows what every row had
    const oneOnly = Array.isArray(m.only) && m.only.length === 1 && r.onlyApplied ? String(m.only[0]) : "", oldTxt = {};
    let noSt = 0;
    (r.items || []).forEach((x) => {
      let t = x.status === undefined ? oneOnly : String(x.status).trim();
      if (x.status === undefined) { noSt++; if (t) t = t.charAt(0).toUpperCase() + t.slice(1); }
      if (t) { oldSt[x.row] = t.toLowerCase(); oldTxt[x.row] = t; }
    });
    if (noSt) log(`⚠ The sheet script that is LIVE (deployed) didn't send the current status of ${noSt} row(s) - it is an old version. Paste Tracking_Sheet_Script.gs.txt into Apps Script, then Deploy > Manage deployments > ✏ > New version > Deploy.`, "bad");
    // the check for new rows (every 5 min) must not touch the rows of this run that are still waiting: their old status was wiped here,
    // so "Changed" stopped counting and the "never back to an earlier status" protection was lost (fixed in 4.0.0)
    S.runCode = S.runCode || {};
    const known = (x) => app && S.runCode[x.row];
    S.queue.forEach((x) => { if (known(x)) return; S.runCode[x.row] = [x.code || "", x.cc || "", "track", x.usps ? 1 : 0, wasDel[x.row] || 0, hadSt[x.row] || 0, oldSt[x.row] || "", oldTxt[x.row] || ""]; });
    S.uq.forEach((x) => { if (known(x)) return; S.runCode[x.row] = ["", "", "usps", 0, wasDel[x.row] || 0, hadSt[x.row] || 0, oldSt[x.row] || "", oldTxt[x.row] || ""]; });
    nfHold.forEach((x) => { if (!S.runCode[x.row]) S.runCode[x.row] = ["", "", "t17", 0, 0, 0, oldSt[x.row] || "", oldTxt[x.row] || ""]; });
    if (!rr) { S.problems = []; S.kept = []; S.scheduled = !!m.scheduled; chrome.storage.local.remove(PROB_KEY).catch(() => {}); }
    if (!S.guardOn && (r.items || []).length) log("Tip: update the sheet script to v14 so rows that already say Delivered are never set back to an earlier status.", "warn");
    S.rng = app && S.rng ? { from: String(Math.min(+S.rng.from || 0, +S.rng.to || 0) || S.rng.from), to: String(Math.max(+S.rng.from || 0, +S.rng.to || 0, +r.to || 0)), dir: 1 } : { from: r.from, to: r.to, dir: r.dir || (m.dir || 1) };
    chrome.storage.local.set({ [RC_KEY]: S.runCode });
    if (S.uq.length) log(`USPS: ${S.uq.length} numbers go to usps.com (35 per page, ${S.utabs} tab${S.utabs > 1 ? "s" : ""})${S.queue.length ? " - the rest to Track123" : ""}.`);
    if (m.sites !== "usps") {        // carrier report (not for USPS only - there the carrier isn't used)
      const per = {};
      list.forEach((x) => { const k = (first ? x.code : x.cc) || "auto-detect"; per[k] = (per[k] || 0) + 1; });
      if (Object.keys(per).some((k) => k !== "auto-detect")) log((first ? "Carriers (chosen first): " : "Auto-detect in row order · sheet carrier used only if Track123 says Not found: ") + Object.entries(per).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(" · "));
      const unk = Object.entries(unknown).sort((a, b) => b[1] - a[1]);
      if (unk.length) log(`Carrier not recognised → auto-detect: ${unk.slice(0, 6).map(([k, v]) => `“${k}” ${v}`).join(" · ")}${unk.length > 6 ? " …" : ""} - add a line in ⚙ Settings > Columns if Track123 can't find them.`, "warn");
      if (idx && idx.size) {          // a rule / prefix line whose carrier Track123 doesn't know (names and codes both work)
        const badRule = (m.carrierRules || []).concat(m.prefixRules || []).filter(([, c]) => !/^auto$/i.test(String(c).trim()) && !idx.codes.has(resolveCarrier(c, idx))).map(([, c]) => c);
        if (badRule.length) log(`Settings > Columns: Track123 has no carrier ${[...new Set(badRule)].map((c) => "“" + c + "”").join(", ")} - check the spelling (Track123's carrier name or code).`, "warn");
      } else if (m.useCarrier) log("Couldn't load Track123's carrier list - only your carrier rules are used this run.", "warn");
      if (Object.keys(prefixHits).length) log("Carrier from prefix: " + Object.entries(prefixHits).map(([a, b]) => a + " → " + b + " row" + (b > 1 ? "s" : "")).join(", "), "ok");
    }
    if (!S.total && !rr) {
      S.running = false; S.note = "Nothing to check ✓";
      log(`Nothing to check in rows ${r.from} → ${r.to}${r.skipped ? ` (${r.skipped} already delivered)` : ""}.`, "ok");
      save(true); return { ok: true };
    }
    log(`${S.total} tracking numbers to check (rows ${r.from} → ${r.to}${r.skipped ? `, ${r.skipped} delivered rows skipped` : ""}) - ${Math.ceil(S.queue.length / BATCH) + Math.ceil(S.uq.length / USPS_BATCH)} batches over ${(S.queue.length ? S.tabs : 0) + (S.uq.length ? S.utabs : 0)} tab${((S.queue.length ? S.tabs : 0) + (S.uq.length ? S.utabs : 0)) > 1 ? "s" : ""}.`, "ok");
  } else {
    S.running = true; S.paused = false; S.pausedBy = ""; S.note = ""; S.mode = m.mode || S.mode; S.resumedAt = Date.now(); S.fix = {};
    if (m.mode !== "manual" && m.tabs) S.tabs = Math.max(1, Math.min(MAX_TABS, +m.tabs));
    if (m.req) S.req = Object.assign({}, m.req, { base: Object.assign({}, m.req.base, { ensureChecked: !!(S.req && S.req.base && S.req.base.ensureChecked) }) });
    S.gentle = m.gentle !== false; S.active = S.tabs; S.cool = { until: 0, level: 0, clean: 0 }; S.rest = {}; S.light = true; S.ownWindow = m.ownWindow !== false;
    S.uactive = S.utabs || 1; S.ucool = 0; S.usince = 0; S.ucap = S.utabs || 1; S.ublank = 0; S.ublocks = 0; S.ufresh = 0; S.udenied = 0; S.ustop = "";
    if (m.hist !== undefined) S.hist = !!m.hist;       // Continue: the box as it is now
    setUspsPace(m.uspsPace || S.upace);
    if (m.uspsBudget !== undefined && m.uspsBudget !== "") S.ubudget = Math.max(0, +m.uspsBudget || 0);
    log(`▶ Continuing - ${qLeft()} numbers left, ${S.tabs} tab${S.tabs > 1 ? "s" : ""}.`);
  }
  if (rr) {
    S.alert = "";
    topUpTrackTabs().catch(() => {});      // a new part / round / range with more work: back up to the tabs you chose
    if ((S.uq || []).length > (S.upos || 0) && !S.ustop) ensureUspsTabs();
    save(true); kickAll();
    if (app) { const added = +S.nsAdded || 0; if (added) log(`➕ 24/7: ${added} new row${added > 1 ? "s" : ""} found at the bottom of the sheet - added to this round, tracked next.`, "ok"); }
    else if (nr) log(`🔁 24/7 round ${S.nsRoundNo}${S.nsPartOf > 1 ? " · part " + S.nsPartNo + " of " + S.nsPartOf : ""}: ${S.total} numbers to track (finished rows skipped).`, "ok");
    else log(`↻ New range applied: ${S.queue.length + (S.uq || []).length} numbers left to do.`, "ok");
    return { ok: true };
  }
  // smart tab count: never more Track123 tabs than there are Track123 pages of work
  // (80 numbers = 1 page = 1 tab, even with 10 tabs chosen; one page = up to 100 numbers of one carrier)
  const tb = trackBatches();
  if (tb && tb < S.tabs) {
    log(`Only ${tb} Track123 page${tb > 1 ? "s" : ""} of work - opening ${tb} tab${tb > 1 ? "s" : ""} instead of ${S.tabs}.`);
    S.tabs = tb; S.active = Math.min(S.active || tb, tb);
  }
  await openWorkers(S.tabs, m.selfTab || null);
  if (S.buffer.length) flush();
  return { ok: true };
}
function stopRun(why) {
  if (!S.running) return;
  // batches being tracked are not written - put them back at the front so "Continue" does them first
  const back = Object.values(S.inflight).flatMap((b) => b.items);
  S.queue = back.filter((x) => x.site !== "usps").concat(S.queue.slice(S.pos)); S.pos = 0; S.inflight = {};
  S.uq = back.filter((x) => x.site === "usps").concat((S.uq || []).slice(S.upos || 0)); S.upos = 0;
  lightPages([]);
  S.running = false; S.paused = false; S.pausedBy = ""; S.finishing = false; S.note = why || "Stopped"; S.alert = ""; S.wstate = {};
  log(`■ ${why || "Stopped"}`, "warn");
  save(true);
  if (S.buffer.length) flush();      // results already received are still written
}

// ■ Stop: write what the tabs already have, end the run, then close every bot tab (also used when usps.com says Access Denied)
async function fullStop(why) {
  if (S.stopping && Date.now() - (S.stopAt || 0) < 60000) return { ok: true };   // a stop is already going (an old, stuck one is replaced)
  try { return await fullStop0(why); } finally { S.stopping = false; save(true); }
}
async function fullStop0(why) {
  const was = S.running;
  if (was) {
    S.stopping = true; S.stopAt = Date.now(); S.paused = true; S.pausedBy = "stop";        // no new batches from here on
    const busy = Object.keys(S.inflight || {});
    if (busy.length) {
      log(`■ Stopping - collecting the statuses the ${busy.length} tab${busy.length > 1 ? "s" : ""} already have, writing them, then closing the tabs…`, "warn");
      save(true);
      for (const [tid, w] of Object.entries(S.workers || {})) if (S.inflight[w]) chrome.tabs.sendMessage(+tid, { type: "harvest" }).catch(() => {});
      const t0 = Date.now();
      while (Object.keys(S.inflight).length && Date.now() - t0 < 15000) await new Promise((r) => setTimeout(r, 400));
    }
    // numbers handed back without a status (and any still out) go to the front, so ▶ Continue does them first
    const again = S.left.filter(canRetry);
    S.left = S.left.filter((x) => !canRetry(x));
    S.queue = again.filter((x) => x.site !== "usps").concat(S.queue.slice(S.pos)); S.pos = 0;
    S.uq = again.filter((x) => x.site === "usps").concat((S.uq || []).slice(S.upos || 0)); S.upos = 0;
    S.stopping = false;
    stopRun(why);
    // ■ Stop = a clean end: nothing is kept to "continue", the button is ▶ Start again (it re-reads the sheet, so rows already written are skipped)
    S.queue = []; S.pos = 0; S.uq = []; S.upos = 0; S.left = []; S.q17 = []; S.q17pos = 0; S.total = S.totals ? S.totals.checked : 0; save(true);
    const t1 = Date.now();                // wait until everything received is in the sheet (up to 30 s - then it carries on in the background)
    if (S.buffer.length && !S.writing) flush();
    while ((S.buffer.length || S.writing) && Date.now() - t1 < 30000) await new Promise((r) => setTimeout(r, 500));
    log(S.buffer.length ? `${S.buffer.length} status(es) still waiting to be written - the bot keeps trying in the background.` : "All statuses received so far are written to the sheet ✓", S.buffer.length ? "warn" : "ok");
    if (S.buffer.length) flush();
  }
  if (was || Object.keys(S.workers || {}).length) {
    await closeStrays(S.winId);
    const n = Object.keys(S.workers || {}).length;
    await closeWorkers();
    if (n) log(`Closed the bot's ${n} tracking tab${n > 1 ? "s" : ""}.`);
  }
  return { ok: true };
}

// ---------------- messages ----------------
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (!msg || (msg.bot || "m") !== BOT) return;      // two bots in one: each answers only its own messages
  const tabId = sender.tab ? sender.tab.id : null;
  const go = (fn) => { ready.then(fn).then(reply, (e) => reply({ ok: false, error: e.message })); return true; };
  touch(tabId);
  switch (msg.type) {
    case "sheet": return go(() => callSheet(msg.url, msg.body));
    case "uspsOk": return go(() => {        // a usps.com tab loaded normally after the break began: usps.com isn't blocking - carry on
      const w = S.workers[tabId];
      if (!S.running || !w || !(S.ucool > Date.now()) || !(msg.at > (S.usince || 0)) || S.ucut === S.usince) return { ok: true };
      S.ucut = S.usince; S.ucool = 0; S.ufresh = 0;
      log(`USPS tab ${w}: usps.com loads normally again after a reload - the break is over, carrying on.`, "ok");
      save(true); kickAll();
      return { ok: true, cut: true };
    });
    case "uspsLate": return go(() => {      // a bot usps.com tab shows results for numbers that are still waiting (page reloaded by hand)
      if (!S.running) return { ok: true, n: 0 };
      const by = new Map((msg.items || []).filter((x) => x && x.tn && x.status).map((x) => [String(x.tn).toUpperCase(), x]));
      if (!by.size) return { ok: true, n: 0 };
      const got = [], hit = (it) => it && it.tn && by.has(it.tn.toUpperCase());
      S.uq = (S.uq || []).slice(0, S.upos || 0).concat((S.uq || []).slice(S.upos || 0).filter((it) => (hit(it) ? (got.push(it), false) : true)));
      S.left = S.left.filter((it) => (it.site === "usps" && hit(it) ? (got.push(it), false) : true));
      if (!got.length) return { ok: true, n: 0 };
      const ws = guard(got.map((it) => Object.assign({}, by.get(it.tn.toUpperCase()), { row: it.row, tn: it.tn })));
      ws.forEach((w) => { addTotal(w.st); checkProblem(w); });
      S.buffer.push(...ws);
      const brk = S.ucool > Date.now();
      S.ucool = 0; S.ublocks = 0; S.ufresh = 0; S.ublank = 0;      // the page works after a reload: usps.com isn't blocking - no break needed
      log(`usps.com page reloaded - ${got.length} number(s) picked up from it and written${brk ? "; the break is over, carrying on" : ""}.`, "ok");
      kickAll();
      save(true); flush();
      return { ok: true, n: got.length };
    });
    case "uspsGrab": return go(async () => {      // the panel's "Write usps.com results to sheet": every usps.com tab you opened yourself
      // every tools.usps.com tab - yours AND the bot's own (e.g. one you reloaded by hand during a run)
      const tabs = await chrome.tabs.query({ url: ["https://tools.usps.com/*", "https://*.usps.com/*"] });
      const all = new Map(); let pages = 0;
      for (const t of tabs) {
        const r = await new Promise((res) => { try { chrome.tabs.sendMessage(t.id, { type: "uspsGrab" }, (x) => { void chrome.runtime.lastError; res(x); }); } catch { res(null); } });
        if (r && r.items && r.items.length) { pages++; r.items.forEach((it) => all.set(String(it.tn).toUpperCase(), it)); }
      }
      return { ok: true, tabs: tabs.length, pages, items: [...all.values()] };
    });
    case "dbSignIn": return go(() => dbLogin(msg.email, msg.password, msg.url, msg.apiKey));
    case "dbStatus": return go(async () => { const c = await dbCfg(); return { ok: true, signedIn: !!(c && c.refresh), email: (c && c.email) || "", url: (c && c.url) || "", synced: S ? S.dbSynced || 0 : 0, alert: S ? S.dbAlert || "" : "" }; });
    case "dbSignOut": return go(async () => { await chrome.storage.local.remove(DB_KEY); return { ok: true }; });
    case "log": log(msg.m, msg.c); reply({ ok: true }); return;
    case "whoami": return go(() => ({ tabId, worker: (S.workers && S.workers[tabId]) || null }));
    case "startRun": return go(() => startRun(msg, sender));
    case "changeRange": return go(async () => {
      if (S.nonstop && msg.m) {            // 24/7: the next rounds use the new rows too
        const ns = await nsMsg();
        if (ns) await chrome.storage.local.set({ [NS_KEY]: Object.assign(ns, { from: msg.m.from || "", to: msg.m.to || "", rangeText: msg.m.rangeText || ns.rangeText }) });
        S.rangeText = msg.m.rangeText || S.rangeText;
      }
      return startRun(Object.assign({}, msg.m || {}, { rerange: true }), sender);
    });   // new / removed range during a run
    case "stopRun": return go(async () => { await arSet({ want: false }); return fullStop(msg.why); });   // ■ Stop by you: no auto-restart
    case "setBreak": return go(() => {      // 24/7 break between rounds, also during a run
      S.nsBreak = Math.max(0, +msg.min || 0);
      if (S.nsBetween) S.nsNextAt = (S.nsBetweenAt || Date.now()) + S.nsBreak * 60000;
      save(true); return { ok: true };
    });
    case "setUsps": return go(async () => { await setUsps(!!msg.on); return { ok: true }; });
    case "clearLog": return go(async () => { logChain = logChain.then(() => chrome.storage.local.set({ [LOG_KEY]: [] })).catch(() => {}); await logChain; return { ok: true }; });
    case "resetRun": return go(() => { if (!S.running) { arSet({ want: false }); const keep = { req: S.req }; S = Object.assign(fresh(), keep); save(true); } return { ok: true }; });
    case "resume": return go(() => {
      if (S.running && S.paused) { S.resumedAt = Date.now(); if (S.pausedBy === "user") log("▶ Resumed."); S.paused = false; S.pausedBy = ""; save(true); kickAll(); }
      return { ok: true };
    });
    case "setUspsPace": return go(async () => {   // change the usps.com speed during a run: tabs and waiting time change straight away
      if (!S.running || !UPACE[msg.pace]) return { ok: true };
      S.upace = msg.pace;
      const n = UPACE[msg.pace].tabs;
      const mine = Object.entries(S.workers || {}).filter(([, w]) => (S.wsite || {})[w] === "usps").map(([tid, w]) => [+tid, +w]).sort((a, b2) => a[1] - b2[1]);
      S.utabs = n;
      if (!(S.ucool > Date.now())) { S.ucap = n; S.uactive = n; }          // during a usps.com break the carefully-slow cap stays until it is over
      log(`usps.com speed changed to “${UPACE[msg.pace].name}”: ${n} USPS tab${n > 1 ? "s" : ""}, ${UPACE[msg.pace].lo}-${UPACE[msg.pace].hi} s between pages.`, "ok");
      if (!S.ustop) {
        if (mine.length > n) mine.slice(n).forEach(([tid, w]) => { if (!S.inflight[w]) { delete S.workers[tid]; delete S.wstate[w]; delete S.wsite[w]; chrome.tabs.remove(tid).catch(() => {}); } });
        else if (mine.length && mine.length < n && (S.uq || []).length > (S.upos || 0)) {
          let next = Math.max(0, ...Object.values(S.workers || {}).map(Number)) + 1;
          for (let i = mine.length; i < n; i++) {
            const id = await newTab(USPS_HOME), w = next++;
            S.workers[id] = w; S.wsite[w] = "usps"; S.wstate[w] = { state: "starting", rows: "", n: 0, at: Date.now(), site: "usps" };
            S.rest[w] = Date.now() + 6000 * (i - mine.length + 1);
            chrome.tabs.update(id, { autoDiscardable: false }).catch(() => {});
            kick(id);
          }
          lightAll();
        }
      }
      save(true); kickAll(); return { ok: true };
    });
    case "setTabs": return go(async () => {     // change the number of Track123 tabs during a run (paused or not)
      if (!S.running) return { ok: true };
      await closeOrphans();                    // count only the tabs that really work - lost ones are closed, never "topped up" by new ones
      const n = Math.max(1, Math.min(MAX_TABS, +msg.tabs || 1));
      const mine = Object.entries(S.workers || {}).filter(([, w]) => ((S.wsite || {})[w] || "track") === "track" && !(S.retire || {})[w])
        .map(([tid, w]) => [+tid, +w]).sort((a, b) => a[1] - b[1]);
      const cur = mine.length;
      S.tabs = n; S.tabsWanted = n; S.active = Math.min(S.active || n, n); if (n > cur) S.active = n;
      if (n === cur) { save(true); return { ok: true }; }
      if (n > cur) {
        const add = n - cur, ids = [];
        let next = Math.max(0, ...Object.values(S.workers || {}).map(Number)) + 1;
        for (let i = 0; i < add; i++) {
          const id = await newTab("https://www.track123.com/track"), w = next++;
          S.workers[id] = w; S.wsite[w] = "track"; S.wstate[w] = { state: "starting", rows: "", n: 0, at: Date.now(), site: "track" };
          chrome.tabs.update(id, { autoDiscardable: false }).catch(() => {});
          ids.push(id);
        }
        lightAll();
        log(`Track123 tabs: ${cur} → ${n} - opened ${add} more tab${add > 1 ? "s" : ""}${S.paused ? " (they start when you click ▶ Resume)" : ""}.`, "ok");
        save(true); ids.forEach((id) => kick(id));
      } else {
        S.retire = S.retire || {};
        const extra = mine.slice(n);            // the highest-numbered tabs go
        for (const [tid, w] of extra) {
          if (S.inflight[w]) { S.retire[w] = true; continue; }   // busy: finishes and writes its batch first, then closes
          delete S.workers[tid]; delete S.wstate[w]; delete S.wsite[w];
          chrome.tabs.remove(tid).catch(() => {});
        }
        const busy = extra.filter(([, w]) => S.retire[w]).length;
        log(`Track123 tabs: ${cur} → ${n}${busy ? ` - ${busy} tab${busy > 1 ? "s close" : " closes"} after finishing ${busy > 1 ? "their" : "its"} current batch` : ""}.`, "ok");
        save(true);
      }
      return { ok: true };
    });
    case "pause": return go(() => {      // no new batches; the ones being tracked finish and are written, nothing is lost
      if (S.running && !S.paused) {
        S.paused = true; S.pausedBy = "user";
        const n = Object.keys(S.inflight).length;
        log(`⏸ Paused${n ? ` - ${n} tab${n > 1 ? "s finish their" : " finishes its"} current batch, then wait` : ""}. ▶ Resume carries on.`, "warn");
        save(true);
      }
      return { ok: true };
    });
    case "take": return go(async () => {
      const w = S.workers[tabId];
      if (!S.running || !w) return { stop: true };
      if (S.inflight[w]) return Object.assign({ again: true }, S.inflight[w]);      // this tab's batch is not done yet
      if (S.retire && S.retire[w]) {             // fewer tabs chosen: this one's batch is written - close it now
        delete S.retire[w]; delete S.workers[tabId]; delete S.wstate[w]; delete S.wsite[w];
        save(true); setTimeout(() => chrome.tabs.remove(tabId).catch(() => {}), 500);
        return { stop: true };
      }
      if (S.paused) return { wait: true };
      const t = Date.now(), site = (S.wsite || {})[w] || "track";
      if (site !== "t17" && S.q17 && S.q17pos < S.q17.length) ensure17Tab();      // opens only once Track123 has nothing left
      if (site === "t17") {        // AfterShip: one tab, its own queue - it starts when Track123 is done with this round
        if (S.rest && S.rest[w] > t) return { wait: true, why: "rest", until: S.rest[w] };
        const tLeft = Math.max(0, S.queue.length - S.pos) + S.left.filter((x) => x.site !== "usps" && canRetry(x)).length
          + Object.keys(S.inflight).filter((k) => ((S.wsite || {})[k] || "track") === "track").length;
        const pend = Math.max(0, (S.q17 || []).length - (S.q17pos || 0));
        const close17 = () => {      // nothing (or less than a page) to do: the AfterShip tab closes - it opens again when 40 are waiting
          delete S.workers[tabId]; delete S.wstate[w]; delete S.wsite[w]; save(true);
          setTimeout(() => chrome.tabs.remove(tabId).catch(() => {}), 500);
          checkFinish(); return { stop: true };
        };
        if (tLeft > 0) return { wait: true, why: "t17wait" };      // AfterShip works when Track123 has finished the round
        if (!pend || (nsKeep() && +S.nsPartNext > 0)) return close17();   // nothing left (24/7 parts: they wait for the end of the round)
        const b17 = nextBatch17();
        if (!b17) return close17();
        S.inflight[w] = Object.assign(b17, { at: Date.now(), seen: Date.now(), reloads: 0 });
        S.wstate[w] = { state: "tracking", rows: rowsText(b17.items), top: Math.min(...b17.items.map((x) => x.row)), rl: b17.items.map((x) => x.row).sort((p, q) => p - q).join(","), n: b17.tns.length, code: "", site, at: Date.now() };
        save(); return b17;
      }
      if (site === "usps") {
        if (S.ustop) return { stop: true };
        if (S.ucool > t) return { wait: true, why: "cool", until: S.ucool };
        if (S.uresume) {            // the rest is over: say where it carries on
          S.uresume = 0;
          const nx = S.left.find((x) => x.site === "usps") || S.uq[S.upos];
          log(`usps.com rest is over - carrying on${nx ? " from row " + nx.row : ""}. Nothing was skipped.`, "ok");
        }
        // the slow-down limits how many usps.com pages are open AT ONCE - any free tab may take the next one,
        // so a tab that is slow or stuck never holds up the others
        const ubusy = Object.keys(S.inflight).filter((k) => (S.wsite || {})[k] === "usps").length;
        if (ubusy >= (S.ucap || S.utabs || 1)) return { wait: true, why: "slow" };
      } else {
        if (S.cool && S.cool.until > t) return { wait: true, why: "cool", until: S.cool.until };
        const tbusy = Object.keys(S.inflight).filter((k) => ((S.wsite || {})[k] || "track") === "track").length;
        if (tbusy >= Math.max(1, S.active || S.tabs || 0)) return { wait: true, why: "slow" };       // slowed down: at most this many Track123 pages at once - whichever tabs are free
      }
      if (S.rest && S.rest[w] > t) return { wait: true, why: "rest", until: S.rest[w] };
      let max = 0;
      if (site === "usps" && S.upos < S.uq.length) {
        const left = budgetLeft();
        if (left < 1) { parkUsps("budget"); return { stop: true }; }
        max = left;
      }
      pullRetries(site);
      if (S.onlyKind) {
        await precheck(site);
        if (!S.running || S.paused || S.inflight[w] || !S.workers[tabId]) return S.running ? { wait: true } : { stop: true };
      }
      const b = nextBatch(site, max);
      if (!b) { checkFinish(); return S.running ? (S.retryAt > Date.now() ? { wait: true, why: "retrywait", until: S.retryAt } : { wait: true }) : { stop: true }; }
      if (site === "usps") { spendBudget(b.tns.length); }
      S.inflight[w] = Object.assign(b, { at: Date.now(), seen: Date.now(), reloads: 0 });
      S.wstate[w] = { state: "tracking", rows: rowsText(b.items), top: Math.min(...b.items.map((x) => x.row)), rl: b.items.map((x) => x.row).sort((p, q) => p - q).join(","), n: b.tns.length, code: b.code || "", site, at: Date.now() };
      save();
      return b;
    });
    case "result": return go(() => {
      const w = S.workers[tabId];
      if (!w || !S.inflight[w]) return { ok: true };
      const tookAt = S.inflight[w].at || 0;
      delete S.inflight[w];
      const wsite = (S.wsite || {})[w] || "track";
      (msg.unresolved || []).forEach((x) => {
        if (x.site === "t17") { q17Add(x); return; }      // Track123 said Not found twice (or AfterShip didn't answer yet)
        S.left = S.left.filter((y) => y.row !== x.row); x.leftAt = Date.now(); S.left.push(x);
      });
      if (wsite === "t17") { S.rest = S.rest || {}; S.rest[w] = Date.now() + rand(8000, 15000); }   // AfterShip: a short pause between pages
      S.lastProgress = Date.now();
      if (wsite === "t17") (msg.writes || []).forEach((w) => { if (/^not found$/i.test(String(w.st || w.status || ""))) t17Mark(w.tn); });   // AfterShip said Not found: remember it
      const ws = guard(msg.writes || []);
      ws.forEach(checkProblem);
      S.buffer.push(...ws);
      const cSite = (S.wsite || {})[w] === "usps" ? "usps" : "track";
      Object.entries(msg.counts || {}).forEach(([k, v]) => { addTotal(k, v); ctrAdd(cSite, k, v); });
      S.wstate[w] = { state: "done", rows: "", n: 0, at: Date.now(), site: (S.wsite || {})[w] || "track" };
      if (S.fix) S.fix[w] = 0;             // this tab works again
      if (!S.stopping && wsite !== "t17") pace(w, msg.signal || {}, tookAt);     // while stopping: no rests / fresh tabs
      if (S.mode === "manual") { S.paused = true; S.pausedBy = "manual"; }
      save(); flush(); checkFinish();
      return { ok: true };
    });
    case "getCounter": return go(() => ({ ok: true, ctr }));
    case "resetCounter": return go(() => {
      const s = msg.site === "usps" ? "usps" : "track";
      Object.values(ctr.days).forEach((d) => { d[s] = { n: 0, del: 0, nf: 0 }; });
      ctr[s + "Since"] = Date.now();
      chrome.storage.local.set({ [CT_KEY]: ctr }).catch(() => {});
      return { ok: true };
    });
    case "timerSet": return go(async () => { await chrome.storage.local.set({ [TM_KEY]: msg.timer, [TM_MSG]: msg.m }); return { ok: true, next: await planTimer() }; });
    case "timerOff": return go(async () => { const o = (await chrome.storage.local.get(TM_KEY))[TM_KEY] || {}; await chrome.storage.local.set({ [TM_KEY]: Object.assign(o, { on: false }) }); await planTimer(); return { ok: true }; });
    case "schedule": return go(async () => { await chrome.storage.local.set({ [SCHED_KEY]: msg.sched || {} }); return { ok: true, next: await planSchedule() }; });
    case "state": return go(() => { const w = S.workers[tabId]; if (w) { S.wstate[w] = Object.assign({}, S.wstate[w], { state: msg.state, at: Date.now() }); save(); } return { ok: true }; });
    case "alert": return go(() => { S.alert = msg.text || ""; save(); return { ok: true }; });
    case "sleep": {   // a worker tab's wait: timed here, because Chrome slows down timers in background tabs
      setTimeout(() => { try { reply({ ok: true }); } catch {} }, Math.max(50, Math.min(5000, +msg.ms || 500)));
      if (S && tabId && S.workers) { const w = S.workers[tabId]; if (w && S.inflight[w]) S.inflight[w].seen = Date.now(); }
      return true;
    }
    case "hb": {      // keeps the background awake while a tab waits - and tells the watchdog this tab is alive
      if (S && tabId && S.workers) { const w = S.workers[tabId]; if (w && S.inflight[w]) S.inflight[w].seen = Date.now(); }
      reply({ ok: true }); return;
    }
    case "gotoRow": return go(async () => {      // show a sheet row: the sheet's tab comes to the front with that row selected
      const id = String(msg.sheetId || S.sheetId || "").replace(/[^A-Za-z0-9_-]/g, ""); let row = Math.max(1, +msg.row || 1);
      // a filter hides rows ("the linked range is hidden"): ask the sheet script (v17) for the first row of the batch that is visible
      const rl = String(msg.rl || "").split(",").map(Number).filter((x) => x > 0).slice(0, 200);
      if (rl.length > 1 && S && S.req) { try { const v = await sheetCall("visible", { rows: rl }); if (v && v.ok && +v.row > 0) row = +v.row; } catch {} }
      if (!id) return { ok: false, error: "no sheet" };
      const tabs = await chrome.tabs.query({ url: `https://docs.google.com/spreadsheets/d/${id}/*` });
      const t = tabs.find((x) => x.active) || tabs[0];
      const gid = String(msg.gid || (t && (t.url.match(/[#&?]gid=(\d+)/) || [])[1]) || "0");
      const hash = `#gid=${gid}&range=A${row}`;
      if (t) { await chrome.tabs.update(t.id, { url: t.url.split("#")[0] + hash, active: true }); chrome.windows.update(t.windowId, { focused: true }).catch(() => {}); }
      else await chrome.tabs.create({ url: `https://docs.google.com/spreadsheets/d/${id}/edit${hash}` });
      return { ok: true };
    });
    case "showWorker": {          // the panel's "USPS tab 2" / "Tab 3": bring that worker tab to the front
      ready.then(() => {
        const tid = +Object.keys((S && S.workers) || {}).find((k) => +S.workers[k] === +msg.w);
        if (!tid) { reply({ ok: false, gone: true }); return; }
        chrome.tabs.get(tid, (t) => {
          if (chrome.runtime.lastError || !t) { reply({ ok: false, gone: true }); return; }
          // switch to it and show its window - also when the bot's window is minimized or behind the sheet
          chrome.tabs.update(tid, { active: true }, () => {
            chrome.windows.get(t.windowId, (win) => {
              const st = win && win.state === "minimized" ? { state: "normal", focused: true } : { focused: true, drawAttention: true };
              chrome.windows.update(t.windowId, st, () => { void chrome.runtime.lastError; reply({ ok: true }); });
            });
          });
        });
      });
      return true;
    }
    case "focusTab": {
      const id = msg.tabId || tabId || +Object.keys(S.workers || {})[0];
      if (id) chrome.tabs.get(id, (t) => { if (chrome.runtime.lastError || !t) return; chrome.tabs.update(id, { active: true }); chrome.windows.update(t.windowId, { focused: true }); });
      reply({ ok: true }); return;
    }
  }
});

// a worker tab was closed: its batch goes back to the queue, the other tabs carry on
chrome.tabs.onRemoved.addListener(async (tabId) => {
  await ready;
  if (S.replacing && S.replacing[tabId]) { delete S.replacing[tabId]; return; }   // the watchdog swapped this tab
  const w = S.workers[tabId];
  if (!w) return;
  delete S.workers[tabId]; delete S.wstate[w];
  if (S.inflight[w]) {
    const it = S.inflight[w].items;
    if (it[0] && it[0].site === "usps") S.uq.splice(S.upos, 0, ...it); else S.queue.splice(S.pos, 0, ...it);
    delete S.inflight[w];
  }
  if (S.running && !Object.keys(S.workers).length) stopRun("Stopped - the Track123 tab was closed");
  else if (S.running) log(`Tab ${w} was closed - the other tab${Object.keys(S.workers).length > 1 ? "s" : ""} carry on.`, "warn");
  save(true);
});

// clicking the bot icon opens the bot in Chrome's side panel (next to any tab, like ShopX)
const sidePanelOn = () => { try { chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {}); } catch {} };
sidePanelOn();
chrome.runtime.onInstalled.addListener(sidePanelOn);
chrome.runtime.onStartup.addListener(sidePanelOn);

// ---------------- scheduled runs: a daily run at a set time, with the settings of the last ▶ Start ----------------
const SCHED_KEY = ("sctrk_sched" + SFX), LAST_START = ("sctrk_lastStart" + SFX);
function nextFire(sc) {
  if (!sc || !sc.on || !/^\d{1,2}:\d{2}$/.test(sc.time || "")) return 0;
  const [h, mi] = sc.time.split(":").map(Number);
  const okDay = (d) => (sc.days === "weekdays" ? d >= 1 && d <= 5 : sc.days === "monsat" ? d >= 1 && d <= 6 : true);
  const t = new Date();
  for (let i = 0; i < 8; i++) {
    const c = new Date(t.getFullYear(), t.getMonth(), t.getDate() + i, h, mi, 0, 0);
    if (c.getTime() > Date.now() + 20000 && okDay(c.getDay())) return c.getTime();
  }
  return 0;
}
async function planSchedule() {
  const sc = (await chrome.storage.local.get(SCHED_KEY))[SCHED_KEY];
  try { await chrome.alarms.clear(("sctrk_sched" + SFX)); } catch {}
  const when = nextFire(sc);
  if (when) chrome.alarms.create(("sctrk_sched" + SFX), { when });
  await chrome.storage.local.set({ ["sctrk_schedNext" + SFX]: when || 0 });
  return when;
}
function notify(title, message) {
  try { chrome.notifications.create("sctrk_" + Date.now(), { type: "basic", iconUrl: "icon128.png", title, message: String(message || ""), priority: 1 }); } catch {}
}
async function runScheduled() {
  await ready;
  const last = (await chrome.storage.local.get(LAST_START))[LAST_START];
  if (S.running) log("⏰ Scheduled run skipped - a run is already going.", "warn");
  else if (!last) { log("⏰ Scheduled run: press ▶ Start once by hand first - the schedule repeats that Start's settings.", "bad"); notify("Scheduled tracking run didn't start", "Press ▶ Start once by hand first."); }
  else {
    log(`⏰ Scheduled run - ${last.sheetName || "sheet"} · ${last.rangeText || ""} (settings of your last ▶ Start).`);
    const p = (n) => String(n).padStart(2, "0"), d = new Date();
    const r = await startRun(Object.assign({}, last, { type: "startRun", resume: false, selfTab: null, scheduled: true, now: `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}` }), {});
    if (r && !r.ok) notify("Scheduled tracking run couldn't start", r.error || "");
  }
  planSchedule();
}
try { chrome.alarms.onAlarm.addListener((a) => { if (a.name === ("sctrk_sched" + SFX)) runScheduled(); }); } catch {}
chrome.runtime.onInstalled.addListener(() => { planSchedule(); });
chrome.runtime.onStartup.addListener(() => { planSchedule(); });

// ---------------- timed mode: runs start at the clock times you set (US morning / night ...), one pass each, then the tabs close ----------------
const TM_KEY = ("sctrk_timer" + SFX), TM_MSG = ("sctrk_timermsg" + SFX), TM_GRACE = 2 * 3600000;
function tzSecNow(tz) {
  try {
    const o = { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" };
    if (tz && tz !== "local") o.timeZone = tz;
    const p = new Intl.DateTimeFormat("en-GB", o).formatToParts(new Date()), g = (t) => +((p.find((x) => x.type === t) || {}).value) || 0;
    return (g("hour") % 24) * 3600 + g("minute") * 60 + g("second");
  } catch { const d = new Date(); return d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds(); }
}
function timerNextAt(tm) {
  if (!tm || !tm.on) return 0;
  const ts = (tm.times || []).filter((x) => /^\d{1,2}:\d{2}$/.test(x));
  if (!ts.length) return 0;
  const now = tzSecNow(tm.tz); let best = Infinity;
  ts.forEach((x) => { const [h, m] = x.split(":").map(Number); let d = h * 3600 + m * 60 - now; if (d <= 0) d += 86400; best = Math.min(best, d); });
  return Date.now() + best * 1000;
}
async function planTimer() {
  const tm = (await chrome.storage.local.get(TM_KEY))[TM_KEY];
  try { await chrome.alarms.clear(("sctrk_timer" + SFX)); } catch {}
  const when = timerNextAt(tm);
  if (when) { try { chrome.alarms.create(("sctrk_timer" + SFX), { when }); } catch {} }
  await chrome.storage.local.set({ ["sctrk_timerNext" + SFX]: when || 0 });
  return when;
}
let tmBusy = false;
async function timerCheck() {
  if (tmBusy) return;
  tmBusy = true;
  try {
    await ready;
    if (S.running && S.timed && S.timedMaxMs > 0 && !S.stopping && Date.now() - (S.timedStart || 0) > S.timedMaxMs) {
      log(`⏱ The time limit of ${Math.round(S.timedMaxMs / 360000) / 10} h for this timed run is reached - stopping it.`, "warn");
      await arSet({ want: false }); await fullStop("Timed run stopped - time limit reached");
    }
    const o = await chrome.storage.local.get([TM_KEY, ("sctrk_timerNext" + SFX), TM_MSG]);
    const tm = o[TM_KEY], next = o["sctrk_timerNext" + SFX] || 0;
    if (!tm || !tm.on) return;
    if (!next) { await planTimer(); return; }
    if (Date.now() < next) return;
    await planTimer();                                   // plan the following start first - never twice
    if (Date.now() - next > TM_GRACE) { log("⏱ Timer: a start time passed while Chrome / the PC was off - skipped (more than 2 h late).", "warn"); return; }
    if (S.running) { log("⏱ Timer: the previous run is still going - this start is skipped.", "warn"); return; }
    const m = o[TM_MSG];
    if (!m) { log("⏱ Timer: no saved settings - open the bot and press “Turn timer on” again.", "bad"); return; }
    const r = await startRun(Object.assign({}, m, { type: "startRun", resume: false, selfTab: null, nonstop: true, timed: true, timedMaxH: +tm.maxH || 0, scheduled: true }), {});
    if (r && r.ok) log(`⏱ Timer: timed run started (${m.sheetName || "sheet"} · ${m.rangeText || ""}).`, "ok");
    else { notify("Timed run couldn't start", (r && r.error) || ""); log("⏱ Timer: couldn't start - " + ((r && r.error) || "?"), "bad"); }
  } finally { tmBusy = false; }
}
try { chrome.alarms.onAlarm.addListener((a) => { if (a.name === ("sctrk_timer" + SFX)) timerCheck().catch(() => {}); }); } catch {}
chrome.runtime.onInstalled.addListener(() => { planTimer().catch(() => {}); });
chrome.runtime.onStartup.addListener(() => { planTimer().catch(() => {}); });

// ---------------- auto-restart: a 24/7 / timed run that stopped by itself (crash, Chrome restart, all tabs closed, stuck) starts again after 20 min ----------------
const AR_KEY = ("sctrk_autorestart" + SFX), AR_WAIT = 20 * 60000, AR_STALL = 20 * 60000;
async function arGet() { try { return (await chrome.storage.local.get(AR_KEY))[AR_KEY] || {}; } catch { return {}; } }
async function arSet(o) { try { const v = Object.assign(await arGet(), o); await chrome.storage.local.set({ [AR_KEY]: v }); return v; } catch { return {}; } }
let arBusy = false;
async function autoRestart() {
  if (arBusy) return;
  arBusy = true;
  try {
    await ready;
    const ar = await arGet();
    if (!ar.want) return;
    const now = Date.now();
    if (S.running) {
      // running but nothing has come back for 20 min (and it isn't on a break / waiting for usps.com): stop it and start again
      if (S.nonstop && !S.paused && !S.stopping && !S.nsBetween && !S.nsBusy && !(S.ucool > now) && !(S.retryAt > now)
          && now - Math.max(S.lastProgress || 0, S.startedAt || 0, S.resumedAt || 0) > AR_STALL) {
        log("⚠ Nothing came back for 20 minutes - the run looks stuck. Stopping it and starting again in a minute (by itself).", "warn");
        await fullStop("Stuck - restarting by itself");
        await arSet({ want: true, since: now - AR_WAIT + 60000 });
      } else if (ar.since) await arSet({ since: 0 });
      return;
    }
    if (S.stopping) return;
    if (!ar.since) { await arSet({ since: now }); log("⚠ The 24/7 run stopped by itself - it starts again in 20 minutes (no need to do anything). ■ Stop cancels this.", "warn"); return; }
    if (now - ar.since < AR_WAIT) return;
    const m = await nsMsg();
    if (!m) { await arSet({ want: false }); return; }
    await arSet({ since: 0 });
    const r = await startRun(Object.assign({}, m, { type: "startRun", resume: false, selfTab: null }), {});
    if (r && r.ok) { log("🔁 Restarted the 24/7 run by itself (it had stopped 20 min ago).", "ok"); notify("ShipCube Tracking Bot", "The 24/7 run had stopped - it was restarted by itself."); }
    else { log("Auto-restart couldn't start: " + ((r && r.error) || "?") + " - trying again in 20 min.", "bad"); await arSet({ since: Date.now() }); }
  } finally { arBusy = false; }
}

}
makeBot("m");
makeBot("u");
