# see

Look at an image without eyes.

`see` gives a text-only model two ways to inspect an image: the OS text
recogniser for words, and a vision model for meaning and layout. It also watches
video from a local file or any link yt-dlp can fetch.

![see in action](demo/see-demo.gif)

```bash
see shot.png                                  # describe an image with a vision model
see ocr shot.png                              # the text, offline and free
see ask shot.png "which button is disabled?"  # ask a specific visual question
see https://youtu.be/dQw4w9WgXcQ              # paste a video link, get a description
see video clip.mp4 "when does the UI glitch?" # watch a local video
see caption ./dataset --trigger "ohwx woman" --txt   # bulk-caption a training set
see https://share.safzan.dev/slQAA8YB.webp    # URLs work directly
cat shot.png | see - -q > description.txt     # stdin → file
```

## Install

```bash
bun install
bun link                  # puts `see` on your PATH
# or: bun run build:local # → dist/see, a standalone binary
```

Requires Bun 1.4 or newer. `see info` uses `Bun.Image` for native metadata, and
the demo uses `Bun.WebView` for native SVG capture. There is no Sharp or libvips
dependency.

## Bulk captioning (`see caption`)

For LoRA/training datasets: caption a whole folder into one stem-keyed JSON,
concurrently, and write the `.txt` sidecars kohya and diffusers expect.

```bash
see caption ./dataset --trigger "ohwx woman" --out captions.json --txt
see caption ./dataset --dry-run          # list the work and print the brief, call nothing
see caption ./dataset                    # run it again — only new images cost anything
```

- **Resumes by default.** Stems already in `--out` are skipped, and the file is
  rewritten after *every* image. A crash, a Ctrl-C or a rate limit costs one
  caption, not the run; adding images later costs only the additions.
  `<out>.sources.json` records which image each caption belongs to: a changed
  image is captioned again, and a same-named image from another folder stops the
  run, so give each set its own `--out`. Captions without such a record, from a
  hand-made file or an older version, stop the run too: pass `--adopt` once if
  they describe these images.
- **Failures are isolated.** A broken file is reported and left out of the JSON;
  re-running retries exactly those. Rate limits get exponential backoff, and the
  key chain rotates as usual.
- **The default brief captions what VARIES** — clothing, pose, gaze, shot type,
  scene — and explicitly refuses to describe face, hair, build, age or
  ethnicity. Those are constant across a character set, so naming them teaches
  the model words instead of the subject; they belong in the trigger token.
  Replace the whole brief with `--prompt-file`, or add context with `--extra`.
- **Shot-type histogram, free.** Every run prints the distribution and warns
  below ~20 full-body/wide frames, which is roughly where full-body identity
  stops being trainable. Check it *before* paying for a training run.
- Prints `CAPTIONS_WRITTEN <n>` on the last line and exits non-zero if anything
  failed, so a backgrounded run is greppable: `grep -qE "CAPTIONS_WRITTEN [0-9]+"`.

Inputs can be directories, individual files, or a targets `.json`
(`{stem: path}` or `[{stem, path}]`).

## OCR (`see ocr`)

No model, no network, no API key. `see` uses whatever the platform already
ships, and only falls back to Tesseract where there is nothing native:

| platform | backend | install cost |
| --- | --- | --- |
| macOS | Vision.framework (`VNRecognizeTextRequest`) | none — compiles a small cached helper on first run, needs Xcode CLT |
| Windows | `Windows.Media.Ocr` (WinRT, via PowerShell 5.1) | none — built into Windows 10/11 |
| Linux | `tesseract` binary | `apt install tesseract-ocr` |
| anywhere | `tesseract.js` (WASM) | `bun add tesseract.js` — no system deps at all |

Measured on the same 850×928 dark-mode screenshot: Vision 415 ms, Windows OCR
~1 s, `tesseract` 740 ms, `tesseract.js` 2.3 s. Vision and Windows both picked
up a small header line that Tesseract missed.

`see ocr --backends` lists what the current machine can do, best first.
`--backend NAME` forces one; `--lang en-US` (or `eng` for Tesseract) sets the
recognition language.

**OCR gives you strings, not meaning.** It will not tell you which button is
disabled, what a chart implies, or what a photo is of. That is `see ask`.

## Video (`see video`)

```bash
see https://youtu.be/dQw4w9WgXcQ                     # a pasted link just works
see video https://www.instagram.com/nasa/reel/DH_hyJbprmG/
see video talk.mp4 --start 12:30 --end 14:00 "what does the slide say?"
see video screen.mkv "at what point does the layout break?"
```

Gemini watches video natively, so there is no frame-extraction step and nothing
to configure. Three routes, cheapest first:

| you paste | what happens |
| --- | --- |
| a YouTube link | handed to Gemini as a URL — it fetches the video itself. No download, no upload. |
| any other link | `yt-dlp` pulls it down (Instagram, TikTok, X, Reddit, Vimeo, Twitch, …) |
| a file or a direct video URL | used as-is, or fetched with a plain GET |

Anything but a plain YouTube link is then sent to the model: inline under 12 MB,
through the Files API above it. Both the download and the upload are cached, so
a second question about the same clip costs one API call and nothing else. The
video cache (`~/.cache/see/videos`) holds up to 5 GB and drops what was used
longest ago; files used within the last hour always stay.

The default brief walks the video in order with `[mm:ss]` timestamps and
transcribes dialogue and on-screen text. Ask a specific question instead when
you have one — it is cheaper and sharper.

- `--start` / `--end` take `90`, `1:30` or `1m30s`. Watching a two-minute window
  of an hour-long video costs a two-minute window.
- `--fps N` sets frames sampled per second (default 1). Raise it for fast action,
  drop it below 1 to cover a long, static talk cheaply.
- Downloads are capped at 720p (`--max-height`) — the model samples about a frame
  a second, so more pixels buy upload time, not understanding.
- A private, age-gated or members-only YouTube video is one Gemini refuses to
  fetch; `see` notices the refusal and re-runs it through yt-dlp automatically.
  `--download` skips straight there.
- Logged-in posts need cookies: `--cookies-from chrome` (any browser yt-dlp
  supports).
- Containers Gemini will not take (`.mkv`, `.ts`) are stream-copied to mp4 with
  ffmpeg — no re-encode.

Requires [yt-dlp](https://github.com/yt-dlp/yt-dlp) for links, and ffmpeg for
merged downloads and remuxing. Neither is needed for a plain mp4 you already have.

## Vision model

`see <src> [question]` and `see ask <src> [question]` send
the bytes to Gemini (`gemini-3.5-flash-lite` by default) and prints prose. With
no question you get a full description plus a verbatim transcript of every
visible string.

Keys are tried in order and rotated past any that 429s, dies, or gets blocked:

```
--key K1,K2  →  $SEE_API_KEYS  →  $GEMINI_API_KEYS  →  $GEMINI_API_KEY
             →  $GOOGLE_API_KEY  →  ~/.config/see/key
```

No key ships with the source. Get a free one at
[aistudio.google.com/apikey](https://aistudio.google.com/apikey) and either
export it or drop it in the config file:

```bash
mkdir -p ~/.config/see && printf '%s\n' "$YOUR_KEY" > ~/.config/see/key
chmod 600 ~/.config/see/key
```

That file takes a comma- or newline-separated list, so it doubles as your
rotation pool.

If *every* key is out of quota, `see` retries the whole pool once on
`gemini-3.1-flash-lite`, which has its own quota. That only happens for 429/503
— a dead key or a safety block would fail identically on the older model, so it
is not paid for twice. Passing `--model` explicitly disables the swap: an
explicit choice is not one to second-guess.

## Agent skill

`skills/see/SKILL.md` is an [Agent Skill](https://docs.claude.com/en/docs/agents-and-tools/agent-skills)
that teaches a coding agent when to use OCR, image understanding, video and
bulk captioning. Install it by copying the folder into `~/.claude/skills/`.

## MCP server

Expose the whole thing to an agent as tools: `see_ocr`, `see_ocr_backends`,
`see_caption`, `see_ask`, `see_video`, `see_info`.

```bash
claude mcp add see -- bun run /path/to/see/src/mcp.ts
```

## Flags

```
caption
      --out FILE       stem-keyed JSON output (default captions.json)
      --trigger TOK    LoRA trigger token to prefix every caption
      --txt            also write <stem>.txt beside each image
      --no-resume      re-caption stems already in --out
      --adopt          keep captions in --out that no earlier run tied to an image
      --concurrency N  images in flight (default 4)
      --prompt-file F  replace the built-in brief · --extra TEXT appends to it
      --dry-run        list the work and print the brief, call nothing

video
      --start T        skip to T (90, 1:30 or 1m30s) · --end T stops there
      --fps N          frames sampled per second (default 1)
      --max-height N   cap the yt-dlp download (default 720)
      --download       fetch YouTube with yt-dlp instead of streaming it
      --cookies-from B pass --cookies-from-browser B to yt-dlp
      --refresh        re-download even if the clip is cached

ocr
      --backend B      vision | windows | tesseract | tesseract.js
      --lang L[,L2]    recognition languages
      --backends       list what this machine can use

vision model
  -a, --ask "Q"        also answer a question about the image
      --describe       also print a full description + transcript
      --no-fallback    fail instead of falling back on a decode error
      --model NAME     vision model
      --key K[,K2]     API key(s); see the key chain above

output
  -o, --out FILE       write to a file instead of stdout
  -q, --quiet          no stderr info header
      --json           emit {text, info, answer} as JSON
```

Art goes to stdout, diagnostics to stderr — `see x.png > art.txt` stays clean.

## Development

```bash
bun test          # unit tests, no network
bun run check     # typecheck + tests
```

MIT licensed.

`ocr.ts` owns every platform backend behind one `ocrImage()` call. `caption.ts`
owns the resumable bulk loop. `image.ts` owns source loading and `Bun.Image`
metadata. `cli.ts` and `mcp.ts` are the two frontends.
