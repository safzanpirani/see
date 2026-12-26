/**
 * The one function both frontends call to watch something. Takes whatever the
 * user pasted, gets a video in front of the model, and returns prose.
 *
 * The only real decision here is the YouTube one: Gemini can stream a public
 * YouTube video itself, which is free and instant, but refuses private,
 * age-gated, region-locked and members-only ones. Rather than make the user
 * work out which they have, we try the free path and drop to yt-dlp when it
 * bounces.
 */
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { askVideo } from "./vlm.ts";
import type { AskResult, VideoAskOptions } from "./vlm.ts";
import { downloadVideo, resolveVideo } from "./video.ts";
import type { ResolveOptions, VideoSource } from "./video.ts";

export interface WatchOptions extends VideoAskOptions, ResolveOptions {}

export interface WatchResult extends AskResult {
  source: VideoSource;
  /** Set when the free YouTube path was tried and rejected. */
  youtubeFallback?: string;
}

/** Google's refusals for a video it will not fetch itself all look like this. */
const UNFETCHABLE =
  /private|unavailable|not.{0,20}(support|access)|age|login|sign in|members|region|restricted|FAILED_PRECONDITION/i;

export async function watch(src: string, opts: WatchOptions = {}): Promise<WatchResult> {
  const source = await resolveVideo(src, opts);

  if (source.kind === "youtube") {
    try {
      const r = await askVideo({ kind: "url", uri: source.url! }, opts);
      return { ...r, source };
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      if (!UNFETCHABLE.test(why)) throw e;
      opts.onProgress?.("Gemini would not fetch that YouTube video — downloading it instead");
      const downloaded = await downloadVideo(src, opts);
      const r = await askVideo(toRef(downloaded), opts);
      return { ...r, source: downloaded, youtubeFallback: why.split("\n")[0] };
    }
  }

  return { ...(await askVideo(toRef(source), opts)), source };
}

function toRef(source: VideoSource) {
  return {
    kind: "bytes" as const,
    bytes: new Uint8Array(readFileSync(source.path!)),
    mime: source.mime ?? "video/mp4",
    name: source.title ?? basename(source.path!),
  };
}
