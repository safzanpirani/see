/** Shared image input and Bun-native metadata inspection. */

/** The source could not be fetched, as opposed to fetched-but-undecodable. */
export class SourceError extends Error {}

/** Message text without what a URL may carry as a secret: its login, query and fragment. */
export const redactUrls = (text: string) => text.replace(/https?:\/\/\S+/gi, (url) =>
  url.replace(/^(https?:\/\/)[^/?#]*@/i, "$1").replace(/[?#].*$/, "?…"));

/** Resolve a path, an http(s) URL, or stdin to bytes. */
export async function readSource(src: string): Promise<Uint8Array> {
  if (src === "-") {
    const buf = await Bun.readableStreamToArrayBuffer(Bun.stdin.stream());
    if (buf.byteLength === 0) throw new SourceError("no image bytes on stdin");
    return new Uint8Array(buf);
  }
  if (/^https?:\/\//.test(src)) {
    const res = await fetch(src);
    if (!res.ok) throw new SourceError(`fetch ${src} failed: ${res.status} ${res.statusText}`);
    return new Uint8Array(await res.arrayBuffer());
  }
  const file = Bun.file(src);
  if (!(await file.exists())) throw new SourceError(`no such file: ${src}`);
  return file.bytes();
}

/** Read dimensions and format without decoding the full image. */
export async function probe(bytes: Uint8Array) {
  return new Bun.Image(bytes).metadata();
}
