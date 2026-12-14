// Fetch this job's payload from the app, render it with ffmpeg, hand the file back.
//
// First pass, deliberately small: images scaled and padded onto a 1080x1920
// canvas, one per beat, with the product title and price drawn on. No template
// engine, no browser. It exists to prove the path from a payload to a real mp4.
//
// Nothing secret lives here. Both URLs are minted by the app for one job.

import { execFile } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

const payloadUrl = process.env.PAYLOAD_URL;
const outputUrl = process.env.OUTPUT_URL;
if (!payloadUrl) {
  console.error("PAYLOAD_URL is required");
  process.exit(1);
}

const spec = await (await fetch(payloadUrl)).json();
const images = (spec.images || []).slice(0, 6);
if (images.length === 0) {
  console.error("payload has no images");
  process.exit(1);
}

const dir = await mkdtemp(join(tmpdir(), "shaewoo-"));
const local = [];
for (const [i, url] of images.entries()) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`image ${i} answered ${res.status}`);
  const path = join(dir, `image-${i}.jpg`);
  await writeFile(path, Buffer.from(await res.arrayBuffer()));
  local.push(path);
}

const W = 1080;
const H = 1920;
const PER_IMAGE = 1.2;
const BG = "0xF3F0E7";
const INK = "0x141A10";

// drawtext takes its own escaping: a quote in a product title must not end the
// filter argument.
const escape = (text) => String(text).replace(/\\/g, "\\\\").replace(/'/g, "\u2019").replace(/:/g, "\\:");

const inputs = local.flatMap((path) => ["-loop", "1", "-t", String(PER_IMAGE), "-i", path]);
const parts = local.map(
  (_, i) =>
    `[${i}:v]scale=${W}:${H}:force_original_aspect_ratio=decrease,` +
    `pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=${BG},setsar=1,fps=30[a${i}]`,
);
const concat = local.map((_, i) => `[a${i}]`).join("") + `concat=n=${local.length}:v=1:a=0[v]`;
const captions =
  `[v]drawtext=text='${escape(spec.title || "Product")}':fontcolor=${INK}:fontsize=64:` +
  `x=(w-text_w)/2:y=h-260:box=1:boxcolor=${BG}@0.85:boxborderw=24` +
  (spec.price
    ? `,drawtext=text='${escape(spec.price)}':fontcolor=${INK}:fontsize=52:x=(w-text_w)/2:y=h-170`
    : "") +
  "[out]";

const out = join(dir, "video.mp4");
await run("ffmpeg", [
  "-hide_banner", "-y", ...inputs,
  "-filter_complex", [...parts, concat, captions].join(";"),
  "-map", "[out]", "-c:v", "libx264", "-pix_fmt", "yuv420p",
  "-movflags", "+faststart", "-r", "30", out,
], { maxBuffer: 32 * 1024 * 1024 });

const bytes = await readFile(out);
console.log(`rendered ${out} ${bytes.length} bytes for ${spec.jobId || "job"}`);

if (outputUrl) {
  const res = await fetch(outputUrl, {
    method: "POST",
    headers: { "content-type": "video/mp4" },
    body: bytes,
  });
  console.log(`upload answered ${res.status}`);
  if (!res.ok) process.exit(1);
}
