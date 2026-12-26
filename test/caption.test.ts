import { expect, test, describe, beforeAll, afterEach, beforeEach } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  captionAll, captionPrompt, collectTargets, shotTypeHistogram, tidy, withTrigger,
} from "../src/caption.ts";
import { buildServer } from "../src/mcp.ts";
import { resolveKeys } from "../src/vlm.ts";

const DIR = `${import.meta.dir}/fixtures/caption`;
// Explicit keys everywhere: fetch is mocked, and another test file redirects
// XDG_CONFIG_HOME, so relying on the ambient key chain makes these tests depend
// on file order.
const KEYS = "test-key";
const realFetch = globalThis.fetch;
const env = { ...process.env };
beforeEach(() => {
  // The keys of the person who runs the tests would be tried after KEYS.
  for (const name of ["SEE_API_KEYS", "GEMINI_API_KEYS", "GEMINI_API_KEY", "GOOGLE_API_KEY"]) delete process.env[name];
  process.env.XDG_CONFIG_HOME = "/nonexistent";
});
afterEach(() => { globalThis.fetch = realFetch; process.env = { ...env }; });
const ONE_PIXEL_PNG = Uint8Array.fromBase64(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
);

/** Stand in for the Gemini endpoint: one caption per call, in call order. */
function mockModel(replies: string[] | ((n: number) => string | Error)) {
  let n = 0;
  globalThis.fetch = (async () => {
    const i = n++;
    const r = typeof replies === "function" ? replies(i) : (replies[i] ?? replies.at(-1)!);
    if (r instanceof Error) return new Response(r.message, { status: 500 });
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: r }] } }] }));
  }) as unknown as typeof fetch;
  return () => n;
}

beforeAll(async () => {
  rmSync(DIR, { recursive: true, force: true });
  mkdirSync(DIR, { recursive: true });
  for (const name of ["b_second", "a_first", "c_third"]) {
    await Bun.write(`${DIR}/${name}.png`, ONE_PIXEL_PNG);
  }
  writeFileSync(`${DIR}/notes.md`, "not an image");
});

describe("collectTargets", () => {
  test("reads a directory, sorted, images only", () => {
    const t = collectTargets([DIR]);
    expect(t.map((x) => x.stem)).toEqual(["a_first", "b_second", "c_third"]);
    expect(t.every((x) => x.path.endsWith(".png"))).toBe(true);
  });

  test("de-duplicates a file also covered by a directory", () => {
    expect(collectTargets([DIR, `${DIR}/a_first.png`]).length).toBe(3);
  });

  test("refuses two images that would share one caption key", () => {
    const [x, y] = [mkdtempSync(join(tmpdir(), "see-x-")), mkdtempSync(join(tmpdir(), "see-y-"))];
    writeFileSync(join(x, "001.png"), "x");
    writeFileSync(join(y, "001.png"), "y");
    expect(() => collectTargets([x, y])).toThrow(/share the name "001"/);
    expect(collectTargets([x]).length).toBe(1);
  });

  test("accepts a targets JSON in either shape, keeping its stems", () => {
    const mapPath = `${DIR}/targets-map.json`;
    writeFileSync(mapPath, JSON.stringify({ custom1: `${DIR}/a_first.png` }));
    expect(collectTargets([mapPath])).toEqual([
      { stem: "custom1", path: `${DIR}/a_first.png` },
    ]);
    const listPath = `${DIR}/targets-list.json`;
    writeFileSync(listPath, JSON.stringify([{ stem: "custom2", path: `${DIR}/b_second.png` }]));
    expect(collectTargets([listPath])[0]!.stem).toBe("custom2");
  });

  test("a missing input is a clear error, not an empty list", () => {
    expect(() => collectTargets(["/nope/gone"])).toThrow(/no such file or directory/);
  });
});

describe("captionPrompt", () => {
  test("pins the trigger token and forbids identity words", () => {
    const p = captionPrompt({ trigger: "ohwx woman" });
    expect(p).toContain('"ohwx woman, "');
    expect(p).toMatch(/Never describe the subject's face/);
  });

  test("extra context is appended, not substituted", () => {
    const p = captionPrompt({ trigger: "t", extra: "1970s wardrobe" });
    expect(p).toContain("1970s wardrobe");
    expect(p).toContain("Format:");
  });
});

describe("tidy", () => {
  test("strips fences, prefixes, quotes and extra lines", () => {
    expect(tidy('```\n"Caption: a cat, full body in a garden"\n```')).toBe("a cat, full body in a garden");
    expect(tidy("first line\nsecond line")).toBe("first line");
    expect(tidy("  spaced  ")).toBe("spaced");
  });
});

describe("captionAll", () => {
  test("captions every target and keys them by stem", async () => {
    mockModel(["one, full body in a park", "two, close-up in a studio", "three, portrait in a hall"]);
    const run = await captionAll(collectTargets([DIR]), { concurrency: 2, keys: KEYS });
    expect(Object.keys(run.captions).sort()).toEqual(["a_first", "b_second", "c_third"]);
    expect(run.failed).toEqual([]);
  });

  test("skips stems that already have a caption and never calls the model for them", async () => {
    const calls = mockModel(["fresh caption, portrait in a room"]);
    const run = await captionAll(collectTargets([DIR]), {
      existing: { a_first: "kept", b_second: "kept too" },
      concurrency: 2, keys: KEYS,
    });
    expect(calls()).toBe(1);                       // only c_third was missing
    expect(run.skipped).toBe(2);
    expect(run.captions.a_first).toBe("kept");     // pre-existing text untouched
    expect(run.captions.c_third).toBe("fresh caption, portrait in a room");
  });

  test("one bad image does not abort the batch", async () => {
    mockModel((i) => (i === 0 ? new Error("boom") : "ok, portrait in a room"));
    const run = await captionAll(collectTargets([DIR]), { concurrency: 1, retries: 1, keys: KEYS });
    expect(run.failed.length).toBe(1);
    expect(Object.keys(run.captions).length).toBe(2);
    expect(run.failed[0]!.error).toBeTruthy();
  });

  test("a batch failure line keeps each key's reason, identical ones counted", async () => {
    let n = 0;
    globalThis.fetch = (async () => new Response(JSON.stringify({
      error: {
        code: 429,
        message: `You exceeded your current quota. Please retry in ${n++}.5s.`,
        status: "RESOURCE_EXHAUSTED",
      },
    }), { status: 429 })) as unknown as typeof fetch;
    const run = await captionAll([{ stem: "solo", path: `${DIR}/a_first.png` }], { retries: 1, keys: "k1,k2" });
    const error = run.failed[0]!.error!;
    // The ambient key chain may add keys on a dev machine; count what ask() tried.
    const k = resolveKeys("k1,k2").length;
    expect(error).not.toContain("\n");
    expect(error).toBe(
      `all ${k} key(s) failed: ` +
      `${k}× gemini-3.5-flash-lite: HTTP 429 RESOURCE_EXHAUSTED: You exceeded your current quota; ` +
      `${k}× gemini-3.1-flash-lite: HTTP 429 RESOURCE_EXHAUSTED: You exceeded your current quota`,
    );
  });

  test("retries a failing image before giving up", async () => {
    let n = 0;
    globalThis.fetch = (async () => {
      n++;
      return n < 3
        ? new Response("rate limited", { status: 429 })
        : new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "won, portrait in a room" }] } }] }));
    }) as unknown as typeof fetch;
    const run = await captionAll([{ stem: "solo", path: `${DIR}/a_first.png` }], { retries: 3, keys: KEYS });
    expect(run.captions.solo).toBe("won, portrait in a room");
    expect(run.failed).toEqual([]);
  }, 15_000);

  test("reports progress once per target, including skips", async () => {
    mockModel(["x, portrait in a room"]);
    const seen: number[] = [];
    await captionAll(collectTargets([DIR]), {
      existing: { a_first: "k", b_second: "k" }, keys: KEYS,
      onResult: (_r, done, total) => { seen.push(done); expect(total).toBe(3); },
    });
    expect(seen.sort()).toEqual([1, 2, 3]);
  });
});

describe("the trigger token", () => {
  test("is put in front when the model leaves it out, also with a custom brief", async () => {
    mockModel(["wearing a red coat, portrait in a hall"]);
    const run = await captionAll([{ stem: "solo", path: `${DIR}/a_first.png` }], {
      trigger: "kij00n", prompt: "Describe the clothes.", keys: KEYS,
    });
    expect(run.captions.solo).toBe("kij00n, wearing a red coat, portrait in a hall");
  });

  test("is not doubled, and gets its own spelling back", () => {
    expect(withTrigger("kij00n, in a park", "kij00n")).toBe("kij00n, in a park");
    expect(withTrigger("Kij00n in a park", "kij00n ")).toBe("kij00n in a park");
    expect(withTrigger("kij00nx in a park", "kij00n")).toBe("kij00n, kij00nx in a park");
    expect(withTrigger("in a park", undefined)).toBe("in a park");
  });

  test("CLI: resumed captions get it in the .txt files, and the counts cover this folder only", async () => {
    const dir = mkdtempSync(join(tmpdir(), "see-caption-"));
    for (const n of ["p1", "p2"]) writeFileSync(join(dir, `${n}.png`), "x");
    const out = join(dir, "captions.json");
    // Every image is already captioned, so the run needs no model.
    writeFileSync(out, JSON.stringify({
      p1: "in a park, full body", p2: "kij00n, in a hall, full body",
      other1: "close-up", other2: "close-up", other3: "close-up",
    }));
    const p = Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/cli.ts"),
      "caption", dir, "--trigger", "kij00n", "--txt", "--adopt", "--out", out, "-q"]);
    const text = p.stdout.toString();
    expect(readFileSync(join(dir, "p1.txt"), "utf8")).toBe("kij00n, in a park, full body\n");
    expect(readFileSync(join(dir, "p2.txt"), "utf8")).toBe("kij00n, in a hall, full body\n");
    expect(text).toContain("CAPTIONS_WRITTEN 2\n");
    expect(text).toContain("full body 2");
    expect(text).not.toContain("close-up");
    expect(JSON.parse(readFileSync(out, "utf8")).other1).toBe("close-up");
    rmSync(dir, { recursive: true });
  });
});

describe("a stored caption belongs to one image", () => {
  /** Two sets with a same-named image, and one output file; setA/001 is captioned. */
  function twoSets() {
    const root = mkdtempSync(join(tmpdir(), "see-sets-"));
    for (const set of ["setA", "setB"]) {
      mkdirSync(join(root, set));
      writeFileSync(join(root, set, "001.png"), `picture of ${set}`);
    }
    const out = join(root, "captions.json");
    writeFileSync(out, JSON.stringify({ "001": "caption of setA" }));
    // Every image is already captioned, so no run here needs a model.
    const caption = (set: string, ...flags: string[]) => {
      const p = Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/cli.ts"),
        "caption", join(root, set), "--out", out, "-q", ...flags]);
      return { code: p.exitCode, stdout: p.stdout.toString(), stderr: p.stderr.toString() };
    };
    expect(caption("setA", "--adopt").code).toBe(0);
    return { root, out, caption };
  }

  test("CLI: a same-named image of another folder is refused, not given that caption", () => {
    const { root, out, caption } = twoSets();
    const r = caption("setB", "--txt");
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('share the name "001"');
    expect(existsSync(join(root, "setB/001.txt"))).toBe(false);
    expect(JSON.parse(readFileSync(out, "utf8"))).toEqual({ "001": "caption of setA" });
    expect(caption("setA").stdout).toContain("CAPTIONS_WRITTEN 1\n");
    rmSync(root, { recursive: true });
  });

  test("CLI: a caption without a recorded image is refused until it is adopted", () => {
    const { root, out, caption } = twoSets();
    rmSync(`${out}.sources.json`);
    for (const flags of [["--txt"], ["--dry-run"]]) {
      const r = caption("setB", ...flags);
      expect(r.code).toBe(1);
      expect(r.stderr).toMatch(/^.*no record of the image behind 1 caption\(s\).*\(001\).*--adopt.*\n$/);
    }
    expect(existsSync(join(root, "setB/001.txt"))).toBe(false);
    expect(JSON.parse(readFileSync(out, "utf8"))).toEqual({ "001": "caption of setA" });
    writeFileSync(join(root, "setA/002.png"), "new");
    renameSync(join(root, "setA/001.png"), join(root, "setA/000.png"));
    expect(caption("setA", "--dry-run").stdout).toContain("2 image(s), 2 to caption");
    renameSync(join(root, "setA/000.png"), join(root, "setA/001.png"));
    rmSync(join(root, "setA/002.png"));
    expect(caption("setA", "--adopt", "--txt").code).toBe(0);
    expect(readFileSync(join(root, "setA/001.txt"), "utf8")).toBe("caption of setA\n");
    expect(caption("setA").code).toBe(0);
    expect(caption("setB", "--adopt").stderr).toContain('share the name "001"');
    rmSync(root, { recursive: true });
  });

  test("CLI: a replaced image is captioned again, a moved one is not", () => {
    const { root, caption } = twoSets();
    renameSync(join(root, "setA"), join(root, "moved"));
    expect(caption("moved").code).toBe(0);
    expect(caption("moved", "--dry-run").stdout).toContain("1 image(s), 0 to caption");
    writeFileSync(join(root, "moved/001.png"), "another picture");
    expect(caption("moved", "--dry-run").stdout).toContain("1 image(s), 1 to caption");
    rmSync(root, { recursive: true });
  });

  test("CLI: an unreadable image fails alone when captions are adopted, and does not block the next run", () => {
    const { root, out, caption } = twoSets();
    writeFileSync(join(root, "setA/002.png"), "second picture");
    symlinkSync(join(root, "gone.png"), join(root, "setA/003.png"));
    const targets = join(root, "targets.json");
    writeFileSync(targets, JSON.stringify(Object.fromEntries(["001", "002", "003"].map((s) => [s, join(root, "setA", `${s}.png`)]))));
    const captions = { "001": "caption of setA", "002": "hand made", "003": "hand made too" };
    writeFileSync(out, JSON.stringify(captions));
    rmSync(`${out}.sources.json`);
    for (const flags of [["--adopt", "--txt"], []]) {
      const r = caption("targets.json", ...flags);
      expect(r.code).toBe(1);
      expect(r.stdout).toContain("1 failed: 003");
      expect(r.stdout).toContain("CAPTIONS_WRITTEN 2\n");
      expect(JSON.parse(readFileSync(out, "utf8"))).toEqual(captions);
    }
    expect(existsSync(join(root, "setA/002.txt"))).toBe(true);
    expect(existsSync(join(root, "setA/003.txt"))).toBe(false);
    rmSync(join(root, "setA/003.png"));
    writeFileSync(join(root, "setA/003.png"), "back again");
    expect(caption("targets.json").stderr).toContain("no record of the image behind 1 caption(s)");
    expect(caption("targets.json", "--adopt").code).toBe(0);
    expect(caption("targets.json").code).toBe(0);
    rmSync(root, { recursive: true });
  });

  test("a run stopped between writing the captions and their sources resumes", async () => {
    const { root, out, caption } = twoSets();
    writeFileSync(join(root, "setA/002.png"), "second picture");
    const sources = `${out}.sources.json`;
    const before = readFileSync(sources);
    // The model answers while something blocks the second write, like a kill just before it.
    const calls = mockModel(() => {
      rmSync(sources);
      mkdirSync(sources);
      return "second, portrait in a hall";
    });
    process.env.SEE_API_KEYS = KEYS;
    const [near, far] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "0" });
    await Promise.all([buildServer().connect(far), client.connect(near)]);
    const r = await client.callTool({ name: "see_caption", arguments: { inputs: [join(root, "setA")], out } });
    await client.close();
    expect(r.isError).toBe(true);
    expect(calls()).toBe(1);
    rmSync(sources, { recursive: true });
    writeFileSync(sources, before);

    expect(JSON.parse(readFileSync(out, "utf8"))["002"]).toBe("second, portrait in a hall");
    expect(caption("setA", "--dry-run").stdout).toContain("2 image(s), 0 to caption");
    expect(caption("setA").stdout).toContain("CAPTIONS_WRITTEN 2\n");
    expect(Object.keys(JSON.parse(readFileSync(sources, "utf8")))).toEqual(["001", "002"]);
    expect(readdirSync(root).filter((name) => name.startsWith("captions.json")).sort()).toEqual(["captions.json", "captions.json.sources.json"]);
    rmSync(root, { recursive: true });
  });

  test("MCP: fresh captions are tied to their image too", async () => {
    const { root } = twoSets();
    writeFileSync(join(root, "old.json"), JSON.stringify({ "001": "nobody knows" }));
    const calls = mockModel(["first, portrait in a hall", "second, portrait in a hall"]);
    const [near, far] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "0" });
    const server = buildServer();
    await Promise.all([server.connect(far), client.connect(near)]);
    const caption = (set: string) => client.callTool({
      name: "see_caption", arguments: { inputs: [join(root, set)], out: join(root, "fresh.json") },
    });
    const before = process.env.SEE_API_KEYS;
    process.env.SEE_API_KEYS = KEYS;
    try {
      expect((await caption("setA")).isError).toBe(false);
      expect((await caption("setB")).isError).toBe(true);
      expect((await client.callTool({
        name: "see_caption", arguments: { inputs: [join(root, "setB")], out: join(root, "old.json") },
      })).isError).toBe(true);
      expect(calls()).toBe(1);
      writeFileSync(join(root, "setA/001.png"), "another picture");
      expect((await caption("setA")).isError).toBe(false);
      expect(calls()).toBe(2);
      expect(JSON.parse(readFileSync(join(root, "fresh.json"), "utf8")))
        .toEqual({ "001": "second, portrait in a hall" });
    } finally {
      if (before === undefined) delete process.env.SEE_API_KEYS;
      else process.env.SEE_API_KEYS = before;
      await client.close();
      rmSync(root, { recursive: true });
    }
  });
});

describe("shotTypeHistogram", () => {
  test("counts the shot vocabulary and normalises spelling variants", () => {
    const h = shotTypeHistogram({
      a: "x, full body in a park",
      b: "x, full-body in a park",
      c: "x, closeup in a studio",
      d: "x, close-up in a studio",
      e: "x, standing in a hall",
    });
    expect(h["full body"]).toBe(2);
    expect(h["close-up"]).toBe(2);
    expect(h["unlabelled"]).toBe(1);
  });
});
