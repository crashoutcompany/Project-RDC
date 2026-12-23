import fs from "fs";
import os from "os";
import path from "path";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { OcrRecord } from "../types";
import { pickBestFrame } from "./dedup";

let dir: string;
let sharpImg: string;
let flatImg: string;

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "dedup-"));
  sharpImg = path.join(dir, "sharp.png");
  flatImg = path.join(dir, "flat.png");
  // A checkerboard has strong edges; a flat grey has none.
  const size = 64;
  const checker = Buffer.alloc(size * size);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) checker[y * size + x] = (x + y) % 2 ? 255 : 0;
  await sharp(checker, { raw: { width: size, height: size, channels: 1 } }).png().toFile(sharpImg);
  await sharp({ create: { width: size, height: size, channels: 3, background: "#808080" } }).png().toFile(flatImg);
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const frame = (t: number, probability?: number, filePath = flatImg): OcrRecord => ({
  frameId: t,
  filePath,
  timestampSec: t,
  text: [],
  matchedKeywords: [],
  ...(probability === undefined ? {} : { probability }),
});

describe("pickBestFrame", () => {
  it("keeps the earliest frame when every frame is about as confident", async () => {
    const run = [frame(1, 0.984), frame(2, 0.991), frame(3, 0.988)];
    expect((await pickBestFrame(run)).timestampSec).toBe(1);
  });

  it("skips a scoreboard still fading in (RL 2 match 16)", async () => {
    const run = [frame(6714.8, 0.962), frame(6719.5, 0.987)];
    expect((await pickBestFrame(run)).timestampSec).toBe(6719.5);
  });

  it("ignores a low-confidence tail, so the earliest full roster still wins", async () => {
    const run = [frame(1, 0.988), frame(2, 0.992), frame(3, 0.893), frame(4, 0.88)];
    expect((await pickBestFrame(run)).timestampSec).toBe(1);
  });

  it("without probabilities (OCR), takes the second frame only when the first is clearly blurrier", async () => {
    expect((await pickBestFrame([frame(1, undefined, flatImg), frame(2, undefined, sharpImg)])).timestampSec).toBe(2);
    expect((await pickBestFrame([frame(1, undefined, sharpImg), frame(2, undefined, flatImg)])).timestampSec).toBe(1);
  });
});
