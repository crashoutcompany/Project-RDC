import fs from "fs";
import { createGoogleGenerativeAI, type GoogleProvider } from "@ai-sdk/google";
import { experimental_decide as decide, Experimental_DecisionRefusalError } from "ai";
import { classificationOf, withRetry } from "@/lib/vision/api-errors";
import type { FrameRecord } from "../types";

export const DECISIONS_MODEL = "gemini-decision-2";

/** A Gemini Decisions model, as built by `createDecisionsModel`. */
export type DecisionsModel = ReturnType<GoogleProvider["decisionModel"]>;

/** Reads `GOOGLE_GENERATIVE_AI_API_KEY` from the environment on the first request. */
export function createDecisionsModel(): DecisionsModel {
  return createGoogleGenerativeAI().decisionModel(DECISIONS_MODEL);
}

export interface PredicateQuestion {
  name: string;
  instructions: string;
}

/**
 * Gemini rejects a prompt it won't look at (safety block) with a 400 and one of
 * these codes. That says nothing about the key, quota or request shape, so it
 * counts as "no answer for this frame", not as a reason to stop the run.
 */
const BLOCKED_PROMPT = /\b(safety|image_safety|prohibited_content|blocklist|content_blocked)\b/i;

/**
 * One Decisions call, one or more yes/no questions about the same image.
 * Each answer is the probability the question is true, or null if Gemini
 * refused or blocked the image.
 */
export async function askPredicates(
  model: DecisionsModel,
  imageBase64: string,
  questions: PredicateQuestion[],
): Promise<{ probabilities: Record<string, number | null>; inputTokens: number; outputTokens: number }> {
  try {
    const decision = await withRetry(() =>
      decide({
        model,
        state: [{ type: "file", mediaType: "image/jpeg", data: imageBase64 }],
        questions: Object.fromEntries(
          questions.map((q) => [q.name, { type: "boolean" as const, instructions: q.instructions }]),
        ),
        // withRetry owns retries, so the SDK's own (default 2) don't multiply them.
        maxRetries: 0,
      }),
    );
    const probabilities: Record<string, number | null> = {};
    for (const q of questions) probabilities[q.name] = decision.answers[q.name].probability;
    return {
      probabilities,
      inputTokens: decision.usage.inputTokens ?? 0,
      outputTokens: decision.usage.outputTokens ?? 0,
    };
  } catch (err) {
    if (!isRefusal(err)) throw err;
    return {
      probabilities: Object.fromEntries(questions.map((q) => [q.name, null])),
      inputTokens: 0,
      outputTokens: 0,
    };
  }
}

function isRefusal(err: unknown): boolean {
  if (Experimental_DecisionRefusalError.isInstance(err)) return true;
  const e = err as { statusCode?: number; responseBody?: string } | null;
  return e?.statusCode === 400 && BLOCKED_PROMPT.test(e.responseBody ?? "");
}
/** $ per 1M input tokens. Decisions generates no text, so output tokens are always 0 and aren't billed. */
export const DECISIONS_INPUT_PER_M = 0.1;

/** Probability at which a frame counts as a scoreboard (13/13, 0 false positives in the benchmark). */
export const DECISIONS_THRESHOLD = 0.5;
/** Consecutive frames that fail even after retries before the finder gives up on Decisions. */
const MAX_CONSECUTIVE_FAILURES = 3;

export interface FrameVerdict {
  /**
   * Model that gave the answer. Verdicts from any other model (or from before
   * this field existed, i.e. OpenAI's) are never reused, since probabilities
   * aren't comparable across models.
   */
  model: string;
  frameId: number;
  startedAt: string;
  timestampSec: number;
  probability: number | null;
  latencyMs: number;
  inputTokens: number | null;
  outputTokens: number | null;
  error: string | null;
}

export interface DecisionsRun {
  verdicts: FrameVerdict[];
  /** Frames with no usable answer (failed, refused, or never asked after giving up). */
  unanswered: FrameRecord[];
  /** Why Decisions stopped early, if it did. */
  abortReason: string | null;
}

/**
 * Asks Decisions "is this frame the scoreboard?" for every frame, `concurrency`
 * at a time. Rate limits and server errors are retried with backoff. A fatal
 * error (bad key, exhausted quota) or a run of consecutive failures stops the
 * run; the frames left unanswered are returned so the caller can hand them to
 * another finder.
 *
 * Verdicts append to `logPath`, so an interrupted run resumes and only frames
 * without an answer from `DECISIONS_MODEL` are asked again. Rows from another
 * model are skipped on load, so switching models re-asks every frame.
 */
export async function decideFrames(
  frames: FrameRecord[],
  question: string,
  opts: { logPath: string; concurrency: number; model?: DecisionsModel },
): Promise<DecisionsRun> {
  const done = new Map<number, FrameVerdict>();
  if (fs.existsSync(opts.logPath))
    for (const line of fs.readFileSync(opts.logPath, "utf8").split("\n").filter(Boolean)) {
      const v = JSON.parse(line) as FrameVerdict;
      if (v.model === DECISIONS_MODEL) done.set(v.frameId, v);
    }
  const todo = frames.filter((f) => !answered(done.get(f.frameId)));
  const model = opts.model ?? createDecisionsModel();
  const log = fs.openSync(opts.logPath, "a");
  let next = 0;
  let finished = 0;
  let consecutiveFailures = 0;
  let abortReason: string | null = null;

  const worker = async () => {
    while (next < todo.length && !abortReason) {
      const frame = todo[next++];
      const image = fs.readFileSync(frame.filePath).toString("base64");
      const startedAt = new Date().toISOString();
      const t0 = performance.now();
      let verdict: FrameVerdict;
      try {
        const decision = await askPredicates(model, image, [
          { name: "is_scoreboard", instructions: question },
        ]);
        const probability = decision.probabilities.is_scoreboard;
        verdict = {
          model: DECISIONS_MODEL,
          frameId: frame.frameId,
          startedAt,
          timestampSec: frame.timestampSec,
          probability,
          latencyMs: Math.round(performance.now() - t0),
          inputTokens: decision.inputTokens,
          outputTokens: decision.outputTokens,
          error: probability === null ? "refusal" : null,
        };
        consecutiveFailures = 0;
      } catch (err) {
        const classified = classificationOf(err);
        verdict = {
          model: DECISIONS_MODEL,
          frameId: frame.frameId,
          startedAt,
          timestampSec: frame.timestampSec,
          probability: null,
          latencyMs: Math.round(performance.now() - t0),
          inputTokens: null,
          outputTokens: null,
          error: classified.reason,
        };
        if (classified.kind === "fatal") abortReason = classified.reason;
        else if (++consecutiveFailures >= MAX_CONSECUTIVE_FAILURES)
          abortReason = `${consecutiveFailures} frames in a row failed (last: ${classified.reason})`;
      }
      done.set(frame.frameId, verdict);
      fs.writeSync(log, JSON.stringify(verdict) + "\n");
      if (++finished % 100 === 0 || finished === todo.length)
        console.log(`[decisions] ${finished}/${todo.length}`);
    }
  };

  try {
    await Promise.all(Array.from({ length: opts.concurrency }, worker));
  } finally {
    fs.closeSync(log);
  }
  return {
    verdicts: frames.flatMap((f) => (done.has(f.frameId) ? [done.get(f.frameId)!] : [])),
    unanswered: frames.filter((f) => !answered(done.get(f.frameId))),
    abortReason,
  };
}

function answered(v: FrameVerdict | undefined): boolean {
  return v !== undefined && v.error === null && v.probability !== null;
}
