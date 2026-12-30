// Card egm-visuals-gate (owner rule 2026-11-14; design docs/designs/egm-visuals-gate.md): a job message that names
// an EGM document (rule R1) must carry a picture (R2): an image file the bot uploads (PNG, JPEG, GIF, WebP magic
// bytes) or a ```mermaid / ```flow / ```chart block that findCharts parses. /post refuses a miss (src/http.ts);
// the mirror posts a note and sends the job a picture bounce (src/main.ts). scripts/mc_flow.py holds the same
// rules for `mc receipt`. The checker fails open: an error is logged and counted, the message goes through.
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { drawable, findCharts } from "./chartrender.ts";

export const RULES_FILE = join(import.meta.dir, "..", "..", "config", "egm-picture.json");
/** Kill switch (G9): this file turns all three checks off. Tests point OMP_EGM_PICTURE_OFF_FILE elsewhere. */
export const offFile = (): string => process.env.OMP_EGM_PICTURE_OFF_FILE || join(homedir(), ".config", "omp-discord", "egm-picture-gate.off");

export interface PictureRules {
  docName: RegExp[];
  docPath: RegExp[];
  magic: { png: string; jpeg: string; gif: string; webp: string };
}

/** Throws on a missing or bad rule file. */
export function loadPictureRules(path = RULES_FILE): PictureRules {
  const j = JSON.parse(readFileSync(path, "utf8")) as { docNameRe?: unknown; docPathRe?: unknown; magic?: Record<string, unknown> };
  const list = (v: unknown, k: string) => {
    if (!Array.isArray(v) || !v.length || v.some((x) => typeof x !== "string")) throw new Error(`${k} must be a non-empty string array`);
    return (v as string[]).map((s) => new RegExp(s));
  };
  const m = j.magic ?? {};
  for (const k of ["png", "jpeg", "gif", "webp"]) if (typeof m[k] !== "string" || !/^([0-9a-f]{2})+$/.test(m[k] as string)) throw new Error(`magic.${k} must be hex`);
  return { docName: list(j.docNameRe, "docNameRe"), docPath: list(j.docPathRe, "docPathRe"), magic: m as PictureRules["magic"] };
}

/** Path tokens of a text: split at spaces, quotes, backticks and brackets; edge punctuation and `:line` removed. */
export function pathTokens(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split(/[\s`'"()[\]<>{}|,]+/)) {
    const t = raw.replace(/^[*_~]+/, "").replace(/[.,;:!?*_~]+$/, "").replace(/:\d+(-\d+)?$/, "").replace(/[.,;:!?]+$/, "");
    if (t) out.push(t);
  }
  return out;
}

/** R1: the first path token that names an EGM document, else null. The file does not need to exist. */
export function findEgmDoc(text: string, rules: PictureRules): string | null {
  for (const t of pathTokens(text)) {
    const name = t.split("/").pop()!;
    if (rules.docName.some((r) => r.test(name)) || rules.docPath.some((r) => r.test(t))) return t;
  }
  return null;
}

/** R2 (a): a non-empty PNG, JPEG, GIF or WebP file (by magic bytes, not by name). SVG does not count. */
export function isPictureFile(path: string, rules: PictureRules): boolean {
  try {
    if (!existsSync(path) || !statSync(path).isFile() || statSync(path).size === 0) return false;
    const fd = openSync(path, "r");
    const buf = Buffer.alloc(12);
    let n = 0;
    try {
      n = readSync(fd, buf, 0, 12, 0);
    } finally {
      closeSync(fd);
    }
    const hex = buf.subarray(0, n).toString("hex");
    if (hex.startsWith(rules.magic.png) || hex.startsWith(rules.magic.jpeg) || hex.startsWith(rules.magic.gif)) return true;
    return hex.startsWith(rules.magic.webp) && n >= 12 && buf.subarray(8, 12).toString("latin1") === "WEBP";
  } catch {
    return false;
  }
}

/** R2: number of pictures the message will carry (image files + diagram blocks that parse). */
export function countPictures(text: string, files: string[], rules: PictureRules): number {
  return files.filter((f) => isPictureFile(f, rules)).length + findCharts(text).filter(drawable).length;
}

export const hasPicture = (text: string, files: string[], rules: PictureRules): boolean => countPictures(text, files, rules) > 0;

export const gateOff = (): boolean => existsSync(offFile());

/** F1: the /post refusal text. */
export const postFix = (doc: string): string =>
  `This post names EGM document ${doc} but carries no picture. Add the image to the \`files\` field of the /post body, or add a \`\`\`mermaid or \`\`\`chart block, then post again.`;

/** /health field (G6): since the bot started. */
export const pictureStats = { rulesLoaded: false, checks: 0, misses: 0, checkerErrors: 0 };

let cached: PictureRules | null | undefined;
let rulesPath = RULES_FILE;
/** Test hook: reload the rule file (from `path`) on the next check. */
export function resetPictureRules(path = RULES_FILE): void {
  cached = undefined;
  rulesPath = path;
}

/** Load the rule file once (the bot calls this at start so /health shows rulesLoaded). null = not loaded: checks off. */
export function primePictureRules(log: (s: string) => void = () => {}): PictureRules | null {
  if (cached !== undefined) return cached;
  try {
    cached = loadPictureRules(rulesPath);
    pictureStats.rulesLoaded = true;
  } catch (e) {
    cached = null;
    pictureStats.rulesLoaded = false;
    pictureStats.checkerErrors++;
    log(`egm picture gate: rule file not loaded (${(e as Error).message}); checks are off`);
  }
  return cached;
}

export interface PictureCheckInput {
  route: "post" | "mirror";
  text: string;
  /** Absolute paths of the files the bot will upload with the message. */
  files: string[];
  card?: string;
  pane?: string;
}

/**
 * One check. Returns null when the message names no EGM document, the gate is off, or the checker failed
 * (fail open, G7); else the document and whether a picture is present.
 */
export function pictureCheck(o: PictureCheckInput, log: (s: string) => void = () => {}): { doc: string; picture: boolean } | null {
  try {
    if (gateOff()) return null;
    const rules = primePictureRules(log);
    if (!rules) return null;
    const doc = findEgmDoc(o.text, rules);
    if (!doc) return null;
    const pictures = countPictures(o.text, o.files, rules);
    pictureStats.checks++;
    if (!pictures) pictureStats.misses++;
    log(JSON.stringify({ egmPicture: { route: o.route, card: o.card ?? null, pane: o.pane ?? null, doc, pictures, result: pictures ? "pass" : "miss" } }));
    return { doc, picture: pictures > 0 };
  } catch (e) {
    pictureStats.checkerErrors++;
    log(JSON.stringify({ egmPicture: { route: o.route, card: o.card ?? null, pane: o.pane ?? null, result: "error", error: (e as Error).message } }));
    return null;
  }
}
