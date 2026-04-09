import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const publicDir = path.join(__dirname, "public");
const systemPromptPath = path.join(__dirname, "docs", "system-prompt.md");
const defaultPort = Number(process.env.PORT || 3000);
let requestCounter = 0;

const mimeTypes = new Map([
  [".html", "text/html; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".js", "application/javascript; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".md", "text/markdown; charset=utf-8"],
]);

function sendJson(response, statusCode, payload) {
  response.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  });
  response.end(JSON.stringify(payload, null, 2));
}

function createRequestId() {
  requestCounter += 1;
  return `req-${Date.now()}-${requestCounter}`;
}

function logWithId(requestId, stage, payload) {
  const prefix = `[${new Date().toISOString()}][${requestId}][${stage}]`;
  if (payload === undefined) {
    console.log(prefix);
    return;
  }
  console.log(prefix, payload);
}

function sendText(response, statusCode, payload) {
  response.writeHead(statusCode, {
    "Content-Type": "text/plain; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  });
  response.end(payload);
}

async function readBody(request) {
  const chunks = [];
  for await (const chunk of request) {
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) : {};
}

function clampChannel(value, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) {
    return fallback;
  }
  return Math.max(0, Math.min(255, Math.round(number)));
}

function normalizeLedPayload(analysis) {
  const led = analysis?.led || {};
  return {
    power: led.power === false ? "off" : "on",
    brightness: clampChannel(led.brightness, 180),
    r: clampChannel(led.r, 255),
    g: clampChannel(led.g, 255),
    b: clampChannel(led.b, 255),
  };
}

function normalizeManualLedPayload(led) {
  return {
    power: String(led?.power || "on").toLowerCase() === "off" ? "off" : "on",
    brightness: clampChannel(led?.brightness, 180),
    r: clampChannel(led?.r, 255),
    g: clampChannel(led?.g, 255),
    b: clampChannel(led?.b, 255),
  };
}

function defaultSystemPrompt() {
  return [
    "You classify a user's recent 10-second interaction sequence on a simulated phone UI.",
    "Infer which app-like surface the user is using and the likely mood from the interaction pattern.",
    "Return JSON only with this shape:",
    "{",
    '  "app_type": "xiaohongshu|wechat_chat|desktop|unknown",',
    '  "mood": "curious|focused|relaxed|hurried|social|bored|frustrated|playful|neutral",',
    '  "confidence": 0.0,',
    '  "summary": "short Chinese sentence",',
    '  "interaction_style": "short Chinese phrase",',
    '  "led": { "power": true, "brightness": 0-255, "r": 0-255, "g": 0-255, "b": 0-255 }',
    "}",
    "Choose an LED color that matches the inferred mood.",
    "Do not include markdown fences or extra text.",
  ].join("\n");
}

async function loadSystemPrompt() {
  try {
    return await fs.readFile(systemPromptPath, "utf8");
  } catch {
    return defaultSystemPrompt();
  }
}

function buildUserPrompt(payload) {
  return JSON.stringify(
    {
      session: {
        duration_ms: payload.durationMs,
        dominant_scene: payload.dominantScene,
        scene_history: payload.sceneHistory,
        event_count: payload.events?.length || 0,
      },
      events: payload.events,
    },
    null,
    2,
  );
}

function extractJson(text) {
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {}

  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start >= 0 && end > start) {
    return JSON.parse(trimmed.slice(start, end + 1));
  }

  throw new Error("Model response was not valid JSON");
}

function buildChatEndpoint(baseUrl) {
  const trimmed = baseUrl.replace(/\/+$/, "");
  if (trimmed.endsWith("/v1")) {
    return `${trimmed}/chat/completions`;
  }
  return `${trimmed}/v1/chat/completions`;
}

async function callModel(apiConfig, payload, systemPromptOverride) {
  if (!apiConfig?.baseUrl || !apiConfig?.model) {
    throw new Error("Missing model configuration");
  }

  const endpoint = buildChatEndpoint(apiConfig.baseUrl);
  const systemPrompt = systemPromptOverride?.trim() || (await loadSystemPrompt());
  const userPrompt = buildUserPrompt(payload);
  const requestBody = {
    model: apiConfig.model,
    temperature: apiConfig.temperature ?? 0.2,
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt },
    ],
  };

  const headers = { "Content-Type": "application/json" };
  if (apiConfig.apiKey) {
    headers.Authorization = `Bearer ${apiConfig.apiKey}`;
  }

  const response = await fetch(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify(requestBody),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Model API error ${response.status}: ${errorText}`);
  }

  const result = await response.json();
  const content = result?.choices?.[0]?.message?.content;
  const text = Array.isArray(content)
    ? content.map((item) => item?.text || "").join("")
    : String(content || "");

  if (!text.trim()) {
    throw new Error("Model API returned empty content");
  }

  return {
    parsed: extractJson(text),
    debug: {
      endpoint,
      systemPrompt,
      userPrompt,
      rawResponse: text,
    },
  };
}

async function callModelWithDebug(apiConfig, payload, requestId, systemPromptOverride) {
  logWithId(requestId, "model.request.config", {
    baseUrl: apiConfig?.baseUrl || "",
    model: apiConfig?.model || "",
    hasApiKey: Boolean(apiConfig?.apiKey),
    temperature: apiConfig?.temperature ?? 0.2,
  });
  logWithId(requestId, "model.request.payload", {
    durationMs: payload?.durationMs,
    dominantScene: payload?.dominantScene,
    eventCount: payload?.events?.length || 0,
    sceneHistory: payload?.sceneHistory || [],
  });

  const modelResult = await callModel(apiConfig, payload, systemPromptOverride);
  logWithId(requestId, "model.request.systemPrompt", modelResult.debug.systemPrompt);
  logWithId(requestId, "model.request.userPrompt", modelResult.debug.userPrompt);
  logWithId(requestId, "model.response.raw", modelResult.debug.rawResponse);
  logWithId(requestId, "model.response.analysis", modelResult.parsed);
  return modelResult;
}

async function updateLed(ledConfig, ledPayload) {
  if (!ledConfig?.baseUrl) {
    return { skipped: true, reason: "LED baseUrl not configured" };
  }

  const baseUrl = ledConfig.baseUrl.replace(/\/+$/, "");
  const params = new URLSearchParams({
    power: ledPayload.power,
    brightness: String(ledPayload.brightness),
    r: String(ledPayload.r),
    g: String(ledPayload.g),
    b: String(ledPayload.b),
  });

  const response = await fetch(`${baseUrl}/api/led?${params.toString()}`, {
    method: "POST",
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`LED API error ${response.status}: ${errorText}`);
  }

  const contentType = response.headers.get("content-type") || "";
  if (contentType.includes("application/json")) {
    return await response.json();
  }

  return { ok: true, raw: await response.text() };
}

async function updateLedWithDebug(ledConfig, ledPayload, requestId) {
  logWithId(requestId, "led.request", {
    baseUrl: ledConfig?.baseUrl || "",
    payload: ledPayload,
  });
  const result = await updateLed(ledConfig, ledPayload);
  logWithId(requestId, "led.response", result);
  return result;
}

async function serveStatic(requestPath, response) {
  const normalizedPath = requestPath === "/" ? "/index.html" : requestPath;
  const resolvedPath = path.normalize(path.join(publicDir, normalizedPath));

  if (!resolvedPath.startsWith(publicDir)) {
    sendText(response, 403, "Forbidden");
    return;
  }

  try {
    const content = await fs.readFile(resolvedPath);
    const extension = path.extname(resolvedPath);
    response.writeHead(200, {
      "Content-Type": mimeTypes.get(extension) || "application/octet-stream",
    });
    response.end(content);
  } catch {
    sendText(response, 404, "Not Found");
  }
}

const server = http.createServer(async (request, response) => {
  if (!request.url) {
    sendText(response, 400, "Bad Request");
    return;
  }

  if (request.method === "OPTIONS") {
    response.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    });
    response.end();
    return;
  }

  const url = new URL(request.url, `http://${request.headers.host || "localhost"}`);
  const requestId = createRequestId();

  logWithId(requestId, "incoming", {
    method: request.method,
    pathname: url.pathname,
  });

  if (request.method === "POST" && url.pathname === "/api/analyze") {
    try {
      const body = await readBody(request);
      logWithId(requestId, "analyze.body", {
        modelBaseUrl: body?.modelConfig?.baseUrl || "",
        model: body?.modelConfig?.model || "",
        ledBaseUrl: body?.ledConfig?.baseUrl || "",
        eventCount: body?.session?.events?.length || 0,
      });
      const modelResult = await callModelWithDebug(
        body.modelConfig,
        body.session,
        requestId,
        body.systemPrompt,
      );
      const analysis = modelResult.parsed;
      const ledPayload = normalizeLedPayload(analysis);
      const ledResult = await updateLedWithDebug(body.ledConfig, ledPayload, requestId);

      sendJson(response, 200, {
        ok: true,
        requestId,
        analysis: {
          app_type: analysis.app_type || "unknown",
          mood: analysis.mood || "neutral",
          confidence: Number(analysis.confidence || 0),
          summary: analysis.summary || "",
          interaction_style: analysis.interaction_style || "",
          led: ledPayload,
        },
        modelDebug: modelResult.debug,
        ledResult,
      });
    } catch (error) {
      logWithId(requestId, "analyze.error", error instanceof Error ? error.message : String(error));
      sendJson(response, 500, {
        ok: false,
        requestId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/test-model") {
    try {
      const body = await readBody(request);
      const testSession = {
        durationMs: 3000,
        dominantScene: "wechat",
        sceneHistory: [{ scene: "wechat", atMs: 0 }],
        events: [
          { type: "tap", atMs: 220, scene: "wechat", target: "reply-bubble", item: "reply-bubble", x: 120, y: 260 },
          { type: "tap", atMs: 1180, scene: "wechat", target: "send", item: "send", x: 300, y: 640 },
        ],
      };
      const modelResult = await callModelWithDebug(
        body.modelConfig,
        testSession,
        requestId,
        body.systemPrompt,
      );
      sendJson(response, 200, {
        ok: true,
        requestId,
        analysis: modelResult.parsed,
        modelDebug: modelResult.debug,
      });
    } catch (error) {
      logWithId(requestId, "test-model.error", error instanceof Error ? error.message : String(error));
      sendJson(response, 500, {
        ok: false,
        requestId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/system-prompt") {
    try {
      const content = await loadSystemPrompt();
      sendJson(response, 200, {
        ok: true,
        path: systemPromptPath,
        content,
      });
    } catch (error) {
      sendJson(response, 500, {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/system-prompt") {
    try {
      const body = await readBody(request);
      const content = String(body?.content || "").trim();
      if (!content) {
        throw new Error("System prompt content cannot be empty");
      }
      await fs.writeFile(systemPromptPath, `${content}\n`, "utf8");
      sendJson(response, 200, {
        ok: true,
        path: systemPromptPath,
        content,
      });
    } catch (error) {
      sendJson(response, 500, {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/test-led") {
    try {
      const body = await readBody(request);
      const ledPayload = normalizeManualLedPayload(body.led || {});
      const ledResult = await updateLedWithDebug(body.ledConfig, ledPayload, requestId);
      sendJson(response, 200, {
        ok: true,
        requestId,
        ledPayload,
        ledResult,
      });
    } catch (error) {
      logWithId(requestId, "test-led.error", error instanceof Error ? error.message : String(error));
      sendJson(response, 500, {
        ok: false,
        requestId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return;
  }

  await serveStatic(url.pathname, response);
});

server.listen(defaultPort, () => {
  console.log(`sim-ai-color server running at http://localhost:${defaultPort}`);
});
