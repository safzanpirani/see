/**
 * Spawning helpers shared by the parts of `see` that shell out — the OCR
 * backends and the yt-dlp/ffmpeg video fetcher.
 */
import { spawn } from "node:child_process";

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface RunOptions {
  input?: string;
  timeoutMs?: number;
  /** Called with each output chunk as it arrives, for live progress. */
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
}

/** Run a command, capturing stdout/stderr. Never throws on a non-zero exit. */
export function run(cmd: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), opts.timeoutMs ?? 120_000);
    child.stdout.on("data", (d) => {
      stdout += d;
      opts.onStdout?.(String(d));
    });
    child.stderr.on("data", (d) => {
      stderr += d;
      opts.onStderr?.(String(d));
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ code: 127, stdout, stderr: String(e) });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
    if (opts.input !== undefined) child.stdin.end(opts.input);
    else child.stdin.end();
  });
}

/** True when `bin` is executable on PATH. */
export const onPath = async (bin: string) =>
  (await run(process.platform === "win32" ? "where" : "which", [bin], { timeoutMs: 5000 })).code === 0;
