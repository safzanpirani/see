import { expect, test, describe, afterEach } from "bun:test";
import { rmSync } from "node:fs";
import { askVideo } from "../src/vlm.ts";

const realFetch = globalThis.fetch;
process.env.XDG_CONFIG_HOME = `${import.meta.dir}/fixtures/empty-config`;
// Keep the Files API upload cache out of the real ~/.cache — these uploads are
// fictional, and a stale fake handle would cost a real run an extra round-trip.
process.env.XDG_CACHE_HOME = `${import.meta.dir}/fixtures/cache`;
rmSync(`${import.meta.dir}/fixtures/cache`, { recursive: true, force: true });

afterEach(() => {
  globalThis.fetch = realFetch;
  delete process.env.SEE_API_KEYS;
  delete process.env.GEMINI_API_KEY;
});

const ok = (text: string) =>
  new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] }), { status: 200 });

/** Capture the request body askVideo builds, and answer with `text`. */
function capture(text = "a video") {
  const bodies: any[] = [];
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return ok(text);
  }) as unknown as typeof fetch;
  return bodies;
}

const part = (bodies: any[]) => bodies[0].contents[0].parts[0];

describe("askVideo", () => {
  test("a YouTube URL is sent as a reference, not as bytes", async () => {
    const bodies = capture("rickroll");
    const r = await askVideo({ kind: "url", uri: "https://youtu.be/dQw4w9WgXcQ" }, { keys: "k1" });
    expect(r.text).toBe("rickroll");
    expect(part(bodies).file_data.file_uri).toBe("https://youtu.be/dQw4w9WgXcQ");
    expect(part(bodies).inline_data).toBeUndefined();
  });

  test("a small file is inlined rather than uploaded", async () => {
    const bodies = capture();
    await askVideo(
      { kind: "bytes", bytes: new Uint8Array([1, 2, 3, 4]), mime: "video/mp4" },
      { keys: "k1" },
    );
    expect(part(bodies).inline_data.mime_type).toBe("video/mp4");
    expect(part(bodies).inline_data.data).toBe(Buffer.from([1, 2, 3, 4]).toString("base64"));
  });

  test("start/end/fps ride along as video_metadata on the media part", async () => {
    const bodies = capture();
    await askVideo({ kind: "url", uri: "https://youtu.be/x" }, {
      keys: "k1", startSeconds: 10, endSeconds: 40, fps: 2,
    });
    expect(part(bodies).video_metadata).toEqual({ start_offset: "10s", end_offset: "40s", fps: 2 });
  });

  test("no window means no video_metadata at all", async () => {
    const bodies = capture();
    await askVideo({ kind: "url", uri: "https://youtu.be/x" }, { keys: "k1" });
    expect(part(bodies).video_metadata).toBeUndefined();
  });

  test("the question replaces the default brief", async () => {
    const bodies = capture();
    await askVideo({ kind: "url", uri: "https://youtu.be/x" }, { keys: "k1", prompt: "who wins?" });
    expect(bodies[0].contents[0].parts[1].text).toBe("who wins?");
  });

  test("a file too big to inline goes through the Files API and waits for ACTIVE", async () => {
    const big = new Uint8Array(13 * 1024 * 1024);
    const seen: string[] = [];
    let polls = 0;
    const bodies: any[] = [];
    globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
      const u = String(url);
      seen.push(u);
      if (u.endsWith("/upload/v1beta/files")) {
        return new Response("{}", { status: 200, headers: { "x-goog-upload-url": "https://up.example/session" } });
      }
      if (u === "https://up.example/session") {
        return Response.json({ file: { name: "files/abc", uri: "https://f/abc", state: "PROCESSING" } });
      }
      if (u.endsWith("/v1beta/files/abc")) {
        polls++;
        return Response.json({
          name: "files/abc", uri: "https://f/abc", mimeType: "video/mp4",
          state: polls >= 2 ? "ACTIVE" : "PROCESSING",
        });
      }
      bodies.push(JSON.parse(String(init.body)));
      return ok("uploaded and watched");
    }) as unknown as typeof fetch;

    const r = await askVideo(
      { kind: "bytes", bytes: big, mime: "video/mp4", name: "clip.mp4" },
      { keys: "k1" },
    );
    expect(r.text).toBe("uploaded and watched");
    expect(polls).toBe(2);   // kept polling until it stopped saying PROCESSING
    expect(part(bodies).file_data).toEqual({ file_uri: "https://f/abc", mime_type: "video/mp4" });
    expect(part(bodies).inline_data).toBeUndefined();
  }, 30_000);

  test("a second question reuses the upload instead of pushing the bytes again", async () => {
    const big = new Uint8Array(13 * 1024 * 1024);
    big.set([7, 7, 7], 0);   // distinct content, so a distinct cache entry
    let uploads = 0;
    const serve = async (url: string, init: RequestInit = {}) => {
      const u = String(url);
      if (u.endsWith("/upload/v1beta/files")) {
        uploads++;
        return new Response("{}", { status: 200, headers: { "x-goog-upload-url": "https://up.example/s2" } });
      }
      if (u === "https://up.example/s2") {
        return Response.json({ file: { name: "files/reuse", uri: "https://f/reuse", state: "ACTIVE" } });
      }
      if (u === "https://f/reuse") {
        return Response.json({ name: "files/reuse", uri: "https://f/reuse", mimeType: "video/mp4", state: "ACTIVE" });
      }
      return ok("watched");
    };
    globalThis.fetch = serve as unknown as typeof fetch;

    const ref = { kind: "bytes" as const, bytes: big, mime: "video/mp4", name: "reuse.mp4" };
    await askVideo(ref, { keys: "k1" });
    await askVideo(ref, { keys: "k1" });
    expect(uploads).toBe(1);

    const edited = big.slice();
    edited[edited.length - 1] = 1;
    await askVideo({ ...ref, bytes: edited }, { keys: "k1" });
    expect(uploads).toBe(2);
  }, 30_000);
});
