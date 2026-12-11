/**
 * model_negotiation.ts — runtime model selection against Gemini's models list.
 *
 * Standing rule (oz, 2026-12-11 model-name sweep): no hardcoded model names.
 * A baked-in name rots the day the provider retires it (that is exactly how
 * the previous default died). Instead, ask the provider what exists right
 * now — GET /v1beta/models — filter to models that clear this app's
 * capability floor, and deterministically pick the cheapest sufficient one.
 * An explicit env/config pin still wins and skips negotiation entirely;
 * that is the operator's deliberate choice, not a default we invented.
 *
 * What the list endpoint does NOT advertise (the honest limitation):
 *   - Pricing. There is no per-token cost anywhere in the response, so
 *     "cheapest" cannot be read off the wire. We approximate it with the
 *     provider's own tier vocabulary in the model id: lite/nano/mini/small
 *     tiers are priced below flash tiers, which are priced below unmarked
 *     tiers, which are priced below pro/ultra/max tiers. That ordering has
 *     held across every Gemini generation so far; if it ever inverts, the
 *     pin override is the escape hatch and this ranking is the one place
 *     to fix.
 *   - Input modalities. Nothing in the metadata says "accepts audio" or
 *     "accepts images". The floor therefore works by exclusion: require
 *     generateContent, require token limits that fit the app's payloads,
 *     and exclude specialist non-chat families (embedding, image/video/
 *     audio generation, live/TTS, robotics, computer-use, deep-research,
 *     translation) by id keyword. What remains is the general-purpose
 *     multimodal chat line, which is the family that accepts text plus
 *     inline media. A description mentioning the needed modality (or
 *     "multimodal") is used as a within-tier preference, never a hard
 *     requirement, because descriptions are prose and prose drifts.
 *     If a negotiated model ever rejects the app's modality, the API error
 *     surfaces as-is — there is deliberately no silent fallback to some
 *     other baked-in name.
 *
 * Deterministic selection policy, cheapest-sufficient first:
 *   1. tier rank from id keywords (lite-ish < flash < unmarked < pro-ish)
 *   2. stable before preview/exp/beta and before moving "-latest" aliases
 *   3. modality hint in display name/description before no hint
 *   4. newer version number first (within a tier, the newer generation
 *      supersedes the older at comparable cost)
 *   5. model id, lexicographically (total order; same list, same pick)
 *
 * Caching: the raw candidate list is cached on disk (default TTL 24h) so
 * a command bar / background worker does not pay a list round-trip per
 * invocation. A fresh cache is used without touching the network. If the
 * network fetch fails and a stale cache exists, the stale list is used
 * with a warning — those were real, provider-advertised models, which is
 * a different thing from a name we made up. With no cache and no network,
 * negotiation fails loudly and names the pin variable; it never invents
 * a fallback model.
 */
import * as fs from "fs";
import * as path from "path";

/** One model as advertised by the provider's models-list endpoint. */
export interface GeminiModelInfo {
  /** Bare model id, e.g. the part after "models/" in the resource name. */
  id: string;
  displayName: string;
  description: string;
  inputTokenLimit?: number;
  outputTokenLimit?: number;
  supportedGenerationMethods: string[];
}

/**
 * The minimum a model must offer for this app's actual calls. Callers set
 * this from what they really send (payload sizes, inline media), not from
 * vibes about which tier feels right.
 */
export interface CapabilityFloor {
  /** Smallest acceptable inputTokenLimit (system prompt + history/media). */
  minInputTokens: number;
  /** Smallest acceptable outputTokenLimit (the app's structured reply). */
  minOutputTokens: number;
  /**
   * Inline-media modality the app sends ("audio", "image", ...). Used as
   * a within-tier preference via description hints; see header for why it
   * cannot be a hard filter against this endpoint.
   */
  modalityHint: string;
  /** Human-readable purpose, used in error messages. */
  purpose: string;
}

/** Where a negotiated answer came from, for logging/status display. */
export type NegotiationSource = "network" | "cache" | "stale-cache";

export interface NegotiationResult {
  /** Cheapest sufficient model under the selection policy. */
  model: GeminiModelInfo;
  /** Every eligible model, cheapest-sufficient first (picker order). */
  candidates: GeminiModelInfo[];
  source: NegotiationSource;
}

export interface NegotiateOptions {
  apiKey: string;
  floor: CapabilityFloor;
  /** Disk cache file for the advertised model list. */
  cacheFile: string;
  /** Cache freshness window; defaults to DEFAULT_CACHE_TTL_MS. */
  cacheTtlMs?: number;
  /** Injectable fetch for tests; defaults to global fetch. */
  fetchFn?: typeof fetch;
  /** Injectable clock for tests; defaults to Date.now. */
  now?: () => number;
  /** Warning sink (stale cache use); defaults to console.error. */
  warn?: (message: string) => void;
  /**
   * How the operator pins a model explicitly, named in failure messages
   * (e.g. "set HYPR_HARNESS_MODEL=<model-id>").
   */
  pinHint: string;
}

/** Default models-list cache lifetime: a day. Models retire on the scale
 * of months; a day keeps us current without a round-trip per invocation. */
export const DEFAULT_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

const MODELS_LIST_URL = "https://generativelanguage.googleapis.com/v1beta/models";

/**
 * Id keywords marking specialist non-chat families. These are modality /
 * product-line words, not model names: a model whose id says "embedding"
 * or "tts" is telling us what it is for, whatever generation it belongs
 * to. General-purpose chat models carry none of these.
 */
const NON_CHAT_ID_KEYWORDS = [
  "embedding",
  "embed",
  "imagen",
  "veo",
  "lyria",
  "tts",
  "live",
  "audio",
  "image",
  "robotics",
  "computer-use",
  "deep-research",
  "translate",
  "translation",
  "chirp",
  "aqa",
] as const;

/** Parse one models-list response page into GeminiModelInfo records. */
export function parseModelsList(payload: unknown): GeminiModelInfo[] {
  const models = (payload as { models?: unknown })?.models;
  if (!Array.isArray(models)) return [];
  const parsed: GeminiModelInfo[] = [];
  for (const entry of models) {
    const m = entry as Record<string, unknown>;
    const name = typeof m.name === "string" ? m.name : "";
    // Only first-party "models/<id>" resources; tuned models and other
    // resource kinds are not candidates for a general operator.
    if (!name.startsWith("models/")) continue;
    parsed.push({
      id: name.slice("models/".length),
      displayName: typeof m.displayName === "string" ? m.displayName : "",
      description: typeof m.description === "string" ? m.description : "",
      inputTokenLimit:
        typeof m.inputTokenLimit === "number" ? m.inputTokenLimit : undefined,
      outputTokenLimit:
        typeof m.outputTokenLimit === "number" ? m.outputTokenLimit : undefined,
      supportedGenerationMethods: Array.isArray(m.supportedGenerationMethods)
        ? m.supportedGenerationMethods.filter(
            (x): x is string => typeof x === "string"
          )
        : [],
    });
  }
  return parsed;
}

/** Tier rank from the provider's pricing vocabulary; lower is cheaper. */
function tierRank(id: string): number {
  const tokens = id.toLowerCase().split(/[-_]/);
  if (tokens.some((t) => ["lite", "nano", "mini", "small"].includes(t))) return 0;
  if (tokens.includes("flash")) return 1;
  if (tokens.some((t) => ["pro", "ultra", "max", "large"].includes(t))) return 3;
  return 2;
}

/** Stable releases before previews/experiments and moving aliases. */
function stabilityRank(id: string): number {
  const tokens = id.toLowerCase().split(/[-_]/);
  if (
    tokens.some((t) =>
      ["preview", "exp", "experimental", "beta", "latest"].includes(t)
    )
  ) {
    return 1;
  }
  return 0;
}

/** First version number in the id ("x-3.5-flash" -> 305), 0 if unversioned. */
function versionRank(id: string): number {
  const match = id.match(/(\d+)(?:\.(\d+))?/);
  if (!match) return 0;
  return parseInt(match[1], 10) * 100 + parseInt(match[2] ?? "0", 10);
}

/** 0 when the prose hints at the needed modality, 1 when it is silent. */
function modalityHintRank(model: GeminiModelInfo, floor: CapabilityFloor): number {
  const prose = `${model.displayName} ${model.description}`.toLowerCase();
  return prose.includes("multimodal") || prose.includes(floor.modalityHint.toLowerCase())
    ? 0
    : 1;
}

/** True when the model clears the capability floor and is a chat model. */
export function isEligible(model: GeminiModelInfo, floor: CapabilityFloor): boolean {
  if (!model.supportedGenerationMethods.includes("generateContent")) return false;
  const id = model.id.toLowerCase();
  if (NON_CHAT_ID_KEYWORDS.some((keyword) => id.includes(keyword))) return false;
  // Missing token limits fail the floor: we cannot verify the model fits
  // the app's payloads, and guessing is how dead defaults happen.
  if ((model.inputTokenLimit ?? 0) < floor.minInputTokens) return false;
  if ((model.outputTokenLimit ?? 0) < floor.minOutputTokens) return false;
  return true;
}

/**
 * Every eligible model, sorted cheapest-sufficient first under the policy
 * in the file header. This is also the picker order: negotiated, never
 * baked in.
 */
export function eligibleModels(
  models: GeminiModelInfo[],
  floor: CapabilityFloor
): GeminiModelInfo[] {
  return models
    .filter((m) => isEligible(m, floor))
    .sort((a, b) => {
      const byTier = tierRank(a.id) - tierRank(b.id);
      if (byTier !== 0) return byTier;
      const byStability = stabilityRank(a.id) - stabilityRank(b.id);
      if (byStability !== 0) return byStability;
      const byHint = modalityHintRank(a, floor) - modalityHintRank(b, floor);
      if (byHint !== 0) return byHint;
      const byVersion = versionRank(b.id) - versionRank(a.id);
      if (byVersion !== 0) return byVersion;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
}

/**
 * Pick the cheapest sufficient model, or fail loudly. There is no
 * fallback name to fall back to — that is the point.
 */
export function selectModel(
  models: GeminiModelInfo[],
  floor: CapabilityFloor,
  pinHint: string
): NegotiationResult["model"] {
  const candidates = eligibleModels(models, floor);
  if (candidates.length === 0) {
    throw new Error(
      `No advertised Gemini model clears the capability floor for ${floor.purpose} ` +
        `(generateContent, input >= ${floor.minInputTokens} tokens, ` +
        `output >= ${floor.minOutputTokens} tokens, general-purpose chat). ` +
        `To override, ${pinHint}.`
    );
  }
  return candidates[0];
}

/** Fetch the full advertised model list, following pagination. */
export async function fetchModels(
  apiKey: string,
  fetchFn: typeof fetch = fetch
): Promise<GeminiModelInfo[]> {
  const all: GeminiModelInfo[] = [];
  let pageToken: string | undefined;
  do {
    const url = new URL(MODELS_LIST_URL);
    url.searchParams.set("pageSize", "1000");
    url.searchParams.set("key", apiKey);
    if (pageToken) url.searchParams.set("pageToken", pageToken);
    const response = await fetchFn(url.toString());
    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      throw new Error(
        `Gemini models list failed [${response.status}]: ${errText.slice(0, 300)}`
      );
    }
    const payload = (await response.json()) as { nextPageToken?: unknown };
    all.push(...parseModelsList(payload));
    pageToken =
      typeof payload.nextPageToken === "string" && payload.nextPageToken
        ? payload.nextPageToken
        : undefined;
  } while (pageToken);
  return all;
}

interface ModelsCache {
  fetchedAt: number;
  models: GeminiModelInfo[];
}

/** Read the disk cache; null when absent, unreadable, or malformed. */
function readCache(cacheFile: string): ModelsCache | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(cacheFile, "utf-8")) as ModelsCache;
    if (typeof parsed.fetchedAt !== "number" || !Array.isArray(parsed.models)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/** Persist the advertised list. Cache write failures are non-fatal: the
 * negotiation already succeeded, we just pay the round-trip next time. */
function writeCache(cacheFile: string, models: GeminiModelInfo[], now: number): void {
  try {
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    fs.writeFileSync(
      cacheFile,
      JSON.stringify({ fetchedAt: now, models } satisfies ModelsCache),
      "utf-8"
    );
  } catch {
    // Deliberately ignored; see docstring.
  }
}

/**
 * Negotiate the model to use: fresh cache if we have one, else the live
 * list, else (with a warning) a stale cache, else a loud failure naming
 * the pin override. Never returns an invented name.
 */
export async function negotiateModel(
  options: NegotiateOptions
): Promise<NegotiationResult> {
  const ttl = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const now = (options.now ?? Date.now)();
  const warn = options.warn ?? ((message: string) => console.error(message));
  const cached = readCache(options.cacheFile);

  const finish = (
    models: GeminiModelInfo[],
    source: NegotiationSource
  ): NegotiationResult => {
    const candidates = eligibleModels(models, options.floor);
    return {
      model: selectModel(models, options.floor, options.pinHint),
      candidates,
      source,
    };
  };

  if (cached && now - cached.fetchedAt < ttl) {
    return finish(cached.models, "cache");
  }

  try {
    const models = await fetchModels(options.apiKey, options.fetchFn ?? fetch);
    writeCache(options.cacheFile, models, now);
    return finish(models, "network");
  } catch (err) {
    if (cached) {
      warn(
        `warning: Gemini models list unreachable (${(err as Error).message}); ` +
          `using cached model list from ${new Date(cached.fetchedAt).toISOString()}.`
      );
      return finish(cached.models, "stale-cache");
    }
    throw new Error(
      `Could not negotiate a Gemini model for ${options.floor.purpose}: ` +
        `${(err as Error).message}. No cached model list exists yet. ` +
        `Check network/API key, or pin a model explicitly: ${options.pinHint}.`
    );
  }
}
