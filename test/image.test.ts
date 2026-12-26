import { describe, expect, test } from "bun:test";
import { probe, readSource, SourceError } from "../src/image.ts";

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
