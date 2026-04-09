const STORAGE_KEY = "wave-analy-led-control";
const MAX_BUFFER_MS = 30_000;

const state = {
  sessions: [],
  currentSessionId: "",
  samples: [],
  ws: null,
  wsRetryHandle: null,
  pollHandle: null,
  evalHandle: null,
  countdownHandle: null,
  evalIntervalMs: 10_000,
  scoreWindowMs: 10_000,
  nextEvaluationAt: 0,
  currentScore: 0,
  lastAppliedColor: "#000000",
  _scoreRafPending: false,
  rules: [
    { id: crypto.randomUUID(), min: 0, max: 200, color: "#1d4ed8" },
    { id: crypto.randomUUID(), min: 200, max: 600, color: "#059669" },
    { id: crypto.randomUUID(), min: 600, max: 1200, color: "#f59e0b" },
    { id: crypto.randomUUID(), min: 1200, max: 999999, color: "#dc2626" },
  ],
};

const els = {
  sessionSelect: document.querySelector("#session-select"),
  deviceIP: document.querySelector("#device-ip"),
  brightness: document.querySelector("#brightness"),
  autoEnabled: document.querySelector("#auto-enabled"),
  instantMode: document.querySelector("#instant-mode"),
  evalInterval: document.querySelector("#eval-interval"),
  scoreWindow: document.querySelector("#score-window"),
  refreshSessions: document.querySelector("#refresh-sessions"),
  currentScore: document.querySelector("#current-score"),
  currentBand: document.querySelector("#current-band"),
  countdown: document.querySelector("#countdown"),
  currentColor: document.querySelector("#current-color"),
  currentColorText: document.querySelector("#current-color-text"),
  statusText: document.querySelector("#status-text"),
  testLed: document.querySelector("#test-led"),
  addRule: document.querySelector("#add-rule"),
  ruleTableBody: document.querySelector("#rule-table-body"),
};

// ---- Config persistence ----

function readConfig() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}");
    if (typeof saved.deviceIP === "string") els.deviceIP.value = saved.deviceIP;
    if (Number.isFinite(saved.brightness)) els.brightness.value = String(saved.brightness);
    if (typeof saved.autoEnabled === "boolean") els.autoEnabled.checked = saved.autoEnabled;
    if (typeof saved.instantMode === "boolean" && els.instantMode) els.instantMode.checked = saved.instantMode;
    if (Number.isFinite(saved.evalIntervalMs) && saved.evalIntervalMs >= 1000) {
      state.evalIntervalMs = saved.evalIntervalMs;
      els.evalInterval.value = String(saved.evalIntervalMs / 1000);
    }
    if (Number.isFinite(saved.scoreWindowMs) && saved.scoreWindowMs >= 1000) {
      state.scoreWindowMs = saved.scoreWindowMs;
      els.scoreWindow.value = String(saved.scoreWindowMs / 1000);
    }
    if (Array.isArray(saved.rules) && saved.rules.length > 0) {
      state.rules = saved.rules.map((rule) => ({
        id: rule.id || crypto.randomUUID(),
        min: Number(rule.min) || 0,
        max: Number(rule.max) || 0,
        color: typeof rule.color === "string" ? rule.color : "#ffffff",
      }));
    }
    if (typeof saved.currentSessionId === "string") {
      state.currentSessionId = saved.currentSessionId;
    }
  } catch (error) {
    console.error(error);
  }
}

function persistConfig() {
  localStorage.setItem(
    STORAGE_KEY,
    JSON.stringify({
      currentSessionId: state.currentSessionId,
      deviceIP: els.deviceIP.value.trim(),
      brightness: Number(els.brightness.value || 255),
      autoEnabled: els.autoEnabled.checked,
      instantMode: els.instantMode.checked,
      evalIntervalMs: state.evalIntervalMs,
      scoreWindowMs: state.scoreWindowMs,
      rules: state.rules.map((rule) => ({
        id: rule.id,
        min: Number(rule.min),
        max: Number(rule.max),
        color: rule.color,
      })),
    }),
  );
}

// ---- Util ----

async function request(url, options) {
  const response = await fetch(url, options);
  const payload = await response.json();
  if (!response.ok) {
    throw new Error(payload.error || "request failed");
  }
  return payload;
}

// ---- Sample buffer ----

function mergeSamples(incoming) {
  if (!incoming || incoming.length === 0) return;
  const existing = state.samples;

  // Fast path: incoming newer than all existing.
  if (existing.length === 0 || incoming[0].t_ms > existing[existing.length - 1].t_ms) {
    existing.push(...incoming);
  } else {
    // Merge two sorted arrays.
    const merged = [];
    let i = 0, j = 0;
    while (i < existing.length && j < incoming.length) {
      if (existing[i].t_ms <= incoming[j].t_ms) merged.push(existing[i++]);
      else merged.push(incoming[j++]);
    }
    while (i < existing.length) merged.push(existing[i++]);
    while (j < incoming.length) merged.push(incoming[j++]);
    state.samples = merged;
  }

  // Dedup adjacent.
  const samples = state.samples;
  if (samples.length > 1) {
    let w = 1;
    for (let r = 1; r < samples.length; r++) {
      if (samples[r].t_ms !== samples[w - 1].t_ms ||
          (samples[r].device_ts_ms ?? "") !== (samples[w - 1].device_ts_ms ?? "")) {
        samples[w++] = samples[r];
      }
    }
    samples.length = w;
  }

  // Trim old data.
  const latestTs = samples[samples.length - 1]?.t_ms || 0;
  const cutoff = latestTs - MAX_BUFFER_MS;
  if (samples.length > 0 && samples[0].t_ms < cutoff) {
    // Binary search for cutoff point.
    let lo = 0, hi = samples.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (samples[mid].t_ms < cutoff) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) state.samples = samples.slice(lo);
  }

  scheduleScoreUpdate();
}

// ---- Integral score ----

function scoreFromSamples(samples) {
  if (samples.length < 2) return 0;
  // Trapezoidal integration: sum of (magnitude_i + magnitude_{i+1}) / 2 * dt
  let sum = 0;
  let prevMag = Math.sqrt(
    (samples[0].ax || 0) ** 2 +
    (samples[0].ay || 0) ** 2 +
    (samples[0].az || 0) ** 2
  );
  for (let i = 1; i < samples.length; i++) {
    const s = samples[i];
    const mag = Math.sqrt((s.ax || 0) ** 2 + (s.ay || 0) ** 2 + (s.az || 0) ** 2);
    const dtSec = (s.t_ms - samples[i - 1].t_ms) / 1000;
    if (dtSec > 0 && dtSec < 2) {
      // Skip gaps > 2s to avoid counting disconnections.
      sum += (prevMag + mag) * 0.5 * dtSec;
    }
    prevMag = mag;
  }
  return sum;
}

function computeCurrentWindowSamples() {
  const samples = state.samples;
  if (samples.length === 0) return [];
  const latestTs = samples[samples.length - 1].t_ms;
  const cutoff = latestTs - state.scoreWindowMs;
  // Binary search for window start.
  let lo = 0, hi = samples.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (samples[mid].t_ms < cutoff) lo = mid + 1;
    else hi = mid;
  }
  return samples.slice(lo);
}

function matchRule(score) {
  return state.rules.find((rule) => score >= Number(rule.min) && score < Number(rule.max)) || null;
}

function scheduleScoreUpdate() {
  if (state._scoreRafPending) return;
  state._scoreRafPending = true;
  requestAnimationFrame(() => {
    state._scoreRafPending = false;
    updateCurrentScore();
  });
}

function updateCurrentScore() {
  const windowSamples = computeCurrentWindowSamples();
  state.currentScore = scoreFromSamples(windowSamples);
  const matchedRule = matchRule(state.currentScore);
  els.currentScore.textContent = state.currentScore.toFixed(2);
  els.currentBand.textContent = matchedRule
    ? `命中区间 ${Number(matchedRule.min).toFixed(2)} ~ ${Number(matchedRule.max).toFixed(2)}`
    : "未命中任何档位";

  // Always update color preview to reflect the matched rule.
  if (matchedRule) {
    els.currentColor.style.background = matchedRule.color;
    els.currentColorText.textContent = matchedRule.color;
  } else {
    els.currentColor.style.background = "#000000";
    els.currentColorText.textContent = "#000000";
  }

  // Instant mode: push to device immediately on color change.
  if (els.instantMode?.checked && els.autoEnabled.checked && matchedRule) {
    if (matchedRule.color !== state.lastAppliedColor) {
      applyCurrentRule().catch((err) => {
        console.error(err);
        els.statusText.textContent = err.message;
      });
    }
  }
}

// ---- Rules UI ----

function renderRules() {
  els.ruleTableBody.innerHTML = "";
  state.rules
    .sort((a, b) => Number(a.min) - Number(b.min))
    .forEach((rule) => {
      const row = document.createElement("tr");
      row.innerHTML = `
        <td>
          <div class="rule-range">
            <input data-field="min" data-id="${rule.id}" type="number" step="any" value="${rule.min}" />
            <span>~</span>
            <input data-field="max" data-id="${rule.id}" type="number" step="any" value="${rule.max}" />
          </div>
        </td>
        <td>
          <input data-field="color" data-id="${rule.id}" class="color-input" type="color" value="${rule.color}" />
        </td>
        <td>
          <button data-action="remove" data-id="${rule.id}" class="ghost" type="button">删除</button>
        </td>
      `;
      els.ruleTableBody.appendChild(row);
    });
  persistConfig();
  updateCurrentScore();
}

// ---- Countdown ----

function updateCountdown() {
  if (els.instantMode?.checked) {
    els.countdown.textContent = "即时模式：实时更新";
    return;
  }
  if (!state.nextEvaluationAt) {
    els.countdown.textContent = "下一次评估: -";
    return;
  }
  const remainMs = Math.max(0, state.nextEvaluationAt - Date.now());
  els.countdown.textContent = `下一次评估: ${Math.ceil(remainMs / 1000)}s`;
}

// ---- Data transport ----

function stopTransport() {
  if (state.wsRetryHandle) {
    clearTimeout(state.wsRetryHandle);
    state.wsRetryHandle = null;
  }
  if (state.pollHandle) {
    clearInterval(state.pollHandle);
    state.pollHandle = null;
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

function startPolling() {
  if (state.pollHandle || !state.currentSessionId) return;
  state.pollHandle = setInterval(() => {
    loadSamples().catch((error) => {
      console.error(error);
      els.statusText.textContent = error.message;
    });
  }, 1000);
}

function scheduleReconnect() {
  if (state.wsRetryHandle || !state.currentSessionId) return;
  state.wsRetryHandle = setTimeout(() => {
    state.wsRetryHandle = null;
    connectStream();
  }, 1500);
}

function connectStream() {
  if (!state.currentSessionId) return;
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(`${protocol}//${window.location.host}/api/sessions/${state.currentSessionId}/stream`);
  state.ws = socket;

  socket.onopen = () => {
    if (state.pollHandle) {
      clearInterval(state.pollHandle);
      state.pollHandle = null;
    }
    els.statusText.textContent = "实时数据流已连接";
  };

  socket.onmessage = (event) => {
    const payload = JSON.parse(event.data);
    mergeSamples(payload.samples || []);
  };

  socket.onerror = () => {
    if (state.ws === socket) {
      els.statusText.textContent = "WebSocket 异常，切回轮询";
      startPolling();
    }
  };

  socket.onclose = () => {
    if (state.ws === socket) {
      state.ws = null;
      startPolling();
      scheduleReconnect();
    }
  };
}

async function loadSamples() {
  if (!state.currentSessionId) return;
  const last = state.samples.at(-1)?.t_ms || 0;
  const payload = await request(`/api/sessions/${state.currentSessionId}/samples?since_ms=${last + 1}&limit=3000`);
  mergeSamples(payload.samples || []);
}

async function loadSessions() {
  const payload = await request("/api/sessions");
  state.sessions = payload.sessions || [];
  renderSessionOptions();
}

function renderSessionOptions() {
  els.sessionSelect.innerHTML = "";
  if (state.sessions.length === 0) {
    const option = document.createElement("option");
    option.value = "";
    option.textContent = "暂无 Session";
    els.sessionSelect.appendChild(option);
    return;
  }
  state.sessions.forEach((session) => {
    const option = document.createElement("option");
    option.value = session.id;
    option.textContent = `${session.name} (${session.id})`;
    if (session.id === state.currentSessionId) option.selected = true;
    els.sessionSelect.appendChild(option);
  });
  if (!state.currentSessionId || !state.sessions.some((s) => s.id === state.currentSessionId)) {
    state.currentSessionId = state.sessions[0].id;
    els.sessionSelect.value = state.currentSessionId;
    persistConfig();
  }
}

async function setCurrentSession(sessionID) {
  state.currentSessionId = sessionID;
  state.samples = [];
  persistConfig();
  stopTransport();
  updateCurrentScore();
  if (!sessionID) {
    els.statusText.textContent = "请选择 Session";
    return;
  }
  // Connect WebSocket first so real-time data flows immediately.
  // Load historical samples in the background — don't block the UI.
  connectStream();
  loadSamples().catch((err) => {
    console.error("loadSamples:", err);
  });
}

// ---- LED control ----

function hexToRgb(hex) {
  const clean = hex.replace("#", "");
  return {
    r: parseInt(clean.slice(0, 2), 16),
    g: parseInt(clean.slice(2, 4), 16),
    b: parseInt(clean.slice(4, 6), 16),
  };
}

let _applyInFlight = false;

async function sendLEDCommand(color) {
  const ip = els.deviceIP.value.trim();
  if (!ip) throw new Error("请先填写 LED 设备 IP");

  const rgb = hexToRgb(color);
  const payload = {
    device_ip: ip,
    power: true,
    brightness: Number(els.brightness.value || 255),
    r: rgb.r,
    g: rgb.g,
    b: rgb.b,
  };
  els.statusText.textContent = `正在发送到 ${ip} ...`;
  const result = await request("/api/led/proxy", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  state.lastAppliedColor = color;
  els.statusText.textContent = `已发送 ${color} → ${ip}`;
  return result;
}

async function applyCurrentRule() {
  const matchedRule = matchRule(state.currentScore);
  if (!els.autoEnabled.checked) return;
  if (!els.deviceIP.value.trim() || !matchedRule) return;

  // Debounce: skip if a request is already in flight.
  if (_applyInFlight) return;
  _applyInFlight = true;

  try {
    await sendLEDCommand(matchedRule.color);
  } catch (err) {
    els.statusText.textContent = `发送失败: ${err.message}`;
  } finally {
    _applyInFlight = false;
  }
}

// ---- Automation loop ----

function runEvaluation() {
  updateCurrentScore();
  if (els.autoEnabled.checked) {
    applyCurrentRule().catch((err) => {
      console.error(err);
      els.statusText.textContent = err.message;
    });
  }
}

function restartAutomationLoop() {
  if (state.evalHandle) {
    clearInterval(state.evalHandle);
    state.evalHandle = null;
  }
  if (state.countdownHandle) {
    clearInterval(state.countdownHandle);
    state.countdownHandle = null;
  }

  // Instant mode: evaluation on every score update, no timer.
  if (els.instantMode?.checked) {
    state.nextEvaluationAt = 0;
    updateCountdown();
    runEvaluation();
    return;
  }

  // Timer mode: always tick, so the user sees the countdown regardless
  // of whether "主动控制" is on.
  state.nextEvaluationAt = Date.now() + state.evalIntervalMs;
  updateCountdown();
  state.countdownHandle = setInterval(updateCountdown, 1000);

  runEvaluation();

  state.evalHandle = setInterval(() => {
    state.nextEvaluationAt = Date.now() + state.evalIntervalMs;
    updateCountdown();
    runEvaluation();
  }, state.evalIntervalMs);
}

// ---- Event bindings ----

els.refreshSessions.addEventListener("click", () => {
  loadSessions().catch((error) => {
    console.error(error);
    els.statusText.textContent = error.message;
  });
});

els.sessionSelect.addEventListener("change", (event) => {
  setCurrentSession(event.target.value).catch((error) => {
    console.error(error);
    els.statusText.textContent = error.message;
  });
});

els.deviceIP.addEventListener("change", persistConfig);
els.testLed?.addEventListener("click", () => {
  const matchedRule = matchRule(state.currentScore);
  const color = matchedRule?.color || "#ffffff";
  sendLEDCommand(color).catch((err) => {
    els.statusText.textContent = `测试失败: ${err.message}`;
  });
});
els.brightness.addEventListener("change", () => {
  persistConfig();
  restartAutomationLoop();
});
els.autoEnabled.addEventListener("change", () => {
  persistConfig();
  restartAutomationLoop();
});
els.instantMode.addEventListener("change", () => {
  persistConfig();
  restartAutomationLoop();
});
els.evalInterval.addEventListener("change", () => {
  const v = Number(els.evalInterval.value);
  if (v >= 1) {
    state.evalIntervalMs = v * 1000;
    persistConfig();
    restartAutomationLoop();
  }
});
els.scoreWindow.addEventListener("change", () => {
  const v = Number(els.scoreWindow.value);
  if (v >= 1) {
    state.scoreWindowMs = v * 1000;
    persistConfig();
    updateCurrentScore();
  }
});

els.addRule.addEventListener("click", () => {
  const lastMax = Number(state.rules.at(-1)?.max || 0);
  state.rules.push({
    id: crypto.randomUUID(),
    min: lastMax,
    max: lastMax + 200,
    color: "#ffffff",
  });
  renderRules();
  restartAutomationLoop();
});

els.ruleTableBody.addEventListener("input", (event) => {
  const input = event.target;
  const id = input.dataset.id;
  const field = input.dataset.field;
  if (!id || !field) return;
  const rule = state.rules.find((item) => item.id === id);
  if (!rule) return;
  rule[field] = field === "color" ? input.value : Number(input.value);
  persistConfig();
  updateCurrentScore();
});

els.ruleTableBody.addEventListener("click", (event) => {
  const button = event.target.closest("button[data-action='remove']");
  if (!button) return;
  state.rules = state.rules.filter((rule) => rule.id !== button.dataset.id);
  renderRules();
  restartAutomationLoop();
});

// ---- Init ----

readConfig();
renderRules();
loadSessions()
  .then(() => setCurrentSession(state.currentSessionId || els.sessionSelect.value))
  .then(() => {
    restartAutomationLoop();
    setInterval(() => loadSessions().catch(() => {}), 5000);
  })
  .catch((error) => {
    console.error(error);
    els.statusText.textContent = error.message;
  });
