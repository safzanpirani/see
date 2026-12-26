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
      .toBe("fetch https://cdn.example.com/a/b.png?… failed: 403");
    expect(redactUrls("fetch HTTPS://cdn.example.com/a.png#abc failed, https://example.com/b.png too"))
      .toBe("fetch HTTPS://cdn.example.com/a.png?… failed, https://example.com/b.png too");
    expect(redactUrls("no such file: a?b.png")).toBe("no such file: a?b.png");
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
