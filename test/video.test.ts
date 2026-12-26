import { expect, test, describe, beforeAll, afterAll } from "bun:test";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isYouTubeUrl, looksLikeVideo, parseOffset, resolveVideo, toOffset, trimVideoCache, videoCacheDir, VideoError,
} from "../src/video.ts";

describe("looksLikeVideo", () => {
  test("recognises the links people actually paste", () => {
    for (const url of [
      "https://youtu.be/dQw4w9WgXcQ",
      "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      "https://www.youtube.com/shorts/abc123",
      "https://www.instagram.com/reel/C1x2y3z/",
      "https://www.tiktok.com/@user/video/7300000000000000000",
      "https://x.com/someone/status/1800000000000000000",
      "https://v.redd.it/abcdef",
      "https://vimeo.com/123456789",
    ]) {
      expect(looksLikeVideo(url)).toBe(true);
    }
  });

  test("a direct video URL counts even on an unknown host", () => {
    expect(looksLikeVideo("https://cdn.example.com/a/b/clip.mp4?sig=xyz")).toBe(true);
    expect(looksLikeVideo("https://cdn.example.com/a/b/clip.mkv")).toBe(true);
  });

  test("images, pages and stdin stay on the image path", () => {
    expect(looksLikeVideo("shot.png")).toBe(false);
    expect(looksLikeVideo("https://share.safzan.dev/slQAA8YB.webp")).toBe(false);
    expect(looksLikeVideo("https://example.com/blog/post")).toBe(false);
    expect(looksLikeVideo("-")).toBe(false);
  });

  test("local video paths count, whatever the case", () => {
    expect(looksLikeVideo("/tmp/clip.MP4")).toBe(true);
    expect(looksLikeVideo("./recordings/screen.mov")).toBe(true);
    expect(looksLikeVideo("./recordings/screen.mkv")).toBe(true);
  });
});

describe("converting a container Gemini does not take", () => {
  const { PATH, XDG_CACHE_HOME } = process.env;
  let root: string;
  const clip = (dir: string, content: string) => {
    mkdirSync(join(root, dir), { recursive: true });
    writeFileSync(join(root, dir, "demo.mkv"), content);
    return join(root, dir, "demo.mkv");
  };
  const converted = async (path: string) => (await resolveVideo(path)).path!;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "see-remux-"));
    // Stands in for `ffmpeg -y -i <in> … <out>`: copies, then fails on a "broken" input.
    writeFileSync(join(root, "ffmpeg"),
      '#!/bin/sh\nfor out; do :; done\necho run >> "$(dirname "$0")/runs"\ncat "$3" > "$out"\n' +
      'grep -q growing "$3" && echo more >> "$3"\n! grep -q broken "$3"\n');
    chmodSync(join(root, "ffmpeg"), 0o755);
    process.env.PATH = `${root}:${PATH}`;
    process.env.XDG_CACHE_HOME = join(root, "cache");
  });
  afterAll(() => {
    process.env.PATH = PATH;
    if (XDG_CACHE_HOME === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = XDG_CACHE_HOME;
    rmSync(root, { recursive: true });
  });

  test("each file and each new version of it gets its own copy", async () => {
    const a = clip("a", "red");
    const first = await converted(a);
    expect(readFileSync(first, "utf8")).toBe("red");
    expect(readFileSync(await converted(clip("b", "blue")), "utf8")).toBe("blue");
    expect(await converted(a)).toBe(first);
    clip("a", "green again");
    expect(readFileSync(await converted(a), "utf8")).toBe("green again");
  });

  const conversions = () => readFileSync(join(root, "runs"), "utf8").trim().split("\n").length;

  test("other content with the size and time of the old one is converted again", async () => {
    const path = clip("same-stat", "red");
    const time = new Date(1_700_000_000_000);
    utimesSync(path, time, time);
    expect(readFileSync(await converted(path), "utf8")).toBe("red");
    writeFileSync(path, "tan");
    utimesSync(path, time, time);
    expect(readFileSync(await converted(path), "utf8")).toBe("tan");
  });

  test("the same content is one entry, whatever its path and time", async () => {
    const path = clip("touched", "one film");
    const first = await converted(path);
    const before = conversions();
    utimesSync(path, new Date(1_000), new Date(1_000));
    expect(await converted(path)).toBe(first);
    copyFileSync(path, join(root, "touched", "copy.ts"));
    expect(await converted(join(root, "touched", "copy.ts"))).toBe(first);
    expect(conversions()).toBe(before);
  });

  test("a recording that grows while it is converted is not kept as its final version", async () => {
    const path = clip("live", "growing");
    const during = await converted(path);
    const finished = readFileSync(path, "utf8");
    writeFileSync(path, "growing");
    expect(await converted(path)).not.toBe(during);
    writeFileSync(path, finished);
    expect(readFileSync(await converted(path), "utf8")).toBe(finished);
  });

  test("a conversion that cannot be stored leaves no partial file", async () => {
    const path = clip("blocked", "blocked film");
    const out = await converted(path);
    rmSync(out);
    mkdirSync(out);
    const before = readdirSync(videoCacheDir());
    await expect(converted(path)).rejects.toThrow();
    expect(readdirSync(videoCacheDir())).toEqual(before);
    rmSync(out, { recursive: true });
  });

  test("the cache drops the least recently used files above its limit, never recent ones", async () => {
    const [a, b, c] = ["aaaa", "bbbb", "cccc"].map((content) => clip(`lru-${content}`, content));
    rmSync(videoCacheDir(), { recursive: true });
    const paths: string[] = [];
    for (const path of [a!, b!, c!, a!]) {   // a is used again, so b is the oldest
      paths.push(await converted(path));
      await Bun.sleep(20);
    }
    writeFileSync(join(videoCacheDir(), "remux-killed.part.mp4"), "");
    const names = () => readdirSync(videoCacheDir()).map((name) => join(videoCacheDir(), name)).sort();
    trimVideoCache(8);
    expect(names()).toHaveLength(4);
    trimVideoCache(8, Date.now() + 2 * 3_600_000);
    expect(names()).toEqual([paths[0]!, paths[2]!].sort());
  });

  test("another run that trims the cache leaves the download being converted alone", async () => {
    const realFetch = globalThis.fetch;
    let downloads = 0;
    globalThis.fetch = (async () => { downloads++; return new Response("streamed film"); }) as unknown as typeof fetch;
    const PRINTED = join(videoCacheDir(), "Site-1.mkv");
    writeFileSync(join(root, "yt-dlp"), `#!/bin/sh\n[ -e "${PRINTED}" ] || printf 'extracted film' > "${PRINTED}"\n` +
      `printf 'see:result\\t%s\\tFilm\\t1\\n' "${PRINTED}"\n`);
    chmodSync(join(root, "yt-dlp"), 0o755);
    try {
      for (const [url, content] of [["https://cdn.example.com/film.mkv", "streamed film"], ["https://example.com/watch/1", "extracted film"]] as const) {
        const first = await resolveVideo(url);
        rmSync(first.path!);
        await Bun.sleep(20);
        const start = Date.now();
        const again = await resolveVideo(url, {
          // The other run comes along an hour after the download, when the conversion has just begun.
          onProgress: (line) => { if (line.startsWith("remuxing")) trimVideoCache(0, start + 3_600_000); },
        });
        expect(readFileSync(again.path!, "utf8")).toBe(content);
        expect(readdirSync(videoCacheDir()).filter((name) => name.endsWith(".mkv"))).toHaveLength(1);
        rmSync(videoCacheDir(), { recursive: true });
      }
      expect(downloads).toBe(1);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("a failed conversion leaves nothing a later run could reuse", async () => {
    await converted(clip("c", "fine"));
    const c = clip("c", "broken");
    const before = readdirSync(videoCacheDir());
    await expect(converted(c)).rejects.toThrow(VideoError);
    await expect(converted(c)).rejects.toThrow(VideoError);
    expect(readdirSync(videoCacheDir())).toEqual(before);
  });
});

describe("isYouTubeUrl", () => {
  test("covers the short, mobile and music hosts", () => {
    expect(isYouTubeUrl("https://youtu.be/x")).toBe(true);
    expect(isYouTubeUrl("https://m.youtube.com/watch?v=x")).toBe(true);
    expect(isYouTubeUrl("https://music.youtube.com/watch?v=x")).toBe(true);
    expect(isYouTubeUrl("https://notyoutube.com/watch?v=x")).toBe(false);
    expect(isYouTubeUrl("https://www.tiktok.com/@a/video/1")).toBe(false);
  });
});

describe("parseOffset", () => {
  test("reads the three shapes a person would type", () => {
    expect(parseOffset("90")).toBe(90);
    expect(parseOffset("1:30")).toBe(90);
    expect(parseOffset("1:02:03")).toBe(3723);
    expect(parseOffset("1m30s")).toBe(90);
    expect(parseOffset("2h")).toBe(7200);
    expect(parseOffset("1.5")).toBe(1.5);
  });

  test("rejects anything it cannot read rather than guessing zero", () => {
    expect(() => parseOffset("soon")).toThrow(VideoError);
    expect(() => parseOffset("")).toThrow(VideoError);
  });
});

describe("toOffset", () => {
  test("emits the API's duration form without trailing zeros", () => {
    expect(toOffset(90)).toBe("90s");
    expect(toOffset(1.5)).toBe("1.5s");
    expect(toOffset(-3)).toBe("0s");
  });
});
