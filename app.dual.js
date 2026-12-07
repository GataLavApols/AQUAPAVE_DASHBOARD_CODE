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
    water: { history: [], received: false },
    quality: { history: [], received: false },
  },
  charts: { history: null },
  offline: false,
  valveOverride: { known: false, active: false, pending: false, error: null },
};
let db = null;

const elements = {
  firebaseStatus: document.getElementById('firebase-status'),
  firebaseLastUpdate: document.getElementById('firebase-last-update'),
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
  wlCurrent: document.getElementById('wl-current'),
  wlTrend: document.getElementById('wl-trend'),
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
  fTurbValue: document.getElementById('f-turb-value'),
  fTurbTrend: document.getElementById('f-turb-trend'),
  fPhValue: document.getElementById('f-ph-value'),
  fPhTrend: document.getElementById('f-ph-trend'),
  fTdsValue: document.getElementById('f-tds-value'),
  fTdsTrend: document.getElementById('f-tds-trend'),
  fQualityCard: document.getElementById('f-quality-card'),
  fQualityPredicted: document.getElementById('f-quality-predicted'),
  fWlValue: document.getElementById('f-wl-value'),
  fWlTrend: document.getElementById('f-wl-trend'),
  tabButtons: document.querySelectorAll('.sidebar__nav-item[data-tab]'),
  views: document.querySelectorAll('.view'),
};

function init() {
  bindTabs();
  bindEvents();
  initCharts();
  renderAll();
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
}

/* ── Manual valve override ── */

function toggleValveOverride() {
  const o = state.valveOverride;
  if (!db || !o.known || o.pending) return;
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
  btn.disabled = !o.known || o.pending;
  btn.classList.toggle('valve-override--open', o.active);
  btn.classList.toggle('valve-override--closed', !o.active);
  btn.setAttribute('aria-pressed', String(o.active));
  btn.textContent = o.active ? 'Close valve (override on)' : 'Open valve (override)';

  let note;
  if (o.error) note = o.error;
  else if (!o.known) note = 'Connecting\u2026';
  else if (o.pending) note = 'Sending command\u2026';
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
  refreshFirebaseStatus();
}

/* ── Ingestion ── */

function pushSample(list, sample) {
  list.push(sample);
  if (list.length > MAX_POINTS) list.splice(0, list.length - MAX_POINTS);
}

function ingestQualitySample(raw) {
  pushSample(state.devices.quality.history, {
    timestamp: Date.now(),
    turbidity: Number(raw.turbidity ?? 0),
    turbidityRaw: normalizeInt(raw.turbidityRaw ?? raw.turbidity_raw ?? raw.raw),
    clearRaw: normalizeInt(raw.clearRaw ?? raw.clear_raw),
    dirtyRaw: normalizeInt(raw.dirtyRaw ?? raw.dirty_raw),
    ph: Number(raw.ph ?? 7),
    tds: Number(raw.tds ?? 0),
    waterLevelCm: normalizeNumber(raw.waterLevelCm ?? raw.water_level_cm),
    efficiency: normalizeNumber(raw.efficiency),
    prediction: normalizeInt(raw.prediction),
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
  });
}

/* ── Rendering ── */

function setText(el, text) {
  if (el) el.textContent = text;
}

function renderAll() {
  if (state.offline) {
    clearAllValues();
    return;
  }
  renderQuality();
  renderWater();
  renderHistoryChart();
  renderRecent();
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
  el.classList.remove('status-pill--clear', 'status-pill--dirty', 'status-pill--unknown', 'status-pill--ready');
  if (kind === 'clear') el.classList.add('status-pill--clear');
  else if (kind === 'dirty') el.classList.add('status-pill--dirty');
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
