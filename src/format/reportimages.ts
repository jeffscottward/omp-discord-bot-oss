// Card discord-report-image-inline: tailnet `/reports/...` image links do not render in Discord (its image proxy
// is outside the tailnet). Map such links to local files under the reports root and upload them as attachments.
import { realpathSync, statSync } from "node:fs";
import { basename, resolve, sep } from "node:path";
import { MAX_ATTACH_BYTES } from "../config.ts";
import { isSecretName } from "../security/sandbox.ts";
import { URL_IN_TEXT_RE, defaultReportsRoot, isLocalReportHost, trimUrlPunct } from "./linkvalidate.ts";

export const MAX_REPORT_IMAGES = 4;
const IMAGE_EXT = /\.(png|jpe?g|gif|webp)$/i;
const DENY_PART = /^(\.ssh|\.gnupg|\.password-store|\.aws|\.kube|\.docker|\.omp|\.config|1Password|keyrings|\.git)$/;

/** Local file for a tailnet/loopback `/reports/<path>.<image>` URL, or null (not an image, outside the root, bad path). */
export function reportImagePath(url: string, root = defaultReportsRoot()): string | null {
  let u: URL;
  try {
    u = new URL(trimUrlPunct(url));
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  if (!u.pathname.startsWith("/reports/") || !isLocalReportHost(u)) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(u.pathname);
  } catch {
    return null;
  }
  if (decoded.includes("\0") || !IMAGE_EXT.test(decoded)) return null;
  const base = resolve(root);
  const target = resolve(base, decoded.replace(/^\/reports\/+/, ""));
  if (!target.startsWith(base + sep)) return null;
  // Symlinks may not lead out of the reports root.
  let real: string, realRoot: string;
  try {
    real = realpathSync(target);
    realRoot = realpathSync(base);
  } catch {
    return null;
  }
  if (!real.startsWith(realRoot + sep)) return null;
  const parts = real.slice(realRoot.length).split(sep).filter(Boolean);
  if (parts.some((p) => DENY_PART.test(p) || isSecretName(p))) return null;
  return real;
}

/** Image files to upload for the report links in `text` (deduped, <= limit bytes each, at most `max`). */
export function reportImageFiles(
  text: string,
  opts: { root?: string; limit?: number; max?: number; skip?: string[] } = {},
): { path: string; name: string }[] {
  const limit = opts.limit ?? MAX_ATTACH_BYTES;
  const max = opts.max ?? MAX_REPORT_IMAGES;
  const seen = new Set(opts.skip ?? []);
  const names = new Set<string>();
  const out: { path: string; name: string }[] = [];
  for (const m of text.matchAll(URL_IN_TEXT_RE)) {
    if (out.length >= max) break;
    const p = reportImagePath(m[0], opts.root);
    if (!p || seen.has(p)) continue;
    seen.add(p);
    try {
      const st = statSync(p);
      if (!st.isFile() || st.size === 0 || st.size > limit) continue;
    } catch {
      continue;
    }
    let name = basename(p);
    for (let i = 2; names.has(name); i++) name = `${i}-${basename(p)}`;
    names.add(name);
    out.push({ path: p, name });
  }
  return out;
}
