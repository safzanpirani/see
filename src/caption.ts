/**
 * Bulk captioning. Point it at a folder of images and it writes a stem-keyed
 * JSON file (and optionally the `.txt` sidecars that LoRA trainers expect).
 *
 * Everything here assumes the run will be interrupted at some point: results
 * are flushed after every image, and `resume` skips stems that already have a
 * caption of the same picture. Re-running the same command after a crash, a rate limit, or a batch
 * of new images costs only the missing ones.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { ask, KeysFailedError } from "./vlm.ts";
import { readSource } from "./image.ts";

/** Extensions Gemini accepts as image inputs. */
export const IMAGE_EXTS = [".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".tif", ".tiff", ".avif"];

export interface Target {
  /** Key in the output map — the filename without its extension. */
  stem: string;
  path: string;
}

export interface CaptionOptions {
  /** Token the trained model should learn, e.g. "ohwx woman". */
  trigger?: string;
  /** Replaces the built-in caption brief entirely. */
  prompt?: string;
  /** Extra guidance appended to the built-in brief (wardrobe notes, era, …). */
  extra?: string;
  /** Captions already written, keyed by stem. Those stems are skipped. */
  existing?: Record<string, string>;
  /** Stems in `existing` whose image could be neither read nor tied to its caption: each one fails. */
  unreadable?: ReadonlySet<string>;
  /** How many images in flight at once. */
  concurrency?: number;
  /** Attempts per image before giving up. */
  retries?: number;
  model?: string;
  keys?: string | string[];
  /** Called after every image, for progress reporting and incremental saving. */
  onResult?: (r: CaptionRecord, done: number, total: number) => void | Promise<void>;
}

export interface CaptionRecord {
  stem: string;
  path: string;
  caption?: string;
  error?: string;
  /** Hash of the image bytes a fresh caption was made from. */
  sha256?: string;
  ms: number;
  /** True when the stem was already captioned and we skipped the call. */
  skipped?: boolean;
}

export interface CaptionRun {
  captions: Record<string, string>;
  records: CaptionRecord[];
  failed: CaptionRecord[];
  skipped: number;
  ms: number;
}

/**
 * The default brief. It encodes the one rule that makes character-LoRA captions
 * work: describe only what VARIES between images. Anything constant (face,
 * hair, build, ethnicity) must live in the trigger token, not in words — spell
 * it out in the caption and the model learns the words instead of the subject.
 */
export function captionPrompt(opts: { trigger?: string; extra?: string } = {}): string {
  const trigger = opts.trigger?.trim();
  return [
    "Write a single-line training caption for this image.",
    trigger
      ? `Begin the caption with exactly: "${trigger}, "`
      : "Begin with the subject in two or three words.",
    "",
    "Format: <trigger>, wearing <clothing>, <pose and gaze>, <shot type> in <scene>.",
    "",
    "Rules:",
    "- Describe ONLY what varies between photos: clothing, pose, gaze, expression,",
    "  shot type, lighting, setting, props.",
    "- Never describe the subject's face, hair colour, hair length, body build, age or",
    "  ethnicity. Those are constant and belong to the trigger token, not the caption.",
    "- Name the shot type explicitly, using one of: close-up, portrait, upper body,",
    "  cowboy shot, full body, wide shot.",
    "- One line, lower case, comma-separated clauses, no trailing commentary, no markdown,",
    "  no quotes around the caption.",
    "- If the image shows no person, describe the subject matter with the same brevity.",
    opts.extra ? `\nAdditional context:\n${opts.extra}` : "",
  ].filter(Boolean).join("\n");
}

/**
 * Put the trigger token in front of a caption. The brief only asks the model to
 * do it, and a custom brief (`--prompt-file`) does not even ask, so the token is
 * enforced here: a caption without it teaches the model nothing about the subject.
 */
export function withTrigger(caption: string, trigger?: string): string {
  const token = trigger?.trim();
  if (!token) return caption;
  if (caption.slice(0, token.length).toLowerCase() !== token.toLowerCase()) return `${token}, ${caption}`;
  const rest = caption.slice(token.length);
  // "kij00nx" starts with "kij00n" but is another word.
  return /^[\p{L}\p{N}_]/u.test(rest) ? `${token}, ${caption}` : token + rest;
}

/** Shot-type vocabulary, ordered most specific first so "full body" wins over "body". */
const SHOT_TYPES = [
  "close-up", "closeup", "portrait", "upper body", "cowboy shot",
  "full body", "full-body", "wide shot",
] as const;

/**
 * Count shot types across captions. This is the cheap byproduct that decides
 * whether a full-body LoRA is trainable at all — under roughly 20 full-body
 * frames, full-body identity tends to collapse.
 */
export function shotTypeHistogram(captions: Record<string, string>): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const caption of Object.values(captions)) {
    const lower = caption.toLowerCase();
    const hit = SHOT_TYPES.find((s) => lower.includes(s));
    const key = hit ? hit.replace("closeup", "close-up").replace("full-body", "full body") : "unlabelled";
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

const nameClash = (a: string, b: string, stem: string) =>
  new Error(`${a} and ${b} share the name "${stem}"; ` +
    "caption them in separate runs with their own --out, or rename one");

/** Expand files, directories and a targets JSON into a de-duplicated target list. */
export function collectTargets(inputs: string[]): Target[] {
  const out: Target[] = [];
  const seen = new Set<string>();
  const byStem = new Map<string, string>();
  const push = (path: string, stem?: string) => {
    const abs = resolve(path);
    if (seen.has(abs)) return;
    seen.add(abs);
    const key = stem ?? basename(abs, extname(abs));
    // Captions are stored by this name: the second image would overwrite the
    // first one's caption, and a resumed run would give both the same text.
    const other = byStem.get(key);
    if (other) throw nameClash(other, abs, key);
    byStem.set(key, abs);
    out.push({ stem: key, path: abs });
  };

  for (const input of inputs) {
    let st;
    try {
      st = statSync(input);
    } catch {
      throw new Error(`no such file or directory: ${input}`);
    }
    if (st.isDirectory()) {
      for (const name of readdirSync(input).sort()) {
        if (IMAGE_EXTS.includes(extname(name).toLowerCase())) push(join(input, name));
      }
    } else if (extname(input).toLowerCase() === ".json") {
      // A targets file: {stem: path} or [{stem, path}] — the shape the existing
      // Codex captioning workflow already produces.
      const raw = JSON.parse(readFileSync(input, "utf8"));
      const entries: Array<[string, string]> = Array.isArray(raw)
        ? raw.map((e: Target) => [e.stem, e.path])
        : Object.entries(raw as Record<string, string>);
      for (const [stem, path] of entries) push(path, stem);
    } else {
      push(input);
    }
  }
  return out;
}

/** The image behind each stored caption, keyed by stem. */
export type Sources = Record<string, { path: string; sha256: string }>;

/** Kept beside the captions, whose own shape other tools read. */
const sourcesPath = (out: string) => `${out}.sources.json`;

const hashOf = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

/** Where the sources of exactly this captions text wait until the text itself is written. */
const pendingSourcesPath = (out: string, captions: Uint8Array | string) => `${sourcesPath(out)}.${hashOf(captions).slice(0, 16)}`;

/**
 * Check the captions in `out` against the images about to be captioned. A
 * caption whose image has changed is removed from `existing`, so it is made
 * again; one that belongs to a same-named image elsewhere is an error. So is one
 * without a recorded image (an older or hand-made file), unless `adopt` says
 * that these captions describe these images. An image without a record that
 * cannot be read either is only `unreadable`: its caption stays as it is.
 */
export async function matchSources(
  targets: Target[], existing: Record<string, string>, out: string, adopt = false,
): Promise<{ sources: Sources; unreadable: Set<string> }> {
  // A run that was stopped between its two writes left the matching record under the pending name.
  const pending = pendingSourcesPath(out, readFileSync(out));
  const file = existsSync(pending) ? pending : sourcesPath(out);
  let sources: Sources = {};
  if (existsSync(file)) {
    try {
      sources = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      throw new Error(`${file} exists but is not valid JSON — move it aside`);
    }
  }
  const unknown: string[] = [];
  const unreadable = new Set<string>();
  for (const { stem, path } of targets) {
    if (!(stem in existing)) continue;
    const known = sources[stem];
    // An image that is gone cannot have changed; its caption still stands.
    const sha256 = await readSource(path).then(hashOf, () => undefined);
    if (known && known.sha256 !== sha256) {
      if (known.path !== path) throw nameClash(known.path, path, stem);
      if (sha256) delete existing[stem];
    } else if (sha256) {
      if (!known) unknown.push(stem);
      sources[stem] = { path, sha256 };
    } else {
      unreadable.add(stem);
    }
  }
  if (unknown.length && !adopt) {
    throw new Error(`no record of the image behind ${unknown.length} caption(s) in ${out} ` +
      `(${unknown.slice(0, 3).join(", ")}${unknown.length > 3 ? ", …" : ""}): ` +
      "pass --adopt (MCP: adopt) if they describe these images, or use another --out to caption them anew");
  }
  return { sources, unreadable };
}

const sortedJson = (record: Record<string, unknown>) =>
  JSON.stringify(Object.fromEntries(Object.keys(record).sort().map((k) => [k, record[k]])), null, 2) + "\n";

/**
 * Write the captions and the images they belong to. Sorted keys: the files are
 * rewritten after every image, so stable ordering keeps the diffs (and any git
 * history of the dataset) readable. The sources go first, under a name that
 * counts only once these very captions are in place, so a run stopped at any
 * point leaves captions and sources that match.
 */
export function saveCaptions(out: string, captions: Record<string, string>, sources: Sources): void {
  const text = sortedJson(captions);
  const pending = pendingSourcesPath(out, text);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(pending, sortedJson(sources));
  writeFileSync(out, text);
  renameSync(pending, sourcesPath(out));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Caption every target, `concurrency` at a time, flushing as it goes. */
export async function captionAll(targets: Target[], opts: CaptionOptions = {}): Promise<CaptionRun> {
  const t0 = Date.now();
  const concurrency = Math.max(1, opts.concurrency ?? 4);
  const retries = Math.max(1, opts.retries ?? 3);
  const prompt = opts.prompt ?? captionPrompt({ trigger: opts.trigger, extra: opts.extra });
  const captions: Record<string, string> = { ...(opts.existing ?? {}) };
  const records: CaptionRecord[] = [];

  let next = 0;
  let done = 0;
  const total = targets.length;

  const worker = async () => {
    while (true) {
      const i = next++;
      if (i >= total) return;
      const target = targets[i]!;
      const started = Date.now();

      if (opts.unreadable?.has(target.stem)) {
        const rec: CaptionRecord = { ...target, error: "cannot read the image, so its stored caption is not tied to it", ms: 0 };
        records.push(rec);
        await opts.onResult?.(rec, ++done, total);
        continue;
      }

      if (opts.existing && target.stem in opts.existing) {
        // An earlier run may have been made without the trigger.
        const caption = withTrigger(opts.existing[target.stem]!, opts.trigger);
        captions[target.stem] = caption;
        const rec: CaptionRecord = { ...target, caption, ms: 0, skipped: true };
        records.push(rec);
        await opts.onResult?.(rec, ++done, total);
        continue;
      }

      let rec: CaptionRecord | undefined;
      for (let attempt = 1; attempt <= retries; attempt++) {
        try {
          const bytes = await readSource(target.path);
          const r = await ask(bytes, { prompt, model: opts.model, keys: opts.keys });
          const text = tidy(r.text);
          if (!text) throw new Error("model returned an empty caption");
          const caption = withTrigger(text, opts.trigger);
          captions[target.stem] = caption;
          rec = { ...target, caption, sha256: hashOf(bytes), ms: Date.now() - started };
          break;
        } catch (e) {
          // A batch log has one line per image; keep the per-key reasons in it.
          const message = e instanceof KeysFailedError ? e.summary : e instanceof Error ? e.message : String(e);
          if (attempt === retries) {
            rec = { ...target, error: message, ms: Date.now() - started };
          } else {
            // Rate limits are the common failure in a long run; back off rather
            // than burning the remaining attempts in the same second.
            await sleep(Math.min(30_000, 1000 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 500));
          }
        }
      }
      records.push(rec!);
      await opts.onResult?.(rec!, ++done, total);
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, total || 1) }, worker));

  records.sort((a, b) => a.stem.localeCompare(b.stem));
  return {
    captions,
    records,
    failed: records.filter((r) => r.error),
    skipped: records.filter((r) => r.skipped).length,
    ms: Date.now() - t0,
  };
}

/** Models like to wrap captions in quotes, prefixes and markdown. Strip that. */
export function tidy(text: string): string {
  // Fences come off FIRST: when a model wraps the caption in ```…```, the first
  // non-empty line is the fence itself, and picking that line first yields "".
  const body = text.trim()
    .replace(/^```[a-z]*\s*/i, "")
    .replace(/```\s*$/, "");
  let s = body.split("\n").map((l) => l.trim()).filter(Boolean)[0] ?? "";
  const unquote = (v: string) => v.replace(/^["'“”‘’]+|["'“”‘’]+$/g, "").trim();
  // Quotes can sit either side of a "Caption:" prefix, so unquote around it.
  s = unquote(s).replace(/^(caption|answer)\s*[:\-]\s*/i, "");
  return unquote(s);
}
