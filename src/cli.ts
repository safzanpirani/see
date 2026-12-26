#!/usr/bin/env bun
/**
 * see — look at an image without eyes.
 *
 *   see <image|url|-> [question…]  ask a vision model (the default)
 *   see ask <src> [question…]      explicit form of the same command
 *   see video <src|link> [q…]      watch a video, or a link yt-dlp can fetch
 *   see info <src>                 dimensions / format
 */
import { statSync } from "node:fs";
import { extname } from "node:path";
import { probe, readSource, redactUrls } from "./image.ts";
import { ask, DEFAULT_MODEL, DEFAULT_PROMPT, DEFAULT_VIDEO_PROMPT, FALLBACK_MODEL, resolveKeys } from "./vlm.ts";
import { isHttpUrl, looksLikeVideo, parseOffset, VIDEO_EXTS } from "./video.ts";
import { watch } from "./watch.ts";
import { availableBackends, BACKENDS, ocrImage } from "./ocr.ts";
import {
  captionAll, captionPrompt, collectTargets, IMAGE_EXTS, matchSources, saveSources, shotTypeHistogram,
} from "./caption.ts";
import type { Sources } from "./caption.ts";
import type { BackendName } from "./ocr.ts";

const A = {
  g: (s: string) => `\x1b[32m${s}\x1b[0m`, r: (s: string) => `\x1b[31m${s}\x1b[0m`,
  y: (s: string) => `\x1b[33m${s}\x1b[0m`, d: (s: string) => `\x1b[90m${s}\x1b[0m`,
  b: (s: string) => `\x1b[1m${s}\x1b[0m`,
};
function die(m: string): never {
  console.error(A.r("✗ " + redactUrls(m)));
  process.exit(1);
}

const HELP = `${A.b("see")} — look at an image without eyes

  ${A.b("see")} <image|url|-> [question…] ask a vision model (default)
  ${A.b("see")} video <file|link> [q…]     watch a video — YouTube, Instagram, TikTok, a path
  ${A.b("see")} caption <dir|imgs…>        bulk-caption a training set → JSON + .txt
  ${A.b("see")} ocr <src>                  extract text locally, no model, no network
  ${A.b("see")} ask <src> [question…]     ask a vision model (${DEFAULT_MODEL})
  ${A.b("see")} info <src>                source dimensions / format

caption flags
      --out FILE         stem-keyed JSON output (default captions.json)
      --trigger TOK      LoRA trigger token to prefix every caption with
      --txt              also write <stem>.txt beside each image (kohya/diffusers)
      --resume           skip stems already present in --out (default; --no-resume to redo)
      --adopt            keep captions in --out that no earlier run tied to an image
      --concurrency N    images in flight (default 4)
      --prompt-file F    replace the built-in caption brief
      --extra TEXT       append context to the brief (era, wardrobe, character notes)
      --dry-run          list what would be captioned, print the brief, call nothing

video flags
      --start T          skip to T (90, 1:30 or 1m30s)
      --end T            stop at T
      --fps N            frames sampled per second (default 1; raise for fast action)
      --max-height N     cap the yt-dlp download at N pixels tall (default 720)
      --download         fetch YouTube with yt-dlp instead of letting Gemini stream it
      --cookies-from B   pass --cookies-from-browser B to yt-dlp (private/logged-in posts)
      --refresh          re-download even if the clip is already cached

ocr flags
      --backend B        force ${BACKENDS.join("|")} (default: best available)
      --lang L[,L2]      recognition languages (e.g. en-US, or eng for tesseract)
      --backends         list which OCR backends this machine can use

vision-model flags
      --model NAME       vision model (default ${DEFAULT_MODEL}; pinning it
                         disables the ${FALLBACK_MODEL} retry on quota)
      --key K[,K2]       API key(s); else $SEE_API_KEYS / $GEMINI_API_KEY / ~/.config/see/key

output flags
  -o, --out FILE         write to a file instead of stdout
  -q, --quiet            no stderr info header
      --json             emit {source, question, answer} as JSON

reading text? ${A.b("see ocr")} is local, free and offline — it uses the OS text
  recogniser (Vision on macOS, Windows.Media.Ocr on Windows, Tesseract on Linux).
  ${A.b("see ask")} costs an API call but understands what it is looking at.

examples
  see shot.png                                 # describe an image
  see diagram.png "explain the data flow"      # ask a specific question
  see https://share.safzan.dev/slQAA8YB.webp   # URLs work directly
  see ocr shot.png                            # just the text, offline
  see ask shot.png                            # full description + text transcript
  see ask photo.jpg "what model is the laptop?"
  see https://youtu.be/dQw4w9WgXcQ            # a pasted video link just plays
  see video clip.mp4 "when does the UI glitch?"
  see video https://www.instagram.com/reel/C1x2y3z/ --start 0:10 --end 0:40
  cat shot.png | see - -q > description.txt`;

/** Pull a boolean flag out of argv in place. */
function pullFlag(args: string[], ...names: string[]): boolean {
  let found = false;
  for (const n of names) {
    const i = args.indexOf(n);
    if (i >= 0) {
      args.splice(i, 1);
      found = true;
    }
  }
  return found;
}

/**
 * Pull `--flag value` (or `--flag=value`) out of argv in place. With
 * `optional`, a bare flag yields `true` so callers can apply their default.
 */
function pullVal(args: string[], names: string[], optional = false): string | true | undefined {
  for (const n of names) {
    const i = args.findIndex((a) => a === n || a.startsWith(n + "="));
    if (i < 0) continue;
    const arg = args[i]!;
    if (arg.includes("=")) {
      args.splice(i, 1);
      return arg.slice(arg.indexOf("=") + 1);
    }
    const next = args[i + 1];
    if (next === undefined || (next.startsWith("-") && next !== "-")) {
      if (!optional) die(`${n} needs a value`);
      args.splice(i, 1);
      return true;
    }
    args.splice(i, 2);
    return next;
  }
  return undefined;
}

function num(v: string | true | undefined, flag: string, def: number, min = -Infinity): number {
  if (v === undefined) return def;
  if (v === true) die(`${flag} needs a value`);
  const n = Number(v);
  if (!Number.isFinite(n) || n < min) {
    die(`${flag} needs a number${min > -Infinity ? ` ≥ ${min}` : ""} (got '${v}')`);
  }
  return n;
}

/** Run a VLM call with a spinner-free progress line on stderr. */
async function askVlm(
  src: string, question: string | undefined,
  o: { model?: string; key?: string; quiet: boolean },
): Promise<string> {
  const bytes = await readSource(src);
  const keys = resolveKeys(o.key);
  const r = await ask(bytes, {
    prompt: question,
    model: o.model,
    keys: o.key,
    onAttempt: ({ index, total, model }) => {
      if (!o.quiet && index > 0) console.error(A.y(`… key ${index + 1}/${total} (${model})`));
    },
  });
  if (!o.quiet) {
    console.error(A.d(`${r.model} · key ${r.keyIndex + 1}/${keys.length}` +
      (r.attempts.length ? ` · ${r.attempts.length} key(s) skipped` : "")));
  }
  return r.text;
}

/** `.ts` next to a question is a TypeScript file far more often than a video. */
const MEDIA_EXTS = [...IMAGE_EXTS, ...VIDEO_EXTS].filter((ext) => ext !== ".ts");

/** True when one whole argument is something `see` could read: a URL, stdin, or an image or video file. */
async function namesSource(arg: string): Promise<boolean> {
  if (arg === "-" || /^https?:\/\/\S+$/i.test(arg)) return true;
  try {
    if (!statSync(arg).isFile()) return false;
  } catch {
    return false;   // no such file, or a question too long to be a file name
  }
  if (MEDIA_EXTS.includes(extname(arg).toLowerCase())) return true;
  return probe(await Bun.file(arg).slice(0, 65536).bytes()).then(() => true, () => false);
}

/** Never the URL itself: a signed one is a secret, wherever in it the signature is. */
const argName = (arg: string) => isHttpUrl(arg) ? "a URL" : arg === "-" ? "- (stdin)" : arg;

/** Everything after the source is the question; a second source in there would never be sent. */
async function questionFrom(args: string[], kind: "image" | "video" = "image"): Promise<string> {
  for (const arg of args) {
    if (await namesSource(arg)) {
      die(`unexpected second source: ${argName(arg)} (see reads one ${kind} per call; put the question in quotes if this is part of it)`);
    }
  }
  return args.join(" ").trim();
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 0 || pullFlag(args, "-h", "--help", "help")) {
    console.log(HELP);
    return;
  }
  if (pullFlag(args, "-v", "--version")) {
    console.log((await Bun.file(new URL("../package.json", import.meta.url)).json()).version);
    return;
  }

  if (args[0] === "info") {
    const src = args[1] ?? die("info needs an image");
    await questionFrom(args.slice(2));
    const meta = await probe(await readSource(src));
    console.log(`${A.b(src)}\n  ${meta.width}x${meta.height}  ${meta.format}`);
    return;
  }

  const quiet = pullFlag(args, "-q", "--quiet");
  const json = pullFlag(args, "--json");
  const out = pullVal(args, ["-o", "--out"]);
  const modelFlag = pullVal(args, ["--model"]);
  const keyFlag = pullVal(args, ["--key", "--keys"]);
  const model = modelFlag === true || modelFlag === undefined ? undefined : modelFlag;
  const key = keyFlag === true || keyFlag === undefined ? undefined : keyFlag;

  if (args[0] === "caption") {
    args.shift();
    const outPath = out === undefined || out === true ? "captions.json" : out;
    const triggerRaw = pullVal(args, ["--trigger"]);
    const trigger = triggerRaw === undefined || triggerRaw === true ? undefined : String(triggerRaw);
    const extraRaw = pullVal(args, ["--extra"]);
    const extra = extraRaw === undefined || extraRaw === true ? undefined : String(extraRaw);
    const promptFile = pullVal(args, ["--prompt-file"]);
    const wantTxt = pullFlag(args, "--txt");
    const noResume = pullFlag(args, "--no-resume");
    const adopt = pullFlag(args, "--adopt");
    pullFlag(args, "--resume");   // the default; accepted for explicitness
    const dryRun = pullFlag(args, "--dry-run");
    const concurrency = num(pullVal(args, ["--concurrency", "-j"]), "--concurrency", 4, 1);
    const retries = num(pullVal(args, ["--retries"]), "--retries", 3, 1);

    const leftoverFlags = args.filter((a) => a.startsWith("-") && a !== "-");
    if (leftoverFlags.length) die(`unknown flag: ${leftoverFlags[0]}`);
    const inputs = args.filter((a) => !a.startsWith("-"));
    if (!inputs.length) die("caption needs a directory, image files, or a targets .json");

    const prompt = promptFile && promptFile !== true
      ? await Bun.file(String(promptFile)).text()
      : undefined;
    const targets = collectTargets(inputs);
    if (!targets.length) die(`no images found in: ${inputs.join(", ")}`);

    // Resume by default: a bulk run WILL be interrupted, and re-paying for
    // captions you already have is the expensive mistake.
    let existing: Record<string, string> | undefined;
    if (!noResume && await Bun.file(outPath).exists()) {
      try {
        existing = await Bun.file(outPath).json();
      } catch {
        die(`${outPath} exists but is not valid JSON — move it aside or pass --no-resume`);
      }
    }
    const sources: Sources = existing ? await matchSources(targets, existing, outPath, adopt) : {};
    const todo = targets.filter((t) => !(existing && t.stem in existing));

    if (dryRun) {
      console.log(`${targets.length} image(s), ${todo.length} to caption, ` +
        `${targets.length - todo.length} already in ${outPath}`);
      for (const t of todo.slice(0, 20)) console.log(`  ${t.stem}  ${A.d(t.path)}`);
      if (todo.length > 20) console.log(A.d(`  … and ${todo.length - 20} more`));
      console.log(A.d("\n── brief ──\n") + (prompt ?? captionPrompt({ trigger, extra })));
      return;
    }

    if (!quiet) {
      console.error(A.d(`${todo.length} to caption (${targets.length - todo.length} already done) ` +
        `· ${concurrency} at a time · → ${outPath}`));
    }

    // Flush after every image so a crash, a rate limit or a Ctrl-C keeps the work.
    // The accumulator lives here rather than reading back from the run, which
    // does not exist yet while its own callbacks are firing.
    const acc: Record<string, string> = { ...(existing ?? {}) };
    // Sorted keys: this file is rewritten after every image, so stable ordering
    // keeps the diffs (and any git history of the dataset) readable.
    const flush = async () => {
      await Bun.write(outPath, JSON.stringify(
        Object.fromEntries(Object.keys(acc).sort().map((k) => [k, acc[k]!])), null, 2) + "\n");
      saveSources(outPath, sources);
    };

    const run = await captionAll(targets, {
      trigger, extra, prompt, existing, concurrency, retries, model, keys: key,
      onResult: async (r, done, total) => {
        if (r.caption && !r.skipped) {
          acc[r.stem] = r.caption;
          sources[r.stem] = { path: r.path, sha256: r.sha256! };
          await flush();
        }
        if (quiet) return;
        const label = r.error ? A.r("✗") : r.skipped ? A.d("·") : A.g("✓");
        const body = r.error ? A.r(r.error.split("\n")[0]!) : A.d((r.caption ?? "").slice(0, 90));
        console.error(`${label} ${String(done).padStart(String(total).length)}/${total} ${r.stem} ${body}`);
      },
    });
    Object.assign(acc, run.captions);
    await flush();

    if (wantTxt) {
      for (const r of run.records) {
        if (!r.caption) continue;
        await Bun.write(r.path.replace(/\.[^.]+$/, "") + ".txt", r.caption + "\n");
      }
    }

    // The output file may also hold captions of other folders; report on this run's images only.
    const mine = run.records.filter((r) => r.caption);
    const histogram = shotTypeHistogram(Object.fromEntries(mine.map((r) => [r.stem, r.caption!])));
    if (json) {
      console.log(JSON.stringify({
        out: outPath, total: targets.length, captioned: mine.length,
        skipped: run.skipped, failed: run.failed.map((f) => ({ stem: f.stem, error: f.error })),
        shotTypes: histogram, ms: run.ms,
      }, null, 2));
    } else {
      const shots = Object.entries(histogram).sort((a, b) => b[1] - a[1])
        .map(([k, v]) => `${k} ${v}`).join(" · ");
      console.log(`shot types: ${shots}`);
      const fullBody = (histogram["full body"] ?? 0) + (histogram["wide shot"] ?? 0);
      if (fullBody < 20) {
        console.log(A.y(`only ${fullBody} full-body/wide frames — full-body identity usually ` +
          "collapses below ~20, so add more before training on them"));
      }
      if (run.failed.length) {
        console.log(A.r(`${run.failed.length} failed: ${run.failed.map((f) => f.stem).join(", ")}`));
        console.log(A.d("re-run the same command to retry only those"));
      }
    }
    // Sentinel for scripted/backgrounded runs to grep: `CAPTIONS_WRITTEN [0-9]+`.
    console.log(`CAPTIONS_WRITTEN ${mine.length}`);
    if (run.failed.length) process.exitCode = 1;
    return;
  }

  if (args[0] === "ocr" || pullFlag(args, "--backends")) {
    const listOnly = args[0] !== "ocr";
    if (!listOnly) args.shift();
    if (listOnly || pullFlag(args, "--backends")) {
      const have = await availableBackends();
      console.log(have.length
        ? have.map((b, i) => `${i === 0 ? A.g("→") : " "} ${b}`).join("\n")
        : A.y("none — install tesseract, or `bun add tesseract.js`"));
      if (!args.length) return;
    }
    const backendRaw = pullVal(args, ["--backend"]);
    const backend = backendRaw === undefined || backendRaw === true
      ? undefined
      : backendRaw as BackendName;
    if (backend && !BACKENDS.includes(backend)) {
      die(`--backend must be one of ${BACKENDS.join(", ")} (got '${backend}')`);
    }
    const langRaw = pullVal(args, ["--lang", "--langs"]);
    const languages = langRaw === undefined || langRaw === true
      ? undefined
      : String(langRaw).split(",").map((l) => l.trim()).filter(Boolean);
    const images = args.filter((a) => !a.startsWith("-") || a === "-");
    const src = images[0] ?? die("ocr needs an image");
    if (images.length > 1) die(`unexpected argument: ${argName(images[1]!)} (see reads one image per call)`);
    const r = await ocrImage(src, { backend, languages });
    const payload = json
      ? JSON.stringify({ source: src, backend: r.backend, ms: r.ms, lines: r.lines }, null, 2)
      : r.text;
    if (out && out !== true) await Bun.write(String(out), payload + "\n");
    else console.log(payload);
    if (!quiet && !json) console.error(A.d(`${r.backend} · ${r.lines.length} lines · ${r.ms}ms`));
    return;
  }

  // `see ask clip.mp4` means the same thing as `see video clip.mp4`.
  if (args[0] === "ask" && args[1] !== undefined && looksLikeVideo(args[1])) args[0] = "video";

  // `see video <src> [question…]`, and a bare `see <youtube|instagram|…link>`,
  // which is what people actually type after copying a link.
  if (args[0] === "video" || args[0] === "watch" ||
      (args[0] !== undefined && !args[0].startsWith("-") && looksLikeVideo(args[0]))) {
    const explicit = args[0] === "video" || args[0] === "watch";
    if (explicit) args.shift();
    const time = (names: string[]) => {
      const v = pullVal(args, names);
      if (v === undefined) return undefined;
      if (v === true) die(`${names[0]} needs a timestamp`);
      try {
        return parseOffset(String(v));
      } catch (e) {
        die(e instanceof Error ? e.message : String(e));
      }
    };
    const startSeconds = time(["--start", "--from", "--ss"]);
    const endSeconds = time(["--end", "--to"]);
    const fpsRaw = pullVal(args, ["--fps"]);
    const fps = fpsRaw === undefined ? undefined : num(fpsRaw, "--fps", 1, 0.01);
    const maxHeight = num(pullVal(args, ["--max-height", "--height"]), "--max-height", 720, 144);
    const download = pullFlag(args, "--download", "--dl");
    const refresh = pullFlag(args, "--refresh", "--no-cache");
    const cookiesRaw = pullVal(args, ["--cookies-from", "--cookies-from-browser"]);
    const cookiesFrom = cookiesRaw === undefined || cookiesRaw === true ? undefined : String(cookiesRaw);

    const leftoverFlags = args.filter((a) => a.startsWith("-") && a !== "-");
    if (leftoverFlags.length) die(`unknown flag: ${leftoverFlags[0]}`);
    const src = args.shift() ?? die("video needs a file or a link");
    const question = await questionFrom(args, "video") || undefined;

    if (startSeconds !== undefined && endSeconds !== undefined && endSeconds <= startSeconds) {
      die(`--end (${endSeconds}s) must come after --start (${startSeconds}s)`);
    }

    // yt-dlp is chatty; collapse its percentage spam to one line per 10%.
    let lastPct = -100;
    const r = await watch(src, {
      prompt: question, model, keys: key, startSeconds, endSeconds, fps,
      maxHeight, download, refresh, cookiesFrom,
      onProgress: (line) => {
        if (quiet) return;
        const pct = line.match(/^\[download\]\s+(\d+(?:\.\d+)?)%/);
        if (pct) {
          const p = Number(pct[1]);
          if (p - lastPct < 10 && p < 100) return;
          lastPct = p;
        }
        console.error(A.d("· " + redactUrls(line)));
      },
      onAttempt: ({ index, total, model: m }) => {
        if (!quiet && index > 0) console.error(A.y(`… key ${index + 1}/${total} (${m})`));
      },
    });

    const s = r.source;
    const payload = json
      ? JSON.stringify({
          source: src, question: question ?? DEFAULT_VIDEO_PROMPT, answer: r.text, model: r.model,
          video: {
            kind: s.kind, path: s.path, url: s.url, title: s.title,
            duration: s.duration, bytes: s.bytes, downloaded: s.downloaded, cached: s.cached,
          },
          ...(r.youtubeFallback ? { youtubeFallback: r.youtubeFallback } : {}),
        }, null, 2)
      : r.text;
    if (out && out !== true) await Bun.write(String(out), payload + "\n");
    else console.log(payload);
    if (!quiet && !json) {
      const bits = [
        r.model,
        s.kind === "youtube" ? "streamed by Gemini" : s.cached ? "cached" : s.downloaded ? "downloaded" : "local file",
        s.duration ? `${Math.round(s.duration)}s` : undefined,
        s.bytes ? `${(s.bytes / 1024 / 1024).toFixed(1)} MB` : undefined,
      ].filter(Boolean);
      console.error(A.d(bits.join(" · ")));
      if (s.path) console.error(A.d(s.path));
    }
    return;
  }

  // `see ask <src> [question…]` — everything after the source is the question.
  if (args[0] === "ask") {
    args.shift();
    const src = args.shift() ?? die("ask needs an image");
    const question = await questionFrom(args) || DEFAULT_PROMPT;
    const answer = await askVlm(src, question, { model, key, quiet });
    const payload = json ? JSON.stringify({ source: src, question, answer }, null, 2) : answer;
    if (out && out !== true) await Bun.write(String(out), payload + "\n");
    else console.log(payload);
    return;
  }

  const leftover = args.filter((a) => a.startsWith("-") && a !== "-");
  if (leftover.length) die(`unknown flag: ${leftover[0]}`);
  const src = args.shift() ?? die("need an image path, URL, or - for stdin");
  const question = await questionFrom(args) || DEFAULT_PROMPT;
  const answer = await askVlm(src, question, { model, key, quiet });
  const payload = json ? JSON.stringify({ source: src, question, answer }, null, 2) : answer;
  if (out && out !== true) await Bun.write(String(out), payload + "\n");
  else console.log(payload);
}

main().catch((e) => die(e instanceof Error ? e.message : String(e)));
