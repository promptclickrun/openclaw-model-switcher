import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const USER_HOME = process.env.HOME || process.env.USERPROFILE || process.cwd();
const OPENCLAW_DIR = process.env.OPENCLAW_DIR || path.join(USER_HOME, ".openclaw");
const CONFIG_PATH = path.join(OPENCLAW_DIR, "openclaw.json");
const PORT = parseInt(process.env.PORT || "7744", 10);
const HOST = process.env.HOST || process.env.MODEL_SWITCHER_HOST || "127.0.0.1";
const OPENCLAW_BIN = process.env.OPENCLAW_BIN || "openclaw";
const AUTH_TOKEN = process.env.MODEL_SWITCHER_TOKEN || "";
const SSE_PADDING = " ".repeat(2048);
const MAX_JSON_BODY_BYTES = 16 * 1024;

// ── Helpers ─────────────────────────────────────────────────────────────────

function readConfig() {
  return JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
}

function writeConfig(cfg) {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + "\n");
}

function isLoopbackHost(host) {
  return host === "127.0.0.1" || host === "::1" || host === "localhost";
}

function isAuthorized(req) {
  if (!AUTH_TOKEN && isLoopbackHost(HOST)) return true;
  const header = req.headers.authorization || "";
  return header === `Bearer ${AUTH_TOKEN}`;
}

async function readJsonBody(req) {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (Buffer.byteLength(body, "utf8") > MAX_JSON_BODY_BYTES) {
      throw new Error("Request body too large");
    }
  }
  try {
    return JSON.parse(body || "{}");
  } catch {
    throw new Error("Invalid JSON request body");
  }
}

function nextTurn() {
  return new Promise((resolve) => setImmediate(resolve));
}

async function runOpenClaw(args) {
  return new Promise((resolve, reject) => {
    execFile(OPENCLAW_BIN, args, { env: process.env, shell: process.platform === "win32", maxBuffer: 1024 * 1024 * 8 }, (error, stdout, stderr) => {
      if (error) {
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

async function requestJson(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => body += chunk);
      res.on("end", () => {
        if (res.statusCode && res.statusCode >= 400) {
          reject(new Error(`HTTP ${res.statusCode}: ${body}`));
          return;
        }
        try {
          resolve(JSON.parse(body));
        } catch (error) {
          reject(error);
        }
      });
    });
    req.on("error", reject);
    req.setTimeout(5000, () => {
      req.destroy(new Error("Health request timed out"));
    });
  });
}

function findSessionFiles(rootDir) {
  const results = [];
  if (!fs.existsSync(rootDir)) return results;

  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile() && entry.name === "sessions.json" && path.basename(dir) === "sessions") {
        results.push(fullPath);
      }
    }
  }

  walk(rootDir);
  return results;
}

function resolveGatewayHealthUrl(cfg = readConfig()) {
  const port = Number.isInteger(cfg.gateway?.port) ? cfg.gateway.port : 18790;
  return `http://127.0.0.1:${port}/health`;
}

async function writeSse(res, payload) {
  const frame = `data: ${JSON.stringify(payload)}\n: ${SSE_PADDING}\n\n`;
  if (!res.write(frame)) {
    await once(res, "drain");
  }
  await nextTurn();
}

function splitRef(ref) {
  const value = String(ref || "").trim();
  const slash = value.indexOf("/");
  if (slash <= 0) {
    return { provider: "", modelId: value };
  }
  return { provider: value.slice(0, slash), modelId: value.slice(slash + 1) };
}

function makeRef(provider, modelId) {
  return `${provider}/${modelId}`;
}

function bare(id) {
  return id.includes("/") ? id.split("/").slice(1).join("/") : id;
}

function normalizeModelId(id) {
  return bare(String(id || "")).trim().toLowerCase();
}

function findConfiguredModel(cfg, modelRef) {
  const { provider, modelId } = splitRef(modelRef);
  if (!provider) return undefined;
  const id = normalizeModelId(modelId);
  return (cfg.models?.providers?.[provider]?.models || []).find(
    (model) => normalizeModelId(model.id) === id
  );
}

function resolveConfiguredModelRef(cfg, inputRef) {
  const value = String(inputRef || "").trim();
  if (!value) return null;

  const parsed = splitRef(value);
  const providers = cfg.models?.providers || {};
  if (parsed.provider) {
    const model = findConfiguredModel(cfg, value);
    return model ? makeRef(parsed.provider, model.id) : null;
  }

  const matches = [];
  for (const [providerId, providerConfig] of Object.entries(providers)) {
    for (const model of Array.isArray(providerConfig?.models) ? providerConfig.models : []) {
      if (normalizeModelId(model.id) === normalizeModelId(value)) {
        matches.push(makeRef(providerId, model.id));
      }
    }
  }

  return matches.length === 1 ? matches[0] : null;
}

const BASE_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high"];

function resolveThinkingOptions(modelId, modelEntry, provider = "github-copilot") {
  const id = normalizeModelId(modelId);
  const normalizedProvider = String(provider || "").trim().toLowerCase();
  if (!id) return { options: ["off"], highest: "off" };

  if (modelEntry?.reasoning !== true) {
    return { options: ["off"], highest: "off" };
  }

  if (
    normalizedProvider === "github-copilot" &&
    (id.startsWith("claude-opus-4.7") || id.startsWith("claude-opus-4-7"))
  ) {
    return { options: [...BASE_THINKING_LEVELS, "xhigh", "adaptive", "max"], highest: "max" };
  }

  const isCopilotXHigh =
    normalizedProvider === "github-copilot" &&
    (
      id === "gpt-5.5" ||
      id === "gpt-5.4" ||
      id === "gpt-5.4-mini" ||
      id === "gpt-5.3-codex" ||
      id === "gpt-5.2" ||
      id === "gpt-5.2-codex"
    );
  if (isCopilotXHigh) {
    return { options: [...BASE_THINKING_LEVELS, "xhigh"], highest: "xhigh" };
  }

  const isClaude46 =
    normalizedProvider === "github-copilot" &&
    (
      id.startsWith("claude-opus-4.6") ||
      id.startsWith("claude-opus-4-6") ||
      id.startsWith("claude-sonnet-4.6") ||
      id.startsWith("claude-sonnet-4-6") ||
      id.startsWith("claude-opus-sonnet-4.6")
    );
  if (isClaude46) {
    return { options: BASE_THINKING_LEVELS, highest: "high" };
  }

  return { options: BASE_THINKING_LEVELS, highest: "high" };
}

function getModels() {
  const cfg = readConfig();
  const providers = cfg.models?.providers || {};
  const currentPrimary = cfg.agents?.defaults?.model?.primary || "";
  const currentFallbacks = cfg.agents?.defaults?.model?.fallbacks || [];
  const currentThinkingDefault = cfg.agents?.defaults?.thinkingDefault || "off";
  const providerCards = [];
  const models = [];

  for (const [providerId, providerConfig] of Object.entries(providers)) {
    const providerModels = Array.isArray(providerConfig?.models) ? providerConfig.models : [];
    providerCards.push({
      id: providerId,
      modelCount: providerModels.length,
      enabled: providerConfig?.enabled !== false,
      api: providerConfig?.api || null,
    });

    for (const model of providerModels) {
      const ref = makeRef(providerId, model.id);
      const thinking = resolveThinkingOptions(model.id, model, providerId);
      models.push({
        id: model.id,
        ref,
        provider: providerId,
        name: model.name || model.id,
        contextWindow: model.contextWindow,
        maxTokens: model.maxTokens,
        reasoning: model.reasoning ?? false,
        thinkingOptions: thinking.options,
        highestThinkingMode: thinking.highest,
      });
    }
  }

  return {
    models,
    providers: providerCards,
    currentPrimary,
    currentFallbacks,
    currentThinkingDefault,
  };
}

// ── Model switch logic (structured steps) ───────────────────────────────────

async function switchModel(newModelId, selectedThinkingMode, emit) {
  // Step 1: Read current state
  await emit("read_config", "pending", "Reading current configuration...");
  const cfg = readConfig();
  const newModel = resolveConfiguredModelRef(cfg, newModelId);
  if (!newModel) throw new Error("Selected model is not configured or is ambiguous; use provider/model format.");
  const newBare = bare(newModel);
  const newRef = splitRef(newModel);
  const oldModel = cfg.agents?.defaults?.model?.primary;
  const newModelEntry = findConfiguredModel(cfg, newModel);
  const thinking = resolveThinkingOptions(newRef.modelId, newModelEntry, newRef.provider);
  const thinkingMode = thinking.options.includes(selectedThinkingMode) ? selectedThinkingMode : thinking.highest;
  if (!oldModel) throw new Error("Cannot read agents.defaults.model.primary");
  if (oldModel === newModel) {
    await emit("read_config", "done", `Already using ${newModel}`);
    await emit("complete", "done", "No changes needed.");
    return { changed: false };
  }
  const oldBare = bare(oldModel);
  await emit("read_config", "done", `Current: ${oldModel} → New: ${newModel} · thinking ${thinkingMode}`);

  // Step 2: Patch config references
  await emit("patch_config", "pending", "Updating model references in config...");
  let configText = fs.readFileSync(CONFIG_PATH, "utf8");
  const escaped = oldModel.replace(/[.*+?${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`"${escaped}"`, "g");
  const count = (configText.match(re) || []).length;
  configText = configText.replace(re, JSON.stringify(newModel));
  const cfg2 = JSON.parse(configText);
  await emit("patch_config", "done", `Replaced ${count} model references`);

  // Step 3: Fix fallback chains
  await emit("patch_fallbacks", "pending", "Updating fallback chains...");
  let fallbacksFixed = 0;
  function fixFallbacks(obj) {
    if (!obj || typeof obj !== "object") return;
    if (obj.primary === newModel && Array.isArray(obj.fallbacks)) {
      obj.fallbacks = obj.fallbacks.filter((f) => f !== newModel);
      obj.fallbacks = obj.fallbacks.filter((f) => f !== oldModel);
      obj.fallbacks.unshift(oldModel);
      fallbacksFixed++;
    }
    for (const val of Object.values(obj)) {
      if (val && typeof val === "object") fixFallbacks(val);
    }
  }
  fixFallbacks(cfg2);
  await emit("patch_fallbacks", "done", `Updated ${fallbacksFixed} fallback chains`);

  // Step 3b: Apply selected model's highest supported thinking mode.
  await emit("patch_thinking", "pending", "Updating thinking defaults...");
  let thinkingDefaultsFixed = 0;
  if (cfg2.agents?.defaults) {
    cfg2.agents.defaults.thinkingDefault = thinkingMode;
    thinkingDefaultsFixed++;
    if (cfg2.agents.defaults.subagents?.model === newModel) {
      cfg2.agents.defaults.subagents.thinking = thinkingMode;
      thinkingDefaultsFixed++;
    }
  }
  for (const agent of cfg2.agents?.list || []) {
    const agentPrimary = typeof agent.model === "object" ? agent.model?.primary : agent.model;
    if (agentPrimary === newModel) {
      agent.thinkingDefault = thinkingMode;
      thinkingDefaultsFixed++;
    }
  }
  writeConfig(cfg2);
  await emit("patch_thinking", "done", `Set thinking mode to ${thinkingMode} in ${thinkingDefaultsFixed} config spots`);

  // Step 4: Patch sessions
  await emit("patch_sessions", "pending", "Patching active sessions...");
  const sessionFiles = findSessionFiles(path.join(OPENCLAW_DIR, "agents"));

  let totalPatched = 0;
  const agentResults = [];
  for (const file of sessionFiles) {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    let patched = 0;
    for (const session of Object.values(data)) {
      const modelMatch = session.model === oldBare || session.model === oldModel;
      const overrideMatch = session.modelOverride === oldBare || session.modelOverride === oldModel;
      if (modelMatch || overrideMatch) {
        if (modelMatch) session.model = newBare;
        if (overrideMatch) session.modelOverride = newBare;
        session.modelProvider = newRef.provider;
        if (session.providerOverride) session.providerOverride = newRef.provider;
        session.thinkingLevel = thinkingMode;
        patched++;
      }
    }
    if (patched > 0) {
      fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n");
      const agentId = path.basename(path.dirname(path.dirname(file)));
      agentResults.push(`${agentId}: ${patched}`);
      totalPatched += patched;
    }
  }
  await emit("patch_sessions", "done", `Patched ${totalPatched} sessions (${agentResults.join(", ")})`);

  // Step 5: Validate config
  await emit("validate", "pending", "Validating configuration...");
  try {
    await runOpenClaw(["config", "validate"]);
    await emit("validate", "done", "Config valid");
  } catch (e) {
    await emit("validate", "error", "Config validation failed: " + (e.stderr || e.message));
    throw new Error("Config validation failed");
  }

  // Step 6: Restart gateway
  await emit("restart", "pending", "Restarting gateway...");
  try {
    await runOpenClaw(["gateway", "restart"]);
    await emit("restart", "done", "Gateway restarted");
  } catch (e) {
    await emit("restart", "error", "Gateway restart failed: " + (e.stderr || e.message));
    throw new Error("Gateway restart failed");
  }

  // Step 7: Health check
  await emit("health", "pending", "Checking gateway health...");
  await new Promise((r) => setTimeout(r, 3000));
  try {
    const parsed = await requestJson(resolveGatewayHealthUrl(cfg2));
    if (parsed.ok) {
      await emit("health", "done", "Gateway healthy");
    } else {
      await emit("health", "error", "Gateway unhealthy: " + JSON.stringify(parsed));
    }
  } catch (e) {
    await emit("health", "error", "Health check failed: " + (e.message || ""));
  }

  await emit("complete", "done", `Switched to ${newModel} with ${thinkingMode} thinking`);
  return { changed: true, oldModel, newModel, thinkingMode, sessionsPatched: totalPatched };
}

// ── HTTP Server ─────────────────────────────────────────────────────────────

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);

  // Serve frontend
  if (url.pathname === "/" || url.pathname === "/index.html") {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(fs.readFileSync(path.join(__dirname, "index.html"), "utf8"));
    return;
  }

  // API: list models
  if (url.pathname === "/api/models" && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(getModels()));
    return;
  }

  // API: switch model (SSE stream)
  if (url.pathname === "/api/switch" && req.method === "POST") {
    if (!isAuthorized(req)) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Unauthorized" }));
      return;
    }

    let parsedBody;
    try {
      parsedBody = await readJsonBody(req);
    } catch (error) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: error.message }));
      return;
    }

    const { modelId, thinkingMode } = parsedBody;
    if (!modelId) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "modelId required" }));
      return;
    }

    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "X-Accel-Buffering": "no",
      Connection: "keep-alive",
    });
    res.flushHeaders?.();
    res.socket?.setNoDelay?.(true);

    const emit = (step, status, message) => writeSse(res, { step, status, message, ts: Date.now() });

    try {
      await switchModel(modelId, thinkingMode, emit);
    } catch (e) {
      await emit("error", "error", e.message);
    }
    res.end();
    return;
  }

  res.writeHead(404);
  res.end("Not found");
});

server.listen(PORT, HOST, () => {
  const tokenNote = AUTH_TOKEN ? " with bearer-token auth" : "";
  console.log(`Model Switcher running at http://${HOST}:${PORT}${tokenNote}`);
});
