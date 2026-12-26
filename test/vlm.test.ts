import { expect, test, describe, afterEach } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ask, DEFAULT_MODEL, FALLBACK_MODEL, resolveKeys, sniffMime } from "../src/vlm.ts";

const realFetch = globalThis.fetch;
// Point the key-file lookup at an empty directory so a real ~/.config/see/key
// on the dev machine cannot leak an extra key into these assertions.
process.env.XDG_CONFIG_HOME = `${import.meta.dir}/fixtures/empty-config`;

afterEach(() => {
  globalThis.fetch = realFetch;
  delete process.env.SEE_API_KEYS;
  delete process.env.GEMINI_API_KEY;
});

const ok = (text: string) =>
  new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] }), { status: 200 });

describe("resolveKeys", () => {
  test("explicit keys come first, then env, in order", () => {
    process.env.SEE_API_KEYS = "env1, env2";
    process.env.GEMINI_API_KEY = "env3";
    expect(resolveKeys("cli1").slice(0, 4)).toEqual(["cli1", "env1", "env2", "env3"]);
  });

  test("duplicates collapse so a key is never retried twice", () => {
    process.env.GEMINI_API_KEY = "same";
    expect(resolveKeys("same").filter((k) => k === "same").length).toBe(1);
  });

  test("no key is compiled into the source", async () => {
    const src = await Bun.file(`${import.meta.dir}/../src/vlm.ts`).text();
    expect(src).not.toMatch(/AIza[0-9A-Za-z_-]{10}|AQ\.[0-9A-Za-z_-]{10}/);
  });
});

describe("sniffMime", () => {
  const bytes = (...b: number[]) => new Uint8Array([...b, ...new Array(16).fill(0)]);
  test("recognises the formats we actually get handed", () => {
    expect(sniffMime(bytes(0x89, 0x50, 0x4e, 0x47))).toBe("image/png");
    expect(sniffMime(bytes(0xff, 0xd8, 0xff))).toBe("image/jpeg");
    expect(sniffMime(bytes(0x25, 0x50, 0x44, 0x46))).toBe("application/pdf");
    const webp = new Uint8Array([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4, 0x57, 0x45, 0x42, 0x50]);
    expect(sniffMime(webp)).toBe("image/webp");
  });
});

describe("ask", () => {
  test("returns the first key's answer without touching the rest", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return ok("a cat");
    }) as unknown as typeof fetch;
    const r = await ask(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), { keys: "k1,k2" });
    expect(r.text).toBe("a cat");
    expect(r.keyIndex).toBe(0);
    expect(calls).toBe(1);
  });

  test("rotates past a rate-limited key", async () => {
    const seen: string[] = [];
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      const key = (init.headers as Record<string, string>)["x-goog-api-key"]!;
      seen.push(key);
      return key === "k1" ? new Response("quota", { status: 429 }) : ok("answered");
    }) as unknown as typeof fetch;
    const r = await ask(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), { keys: "k1,k2" });
    expect(seen).toEqual(["k1", "k2"]);
    expect(r.keyIndex).toBe(1);
    expect(r.attempts[0]).toMatch(/HTTP 429/);
  });

  test("falls back to the older model when every key is rate-limited", async () => {
    const seen: string[] = [];
    globalThis.fetch = (async (url: string) => {
      seen.push(url.includes(DEFAULT_MODEL) ? "default" : "fallback");
      return url.includes(DEFAULT_MODEL) ? new Response("quota", { status: 429 }) : ok("answered");
    }) as unknown as typeof fetch;
    const r = await ask(new Uint8Array([0x89]), { keys: "k1,k2" });
    expect(seen).toEqual(["default", "default", "fallback"]);
    expect(r.model).toBe(FALLBACK_MODEL);
    expect(r.text).toBe("answered");
  });

  test("does not try the fallback model when the failure is not quota", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response("boom", { status: 500 });
    }) as unknown as typeof fetch;
    await expect(ask(new Uint8Array([0x89]), { keys: "k1,k2" })).rejects.toThrow(/HTTP 500/);
    expect(calls).toBe(2);
  });

  test("an explicit model is never silently swapped for the fallback", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response("quota", { status: 429 });
    }) as unknown as typeof fetch;
    await expect(ask(new Uint8Array([0x89]), { keys: "k1,k2", model: "pinned" }))
      .rejects.toThrow(/HTTP 429/);
    expect(calls).toBe(2);
  });

  test("a bad model (404) stops immediately instead of burning every key", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response("model not found", { status: 404 });
    }) as unknown as typeof fetch;
    await expect(ask(new Uint8Array([0x89]), { keys: "k1,k2,k3", model: "nope" }))
      .rejects.toThrow(/HTTP 404/);
    expect(calls).toBe(1);
  });

  test("a blocked response rotates rather than returning empty text", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return calls === 1
        ? new Response(JSON.stringify({ promptFeedback: { blockReason: "SAFETY" } }), { status: 200 })
        : ok("fine");
    }) as unknown as typeof fetch;
    const r = await ask(new Uint8Array([0x89]), { keys: "k1,k2" });
    expect(r.text).toBe("fine");
    expect(r.attempts[0]).toMatch(/blocked \(SAFETY\)/);
  });

  test("exhausting every key reports what each one did", async () => {
    globalThis.fetch = (async () => new Response("boom", { status: 500 })) as unknown as typeof fetch;
    await expect(ask(new Uint8Array([0x89]), { keys: "k1,k2" }))
      .rejects.toThrow(/all 2 key\(s\) failed/);
  });

  test("Gemini calls bypass an inherited proxy without touching the env", async () => {
    // Bun's fetch rejects socks5h:// proxies, so a shell proxy must not reach us,
    // but child processes must still see the user's proxy settings unchanged.
    const before = { NO_PROXY: process.env.NO_PROXY, no_proxy: process.env.no_proxy };
    let init: { proxy?: unknown } | undefined;
    globalThis.fetch = (async (_url: string, i: { proxy?: unknown }) => {
      init = i;
      return ok("fine");
    }) as unknown as typeof fetch;
    await ask(new Uint8Array([0x89]), { keys: "k1" });
    expect(init?.proxy).toBe(false);
    expect({ NO_PROXY: process.env.NO_PROXY, no_proxy: process.env.no_proxy }).toEqual(before);
  });
});

describe("one image per call", () => {
  test("CLI: a second image is refused instead of joining the question", () => {
    const dir = mkdtempSync(join(tmpdir(), "see-ask-"));
    for (const n of ["before", "after"]) writeFileSync(join(dir, `${n}.png`), "x");
    // No key is reachable, so a call that gets past the arguments still stops before the network.
    const see = (...args: string[]) => Bun.spawnSync(
      [process.execPath, join(import.meta.dir, "../src/cli.ts"), ...args],
      { cwd: dir, env: { PATH: process.env.PATH, HOME: dir, XDG_CONFIG_HOME: dir } },
    ).stderr.toString();
    const refusal = "see reads one image per call";
    expect(see("ask", "before.png", "after.png", "what changed?")).toContain(refusal);
    expect(see("ask", "before.png", "https://example.com/after.png?v=2")).toContain(refusal);
    expect(see("ask", "before.png", "is this the same as after.png")).not.toContain(refusal);
    expect(see("ask", "before.png", "missing.png", "is what the title says?")).not.toContain(refusal);
    rmSync(dir, { recursive: true });
  });
});
