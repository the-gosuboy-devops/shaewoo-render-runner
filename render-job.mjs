// Render one Shaewoo job with the REAL renderer, on a GitHub runner.
//
// This is not a reimplementation. It imports `render-worker/lib/render.mjs`
// from a checkout of the app repository and calls `renderer.render(...)` with
// the same options `render-worker/server.mjs` passes in the container, so the
// templates, the painter, the fonts, the colours and the ffmpeg encode are the
// same code that produced the videos already approved. What changes is only
// where it runs: Chrome and ffmpeg from the runner image instead of a
// Cloudflare container, and the finished file published as a release asset
// instead of being stored in R2.
//
// Nothing secret lives here. The job arrives in the dispatch payload; the
// result goes back to the app's own callback with the per-job token it was
// handed.

import { existsSync } from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const APP_ROOT = resolve(process.env.APP_ROOT ?? "./app");

/** The job this run was dispatched for. */
function loadJob() {
  if (process.env.JOB_PAYLOAD) return JSON.parse(process.env.JOB_PAYLOAD);
  if (process.env.GITHUB_EVENT_PATH) {
    const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
    const job = event?.client_payload?.job;
    if (job) return job;
  }
  throw new Error("no job payload: expected client_payload.job in the dispatch event");
}

/** Stable pick of a library track, exactly as server.mjs does it. */
function defaultMusicFor(product) {
  const tracks = ["pulse", "drive", "sunny"];
  const key = String(product?.id ?? product?.title ?? "");
  let hash = 0;
  for (let i = 0; i < key.length; i += 1) hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
  return tracks[hash % tracks.length];
}

async function report(job, body) {
  if (!job.callback) {
    console.log("no callback on this job, result not reported");
    return;
  }
  const res = await fetch(job.callback, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(job.callbackAuth ? { authorization: `Bearer ${job.callbackAuth}` } : {}),
    },
    body: JSON.stringify(body),
  });
  console.log(`callback answered ${res.status}: ${(await res.text()).slice(0, 300)}`);
}

/** Publish the file as a release asset on this repo and answer its public URL. */
async function publish(jobId, bytes) {
  const token = process.env.GITHUB_TOKEN;
  const repo = process.env.GITHUB_REPOSITORY;
  if (!token || !repo) return null;
  const headers = {
    authorization: `Bearer ${token}`,
    accept: "application/vnd.github+json",
    "user-agent": "shaewoo-render-runner",
    "content-type": "application/json",
  };
  let release = await fetch(`https://api.github.com/repos/${repo}/releases/tags/${encodeURIComponent(jobId)}`, {
    headers,
  });
  if (release.status === 404) {
    release = await fetch(`https://api.github.com/repos/${repo}/releases`, {
      method: "POST",
      headers,
      body: JSON.stringify({ tag_name: jobId, name: jobId, body: `Shaewoo render for ${jobId}.` }),
    });
  }
  if (!release.ok) throw new Error(`release answered ${release.status}: ${(await release.text()).slice(0, 300)}`);
  const created = await release.json();

  // A retried run replaces its own asset instead of failing on a duplicate.
  const assets = await fetch(`https://api.github.com/repos/${repo}/releases/${created.id}/assets`, { headers });
  if (assets.ok) {
    for (const asset of await assets.json()) {
      if (asset.name === "video.mp4") {
        await fetch(`https://api.github.com/repos/${repo}/releases/assets/${asset.id}`, { method: "DELETE", headers });
      }
    }
  }
  const upload = await fetch(`https://uploads.github.com/repos/${repo}/releases/${created.id}/assets?name=video.mp4`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "user-agent": "shaewoo-render-runner",
      "content-type": "video/mp4",
    },
    body: bytes,
  });
  if (!upload.ok) throw new Error(`asset upload answered ${upload.status}: ${(await upload.text()).slice(0, 300)}`);
  const asset = await upload.json();
  return asset.browser_download_url;
}

const job = loadJob();
if (!job.jobId) throw new Error("payload has no jobId");
if (!job.product) throw new Error("payload has no product");

const { createRenderer, FFMPEG } = await import(join(APP_ROOT, "render-worker/lib/render.mjs"));
const { mix } = await import(join(APP_ROOT, "render-worker/lib/audio.mjs"));

const started = Date.now();
const renderer = await createRenderer({ root: APP_ROOT });

try {
  // Sound first: a voiceover decides the length. No merchant audio here, so
  // this is the library bed the container would have picked for this product.
  let sound = null;
  let track = null;
  const MUSIC_DIR = join(APP_ROOT, "render-worker", "assets", "music");
  if (process.env.DEFAULT_MUSIC !== "off") {
    const candidate = defaultMusicFor(job.product);
    const path = join(MUSIC_DIR, `${candidate}.m4a`);
    if (existsSync(path)) {
      sound = { voice: null, bed: { path, start: 0 } };
      track = candidate;
    }
  }

  const result = await renderer.render(job.product, {
    musicTrack: track ?? undefined,
    style: job.style ?? undefined,
    fps: job.style && job.style.fps === 90 ? 90 : undefined,
    flip: job.flip === true,
    look: job.look,
    template: job.template ?? undefined,
    customise: job.customise ?? undefined,
    typeface: job.typeface ?? undefined,
    stock: job.stock ?? job.product?.stock ?? undefined,
    aspect: job.aspect,
    watermark: job.watermark,
    copyright: job.copyright,
    width: job.width ?? undefined,
    height: job.height ?? undefined,
  });

  if (sound?.bed) {
    const mixed = result.out.replace(/\.mp4$/, "-sound.mp4");
    try {
      await mix(FFMPEG, { video: result.out, out: mixed, total: result.seconds, voice: null, bed: sound.bed });
      result.out = mixed;
      console.log("SOUND MIXED", JSON.stringify({ track }));
    } catch (error) {
      // A video with no sound beats no video: the mix is the only step that is
      // allowed to fail without losing the render.
      console.error("SOUND MIX FAILED", String(error?.message ?? error));
    }
  }

  const bytes = await readFile(result.out);
  const renderMs = Date.now() - started;
  console.log(
    `rendered ${bytes.length} bytes, ${result.seconds}s, ${renderMs}ms, still=${result.still ? "yes" : "no"}, imageFailures=${(result.imageFailures ?? []).length}`,
  );

  if (process.env.SKIP_PUBLISH) {
    const keep = process.env.LOCAL_OUT ?? "/downloads/render.mp4";
    await writeFile(keep, bytes);
    console.log(`SKIP_PUBLISH: wrote ${keep}`);
  } else {
    const video = await publish(job.jobId, bytes);
    if (!video) throw new Error("GITHUB_TOKEN or GITHUB_REPOSITORY is missing, so the file could not be published");
    console.log(`published ${video}`);
    await report(job, { jobId: job.jobId, status: "ready", video, seconds: result.seconds, renderMs });
  }
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`render failed: ${message}`);
  await report(job, {
    jobId: job.jobId,
    status: "failed",
    error: `The renderer could not finish this one: ${message}`.slice(0, 400),
    rawError: message.slice(0, 800),
  }).catch(() => {});
  process.exitCode = 1;
} finally {
  await renderer.close().catch(() => {});
}
