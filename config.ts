/**
 * config.ts — paths, API key resolution, and model selection.
 *
 * Model selection has no hardcoded names (see model_negotiation.ts for
 * the full rationale). Precedence:
 *   1. HYPR_HARNESS_MODEL env var — an explicit operator pin. Used
 *      verbatim, never second-guessed, no negotiation round-trip.
 *   2. The picker choice saved in model.txt — also an explicit pin, but
 *      validated against the currently advertised models: a saved choice
 *      the provider no longer offers (the exact rot that killed the old
 *      baked-in default) is ignored with a warning instead of being
 *      sent to the API to die there.
 *   3. Runtime negotiation: cheapest advertised model clearing the
 *      capability floor below.
 *
 * `config.model` holds the last resolved model (or the env pin, or ""
 * before first resolution). Callers must go through resolveModel() /
 * getCurrentModel() rather than reading config.model directly, so an
 * unresolved "" can never reach a request URL.
 */
import * as path from "path";
import * as os from "os";
import * as fs from "fs";
import {
  negotiateModel,
  DEFAULT_CACHE_TTL_MS,
  type CapabilityFloor,
  type GeminiModelInfo,
} from "./model_negotiation";

export interface HarnessConfig {
  apiKey: string;
  /** Last resolved model id; "" until resolveModel() runs (unless pinned). */
  model: string;
  cacheFile: string;
  historyBufferFile: string;
  persistentHistoryFile: string;
  modelSettingFile: string;
  /** Disk cache for the advertised models list. */
  modelCacheFile: string;
  modelCacheTtlMs: number;
  maxBufferTurns: number;
  bufferExpiryMs: number;
}

const HOME = os.homedir();
const CONFIG_DIR = path.join(HOME, ".config/hypr/harness");
const ENV_FILE = path.join(CONFIG_DIR, ".env");
const MODEL_FILE = path.join(CONFIG_DIR, "model.txt");

/**
 * Capability floor for what this harness actually sends: a long system
 * instruction plus up to 6 history turns plus inspection output (agent.ts,
 * JSON-mode replies), and inline audio/wav for transcription (voice.ts)
 * through the same model. Hence the generous input floor and the audio
 * modality hint.
 */
export const MODEL_FLOOR: CapabilityFloor = {
  minInputTokens: 65536,
  minOutputTokens: 2048,
  modalityHint: "audio",
  purpose: "the spotlight/quake operator and voice transcription",
};

const PIN_HINT = "set HYPR_HARNESS_MODEL=<model-id>";

/** Explicit env pin, if the operator set one. */
function envPinnedModel(): string | null {
  const pinned = process.env.HYPR_HARNESS_MODEL?.trim();
  return pinned ? pinned : null;
}

/** Picker choice saved by setModel(), if any. */
function savedModel(): string | null {
  try {
    const saved = fs.readFileSync(MODEL_FILE, "utf-8").trim();
    return saved ? saved : null;
  } catch {
    return null;
  }
}

/**
 * Persist an explicit picker choice. This is a pin the operator made
 * from the negotiated list (or typed); it is honored while the provider
 * still advertises it.
 */
export function setModel(modelId: string) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  fs.writeFileSync(MODEL_FILE, modelId.trim(), "utf-8");
  config.model = modelId.trim();
}

function resolveApiKey(): string {
  if (fs.existsSync(ENV_FILE)) {
    const content = fs.readFileSync(ENV_FILE, "utf-8");
    const match = content.match(/^\s*GEMINI_API_KEY\s*=\s*["']?([^"'\r\n]+)["']?/m);
    if (match && match[1] && !match[1].startsWith("your_")) {
      return match[1].trim();
    }
  }

  if (process.env.SPOTLIGHT_GEMINI_API_KEY) {
    return process.env.SPOTLIGHT_GEMINI_API_KEY.trim();
  }
  if (process.env.GEMINI_API_KEY) {
    return process.env.GEMINI_API_KEY.trim();
  }

  for (const rc of [".zshrc", ".bashrc", ".profile"]) {
    const rcPath = path.join(HOME, rc);
    if (fs.existsSync(rcPath)) {
      const content = fs.readFileSync(rcPath, "utf-8");
      const match = content.match(/export\s+GEMINI_API_KEY=["']?([^"'\n\r]+)["']?/);
      if (match && match[1]) {
        return match[1].trim();
      }
    }
  }

  throw new Error(
    "GEMINI_API_KEY not found. Please define it in ~/.config/hypr/harness/.env or export GEMINI_API_KEY in your environment."
  );
}

function resolveCacheTtlMs(): number {
  const raw = process.env.HYPR_HARNESS_MODEL_CACHE_TTL_MS;
  const parsed = raw ? Number(raw) : NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_CACHE_TTL_MS;
}

export const config: HarnessConfig = {
  apiKey: "",
  model: envPinnedModel() ?? "",
  cacheFile: process.env.HYPR_HARNESS_CACHE || path.join(os.tmpdir(), "hypr-spotlight.cache"),
  historyBufferFile: process.env.HYPR_HARNESS_BUFFER || path.join(os.tmpdir(), "hypr-spotlight.buffer.json"),
  persistentHistoryFile:
    process.env.HYPR_HARNESS_LOG ||
    path.join(HOME, ".local/share/hypr-spotlight/history.jsonl"),
  modelSettingFile: MODEL_FILE,
  modelCacheFile:
    process.env.HYPR_HARNESS_MODEL_CACHE || path.join(CONFIG_DIR, "models-cache.json"),
  modelCacheTtlMs: resolveCacheTtlMs(),
  maxBufferTurns: 6,
  bufferExpiryMs: 15 * 60 * 1000,
};

export function getApiKey(): string {
  if (!config.apiKey) {
    config.apiKey = resolveApiKey();
  }
  return config.apiKey;
}

/**
 * The negotiated candidate list for the model picker, cheapest
 * sufficient first. This replaces the old baked-in picker list: what
 * the picker offers is what the provider currently advertises.
 */
export async function listAvailableModels(
  apiKey: string = getApiKey()
): Promise<GeminiModelInfo[]> {
  const { candidates } = await negotiateModel({
    apiKey,
    floor: MODEL_FLOOR,
    cacheFile: config.modelCacheFile,
    cacheTtlMs: config.modelCacheTtlMs,
    pinHint: PIN_HINT,
  });
  return candidates;
}

/**
 * Resolve the model to call: env pin verbatim, else a still-advertised
 * saved picker choice, else the cheapest negotiated model. Throws a
 * clear error (naming the pin) when negotiation cannot produce a model;
 * never falls back to an invented name.
 */
export async function resolveModel(apiKey: string = getApiKey()): Promise<string> {
  const pinned = envPinnedModel();
  if (pinned) {
    config.model = pinned;
    return pinned;
  }

  const { model, candidates } = await negotiateModel({
    apiKey,
    floor: MODEL_FLOOR,
    cacheFile: config.modelCacheFile,
    cacheTtlMs: config.modelCacheTtlMs,
    pinHint: PIN_HINT,
  });

  const saved = savedModel();
  if (saved) {
    if (candidates.some((c) => c.id === saved)) {
      config.model = saved;
      return saved;
    }
    console.error(
      `warning: saved model "${saved}" is no longer advertised by Gemini; ` +
        `using negotiated model "${model.id}" instead. Pick a new model ` +
        `with /model, or pin one explicitly: ${PIN_HINT}.`
    );
  }

  config.model = model.id;
  return model.id;
}

/** Current model for display/status; resolves (and may negotiate) first. */
export async function getCurrentModel(): Promise<string> {
  return resolveModel();
}
