// ShipCube Tracking Bot - panel (Google Sheet + Track123) and worker (Track123 tabs)
//   Start reads the whole row range once. Then 1-4 Track123 tabs work AT THE SAME TIME: each one takes
//   the next free 100 numbers from the background's queue, waits until Track123 shows a status for every
//   one, hands the results back and immediately takes the next 100. The background pastes the results
//   into the sheet in big blocks while the tabs keep tracking - nobody waits for anybody.
(() => {
  if (window.top !== window || document.getElementById("sctrk-bot")) return;
  // "side" = Chrome's side panel (click the bot icon) · "track" = a Track123 tab (works in the background, shows a small badge)
  const SITE = window.SCTRK_SIDE ? "side" : /track123\.com$/i.test(location.hostname) ? "track" : /(^|\.)usps\.com$/i.test(location.hostname) ? "usps" : /(^|\.)17track\.net$/i.test(location.hostname) || /(^|\.)aftership\.com$/i.test(location.hostname) ? "t17" : "sheet";
  const ASHIP = /(^|\.)aftership\.com$/i.test(location.hostname);     // the Not found site is AfterShip now (internally still "t17")
  const WORKS = SITE === "track" || SITE === "usps" || SITE === "t17";
  if (SITE === "t17") { try { localStorage.setItem("tourDone", '"true"'); } catch {} }     // 17track's welcome tour would hide the results    // a tab that tracks numbers (Track123 or usps.com)
  // side panel: the tab open next to it (so "This sheet" works when a Google Sheet is open)
  let sideTab = { url: "", title: "" };
  const here = () => {
    if (SITE !== "side") return { href: location.href, pathname: location.pathname, hash: location.hash, search: location.search, title: document.title };
    try { const u = new URL(sideTab.url || "about:blank"); return { href: u.href, pathname: u.pathname, hash: u.hash, search: u.search, title: sideTab.title || "" }; }
    catch { return { href: "", pathname: "", hash: "", search: "", title: "" }; }
  };
  const onSheet = () => SITE === "sheet" || (SITE === "side" && /^https:\/\/docs\.google\.com\/spreadsheets\/d\//.test(sideTab.url || ""));
  const VERSION = chrome.runtime.getManifest().version;
  // two bots in one: "m" = Track123 + AfterShip, "u" = USPS bot (usps.com). usps.com tabs belong to the USPS bot; the side panel shows the page you picked.
  const BOTID = SITE === "usps" ? "u" : SITE === "side" ? (() => { try { return localStorage.getItem("sctrk_page") === "u" ? "u" : "m"; } catch { return "m"; } })() : "m";
  const SFX = BOTID === "u" ? "_u" : "";
  const CFG_KEY = "sctrk_cfg" + SFX, UI_KEY = "sctrk_ui", LOG_KEY = "sctrk_log" + SFX, JOB_KEY = "sctrk_job" + SFX;
  const VALID_TN = /^[A-Za-z0-9-]{5,50}$/;
  // a status is only used if it is a real status word - never "Day(s)", a number, "Tracking..." or an empty label
  const okStatus = (st) => {
    st = String(st || "").replace(/\s+/g, " ").replace(/^[^A-Za-z]+/, "").replace(/[^A-Za-z)]+$/, "").trim();
    if (!st || st.length > 40 || !/[A-Za-z]{3}/.test(st)) return "";
    if (/day\(s\)|^\d|^(tracking|querying|searching|loading|pending)\b|\.\.\.|…/i.test(st)) return "";
    return st;
  };
  const WAIT_S = 90;    // longest wait for Track123 per batch (security-check time not counted); then the rest is retried at the end
  const DEFAULT_URL = "https://script.google.com/macros/s/AKfycbxobS3xyj5rXy_OCo97WDJyVj2gXmUd9PVmgY3cFPzBu6b79_KTMdiJAV0pJA9I0L3qbA/exec";   // shared ShipCube sheet script - used when no link is saved
  const OLD_LINKS = /\/macros\/s\/(AKfycbyG0dzcVvyhZ0dTgKEVz7jS5oCX213|AKfycby6Orf_rMgTwqXjPt)/;   // 4.0.1: ShipCube's earlier script links -> the new one
  const newLink = (u) => (OLD_LINKS.test(String(u || "")) ? DEFAULT_URL : u);
  const DEFAULTS = {
    timed: false, tm: { tz: "America/New_York", times: ["08:00", "21:00", ""], maxH: 0 },
    url: DEFAULT_URL, token: "shipcube", tab: "",
    colTracking: "", colStatus: "", colT123: "", colDelivered: "", colLast: "", colChecked: "",
    style: "track123", deliveredText: "Delivered", notDeliveredText: "not delivered",
    sheets: [{ name: "Sheet 1", link: "", url: "" }, { name: "Sheet 2", link: "", url: "" }], sheetSel: "page",
    skip: "Delivered", lightPages: true, savedAt: 0,
    mode: "auto", tabs: 2, from: "", to: "", reverse: false, onlyNF: false, onlyBlank: false, onlyBNF: false,
    useCarrier: true, ownWindow: true, carrierFirst: false, histNormal: false, uspsSite: true, uspsTabs: 1, uspsBudget: 3000, uspsPace: "slow", gentle: true, skipFresh: false, freshHours: 12,
    // only the exceptions - every other carrier name is matched to Track123's own carrier list automatically
    carrierMap: "dhl ecommerce = dhlglobalmail\ndhl express = dhl\ndhl = dhlglobalmail\nother = auto",
    // Carrier guess from the tracking-number prefix (used when the Carrier column is empty / missing). "prefix = Track123 code" per line.
    prefixMap: "TBA = Amazon Shipping + Amazon MCF",
    theme: "auto",
    // "USPS only" runs: which numbers belong on usps.com. carrier = number prefixes (comma separated, 1-8 = digits 1 to 8)
    uspsFilter: "usps = 9\nusps modem = 9\nendicia = 9\nshippo usps = 9\namazon shipping api v2 = TBA\ndhl ecommerce = 1-8\nuniuni = U\nups = 1Z",
    db: false, dbUrl: "", dbApiKey: "", dbEmail: "",
  };
  const STATUS = {
    DELIVERED: "Delivered", IN_TRANSIT: "In transit", INFO_RECEIVED: "Info received", WAITING_DELIVERY: "Out for delivery",
    DELIVERY_FAILED: "Failed attempt", ABNORMAL: "Exception", EXCEPTION: "Exception", EXPIRED: "Expired",
    NO_RECORD: "Not found", NOT_FOUND: "Not found",
    BOOKED: "Booked", RECEIVED: "Received", ARRIVED: "Arrived", NOTIFIED: "Notified",
  };
  // worker tabs wait with the background's clock: Chrome slows (or nearly stops) timers in tabs you're not looking at
  const sleep = (ms) => new Promise((r) => {
    if (!(/track123\.com$/i.test(location.hostname) || /(^|\.)usps\.com$/i.test(location.hostname)) || window.SCTRK_SIDE) { setTimeout(r, ms); return; }
    let done = false; const fin = () => { if (!done) { done = true; r(); } };
    try { chrome.runtime.sendMessage({ type: "sleep", ms }, () => { void chrome.runtime.lastError; fin(); }); } catch { setTimeout(fin, ms); }
    setTimeout(fin, ms + 4000);      // safety net
  });
  const esc = (v) => String(v ?? "").replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
  const titleCase = (s) => String(s || "").toLowerCase().replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
  const now = () => { const d = new Date(), p = (n) => String(n).padStart(2, "0"); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`; };

  // ---------------- storage ----------------
  const store = {
    async get(k, def) { try { const v = (await chrome.storage.local.get(k))[k]; return v === undefined ? def : v; } catch { return def; } },
    async set(k, v) { try { await chrome.storage.local.set({ [k]: v }); } catch {} },
  };
  let theme = "auto", cfg = Object.assign({}, DEFAULTS), job = {}, myTab = null, WORKER = null, tmState = { tm: null, next: 0 };
  const saveCfg = () => { cfg.savedAt = Date.now(); cfg.cfgV = 4; return store.set(CFG_KEY, cfg); };
  const bg = (msg) => new Promise((res) => { try { chrome.runtime.sendMessage(Object.assign({ bot: BOTID }, msg), (r) => { void chrome.runtime.lastError; res(r || {}); }); } catch { res({}); } });

  // ---------------- sheet (Apps Script web app) ----------------
  function sheet(action, extra, tgt) {
    const t = tgt || target();
    const url = String(t.url || cfg.url || "").trim();
    if (!url) return Promise.resolve({ ok: false, error: "Google Sheet not set up - open ⚙ Settings > Google Sheet" });
    const body = JSON.stringify(Object.assign({
      token: cfg.token, action, tab: cfg.tab || "", sheetId: t.sheetId || "", gid: t.gid || "",
      cols: { tracking: cfg.colTracking, status: cfg.colStatus, t123: cfg.colT123, delivered: cfg.colDelivered, lastUpdate: cfg.colLast, checked: cfg.colChecked },
    }, extra || {}));
    return new Promise((res) => {
      try {
        chrome.runtime.sendMessage({ type: "sheet", url, body }, (r) => {
          const err = chrome.runtime.lastError;
          res(r || { ok: false, error: err ? err.message : "no reply" });
        });
      } catch (e) { res({ ok: false, error: "The extension was updated - refresh this page (" + e.message + ")" }); }
    });
  }

  // v3.8.7: which version of the sheet script is deployed (shown at the top of the panel; a warning when it is older than this bot needs)
  const NEED_SCRIPT = 28;
  let scriptInfo = { at: 0, url: "", v: null };
  function paintScriptBar() {
    const el = panel && $('[data-a="scriptbar"]'); if (!el) return;
    const v = scriptInfo.v;
    if (v === null) { el.style.display = "none"; return; }
    el.style.display = "";
    el.title = "Click to check again"; el.onclick = () => { scriptInfo.v = null; paintScriptBar(); scriptCheck(true).catch(() => {}); };
    if (v >= NEED_SCRIPT) { el.className = "muted"; el.style.cssText = "display:block;margin-bottom:8px;font-size:11.5px;cursor:pointer"; el.innerHTML = `Sheet script <b>v${v}</b> ✓`; return; }
    el.className = "alert"; el.style.cssText = "display:block;margin:0 0 8px;cursor:pointer";
    el.innerHTML = `⚠ Your sheet script is <b>${v ? "v" + v : "old"}</b> - this bot needs <b>v${NEED_SCRIPT}</b>. Paste the new <i>Tracking_Sheet_Script.gs.txt</i> into the script project the bot really uses (link starts with <b>${esc(String(scriptInfo.url || "").replace(/^.*\/s\//, "").slice(0, 14))}…</b>), then there: Deploy &gt; Manage deployments &gt; ✏ &gt; New version &gt; Deploy.`;
  }
  async function scriptCheck(force) {
    if (!panel || SITE !== "side") return;
    const t = target(), url = String(t.url || cfg.url || "").trim();
    if (!url) { scriptInfo.v = null; paintScriptBar(); return; }
    if (!force && scriptInfo.url === url) return;               // only once per panel opening (and when you pick another sheet); click the line to check again
    scriptInfo.at = Date.now(); scriptInfo.url = url;          // set first: render() calls this often
    const r = await sheet("ping");
    scriptInfo.v = r && r.ok ? (+r.script || 0) : null;         // not reachable / not set up: no banner (the Test button explains)
    paintScriptBar();
  }

  // which Google Sheet + tab the bot works on: the one open in this browser tab (sheet page),
  // or the one the run was started on (Track123 page)
  function pageSheet() {
    const h = here();
    const id = (h.pathname.match(/\/spreadsheets\/d\/([A-Za-z0-9_-]+)/) || [])[1] || "";
    const gid = ((h.hash + "&" + h.search).match(/gid=(\d+)/) || [])[1] || "";
    const name = h.title.replace(/\s+-\s+Google\s+\S+\s*$/i, "").trim();
    return { sheetId: id, gid, sheetName: name };
  }
  // a sheet link -> its id + tab (gid)
  function parseLink(link) {
    const s = String(link || "").trim();
    const id = (s.match(/\/spreadsheets\/d\/([A-Za-z0-9_-]+)/) || [])[1] || (/^[A-Za-z0-9_-]{25,}$/.test(s) ? s : "");
    const gid = (s.match(/[#&?]gid=(\d+)/) || [])[1] || "";
    return { sheetId: id, gid };
  }
  const savedSheets = () => (cfg.sheets || []).map((x, i) => Object.assign({ i }, x, parseLink(x.link))).filter((x) => x.sheetId);
  // the sheet chosen in the panel's "Sheet" box: "page" = the Google Sheet open in this tab, or a saved sheet (0, 1, ...)
  // the tab (sub-sheet) picked in the panel wins over the open tab - only for the sheet it was picked on
  function chosenSheet() {
    const r = chosenSheet0();
    if (cfg.subTab && r.sheetId && cfg.subTabFor === r.sheetId) return Object.assign({}, r, { gid: String(cfg.subTab), sheetName: (r.sheetName ? r.sheetName + " › " : "") + (cfg.subTabName || "tab") });
    return r;
  }
  let tabList = [], tabListFor = "", tabsBusy = false, tabsFailAt = 0, tabsHinted = false;
  async function loadTabs(force) {
    const base = chosenSheet0();
    if (!base.sheetId || tabsBusy) return;
    if (!force && tabListFor === base.sheetId && tabList.length) return;
    if (!force && Date.now() - tabsFailAt < 60000) return;
    tabsBusy = true;
    try {
      const r = await sheet("tabs", {}, base);
      if (r && r.ok && Array.isArray(r.tabs)) { tabList = r.tabs; tabListFor = base.sheetId; tabsFailAt = 0; }
      else {
        tabsFailAt = Date.now();
        if (/unknown action/i.test((r && r.error) || "") && !tabsHinted) { tabsHinted = true; log("The Tab list needs the sheet script v16 - paste Tracking_Sheet_Script.gs.txt into Apps Script and deploy a new version (Deploy > Manage deployments > edit > New version).", "warn"); }
      }
    } finally { tabsBusy = false; }
    paintTabs();
  }
  function paintTabs() {
    const sel = panel && $('[data-a="tabpick"]');
    if (!sel || document.activeElement === sel) return;
    const base = chosenSheet0(), mine = tabListFor === base.sheetId ? tabList : [];
    const have = cfg.subTab && cfg.subTabFor === base.sheetId ? String(cfg.subTab) : "";
    const opts = [["", "Auto (the open tab)"]].concat(mine.map((t) => [String(t.gid), t.name]));
    if (have && !opts.some((o) => o[0] === have)) opts.push([have, cfg.subTabName || "tab " + have]);
    const sig = JSON.stringify(opts) + have;
    if (sel.dataset.sig !== sig) { sel.innerHTML = opts.map(([v, t]) => `<option value="${esc(v)}">${esc(t)}</option>`).join(""); sel.dataset.sig = sig; }
    sel.value = have;
    sel.disabled = !!job.running;
  }
  function chosenSheet0() {
    const sel = cfg.sheetSel;
    const list = savedSheets();
    if (sel !== "page" && sel !== undefined && sel !== null && sel !== "") {
      const e = list.find((x) => String(x.i) === String(sel));
      if (e) return { sheetId: e.sheetId, gid: e.gid, sheetName: e.name || "Sheet " + (e.i + 1), url: newLink((e.url || "").trim()) };
    }
    if (onSheet()) { const p = pageSheet(); return { sheetId: p.sheetId, gid: p.gid, sheetName: p.sheetName, url: "", page: true }; }
    if (list.length) { const e = list[0]; return { sheetId: e.sheetId, gid: e.gid, sheetName: e.name, url: newLink((e.url || "").trim()) }; }
    return { sheetId: cfg.lastSheetId || "", gid: cfg.lastGid || "", sheetName: cfg.lastSheetName || "the sheet the script is in", url: "" };
  }
  function target() { return chosenSheet(); }
  function looksExcel() {
    if (!onSheet()) return false;
    if (/[?&]rtpof=true/.test(here().search)) return true;
    if (/\.xlsx?\s*(-\s*Google|$)/i.test(here().title)) return true;
    if (SITE === "side") return false;
    return [...document.querySelectorAll('[class*="badge" i]')].some((e) => /^\s*\.?xlsx?\s*$/i.test(e.textContent || ""));
  }

  // ---------------- Track123 results (from hook.js + result cards) ----------------
  const results = new Map();     // TRACKING NO (upper) -> record from Track123's replies
  const apiErrors = [];
  const copied = new Map();      // TRACKING NO -> { status, date } from Track123's "copy all" text
  // "AWB：X\nCarriers：…\nStatus：Delivered · 5Day(s)\nCountry：…\n2026-10-17 09:02:00 DELIVERED …\n====="
  function parseCopy(text) {
    String(text || "").split(/\n=+\s*\n?/).forEach((blk) => {
      const tn = (blk.match(/AWB[^A-Za-z0-9\n]*([A-Za-z0-9-]{5,50})\s*$/m) || [])[1];
      const line = (blk.match(/Status[^\n]*/) || [""])[0];
      const st = okStatus(line.replace(/^Status\s*[：:]?/, "").split("·")[0]);   // the words BEFORE "·", e.g. "In transit"
      if (!tn || !st) return;
      const date = (blk.match(/^\s*(\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::\d{2})?)/m) || [])[1] || "";
      const event = ((blk.match(/^\s*\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::\d{2})?\s+(.+)$/m) || [])[1] || "").trim();   // the newest event line (used for "Awaiting processing")
      copied.set(tn.toUpperCase(), { status: st, date, event });
    });
  }
  // "Copy to Excel": one line per number, tab separated - number, origin, destination, date, latest event, STATUS, days
  //   "YT26…661\tUnknown\tUnknown\t2026-09-29 18:21:52\tArrived at GOFO Regional Hub\tIn transit\t25Day(s)"
  //   "ZZ12…\tUnknown\tUnknown\t\t\tNot found\t"      (then "=====" and "Powered by www.track123.com", ignored)
  function parseXls(text) {
    let n = 0;
    String(text || "").split(/\r?\n/).forEach((line) => {
      const c = line.split("\t");
      if (c.length < 6) return;
      const tn = c[0].replace(/\s+/g, "").toUpperCase(), st = okStatus(String(c[5] || "").split("·")[0]);
      if (!/^[A-Z0-9-]{5,50}$/.test(tn) || !st) return;
      copied.set(tn, { status: st, date: (String(c[3] || "").match(/\d{4}-\d{2}-\d{2}(?: \d{2}:\d{2}(?::\d{2})?)?/) || [""])[0], event: String(c[4] || "").trim() });
      n++;
    });
    return n;
  }
  let copyWait = null, xlsOk = true;     // xlsOk: the "Copy to Excel" button worked last time (else the bot uses "copy all")
  function askCopy(kind) {
    return new Promise((res) => {
      copyWait = res; window.postMessage({ __sctrk: kind }, "*");
      setTimeout(() => { if (copyWait === res) { copyWait = null; res(0); } }, 2500);
    });
  }
  async function copyAll() {      // ask hook.js to press Track123's "Copy to Excel" (or "copy all") and hand over the text
    if (xlsOk) { const n = await askCopy("copyxls"); if (n) return true; xlsOk = false; }
    const ok = await askCopy("copyall");
    if (!ok) xlsOk = true;        // neither worked this time (page still loading?) - try Excel again next time
    return !!ok;
  }
  if (SITE === "track") {
    window.addEventListener("message", (e) => {
      if (e.source !== window || !e.data) return;
      if (e.data.__sctrk === "copy") {
        let n = 0;
        if (e.data.text) n = e.data.xls ? parseXls(e.data.text) : (parseCopy(e.data.text), 1);
        if (copyWait) { const r = copyWait; copyWait = null; r(n); }
        return;
      }
      if (e.data.__sctrk === "data") (e.data.items || []).forEach((x) => {
        const k = String(x.trackingNo || "").toUpperCase(); if (!k) return;
        const old = results.get(k);
        if (!old || old.querying || x.querying === false) results.set(k, x);
      });
      if (e.data.__sctrk === "err" && e.data.err) apiErrors.push(e.data.err);
    });
    window.postMessage({ __sctrk: "replay" }, "*");
  }
  function apiStatus(rec) {
    if (!rec || rec.querying) return "";
    const s = String(rec.transitStatus || "").toUpperCase();
    if (!s || s === "INIT") return okStatus(rec.main);
    return STATUS[s] || okStatus(rec.main) || okStatus(titleCase(s));
  }
  // what Track123 shows on each result card ("Delivered", "Expired", "Not found", "Tracking..." while loading)
  function screenStatuses() {
    const out = new Map();
    document.querySelectorAll(".result-list-item-container").forEach((card) => {
      const tnEl = card.querySelector(".tracking-no-text"), stEl = card.querySelector(".status-text");
      if (!tnEl || !stEl) return;
      const tn = tnEl.textContent.replace(/\s+/g, "").toUpperCase();
      const st = String(stEl.textContent || "").split("·")[0].replace(/\s+/g, " ").trim();   // "In transit · 2Day(s)" -> "In transit"
      const good = okStatus(st);
      if (tn && good) out.set(tn, good);
    });
    return out;
  }
  // the date Track123 shows on each card (latest event), e.g. "2026-10-16 20:02:18"
  function screenDates() {
    const out = new Map();
    document.querySelectorAll(".result-list-item-container").forEach((card) => {
      const tnEl = card.querySelector(".tracking-no-text");
      if (!tnEl) return;
      const head = card.querySelector(".result-list-item-header") || card;
      const txt = head.innerText || "";
      const m = txt.match(/\b(\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2})?)?)\b/)       // 2026-10-16 20:02:18
        || txt.match(/\b(\d{1,2}[\/.-]\d{1,2}[\/.-]\d{4}(?:,? \d{1,2}:\d{2}(?::\d{2})?)?)\b/)   // 16/10/2026 20:02
        || txt.match(/\b([A-Z][a-z]{2,8}\.? \d{1,2},? \d{4}(?:,? \d{1,2}:\d{2}(?::\d{2})?(?: ?[AP]M)?)?)/); // Oct 16, 2026
      if (m) out.set(tnEl.textContent.replace(/\s+/g, "").toUpperCase(), m[1]);
    });
    return out;
  }
  // A security check the user really has to solve. Track123 keeps an old (already passed, invisible)
  // captcha box in the page, so: it must be on screen, not see-through, and not say "success".
  function shownForReal(el) {
    const r = el.getBoundingClientRect();
    if (r.width < 60 || r.height < 60 || r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > innerWidth) return false;
    for (let p = el; p && p !== document.documentElement; p = p.parentElement) {
      const cs = getComputedStyle(p);
      if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) < 0.1) return false;
    }
    return true;
  }
  function captchaShown() {
    const cands = document.querySelectorAll('#tCaptchaDyContent, [id^="tcaptcha"], iframe[src*="captcha" i], iframe[src*="turnstile" i], iframe[src*="recaptcha" i], iframe[title*="challenge" i]');
    for (const el of cands) {
      if (/验证成功|success/i.test(el.innerText || "")) continue;   // already passed
      if (shownForReal(el)) return true;
    }
    return false;
  }

  // ---------------- shared log (the background writes it - same lines on the sheet and every tab) ----------------
  let logLines = [];
  function paintLog() {
    if (!logEl) return;
    logEl.innerHTML = logLines.map((l) => `<div class="${l.c || ""}">${esc(l.t)}  ${esc(l.m).replace(/\b(rows?) (\d+(?:[–-]\d+)?)/gi, (_m, a, b) => `${a} <a data-goto="${parseInt(b, 10)}" title="Show this row in the sheet">${b}</a>`)}</div>`).join("");
    logEl.scrollTop = logEl.scrollHeight;
  }
  function log(m, c) { return bg({ type: "log", m: (WORKS && WORKER ? `[${SITE === "usps" ? "USPS tab" : SITE === "t17" ? "AfterShip tab" : "Tab"} ${WORKER}] ` : "") + m, c }); }

  // ---------------- panel ----------------
  let panel, logEl;
  const $ = (sel) => panel.querySelector(sel);
  // Track123 tabs: no big panel any more (it lives in Chrome's side panel) - just a small badge while the tab works
  function buildChip() {
    panel = document.createElement("div");
    panel.id = "sctrk-bot";
    panel.innerHTML = `<style>
      #sctrk-bot .cd{position:fixed;right:16px;bottom:16px;z-index:2147483647;display:flex;align-items:center;gap:8px;max-width:360px;
        background:#011842;color:#fff;font:600 12.5px "Segoe UI",system-ui,sans-serif;padding:7px 12px 7px 8px;border-radius:999px;
        box-shadow:0 8px 22px rgba(1,24,66,.3);border:2px solid #FCBE08;line-height:1.3}
      #sctrk-bot .cd img{width:22px;height:22px;border-radius:6px;flex:none}
      #sctrk-bot .uw{position:fixed;right:16px;bottom:16px;z-index:2147483647;display:flex;flex-direction:column;align-items:flex-end;gap:6px;max-width:380px;font:600 12.5px "Segoe UI",system-ui,sans-serif}
      #sctrk-bot .uw button{display:flex;align-items:center;gap:8px;background:#FCBE08;color:#011842;border:2px solid #011842;border-radius:999px;padding:7px 14px 7px 8px;font:700 13px "Segoe UI",system-ui,sans-serif;cursor:pointer;box-shadow:0 8px 22px rgba(1,24,66,.3)}
      #sctrk-bot .uw button:disabled{opacity:.6;cursor:default}
      #sctrk-bot .uw button img{width:22px;height:22px;border-radius:6px}
      #sctrk-bot .uw .msg{background:#fff;color:#0F172A;border:1px solid #E2E8F0;border-radius:10px;padding:7px 10px;box-shadow:0 6px 18px rgba(1,24,66,.18);font-weight:500;line-height:1.35;white-space:pre-wrap}
      </style><div class="uw" data-a="uw" style="display:none"><div class="msg" data-a="uwmsg" style="display:none"></div>
      <button data-a="uwbtn" title="Writes the status of every tracking number on this usps.com page into the matching rows of your Google Sheet"><img alt="" src="${chrome.runtime.getURL("icon48.png")}"><span data-a="uwt">Write to sheet</span></button></div>
      <div class="cd" data-a="cd" style="display:none" title="ShipCube Tracking Bot - click the bot icon in Chrome's toolbar to open the panel">
      <img alt="" src="${chrome.runtime.getURL("icon48.png")}"><span data-a="cdt"></span></div>`;
    (document.body || document.documentElement).appendChild(panel);
  }
  function buildPanel() {
    panel = document.createElement("div");
    panel.id = "sctrk-bot";
    panel.innerHTML = `
      <style>
        #sctrk-bot{--navy:#011842;--navy2:#0A2A5E;--gold:#FCBE08;--gold2:#E5AB00;--ink:#0F172A;--mute:#64748B;--line:#E2E8F0;--soft:#F4F6FA;
          position:fixed;right:18px;bottom:18px;z-index:2147483647;width:340px;
          font:13px "Segoe UI",system-ui,sans-serif;background:#fff;color:var(--ink);border-radius:14px;
          box-shadow:0 12px 32px rgba(1,24,66,.28);border:1px solid var(--line);overflow:hidden;text-align:left;line-height:1.35;letter-spacing:normal}
        #sctrk-bot *{box-sizing:border-box}
        #sctrk-bot a[data-wtab]{color:inherit;text-decoration:underline dotted;cursor:pointer}#sctrk-bot a[data-wtab]:hover{color:var(--navy);text-decoration:underline}
        #sctrk-bot a[data-goto]{color:inherit;text-decoration:underline dotted;cursor:pointer}
        #sctrk-bot a[data-goto]:hover{color:var(--navy);text-decoration:underline}
        #sctrk-bot .hd{display:flex;align-items:center;gap:10px;padding:8px 14px 8px 12px;background:var(--navy);color:#fff;font-weight:700;letter-spacing:.2px;cursor:default}
        #sctrk-bot .hd img{width:30px;height:30px;border-radius:7px}
        #sctrk-bot .hd .ttl{display:flex;flex-direction:column;line-height:1.15}
        #sctrk-bot .hd .ttl small{font-weight:400;color:var(--gold);font-size:11px}
        #sctrk-bot .hd .gear{margin-left:auto;cursor:pointer;color:var(--gold);font-weight:600;white-space:nowrap}
        #sctrk-bot .hd .x{margin-left:10px;cursor:pointer;opacity:.8;flex:none;padding:0 4px;font-size:15px;line-height:1}
        #sctrk-bot .steps{display:flex;flex-wrap:wrap;gap:4px;padding:8px 12px;background:var(--navy2)}
        #sctrk-bot .st{font-size:11px;padding:2px 7px;border-radius:999px;background:rgba(255,255,255,.12);color:#CBD5E1}
        #sctrk-bot .st.done{background:var(--gold);color:var(--navy);font-weight:700}
        #sctrk-bot .st.wait{background:rgba(252,190,8,.18);color:var(--gold)}
        #sctrk-bot .st.bad{background:#FEE2E2;color:#B91C1C}
        #sctrk-bot .bd{padding:10px 12px;max-height:calc(100vh - 150px);overflow:auto}
        #sctrk-bot .log{max-height:150px;min-height:60px;overflow:auto;font:12px Consolas,monospace;background:var(--soft);border-radius:8px;padding:8px;margin:8px 0;white-space:pre-wrap;border:1px solid var(--line)}
        #sctrk-bot .ok{color:#047857}#sctrk-bot .warn{color:#B45309}#sctrk-bot .bad{color:#DC2626}#sctrk-bot .muted{color:var(--mute)}
        #sctrk-bot button{font:600 12.5px "Segoe UI",sans-serif;border-radius:8px;padding:6px 11px;cursor:pointer;border:1px solid var(--line);background:#fff;color:var(--navy);line-height:1.2}
        #sctrk-bot button:hover{border-color:var(--navy)}
        #sctrk-bot button.p{background:var(--gold);color:var(--navy);border-color:var(--gold)}
        #sctrk-bot button.p:hover{background:var(--gold2)}
        #sctrk-bot button:disabled{opacity:.5;cursor:default}
        #sctrk-bot .row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
        #sctrk-bot .dbox{position:relative;display:flex;flex:1;min-width:0;align-items:center}
        #sctrk-bot .dbox input[type=text]{flex:1;min-width:0;width:100%;padding-right:28px;letter-spacing:.3px}
        #sctrk-bot .dbox input[type=text].bad{color:#DC2626;border-color:#DC2626}
        #sctrk-bot .dbox .dpk{position:absolute;right:3px;border:0;background:transparent;padding:2px 4px;cursor:pointer;font-size:13px;line-height:1}
        #sctrk-bot .dbox input[type=date]{position:absolute;right:0;bottom:0;width:1px;height:1px;opacity:0;pointer-events:none;border:0;padding:0}
        #sctrk-bot label{display:flex;gap:6px;align-items:center;cursor:pointer;margin:0;font-weight:400}
        #sctrk-bot input[type=checkbox]{accent-color:var(--navy);margin:0}
        #sctrk-bot input:not([type=checkbox]),#sctrk-bot select{font:12px "Segoe UI",sans-serif;padding:4px 6px;border:1px solid var(--line);border-radius:6px;background:#fff;color:var(--ink);height:auto}
        #sctrk-bot.min .bd,#sctrk-bot.min .steps{display:none}
        #sctrk-bot .seg{display:flex;border:1px solid var(--line);border-radius:9px;overflow:hidden}
        #sctrk-bot .seg button{border:0;border-radius:0;padding:6px 14px;background:#fff}
        #sctrk-bot .seg button.on{background:var(--navy);color:#fff}
        #sctrk-bot .lbl{font-size:11px;color:var(--mute);font-weight:600;text-transform:uppercase;letter-spacing:.4px}
        #sctrk-bot .range input{width:70px;text-align:center;font-weight:600}
        #sctrk-bot .dir{font-size:12px;color:var(--navy2);font-weight:600}
        #sctrk-bot button.rev.on{background:#16A34A;color:#fff;border-color:#16A34A}
        #sctrk-bot button.rev.on:hover{background:#15803D}
        #sctrk-bot .file{font-size:11.5px;color:var(--mute);margin-top:6px}
        #sctrk-bot .file b{color:var(--navy)}
        #sctrk-bot .probs{border:1px solid #F59E0B;background:#FFFBEB;border-radius:8px;padding:8px;margin-top:8px;font-size:12px;color:#78350F}
        #sctrk-bot .probs .pl{max-height:170px;overflow:auto;margin-top:6px;font:11.5px Consolas,monospace;white-space:pre;background:#fff;border:1px solid #FDE68A;border-radius:6px;padding:6px;color:#0F172A}
        #sctrk-bot .probs button{padding:2px 8px;font-size:12px}
        #sctrk-bot .stats{display:grid;grid-template-columns:repeat(5,1fr);gap:5px;margin-top:8px}
        #sctrk-bot .stats div{background:var(--soft);border:1px solid var(--line);border-radius:8px;padding:5px 4px;text-align:center}
        #sctrk-bot .stats b{display:block;font-size:15px;color:var(--navy)}
        #sctrk-bot .stats span{font-size:10.5px;color:var(--mute)}
        #sctrk-bot .stats .c b{color:#2563EB}#sctrk-bot .stats .d b{color:#047857}#sctrk-bot .stats .n b{color:#B45309}#sctrk-bot .stats .f b{color:#DC2626}
        #sctrk-bot .cur{margin-top:8px;font-size:12px;color:var(--mute)}
        #sctrk-bot .cur b{color:var(--navy)}
        #sctrk-bot .alert{margin-top:8px;background:#FEF3C7;border:1px solid #FCD34D;color:#92400E;border-radius:8px;padding:6px 8px;font-size:12px;font-weight:600}
        #sctrk-bot .alert button{margin-top:4px;padding:3px 9px}
        #sctrk-bot .cd{display:flex;align-items:center;gap:8px;justify-content:space-between;background:var(--gold);color:var(--navy);font-weight:700;border-radius:8px;padding:6px 8px;margin-top:8px}
        #sctrk-bot .cd button{background:var(--navy);color:#fff;border-color:var(--navy);padding:3px 9px}
        #sctrk-bot .foot{font-size:11px;color:var(--mute);text-align:center}
        #sctrk-bot .sett{position:fixed;bottom:18px;width:420px;max-height:calc(100vh - 36px);overflow:auto;border:1px solid var(--line);border-radius:12px;padding:12px;
          box-shadow:0 12px 32px rgba(1,24,66,.28);background:#fff;z-index:2147483647}
        #sctrk-bot .sett .tabs button{padding:4px 9px;font-size:12px}
        #sctrk-bot .sett .f{margin-top:8px}
        #sctrk-bot .sett .f > div:first-child{font-weight:600;margin-bottom:3px;color:var(--navy)}
        #sctrk-bot .sett .f input:not([type=checkbox]),#sctrk-bot .sett .f select{width:100%}
        #sctrk-bot .sett .hint{font-size:11px;color:var(--mute);margin-top:3px}
        #sctrk-bot .sett .grid2{display:grid;grid-template-columns:1fr 1fr;gap:6px 10px}
        #sctrk-bot.side{position:relative;right:auto;bottom:auto;width:auto;min-height:100vh;border:0;border-radius:0;box-shadow:none}
        #sctrk-bot.side .bd{max-height:none;overflow:visible}
        #sctrk-bot.side .log{max-height:260px}
        #sctrk-bot.side [data-a="min"]{display:none}
        #sctrk-bot.side .sett{position:fixed;top:0;left:0;right:0!important;bottom:0!important;width:auto!important;max-height:none;min-height:0;overflow:auto;box-sizing:border-box;border-radius:0;box-shadow:none;border:0}
        #sctrk-bot .sett .card{border:1px solid var(--line);border-left:3px solid var(--gold);border-radius:8px;padding:8px;margin-top:8px;background:var(--soft)}
        #sctrk-bot .hd .thm{margin-left:10px;cursor:pointer;color:var(--gold);font-size:15px;line-height:1}
        /* ---- dark mode ---- */
        #sctrk-bot.dark{--ink:#E5E9F2;--mute:#94A3B8;--line:#2B3A55;--soft:#15213A;background:#0D1729;color:var(--ink);color-scheme:dark;box-shadow:0 12px 32px rgba(0,0,0,.6)}
        #sctrk-bot.dark .hd{background:#06102A}#sctrk-bot.dark .steps{background:#0A1A3D}
        #sctrk-bot.dark button{background:#15213A;color:#DCE6FA;border-color:var(--line)}
        #sctrk-bot.dark button:hover{border-color:var(--gold)}
        #sctrk-bot.dark button.p{background:var(--gold);color:var(--navy);border-color:var(--gold)}
        #sctrk-bot.dark button.p:hover{background:var(--gold2)}
        #sctrk-bot.dark button.rev.on{background:#16A34A;color:#fff;border-color:#16A34A}
        #sctrk-bot.dark .cd button{background:var(--navy);color:#fff;border-color:var(--navy)}
        #sctrk-bot.dark input:not([type=checkbox]),#sctrk-bot.dark select,#sctrk-bot.dark textarea{background:#0F1B30;color:var(--ink);border:1px solid var(--line)}
        #sctrk-bot.dark .seg button{background:#15213A}#sctrk-bot.dark .seg button.on{background:var(--gold);color:var(--navy)}
        #sctrk-bot.dark .stats b,#sctrk-bot.dark .cur b,#sctrk-bot.dark .file b,#sctrk-bot.dark .sett .f > div:first-child,#sctrk-bot.dark .dir{color:#DCE6FA}
        #sctrk-bot.dark a[data-goto]:hover,#sctrk-bot.dark a[data-wtab]:hover{color:var(--gold)}
        #sctrk-bot.dark .ok,#sctrk-bot.dark .stats .d b{color:#34D399}
        #sctrk-bot.dark .warn,#sctrk-bot.dark .stats .n b{color:#FBBF24}
        #sctrk-bot.dark .bad,#sctrk-bot.dark .stats .f b{color:#F87171}
        #sctrk-bot.dark .st.bad{background:#4C1414;color:#FCA5A5}
        #sctrk-bot.dark .sett{background:#0D1729;border-color:var(--line)}
        #sctrk-bot.dark .sett .card{background:#15213A}
        #sctrk-bot.dark .probs{background:#2A2110;border-color:#B45309;color:#FCD34D}
        #sctrk-bot.dark .probs .pl{background:#0F1B30;color:var(--ink);border-color:#78350F}
        #sctrk-bot.dark .alert{background:#3A2A08;border-color:#B45309;color:#FCD34D}
        #sctrk-bot.dark code{background:#15213A;color:#FDE68A;border-radius:4px;padding:0 3px}

        /* ---- v2.46 look: cards, colour-coded buttons, progress ---- */
        #sctrk-bot{--blue:#2563EB;--green:#16A34A;--red:#DC2626;--amber:#F59E0B;--violet:#7C3AED;--teal:#0D9488}
        #sctrk-bot .sec{border:1px solid var(--line);border-radius:12px;padding:9px 11px;margin-top:9px;background:var(--soft)}
        #sctrk-bot .sec-t{font-weight:700;font-size:12px;color:var(--navy);margin-bottom:4px;letter-spacing:.2px}
        #sctrk-bot .opt>summary{cursor:pointer;font-weight:700;font-size:12px;color:var(--navy);list-style:none;user-select:none}
        #sctrk-bot .opt>summary::-webkit-details-marker{display:none}
        #sctrk-bot .opt>summary::after{content:"▾";float:right;opacity:.6}
        #sctrk-bot .opt[open]>summary::after{content:"▴"}
        #sctrk-bot .opt[open]>summary{margin-bottom:4px}
        #sctrk-bot .hd{background:linear-gradient(135deg,#011842,#0A2A5E)}
        #sctrk-bot .pill{margin-left:auto;font-size:10.5px;font-weight:700;padding:3px 9px;border-radius:999px;background:#475569;color:#fff;white-space:nowrap}
        #sctrk-bot .pill.run{background:var(--green);animation:sctrkPulse 1.6s ease-in-out infinite}
        #sctrk-bot .pill.paused{background:var(--amber);color:#1F2937}
        #sctrk-bot .pill.done{background:var(--blue)}
        @keyframes sctrkPulse{50%{opacity:.65}}
        #sctrk-bot .hd .gear{margin-left:8px;background:var(--gold);color:var(--navy);padding:3px 10px;border-radius:999px;font-size:12px}
        #sctrk-bot .hd .gear:hover{background:var(--gold2)}
        #sctrk-bot button{transition:background .15s,border-color .15s,transform .05s}
        #sctrk-bot button:active:not(:disabled){transform:translateY(1px)}
        #sctrk-bot input:focus,#sctrk-bot select:focus,#sctrk-bot textarea:focus{outline:2px solid #93C5FD;outline-offset:0}
        #sctrk-bot .actions{display:flex;gap:6px}
        #sctrk-bot .actions button{flex:1 1 auto;padding:8px 10px;font-size:13px;border-radius:10px}
        #sctrk-bot .actions [data-a="start"]{flex:2 1 auto}
        #sctrk-bot button[data-a="start"]{background:var(--green);color:#fff;border-color:var(--green)}
        #sctrk-bot button[data-a="start"]:hover:not(:disabled){background:#15803D;border-color:#15803D}
        #sctrk-bot button[data-a="pause"]{background:var(--amber);color:#1F2937;border-color:var(--amber)}
        #sctrk-bot button[data-a="pause"]:hover:not(:disabled){background:#D97706;border-color:#D97706}
        #sctrk-bot button[data-a="stop"]{background:var(--red);color:#fff;border-color:var(--red)}
        #sctrk-bot button[data-a="stop"]:hover:not(:disabled){background:#B91C1C;border-color:#B91C1C}
        #sctrk-bot button[data-a="restart"]{background:#DBEAFE;color:#1D4ED8;border-color:#BFDBFE}
        #sctrk-bot button[data-a="restart"]:hover:not(:disabled){background:#BFDBFE}
        #sctrk-bot.dark button[data-a="restart"]{background:#1E3A8A;color:#DBEAFE;border-color:#1D4ED8}
        #sctrk-bot button[data-a="uwbtn"]{background:var(--violet);color:#fff;border-color:var(--violet);width:100%;padding:8px}
        #sctrk-bot button[data-a="uwbtn"]:hover:not(:disabled){background:#6D28D9;border-color:#6D28D9}
        #sctrk-bot button[data-a="rapply"],#sctrk-bot button[data-a="rclear"],#sctrk-bot button[data-a="tabrefresh"],#sctrk-bot button[data-a="usesel"]{background:#DBEAFE;color:#1D4ED8;border-color:#BFDBFE}
        #sctrk-bot.dark button[data-a="rapply"],#sctrk-bot.dark button[data-a="rclear"],#sctrk-bot.dark button[data-a="tabrefresh"],#sctrk-bot.dark button[data-a="usesel"]{background:#1E3A8A;color:#DBEAFE;border-color:#1D4ED8}
        #sctrk-bot button.rev{background:#E2E8F0;color:#334155}
        #sctrk-bot.dark button.rev{background:#223152;color:#CBD5E1}
        #sctrk-bot button.rev.on{background:var(--green);color:#fff;border-color:var(--green)}
        #sctrk-bot .seg{background:#fff;border-radius:10px}
        #sctrk-bot.dark .seg{background:#0F1B30}
        #sctrk-bot .seg button{font-weight:600}
        #sctrk-bot .seg button[data-what].on{background:var(--blue);color:#fff}
        #sctrk-bot .seg button[data-site].on{background:var(--teal);color:#fff}
        #sctrk-bot .seg.mode button{flex:1;padding:8px 10px;font-size:13px}
        #sctrk-bot .seg button[data-mode].on{background:var(--blue);color:#fff}
        #sctrk-bot .seg button[data-usps="on"].on{background:var(--teal);color:#fff}
        #sctrk-bot .seg button[data-usps="off"].on{background:#DC2626;color:#fff}
        #sctrk-bot .seg button[data-usps="only"].on{background:#7C3AED;color:#fff}
        #sctrk-bot .pages{display:flex;gap:4px;padding:6px 10px 0;background:var(--navy2)}
        #sctrk-bot .pages button{flex:1;font-size:12px;font-weight:600;padding:6px 4px;border-radius:8px 8px 0 0;border:1px solid rgba(255,255,255,.3);border-bottom:0;background:rgba(255,255,255,.12) !important;color:#fff !important;cursor:pointer}
        #sctrk-bot .pages button.on{background:#fff !important;color:#0B1F3A !important}
        #sctrk-bot .pages button.on{background:#fff;color:#0B1F3A}
        #sctrk-bot .pages i{font-style:normal;color:#22C55E}
        #sctrk-bot .seg button[data-usps]{white-space:nowrap;padding-left:4px;padding-right:4px}
        #sctrk-bot .msel summary{cursor:pointer;list-style:none;padding:4px 6px;border:1px solid var(--line);border-radius:6px;user-select:none}
        #sctrk-bot .msel summary::-webkit-details-marker{display:none}
        #sctrk-bot .msel .mselbox{display:grid;grid-template-columns:1fr 1fr;gap:4px 10px;margin-top:4px;padding:6px 8px;border:1px solid var(--line);border-radius:6px}
        #sctrk-bot.dark .seg button[data-mode].on{background:var(--blue);color:#fff}
        #sctrk-bot.dark .seg button[data-what].on{background:var(--blue);color:#fff}
        #sctrk-bot.dark .seg button[data-site].on{background:var(--teal);color:#fff}
        #sctrk-bot .seg button:not(.on):hover:not(:disabled){background:#EEF2FF}
        #sctrk-bot.dark .seg button:not(.on):hover:not(:disabled){background:#1B2A4A}
        #sctrk-bot .stats div{border-top:3px solid var(--blue);border-radius:10px;padding:7px 4px}
        #sctrk-bot .stats .d{border-top-color:var(--green)}#sctrk-bot .stats .n{border-top-color:var(--amber)}#sctrk-bot .stats .f{border-top-color:var(--red)}
        #sctrk-bot .stats b{font-size:17px}
        #sctrk-bot .pbar{height:8px;background:var(--line);border-radius:999px;overflow:hidden;margin-top:6px}
        #sctrk-bot .pbar i{display:block;height:100%;width:0;background:linear-gradient(90deg,var(--blue),var(--green));border-radius:999px;transition:width .5s}
        #sctrk-bot .hd{gap:8px}
        #sctrk-bot .hd .ttl{flex:1 1 0;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
        #sctrk-bot .hd .ttl small{display:block;overflow:hidden;text-overflow:ellipsis}
        #sctrk-bot .pill{margin-left:0;font-size:11px;padding:2px 9px;flex:none}
        #sctrk-bot .hd .gear{margin-left:0;flex:none;padding:3px 9px}
        #sctrk-bot .hd .thm,#sctrk-bot .hd .x{margin-left:2px;flex:none}
        #sctrk-bot.dark button[data-a="start"]{background:var(--green);color:#fff;border-color:var(--green)}
        #sctrk-bot.dark button[data-a="start"]:hover:not(:disabled){background:#15803D;border-color:#15803D}
        #sctrk-bot.dark button[data-a="pause"]{background:var(--amber);color:#1F2937;border-color:var(--amber)}
        #sctrk-bot.dark button[data-a="stop"]{background:var(--red);color:#fff;border-color:var(--red)}
        #sctrk-bot.dark button[data-a="uwbtn"]{background:var(--violet);color:#fff;border-color:var(--violet)}
        #sctrk-bot.dark .sett button[data-s="save"]{background:var(--green);color:#fff;border-color:var(--green)}
        #sctrk-bot .opt label select{flex:1;min-width:0;max-width:100%}
        #sctrk-bot .opt label input[type=checkbox]{flex:none}
        #sctrk-bot .sett button[data-s="save"]{background:var(--green);color:#fff;border-color:var(--green)}
        #sctrk-bot .sett button[data-s="save"]:hover:not(:disabled){background:#15803D}
        #sctrk-bot .sett button[data-s="test"]{background:#DBEAFE;color:#1D4ED8;border-color:#BFDBFE}
        #sctrk-bot.dark .sett button[data-s="test"]{background:#1E3A8A;color:#DBEAFE;border-color:#1D4ED8}
        #sctrk-bot.dark .sec-t,#sctrk-bot.dark .opt>summary{color:#DCE6FA}
        #sctrk-bot.dark .sec{background:#111E36}

        /* ---- v3.8.2: our own ShipCube look again (navy + gold); styles for the newer parts (status list with counts, chips) ---- */
        #sctrk-bot .msel summary{display:flex;align-items:center;gap:6px;padding:6px 8px;background:#fff;border-radius:8px}
        #sctrk-bot .msel summary [data-a="nsts"]{font-weight:600}
        #sctrk-bot .msel summary::after{content:"▾";color:var(--mute);margin-left:auto}
        #sctrk-bot .msel .mselbox{display:block;padding:4px 0;border-radius:8px;max-height:340px;overflow:auto;background:#fff}
        #sctrk-bot .nstn{color:var(--navy);font-weight:700}
        #sctrk-bot .sthead{display:flex;justify-content:space-between;padding:4px 10px 6px;font-size:11px;color:var(--mute);font-weight:700;text-transform:uppercase;letter-spacing:.3px;border-bottom:1px solid var(--line)}
        #sctrk-bot .sthead a{cursor:pointer;color:var(--navy2);margin-left:4px;text-decoration:none}
        #sctrk-bot label.stopt{display:flex;align-items:center;gap:8px;padding:6px 10px;margin:0;border-bottom:1px solid var(--line);cursor:pointer}
        #sctrk-bot label.stopt:hover,#sctrk-bot label.stopt:has(input:checked){background:#FFF8E1}
        #sctrk-bot label.stopt .nm{flex:1;min-width:0}
        #sctrk-bot .cnt{min-width:42px;text-align:center;font-size:12px;font-weight:700;padding:2px 8px;border-radius:999px;background:#E6ECF7;color:var(--navy);font-variant-numeric:tabular-nums}
        #sctrk-bot .cnt.zero{background:#F1F5F9;color:#94A3B8}
        #sctrk-bot .stfoot{display:flex;justify-content:space-between;align-items:center;gap:6px;padding:8px 10px 4px;font-size:11.5px;flex-wrap:wrap}
        #sctrk-bot .chip{display:inline-flex;align-items:center;gap:4px;font-size:12px;padding:2px 8px;border-radius:999px;margin:0 4px 4px 0;border:1px solid transparent}
        #sctrk-bot .chip.g{background:#DCFCE7;color:#166534}#sctrk-bot .chip.b{background:#DBEAFE;color:#1E40AF}#sctrk-bot .chip.y{background:#FEF3C7;color:#92400E}
        #sctrk-bot .chip.t{background:#CCFBF1;color:#115E59}#sctrk-bot .chip.r{background:#FEE2E2;color:#991B1B}#sctrk-bot .chip.n{background:#E5E7EB;color:#374151}#sctrk-bot .chip.o{background:#EDE9FE;color:#5B21B6}
        #sctrk-bot .dot{display:inline-block;width:9px;height:9px;border-radius:50%;flex:none;vertical-align:0}
        #sctrk-bot .dot.g{background:#16A34A}#sctrk-bot .dot.b{background:#3B82F6}#sctrk-bot .dot.y{background:#F59E0B}#sctrk-bot .dot.t{background:#14B8A6}
        #sctrk-bot .dot.r{background:#EF4444}#sctrk-bot .dot.n{background:#9CA3AF}#sctrk-bot .dot.o{background:#8B5CF6}
        #sctrk-bot .stbreak{margin-top:10px}
        #sctrk-bot .stcount{margin-top:8px;font-size:12.5px}
        #sctrk-bot .stcount table{width:100%;border-collapse:collapse}
        #sctrk-bot .stcount td{padding:3px 4px;border-bottom:1px solid var(--line)}
        #sctrk-bot .stcount td:last-child{text-align:right;font-weight:700;font-variant-numeric:tabular-nums}
        #sctrk-bot.dark .msel summary,#sctrk-bot.dark .msel .mselbox{background:#0F1B30}
        #sctrk-bot.dark label.stopt:hover,#sctrk-bot.dark label.stopt:has(input:checked){background:#1B2A4A}
        #sctrk-bot.dark .cnt{background:#1E3A8A;color:#DBEAFE}#sctrk-bot.dark .cnt.zero{background:#1E293B;color:#64748B}
        #sctrk-bot.dark .nstn,#sctrk-bot.dark .sthead a{color:var(--gold)}
        #sctrk-bot.dark .chip{filter:saturate(.8) brightness(.95)}
      </style>
      <div class="hd"><img alt="" src="${chrome.runtime.getURL("icon48.png")}"><div class="ttl">ShipCube Tracking Bot<small>v${VERSION} · ${BOTID === "u" ? "USPS bot · usps.com → Google Sheet" : SITE === "side" ? "Track123 + AfterShip → Google Sheet" : SITE === "sheet" ? "Sheet → Track123" : WORKER ? "Track123 tab " + WORKER : "Track123 → Sheet"}</small></div>
        <span class="gear" data-a="settings" title="Settings">⚙ Settings</span><span class="thm" data-a="theme" title="Theme">◐</span><span class="x" data-a="min" title="minimize">▁</span></div>
      ${SITE === "side" ? `<div class="pages"><button data-page="m" class="${BOTID === "m" ? "on" : ""}">Track123 + AfterShip <i data-a="pgm"></i></button><button data-page="u" class="${BOTID === "u" ? "on" : ""}">USPS (usps.com) <i data-a="pgu"></i></button></div>` : ""}
      <div class="steps"><span class="pill idle" data-a="pill">Ready</span><span class="st" data-step="pick">1 Read sheet</span><span class="st" data-step="track">2 Tracking</span><span class="st" data-step="write">3 Saving</span><span class="st" data-step="done">4 Done</span></div>
      <div class="bd">
        <div data-a="scriptbar" style="display:none;margin-bottom:8px;font-size:12px"></div>
        <div class="sec"><div class="row" style="gap:10px"><span class="lbl" style="margin:0">Mode</span>
          <div class="seg mode" style="flex:1" title="Normal = the rows and checks you choose below, one run. 24/7 = runs all day by itself: the whole sheet in rounds (every row once per round, Delivered skipped), new rows at the bottom picked up within ~5 min, Track123 and usps.com at the same time.">
            <button data-mode="normal">Normal</button><button data-mode="nonstop">24/7</button></div></div>
          <div class="row" data-a="nsrow" style="display:none;margin-top:8px;gap:10px;flex-wrap:wrap">
            <label style="font-size:12px" title="Two PCs on the same sheet: set one to PC 1 of 2 and the other to PC 2 of 2. Each takes every other row, so they never track the same row - new rows are shared out the same way.">This PC
              <select data-a="pcsel" style="font-weight:600"><option value="1/1">Only PC</option><option value="1/2">PC 1 of 2</option><option value="2/2">PC 2 of 2</option><option value="1/3">PC 1 of 3</option><option value="2/3">PC 2 of 3</option><option value="3/3">PC 3 of 3</option><option value="1/4">PC 1 of 4</option><option value="2/4">PC 2 of 4</option><option value="3/4">PC 3 of 4</option><option value="4/4">PC 4 of 4</option></select></label>
            <label style="font-size:12px;display:flex;align-items:center;gap:6px" title="Tick it to rest between rounds. Untick = the next round starts straight away. New rows are still picked up during a break. You can change it during a run."><input type="checkbox" data-a="nsbreakon"> Break between rounds
              <select data-a="nsbreak" style="font-weight:600"><option value="2">2 min</option><option value="5">5 min</option><option value="10">10 min</option><option value="15">15 min</option><option value="30">30 min</option><option value="60">1 hour</option></select></label>
            <label style="font-size:12px;display:flex;align-items:center;gap:6px" title="For a very big sheet (200k+ rows): the bot reads and tracks 100,000 rows that need a check at a time (rows that are already Delivered or filtered out don't count - it reads on down the sheet until it has 100,000), then the next 100,000, and so on. Lighter on memory, quicker to start. A round = all the parts. Change it only while the bot is stopped."><input type="checkbox" data-a="nsparts"> Work in parts of 100,000 rows to check</label>
            <label style="font-size:12px;display:flex;align-items:center;gap:6px" title="Run only at the clock times you set (for example US morning and US night): one full pass each time, then the tabs close. Fewer hours on Track123 and usps.com = less chance of a block. Tick it to show the timer settings."><input type="checkbox" data-a="tmtick"> Timed runs (set clock times)</label>
          </div>
          <div data-a="tmrow" style="display:none;margin-top:8px">
            <div class="row" style="gap:10px;flex-wrap:wrap;align-items:center">
              <label style="font-size:12px" title="The clock the start times below are read in. US Eastern = New York time. This PC = the clock of this computer.">Clock
                <select data-a="tmtz" style="font-weight:600"><option value="America/New_York">US Eastern (New York)</option><option value="America/Chicago">US Central</option><option value="America/Denver">US Mountain</option><option value="America/Los_Angeles">US Pacific</option><option value="Asia/Kolkata">India (IST)</option><option value="local">This PC's clock</option></select></label>
              <label style="font-size:12px" title="A safety limit: if a timed run is still going after this long, it is stopped (the rest is done at the next start). No limit = it runs until the whole pass is finished.">Stop after
                <select data-a="tmmax" style="font-weight:600"><option value="0">No limit</option><option value="2">2 hours</option><option value="3">3 hours</option><option value="4">4 hours</option><option value="6">6 hours</option><option value="8">8 hours</option><option value="12">12 hours</option></select></label></div>
            <div class="row" style="gap:6px;margin-top:6px;flex-wrap:wrap;align-items:center"><span class="lbl" style="margin:0">Start at</span>
              <input type="time" data-tm="0" style="width:96px"><input type="time" data-tm="1" style="width:96px"><input type="time" data-tm="2" style="width:96px"></div>
            <div class="row" style="margin-top:6px;gap:8px"><button class="p" data-a="tmon">⏱ Turn timer on</button><button data-a="tmoff">Turn timer off</button></div>
            <div class="muted" data-a="tmout" style="font-size:11.5px;margin-top:4px"></div></div>
          <div class="row" data-a="usrow" style="display:none;margin-top:8px;gap:10px"><span class="lbl" style="margin:0">Sites</span>
            <div class="seg" style="flex:1" title="Off = USPS rows are tracked on Track123 only (no usps.com tabs). You can switch it during a run: Off sends the USPS rows still waiting to Track123 and closes the usps.com tabs; On starts usps.com again."><button data-usps="on" style="flex:1" title="Both: Track123 and usps.com work together (USPS rows on usps.com, the rest on Track123)">Both</button><button data-usps="off" style="flex:1" title="Track123 only: no usps.com tabs - USPS rows are left for a USPS run">Track123 only</button><button data-usps="only" style="flex:1" title="USPS only: just the USPS rows on usps.com - no Track123, no 17track, other carriers are left as they are. Choose it while the bot is stopped.">USPS only</button></div></div>
          <div class="muted" data-a="nshint" style="display:none;font-size:11.5px;margin-top:6px">🔁 Round after round. Every row once per round (Delivered skipped); new rows at the bottom are picked up within 5 min; Track123 and usps.com work at the same time. Use From / To below to limit the rows (empty = whole sheet). Check and Sites aren't used.</div></div>
        <div class="sec"><div class="sec-t">⚡ Speed</div>
        <div class="row" style="justify-content:space-between">
          <label title="How many Track123 tabs work at the same time. More tabs = faster, but Track123 shows its security check more often." style="font-size:12px">Track123 speed
            <select data-a="tabsel" style="font-weight:600"><option value="1">1×</option><option value="2">2×</option><option value="4">4×</option><option value="6">6×</option><option value="8">8×</option><option value="10">10×</option></select></label>
        </div>
        <div class="muted" data-a="modehint" style="font-size:11.5px;margin-top:4px"></div></div>
        <div class="sec"><div class="sec-t">📄 Sheet & rows</div>
        <div class="row" style="margin-top:8px;gap:6px"><span class="lbl" style="margin:0">Sheet</span><select data-a="sheetsel" style="flex:1;min-width:0" title="Which Google Sheet the bot works on. Add your sheets in ⚙ Settings > Google Sheet."></select></div>
        <div class="row" style="margin-top:6px;gap:6px"><span class="lbl" style="margin:0">Tab</span><select data-a="tabpick" style="flex:1;min-width:0" title="Which tab (sub-sheet) of the Google Sheet the bot works on. Auto = the tab you have open."><option value="">Auto (the open tab)</option></select><button data-a="tabrefresh" title="Reload the list of tabs" style="padding:4px 8px">↻</button></div>
        <div class="file" data-a="file"></div>
        <div data-a="rangebox"><div class="lbl" style="margin-top:10px">Sheet rows to check <span style="text-transform:none;font-weight:400">(row numbers on the left of the sheet, not Sr.no)</span></div>
        <div class="row range" style="margin-top:4px">
          From <input data-a="from" inputmode="numeric" title="Sheet row to start at. Empty = the first row (or the last row when Reverse is on).">
          to <input data-a="to" inputmode="numeric" title="Sheet row to finish at. Empty or 0 = keep going until there are no orders left.">
          <button data-a="rev" class="rev" title="Reverse: work from the bottom up. Green = on.">⇅ Reverse</button>
          ${SITE === "sheet" ? `<button data-a="usesel" title="Select rows in the sheet (e.g. click row 369, Shift+click row 869), then click this">Use selected rows</button>` : ""}
        </div>
        <div class="dir" data-a="dir" style="margin-top:4px"></div>
        <div class="row" data-a="rangerow" style="display:none;margin-top:5px;gap:6px"><button data-a="rapply" title="While the bot runs: use the rows in the boxes above from now on. The tabs keep working, rows already done are skipped.">↻ Apply new range</button><button data-a="rclear" title="While the bot runs: remove the range - the whole sheet, until no orders are left.">✕ Remove range</button></div></div>
        </div>
        <div class="sec" data-a="whatsec"><div class="sec-t">🌐 Websites</div>
        <div class="row" style="margin-top:8px;gap:6px"><span class="lbl" style="margin:0">Sites</span>
          <div class="seg" title="Both = one run does Track123 and usps.com together. To run two at once (e.g. in a second Chrome profile or on another PC), give one run 'Track123 only' and the other 'USPS only' - they never touch the same rows.">
            <button data-site="">Both</button><button data-site="track">Track123 only</button><button data-site="usps">USPS only</button></div></div>
        </div>
        <div class="sec opt">
        <label style="margin-top:3px;font-size:12px" title="The bot's Track123 / USPS tabs open in a separate Chrome window, so you can keep working in yours (other sheets, your own Track123 tabs). Minimise it if you like - just don't close it while the bot runs."><input type="checkbox" data-a="ownwin"> Bot tabs in their own window (keep working in yours)</label>
        <label style="margin-top:3px;font-size:12px" title="Off (fast): every number is auto-detected in row order; the ones Track123 can't find are checked again with the carrier from your Carrier column at the end. On: the sheet is done carrier by carrier, each with its carrier chosen (slower)."><input type="checkbox" data-a="cfirst"> Several carriers: choose the carrier first (slower)</label>
        <label data-a="histrow" style="margin-top:3px;font-size:12px" title="Normal mode: also write every status change into the Status History column, with the time. Off: Normal runs leave that column alone. 24/7 always writes it."><input type="checkbox" data-a="histn"> Write status history</label>
        </div>
        <div class="sec" data-a="filtsec"><div class="sec-t">🔎 Which rows to check</div>
          <div data-a="whatrow" style="margin-bottom:8px"><div class="fl">Run</div>
            <div class="seg" title="Which rows this run checks. All rows = every row except Delivered. These buttons just tick the right boxes in the Status list below.">
              <button data-what="all">All rows</button><button data-what="blank" title="Only rows whose Status cell is empty - fills the gaps">Only blank</button><button data-what="nf">Only “Not found”</button><button data-what="bnf" title="Rows with an empty Status plus the ones that say Not found">Blank + Not found</button></div></div>
          <div class="fl" data-a="stlbl">Status</div>
          <details data-a="nstd" class="msel"><summary title="Tick the statuses to check. Nothing ticked = every status except Delivered."><span data-a="nsts">All statuses (except Delivered)</span> <span class="nstn" data-a="nstn"></span></summary>
            <div class="mselbox"><div class="sthead"><span>Status</span><span>Orders <a data-a="stre" title="Count again">↻</a></span></div>
            ${ST_OPTS.map(([v, l]) => `<label class="stopt"><input type="checkbox" data-st="${v}"><i class="dot ${stCls(l)}"></i><span class="nm">${l}</span><b class="cnt" data-cnt="${v}">–</b></label>`).join("")}<div data-a="stdyn" style="display:contents"></div>
            <div class="stfoot"><span data-a="sttot" class="muted"></span><button class="sm" data-a="nstclr">Clear (check all statuses)</button></div></div></details>
          <div data-a="carsec">
          <div class="fl" style="margin-top:10px">Carrier</div>
          <details data-a="card" class="msel"><summary title="Check only the orders of these carriers (from the sheet's Carrier column). Tick one or more, or All carriers."><span data-a="carn" style="font-weight:600">All carriers</span></summary>
            <div class="mselbox"><label class="stopt"><input type="checkbox" data-carall><span class="nm"><b>All carriers</b></span></label>
            ${CAR_OPTS.map(([v, l, t]) => `<label class="stopt" title="${t}"><input type="checkbox" data-car="${v}"><span class="nm">${l}</span></label>`).join("")}</div></details>
          </div>
          <div data-a="datesec">
          <div class="fl" style="margin-top:10px">Date</div>
          <div class="row" style="gap:6px"><select data-a="dkind" style="flex:1" title="Check only rows whose date is between the two dates below">
            <option value="">Any date (no date filter)</option><option value="order">Order / Ship date column</option><option value="status">Status date (Date column)</option><option value="checked">Last checked (Checked On)</option></select></div>
          <div data-a="drow" style="display:none;margin-top:6px">
            <div class="row" style="gap:6px">From <span class="dbox"><input type="text" data-a="dfrom" placeholder="dd.mm.yy" maxlength="10" inputmode="numeric" spellcheck="false"><button class="dpk" data-pick="dfrom" title="Pick a date">📅</button><input type="date" data-pk="dfrom" tabindex="-1" aria-hidden="true"></span>
              to <span class="dbox"><input type="text" data-a="dto" placeholder="dd.mm.yy" maxlength="10" inputmode="numeric" spellcheck="false"><button class="dpk" data-pick="dto" title="Pick a date">📅</button><input type="date" data-pk="dto" tabindex="-1" aria-hidden="true"></span></div>
            <div class="row" style="gap:4px;margin-top:6px"><button class="sm" data-dq="0">Today</button><button class="sm" data-dq="1">Yesterday</button><button class="sm" data-dq="7">Last 7 days</button><button class="sm" data-dq="30">Last 30 days</button><button class="sm" data-dq="x">Clear</button></div></div>
          </div>
          <div class="row" style="margin-top:10px"><button data-a="stcount" title="Counts every status in the rows and dates you chose (needs sheet script v25)">Show all statuses in the sheet</button></div>
          <div data-a="stcountout" class="stcount"></div>
        </div>
        <div class="sec opt">
        <label style="margin-top:3px;font-size:12px" data-a="ubudrow" title="usps.com lookups per day on this PC. When it is reached, usps.com stops for the day and those USPS rows stay empty for an “Only blank” run tomorrow. 0 = no limit.">usps.com limit: <input data-a="ubudget" type="number" min="0" step="500" style="width:70px;padding:1px 4px;font-size:12px"> lookups per day (0 = no limit)</label>
        <label style="margin-top:3px;font-size:12px" data-a="upacerow" title="How long each USPS tab waits between two usps.com pages. Slower = usps.com blocks far less, so long runs finish. If usps.com still shows its blank page, the bot rests 2, 10, 20, then 30 min and carries on by itself.">usps.com speed: <select data-a="upace" style="padding:1px 4px;font-size:12px"><option value="normal">Fast · 4 tabs · 15-45 s between pages (blocks sooner)</option><option value="slow">Balanced · 2 tabs · 1-2 min between pages (recommended)</option><option value="steady">Careful · 1 tab · 2.5-5 min between pages (all-day runs)</option></select></label>
        </div>
        <div class="row actions" style="margin-top:12px">
          <button class="p" data-a="start">▶ Start</button><button data-a="pause" title="Pause: the tabs finish the batch they are on (it is written), then wait. ▶ Resume carries on.">⏸ Pause</button><button data-a="stop">■ Stop</button>
          <button data-a="restart" title="Forget the unfinished run and start again from the From row">↺ From the start</button>
        </div>
        <div style="margin-top:8px;padding-top:8px;border-top:1px dashed var(--line)">
          <button data-a="uwbtn" title="Numbers you tracked on usps.com yourself (up to 35 per page): reads every open usps.com tab and writes each number's status, latest event and date into the rows of the chosen sheet that have that number">✍ Write usps.com results to sheet</button>
          <div class="hint" data-a="uwout" style="font-size:12px;margin-top:4px">Track the leftover numbers on usps.com yourself, then press this.</div>
        </div>
        <div data-a="alert" class="alert" style="display:none"></div>
        <div data-a="cd" class="cd" style="display:none"><span data-a="cdt"></span></div>
        <div class="cur" data-a="cur"></div>
        <div class="pbar"><i data-a="pbar"></i></div>
        <div class="stats">
          <div><b data-a="sDone">0</b><span>Checked</span></div>
          <div class="d"><b data-a="sDel">0</b><span>Delivered</span></div>
          <div class="n"><b data-a="sNot">0</b><span>On the way</span></div>
          <div class="f"><b data-a="sNF">0</b><span>Not found</span></div>
          <div class="c" title="Rows whose status CHANGED in this run (the sheet said something else before)"><b data-a="sChg">0</b><span>Changed</span></div>
        </div>
        <div class="stbreak" data-a="stbreak"></div>
        <div class="probs" data-a="probs" style="display:none"></div>
        <div style="text-align:right;margin-top:6px"><button data-a="clearlog" title="Empty the log below (does not touch the run or the sheet)" style="padding:2px 9px;font-size:11.5px">🗑 Clear log</button></div>
        <div class="log"></div>
        <div class="foot">${SITE !== "track" ? "Start here - the Track123 tabs work in the background and the statuses appear in this sheet." : "Each tab takes the next free 100, tracks them and hands them in - all tabs at the same time."}</div>
      </div>`;
    if (SITE === "side") panel.classList.add("side");
    (document.body || document.documentElement).appendChild(panel);
    logEl = $(".log");
    $('[data-a="min"]').onclick = async () => { panel.classList.toggle("min"); const ui = await store.get(UI_KEY, {}); ui["min_" + SITE] = panel.classList.contains("min"); store.set(UI_KEY, ui); };
    $('[data-a="settings"]').onclick = openSettings;
    $('[data-a="theme"]').onclick = async () => {        // Auto (follows Windows / Chrome) → Dark → Light → Auto
      theme = ({ auto: "dark", dark: "light", light: "auto" })[theme] || "auto";
      applyTheme(); store.set("sctrk_theme", theme);
    };
    try { matchMedia("(prefers-color-scheme: dark)").addEventListener("change", applyTheme); } catch {}
    applyTheme();
    $('[data-a="tabsel"]').onchange = async (e) => {
      cfg.tabs = +e.target.value || 2; await saveCfg();
      if (job.running) await bg({ type: "setTabs", tabs: cfg.tabs });     // during a run: tabs are added / closed straight away
      render();
    };
    panel.querySelectorAll("[data-site]").forEach((b) => b.onclick = async () => { cfg.sites = b.dataset.site; if (cfg.sites === "usps") cfg.uspsSite = true; await saveCfg(); await bg({ type: "resetRun" }); render(); });
    panel.querySelectorAll("[data-what]").forEach((b) => b.onclick = async () => {      // presets of the Status list (v3.8.3: the 4 run buttons are back)
      const w = b.dataset.what;
      cfg.stSel = w === "blank" ? ["__blank"] : w === "nf" ? ["not found"] : w === "bnf" ? ["__blank", "not found"] : [];
      stSync(); await saveCfg(); await bg({ type: "resetRun" }); render(); });
    const rangeChanged = async () => {
      cfg.from = cleanRow($('[data-a="from"]').value); cfg.to = cleanRow($('[data-a="to"]').value);
      if (cfg.from && cfg.to) { cfg.reverse = +cfg.from > +cfg.to; cfg.revAuto = true; }     // 100 → 1 is reverse by itself
      else if (cfg.revAuto) { cfg.reverse = false; cfg.revAuto = false; }   // a box was emptied after a 100 → 1 range: back to top → bottom
      // (a Reverse you switched on yourself with the ⇅ button is never switched off by typing a From row)
      await saveCfg(); if (!job.running) await bg({ type: "resetRun" }); render();
    };
    // during a run: apply / remove the range - the bot re-reads the sheet, skips rows it already did, the tabs keep working
    const applyRange = async (clear) => {
      if (!job.running) return;
      if (clear) { $('[data-a="from"]').value = ""; $('[data-a="to"]').value = ""; cfg.reverse = false; }
      cfg.from = cleanRow($('[data-a="from"]').value); cfg.to = cleanRow($('[data-a="to"]').value);
      if (cfg.from && cfg.to) cfg.reverse = +cfg.from > +cfg.to;
      await saveCfg();
      const ns = !!job.nonstop, last = await store.get(ns ? ("sctrk_nsmsg" + SFX) : ("sctrk_lastStart" + SFX), null);
      if (!last || !last.req) { log("Can't change the range of this run - Stop it and press ▶ Start.", "warn"); return; }
      const nr = nsRange();
      const m = Object.assign({}, last, ns ? { type: undefined, from: nr.from, to: nr.to, dir: nr.dir, rangeText: nr.text, now: now(), resume: false, selfTab: null }
        : { type: undefined, from: cfg.from, to: cfg.to, dir: isReverse() ? -1 : 1, rangeText: describeRange(), now: now(), resume: false, selfTab: null });
      ["rapply", "rclear"].forEach((a) => { const x = $('[data-a="' + a + '"]'); if (x) x.disabled = true; });
      try {
        const r = await bg({ type: "changeRange", m });
        if (r && r.ok) { if (!ns) await store.set(("sctrk_lastStart" + SFX), Object.assign({}, m, { type: "startRun", savedAt: Date.now() })); log(`Range changed: ${ns ? nr.text : describeRange()}`, "ok"); }
        else log("Range not changed: " + ((r && r.error) || "no answer"), "warn");
      } finally { ["rapply", "rclear"].forEach((a) => { const x = $('[data-a="' + a + '"]'); if (x) x.disabled = false; }); }
    };
    $('[data-a="rapply"]').onclick = () => applyRange(false);
    $('[data-a="rclear"]').onclick = () => applyRange(true);
    $('[data-a="from"]').onchange = rangeChanged; $('[data-a="to"]').onchange = rangeChanged;
    $('[data-a="rev"]').onclick = async () => {
      const fi = $('[data-a="from"]'), ti = $('[data-a="to"]');
      if (cleanRow(fi.value) && cleanRow(ti.value)) { const f = fi.value; fi.value = ti.value; ti.value = f; await rangeChanged(); }
      else { cfg.reverse = !cfg.reverse; cfg.revAuto = false; await saveCfg(); if (!job.running) await bg({ type: "resetRun" }); render(); }
      log(`Reverse ${isReverse() ? "ON" : "OFF"}: ${describeRange()}`);
    };
    const us = $('[data-a="usesel"]');
    if (us) us.onclick = async () => {
      const rows = selectedRows();
      if (!rows) { log("Select the rows in the sheet first (click row 369, Shift+click row 869), then click “Use selected rows”.", "warn"); return; }
      const rv = !!cfg.reverse;
      $('[data-a="from"]').value = rv ? rows[1] : rows[0]; $('[data-a="to"]').value = rv ? rows[0] : rows[1];
      await rangeChanged();
      log(`Range set from your selection: ${describeRange()}`);
    };
    $('[data-a="tabpick"]').onchange = async (e) => {
      const base = chosenSheet0(), opt = e.target.selectedOptions[0];
      cfg.subTab = e.target.value; cfg.subTabFor = e.target.value ? base.sheetId : ""; cfg.subTabName = e.target.value && opt ? opt.textContent : "";
      await saveCfg(); await bg({ type: "resetRun" }); render();
      log(`Tab: ${e.target.value ? cfg.subTabName : "Auto (the open tab)"} - ${chosenSheet().sheetName || "sheet"}`);
    };
    $('[data-a="tabrefresh"]').onclick = async (e) => { e.target.textContent = "…"; await loadTabs(true); e.target.textContent = "↻"; };
    $('[data-a="sheetsel"]').onchange = async (e) => {
      cfg.sheetSel = e.target.value; await saveCfg(); await bg({ type: "resetRun" }); render();
      log(`Sheet: ${chosenSheet().sheetName || "this sheet"}`);
    };
    $('[data-a="upace"]').onchange = async (e) => { cfg.uspsPace = e.target.value; await saveCfg(); if (job.running) await bg({ type: "setUspsPace", pace: cfg.uspsPace }); render(); };
    $('[data-a="ubudget"]').onchange = async (e) => { const v = Math.max(0, Math.round(+e.target.value || 0)); cfg.uspsBudget = v; e.target.value = String(v); await saveCfg(); };
    $('[data-a="cfirst"]').onchange = async (e) => { cfg.carrierFirst = e.target.checked; await saveCfg(); await bg({ type: "resetRun" }); };
    $('[data-a="ownwin"]').onchange = async (e) => { cfg.ownWindow = e.target.checked; await saveCfg(); };
    $('[data-a="pcsel"]').onchange = async (e) => { cfg.pcSplit = e.target.value; await saveCfg(); };
    const nsBrk = () => (cfg.nsBreakOn ? (+cfg.nsBreak || 5) : 0);
    $('[data-a="nsbreak"]').onchange = async (e) => { cfg.nsBreak = +e.target.value || 5; await saveCfg(); if (job.running) await bg({ type: "setBreak", min: nsBrk() }); };
    const tmSave = async () => { cfg.tm = { tz: $('[data-a="tmtz"]').value, times: [0, 1, 2].map((i) => $(`[data-tm="${i}"]`).value || ""), maxH: +$('[data-a="tmmax"]').value || 0 }; await saveCfg(); };
    ['[data-a="tmtz"]', '[data-a="tmmax"]', '[data-tm="0"]', '[data-tm="1"]', '[data-tm="2"]'].forEach((q) => { $(q).onchange = tmSave; });
    $('[data-a="tmon"]').onclick = async () => { await tmSave(); if (!cfg.tm.times.some(Boolean)) { log("Set at least one start time first.", "bad"); return; } await start(true); };
    $('[data-a="tmoff"]').onclick = async () => { await bg({ type: "timerOff" }); log("⏱ Timer is off.", "ok"); };
    const stSave = async () => { cfg.stSel = [...panel.querySelectorAll("[data-st]")].filter((x) => x.checked).map((x) => x.dataset.st); stSync(); await saveCfg(); render(); };
    panel.querySelectorAll("[data-st]").forEach((x) => { x.onchange = stSave; });
    $('[data-a="histn"]').onchange = async (e) => { cfg.histNormal = e.target.checked; await saveCfg(); render(); };
    const carSave = async (list) => { cfg.carSel = list.length === CAR_OPTS.length ? [] : list; await saveCfg(); if (!job.running) await bg({ type: "resetRun" }); render(); if (typeof paintCounts === "function") paintCounts(); };
    panel.querySelectorAll("[data-car]").forEach((x) => { x.onchange = () => carSave([...panel.querySelectorAll("[data-car]")].filter((y) => y.checked).map((y) => y.dataset.car)); });
    panel.querySelector("[data-carall]").onchange = () => carSave([]);       // All = no carrier filter
    $('[data-a="nstclr"]').onclick = async () => { panel.querySelectorAll("[data-st]").forEach((x) => { x.checked = false; }); await stSave(); };
    // v3.8: statuses that are not in the list (found in the sheet, or chosen before) get their own tick box
    const addDynSt = (v, label) => {
      if (/^delivered/.test(String(v).toLowerCase())) return;       // finished rows are never offered (the bot skips them anyway)
      if ([...panel.querySelectorAll("[data-st]")].some((x) => x.dataset.st.split("|").includes(v) || x.dataset.st === v)) return;
      const l = document.createElement("label"); l.className = "stopt";
      l.innerHTML = `<input type="checkbox" data-st="${esc(v)}"><i class="dot ${stCls(label || v)}"></i><span class="nm">${esc(label || v)}</span><b class="cnt" data-cnt="${esc(v)}">–</b>`;
      $('[data-a="stdyn"]').appendChild(l); l.querySelector("input").onchange = stSave;
    };
    stSel().forEach((v) => { if (v !== "__blank") addDynSt(v); });
    // v3.8: DATE FILTER
    const pad2 = (n) => String(n).padStart(2, "0"), ymd = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
    // 4.1.0: the dates show as dd.mm.yy (typed or picked with 📅); they are still saved as yyyy-mm-dd
    const dShow = (v) => { const m = String(v || "").match(/^(\d{4})-(\d{2})-(\d{2})$/); return m ? `${m[3]}.${m[2]}.${m[1].slice(2)}` : ""; };
    const dRead = (t) => {            // "25.11.26", "25.11.2026", "25/11/26", "25-11-26", "251126" -> "2026-11-25"; "" = empty; null = not a date
      t = String(t || "").trim(); if (!t) return "";
      let m = t.match(/^(\d{1,2})[.\/\-\s](\d{1,2})[.\/\-\s](\d{2}|\d{4})$/) || t.match(/^(\d{2})(\d{2})(\d{2}|\d{4})$/);
      if (!m) return null;
      const d = +m[1], mo = +m[2], y = m[3].length === 2 ? 2000 + +m[3] : +m[3], dt = new Date(y, mo - 1, d);
      return dt.getFullYear() === y && dt.getMonth() === mo - 1 && dt.getDate() === d ? ymd(dt) : null;
    };
    const dSave = async () => {
      const f = dRead($('[data-a="dfrom"]').value), t = dRead($('[data-a="dto"]').value);
      $('[data-a="dfrom"]').classList.toggle("bad", f === null); $('[data-a="dto"]').classList.toggle("bad", t === null);
      if (f === null || t === null) return;                       // not a date yet: red, nothing saved
      cfg.dateKind = $('[data-a="dkind"]').value; cfg.dateFrom = f; cfg.dateTo = t; await saveCfg(); render();
    };
    $('[data-a="dkind"]').onchange = dSave;
    ["dfrom", "dto"].forEach((k) => {
      const box = $(`[data-a="${k}"]`), pk = panel.querySelector(`[data-pk="${k}"]`);
      box.onchange = dSave;
      box.onblur = () => { const v = dRead(box.value); if (v) box.value = dShow(v); };
      box.onkeydown = (e) => { if (e.key === "Enter") box.blur(); };
      panel.querySelector(`[data-pick="${k}"]`).onclick = () => { const v = dRead(box.value); pk.value = v || ""; try { pk.showPicker(); } catch { pk.focus(); pk.click(); } };
      pk.onchange = () => { box.value = dShow(pk.value); dSave(); };
    });
    panel.querySelectorAll("[data-dq]").forEach((b) => b.onclick = async () => {
      const q = b.dataset.dq, t = new Date();
      if (q === "x") { $('[data-a="dfrom"]').value = ""; $('[data-a="dto"]').value = ""; }
      else if (q === "1") { const y = new Date(t.getTime() - 86400000); $('[data-a="dfrom"]').value = dShow(ymd(y)); $('[data-a="dto"]').value = dShow(ymd(y)); }
      else { $('[data-a="dfrom"]').value = dShow(ymd(new Date(t.getTime() - Math.max(0, +q - 1) * 86400000))); $('[data-a="dto"]').value = dShow(ymd(t)); }
      await dSave();
    });
    // v3.8: "Show all statuses in the sheet" - every status in the chosen rows / dates with how many rows have it
    // v3.8: order counts next to every status (sheet script v25+ 'statuses'), for the rows + dates chosen
    let stCnt = null, stCntAt = 0, stCntBusy = false;
    const paintCounts = () => {
      const c = stCnt && stCnt.counts;
      const sumOf = (val) => { if (!c) return null; const vals = val === "__blank" ? [""] : val.split("|"); let n = 0; Object.entries(c).forEach(([k, v]) => { if (vals.includes(String(k).toLowerCase().trim())) n += v; }); return n; };
      panel.querySelectorAll("[data-cnt]").forEach((el) => { const n = sumOf(el.dataset.cnt); el.textContent = n === null ? "–" : n.toLocaleString(); el.classList.toggle("zero", n === 0); });
      const chosen = [...panel.querySelectorAll("[data-st]")].filter((x) => x.checked).map((x) => x.dataset.st);
      if (!c) { $('[data-a="nstn"]').textContent = ""; $('[data-a="sttot"]').textContent = ""; return; }
      const all = Object.values(c).reduce((x, y) => x + y, 0), del = sumOf("delivered") || 0;
      const n = chosen.length ? chosen.reduce((x, v) => x + (sumOf(v) || 0), 0) : all - del;
      $('[data-a="nstn"]').textContent = `· ${n.toLocaleString()} order${n === 1 ? "" : "s"}${carSel().length ? " (all carriers)" : ""}`;
      $('[data-a="sttot"]').textContent = `${all.toLocaleString()} orders in rows ${stCnt.from}–${stCnt.to}${stCnt.dateApplied ? " (date filter on)" : ""}`;
    };
    const loadCounts = async (showTable) => {
      if (stCntBusy) return; stCntBusy = true;
      const out = $('[data-a="stcountout"]'), btn = $('[data-a="stcount"]');
      if (showTable) out.innerHTML = `<span class="muted">Counting…</span>`;
      panel.querySelectorAll("[data-cnt]").forEach((el) => { el.textContent = "…"; });
      btn.disabled = true;
      try {
        const r = await sheet("statuses", Object.assign({ from: cleanRow($('[data-a="from"]').value), to: cleanRow($('[data-a="to"]').value) }, dateArgs()), chosenSheet());
        if (!r.ok) { stCnt = null; paintCounts(); if (showTable || !/unknown action/i.test(r.error || "")) out.innerHTML = `<span class="bad">${esc(/unknown action/i.test(r.error || "") ? "Update the sheet script to v26 (Tracking_Sheet_Script.gs.txt) to see the counts." : r.error)}</span>`; return; }
        stCnt = r; stCntAt = Date.now();
        Object.keys(r.counts || {}).forEach((k) => { if (k) addDynSt(k.toLowerCase().trim(), k); });
        paintCounts();
        if (showTable) {
          const rows = Object.entries(r.counts || {}).sort((x, y) => y[1] - x[1]);
          out.innerHTML = rows.length ? `<table>${rows.map(([k, v]) => `<tr><td><i class="dot ${stCls(k || "(blank)")}"></i>${esc(k || "(blank)")}</td><td>${v.toLocaleString()}</td></tr>`).join("")}</table>` : `<span class="muted">No rows.</span>`;
        }
      } finally { stCntBusy = false; btn.disabled = !!job.running; }
    };
    $('[data-a="stcount"]').onclick = () => loadCounts(true);
    $('[data-a="stre"]').onclick = (e) => { e.preventDefault(); loadCounts(false); };
    $('[data-a="nstd"]').addEventListener("toggle", () => { if ($('[data-a="nstd"]').open && (!stCnt || Date.now() - stCntAt > 120000)) loadCounts(false); });
    const cntStale = () => { stCnt = null; paintCounts(); if ($('[data-a="nstd"]').open) loadCounts(false); };
    ['[data-a="dkind"]', '[data-a="dfrom"]', '[data-a="dto"]', '[data-a="from"]', '[data-a="to"]'].forEach((q) => $(q).addEventListener("change", cntStale));
    panel.querySelectorAll("[data-dq]").forEach((b) => b.addEventListener("click", () => setTimeout(cntStale, 50)));
    panel.querySelectorAll("[data-st]").forEach((x) => x.addEventListener("change", paintCounts));
    $('[data-a="stdyn"]').addEventListener("change", paintCounts);
    setTimeout(() => { if (cfg.url || savedSheets().some((x) => x.url)) loadCounts(false); }, 1200);
    $('[data-a="tmtick"]').onchange = async (e) => { cfg.timed = !!e.target.checked; await saveCfg(); if (!cfg.timed) await bg({ type: "timerOff" }); render(); };
    $('[data-a="nsparts"]').onchange = async (e) => { cfg.nsParts = !!e.target.checked; await saveCfg(); };
    $('[data-a="nsbreakon"]').onchange = async (e) => { cfg.nsBreakOn = !!e.target.checked; if (cfg.nsBreakOn && !(+cfg.nsBreak > 0)) cfg.nsBreak = 5; await saveCfg(); $('[data-a="nsbreak"]').disabled = !cfg.nsBreakOn; if (job.running) await bg({ type: "setBreak", min: nsBrk() }); };
    panel.querySelectorAll("[data-usps]").forEach((x) => x.onclick = async () => {
      if (job.running && (x.dataset.usps === "only" || cfg.nsUspsOnly)) { log("USPS only can be switched on or off only while the bot is stopped.", "warn"); return; }
      cfg.nsUspsOnly = x.dataset.usps === "only"; cfg.uspsOff = x.dataset.usps === "off"; await saveCfg();
      if (job.running) await bg({ type: "setUsps", on: !cfg.uspsOff });
      render();
    });
    panel.querySelectorAll("[data-mode]").forEach((x) => x.onclick = async () => { if (job.running) return; cfg.nonstop = x.dataset.mode === "nonstop"; await saveCfg(); await bg({ type: "resetRun" }); render(); });
    // "USPS tab 2" / "Tab 3" in the tab lines: open that tab. On mouse DOWN - the lines are redrawn every second,
    // so a normal click (down + up on the same element) was often lost.
    panel.addEventListener("mousedown", (e) => {
      const wt = e.button === 0 && e.target.closest && e.target.closest("a[data-wtab]");
      if (!wt) return;
      e.preventDefault();
      const w = +wt.dataset.wtab;
      bg({ type: "showWorker", w }).then((r) => { if (r && r.gone) log(`Tab ${w} is already closed.`); else if (r && r.error) log("Couldn't open tab " + w + ": " + r.error, "warn"); });
    });
    panel.addEventListener("click", (e) => {            // a row number in the tab lines or the log: show that row in the sheet
      const a = e.target.closest && e.target.closest("a[data-goto]");
      if (!a || !+a.dataset.goto) return;
      e.preventDefault();
      const t = target();
      bg({ type: "gotoRow", row: +a.dataset.goto, rl: a.dataset.rl || "", sheetId: job.sheetId || t.sheetId || "", gid: job.gid || t.gid || "" });
    });
    $('[data-a="start"]').onclick = () => start();
    panel.querySelectorAll("[data-page]").forEach((b) => b.onclick = () => { if (b.dataset.page === BOTID) return; try { localStorage.setItem("sctrk_page", b.dataset.page); } catch {} location.reload(); });
    const pgDots = async () => { const o = await chrome.storage.local.get(["sctrk_job", "sctrk_job_u"]).catch(() => ({})); const d = (j) => (j && j.running ? (j.nonstop ? " ● 24/7" : " ● running") : "");
      const a = panel.querySelector('[data-a="pgm"]'), b = panel.querySelector('[data-a="pgu"]'); if (a) a.textContent = d(o.sctrk_job); if (b) b.textContent = d(o.sctrk_job_u); };
    pgDots(); chrome.storage.onChanged.addListener((ch, area) => { if (area === "local" && (ch.sctrk_job || ch.sctrk_job_u)) pgDots(); });
    $('[data-a="uwbtn"]').onclick = async () => {
      const o = $('[data-a="uwout"]'), b = $('[data-a="uwbtn"]');
      b.disabled = true; o.textContent = "Reading your usps.com tab(s)…";
      const g = await bg({ type: "uspsGrab" });
      const items = (g && g.items) || [];
      if (!items.length) {
        b.disabled = false;
        o.innerHTML = `<span class="bad">${g && g.tabs ? `No results found on your ${g.tabs} usps.com tab${g.tabs > 1 ? "s" : ""} - wait until the statuses show, or refresh the usps.com tab once (needed right after the bot is updated).` : "No tools.usps.com tab found - track your numbers on tools.usps.com first (in this Chrome), then press this again."}</span>`;
        return;
      }
      const t = target();
      o.textContent = `Writing ${items.length} number${items.length > 1 ? "s" : ""} to “${t.sheetName || "the sheet"}”…`;
      const r = await sheet("update", { items });
      b.disabled = false;
      if (!r.ok) { o.innerHTML = `<span class="bad">Couldn't write: ${esc(r.error || "no reply")}</span>`; return; }
      const miss = r.missing || [], counts = {};
      items.forEach((x) => { counts[x.st] = (counts[x.st] || 0) + 1; });
      const summ = Object.entries(counts).sort((a, c) => c[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(" · ");
      o.innerHTML = `<span class="ok">✓ ${items.length - miss.length} written to “${esc(t.sheetName || "the sheet")}”</span> · ${esc(summ)}`
        + (miss.length ? `<br><span class="warn">${miss.length} not in the sheet: ${esc(miss.slice(0, 8).join(", "))}${miss.length > 8 ? " …" : ""}</span>` : "");
      log(`usps.com results written by hand: ${items.length - miss.length} number(s) from ${g.pages} usps.com tab(s) - ${summ}${miss.length ? ` · ${miss.length} not in the sheet` : ""}`, "ok");
    };
    $('[data-a="stop"]').onclick = async () => {
      const sb = $('[data-a="stop"]'); sb.disabled = true;
      try { await bg({ type: "stopRun", why: "Stopped by you" }); } finally { sb.disabled = false; }
      // the run is over and its tabs are closed: reset the panel right away (Start comes back) - even if the saved state is late
      job = Object.assign({}, job, { running: false, paused: false, pausedBy: "", inflight: 0, wstate: {}, alert: "", note: job.note && /stopped/i.test(job.note) ? job.note : "Stopped by you", canResume: false, left: 0 });
      render();
      const st = $('[data-a="start"]'); if (st) st.disabled = false;
    };
    $('[data-a="clearlog"]').onclick = async () => { await bg({ type: "clearLog" }); logLines = []; paintLog(); };
    $('[data-a="pause"]').onclick = () => bg({ type: "pause" });
    $('[data-a="restart"]').onclick = async () => {
      if (job.running) { log("Stop the bot first.", "warn"); return; }
      await bg({ type: "resetRun" }); render();
      log(`Reset - next Start: ${describeRange()}.`);
    };
  }
  const cleanRow = (v) => { const n = parseInt(String(v).replace(/\D/g, ""), 10); return n > 0 ? String(n) : ""; };
  // Google Sheets: the Name box shows the selection, e.g. "G369:G869", "369:869", "A369"
  function selectedRows() {
    const nb = document.querySelector("#t-name-box, input.waffle-name-box, input[aria-label='Name Box' i], input[aria-label*='name box' i]");
    const v = nb ? String(nb.value || "") : "";
    const m = v.match(/^[A-Z]*(\d+)(?::[A-Z]*(\d+))?$/i);
    if (!m) return null;
    const a = +m[1], b = +(m[2] || m[1]);
    return [Math.min(a, b), Math.max(a, b)];
  }
  // a stopped / unfinished run can only be continued with the SAME rows - other rows in the boxes mean a new run
  const canCont = () => !!job.canResume && (!job.rangeText || job.rangeText === describeRange());
  // 24/7 rows: From / To (either order), always top → bottom; no To = to the end, and new rows at the bottom are picked up
  // Status-wise run (Normal + 24/7): the ticked statuses. "__blank" = empty Status. Nothing ticked = all statuses.
  const LBL_ALIASES = "label created|label-created|pre-transit|pre transit|pretransit|pre-shipment|awaiting item|usps awaiting item";
  const ST_OPTS = [["__blank","Blank (no status yet)"],["not found","Not found"],["info received","Info received"],["awaiting status|awaiting processing","Awaiting status"],[LBL_ALIASES,"Label created / Pre-Transit"],["in transit","In transit"],["out for delivery","Out for delivery"],["available for pickup","Available for pickup"],["failed attempt|failed","Failed attempt"],["exception|alert","Exception"],["expired","Expired"],["pending","Pending"]];
  // v3.8: colour of a status (panel chips)
  const stCls = (k) => { const t = String(k || "").toLowerCase();
    return /^delivered/.test(t) ? "g" : /pre.?transit|label|info received|awaiting|pending|pre.?shipment/.test(t) ? "y" : /out for delivery|pickup/.test(t) ? "t"
      : /exception|alert|fail|return|expired/.test(t) ? "r" : /transit/.test(t) ? "b" : /not found|^\(blank\)$|^$/.test(t) ? "n" : "o"; };
  const ST_MIGR = { "awaiting processing": "awaiting status|awaiting processing", "awaiting status": "awaiting status|awaiting processing", "exception": "exception|alert" };      // v3.8: old saved choices -> the new list
  const stSel = () => {
    if (Array.isArray(cfg.stSel)) return [...new Set(cfg.stSel.map((v) => ST_MIGR[v] || v))];
    const v = cfg.nsStatus !== undefined && cfg.nsStatus !== null ? cfg.nsStatus : cfg.onlyBNF ? "__bnf" : cfg.onlyNF ? "not found" : cfg.onlyBlank ? "__blank" : "";   // older settings
    return v === "__bnf" ? ["__blank", "not found"] : v ? [v] : [];
  };
  const stParts = () => { const all = stSel().flatMap((v) => (v === "__blank" ? [""] : v.split("|"))); return { blank: all.includes(""), rest: [...new Set(all.filter(Boolean))] }; };
  const onlyNFset = (r) => r.length === 1 && r[0] === "not found";
  const stList = () => { const p = stParts(); return !p.blank && !onlyNFset(p.rest) ? p.rest : []; };                 // sheet filter (statuses without "blank")
  const stSetArr = () => { const p = stParts(); return p.blank && p.rest.length && !onlyNFset(p.rest) ? [""].concat(p.rest) : null; };   // blank + statuses: filtered by the bot
  const stSync = () => { const p = stParts(); cfg.onlyBlank = p.blank && !p.rest.length; cfg.onlyNF = !p.blank && onlyNFset(p.rest); cfg.onlyBNF = p.blank && onlyNFset(p.rest); };
  // 4.0.4: CARRIER FILTER (Track123 page, Normal + 24/7). Nothing chosen = all carriers. The bot (bg.js carFam) sorts every order into one of these groups.
  const CAR_OPTS = [["amazon", "Amazon", "amazon_shipping_api_v2 and every other Amazon carrier"], ["dhl", "DHL", "dhl_ecommerce and every other DHL carrier"], ["ups", "UPS", "ups (not usps)"], ["fedex", "FedEx", "fedex"],
    ["uniuni", "UniUni", "uni_uni"], ["gofo", "GOFO", "gofo"], ["ontrac", "OnTrac", "ontrac"], ["other", "Other / no carrier", "Every carrier that is not in this list, and orders whose Carrier cell is empty and can't be told from the number"]];
  const carSel = () => (BOTID === "u" ? [] : (Array.isArray(cfg.carSel) ? cfg.carSel : []).filter((v) => CAR_OPTS.some((o) => o[0] === v)));
  const carNames = () => carSel().map((v) => CAR_OPTS.find((o) => o[0] === v)[1]);
  const carText = () => { const n = carNames(); return n.length ? " · carrier " + n.join(", ") : ""; };
  const stNames = () => stSel().map((v) => (ST_OPTS.find((o) => o[0] === v) || [v, v])[1]);
  const dmy = (v) => { const m = String(v || "").match(/^(\d{4})-(\d{2})-(\d{2})$/); return m ? `${m[3]}.${m[2]}.${m[1].slice(2)}` : String(v || ""); };
  const dateArgs = () => (cfg.dateKind && (cfg.dateFrom || cfg.dateTo) ? { dateKind: cfg.dateKind, dateFrom: cfg.dateFrom || "", dateTo: cfg.dateTo || "" } : {});
  const dateText = () => { const d = dateArgs(); return d.dateKind ? ` · ${d.dateKind === "status" ? "status date" : d.dateKind === "checked" ? "checked" : "order date"} ${dmy(d.dateFrom) || "…"} → ${dmy(d.dateTo) || "…"}` : ""; };
  const nsStText = () => { const n = stNames(); return n.length ? " · only " + n.join(", ") : ""; };
  const nsRange = () => {
    let f = +cfg.from || 0, t = +cfg.to || 0;
    if (f && t && f > t) [f, t] = [t, f];
    const rv = isReverse();       // v3.8.2: Reverse works in 24/7 too (bottom → top each round; new rows at the bottom are still picked up)
    const text = (!f && !t ? "24/7 - whole sheet, round after round" : `24/7 - rows ${f || "first"} → ${t || "the end"}, round after round`) + (rv ? " · bottom to top ↑" : "");
    // reverse: the sheet script reads from → to, so the bigger row goes first (empty = last / first row)
    return rv ? { from: t ? String(t) : "", to: f ? String(f) : "", dir: -1, text } : { from: f ? String(f) : "", to: t ? String(t) : "", dir: 1, text };
  };
  const isReverse = () => (cfg.from && cfg.to ? +cfg.from > +cfg.to : !!cfg.reverse);
  function describeRange() {
    const rev = isReverse();
    const fs = cfg.from ? `row ${cfg.from}` : rev ? "last row" : "first row";
    const ts = cfg.to ? `row ${cfg.to}` : rev ? "the top (no orders left)" : "the end (no orders left)";
    return `${fs} → ${ts}  (${rev ? "REVERSE: bottom to top ↑" : "top to bottom ↓"})${carText()}`;
  }
  function setStep(k, v) { const el = panel && panel.querySelector(`[data-step="${k}"]`); if (el) el.className = "st" + (v ? " " + v : ""); }
  // dark mode: cfg.theme = "auto" (follows Windows / Chrome), "dark" or "light"
  function applyTheme() {
    if (!panel) return;
    const t = theme;
    let dark = t === "dark";
    if (t === "auto") { try { dark = matchMedia("(prefers-color-scheme: dark)").matches; } catch {} }
    panel.classList.toggle("dark", dark);
    const b = $('[data-a="theme"]');
    if (b) { b.textContent = t === "auto" ? "◐" : dark ? "☾" : "☀"; b.title = `Theme: ${t === "auto" ? "Auto (follows Windows)" : dark ? "Dark" : "Light"} - click to change`; }
    if (SITE === "side") { document.documentElement.style.background = dark ? "#0D1729" : "#fff"; if (document.body) document.body.style.background = dark ? "#0D1729" : "#fff"; }
  }
  function render() {
    stSync();   // the Status-wise run boxes decide
    if (BOTID === "m") { if (cfg.sites === "usps") cfg.sites = ""; cfg.nsUspsOnly = false; }   // old "USPS only" choices belong to the USPS page now (v3.7.3 fix)
    applyTheme();
    if (!panel || WORKS) return;
    const run = !!job.running;
    const done = (job.totals && job.totals.checked) || 0;
    const tabs = cfg.tabs || 2;
    { const ts = $('[data-a="tabsel"]'); if (document.activeElement !== ts) ts.value = String([1, 2, 4, 6, 8, 10].includes(tabs) ? tabs : 2); ts.disabled = BOTID === "u"; }   // Track123 speed can always be changed during a run (v3.7.3 fix)
    panel.querySelectorAll("[data-site]").forEach((b) => { b.classList.toggle("on", b.dataset.site === (cfg.sites || "")); b.disabled = run || (cfg.useCarrier === false && b.dataset.site === "track"); });
    { const sel = stSel(), cur = !sel.length ? "all" : sel.length === 1 && sel[0] === "__blank" ? "blank" : sel.length === 1 && sel[0] === "not found" ? "nf"
        : sel.length === 2 && sel.includes("__blank") && sel.includes("not found") ? "bnf" : "";
      panel.querySelectorAll("[data-what]").forEach((b) => { b.classList.toggle("on", b.dataset.what === cur); b.disabled = run; });
      $('[data-a="whatrow"]').style.display = cfg.nonstop ? "none" : "";       // Normal mode: the 4 buttons ...
      $('[data-a="stlbl"]').style.display = $('[data-a="nstd"]').style.display = ""; }   // ... and the Status list under them (both modes; the 4 buttons tick / untick it)
    const rate = job.startedAt && done ? Math.round(done / Math.max(1, ((run ? Date.now() : job.finishedAt || Date.now()) - job.startedAt) / 60000)) : 0;
    $('[data-a="modehint"]').textContent = `${tabs} Track123 tab${tabs > 1 ? "s" : ""} at the same time${tabs > 4 ? " - watch the speed and security checks" : tabs > 2 ? " - Track123 may show its security check more often" : ""}`;
    const fi = $('[data-a="from"]'), ti = $('[data-a="to"]');
    if (document.activeElement !== fi) fi.value = cfg.from || "";
    if (document.activeElement !== ti) ti.value = cfg.to || "";
    const rev = isReverse();
    fi.placeholder = rev ? "last row" : "first row"; ti.placeholder = "end";
    $('[data-a="rev"]').classList.toggle("on", rev);
    $('[data-a="dir"]').textContent = describeRange();
    $('[data-a="ownwin"]').checked = cfg.ownWindow !== false; $('[data-a="ownwin"]').disabled = run;
$('[data-a="cfirst"]').checked = !!cfg.carrierFirst;
    $('[data-a="upace"]').value = cfg.uspsPace || "slow"; $('[data-a="upace"]').disabled = uspsMode() === "t123";
    $('[data-a="upacerow"]').style.display = cfg.sites === "track" || uspsMode() === "t123" ? "none" : "";
    if (document.activeElement !== $('[data-a="ubudget"]')) $('[data-a="ubudget"]').value = String(cfg.uspsBudget === undefined ? 3000 : cfg.uspsBudget);
    $('[data-a="ubudget"]').disabled = run || uspsMode() === "t123";
    $('[data-a="ubudrow"]').style.display = cfg.sites === "track" || uspsMode() === "t123" ? "none" : "";
    $('[data-a="cfirst"]').closest("label").style.display = (cfg.sites === "usps" && !cfg.nonstop) || (cfg.nonstop && cfg.nsUspsOnly) ? "none" : "";   // 24/7 ignores the old Sites choice   // USPS only: no carrier choice        // Track123 only: no USPS option
    $('[data-a="cfirst"]').disabled = run || cfg.useCarrier === false;
    { const md = cfg.nonstop ? "nonstop" : "normal"; $('[data-a="tmtick"]').checked = !!cfg.timed; $('[data-a="tmtick"]').disabled = run; panel.querySelectorAll("[data-mode]").forEach((x) => { x.classList.toggle("on", x.dataset.mode === md); x.disabled = run; }); }
    { const tmOn = !!(cfg.nonstop && cfg.timed), t = cfg.tm || {};
      $('[data-a="tmrow"]').style.display = tmOn ? "" : "none";
      $('[data-a="nsbreakon"]').closest("label").style.display = tmOn ? "none" : "";
      if (tmOn) {
        if (document.activeElement !== $('[data-a="tmtz"]')) $('[data-a="tmtz"]').value = t.tz || "America/New_York";
        if (document.activeElement !== $('[data-a="tmmax"]')) $('[data-a="tmmax"]').value = String(+t.maxH || 0);
        [0, 1, 2].forEach((i) => { const el = $(`[data-tm="${i}"]`); if (document.activeElement !== el) el.value = (t.times || [])[i] || ""; });
        const on = !!(tmState.tm && tmState.tm.on), nx = on ? +tmState.next || 0 : 0, zn = t.tz && t.tz !== "local" ? t.tz : undefined;
        const f = (tz) => new Date(nx).toLocaleString([], { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: tz });
        $('[data-a="tmon"]').textContent = on ? "⏱ Save changes" : "⏱ Turn timer on";
        $('[data-a="tmoff"]').disabled = !on;
        $('[data-a="tmout"]').innerHTML = on && nx ? `<span class="ok">⏱ Timer is ON</span> · next run <b>${f(zn)}</b>${zn ? ` (${esc(zn.replace(/_/g, " "))})` : ""}${zn ? ` = <b>${f(undefined)}</b> on this PC` : ""}.<br>Keep Chrome open and the PC awake at those times. ▶ Start runs one timed pass right now.`
          : `Timer is off. Pick the clock and up to 3 start times, then press <b>Turn timer on</b> - the bot uses today's settings (sheet, rows, This PC, usps.com On/Off…) and starts by itself at those times. Each run does one full pass, then the tabs close.`;
      } }
    $('[data-a="nshint"]').style.display = cfg.nonstop ? "" : "none";
    $('[data-a="nsrow"]').style.display = cfg.nonstop ? "" : "none";
    // 24/7: no "Bot tabs in their own window" choice - tabs open in your window
    $('[data-a="ownwin"]').closest("label").style.display = cfg.nonstop ? "none" : "";
    { const ub = panel.querySelector('.bd button[data-a="uwbtn"]'), uo = $('[data-a="uwout"]');   // 24/7: no hand-written usps.com results
      if (ub && ub.parentElement) ub.parentElement.style.display = cfg.nonstop || BOTID !== "u" ? "none" : ""; void uo; }
    $('[data-a="pcsel"]').value = cfg.pcSplit || "1/1"; $('[data-a="pcsel"]').disabled = run;
    if (document.activeElement !== $('[data-a="nsbreak"]')) $('[data-a="nsbreak"]').value = String(+cfg.nsBreak > 0 ? cfg.nsBreak : 5);
    { const sc = $('[data-a="sChg"]').parentElement; sc.style.display = ""; sc.parentElement.style.gridTemplateColumns = "repeat(5,1fr)"; }   // 4.0.5: "Changed" shows in Normal and 24/7
    { const sel = stSel(); panel.querySelectorAll("[data-st]").forEach((x) => { x.checked = sel.includes(x.dataset.st); x.disabled = run; }); $('[data-a="nstclr"]').disabled = run;
      const n = stNames(); $('[data-a="nsts"]').textContent = n.length ? (n.length > 2 ? `${n.length} statuses chosen` : n.join(", ")) : "All statuses (except Delivered)"; }
    { const h = $('[data-a="histn"]'); h.checked = !!cfg.histNormal; h.disabled = run; $('[data-a="histrow"]').style.display = cfg.nonstop ? "none" : ""; }
    { const cs = carSel(), al = panel.querySelector("[data-carall]"), n = carNames(); panel.querySelectorAll("[data-car]").forEach((x) => { x.checked = cs.includes(x.dataset.car); x.disabled = run; });
      al.checked = !cs.length; al.disabled = run; $('[data-a="carn"]').textContent = n.length ? n.join(", ") : "All carriers"; $('[data-a="carsec"]').style.display = BOTID === "u" ? "none" : ""; }
    { $('[data-a="dkind"]').value = cfg.dateKind || "";
      const ddShow = (v) => { const m = String(v || "").match(/^(\d{4})-(\d{2})-(\d{2})$/); return m ? `${m[3]}.${m[2]}.${m[1].slice(2)}` : ""; };
      ["dfrom", "dto"].forEach((k) => { const el = $(`[data-a="${k}"]`); if (document.activeElement !== el && !el.classList.contains("bad")) el.value = ddShow(cfg[k === "dfrom" ? "dateFrom" : "dateTo"]); });
      panel.querySelectorAll("[data-pick]").forEach((b) => { b.disabled = run; });
      $('[data-a="drow"]').style.display = cfg.dateKind ? "" : "none";
      ['[data-a="dkind"]', '[data-a="dfrom"]', '[data-a="dto"]'].forEach((q) => { $(q).disabled = run; }); panel.querySelectorAll("[data-dq]").forEach((b) => { b.disabled = run; }); }
    $('[data-a="stcount"]').disabled = run;
    $('[data-a="datesec"]').style.display = "";       // v3.9.6: the date filter works in Normal and 24/7
    $('[data-a="nsparts"]').checked = !!cfg.nsParts; $('[data-a="nsparts"]').disabled = run;
    $('[data-a="nsbreakon"]').checked = !!cfg.nsBreakOn; $('[data-a="nsbreak"]').disabled = !cfg.nsBreakOn;
    $('[data-a="usrow"]').style.display = cfg.nonstop && cfg.useCarrier !== false ? "" : "none";   // 24/7 only - in Normal mode the "USPS rows" choice does this job   // 24/7 ignores the old Sites choice (it is hidden there, so it could never be changed)
    { const off = run ? !!job.uspsOff : !!cfg.uspsOff, sel = cfg.nsUspsOnly ? "only" : off ? "off" : "on";
      panel.querySelectorAll("[data-usps]").forEach((x) => { x.classList.toggle("on", x.dataset.usps === sel); x.disabled = run && (cfg.nsUspsOnly ? x.dataset.usps !== "only" : x.dataset.usps === "only"); }); }
    $('[data-a="rangebox"]').style.display = "";
    $('[data-a="rev"]').style.display = "";       // v3.8.2: Reverse in Normal and 24/7
    if (cfg.nonstop) $('[data-a="dir"]').textContent = nsRange().text + nsStText() + carText() + (cfg.to ? "" : " · new rows at the bottom are picked up");
    $('[data-a="whatsec"]').style.display = cfg.nonstop ? "none" : "";
    // 24/7 has its own rules: no carrier-first choice, no "USPS rows" choice (the usps.com On/Off switch does it), no restart button
    if (cfg.nonstop) {
      $('[data-a="restart"]').style.display = "none";
      const off = run ? !!job.uspsOff : !!cfg.uspsOff;       // usps.com Off: its limit / speed settings are not needed
      $('[data-a="ubudrow"]').style.display = off ? "none" : "";
      $('[data-a="upacerow"]').style.display = off ? "none" : "";
      $('[data-a="nshint"]').style.display = "none";          // the line under the rows box already says it
    } else $('[data-a="restart"]').style.display = "";
    fi.disabled = ti.disabled = $('[data-a="rev"]').disabled = false; $('[data-a="rangerow"]').style.display = run ? "" : "none";
    if ($('[data-a="usesel"]')) $('[data-a="usesel"]').disabled = false;
    loadTabs(false); paintTabs();
    const ss = $('[data-a="sheetsel"]');
    if (ss && document.activeElement !== ss) {
      const opts = [];
      if (onSheet()) opts.push([`page`, `This sheet: ${pageSheet().sheetName || "open tab"}`]);
      savedSheets().forEach((x) => opts.push([String(x.i), x.name || "Sheet " + (x.i + 1)]));
      if (!opts.length) opts.push(["page", cfg.lastSheetName ? `Last used: ${cfg.lastSheetName}` : "Add your sheets in ⚙ Settings"]);
      ss.innerHTML = opts.map(([v, t]) => `<option value="${esc(v)}">${esc(t)}</option>`).join("");
      const want = String(cfg.sheetSel ?? "page");
      ss.value = opts.some((o) => o[0] === want) ? want : opts[0][0];
      ss.disabled = run;
    }
    const fl = $('[data-a="file"]');
    if (fl) {
      const c = chosenSheet();
      const p = onSheet() ? pageSheet() : null;
      if (run) fl.innerHTML = `Working on: <b>${esc(job.sheetName || "sheet")}</b>${p && job.sheetId && job.sheetId !== p.sheetId ? " (another sheet - open it to watch the statuses)" : ""}`;
      else if (c.page && looksExcel()) fl.innerHTML = `<span class="bad">This is an Excel file - File &gt; Save as Google Sheets first, then run the bot on the copy.</span>`;
      else fl.innerHTML = c.page ? `The tab you have open in this sheet` : c.sheetId ? `${p && c.sheetId === p.sheetId ? "This sheet" : "Writes into that sheet"}${c.gid ? "" : " (first tab)"}` : `<span class="warn">No sheet chosen - add it in ⚙ Settings > Google Sheet</span>`;
    }
    const startB = $('[data-a="start"]');
    startB.disabled = run && !job.paused;
    startB.textContent = run && job.paused ? (job.pausedBy === "user" ? "▶ Resume" : "▶ Next 100") : !run && canCont() ? "▶ Continue" : "▶ Start";
    startB.classList.toggle("p", true);
    const pauseB = $('[data-a="pause"]');
    pauseB.disabled = !run || job.paused;
    pauseB.style.display = run ? "" : "none";          // Pause and Stop only show while a run is going
    { const stopB = $('[data-a="stop"]'); if (stopB) stopB.style.display = run ? "" : "none"; }
    // status
    const total = job.total || 0;
    let cur;
    if (run) {
      const ws = Object.entries(job.wstate || {}).map(([w, s]) => `<a data-wtab="${+w}" title="Open this tab">${s.site === "usps" ? "USPS tab" : s.site === "t17" ? "AfterShip tab" : "Tab"} ${w}</a>: ${s.state === "tracking" ? `rows <a data-goto="${+s.top || parseInt(s.rows, 10) || ""}" data-rl="${esc(s.rl || "")}" title="${/[–-]/.test(s.rows) && (parseInt(String(s.rows).split(/[–-]/)[1], 10) - (+s.top || 0)) >= (s.n || 0) ? "Rows are spread out (a filter or only blanks): opens the top row of the range" : "Show this row in the sheet"}"><b>${esc(s.rows)}</b></a> (${s.n})${s.code ? " · " + esc(s.code) : ""}` : s.state === "done" ? (job.retryLeft && job.retryAt > Date.now() ? `finished its batch · ${job.retryLeft} retried at ${new Date(job.retryAt).toTimeString().slice(0, 5)}` : job.inflight ? "finished its batch · waiting for the tabs still checking" : "finished its batch") : esc(s.state || "")}`);
      cur = `<b>${done}</b> of <b>${total}</b> checked${rate ? ` · <b>${rate}</b>/min` : ""} · <b>${job.left || 0}</b> waiting · ${job.writing || job.pending ? `<b>${job.pending}</b> being written` : "sheet up to date"}${job.round > 1 ? ` · retry round ${job.round}` : ""}${job.active && job.active < job.tabs && Object.values(job.wstate || {}).some((x) => x.site !== "usps") ? ` · <b style="color:var(--gold)">slowed down: ${job.active} of ${job.tabs} tabs</b>` : ""}${job.coolUntil > Date.now() ? ` · break ${Math.ceil((job.coolUntil - Date.now()) / 1000)} s` : ""}${BOTID !== "u" ? "" : job.ustop ? ` · <b style="color:var(--gold)">usps.com stopped (${job.ustop === "budget" ? "daily limit reached" : "blocked"}) - USPS rows left for “Only blank”</b>` : job.ucap && job.utabs && job.ucap < job.utabs ? ` · <b style="color:var(--gold)">USPS slowed down: up to ${job.ucap} of ${job.utabs} tabs</b>` : ""}${BOTID === "u" && job.ubudget && Object.values(job.wstate || {}).some((x) => x.site === "usps") ? ` · usps.com today ${job.uday || 0}/${job.ubudget}` : ""}${BOTID === "u" && job.ucool > Date.now() ? ` · USPS break ${Math.ceil((job.ucool - Date.now()) / 1000)} s` : ""}<br>${ws.join("<br>")}`;
      if (job.nonstop && job.timed) cur = `<b>⏱ Timed run</b>${job.nsPartOf > 1 ? ` · part ${job.nsPartNo} of ${job.nsPartOf}` : ""} · one pass, then the tabs close` + "<br>" + cur;
      else if (job.nonstop) cur = (job.nsBetween ? `<b>🔁 24/7</b> · round ${job.nsRoundNo} done - ${job.nsNextAt > Date.now() + 30000 ? `break, next round at <b>${new Date(job.nsNextAt).toTimeString().slice(0, 5)}</b>` : "next round is starting"} (by itself)` : `<b>🔁 24/7</b> · round ${job.nsRoundNo}${job.nsPartOf > 1 ? ` · part ${job.nsPartNo} of ${job.nsPartOf}` : ""} · new rows are picked up automatically`) + "<br>" + cur;
      if (job.paused && job.pausedBy === "user") cur = `<b>⏸ Paused</b>${job.inflight ? ` - ${job.inflight} tab${job.inflight > 1 ? "s are" : " is"} finishing the batch they're on` : ""}. Click <b>▶ Resume</b> to carry on.<br>` + cur;
      else if (job.paused) cur = `Batch done. Click <b>▶ Next 100</b> for the next batch.<br>` + cur;
    } else if (job.canResume) cur = `${esc(job.note || "Stopped")} · <b>${job.left}</b> numbers not done yet${job.rangeText ? ` of the last run (<b>${esc(job.rangeText)}</b>)` : ""} - <b>▶ Continue</b> goes on with that run, <b>↺ From the start</b> starts over.`;
    else cur = job.note ? `${esc(job.note)}${total ? ` · ${done} of ${total} checked${rate ? ` · ${rate}/min` : ""}${job.gaveUp ? ` · ${job.gaveUp} without a status` : ""}` : ""}` : cfg.nonstop && cfg.timed ? `Ready · timed mode · ${nsRange().text} · ${tmState.tm && tmState.tm.on && tmState.next ? "timer ON, next run " + new Date(tmState.next).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" }) : "timer is off"}` : cfg.nonstop ? `Ready · ${nsRange().text} · every row once per round, Delivered skipped` : `Ready · ${cfg.onlyBNF ? "only empty + “Not found” rows · " : cfg.onlyNF ? "only “Not found” rows · " : cfg.onlyBlank ? "only rows with an empty Status · " : stSel().length ? nsStText().replace(" · ", "") + " rows · " : ""}${describeRange()}`;
    if (!run && (job.pending || job.writing)) cur = `⏳ <b>${(job.pending || 0).toLocaleString()}</b> result(s) still being written to the sheet - keep Chrome open until this is gone (nothing is lost).<br>` + cur;   // 4.1.0: after ■ Stop the writing goes on
    $('[data-a="cur"]').innerHTML = cur;
    {
      const pb = $('[data-a="pbar"]'), finished = !run && /finished/i.test(job.note || "");
      if (pb) pb.style.width = (total ? Math.min(100, Math.round(done / total * 100)) : finished ? 100 : 0) + "%";
      const pl = $('[data-a="pill"]');
      if (pl) { const st = run ? (job.paused ? ["paused", "⏸ Paused"] : ["run", "● Running"]) : finished ? ["done", "✓ Finished"] : job.canResume ? ["paused", "■ Stopped"] : ["idle", "Ready"]; pl.className = "pill " + st[0]; pl.textContent = st[1]; }
    }
    setStep("pick", total ? "done" : run ? "wait" : "");
    setStep("track", run && Object.values(job.wstate || {}).some((s) => s.state === "tracking") ? "wait" : done ? "done" : "");
    setStep("write", job.writing || job.pending ? "wait" : job.written ? "done" : "");
    setStep("done", !run && job.note && /finished|nothing/i.test(job.note) ? "done" : "");
    const al = $('[data-a="alert"]');
    if (run && job.alert) { al.style.display = ""; al.innerHTML = esc(job.alert) + (/security/i.test(job.alert) ? `<br><button data-a="showtab">Show the Track123 tab</button>` : ""); const b = al.querySelector('[data-a="showtab"]'); if (b) b.onclick = () => bg({ type: "focusTab" }); }
    else al.style.display = "none";
    const t = job.totals || {};
    $('[data-a="sDone"]').textContent = done;
    $('[data-a="sDel"]').textContent = t.delivered || 0;
    $('[data-a="sNot"]').textContent = t.notDelivered || 0;
    $('[data-a="sNF"]').textContent = t.notFound || 0;
    $('[data-a="sChg"]').textContent = t.changed || 0;
    { const by = Object.entries(t.by || {}).sort((a, b) => b[1] - a[1]);
      $('[data-a="stbreak"]').innerHTML = by.length ? `<div class="fl">Statuses found in this run</div>` + by.map(([k, v]) => `<span class="chip ${stCls(k)}">${esc(k)} <b>${v}</b></span>`).join("") : "";
      const cg = Object.entries(t.chg || {}).sort((a, b) => b[1] - a[1]);      // 4.0.6: from which status to which (the same rows as the Changed box)
      $('[data-a="stbreak"]').innerHTML += cg.length ? `<div class="fl" style="margin-top:6px" title="Rows whose status is different from what the sheet said before">Changed statuses</div>` + cg.map(([k, v]) => `<span class="chip ${stCls(k.split(" → ")[1])}">${esc(k)} <b>${v}</b></span>`).join("") : ""; }
    // ---- two bots: each page shows only its own settings ----
    { const hide = (q) => { const e = panel.querySelector(q); if (e) e.style.display = "none"; };
      const hideLbl = (q) => { const e = panel.querySelector(q); if (e && e.closest("label")) e.closest("label").style.display = "none"; };
      hide('[data-a="usrow"]');                                        // Sites switch: each bot has its own site now
      if (BOTID === "u") {       // USPS bot: usps.com only, 35 per page - no Track123 speed, no carrier choice, no Sites
        hide('[data-a="whatsec"]'); hideLbl('[data-a="cfirst"]'); 
        const sp = panel.querySelector('[data-a="tabsel"]'); if (sp && sp.closest(".sec")) sp.closest(".sec").style.display = "none";
        const ub = panel.querySelector('[data-a="ubudrow"]'), up = panel.querySelector('[data-a="upacerow"]'); if (ub) ub.style.display = ""; if (up) up.style.display = "";
      } else {                  // Track123 + AfterShip bot: USPS rows are left for the USPS bot
        { const cf = panel.querySelector('[data-a="cfirst"]'); if (cf) { cf.closest("label").style.display = ""; cf.disabled = run; } }   // "Several carriers" always here (v3.7.2 fix)
         hide('[data-a="ubudrow"]'); hide('[data-a="upacerow"]'); hide('[data-a="whatsec"]');
      } }
    scriptCheck().catch(() => {});
  }

  // ---------------- problem shipments of the last run (Exception / Failed attempt / Expired / no movement 7+ days) ----------------
  function paintProbs(p) {
    const el = panel && $('[data-a="probs"]');
    if (!el) return;
    const list = (p && p.list) || [];
    if (!list.length || (p.hiddenAt && p.hiddenAt >= p.at)) { el.style.display = "none"; return; }
    el.style.display = "";
    const rows = list.slice().sort((a, b) => a.row - b.row);
    el.innerHTML = `<div style="display:flex;gap:6px;align-items:center"><b>⚠ ${rows.length} problem shipment${rows.length > 1 ? "s" : ""}</b><span style="opacity:.8">· last run${p.sheet ? " · " + esc(p.sheet) : ""}</span>
        <span style="margin-left:auto"></span><button data-p="copy">Copy list</button><button data-p="x" title="Hide">✕</button></div>
      <div class="pl">${rows.slice(0, 300).map((x) => esc(`Row ${x.row} · ${x.tn} · ${x.why}${x.date && !/days/.test(x.why) ? " · " + x.date : ""}`)).join("\n")}${rows.length > 300 ? "\n… (Copy list has all " + rows.length + ")" : ""}</div>
      <div style="margin-top:4px;opacity:.8">Copy list → paste into any sheet (columns: Row, Tracking, Status, Last event, Problem).</div>`;
    el.querySelector('[data-p="copy"]').onclick = async (e) => {
      const txt = ["Row\tTracking\tStatus\tLast event\tProblem"].concat(rows.map((x) => [x.row, x.tn, x.st, x.date, x.why].join("\t"))).join("\n");
      let ok = false; try { await navigator.clipboard.writeText(txt); ok = true; } catch {}
      if (!ok) { try { const ta = document.createElement("textarea"); ta.value = txt; document.body.appendChild(ta); ta.select(); ok = document.execCommand("copy"); ta.remove(); } catch {} }
      e.target.textContent = ok ? "✓ Copied" : "Copy failed"; setTimeout(() => (e.target.textContent = "Copy list"), 1500);
    };
    el.querySelector('[data-p="x"]').onclick = () => store.set(("sctrk_problems" + SFX), Object.assign({}, p, { hiddenAt: Date.now() }));
  }

  // ---------------- start (sheet page or Track123 page) ----------------
  async function start(arm) {
    stSync();   // the Status-wise run boxes decide
    if (BOTID === "m") { if (cfg.sites === "usps") cfg.sites = ""; cfg.nsUspsOnly = false; }   // old "USPS only" choices belong to the USPS page now (v3.7.3 fix)
    if (arm && job.running) { log("Stop the run first, then turn the timer on.", "warn"); return; }
    if (job.running && job.paused) { await bg({ type: "resume" }); return; }
    if (job.running) return;
    if (!cfg.url && !savedSheets().some((x) => x.url)) { log("Set up the Google Sheet first: ⚙ Settings > Google Sheet.", "bad"); openSettings("sheet"); return; }
    cfg.from = cleanRow($('[data-a="from"]').value); cfg.to = cleanRow($('[data-a="to"]').value);
    if (cfg.from && cfg.to) { cfg.reverse = +cfg.from > +cfg.to; cfg.revAuto = true; }
    if (job.canResume && !canCont()) { await bg({ type: "resetRun" }); job = Object.assign({}, job, { canResume: false, left: 0 }); }   // new rows typed: start fresh, don't continue the old range
    const c = chosenSheet();
    if (c.page && looksExcel()) { log("This is an Excel (.xlsx) file - the bot can't write into it. Use File > Save as Google Sheets and start the bot on the new Google Sheet.", "bad"); return; }
    cfg.lastSheetId = c.sheetId; cfg.lastGid = c.gid; cfg.lastSheetName = c.sheetName; await saveCfg();
    const url = String(c.url || cfg.url || "").trim();
    const req = { url, base: { token: cfg.token, tab: cfg.tab || "", sheetId: c.sheetId || "", gid: c.gid || "",
      cols: { tracking: cfg.colTracking, status: cfg.colStatus, t123: cfg.colT123, delivered: cfg.colDelivered, lastUpdate: cfg.colLast, checked: cfg.colChecked } } };
    const wantDel = stParts().rest.includes("delivered");      // v3.8: "Delivered" ticked in the status list = those rows are checked too
    const skip = String(cfg.skip || "Delivered").split(",").map((s) => s.trim()).filter(Boolean).filter((s) => !(wantDel && /^delivered$/i.test(s)));
    $('[data-a="start"]').disabled = true;
    const carrierRules = cfg.useCarrier === false ? [] : String(cfg.carrierMap || "").split(/\n/).map((l) => l.split("=")).filter((p) => p.length === 2)
      .map(([a, c]) => [a.toLowerCase().replace(/[_\-]+/g, " ").replace(/\s+/g, " ").trim(), c.trim()]).filter(([a, c]) => a && c);
    const prefixRules = String(cfg.prefixMap || "").split(/\n/).map((l) => l.split("=")).filter((p) => p.length === 2)
      .map(([a, c]) => [a.trim().toUpperCase(), c.trim()]).filter(([a, c]) => a && c);
    const couriers = cfg.useCarrier === false || job.canResume || BOTID === "u" ? [] : await courierList();   // (v3.7.2 fix)
    const only = cfg.onlyNF && !cfg.onlyBNF ? ["not found"] : stList();      // one status (In transit, Info received …) from the Check list
    const msg = { type: "startRun", uspsFilter: cfg.uspsFilter, resume: !!job.canResume, req, deliveredText: cfg.style === "simple" ? cfg.deliveredText || "Delivered" : "Delivered", mode: "auto", tabs: cfg.tabs, carrierRules, prefixRules, db: !!cfg.db, only, onlyNF: !cfg.onlyBNF && !!cfg.onlyNF, onlyBlank: !cfg.onlyBNF && !cfg.onlyNF && !!cfg.onlyBlank, onlyBNF: !!cfg.onlyBNF,
      useCarrier: cfg.useCarrier !== false, carrierFirst: !!cfg.carrierFirst, uspsSite: cfg.sites === "usps" || (cfg.useCarrier !== false && uspsMode() !== "t123"), uspsMode: uspsMode(), uspsTabs: ({ normal: 4, slow: 2, steady: 1 })[cfg.uspsPace || "slow"] || 2, uspsBudget: cfg.uspsBudget === undefined ? 3000 : cfg.uspsBudget, uspsPace: cfg.uspsPace || "slow", sites: cfg.useCarrier === false && cfg.sites !== "usps" ? "" : cfg.sites || "", couriers, gentle: cfg.gentle !== false, light: true, ownWindow: cfg.ownWindow !== false, fresh: 0, now: now(),
      from: cfg.from, to: cfg.to, dir: isReverse() ? -1 : 1, skip, sheetName: c.sheetName, sheetId: c.sheetId, rangeText: describeRange(),
      selfTab: SITE === "track" ? myTab : null };
    msg.hist = !!cfg.histNormal;         // 4.0.7: Normal mode writes the Status History only when the box is ticked (24/7 always does)
    msg.cars = carSel();         // 4.0.4: carrier filter
    msg.stSet = stSetArr();      // empty Status + some statuses together: the bot picks them out
    Object.assign(msg, dateArgs());       // v3.8: date filter (sheet script v25)
    if (msg.dateKind) msg.rangeText = (msg.rangeText || "") + dateText();
    if (cfg.nonstop) {        // 24/7: the rows in From / To (empty = whole sheet) top → bottom, every row except finished ones, Track123 + usps.com at the same time
      const nr = nsRange();
      const both = cfg.useCarrier !== false;
      const [pk, pn] = String(cfg.pcSplit || "1/1").split("/").map(Number);
      Object.assign(msg, { nonstop: true, gentle: false, ownWindow: false, nsBreak: cfg.nsBreakOn ? (+cfg.nsBreak || 5) : 0, resume: false, pcIdx: pk || 1, pcOf: pn || 1, uspsOff: cfg.nsUspsOnly ? false : !!cfg.uspsOff, uspsOnly: !!cfg.nsUspsOnly, parts: !!cfg.nsParts, timed: !!cfg.timed, timedMaxH: cfg.timed ? (+(cfg.tm || {}).maxH || 0) : 0, skip: skip.concat(["change tracking number"]), from: nr.from, to: nr.to, dir: nr.dir, only: cfg.onlyNF ? ["not found"] : stList(), onlyNF: false, onlyBlank: !!cfg.onlyBlank, onlyBNF: !!cfg.onlyBNF, sites: "",
        carrierFirst: !!cfg.carrierFirst && BOTID !== "u", uspsMode: both ? "site" : "t123", uspsSite: both, rangeText: nr.text + nsStText() + carText() + dateText() });
      if (!msg.couriers.length && both) msg.couriers = await courierList();
    }
    // scheduled runs repeat the settings of the last ▶ Start (sheet, rows, speed, sites, USPS…)
    if (!job.canResume && !cfg.nonstop) await store.set(("sctrk_lastStart" + SFX), Object.assign({}, msg, { resume: false, selfTab: null, savedAt: Date.now() }));
    if (arm) {                // Timed mode: save today's settings and arm the clock - nothing starts now
      const r0 = await bg({ type: "timerSet", timer: Object.assign({}, cfg.tm, { on: true }), m: Object.assign({}, msg, { resume: false, selfTab: null }) });
      const st0 = $('[data-a="start"]'); if (st0) st0.disabled = false;
      if (r0 && r0.ok) log(r0.next ? `⏱ Timer is on - first start ${new Date(r0.next).toLocaleString([], { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })} (this PC's time). Keep Chrome open.` : "Timer saved, but no start time is set.", r0.next ? "ok" : "warn");
      else log("Couldn't save the timer.", "bad");
      render(); return;
    }
    const r = await bg(msg);
    if (!r.ok && r.error) log("Couldn't start: " + r.error, "bad");
    else if (r && r.ok) job = Object.assign({}, job, { running: true, paused: false });     // show "running" now, the saved state follows
    render();
    if (!r || !r.ok) { const st = $('[data-a="start"]'); if (st) st.disabled = false; }
  }

  // how USPS rows are tracked: Track123 first (the rest on usps.com) - usps.com only - Track123 only
  const uspsMode = () => cfg.sites === "usps" ? "site" : cfg.uspsMode || (cfg.uspsSite === false ? "t123" : "t123first");
  // Track123's own list of carriers (code + name), kept for 3 days - "Uni_Uni" in the sheet -> uniuni
  async function courierList() {
    const K = "sctrk_couriers", c = await store.get(K, null);
    if (c && c.list && c.list.length > 100 && Date.now() - c.at < 3 * 864e5) return c.list;
    try {
      const r = await fetch("https://www.track123.com/tk/api/v2/anonymous/track/list-all-courier", { credentials: "include" }).then((x) => x.json());
      const d = r && r.data;
      const arr = Array.isArray(d) ? d : (d && (d.list || d.records || Object.values(d).find(Array.isArray))) || [];
      const list = arr.filter((x) => x && x.code).map((x) => [String(x.code), String(x.nameEN || x.name || ""), +x.type || 0]);
      if (list.length > 100) { await store.set(K, { at: Date.now(), list }); return list; }
    } catch {}
    return (c && c.list) || [];
  }

  // ---------------- worker (Track123 tabs) ----------------
  // how much text the SITE's page shows - the bot's own chip ("needs a break…") is not counted
  // usps.com's bot-check / half-loaded pages can have no <body> at all - never read .innerText of nothing
  const bodyText = () => { const el = document.body || document.documentElement; return (el && el.innerText) || ""; };
  const pageTextLen = () => Math.max(0, bodyText().trim().length - ((panel && panel.innerText) || "").trim().length);
  const pageBlank = () => pageTextLen() < 40;
  let engineOn = false, navigating = false, lateSent = false, okSent = false, harvestNow = false;   // harvestNow: ■ Stop - hand in what this page has right now
  const brkJit = Math.round(Math.random() * 6000);
  function setCd(text) { if (!panel) return; const el = $('[data-a="cd"]'); el.style.display = ""; $('[data-a="cdt"]').textContent = text; }
  function hideCd() { if (panel) $('[data-a="cd"]').style.display = "none"; }
  function pageTns() {
    try {
      const v = new URL(location.href).searchParams.get("trackNos") || "";
      return v.split(/[,\s]+/).map((s) => s.trim().toUpperCase()).filter(Boolean);
    } catch { return []; }
  }
  async function engine() {
    if (!WORKS || engineOn || navigating) return;
    engineOn = true;
    try {
      while (true) {
        const b = await bg({ type: "take" });
        if (!b || b.stop || (!b.items && !b.wait)) { hideCd(); break; }
        if (b.wait) {
          if (SITE === "usps" && !lateSent) {          // e.g. you reloaded a blank usps.com page yourself: hand in what it shows
            const late = uspsWrites(uspsCards()).out;
            if (late.length) { lateSent = true; const r = await bg({ type: "uspsLate", items: late }); if (r && r.n) setCd(`Picked up ${r.n} result${r.n > 1 ? "s" : ""} from this page ✓`); }
          }
          let k = {}; try { k = JSON.parse(sessionStorage.getItem("sctrk_brk") || "{}"); } catch {}
          if (k.u !== location.href) k = { u: location.href, n: 0 };
          if (SITE === "usps" && !job.paused && performance.now() > 8000 + brkJit + Math.min(25000, k.n * 1500) && !uspsCards().size
              && pageBlank()) {
            if (k.n < 60) {                      // keeps reloading (every ~10-30 s) until the page loads; then the break ends and its results are picked up
              k.n++; sessionStorage.setItem("sctrk_brk", JSON.stringify(k));
              if (k.n % 5 === 1) log(`usps.com page is blank - reloading it until it answers (try ${k.n}).`);
              navigating = true; location.reload(); return;
            }
          }
          if (SITE === "usps" && b.why === "cool" && !okSent && performance.now() > 3000 && pageTextLen() >= 200) {
            okSent = true; if (!/access denied/i.test(document.title)) bg({ type: "uspsOk", at: Date.now() - performance.now() });
          }
          const sec = b.until ? Math.max(1, Math.ceil((b.until - Date.now()) / 1000)) : 0;
          setCd(job.paused ? (job.pausedBy === "user" ? "⏸ Paused - click ▶ Resume" : "Waiting for ▶ Next 100…")
            : b.why === "cool" ? `${SITE === "usps" ? "usps.com" : "Track123"} needs a break - carrying on in ${sec >= 3600 ? Math.floor(sec / 3600) + " h " + Math.ceil((sec % 3600) / 60) + " min" : sec >= 90 ? Math.ceil(sec / 60) + " min" : sec + " s"}`
            : b.why === "retrywait" ? `Giving Track123 time to finish asking the carriers - trying the leftover numbers again in ${sec >= 90 ? Math.ceil(sec / 60) + " min" : sec + " s"}`
            : b.why === "slow" ? "Resting this tab - the bot slowed down (speeds up again by itself)"
            : b.why === "t17wait" ? "AfterShip waits until Track123 has finished this round, then checks the Not found numbers (20 at a time)"
            : b.why === "rest" ? `Short pause · next batch in ${sec} s`
            : job.retryLeft && job.retryAt > Date.now() ? `Nothing to send right now - ${job.retryLeft} number${job.retryLeft > 1 ? "s" : ""} are retried at ${new Date(job.retryAt).toTimeString().slice(0, 5)}`
            : job.inflight ? `No numbers left for this tab - waiting for ${job.inflight} other tab${job.inflight > 1 ? "s" : ""} still checking`
            : "Nothing left to hand out - finishing up…");
          await sleep(b.until ? Math.min(1500, Math.max(300, b.until - Date.now())) : 1500); continue;
        }
        const here = pageTns();
        // usps.com forwards to /tracking/<all the numbers joined together>
        const same = SITE === "usps" ? (/\/tracking\//.test(location.pathname)
            && decodeURIComponent(location.pathname + location.search).replace(/[^A-Za-z0-9]/g, "").toUpperCase().includes(b.tns.join("").toUpperCase()))
            || (() => { const k = uspsCards(); return b.tns.some((t) => k.has(t)); })()      // the results are already on screen
          : SITE === "t17" && ASHIP ? (() => { const h = String(new URLSearchParams(location.search).get("t") || "").toUpperCase(); return b.tns.every((t) => h.includes(t.toUpperCase())); })()
          : SITE === "t17" ? (() => { const h = decodeURIComponent(location.hash || "").toUpperCase(); return b.tns.every((t) => h.includes(t)); })()
          : here.length === b.tns.length && b.tns.every((t) => here.includes(t));
        if (!same) {                                           // open this batch on Track123 - the page reloads and the bot carries on
          const opens = +(sessionStorage.getItem("sctrk_opens") || 0);
          if (b.again && opens >= 3) { sessionStorage.removeItem("sctrk_opens"); await giveBack(b, "Couldn't open this batch on Track123"); continue; }
          sessionStorage.setItem("sctrk_opens", String(b.again ? opens + 1 : 1));
          if (SITE === "usps") sessionStorage.setItem("sctrk_usps", b.tns.join(","));
          navigating = true;        // this page is going away - don't start another engine on it
          setTimeout(() => { navigating = false; maybeWork(true); }, 25000);   // the site didn't load it: try again
          location.href = b.url;
          if (SITE === "t17" && !ASHIP) setTimeout(() => location.reload(), 150);    // 17track only changes the #part - reload so the new numbers load
          return;
        }
        sessionStorage.removeItem("sctrk_opens");
        const ok = SITE === "usps" ? await trackUsps(b) : SITE === "t17" ? await (ASHIP ? trackAS(b) : track17(b)) : await track(b);
        if (!ok || navigating) break;          // stopped, or the page is reloading
        // results are handed in - the loop takes the next 100 straight away
      }
    } finally { engineOn = false; }
  }
  async function giveBack(b, why) {   // a batch that can't be done now: everything goes to the retry list
    log(`${why} - its ${b.items.length} numbers are retried at the end.`, "warn");
    await bg({ type: "result", writes: [], counts: {}, unresolved: b.items.map((it) => Object.assign({}, it, SITE === "t17" ? { site: "t17", t17tries: (it.t17tries || 0) + 1 } : SITE === "usps" ? { blank: (it.blank || 0) + 1 } : { tries: (it.tries || 0) + 1 })) });
  }
  // wait until EVERY number of the batch has its status (or the time limit), then hand the results in
  // 420 + ZIP + USPS number (420891359261290…): Track123 sometimes answers for the number WITHOUT the "420 + ZIP"
  // part (9261290…), so the bot didn't recognise it and the row was left blank. Both forms count as the same number.
  const tnKey = (t) => { t = String(t || "").replace(/\s+/g, "").toUpperCase(); const m = t.match(/^420\d{5}(?:\d{4})?(9[1-5]\d{18,26})$/); return m ? m[1] : t; };
  function getT(map, tn) {
    if (!map) return undefined;
    tn = String(tn || "").toUpperCase();
    if (map.has(tn)) return map.get(tn);
    const k = tnKey(tn);
    for (const [x, v] of map) if (tnKey(x) === k) return v;
    return undefined;
  }
  async function track(b) {
    bg({ type: "state", state: "tracking" });
    const t0 = Date.now(), limit = WAIT_S * 1000;
    let paused = 0, clickedTrack = false, captchaSince = 0, alerted = false, sawCaptcha = false, last = -1, lastCopy = 0, lastHb = 0, lastChange = Date.now();
    const known = (t, screen) => apiStatus(getT(results, t)) || getT(screen, t) !== undefined || getT(copied, t) !== undefined;
    while (true) {
      await sleep(400);
      if (!job.running) { hideCd(); return false; }
      if (Date.now() - lastHb > 10000) { lastHb = Date.now(); bg({ type: "hb" }); }
      if (harvestNow) break;          // ■ Stop: write the statuses this page already shows, the rest go back to the queue
      let screen = screenStatuses();
      // Track123's own "Copy to Excel" text has every number at once - read it every ~2 s while numbers are missing
      if (Date.now() - t0 > 1500 && Date.now() - lastCopy > 2000 && b.tns.some((t) => !known(t, screen))) {
        lastCopy = Date.now(); await copyAll(); screen = screenStatuses();
      }
      const have = b.tns.filter((t) => known(t, screen)).length;
      if (have !== last) { last = have; lastChange = Date.now(); setCd(`Rows ${rowsOf(b)} · statuses ${have}/${b.tns.length}`); }
      if (have === b.tns.length) break;
      if (captchaShown()) {
        paused += 400;
        if (!captchaSince) captchaSince = Date.now();
        if (!alerted && Date.now() - captchaSince > 2500) {
          alerted = true; sawCaptcha = true;
          log("Track123 is showing a security check - please solve it in this tab. The bot waits.", "warn");
          bg({ type: "alert", text: `Track123 tab ${WORKER} needs a security check - solve it there, the bot waits.` });
          bg({ type: "focusTab" });
        }
        continue;
      }
      if (alerted) { alerted = false; bg({ type: "alert", text: "" }); log("Security check done ✓"); }
      captchaSince = 0;
      if (!have && !clickedTrack && Date.now() - t0 - paused > 20000) {      // nothing at all after 20 s: press Track
        const btn = [...document.querySelectorAll("button, a, div[role=button], [class*=track-btn]")].find((x) => !x.closest("#sctrk-bot") && /^\s*track\s*→?\s*$/i.test(x.textContent || "") && x.offsetParent);
        if (btn) { btn.click(); clickedTrack = true; }
      }
      // the numbers still missing: is Track123 still asking the carrier for them (Amazon TBA… often takes 1-2 min)?
      const missing = b.tns.filter((t) => !known(t, screen));
      const asking = missing.filter((t) => { const r = getT(results, t); return r && r.querying; }).length;
      // while Track123 is still asking: wait up to 3 min for the batch (it fills them in by itself) - otherwise 90 s
      if (Date.now() - t0 - paused > (asking ? Math.max(limit, 180000) : limit)) break;
      // most are done and the last few haven't moved for 35 s AND Track123 isn't asking for them any more: hand these in
      if (have >= b.tns.length * 0.8 && Date.now() - lastChange > (asking ? 90000 : 35000)) break;
    }
    await copyAll();     // one last full read (statuses + dates of every number)
    hideCd();
    // build the results
    const screen = screenStatuses(), dates = screenDates();
    const writes = [], counts = {}, unresolved = [];
    let nfAgain = 0, nf17 = 0;
    let noStatus = 0;     // numbers Track123 showed nothing for (not the "Not found → try auto-detect" ones)
    const rowsByTn = new Map();
    b.items.forEach((it) => { const k = it.tn.toUpperCase(); if (!rowsByTn.has(k)) rowsByTn.set(k, []); rowsByTn.get(k).push(it); });
    for (const tn of b.tns) {
      const rec = getT(results, tn), cp = getT(copied, tn);
      const det = okStatus(getT(screen, tn)) || okStatus(cp && cp.status) || okStatus(apiStatus(rec));     // what Track123 shows first
      // a USPS row Track123 couldn't do (no status / Not found): it goes on to usps.com
      if (rowsByTn.get(tn)[0].usps && (!det || /^not found$/i.test(det))) {
        if (!det) noStatus++;
        rowsByTn.get(tn).forEach((it) => unresolved.push({ row: it.row, tn: it.tn, code: "", site: "usps", viaT123: true, tries: 0 }));
        continue;
      }
      if (!det) { noStatus++; rowsByTn.get(tn).forEach((it) => unresolved.push({ row: it.row, tn: it.tn, code: it.code || "", cc: it.cc, ccTried: it.ccTried, autoTried: it.autoTried, tries: (it.tries || 0) + 1 })); continue; }
      // auto-detect said "Not found" and the sheet names a carrier: check it again with that carrier (at the end of the run)
      if (!b.code && /^not found$/i.test(det) && rowsByTn.get(tn)[0].cc && rowsByTn.get(tn)[0].cc !== "usps" && !rowsByTn.get(tn)[0].ccTried) {   // Normal and 24/7: auto-detect said Not found -> Track123 again with the sheet's carrier, then 17track
        rowsByTn.get(tn).forEach((it) => unresolved.push({ row: it.row, tn: it.tn, code: it.cc, cc: it.cc, ccTried: true, autoTried: true, tries: it.tries || 0 }));
        continue;
      }
      // carrier chosen from the sheet but Track123 says "Not found": the sheet's carrier may be wrong - try auto-detect once
      if (b.code && /^not found$/i.test(det) && !rowsByTn.get(tn)[0].autoTried) {
        rowsByTn.get(tn).forEach((it) => unresolved.push({ row: it.row, tn: it.tn, code: "", cc: it.cc || b.code, ccTried: true, autoTried: true, tries: it.tries || 0 }));   // the carrier was tried already - after auto-detect it goes to 17track
        continue;
      }
      // Not found on Track123 -> 17track; if 17track can't find it either the row says "Not found" (red)
      if (/^not found$/i.test(det)) {
        const it0 = rowsByTn.get(tn)[0];
        // USPS numbers: 17track won't show them without a paid account ("Access Restricted") - keep Track123's "Not found"
        const uspsNo = it0.code === "usps" || it0.cc === "usps" || /^(420\d{5}(\d{4})?)?9[1-5]\d{18,26}$/.test(tn) || /^420\d{20,}$/.test(tn);   // 420+ZIP numbers (DHL eCommerce…) are delivered by USPS too
        if (!uspsNo) { nf17++; rowsByTn.get(tn).forEach((it) => unresolved.push({ row: it.row, tn: it.tn, code: "", site: "t17", t17tries: 0 })); continue; }
      }
      const lastEv = rec && (rec.lastDesc || rec.lastTime) ? `${rec.lastDesc || ""}${rec.lastTime ? " (" + rec.lastTime + ")" : ""}`.trim()
        : cp && (cp.event || cp.date) ? `${cp.event || ""}${cp.date ? " (" + cp.date + ")" : ""}`.trim() : "";
      // "Info received" is only a created label. When the newest event says the parcel already left us / is on its way to the carrier's centre, write "Awaiting status" instead (until 4.0.1 it was "Awaiting processing")
      const det2 = /^info received$/i.test(det) && /en.?route|left (the |our |origin )?(facility|warehouse|hub)|departed|picked up|handed (over )?to|dispatched|shipped|on its way to|to (the )?(dhl|carrier|sort|distribution)/i.test(String((rec && rec.lastDesc) || (cp && cp.event) || "")) && !/label (created|printed)|shipment information|order (received|processed)/i.test(String((rec && rec.lastDesc) || (cp && cp.event) || "")) ? "Awaiting status" : det;
      counts[det2] = (counts[det2] || 0) + 1;
      const isDel = /^delivered$/i.test(det);
      const status = cfg.style === "simple" ? (isDel ? cfg.deliveredText || "Delivered" : cfg.notDeliveredText || "not delivered") : det2;
      rowsByTn.get(tn).forEach((it) => writes.push({
        row: it.row, tn: it.tn, status, t123: det, st: det2, del: isDel,
        delivered: isDel && rec ? rec.deliveryTime || rec.lastTime || "" : "",
        last: lastEv, checked: now(),
        // every order gets a date: the one Track123 shows, else its latest event / delivery time, else the day it was checked
        date: getT(dates, tn) || (cp && cp.date) || (rec && (rec.lastTime || rec.deliveryTime)) || now(),
      }));
    }
    if (noStatus) {          // say WHY a number got no status (so a pattern can be fixed)
      const why = [];
      for (const tn of b.tns) {
        if (why.length >= 4) break;
        const rec = getT(results, tn), cp = getT(copied, tn);
        if (okStatus(getT(screen, tn)) || okStatus(cp && cp.status) || okStatus(apiStatus(rec))) continue;
        const card = [...document.querySelectorAll(".result-list-item-container")].find((k) => ((k.querySelector(".tracking-no-text") || {}).textContent || "").replace(/\s+/g, "").toUpperCase() === tn);
        const shown = card ? ((card.querySelector(".status-text") || {}).textContent || "").replace(/\s+/g, " ").trim() : "";
        const r = !rec ? "no reply from Track123" : rec.querying ? "Track123 still asking the carrier" : `Track123 status “${rec.transitStatus || ""}${rec.main ? " / " + rec.main : ""}”`;
        why.push(`${tn}: ${r}${card ? `, page shows “${shown || "nothing"}”` : ", not on the page"}`);
      }
      if (why.length) log(`No status for: ${why.join(" · ")}`, "warn");
    }
    if (!writes.length && apiErrors.length) log(`Track123 said: ${apiErrors[apiErrors.length - 1].msg || apiErrors[apiErrors.length - 1].code}`, "bad");
    const summ = Object.entries(counts).sort((a, c) => c[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(" · ");
    const nsN = unresolved.length - nfAgain - nf17;
    log(`Rows ${rowsOf(b)}${b.code ? ` (${b.code})` : ""}: ${summ || "no statuses"}${nfAgain ? ` · ${nfAgain} Not found - trying again on Track123` : ""}${nf17 ? ` · ${nf17} still Not found - going to AfterShip (end of round)` : ""}${nsN > 0 ? ` · ${nsN} without a status yet (retried at the end)` : ""}`, nsN > 0 ? "warn" : "");
    // tell the dispatcher if Track123 pushed back, so it can slow down by itself
    const retryBatch = (b.items || []).some((x) => (x.tries || 0) > 0 || x.ccTried || x.autoTried);   // leftovers at the end of a round are hard numbers - empty answers there are normal, not a push-back
    const empty = !retryBatch && b.tns.length >= 10 && noStatus > b.tns.length * 0.5;
    // Track123 rate-limit note ("The operation is too frequent and has been restricted") - the bot pauses and lowers tabs
    const frequent = apiErrors.some((e) => /too frequent|has been restricted|frequency|rate.*limit/i.test(String(e.msg || "") + " " + String(e.code || "")));
    await bg({ type: "result", writes, counts, unresolved, signal: { captcha: sawCaptcha, empty, frequent } });
    return true;
  }
  // how far along a status is (for "keep the better one")
  const RANK = (st) => { const t = String(st || "").toLowerCase();
    return /^delivered/.test(t) ? 5 : /pre.?transit|pre.?shipment|info received|pending|label|awaiting/.test(t) ? 2
      : /out for delivery|available for pickup|failed attempt|exception|alert|return/.test(t) ? 4
      : /in transit|transit|expired/.test(t) ? 3 : /not found/.test(t) ? 0 : 1; };
  // ---------------- usps.com: up to 35 numbers on one page ----------------
  const USPS = [   // usps.com's words -> the same statuses Track123 uses
    [/^delivered/i, "Delivered"], [/out for delivery/i, "Out for delivery"], [/available for pickup|ready for pickup/i, "Available for pickup"],
    [/attempt|notice left|missed/i, "Failed attempt"], [/alert|return to sender|returned|undeliverable|exception|refused/i, "Exception"],
    [/awaiting item|label created|pre-shipment|pre shipment/i, "Info received"], [/on the way|in transit|preparing for delivery|accepted|arrived|departed|moving/i, "In transit"],
  ];
  const uspsDate = (t) => {      // "October 20, 2026 8:39 PM" -> "2026-10-20 20:39"
    const m = String(t || "").match(/([A-Za-z]+)\s+(\d{1,2}),\s*(\d{4})(?:[,\s]+(\d{1,2}):(\d{2})\s*([ap]m))?/i);
    if (!m) return "";
    const mon = "january february march april may june july august september october november december".split(" ").indexOf(m[1].toLowerCase()) + 1;
    if (!mon) return "";
    const p = (n) => String(n).padStart(2, "0");
    let h = m[4] ? +m[4] % 12 + (/pm/i.test(m[6]) ? 12 : 0) : null;
    return `${m[3]}-${p(mon)}-${p(+m[2])}` + (h === null ? "" : ` ${p(h)}:${m[5]}`);
  };
  function uspsCards() {
    const out = new Map();
    document.querySelectorAll(".product_summary").forEach((ps) => {
      const c = ps.parentElement || ps, q = (sel) => ((c.querySelector(sel) || {}).innerText || "").replace(/\s+/g, " ").trim();
      const tn = q(".tracking-number").replace(/\s+/g, "").toUpperCase();
      if (!tn) return;
      const head = q(".tb-status"), detail = q(".tb-status-detail"), date = q(".tb-date"), all = (c.innerText || "").replace(/\s+/g, " ");
      let st = "";
      if (/tracking (is )?not available|status not available|label created, not yet in system/i.test(all) && !head) st = "Not found";
      else { const hit = USPS.find(([re]) => re.test(head) || (!head && re.test(detail))); st = hit ? hit[1] : head ? head : ""; }
      out.set(tn, { status: st, head, detail, date: uspsDate(date) });
    });
    return out;
  }
  // ---------------- 17track (numbers Track123 said "Not found" twice) ----------------
  // t.17track.net/en#nums=A,B,… shows one card per number: number, status ("Delivered (7 Days)", "Not found", "Tracking..." while it asks),
  // then the latest date + event. USPS numbers come back "Access Restricted" (17track wants a paid account) - those are NOT marked red.
  const T17_MAP = [[/^delivered/i, "Delivered"], [/^in transit/i, "In transit"], [/^info received/i, "Info received"], [/^pick ?up/i, "Available for pickup"],
    [/^out for delivery/i, "Out for delivery"], [/^undelivered/i, "Failed attempt"], [/^alert/i, "Exception"], [/^expired/i, "Expired"], [/^not found/i, "Not found"]];
  function cards17() {
    const m = new Map();
    document.querySelectorAll('[class*="bg-card"]').forEach((card) => {
      const lines = (card.innerText || "").split("\n").map((s) => s.trim());
      const tn = (lines[0] || "").replace(/\s+/g, "").toUpperCase();
      if (!tn || m.has(tn)) return;
      const raw = lines.slice(1).find((s) => s) || "";
      const busy = !raw || /tracking\.\.\.|tracking…|querying/i.test(raw);
      const st = busy ? "" : ((T17_MAP.find(([re]) => re.test(raw)) || [])[1] || "");
      const date = (lines.find((s) => /^\d{4}-\d{2}-\d{2} \d{1,2}:\d{2}$/.test(s)) || "");
      const di = date ? lines.indexOf(date) : -1, ev = di >= 0 ? (lines.slice(di + 1).find((s) => s && !/^time of delivery/i.test(s)) || "") : "";
      m.set(tn, { st, raw, busy, date, ev, restricted: /access restricted|upgrade your account|usage credits/i.test(card.innerText || "") });
    });
    return m;
  }
  // ---------------- AfterShip (the Not found numbers, 20 at a time) ----------------
  // aftership.com/track?t=A%2CB%2C… shows one summary per number inside the #tracking widget (shadow DOM):
  //   number · status ("Delivered on" / "In transit" / "Not found" …) · date · carrier · last date · status tag
  const AS_ST = ["Delivered", "Out for delivery", "Available for pickup", "Failed attempt", "Exception", "Expired", "In transit", "Info received", "Pending", "Not found"];
  const dmyFirst = (() => { try { return new Intl.DateTimeFormat(navigator.language).formatToParts(new Date(2026, 0, 31))[0].type === "day"; } catch { return false; } })();
  function asDate(s) {        // "11/12/2026 16:09" (day/month or month/day, like this browser) -> "2026-12-11 16:09"
    const m = String(s || "").match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2}))?$/);
    if (!m) return "";
    let d = +m[1], mo = +m[2]; if (!dmyFirst) [d, mo] = [mo, d]; if (mo > 12) [d, mo] = [mo, d];
    const p = (n) => String(n).padStart(2, "0");
    return `${m[3]}-${p(mo)}-${p(d)}${m[4] ? ` ${p(m[4])}:${m[5]}` : ""}`;
  }
  function cardsAS() {
    const m = new Map(), host = document.querySelector("#tracking"), root = host && (host.shadowRoot || host);
    if (!root) return m;
    root.querySelectorAll(".shipment-summary-grid").forEach((g) => {
      const lines = (g.innerText || "").split("\n").map((x) => x.trim()).filter(Boolean);
      const tn = (lines[0] || "").replace(/\s+/g, "").toUpperCase();
      if (!tn || m.has(tn)) return;
      const tag = lines.slice(1).map((x) => AS_ST.find((s) => s.toLowerCase() === x.toLowerCase())).filter(Boolean);
      const st = tag.length ? tag[tag.length - 1] : "";
      const dates = lines.filter((x) => /^\d{1,2}\/\d{1,2}\/\d{4}( \d{1,2}:\d{2})?$/.test(x));
      const last = dates.length ? asDate(dates[dates.length - 1]) : "";
      const carrier = lines.find((x, i) => i > 1 && !AS_ST.some((s) => s.toLowerCase() === x.toLowerCase()) && !/^\d{1,2}\//.test(x) && x !== "-" && !/^delivered on$|^select carrier$|^no information/i.test(x)) || "";
      m.set(tn, { st, raw: lines.slice(1).join(" "), date: last, carrier });
    });
    return m;
  }
  // AfterShip sometimes shows a "Verify you are human" box (Cloudflare). The bot never ticks it - it asks you to, and waits (up to 10 min).
  function asCheck() {
    const host = document.querySelector("#tracking"), root = host && host.shadowRoot;
    const fr = root && root.querySelector(".ptp-captcha-frame");
    const vis = (e) => !!e && e.getClientRects().length > 0 && getComputedStyle(e).visibility !== "hidden";
    return vis(fr) || [...document.querySelectorAll('[id^="TURNSTILE_INSTANCE"]')].some(vis);
  }
  async function trackAS(b) {
    bg({ type: "state", state: "tracking" });
    let t0 = Date.now(), lastHb = 0, cards = new Map(), checkSince = 0, clicked = false;
    while (true) {
      await sleep(1000);
      if (!job.running) { hideCd(); return false; }
      if (Date.now() - lastHb > 10000) { lastHb = Date.now(); bg({ type: "hb" }); }
      cards = cardsAS();
      if (!cards.size && asCheck()) {               // human check on screen: wait for you (the time limit doesn't run)
        if (!checkSince) {
          checkSince = Date.now();
          log("AfterShip is showing “Verify you are human” - please tick it in the AfterShip tab. The bot waits (Track123 carries on).", "warn");
          bg({ type: "alert", text: `AfterShip tab ${WORKER} needs “Verify you are human” - tick it there, the bot waits.` });
          bg({ type: "focusTab" });
        }
        setCd("AfterShip · waiting for you to tick “Verify you are human”");
        if (Date.now() - checkSince > 600000) { bg({ type: "alert", text: "" }); log("AfterShip check not done in 10 min - these numbers are tried again later.", "warn"); break; }
        t0 = Date.now(); continue;
      }
      if (checkSince) { checkSince = 0; bg({ type: "alert", text: "" }); log("AfterShip check done ✓"); }
      if (!cards.size && !clicked && Date.now() - t0 > 15000) {     // nothing after 15 s: press AfterShip's own Track button once
        const root = (document.querySelector("#tracking") || {}).shadowRoot;
        const btn = root && [...root.querySelectorAll("button")].find((x) => /^\s*track\s*$/i.test(x.textContent || ""));
        if (btn) { clicked = true; btn.click(); }
      }
      const late = Date.now() - t0 > 45000;          // "Pending" = AfterShip is still asking - after 45 s it counts as Not found
      const have = b.tns.filter((t) => { const k = getT(cards, t); return k && k.st && (k.st !== "Pending" || late); }).length;
      setCd(`AfterShip · rows ${rowsOf(b)} · ${have}/${b.tns.length} answered`);
      if (have === b.tns.length || harvestNow || Date.now() - t0 > 90000) break;
    }
    const writes = [], unresolved = [], counts = {};
    let red = 0;
    const byTn = new Map();
    b.items.forEach((it) => { const k = it.tn.toUpperCase(); if (!byTn.has(k)) byTn.set(k, []); byTn.get(k).push(it); });
    for (const tn of b.tns) {
      const k = getT(cards, tn), its = byTn.get(tn) || [];
      if (!k || !k.st) { its.forEach((it) => unresolved.push({ row: it.row, tn: it.tn, code: "", site: "t17", t17tries: (it.t17tries || 0) + 1 })); continue; }
      const st = k.st === "Pending" ? "Not found" : k.st;
      if (st === "Not found") {
        counts["Not found"] = (counts["Not found"] || 0) + 1; red++;
        its.forEach((it) => writes.push({ row: it.row, tn: it.tn, status: "Not found", t123: "Not found (Track123 + AfterShip)", st: "Not found", del: false, red: true, checked: now(), date: now() }));
        continue;
      }
      counts[st] = (counts[st] || 0) + 1;
      const isDel = st === "Delivered";
      const status = cfg.style === "simple" ? (isDel ? cfg.deliveredText || "Delivered" : cfg.notDeliveredText || "not delivered") : st;
      its.forEach((it) => writes.push({ row: it.row, tn: it.tn, status, t123: "AfterShip: " + st + (k.carrier ? " (" + k.carrier + ")" : ""), st, del: isDel,
        delivered: isDel ? k.date : "", last: `${k.carrier}${k.date ? " (" + k.date + ")" : ""}`.trim(), checked: now(), date: k.date || now() }));
    }
    const summ = Object.entries(counts).sort((a, c) => c[1] - a[1]).map(([x, v]) => `${x} ${v}`).join(" · ");
    log(`AfterShip · rows ${rowsOf(b)}: ${summ || "no answer"}${red ? ` · ${red} → “Not found” (red)` : ""}${unresolved.length ? ` · ${unresolved.length} no answer yet (tried again)` : ""}`, unresolved.length ? "warn" : "ok");
    await bg({ type: "result", writes, counts, unresolved, signal: {} });
    return true;
  }
  async function track17(b) {
    bg({ type: "state", state: "tracking" });
    const t0 = Date.now(); let lastHb = 0, cards = new Map();
    while (true) {
      await sleep(1000);
      if (!job.running) { hideCd(); return false; }
      if (Date.now() - lastHb > 10000) { lastHb = Date.now(); bg({ type: "hb" }); }
      cards = cards17();
      const have = b.tns.filter((t) => { const k = getT(cards, t); return k && !k.busy; }).length;
      setCd(`17track · rows ${rowsOf(b)} · ${have}/${b.tns.length} answered`);
      if (have === b.tns.length || harvestNow || Date.now() - t0 > 150000) break;
    }
    const writes = [], unresolved = [], counts = {};
    let red = 0, plainNF = 0;
    const byTn = new Map();
    b.items.forEach((it) => { const k = it.tn.toUpperCase(); if (!byTn.has(k)) byTn.set(k, []); byTn.get(k).push(it); });
    for (const tn of b.tns) {
      const k = getT(cards, tn), its = byTn.get(tn) || [];
      if (!k || k.busy || !k.st) { its.forEach((it) => unresolved.push({ row: it.row, tn: it.tn, code: "", site: "t17", t17tries: (it.t17tries || 0) + 1 })); continue; }
      if (k.st === "Not found") {
        counts["Not found"] = (counts["Not found"] || 0) + 1;
        if (k.restricted) {            // 17track won't show it (USPS needs a paid account): keep Track123's "Not found", no red
          plainNF++; its.forEach((it) => writes.push({ row: it.row, tn: it.tn, status: "Not found", t123: "Not found", st: "Not found", del: false, checked: now(), date: now() }));
        } else {
          red++; its.forEach((it) => writes.push({ row: it.row, tn: it.tn, status: "Not found", t123: "Not found (Track123 + 17track)", st: "Not found", del: false, red: true, checked: now(), date: now() }));
        }
        continue;
      }
      counts[k.st] = (counts[k.st] || 0) + 1;
      const isDel = k.st === "Delivered";
      const status = cfg.style === "simple" ? (isDel ? cfg.deliveredText || "Delivered" : cfg.notDeliveredText || "not delivered") : k.st;
      its.forEach((it) => writes.push({ row: it.row, tn: it.tn, status, t123: "17track: " + k.raw, st: k.st, del: isDel,
        delivered: isDel ? k.date : "", last: `${k.ev}${k.date ? " (" + k.date + ")" : ""}`.trim(), checked: now(), date: k.date || now() }));
    }
    const summ = Object.entries(counts).sort((a, c) => c[1] - a[1]).map(([x, v]) => `${x} ${v}`).join(" · ");
    log(`17track · rows ${rowsOf(b)}: ${summ || "no answer"}${red ? ` · ${red} → “Not found” (red)` : ""}${plainNF ? ` · ${plainNF} USPS number(s) 17track won't show (kept “Not found”)` : ""}${unresolved.length ? ` · ${unresolved.length} no answer yet (tried again)` : ""}`, unresolved.length ? "warn" : "");
    await bg({ type: "result", writes, counts, unresolved, signal: {} });
    return true;
  }
  async function trackUsps(b) {
    bg({ type: "state", state: "tracking" });
    const t0 = Date.now();
    let cards = new Map(), last = -1, lastChange = Date.now(), alerted = false, denied = false;
    let lastHb = 0;
    while (true) {
      await sleep(500);
      if (!job.running) { hideCd(); return false; }
      if (Date.now() - lastHb > 10000) { lastHb = Date.now(); bg({ type: "hb" }); }
      if (harvestNow) break;          // ■ Stop: write the statuses this page already shows, the rest go back to the queue
      cards = uspsCards();
      const have = b.tns.filter((t) => cards.has(t) && cards.get(t).status).length;
      if (have !== last) { last = have; lastChange = Date.now(); setCd(`USPS · rows ${rowsOf(b)} · statuses ${have}/${b.tns.length}`); }
      if (have === b.tns.length) break;
      // "Access Denied": usps.com has blocked this PC's connection for now - reloading only makes the block last longer
      if (!cards.size && (/access denied/i.test(document.title) || /access denied[\s\S]{0,300}edgesuite/i.test(bodyText()))) { denied = true; break; }
      // blank page (usps.com's bot check or a page that never finished): the tab does not wait - it reloads again and again
      // (a little longer between tries each time) until the page answers. After 30 tries the batch goes back and the bot rests.
      if (!cards.size && Date.now() - t0 > 10000 && pageBlank()) {
        const key = b.tns.join(",");
        const pv = (sessionStorage.getItem("sctrk_ureload") || "").split("|"), nRe = pv[0] === key ? +pv[1] || 0 : 0;
        if (nRe < 30) {
          sessionStorage.setItem("sctrk_ureload", key + "|" + (nRe + 1));
          const wait = Math.min(40000, 2000 + nRe * 1500) + Math.round(Math.random() * 3000);
          setCd(`USPS · rows ${rowsOf(b)} · page is blank - reloading in ${Math.round(wait / 1000)} s (try ${nRe + 1}/30)…`);
          await sleep(wait);
          if (!job.running) { hideCd(); return false; }
          if (nRe % 5 === 0) log(`Rows ${rowsOf(b)}: usps.com page is blank - reloading until it answers (try ${nRe + 1}/30).`);
          navigating = true; location.reload();
          return false;
        }
        break;
      }
      // the page loaded but the numbers were never searched (usps.com showed its empty form / dropped the numbers): open the batch link again
      if (!cards.size && Date.now() - t0 > 20000 && !pageBlank()) {
        const key = b.tns.join(","), pv = (sessionStorage.getItem("sctrk_unav") || "").split("|"), n = pv[0] === key ? +pv[1] || 0 : 0;
        if (n < 3) {
          sessionStorage.setItem("sctrk_unav", key + "|" + (n + 1));
          log(`Rows ${rowsOf(b)}: usps.com did not search these numbers - opening them again (${n + 1}/3).`, "warn");
          navigating = true; location.href = b.url;
          return false;
        }
      }
      if (!cards.size && Date.now() - t0 > 30000) break;
      if (Date.now() - t0 > 60000) break;
      if (have && Date.now() - lastChange > 6000) break;
    }
    hideCd();
    const writes = [], counts = {}, unresolved = [];
    let noStatus = 0;
    const rowsByTn = new Map();
    b.items.forEach((it) => { const k = it.tn.toUpperCase(); if (!rowsByTn.has(k)) rowsByTn.set(k, []); rowsByTn.get(k).push(it); });
    for (const tn of b.tns) {
      const c = cards.get(tn);
      // blank page: usps.com didn't show the numbers at all - not the number's fault, so it doesn't use up a try
      if (!cards.size) { noStatus++; rowsByTn.get(tn).forEach((it) => unresolved.push(Object.assign({}, it, { blank: (it.blank || 0) + 1 }))); continue; }
      if (!c || !c.status) { noStatus++; rowsByTn.get(tn).forEach((it) => unresolved.push(Object.assign({}, it, { tries: (it.tries || 0) + 1 }))); continue; }
      const det = c.status;
      counts[det] = (counts[det] || 0) + 1;
      const isDel = /^delivered$/i.test(det);
      const status = cfg.style === "simple" ? (isDel ? cfg.deliveredText || "Delivered" : cfg.notDeliveredText || "not delivered") : det;
      rowsByTn.get(tn).forEach((it) => {
        const w = {
          row: it.row, tn: it.tn, status, st: det, del: isDel, t123: [c.head, c.detail].filter(Boolean).join(" · "),
          delivered: isDel ? c.date : "", last: [c.detail, c.date].filter(Boolean).join(" (") + (c.detail && c.date ? ")" : ""),
          checked: now(), date: c.date || now(),
        };
        writes.push(w);
      });
    }
    const summ = Object.entries(counts).sort((a, c) => c[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(" · ");
    log(cards.size ? `Rows ${rowsOf(b)} (usps.com): ${summ || "no statuses"}${unresolved.length ? ` · ${unresolved.length} without a status yet (retried at the end)` : ""}`
      : denied ? `Rows ${rowsOf(b)}: usps.com answered “Access Denied” - these ${b.tns.length} are tried again after the wait.`
      : `Rows ${rowsOf(b)}: usps.com kept the page blank - these ${b.tns.length} are tracked again later (not skipped).`, unresolved.length ? "warn" : "");
    await bg({ type: "result", writes, counts, unresolved, signal: { captcha: false, denied, blank: !cards.size, empty: b.tns.length >= 5 && noStatus > b.tns.length * 0.5 } });
    sessionStorage.removeItem("sctrk_usps"); sessionStorage.removeItem("sctrk_ureload"); sessionStorage.removeItem("sctrk_unav");
    return true;
  }
  const rowsOf = (b) => { const r = b.items.map((x) => x.row); return `${Math.min(...r)}–${Math.max(...r)}`; };

  // ---------------- usps.com "Write to sheet" button (numbers you tracked on usps.com yourself) ----------------
  // Paste up to 35 numbers on usps.com yourself, press the button: every number's status, latest event and
  // date go into the rows of the chosen Google Sheet that have that tracking number (found anywhere in the sheet).
  function uspsWrites(cards) {
    const out = [], counts = {};
    cards.forEach((c, tn) => {
      if (!c.status) return;
      const isDel = /^delivered$/i.test(c.status);
      counts[c.status] = (counts[c.status] || 0) + 1;
      out.push({
        row: 0, tn, st: c.status, del: isDel,
        status: cfg.style === "simple" ? (isDel ? cfg.deliveredText || "Delivered" : cfg.notDeliveredText || "not delivered") : c.status,
        t123: [c.head, c.detail].filter(Boolean).join(" · "),
        delivered: isDel ? c.date : "", last: [c.detail, c.date].filter(Boolean).join(" (") + (c.detail && c.date ? ")" : ""),
        checked: now(), date: c.date || now(),
      });
    });
    return { out, counts };
  }
  function uspsButton() {
    if (SITE !== "usps" || !panel) return;
    const box = $('[data-a="uw"]'), btn = $('[data-a="uwbtn"]'), txt = $('[data-a="uwt"]'), msg = $('[data-a="uwmsg"]');
    if (!box) return;
    let busy = false;
    const say = (t, cls) => { msg.style.display = t ? "" : "none"; msg.innerHTML = t; msg.style.borderColor = cls === "bad" ? "#FCA5A5" : cls === "ok" ? "#86EFAC" : "#E2E8F0"; };
    const refresh = () => {
      if (busy) return;
      if (WORKER) { box.style.display = "none"; return; }          // the bot's own usps.com tabs: no button
      const cards = uspsCards(), n = [...cards.values()].filter((c) => c.status).length;
      // always shown on usps.com tracking pages (so you can see the bot is there), active once results are read
      box.style.display = cards.size || /\/tracking|trackconfirm/i.test(location.pathname) ? "" : "none";
      txt.textContent = n ? `Write ${n} result${n > 1 ? "s" : ""} to sheet` : cards.size ? "Waiting for results…" : "No results read on this page";
      btn.disabled = !n;
    };
    btn.onclick = async () => {
      const cards = uspsCards(), { out, counts } = uspsWrites(cards);
      if (!out.length) return;
      const t = target();
      busy = true; btn.disabled = true; txt.textContent = `Writing ${out.length}…`; say("");
      const r = await sheet("update", { items: out });
      busy = false;
      if (r.ok) {
        const miss = r.missing || [], wrote = out.length - miss.length;
        const summ = Object.entries(counts).sort((a, c) => c[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(" · ");
        say(`<b>✓ ${wrote} written</b> to “${esc(t.sheetName || "the sheet")}”${r.written > wrote ? ` (${r.written} rows - some numbers are on more than one row)` : ""}<br>${esc(summ)}`
          + (miss.length ? `<br><span style="color:#B45309">${miss.length} not in the sheet: ${esc(miss.slice(0, 8).join(", "))}${miss.length > 8 ? "…" : ""}</span>` : ""), "ok");
        log(`usps.com page written by hand to the sheet: ${wrote} number(s) - ${summ}${miss.length ? ` · ${miss.length} not found in the sheet` : ""}`, "ok");
      } else {
        say(`<b>Couldn't write:</b> ${esc(r.error || "no reply")}`, "bad");
      }
      refresh();
    };
    refresh();
    setInterval(refresh, 1500);
  }

  // ---------------- settings ----------------
  function openSettings(tabWanted) {
    let ov = panel.querySelector(".sett");
    if (ov && typeof tabWanted !== "string") { ov.remove(); return; }
    if (ov) ov.remove();
    ov = document.createElement("div");
    ov.className = "sett";
    panel.appendChild(ov);
    const place = () => {
      const r = panel.getBoundingClientRect(), room = r.left - 24;
      ov.style.width = Math.max(300, Math.min(420, room)) + "px";
      ov.style.right = (room >= 300 ? window.innerWidth - r.left + 12 : 12) + "px";
    };
    if (SITE !== "side") { place(); window.addEventListener("resize", place); }
    let tab = typeof tabWanted === "string" ? tabWanted : "sheet";
    const f = (label, html, hint) => `<div class="f"><div>${label}</div>${html}${hint ? `<div class="hint">${hint}</div>` : ""}</div>`;
    const inp = (k, ph, extra) => `<input data-k="${k}" value="${esc(cfg[k])}" placeholder="${esc(ph || "")}" ${extra || ""}>`;
    function draw() {
      let h = `<div class="row tabs" style="margin-bottom:4px">${[["sheet", "Google Sheet"], ["cols", "Columns & status"], ["sched", "Schedule"], ["db", "Database"], ["cnt", "Counter"], ["team", "Team"]]
        .map(([k, t]) => `<button data-t="${k}" class="${tab === k ? "p" : ""}">${t}</button>`).join("")}<span style="margin-left:auto;cursor:pointer;font-size:15px" data-x>✕</span></div>`;
      if (tab === "sheet") {
        h += f("Web app link", inp("url", "https://script.google.com/macros/s/…/exec"), "From the sheet: Extensions > Apps Script > Deploy (see GOOGLE SHEET SETUP.txt).")
          + f("Password", inp("token", "shipcube"), "Same as TOKEN at the top of the script.")
          + `<div class="card"><b>Your sheets</b> - pick one in the panel's <b>Sheet</b> box to switch.
              <div class="hint">Sheet link = the address of the Google Sheet (open the tab you want, copy the link). Own web app link only if that sheet has its own script - otherwise leave it empty.</div>
              ${(cfg.sheets || []).map((x, i) => `<div style="border-top:1px solid var(--line);margin-top:8px;padding-top:6px">
                <div class="row"><input data-sh="${i}" data-f="name" value="${esc(x.name)}" placeholder="Name" style="flex:1;font-weight:600"><span style="cursor:pointer;color:var(--mute)" data-shdel="${i}" title="Remove">✕</span></div>
                <input data-sh="${i}" data-f="link" value="${esc(x.link)}" placeholder="Sheet link: https://docs.google.com/spreadsheets/d/…/edit#gid=0" style="width:100%;margin-top:4px">
                <input data-sh="${i}" data-f="url" value="${esc(x.url)}" placeholder="own web app link (optional)" style="width:100%;margin-top:4px">
                <div class="row" style="margin-top:4px"><button data-shtest="${i}" style="padding:3px 9px;font-size:12px">Test</button><span class="hint" data-shout="${i}"></span></div></div>`).join("")}
              <div class="row" style="margin-top:8px"><button data-s="addsheet" style="padding:3px 9px;font-size:12px">+ Add sheet</button>${onSheet() ? `<button data-s="addthis" style="padding:3px 9px;font-size:12px">+ Add this sheet</button>` : ""}</div></div>`
          + f("Tab name", inp("tab", "empty = first tab"), "Only for a sheet link without #gid=… (the tab is otherwise taken from the link / the open tab).")
          + `<div class="row" style="margin-top:10px"><button class="p" data-s="save">Save</button><button data-s="test">Test connection</button></div><div data-s="out" class="hint" style="font-size:12px"></div>`;
      } else if (tab === "cols") {
        h += `<div class="hint" style="font-size:12px">Columns are found by their heading (<b>Tracking Number</b>, <b>Status</b>). Type a letter only if you want to force a column.</div>
          <div class="grid2">${f("Tracking number column", inp("colTracking", "auto (F)", 'maxlength="3"'))}${f("Status column", inp("colStatus", "auto (G)", 'maxlength="3"'))}</div>
          ${f("What to write in Status", `<select data-k="style"><option value="track123">Exact Track123 status (Delivered, In transit, Info received, Out for delivery, Expired, Not found…)</option><option value="simple">Only two words: Delivered / not delivered</option></select>`)}
          <div class="grid2" data-simple>${f("Text when delivered", inp("deliveredText", "Delivered"))}${f("Text when not delivered", inp("notDeliveredText", "not delivered"))}</div>
          ${f("“Skip finished rows” = Status is", inp("skip", "Delivered"), "Rows with these statuses are not tracked again when the tick box is on. Comma separated.")}
          <div class="card"><label style="font-weight:600"><input type="checkbox" data-k2="useCarrier"> Choose the carrier from the sheet's <b>Carrier</b> column</label>
            <div class="hint">The bot reads the Carrier (or Shipper / Courier) column and picks that carrier on Track123 instead of auto-detect - no more "Not found" from a wrong guess.
            <b>Automatic:</b> any carrier name is matched to Track123's own list of ~2,400 carriers (Uni_Uni, UNIUNI, uni uni → UniUni · OnTrac · Veho · GOFO …). New carriers work without adding anything.
            <div style="margin-top:6px"><b>Built in</b> (always on, no need to type them): ${[["uni_uni", "UniUni"], ["gofo", "GOFO"], ["amazon_shipping_api_v2 / any amazon…", "Amazon Shipping + Amazon MCF"], ["dhl_ecommerce", "DHL eCommerce US"], ["ups", "UPS"], ["fedex", "FedEx"]].map(([a, b]) => `<code>${a}</code> → ${b}`).join(" · ")}</div>
            <div style="margin-top:6px">Lines below are only for <b>exceptions</b> (they win): <b>word in your Carrier column = Track123 code</b>, "auto" = let Track123 detect. If a chosen carrier says Not found, the bot tries auto-detect once.</div></div>
            <textarea data-k="carrierMap" style="width:100%;height:120px;font:11.5px Consolas,monospace;margin-top:4px">${esc(cfg.carrierMap)}</textarea>
            <div class="hint">Codes: DHL eCommerce US = dhlglobalmail · DHL Express = dhl · USPS = usps · UPS = ups · FedEx = fedex · UniUni = uniuni · GOFO = gofo-express. The log names any carrier it couldn't recognise.</div></div>
          <div class="card"><b>Carrier from tracking-number prefix</b>
            <div class="hint">Used when the <b>Carrier</b> column is empty or missing. One line per prefix: <b>PREFIX = carrier</b> (Track123's carrier name as shown on its site, or its code). The prefix is matched at the START of the tracking number, case does not matter. The log will say "prefix: TBA → amazon…" when it kicks in.</div>
            <textarea data-k="prefixMap" style="width:100%;height:70px;font:11.5px Consolas,monospace;margin-top:4px">${esc(cfg.prefixMap)}</textarea>
            <div class="hint">Nothing here is fixed - delete or change any line. Suggested: <code>TBA = Amazon Shipping + Amazon MCF</code>. Add more as you find them (e.g. <code>1Z = ups</code>, <code>92 = usps</code>). "auto" = let Track123 detect.</div></div>
          <div class="card"><b>USPS only: which numbers go to usps.com</b>
            <div class="hint">In a <b>USPS only</b> run the bot skips numbers that belong to another carrier (Amazon TBA…, UPS, UniUni, DHL) - they are never searched on usps.com and stay as they are in the sheet. One line per carrier: <b>carrier = number prefixes</b> (comma separated; <code>1-8</code> means digits 1 to 8). Only numbers that start with a USPS prefix (9) <b>and</b> whose Carrier is empty or one of usps, usps modem, endicia, shippo usps go to usps.com - nothing else, in any run. Edit or add lines any time.</div>
            <textarea data-k="uspsFilter" style="width:100%;height:130px;font:11.5px Consolas,monospace;margin-top:4px">${esc(cfg.uspsFilter)}</textarea></div>
          <div class="card"><b>Optional extra columns</b> - add the heading to the sheet and the bot fills it (or type a letter):
            <div class="grid2">${f("Track123 Status", inp("colT123", "heading", 'maxlength="3"'))}${f("Delivered Date", inp("colDelivered", "heading", 'maxlength="3"'))}${f("Last Update", inp("colLast", "heading", 'maxlength="3"'))}${f("Checked On", inp("colChecked", "heading", 'maxlength="3"'))}</div></div>
          <div class="row" style="margin-top:10px"><button class="p" data-s="save">Save</button><button data-s="test">Check columns</button></div><div data-s="out" class="hint" style="font-size:12px"></div>`;
      } else if (tab === "sched") {
        const sc = cfg.schedule || {};
        h += `<div class="hint" style="font-size:12px;margin-top:6px">The bot starts a run by itself at this time, with the <b>same settings as your last ▶ Start</b> (sheet, rows, speed, sites, USPS…). Press ▶ Start once by hand after changing settings so the schedule uses them.<br>Chrome must be open and the PC awake (the side panel can be closed). You get a notification when it's done.</div>
          <label style="display:flex;gap:6px;margin-top:10px;font-weight:600"><input type="checkbox" data-sc="on" ${sc.on ? "checked" : ""}> Run automatically</label>
          <div class="grid2">${f("Time", `<input type="time" data-sc="time" value="${esc(sc.time || "08:30")}">`)}${f("Days", `<select data-sc="days"><option value="daily">Every day</option><option value="weekdays">Mon - Fri</option><option value="monsat">Mon - Sat</option></select>`)}</div>
          <div class="row" style="margin-top:10px"><button class="p" data-s="schedsave">Save schedule</button></div><div data-s="schedout" class="hint" style="font-size:12px"></div>`;
      } else if (tab === "db") {
        h += `<div class="hint" style="font-size:12px">Save every run's rows to your <b>Firebase</b> database. The sheet keeps working either way; if the database can't be reached, the sheet is still updated and the bot retries on the next run.</div>
          <label style="display:flex;gap:6px;margin-top:10px;font-weight:600"><input type="checkbox" data-k2="db"> Save to database too</label>
          ${f("Cloud Functions base link", inp("dbUrl", "https://us-central1-<project>.cloudfunctions.net"), "The part BEFORE /sync. See firebase/DEPLOY.txt in the bot folder.")}
          ${f("Firebase Web API key", inp("dbApiKey", "AIzaSy…"), "From Firebase Console > Project settings > Web app > apiKey. Not a secret.")}
          ${f("Your @shipcube.com email", inp("dbEmail", "you@shipcube.com"))}
          ${f("Password (used once, not stored)", `<input type="password" data-dbp placeholder="(sign in)" autocomplete="current-password" style="width:100%">`)}
          <div class="row" style="margin-top:10px"><button class="p" data-s="dbsignin">Sign in</button><button data-s="dbtest">Test connection</button><button data-s="dbout">Sign out</button></div>
          <div data-s="dbstatus" class="hint" style="font-size:12px;margin-top:6px"></div>`;
      } else if (tab === "cnt") {
        h += `<div class="hint" style="font-size:12px">How many tracking numbers the bot got a status for - counted on this PC, per day. Track123 and usps.com are counted apart.</div>
          <div class="row" style="margin-top:8px"><button data-cs="track" class="${cntSite === "track" ? "p" : ""}">Track123</button><button data-cs="usps" class="${cntSite === "usps" ? "p" : ""}">USPS (usps.com)</button></div>
          <div data-cnt style="margin-top:8px" class="hint">Loading…</div>
          <div class="row" style="margin-top:10px"><button data-s="cntreset">Reset this counter</button></div>`;
      } else {
        h += `<div style="margin-top:6px">Set the bot up once for every PC:</div>
          <div class="hint" style="font-size:12px">1. Fill in Google Sheet + Columns here.<br>2. Click the button → <b>team-settings.json</b> downloads.<br>3. Put it in the bot folder (replace the old one), copy the folder to the other PCs and load / reload it in chrome://extensions.</div>
          <div class="row" style="margin-top:10px"><button class="p" data-s="team">Download team settings</button></div>`;
      }
      ov.innerHTML = h;
      ov.querySelectorAll("[data-t]").forEach((b) => b.onclick = () => { collect(); tab = b.dataset.t; draw(); });
      ov.querySelector("[data-x]").onclick = () => ov.remove();
      ov.querySelectorAll("[data-k2]").forEach((el) => { el.checked = cfg[el.dataset.k2] !== false; });
      const sel = ov.querySelector('[data-k="style"]');
      if (sel) { sel.value = cfg.style; const tog = () => { const s = ov.querySelector("[data-simple]"); if (s) s.style.display = sel.value === "simple" ? "" : "none"; }; sel.onchange = tog; tog(); }
      const out = ov.querySelector('[data-s="out"]');
      const sv = ov.querySelector('[data-s="save"]');
      if (sv) sv.onclick = async () => {
        collect(); await saveCfg(); render();
        if (fixedLinks.length) { draw(); ov.querySelector('[data-s="out"]').innerHTML = `<span class="bad">You pasted the web app link (script.google.com…) into a “Sheet link” box - I moved it. A Sheet link is the address of the Google Sheet itself: docs.google.com/spreadsheets/d/…</span>`; return; }
        out.innerHTML = `<span class="ok">Saved ✓</span>`;
      };
      const ts = ov.querySelector('[data-s="test"]');
      if (ts) ts.onclick = async () => {
        collect(); await saveCfg(); out.textContent = "Testing…";
        const r = await sheet("ping");
        if (!r.ok) { out.innerHTML = `<span class="bad">${esc(r.error)}</span>`; return; }
        const c = r.columns || {};
        const miss = ["tracking", "status"].filter((k) => !c[k]);
        out.innerHTML = `<span class="${miss.length ? "bad" : "ok"}">Connected to “${esc(r.file || "")}” › tab “${esc(r.sheet)}” ${miss.length ? "- missing: " + miss.join(", ") : "✓"}</span><br>
          Headings on sheet row ${r.headerRow}, orders on sheet rows ${r.firstRow} → ${r.lastRow}<br>${Object.entries(c).map(([k, v]) => `${esc(k)}: <b>${esc(v)}</b>`).join("<br>")}`;
      };
      const addS = ov.querySelector('[data-s="addsheet"]');
      if (addS) addS.onclick = () => { collect(); cfg.sheets = (cfg.sheets || []).concat([{ name: "Sheet " + ((cfg.sheets || []).length + 1), link: "", url: "" }]); draw(); };
      const addT = ov.querySelector('[data-s="addthis"]');
      if (addT) addT.onclick = () => { collect(); const p = pageSheet(); cfg.sheets = (cfg.sheets || []).concat([{ name: p.sheetName || "This sheet", link: here().href.split("?")[0], url: "" }]); draw(); };
      ov.querySelectorAll("[data-shdel]").forEach((b) => b.onclick = () => { collect(); cfg.sheets.splice(+b.dataset.shdel, 1); if (String(cfg.sheetSel) === b.dataset.shdel) cfg.sheetSel = "page"; draw(); });
      ov.querySelectorAll("[data-shtest]").forEach((b) => b.onclick = async () => {
        collect(); await saveCfg(); render();
        const i = +b.dataset.shtest, x = cfg.sheets[i], o = ov.querySelector(`[data-shout="${i}"]`), pl = parseLink(x.link);
        if (!pl.sheetId) { draw(); const o2 = ov.querySelector(`[data-shout="${i}"]`); if (o2) o2.innerHTML = `<span class="bad">Paste the Google Sheet's own link here (docs.google.com/spreadsheets/d/…), not the web app link</span>`; return; }
        o.textContent = "Testing…";
        const r = await sheet("ping", {}, { sheetId: pl.sheetId, gid: pl.gid, url: x.url });
        o.innerHTML = r.ok ? `<span class="${r.columns && r.columns.tracking && r.columns.status ? "ok" : "bad"}">“${esc(r.file || "")}” › ${esc(r.sheet)} · rows ${r.firstRow} → ${r.lastRow} · ${esc(Object.values(r.columns || {}).join(", "))}</span>` : `<span class="bad">${esc(r.error)}</span>`;
      });
      const dsel = ov.querySelector('[data-sc="days"]');
      if (dsel) dsel.value = (cfg.schedule && cfg.schedule.days) || "daily";
      const ss = ov.querySelector('[data-s="schedsave"]');
      if (ss) {
        const so = ov.querySelector('[data-s="schedout"]');
        const show = async (next) => {
          const last = await store.get(("sctrk_lastStart" + SFX), null);
          so.innerHTML = (next ? `<span class="ok">Next run: ${new Date(next).toLocaleString([], { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}</span>` : "Schedule is off.")
            + (cfg.schedule && cfg.schedule.on ? (last ? `<br>Uses the settings of your Start on ${new Date(last.savedAt).toLocaleString()} - ${esc(last.sheetName || "sheet")} · ${esc(last.rangeText || "")}` : `<br><span class="bad">Press ▶ Start once by hand - the schedule repeats that Start's settings.</span>`) : "");
        };
        ss.onclick = async () => {
          cfg.schedule = { on: ov.querySelector('[data-sc="on"]').checked, time: ov.querySelector('[data-sc="time"]').value || "08:30", days: dsel.value };
          await saveCfg();
          const r = await bg({ type: "schedule", sched: cfg.schedule });
          show(r && r.next);
        };
        store.get(("sctrk_schedNext" + SFX), 0).then((n) => show(cfg.schedule && cfg.schedule.on ? n : 0));
      }
      const tm = ov.querySelector('[data-s="team"]');
      if (tm) tm.onclick = () => {
        const blob = new Blob([JSON.stringify(Object.assign({}, cfg, { savedAt: Date.now() }), null, 2)], { type: "application/json" });
        const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = "team-settings.json"; document.body.appendChild(a); a.click();
        setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
      };

      const dbStat = ov.querySelector('[data-s="dbstatus"]');
      const dbShow = async () => { if (!dbStat) return; const r = await bg({ type: "dbStatus" }); dbStat.innerHTML = r && r.signedIn ? `<span class="ok">Signed in as ${esc(r.email)} ✓</span>${r.synced ? ` · ${r.synced} rows synced this run` : ""}${r.alert ? `<br><span class="bad">${esc(r.alert)}</span>` : ""}` : `<span class="warn">Not signed in</span>`; };
      const dbIn = ov.querySelector('[data-s="dbsignin"]');
      if (dbIn) dbIn.onclick = async () => {
        collect(); await saveCfg();
        const pw = ov.querySelector("[data-dbp]"); const r = await bg({ type: "dbSignIn", email: cfg.dbEmail, password: (pw && pw.value) || "", url: cfg.dbUrl, apiKey: cfg.dbApiKey });
        if (pw) pw.value = "";
        if (dbStat) dbStat.innerHTML = r && r.ok ? `<span class="ok">Signed in as ${esc(r.email)} ✓</span>` : `<span class="bad">${esc((r && r.error) || "sign-in failed")}</span>`;
      };
      const dbTe = ov.querySelector('[data-s="dbtest"]');
      if (dbTe) dbTe.onclick = async () => { await dbShow(); };
      const dbOut = ov.querySelector('[data-s="dbout"]');
      if (dbOut) dbOut.onclick = async () => { await bg({ type: "dbSignOut" }); await dbShow(); };
      if (tab === "db") dbShow();
      if (tab === "cnt") {
        ov.querySelectorAll("[data-cs]").forEach((x) => x.onclick = () => { cntSite = x.dataset.cs; draw(); });
        const rs = ov.querySelector('[data-s="cntreset"]'); let armed = 0;
        if (rs) rs.onclick = async () => {
          if (!armed) { armed = 1; rs.textContent = "Click again to reset " + (cntSite === "usps" ? "USPS" : "Track123") + " counter"; setTimeout(() => { armed = 0; if (rs.isConnected) rs.textContent = "Reset this counter"; }, 5000); return; }
          await bg({ type: "resetCounter", site: cntSite }); armed = 0; rs.textContent = "Reset this counter"; cntShow();
        };
        cntShow();
        const iv = setInterval(() => { if (!ov.isConnected || tab !== "cnt") clearInterval(iv); else cntShow(); }, 3000);
      }
    }
    let cntSite = "track";
    async function cntShow() {
      const box = ov.querySelector("[data-cnt]"); if (!box) return;
      const r = await bg({ type: "getCounter" }); if (!r || !r.ctr) { box.textContent = "No counter data yet."; return; }
      const s = cntSite, days = r.ctr.days || {}, fmt = (d) => d.toLocaleDateString("en-CA");
      const sum = (n) => { const o = { n: 0, del: 0, nf: 0 }; for (let i = 0; i < n; i++) { const d = new Date(); d.setDate(d.getDate() - i); const x = (days[fmt(d)] || {})[s]; if (x) { o.n += x.n; o.del += x.del; o.nf += x.nf; } } return o; };
      const all = { n: 0, del: 0, nf: 0 }; Object.values(days).forEach((d) => { const x = d[s]; if (x) { all.n += x.n; all.del += x.del; all.nf += x.nf; } });
      const yd = new Date(); yd.setDate(yd.getDate() - 1); const y = (days[fmt(yd)] || {})[s] || { n: 0, del: 0, nf: 0 }, t = sum(1);
      
      const row = (l, o) => `<tr><td>${l}</td><td style="text-align:right"><b>${o.n.toLocaleString()}</b></td><td style="text-align:right">${o.del.toLocaleString()}</td><td style="text-align:right">${o.nf.toLocaleString()}</td></tr>`;
      box.innerHTML = `<table style="width:100%;border-collapse:collapse;font-size:12.5px"><tr style="color:var(--mute)"><td></td><td style="text-align:right">Tracked</td><td style="text-align:right">Delivered</td><td style="text-align:right">Not found</td></tr>${row("Today", t)}${row("Yesterday", y)}${row("Last 7 days", sum(7))}${row("Last 30 days", sum(30))}</table><div style="margin-top:6px">Only the last 31 days are kept (older days are deleted automatically). “Tracked” = numbers that got a status (including Not found).</div>`;
    }
    let fixedLinks = [];
    function collect() {
      ov.querySelectorAll("[data-sh]").forEach((el) => { const x = cfg.sheets[+el.dataset.sh]; if (x) x[el.dataset.f] = el.value.trim(); });
      fixedLinks = [];
      (cfg.sheets || []).forEach((x, i) => {
        if (/script\.google\.com\/macros/i.test(x.link || "")) {     // that's the web app link, not the sheet's link
          const w = x.link.replace(/\s+/g, ""); x.link = "";
          const main = ov.querySelector('[data-k="url"]');
          if (main && !main.value.trim()) main.value = w; else if (main && main.value.trim() !== w) x.url = w;
          fixedLinks.push(i);
        }
      });
      ov.querySelectorAll("[data-k2]").forEach((el) => { cfg[el.dataset.k2] = el.checked; });
      ov.querySelectorAll("[data-k]").forEach((el) => {
        const k = el.dataset.k; let v = el.value.trim();
        if (/^col/.test(k)) v = v.toUpperCase().replace(/[^A-Z]/g, "");
        if (k === "url") v = v.replace(/\s+/g, "");
        cfg[k] = v;
      });
    }
    draw();
  }

  // ---------------- boot ----------------
  async function boot() {
    try { theme = (await store.get("sctrk_theme", null)) || "auto"; } catch {}
    cfg = Object.assign({}, DEFAULTS, await store.get(CFG_KEY, null) || (BOTID === "u" ? Object.assign(await store.get("sctrk_cfg", {}), { timed: false }) : {}));
    if (!(await store.get("sctrk_theme", null)) && cfg.theme) theme = cfg.theme;   // older saved choice
    delete cfg.skipDelivered; if (!String(cfg.uspsFilter || '').trim()) cfg.uspsFilter = DEFAULTS.uspsFilter;
    try {   // team settings file in the bot folder (newer than this PC's settings wins)
      const r = await fetch(chrome.runtime.getURL("team-settings.json"));
      if (r.ok) { const t = await r.json(); if (t && (t.savedAt || 0) > (cfg.savedAt || 0)) { cfg = Object.assign({}, DEFAULTS, t); await store.set(CFG_KEY, cfg); setTimeout(() => log("Team settings loaded ✓", "ok"), 300); } }
    } catch {}
    if (!String(cfg.url || "").trim()) { cfg.url = DEFAULT_URL; await store.set(CFG_KEY, cfg); }
    if (newLink(cfg.url) !== cfg.url) { cfg.url = newLink(cfg.url); await store.set(CFG_KEY, cfg); setTimeout(() => log("Sheet script link updated to the new one ✓", "ok"), 400); }
    if (!cfg.cfgV) { cfg.style = "track123"; cfg.cfgV = 2; await store.set(CFG_KEY, cfg); }
    if ((cfg.cfgV || 0) < 4) {   // v4: Expired is final too - skip it like Delivered
      if (/^\s*delivered\s*$/i.test(String(cfg.skip || "Delivered"))) cfg.skip = "Delivered, Expired";
    }
    if ((cfg.cfgV || 0) < 3) {   // Amazon: Track123's auto-detect does it best - drop the old forced Amazon rule
      cfg.carrierMap = String(cfg.carrierMap || "").split(/\n/).filter((l) => !/^\s*amazon[^=]*=/i.test(l)).join("\n");
    }
    if ((cfg.cfgV || 0) < 5) {   // v5: Expired rows are tracked again (a parcel can come back to life) - only Delivered is skipped
      cfg.skip = String(cfg.skip || "Delivered").split(",").map((x) => x.trim()).filter((x) => x && !/^expired$/i.test(x)).join(", ") || "Delivered";
      cfg.cfgV = 5; await store.set(CFG_KEY, cfg);
    }
    if (/^\s*TBA\s*=\s*amazon shipping api v2\s*$/i.test(String(cfg.prefixMap || ""))) { cfg.prefixMap = "TBA = Amazon Shipping + Amazon MCF"; await store.set(CFG_KEY, cfg); }
    if (cfg.pair && !cfg.tabsSet) { cfg.tabs = 2; cfg.tabsSet = true; await store.set(CFG_KEY, cfg); }   // the old 2× box
    job = await store.get(JOB_KEY, {});
    logLines = await store.get(LOG_KEY, []);
    // 4.0.8: the side panel is drawn straight away. It used to wait for the background's answer first - when that was busy or restarting, the panel stayed white
    const me = SITE === "side" ? {} : await bg({ type: "whoami" });
    myTab = me.tabId || null; WORKER = me.worker || null;
    if (WORKS) buildChip(); else buildPanel();
    { const ld = document.getElementById("sctrk-load"); if (ld) ld.remove(); }
    if (SITE === "sheet" && (await store.get(UI_KEY, {}))["min_" + SITE]) panel.classList.add("min");
    if (SITE === "side") {      // follow the tab that is open next to the side panel
      const upd = async () => { try { const [t] = await chrome.tabs.query({ active: true, currentWindow: true }); sideTab = { url: (t && t.url) || "", title: (t && t.title) || "" }; } catch {} render(); };
      chrome.tabs.onActivated.addListener(upd);
      chrome.tabs.onUpdated.addListener((_id, ch, t) => { if (t.active && (ch.url || ch.title)) upd(); });
      upd();
    }
    tmState.tm = await store.get(("sctrk_timer" + SFX), null); tmState.next = await store.get(("sctrk_timerNext" + SFX), 0);
    render(); paintLog();
    if (!WORKS) store.get(("sctrk_problems" + SFX), null).then(paintProbs);
    chrome.storage.onChanged.addListener((ch, area) => {
      if (area !== "local") return;
      { const cp = ch["sctrk_problems" + SFX]; if (cp && !WORKS) paintProbs(cp.newValue || null); }
      { const a = ch["sctrk_timer" + SFX], b = ch["sctrk_timerNext" + SFX]; if (a || b) { if (a) tmState.tm = a.newValue || null; if (b) tmState.next = b.newValue || 0; render(); } }
      if (false) { render(); }
      if (ch[JOB_KEY]) { job = ch[JOB_KEY].newValue || {}; render(); if (job.running) maybeWork(); }
      if (ch[LOG_KEY]) { logLines = ch[LOG_KEY].newValue || []; paintLog(); }
      if (ch.sctrk_theme) { theme = ch.sctrk_theme.newValue || "auto"; applyTheme(); }
      if (ch[CFG_KEY]) { cfg = Object.assign({}, DEFAULTS, ch[CFG_KEY].newValue || {}); if (!String(cfg.url || "").trim()) cfg.url = DEFAULT_URL; cfg.url = newLink(cfg.url); render(); }
    });
    chrome.runtime.onMessage.addListener((m, _s, reply) => {
      if (m && m.type === "ping") { if (SITE === "side") return; reply({ ok: true, site: SITE }); }
      if (m && m.type === "kick" && WORKS) { reply({ ok: true }); maybeWork(true); }
      if (m && m.type === "harvest" && WORKS) { harvestNow = true; reply({ ok: true }); }
      if (m && m.type === "uspsGrab" && SITE === "usps") { const { out } = uspsWrites(uspsCards()); reply({ items: out }); }
    });
    if (!cfg.url) log("Welcome! Open ⚙ Settings > Google Sheet to connect your sheet.", "warn");
    maybeWork(true);
  }
  async function maybeWork(ask) {
    if (!WORKS || engineOn) return;
    if (SITE === "usps" && /^\/go\//i.test(location.pathname)) return;     // usps.com is still forwarding to the results page
    if (ask || !WORKER) { const me = await bg({ type: "whoami" }); WORKER = me.worker || null; }
    if (WORKER && job.running) engine();
  }
  boot().catch((e) => {      // never a white panel: say what went wrong
    const ld = document.getElementById("sctrk-load"); if (!ld) return;
    ld.textContent = "The bot panel couldn't open: " + (e && e.message ? e.message : e) + ". Open chrome://extensions, press ↻ on ShipCube Tracking Bot, then open the panel again.";
  });
  if (SITE === "side") setTimeout(() => { const ld = document.getElementById("sctrk-load"); if (ld && /^Opening/.test(ld.textContent)) ld.textContent = "Still opening… If this stays, close the panel and open it again. If it is still like this, open chrome://extensions and press ↻ on ShipCube Tracking Bot."; }, 8000);
})();
