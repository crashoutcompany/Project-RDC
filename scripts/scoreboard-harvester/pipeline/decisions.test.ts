import fs from "fs";
import os from "os";
import path from "path";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FrameRecord } from "../types";
import { askPredicates, decideFrames, DECISIONS_MODEL, type DecisionsModel, type FrameVerdict } from "./decisions";

vi.mock("@/lib/vision/api-errors", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/vision/api-errors")>()),
  // No backoff sleeps here; the retry policy is covered by its own tests.
  withRetry: async <T>(fn: () => Promise<T>) => fn(),
}));

let dir: string;
let frames: FrameRecord[];

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "decisions-"));
  frames = Array.from({ length: 6 }, (_, i) => {
    const filePath = path.join(dir, `${i + 1}.jpg`);
    fs.writeFileSync(filePath, "jpeg");
    return { frameId: i + 1, filePath, timestampSec: i * 5 };
  });
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

type Reply = { noul: number; inputTokens?: number } | { status: number; error?: Record<string, unknown> };
type Fetch = ReturnType<typeof vi.fn<(url: string, init: { body: string }) => Promise<Response>>>;

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** The real AI SDK and Google provider, with only the HTTP call to Gemini replaced. */
function modelFrom(reply: (callNo: number) => Reply): { model: DecisionsModel; fetch: Fetch } {
  let n = 0;
  const fetch: Fetch = vi.fn(async (_url, init) => {
    const r = reply(++n);
    if ("status" in r)
      return json(r.status, { error: { code: r.status, message: "failed", status: "UNKNOWN", ...r.error } });
    const id = Object.keys(JSON.parse(init.body).questions)[0];
    return json(200, {
      answers: { [id]: { type: "noul", noul: r.noul, confidence: Math.max(r.noul, 1 - r.noul) } },
      usage: { total_input_tokens: r.inputTokens ?? 100, total_output_tokens: 0, total_tokens: r.inputTokens ?? 100 },
    });
  });
  const google = createGoogleGenerativeAI({ apiKey: "test-key", fetch: fetch as unknown as typeof globalThis.fetch });
  return { model: google.decisionModel(DECISIONS_MODEL), fetch };
}

const readLog = (name: string) =>
  fs
    .readFileSync(path.join(dir, name), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as FrameVerdict);

const run = (model: DecisionsModel, logName = "log.jsonl") =>
  decideFrames(frames, "scoreboard?", { logPath: path.join(dir, logName), concurrency: 1, model });

describe("askPredicates", () => {
  it("sends a noul question for the image to gemini-decision-2 and reads the probability and tokens", async () => {
    const { model, fetch } = modelFrom(() => ({ noul: 0.83, inputTokens: 321 }));
    const out = await askPredicates(model, "QUJD", [{ name: "is_scoreboard", instructions: "scoreboard?" }]);

    expect(out).toEqual({ probabilities: { is_scoreboard: 0.83 }, inputTokens: 321, outputTokens: 0 });
    const [url, init] = fetch.mock.calls[0];
    expect(url).toMatch(/\/decisions$/);
    expect(JSON.parse(init.body)).toEqual({
      model: "gemini-decision-2",
      input: [{ type: "image", mime_type: "image/jpeg", data: "QUJD" }],
      questions: { is_scoreboard: { type: "noul", instructions: "scoreboard?" } },
    });
  });

  it("returns no probability (not an error) when Gemini blocks the image", async () => {
    const { model } = modelFrom(() => ({
      status: 400,
      error: { status: "INVALID_ARGUMENT", message: "blocked", details: [{ code: "image_safety" }] },
    }));
    const out = await askPredicates(model, "QUJD", [{ name: "a", instructions: "a?" }]);
    expect(out.probabilities).toEqual({ a: null });
  });

  it("still throws on an ordinary 400", async () => {
    const { model } = modelFrom(() => ({ status: 400, error: { status: "INVALID_ARGUMENT" } }));
    await expect(askPredicates(model, "QUJD", [{ name: "a", instructions: "a?" }])).rejects.toMatchObject({
      statusCode: 400,
    });
  });

  it("doesn't retry inside the SDK, so withRetry is the only retry layer", async () => {
    const { model, fetch } = modelFrom(() => ({ status: 503, error: { status: "UNAVAILABLE" } }));
    await expect(askPredicates(model, "QUJD", [{ name: "a", instructions: "a?" }])).rejects.toBeDefined();
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe("decideFrames", () => {
  it("answers every frame and logs the model with each verdict", async () => {
    const { model } = modelFrom((n) => ({ noul: n === 3 ? 0.9 : 0.1 }));
    const result = await run(model);
    expect(result.abortReason).toBeNull();
    expect(result.unanswered).toEqual([]);
    expect(result.verdicts.map((v) => v.probability)).toEqual([0.1, 0.1, 0.9, 0.1, 0.1, 0.1]);
    expect(readLog("log.jsonl").every((v) => v.model === "gemini-decision-2")).toBe(true);
  });

  it("stops on a fatal error and hands back the frames it didn't answer", async () => {
    const { model } = modelFrom((n) =>
      n === 3
        ? { status: 429, error: { status: "RESOURCE_EXHAUSTED", message: "Quota exceeded for GenerateRequestsPerDayPerProjectPerModel" } }
        : { noul: 0.1 },
    );
    const result = await run(model);
    expect(result.abortReason).toBe("quota exhausted (429)");
    expect(result.unanswered.map((f) => f.frameId)).toEqual([3, 4, 5, 6]);
  });

  it("stops on a bad key", async () => {
    const { model } = modelFrom(() => ({ status: 403, error: { status: "PERMISSION_DENIED" } }));
    const result = await run(model);
    expect(result.abortReason).toBe("not authorized (403)");
    expect(result.unanswered).toHaveLength(frames.length);
  });

  it("leaves a blocked frame unanswered without stopping the run", async () => {
    const { model } = modelFrom((n) =>
      n === 2 ? { status: 400, error: { status: "INVALID_ARGUMENT", details: [{ code: "image_safety" }] } } : { noul: 0.1 },
    );
    const result = await run(model);
    expect(result.abortReason).toBeNull();
    expect(result.unanswered.map((f) => f.frameId)).toEqual([2]);
    expect(result.verdicts.find((v) => v.frameId === 2)?.error).toBe("refusal");
  });

  it("resumes from its log, asking only unanswered frames", async () => {
    await run(modelFrom((n) => (n === 2 ? { status: 401, error: { status: "UNAUTHENTICATED" } } : { noul: 0.1 })).model);
    const { model, fetch } = modelFrom(() => ({ noul: 0.2 }));
    const result = await run(model);
    expect(fetch).toHaveBeenCalledTimes(5);
    expect(result.unanswered).toEqual([]);
  });

  it("re-asks frames answered by another model instead of reusing them", async () => {
    const stale = (extra: object) =>
      frames.map((f) => JSON.stringify({ frameId: f.frameId, probability: 0.99, error: null, ...extra })).join("\n") + "\n";
    // Old OpenAI rows had no `model`; also guard against any other model's rows.
    fs.writeFileSync(path.join(dir, "old.jsonl"), stale({}));
    fs.writeFileSync(path.join(dir, "other.jsonl"), stale({ model: "gpt-6-luna" }));

    for (const log of ["old.jsonl", "other.jsonl"]) {
      const { model, fetch } = modelFrom(() => ({ noul: 0.1 }));
      const result = await run(model, log);
      expect(fetch).toHaveBeenCalledTimes(frames.length);
      expect(result.verdicts.map((v) => v.probability)).toEqual(Array(frames.length).fill(0.1));
    }
  });

  it("counts consecutive failures per run, so a failing run doesn't stop a concurrent one", async () => {
    const failing = modelFrom(() => ({ status: 500, error: { status: "INTERNAL" } }));
    const healthy = modelFrom(() => ({ noul: 0.1 }));

    const [failed, ok] = await Promise.all([run(failing.model, "failing.jsonl"), run(healthy.model, "healthy.jsonl")]);

    expect(failed.abortReason).toMatch(/^3 frames in a row failed/);
    expect(ok.abortReason).toBeNull();
    expect(ok.unanswered).toEqual([]);
    expect(healthy.fetch).toHaveBeenCalledTimes(frames.length);
  });
});
