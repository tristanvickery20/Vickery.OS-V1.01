// Crew Portal JS — live timer, geolocation, expenses, PWA

let currentSession = null; // { staffId, firstName, lastName, phone, permissions }
let activeJob      = null;
let hoursValue     = 2;
let amountRaw      = "";
let timeCategory   = "On-site";
let expCategory    = "Materials";

// ── Date navigation state ─────────────────────────────────────────────────────
let _selectedDate = new Date().toISOString().slice(0, 10); // "YYYY-MM-DD"

function _todayStr() { return new Date().toISOString().slice(0, 10); }
function _isViewingToday() { return _selectedDate === _todayStr(); }

function updateDateNav() {
  const label  = document.getElementById("dateNavLabel");
  const sub    = document.getElementById("dateNavSub");
  const todayBtn = document.getElementById("btnGoToday");
  if (!label) return;

  const d = new Date(_selectedDate + "T12:00:00");
  const todayD = new Date(_todayStr() + "T12:00:00");
  const diffDays = Math.round((d - todayD) / 86400000);

  label.textContent = d.toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric" });

  if (diffDays === 0)       sub.textContent = "Today";
  else if (diffDays === -1) sub.textContent = "Yesterday";
  else if (diffDays === 1)  sub.textContent = "Tomorrow";
  else                      sub.textContent = "";

  if (todayBtn) todayBtn.hidden = _isViewingToday();

  const noJobsMsg = document.getElementById("noJobsMsg");
  if (noJobsMsg) {
    noJobsMsg.textContent = _isViewingToday()
      ? "No jobs scheduled today"
      : `No jobs scheduled for ${d.toLocaleDateString("en-US", { month: "short", day: "numeric" })}`;
  }
}

function crewPrevDay() {
  const d = new Date(_selectedDate + "T12:00:00");
  d.setDate(d.getDate() - 1);
  _selectedDate = d.toISOString().slice(0, 10);
  updateDateNav();
  loadTodayEntries().then(() => loadTodayJobs());
}

function crewNextDay() {
  const d = new Date(_selectedDate + "T12:00:00");
  d.setDate(d.getDate() + 1);
  _selectedDate = d.toISOString().slice(0, 10);
  updateDateNav();
  loadTodayEntries().then(() => loadTodayJobs());
}

function crewGoToday() {
  _selectedDate = _todayStr();
  updateDateNav();
  loadTodayEntries().then(() => loadTodayJobs());
}

// Map state
let _todayJobs    = [];
let _crewMap      = null;
let _crewMarkers  = [];
let _crewTokenP   = null;
let _mapLoaded    = false;

// ── Timer state ───────────────────────────────────────────────────────────────
// Persisted in localStorage so it survives page refresh
const TIMER_KEY = "ve_crew_timer_v2";
let timerState    = null; // { date, bookingId, quoteId, startTime, pausedMs, lat_in, lng_in, isPaused }
let timerInterval = null;

// Today's logged time + expenses, keyed by booking_id or quote_id
let todayTimeMap = {}; // key → total minutes
let todayExpMap  = {}; // key → [{ type, amount, vendor }]

// Inline expense panel state (only one job's panel open at a time)
let expandedExpJobId = null; // booking_id whose expense panel is open

// Invoice status cache for card badges — only ever moves pending → invoiced
// Values: "loading" | "pending" | "invoiced"
const _invoiceStatus = new Map();

// ── Boot ─────────────────────────────────────────────────────────────────────
document.addEventListener("DOMContentLoaded", async () => {
  try {
    const res  = await fetch("/api/crew/me");
    const data = await res.json();
    if (!data.ok) { window.location.replace("/login"); return; }
    currentSession = data.staff;
  } catch {
    window.location.replace("/login");
    return;
  }

  timerState = loadTimerState();

  setupHeader();
  await loadTodayEntries();
  await loadTodayJobs();
  bindOverlayControls();
  bindJobDetailOverlay();
  bindManualButtons();
  bindLogout();
  bindViewTabs();
  bindCrewCorrections();
  initNFCScan();

  // After jobs are loaded, validate the persisted bookingId against today's list.
  // If the job is no longer scheduled today, clear the stale timer state.
  if (timerState && timerState.bookingId) {
    const jobExists = _todayJobs.some(j => j.booking_id === timerState.bookingId);
    if (!jobExists) {
      clearTimerState();
      timerState = null;
    }
  }

  if (timerState) {
    startTimerTick();
    updateTimerBanner();
  }
});

// ── Header ────────────────────────────────────────────────────────────────────
function setupHeader() {
  const todayEl = document.getElementById("todayLabel");
  if (todayEl) {
    todayEl.textContent = new Date().toLocaleDateString("en-US", {
      weekday: "long", month: "long", day: "numeric",
    });
  }
  updateDateNav();
  const hr    = new Date().getHours();
  const greet = hr < 12 ? "Good morning" : hr < 17 ? "Good afternoon" : "Good evening";
  const el    = document.getElementById("greeting");
  if (el) el.textContent = `${greet}, ${currentSession.firstName}`;

  const role = String(currentSession.role || "").toLowerCase();
  const hasCrmAccess = role === "owner" || role === "admin"
    || currentSession.crm_access === true || currentSession.crm_access === "true";
  if (hasCrmAccess) {
    const crmBtn = document.getElementById("btnCRM");
    if (crmBtn) crmBtn.style.display = "block";
  }
}

// ── Logout ────────────────────────────────────────────────────────────────────
function bindLogout() {
  document.getElementById("btnLogout")?.addEventListener("click", async () => {
    await fetch("/api/crew/logout", { method: "POST" });
    window.location.replace("/login");
  });
}

// ── Geolocation ───────────────────────────────────────────────────────────────
// Resolves to { lat, lng } on success, or { error: "reason" } on failure.
function getGeo() {
  return new Promise((resolve) => {
    if (!navigator.geolocation) {
      resolve({ error: "GPS not supported by this browser" });
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude }),
      (err) => {
        const reasons = {
          1: "GPS permission denied by user",
          2: "GPS position unavailable",
          3: "GPS request timed out",
        };
        resolve({ error: reasons[err.code] || "GPS unavailable" });
      },
      { timeout: 8000, maximumAge: 30000, enableHighAccuracy: false }
    );
  });
}

function geoCoords(geo) {
  return geo && geo.lat != null ? geo : null;
}
function geoError(geo) {
  return geo && geo.error ? geo.error : null;
}

// Haversine distance in metres between two WGS-84 points
function distMeters(lat1, lng1, lat2, lng2) {
  const R = 6_371_000;
  const toRad = d => d * Math.PI / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// ── Timer — localStorage persistence ─────────────────────────────────────────
function saveTimerState(state) {
  try { localStorage.setItem(TIMER_KEY, JSON.stringify(state)); } catch {}
}
function loadTimerState() {
  try {
    const raw = localStorage.getItem(TIMER_KEY);
    if (!raw) return null;
    const state = JSON.parse(raw);
    const today = new Date().toISOString().slice(0, 10);
    if (state.date !== today) { localStorage.removeItem(TIMER_KEY); return null; }
    // Validate startTime is a real date when timer is not paused
    if (!state.isPaused) {
      const startMs = new Date(state.startTime).getTime();
      if (!isFinite(startMs) || startMs > Date.now()) {
        // Corrupt or future startTime — clear the stale state
        localStorage.removeItem(TIMER_KEY);
        return null;
      }
    }
    return state;
  } catch { return null; }
}
function clearTimerState() {
  try { localStorage.removeItem(TIMER_KEY); } catch {}
}

// ── Timer — elapsed calculation ───────────────────────────────────────────────
function getElapsedMs() {
  if (!timerState) return 0;
  if (timerState.isPaused) return timerState.pausedMs || 0;
  const now   = Date.now();
  const start = new Date(timerState.startTime).getTime();
  return (now - start) + (timerState.pausedMs || 0);
}

function formatElapsed(ms) {
  const totalSec = Math.floor(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  return `${String(h).padStart(2,"0")}:${String(m).padStart(2,"0")}:${String(s).padStart(2,"0")}`;
}

function formatMinutes(mins) {
  if (mins < 60) return `${Math.round(mins)}m`;
  const h = Math.floor(mins / 60);
  const m = Math.round(mins % 60);
  return m ? `${h}h ${m}m` : `${h}h`;
}

// ── Timer — tick ──────────────────────────────────────────────────────────────
function startTimerTick() {
  if (timerInterval) clearInterval(timerInterval);
  timerInterval = setInterval(tickTimer, 1000);
  tickTimer();
}

function tickTimer() {
  if (!timerState) { clearInterval(timerInterval); return; }
  const elapsed = formatElapsed(getElapsedMs());
  const bid     = timerState.bookingId;
  const cardEl  = document.getElementById("elapsed-" + bid);
  if (cardEl) cardEl.textContent = elapsed;
  // Also update the global banner
  const bannerEl = document.getElementById("timerBannerElapsed");
  if (bannerEl) bannerEl.textContent = elapsed;
}

// ── Global Timer Banner ────────────────────────────────────────────────────────
function updateTimerBanner() {
  const banner     = document.getElementById("timerBanner");
  const jobEl      = document.getElementById("timerBannerJob");
  const elapsedEl  = document.getElementById("timerBannerElapsed");
  const pauseBtn   = document.getElementById("btnBannerPause");
  const stopBtn    = document.getElementById("btnBannerStop");
  const resetBtn   = document.getElementById("btnBannerReset");
  if (!banner) return;

  if (!timerState) {
    banner.hidden = true;
    return;
  }

  banner.hidden = false;

  // Job name
  const job = _todayJobs.find(j => j.booking_id === timerState.bookingId);
  if (jobEl) jobEl.textContent = job ? (job.customer_name || "Job") : "Active job";

  // Elapsed
  const elapsedMs = getElapsedMs();
  if (elapsedEl) {
    elapsedEl.textContent = formatElapsed(elapsedMs);
    elapsedEl.className = "timer-banner-elapsed" + (timerState.isPaused ? " paused" : "");
  }

  // Pause / Resume button
  if (pauseBtn) {
    pauseBtn.textContent = timerState.isPaused ? "Resume" : "Pause";
    pauseBtn.className = "btn-banner-pause" + (timerState.isPaused ? " paused" : "");
    pauseBtn.onclick = () => { if (timerState?.isPaused) resumeTimer(); else pauseTimer(); };
  }
  if (stopBtn) {
    stopBtn.disabled = false;
    stopBtn.textContent = "■ Stop";
    stopBtn.onclick = () => stopTimer();
  }

  // Reset button — only show after 3 seconds of stuck-at-zero (not paused).
  // This avoids a false positive during the normal first-second of a new clock-in.
  if (resetBtn) {
    const isStuck = !timerState.isPaused && elapsedMs <= 0;
    if (!isStuck) {
      resetBtn.hidden = true;
    } else if (resetBtn.hidden) {
      // Schedule reveal after 3 s if still stuck
      setTimeout(() => {
        if (timerState && !timerState.isPaused && getElapsedMs() <= 0) {
          resetBtn.hidden = false;
        }
      }, 3000);
    }
    resetBtn.onclick = () => {
      clearTimerState();
      timerState = null;
      clearInterval(timerInterval);
      timerInterval = null;
      updateTimerBanner();
      showToast("Clock reset");
    };
  }
}

// ── NFC Scan (Web NFC API — Android Chrome only) ──────────────────────────────
let _nfcReader = null;

async function initNFCScan() {
  if (!("NDEFReader" in window)) return;
  const nfcRow = document.getElementById("nfcRow");
  const btn    = document.getElementById("btnNFCScan");
  if (!btn) return;
  if (nfcRow) nfcRow.style.display = "";

  btn.addEventListener("click", async () => {
    if (_nfcReader) {
      // Already scanning — cancel
      _nfcReader = null;
      btn.classList.remove("scanning");
      btn.innerHTML = "&#x1F4F1; Scan NFC to Clock In";
      return;
    }
    try {
      _nfcReader = new NDEFReader();
      await _nfcReader.scan();
      btn.classList.add("scanning");
      btn.innerHTML = "&#x1F4F1; Scanning… (tap chip)";

      _nfcReader.onreadingerror = () => {
        showToast("NFC read error", true);
        _resetNFCBtn();
      };

      _nfcReader.onreading = ({ message }) => {
        let bookingId = null;
        for (const record of message.records) {
          if (record.recordType === "text") {
            const decoder = new TextDecoder(record.encoding || "utf-8");
            bookingId = decoder.decode(record.data).trim();
            break;
          } else if (record.recordType === "url") {
            // Support URL records: extract booking_id from URL fragment or last segment
            const decoder = new TextDecoder();
            const url = decoder.decode(record.data);
            const match = url.match(/booking_id=([^&]+)/) || url.match(/\/([^\/]+)$/);
            if (match) bookingId = decodeURIComponent(match[1]);
            break;
          }
        }
        _resetNFCBtn();
        if (!bookingId) { showToast("NFC chip has no booking ID", true); return; }
        const job = _todayJobs.find(j => j.booking_id === bookingId);
        if (job) {
          showToast("NFC recognized — clocking in to " + (job.customer_name || "job"));
          startTimer(job);
        } else {
          showToast("NFC chip not matched to today's jobs", true);
        }
      };
    } catch (err) {
      showToast("NFC error: " + err.message, true);
      _resetNFCBtn();
    }
  });
}

function _resetNFCBtn() {
  _nfcReader = null;
  const btn = document.getElementById("btnNFCScan");
  if (btn) {
    btn.classList.remove("scanning");
    btn.innerHTML = "&#x1F4F1; Scan NFC to Clock In";
  }
}

// ── Timer — start ─────────────────────────────────────────────────────────────
async function startTimer(job) {
  if (timerState) {
    const other = _todayJobs.find(j => j.booking_id === timerState.bookingId);
    const name  = other ? other.customer_name : "another job";
    showToast(`Stop the current timer (${name}) first`, true);
    return;
  }
  const geo = await getGeo();
  const now = new Date();
  const techId = currentSession ? `${currentSession.firstName} ${currentSession.lastName}` : "Crew";

  const geoOk    = geoCoords(geo);
  const geoErrIn = geoError(geo);

  // Location sanity check — warn if tech's GPS is far from the job
  if (geoOk && job.lat && job.lng) {
    const distM  = distMeters(geoOk.lat, geoOk.lng, job.lat, job.lng);
    const distFt = Math.round(distM * 3.28084);
    if (distM > 152) {  // more than ~500 ft away
      const display = distM >= 1609
        ? `${(distM / 1609.34).toFixed(1)} miles`
        : `${distFt} ft`;
      const ok = window.confirm(
        `Your GPS shows you are ${display} away from this job.\n\nYou appear to not be on site yet. Clock in anyway?`
      );
      if (!ok) return;
    }
  }

  // POST clock-in record immediately so it's durable even if browser crashes
  let timeId = null;
  try {
    const clockInNote = geoOk
      ? "GPS clock-in — awaiting clock-out"
      : `GPS clock-in failed (${geoErrIn}) — awaiting clock-out`;
    const res = await fetch("/api/time", {
      method:  "POST",
      headers: { "Content-Type": "application/json" },
      body:    JSON.stringify({
        date:     now.toISOString().slice(0, 10),
        tech_id:  techId,
        lead_id:  job.quote_id || job.booking_id || "",
        minutes:  0,
        category: "On-site",
        notes:    clockInNote,
        lat_in:   geoOk ? geoOk.lat : null,
        lng_in:   geoOk ? geoOk.lng : null,
        lat_out:  null,
        lng_out:  null,
      }),
    });
    const data = await res.json();
    if (data.ok) timeId = data.entry?.id || null;
  } catch {}

  timerState = {
    date:      now.toISOString().slice(0, 10),
    bookingId: job.booking_id,
    quoteId:   job.quote_id || "",
    startTime: now.toISOString(),
    pausedMs:  0,
    isPaused:  false,
    lat_in:    geoOk ? geoOk.lat : null,
    lng_in:    geoOk ? geoOk.lng : null,
    gpsInError: geoErrIn || null,
    timeId,
  };
  saveTimerState(timerState);
  renderJobCards();
  startTimerTick();
  updateTimerBanner();
  showToast(geoOk ? "Clock started" : `Clock started — ${geoErrIn || "GPS unavailable"}`);
}

// ── Timer — pause / resume ────────────────────────────────────────────────────
function pauseTimer() {
  if (!timerState || timerState.isPaused) return;
  timerState.pausedMs  = getElapsedMs();
  timerState.isPaused  = true;
  timerState.pausedAt  = new Date().toISOString();
  saveTimerState(timerState);
  renderJobCards();
  updateTimerBanner();
  showToast("Clock paused");
}

function resumeTimer() {
  if (!timerState || !timerState.isPaused) return;
  timerState.startTime = new Date().toISOString();
  timerState.isPaused  = false;
  delete timerState.pausedAt;
  saveTimerState(timerState);
  renderJobCards();
  startTimerTick();
  updateTimerBanner();
  showToast("Clock resumed");
}

// ── Timer — stop & log ────────────────────────────────────────────────────────
async function stopTimer() {
  if (!timerState) return;

  const elapsedMs = getElapsedMs();
  const minutes   = Math.max(1, Math.round(elapsedMs / 60000));
  const snapshot  = { ...timerState };

  // Freeze the tick interval but keep timerState until server confirms success
  clearInterval(timerInterval);
  timerInterval = null;

  // Disable Stop buttons (both banner and any job-card stop button) to prevent double-submit
  const stopBtnBanner = document.getElementById("btnBannerStop");
  if (stopBtnBanner) { stopBtnBanner.disabled = true; stopBtnBanner.textContent = "Saving…"; }
  const stopBtnCard = document.querySelector(".btn-stop-clock");
  if (stopBtnCard) { stopBtnCard.disabled = true; stopBtnCard.textContent = "Saving…"; }

  const geo = await getGeo();

  const techId = currentSession
    ? `${currentSession.firstName} ${currentSession.lastName}`
    : "Crew";

  const geoOkOut  = geoCoords(geo);
  const geoErrOut = geoError(geo);

  const gpsNote = (() => {
    const inOk  = snapshot.lat_in != null;
    const outOk = !!geoOkOut;
    if (inOk && outOk)  return "GPS clock-in/out via crew app";
    if (inOk && !outOk) return `GPS clock-in OK; clock-out: ${geoErrOut || "GPS unavailable"}`;
    if (!inOk && outOk) {
      const inErr = snapshot.gpsInError || "GPS unavailable";
      return `GPS clock-in: ${inErr}; clock-out OK via crew app`;
    }
    const inErr  = snapshot.gpsInError || "GPS unavailable";
    const outErr = geoErrOut || "GPS unavailable";
    return `GPS clock-in: ${inErr}; clock-out: ${outErr}`;
  })();

  const patchBody = {
    minutes,
    category: "On-site",
    notes:    gpsNote,
    lat_in:   snapshot.lat_in,
    lng_in:   snapshot.lng_in,
    lat_out:  geoOkOut ? geoOkOut.lat : null,
    lng_out:  geoOkOut ? geoOkOut.lng : null,
  };

  try {
    let ok = false;
    if (snapshot.timeId) {
      // Two-phase: PATCH the existing clock-in record with duration + clock-out coords
      const res  = await fetch(`/api/time/${encodeURIComponent(snapshot.timeId)}`, {
        method:  "PATCH",
        headers: { "Content-Type": "application/json" },
        body:    JSON.stringify(patchBody),
      });
      const data = await res.json();
      ok = data.ok;
      if (!ok) throw new Error(data.error || "Patch failed");
    } else {
      // Fallback: no timeId (clock-in POST may have failed) — create a fresh record
      const body = {
        date:     snapshot.date,
        tech_id:  techId,
        lead_id:  snapshot.quoteId || snapshot.bookingId || "",
        ...patchBody,
      };
      const res  = await fetch("/api/time", {
        method:  "POST",
        headers: { "Content-Type": "application/json" },
        body:    JSON.stringify(body),
      });
      const data = await res.json();
      ok = data.ok;
      if (!ok) throw new Error(data.error || "Server error");
    }

    // Server confirmed — now clear local timer state
    timerState = null;
    clearTimerState();

    const key = snapshot.quoteId || snapshot.bookingId;
    todayTimeMap[key] = (todayTimeMap[key] || 0) + minutes;

    showToast(`${formatMinutes(minutes)} logged`);
    renderJobCards();
    updateTimerBanner();
  } catch (err) {
    // Save failed — clear local timer state so the UI doesn't stay frozen.
    // The initial clock-in record (timeId) was already written to the sheet when
    // the timer started, so partial time data is preserved server-side.
    timerState = null;
    clearTimerState();
    renderJobCards();
    updateTimerBanner();
    showToast("Clock stopped — save failed (" + err.message + "). Time may need manual review.", true);
  }
}

// ── Load today's time and expense entries ─────────────────────────────────────
async function loadTodayEntries() {
  try {
    const [timeRes, expRes] = await Promise.all([
      fetch(`/api/crew/time-today?date=${_selectedDate}`).then(r => r.json()).catch(() => ({ entries: [] })),
      fetch(`/api/crew/expenses-today?date=${_selectedDate}`).then(r => r.json()).catch(() => ({ entries: [] })),
    ]);

    todayTimeMap = {};
    for (const e of (timeRes.entries || [])) {
      const key = e.lead_id || "";
      if (key) todayTimeMap[key] = (todayTimeMap[key] || 0) + (e.minutes || 0);
    }

    todayExpMap = {};
    for (const e of (expRes.entries || [])) {
      const key = e.lead_id || "";
      if (key) {
        if (!todayExpMap[key]) todayExpMap[key] = [];
        todayExpMap[key].push({ type: e.type, amount: e.amount, vendor: e.vendor || "" });
      }
    }
  } catch {}
}

// ── Today's jobs ──────────────────────────────────────────────────────────────
async function loadTodayJobs() {
  const list   = document.getElementById("jobList");
  const noJobs = document.getElementById("noJobs");
  if (!list) return;
  list.innerHTML = `<div style="padding:20px;text-align:center;color:hsl(220 15% 45%);">Loading…</div>`;
  try {
    const res  = await fetch(`/api/crew/today?date=${_selectedDate}`);
    const data = await res.json();
    const jobs = data.jobs || [];
    _todayJobs = jobs;
    if (!jobs.length) {
      list.innerHTML = "";
      if (noJobs) noJobs.hidden = false;
      return;
    }
    if (noJobs) noJobs.hidden = true;
    renderJobCards();
  } catch {
    list.innerHTML = `<div style="color:hsl(0 60% 55%);padding:16px;">Could not load jobs.</div>`;
  }
}

function renderJobCards() {
  const list = document.getElementById("jobList");
  if (!list || !_todayJobs.length) return;
  list.innerHTML = _todayJobs.map(jobCard).join("");

  // Restore expanded expense panel if one was open
  if (expandedExpJobId) {
    const panel = document.getElementById("exp-panel-" + expandedExpJobId);
    const toggle = document.getElementById("exp-toggle-" + expandedExpJobId);
    if (panel) { panel.classList.add("open"); }
    if (toggle) { toggle.classList.add("open"); toggle.textContent = "▲ Close"; }
  }

  list.querySelectorAll(".btn-start-clock").forEach(btn =>
    btn.addEventListener("click", () => startTimer(JSON.parse(btn.dataset.job)))
  );
  list.querySelectorAll(".btn-stop-clock").forEach(btn =>
    btn.addEventListener("click", stopTimer)
  );
  list.querySelectorAll(".btn-pause-clock").forEach(btn => {
    btn.addEventListener("click", () => {
      if (timerState?.isPaused) resumeTimer(); else pauseTimer();
    });
  });
  list.querySelectorAll(".btn-expense-toggle").forEach(btn => {
    btn.addEventListener("click", () => toggleExpensePanel(btn.dataset.bid, btn));
  });
  list.querySelectorAll(".exp-cat-chip").forEach(chip => {
    chip.addEventListener("click", () => {
      const row = chip.closest(".exp-category-row");
      row.querySelectorAll(".exp-cat-chip").forEach(c => c.classList.remove("sel"));
      chip.classList.add("sel");
    });
  });
  list.querySelectorAll(".btn-expense-submit").forEach(btn => {
    btn.addEventListener("click", () => submitInlineExpense(btn.dataset.bid, btn));
  });
  list.querySelectorAll(".btn-review-ask").forEach(btn =>
    btn.addEventListener("click", () => sendReviewAsk(JSON.parse(btn.dataset.job), btn))
  );
  list.querySelectorAll(".job-card-top").forEach(el =>
    el.addEventListener("click", () => openJobDetail(JSON.parse(el.dataset.job)))
  );

  // Kick off display update immediately for active timer
  if (timerState) tickTimer();

  // Async: check invoice status for each complete job card
  checkCardInvoiceStatuses();
}

// ── Invoice card badge helpers ────────────────────────────────────────────────

function _invBadgeHtml(status) {
  if (status === "invoiced") return `<span class="badge-inv-done">Invoiced</span>`;
  if (status === "pending")  return `<span class="badge-inv-pending">Invoice Pending</span>`;
  return ""; // loading or unknown — no badge yet
}

function updateCardBadge(bid, status) {
  _invoiceStatus.set(bid, status);
  const el = document.getElementById("inv-badge-" + bid);
  if (el) el.innerHTML = _invBadgeHtml(status);
}

async function checkCardInvoiceStatuses() {
  const completeJobs = _todayJobs.filter(j =>
    String(j.status || "").toLowerCase() === "complete" && j.booking_id
  );
  for (const j of completeJobs) {
    const bid = j.booking_id;
    // Already resolved — re-apply badge in case card was just re-rendered
    if (_invoiceStatus.get(bid) === "pending" || _invoiceStatus.get(bid) === "invoiced") {
      updateCardBadge(bid, _invoiceStatus.get(bid));
      continue;
    }
    // Mark loading to prevent duplicate in-flight fetches on rapid re-renders
    _invoiceStatus.set(bid, "loading");
    // Fire fetch without blocking the loop
    (async (bookingId) => {
      try {
        const r = await fetch(`/api/crew/invoice-for-booking?booking_id=${encodeURIComponent(bookingId)}`);
        const d = await r.json();
        updateCardBadge(bookingId, d.ok && d.found ? "invoiced" : "pending");
      } catch {
        updateCardBadge(bookingId, "pending");
      }
    })(bid);
  }
}

function toggleExpensePanel(bid, toggleBtn) {
  const panel = document.getElementById("exp-panel-" + bid);
  if (!panel) return;
  const isOpen = panel.classList.contains("open");
  if (isOpen) {
    panel.classList.remove("open");
    toggleBtn.classList.remove("open");
    toggleBtn.textContent = "+ Expense";
    expandedExpJobId = null;
  } else {
    // Close any other open panel
    if (expandedExpJobId && expandedExpJobId !== bid) {
      const oldPanel  = document.getElementById("exp-panel-" + expandedExpJobId);
      const oldToggle = document.getElementById("exp-toggle-" + expandedExpJobId);
      if (oldPanel)  oldPanel.classList.remove("open");
      if (oldToggle) { oldToggle.classList.remove("open"); oldToggle.textContent = "+ Expense"; }
    }
    panel.classList.add("open");
    toggleBtn.classList.add("open");
    toggleBtn.textContent = "▲ Close";
    expandedExpJobId = bid;
    panel.querySelector(".exp-amount-input")?.focus();
  }
}

async function submitInlineExpense(bid, btn) {
  const panel  = document.getElementById("exp-panel-" + bid);
  if (!panel) return;

  const amountInput = panel.querySelector(".exp-amount-input");
  const amount = parseFloat(amountInput?.value || "") || 0;
  if (amount <= 0) { showToast("Enter an amount first", true); return; }

  const selCat    = panel.querySelector(".exp-cat-chip.sel");
  const category  = selCat ? selCat.textContent.trim() : "Materials";
  const vendor    = panel.querySelector(".exp-vendor-input")?.value.trim() || "";
  const note      = panel.querySelector(".exp-note-input")?.value.trim() || "";

  const job = _todayJobs.find(j => j.booking_id === bid);
  const leadId = job ? (job.quote_id || job.booking_id || "") : "";

  const origText = btn.textContent;
  btn.disabled = true;
  btn.textContent = "Saving…";

  const techId = currentSession ? `${currentSession.firstName} ${currentSession.lastName}` : "Crew";
  const body = {
    date:    new Date().toISOString().slice(0, 10),
    tech_id: techId,
    lead_id: leadId,
    type:    category,
    vendor,
    amount,
    notes:   note,
  };

  try {
    const res  = await fetch("/api/expenses", {
      method:  "POST",
      headers: { "Content-Type": "application/json" },
      body:    JSON.stringify(body),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || "Server error");

    // Update local state
    if (!todayExpMap[leadId]) todayExpMap[leadId] = [];
    todayExpMap[leadId].push({ type: category, amount, vendor });

    // Reset form
    if (amountInput) amountInput.value = "";
    panel.querySelector(".exp-vendor-input") && (panel.querySelector(".exp-vendor-input").value = "");
    panel.querySelector(".exp-note-input")   && (panel.querySelector(".exp-note-input").value   = "");

    showToast(`$${amount.toFixed(2)} ${category} logged`);

    // Re-render expense list within the panel (don't close it)
    const listEl = panel.querySelector(".job-expense-list");
    if (listEl && leadId) {
      listEl.innerHTML = renderExpenseList(leadId);
    }
  } catch (err) {
    showToast("Error: " + err.message, true);
  }

  btn.textContent = origText;
  btn.disabled = false;
}

function renderExpenseList(jobKey) {
  const exps = todayExpMap[jobKey] || [];
  if (!exps.length) return "";
  return exps.map(e => `
    <div class="exp-list-row">
      <span class="exp-list-amount">$${Number(e.amount).toFixed(2)}</span>
      <span class="exp-list-type">${esc(e.type)}</span>
      <span class="exp-list-vendor">${esc(e.vendor || "")}</span>
    </div>`).join("");
}

const EXP_CATEGORIES = ["Materials", "Gas", "Tools", "Permits", "Other"];

function jobCard(j) {
  const bid     = j.booking_id;
  const block   = j.schedule_block ? `${j.schedule_block} · ` : "";
  const dur     = j.duration_minutes ? `${j.duration_minutes} min` : "";
  const jobData = esc(JSON.stringify(j));

  // Timer state for this job
  const isActive  = timerState && timerState.bookingId === bid;
  const anyActive = !!timerState;

  // Today's logged summary (time chip only — expenses shown inline below panel)
  const jobKey  = j.quote_id || bid;
  const logMins = todayTimeMap[jobKey] || 0;
  const timeChip = logMins
    ? `<div class="job-logged-bar"><span class="logged-chip time">${formatMinutes(logMins)} logged today</span></div>`
    : "";

  // Timer display row (shown when this job is active)
  const timerHtml = isActive ? `
    <div class="timer-row">
      <div class="timer-elapsed" id="elapsed-${esc(bid)}">${formatElapsed(getElapsedMs())}</div>
      ${timerState.isPaused ? `<span class="timer-paused-label">Paused</span>` : ""}
      <button class="btn-pause-clock${timerState.isPaused ? " paused" : ""}" style="font-size:13px;padding:8px 12px;">
        ${timerState.isPaused ? "Resume" : "Pause"}
      </button>
    </div>` : "";

  // Clock button — hidden when browsing a date other than today
  let clockBtn;
  if (!_isViewingToday()) {
    clockBtn = `<span style="font-size:12px;color:hsl(220 15% 45%);font-style:italic;">View only — clock available on today's jobs</span>`;
  } else if (isActive) {
    clockBtn = `<button class="btn-stop-clock">■ Stop &amp; Log</button>`;
  } else {
    const disabled = anyActive ? 'disabled title="Stop the current timer first"' : "";
    clockBtn = `<button class="btn-start-clock" data-job='${jobData}' ${disabled}>Start Clock</button>`;
  }

  const reviewBtn = j.phone
    ? `<button class="btn-review-ask" data-job='${jobData}'>★ Review</button>`
    : "";

  // Inline expense form panel
  const catChips = EXP_CATEGORIES.map((cat, i) =>
    `<button class="exp-cat-chip${i === 0 ? " sel" : ""}">${esc(cat)}</button>`
  ).join("");

  const expList = renderExpenseList(jobKey);

  const expPanel = `
    <div class="job-expense-panel" id="exp-panel-${esc(bid)}">
      <div>
        <label>Category</label>
        <div class="exp-category-row">${catChips}</div>
      </div>
      <div>
        <label>Amount</label>
        <div class="exp-amount-row">
          <span class="exp-amount-prefix">$</span>
          <input class="exp-amount-input" type="number" min="0.01" step="0.01" placeholder="0.00" inputmode="decimal" />
        </div>
      </div>
      <div>
        <label>Vendor <span style="font-weight:400;text-transform:none;">(optional)</span></label>
        <input class="exp-text-input exp-vendor-input" type="text" placeholder="e.g. Home Depot" />
      </div>
      <div>
        <label>Note <span style="font-weight:400;text-transform:none;">(optional)</span></label>
        <input class="exp-text-input exp-note-input" type="text" placeholder="Brief description" />
      </div>
      <button class="btn-expense-submit" data-bid="${esc(bid)}">Log Expense</button>
      ${expList ? `<div class="job-expense-list">${expList}</div>` : `<div class="job-expense-list"></div>`}
    </div>`;

  const isJobComplete = String(j.status || "").toLowerCase() === "complete";
  const _invSt = isJobComplete ? (_invoiceStatus.get(bid) || "loading") : null;
  const invoiceBadge = isJobComplete
    ? `<span id="inv-badge-${esc(bid)}">${_invBadgeHtml(_invSt)}</span>`
    : "";

  const isArrived  = !!j.arrived_at;
  const isDeparted = !!j.departed_at;
  let gpsBadge = "";
  if (isDeparted && j.job_duration_minutes != null) {
    gpsBadge = `<span class="badge-departed">Left after ${j.job_duration_minutes} min</span>`;
  } else if (isArrived) {
    gpsBadge = `<span class="badge-arrived">On site</span>`;
  }

  return `
    <div class="job-card" id="card-${esc(bid)}">
      ${invoiceBadge}
      <div class="job-card-top" data-job='${jobData}'>
        <div class="job-block">${block}${dur}</div>
        <div class="job-customer">${esc(j.customer_name || "Customer")}${gpsBadge}</div>
        <div class="job-address">${esc(j.address || "—")}</div>
        ${j.assigned_to ? `<div class="job-assigned" style="font-size:11px;color:hsl(220 15% 55%);margin-top:2px;">👷 ${esc(j.assigned_to)}</div>` : ""}
        <div class="job-tap-hint">Tap to view details</div>
      </div>
      ${timerHtml}
      <div class="job-actions">
        ${clockBtn}
        <button class="btn-expense-toggle" id="exp-toggle-${esc(bid)}" data-bid="${esc(bid)}">+ Expense</button>
        ${reviewBtn}
      </div>
      ${timeChip}
      ${expPanel}
    </div>`;
}

async function sendReviewAsk(job, btn) {
  const origText = btn.textContent;
  btn.disabled = true;
  btn.textContent = "Sending…";
  try {
    const res  = await fetch("/api/crew/review-ask", {
      method:  "POST",
      headers: { "Content-Type": "application/json" },
      body:    JSON.stringify({
        booking_id:    job.booking_id,
      }),
    });
    const data = await res.json();
    if (res.ok && data.ok && data.sent === true) {
      btn.textContent = "Sent!";
      btn.style.background = "hsl(142 55% 35%)";
      // A completed job has one review request. Leave the button disabled.
    } else {
      showToast(data.error || "Send failed", true);
      const uncertain = data.requires_review === true || data.sms_sent === true || String(data.error || "").includes("outcome unknown");
      btn.textContent = uncertain ? "Review required" : origText;
      btn.disabled = uncertain;
    }
  } catch {
    showToast("Send outcome unknown; verify with the office before retrying", true);
    btn.textContent = "Review required";
    btn.disabled = true;
  }
}

// ── Job Detail Overlay ────────────────────────────────────────────────────────
let _detailJob = null;

function closeJobDetail() {
  _detailJob = null;
  closeOverlay("jobDetailOverlay");
  if (typeof _unlockBody === "function") _unlockBody();
}

// ── Photos grid renderer ──────────────────────────────────────────────────────
function renderPhotosGrid(urls) {
  const list = document.getElementById("jdPhotosList");
  if (!list) return;
  list.innerHTML = urls.length
    ? urls.map(url =>
        `<a href="${esc(url)}" target="_blank" rel="noopener" class="jd-photo-thumb"><img src="${esc(url)}" alt="Job photo" loading="lazy" /></a>`
      ).join("")
    : `<span class="jd-photos-empty">No photos yet</span>`;
}

// ── Crew photo upload ─────────────────────────────────────────────────────────
async function uploadCrewPhoto(file) {
  const job = _detailJob;
  if (!job || !file) return;
  const statusEl = document.getElementById("jdUploadStatus");
  if (statusEl) { statusEl.textContent = "Uploading…"; statusEl.style.display = "block"; statusEl.style.color = "hsl(220 15% 55%)"; }

  try {
    const base64 = await new Promise((res, rej) => {
      const reader = new FileReader();
      reader.onload  = e => res(e.target.result.split(",")[1]);
      reader.onerror = rej;
      reader.readAsDataURL(file);
    });

    const r = await fetch("/api/crew/photo", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        quote_id:   job.quote_id   || "",
        booking_id: job.booking_id || "",
        lead_id:    job.lead_id    || "",
        base64,
        mime_type: file.type || "image/jpeg",
      }),
    });
    const data = await r.json();
    if (!data.ok) throw new Error(data.error || "Upload failed");

    // Append new photo to the live grid
    const list = document.getElementById("jdPhotosList");
    if (list) {
      const empty = list.querySelector(".jd-photos-empty");
      if (empty) empty.remove();
      const a = document.createElement("a");
      a.href = data.url; a.target = "_blank"; a.rel = "noopener"; a.className = "jd-photo-thumb";
      a.innerHTML = `<img src="${esc(data.url)}" alt="Job photo" loading="lazy" />`;
      list.appendChild(a);
    }
    // Also update in-memory job so re-opens show new photo
    if (job.scope_photos) job.scope_photos.push(data.url);
    else job.scope_photos = [data.url];

    if (statusEl) { statusEl.textContent = "Photo saved!"; statusEl.style.color = "hsl(142 55% 55%)"; setTimeout(() => { statusEl.style.display = "none"; }, 3000); }
  } catch (err) {
    if (statusEl) { statusEl.textContent = err.message || "Upload failed — try again"; statusEl.style.color = "hsl(0 65% 55%)"; statusEl.style.display = "block"; }
  }
}

// ── Custom SMS to customer ────────────────────────────────────────────────────
async function sendCustomNotify() {
  const job = _detailJob;
  if (!job?.phone) return;
  const textarea = document.getElementById("notifyCustomText");
  const btn      = document.getElementById("notifySendCustom");
  if (!textarea || !btn) return;
  const msg = (textarea.value || "").trim();
  if (!msg) { textarea.focus(); return; }

  const orig = btn.textContent;
  btn.disabled = true;
  btn.textContent = "Sending…";
  try {
    const r = await fetch("/api/crew/notify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "custom", message: msg, phone: job.phone, customer_name: job.customer_name, booking_id: job.booking_id }),
    });
    const data = await r.json();
    if (data.ok) {
      btn.textContent = "Sent!";
      btn.classList.add("sent");
      textarea.value = "";
      setTimeout(() => { btn.textContent = orig; btn.classList.remove("sent"); btn.disabled = false; }, 3500);
    } else {
      showToast(data.error || "Send failed", true);
      btn.textContent = orig; btn.disabled = false;
    }
  } catch {
    showToast("Network error — try again", true);
    btn.textContent = orig; btn.disabled = false;
  }
}

async function sendCrewNotify(action, btn) {
  if (!_detailJob?.phone) return;
  const orig = btn.textContent;
  btn.disabled = true;
  btn.textContent = "Sending…";
  try {
    const res  = await fetch("/api/crew/notify", {
      method:  "POST",
      headers: { "Content-Type": "application/json" },
      body:    JSON.stringify({
        action,
        phone:         _detailJob.phone,
        customer_name: _detailJob.customer_name,
        booking_id:    _detailJob.booking_id,
      }),
    });
    const data = await res.json();
    if (data.ok) {
      btn.textContent = "Sent!";
      btn.classList.add("sent");
      setTimeout(() => {
        btn.textContent = orig;
        btn.classList.remove("sent");
        btn.disabled = false;
      }, 4000);
    } else {
      showToast(data.error || "Send failed", true);
      btn.textContent = orig;
      btn.disabled = false;
    }
  } catch {
    showToast("Network error — try again", true);
    btn.textContent = orig;
    btn.disabled = false;
  }
}

function bindJobDetailOverlay() {
  document.getElementById("closeJobDetail")?.addEventListener("click", closeJobDetail);
  document.getElementById("jobDetailOverlay")?.addEventListener("click", e => {
    if (e.target === e.currentTarget) closeJobDetail();
  });
  document.getElementById("notifyOnTheWay")?.addEventListener("click", e =>
    sendCrewNotify("on_the_way", e.currentTarget));
  document.getElementById("notifyWeAreHere")?.addEventListener("click", e =>
    sendCrewNotify("we_are_here", e.currentTarget));
  document.getElementById("notifyRunningLate")?.addEventListener("click", e =>
    sendCrewNotify("running_late", e.currentTarget));
  document.getElementById("notifySendCustom")?.addEventListener("click", sendCustomNotify);
  document.getElementById("btnMarkComplete")?.addEventListener("click", markJobComplete);
  document.getElementById("btnGenerateInvoice")?.addEventListener("click", generateCrewInvoice);
  document.getElementById("btnSendInvoice")?.addEventListener("click", sendInvoiceBySms);
  // Photo upload — fire on each file selected
  document.getElementById("jdPhotoInput")?.addEventListener("change", async e => {
    const files = Array.from(e.target.files || []);
    for (const f of files) await uploadCrewPhoto(f);
    e.target.value = "";
  });
  bindLineItemButton();
}

// ── Mark job complete ─────────────────────────────────────────────────────────
async function markJobComplete() {
  const job = _detailJob;
  if (!job) return;

  const btn      = document.getElementById("btnMarkComplete");
  const statusEl = document.getElementById("markCompleteStatus");
  const bid      = job.booking_id || job.id;

  if (!bid) {
    if (statusEl) { statusEl.textContent = "No booking ID — contact the office."; statusEl.style.display = "block"; }
    return;
  }

  btn.disabled    = true;
  btn.textContent = "Marking complete…";
  if (statusEl) statusEl.style.display = "none";

  try {
    const res  = await fetch(`/api/schedule/bookings/${encodeURIComponent(bid)}`, {
      method:  "PATCH",
      headers: { "Content-Type": "application/json" },
      body:    JSON.stringify({ status: "complete" }),
    });
    const data = await res.json();
    if (!data.ok) {
      btn.disabled    = false;
      btn.textContent = "Mark Job Complete";
      if (statusEl) { statusEl.textContent = data.error || "Failed — try again."; statusEl.style.display = "block"; }
      return;
    }
    // Update the local job object and refresh the overlay
    _detailJob = Object.assign({}, _detailJob, { status: "complete" });
    openJobDetail(_detailJob);
    // Also refresh the job card list in the background
    if (typeof loadJobs === "function") loadJobs().catch(() => {});
  } catch {
    btn.disabled    = false;
    btn.textContent = "Mark Job Complete";
    if (statusEl) { statusEl.textContent = "Network error — try again."; statusEl.style.display = "block"; }
  }
}

// ── Custom line items (tech-entered; also pre-populated after generate) ─────
function addCustomLineItemRow(prefill = null) {
  const list = document.getElementById("customLineItemsList");
  if (!list) return;

  const row = document.createElement("div");
  row.className = "li-row";

  const descVal  = prefill ? String(prefill.title || prefill.description || "") : "";
  const qtyVal   = prefill ? (prefill.quantity  ?? 1)  : 1;
  const priceVal = prefill ? (prefill.unit_price ?? "") : "";

  const desc  = document.createElement("input");
  desc.className = "li-input li-desc";
  desc.type = "text";
  desc.placeholder = "Description";
  desc.value = descVal;

  const qty = document.createElement("input");
  qty.className = "li-input li-qty";
  qty.type = "number";
  qty.placeholder = "1";
  qty.min = "0.01";
  qty.step = "any";
  qty.value = qtyVal;
  qty.style.textAlign = "center";

  const price = document.createElement("input");
  price.className = "li-input li-price";
  price.type = "number";
  price.placeholder = "0.00";
  price.min = "0";
  price.step = "0.01";
  if (priceVal !== "") price.value = priceVal;
  price.style.textAlign = "right";

  const rm = document.createElement("button");
  rm.className = "li-remove";
  rm.title = "Remove";
  rm.textContent = "×";
  rm.addEventListener("click", () => row.remove());

  row.appendChild(desc);
  row.appendChild(qty);
  row.appendChild(price);
  row.appendChild(rm);
  list.appendChild(row);
}

function populateLineItemsForm(items) {
  clearCustomLineItems();
  if (!Array.isArray(items)) return;
  items.forEach(item => addCustomLineItemRow(item));
}

function bindLineItemButton() {
  document.getElementById("btnAddLineItem")?.addEventListener("click", addCustomLineItemRow);
}

function readCustomLineItems() {
  const list = document.getElementById("customLineItemsList");
  if (!list) return [];
  const result = [];
  list.querySelectorAll(".li-row").forEach((row, i) => {
    const desc  = row.querySelector(".li-desc")?.value.trim()   || "";
    const qty   = parseFloat(row.querySelector(".li-qty")?.value)  || 1;
    const price = parseFloat(row.querySelector(".li-price")?.value) || 0;
    if (desc || price > 0) {
      result.push({
        id:          `LI-custom-${i + 1}`,
        title:       desc || "Service",
        description: "",
        quantity:    qty,
        unit_price:  price,
        taxable:     false,
        line_total:  Math.round(qty * price * 100) / 100,
      });
    }
  });
  return result;
}

function clearCustomLineItems() {
  const list = document.getElementById("customLineItemsList");
  if (list) list.innerHTML = "";
}

// ── Invoice generation from crew ─────────────────────────────────────────────
let _lastInvoice = null;

async function generateCrewInvoice() {
  const j = _detailJob;
  if (!j) return;
  const genBtn  = document.getElementById("btnGenerateInvoice");
  const statusEl = document.getElementById("jdInvoiceStatus");
  const sendBtn = document.getElementById("btnSendInvoice");

  if (genBtn) { genBtn.disabled = true; genBtn.textContent = "Generating…"; }
  if (statusEl) { statusEl.style.display = "none"; statusEl.innerHTML = ""; }

  try {
    const res  = await fetch("/api/crew/generate-invoice", {
      method:  "POST",
      headers: { "Content-Type": "application/json" },
      body:    JSON.stringify({ booking_id: j.booking_id, custom_line_items: readCustomLineItems() }),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || "Failed to generate invoice");

    _lastInvoice = data;

    // Auto-open the customer preview immediately
    if (data.public_url) window.open(data.public_url, "_blank");

    // Pre-populate line items form so tech can see and edit the breakdown
    if (Array.isArray(data.line_items) && data.line_items.length) {
      populateLineItemsForm(data.line_items);
    }

    if (statusEl) {
      statusEl.style.display = "block";
      statusEl.innerHTML = `
        <div style="color:#4ade80;font-size:13px;font-weight:700;margin-bottom:8px;">
          ${esc(data.invoice_number)} created
        </div>
        <a href="${esc(data.public_url)}" target="_blank" rel="noopener"
           style="display:block;width:100%;padding:12px;text-align:center;background:hsl(225 80% 50%);color:#fff;border-radius:10px;font-weight:700;font-size:14px;text-decoration:none;">
          View Invoice
        </a>`;
    }
    if (sendBtn) {
      sendBtn.style.display = "block";
      sendBtn.disabled = false;
      sendBtn.dataset.invoiceId = data.invoice_id;
      sendBtn.dataset.publicUrl = data.public_url;
    }
    if (genBtn) { genBtn.disabled = false; genBtn.textContent = "Regenerate Invoice"; }
    showToast("Invoice created: " + data.invoice_number);

    // Update card badge immediately — no reload needed
    if (j.booking_id) updateCardBadge(j.booking_id, "invoiced");

    // Show bonus eligibility status — always pass booking_id for crew (required for auth + invoice matching)
    if (j.booking_id) fetchBonusStatus(j.booking_id);
  } catch (err) {
    showToast(err.message || "Failed to generate invoice", true);
    if (genBtn) { genBtn.disabled = false; genBtn.textContent = "Generate Invoice"; }
  }
}

async function fetchBonusStatus(bookingId) {
  const el = document.getElementById("jdBonusRow");
  if (!el || !bookingId) return;
  try {
    const qs = new URLSearchParams({ booking_id: bookingId });
    const res  = await fetch("/api/bonus-eligibility?" + qs.toString());
    const d    = await res.json();
    if (!d.ok) return;

    const pct = d.gross_margin_pct !== null ? d.gross_margin_pct.toFixed(1) + "%" : "—";

    const STATUS_MAP = {
      not_complete:    { label: "Job Not Complete",       color: "rgba(230,238,252,0.45)" },
      margin_fail:     { label: "Margin Below 40%",       color: "#f87171" },
      doc_fail:        { label: "Missing Time or Photo",  color: "#fcd34d" },
      budget_fail:     { label: "Deviation Flagged",      color: "#f87171" },
      pending_quality: { label: "Pending Quality Check",  color: "#fcd34d" },
      earned:          { label: "Bonus Earned!",          color: "#4ade80" },
    };
    const sm = STATUS_MAP[d.status] || { label: d.status, color: "rgba(230,238,252,0.45)" };

    function pill(pass) {
      return pass
        ? `<span style="color:#4ade80;font-weight:700;font-size:12px;">Pass</span>`
        : `<span style="color:#f87171;font-weight:700;font-size:12px;">Fail</span>`;
    }

    let html = `
      <div style="font-size:12px;font-weight:700;letter-spacing:.05em;text-transform:uppercase;color:rgba(230,238,252,0.45);margin-bottom:10px;">
        Bonus Eligibility
      </div>
      <div style="font-size:15px;font-weight:800;color:${sm.color};margin-bottom:12px;">
        ${sm.label}
        ${d.all_pass ? `<span style="margin-left:8px;font-size:18px;">+$${d.bonus_amount}</span>` : ""}
      </div>
      <div style="display:flex;flex-direction:column;gap:6px;">
        <div style="display:flex;justify-content:space-between;align-items:center;font-size:13px;">
          <span style="color:rgba(230,238,252,0.7);">Gross Margin (40% min)</span>
          <span>${pill(d.tests.margin_ok)} <span style="color:rgba(230,238,252,0.5);font-size:12px;">${pct}</span></span>
        </div>
        <div style="display:flex;justify-content:space-between;align-items:center;font-size:13px;">
          <span style="color:rgba(230,238,252,0.7);">Time logged + photo</span>
          <span>${pill(d.tests.doc_ok)} <span style="color:rgba(230,238,252,0.5);font-size:12px;">${d.time_entries} entr${d.time_entries === 1 ? "y" : "ies"}, ${d.photo_count} photo${d.photo_count === 1 ? "" : "s"}</span></span>
        </div>
        <div style="display:flex;justify-content:space-between;align-items:center;font-size:13px;">
          <span style="color:rgba(230,238,252,0.7);">14-day quality window</span>
          <span>${d.is_complete && d.days_remaining_in_quality_window !== null
            ? `<span style="color:#fcd34d;font-size:12px;">${d.days_remaining_in_quality_window}d remaining</span>`
            : pill(d.tests.quality_ok)}</span>
        </div>
        <div style="display:flex;justify-content:space-between;align-items:center;font-size:13px;">
          <span style="color:rgba(230,238,252,0.7);">No unauthorized deviations</span>
          <span>${pill(d.tests.budget_ok)}</span>
        </div>
      </div>`;

    if (d.status === "pending_quality") {
      html += `<div style="margin-top:10px;font-size:11px;color:rgba(230,238,252,0.45);line-height:1.5;">
        Margin and documentation requirements met. Bonus clears automatically after the 14-day quality window.
      </div>`;
    }

    el.innerHTML = html;
    el.style.display = "block";
  } catch {
    // Silently ignore — bonus is a nice-to-have here
  }
}

async function sendInvoiceBySms() {
  const sendBtn = document.getElementById("btnSendInvoice");
  const invoiceId = sendBtn?.dataset.invoiceId;
  if (!invoiceId) { showToast("Generate an invoice first", true); return; }

  const orig = sendBtn.textContent;
  sendBtn.disabled = true;
  sendBtn.textContent = "Sending…";

  try {
    const res  = await fetch(`/api/invoices/${encodeURIComponent(invoiceId)}/send`, {
      method:  "POST",
      headers: { "Content-Type": "application/json" },
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || "Send failed");

    sendBtn.textContent = "Sent by text!";
    sendBtn.style.background = "hsl(142 55% 28%)";
    showToast("Invoice sent by text!");
    setTimeout(() => {
      sendBtn.textContent = "Send by Text to Customer";
      sendBtn.style.background = "";
      sendBtn.disabled = false;
    }, 4000);
  } catch (err) {
    showToast(err.message || "Send failed", true);
    sendBtn.textContent = orig;
    sendBtn.disabled = false;
  }
}

// Maps raw answer option IDs to clean crew-facing display labels.
// Falls back to title-casing the raw value if not found.
const SCOPE_VAL_LABELS = {
  // Property type
  residential:       "Residential",
  commercial:        "Commercial",
  industrial:        "Industrial",
  // Home / building age
  pre_1980:          "Pre-1980",
  "1950s":           "1950s",
  "1960s":           "1960s",
  "1970s":           "1970s",
  "1980_2000":       "1980 – 2000",
  "1980s":           "1980s",
  "1990s":           "1990s",
  "2000plus":        "2000s+",
  "2000s":           "2000s+",
  newer:             "2000s+",
  // Ceiling height
  standard:          "Standard Height",
  tall:              "Tall Ceiling",
  vaulted:           "Vaulted",
  // Attic access
  yes:               "Yes",
  partial:           "Partial",
  no:                "No",
  // Panel / breakers
  yes_open_slots:    "Yes — open slots available",
  no_full:           "No — panel is full",
  not_sure:          "Not sure",
  // Distances / complexity
  same_room:         "Same room",
  adjacent:          "Adjacent room",
  far:               "Other side of house",
  // EV / trench
  no_trench:         "No trenching needed",
  yes_trench:        "Requires trenching",
};

const SVG_ARROW_UP = `<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-1px;margin-left:2px;opacity:.7"><polyline points="18 15 12 9 6 15"/></svg>`;

function formatScopeVal(raw) {
  if (!raw) return esc(raw);
  const key = String(raw).toLowerCase().trim().replace(/\s+/g, "_");
  const label = SCOPE_VAL_LABELS[key] || SCOPE_VAL_LABELS[String(raw).toLowerCase()] || null;
  if (label) {
    const needsUpArrow = /2000s\+/.test(label) || /newer/i.test(label);
    return esc(label) + (needsUpArrow ? SVG_ARROW_UP : "");
  }
  // Fallback: title-case the raw value (replaces underscores with spaces)
  const cleaned = String(raw)
    .replace(/_/g, " ")
    .replace(/\b\w/g, c => c.toUpperCase());
  return esc(cleaned);
}

function classificationLabel(s) {
  const key = String(s || "").toLowerCase();
  if (!key || key === "production_ready" || key === "standard") return "";
  const map = {
    ready_with_review_flag: "Ready — flagged for review",
    manual_review_required: "Needs manual review — contact office",
    manual_quote_only:      "Manual quote only — contact office",
    blocked:                "DO NOT START — contact office first",
  };
  return map[key] || key.replace(/_/g, " ").replace(/\b\w/g, c => c.toUpperCase());
}

function openJobDetail(j) {
  document.getElementById("jdCustomer").textContent = j.customer_name || "Customer";
  const priceEl = document.getElementById("jdPrice");
  priceEl.textContent = j.final_price
    ? `$${Number(j.final_price).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
    : "";
  priceEl.style.display = j.final_price ? "block" : "none";

  const refEl = document.getElementById("jdRef");
  const refs = [];
  if (j.booking_id) refs.push(j.booking_id);
  if (j.quote_id)   refs.push(j.quote_id);
  refEl.textContent = refs.join("  ·  ");
  refEl.style.display = refs.length ? "block" : "none";

  const timeEl = document.getElementById("jdTime");
  if (j.scheduled_datetime) {
    const d    = new Date(j.scheduled_datetime);
    const time = d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
    const dur  = j.duration_minutes ? ` · ${j.duration_minutes} min` : "";
    const blk  = j.schedule_block   ? ` (${j.schedule_block})` : "";
    timeEl.textContent = `${time}${dur}${blk}`;
  } else {
    timeEl.textContent = j.schedule_block || "—";
  }

  const addr = j.address || "";
  document.getElementById("jdAddress").textContent = addr || "—";
  const navLink = document.getElementById("jdNavigate");
  if (addr) {
    navLink.href = "https://maps.google.com/maps?q=" + encodeURIComponent(addr);
    navLink.style.display = "inline-flex";
  } else {
    navLink.style.display = "none";
  }

  const scopeSection = document.getElementById("jdScopeSection");
  const scopeEl = document.getElementById("jdScope");
  scopeSection.style.display = "block";

  const items      = j.scope_items  || [];
  const addons     = j.scope_addons || [];
  const photos     = j.scope_photos || [];
  const qty        = j.scope_qty;
  const clsLabel   = classificationLabel(j.scope_status || "");
  const hasDetails = items.length > 0 || addons.length > 0 || qty > 1 || j.scope_of_work || photos.length > 0;

  let html = "";
  if (hasDetails) {
    if (clsLabel) {
      const isBlocked = (j.scope_status || "").includes("blocked");
      html += `<div class="scope-status ${isBlocked ? "scope-status--alert" : ""}">${esc(clsLabel)}</div>`;
    }
    if (qty != null) html += `<div class="scope-qty">Qty: <strong>${qty}</strong></div>`;
    items.forEach(item => {
      html += `<div class="scope-row"><span class="scope-row-label">${esc(item.label)}</span><span class="scope-row-val">${formatScopeVal(item.value)}</span></div>`;
    });
    addons.forEach(name => {
      html += `<div class="scope-row"><span class="scope-row-label">Add-on</span><span class="scope-row-val">${esc(name)}</span></div>`;
    });
    if (items.length === 0 && j.scope_of_work) {
      html += `<div class="scope-plain">${esc(j.scope_of_work)}</div>`;
    }
  } else {
    const notice = clsLabel ? `<div class="scope-status">${esc(clsLabel)}</div>` : "";
    const isOnline = !!j.quote_id;
    if (isOnline) {
      const svcLine = j.job_type_name ? `<strong>${esc(j.job_type_name)}</strong>` : "electrical service";
      const priceNote = j.final_price ? ` &bull; Quoted: <strong>${esc(j.final_price)}</strong>` : "";
      html = notice + `<div class="scope-plain">Booked online &mdash; ${svcLine}${priceNote}. No additional site-specific details on file.</div>`;
    } else {
      html = notice + `<span class="scope-empty">No quote details on file — this job was booked manually. Check with the office for scope.</span>`;
    }
  }
  scopeEl.innerHTML = html;

  const typeSection = document.getElementById("jdTypeSection");
  const typeEl      = document.getElementById("jdType");
  const typeName    = j.job_type_name || "";
  if (typeName) {
    typeEl.textContent = typeName;
    typeSection.style.display = "block";
  } else {
    typeSection.style.display = "none";
  }

  const accessSection = document.getElementById("jdAccessSection");
  const accessEl      = document.getElementById("jdAccess");
  if (accessSection && accessEl) {
    const accessText = j.access_instructions || "";
    accessEl.textContent = accessText;
    accessSection.style.display = accessText ? "block" : "none";
  }

  const notifySection = document.getElementById("jdNotifySection");
  if (notifySection) notifySection.style.display = j.phone ? "block" : "none";
  document.querySelectorAll(".btn-notify").forEach(b => {
    b.textContent = b.id === "notifyOnTheWay" ? "On the way"
      : b.id === "notifyWeAreHere" ? "We're here"
      : "Running late";
    b.classList.remove("sent");
    b.disabled = false;
  });

  // GPS arrival / departure row in overlay
  const gpsRow = document.getElementById("jdGpsRow");
  if (gpsRow) {
    if (j.arrived_at) {
      let gpsText = "";
      const arrivedTime = new Date(j.arrived_at).toLocaleTimeString("en-US", {
        hour: "numeric", minute: "2-digit", hour12: true, timeZone: "America/Chicago",
      });
      if (j.departed_at && j.job_duration_minutes != null) {
        const departedTime = new Date(j.departed_at).toLocaleTimeString("en-US", {
          hour: "numeric", minute: "2-digit", hour12: true, timeZone: "America/Chicago",
        });
        gpsText = `Arrived ${arrivedTime} · Departed ${departedTime} (${j.job_duration_minutes} min on site)`;
      } else {
        gpsText = `Arrived ${arrivedTime} · Currently on site`;
      }
      gpsRow.textContent = gpsText;
      gpsRow.style.display = "block";
    } else {
      gpsRow.style.display = "none";
    }
  }

  // Complete / invoice sections — driven by job status
  const isComplete = String(j.status || "").toLowerCase() === "complete";
  const compSection  = document.getElementById("jdCompleteSection");
  const invSection   = document.getElementById("jdInvoiceSection");
  const invNaSection = document.getElementById("jdInvoiceNaSection");
  if (compSection)  compSection.style.display  = isComplete ? "none"  : "block";
  if (invSection)   invSection.style.display   = isComplete ? "block" : "none";
  if (invNaSection) invNaSection.style.display = isComplete ? "none"  : "block";
  // Reset mark-complete button
  const mcBtn   = document.getElementById("btnMarkComplete");
  const mcStatus = document.getElementById("markCompleteStatus");
  if (mcBtn)    { mcBtn.disabled = false; mcBtn.textContent = "Mark Job Complete"; }
  if (mcStatus) { mcStatus.style.display = "none"; mcStatus.textContent = ""; }
  // Reset invoice button states
  const invStatus = document.getElementById("jdInvoiceStatus");
  const sendBtn   = document.getElementById("btnSendInvoice");
  const genBtn    = document.getElementById("btnGenerateInvoice");
  if (invStatus) { invStatus.style.display = "none"; invStatus.innerHTML = ""; }
  if (sendBtn)   { sendBtn.style.display = "none"; sendBtn.removeAttribute("data-invoice-id"); sendBtn.removeAttribute("data-public-url"); sendBtn.style.background = ""; sendBtn.disabled = false; sendBtn.textContent = "Send by Text to Customer"; }
  if (genBtn)    { genBtn.disabled = false; genBtn.textContent = "Generate Invoice"; }
  clearCustomLineItems();

  // Pull list — fetch materials for this lead if lead_id is available
  const matSection = document.getElementById("jdMaterialsSection");
  const matList    = document.getElementById("jdMaterialsList");
  if (matSection && matList) {
    matSection.style.display = "none";
    matList.innerHTML = "";
    const leadId   = j.lead_id   || "";
    const bookingId = j.booking_id || "";
    if (leadId) {
      fetch(`/api/leads/${encodeURIComponent(leadId)}/materials`)
        .then(r => r.json())
        .then(data => {
          // Guard: discard response if the user has already opened a different job
          if (_detailJob && _detailJob.booking_id !== bookingId) return;
          const mats = (data && Array.isArray(data.materials)) ? data.materials : [];
          const noListReason = data && data.no_list_reason;
          matSection.style.display = "block";

          if (mats.length === 0) {
            // Distinguish "no materials defined for this job type" from truly empty
            if (noListReason === "no_assembly_items") {
              matList.innerHTML = `<div class="jd-pull-empty">No pre-built materials list for this service type — check with office for what to pull</div>`;
            } else if (data && data.warnings && data.warnings.length) {
              matList.innerHTML = `<div class="jd-pull-empty">${esc(data.warnings[0])}</div>`;
            } else {
              matList.innerHTML = `<div class="jd-pull-empty">No pull list on file — check with office</div>`;
            }
          } else {
            // Split equipment items from standard items
            const equipMats    = mats.filter(m => m.is_equipment);
            const standardMats = mats.filter(m => !m.is_equipment);

            function renderMaterialRow(m) {
              const qty  = m.quantity || 1;
              const unit = String(m.unit || "each").trim().toLowerCase();
              let   name = String(m.name || m.material_name || "").trim();
              const isAllowance = !!m.is_allowance;
              let   line;
              if (!unit || unit === "each") {
                if (qty > 1 && name && !/s$/i.test(name)) name += "s";
                line = `${esc(String(qty))} ${esc(name)}`;
              } else {
                line = `${esc(String(qty))} ${esc(unit)} ${esc(name)}`;
              }
              const suffix = isAllowance ? ` <span class="jd-pull-allowance">(as needed)</span>` : "";
              return `<div class="jd-pull-row">${line}${suffix}</div>`;
            }

            let html = "";
            if (equipMats.length > 0) {
              html += `<div class="jd-pull-subhead jd-pull-subhead--equip">&#9889; Customer-specified equipment</div>`;
              html += equipMats.map(renderMaterialRow).join("");
              if (standardMats.length > 0) {
                html += `<div class="jd-pull-subhead">Standard materials</div>`;
              }
            }
            html += standardMats.map(renderMaterialRow).join("");
            matList.innerHTML = html;
          }
        })
        .catch(() => {
          matSection.style.display = "none";
        });
    }
  }

  // Photos section — existing job photos + crew upload button
  const photosSection = document.getElementById("jdPhotosSection");
  const photosList    = document.getElementById("jdPhotosList");
  if (photosSection && photosList) {
    const sectionPhotos = Array.isArray(j.scope_photos) ? j.scope_photos.filter(Boolean) : [];
    renderPhotosGrid(sectionPhotos);
    photosSection.style.display = "block";
  }
  // Reset file input so same file can be re-selected on next job open
  const photoInput = document.getElementById("jdPhotoInput");
  if (photoInput) photoInput.value = "";

  _detailJob = j;
  document.getElementById("jobDetailOverlay").classList.add("open");
  if (typeof _lockBody === "function") _lockBody();

  // If invoice is known-pending from card badge cache, pulse the Generate button
  if (isComplete && j.booking_id && _invoiceStatus.get(j.booking_id) === "pending") {
    const gb = document.getElementById("btnGenerateInvoice");
    if (gb) {
      gb.classList.remove("attn");
      // Re-trigger animation by forcing reflow
      void gb.offsetWidth;
      gb.classList.add("attn");
      gb.addEventListener("animationend", () => gb.classList.remove("attn"), { once: true });
    }
  }

  // If job is already complete, silently look up any existing invoice
  if (isComplete && j.booking_id) checkExistingInvoice(j);
}

async function checkExistingInvoice(j) {
  try {
    const r    = await fetch(`/api/crew/invoice-for-booking?booking_id=${encodeURIComponent(j.booking_id)}`);
    const data = await r.json();
    if (!data.ok || !data.found) return;

    // Populate the invoice section just like after a successful generate
    _lastInvoice = data;

    const genBtn  = document.getElementById("btnGenerateInvoice");
    const sendBtn = document.getElementById("btnSendInvoice");
    const statusEl = document.getElementById("jdInvoiceStatus");

    if (genBtn)    { genBtn.textContent = "Regenerate Invoice"; genBtn.disabled = false; }
    if (sendBtn)   {
      sendBtn.style.display = "block";
      sendBtn.disabled = false;
      sendBtn.dataset.invoiceId = data.invoice_id;
      sendBtn.dataset.publicUrl = data.public_url;
    }
    if (statusEl && data.public_url) {
      statusEl.style.display = "block";
      statusEl.innerHTML = `
        <div style="color:#4ade80;font-size:13px;font-weight:700;margin-bottom:8px;">
          ${esc(data.invoice_number)} on file
        </div>
        <a href="${esc(data.public_url)}" target="_blank" rel="noopener"
           style="display:block;width:100%;padding:12px;text-align:center;background:hsl(225 80% 50%);color:#fff;border-radius:10px;font-weight:700;font-size:14px;text-decoration:none;">
          View Invoice
        </a>`;
    }
    // Update card badge to "Invoiced" since we confirmed one exists
    if (j.booking_id) updateCardBadge(j.booking_id, "invoiced");
    // Also show bonus status for already-completed jobs with existing invoice
    if (j.booking_id) fetchBonusStatus(j.booking_id);
  } catch { /* silent — crew still sees Generate button as fallback */ }
}

// ── Overlay controls ──────────────────────────────────────────────────────────
function bindOverlayControls() {
  // Manual time entry (Log Without a Job section only)
  document.getElementById("closeTime")?.addEventListener("click", () => closeOverlay("timeOverlay"));
  document.getElementById("timeOverlay")?.addEventListener("click", e => {
    if (e.target === e.currentTarget) closeOverlay("timeOverlay");
  });
  document.getElementById("hoursUp")?.addEventListener("click",   () => adjustHours(1));
  document.getElementById("hoursDown")?.addEventListener("click", () => adjustHours(-1));
  document.querySelectorAll("[data-add]").forEach(btn =>
    btn.addEventListener("click", () => adjustHours(parseFloat(btn.dataset.add)))
  );
  document.getElementById("timeCategory")?.addEventListener("click", e => {
    const chip = e.target.closest(".chip"); if (!chip) return;
    document.querySelectorAll("#timeCategory .chip").forEach(c => c.classList.remove("selected"));
    chip.classList.add("selected");
    timeCategory = chip.dataset.val;
  });
  document.getElementById("submitTime")?.addEventListener("click", submitTime);

  // Expense overlay
  document.getElementById("closeExpense")?.addEventListener("click", () => closeOverlay("expenseOverlay"));
  document.getElementById("expenseOverlay")?.addEventListener("click", e => {
    if (e.target === e.currentTarget) closeOverlay("expenseOverlay");
  });
  document.getElementById("expenseCategory")?.addEventListener("click", e => {
    const chip = e.target.closest(".chip"); if (!chip) return;
    document.querySelectorAll("#expenseCategory .chip").forEach(c => c.classList.remove("selected"));
    chip.classList.add("selected");
    expCategory = chip.dataset.val;
  });
  document.getElementById("keypad")?.addEventListener("click", e => {
    const key = e.target.closest(".key"); if (!key) return;
    handleKeypad(key.dataset.k);
  });
  document.getElementById("submitExpense")?.addEventListener("click", submitExpense);
}

function bindManualButtons() {
  document.getElementById("manualTime")?.addEventListener("click",    () => openTimeOverlay(null));
  document.getElementById("manualExpense")?.addEventListener("click", () => openExpenseOverlay(null));
}

// ── Hours ─────────────────────────────────────────────────────────────────────
function adjustHours(delta) {
  hoursValue = Math.max(0.25, Math.round((hoursValue + delta) * 4) / 4);
  renderHours();
}
function renderHours() {
  const el = document.getElementById("hoursDisplay");
  if (el) el.textContent = hoursValue % 1 === 0 ? String(hoursValue) : hoursValue.toFixed(2);
}

// ── Keypad ────────────────────────────────────────────────────────────────────
function handleKeypad(k) {
  if (k === "del") {
    amountRaw = amountRaw.slice(0, -1);
  } else if (k === ".") {
    if (!amountRaw.includes(".")) amountRaw += ".";
  } else {
    const dot = amountRaw.indexOf(".");
    if (dot >= 0 && amountRaw.length - dot > 2) return;
    amountRaw += k;
  }
  renderAmount();
}
function renderAmount() {
  const el = document.getElementById("amountVal");
  if (el) el.textContent = amountRaw || "0.00";
}
function getAmountValue() { return parseFloat(amountRaw) || 0; }

// ── Open overlays ─────────────────────────────────────────────────────────────
function openTimeOverlay(job) {
  activeJob = job; hoursValue = 2; timeCategory = "On-site";
  document.querySelectorAll("#timeCategory .chip").forEach((c, i) => c.classList.toggle("selected", i === 0));
  const el = document.getElementById("timeNotes"); if (el) el.value = "";
  const lbl = document.getElementById("timeJobLabel");
  if (lbl) lbl.textContent = job ? `${job.customer_name} — ${job.address}` : "No specific job";
  renderHours();
  document.getElementById("timeOverlay").classList.add("open");
}

function openExpenseOverlay(job) {
  activeJob = job; amountRaw = ""; expCategory = "Materials";
  document.querySelectorAll("#expenseCategory .chip").forEach((c, i) => c.classList.toggle("selected", i === 0));
  ["expenseVendor","expenseNotes"].forEach(id => { const el = document.getElementById(id); if (el) el.value = ""; });
  const lbl = document.getElementById("expenseJobLabel");
  if (lbl) lbl.textContent = job ? `${job.customer_name} — ${job.address}` : "No specific job";
  renderAmount();
  document.getElementById("expenseOverlay").classList.add("open");
}

function closeOverlay(id) { document.getElementById(id)?.classList.remove("open"); }

// ── Submissions ───────────────────────────────────────────────────────────────
async function submitTime() {
  const btn = document.getElementById("submitTime");
  if (btn) btn.disabled = true;
  const techId = currentSession ? `${currentSession.firstName} ${currentSession.lastName}` : "Crew";
  const body = {
    date:     new Date().toISOString().slice(0, 10),
    tech_id:  techId,
    lead_id:  activeJob ? (activeJob.quote_id || activeJob.booking_id || "") : "",
    minutes:  Math.round(hoursValue * 60),
    category: timeCategory,
    notes:    document.getElementById("timeNotes")?.value.trim() || "",
  };
  try {
    const res  = await fetch("/api/time", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || "Server error");
    closeOverlay("timeOverlay");
    showToast(`${hoursValue} hr${hoursValue !== 1 ? "s" : ""} logged`);
    if (body.lead_id) {
      todayTimeMap[body.lead_id] = (todayTimeMap[body.lead_id] || 0) + body.minutes;
      renderJobCards();
    }
  } catch (err) {
    showToast("Error: " + err.message, true);
  }
  if (btn) btn.disabled = false;
}

async function submitExpense() {
  const amount = getAmountValue();
  if (amount <= 0) { showToast("Enter an amount first", true); return; }
  const btn = document.getElementById("submitExpense");
  if (btn) btn.disabled = true;
  const techId = currentSession ? `${currentSession.firstName} ${currentSession.lastName}` : "Crew";
  const leadId = activeJob ? (activeJob.quote_id || activeJob.booking_id || "") : "";
  const body = {
    date:    new Date().toISOString().slice(0, 10),
    tech_id: techId,
    lead_id: leadId,
    type:    expCategory,
    vendor:  document.getElementById("expenseVendor")?.value.trim() || "",
    amount:  amount,
    notes:   document.getElementById("expenseNotes")?.value.trim() || "",
  };
  try {
    const res  = await fetch("/api/expenses", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || "Server error");
    closeOverlay("expenseOverlay");
    showToast(`$${amount.toFixed(2)} ${expCategory} logged`);
    if (leadId) {
      if (!todayExpMap[leadId]) todayExpMap[leadId] = [];
      todayExpMap[leadId].push({ type: expCategory, amount });
      renderJobCards();
    }
  } catch (err) {
    showToast("Error: " + err.message, true);
  }
  if (btn) btn.disabled = false;
}

// ── View tabs (Jobs / Map / Attendance) ───────────────────────────────────────
function bindViewTabs() {
  document.querySelectorAll(".view-tab").forEach(btn => {
    btn.addEventListener("click", () => {
      const tab = btn.dataset.tab;
      document.querySelectorAll(".view-tab").forEach(b => b.classList.toggle("active", b === btn));
      document.getElementById("listView").style.display       = tab === "list"       ? "" : "none";
      document.getElementById("mapView").style.display        = tab === "map"        ? "" : "none";
      const attView = document.getElementById("attendanceView");
      if (attView) attView.style.display = tab === "attendance" ? "" : "none";
      const leaveView = document.getElementById("leaveView");
      if (leaveView) leaveView.style.display = tab === "leave" ? "" : "none";
      const claimsView = document.getElementById("claimsView");
      if (claimsView) claimsView.style.display = tab === "claims" ? "" : "none";
      if (tab === "map" && !_mapLoaded) {
        _mapLoaded = true;
        renderCrewMap();
      }
      if (tab === "attendance") {
        loadCrewCorrections();
      }
      if (tab === "claims") {
        initClaimsTab();
      }
    });
  });
}

// ── Crew Expense Claims ───────────────────────────────────────────────────────
let _claimsInited = false;

function initClaimsTab() {
  if (!_claimsInited) {
    _claimsInited = true;
    // Set today's date
    const dateEl = document.getElementById("claimDate");
    if (dateEl && !dateEl.value) dateEl.value = new Date().toISOString().slice(0, 10);
    // Seed one empty line
    addClaimLine();
    // Add Line button
    const addLineBtn = document.getElementById("addClaimLineBtn");
    if (addLineBtn) addLineBtn.addEventListener("click", addClaimLine);
    // Submit button
    const submitBtn = document.getElementById("submitClaimBtn");
    if (submitBtn) submitBtn.addEventListener("click", submitClaim);
  }
  loadMyClaims();
}

function addClaimLine() {
  const container = document.getElementById("claimLines");
  if (!container) return;
  const row = document.createElement("div");
  row.style.cssText = "display:flex;gap:6px;align-items:center;flex-wrap:wrap;";
  row.innerHTML =
    '<select class="claim-cat" style="flex:1;min-width:100px;padding:8px 10px;background:hsl(220 14% 8%);border:1px solid hsl(220 10% 22%);border-radius:8px;color:hsl(220 15% 88%);font-size:13px;font-family:inherit;">' +
      '<option value="Fuel">Fuel</option><option value="Tools">Tools</option><option value="Materials">Materials</option>' +
      '<option value="Food">Food</option><option value="Accommodation">Accommodation</option><option value="Other" selected>Other</option>' +
    '</select>' +
    '<input type="text" placeholder="Description" style="flex:2;min-width:120px;padding:8px 10px;background:hsl(220 14% 8%);border:1px solid hsl(220 10% 22%);border-radius:8px;color:hsl(220 15% 88%);font-size:13px;font-family:inherit;" class="claim-desc" />' +
    '<input type="number" placeholder="Amount" min="0" step="0.01" style="flex:1;min-width:80px;padding:8px 10px;background:hsl(220 14% 8%);border:1px solid hsl(220 10% 22%);border-radius:8px;color:hsl(220 15% 88%);font-size:13px;font-family:inherit;" class="claim-amt" />' +
    '<input type="date" title="Item Date" style="flex:1;min-width:110px;padding:8px 10px;background:hsl(220 14% 8%);border:1px solid hsl(220 10% 22%);border-radius:8px;color:hsl(220 15% 88%);font-size:13px;font-family:inherit;" class="claim-item-date" />' +
    '<label title="Attach receipt photo" style="cursor:pointer;display:flex;align-items:center;justify-content:center;width:36px;height:36px;background:hsl(220 14% 14%);border:1px solid hsl(220 10% 22%);border-radius:8px;flex-shrink:0;">' +
      '<span class="rcpt-icon" style="font-size:17px;">📎</span>' +
      '<input type="file" accept="image/*" capture="environment" class="claim-receipt-file" style="display:none;" />' +
    '</label>' +
    '<input type="hidden" class="claim-receipt-url" value="" />' +
    '<button class="claim-rm-btn" style="background:transparent;border:none;color:hsl(0 70% 60%);font-size:18px;cursor:pointer;padding:0 4px;line-height:1;" title="Remove">×</button>';
  row.querySelector(".claim-rm-btn").addEventListener("click", () => row.remove());
  // Receipt photo upload
  row.querySelector(".claim-receipt-file").addEventListener("change", async function() {
    const file = this.files[0];
    if (!file) return;
    const icon = row.querySelector(".rcpt-icon");
    icon.textContent = "⏳";
    const reader = new FileReader();
    reader.onload = async function(e) {
      const b64 = e.target.result.split(",")[1];
      try {
        const r = await fetch("/api/crew/upload-receipt", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ base64: b64, mime_type: file.type }),
        });
        const d = await r.json();
        if (d.ok) {
          row.querySelector(".claim-receipt-url").value = d.url;
          icon.textContent = "✅";
        } else {
          icon.textContent = "❌";
          showCrewToast("Receipt upload failed: " + (d.error || "error"), true);
        }
      } catch(err) {
        icon.textContent = "❌";
        showCrewToast("Receipt upload error", true);
      }
    };
    reader.readAsDataURL(file);
  });
  container.appendChild(row);
}

async function submitClaim() {
  const date = (document.getElementById("claimDate") || {}).value || "";
  const notes = (document.getElementById("claimNotes") || {}).value || "";
  if (!date) { showCrewToast("Please enter a claim date.", true); return; }
  const lines = [];
  const jobId = (document.getElementById("claimJobId") || {}).value || "";
  document.querySelectorAll("#claimLines > div").forEach(row => {
    const cat  = (row.querySelector(".claim-cat") || {}).value || "Other";
    const desc = (row.querySelector(".claim-desc") || {}).value || "";
    const amt  = parseFloat((row.querySelector(".claim-amt") || {}).value || "0") || 0;
    const idate = (row.querySelector(".claim-item-date") || {}).value || "";
    const rcpt = (row.querySelector(".claim-receipt-url") || {}).value || "";
    if (desc || amt) lines.push({ category: cat, description: desc, amount: amt, item_date: idate, receipt_url: rcpt });
  });
  if (lines.length === 0) { showCrewToast("Add at least one line item.", true); return; }
  const btn = document.getElementById("submitClaimBtn");
  if (btn) btn.disabled = true;
  try {
    const r = await fetch("/api/crew/claims", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ claim_date: date, notes, job_id: jobId, items: lines }),
    });
    const d = await r.json();
    if (d.ok) {
      showCrewToast("Claim submitted!");
      (document.getElementById("claimNotes") || {}).value = "";
      document.getElementById("claimLines").innerHTML = "";
      addClaimLine();
      loadMyClaims();
    } else {
      showCrewToast(d.error || "Submission failed.", true);
    }
  } catch(e) {
    showCrewToast("Network error.", true);
  }
  if (btn) btn.disabled = false;
}

async function loadMyClaims() {
  const el = document.getElementById("myClaimsList");
  if (!el) return;
  el.innerHTML = '<div style="font-size:13px;color:hsl(220 15% 45%);padding:20px 0;text-align:center;">Loading…</div>';
  try {
    const r = await fetch("/api/crew/claims");
    const d = await r.json();
    if (!d.ok || !d.claims || d.claims.length === 0) {
      el.innerHTML = '<div style="font-size:13px;color:hsl(220 15% 45%);padding:20px 0;text-align:center;">No claims submitted yet.</div>';
      return;
    }
    const statusColor = { submitted: "hsl(38 80% 55%)", approved: "hsl(142 60% 50%)", rejected: "hsl(0 70% 60%)", paid: "hsl(217 80% 65%)" };
    el.innerHTML = d.claims.map(c => {
      const total = (Array.isArray(c.items) ? c.items.reduce((s, i) => s + (parseFloat(i.amount) || 0), 0) : 0).toFixed(2);
      const sc = statusColor[c.status] || "hsl(220 15% 55%)";
      const statusLabel = c.status === "submitted" ? "Pending Review" : (c.status || "submitted");
      return `<div style="background:hsl(220 10% 12%);border:1px solid hsl(220 10% 18%);border-radius:12px;padding:14px 16px;">
        <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:4px;">
          <span style="font-size:13px;font-weight:700;color:hsl(220 15% 88%);">${escCrew(c.claim_date || "")}</span>
          <span style="font-size:11px;font-weight:800;text-transform:uppercase;letter-spacing:.06em;color:${sc};">${escCrew(statusLabel)}</span>
        </div>
        <div style="font-size:13px;color:hsl(220 15% 55%);">${c.notes ? escCrew(c.notes) + " · " : ""}Total: <strong style="color:hsl(220 15% 88%);">$${total}</strong></div>
        ${c.status === "submitted" ? `<button data-del-claim="${escCrew(c.claim_id)}" style="margin-top:8px;background:transparent;border:none;color:hsl(0 70% 60%);font-size:12px;cursor:pointer;font-family:inherit;padding:0;">Withdraw</button>` : ""}
      </div>`;
    }).join("");
    el.querySelectorAll("[data-del-claim]").forEach(btn => {
      btn.addEventListener("click", async () => {
        if (!confirm("Withdraw this claim?")) return;
        const r2 = await fetch("/api/crew/claims/" + btn.dataset.delClaim, { method: "DELETE" });
        const d2 = await r2.json();
        if (d2.ok) loadMyClaims(); else showCrewToast(d2.error || "Error", true);
      });
    });
  } catch(e) {
    el.innerHTML = '<div style="font-size:13px;color:hsl(0 70% 60%);padding:20px 0;text-align:center;">Failed to load claims.</div>';
  }
}

function escCrew(s) {
  return String(s || "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");
}

function showCrewToast(msg, isErr) {
  const t = document.createElement("div");
  t.textContent = msg;
  t.style.cssText = `position:fixed;bottom:90px;left:50%;transform:translateX(-50%);background:${isErr?"hsl(0 60% 35%)":"hsl(142 50% 30%)"};color:#fff;padding:10px 20px;border-radius:10px;font-size:14px;font-weight:700;z-index:9999;max-width:85vw;text-align:center;`;
  document.body.appendChild(t);
  setTimeout(() => t.remove(), 3000);
}

// ── Crew Attendance Correction Requests ────────────────────────────────────────
function todayDateStr() {
  return new Date().toISOString().slice(0, 10);
}

async function loadCrewCorrections() {
  const list = document.getElementById("myCorrList");
  if (!list) return;
  try {
    const resp = await fetch("/api/crew/corrections");
    const data = await resp.json();
    if (!data.ok || !data.corrections || !data.corrections.length) {
      list.innerHTML = '<div style="font-size:13px;color:hsl(220 15% 45%);padding:20px 0;text-align:center;">No correction requests submitted yet.</div>';
      return;
    }
    const sorted = data.corrections.sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
    const statusColors = { pending: "#fbbf24", approved: "#4ade80", rejected: "#f87171" };
    list.innerHTML = sorted.map(c => {
      const color = statusColors[c.status] || "#aaa";
      return `<div style="background:hsl(220 10% 12%);border:1px solid hsl(220 10% 18%);border-radius:12px;padding:14px;">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
          <div style="font-size:13px;font-weight:700;">${esc(c.date)}</div>
          <span style="font-size:11px;font-weight:700;background:${color}22;color:${color};border-radius:99px;padding:2px 9px;">${esc(c.status)}</span>
        </div>
        <div style="font-size:12px;color:hsl(220 15% 55%);">Requested: <strong style="color:hsl(220 15% 78%)">${esc(c.requested_status)}</strong></div>
        ${c.reason ? `<div style="font-size:12px;color:hsl(220 15% 50%);margin-top:4px;">"${esc(c.reason)}"</div>` : ""}
        ${c.admin_notes ? `<div style="font-size:11px;color:hsl(220 15% 45%);margin-top:6px;">Admin: ${esc(c.admin_notes)}</div>` : ""}
      </div>`;
    }).join("");
  } catch {
    list.innerHTML = '<div style="font-size:13px;color:#f87171;padding:20px 0;text-align:center;">Failed to load requests.</div>';
  }
}

function bindCrewCorrections() {
  const corrDate = document.getElementById("corrDate");
  if (corrDate) corrDate.value = todayDateStr();

  const submitBtn = document.getElementById("btnSubmitCorr");
  if (!submitBtn) return;

  submitBtn.addEventListener("click", async () => {
    const date   = document.getElementById("corrDate").value;
    const status = document.getElementById("corrStatus").value;
    const reason = document.getElementById("corrReason").value.trim();
    if (!date || !status) {
      alert("Please select a date and the correct status.");
      return;
    }
    submitBtn.disabled = true;
    submitBtn.textContent = "Submitting…";
    try {
      const resp = await fetch("/api/crew/corrections", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ date, requested_status: status, reason }),
      });
      const data = await resp.json();
      if (!data.ok) {
        alert(data.error || "Failed to submit request.");
      } else {
        document.getElementById("corrStatus").value = "";
        document.getElementById("corrReason").value = "";
        document.getElementById("corrDate").value = todayDateStr();
        await loadCrewCorrections();
      }
    } catch {
      alert("Network error — please try again.");
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = "Submit Correction Request";
    }
  });
}

// ── Nav URL helper (platform-aware deep link) ─────────────────────────────────
function navHref(addr) {
  if (!addr) return "";
  const q = encodeURIComponent(addr);
  const iOS = /iPad|iPhone|iPod/.test(navigator.userAgent);
  return iOS ? `maps://maps.apple.com/?q=${q}` : `https://maps.google.com/maps?q=${q}`;
}

// ── Crew Map ──────────────────────────────────────────────────────────────────
function crewMapToken() {
  if (!_crewTokenP) {
    _crewTokenP = fetch("/api/config/mapbox").then(r => r.json()).then(d => {
      if (!d.ok) { _crewTokenP = null; throw new Error(d.error || "Map not configured"); }
      return d.token;
    }).catch(e => { _crewTokenP = null; throw e; });
  }
  return _crewTokenP;
}

function loadCrewMapboxSDK(token) {
  return new Promise((resolve, reject) => {
    if (window.mapboxgl) { mapboxgl.accessToken = token; return resolve(); }
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = "https://api.mapbox.com/mapbox-gl-js/v3.5.1/mapbox-gl.css";
    document.head.appendChild(link);
    const script = document.createElement("script");
    script.src = "https://api.mapbox.com/mapbox-gl-js/v3.5.1/mapbox-gl.js";
    script.onload  = () => { mapboxgl.accessToken = token; resolve(); };
    script.onerror = () => reject(new Error("Failed to load map library"));
    document.head.appendChild(script);
  });
}

async function renderCrewMap() {
  const mapEl  = document.getElementById("crewMapEl");
  const status = document.getElementById("crewMapStatus");
  if (!mapEl) return;

  const withCoords = _todayJobs.filter(j => j.lat && j.lng);

  if (!withCoords.length) {
    if (status) status.textContent = _todayJobs.length
      ? "No addresses geocoded yet — check back after the office saves coordinates."
      : "No jobs scheduled today.";
    return;
  }

  try {
    const token = await crewMapToken();
    await loadCrewMapboxSDK(token);

    if (_crewMap) { _crewMap.remove(); _crewMap = null; }
    _crewMarkers.forEach(m => m.remove()); _crewMarkers = [];

    const sorted = [...withCoords].sort((a, b) => {
      if (!a.scheduled_datetime) return 1;
      if (!b.scheduled_datetime) return -1;
      return new Date(a.scheduled_datetime) - new Date(b.scheduled_datetime);
    });

    _crewMap = new mapboxgl.Map({
      container: mapEl,
      style: "mapbox://styles/mapbox/dark-v11",
      center: [sorted[0].lng, sorted[0].lat],
      zoom: 11,
    });
    _crewMap.addControl(new mapboxgl.NavigationControl(), "bottom-right");

    _crewMap.on("load", () => {
      if (sorted.length > 1) {
        const coords = sorted.map(j => [j.lng, j.lat]);
        _crewMap.addSource("crew-route", {
          type: "geojson",
          data: { type: "Feature", geometry: { type: "LineString", coordinates: coords } },
        });
        _crewMap.addLayer({
          id: "crew-route-lyr", type: "line", source: "crew-route",
          layout: { "line-join": "round", "line-cap": "round" },
          paint: { "line-color": "#2d6ae0", "line-width": 2, "line-opacity": 0.65, "line-dasharray": [2, 2] },
        });
      }

      sorted.forEach((job, idx) => {
        const el = document.createElement("div");
        el.style.cssText = [
          "width:30px;height:30px;border-radius:50%;",
          "background:#2d6ae0;color:#fff;",
          "display:flex;align-items:center;justify-content:center;",
          "font-size:12px;font-weight:800;border:2px solid rgba(255,255,255,.7);",
          "cursor:pointer;box-shadow:0 2px 8px rgba(0,0,0,.5);",
        ].join("");
        el.textContent = String(idx + 1);

        const addr = job.address || "";
        const nav  = navHref(addr);

        const popup = new mapboxgl.Popup({ offset: 18, maxWidth: "260px", closeButton: true })
          .setHTML(`<div>
            <div class="cpop-name">${esc(job.customer_name || "—")}</div>
            <div class="cpop-addr">${esc(addr || "No address")}</div>
            <div class="cpop-btns">
              ${nav ? `<a class="cpop-btn cpop-nav" href="${nav}" target="_blank" rel="noopener">Navigate &#10132;</a>` : ""}
              ${job.phone ? `<button class="cpop-btn cpop-way"  data-bid="${esc(job.booking_id)}" data-action="on_the_way">On the way</button>`    : ""}
              ${job.phone ? `<button class="cpop-btn cpop-here" data-bid="${esc(job.booking_id)}" data-action="we_are_here">We're here</button>`    : ""}
              ${job.phone ? `<button class="cpop-btn cpop-late" data-bid="${esc(job.booking_id)}" data-action="running_late">Running late</button>` : ""}
            </div>
          </div>`);

        popup.on("open", () => {
          const pEl = popup.getElement();
          if (!pEl) return;
          pEl.querySelectorAll("[data-action]").forEach(btn => {
            btn.addEventListener("click", () => {
              const j = _todayJobs.find(x => x.booking_id === btn.dataset.bid);
              if (j) crewMapNotify(btn.dataset.action, j, btn);
            });
          });
        });

        const marker = new mapboxgl.Marker({ element: el })
          .setLngLat([job.lng, job.lat])
          .setPopup(popup)
          .addTo(_crewMap);

        el.addEventListener("click", () => marker.togglePopup());
        _crewMarkers.push(marker);
      });

      if (sorted.length > 1) {
        const bounds = new mapboxgl.LngLatBounds();
        sorted.forEach(j => bounds.extend([j.lng, j.lat]));
        _crewMap.fitBounds(bounds, { padding: 50, maxZoom: 13 });
      }

      if (status) status.textContent = `${sorted.length} job${sorted.length !== 1 ? "s" : ""} on map · Tap a pin to navigate or notify`;
    });
  } catch (err) {
    if (status) status.textContent = "Map unavailable: " + err.message;
  }
}

async function crewMapNotify(action, job, btn) {
  const orig = btn.textContent;
  btn.disabled = true; btn.textContent = "Sending…";
  try {
    const res  = await fetch("/api/crew/notify", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action, phone: job.phone, customer_name: job.customer_name, booking_id: job.booking_id }),
    });
    const data = await res.json();
    if (data.ok) {
      btn.textContent = "Sent!";
      btn.style.background = "#15803d";
      setTimeout(() => { btn.textContent = orig; btn.style.background = ""; btn.disabled = false; }, 3000);
    } else {
      showToast(data.error || "Send failed", true);
      btn.textContent = orig; btn.disabled = false;
    }
  } catch {
    showToast("Network error", true);
    btn.textContent = orig; btn.disabled = false;
  }
}

// ── Toast ─────────────────────────────────────────────────────────────────────
function showToast(msg, isError = false) {
  const t = document.getElementById("toast"); if (!t) return;
  t.textContent = msg;
  t.className   = "toast" + (isError ? " error" : "");
  t.classList.add("show");
  setTimeout(() => t.classList.remove("show"), 3000);
}

function esc(s) {
  return String(s || "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;").replace(/'/g,"&#39;");
}
