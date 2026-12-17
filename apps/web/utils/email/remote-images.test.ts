import { beforeEach, describe, expect, it } from "vitest";
import {
  forgetLoadedRemoteImagesForTest,
  rememberRemoteImagesLoaded,
  remoteImagePolicy,
  remoteImagesLoadedFor,
  showsLoadImagesBar,
} from "./remote-images";

beforeEach(() => forgetLoadedRemoteImagesForTest());

describe("remoteImagePolicy", () => {
  it.each([
    ["ALWAYS", false, "load"],
    ["ALWAYS", true, "load"],
    ["ASK", false, "block"],
    ["ASK", true, "load"],
    ["NEVER", false, "block"],
    ["NEVER", true, "block"],
  ] as const)("%s with images loaded=%s → %s", (setting, loaded, policy) => {
    expect(remoteImagePolicy({ setting, loadedForMessage: loaded })).toBe(
      policy,
    );
  });
});

describe("showsLoadImagesBar", () => {
  it("shows only for Ask, on a message with remote images not yet loaded", () => {
    const base = { hasRemoteImages: true, loadedForMessage: false };
    expect(showsLoadImagesBar({ ...base, setting: "ASK" })).toBe(true);
    expect(showsLoadImagesBar({ ...base, setting: "ALWAYS" })).toBe(false);
    expect(showsLoadImagesBar({ ...base, setting: "NEVER" })).toBe(false);
    expect(showsLoadImagesBar({ ...base, setting: undefined })).toBe(false);
    expect(
      showsLoadImagesBar({ ...base, setting: "ASK", hasRemoteImages: false }),
    ).toBe(false);
    expect(
      showsLoadImagesBar({ ...base, setting: "ASK", loadedForMessage: true }),
    ).toBe(false);
  });
});

describe("loaded messages", () => {
  it("remembers the messages the user loaded images for", () => {
    expect(remoteImagesLoadedFor("m1")).toBe(false);
    rememberRemoteImagesLoaded("m1");
    expect(remoteImagesLoadedFor("m1")).toBe(true);
  });

  it("keeps the record bounded, dropping the oldest", () => {
    for (let index = 0; index < 205; index++)
      rememberRemoteImagesLoaded(`m${index}`);
    expect(remoteImagesLoadedFor("m0")).toBe(false);
    expect(remoteImagesLoadedFor("m204")).toBe(true);
  });
});
