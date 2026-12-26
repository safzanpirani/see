#!/usr/bin/env bun
/**
 * see-mcp — image, OCR and video tools over Model Context Protocol stdio.
 *
 * Run:   bun run src/mcp.ts
 * Register with Claude Code:
 *        claude mcp add see -- bun run /path/to/see/src/mcp.ts
 *
 * stdio rule: nothing but JSON-RPC may touch stdout — diagnostics go to stderr.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { probe, readSource, redactUrls } from "./image.ts";
import { ask, DEFAULT_MODEL, DEFAULT_PROMPT } from "./vlm.ts";
import { parseOffset } from "./video.ts";
import { watch } from "./watch.ts";
import { availableBackends, BACKENDS, ocrImage } from "./ocr.ts";
import { captionAll, collectTargets, matchSources, saveSources, shotTypeHistogram } from "./caption.ts";
import type { Sources } from "./caption.ts";
import type { BackendName } from "./ocr.ts";

const text = (t: string, isError = false) =>
  ({ content: [{ type: "text" as const, text: t || "(no output)" }], isError });

const failure = (e: unknown) => text(redactUrls(e instanceof Error ? e.message : String(e)), true);

export function buildServer(): McpServer {
  const server = new McpServer({ name: "see", version: "0.1.0" });

  server.registerTool("see_info", {
    title: "Inspect image dimensions",
    description: "Report an image's pixel dimensions and format using Bun.Image metadata.",
    inputSchema: {
      source: z.string().describe("Path to an image file, or an http(s) URL."),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async ({ source }) => {
    try {
      const m = await probe(await readSource(source));
      return text(`${source}\n  ${m.width}x${m.height}  ${m.format}` +
        `\n  aspect ${(m.width / (m.height || 1)).toFixed(2)}`);
    } catch (e) {
      return failure(e);
    }
  });

  server.registerTool("see_ocr", {
    title: "Extract text from an image (local, no model)",
    description:
      "Run the operating system's own text recogniser over an image and return the text: " +
      "Vision.framework on macOS, Windows.Media.Ocr on Windows, Tesseract on Linux. Local, " +
      "offline, no API call, typically under a second. Use this FIRST whenever you only need the " +
      "words — logs, code, stack traces, error dialogs, documents, dense UI labels. It returns " +
      "strings with no understanding: for what an image MEANS, which element is highlighted, or " +
      "what a photo depicts, use see_ask instead.",
    inputSchema: {
      source: z.string().describe("Path to an image file, or an http(s) URL."),
      backend: z.enum(BACKENDS as [BackendName, ...BackendName[]]).optional()
        .describe("Force a backend. Omit to use the best one this machine has."),
      languages: z.string().optional()
        .describe("Comma-separated language codes, e.g. 'en-US' (Vision/Windows) or 'eng' (Tesseract)."),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async ({ source, backend, languages }) => {
    try {
      const r = await ocrImage(source, {
        backend,
        languages: languages?.split(",").map((l) => l.trim()).filter(Boolean),
      });
      if (!r.lines.length) {
        return text(`${r.backend} found no text in ${source}. If the image is a photo, a diagram, ` +
          "or the text is very small, call see_ask instead.");
      }
      return text(`${r.backend} · ${r.lines.length} lines · ${r.ms}ms\n\n${r.text}`);
    } catch (e) {
      return failure(e);
    }
  });

  server.registerTool("see_ocr_backends", {
    title: "List available OCR backends",
    description: "Report which local OCR engines this machine can use, best first. Useful when " +
      "see_ocr fails and you need to know whether anything is installed at all.",
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async () => {
    const have = await availableBackends();
    return text(have.length
      ? have.map((b, i) => `${i === 0 ? "→" : " "} ${b}`).join("\n")
      : "none — install tesseract (brew/apt/choco install tesseract) or run `bun add tesseract.js`");
  });

  server.registerTool("see_caption", {
    title: "Bulk-caption an image set",
    description:
      "Caption a whole folder of images into a stem-keyed JSON file, for LoRA/training datasets. " +
      "Use this INSTEAD of captioning image-by-image yourself once there is more than a handful — " +
      "it runs concurrently, retries rate limits, resumes (stems already in the output file are " +
      "skipped, so new images cost only themselves), and reports a shot-type histogram. The default " +
      "brief describes only what VARIES between photos and never the subject's face/hair/build, " +
      "which is what keeps identity in the trigger token instead of leaking into words.",
    inputSchema: {
      inputs: z.array(z.string()).min(1)
        .describe("Directories, image files, or a targets .json ({stem: path} or [{stem, path}])."),
      out: z.string().describe("Output JSON path, keyed by file stem."),
      trigger: z.string().optional().describe("LoRA trigger token to begin every caption with."),
      extra: z.string().optional().describe("Extra context appended to the brief (era, wardrobe, notes)."),
      prompt: z.string().optional().describe("Replace the built-in caption brief entirely."),
      concurrency: z.number().int().min(1).max(16).optional().describe("Images in flight (default 4)."),
      adopt: z.boolean().optional()
        .describe("Keep captions in `out` that no earlier run tied to an image, such as hand-made ones."),
      txt: z.boolean().optional().describe("Also write <stem>.txt beside each image (kohya/diffusers)."),
    },
    annotations: { readOnlyHint: false, openWorldHint: true },
  }, async ({ inputs, out, trigger, extra, prompt, concurrency, adopt, txt }) => {
    try {
      const targets = collectTargets(inputs);
      if (!targets.length) return text(`no images found in: ${inputs.join(", ")}`, true);
      const existing = await Bun.file(out).exists()
        ? await Bun.file(out).json() as Record<string, string>
        : undefined;
      const sources: Sources = existing ? await matchSources(targets, existing, out, adopt) : {};
      const acc: Record<string, string> = { ...(existing ?? {}) };
      const flush = async () => {
        await Bun.write(out, JSON.stringify(
          Object.fromEntries(Object.keys(acc).sort().map((k) => [k, acc[k]!])), null, 2) + "\n");
        saveSources(out, sources);
      };
      const run = await captionAll(targets, {
        trigger, extra, prompt, existing, concurrency,
        onResult: async (r) => {
          if (r.caption && !r.skipped) {
            acc[r.stem] = r.caption;
            sources[r.stem] = { path: r.path, sha256: r.sha256! };
            await flush();
          }
        },
      });
      Object.assign(acc, run.captions);
      await flush();
      if (txt) {
        for (const r of run.records) {
          if (r.caption) await Bun.write(r.path.replace(/\.[^.]+$/, "") + ".txt", r.caption + "\n");
        }
      }
      const shots = Object.entries(shotTypeHistogram(run.captions))
        .sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(" · ");
      const failed = run.failed.length
        ? `\n${run.failed.length} failed (re-run to retry only those): ` +
          run.failed.map((f) => `${f.stem} — ${f.error}`).join("; ")
        : "";
      return text(
        `wrote ${Object.keys(run.captions).length} captions to ${out} ` +
        `(${run.skipped} already done, ${run.ms}ms)\nshot types: ${shots}${failed}`);
    } catch (e) {
      return failure(e);
    }
  });

  server.registerTool("see_ask", {
    title: "Ask a vision model about an image",
    description:
      "Send the image to a real vision model and get prose back. Use it when you need UNDERSTANDING: " +
      "what a photo shows, which control is disabled, what a chart implies, how a layout should be " +
      "rebuilt. For plain text extraction prefer see_ocr, which is local, free and faster — fall back " +
      "here when OCR returns nothing, mangles the text, or the question is not answerable from " +
      "strings alone. Images only — for a video file or a video link, call see_video.",
    inputSchema: {
      source: z.string().describe("Path to an image file, or an http(s) URL."),
      question: z.string().optional()
        .describe("What to ask. Omit for a full description plus a verbatim text transcript."),
      model: z.string().optional().describe(`Vision model (default ${DEFAULT_MODEL}).`),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async ({ source, question, model }) => {
    try {
      const bytes = await readSource(source);
      const r = await ask(bytes, { prompt: question ?? DEFAULT_PROMPT, model });
      return text(r.text);
    } catch (e) {
      return failure(e);
    }
  });

  server.registerTool("see_video", {
    title: "Watch a video",
    description:
      "Watch a video and get prose back: what happens, with timestamps, plus spoken dialogue and " +
      "on-screen text transcribed. Takes a local video file, a direct video URL, or a link to " +
      "YouTube, Instagram, TikTok, X, Reddit, Vimeo and anything else yt-dlp handles — paste the " +
      "link as-is, it is downloaded for you. This is the ONLY way for you to see moving pictures; " +
      "do not try to read video frames with see_ocr. Long video is " +
      "expensive, so use start/end to watch one section when you already know roughly where to " +
      "look, and ask a specific question rather than taking the default full description.",
    inputSchema: {
      source: z.string()
        .describe("A video file path, a direct video URL, or a page link (YouTube, Instagram, TikTok…)."),
      question: z.string().optional()
        .describe("What to ask about the video. Omit for a full timestamped description + transcript."),
      start: z.string().optional().describe("Start of the window to watch: '90', '1:30' or '1m30s'."),
      end: z.string().optional().describe("End of the window to watch, same formats as start."),
      fps: z.number().min(0.01).max(10).optional()
        .describe("Frames sampled per second (default 1). Raise for fast action, lower for long talks."),
      model: z.string().optional().describe(`Vision model (default ${DEFAULT_MODEL}).`),
    },
    annotations: { readOnlyHint: false, openWorldHint: true },
  }, async ({ source, question, start, end, fps, model }) => {
    try {
      const startSeconds = start === undefined ? undefined : parseOffset(start);
      const endSeconds = end === undefined ? undefined : parseOffset(end);
      if (startSeconds !== undefined && endSeconds !== undefined && endSeconds <= startSeconds) {
        return text(`end (${endSeconds}s) must come after start (${startSeconds}s)`, true);
      }
      const r = await watch(source, {
        prompt: question, model, startSeconds, endSeconds, fps,
        // stdio server: never let yt-dlp's chatter near stdout.
        onProgress: (line) => console.error(redactUrls(line)),
      });
      const s = r.source;
      const header = [
        s.title ?? source,
        s.duration ? `${Math.round(s.duration)}s` : undefined,
        s.kind === "youtube" ? "streamed by Gemini" : s.downloaded ? "downloaded with yt-dlp" : "local file",
        r.model,
      ].filter(Boolean).join(" · ");
      return text(`${header}\n\n${r.text}`);
    } catch (e) {
      return failure(e);
    }
  });

  return server;
}

if (import.meta.main) {
  const server = buildServer();
  await server.connect(new StdioServerTransport());
  console.error("see-mcp (stdio) ready");
}
