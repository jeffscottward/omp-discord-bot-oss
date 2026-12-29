#!/usr/bin/env bun
// Owner 2026-12-05 (cards secret-pickup-copy-page, secret-pickup-reusable-until-ttl, secret-pickup-stdin-preamble):
// hand a short-lived secret (from --file or piped via --stdin) from the rig to the owner via a re-copyable
// tailnet Copy page (until TTL expiry or explicit Clear) posted in <#1450000001090519040> (🔐-auth-drops),
// without ever printing or sending the secret value to Discord, stdout, logs, or any AI model.
//
// Usage:
//   bun scripts/secret-pickup.ts (--file <path> | --stdin) --name "<label>" [--email <email>] [--note "<note>"] [--ttl-min 15] [--channel <id>] [--card <id>]
//   bun scripts/secret-pickup.ts --close <id>
//     Run this when the sign-in the value was for is verified: it wipes the value, removes the Needs-you row and marks
//     the Discord message done (card secret-rows-close-on-success). The post prints this command as `close`.

import { lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolveAuthDropsChannelId } from "../src/config.ts";
import { closeCommand, parseCloseArg, runClose } from "../src/security/secretclose.ts";

export interface SecretPickupRequestBody {
  name: string;
  value: string;
  email?: string;
  note?: string;
  ttlMin?: number;
  channel: string;
  pane?: string;
  card?: string;
}

const USAGE =
  "Usage: secret-pickup (--file <path> | --stdin) --name <label> [--email <email>] [--note <note>] [--ttl-min 15] [--channel <id>] [--card <id>]\n       secret-pickup --close <id>   (the sign-in is verified: wipe the value and remove the Needs-you row)";

const KNOWN_FLAGS: Record<string, true> = {
  "--stdin": true,
  "--file": true,
  "--name": true,
  "--email": true,
  "--note": true,
  "--ttl-min": true,
  "--channel": true,
  "--card": true,
  "--help": true,
  "-h": true,
};

interface ParsedSecretPickupOptions {
  source: { kind: "file"; fileRaw: string } | { kind: "stdin" };
  name: string;
  email?: string;
  note?: string;
  ttlMin?: number;
  channel: string;
  pane?: string;
  card?: string;
}

function parseSecretPickupOptions(
  args: string[],
  env: Record<string, string | undefined>,
): ParsedSecretPickupOptions | "help" | null {
  let hasFile = false;
  let fileRaw: string | undefined;
  let useStdin = false;
  let nameRaw: string | undefined;
  let emailRaw: string | undefined;
  let noteRaw: string | undefined;
  let ttlRaw: string | undefined;
  let channelRaw: string | undefined;
  let cardRaw: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const takeValue = (flag: string): string => {
      const next = args[i + 1];
      if (next === undefined || Object.hasOwn(KNOWN_FLAGS, next)) {
        throw new Error(`missing value for ${flag}`);
      }
      i++;
      return next;
    };
    if (a === "--help" || a === "-h") {
      return "help";
    } else if (a === "--stdin") {
      useStdin = true;
    } else if (a === "--file") {
      hasFile = true;
      if (args[i + 1] !== "--stdin") fileRaw = takeValue("--file");
    } else if (a === "--name") {
      nameRaw = takeValue("--name");
    } else if (a === "--email") {
      emailRaw = takeValue("--email");
    } else if (a === "--note") {
      noteRaw = takeValue("--note");
    } else if (a === "--ttl-min") {
      ttlRaw = takeValue("--ttl-min");
    } else if (a === "--channel") {
      channelRaw = takeValue("--channel");
    } else if (a === "--card") {
      if (args[i + 1] !== undefined && !args[i + 1]!.startsWith("--") && !Object.hasOwn(KNOWN_FLAGS, args[i + 1]!)) cardRaw = args[++i];
    } else if (a.startsWith("-")) {
      const eq = a.indexOf("=");
      const flagName = eq >= 0 ? a.slice(0, eq) : a;
      if (eq >= 0 && Object.hasOwn(KNOWN_FLAGS, flagName)) {
        throw new Error(`use space-separated syntax: ${flagName} <value>`);
      }
      throw new Error(`unknown option: ${flagName}`);
    } else {
      throw new Error("unexpected positional argument");
    }
  }
  if (hasFile && useStdin) throw new Error("use --file or --stdin, not both");
  const name = nameRaw?.trim();
  if ((!fileRaw && !useStdin) || !name) return null;
  const email = emailRaw?.trim() || undefined;
  const note = noteRaw?.trim() || undefined;
  const ttlMin = ttlRaw !== undefined ? Number(ttlRaw) : undefined;
  if (ttlMin !== undefined && (!Number.isFinite(ttlMin) || ttlMin <= 0)) {
    throw new Error("--ttl-min must be a positive number");
  }
  const channel = channelRaw?.trim() || resolveAuthDropsChannelId(env);
  const pane = env.HERDR_PANE_ID?.trim();
  const card = cardRaw?.trim().replace(/^--.*/, "");
  return {
    source: useStdin ? { kind: "stdin" } : { kind: "file", fileRaw: fileRaw! },
    name,
    ...(email ? { email } : {}),
    ...(note ? { note } : {}),
    ...(ttlMin !== undefined ? { ttlMin } : {}),
    channel,
    ...(pane && /^w[A-Za-z0-9]+:p[A-Za-z0-9]+$/.test(pane) ? { pane } : {}),
    ...(card && /^[\w.-]{1,80}$/.test(card) ? { card } : {}),
  };
}

function readPickupFile(fileRaw: string, home: string): string {
  const file = fileRaw.replace(/^~(?=\/)/, home);
  let st;
  try {
    st = lstatSync(file);
  } catch {
    throw new Error(`file not found or unreadable: ${fileRaw}`);
  }
  if (!st.isFile()) throw new Error(`not a regular file: ${fileRaw}`);
  return readFileSync(file, "utf8");
}

function readPickupStdinSync(readStdin: () => string): string {
  try {
    return readStdin();
  } catch {
    throw new Error("failed to read stdin");
  }
}

async function readPickupStdinAsync(): Promise<string> {
  try {
    return await Bun.stdin.text();
  } catch {
    throw new Error("failed to read stdin");
  }
}

function finalizeSecretPickupBody(
  opts: ParsedSecretPickupOptions,
  rawValue: string,
): SecretPickupRequestBody {
  const value = rawValue.trim();
  if (!value) {
    throw new Error(opts.source.kind === "stdin" ? "stdin is empty" : `file is empty: ${opts.source.fileRaw}`);
  }
  const { source: _source, ...rest } = opts;
  return { ...rest, value };
}

export function buildSecretPickupBody(
  args: string[],
  env: Record<string, string | undefined> = process.env,
  home = homedir(),
  readStdin: () => string = () => readFileSync(0, "utf8"),
): SecretPickupRequestBody | null {
  const parsed = parseSecretPickupOptions(args, env);
  if (!parsed || parsed === "help") return null;
  const raw =
    parsed.source.kind === "stdin"
      ? readPickupStdinSync(readStdin)
      : readPickupFile(parsed.source.fileRaw, home);
  return finalizeSecretPickupBody(parsed, raw);
}

if (import.meta.main) {
  const PORT = Number(process.env.OMP_BOT_HTTP_PORT ?? 47821);
  const args = process.argv.slice(2);
  let closeId: string | null;
  try {
    closeId = parseCloseArg(args);
  } catch (e) {
    console.error(`secret-pickup: ${(e as Error).message}`);
    process.exit(2);
  }
  if (closeId) process.exit(await runClose("pickup", closeId, PORT));
  let body: SecretPickupRequestBody;
  try {
    const parsed = parseSecretPickupOptions(args, process.env);
    if (parsed === "help") {
      console.log(USAGE);
      process.exit(0);
    }
    if (!parsed) {
      console.error(USAGE);
      process.exit(2);
    }
    const raw =
      parsed.source.kind === "stdin"
        ? await readPickupStdinAsync()
        : readPickupFile(parsed.source.fileRaw, homedir());
    body = finalizeSecretPickupBody(parsed, raw);
  } catch (e) {
    console.error(`secret-pickup: ${(e as Error).message}`);
    process.exit(2);
  }
  const r = await fetch(`http://127.0.0.1:${PORT}/secret-pickup`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }).catch((e: Error) => {
    console.error(`secret-pickup: bot loopback unreachable (${e.message})`);
    process.exit(1);
  });
  const j = (await r.json().catch(() => null)) as { ok?: boolean; id?: string; url?: string; expiresAt?: number; message?: string; error?: string } | null;
  if (!r.ok || !j?.ok) {
    console.error(`secret-pickup: ${j?.error ?? `HTTP ${r.status}`}`);
    process.exit(1);
  }
  console.log(JSON.stringify({ id: j.id, url: j.url, expiresAt: j.expiresAt, message: j.message, close: closeCommand(import.meta.path, j.id!) }));
}
