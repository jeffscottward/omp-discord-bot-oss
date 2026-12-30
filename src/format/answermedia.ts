// Card discord-mermaid-always-image: the pictures of one Discord message. Every bot path that sends agent text uses one
// of these: sendText (final answers, /post, job mirror, stack threads, DMs, follow-ups) renderAnswerMedia; the few
// paths that send a message directly (/btw, 🧠 local model, /stack-job, copy messages) withDiagrams.
import { rmSync } from "node:fs";
import { type ChartOptions, findCharts, hoistDiagrams, MAX_CHARTS, mermaidBlock, orderImages, renderCharts } from "./chartrender.ts";
import { prepareOutbound } from "./outbound.ts";
import { ACCOUNT_RE, DISCORD_MAX_FILES, findTables, MAX_TABLES, type RenderedTables, renderTables, TABLES_DEADLINE_MS } from "./tablerender.ts";

export { chartLineCount } from "./chartrender.ts";
export { splitImages, tableLineCount } from "./tablerender.ts";

const MIN_TABLES_MS = 15_000;

export interface AnswerMediaOptions {
  /** Files that already ride on the answer (attachments), and whether it carries audio. */
  attached: number;
  audio: boolean;
  log?: (s: string) => void;
  /** Tests: chart renderer options. */
  charts?: ChartOptions;
}

/** Charts, diagrams and tables of an answer as PNGs, in the order of their lines. */
export async function renderAnswerMedia(text: string, o: AnswerMediaOptions): Promise<RenderedTables> {
  const t0 = Date.now();
  // Discord allows 10 files per message: leave room for tables, attachments and audio. Diagrams always become pictures;
  // those over the limit go to a follow-up message (splitImages).
  const max = Math.max(0, Math.min(MAX_CHARTS, DISCORD_MAX_FILES - o.attached - (o.audio ? 1 : 0) - Math.min(findTables(text).length, MAX_TABLES)));
  const charts = await renderCharts(text, { log: o.log, max, ...o.charts });
  // Slow diagrams leave the tables MIN_TABLES_MS.
  // Account check on the original text: chart blocks are gone from charts.text. One shared deadline.
  const tbl = await renderTables(charts.text, { log: o.log, accountData: ACCOUNT_RE.test(text), deadlineMs: Math.max(MIN_TABLES_MS, TABLES_DEADLINE_MS - (Date.now() - t0)) });
  return { ...tbl, files: orderImages(tbl.text, tbl.files, charts.files), tmpDirs: [...(tbl.tmpDirs ?? []), ...charts.tmpDirs] };
}

export interface MessageMedia {
  text: string;
  files: { attachment: string; name: string }[];
  /** Call after the send. */
  cleanup: () => void;
}

/** For one message sent without sendText: the text with its charts and diagrams drawn, and their files (at most 10). */
export async function withDiagrams(text: string, opts: ChartOptions = {}): Promise<MessageMedia> {
  const r = await renderCharts(text, opts);
  return {
    text: r.text,
    files: r.files.map((f) => ({ attachment: f.path, name: f.name })),
    cleanup: () => { for (const d of r.tmpDirs) rmSync(d, { recursive: true, force: true }); },
  };
}

/** Moves the diagrams of the menu questions into the answer text (hoistDiagrams); returns the new text. */
export function hoistAsk<Q extends { question: string }>(ask: { questions?: Q[] | null }, text: string): string {
  if (!ask.questions) return text;
  const h = hoistDiagrams(ask.questions);
  ask.questions = h.questions;
  return h.text ? `${text}\n\n${h.text}`.trim() : text;
}

/**
 * A copy message keeps its Mermaid text exactly; its pictures follow in the next message. The copy is out already, so
 * a failure is only logged: an error would make the caller post the copy again.
 */
export async function sendCopyDiagrams(text: string, send: (content: string, files: MessageMedia["files"]) => Promise<unknown>, log: (s: string) => void, opts: ChartOptions = {}): Promise<void> {
  const blocks = findCharts(text).filter((b) => b.kind === "flow");
  if (!blocks.length) return;
  let pic: MessageMedia | undefined;
  try {
    pic = await withDiagrams(blocks.map((b) => mermaidBlock(b.source)).join("\n"), { log, page: false, ...opts });
    const parts = prepareOutbound(pic.text).messages;
    for (const [i, p] of parts.entries()) await send(p.content, i === parts.length - 1 ? pic.files : []);
  } catch (e) {
    log(`copy message: diagram pictures not sent: ${(e as Error).message}`);
  } finally {
    pic?.cleanup();
  }
}
