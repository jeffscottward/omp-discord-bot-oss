import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AskStore, answersText } from "../../src/ask/ask.ts";
import { recoverLine } from "../../src/ask/ask-parse.ts";
import { formatCustomAnswer, pickedLine, pickedUpdate, withNote } from "../../src/ask/askrows.ts";
describe("custom ✏️ Other answer truncation (card bot-ask-custom-answer-truncation)", () => {
  test("AskStore.answer and answersText deliver a 3500-char multi-paragraph custom answer intact", () => {
    const dir = mkdtempSync(join(tmpdir(), "ask-custom-"));
    try {
      const store = new AskStore(join(dir, "asks.json"));
      const set = store.create("ch1", [
        { id: "q1", question: "How should we proceed?", options: ["Option A", "Option B", "✏️ Other"], multi: false },
      ]);
      const para1 = "First paragraph explaining the reasoning because we have already merged the prerequisite changes. ".repeat(15).trim();
      const para2 = "Second paragraph with specific deployment instructions and final sentinel_end_token_42. ".repeat(20).trim();
      const fullAnswer = `${para1}\n\n${para2}`;
      expect(fullAnswer.length).toBeGreaterThan(3000);

      const res = store.answer(AskStore.customId(set.setId, 0), [], Date.now(), fullAnswer);
      expect(typeof res).toBe("object");
      if (typeof res !== "object") throw new Error("expected completed AskSet");

      const delivered = answersText(res);
      expect(delivered).toContain(para1);
      expect(delivered).toContain(para2);
      expect(delivered).toContain("sentinel_end_token_42");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("recoverLine preserves custom answers longer than 1000 chars", () => {
    const longAnswer = `${"word ".repeat(450)}final_recovered_word`;
    expect(longAnswer.length).toBeGreaterThan(2000);
    const line = recoverLine("❓ What should we do?\n\n1️⃣ Option A", null, longAnswer);
    expect(line).not.toBeNull();
    expect(line!).toContain("final_recovered_word");
    expect(line!).toContain(longAnswer);
  });

  test("pickedUpdate on a near-2000-char ask message never cuts mid-word and chunks cleanly", () => {
    const nearLimitMenu = `❓ ${"context ".repeat(220)}end?\n\n1️⃣ A\n2️⃣ B\n3️⃣ ✏️ Other`;
    expect(nearLimitMenu.length).toBeGreaterThan(1750);
    expect(nearLimitMenu.length).toBeLessThan(1960);

    const longAnswer = [
      "Paragraph one: " + "merged_word ".repeat(120) + "para1_end.",
      "Paragraph two: " + "deploy_word ".repeat(120) + "para2_end.",
    ].join("\n\n");
    const picked = `✅ ${formatCustomAnswer(longAnswer)}`;
    expect(picked.length).toBeGreaterThan(2500);

    const upd = pickedUpdate(nearLimitMenu, picked);
    expect(upd.content).toBe(`${nearLimitMenu}\n\n✅ ✏️ Answered below`);
    expect(upd.content.length).toBeLessThanOrEqual(2000);
    expect(upd.extras).toBeDefined();
    expect(upd.extras!.length).toBeGreaterThanOrEqual(2);
    expect(upd.extra).toBe(upd.extras![0]);

    for (const chunk of upd.extras!) {
      expect(chunk.length).toBeLessThanOrEqual(2000);
    }
    const recombined = upd.extras!.join(" ").replace(/\s+/g, " ");
    expect(recombined).toContain("para1_end.");
    expect(recombined).toContain("para2_end.");
    expect(recombined).not.toContain("merged_wor ");
    expect(recombined).not.toContain("deploy_wor ");
  });

  test("pickedUpdate omits Answered below when base message has no room for it", () => {
    const fullMenu = `❓ ${"x".repeat(1985)}`;
    const upd = pickedUpdate(fullMenu, `✅ ${formatCustomAnswer("Short custom reply")}`);
    expect(upd.content).toBe(fullMenu);
    expect(upd.content.length).toBeLessThanOrEqual(2000);
    expect(upd.extra).toBe("✅ ✏️ *Short custom reply*");
    expect(upd.extras).toEqual(["✅ ✏️ *Short custom reply*"]);
  });

  test("pickedLine and formatCustomAnswer preserve full note without 300-char cutoff or broken multi-line italics", () => {
    const multiPara = `${"alpha ".repeat(70)}mid_marker\n\n${"beta ".repeat(70)}tail_marker`;
    expect(multiPara.length).toBeGreaterThan(700);
    const q = { id: "q1", question: "Pick?", options: ["A", "B"], multi: true };
    const line = pickedLine(q, [0], multiPara);
    expect(line).toContain("mid_marker");
    expect(line).toContain("tail_marker");
    expect(line).toStartWith("✅ **1** + ✏️\n");
    expect(line).not.toContain("*alpha");
    expect(formatCustomAnswer("Short single line")).toBe("✏️ *Short single line*");
    expect(formatCustomAnswer("")).toBe("");
    expect(formatCustomAnswer("   ")).toBe("");
    expect(formatCustomAnswer("***")).toBe("✏️\n***");
    expect(formatCustomAnswer("* yes *")).toBe("✏️ *yes*");
    expect(withNote("Menu", "   ")).toBe("Menu");
    expect(withNote("Menu", "***")).toBe("Menu");
  });
});
