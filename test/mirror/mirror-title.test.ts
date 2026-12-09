import { expect, test } from "bun:test";
import { channelTitle } from "../../src/mirror/mirror.ts";

test("channel display name drops machine/workspace prefix (owner 2026-10-24)", () => {
  expect(channelTitle("rig-github-firstmate", "rig", "firstmate")).toBe("👷‍♂️-firstmate");
  expect(channelTitle("rig-games-halo-mod", "rig", "halo-mod")).toBe("🎮-halo-mod");
  expect(channelTitle("rig-github-x", "rig")).toBe("🤖-rig-github-x");
});
