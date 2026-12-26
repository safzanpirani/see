import { describe, expect, test } from "bun:test";
import { probe, readSource, redactUrls, SourceError } from "../src/image.ts";

describe("image input", () => {
  test("Bun.Image reports source dimensions and format", async () => {
    const bytes = Uint8Array.fromBase64(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    );
    expect(await probe(bytes)).toEqual({ width: 1, height: 1, format: "png" });
  });

  test("a missing file is a SourceError", async () => {
    await expect(readSource("/nope/missing.png")).rejects.toBeInstanceOf(SourceError);
  });

  test("a URL in a message keeps its place and loses its secrets", () => {
    expect(redactUrls("fetch https://me:pw@cdn.example.com/a/b.png?X-Sig=abc&e=1 failed: 403"))
      .toBe("fetch https://cdn.example.com/… failed: 403");
    expect(redactUrls("fetch HTTPS://cdn.example.com/a.png#abc failed, https://example.com/b.png too"))
      .toBe("fetch HTTPS://cdn.example.com/… failed, https://example.com/… too");
    expect(redactUrls("no such file: a?b.png")).toBe("no such file: a?b.png");
    expect(redactUrls("see https://ai.google.dev/gemini-api/docs/rate-limits#free")).toContain("/gemini-api/docs/rate-limits#free");
  });

  test("the parts of a given URL are hidden also where another program prints them alone", () => {
    const given = ["see", "https://cdn.example.com/download/video/tok%2Fen42/clip_7.mkv?sig=Abc%2B123&expires=99"];
    expect(redactUrls("[generic] clip_7: Downloading https://cdn.example.com/download/video/tok%2Fen42/clip_7.mkv", given))
      .toBe("[generic] …: Downloading https://cdn.example.com/…");
    expect(redactUrls("tok/en42 and Abc+123 and Abc%2B123, download 99% of the video", given))
      .toBe("… and … and …, download 99% of the video");
  });

  test("an HTTP failure is a SourceError", async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response("nope", { status: 404 })) as unknown as typeof fetch;
    try {
      await expect(readSource("https://example.com/gone.png")).rejects.toBeInstanceOf(SourceError);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
