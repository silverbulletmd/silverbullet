import { expect, test } from "vitest";
import { getMediaMimeType } from "./media_mime.ts";

test("getMediaMimeType resolves markdown, media, and pdf extensions", () => {
  expect(getMediaMimeType("md")).toBe("text/markdown");
  expect(getMediaMimeType(".MD")).toBe("text/markdown");
  expect(getMediaMimeType("photo.png")).toBe("image/png");
  expect(getMediaMimeType("JPG")).toBe("image/jpeg");
  expect(getMediaMimeType("svg")).toBe("image/svg+xml");
  expect(getMediaMimeType("mp3")).toBe("audio/mpeg");
  expect(getMediaMimeType("mp4")).toBe("video/mp4");
  expect(getMediaMimeType("pdf")).toBe("application/pdf");
});

test("getMediaMimeType returns null for unknown or empty extensions", () => {
  expect(getMediaMimeType("")).toBeNull();
  expect(getMediaMimeType("unknownext")).toBeNull();
  expect(getMediaMimeType("constructor")).toBeNull();
});
