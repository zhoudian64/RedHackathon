const state = {
  sessions: [],
  currentSession: null,
  samples: [],
  labels: [],
  windowSize: 600,
  pollHandle: null,
  sessionsPollHandle: null,
  ws: null,
  wsRetryHandle: null,
  dragging: false,
  dragStartX: null,
  dragEndX: null,
  accelMin: null,
  accelMax: null,
  gyroMin: null,
  gyroMax: null,
  filterSize: 5,
  _rafPending: false,
};

const SIGNALS = ["ax", "ay", "az", "gx", "gy", "gz"];
const SIGNAL_STYLES = {
  ax: { color: "#fb7185", label: "ax" },
  ay: { color: "#f59e0b", label: "ay" },
  az: { color: "#2dd4bf", label: "az" },
  gx: { color: "#60a5fa", label: "gx" },
  gy: { color: "#a78bfa", label: "gy" },
  gz: { color: "#f472b6", label: "gz" },
};

const els = {
  sessionForm: document.querySelector("#session-form"),
  sessions: document.querySelector("#sessions"),
  refreshSessions: document.querySelector("#refresh-sessions"),
  currentSessionName: document.querySelector("#current-session-name"),
  sessionMeta: document.querySelector("#session-meta"),
  windowSize: document.querySelector("#window-size"),
  canvas: document.querySelector("#scope"),
  labelForm: document.querySelector("#label-form"),
  labels: document.querySelector("#labels"),
  selectionText: document.querySelector("#selection-text"),
  useLatestRange: document.querySelector("#use-latest-range"),
  accelMin: document.querySelector("#accel-min"),
  accelMax: document.querySelector("#accel-max"),
  gyroMin: document.querySelector("#gyro-min"),
  gyroMax: document.querySelector("#gyro-max"),
  filterSize: document.querySelector("#filter-size"),
};

const ctx = els.canvas.getContext("2d");

function resizeCanvas() {
  const dpr = window.devicePixelRatio || 1;
  const rect = els.canvas.getBoundingClientRect();
  els.canvas.width = rect.width * dpr;
  els.canvas.height = rect.height * dpr;
  ctx.scale(dpr, dpr);
}

// ---- rAF-throttled draw ----
function scheduleDrawScope() {
  if (state._rafPending) return;
  state._rafPending = true;
  requestAnimationFrame(() => {
    state._rafPending = false;
    drawScope();
  });
}

// ---- Median filter (insertion-sort, no .sort() callback overhead) ----
function medianFilter(values, windowSize) {
  const len = values.length;
  if (windowSize < 3 || len < windowSize) return values;
  const half = (windowSize - 1) >> 1;
  const out = new Float64Array(len);
  const win = new Float64Array(windowSize);

  // Copy edges unfiltered.
  for (let i = 0; i < half; i++) {
    out[i] = values[i];
    out[len - 1 - i] = values[len - 1 - i];
  }

  for (let i = half; i < len - half; i++) {
    // Fill window and insertion-sort in place (fast for size <= 11).
    win[0] = values[i - half];
    for (let j = 1; j < windowSize; j++) {
      let v = values[i - half + j];
      let k = j;
      while (k > 0 && win[k - 1] > v) {
        win[k] = win[k - 1];
        k--;
      }
      win[k] = v;
    }
    out[i] = win[half];
  }
  return out;
}

async function request(url, options) {
  const response = await fetch(url, options);
  const payload = await response.json();
  if (!response.ok) {
    throw new Error(payload.error || "request failed");
  }
  return payload;
}

function mergeSamples(incoming) {
  if (!incoming || incoming.length === 0) {
    return;
  }
  const maxKeep = state.windowSize * 4;
  const existing = state.samples;

  // Fast path: incoming data is newer than all existing (common for streaming).
  if (
    existing.length === 0 ||
    incoming[0].t_ms > existing[existing.length - 1].t_ms
  ) {
    existing.push(...incoming);
  } else {
    // General case: merge-sort two sorted arrays.
    const merged = [];
    let i = 0;
    let j = 0;
    while (i < existing.length && j < incoming.length) {
      if (existing[i].t_ms <= incoming[j].t_ms) {
        merged.push(existing[i++]);
      } else {
        merged.push(incoming[j++]);
      }
    }
    while (i < existing.length) merged.push(existing[i++]);
    while (j < incoming.length) merged.push(incoming[j++]);
    state.samples = merged;
  }

  // Deduplicate adjacent entries with same key.
  const samples = state.samples;
  if (samples.length > 1) {
    let write = 1;
    for (let read = 1; read < samples.length; read++) {
      const prev = samples[write - 1];
      const curr = samples[read];
      if (
        curr.t_ms !== prev.t_ms ||
        (curr.device_ts_ms ?? "") !== (prev.device_ts_ms ?? "")
      ) {
        samples[write++] = curr;
      }
    }
    samples.length = write;
  }

  // Trim to keep buffer bounded.
  if (samples.length > maxKeep) {
    state.samples = samples.slice(-maxKeep);
  }
}

function stopSampleTransport() {
  if (state.pollHandle) {
    clearInterval(state.pollHandle);
    state.pollHandle = null;
  }
  if (state.wsRetryHandle) {
    clearTimeout(state.wsRetryHandle);
    state.wsRetryHandle = null;
  }
  if (state.ws) {
    state.ws.onopen = null;
    state.ws.onmessage = null;
    state.ws.onerror = null;
    state.ws.onclose = null;
    state.ws.close();
    state.ws = null;
  }
}

function startSamplePolling() {
  if (state.pollHandle || !state.currentSession) {
    return;
  }
  state.pollHandle = setInterval(() => {
    loadSamples().catch((error) => {
      console.error(error);
      els.selectionText.textContent = error.message;
    });
  }, 1000);
}

function scheduleWebSocketReconnect() {
  if (state.wsRetryHandle || !state.currentSession) {
    return;
  }
  state.wsRetryHandle = setTimeout(() => {
    state.wsRetryHandle = null;
    connectSampleStream();
  }, 1500);
}

function connectSampleStream() {
  if (!state.currentSession) {
    return;
  }

  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(`${protocol}//${window.location.host}/api/sessions/${state.currentSession.id}/stream`);
  state.ws = socket;

  socket.onopen = () => {
    if (state.pollHandle) {
      clearInterval(state.pollHandle);
      state.pollHandle = null;
    }
    els.selectionText.textContent = "实时推流已连接，可拖拽波形选区";
  };

  socket.onmessage = (event) => {
    const payload = JSON.parse(event.data);
    mergeSamples(payload.samples || []);
    scheduleDrawScope();
  };

  socket.onerror = () => {
    if (state.ws === socket) {
      startSamplePolling();
    }
  };

  socket.onclose = () => {
    if (state.ws === socket) {
      state.ws = null;
      startSamplePolling();
      scheduleWebSocketReconnect();
    }
  };
}

function fmtTime(ts) {
  return new Date(ts).toLocaleString("zh-CN", { hour12: false });
}

function fmtMs(ms) {
  return Number(ms).toLocaleString("zh-CN");
}

function setCurrentSession(session) {
  state.currentSession = session;
  state.samples = [];
  state.labels = [];
  renderSessions();
  renderSessionMeta();
  renderLabels();
  drawScope();
  stopSampleTransport();
  if (!session) {
    return;
  }
  loadLabels();
  connectSampleStream();
  loadSamples().catch((error) => {
    console.error(error);
    els.selectionText.textContent = error.message;
  });
}

function renderSessions() {
  els.sessions.innerHTML = "";
  if (state.sessions.length === 0) {
    els.sessions.innerHTML = `<div class="small">暂无会话</div>`;
    return;
  }

  state.sessions.forEach((session) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `session-card ${state.currentSession?.id === session.id ? "active" : ""}`;
    button.innerHTML = `
      <div><strong>${session.name}</strong></div>
      <div class="small">${session.id}</div>
      <div class="small">${fmtTime(session.created_at)}</div>
      <div class="small">${session.sample_count} samples / ${session.label_count} labels</div>
    `;
    button.addEventListener("click", () => setCurrentSession(session));
    els.sessions.appendChild(button);
  });
}

function renderSessionMeta() {
  if (!state.currentSession) {
    els.currentSessionName.textContent = "未选择会话";
    els.sessionMeta.textContent = "先创建或选择一个会话，再开始发送 IMU 数据。";
    return;
  }
  els.currentSessionName.textContent = state.currentSession.name;
  els.sessionMeta.textContent = `${state.currentSession.id} · ${state.currentSession.device || "未填写设备"} · ${state.currentSession.notes || "无备注"}`;
}

function renderLabels() {
  els.labels.innerHTML = "";
  if (state.labels.length === 0) {
    els.labels.innerHTML = `<div class="small">当前会话还没有标注</div>`;
    return;
  }

  state.labels.forEach((label) => {
    const card = document.createElement("div");
    card.className = "label-card";
    card.innerHTML = `
      <div><span class="pill">${label.gesture}</span><span class="pill">${label.zone}</span></div>
      <div class="small">${fmtMs(label.start_ms)} - ${fmtMs(label.end_ms)} ms</div>
      <div class="small">${label.comment || "无备注"}</div>
    `;
    els.labels.appendChild(card);
  });
}

function sampleRangeFromSelection() {
  if (state.samples.length === 0) {
    return null;
  }
  const width = els.canvas.clientWidth;
  const x0 = Math.max(0, Math.min(state.dragStartX ?? 0, state.dragEndX ?? 0));
  const x1 = Math.min(width, Math.max(state.dragStartX ?? 0, state.dragEndX ?? 0));
  if (Math.abs(x1 - x0) < 4) {
    return null;
  }

  const total = state.samples.length;
  const visLen = Math.min(state.windowSize, total);
  const visStart = total - visLen;
  const startIndex = visStart + Math.floor((x0 / width) * (visLen - 1));
  const endIndex = visStart + Math.ceil((x1 / width) * (visLen - 1));
  const start = state.samples[Math.max(visStart, startIndex)];
  const end = state.samples[Math.min(total - 1, endIndex)];
  if (!start || !end) {
    return null;
  }
  return {
    start_ms: Math.min(start.t_ms, end.t_ms),
    end_ms: Math.max(start.t_ms, end.t_ms),
  };
}

function applyRangeToForm(range) {
  if (!range) {
    return;
  }
  els.labelForm.elements.start_ms.value = range.start_ms;
  els.labelForm.elements.end_ms.value = range.end_ms;
  els.selectionText.textContent = `已选择 ${fmtMs(range.start_ms)} - ${fmtMs(range.end_ms)} ms`;
}

// ---- Pre-allocated buffers for signal extraction (avoid per-frame GC) ----
const _sigBufs = {};
SIGNALS.forEach((s) => (_sigBufs[s] = new Float64Array(0)));

function getSignalBuffer(signal, len) {
  if (_sigBufs[signal].length < len) {
    _sigBufs[signal] = new Float64Array(len);
  }
  return _sigBufs[signal];
}

function drawScope() {
  const cssWidth = els.canvas.clientWidth;
  const cssHeight = els.canvas.clientHeight;
  const width = cssWidth;
  const height = cssHeight;

  // Resize canvas buffer if CSS size changed (handles retina).
  const dpr = window.devicePixelRatio || 1;
  if (els.canvas.width !== Math.round(cssWidth * dpr) || els.canvas.height !== Math.round(cssHeight * dpr)) {
    resizeCanvas();
  }

  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = "#111827";
  ctx.fillRect(0, 0, width, height);

  // Grid lines — single path, one stroke.
  ctx.beginPath();
  ctx.strokeStyle = "rgba(255,255,255,0.08)";
  ctx.lineWidth = 1;
  for (let i = 0; i <= 8; i++) {
    const y = (height / 8) * i;
    ctx.moveTo(0, y);
    ctx.lineTo(width, y);
  }
  ctx.stroke();

  // Visible sample range — no .slice(), just index offsets.
  const total = state.samples.length;
  const visLen = Math.min(state.windowSize, total);
  const visStart = total - visLen;

  if (visLen < 2) {
    ctx.fillStyle = "rgba(255,255,255,0.6)";
    ctx.font = "28px IBM Plex Sans";
    ctx.fillText("等待数据流入", 48, 64);
    return;
  }

  // Extract raw signal values into typed arrays + compute min/max in one pass.
  const stats = {};
  SIGNALS.forEach((s) => {
    stats[s] = { min: Infinity, max: -Infinity };
  });
  const rawArrays = {};
  for (let s = 0; s < SIGNALS.length; s++) {
    const sig = SIGNALS[s];
    const buf = getSignalBuffer(sig, visLen);
    const st = stats[sig];
    for (let i = 0; i < visLen; i++) {
      const v = +state.samples[visStart + i][sig] || 0;
      buf[i] = v;
      if (v < st.min) st.min = v;
      if (v > st.max) st.max = v;
    }
    rawArrays[sig] = buf;
  }

  // Apply fixed Y-axis ranges when set.
  for (let s = 0; s < SIGNALS.length; s++) {
    const sig = SIGNALS[s];
    const st = stats[sig];
    const isAccel = sig.charCodeAt(0) === 97;
    const fMin = isAccel ? state.accelMin : state.gyroMin;
    const fMax = isAccel ? state.accelMax : state.gyroMax;
    if (fMin !== null) st.min = fMin;
    if (fMax !== null) st.max = fMax;
    if (st.min === st.max) { st.min -= 1; st.max += 1; }
  }

  // Draw label regions.
  const first = state.samples[visStart].t_ms;
  const last = state.samples[total - 1].t_ms;
  const timeSpan = last - first || 1;
  ctx.fillStyle = "rgba(217,93,57,0.18)";
  for (let i = 0; i < state.labels.length; i++) {
    const label = state.labels[i];
    if (label.end_ms < first || label.start_ms > last) continue;
    const x0 = ((Math.max(label.start_ms, first) - first) / timeSpan) * width;
    const x1 = ((Math.min(label.end_ms, last) - first) / timeSpan) * width;
    ctx.fillRect(x0, 0, Math.max(2, x1 - x0), height);
  }

  // Apply median filter if enabled.
  const fs = state.filterSize;
  const filtered = {};
  for (let s = 0; s < SIGNALS.length; s++) {
    const sig = SIGNALS[s];
    filtered[sig] = fs >= 3 ? medianFilter(rawArrays[sig], fs) : rawArrays[sig];
  }

  // Draw signals.
  const xStep = width / (visLen - 1);
  const drawH = height - 40;
  for (let s = 0; s < SIGNALS.length; s++) {
    const sig = SIGNALS[s];
    const { min, max } = stats[sig];
    const range = max - min;
    const vals = filtered[sig];
    ctx.strokeStyle = SIGNAL_STYLES[sig].color;
    ctx.lineWidth = sig.charCodeAt(0) === 97 ? 2.8 : 2.2;
    ctx.beginPath();
    for (let i = 0; i < visLen; i++) {
      const x = i * xStep;
      const y = height - ((vals[i] - min) / range) * drawH - 20;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }

  // Draw drag selection overlay.
  if (state.dragStartX !== null && state.dragEndX !== null) {
    const x = Math.min(state.dragStartX, state.dragEndX);
    const w = Math.abs(state.dragEndX - state.dragStartX);
    ctx.fillStyle = "rgba(255,255,255,0.14)";
    ctx.fillRect(x, 0, w, height);
  }

  ctx.fillStyle = "rgba(255,255,255,0.72)";
  ctx.font = "18px IBM Plex Sans";
  const legend = SIGNALS.map((s) => `${SIGNAL_STYLES[s].label} ${stats[s].min.toFixed(2)}..${stats[s].max.toFixed(2)}`);
  ctx.fillText(legend.join("   "), 24, 34);
}

async function loadSessions() {
  const payload = await request("/api/sessions");
  state.sessions = payload.sessions || [];
  renderSessions();
  if (!state.currentSession && state.sessions.length > 0) {
    setCurrentSession(state.sessions[0]);
  }
  if (state.currentSession) {
    const fresh = state.sessions.find((item) => item.id === state.currentSession.id);
    if (fresh) {
      state.currentSession = fresh;
      renderSessionMeta();
      renderSessions();
    }
  }
}

async function loadSamples() {
  if (!state.currentSession) {
    return;
  }
  const last = state.samples.at(-1)?.t_ms || 0;
  const payload = await request(`/api/sessions/${state.currentSession.id}/samples?since_ms=${last + 1}&limit=${state.windowSize}`);
  mergeSamples(payload.samples || []);
  scheduleDrawScope();
}

async function loadLabels() {
  if (!state.currentSession) {
    return;
  }
  const payload = await request(`/api/sessions/${state.currentSession.id}/labels`);
  state.labels = payload.labels || [];
  renderLabels();
  scheduleDrawScope();
}

els.sessionForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const formData = new FormData(els.sessionForm);
  const payload = Object.fromEntries(formData.entries());
  const session = await request("/api/sessions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  els.sessionForm.reset();
  await loadSessions();
  setCurrentSession(session);
});

els.refreshSessions.addEventListener("click", loadSessions);
els.windowSize.addEventListener("change", (event) => {
  state.windowSize = Number(event.target.value);
  drawScope();
});

els.filterSize.addEventListener("change", (event) => {
  state.filterSize = Number(event.target.value);
  drawScope();
});

function parseRangeInput(el) {
  const v = el.value.trim();
  return v === "" ? null : Number(v);
}

[els.accelMin, els.accelMax, els.gyroMin, els.gyroMax].forEach((el) => {
  el.addEventListener("input", () => {
    state.accelMin = parseRangeInput(els.accelMin);
    state.accelMax = parseRangeInput(els.accelMax);
    state.gyroMin = parseRangeInput(els.gyroMin);
    state.gyroMax = parseRangeInput(els.gyroMax);
    drawScope();
  });
});

els.labelForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!state.currentSession) {
    alert("请先选择会话");
    return;
  }
  const formData = new FormData(els.labelForm);
  const payload = {
    start_ms: Number(formData.get("start_ms")),
    end_ms: Number(formData.get("end_ms")),
    gesture: formData.get("gesture"),
    zone: formData.get("zone"),
    comment: formData.get("comment"),
  };
  await request(`/api/sessions/${state.currentSession.id}/labels`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  els.labelForm.reset();
  await loadLabels();
  await loadSessions();
});

els.useLatestRange.addEventListener("click", () => {
  const total = state.samples.length;
  const visLen = Math.min(state.windowSize, total);
  if (visLen < 2) return;
  const end = state.samples[total - 1].t_ms;
  const start = state.samples[total - visLen].t_ms;
  applyRangeToForm({ start_ms: Math.max(start, end - 1000), end_ms: end });
});

function pointFromEvent(event) {
  const rect = els.canvas.getBoundingClientRect();
  return event.clientX - rect.left;
}

els.canvas.addEventListener("pointerdown", (event) => {
  state.dragging = true;
  state.dragStartX = pointFromEvent(event);
  state.dragEndX = state.dragStartX;
  scheduleDrawScope();
});

els.canvas.addEventListener("pointermove", (event) => {
  if (!state.dragging) return;
  state.dragEndX = pointFromEvent(event);
  scheduleDrawScope();
});

window.addEventListener("pointerup", () => {
  if (!state.dragging) return;
  state.dragging = false;
  const range = sampleRangeFromSelection();
  applyRangeToForm(range);
});

window.addEventListener("resize", () => {
  resizeCanvas();
  drawScope();
});

resizeCanvas();
loadSessions().then(() => {
  state.sessionsPollHandle = setInterval(loadSessions, 5000);
  drawScope();
}).catch((error) => {
  console.error(error);
  els.selectionText.textContent = error.message;
});
