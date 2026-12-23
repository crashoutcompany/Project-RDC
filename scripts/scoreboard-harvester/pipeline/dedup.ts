import fs from "fs";
import path from "path";
import sharp from "sharp";
import { OcrRecord, MatchManifest } from "../types";
import { fmtTime } from "../utils";

/**
 * Clusters consecutive confirmed OCR records into runs and emits one PNG per
 * run. Within each run we keep the earliest clean frame (see `pickBestFrame`).
 *
 * Game-agnostic: callers (index.ts) supply `gapSec` from the active
 * GameProfile so per-game scoreboard durations can vary.
 *
 * @param args.confirmed - OCR-confirmed scoreboard frames, sorted by time.
 * @param args.outDir - Where to save the match PNGs.
 * @param args.gapSec - Max timestamp gap (seconds) within a single run.
 * @returns One manifest entry per detected match.
 */
export async function dedupAndSave(args: {
  confirmed: OcrRecord[];
  outDir: string;
  gapSec: number;
}): Promise<MatchManifest[]> {
  const { confirmed, outDir, gapSec } = args;
  if (confirmed.length === 0) return [];

  const runs = clusterConsecutive(confirmed, gapSec);
  console.log(
    `[dedup] ${confirmed.length} confirmed → ${runs.length} runs (gap=${gapSec}s)`,
  );

  fs.mkdirSync(outDir, { recursive: true });

  const manifests: MatchManifest[] = [];
  for (let i = 0; i < runs.length; i++) {
    const run = runs[i];
    const best = await pickBestFrame(run);

    const allKeywords = Array.from(
      new Set(run.flatMap((r) => r.matchedKeywords)),
    );

    const matchNo = String(i + 1).padStart(2, "0");
    const fileName = `match-${matchNo}_t=${fmtTime(best.timestampSec)}.png`;
    const destPath = path.join(outDir, fileName);

    await sharp(best.filePath).png().toFile(destPath);

    manifests.push({
      match: i + 1,
      timestampSec: best.timestampSec,
      timestampStr: fmtTime(best.timestampSec).replace(/-/g, ":"),
      runLengthFrames: run.length,
      imagePath: fileName,
      ocrKeywords: allKeywords,
      analysis: best.preread?.analysis ?? null,
      ...(best.preread
        ? { reader: { id: best.preread.readerId, fallbacks: best.preread.fallbacks } }
        : {}),
    });
  }

  return manifests;
}

/**
 * Groups records into runs where consecutive timestamps are within `gapSec`
 * of each other.
 *
 * @param records - OCR records sorted by timestamp.
 * @param gapSec - Max gap (seconds) inside a single run.
 * @returns Array of runs (each run is an array of records).
 */
function clusterConsecutive(
  records: OcrRecord[],
  gapSec: number,
): OcrRecord[][] {
  const runs: OcrRecord[][] = [];
  let current: OcrRecord[] = [];
  let lastSec = -Infinity;
  for (const rec of records) {
    if (rec.timestampSec - lastSec > gapSec && current.length > 0) {
      runs.push(current);
      current = [];
    }
    current.push(rec);
    lastSec = rec.timestampSec;
  }
  if (current.length > 0) runs.push(current);
  return runs;
}

/**
 * How far below the run's most confident frame a frame may score and still be
 * kept. Measured on gemini-decision-2 over RL 1/2/13/33 (63 runs): clean
 * scoreboards scored 0.984–0.994 and sat at most 0.007 under their run's best;
 * the one half-faded-in scoreboard scored 0.962, 0.025 under. Recheck if the
 * Decisions model changes.
 */
export const FADE_MARGIN = 0.015;

/**
 * From a single run, picks the earliest clean frame. Players who leave during
 * the post-match countdown vanish from the scoreboard, so later frames can be
 * missing rows (seen on RL session 13: 6 rows at the first frame, 3 by the
 * middle of the run), which is why the earliest frame wins by default.
 *
 * The first frame can catch the scoreboard still fading in over gameplay, and
 * the finder may still call it a scoreboard (RL 2 match 16: p=0.96 for the
 * fade, 0.99 five seconds later). With Decisions probabilities, a fade shows
 * up as a frame clearly less confident than the run's best, so we take the
 * earliest frame within `FADE_MARGIN` of the best. Without them (OCR), the
 * second frame is taken only when the first is clearly blurrier.
 */
export async function pickBestFrame(run: OcrRecord[]): Promise<OcrRecord> {
  if (run.length < 2) return run[0];
  if (run.every((r) => r.probability !== undefined)) {
    const best = Math.max(...run.map((r) => r.probability!));
    return run.find((r) => r.probability! >= best - FADE_MARGIN)!;
  }
  const [first, second] = await Promise.all(
    run.slice(0, 2).map((rec) => sharpnessScore(rec.filePath)),
  );
  return first >= second * 0.7 ? run[0] : run[1];
}

/**
 * Computes variance-of-laplacian as a proxy for image sharpness. Higher is
 * sharper. Used to break ties among frames in the same run.
 *
 * @param imagePath - Image to score.
 * @returns Standard deviation of the Laplacian response.
 */
async function sharpnessScore(imagePath: string): Promise<number> {
  const stats = await sharp(imagePath)
    .grayscale()
    .resize(640)
    .convolve({
      width: 3,
      height: 3,
      kernel: [0, 1, 0, 1, -4, 1, 0, 1, 0],
    })
    .stats();
  return stats.channels[0]?.stdev ?? 0;
}
