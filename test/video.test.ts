import { expect, test, describe } from "bun:test";
import { isYouTubeUrl, looksLikeVideo, parseOffset, toOffset, VideoError } from "../src/video.ts";

describe("looksLikeVideo", () => {
  test("recognises the links people actually paste", () => {
    for (const url of [
      "https://youtu.be/dQw4w9WgXcQ",
      "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      "https://www.youtube.com/shorts/abc123",
      "https://www.instagram.com/reel/C1x2y3z/",
      "https://www.tiktok.com/@user/video/7300000000000000000",
      "https://x.com/someone/status/1800000000000000000",
      "https://v.redd.it/abcdef",
      "https://vimeo.com/123456789",
    ]) {
      expect(looksLikeVideo(url)).toBe(true);
    }
  });

  test("a direct video URL counts even on an unknown host", () => {
    expect(looksLikeVideo("https://cdn.example.com/a/b/clip.mp4?sig=xyz")).toBe(true);
    expect(looksLikeVideo("https://cdn.example.com/a/b/clip.mkv")).toBe(true);
  });

  test("images, pages and stdin stay on the image path", () => {
    expect(looksLikeVideo("shot.png")).toBe(false);
    expect(looksLikeVideo("https://share.safzan.dev/slQAA8YB.webp")).toBe(false);
    expect(looksLikeVideo("https://example.com/blog/post")).toBe(false);
    expect(looksLikeVideo("-")).toBe(false);
  });

  test("local video paths count, whatever the case", () => {
    expect(looksLikeVideo("/tmp/clip.MP4")).toBe(true);
    expect(looksLikeVideo("./recordings/screen.mov")).toBe(true);
    expect(looksLikeVideo("./recordings/screen.mkv")).toBe(true);
  });
});

describe("isYouTubeUrl", () => {
  test("covers the short, mobile and music hosts", () => {
    expect(isYouTubeUrl("https://youtu.be/x")).toBe(true);
    expect(isYouTubeUrl("https://m.youtube.com/watch?v=x")).toBe(true);
    expect(isYouTubeUrl("https://music.youtube.com/watch?v=x")).toBe(true);
    expect(isYouTubeUrl("https://notyoutube.com/watch?v=x")).toBe(false);
    expect(isYouTubeUrl("https://www.tiktok.com/@a/video/1")).toBe(false);
  });
});

describe("parseOffset", () => {
  test("reads the three shapes a person would type", () => {
    expect(parseOffset("90")).toBe(90);
    expect(parseOffset("1:30")).toBe(90);
    expect(parseOffset("1:02:03")).toBe(3723);
    expect(parseOffset("1m30s")).toBe(90);
    expect(parseOffset("2h")).toBe(7200);
    expect(parseOffset("1.5")).toBe(1.5);
  });

  test("rejects anything it cannot read rather than guessing zero", () => {
    expect(() => parseOffset("soon")).toThrow(VideoError);
    expect(() => parseOffset("")).toThrow(VideoError);
  });
});

describe("toOffset", () => {
  test("emits the API's duration form without trailing zeros", () => {
    expect(toOffset(90)).toBe("90s");
    expect(toOffset(1.5)).toBe("1.5s");
    expect(toOffset(-3)).toBe("0s");
  });
});
