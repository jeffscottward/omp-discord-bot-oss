// Card chief-rename-phases-1-2: every lookup by name accepts "firstmate" and "chief".
import { describe, expect, test } from "bun:test";
import { hasMarkdownReportLink } from "../../src/board/dashlink.ts";
import { AGENT_STEP, MENU_ONLY_STEP } from "../../src/board/needsyou.ts";
import { PROTECTED } from "../../src/channels/cleanup.ts";
import { sweepKind } from "../../src/channels/declutter.ts";
import { isFirstmateTab } from "../../src/channels/firstmate.ts";
import { FIRSTMATE_SESSION } from "../../src/config.ts";
import { isChiefName, isMainChannelName, stackKey } from "../../src/core/chief.ts";
import { redactString } from "../../src/core/redact.ts";
import { splitPasteBlocks } from "../../src/format/blocks.ts";
import { validateLocalReportUrl } from "../../src/format/linkvalidate.ts";
import { channelTitle, sideSessionKey } from "../../src/mirror/mirror-parsers.ts";
import { firstmateTabs } from "../../src/ops/pauseall.ts";
import { firstmateNoWorkPreamble, forcedStack, stackPreamble } from "../../src/router/router.ts";
import { paneStack, stackCategoryName } from "../../src/router/stackcats.ts";

describe("chief and firstmate are the same name", () => {
  test("cleanup protects the main channel under both names and still closes job channels", () => {
    for (const n of ["chief", "firstmate", "👷‍♂️-chief", "👷‍♂️-firstmate", "rig-github-chief", "🔓-chief-uncensored", "🧹-chief-sweep", "🧹-firstmate-sweep"]) expect([n, PROTECTED.test(n)]).toEqual([n, true]);
    for (const n of ["🤖-chief-rename", "chief-names", "mischief", "handkerchief"]) expect([n, PROTECTED.test(n)]).toEqual([n, false]);
  });

  test("the pane send accepts the tabs CHIEF and FIRSTMATE only", () => {
    const tab = (label: string) => isFirstmateTab(JSON.stringify({ result: { tab: { label } } }));
    expect([tab("CHIEF"), tab("FIRSTMATE"), tab("chief-rename"), tab("🧹 FIRSTMATE sweep"), isFirstmateTab("no json")]).toEqual([true, true, false, false, false]);
    expect([...firstmateTabs([{ tab_id: "t1", label: "CHIEF" }, { tab_id: "t2", label: "job" }] as never)]).toEqual(["t1"]);
    expect(sideSessionKey({ machine: "rig", tab: "CHIEF", channelId: "1" } as never, null)).toBe(FIRSTMATE_SESSION.key);
    expect(paneStack({ paneId: "p", tab: "CHIEF", name: "rig-github-chief" }, [], [{ name: "firstmate", cwd: "~" }, { name: "kb", cwd: "~/kb" }] as never)).toBe("firstmate");
  });

  test("names of the main channel", () => {
    for (const n of ["firstmate", "chief", "Chief", "#chief", "👷‍♂️-chief", "#👷‍♂️-firstmate", "rig-github-firstmate", "rig-github-chief"]) expect([n, isMainChannelName(n)]).toEqual([n, true]);
    for (const n of ["chief-names", "rig-github-chief-names", "mischief", "dev", ""]) expect([n, isMainChannelName(n)]).toEqual([n, false]);
    expect([isChiefName(" Chief "), isChiefName("Chief risk officer"), isChiefName(null)]).toEqual([true, false, false]);
    const stacks = [{ name: "firstmate" }, { name: "kb" }] as never;
    expect([forcedStack("@chief hi", stacks)?.stack, forcedStack("stack: firstmate hi", stacks)?.stack, forcedStack("@chiefs hi", stacks)]).toEqual(["firstmate", "firstmate", null]);
    expect([stackKey("chief"), stackKey("vertex")]).toEqual(["firstmate", "vertex"]);
  });

  test("shown names: channel emoji and category", () => {
    expect(channelTitle("rig-github-chief", "rig", "chief")).toBe("👷‍♂️-chief");
    for (const n of ["firstmate-sweep", "chief-sweep"]) expect(channelTitle(`rig-github-${n}`, "rig", n)).toBe(`👷‍♂️-${n}`);
    expect(channelTitle("rig-github-chief-names", "rig", "chief-names")).toBe("🤖-chief-names");
    expect([stackCategoryName({ emoji: "👷", name: "firstmate" }, 0), stackCategoryName({ emoji: "👷", name: "firstmate" }, 1)]).toEqual(["👷 chief", "👷 chief 2"]);
  });

  test("prompts of routed messages say Chief, never FIRSTMATE", () => {
    const def = { name: "kb", title: "KB", emoji: "📚", description: "", cwd: "~" } as never;
    const p = stackPreamble(def, { stack: "kb", by: "rules", confidence: 1, detail: "x" } as never, "https://discord.com/x", "/tmp/kb.md") + firstmateNoWorkPreamble();
    expect(p).toContain("[Chief router]");
    expect(p).toContain("Report up to Chief");
    expect(p).not.toContain("FIRSTMATE");
  });

  test("texts that programs read", () => {
    for (const n of ["FIRSTMATE", "Chief"]) {
      expect(AGENT_STEP.test(`🧾 Receipt blocked: Needs ${n}: start it`)).toBe(true);
      expect(MENU_ONLY_STEP.test(`Answer the decision menu in ${n}`)).toBe(true);
      expect(splitPasteBlocks(`Paste into ${n}:\n\`\`\`\ndo it\n\`\`\``).map((s) => s.kind)).toEqual(["prose", "block"]);
    }
    for (const s of ["(host)", "- run it", "review", "\nmore"]) expect([s, AGENT_STEP.test(`🧾 Receipt blocked: Needs Chief ${s}`)]).toEqual([s, true]);
    expect(AGENT_STEP.test("🧾 Receipt blocked: Needs Chief risk officer sign-off")).toBe(false);
    for (const n of ["FIRSTMATE", "Chief"]) expect(sweepKind({ id: "1", content: `⚠️ ${n} restart did not finish: x`, author: { bot: true } } as never)).toBe("restart-notice");
    for (const l of ["**Paste into Chief:**", "Send Chief this:", "For Chief", "Paste this into Chief (new chat):", "1. Paste into Chief:", "Then paste this into Chief:", "Step 2: paste into Chief:", "✅ Paste into Chief:", "Prompt for Chief:"]) expect([l, splitPasteBlocks(`${l}\n\`\`\`\nx\n\`\`\``).map((s) => s.kind)]).toEqual([l, ["prose", "block"]]);
    for (const l of ["Send this to the Chief risk officer:", "Send this to Chief risk officer:", "Send this to the fire chief:", "Copy src/core/chief.ts:", "Search for chief:", "Test results for chief:", "Here is the regex for chief", "Copy this to `chief`.ts:", "Copy this to chief/index.ts:", "Send mail to chief@example.com:"]) expect(splitPasteBlocks(`${l}\n\`\`\`\nx\n\`\`\``).map((s) => s.kind)).toEqual(["prose"]);
    expect(splitPasteBlocks("```ts src/core/chief.ts\nx\n```").map((s) => s.kind)).toEqual(["prose"]);
    expect(splitPasteBlocks("Send the mischief list:\n```\ndo it\n```").map((s) => s.kind)).toEqual(["prose"]);
  });

  test("dashboard links and the setup link filter", () => {
    for (const n of ["firstmate", "chief"]) {
      expect(hasMarkdownReportLink(`[r](https://h/reports/${n}/?report=a.html)`, "a.html")).toBe(true);
      expect(validateLocalReportUrl(`https://omarchy-rig.example-tailnet.ts.net/reports/${n}/v2/?card=x`, { reportsRoot: "/tmp" }).ok).toBe(true);
      const out = redactString(`https://h/${n}/setup/abcdefghij0123456789`);
      expect(out).toContain(`/${n}/setup/[REDACTED-TOKEN]`);
    }
  });
});
