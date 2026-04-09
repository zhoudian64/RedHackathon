const storageKey = "sim-ai-color-config";
const sceneLabels = {
  xiaohongshu: "小红书",
  wechat: "微信聊天",
  desktop: "桌面",
};

const state = {
  activeScene: "xiaohongshu",
  isRecording: false,
  events: [],
  sceneHistory: [],
  sessionStart: 0,
  recordTimer: null,
  countdownTimer: null,
  dragState: null,
  debugLogs: [],
};

const elements = {
  tabs: [...document.querySelectorAll(".scene-tab")],
  scenes: [...document.querySelectorAll(".scene")],
  activeSceneLabel: document.getElementById("active-scene-label"),
  recordButton: document.getElementById("record-button"),
  countdown: document.getElementById("countdown"),
  result: document.getElementById("result-output"),
  debugLog: document.getElementById("debug-log-output"),
  systemPromptEditor: document.getElementById("system-prompt-editor"),
  modelBaseUrl: document.getElementById("model-base-url"),
  modelName: document.getElementById("model-name"),
  modelApiKey: document.getElementById("model-api-key"),
  modelTemperature: document.getElementById("model-temperature"),
  ledBaseUrl: document.getElementById("led-base-url"),
  testModelButton: document.getElementById("test-model-button"),
  testLedButton: document.getElementById("test-led-button"),
  clearLogButton: document.getElementById("clear-log-button"),
  manualLedPower: document.getElementById("manual-led-power"),
  manualLedBrightness: document.getElementById("manual-led-brightness"),
  manualLedR: document.getElementById("manual-led-r"),
  manualLedG: document.getElementById("manual-led-g"),
  manualLedB: document.getElementById("manual-led-b"),
  sendManualLedButton: document.getElementById("send-manual-led-button"),
  reloadPromptButton: document.getElementById("reload-prompt-button"),
  savePromptButton: document.getElementById("save-prompt-button"),
  aiSystemOutput: document.getElementById("ai-system-output"),
  aiUserOutput: document.getElementById("ai-user-output"),
  aiRawOutput: document.getElementById("ai-raw-output"),
};

function renderResult(payload) {
  elements.result.textContent = JSON.stringify(payload, null, 2);
}

function appendDebugLog(label, payload) {
  const line = `[${new Date().toLocaleTimeString("zh-CN", { hour12: false })}] ${label}`;
  const body = payload === undefined ? "" : `\n${JSON.stringify(payload, null, 2)}`;
  state.debugLogs.unshift(`${line}${body}`);
  state.debugLogs = state.debugLogs.slice(0, 60);
  elements.debugLog.textContent = state.debugLogs.join("\n\n");
}

function renderAiMessages(modelDebug) {
  elements.aiSystemOutput.textContent = modelDebug?.systemPrompt || "[等待请求]";
  elements.aiUserOutput.textContent = modelDebug?.userPrompt || "[等待请求]";
  elements.aiRawOutput.textContent = modelDebug?.rawResponse || "[等待请求]";
}

function saveConfig() {
  const config = {
    modelBaseUrl: elements.modelBaseUrl.value.trim(),
    modelName: elements.modelName.value.trim(),
    modelApiKey: elements.modelApiKey.value,
    modelTemperature: elements.modelTemperature.value,
    ledBaseUrl: elements.ledBaseUrl.value.trim(),
  };
  localStorage.setItem(storageKey, JSON.stringify(config));
  appendDebugLog("config.saved", {
    modelBaseUrl: config.modelBaseUrl,
    modelName: config.modelName,
    ledBaseUrl: config.ledBaseUrl,
    hasApiKey: Boolean(config.modelApiKey),
  });
}

function loadConfig() {
  const config = JSON.parse(localStorage.getItem(storageKey) || "{}");
  elements.modelBaseUrl.value = config.modelBaseUrl || "http://127.0.0.1:11434";
  elements.modelName.value = config.modelName || "qwen2.5:7b-instruct";
  elements.modelApiKey.value = config.modelApiKey || "";
  elements.modelTemperature.value = config.modelTemperature || "0.2";
  elements.ledBaseUrl.value = config.ledBaseUrl || "";
}

function setCountdown(text) {
  elements.countdown.textContent = text;
}

function relativeTimestamp() {
  return Date.now() - state.sessionStart;
}

function pushSceneHistory(scene) {
  if (!state.isRecording) {
    return;
  }

  const lastEntry = state.sceneHistory[state.sceneHistory.length - 1];
  if (lastEntry?.scene === scene) {
    return;
  }

  state.sceneHistory.push({
    scene,
    atMs: relativeTimestamp(),
  });
}

function setScene(sceneName) {
  state.activeScene = sceneName;
  elements.tabs.forEach((tab) => {
    tab.classList.toggle("active", tab.dataset.scene === sceneName);
  });
  elements.scenes.forEach((scene) => {
    scene.classList.toggle("active", scene.dataset.sceneRoot === sceneName);
  });
  elements.activeSceneLabel.textContent = sceneLabels[sceneName];
  pushSceneHistory(sceneName);
  logEvent("scene_switch", document.querySelector(`[data-scene-root="${sceneName}"]`), {
    scene: sceneName,
  });
  appendDebugLog("scene.changed", { sceneName });
}

function describeTarget(target) {
  if (!target) {
    return { label: "unknown", item: "", scene: state.activeScene };
  }

  const interactive = target.closest("[data-item], [data-scene-root], button, .bubble, .xh-card, .input-box");
  const label =
    interactive?.dataset.item ||
    interactive?.textContent?.trim()?.slice(0, 32) ||
    interactive?.className ||
    "unknown";

  return {
    label,
    item: interactive?.dataset.item || "",
    scene: interactive?.closest("[data-scene-root]")?.dataset.sceneRoot || state.activeScene,
  };
}

function logEvent(type, target, extra = {}) {
  if (!state.isRecording) {
    return;
  }

  const described = describeTarget(target instanceof HTMLElement ? target : null);
  state.events.push({
    type,
    atMs: relativeTimestamp(),
    x: Math.round(extra.x ?? 0),
    y: Math.round(extra.y ?? 0),
    scene: described.scene,
    target: described.label,
    item: described.item,
    ...extra,
  });

  if (type !== "drag_move") {
    appendDebugLog(`event.${type}`, state.events[state.events.length - 1]);
  }
}

function dominantScene(events) {
  const counter = new Map();
  events.forEach((event) => {
    const scene = event.scene || state.activeScene;
    counter.set(scene, (counter.get(scene) || 0) + 1);
  });
  return [...counter.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || state.activeScene;
}

function buildRequestBody() {
  return {
    systemPrompt: elements.systemPromptEditor.value,
    modelConfig: {
      baseUrl: elements.modelBaseUrl.value.trim(),
      model: elements.modelName.value.trim(),
      apiKey: elements.modelApiKey.value,
      temperature: Number(elements.modelTemperature.value || 0.2),
    },
    ledConfig: {
      baseUrl: elements.ledBaseUrl.value.trim(),
    },
    session: {
      durationMs: Date.now() - state.sessionStart,
      dominantScene: dominantScene(state.events),
      sceneHistory: state.sceneHistory,
      events: state.events,
    },
  };
}

async function analyzeSession() {
  const requestBody = buildRequestBody();
  appendDebugLog("analyze.request", requestBody);
  renderResult({
    status: "analyzing",
    recordedEvents: state.events.length,
  });

  try {
    const response = await fetch("/api/analyze", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(requestBody),
    });
    const result = await response.json();
    appendDebugLog("analyze.response", result);
    renderResult(result);
    renderAiMessages(result.modelDebug);
    setCountdown(response.ok ? "完成" : "分析失败");
  } catch (error) {
    appendDebugLog("analyze.error", {
      error: error instanceof Error ? error.message : String(error),
    });
    renderResult({
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
    setCountdown("分析失败");
  }
}

async function startRecording() {
  if (state.isRecording) {
    return;
  }

  saveConfig();
  state.isRecording = true;
  state.events = [];
  state.sceneHistory = [];
  state.sessionStart = Date.now();
  elements.recordButton.disabled = true;
  appendDebugLog("recording.start", { scene: state.activeScene });
  renderResult({ status: "recording" });
  pushSceneHistory(state.activeScene);

  let remaining = 10;
  setCountdown(`录制中 ${remaining}s`);

  state.countdownTimer = window.setInterval(() => {
    remaining -= 1;
    setCountdown(remaining > 0 ? `录制中 ${remaining}s` : "分析中...");
  }, 1000);

  state.recordTimer = window.setTimeout(async () => {
    clearInterval(state.countdownTimer);
    state.isRecording = false;
    elements.recordButton.disabled = false;
    appendDebugLog("recording.stop", {
      eventCount: state.events.length,
      durationMs: Date.now() - state.sessionStart,
    });
    await analyzeSession();
  }, 10000);
}

function readManualLedPayload() {
  return {
    power: elements.manualLedPower.value,
    brightness: Number(elements.manualLedBrightness.value || 0),
    r: Number(elements.manualLedR.value || 0),
    g: Number(elements.manualLedG.value || 0),
    b: Number(elements.manualLedB.value || 0),
  };
}

async function testModelConnection() {
  const payload = {
    systemPrompt: elements.systemPromptEditor.value,
    modelConfig: {
      baseUrl: elements.modelBaseUrl.value.trim(),
      model: elements.modelName.value.trim(),
      apiKey: elements.modelApiKey.value,
      temperature: Number(elements.modelTemperature.value || 0.2),
    },
  };
  appendDebugLog("test-model.request", payload);
  try {
    const response = await fetch("/api/test-model", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const result = await response.json();
    appendDebugLog("test-model.response", result);
    renderResult(result);
    renderAiMessages(result.modelDebug);
  } catch (error) {
    const result = { error: error instanceof Error ? error.message : String(error) };
    appendDebugLog("test-model.error", result);
    renderResult(result);
  }
}

async function loadSystemPrompt() {
  appendDebugLog("system-prompt.load.request");
  try {
    const response = await fetch("/api/system-prompt");
    const result = await response.json();
    if (!response.ok || !result.ok) {
      throw new Error(result.error || "Failed to load system prompt");
    }
    elements.systemPromptEditor.value = result.content;
    appendDebugLog("system-prompt.load.response", {
      path: result.path,
      size: result.content.length,
    });
  } catch (error) {
    appendDebugLog("system-prompt.load.error", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

async function saveSystemPrompt() {
  const payload = {
    content: elements.systemPromptEditor.value,
  };
  appendDebugLog("system-prompt.save.request", {
    size: payload.content.length,
  });
  try {
    const response = await fetch("/api/system-prompt", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const result = await response.json();
    if (!response.ok || !result.ok) {
      throw new Error(result.error || "Failed to save system prompt");
    }
    appendDebugLog("system-prompt.save.response", {
      path: result.path,
      size: result.content.length,
    });
    renderResult(result);
  } catch (error) {
    const result = {
      error: error instanceof Error ? error.message : String(error),
    };
    appendDebugLog("system-prompt.save.error", result);
    renderResult(result);
  }
}

async function testLedConnection() {
  const payload = {
    ledConfig: {
      baseUrl: elements.ledBaseUrl.value.trim(),
    },
    led: readManualLedPayload(),
  };
  appendDebugLog("test-led.request", payload);
  try {
    const response = await fetch("/api/test-led", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const result = await response.json();
    appendDebugLog("test-led.response", result);
    renderResult(result);
  } catch (error) {
    const result = { error: error instanceof Error ? error.message : String(error) };
    appendDebugLog("test-led.error", result);
    renderResult(result);
  }
}

function enableDragging() {
  document.querySelectorAll(".draggable").forEach((element) => {
    if (!(element instanceof HTMLElement) || element.dataset.dragReady === "true") {
      return;
    }

    element.dataset.dragReady = "true";
    element.style.touchAction = "none";

    element.addEventListener("pointerdown", (event) => {
      state.dragState = {
        node: element,
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        originX: Number(element.dataset.tx || 0),
        originY: Number(element.dataset.ty || 0),
      };
      element.setPointerCapture(event.pointerId);
      element.classList.add("is-dragging");
      logEvent("drag_start", element, { x: event.clientX, y: event.clientY });
    });

    element.addEventListener("pointermove", (event) => {
      if (!state.dragState || state.dragState.pointerId !== event.pointerId || state.dragState.node !== element) {
        return;
      }

      const deltaX = event.clientX - state.dragState.startX;
      const deltaY = event.clientY - state.dragState.startY;
      const nextX = state.dragState.originX + deltaX;
      const nextY = state.dragState.originY + deltaY;
      element.dataset.tx = String(nextX);
      element.dataset.ty = String(nextY);
      element.style.transform = `translate(${nextX}px, ${nextY}px)`;
      logEvent("drag_move", element, { x: event.clientX, y: event.clientY, deltaX, deltaY });
    });

    const endDrag = (event) => {
      if (!state.dragState || state.dragState.pointerId !== event.pointerId || state.dragState.node !== element) {
        return;
      }

      element.classList.remove("is-dragging");
      logEvent("drag_end", element, { x: event.clientX, y: event.clientY });
      state.dragState = null;
    };

    element.addEventListener("pointerup", endDrag);
    element.addEventListener("pointercancel", endDrag);
  });
}

function bindInteractions() {
  elements.tabs.forEach((tab) => {
    tab.addEventListener("click", () => setScene(tab.dataset.scene));
  });

  document.addEventListener("click", (event) => {
    if (event.target instanceof HTMLElement) {
      logEvent("tap", event.target, { x: event.clientX, y: event.clientY });
    }
  });

  document.addEventListener(
    "scroll",
    (event) => {
      if (!(event.target instanceof HTMLElement) || !event.target.closest(".scene")) {
        return;
      }
      logEvent("scroll", event.target, {
        x: event.target.scrollLeft,
        y: event.target.scrollTop,
      });
    },
    true,
  );

  [elements.modelBaseUrl, elements.modelName, elements.modelApiKey, elements.modelTemperature, elements.ledBaseUrl]
    .forEach((input) => input.addEventListener("change", saveConfig));

  elements.recordButton.addEventListener("click", startRecording);
  elements.testModelButton.addEventListener("click", testModelConnection);
  elements.testLedButton.addEventListener("click", testLedConnection);
  elements.sendManualLedButton.addEventListener("click", testLedConnection);
  elements.reloadPromptButton.addEventListener("click", loadSystemPrompt);
  elements.savePromptButton.addEventListener("click", saveSystemPrompt);
  elements.clearLogButton.addEventListener("click", () => {
    state.debugLogs = [];
    elements.debugLog.textContent = "[cleared]";
  });
  enableDragging();
}

loadConfig();
bindInteractions();
loadSystemPrompt();
setScene(state.activeScene);
renderResult({ status: "idle" });
renderAiMessages();
appendDebugLog("ready", {
  defaultModelBaseUrl: elements.modelBaseUrl.value,
  defaultModelName: elements.modelName.value,
});
