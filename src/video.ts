/**
 * Getting a video in front of the model.
 *
 * Three routes, cheapest first:
 *
 *   YouTube link   handed to Gemini verbatim — it fetches and decodes the video
 *                  itself, so we download nothing and upload nothing.
 *   page link      (Instagram, TikTok, X, Reddit, Vimeo…) yt-dlp pulls it down
 *                  to a cache, capped at 720p because more pixels buy no
 *                  understanding and cost upload time.
 *   local file     used as-is, remuxed to mp4 first if the container is one
 *                  Gemini will not accept.
 *
 * Downloads are cached by site+id and conversions by the content of their
 * source, so asking a second question about the same clip costs nothing. The
 * cache drops what was used longest ago once it passes VIDEO_CACHE_LIMIT.
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, utimesSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, join } from "node:path";
import { onPath, run } from "./proc.ts";

/** Containers Gemini accepts directly. Anything else has to be remuxed. */
export const GEMINI_VIDEO_MIME: Record<string, string> = {
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mov": "video/mov",
  ".mpeg": "video/mpeg",
  ".mpg": "video/mpg",
  ".avi": "video/avi",
  ".flv": "video/x-flv",
  ".webm": "video/webm",
  ".wmv": "video/wmv",
  ".3gp": "video/3gpp",
};

/** Extensions we recognise as video, including ones we have to remux first. */
export const VIDEO_EXTS = [...Object.keys(GEMINI_VIDEO_MIME), ".mkv", ".ts", ".m2ts", ".ogv"];

/** Sites yt-dlp handles that people actually paste. Not exhaustive — it is only
 *  used to decide whether a bare `see <url>` means "watch this". `see video`
 *  hands any URL to yt-dlp regardless. */
const MEDIA_HOSTS =
  /(^|\.)(youtube\.com|youtu\.be|instagram\.com|tiktok\.com|twitter\.com|x\.com|reddit\.com|v\.redd\.it|vimeo\.com|facebook\.com|fb\.watch|twitch\.tv|dailymotion\.com|streamable\.com|bilibili\.com|rumble\.com|kick\.com)$/i;

export const isHttpUrl = (src: string) => /^https?:\/\//i.test(src);

function host(src: string): string {
  try {
    return new URL(src).hostname;
  } catch {
    return "";
  }
}

export function isYouTubeUrl(src: string): boolean {
  const h = host(src).replace(/^www\./, "").replace(/^m\./, "");
  return h === "youtube.com" || h === "youtu.be" || h === "music.youtube.com";
}

/** True when this looks like something to watch rather than a still image:
 *  a video file, a direct video URL, or a link to a site yt-dlp knows. */
export function looksLikeVideo(src: string): boolean {
  if (src === "-") return false;
  if (isHttpUrl(src)) {
    if (MEDIA_HOSTS.test(host(src))) return true;
    const path = (() => { try { return new URL(src).pathname; } catch { return src; } })();
    return VIDEO_EXTS.includes(extname(path).toLowerCase());
  }
  return VIDEO_EXTS.includes(extname(src).toLowerCase());
}

/** Where downloaded clips live. Shared with the OCR helper cache. */
export const videoCacheDir = () =>
  join(process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "see", "videos");

/** Room for the two largest videos the Files API takes (2 GB each), and some small ones. */
export const VIDEO_CACHE_LIMIT = 5 * 1024 ** 3;

/** Another `see` may still be converting or reading a file this recent. */
const CACHE_IN_USE_MS = 60 * 60_000;

/** Delete the least recently used cache files until the rest fits, and what a killed conversion left. */
export function trimVideoCache(limitBytes = VIDEO_CACHE_LIMIT, now = Date.now()): void {
  const dir = videoCacheDir();
  // ctime: yt-dlp may give a fresh download the upload date as its mtime.
  const files = readdirSync(dir).flatMap((name) => {
    const st = statSync(join(dir, name), { throwIfNoEntry: false });
    return st?.isFile() ? [{ name, size: st.size, usedAt: st.ctimeMs }] : [];
  }).sort((a, b) => b.usedAt - a.usedAt);
  let total = 0;
  for (const { name, size, usedAt } of files) {
    total += size;
    if (now - usedAt < CACHE_IN_USE_MS) continue;
    if (total <= limitBytes && !name.endsWith(".part.mp4")) continue;
    // Another `see` may have started on it since the directory was read.
    const st = statSync(join(dir, name), { throwIfNoEntry: false });
    if (st && st.ctimeMs !== usedAt) continue;
    rmSync(join(dir, name), { force: true });
    total -= size;
  }
}

/** Note that a cached file was used just now, and make room for it. */
function touchCached(path: string): void {
  try {
    utimesSync(path, new Date(), new Date());
    trimVideoCache();
  } catch {
    // A cache we cannot tidy is no reason to withhold the video.
  }
}

export interface VideoSource {
  /** `"youtube"` is a URL Gemini fetches itself; `"file"` is bytes we must send. */
  kind: "youtube" | "file";
  /** Set when `kind` is `"youtube"`. */
  url?: string;
  /** Set when `kind` is `"file"`. */
  path?: string;
  mime?: string;
  bytes?: number;
  title?: string;
  /** Seconds, when the source told us. */
  duration?: number;
  /** True when yt-dlp fetched it (as opposed to a path the user already had). */
  downloaded: boolean;
  /** True when we served an already-cached download. */
  cached: boolean;
}

export interface ResolveOptions {
  /** Fetch YouTube with yt-dlp instead of letting Gemini stream it. */
  download?: boolean;
  /** Max height passed to yt-dlp's format selector. */
  maxHeight?: number;
  /** `--cookies-from-browser` value, for links that need a login. */
  cookiesFrom?: string;
  /** Re-download even if the clip is already cached. */
  refresh?: boolean;
  /** Progress lines, for a CLI that wants to show them. */
  onProgress?: (line: string) => void;
}

/** The source could not be fetched — a bad path, a dead link, a private post. */
export class VideoError extends Error {}

/** Marks the one yt-dlp stdout line we parse, amid its progress output. */
const PRINT_TAG = "see:result";

const sizeOf = (path: string) => {
  try {
    return statSync(path).size;
  } catch {
    return undefined;
  }
};

const mtimeOf = (path: string) => {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return Infinity;
  }
};

/**
 * Resolve `src` — a local path, a direct video URL, or a page URL — into
 * something `askVideo` can send.
 */
export async function resolveVideo(src: string, opts: ResolveOptions = {}): Promise<VideoSource> {
  if (!isHttpUrl(src)) {
    if (!existsSync(src)) throw new VideoError(`no such file: ${src}`);
    return localFile(src, opts);
  }
  // Gemini ingests YouTube links natively — no download, no upload, no quota
  // spent on bandwidth. Anything else has to come down first.
  if (isYouTubeUrl(src) && !opts.download) {
    return { kind: "youtube", url: src, downloaded: false, cached: false };
  }
  // A URL that is already a video file needs no extractor, and yt-dlp's generic
  // one is actively worse here — some CDNs serve its probe a 403 and a plain
  // GET a 200. Try the plain GET first, keep yt-dlp as the fallback.
  if (VIDEO_EXTS.includes(extname(urlPath(src)).toLowerCase())) {
    try {
      return await fetchDirect(src, opts);
    } catch (e) {
      opts.onProgress?.(`direct download failed (${e instanceof Error ? e.message : e}) — trying yt-dlp`);
    }
  }
  return downloadVideo(src, opts);
}

const urlPath = (src: string) => {
  try {
    return new URL(src).pathname;
  } catch {
    return src;
  }
};

/** Straight GET into the cache, for a URL that already points at a video file. */
async function fetchDirect(url: string, opts: ResolveOptions): Promise<VideoSource> {
  const dir = videoCacheDir();
  mkdirSync(dir, { recursive: true });
  const name = basename(urlPath(url)) || "video.mp4";
  const ext = extname(name).toLowerCase();
  const stamp = createHash("sha256").update(url).digest("hex").slice(0, 12);
  const path = join(dir, `direct-${stamp}${ext}`);

  let cached = true;
  touchCached(path);   // before anything slow, so that no other `see` evicts it meanwhile
  if (!existsSync(path) || opts.refresh) {
    cached = false;
    opts.onProgress?.(`downloading ${name}`);
    const res = await fetch(url, { redirect: "follow" });
    if (!res.ok) throw new VideoError(`HTTP ${res.status} ${res.statusText}`);
    await Bun.write(path, res);
  }
  const bytes = sizeOf(path);
  if (!bytes) throw new VideoError("the download was empty");

  const resolved = GEMINI_VIDEO_MIME[ext] ? path : await remux(path, opts);
  touchCached(resolved);
  return {
    kind: "file",
    path: resolved,
    mime: GEMINI_VIDEO_MIME[extname(resolved).toLowerCase()] ?? "video/mp4",
    bytes: sizeOf(resolved),
    title: name,
    downloaded: true,
    cached,
  };
}

/** Wrap a path we already have, remuxing when the container is unsupported. */
async function localFile(path: string, opts: ResolveOptions): Promise<VideoSource> {
  const ext = extname(path).toLowerCase();
  if (!VIDEO_EXTS.includes(ext)) {
    throw new VideoError(`${basename(path)} is not a video — for a still image use \`see ask ${path}\``);
  }
  const mime = GEMINI_VIDEO_MIME[ext];
  if (mime) {
    return { kind: "file", path, mime, bytes: sizeOf(path), title: basename(path), downloaded: false, cached: false };
  }
  const out = await remux(path, opts);
  touchCached(out);
  return { kind: "file", path: out, mime: "video/mp4", bytes: sizeOf(out), title: basename(path), downloaded: false, cached: false };
}

async function contentHash(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of Bun.file(path).stream()) hash.update(chunk);
  return hash.digest("hex").slice(0, 32);
}

/** Changes whenever the file does, also when size and mtime were kept. */
function fileVersion(path: string) {
  const { ino, size, mtimeNs, ctimeNs } = statSync(path, { bigint: true });
  return { size, id: [ino, size, mtimeNs, ctimeNs].join(" ") };
}

/** ffmpeg stream-copy into mp4. No re-encode, so it costs seconds, not minutes. */
async function remux(path: string, opts: ResolveOptions): Promise<string> {
  if (!(await onPath("ffmpeg"))) {
    throw new VideoError(
      `${extname(path)} is not a container Gemini accepts, and ffmpeg is not installed to remux it.\n` +
      `  Install ffmpeg, or convert it yourself: ffmpeg -i ${path} -c copy out.mp4`,
    );
  }
  const dir = videoCacheDir();
  mkdirSync(dir, { recursive: true });
  const version = fileVersion(path);
  const named = (content: string) => join(dir, `remux-${version.size}-${content}.mp4`);
  // Only a conversion of an equally large file can match. Without one, the
  // hash is taken while ffmpeg reads, so the disk delivers the file once.
  let content: string | undefined;
  if (!opts.refresh && readdirSync(dir).some((name) => name.startsWith(`remux-${version.size}-`))) {
    content = await contentHash(path);
    const known = named(content);
    if (statSync(known, { throwIfNoEntry: false })?.isFile()) return known;
  }
  opts.onProgress?.(`remuxing ${basename(path)} → mp4`);
  const part = join(dir, `remux-${randomUUID()}.part.mp4`);
  try {
    const [r, hashed] = await Promise.all([
      run("ffmpeg", ["-y", "-i", path, "-c", "copy", "-movflags", "+faststart", part], { timeoutMs: 600_000 }),
      content ?? contentHash(path),
    ]);
    if (r.code !== 0 || !existsSync(part)) {
      throw new VideoError(`ffmpeg could not remux ${path}:\n  ${r.stderr.trim().split("\n").slice(-3).join("\n  ")}`);
    }
    // A recording still being written: ffmpeg and the hash saw different content.
    const out = named(fileVersion(path).id === version.id ? hashed : randomUUID());
    renameSync(part, out);
    return out;
  } finally {
    rmSync(part, { force: true });
  }
}

/**
 * Pull a video down with yt-dlp. Capped at `maxHeight` (720p by default): the
 * model samples one frame a second anyway, so a 4K download only buys upload
 * time.
 */
export async function downloadVideo(url: string, opts: ResolveOptions = {}): Promise<VideoSource> {
  if (!(await onPath("yt-dlp"))) {
    throw new VideoError(
      "yt-dlp is not installed, and it is what turns a link into a video.\n" +
      "  brew install yt-dlp   ·   pipx install yt-dlp   ·   apt install yt-dlp",
    );
  }
  const dir = videoCacheDir();
  mkdirSync(dir, { recursive: true });
  const height = opts.maxHeight ?? 720;

  const args = [
    "--no-playlist",
    "--no-warnings",
    "--newline",
    "-f", `bv*[height<=${height}][vcodec^=avc1]+ba[ext=m4a]/bv*[height<=${height}]+ba/b[height<=${height}]/b`,
    "--merge-output-format", "mp4",
    "-o", join(dir, "%(extractor)s-%(id)s.%(ext)s"),
    // Print the final path on stdout after any merge/move, so we never have to
    // guess the extension yt-dlp settled on. It shares stdout with the progress
    // bar, hence the tab-delimited shape — nothing else yt-dlp prints has tabs.
    "--print", `after_move:${PRINT_TAG}\t%(filepath)s\t%(title)s\t%(duration)s`,
    "--no-simulate",
  ];
  if (opts.refresh) args.push("--force-overwrites");
  else args.push("--no-overwrites");
  if (opts.cookiesFrom) args.push("--cookies-from-browser", opts.cookiesFrom);
  args.push(url);

  opts.onProgress?.(`yt-dlp ${url}`);
  const startedAt = Date.now();
  const report = (chunk: string) => {
    for (const line of chunk.split(/[\r\n]+/)) {
      const t = line.trim();
      if (t && !t.startsWith(PRINT_TAG)) opts.onProgress?.(t);
    }
  };
  const r = await run("yt-dlp", args, {
    timeoutMs: 900_000,
    onStdout: report,
    onStderr: report,
  });

  const printed = r.stdout.split("\n").filter((l) => l.startsWith(PRINT_TAG + "\t")).pop();
  if (r.code !== 0 || !printed) {
    const why = (r.stderr || r.stdout).trim().split("\n").slice(-4).join("\n  ");
    throw new VideoError(`yt-dlp could not fetch ${url}:\n  ${why || `exit ${r.code}`}`);
  }
  const [, path, title, durationRaw] = printed.split("\t");
  if (!path || !existsSync(path)) {
    throw new VideoError(`yt-dlp reported '${path}' but nothing is there`);
  }
  const downloadedAt = mtimeOf(path);
  touchCached(path);   // a conversion may take minutes; no other `see` may evict its source
  const duration = Number(durationRaw);
  const ext = extname(path).toLowerCase();
  const resolved = GEMINI_VIDEO_MIME[ext]
    ? path
    : await remux(path, opts);
  // A file older than this run is one --no-overwrites left alone: nothing was
  // actually fetched. More reliable than reading yt-dlp's wording.
  const cached = (resolved === path ? downloadedAt : mtimeOf(resolved)) < startedAt;
  touchCached(resolved);
  return {
    kind: "file",
    path: resolved,
    mime: GEMINI_VIDEO_MIME[extname(resolved).toLowerCase()] ?? "video/mp4",
    bytes: sizeOf(resolved),
    title: title || basename(path),
    duration: Number.isFinite(duration) && duration > 0 ? duration : undefined,
    downloaded: true,
    cached,
  };
}

/** `1:23`, `83`, `1m23s` → seconds. Gemini wants a `123s` duration string. */
export function parseOffset(v: string): number {
  const s = v.trim();
  if (/^\d+(\.\d+)?$/.test(s)) return Number(s);
  const clock = s.match(/^(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/);
  if (clock) {
    return Number(clock[1] ?? 0) * 3600 + Number(clock[2]) * 60 + Number(clock[3]);
  }
  const units = s.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?$/i);
  if (units && (units[1] || units[2] || units[3])) {
    return Number(units[1] ?? 0) * 3600 + Number(units[2] ?? 0) * 60 + Number(units[3] ?? 0);
  }
  throw new VideoError(`cannot read '${v}' as a timestamp — use 90, 1:30, or 1m30s`);
}

/** Seconds → the `123s` form the API's video_metadata offsets take. */
export const toOffset = (seconds: number) => `${Math.max(0, seconds).toFixed(3).replace(/\.?0+$/, "")}s`;
