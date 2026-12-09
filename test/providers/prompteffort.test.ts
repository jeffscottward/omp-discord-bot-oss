import { describe, expect, test } from "bun:test";
import { promptEffort, routerSkipReason, withoutThinking } from "../../src/router/fastroute.ts";

describe("promptEffort (card discord-prompt-effort-keyword)", () => {
  test("2026-11-19 owner message", () => {
    expect(promptEffort("look into why the dashboard is slow, use max level thinking")).toBe("max");
  });
  test.each([
    ["Use maximum reasoning for this", "max"],
    ["highest effort please", "max"],
    ["ultrathink: plan the migration", "max"],
    ["Max-thinking on this one", "max"],
    ["run it at xhigh", "xhigh"],
    ["use extra high reasoning", "xhigh"],
    ["think hard about the race", "high"],
    ["please think hard.", "high"],
    ["use xhigh reasoning", "xhigh"],
    ["think really hard", "high"],
    ["high effort on this", "high"],
    ["high level thinking please", "high"],
    ["low effort is fine here", "low"],
    ["just low thinking", "low"],
  ])("%s -> %s", (t, e) => expect(promptEffort(t)).toBe(e as never));
  test.each([
    "what's the max price today?",
    "the highest level of the tower",
    "set a high water mark",
    "I was thinking about lunch",
    "low tide is at 4",
    "maxed out the reasoning budget",
    "use `max thinking` in the config",
    "```\nmax effort\n```",
    "hard to think about",
    "I think hard drives are cheaper",
    "set the fan to extra high",
    "why is xhigh so slow?",
  ])("no hit: %s", (t) => expect(promptEffort(t)).toBeNull());
  test("max wins over low", () => expect(promptEffort("low effort draft, then max effort review")).toBe("max"));
  test("router skips the turn", () => {
    expect(routerSkipReason({ text: "hi, use max level thinking", attachments: 0, chosenModel: false, pinned: false, refs: false, automatic: false })).toBe("effort max asked in prompt");
    expect(routerSkipReason({ text: "hi there how are you", attachments: 0, chosenModel: false, pinned: false, refs: false, automatic: false })).toBeNull();
  });
  test("withoutThinking drops only the --thinking pair", () => {
    expect(withoutThinking(["--thinking", "low", "--advisor", "--tools", "read"])).toEqual(["--advisor", "--tools", "read"]);
  });
});
