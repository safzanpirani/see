/**
 * Sends raw image bytes to a vision model and returns prose. Video goes the
 * same way, either inline,
 * via the Files API, or as a YouTube URL the model fetches for itself.
 *
 * Keys are tried in order and rotated on any failure, so a rate-limited or dead
 * key costs one retry rather than the whole run. If every key is out of quota
 * on the default model, we drop to an older one that has quota of its own.
 */

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** Last resort in the key chain: one key (or a comma/newline list) per user.
 *  Resolved per call so a test (or a wrapper) can move it with XDG_CONFIG_HOME. */
export const keyFilePath = () =>
  join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "see", "key");

export const DEFAULT_MODEL = "gemini-3.5-flash-lite";
/** Where we go when every key is rate-limited on the default model: an older,
 *  less contended sibling with its own quota. */
export const FALLBACK_MODEL = "gemini-3.1-flash-lite";
const ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/models";

/** Every Gemini call goes direct. A shell's proxy env (an egress helper's
 *  `socks5h://` exit, say) is meant for other traffic, and Bun's fetch rejects
 *  socks5h outright, failing every key. `proxy: false` skips the env proxy for
 *  this request only; the env, and so child processes, stay untouched. */
const gemini = (url: string, init: RequestInit = {}) => fetch(url, { ...init, proxy: false });

export const DEFAULT_PROMPT =
  "Describe this image for a reader who cannot see it. Transcribe ALL visible text verbatim, " +
  "preserving reading order and structure (headings, lists, code, UI labels, buttons). Then " +
  "describe the layout, and any diagrams, charts, or images. Be complete and literal — do not " +
  "summarise away detail, and do not speculate about anything you cannot actually see.";

export const DEFAULT_VIDEO_PROMPT =
  "Watch this video and describe it for someone who cannot see or hear it. Walk through what " +
  "happens in order, with [mm:ss] timestamps for each beat. Transcribe all spoken dialogue and " +
  "all on-screen text verbatim, attributing who says what where you can tell. Note the setting, " +
  "who or what is on screen, camera work, cuts, and any music or notable sound. Be literal and " +
  "complete — do not summarise away detail, and do not speculate beyond what is actually there.";

/** Above this many raw bytes we upload via the Files API instead of inlining.
 *  A generateContent request tops out at 20 MB, and base64 costs 4/3. */
const INLINE_LIMIT = 12 * 1024 * 1024;

/** Read `~/.config/see/key`, if it exists. Missing or unreadable is not an
 *  error — it is just one empty source in the chain. */
function fromKeyFile(): string[] {
  try {
    return readFileSync(keyFilePath(), "utf8").split(/[,\n]/);
  } catch {
    return [];
  }
}

/**
 * Collect API keys, most-specific first: `--key`, `SEE_API_KEYS` /
 * `GEMINI_API_KEYS` (comma-separated), `GEMINI_API_KEY`, `GOOGLE_API_KEY`, then
 * `~/.config/see/key`. No key ships with the source.
 */
export function resolveKeys(explicit?: string | string[]): string[] {
  const fromEnv = (name: string) => (process.env[name] ?? "").split(",");
  const all = [
    ...(Array.isArray(explicit) ? explicit : explicit ? explicit.split(",") : []),
    ...fromEnv("SEE_API_KEYS"),
    ...fromEnv("GEMINI_API_KEYS"),
    ...fromEnv("GEMINI_API_KEY"),
    ...fromEnv("GOOGLE_API_KEY"),
    ...fromKeyFile(),
  ].map((k) => k.trim()).filter(Boolean);
  return [...new Set(all)];
}

/** Guess a MIME type from magic bytes; Gemini rejects a wrong one outright. */
export function sniffMime(bytes: Uint8Array): string {
  const b = bytes;
  const starts = (...sig: number[]) => sig.every((v, i) => b[i] === v);
  if (starts(0x89, 0x50, 0x4e, 0x47)) return "image/png";
  if (starts(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (starts(0x47, 0x49, 0x46)) return "image/gif";
  // "RIFF" .... "WEBP" — the size field sits between the two tags.
  if (starts(0x52, 0x49, 0x46, 0x46) &&
      b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return "image/webp";
  if (b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) return "image/avif";
  if (starts(0x25, 0x50, 0x44, 0x46)) return "application/pdf";
  if (starts(0x49, 0x49, 0x2a, 0x00) || starts(0x4d, 0x4d, 0x00, 0x2a)) return "image/tiff";
  return "image/png";
}

export interface AskOptions {
  prompt?: string;
  model?: string;
  keys?: string | string[];
  /** Per-attempt timeout in ms. */
  timeoutMs?: number;
  /** Called before each key attempt, for progress reporting. */
  onAttempt?: (info: { index: number; total: number; model: string }) => void;
}

export interface AskResult {
  text: string;
  model: string;
  /** 0-based index of the key that worked. */
  keyIndex: number;
  /** Human-readable reason each earlier key was abandoned. */
  attempts: string[];
}

/** Ask a vision model about an image. Rotates keys until one answers. */
export async function ask(bytes: Uint8Array, opts: AskOptions = {}): Promise<AskResult> {
  const mime = sniffMime(bytes);
  const body = JSON.stringify({
    contents: [{
      role: "user",
      parts: [
        { inline_data: { mime_type: mime, data: Buffer.from(bytes).toString("base64") } },
        { text: opts.prompt ?? DEFAULT_PROMPT },
      ],
    }],
  });
  return generate(() => Promise.resolve(body), opts);
}

/**
 * Run one request across every key, then across the fallback model, until one
 * combination answers.
 *
 * `buildBody` takes the key it is building for, because a body may reference a
 * Files API upload — and an upload belongs to the key that made it, so rotating
 * to the next key means uploading again.
 */
async function generate(
  buildBody: (key: string) => Promise<string>,
  opts: AskOptions,
): Promise<AskResult> {
  const keys = resolveKeys(opts.keys);
  if (!keys.length) {
    throw new Error(
      `no API key. Set GEMINI_API_KEY, pass --key, or write one to ${keyFilePath()}\n` +
      "  Free keys: https://aistudio.google.com/apikey",
    );
  }
  const model = opts.model ?? DEFAULT_MODEL;
  // Only the default gets a fallback — an explicit --model is a choice, not a
  // default we are free to second-guess.
  const models = model === DEFAULT_MODEL ? [model, FALLBACK_MODEL] : [model];

  const attempts: string[] = [];
  models:
  for (const m of models) {
    // True once a key has been turned away for quota on this model — the only
    // thing a different model can fix.
    let rateLimited = false;
    for (let i = 0; i < keys.length; i++) {
      opts.onAttempt?.({ index: i, total: keys.length, model: m });
      try {
        const res = await gemini(`${ENDPOINT}/${encodeURIComponent(m)}:generateContent`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-goog-api-key": keys[i]! },
          body: await buildBody(keys[i]!),
          signal: AbortSignal.timeout(opts.timeoutMs ?? 120_000),
        });
        if (!res.ok) {
          attempts.push(`${m} key ${i + 1}: HTTP ${res.status} ${errorDetail(await res.text())}`);
          // 400 usually means a bad model name or malformed image — neither the
          // next key nor the next model would fare better, so stop outright.
          if (res.status === 400 || res.status === 404) break models;
          if (res.status === 429 || res.status === 503) rateLimited = true;
          continue;
        }
        const json = await res.json() as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> }; finishReason?: string }>;
          promptFeedback?: { blockReason?: string };
        };
        const blocked = json.promptFeedback?.blockReason;
        if (blocked) {
          attempts.push(`${m} key ${i + 1}: blocked (${blocked})`);
          continue;
        }
        const text = (json.candidates?.[0]?.content?.parts ?? [])
          .map((p) => p.text ?? "").join("").trim();
        if (!text) {
          attempts.push(`${m} key ${i + 1}: empty response (${json.candidates?.[0]?.finishReason ?? "no reason"})`);
          continue;
        }
        return { text, model: m, keyIndex: i, attempts };
      } catch (e) {
        attempts.push(`${m} key ${i + 1}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    // Anything other than exhausted quota (dead keys, safety blocks, timeouts)
    // will repeat on the fallback model too — do not pay for it twice.
    if (!rateLimited) break;
  }
  throw new KeysFailedError(keys.length, attempts);
}

/** Google's error JSON puts `status` after a long message, past where a plain
 *  truncation cuts; lead with it. */
function errorDetail(body: string): string {
  let detail = body;
  try {
    const json: unknown = JSON.parse(body);
    if (json && typeof json === "object" && "error" in json && json.error && typeof json.error === "object") {
      const e = json.error;
      const status = "status" in e && typeof e.status === "string" ? e.status : "";
      const message = "message" in e && typeof e.message === "string" ? e.message : "";
      if (status || message) detail = [status, message].filter(Boolean).join(": ");
    }
  } catch { /* not JSON: keep the raw body */ }
  return detail.replace(/\s+/g, " ").trim().slice(0, 300);
}

/** Every key (and the fallback model) failed. The message lists each attempt. */
export class KeysFailedError extends Error {
  readonly attempts: string[];
  readonly keyCount: number;
  constructor(keyCount: number, attempts: string[]) {
    super(`all ${keyCount} key(s) failed:\n  ${attempts.join("\n  ")}`);
    this.keyCount = keyCount;
    this.attempts = attempts;
  }

  /** One line for batch logs: each attempt's first sentence, identical ones
   *  collapsed to a count. */
  get summary(): string {
    const counts = new Map<string, number>();
    for (const a of this.attempts) {
      const reason = a.replace(/ key \d+: /, ": ").split(/\.\s/)[0]!;
      counts.set(reason, (counts.get(reason) ?? 0) + 1);
    }
    const reasons = [...counts].map(([r, n]) => (n > 1 ? `${n}× ${r}` : r));
    return `all ${this.keyCount} key(s) failed: ${reasons.join("; ")}`;
  }
}

// ── video ────────────────────────────────────────────────────────────────────

/** What to hand the model: a URL it fetches itself, or bytes we send. */
export type VideoRef =
  | { kind: "url"; uri: string }
  | { kind: "bytes"; bytes: Uint8Array; mime: string; name?: string };

export interface VideoAskOptions extends AskOptions {
  /** Clip the model's attention to a window, in seconds. */
  startSeconds?: number;
  endSeconds?: number;
  /** Frames sampled per second. Gemini's default is 1; raise it for fast action,
   *  drop it below 1 for a long, slow video you want to cover cheaply. */
  fps?: number;
  /** Called while a large file uploads or is transcoded server-side. */
  onProgress?: (line: string) => void;
}

/**
 * Ask a vision model about a video.
 *
 * A YouTube URL goes across as a `file_data` part and Google fetches it. Local
 * bytes are inlined when small, and pushed through the Files API when not —
 * which also means waiting for Google to finish decoding them.
 */
export async function askVideo(ref: VideoRef, opts: VideoAskOptions = {}): Promise<AskResult> {
  const metadata: Record<string, unknown> = {};
  if (opts.startSeconds !== undefined) metadata.start_offset = `${opts.startSeconds}s`;
  if (opts.endSeconds !== undefined) metadata.end_offset = `${opts.endSeconds}s`;
  if (opts.fps !== undefined) metadata.fps = opts.fps;
  const videoMetadata = Object.keys(metadata).length ? { video_metadata: metadata } : {};
  const text = { text: opts.prompt ?? DEFAULT_VIDEO_PROMPT };

  const build = async (key: string): Promise<string> => {
    const media = ref.kind === "url"
      ? { file_data: { file_uri: ref.uri } }
      : ref.bytes.byteLength <= INLINE_LIMIT
        ? { inline_data: { mime_type: ref.mime, data: Buffer.from(ref.bytes).toString("base64") } }
        : { file_data: await uploadedFor(key, ref, opts) };
    return JSON.stringify({
      contents: [{ role: "user", parts: [{ ...media, ...videoMetadata }, text] }],
    });
  };
  // Videos take longer to think about than stills, and an upload has already
  // been paid for by the time the model starts.
  return generate(build, { ...opts, timeoutMs: opts.timeoutMs ?? 600_000 });
}

/**
 * Reuse an upload rather than pushing the same 30 MB again for a second
 * question. An upload belongs to the key that made it, so the cache is keyed by
 * key as well as content — by a hash of the key, because this file sits on disk.
 *
 * Google drops files after 48h, so a hit is confirmed with a HEAD-sized GET
 * before we trust it: one small request against a whole re-upload.
 */
const uploadCachePath = () =>
  join(process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "see", "uploads.json");

type UploadEntry = { file_uri: string; mime_type: string };

function readUploadCache(): Record<string, UploadEntry> {
  try {
    return JSON.parse(readFileSync(uploadCachePath(), "utf8")) as Record<string, UploadEntry>;
  } catch {
    return {};
  }
}

async function uploadedFor(
  key: string,
  ref: Extract<VideoRef, { kind: "bytes" }>,
  opts: VideoAskOptions,
): Promise<UploadEntry> {
  const cacheKey = createHash("sha256")
    .update(key).update("\0").update(ref.name ?? "").update("\0")
    .update(String(ref.bytes.byteLength)).update("\0")
    .update(ref.bytes.subarray(0, 65536))
    .digest("hex").slice(0, 32);

  const cache = readUploadCache();
  const hit = cache[cacheKey];
  if (hit && await stillActive(key, hit.file_uri)) {
    opts.onProgress?.("reusing the copy already uploaded to Google");
    return hit;
  }

  const uploaded = await uploadFile(key, ref.bytes, ref.mime, ref.name ?? "video", opts.onProgress);
  cache[cacheKey] = uploaded;
  try {
    mkdirSync(dirname(uploadCachePath()), { recursive: true });
    writeFileSync(uploadCachePath(), JSON.stringify(cache, null, 2) + "\n", { mode: 0o600 });
  } catch {
    // A cache we cannot write is a slower next run, not a failure.
  }
  return uploaded;
}

async function stillActive(key: string, uri: string): Promise<boolean> {
  try {
    const res = await gemini(uri, {
      headers: { "x-goog-api-key": key },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return false;
    return (await res.json() as FileMeta).state === "ACTIVE";
  } catch {
    return false;
  }
}

/**
 * Push bytes through the Files API and wait until Google has finished decoding
 * them. Files live 48h server-side and cost nothing.
 */
export async function uploadFile(
  key: string,
  bytes: Uint8Array,
  mime: string,
  displayName: string,
  onProgress?: (line: string) => void,
): Promise<{ file_uri: string; mime_type: string }> {
  const base = "https://generativelanguage.googleapis.com";
  const mb = (bytes.byteLength / 1024 / 1024).toFixed(1);
  onProgress?.(`uploading ${displayName} (${mb} MB)`);

  const start = await gemini(`${base}/upload/v1beta/files`, {
    method: "POST",
    headers: {
      "x-goog-api-key": key,
      "X-Goog-Upload-Protocol": "resumable",
      "X-Goog-Upload-Command": "start",
      "X-Goog-Upload-Header-Content-Length": String(bytes.byteLength),
      "X-Goog-Upload-Header-Content-Type": mime,
      "content-type": "application/json",
    },
    body: JSON.stringify({ file: { display_name: displayName } }),
  });
  const uploadUrl = start.headers.get("x-goog-upload-url");
  if (!start.ok || !uploadUrl) {
    throw new Error(`files API start failed: HTTP ${start.status} ${(await start.text()).slice(0, 200)}`);
  }

  const put = await gemini(uploadUrl, {
    method: "POST",
    headers: {
      "x-goog-api-key": key,
      "X-Goog-Upload-Offset": "0",
      "X-Goog-Upload-Command": "upload, finalize",
      "content-length": String(bytes.byteLength),
    },
    body: bytes,
  });
  if (!put.ok) {
    throw new Error(`files API upload failed: HTTP ${put.status} ${(await put.text()).slice(0, 200)}`);
  }
  let file = (await put.json() as { file?: FileMeta }).file;
  if (!file?.uri || !file.name) throw new Error("files API upload returned no file handle");

  // A video is not usable the instant it lands — Google decodes it first.
  const deadline = Date.now() + 10 * 60_000;
  while (file.state === "PROCESSING") {
    if (Date.now() > deadline) throw new Error(`${displayName} was still PROCESSING after 10 minutes`);
    onProgress?.("waiting for Google to finish processing the video");
    await new Promise((r) => setTimeout(r, 3000));
    const poll = await gemini(`${base}/v1beta/${file.name}`, { headers: { "x-goog-api-key": key } });
    if (!poll.ok) throw new Error(`files API poll failed: HTTP ${poll.status}`);
    file = await poll.json() as FileMeta;
  }
  if (file.state === "FAILED") {
    throw new Error(`Google could not process ${displayName}: ${file.error?.message ?? "no reason given"}`);
  }
  return { file_uri: file.uri!, mime_type: file.mimeType ?? mime };
}

interface FileMeta {
  name?: string;
  uri?: string;
  mimeType?: string;
  state?: "PROCESSING" | "ACTIVE" | "FAILED";
  error?: { message?: string };
}
