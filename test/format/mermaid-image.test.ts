// Card discord-mermaid-always-image (owner 2026-12-30): Mermaid reaches Discord as an image, or with a notice line.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hoistAsk, renderAnswerMedia, sendCopyDiagrams, withDiagrams } from "../../src/format/answermedia.ts";
import { DIAGRAM_FAIL_PREFIX, diagramNotice, drawable, findCharts, flowDot, hideDiagrams, hoistDiagrams, MAX_DIAGRAMS, mermaidBlock, parseFlow, renderCharts } from "../../src/format/chartrender.ts";
import { looksLikeMermaid, mermaidPage, mermaidTitle, mermaidType, renderMermaidPng } from "../../src/format/mermaidrender.ts";
import { prepareOutbound } from "../../src/format/outbound.ts";
import { lightFinal, lightRender } from "../../src/router/fastroute.ts";
import { buildPrompt, MERMAID_RULE } from "../../src/providers/preamble.ts";

/** Fake account number, built at run time (the public-export scan refuses it as a literal). */
const ACCT = `U${"1234567"}`;
const fence = (s: string, tag = "mermaid") => `\`\`\`${tag}\n${s}\n\`\`\``;
const FLOW = fence("graph TD\n  A[Start] --> B{Check}\n  B -->|yes| C(Done)");
const SEQ = fence("sequenceDiagram\n  Owner->>Bot: question\n  Bot-->>Owner: picture");
const BAD = fence("sequenceDiagram\n  Owner->>");
const dir = () => mkdtempSync(join(tmpdir(), "omp-mm-"));
const isPng = (p: string) => existsSync(p) && statSync(p).size > 500 && readFileSync(p).subarray(1, 4).toString() === "PNG";
const fake = async (_b: unknown, p: string) => void (await Bun.write(p, "png"));

describe("each send path: flowchart + sequenceDiagram become PNGs, no raw fence (real Chrome)", () => {
  const text = `Before\n\n${FLOW}\n\nBetween\n\n${SEQ}\n\nAfter`;
  test("sendText (final answer, /post, job mirror, stack thread, DM, follow-up)", async () => {
    const r = await renderAnswerMedia(text, { attached: 0, audio: false, charts: { dir: dir(), baseUrl: "https://x/t" } });
    expect(r.files.length).toBe(2);
    for (const f of r.files) expect(isPng(f.path)).toBe(true);
    const sent = prepareOutbound(r.text).messages.map((m) => m.content).join("\n");
    expect(sent).not.toContain("```");
    expect(sent).not.toContain("->>");
    expect(sent).toMatch(/Before[\s\S]*📈 Chart: Flow chart \([\s\S]*Between[\s\S]*📈 Chart: Sequence diagram \([\s\S]*After/);
  }, 60_000);
  test("direct messages (/btw, 🧠 local model, stack-job): files and text", async () => {
    const m = await withDiagrams(text, { page: false });
    expect(m.files.map((f) => f.name)).toEqual(["chart-1.png", "chart-2.png"]);
    for (const f of m.files) expect(isPng(f.attachment)).toBe(true);
    expect(m.text).not.toContain("```");
    expect(m.text).not.toContain("https://"); // page: false
    m.cleanup();
    for (const f of m.files) expect(existsSync(f.attachment)).toBe(false);
  }, 60_000);
  test("copy message: the pictures follow the exact text; none without a diagram", async () => {
    const sent: { content: string; files: number }[] = [];
    const send = async (content: string, files: unknown[]) => void sent.push({ content, files: files.length });
    await sendCopyDiagrams("plain text", send, () => {});
    expect(sent).toEqual([]);
    await sendCopyDiagrams(text, send, () => {}, { dir: dir(), render: fake });
    expect(sent.map((s) => s.files)).toEqual([2]);
    expect(sent[0]!.content).not.toContain("```");
    const logs: string[] = [];
    await sendCopyDiagrams(text, async () => { throw new Error("no"); }, (s) => logs.push(s), { dir: dir(), render: fake });
    expect(logs).toEqual(["copy message: diagram pictures not sent: no"]);
    // The copy is out: a failure before the drawing is logged too, never thrown (the caller would post the copy again).
    await sendCopyDiagrams(text, send, (s) => logs.push(s), { dir: dir(), get render(): never { throw new Error("no temp folder"); } });
    expect(logs[1]).toBe("copy message: diagram pictures not sent: no temp folder");
  });
});

describe("main.ts wiring: every path uses one of them", () => {
  const src = readFileSync(join(import.meta.dir, "../../src/main.ts"), "utf8");
  const part = (a: string, b: string) => {
    const i = src.indexOf(a);
    expect(i).toBeGreaterThan(-1);
    return src.slice(i, src.indexOf(b, i + a.length));
  };
  test("sendText draws, and hoists diagrams out of menu questions", () => {
    const body = part("async function sendText(", "const asks = new AskStore(");
    expect(body).toContain("await renderAnswerMedia(joined");
    expect(body).toContain("text = hoistAsk(ask, text)");
  });
  test("/post, copy, mirror, pinned models, stack-job", () => {
    const post = part("  post: async (channelId, text, files = [], opts) => {", "  messages: async (channelId");
    expect(post).toContain("await sendText(ch, text");
    expect(post).toContain("await sendCopyDiagrams(out.content");
    expect(part("  const post = async (channelId: string, text: string) => {", "  const status = (channelId")).toContain("await sendText(ch, sent");
    expect(part("function harnessDeps(", "const localOmps = new Map(")).toContain("sendText(await fetchCh(), answer");
    expect(part("  stackJob: async (o) => {", "  mirrorEnsure:")).toContain("withDiagrams(o.text");
  });
});

describe("failed render", () => {
  test("text stays with one notice line (real Mermaid parse error)", async () => {
    const r = await renderCharts(`Hi\n${BAD}\nBye`, { dir: dir() });
    expect(r.files).toEqual([]);
    expect(r.text).toContain(BAD);
    const notices = r.text.split("\n").filter((l) => l.startsWith(DIAGRAM_FAIL_PREFIX));
    expect(notices.length).toBe(1);
    expect(notices[0]).toContain("Parse error on line 2");
    expect(r.text).toBe(`Hi\n${notices[0]}\n${BAD}\nBye`);
  }, 60_000);
  test("no usable temp folder: the notice, no error (MR 412 review)", async () => {
    const old = process.env.TMPDIR;
    process.env.TMPDIR = join(dir(), "missing");
    try {
      const r = await withDiagrams(`a\n${SEQ}\nb`, { page: false, render: fake });
      expect(r.text).toMatch(/^a\n⚠️ Diagram picture failed \(.*\); source:\n```mermaid[\s\S]*\nb$/);
      r.cleanup();
    } finally {
      if (old === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = old;
    }
  });
  test("renderer error, unknown type, and the picture limit", async () => {
    const r = await renderCharts(SEQ, { dir: dir(), render: async () => { throw new Error("chrome timed out\nsecond line"); } });
    expect(r.text).toBe(`${DIAGRAM_FAIL_PREFIX} (chrome timed out); source:\n${SEQ}`);
    const many = await renderCharts(Array(MAX_DIAGRAMS + 1).fill(FLOW).join("\n\n"), { dir: dir(), render: fake, max: 0 });
    expect(many.files.length).toBe(MAX_DIAGRAMS);
    expect(many.text).toContain(`${DIAGRAM_FAIL_PREFIX} (only ${MAX_DIAGRAMS} pictures per answer)`);
  });
  test("the notice is one short line without markup or secrets", () => {
    expect(diagramNotice(`bad \`x\` ${ACCT}\nmore`)).toBe(`${DIAGRAM_FAIL_PREFIX} (bad x REDACTED-ACCOUNT); source:`);
    expect(diagramNotice("y".repeat(500)).length).toBeLessThan(200);
  });
});

test("a flow chart that no engine reads completely is no picture with a missing part (review finding 3)", async () => {
  const r = await renderCharts(fence("flowchart TD\nA[Start] --> B[Build]\nB --> C(Deploy (prod)) --> D[Roll back]"), { dir: dir() });
  expect(r.files).toEqual([]);
  expect(r.text).toContain(DIAGRAM_FAIL_PREFIX);
}, 60_000);

describe("limits and privacy", () => {
  test("diagrams are drawn even when attachments fill the message; charts are not", async () => {
    const bar = fence('{"type":"bar","title":"S","labels":["a"],"series":[{"name":"x","values":[1]}]}', "chart");
    const r = await renderAnswerMedia(`${bar}\n\n${SEQ}`, { attached: 10, audio: false, charts: { dir: dir(), render: fake } });
    expect(r.files.length).toBe(1);
    expect(r.text).toContain("```chart");
    expect(r.text).not.toContain("```mermaid");
  });
  test("account numbers are removed from the drawn source and no page is written", async () => {
    let seen = "";
    const d = dir();
    const r = await renderCharts(fence(`sequenceDiagram\n  A->>B: account ${ACCT}`), { dir: d, render: async (b, p) => { seen = b.source; await fake(b, p); } });
    expect(seen).toContain("account REDACTED-ACCOUNT");
    expect(r.text).toBe("📈 Chart: Sequence diagram");
    expect(r.files[0]!.path.startsWith(d)).toBe(false);
  });
  test("an account number in number codes is removed too (review finding 6)", async () => {
    const seen: string[] = [];
    for (const src of ["sequenceDiagram\n  A->>B: acct U#49;234567 end", "graph TD\n  A[U&#49;234567] --> B#35;", "sequenceDiagram\n  A->>B: acct U#0000049;234567 end", "graph TD\n  A[U&#x31;234567] --> B"]) {
      const r = await renderCharts(fence(src), { dir: dir(), render: async (b, p) => { seen.push(b.source, JSON.stringify(b.graph ?? "")); await fake(b, p); } });
      expect(r.text).not.toContain("http");
    }
    expect(seen.join()).not.toMatch(/234567/);
    expect(seen.join()).toContain("REDACTED-ACCOUNT");
  });
  test("the page has no remote source and cannot be closed by the diagram text", () => {
    const html = mermaidPage("graph TD\nA[</script><script>alert(1)</script>]", "file:///lib.js");
    expect(html).toContain("default-src 'none'");
    expect(html).not.toMatch(/https?:/);
    expect(html.match(/<\/script>/g)!.length).toBe(2);
  });
  test("a tall and wide diagram is scaled, not cut", async () => {
    const p = join(dir(), "w.png");
    await renderMermaidPng(`sequenceDiagram\n${Array.from({ length: 24 }, (_, i) => `  P${i}->>P${i + 1}: step ${i}`).join("\n")}`, p);
    const b = readFileSync(p);
    expect(b.readUInt32BE(16)).toBe(4800);
  }, 60_000);
});

describe("finding blocks", () => {
  test("types, titles, untagged blocks", () => {
    expect(mermaidType("%% note\n%%{init: {}}%%\nsequenceDiagram\nA->>B: x")?.label).toBe("Sequence diagram");
    expect(mermaidType("%%{init: {'theme':'dark'}}%% classDiagram\nA --> B")?.label).toBe("Class diagram");
    expect(mermaidType("constructor\nx")).toBeNull();
    expect(mermaidTitle("---\ntitle: My plan\n---\ngantt\n section A")).toBe("My plan");
    expect(mermaidTitle('pie showData title Pets\n "a" : 1')).toBe("Pets");
    expect(looksLikeMermaid("graph TD\nA-->B")).toBe(true);
    expect(looksLikeMermaid("graph the data\nfoo")).toBe(false);
    expect(findCharts(fence("sequenceDiagram\nA->>B: x", "")).length).toBe(1);
    expect(findCharts(fence("const a = 1;", "")).length).toBe(0);
  });
  test("other types never go through the flow subset (a class diagram has --> too)", () => {
    expect(parseFlow("classDiagram\nA --> B")).toBeNull();
    expect(parseFlow("sequenceDiagram\nA->B: hi")).toBeNull();
    expect(parseFlow("---\ntitle: T\n---\ngraph TD\nA --> B")).toMatchObject({ title: "T", nodes: [{ id: "A" }, { id: "B" }] });
  });
  test("nodes named like statements, compact links, line breaks (review round 2)", () => {
    const names = (src: string) => { const g = parseFlow(src)!; return [g.nodes.map((n) => n.id).join(), g.edges.length, g.partial ?? false]; };
    expect(names("flowchart TD\nClick[User clicks] --> B[Validate]\nB --> C")).toEqual(["Click,B,C", 2, false]);
    expect(names("flowchart TD\nTitle[Doc] --> B\nB --> End[Done]\nEnd --> Note[x]\nclick B \"https://x\"\nlinkStyle 0 stroke:red")).toEqual(["Title,B,End,Note", 3, false]);
    expect(names("graph TD\nA---B\nB-->C\nmy-node-.->A")).toEqual(["A,B,C,my-node", 3, false]);
    expect(flowDot(parseFlow("graph TD\nA[One<br/>Two] --> B")!)).toContain('label="One\\nTwo"');
  });
  test("syntax the subset does not know is marked, so Mermaid draws it", () => {
    expect(parseFlow("graph TD\nA & B --> C\nC --> D")!.partial).toBe(true);
    expect(parseFlow("graph TD\nsubgraph Production\nA --> B\nend")!.partial).toBe(true);
    expect(parseFlow("stateDiagram-v2\nA --> B\nnote right of A: never skip this")!.partial).toBe(true);
    expect(parseFlow("graph TD\nA --> B;")!.partial).toBeUndefined();
    // Statements on the header line (MR 412 review): Mermaid draws them, Graphviz would leave them out.
    expect(parseFlow("graph TD; A[Start] --> B\nB --> C")!.partial).toBe(true);
    for (const h of ["graph TD;", "graph", "flowchart-elk LR", "stateDiagram-v2", "graph TD %% note"]) expect(parseFlow(`${h}\nA --> B`)!.partial).toBeUndefined();
    expect(parseFlow("graph TD\nclassDef x fill:#123\nA --> B\nclass A, B x;")!.nodes.map((n) => n.cls)).toEqual(["x", "x"]);
  });
  test("fences: longer close, list, quote, unclosed, example inside another fence", () => {
    expect(findCharts("```mermaid\ngraph TD\nA-->B\n`````\nafter")[0]!.end).toBe(31);
    expect(findCharts("- ```mermaid\n  graph TD\n  A-->B\n  ```").length).toBe(1);
    expect(findCharts("> ```mermaid\n> graph TD\n> A-->B\n> ```")[0]!.source).toBe("graph TD\nA-->B");
    const open = "```mermaid\ngraph TD\nA-->B\n\nProse stays.";
    expect(open.slice(findCharts(open)[0]!.end)).toBe("\n\nProse stays.");
    expect(findCharts(`\`\`\`\`markdown\n${SEQ}\n\`\`\`\``)).toEqual([]);
  });
  test("an unclosed or glued fence never takes the text after it (review finding 1)", async () => {
    const js = "```js\nx()\n```\nend";
    const r = await renderCharts(`\`\`\`mermaid\ngraph TD\nA --> B\n\nIMPORTANT: do not deploy.\n\n${js}`, { dir: dir(), render: fake });
    expect(r.files.length).toBe(1);
    expect(r.text).toContain(`\n\nIMPORTANT: do not deploy.\n\n${js}`);
    const glued = "```mermaid\ngraph TD\nA --> B```\nProse.";
    expect(findCharts(glued)[0]).toMatchObject({ source: "graph TD\nA --> B", end: glued.length - 7 });
    const cut = "```mermaid\ngraph TD\nA --> B\n```js\nx()\n```";
    expect(cut.slice(findCharts(cut)[0]!.end)).toBe("\n```js\nx()\n```");
  });
  test("a fence after other text on the line is found; the text before it stays (review finding 4)", async () => {
    const r = await renderCharts(`Here: ${FLOW}\nafter`, { dir: dir(), page: false, render: fake });
    expect(r.text).toBe("Here: \n📈 Chart: Flow chart\nafter");
    expect(findCharts(`Run: \`\`\`bash\nls\n\`\`\`\n\n${FLOW}`).length).toBe(1);
    expect(findCharts("Write ```mermaid``` blocks.\nok").length).toBe(0);
  });
  test("a stray fence never hides a later diagram (review round 2)", async () => {
    for (const before of ["Wrap it in ``` fences like this.", "```js\nx()\n\nprose", "Run ```ls``` first."]) expect(findCharts(`${before}\n\n${FLOW}`).length).toBe(1);
    expect(findCharts(`Run \`\`\`ls\`\`\` then: ${FLOW}`).length).toBe(1);
    const open = "```mermaid\ngraph TD\nA --> B\n```ts title=a.ts\nx\n```";
    expect(open.slice(findCharts(open)[0]!.end)).toBe("\n```ts title=a.ts\nx\n```");
    const r = await renderCharts(`${FLOW} This shows the flow.\n\n${SEQ}`, { dir: dir(), page: false, render: fake });
    expect(r.text).toBe("📈 Chart: Flow chart This shows the flow.\n\n📈 Chart: Sequence diagram");
  });
  test("a fence at the end of a prose line never hides a chart; the words after a closing fence stay (MR 412 review)", async () => {
    const bar = fence('{"type":"bar","title":"S","labels":["a"],"series":[{"name":"x","values":[1]}]}', "chart");
    expect(findCharts(`Wrap it in \`\`\`\n\n${bar}`).map((b) => b.kind)).toEqual(["chart"]);
    expect(findCharts(`\`\`\`text\n${bar}\n\`\`\``)).toEqual([]);
    for (const end of [".", ":", ")."]) expect(findCharts(`${fence("let a", "js")}${end}\n\n${bar}`).map((b) => b.kind)).toEqual(["chart"]);
    for (const end of ["— done", "✅", '"', "."]) expect(findCharts(`${FLOW}${end}\n\n${bar}`).map((b) => b.kind)).toEqual(["flow", "chart"]);
    const quote = "~~~mermaid\ngraph TD\nA-->B\n\nx\n\n> ~~~mermaid\n> graph TD\n> C-->D\n> ~~~\n> words";
    expect(findCharts(quote).map((b) => b.source)).toEqual(["graph TD\nA-->B", "graph TD\nC-->D"]);
    const r = await renderCharts(`(see ${FLOW}). Then text.\n\n${SEQ}`, { dir: dir(), page: false, render: fake });
    expect(r.text).toBe("(see \n📈 Chart: Flow chart). Then text.\n\n📈 Chart: Sequence diagram");
  });
  test("scan time stays linear (review finding 2)", () => {
    // `k`: the size of the input.
    const inputs: ((k: number) => string)[] = [
      (k) => `${"~".repeat(40_000 * k)}\``,
      (k) => "```a\n".repeat(12_000 * k),
      (k) => `${"```a\n".repeat(12_000 * k)}${FLOW}`,
      (k) => "````mermaid\n```mermaid\n".repeat(4_000 * k),
      (k) => "``` ".repeat(12_000 * k),
      (k) => "```mermaid\n".repeat(6_000 * k),
      (k) => fence(`gantt${"\n".repeat(40_000 * k)}x`),
      (k) => fence("%%{".repeat(20_000 * k)),
      (k) => `${"- ```mermaid\nx\n\n".repeat(6_000 * k)}\`\`\`js`,
      (k) => fence(`graph TD\nclass${" ".repeat(40_000 * k)}!`),
      (k) => fence(`x${" ".repeat(40_000 * k)}title`),
    ];
    // Growth, not a fixed limit: the old limit for the total failed only on a busy CI runner (pipelines 3980, 4030, 4067 and
    // 4068) and did not say that hideDiagrams was quadratic on inputs 3 and 5. Both sizes run on the same runner: 4 times the
    // input costs about 4 times the CPU when the scan is linear, 16 times when it is quadratic. The extra 100 ms keep noise on
    // the fast inputs out.
    const cpuMs = (f: () => void): number => {
      const a = process.cpuUsage();
      f();
      const u = process.cpuUsage(a);
      return (u.user + u.system) / 1000;
    };
    const slow = (scan: (s: string) => void, input: (k: number) => string): boolean => {
      const [small, large] = [input(1), input(4)];
      let [a, b] = [Infinity, Infinity];
      for (let round = 0; round < 3; round++) { // best of 3: garbage collection
        a = Math.min(a, cpuMs(() => scan(small)));
        b = Math.min(b, cpuMs(() => scan(large)));
        if (b <= 8 * a + 100) return false;
      }
      return true;
    };
    for (const scan of [findCharts, hideDiagrams]) expect(inputs.flatMap((input, n) => (slow(scan, input) ? [`${scan.name} ${n}`] : []))).toEqual([]);
  });
  test("the picture gate counts diagrams, not text that is none", () => {
    expect(findCharts(SEQ).filter(drawable).length).toBe(1);
    expect(findCharts(fence("not a graph at all")).filter(drawable).length).toBe(0);
    expect(findCharts(fence("mindmap\n  root")).filter(drawable).length).toBe(0); // not in the tiny package
  });
});

test("quick chat: no raw Mermaid while it streams; the full sender posts the answer", () => {
  expect(lightRender("Look:\n```mermaid\nsequenceDiagram\n\n  A->>B")).toBe("Look:\n📈 _drawing the diagram…_");
  expect(hideDiagrams(`a\n${SEQ}\nb`)).toBe("a\n📈 _drawing the diagram…_\nb");
  expect(lightFinal(`x\n${fence("sequenceDiagram\nA->>B: x", "")}`, "m")).toBeNull();
});

test("a diagram that holds a code fence keeps its whole source when it moves", () => {
  const src = "graph TD\nA --> B\n```\nB --> C";
  expect(findCharts(mermaidBlock(src))[0]!.source).toBe(src);
});

test("menu questions: the diagram moves to the answer text, the same way each time", () => {
  const q = { id: "a", question: `Which flow?\n${SEQ}\nPick one.` };
  const h = hoistDiagrams([q, { id: "b", question: "Plain?" }]);
  expect(h.questions).toEqual([{ id: "a", question: "Which flow?\nPick one." }, { id: "b", question: "Plain?" }]);
  expect(h.text).toBe(SEQ);
  expect(hoistDiagrams([q]).questions[0]).toEqual(h.questions[0]!);
  const ask = { questions: [q] };
  expect(hoistAsk(ask, "Answer")).toBe(`Answer\n\n${SEQ}`);
  expect(ask.questions[0]!.question).toBe("Which flow?\nPick one.");
  expect(hoistAsk({ questions: null }, "Answer")).toBe("Answer");
});

test("agent instructions carry the rule in trusted and sandboxed runs", () => {
  const p = { source: { kind: "owner", authorId: "1" }, where: "#x", threadUrl: "u", content: "hi" } as Parameters<typeof buildPrompt>[0];
  for (const t of [true, false]) expect(buildPrompt(p, t)).toContain(MERMAID_RULE);
});
