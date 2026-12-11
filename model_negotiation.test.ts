/**
 * Tests for runtime model negotiation. All model ids here are synthetic
 * fixtures — the point of the module is that no real model name is baked
 * into the code, and the tests keep it that way.
 */
import { describe, expect, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  eligibleModels,
  fetchModels,
  negotiateModel,
  parseModelsList,
  selectModel,
  type CapabilityFloor,
  type GeminiModelInfo,
} from "./model_negotiation";

const FLOOR: CapabilityFloor = {
  minInputTokens: 65536,
  minOutputTokens: 2048,
  modalityHint: "audio",
  purpose: "the test operator",
};
const PIN_HINT = "set TEST_MODEL=<model-id>";

function model(overrides: Partial<GeminiModelInfo> & { id: string }): GeminiModelInfo {
  return {
    displayName: overrides.id,
    description: "A multimodal chat model.",
    inputTokenLimit: 1_000_000,
    outputTokenLimit: 8192,
    supportedGenerationMethods: ["generateContent", "countTokens"],
    ...overrides,
  };
}

describe("parseModelsList", () => {
  test("strips the models/ prefix and keeps advertised metadata", () => {
    const parsed = parseModelsList({
      models: [
        {
          name: "models/acme-2.0-flash",
          displayName: "Acme 2.0 Flash",
          description: "Fast.",
          inputTokenLimit: 1048576,
          outputTokenLimit: 8192,
          supportedGenerationMethods: ["generateContent"],
        },
      ],
    });
    expect(parsed).toEqual([
      {
        id: "acme-2.0-flash",
        displayName: "Acme 2.0 Flash",
        description: "Fast.",
        inputTokenLimit: 1048576,
        outputTokenLimit: 8192,
        supportedGenerationMethods: ["generateContent"],
      },
    ]);
  });

  test("skips non-models resources and tolerates malformed payloads", () => {
    expect(parseModelsList({ models: [{ name: "tunedModels/abc" }] })).toEqual([]);
    expect(parseModelsList({})).toEqual([]);
    expect(parseModelsList(null)).toEqual([]);
  });
});

describe("eligibleModels / selectModel", () => {
  test("requires generateContent", () => {
    const models = [
      model({ id: "acme-2.0-flash-lite", supportedGenerationMethods: ["embedContent"] }),
      model({ id: "acme-2.0-flash" }),
    ];
    expect(eligibleModels(models, FLOOR).map((m) => m.id)).toEqual(["acme-2.0-flash"]);
  });

  test("excludes specialist non-chat families even with generateContent", () => {
    const specialists = [
      "acme-2.0-flash-image",
      "acme-2.0-flash-preview-tts",
      "acme-live-2.0-flash",
      "acme-2.0-flash-native-audio",
      "acme-embedding-001",
      "imagen-9.0-generate",
      "veo-9.0-generate",
      "acme-robotics-er-1.0",
      "acme-2.0-computer-use-preview",
      "deep-research-pro-1.0",
    ].map((id) => model({ id }));
    const chat = model({ id: "acme-2.0-flash" });
    expect(eligibleModels([...specialists, chat], FLOOR).map((m) => m.id)).toEqual([
      "acme-2.0-flash",
    ]);
  });

  test("enforces the token capability floor, missing limits included", () => {
    const models = [
      model({ id: "acme-2.0-flash-lite", inputTokenLimit: 8192 }),
      model({ id: "acme-2.1-flash-lite", outputTokenLimit: 512 }),
      model({ id: "acme-2.2-flash-lite", inputTokenLimit: undefined }),
      model({ id: "acme-2.0-flash" }),
    ];
    expect(selectModel(models, FLOOR, PIN_HINT).id).toBe("acme-2.0-flash");
  });

  test("picks cheapest tier first: lite < flash < unmarked < pro", () => {
    const models = [
      model({ id: "acme-9.0-pro" }),
      model({ id: "acme-9.0" }),
      model({ id: "acme-9.0-flash" }),
      model({ id: "acme-1.0-flash-lite" }),
    ];
    expect(eligibleModels(models, FLOOR).map((m) => m.id)).toEqual([
      "acme-1.0-flash-lite",
      "acme-9.0-flash",
      "acme-9.0",
      "acme-9.0-pro",
    ]);
  });

  test("within a tier: stable before preview, newer version before older", () => {
    const models = [
      model({ id: "acme-9.0-flash-preview" }),
      model({ id: "acme-2.0-flash" }),
      model({ id: "acme-3.2-flash" }),
      model({ id: "acme-flash-latest" }),
    ];
    expect(eligibleModels(models, FLOOR).map((m) => m.id)).toEqual([
      "acme-3.2-flash",
      "acme-2.0-flash",
      "acme-9.0-flash-preview",
      "acme-flash-latest",
    ]);
  });

  test("modality hint breaks within-tier ties before version", () => {
    const models = [
      model({ id: "acme-9.0-flash", description: "A text chat model." }),
      model({ id: "acme-2.0-flash", description: "Understands audio input." }),
    ];
    expect(selectModel(models, FLOOR, PIN_HINT).id).toBe("acme-2.0-flash");
  });

  test("selection is deterministic regardless of list order", () => {
    const models = [
      model({ id: "acme-2.0-flash-b" }),
      model({ id: "acme-2.0-flash-a" }),
      model({ id: "acme-2.0-flash-lite" }),
    ];
    const forward = eligibleModels(models, FLOOR).map((m) => m.id);
    const reversed = eligibleModels([...models].reverse(), FLOOR).map((m) => m.id);
    expect(forward).toEqual(reversed);
    expect(forward[0]).toBe("acme-2.0-flash-lite");
  });

  test("no eligible model fails loudly and names the pin, no fallback name", () => {
    expect(() => selectModel([model({ id: "acme-embedding-001" })], FLOOR, PIN_HINT)).toThrow(
      /No advertised Gemini model clears the capability floor.*TEST_MODEL/
    );
  });
});

describe("fetchModels", () => {
  test("follows pagination", async () => {
    const pages = [
      { models: [{ name: "models/acme-2.0-flash-lite" }], nextPageToken: "p2" },
      { models: [{ name: "models/acme-2.0-flash" }] },
    ];
    let call = 0;
    const fetchFn = (async () =>
      new Response(JSON.stringify(pages[call++]), { status: 200 })) as typeof fetch;
    const models = await fetchModels("test-key", fetchFn);
    expect(models.map((m) => m.id)).toEqual(["acme-2.0-flash-lite", "acme-2.0-flash"]);
    expect(call).toBe(2);
  });

  test("non-200 is a clear error", async () => {
    const fetchFn = (async () =>
      new Response("nope", { status: 403 })) as typeof fetch;
    await expect(fetchModels("test-key", fetchFn)).rejects.toThrow(/\[403\]/);
  });
});

describe("negotiateModel caching", () => {
  function tempCacheFile(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "model-negotiation-"));
    return path.join(dir, "models-cache.json");
  }

  const listPayload = {
    models: [
      {
        name: "models/acme-2.0-flash",
        displayName: "Acme Flash",
        description: "Multimodal.",
        inputTokenLimit: 1_000_000,
        outputTokenLimit: 8192,
        supportedGenerationMethods: ["generateContent"],
      },
      {
        name: "models/acme-2.0-flash-lite",
        displayName: "Acme Flash-Lite",
        description: "Multimodal.",
        inputTokenLimit: 1_000_000,
        outputTokenLimit: 8192,
        supportedGenerationMethods: ["generateContent"],
      },
    ],
  };

  test("network result is cached; fresh cache skips the network", async () => {
    const cacheFile = tempCacheFile();
    let calls = 0;
    const fetchFn = (async () => {
      calls++;
      return new Response(JSON.stringify(listPayload), { status: 200 });
    }) as typeof fetch;
    const base = { apiKey: "k", floor: FLOOR, cacheFile, fetchFn, pinHint: PIN_HINT };

    const first = await negotiateModel({ ...base, now: () => 1_000_000 });
    expect(first.source).toBe("network");
    expect(first.model.id).toBe("acme-2.0-flash-lite");
    expect(first.candidates.map((m) => m.id)).toEqual([
      "acme-2.0-flash-lite",
      "acme-2.0-flash",
    ]);

    const second = await negotiateModel({ ...base, now: () => 1_000_000 + 60_000 });
    expect(second.source).toBe("cache");
    expect(second.model.id).toBe("acme-2.0-flash-lite");
    expect(calls).toBe(1);
  });

  test("stale cache is used with a warning when the network fails", async () => {
    const cacheFile = tempCacheFile();
    const okFetch = (async () =>
      new Response(JSON.stringify(listPayload), { status: 200 })) as typeof fetch;
    await negotiateModel({
      apiKey: "k", floor: FLOOR, cacheFile, fetchFn: okFetch,
      pinHint: PIN_HINT, now: () => 1_000_000,
    });

    const warnings: string[] = [];
    const deadFetch = (async () => {
      throw new Error("network down");
    }) as typeof fetch;
    const result = await negotiateModel({
      apiKey: "k", floor: FLOOR, cacheFile, fetchFn: deadFetch,
      pinHint: PIN_HINT, now: () => 1_000_000 + 48 * 60 * 60 * 1000,
      warn: (m) => warnings.push(m),
    });
    expect(result.source).toBe("stale-cache");
    expect(result.model.id).toBe("acme-2.0-flash-lite");
    expect(warnings.join(" ")).toMatch(/cached model list/);
  });

  test("no cache and no network fails clearly, naming the pin", async () => {
    const deadFetch = (async () => {
      throw new Error("network down");
    }) as typeof fetch;
    await expect(
      negotiateModel({
        apiKey: "k", floor: FLOOR, cacheFile: tempCacheFile(),
        fetchFn: deadFetch, pinHint: PIN_HINT,
      })
    ).rejects.toThrow(/Could not negotiate a Gemini model.*TEST_MODEL/);
  });
});
