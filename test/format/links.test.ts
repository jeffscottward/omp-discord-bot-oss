import { describe, expect, test } from "bun:test";
import { splitPasteBlocks } from "../../src/format/blocks.ts";
import { maskedLabelText, shortenLinks, unwrapBacktickedUrls } from "../../src/format/links.ts";
import { setMentionCheck } from "../../src/format/mention.ts";
import { prepareOutbound } from "../../src/format/outbound.ts";

test("long URLs become short masked links; real code is untouched", () => {
  const out = shortenLinks(
    "a https://cdn.discordapp.com/x/y/IMG.png?ex=1&hm=2 b\n[https://x.com/u/status/123456789012](https://x.com/u/status/123456789012)\n`curl https://k.io/i`\n```sh\ncurl https://k.io/f\n```",
  );
  expect(out).toContain("[cdn.discordapp.com/IMG.png ↗](<https://cdn.discordapp.com/x/y/IMG.png?ex=1&hm=2>)");
  expect(out).toContain("[x.com ↗](<https://x.com/u/status/123456789012>)");
  expect(out).toContain("`curl https://k.io/i`");
  expect(out).toContain("```sh\ncurl https://k.io/f\n```");
});

test("queue-row link labels contain no URL or domain-like word (Discord would show raw markdown and open the domain)", () => {
  const domainish = /\b[\w-]+\.[\w-]{2,}\b/;
  const t = maskedLabelText("https://github.com/waveformeng/off-book back to the off book…");
  expect(t).toBe("🌐 Github link back to the off book…");
  expect(maskedLabelText("see https://www.instagram.com/systemcracker_1?obrf=MXN4 now")).toBe("see 🌐 Instagram link now");
  // Owner 2026-10-16: a 60-char preview cuts the URL mid-way and ends in "…".
  const cut = maskedLabelText("https://www.instagram.com/go.fixnotes?vrfl=MWYzYzE0bDI3czFrM…");
  expect(cut).toBe("🌐 Instagram link");
  expect(maskedLabelText("cut https://exa…")).not.toContain("http");
  expect(maskedLabelText("check go.fixnotes and topic-map.md please")).toBe("check go·fixnotes and topic-map·md please");
  for (const s of [t, cut, maskedLabelText("open example.org/x then v1.2")]) expect(s).not.toMatch(domainish);
  expect(maskedLabelText("a [b] c")).toBe("a b c");
  expect(maskedLabelText("plain words. Next sentence")).toBe("plain words. Next sentence");
});

test("no double arrow when the text already has ↗ after a link (owner 2026-10-22)", () => {
  const out = shortenLinks("Report: https://omarchy-rig.example.net/reports/discord-ux-review/ ↗ (PDF attached)");
  expect(out).toBe("Report: [omarchy-rig.example.net/discord-ux-review ↗](<https://omarchy-rig.example.net/reports/discord-ux-review/>) (PDF attached)");
  expect(shortenLinks("[x.com ↗](<https://x.com>)↗ ok")).toBe("[x.com ↗](<https://x.com>) ok");
  expect(shortenLinks("[Card: a ↗](<https://x.com/a>)")).toBe("[Card: a ↗](<https://x.com/a>)");
  expect(shortenLinks("Report: `https://omarchy-rig.example.net/reports/discord-ux-review/` ↗")).toBe(
    "Report: [omarchy-rig.example.net/discord-ux-review ↗](<https://omarchy-rig.example.net/reports/discord-ux-review/>)",
  );
});

describe("auto-unwrap backticked URLs (owner 2026-12-04)", () => {
  const REPORT_URL = "https://omarchy-rig.example-tailnet.ts.net/reports/foo/";
  const REPORT_LINK = `[omarchy-rig.example-tailnet.ts.net/foo ↗](<${REPORT_URL}>)`;

  test("unwraps inline backticked http(s) URLs into clickable links", () => {
    expect(unwrapBacktickedUrls(`Report: \`${REPORT_URL}\``)).toBe(`Report: ${REPORT_URL}`);
    expect(shortenLinks(`Report: \`${REPORT_URL}\``)).toBe(`Report: ${REPORT_LINK}`);
    expect(prepareOutbound(`Report: \`${REPORT_URL}\``).messages).toEqual([{ content: `Report: ${REPORT_LINK}` }]);

    // http://, inner padding spaces, double backticks, single-line triple backticks, multiple on one line
    expect(shortenLinks("Local: `http://localhost:3000/reports/qnt`")).toBe("Local: [localhost/qnt ↗](<http://localhost:3000/reports/qnt>)");
    expect(shortenLinks(`Padded: \`  ${REPORT_URL}  \``)).toBe(`Padded: ${REPORT_LINK}`);
    expect(shortenLinks(`Double: \`\`${REPORT_URL}\`\``)).toBe(`Double: ${REPORT_LINK}`);
    expect(shortenLinks(`Triple: \`\`\`${REPORT_URL}\`\`\``)).toBe(`Triple: ${REPORT_LINK}`);
    expect(shortenLinks("Compare `https://a.example.com/1` and `https://b.example.com/2`.")).toBe(
      "Compare [a.example.com/1 ↗](<https://a.example.com/1>) and [b.example.com/2 ↗](<https://b.example.com/2>).",
    );
  });

  test("unwraps fenced code blocks containing only a single URL", () => {
    const bare = `Report:\n\`\`\`\n${REPORT_URL}\n\`\`\``;
    expect(unwrapBacktickedUrls(bare)).toBe(`Report:\n${REPORT_URL}`);
    expect(shortenLinks(bare)).toBe(`Report:\n${REPORT_LINK}`);
    expect(prepareOutbound(bare).messages).toEqual([{ content: `Report:\n${REPORT_LINK}` }]);

    // ```text / ~~~ / 4-backtick / surrounding blank lines must also unwrap (not become paste blocks)
    const textFence = `Report:\n\`\`\`text\n\n  ${REPORT_URL}  \n\n\`\`\``;
    expect(splitPasteBlocks(textFence).map((s) => s.kind)).toEqual(["prose"]);
    expect(prepareOutbound(textFence).messages).toEqual([{ content: `Report:\n${REPORT_LINK}` }]);

    const tildeFence = `~~~\n${REPORT_URL}\n~~~`;
    expect(prepareOutbound(tildeFence).messages).toEqual([{ content: REPORT_LINK }]);

    const fourTicks = `\`\`\`\`\n${REPORT_URL}\n\`\`\`\``;
    expect(prepareOutbound(fourTicks).messages).toEqual([{ content: REPORT_LINK }]);
  });

  test("preserves URLs with parentheses, trailing punctuation, IPv6 literals, and surrounding delimiters", () => {
    // Parentheses & trailing URL-valid punctuation (inline and single-URL fenced)
    const wiki = "https://en.wikipedia.org/wiki/Rust_(programming_language)";
    expect(shortenLinks(`See \`${wiki}\``)).toBe(`See [en.wikipedia.org ↗](<${wiki}>)`);
    expect(prepareOutbound(`\`\`\`text\n${wiki}\n\`\`\``).messages).toEqual([
      { content: `[en.wikipedia.org ↗](<${wiki}>)` },
    ]);
    expect(shortenLinks("See `https://example.com/q?f=(a+b)&x=1`")).toBe(
      "See [example.com/q ↗](<https://example.com/q?f=(a+b)&x=1>)",
    );
    expect(shortenLinks("See `https://example.com/file_name_`")).toBe(
      "See [example.com/file_name_ ↗](<https://example.com/file_name_>)",
    );
    expect(shortenLinks("See `https://example.com/item?q=hi!`")).toBe(
      "See [example.com/item ↗](<https://example.com/item?q=hi!>)",
    );

    // IPv6 host literals (brackets stripped from label so Discord renders the masked link)
    expect(shortenLinks("See `http://[::1]`")).toBe("See [::1 ↗](<http://[::1]>)");
    expect(shortenLinks("See `http://[::1]:8080/health`")).toBe("See [::1/health ↗](<http://[::1]:8080/health>)");

    // Parenthesized, bracketed, or text-adjacent inline backticked URLs
    expect(shortenLinks(`Report (\`${REPORT_URL}\`)`)).toBe(`Report (${REPORT_LINK})`);
    expect(shortenLinks(`Report [\`${REPORT_URL}\`]`)).toBe(`Report [${REPORT_LINK}]`);
    expect(shortenLinks("`https://example.com/foo`now")).toBe("[example.com/foo ↗](<https://example.com/foo>)now");
    expect(shortenLinks("See`https://example.com/foo`")).toBe("See[example.com/foo ↗](<https://example.com/foo>)");
  });

  test("preserves multi-line code blocks, paste blocks, and shell commands containing URLs", () => {
    // Inline shell commands
    const inlineCmd = "Run `curl https://example.com` or `git clone https://github.com/a/b` now";
    expect(unwrapBacktickedUrls(inlineCmd)).toBe(inlineCmd);
    expect(shortenLinks(inlineCmd)).toBe(inlineCmd);
    expect(prepareOutbound(inlineCmd).messages).toEqual([{ content: inlineCmd }]);

    // Double / triple backtick inline commands
    const multiTickCmd = "Use ``curl https://example.com`` or ```curl https://example.com```";
    expect(shortenLinks(multiTickCmd)).toBe(multiTickCmd);

    // Mixed inline command + backticked report URL on the same line
    expect(shortenLinks(`Run \`curl https://example.com\` then open \`${REPORT_URL}\``)).toBe(
      `Run \`curl https://example.com\` then open ${REPORT_LINK}`,
    );

    // Backslash-escaped backticks do not invert code-span boundaries
    expect(shortenLinks("Use \\` for code, then `https://example.com/foo`")).toBe(
      "Use \\` for code, then [example.com/foo ↗](<https://example.com/foo>)",
    );
    expect(shortenLinks("Use \\` for code, then `curl https://example.com/foo`")).toBe(
      "Use \\` for code, then `curl https://example.com/foo`",
    );
    expect(unwrapBacktickedUrls("Use \\` for code, then `curl https://example.com/foo`")).toBe(
      "Use \\` for code, then `curl https://example.com/foo`",
    );

    // Unclosed double backticks do not swallow a following single-backtick span
    expect(shortenLinks("Unclosed `` then `https://example.com/foo`")).toBe(
      "Unclosed `` then [example.com/foo ↗](<https://example.com/foo>)",
    );

    // Multi-line code blocks (commands, code, multiple URLs, nested fences, unclosed fence)
    const multiLineShell = "```bash\ncurl -fsSL https://example.com/install.sh | sh\n```";
    expect(prepareOutbound(multiLineShell).messages).toEqual([{ content: multiLineShell }]);

    const twoUrls = "```\nhttps://a.example.com/1\nhttps://b.example.com/2\n```";
    expect(prepareOutbound(twoUrls).messages).toEqual([{ content: twoUrls }]);

    const mdBlockWithInline = `\`\`\`md\nSee \`${REPORT_URL}\` for details\n\`\`\``;
    expect(prepareOutbound(mdBlockWithInline).messages).toEqual([{ content: mdBlockWithInline }]);

    const nestedFence = `\`\`\`\`md\n\`\`\`\n${REPORT_URL}\n\`\`\`\n\`\`\`\``;
    expect(prepareOutbound(nestedFence).messages).toEqual([{ content: nestedFence }]);

    const unclosed = `\`\`\`\n${REPORT_URL}`;
    expect(unwrapBacktickedUrls(unclosed)).toBe(unclosed);
    expect(shortenLinks(unclosed)).toBe(unclosed);
    expect(prepareOutbound(unclosed).messages).toEqual([{ content: `${unclosed}\n\`\`\`` }]);

    // Real paste block containing prose + URL stays a paste block
    const pasteBlock = `\`\`\`text\nCheck ${REPORT_URL} and summarize it\n\`\`\``;
    expect(prepareOutbound(pasteBlock).messages).toEqual([{ content: pasteBlock, paste: true }]);
  });

  test("preserves existing markdown links, angle-bracket links, and placeholder URLs", () => {
    expect(shortenLinks(`[QNT Report](${REPORT_URL})`)).toBe(`[QNT Report](<${REPORT_URL}>)`);
    expect(shortenLinks(`[QNT Report](<${REPORT_URL}>)`)).toBe(`[QNT Report](<${REPORT_URL}>)`);
    expect(shortenLinks(`<${REPORT_URL}>`)).toBe(`<${REPORT_URL}>`);
    expect(shortenLinks("[`code-label`](https://example.com/docs)")).toBe("[`code-label`](<https://example.com/docs>)");
    expect(shortenLinks(`[Report](\`${REPORT_URL}\`)`)).toBe(`[Report](<${REPORT_URL}>)`);
    expect(shortenLinks(`[\`${REPORT_URL}\`](${REPORT_URL})`)).toBe(REPORT_LINK);

    // Markdown links with backticked URL inside label or parenthesized URL target stay valid
    expect(shortenLinks("[See `https://a.example.com/1` here](https://b.example.com/2)")).toBe(
      "[See `https://a.example.com/1` here](<https://b.example.com/2>)",
    );
    expect(unwrapBacktickedUrls("[See `https://a.example.com/1` here](https://b.example.com/2)")).toBe(
      "[See `https://a.example.com/1` here](https://b.example.com/2)",
    );
    expect(shortenLinks("[Wiki](`https://en.wikipedia.org/wiki/Foo_(bar)`)")).toBe(
      "[Wiki](<https://en.wikipedia.org/wiki/Foo_(bar)>)",
    );
    expect(shortenLinks("[Wiki](https://en.wikipedia.org/wiki/Foo_(bar))")).toBe(
      "[Wiki](<https://en.wikipedia.org/wiki/Foo_(bar)>)",
    );

    // Placeholders / invalid URLs inside backticks stay untouched
    expect(shortenLinks("Format: `https://...` or `https://api.example.com/{id}` or `<https://example.com>`")).toBe(
      "Format: `https://...` or `https://api.example.com/{id}` or `<https://example.com>`",
    );
  });

  test("unwraps backticked Discord links and mirrored terminal replies cleanly", () => {
    setMentionCheck(() => true);
    try {
      const chUrl = "https://discord.com/channels/1450000000012582912/123456789012345678";
      expect(shortenLinks(`See \`${chUrl}\``)).toBe("See <#123456789012345678>");
      expect(shortenLinks(`(\`${chUrl}\`)`)).toBe("(<#123456789012345678>)");
    } finally {
      setMentionCheck(null);
    }

    const mirrored = `🖥️ **qnt-job** · terminal reply\nDone. Report: \`${REPORT_URL}\``;
    expect(prepareOutbound(mirrored).messages).toEqual([
      { content: `🖥️ **qnt-job** · terminal reply\nDone. Report: ${REPORT_LINK}` },
    ]);
  });

  test("redacts secrets before unwrapping so redacted URLs never leak or mangle", () => {
    const out = prepareOutbound("`https://user:supersecret@example.com/private`");
    expect(out.messages[0]!.content).not.toContain("supersecret");
    expect(out.messages[0]!.content).toContain("[REDACTED-CRED]");
  });

  test("unwraps Discord-style opening-line fenced URLs and keeps non-empty info fences untouched", () => {
    const inlineFence = `Report:\n\`\`\`${REPORT_URL}\n\`\`\``;
    expect(unwrapBacktickedUrls(inlineFence)).toBe(`Report:\n${REPORT_URL}`);
    expect(shortenLinks(inlineFence)).toBe(`Report:\n${REPORT_LINK}`);
    expect(prepareOutbound(inlineFence).messages).toEqual([{ content: `Report:\n${REPORT_LINK}` }]);

    const labelledInlineFence = `Paste into FIRSTMATE:\n\`\`\`${REPORT_URL}\n\`\`\``;
    expect(splitPasteBlocks(labelledInlineFence).map((s) => s.kind)).toEqual(["prose"]);
    expect(prepareOutbound(labelledInlineFence).messages).toEqual([
      { content: `Paste into FIRSTMATE:\n${REPORT_LINK}` },
    ]);

    const withCodeBody = `\`\`\`${REPORT_URL}\necho hi\n\`\`\``;
    expect(shortenLinks(withCodeBody)).toBe(withCodeBody);
    expect(unwrapBacktickedUrls(withCodeBody)).toBe(withCodeBody);
  });

  test("wraps parenthesized backticked link targets in angle brackets in unwrapBacktickedUrls", () => {
    expect(unwrapBacktickedUrls("[Report](`https://example.com/a)b`)")).toBe("[Report](<https://example.com/a)b>)");
    expect(unwrapBacktickedUrls("[Report](`https://example.com/a(b`)")).toBe("[Report](<https://example.com/a(b>)");
    expect(unwrapBacktickedUrls("[Wiki](`https://en.wikipedia.org/wiki/Foo_(bar)`)")).toBe(
      "[Wiki](<https://en.wikipedia.org/wiki/Foo_(bar)>)",
    );
    expect(unwrapBacktickedUrls(`[Report](\`${REPORT_URL}\`)`)).toBe(`[Report](${REPORT_URL})`);
  });

  test("strips control characters from link labels and rejects raw control chars in backticked URLs", () => {
    expect(shortenLinks("See `https://example.com/a%0Ab`")).toBe(
      "See [example.com/ab ↗](<https://example.com/a%0Ab>)",
    );
    expect(shortenLinks("See `https://example.com/%0A`")).toBe(
      "See [example.com ↗](<https://example.com/%0A>)",
    );
    const rawCtrl = "`https://example.com/a\x00b`";
    expect(shortenLinks(rawCtrl)).toBe(rawCtrl);
    expect(unwrapBacktickedUrls(rawCtrl)).toBe(rawCtrl);
  });

  test("stays linear-time on adversarial unclosed markdown link prefixes", () => {
    const cases = [
      "[a](".repeat(5000),
      "[a](".repeat(5000) + "`",
      "[a](https://".repeat(3000) + ")",
      "[a](<https://".repeat(3000),
      "[a](https://x(".repeat(3000),
    ];
    const t0 = performance.now();
    for (const s of cases) {
      expect(shortenLinks(s)).toBe(s);
      expect(unwrapBacktickedUrls(s)).toBe(s);
    }
    expect(performance.now() - t0).toBeLessThan(200);
  });

  test("does not absorb closing backslash on escaped backticked URLs", () => {
    expect(shortenLinks("\\`https://example.com/foo\\`")).toBe(
      "\\`[example.com/foo ↗](<https://example.com/foo>)\\`",
    );
    expect(shortenLinks("\\`https://example.com/foo/\\`")).toBe(
      "\\`[example.com/foo ↗](<https://example.com/foo/>)\\`",
    );
    expect(unwrapBacktickedUrls("\\`https://example.com/foo\\`")).toBe("\\`https://example.com/foo\\`");
    expect(shortenLinks("\\\\`https://example.com/foo`")).toBe(
      "\\\\[example.com/foo ↗](<https://example.com/foo>)",
    );
    expect(shortenLinks("\\\\\\`https://example.com/foo\\\\\\`")).toBe(
      "\\\\\\`[example.com/foo ↗](<https://example.com/foo>)\\\\\\`",
    );
    expect(shortenLinks("path https://example.com/a\\b end")).toBe(
      "path [example.com/a ↗](<https://example.com/a>)\\b end",
    );
    setMentionCheck(() => true);
    try {
      const chUrl = "https://discord.com/channels/1450000000012582912/123456789012345678";
      expect(shortenLinks(`\\\`${chUrl}\\\``)).toBe("\\`<#123456789012345678>\\`");
    } finally {
      setMentionCheck(null);
    }
  });

  test("unwraps angle-bracketed backtick URLs in prose and markdown link targets", () => {
    expect(shortenLinks(`See <\`${REPORT_URL}\`>`)).toBe(`See ${REPORT_LINK}`);
    expect(shortenLinks(`See <\`\`${REPORT_URL}\`\`>`)).toBe(`See ${REPORT_LINK}`);
    expect(shortenLinks(`See <\`  ${REPORT_URL}  \`> ↗`)).toBe(`See ${REPORT_LINK}`);
    expect(unwrapBacktickedUrls(`See <\`${REPORT_URL}\`>`)).toBe(`See <${REPORT_URL}>`);

    // Commands and placeholders inside <`...`> or markdown link targets stay untouched
    const angleCmd = "Run <`curl https://example.com/a`> now";
    expect(shortenLinks(angleCmd)).toBe(angleCmd);
    expect(unwrapBacktickedUrls(angleCmd)).toBe(angleCmd);
    const placeholders = [
      "<`https://...`>",
      "<`https://api.example.com/{id}`>",
      "[Report](<`https://api.example.com/{id}`>)",
      "[Report](`<https://api.example.com/{id}>`)",
    ];
    for (const p of placeholders) {
      expect(shortenLinks(p)).toBe(p);
      expect(unwrapBacktickedUrls(p)).toBe(p);
    }

    // Escaped < and unclosed <`url` do not consume the literal `<`
    expect(shortenLinks(`\\<\`${REPORT_URL}\`>`)).toBe(`\\<${REPORT_LINK}>`);
    expect(shortenLinks(`<\`${REPORT_URL}\``)).toBe(`<${REPORT_LINK}`);

    // Markdown link targets with angle-bracketed backtick URLs or backticked angle URLs
    expect(shortenLinks(`[Report](<\`${REPORT_URL}\`>)`)).toBe(`[Report](<${REPORT_URL}>)`);
    expect(unwrapBacktickedUrls(`[Report](<\`${REPORT_URL}\`>)`)).toBe(`[Report](<${REPORT_URL}>)`);
    expect(shortenLinks(`[Report](<\`\`${REPORT_URL}\`\`>)`)).toBe(`[Report](<${REPORT_URL}>)`);
    expect(shortenLinks("[Report](<`https://example.com/a)b`>)")).toBe("[Report](<https://example.com/a)b>)");
    expect(unwrapBacktickedUrls("[Report](<`https://example.com/a)b`>)")).toBe("[Report](<https://example.com/a)b>)");
    expect(shortenLinks(`[Report](\`<${REPORT_URL}>\`)`)).toBe(`[Report](<${REPORT_URL}>)`);
    expect(unwrapBacktickedUrls(`[Report](\`<${REPORT_URL}>\`)`)).toBe(`[Report](<${REPORT_URL}>)`);

    // Discord channel, message, and closed-channel links wrapped in <`...`>
    const chUrl = "https://discord.com/channels/1450000000012582912/123456789012345678";
    const msgUrl = `${chUrl}/987654321098765432`;
    setMentionCheck(() => true);
    try {
      expect(shortenLinks(`See <\`${chUrl}\`>`)).toBe("See <#123456789012345678>");
      expect(shortenLinks(`See <\`${msgUrl}\`>`)).toBe(`See <#123456789012345678> ([message ↗](<${msgUrl}>))`);
    } finally {
      setMentionCheck(null);
    }
    setMentionCheck(() => false);
    try {
      expect(shortenLinks(`See <\`${chUrl}\`> ↗`)).toBe(`See [closed channel ↗](<${chUrl}>)`);
      expect(shortenLinks(`See <\`${msgUrl}\`> ↗`)).toBe(`See [message in a closed channel ↗](<${msgUrl}>)`);
    } finally {
      setMentionCheck(null);
    }
  });

  test("shortens arrowed, backticked, and angle-bracketed URL labels in markdown links", () => {
    expect(shortenLinks(`[${REPORT_URL} ↗](${REPORT_URL})`)).toBe(REPORT_LINK);
    expect(shortenLinks(`[${REPORT_URL}↗](<${REPORT_URL}>)`)).toBe(REPORT_LINK);
    expect(shortenLinks(`[\`${REPORT_URL}\` ↗](${REPORT_URL})`)).toBe(REPORT_LINK);
    expect(shortenLinks(`[\`<${REPORT_URL}>\`](\`<${REPORT_URL}>\`)`)).toBe(REPORT_LINK);
    expect(shortenLinks(`[\`<${REPORT_URL}>\` ↗](${REPORT_URL})`)).toBe(REPORT_LINK);
    expect(shortenLinks(`[<${REPORT_URL}> ↗](${REPORT_URL})`)).toBe(REPORT_LINK);
    expect(shortenLinks(`[<\`${REPORT_URL}\`> ↗](<\`${REPORT_URL}\`>) ↗`)).toBe(REPORT_LINK);
    expect(shortenLinks(`[Report ↗](${REPORT_URL})`)).toBe(`[Report ↗](<${REPORT_URL}>)`);
    // Placeholders inside backticked angle labels stay untouched
    expect(shortenLinks("[`<https://...>`](https://example.com/docs)")).toBe(
      "[`<https://...>`](<https://example.com/docs>)",
    );

    const chUrl = "https://discord.com/channels/1450000000012582912/123456789012345678";
    const msgUrl = `${chUrl}/987654321098765432`;
    setMentionCheck(() => true);
    try {
      expect(shortenLinks(`[${chUrl} ↗](<${chUrl}>)`)).toBe("<#123456789012345678>");
      expect(shortenLinks(`[${msgUrl} ↗](<${msgUrl}>)`)).toBe(`<#123456789012345678> ([message ↗](<${msgUrl}>))`);
    } finally {
      setMentionCheck(null);
    }
  });

  test("handles LineScanCtx start-scoped failedTicks, escaped multi-tick binary search, and paren/angle edge cases", () => {
    expect(shortenLinks("[prefix ``https://example.com/a`` then `` unclosed")).toBe(
      "[prefix [example.com/a ↗](<https://example.com/a>) then `` unclosed",
    );
    expect(unwrapBacktickedUrls("[prefix ``https://example.com/a`` then `` unclosed")).toBe(
      "[prefix https://example.com/a then `` unclosed",
    );
    // Escaped first backtick of a multi-backtick run with earlier same-length runs exercises binary search
    expect(shortenLinks("\\``https://example.com/a`")).toBe("\\`[example.com/a ↗](<https://example.com/a>)");
    expect(shortenLinks("`x` \\``https://example.com/a` `y`")).toBe(
      "`x` \\`[example.com/a ↗](<https://example.com/a>) `y`",
    );
    expect(shortenLinks("``x`` \\```https://example.com/a`` ``y``")).toBe(
      "``x`` \\`[example.com/a ↗](<https://example.com/a>) ``y``",
    );

    // Paren and angle target map edge cases
    expect(shortenLinks("([a](https://example.com/foo_(bar)))")).toBe("([a](<https://example.com/foo_(bar)>))");
    expect(shortenLinks("[a(b](https://example.com/foo)")).toBe("[a(b](<https://example.com/foo>)");
    expect(shortenLinks("[a](https://example.com/foo(bar)")).toBe("[a](https://example.com/foo(bar)");
    expect(shortenLinks("[a](<https://example.com/a<b)>)")).toBe("[a](<https://example.com/a<b)>)");
    expect(shortenLinks("[a](<https://example.com/a b>)")).toBe("[a](<https://example.com/a b>)");
  });

  test("stays strictly linear-time on shortenBareProse ReDoS and LineScanCtx adversarial inputs", () => {
    const distinctTicks = Array.from({ length: 250 }, (_, i) => "`".repeat(i + 1)).join(" ") + "a".repeat(30000);
    const parenStorm = "[a](https://".repeat(3000) + "[b](https://x.com)".repeat(3000);
    const angleStorm = "[a](<https://".repeat(3000) + "a".repeat(20000);
    const bracketReDoS = "[".repeat(30000);
    const arrowAngleReDoS = "[a↗](<".repeat(10000);
    const arrowLabelStorm = `[${"↗".repeat(20000)}](https://x.com)`;

    const t0 = performance.now();
    expect(shortenLinks(bracketReDoS)).toBe(bracketReDoS);
    expect(shortenLinks(arrowAngleReDoS)).toBe(arrowAngleReDoS);
    expect(shortenLinks(angleStorm)).toBe(angleStorm);
    expect(unwrapBacktickedUrls(angleStorm)).toBe(angleStorm);
    expect(shortenLinks(distinctTicks)).toBe(distinctTicks);
    expect(unwrapBacktickedUrls(distinctTicks)).toBe(distinctTicks);
    const parenOut = shortenLinks(parenStorm);
    expect(parenOut).toContain("[b](<https://x.com>)");
    expect(unwrapBacktickedUrls(parenStorm)).toBe(parenStorm);
    expect(shortenLinks(arrowLabelStorm)).toBe(`[${"↗".repeat(20000)}](<https://x.com>)`);
    expect(performance.now() - t0).toBeLessThan(300);
  });
});
