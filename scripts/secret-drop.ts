#!/usr/bin/env bun
// Owner 2026-10-23 (Discord UX item 2): ask the owner for a token without it passing through Discord or a model.
// Standing rule 2026-11-24: default channel is <#1450000001090519040> (🔐-auth-drops).
//   secret-drop --name "TaHoma token" --dest ~/.config/tahoma/token [--channel <name|id>] [--overwrite] [--ttl-min 60] [--wait] [--no-wait] [--card <id>]
//   secret-drop --close <id>   the sign-in finished without the form: remove the Needs-you row (a saved file is kept)
// The job's Herdr pane ($HERDR_PANE_ID) and --card are sent along, so the owner's replies in 🔐-auth-drops
// (text, screenshots) come back to this job (card fm-12h-triage).
// The bot posts a 🔐 button with a one-time, tailnet-only form. The owner pastes the value on the phone; the
// bot writes it to --dest (mode 0600). This command prints only the state and the length, never the value.
// Card secret-drop-typed-forms (owner 2026-11-29): make the form fit the request, like a credit-card form.
//   --field name:type:label[:required|optional]   (repeatable; types: text name email tel address date number
//                                                  textarea select=a|b|c secret)
//   --schema '<json array of {name,type,label,required?,options?}>'
// Only `secret` fields are masked (with a show/hide toggle). One secret field: --dest holds the plain value (old
// format). Any other form: --dest holds a JSON object {field: value}; an address is {street,city,state,zip,country}.
// Without --field/--schema the form is the old single masked value.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { checkFields, type Field, parseFieldSpec } from "../src/security/secretfields.ts";
import { closeCommand, parseCloseArg, runClose } from "../src/security/secretclose.ts";
import { AUTH_DROPS_CHANNEL_ID, DEFAULT_AUTH_DROPS_CHANNEL_ID, resolveAuthDropsChannelId } from "../src/config.ts";

export interface SecretDropRequestBody {
  name: string;
  dest: string;
  overwrite: boolean;
  channel: string;
  ttlMin?: number;
  pane?: string;
  card?: string;
  fields?: Field[];
}

/** Fields from repeated --field specs or one --schema (JSON text or @file). Error text for a bad spec. */
export function parseFieldArgs(args: string[]): Field[] | { error: string } | undefined {
  const specs: string[] = [];
  let schema: string | undefined;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--field" && args[i + 1] !== undefined) specs.push(args[++i]!);
    else if (args[i] === "--schema" && args[i + 1] !== undefined) schema = args[++i]!;
  }
  if (schema !== undefined && specs.length) return { error: "use --field or --schema, not both" };
  if (schema !== undefined) {
    let raw: unknown;
    try {
      raw = JSON.parse(schema.startsWith("@") ? readFileSync(schema.slice(1), "utf8") : schema);
    } catch (e) {
      return { error: `--schema: ${(e as Error).message}` };
    }
    return checkFields(raw);
  }
  if (!specs.length) return undefined;
  const out: Field[] = [];
  for (const spec of specs) {
    const f = parseFieldSpec(spec);
    if ("error" in f) return f;
    out.push(f);
  }
  return checkFields(out);
}

/**
 * Card ux-audit-f-20261214: default to non-blocking so agent turns never stall waiting for submission.
 * `--no-wait` stays accepted as a backwards-compatible no-op; `--wait` opts into polling; both together error.
 */
export function parseWaitFlag(args: readonly string[]): boolean | { error: string } {
  const wait = args.includes("--wait");
  const noWait = args.includes("--no-wait");
  if (wait && noWait) return { error: "use --wait or --no-wait, not both" };
  return wait;
}

export function buildSecretDropBody(
  args: string[],
  env: Record<string, string | undefined> = process.env,
  home = homedir(),
): SecretDropRequestBody | null {
  const opt = (k: string) => {
    const i = args.indexOf(k);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const name = opt("--name");
  const destRaw = opt("--dest");
  if (!name || !destRaw) return null;
  const dest = destRaw.replace(/^~(?=\/)/, home);
  const ttl = opt("--ttl-min");
  const channel = opt("--channel")?.trim() || resolveAuthDropsChannelId(env);
  const pane = env.HERDR_PANE_ID?.trim();
  const card = opt("--card")?.trim().replace(/^--.*/, ""); // `--card --no-wait`: no card value
  const fields = parseFieldArgs(args);
  if (fields && "error" in fields) throw new Error(fields.error); // a bad --field/--schema is a usage error
  return {
    name,
    dest,
    overwrite: args.includes("--overwrite"),
    channel,
    ...(ttl ? { ttlMin: Number(ttl) } : {}),
    ...(pane && /^w[A-Za-z0-9]+:p[A-Za-z0-9]+$/.test(pane) ? { pane } : {}),
    ...(card && /^[\w.-]{1,80}$/.test(card) ? { card } : {}),
    ...(fields ? { fields } : {}),
  };
}

const USAGE = `usage: secret-drop --name "<label>" --dest <~/.config/... file> [--channel <name|id>] [--overwrite] [--ttl-min 60] [--wait] [--no-wait] [--card <id>] [--field name:type:label[:required|optional]]... [--schema <json|@file>] (returns immediately by default; --wait polls until receipt; field types: text name email tel address date number textarea select=a|b|c secret; only secret is masked) (default channel: ${AUTH_DROPS_CHANNEL_ID || DEFAULT_AUTH_DROPS_CHANNEL_ID})
       secret-drop --close <id>   (the sign-in finished without the form: remove the Needs-you row)`;

if (import.meta.main) {
  const PORT = Number(process.env.OMP_BOT_HTTP_PORT ?? 47821);
  const args = process.argv.slice(2);
  let closeId: string | null;
  try {
    closeId = parseCloseArg(args);
  } catch (e) {
    console.error(`secret-drop: ${(e as Error).message}`);
    process.exit(2);
  }
  if (closeId) process.exit(await runClose("drop", closeId, PORT));
  if (args.includes("--help") || args.includes("-h")) {
    console.log(USAGE);
    process.exit(0);
  }
  const wait = parseWaitFlag(args);
  if (typeof wait !== "boolean") {
    console.error(`secret-drop: ${wait.error}`);
    process.exit(2);
  }
  let body: SecretDropRequestBody | null;
  try {
    body = buildSecretDropBody(args);
  } catch (e) {
    console.error(`secret-drop: ${(e as Error).message}`);
    process.exit(2);
  }
  if (!body) {
    console.log(USAGE);
    process.exit(2);
  }
  const r = await globalThis.fetch(`http://127.0.0.1:${PORT}/secret-drop`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const j = (await r.json()) as { ok?: boolean; id?: string; expiresAt?: number; message?: string; error?: string };
  if (!r.ok || !j.id) {
    console.error(`secret-drop: ${j.error ?? `HTTP ${r.status}`}`);
    process.exit(1);
  }
  console.log(`🔐 Button posted for "${body.name}" (${j.message ?? "Discord"}). Expires ${new Date(j.expiresAt!).toLocaleTimeString()}.`);
  console.log(`If the sign-in finishes without it: ${closeCommand(import.meta.path, j.id)}`);
  if (!wait) {
    console.log(`Check later: GET 127.0.0.1:${PORT}/secret-drop/${j.id}`);
    process.exit(0);
  }
  for (;;) {
    await Bun.sleep(3_000);
    const s = (await globalThis.fetch(`http://127.0.0.1:${PORT}/secret-drop/${j.id}`).then((x) => x.json()).catch(() => null)) as {
      state?: string;
      chars?: number;
    } | null;
    if (s?.state === "received" && typeof s.chars === "number") {
      console.log(`✅ Received ${s.chars} characters → ${body.dest} (0600${body.fields && !(body.fields.length === 1 && body.fields[0]!.type === "secret") ? ", JSON" : ""}).`);
      process.exit(0);
    }
    if (!s || s.state !== "waiting") {
      console.error(
        !s
          ? "secret-drop: the bot no longer knows this drop (restart?)"
          : s.state === "expired"
            ? "⌛ Expired before the owner sent the value."
            : s.state === "closed"
            ? "✅ Closed: the sign-in finished without this form. Nothing was saved."
            : "❌ The value could not be saved (nothing written). Ask again.",
      );
      process.exit(3);
    }
  }
}
