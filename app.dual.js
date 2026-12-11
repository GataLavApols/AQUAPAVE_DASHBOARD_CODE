// AquaPave AI dashboard — Firebase Realtime Database edition.
// Data is read live from the RTDB (no ESP32 IP polling, no manual connect).
//   /aquapave/upper_tank  -> water level board
//   /aquapave/filter      -> water quality board
// The theme, charts and KPIs are unchanged; only the data source was swapped.

const FIREBASE_CONFIG = {
  apiKey: 'AIzaSyBIec4v7Wziad-FgxmCysgwdFlm7W7mcfo',
  databaseURL: 'https://aquapave-database-default-rtdb.asia-southeast1.firebasedatabase.app/',
};

const WATER_PATH = 'aquapave/upper_tank';
const QUALITY_PATH = 'aquapave/filter';
// Written by the dashboard, read by the upper-tank ESP32.
// Kept separate from WATER_PATH because the firmware overwrites that node every second.
const VALVE_OVERRIDE_PATH = 'aquapave/control/upper_tank/valveOverride';

const MAX_POINTS = 1500;
const OFFLINE_THRESHOLD_MS = 30000;
const AUTO_VALVE_THRESHOLD = 0.70;
const FLATLINE_THRESHOLD_MS = 90000;
const ALARM_COOLDOWN_MS = 15000;
const MAX_ALERTS = 50;
const TURBIDITY_CLEAR_NTU_MAX = 40;
const TURBIDITY_DIRTY_NTU_MIN = 120;
const FILTER_EFFICIENCY_WEIGHTS = [-0.71863848, -0.56566994, 0.73802914, -1.28926102];
const FILTER_EFFICIENCY_BIAS = 88.73732907365545;
const FILTER_EFFICIENCY_MEANS = [249.621741, 4.99600086, 7.25006217, 2.75361437];
const FILTER_EFFICIENCY_SCALES = [144.26961376, 2.87686273, 0.72235594, 1.29209535];

const state = {
  connected: false,
  lastUpdate: null,
  devices: {
    water: { history: [], received: false, lastUpdate: null },
    quality: { history: [], received: false, lastUpdate: null },
  },
  charts: { history: null },
  offline: false,
  valveOverride: { known: false, active: false, pending: false, error: null },
  alarmEnabled: false,
  lastAlarmMs: 0,
  audioCtx: null,
  activeFaults: {},
  alertLog: [],
  flatline: {
    ph: { val: null, since: 0 },
    turb: { val: null, since: 0 },
  },
};
let db = null;

const elements = {
  firebaseStatus: document.getElementById('firebase-status'),
  firebaseLastUpdate: document.getElementById('firebase-last-update'),
  alarmToggleBtn: document.getElementById('alarm-toggle-btn'),
  alertBanner: document.getElementById('alert-banner'),
  alertBannerText: document.getElementById('alert-banner-text'),
  alertLogList: document.getElementById('alert-log-list'),
  clearAlertsBtn: document.getElementById('clear-alerts-btn'),
  pauseBtn: document.getElementById('pause-btn'),
  timeRange: document.getElementById('time-range'),
  historyCanvas: document.getElementById('history-chart'),
  recentList: document.getElementById('recent-readings'),
  turbValue: document.getElementById('turb-value'),
  turbTrend: document.getElementById('turb-trend'),
  turbClarity: document.getElementById('turb-clarity'),
  phValue: document.getElementById('ph-value'),
  phTrend: document.getElementById('ph-trend'),
  tdsValue: document.getElementById('tds-value'),
  tdsTrend: document.getElementById('tds-trend'),
  wlGaugeValue: document.getElementById('waterlevel-value'),
  wlLevelCard: document.getElementById('wl-level-card'),
  wlCurrent: document.getElementById('wl-current'),
  wlTrend: document.getElementById('wl-trend'),
  wlLevelStatus: document.getElementById('wl-level-status'),
  wlFault: document.getElementById('wl-fault'),
  distCurrent: document.getElementById('dist-current'),
  distTrend: document.getElementById('dist-trend'),
  wlPredicted: document.getElementById('wl-predicted'),
  wlPredictionState: document.getElementById('wl-prediction-state'),
  wlCurrentCm: document.getElementById('wl-current-cm'),
  wlRate: document.getElementById('wl-rate'),
  wlTankHeight: document.getElementById('wl-tank-height'),
  wlFlow: document.getElementById('wl-flow'),
  wlFlowTrend: document.getElementById('wl-flow-trend'),
  wlValve: document.getElementById('wl-valve'),
  wlValveOverride: document.getElementById('wl-valve-override'),
  wlValveOverrideNote: document.getElementById('wl-valve-override-note'),
  fTurbCard: document.getElementById('f-turb-card'),
  fTurbValue: document.getElementById('f-turb-value'),
  fTurbTrend: document.getElementById('f-turb-trend'),
  fTurbFault: document.getElementById('f-turb-fault'),
  fPhCard: document.getElementById('f-ph-card'),
  fPhValue: document.getElementById('f-ph-value'),
  fPhTrend: document.getElementById('f-ph-trend'),
  fPhFault: document.getElementById('f-ph-fault'),
  fTdsValue: document.getElementById('f-tds-value'),
  fTdsTrend: document.getElementById('f-tds-trend'),
  fQualityCard: document.getElementById('f-quality-card'),
  fQualityPredicted: document.getElementById('f-quality-predicted'),
  fWlCard: document.getElementById('f-wl-card'),
  fWlValue: document.getElementById('f-wl-value'),
  fWlTrend: document.getElementById('f-wl-trend'),
  fWlFault: document.getElementById('f-wl-fault'),
  tabButtons: document.querySelectorAll('.sidebar__nav-item[data-tab]'),
  views: document.querySelectorAll('.view'),
};

function init() {
  bindTabs();
  bindEvents();
  initCharts();
  renderAll();
  renderAlertLog();
  connectFirebase();
  startOfflineWatchdog();
}

function bindTabs() {
  elements.tabButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      const tab = btn.getAttribute('data-tab');
      elements.tabButtons.forEach((b) => b.classList.toggle('sidebar__nav-item--active', b === btn));
      elements.views.forEach((v) => v.classList.toggle('view--active', v.id === `view-${tab}`));
    });
  });
}

function bindEvents() {
  elements.pauseBtn?.addEventListener('click', () => {
    state.paused = !state.paused;
    elements.pauseBtn.textContent = state.paused ? 'Resume' : 'Pause';
  });
  elements.timeRange?.addEventListener('change', renderHistoryChart);
  elements.wlValveOverride?.addEventListener('click', toggleValveOverride);
  elements.alarmToggleBtn?.addEventListener('click', toggleAlarmSound);
  elements.clearAlertsBtn?.addEventListener('click', () => {
    state.alertLog = [];
    renderAlertLog();
  });
}

/* ── Manual valve override ── */

function isValveAutoLocked() {
  if (state.valveOverride.active) return false;
  const s = state.devices.water.history;
  if (!s.length || state.offline) return false;
  const latest = s[s.length - 1];
  return latest.waterLevel >= AUTO_VALVE_THRESHOLD || latest.valveOpen === true;
}

function toggleValveOverride() {
  const o = state.valveOverride;
  if (!db || !o.known || o.pending || isValveAutoLocked()) return;
  const next = !o.active;
  o.pending = true;
  o.error = null;
  renderValveOverride();
  db.ref(VALVE_OVERRIDE_PATH)
    .set(next)
    .catch((err) => {
      console.error('[Firebase] Valve override write failed:', err?.code || err?.message);
      o.error = `Could not send command (${err?.code || err?.message || 'unknown'})`;
    })
    .finally(() => {
      o.pending = false;
      renderValveOverride();
    });
}

function renderValveOverride() {
  const btn = elements.wlValveOverride;
  if (!btn) return;
  const o = state.valveOverride;
  const autoLocked = isValveAutoLocked();

  btn.disabled = !o.known || o.pending || autoLocked;
  btn.classList.toggle('valve-override--open', !autoLocked && o.active);
  btn.classList.toggle('valve-override--closed', !autoLocked && !o.active);
  btn.classList.toggle('valve-override--locked', autoLocked);
  btn.setAttribute('aria-pressed', String(o.active));

  if (autoLocked) {
    btn.textContent = 'Auto-valve active (\u2265 70%)';
  } else {
    btn.textContent = o.active ? 'Close valve (override on)' : 'Open valve (override)';
  }

  let note;
  if (o.error) note = o.error;
  else if (!o.known) note = 'Connecting\u2026';
  else if (o.pending) note = 'Sending command\u2026';
  else if (autoLocked) note = 'Auto-discharge active (\u2265 70%). Manual override available below 70%.';
  else if (o.active) note = 'Valve held open regardless of water level. Click again to close.';
  else note = 'Automatic mode (opens at 70% for 20 s).';
  setText(elements.wlValveOverrideNote, note);
}

/* ── Firebase ── */

function connectFirebase() {
  if (typeof firebase === 'undefined' || !firebase.initializeApp) {
    setFirebaseStatus('Firebase SDK failed to load', 'error');
    return;
  }

  try {
    firebase.initializeApp(FIREBASE_CONFIG);
  } catch (e) {
    // Already initialized (e.g. hot reload) — safe to ignore.
  }
  db = firebase.database();

  db.ref('.info/connected').on('value', (snap) => {
    state.connected = snap.val() === true;
    console.log('[Firebase] Connection state:', state.connected);
    refreshFirebaseStatus();
  });

  const onError = (err) => {
    console.error('[Firebase] Listen error:', err?.code || err?.message || 'unknown');
    setFirebaseStatus(`Firebase error: ${err?.code || err?.message || 'unknown'}`, 'error');
  };

  db.ref(WATER_PATH).on(
    'value',
    (snap) => {
      const data = snap.val();
      console.log('[Firebase] Water data received:', data);
      if (!data) {
        console.log('[Firebase] Water data is null/empty');
        return;
      }
      ingestWaterSample(data);
      console.log('[Firebase] Water sample ingested, history length:', state.devices.water.history.length);
      state.devices.water.received = true;
      state.devices.water.lastUpdate = Date.now();
      markUpdated();
    },
    onError
  );

  db.ref(VALVE_OVERRIDE_PATH).on(
    'value',
    (snap) => {
      state.valveOverride.known = true;
      state.valveOverride.active = snap.val() === true;
      renderValveOverride();
    },
    onError
  );

  db.ref(QUALITY_PATH).on(
    'value',
    (snap) => {
      const data = snap.val();
      if (!data) return;
      ingestQualitySample(data);
      state.devices.quality.received = true;
      state.devices.quality.lastUpdate = Date.now();
      markUpdated();
    },
    onError
  );
}

function markUpdated() {
  state.lastUpdate = Date.now();
  state.offline = false;
  console.log('[Dashboard] markUpdated called, lastUpdate:', state.lastUpdate);
  refreshFirebaseStatus();
  renderAll();
}

function refreshFirebaseStatus() {
  if (state.offline) {
    setFirebaseStatus('Offline — no data for 30+ seconds', 'error');
  } else if (!state.connected) {
    setFirebaseStatus('Disconnected — retrying…', 'error');
  } else if (!state.devices.water.received && !state.devices.quality.received) {
    setFirebaseStatus('Connected — waiting for data', 'ok');
  } else {
    setFirebaseStatus('Live from Firebase', 'ok');
  }

  if (elements.firebaseLastUpdate) {
    elements.firebaseLastUpdate.textContent = state.lastUpdate
      ? `Last update ${formatTime(state.lastUpdate)}`
      : 'Waiting for first reading';
  }
}

function setFirebaseStatus(text, tone = 'normal') {
  const el = elements.firebaseStatus;
  if (!el) return;
  el.textContent = text;
  el.classList.remove('topbar__status--ok', 'topbar__status--error');
  if (tone === 'ok') el.classList.add('topbar__status--ok');
  if (tone === 'error') el.classList.add('topbar__status--error');
}

function startOfflineWatchdog() {
  setInterval(updateOfflineState, 5000);
}

function updateOfflineState() {
  if (!state.lastUpdate) return; // No data ever received yet
  const stale = Date.now() - state.lastUpdate > OFFLINE_THRESHOLD_MS;
  const wasOffline = state.offline;
  state.offline = stale;
  if (state.offline) {
    clearAllValues();
  } else if (state.offline !== wasOffline) {
    renderAll();
  }
  evaluateSensorFaults();
  refreshFirebaseStatus();
}

/* ── Ingestion ── */

function pushSample(list, sample) {
  list.push(sample);
  if (list.length > MAX_POINTS) list.splice(0, list.length - MAX_POINTS);
}

function ingestQualitySample(raw) {
  const now = Date.now();
  const phVal = normalizeNumber(raw.ph);
  const turbVal = normalizeNumber(raw.turbidity);
  updateFlatline('ph', phVal, now);
  updateFlatline('turb', turbVal, now);

  pushSample(state.devices.quality.history, {
    timestamp: now,
    turbidity: Number(raw.turbidity ?? 0),
    turbidityRaw: normalizeInt(raw.turbidityRaw ?? raw.turbidity_raw ?? raw.raw),
    clearRaw: normalizeInt(raw.clearRaw ?? raw.clear_raw),
    dirtyRaw: normalizeInt(raw.dirtyRaw ?? raw.dirty_raw),
    ph: Number(raw.ph ?? 7),
    tds: Number(raw.tds ?? 0),
    waterLevelCm: normalizeNumber(raw.waterLevelCm ?? raw.water_level_cm),
    efficiency: normalizeNumber(raw.efficiency),
    prediction: normalizeInt(raw.prediction),
    phFaultFlag: raw.phFault === true,
    turbFaultFlag: raw.turbFault === true,
    ultrasonicFaultFlag: raw.ultrasonicFault === true,
  });
}

function ingestWaterSample(raw) {
  const tankH = normalizeNumber(raw.tankHeightCm ?? raw.tank_height_cm);
  const threshold = normalizeNumber(raw.zeroWaterThresholdCm ?? raw.zero_water_threshold_cm) ?? 0.5;
  let waterLevelCm = normalizeNumber(raw.waterLevelCm ?? raw.water_level_cm);
  let distanceCm = normalizeNumber(raw.distanceCm ?? raw.distance_cm ?? raw.ultrasonicCm ?? raw.ultrasonic_cm);
  if (distanceCm != null && distanceCm < 0) distanceCm = 0;

  let waterLevel = normalizeLevel(raw.waterLevel ?? raw.waterLevelNormalized);
  if (waterLevel == null && tankH != null && waterLevelCm != null) waterLevel = clamp01(waterLevelCm / tankH);
  if (waterLevel == null && tankH != null && distanceCm != null) waterLevel = clamp01((tankH - distanceCm) / tankH);
  if (waterLevel == null) waterLevel = 0;
  if (waterLevelCm == null && tankH != null) waterLevelCm = tankH * waterLevel;

  pushSample(state.devices.water.history, {
    timestamp: Date.now(),
    waterLevel,
    waterLevelCm,
    distanceCm,
    tankHeightCm: tankH,
    zeroWaterThresholdCm: threshold,
    waterFlowLmin: normalizeNumber(raw.waterFlowLmin ?? raw.water_flow_lmin),
    waterRateCmPerSec: normalizeNumber(raw.waterRateCmPerSec ?? raw.water_rate_cm_per_sec),
    predictionReady: normalizeBool(raw.predictionReady),
    predictedWaterLevel10s: normalizeNumber(raw.predictedWaterLevel10s ?? raw.predicted_water_level_10s),
    valveOpen: raw.valveOpen === undefined ? null : normalizeBool(raw.valveOpen),
    ultrasonicFaultFlag: raw.ultrasonicFault === true,
  });
}

/* ── Rendering ── */

function setText(el, text) {
  if (el) el.textContent = text;
}

function renderAll() {
  if (state.offline) {
    clearAllValues();
    evaluateSensorFaults();
    return;
  }
  renderQuality();
  renderWater();
  renderHistoryChart();
  renderRecent();
  evaluateSensorFaults();
}

function clearAllValues() {
  try {
    if (elements.turbValue) setText(elements.turbValue, '-- NTU');
    if (elements.turbTrend) setText(elements.turbTrend, '--');
    if (elements.turbClarity) setText(elements.turbClarity, '--');
    if (elements.turbClarity) elements.turbClarity.className = 'status-pill status-pill--unknown';

    if (elements.phValue) setText(elements.phValue, '--');
    if (elements.phTrend) setText(elements.phTrend, '--');

    if (elements.tdsValue) setText(elements.tdsValue, '-- ppm');
    if (elements.tdsTrend) setText(elements.tdsTrend, '--');

    if (elements.wlGaugeValue) setText(elements.wlGaugeValue, '-- %');
    if (elements.wlCurrent) setText(elements.wlCurrent, '-- cm');
    if (elements.wlTrend) setText(elements.wlTrend, '--');
    if (elements.wlLevelStatus) {
      setText(elements.wlLevelStatus, '--');
      elements.wlLevelStatus.className = 'status-pill status-pill--unknown';
    }
    if (elements.distCurrent) setText(elements.distCurrent, '-- cm');
    if (elements.distTrend) setText(elements.distTrend, '--');
    if (elements.wlTankHeight) setText(elements.wlTankHeight, '--');
    if (elements.wlCurrentCm) setText(elements.wlCurrentCm, '--');
    if (elements.wlRate) setText(elements.wlRate, '--');
    if (elements.wlFlow) setText(elements.wlFlow, '-- L/min');
    if (elements.wlFlowTrend) setText(elements.wlFlowTrend, '--');
    if (elements.wlValve) setText(elements.wlValve, '--');
    if (elements.wlValve) elements.wlValve.className = 'status-pill status-pill--unknown';
    if (elements.wlValve?.closest('.card')) setPredictionCardTone(elements.wlValve.closest('.card'), 'unknown');
    if (elements.wlPredicted) setText(elements.wlPredicted, '-- cm');
    if (elements.wlPredictionState) setText(elements.wlPredictionState, '--');
    if (elements.wlPredictionState) elements.wlPredictionState.className = 'status-pill status-pill--unknown';

    if (elements.fTurbValue) setText(elements.fTurbValue, '-- NTU');
    if (elements.fTurbTrend) setText(elements.fTurbTrend, '--');
    if (elements.fPhValue) setText(elements.fPhValue, '--');
    if (elements.fPhTrend) setText(elements.fPhTrend, '--');
    if (elements.fTdsValue) setText(elements.fTdsValue, '-- ppm');
    if (elements.fTdsTrend) setText(elements.fTdsTrend, '--');
    if (elements.fQualityPredicted) setText(elements.fQualityPredicted, '--');
    if (elements.fWlValue) setText(elements.fWlValue, '-- cm');
    if (elements.fWlTrend) setText(elements.fWlTrend, '--');

    if (elements.recentList) elements.recentList.textContent = '';
    renderValveOverride();

    if (state.charts.history) {
      state.charts.history.data.labels = [];
      state.charts.history.data.datasets.forEach((d) => {
        d.data = [];
      });
      state.charts.history.update('none');
    }
  } catch (e) {
    console.error('[Dashboard] clearAllValues error:', e);
  }
}

function renderQuality() {
  if (state.offline) return;
  const s = state.devices.quality.history;
  if (!s.length) return;
  const latest = s[s.length - 1];

  setText(elements.turbValue, `${latest.turbidity.toFixed(2)} NTU`);
  setText(elements.phValue, latest.ph.toFixed(2));
  setText(elements.tdsValue, `${latest.tds.toFixed(0)} ppm`);

  applyTrend(elements.turbTrend, s, 'turbidity', ' NTU');
  applyTrend(elements.phTrend, s, 'ph', '');
  applyTrend(elements.tdsTrend, s, 'tds', ' ppm');
  renderTurbidityClarity(latest);
  renderFilterPrediction(s);

  setText(elements.fTurbValue, elements.turbValue.textContent);
  setText(elements.fPhValue, elements.phValue.textContent);
  setText(elements.fTdsValue, elements.tdsValue.textContent);
  elements.fTurbTrend.textContent = elements.turbTrend.textContent;
  elements.fTurbTrend.className = elements.turbTrend.className;
  elements.fPhTrend.textContent = elements.phTrend.textContent;
  elements.fPhTrend.className = elements.phTrend.className;
  elements.fTdsTrend.textContent = elements.tdsTrend.textContent;
  elements.fTdsTrend.className = elements.tdsTrend.className;

  if (typeof latest.waterLevelCm === 'number') {
    setText(elements.fWlValue, `${latest.waterLevelCm.toFixed(2)} cm`);
    applyTrend(elements.fWlTrend, s, 'waterLevelCm', ' cm', 2);
  } else {
    setText(elements.fWlValue, '-- cm');
    elements.fWlTrend.textContent = '--';
    elements.fWlTrend.classList.remove('card__trend--down');
  }
}

function renderWater() {
  if (state.offline) return;
  const s = state.devices.water.history;
  if (!s.length) return;
  const latest = s[s.length - 1];
  console.log('[Render] Water data:', latest);
  const currentPercent = (latest.waterLevel * 100).toFixed(0);
  const currentCm = typeof latest.waterLevelCm === 'number' ? latest.waterLevelCm.toFixed(2) : '--';

  setText(elements.wlGaugeValue, `${currentPercent} %`);
  setText(elements.wlCurrent, `${currentCm} cm`);
  applyTrend(elements.wlTrend, s, 'waterLevelCm', ' cm', 2);

  if (elements.wlLevelStatus) {
    const pct = latest.waterLevel * 100;
    if (pct >= 70) {
      setPill(elements.wlLevelStatus, 'Danger', 'dirty');
    } else if (pct >= 30) {
      setPill(elements.wlLevelStatus, 'Warning', 'warning');
    } else {
      setPill(elements.wlLevelStatus, 'Safe', 'clear');
    }
  }

  if (elements.distCurrent && typeof latest.distanceCm === 'number') {
    setText(elements.distCurrent, `${latest.distanceCm.toFixed(1)} cm`);
    applyTrend(elements.distTrend, s, 'distanceCm', ' cm', 1);
  }

  setText(elements.wlTankHeight, typeof latest.tankHeightCm === 'number' ? latest.tankHeightCm.toFixed(1) : '--');
  setText(elements.wlCurrentCm, typeof latest.waterLevelCm === 'number' ? latest.waterLevelCm.toFixed(2) : '--');
  setText(elements.wlRate, typeof latest.waterRateCmPerSec === 'number' ? latest.waterRateCmPerSec.toFixed(4) : '--');

  if (elements.wlFlow) {
    setText(elements.wlFlow,
      typeof latest.waterFlowLmin === 'number' ? `${latest.waterFlowLmin.toFixed(2)} L/min` : '-- L/min');
    applyTrend(elements.wlFlowTrend, s, 'waterFlowLmin', ' L/min', 2);
  }

  if (elements.wlValve) {
    if (latest.valveOpen === true) {
      setPill(elements.wlValve, 'VALVE OPEN', 'dirty');
      setPredictionCardTone(elements.wlValve.closest('.card'), 'dirty');
    } else if (latest.valveOpen === false) {
      setPill(elements.wlValve, 'VALVE CLOSED', 'clear');
      setPredictionCardTone(elements.wlValve.closest('.card'), 'clear');
    } else {
      setPill(elements.wlValve, '--', 'unknown');
      setPredictionCardTone(elements.wlValve.closest('.card'), 'unknown');
    }
  }

  if (latest.predictionReady && typeof latest.predictedWaterLevel10s === 'number') {
    setText(elements.wlPredicted, `${latest.predictedWaterLevel10s.toFixed(2)} cm`);
    setPill(elements.wlPredictionState, 'Prediction ready', 'ready');
  } else {
    setText(elements.wlPredicted, '-- cm');
    setPill(elements.wlPredictionState, 'Warming up (filling history)', 'unknown');
  }

  renderValveOverride();
}

/* ── Automated Sensor Fault Detection & Alerts ── */

function updateFlatline(key, val, now) {
  const f = state.flatline[key];
  if (!f) return;
  if (val == null || f.val !== val) {
    f.val = val;
    f.since = now;
  }
}

function isFlatlined(key, now, ignoreZero = false) {
  const f = state.flatline[key];
  if (!f || f.val == null || !f.since) return false;
  if (ignoreZero && f.val <= 0.5) return false;
  return now - f.since >= FLATLINE_THRESHOLD_MS;
}

function setCardFault(cardEl, pillEl, faultMsg) {
  const faulted = Boolean(faultMsg);
  if (cardEl) cardEl.classList.toggle('card--fault', faulted);
  if (pillEl) {
    pillEl.hidden = !faulted;
    if (faulted) pillEl.textContent = 'Sensor Fault \u2014 Check Probe';
  }
}

function evaluateSensorFaults() {
  const now = Date.now();
  const nextFaults = {};

  const wHist = state.devices.water.history;
  const wLatest = wHist.length ? wHist[wHist.length - 1] : null;
  let upperFault = null;
  if (state.devices.water.received) {
    if (state.devices.water.lastUpdate && now - state.devices.water.lastUpdate > OFFLINE_THRESHOLD_MS) {
      upperFault = 'Upper Tank board offline (>30s no data)';
    } else if (wLatest) {
      const noEcho = wLatest.ultrasonicFaultFlag || wLatest.distanceCm == null;
      const timeoutDuringFlow =
        wLatest.tankHeightCm != null &&
        wLatest.distanceCm >= wLatest.tankHeightCm &&
        (wLatest.waterFlowLmin ?? 0) > 0.05;
      if (noEcho || timeoutDuringFlow) {
        upperFault = 'Upper Tank Ultrasonic Fault \u2014 Check Probe';
      }
    }
  }
  if (upperFault) nextFaults.upperUltrasonic = upperFault;
  setCardFault(elements.wlLevelCard, elements.wlFault, upperFault);

  const qHist = state.devices.quality.history;
  const qLatest = qHist.length ? qHist[qHist.length - 1] : null;
  let phFault = null;
  let turbFault = null;
  let lowerWlFault = null;

  if (state.devices.quality.received) {
    if (state.devices.quality.lastUpdate && now - state.devices.quality.lastUpdate > OFFLINE_THRESHOLD_MS) {
      nextFaults.lowerOffline = 'Lower Tank board offline (>30s no data)';
    } else if (qLatest) {
      if (
        qLatest.phFaultFlag ||
        !Number.isFinite(qLatest.ph) ||
        qLatest.ph <= 0.1 ||
        qLatest.ph >= 13.9 ||
        isFlatlined('ph', now, false)
      ) {
        phFault = 'pH Sensor Fault \u2014 Check Probe / BNC';
        nextFaults.lowerPh = phFault;
      }

      if (
        qLatest.turbFaultFlag ||
        !Number.isFinite(qLatest.turbidity) ||
        isFlatlined('turb', now, true)
      ) {
        turbFault = 'Turbidity Sensor Fault \u2014 Check Probe';
        nextFaults.lowerTurb = turbFault;
      }

      if (qLatest.ultrasonicFaultFlag || !Number.isFinite(qLatest.waterLevelCm)) {
        lowerWlFault = 'Lower Tank Ultrasonic Fault \u2014 Check Probe';
        nextFaults.lowerUltrasonic = lowerWlFault;
      }
    }
  }

  setCardFault(elements.fPhCard, elements.fPhFault, phFault);
  setCardFault(elements.fTurbCard, elements.fTurbFault, turbFault);
  setCardFault(elements.fWlCard, elements.fWlFault, lowerWlFault);

  reconcileFaults(nextFaults);
}

function reconcileFaults(nextFaults) {
  let triggeredNew = false;

  for (const [key, msg] of Object.entries(nextFaults)) {
    if (!state.activeFaults[key]) {
      pushAlert('FAULT', msg);
      triggeredNew = true;
    }
  }

  for (const [key, prevMsg] of Object.entries(state.activeFaults)) {
    if (!nextFaults[key]) {
      pushAlert('RECOVERED', `${prevMsg} \u2014 cleared`);
    }
  }

  state.activeFaults = nextFaults;
  renderAlertBanner();
  if (triggeredNew) playFaultBeep();
}

function pushAlert(kind, message) {
  state.alertLog.unshift({
    timestamp: Date.now(),
    kind,
    message,
  });
  if (state.alertLog.length > MAX_ALERTS) state.alertLog.length = MAX_ALERTS;
  renderAlertLog();
}

function renderAlertBanner() {
  const banner = elements.alertBanner;
  if (!banner) return;
  const msgs = Object.values(state.activeFaults);
  banner.hidden = msgs.length === 0;
  if (msgs.length > 0) {
    setText(elements.alertBannerText, msgs.join('  \u2022  '));
  }
}

function renderAlertLog() {
  const list = elements.alertLogList;
  if (!list) return;
  list.textContent = '';

  if (!state.alertLog.length) {
    const li = document.createElement('li');
    li.className = 'reading-list__item';
    li.textContent = 'No sensor faults detected.';
    list.appendChild(li);
    return;
  }

  state.alertLog.forEach((entry) => {
    const li = document.createElement('li');
    li.className = 'reading-list__item';

    const left = document.createElement('div');
    left.className = 'reading-list__left';

    const msg = document.createElement('span');
    msg.className = 'reading-list__values';
    msg.textContent = entry.message;

    const ts = document.createElement('span');
    ts.className = 'reading-list__timestamp';
    ts.textContent = formatTime(entry.timestamp);

    left.appendChild(msg);
    left.appendChild(ts);

    const badge = document.createElement('span');
    badge.className =
      entry.kind === 'FAULT'
        ? 'reading-list__badge reading-list__badge--fault'
        : 'reading-list__badge reading-list__badge--recovered';
    badge.textContent = entry.kind;

    li.appendChild(left);
    li.appendChild(badge);
    list.appendChild(li);
  });
}

function toggleAlarmSound() {
  state.alarmEnabled = !state.alarmEnabled;
  const btn = elements.alarmToggleBtn;
  if (btn) {
    btn.classList.toggle('alarm-toggle--on', state.alarmEnabled);
    btn.setAttribute('aria-pressed', String(state.alarmEnabled));
    btn.textContent = state.alarmEnabled ? 'Alarm Sound: On' : 'Alarm Sound: Off';
  }
  if (state.alarmEnabled) {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (Ctx && !state.audioCtx) state.audioCtx = new Ctx();
    if (state.audioCtx?.state === 'suspended') state.audioCtx.resume();
    if (Object.keys(state.activeFaults).length > 0) playFaultBeep(true);
  }
}

function playFaultBeep(force = false) {
  if (!state.alarmEnabled) return;
  const now = Date.now();
  if (!force && now - state.lastAlarmMs < ALARM_COOLDOWN_MS) return;
  state.lastAlarmMs = now;

  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return;
  if (!state.audioCtx) state.audioCtx = new Ctx();
  const ctx = state.audioCtx;
  if (ctx.state === 'suspended') ctx.resume();

  const playTone = (freq, startOffset, duration) => {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(0.001, ctx.currentTime + startOffset);
    gain.gain.exponentialRampToValueAtTime(0.15, ctx.currentTime + startOffset + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + startOffset + duration);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(ctx.currentTime + startOffset);
    osc.stop(ctx.currentTime + startOffset + duration + 0.02);
  };

  playTone(880, 0, 0.16);
  playTone(660, 0.2, 0.22);
}

function initCharts() {
  state.charts.history = new Chart(elements.historyCanvas.getContext('2d'), {
    type: 'line',
    data: { labels: [], datasets: [{ label: 'Turbidity (NTU)', data: [], borderColor: '#2563eb', tension: 0.35 }, { label: 'pH', data: [], borderColor: '#22c55e', tension: 0.35 }, { label: 'TDS (ppm)', data: [], borderColor: '#a855f7', tension: 0.35, yAxisID: 'y2' }] },
    options: { maintainAspectRatio: false, scales: { y2: { position: 'right', grid: { drawOnChartArea: false } } } },
  });
}

function renderHistoryChart() {
  if (state.offline) return;
  const c = state.charts.history;
  if (!c) return;
  const cutoff = Date.now() - Number(elements.timeRange.value || 300) * 1000;
  const s = state.devices.quality.history.filter((x) => x.timestamp >= cutoff);
  if (!s.length) return;
  c.data.labels = s.map((x) => formatTime(x.timestamp));
  c.data.datasets[0].data = s.map((x) => x.turbidity);
  c.data.datasets[1].data = s.map((x) => x.ph);
  c.data.datasets[2].data = s.map((x) => x.tds);
  c.update('none');
}

function renderRecent() {
  const merged = [];
  state.devices.water.history.slice(-4).forEach((s) => merged.push({ type: 'Level', s }));
  state.devices.quality.history.slice(-4).forEach((s) => merged.push({ type: 'Quality', s }));
  merged.sort((a, b) => b.s.timestamp - a.s.timestamp);

  elements.recentList.textContent = '';
  merged.slice(0, 8).forEach((item) => {
    const li = document.createElement('li');
    li.className = 'reading-list__item';

    const left = document.createElement('div');
    left.className = 'reading-list__left';

    const values = document.createElement('span');
    values.className = 'reading-list__values';
    values.textContent =
      item.type === 'Level'
        ? `Level ${(item.s.waterLevel * 100).toFixed(0)}% \u2022 Distance ${typeof item.s.distanceCm === 'number' ? item.s.distanceCm.toFixed(1) : '--'} cm`
        : `${item.s.turbidity.toFixed(2)} NTU \u2022 pH ${item.s.ph.toFixed(2)} \u2022 ${item.s.tds.toFixed(0)} mg/L`;

    const timestamp = document.createElement('span');
    timestamp.className = 'reading-list__timestamp';
    timestamp.textContent = formatTime(item.s.timestamp);

    left.appendChild(values);
    left.appendChild(timestamp);

    const badge = document.createElement('span');
    badge.className = 'reading-list__badge';
    badge.textContent = item.type;

    li.appendChild(left);
    li.appendChild(badge);
    elements.recentList.appendChild(li);
  });
}

function renderFilterPrediction(samples) {
  const latest = samples[samples.length - 1];
  if (
    !Number.isFinite(latest.tds) ||
    !Number.isFinite(latest.turbidity) ||
    !Number.isFinite(latest.ph) ||
    !Number.isFinite(latest.waterLevelCm)
  ) {
    elements.fQualityPredicted.textContent = '--';
    setPredictionTone(elements.fQualityPredicted, 'unknown');
    setPredictionCardTone(elements.fQualityCard, 'unknown');
    return;
  }

  const efficiency = Number.isFinite(latest.efficiency)
    ? latest.efficiency
    : predictFilterEfficiency(latest.tds, latest.turbidity, latest.ph, latest.waterLevelCm);
  const prediction = latest.prediction === 1 || latest.prediction === 0
    ? latest.prediction
    : predictFilterClassFromEfficiency(efficiency);

  const needsChange = prediction === 1;
  const actionText = needsChange ? 'CHANGE FILTER' : 'FILTER OPTIMAL';
  const klass = needsChange ? 'dirty' : 'clear';

  elements.fQualityPredicted.textContent = actionText;
  setPredictionTone(elements.fQualityPredicted, klass);
  setPredictionCardTone(elements.fQualityCard, klass);
}

function renderTurbidityClarity(s) {
  if (typeof s.turbidityRaw === 'number' && typeof s.clearRaw === 'number' && typeof s.dirtyRaw === 'number' && s.clearRaw !== s.dirtyRaw) {
    const min = Math.min(s.clearRaw, s.dirtyRaw);
    const max = Math.max(s.clearRaw, s.dirtyRaw);
    const pos = (s.turbidityRaw - min) / (max - min);
    const clarity = Math.max(0, Math.min(1, s.clearRaw > s.dirtyRaw ? pos : 1 - pos));
    if (clarity >= 0.6) return setPill(elements.turbClarity, `CLEAR (${Math.round(clarity * 100)}%)`, 'clear');
    if (clarity <= 0.4) return setPill(elements.turbClarity, `DIRTY (${Math.round(clarity * 100)}%)`, 'dirty');
    return setPill(elements.turbClarity, `MIXED (${Math.round(clarity * 100)}%)`, 'unknown');
  }
  if (s.turbidity <= TURBIDITY_CLEAR_NTU_MAX) return setPill(elements.turbClarity, 'CLEAR', 'clear');
  if (s.turbidity >= TURBIDITY_DIRTY_NTU_MIN) return setPill(elements.turbClarity, 'DIRTY', 'dirty');
  setPill(elements.turbClarity, 'MIXED', 'unknown');
}

function setPill(el, text, kind) {
  if (!el) return;
  el.textContent = text;
  el.classList.remove('status-pill--clear', 'status-pill--dirty', 'status-pill--warning', 'status-pill--unknown', 'status-pill--ready');
  if (kind === 'clear') el.classList.add('status-pill--clear');
  else if (kind === 'dirty') el.classList.add('status-pill--dirty');
  else if (kind === 'warning') el.classList.add('status-pill--warning');
  else if (kind === 'ready') el.classList.add('status-pill--ready');
  else el.classList.add('status-pill--unknown');
}

function setPredictionTone(el, kind) {
  if (!el) return;
  el.classList.remove('card__value--clear', 'card__value--dirty', 'card__value--unknown');
  if (kind === 'clear') el.classList.add('card__value--clear');
  else if (kind === 'dirty') el.classList.add('card__value--dirty');
  else el.classList.add('card__value--unknown');
}

function setPredictionCardTone(el, kind) {
  if (!el) return;
  el.classList.remove('card--prediction-clear', 'card--prediction-dirty', 'card--prediction-unknown');
  if (kind === 'clear') el.classList.add('card--prediction-clear');
  else if (kind === 'dirty') el.classList.add('card--prediction-dirty');
  else el.classList.add('card--prediction-unknown');
}

function applyTrend(el, samples, key, unit, decimals = 2) {
  if (!el) return;
  const latest = samples[samples.length - 1]?.[key];
  const prev = samples[Math.max(0, samples.length - 6)]?.[key];
  if (typeof latest !== 'number' || typeof prev !== 'number') return (el.textContent = '--');
  const diff = latest - prev;
  el.textContent = `${diff >= 0 ? '+' : ''}${diff.toFixed(decimals)}${unit}`;
  el.classList.toggle('card__trend--down', diff < 0);
}

function applyTrendPercent(el, samples, key) {
  if (!el) return;
  const latest = samples[samples.length - 1]?.[key];
  const prev = samples[Math.max(0, samples.length - 6)]?.[key];
  if (typeof latest !== 'number' || typeof prev !== 'number') return (el.textContent = '--');
  const diff = (latest - prev) * 100;
  el.textContent = `${diff >= 0 ? '+' : ''}${diff.toFixed(0)} %`;
  el.classList.toggle('card__trend--down', diff < 0);
}

function normalizeInt(v) { if (v == null) return null; const n = Number(v); return Number.isFinite(n) ? Math.trunc(n) : null; }
function normalizeNumber(v) {
  if (v == null) return null;
  // Firmware sometimes sends the literal string "null" for absent numbers.
  if (typeof v === 'string' && v.trim().toLowerCase() === 'null') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
function normalizeBool(v) { if (v === true || v === 'true') return true; if (v === false || v === 'false') return false; return Boolean(v); }
function normalizeLevel(v) { if (v == null) return null; let n = Number(v); if (!Number.isFinite(n)) return null; if (n > 1) n /= 100; return clamp01(n); }
function clamp01(v) { return Math.max(0, Math.min(1, Number(v) || 0)); }
function formatTime(ts) { return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }); }

function predictFilterEfficiency(tds, turbidity, ph, waterLevelCm) {
  const inputs = [tds, turbidity, ph, waterLevelCm];
  let y = FILTER_EFFICIENCY_BIAS;
  for (let i = 0; i < 4; i++) {
    const scaled = (inputs[i] - FILTER_EFFICIENCY_MEANS[i]) / FILTER_EFFICIENCY_SCALES[i];
    y += FILTER_EFFICIENCY_WEIGHTS[i] * scaled;
  }
  return y;
}

function predictFilterClassFromEfficiency(efficiency) {
  const prob = 1 / (1 + Math.exp(-efficiency));
  return prob >= 0.5 ? 1 : 0;
}

document.addEventListener('DOMContentLoaded', init);
