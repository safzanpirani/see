/** Shared image input and Bun-native metadata inspection. */

/** The source could not be fetched, as opposed to fetched-but-undecodable. */
export class SourceError extends Error {}

/** Links in our own and Google's messages that help the reader. */
const DOC_LINK = /^https:\/\/(ai\.google\.dev|aistudio\.google\.com)\//;

/** The parts of a URL that may be a token, also as another program prints them on their own. */
function secretsOf(url: string): string[] {
  if (!/^https?:\/\//i.test(url) || !URL.canParse(url)) return [];
  const { username, password, pathname, search, hash } = new URL(url);
  return [username, password, ...pathname.split("/"), ...search.split(/[?&=]/), hash.slice(1)].flatMap((part) => {
    let plain = part;
    try { plain = decodeURIComponent(part); } catch { /* not percent-encoded */ }
    return [part, plain, plain.replace(/\.\w+$/, "")];
    // A plain lowercase word such as "download" is no token, and messages use such words.
  }).filter((part) => part.length >= 20 || (part.length >= 6 && /[^a-z]/.test(part)));
}

/**
 * Message text without what may be a secret: of any URL only its host stays,
 * and the path and query parts of the `given` URLs are hidden wherever they appear.
 */
export function redactUrls(text: string, given: string[] = []): string {
  const hosts = text.replace(/https?:\/\/\S+/gi, (url) => DOC_LINK.test(url)
    ? url
    : url.replace(/^(https?:\/\/)(?:[^/?#]*@)?([^/?#]*)(.*)$/i, (_, scheme, host, rest) => scheme + host + (rest.length > 1 ? "/…" : rest)));
  return given.flatMap(secretsOf).sort((a, b) => b.length - a.length)
    .reduce((result, secret) => result.replaceAll(secret, "…"), hosts);
}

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
