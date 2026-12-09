import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Cause, Effect, Exit, Fiber } from "effect";
import { assign, createActor, createMachine } from "xstate";
import {
  CancelledError,
  ConfigError,
  DiscordDeliveryError,
  FmCliError,
  HerdrError,
  JudgeError,
  OmpProcessError,
  StateStoreError,
  TimeoutError,
  ValidationError,
  atomicWriteJsonEffect,
  execCommandEffect,
  readJsonSafeEffect,
  runBotEffect,
  runBotEffectExit,
  safeStepEffect,
  safeStepExitEffect,
  withRetryEffect,
} from "../../src/core/effect-runtime.ts";
import {
  containsSecret,
  redactPayload,
  redactString,
  redactText,
  redactValue,
  refreshSecretValues,
} from "../../src/core/redact.ts";
import {
  MAX_QUERY_LIMIT,
  TurboLogHub,
  createEffectTurboLoggerLayer,
  createTurboInspect,
  isTestRuntime,
  turboDebug,
  turboError,
  turboHub,
  turboLog,
  turboState,
  turboWarn,
  type TurboLogEntry,
} from "../../src/core/turbo-log.ts";

function makeTempDir(prefix = "omp-core-obs-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("src/core/redact.ts", () => {
  const dirsToClean: string[] = [];

  beforeEach(() => {
    // Reset runtime secret cache with empty env and nonexistent home so tests are deterministic.
    refreshSecretValues([], { home: "/nonexistent-omp-test-home", env: {}, includeKnownSecrets: false });
  });

  afterEach(() => {
    refreshSecretValues([], { home: "/nonexistent-omp-test-home", env: {}, includeKnownSecrets: false });
    while (dirsToClean.length > 0) {
      rmSync(dirsToClean.pop()!, { recursive: true, force: true });
    }
  });

  it("redacts legacy src/redact.ts rules (IBKR accounts, SSN, IDs, Discord/GitHub/API keys)", () => {
    const discordTok = ["MTAxMjM0NTY3ODkwMTIzNDU2Nw", "GhIjKl", "abcdefghijklmnopqrstuvwxyz0123456789"].join(".");
    const ghPat = `github_pat_${"A1b2C3d4E5".repeat(4)}`;
    const ghP = `ghp_${"AbCdEf0123".repeat(4)}`;
    const skKey = `sk-${"aB1cD2eF3gH4iJ5kL6mN7oP8"}`;

    const input = [
      "Accounts: U1234567 DU12345678 F7654321 DF87654321",
      "SSN 123-45-6789 and 123 45 6789 and TIN: 987654321",
      "DL: A1234567 passport no. P9876543 driver's license #AB12345",
      `Discord ${discordTok}`,
      `GH ${ghP} ${ghPat}`,
      `API ${skKey}`,
    ].join("\n");

    const res = redactText(input);
    expect(res.text).not.toContain("U1234567");
    expect(res.text).not.toContain("DU12345678");
    expect(res.text).not.toContain("F7654321");
    expect(res.text).not.toContain("DF87654321");
    expect(res.text).toContain("[REDACTED-ACCOUNT]");

    expect(res.text).not.toContain("123-45-6789");
    expect(res.text).not.toContain("123 45 6789");
    expect(res.text).not.toContain("987654321");
    expect(res.text).toContain("[REDACTED-SSN]");

    expect(res.text).not.toContain("A1234567");
    expect(res.text).not.toContain("P9876543");
    expect(res.text).not.toContain("AB12345");
    expect(res.text).toContain("[REDACTED-ID]");

    expect(res.text).not.toContain(discordTok);
    expect(res.text).not.toContain(ghP);
    expect(res.text).not.toContain(ghPat);
    expect(res.text).not.toContain(skKey);

    expect(res.redacted).toEqual(
      expect.arrayContaining([
        "ibkr-account",
        "ssn",
        "ssn-labeled",
        "id-document",
        "discord-token",
        "github-token",
        "api-key",
      ]),
    );
    expect(containsSecret(input)).toBe(true);
    expect(containsSecret(res.text)).toBe(false);
  });

  it("redacts quickreply.ts rules (PEM full/truncated, JWT, AWS keys, auth schemes, KV secrets)", () => {
    const fullPem = ["-----BEGIN " + "RSA PRIVATE KEY-----", ["MIIEpAIBAAKCA", "QEA1234567890"].join(""), "-----END " + "RSA PRIVATE KEY-----"].join("\n");
    const truncStartPem = ["-----BEGIN " + "PRIVATE KEY-----", ["MIIEvgIBADANB", "gkqhkiG9w0BAQ"].join("")].join("\n");
    const truncEndPem = "MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBK\n-----END EC PRIVATE KEY-----";
    const jwt = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiJ1c2VyMTIzIn0", "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c"].join(".");
    const awsKey = "AKIAIOSFODNN7EXAMPLE";
    const awsTemp = "ASIAIOSFODNN7EXAMPLE";

    expect(redactString(fullPem)).toBe("[REDACTED-PRIVATE-KEY]");
    expect(redactString(truncStartPem)).toBe("[REDACTED-PRIVATE-KEY]");
    expect(redactString(truncEndPem)).toBe("[REDACTED-PRIVATE-KEY]");

    const combined = [
      `jwt=${jwt}`,
      `aws=${awsKey} ${awsTemp}`,
      "Bearer AbCdEfGhIjKlMnOpQrStUvWx",
      "Basic dXNlcjpzdXBlcnNlY3JldHBhc3M=",
      "password=mySuperSecret123",
      'api_key: "secretValue98765"',
      "cookie=session_id_abcdef123456",
    ].join("\n");

    const res = redactText(combined);
    expect(res.text).not.toContain(jwt);
    expect(res.text).not.toContain(awsKey);
    expect(res.text).not.toContain(awsTemp);
    expect(res.text).not.toContain("AbCdEfGhIjKlMnOpQrStUvWx");
    expect(res.text).not.toContain("dXNlcjpzdXBlcnNlY3JldHBhc3M=");
    expect(res.text).not.toContain("mySuperSecret123");
    expect(res.text).not.toContain("secretValue98765");
    expect(res.text).not.toContain("session_id_abcdef123456");
    expect(containsSecret(res.text)).toBe(false);
  });

  it("redacts newly added gaps (unr_sk, sk-ant, sk-or, URL creds, HTTP headers, one-time URLs)", () => {
    const unrKey = ["unr", "sk", "1234567890abcdef1234"].join("_");
    const antKey = "sk-ant-api03-1234567890abcdef";
    const orKey = ["sk", "or", "v1", "1234567890abcdef1234"].join("-");

    const input = [
      `unr=${unrKey}`,
      `ant=${antKey}`,
      `or=${orKey}`,
      "db=postgres://admin:super_secret_pw@db.internal:5432/prod",
      "web=https://alice:hunter2@example.com/path",
      "redis=redis://:onlypass@127.0.0.1:6379",
      "Authorization: Bearer topsecretvalue12345",
      "X-Api-Key: custom-header-key-999",
      "Cookie: sid=abc123; csrf=xyz999",
      "Set-Cookie: sid=abc123; HttpOnly; Secure",
      "Proxy-Authorization: Basic Zm9vOmJhcg==",
      "drop=https://bot.example.com/secret-drop/oneTimeTok_Ab12-34",
      "setup=https://bot.example.com/firstmate/setup/setupTok_Xy98-76",
    ].join("\n");

    const res = redactText(input);
    expect(res.text).not.toContain(unrKey);
    expect(res.text).not.toContain(antKey);
    expect(res.text).not.toContain(orKey);
    expect(res.text).toContain("postgres://[REDACTED-CRED]@db.internal:5432/prod");
    expect(res.text).toContain("https://[REDACTED-CRED]@example.com/path");
    expect(res.text).toContain("redis://[REDACTED-CRED]@127.0.0.1:6379");
    expect(res.text).toContain("Authorization: [REDACTED-SECRET]");
    expect(res.text).toContain("X-Api-Key: [REDACTED-SECRET]");
    expect(res.text).toContain("Cookie: [REDACTED-SECRET]");
    expect(res.text).toContain("Set-Cookie: [REDACTED-SECRET]");
    expect(res.text).toContain("Proxy-Authorization: [REDACTED-SECRET]");
    expect(res.text).toContain("https://bot.example.com/secret-drop/[REDACTED-TOKEN]");
    expect(res.text).toContain("https://bot.example.com/firstmate/setup/[REDACTED-TOKEN]");
    expect(res.redacted).toEqual(
      expect.arrayContaining([
        "unrestricted-key",
        "anthropic-key",
        "openrouter-key",
        "url-credentials",
        "http-header",
        "secret-drop-url",
        "firstmate-setup-url",
      ]),
    );
    expect(containsSecret(res.text)).toBe(false);
  });

  it("preserves non-secret URLs, prices, and normal prose without false positives", () => {
    const benign = "AAPL is at $225.50 (100 shares). Visit http://localhost:8080/foo@bar or https://example.com/docs.";
    const res = redactText(benign);
    expect(res.text).toBe(benign);
    expect(res.redacted).toEqual([]);
    expect(containsSecret(benign)).toBe(false);
  });

  it("loads exact runtime secrets from config files, ntfy.json, env vars, and extraValues", () => {
    const fakeHome = makeTempDir("omp-fake-home-");
    dirsToClean.push(fakeHome);

    mkdirSync(join(fakeHome, ".config", "omp-discord"), { recursive: true });
    mkdirSync(join(fakeHome, ".config", "unrestricted"), { recursive: true });
    mkdirSync(join(fakeHome, ".config", "omp-notify"), { recursive: true });

    writeFileSync(join(fakeHome, ".config", "omp-discord", "shortcut-key"), "my-shortcut-key-xyz987\n");
    writeFileSync(join(fakeHome, ".config", "unrestricted", "api-key"), "my-unr-file-key-abc123\n");
    writeFileSync(
      join(fakeHome, ".config", "omp-notify", "ntfy.json"),
      JSON.stringify({
        topic: "private-ntfy-topic-9988",
        token: ["ntfy", "bearer", "tok", "7766"].join("-"),
        password: "ntfy-pass-5544",
      }),
    );

    refreshSecretValues(["runtime-extra-secret-42"], {
      home: fakeHome,
      env: {
        DISCORD_BOT_TOKEN: ["env", "discord", "tok", "112233"].join("-"),
        DISCORD_GUILD_ID: ["123456789", "012345678"].join(""), // pure digits snowflake: must NOT be redacted!
        MY_CUSTOM_API_KEY: "env-api-key-445566",
        APP_SECRET_SALT: "env-secret-salt-7788",
      },
      includeKnownSecrets: false,
    });

    const sample =
      "shortcut=my-shortcut-key-xyz987 unr=my-unr-file-key-abc123 topic=private-ntfy-topic-9988 " +
      "ntfytok=ntfy-bearer-tok-7766 ntfypw=ntfy-pass-5544 disc=env-discord-tok-112233 " +
      "guild=123456789012345678 key=env-api-key-445566 salt=env-secret-salt-7788 extra=runtime-extra-secret-42";

    const res = redactText(sample);
    expect(res.text).not.toContain("my-shortcut-key-xyz987");
    expect(res.text).not.toContain("my-unr-file-key-abc123");
    expect(res.text).not.toContain("private-ntfy-topic-9988");
    expect(res.text).not.toContain("ntfy-bearer-tok-7766");
    expect(res.text).not.toContain("ntfy-pass-5544");
    expect(res.text).not.toContain("env-discord-tok-112233");
    expect(res.text).not.toContain("env-api-key-445566");
    expect(res.text).not.toContain("env-secret-salt-7788");
    expect(res.text).not.toContain("runtime-extra-secret-42");
    // Snowflake ID preserved
    expect(res.text).toContain("guild=123456789012345678");
    expect(res.redacted).toContain("runtime-secret");
  });

  it("deeply redacts complex JS values (circular, Error, Map, Set, BigInt, Date, Uint8Array, sensitive keys, truncation)", () => {
    const cyclic: Record<string, unknown> = {
      ok: "hello",
      apiKey: "plain-not-pattern-but-sensitive-key",
      authorization: { nested: "secret" },
      webhookUrl: "https://discord.com/api/webhooks/123/abc",
      dsn: "https://sentry.io/123",
      topic: "my-topic",
      normalText: "key is sk-ant-1234567890abcdef1234",
      big: 9007199254740993n,
      when: new Date("2026-11-23T12:00:00.000Z"),
      bytes: new Uint8Array([1, 2, 3, 4]),
      longStr: `${"a".repeat(4500)} sk-or-1234567890abcdef1234`,
      hugeArr: Array.from({ length: 65 }, (_, i) => i),
      map: new Map<string, unknown>([
        ["public", "ok"],
        ["secretToken", "should-hide"],
      ]),
      set: new Set(["ok", "sk-ant-9999888877776666"]),
      err: new Error("failed with https://user:pw@host.internal/api"),
    };
    cyclic.self = cyclic;

    const redacted = redactValue(cyclic) as Record<string, unknown>;
    expect(redacted.ok).toBe("hello");
    expect(redacted.apiKey).toBe("[REDACTED-SECRET]");
    expect(redacted.authorization).toBe("[REDACTED-SECRET]");
    expect(redacted.webhookUrl).toBe("[REDACTED-SECRET]");
    expect(redacted.dsn).toBe("[REDACTED-SECRET]");
    expect(redacted.topic).toBe("[REDACTED-SECRET]");
    expect(redacted.normalText).toBe("key is [REDACTED-SECRET]");
    expect(redacted.big).toBe("9007199254740993n");
    expect(redacted.when).toBe("2026-11-23T12:00:00.000Z");
    expect(redacted.bytes).toBe("[Uint8Array(4 bytes)]");
    expect(redacted.self).toBe("[Circular]");

    const longStr = String(redacted.longStr);
    expect(longStr).toContain("... [truncated ");
    expect(longStr).not.toContain("sk-or-1234567890abcdef1234");

    const hugeArr = redacted.hugeArr as unknown[];
    expect(hugeArr.length).toBe(51);
    expect(hugeArr[50]).toBe("... [truncated 15 items]");

    const mapVal = redacted.map as { __type: string; entries: Array<[unknown, unknown]> };
    expect(mapVal.__type).toBe("Map");
    expect(mapVal.entries).toEqual([
      ["public", "ok"],
      ["secretToken", "[REDACTED-SECRET]"],
    ]);

    const setVal = redacted.set as { __type: string; values: unknown[] };
    expect(setVal.__type).toBe("Set");
    expect(setVal.values).toEqual(["ok", "[REDACTED-SECRET]"]);

    const errVal = redacted.err as { name: string; message: string; stack?: string };
    expect(errVal.name).toBe("Error");
    expect(errVal.message).toBe("failed with https://[REDACTED-CRED]@host.internal/api");
    expect(typeof errVal.stack).toBe("string");

    // Must be cleanly JSON-serializable
    expect(() => JSON.stringify(redacted)).not.toThrow();
  });

  it("MAJOR #3: redacts Discord webhooks, GitLab/Google/Slack tokens, secret object keys, expanded env vars, and ntfy url secrets", () => {
    const webhook1 = "https://discord.com/api/webhooks/123456789012345678/AbCdEf_123456-789.xyz";
    const webhook2 = "https://ptb.discord.com/api/v10/webhooks/987654321/tok_EN-999";
    const webhook3 = "https://canary.discordapp.com/api/webhooks/555/canaryToken-1";
    const gitlab = ["glpat", "AbCdEf1234567890_xyz"].join("-");
    const gitlabDeploy = "gldt-1234567890abcdef_99";
    const googleKey = ["AIza", "SyA1234567890abcdefghijklmnopqrstuv"].join("");
    const slackBot = ["xoxb", "123456789012", "123456789012", "AbCdEfGhIjKlMnOp"].join("-");

    const sample = [webhook1, webhook2, webhook3, gitlab, gitlabDeploy, googleKey, slackBot].join(" | ");
    const res = redactText(sample);
    for (const secret of [webhook1, webhook2, webhook3, gitlab, gitlabDeploy, googleKey, slackBot]) {
      expect(res.text).not.toContain(secret);
    }
    expect(res.redacted).toEqual(
      expect.arrayContaining(["discord-webhook", "gitlab-token", "google-api-key", "slack-token"]),
    );

    // Plain-object keys and Error extra keys containing secrets are redacted too
    const objWithSecretKeys: Record<string, unknown> = {
      "sk-ant-1234567890abcdef1234": "val1",
      [webhook1]: "val2",
    };
    const errWithSecretKey = Object.assign(new Error("oops"), {
      [gitlab]: "errVal",
    });
    const safeObj = redactValue(objWithSecretKeys) as Record<string, unknown>;
    const safeErr = redactValue(errWithSecretKey) as Record<string, unknown>;
    expect(JSON.stringify(safeObj)).not.toContain("sk-ant-1234567890abcdef1234");
    expect(JSON.stringify(safeObj)).not.toContain(webhook1);
    expect(JSON.stringify(safeErr)).not.toContain(gitlab);

    // Expanded ENV_SECRET_KEY_RE + ntfy.json obj.url (topic + userinfo password)
    const dir = makeTempDir("omp-redact-url-");
    dirsToClean.push(dir);
    mkdirSync(join(dir, ".config", "omp-notify"), { recursive: true });
    writeFileSync(
      join(dir, ".config", "omp-notify", "ntfy.json"),
      JSON.stringify({ url: "https://notifyuser:NtfyPassSecret99@ntfy.sh/private-ntfy-topic-42" }),
    );
    refreshSecretValues([], {
      home: dir,
      env: {
        DB_PASSWORD: "db-password-value-99",
        SMTP_PASSWD: "smtp-passwd-value-99",
        SIGNING_PRIVATE_KEY: "signing-privkey-value-99",
        CLOUD_CREDENTIAL: "cloud-credential-value-99",
        SESSION_COOKIE: "session-cookie-value-99",
        ALERT_WEBHOOK: "https://hooks.example.test/secret-hook-99",
        SERVICE_APIKEY: "service-apikey-value-99",
      },
      includeKnownSecrets: false,
    });

    const combined = [
      "NtfyPassSecret99",
      "private-ntfy-topic-42",
      "db-password-value-99",
      "smtp-passwd-value-99",
      "signing-privkey-value-99",
      "cloud-credential-value-99",
      "session-cookie-value-99",
      "https://hooks.example.test/secret-hook-99",
      "service-apikey-value-99",
    ].join(" ");
    const redactedEnv = redactText(combined);
    for (const s of combined.split(" ")) {
      expect(redactedEnv.text).not.toContain(s);
    }
    expect(redactedEnv.redacted).toContain("runtime-secret");
  });

  it("MINOR #9: preserves operational identifier keys (key, sessionKey, jobKey, cardKey, questionKey) while redacting secret key names", () => {
    const input = {
      key: "chan-123",
      sessionKey: "chan-123-venice",
      jobKey: "job-42",
      cardKey: "card-abc",
      questionKey: "q-99",
      apiKey: "val-1",
      api_key: "val-2",
      apikey: "val-3",
      privateKey: "val-4",
      secretKey: "val-5",
      accessKey: "val-6",
      signingKey: "val-7",
      shortcutKey: "val-8",
      authKey: "val-9",
      encryptionKey: "val-10",
      encryptKey: "val-11",
      clientKey: "val-12",
      token: "val-13",
      password: "val-14",
      passwd: "val-15",
      authorization: "val-16",
      cookie: "val-17",
      credential: "val-18",
      webhook: "val-19",
      dsn: "val-20",
      topic: "val-21",
    };

    const out = redactValue(input) as Record<string, unknown>;
    // Operational identifiers stay intact!
    expect(out.key).toBe("chan-123");
    expect(out.sessionKey).toBe("chan-123-venice");
    expect(out.jobKey).toBe("job-42");
    expect(out.cardKey).toBe("card-abc");
    expect(out.questionKey).toBe("q-99");

    // Secret key names stay strictly redacted!
    for (const secretField of [
      "apiKey",
      "api_key",
      "apikey",
      "privateKey",
      "secretKey",
      "accessKey",
      "signingKey",
      "shortcutKey",
      "authKey",
      "encryptionKey",
      "encryptKey",
      "clientKey",
      "token",
      "password",
      "passwd",
      "authorization",
      "cookie",
      "credential",
      "webhook",
      "dsn",
      "topic",
    ]) {
      expect(out[secretField]).toBe("[REDACTED-SECRET]");
    }
  });

  it("B1 + M2: redactPayload keeps >60 structural items, preserves technical prose & non-secret keys, and catches JSON KV, sk_live_, encrypted PEM, lowercase auth schemes", () => {
    // 1. B1: redactValue options + redactPayload preserves >60 items without truncation sentinels
    const items = Array.from({ length: 75 }, (_, i) => ({
      idx: i,
      note: i === 65 ? `leaked ${["sk", "live", "1234567890abcdefghij12"].join("_")}` : `item-${i}`,
      apiKey: i === 70 ? "secret-key-at-70" : undefined,
    }));
    const payload = redactPayload({ entries: items });
    expect(payload.entries).toHaveLength(75);
    expect(payload.entries[65]!.note).toBe("leaked [REDACTED-SECRET]");
    expect(payload.entries[70]!.apiKey).toBe("[REDACTED-SECRET]");
    expect(payload.entries[74]!.note).toBe("item-74");
    expect(JSON.stringify(payload)).not.toContain("[truncated");
    expect(JSON.stringify(payload)).not.toContain(["sk", "live", "1234567890abcdefghij12"].join("_"));

    const customArr = redactValue(Array.from({ length: 12 }, (_, i) => i), { maxArrayLen: 5 }) as unknown[];
    expect(customArr).toHaveLength(6);
    expect(customArr[5]).toBe("... [truncated 7 items]");

    // 2. M2: Prose non-corruption (author, max_tokens, oauth_provider, tokenizer, authorization prose, token count)
    const prose = [
      "author: owner",
      "max_tokens: 128000",
      "oauth_provider: google",
      "tokenizer: cl100k_base",
      "authorization: required before live trading",
      "Note: authorization: required before live trading",
      "token count is 42 and basic configuration works",
      "cookie: oatmeal raisin is delicious",
    ].join("\n");
    const proseRes = redactText(prose);
    expect(proseRes.text).toBe(prose);
    expect(proseRes.redacted).toEqual([]);
    expect(containsSecret(prose)).toBe(false);

    // 3. M2: JSON quoted KV, quoted multi-word password, embedded KV inside non-secret JSON field
    const jsonKv = `{"api_${"key"}": "${["venice", "1234567890"].join("_")}", "author": "owner", "max_tokens": "128000"}`;
    const jsonRes = redactText(jsonKv);
    expect(jsonRes.text).toBe('{"api_key": "[REDACTED-SECRET]", "author": "owner", "max_tokens": "128000"}');
    expect(containsSecret(jsonRes.text)).toBe(false);

    const multiWord = 'password="my secret phrase" and note="check password=mySuperSecret123"';
    const multiRes = redactText(multiWord);
    expect(multiRes.text).toBe('password="[REDACTED-SECRET]" and note="check password=[REDACTED-SECRET]"');
    expect(containsSecret(multiRes.text)).toBe(false);

    // 4. M2: sk_live_, sk_test_, pk_live_, rk_live_ underscore prefixes
    const stripeKeys = [
      ["sk", "live", "1234567890abcdefghij"].join("_"),
      ["sk", "test", "1234567890abcdefghij"].join("_"),
      "pk_live_1234567890abcdefghij",
      ["rk", "live", "1234567890abcdefghij"].join("_"),
    ].join(" ");
    const stripeRes = redactText(stripeKeys);
    expect(stripeRes.text).toBe("[REDACTED-SECRET] [REDACTED-SECRET] [REDACTED-SECRET] [REDACTED-SECRET]");
    expect(stripeRes.redacted).toContain("api-key");

    // 5. M2: Case-insensitive http-auth-scheme
    const lowerSchemes = "bearer my_secret_token_99 basic dXNlcjpwYXNzMTIz token tok_secret_abcdef";
    const lowerRes = redactText(lowerSchemes);
    expect(lowerRes.text).toBe("bearer [REDACTED-SECRET] basic [REDACTED-SECRET] token [REDACTED-SECRET]");
    expect(lowerRes.redacted).toContain("http-auth-scheme");

    // 6. M2: Encrypted PEM private key with Proc-Type / DEK-Info headers & blank line
    const encPem = [
      "-----BEGIN " + "RSA PRIVATE KEY-----",
      "Proc-Type: 4,ENCRYPTED",
      "DEK-Info: AES-128-CBC,1A2B3C4D5E6F7A8B9C0D1E2F3A4B5C6D",
      "",
      "MIIEpAIBAAKCAQEA1234567890abcdef",
      "-----END RSA PRIVATE KEY-----",
    ].join("\n");
    expect(redactString(encPem)).toBe("[REDACTED-PRIVATE-KEY]");

    // 7. M2: Narrowed ENV_SECRET_KEY_RE preserves non-secret DISCORD_* vars while redacting token/secret/key/webhook
    refreshSecretValues([], {
      home: "/nonexistent-omp-test-home",
      env: {
        DISCORD_GUILD_NAME: "jeff-prod-workspace",
        DISCORD_BOT_TOKEN: "discord-secret-tok-9999",
        DISCORD_CLIENT_SECRET: "discord-client-sec-8888",
        DISCORD_PUBLIC_KEY: "discord-pub-key-7777",
        DISCORD_ALERT_WEBHOOK: "https://hooks.example.test/disc-hook-6666",
      },
      includeKnownSecrets: false,
    });
    const envSample =
      "guild=jeff-prod-workspace tok=discord-secret-tok-9999 sec=discord-client-sec-8888 " +
      "pk=discord-pub-key-7777 wh=https://hooks.example.test/disc-hook-6666";
    const envRes = redactText(envSample);
    expect(envRes.text).toContain("guild=jeff-prod-workspace");
    expect(envRes.text).not.toContain("discord-secret-tok-9999");
    expect(envRes.text).not.toContain("discord-client-sec-8888");
    expect(envRes.text).not.toContain("discord-pub-key-7777");
    expect(envRes.text).not.toContain("disc-hook-6666");

    // 8. M2: Narrowed SENSITIVE_OBJECT_KEY_RE preserves bypassPause, author*, *Tokens, tokenizer, oauthProvider, authMode
    const safeMeta = redactValue({
      bypassPause: true,
      bypassAuth: false,
      author: "owner",
      authorId: "123456",
      inputTokens: 12000,
      outputTokens: 3400,
      maxTokens: 128000,
      tokenizer: "cl100k_base",
      oauthProvider: "google",
      authMode: "oauth",
      accessToken: "must-redact-tok",
      clientSecret: "must-redact-sec",
    }) as Record<string, unknown>;
    expect(safeMeta.bypassPause).toBe(true);
    expect(safeMeta.bypassAuth).toBe(false);
    expect(safeMeta.author).toBe("owner");
    expect(safeMeta.authorId).toBe("123456");
    expect(safeMeta.inputTokens).toBe(12000);
    expect(safeMeta.outputTokens).toBe(3400);
    expect(safeMeta.maxTokens).toBe(128000);
    expect(safeMeta.tokenizer).toBe("cl100k_base");
    expect(safeMeta.oauthProvider).toBe("google");
    expect(safeMeta.authMode).toBe("oauth");
    expect(safeMeta.accessToken).toBe("[REDACTED-SECRET]");
    expect(safeMeta.clientSecret).toBe("[REDACTED-SECRET]");
  });
});

describe("src/core/turbo-log.ts", () => {
  const dirsToClean: string[] = [];

  afterEach(() => {
    while (dirsToClean.length > 0) {
      rmSync(dirsToClean.pop()!, { recursive: true, force: true });
    }
  });

  it("formats expansive turbo syntax, extracts call-site file/line, and redacts secrets", () => {
    const hub = new TurboLogHub({ maxEntries: 50, diskPath: null });

    function sampleCallerFn() {
      const logged = turboLog(
        { jobId: "job-1", channelId: "ch-2", runId: "run-3", cardId: "card-4" },
        "payload",
        { token: "secret-val", msg: "hello sk-ant-1234567890abcdef1234" },
        "sample-step",
        hub,
      );
      return logged;
    }

    const entry = sampleCallerFn();
    expect(entry.seq).toBe(1);
    expect(entry.level).toBe("INFO");
    expect(entry.file).toBe("test/core/core-observability-effect.test.ts");
    expect(entry.line).toBeGreaterThan(0);
    expect(entry.fn.length).toBeGreaterThan(0);
    expect(entry.formatted).toContain("🚀 [");
    expect(entry.formatted).toContain("[INFO]");
    expect(entry.formatted).toContain("(sample-step) ➜ payload:");
    expect(entry.formatted).toContain("job=job-1 ch=ch-2 run=run-3 card=card-4");
    expect(entry.formatted).not.toContain("secret-val");
    expect(entry.formatted).not.toContain("sk-ant-1234567890abcdef1234");
    expect(entry.value).toEqual({ token: "[REDACTED-SECRET]", msg: "hello [REDACTED-SECRET]" });
  });

  it("enforces privacy: 'sensitive' before ring buffer, disk, and SSE broadcasts", () => {
    const dir = makeTempDir("omp-turbo-priv-");
    dirsToClean.push(dir);
    const diskPath = join(dir, "turbo.ndjson");
    const hub = new TurboLogHub({ maxEntries: 20, diskPath });

    const seen: TurboLogEntry[] = [];
    const unsub = hub.subscribe((e) => seen.push(e));

    const entry = turboLog(
      { privacy: "sensitive", stateContext: { privateNote: "never leak" } },
      "userPrompt",
      "my private medical question",
      "sensitive-input",
      hub,
    );
    unsub();

    expect(entry.privacy).toBe("sensitive");
    expect(entry.value).toBe("[SENSITIVE-REDACTED]");
    expect(entry.stateContext).toBe("[SENSITIVE-REDACTED]");
    expect(entry.formatted).toContain("[SENSITIVE-REDACTED]");
    expect(entry.formatted).not.toContain("medical question");

    expect(seen).toHaveLength(1);
    expect(seen[0]!.value).toBe("[SENSITIVE-REDACTED]");
    expect(hub.query()[0]!.value).toBe("[SENSITIVE-REDACTED]");

    const rawDisk = readFileSync(diskPath, "utf8");
    expect(rawDisk).not.toContain("medical question");
    expect(rawDisk).not.toContain("never leak");
    expect(rawDisk).toContain("[SENSITIVE-REDACTED]");
  });

  it("evicts old entries in ring buffer, tracks stats, and supports all query filters", () => {
    const hub = new TurboLogHub({ maxEntries: 5, diskPath: null });

    const received: number[] = [];
    const unsub1 = hub.subscribe((e) => received.push(e.seq));
    // Faulty subscriber must not break other subscribers
    const unsubBad = hub.subscribe(() => {
      throw new Error("subscriber failure");
    });

    turboDebug({ file: "src/a.ts", fn: "fnA", jobId: "j1" }, "v", 1, "one", hub);
    turboLog({ file: "src/a.ts", fn: "fnA", jobId: "j1", channelId: "c1" }, "v", 2, "two", hub);
    turboWarn({ file: "src/b.ts", fn: "fnB", jobId: "j2", channelId: "c1" }, "v", 3, "three", hub);
    turboError({ file: "src/b.ts", fn: "fnB", jobId: "j2", runId: "r1" }, "err", new Error("boom"), "four", hub);
    turboState({ machineId: "m1", prevState: "idle", nextState: "run", eventType: "START", cardId: "k1" }, hub);
    turboLog({ file: "src/c.ts", fn: "fnC", jobId: "j3", runId: "r2", cardId: "k2" }, "v", "needle-xyz", "six", hub);
    turboWarn({ file: "src/c.ts", fn: "fnC", jobId: "j3" }, "v", 7, "seven", hub);

    unsub1();
    unsubBad();

    const stats = hub.stats();
    expect(stats.totalEmitted).toBe(7);
    expect(stats.buffered).toBe(5);
    expect(stats.dropped).toBe(2);
    expect(stats.subscribers).toBe(0);
    expect(stats.levelCounts).toEqual({ TRACE: 0, DEBUG: 1, INFO: 2, WARN: 2, ERROR: 1, STATE: 1 });
    expect(received).toEqual([1, 2, 3, 4, 5, 6, 7]);

    expect(hub.query({ afterSeq: 5 }).map((e) => e.seq)).toEqual([6, 7]);
    expect(hub.query({ level: "WARN,ERROR" }).map((e) => e.seq)).toEqual([3, 4, 7]);
    expect(hub.query({ machineId: "m1" }).map((e) => e.seq)).toEqual([5]);
    expect(hub.query({ file: "src/c.ts", fn: "fnc" }).map((e) => e.seq)).toEqual([6, 7]);
    expect(hub.query({ jobId: "j2", runId: "r1" }).map((e) => e.seq)).toEqual([4]);
    expect(hub.query({ cardId: "k2" }).map((e) => e.seq)).toEqual([6]);
    expect(hub.query({ q: "NEEDLE-XYZ" }).map((e) => e.seq)).toEqual([6]);
    expect(hub.query({ limit: 2 }).map((e) => e.seq)).toEqual([6, 7]);
  });

  it("rotates NDJSON disk files at maxFileBytes with mode 0o600 and retains at most 3 backups", () => {
    const dir = makeTempDir("omp-turbo-rot-");
    dirsToClean.push(dir);
    const diskPath = join(dir, "turbo.ndjson");

    const hub = new TurboLogHub({
      maxEntries: 100,
      diskPath,
      maxFileBytes: 600,
      maxRotatedFiles: 3,
    });

    for (let i = 0; i < 20; i++) {
      turboLog({ file: "src/rot.ts", fn: "rotTest" }, "item", { i, pad: "x".repeat(120) }, `line-${i}`, hub);
    }

    expect(existsSync(diskPath)).toBe(true);
    expect(existsSync(`${diskPath}.1`)).toBe(true);
    expect(existsSync(`${diskPath}.2`)).toBe(true);
    expect(existsSync(`${diskPath}.3`)).toBe(true);
    expect(existsSync(`${diskPath}.4`)).toBe(false);

    // Check file permissions 0o600
    const mode = statSync(diskPath).mode & 0o777;
    expect(mode).toBe(0o600);

    // Every line in current file is valid JSON
    const lines = readFileSync(diskPath, "utf8").trim().split("\n");
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      const parsed = JSON.parse(line) as TurboLogEntry;
      expect(typeof parsed.seq).toBe("number");
      expect(typeof parsed.formatted).toBe("string");
    }
  });

  it("bridges XState v5 inspect() transitions with prevState -> nextState and redacted context", () => {
    const hub = new TurboLogHub({ maxEntries: 100, diskPath: null });

    const jobMachine = createMachine({
      id: "testJobMachine",
      initial: "idle",
      context: {
        apiKey: "sk-ant-1234567890abcdef1234",
        step: 0,
      },
      states: {
        idle: {
          on: {
            START: {
              target: "running",
              actions: assign({ step: () => 1 }),
            },
          },
        },
        running: {
          on: {
            FINISH: {
              target: "done",
              actions: assign({ step: () => 2 }),
            },
          },
        },
        done: { type: "final" },
      },
    });

    const actor = createActor(jobMachine, { inspect: createTurboInspect(hub) });
    actor.start();
    actor.send({ type: "START" });
    actor.send({ type: "FINISH" });

    const stateEntries = hub.query({ level: "STATE", machineId: "testJobMachine" });
    expect(stateEntries.some((e) => e.eventType === "@xstate.actor")).toBe(true);
    expect(stateEntries.some((e) => e.eventType === "START" && e.varName === "event")).toBe(true);

    const transitions = stateEntries.filter((e) => e.varName === "transition");
    expect(transitions.map((t) => `${t.prevState}->${t.nextState}`)).toEqual([
      "(init)->idle",
      "idle->running",
      "running->done",
    ]);

    // Context must be present and redacted!
    const last = transitions.at(-1)!;
    expect(last.stateContext).toEqual({
      apiKey: "[REDACTED-SECRET]",
      step: 2,
    });
    expect(JSON.stringify(stateEntries)).not.toContain("sk-ant-1234567890abcdef1234");
  });

  it("routes Effect v4 logs through createEffectTurboLoggerLayer with redaction and cause", async () => {
    const hub = new TurboLogHub({ maxEntries: 50, diskPath: null });

    const program = Effect.gen(function* () {
      yield* Effect.logInfo("connected with sk-or-1234567890abcdef1234");
      yield* Effect.logWarning("slow response");
      yield* Effect.logError("failure occurred", Cause.fail(new DiscordDeliveryError({ message: "rate limited" })));
    });

    await Effect.runPromise(program.pipe(Effect.provide(createEffectTurboLoggerLayer(hub))));

    const entries = hub.query();
    expect(entries.map((e) => e.level)).toEqual(["INFO", "WARN", "ERROR"]);
    expect(entries[0]!.formatted).not.toContain("sk-or-1234567890abcdef1234");
    expect(entries[0]!.formatted).toContain("[REDACTED-SECRET]");
    expect(entries[2]!.stack).toContain("rate limited");
  });

  it("MAJOR #2: createTurboInspect evicts completed/stopped/errored sessions and caps lastStateBySession at 2000", () => {
    const hub = new TurboLogHub({ maxEntries: 50, diskPath: null });
    const inspect = createTurboInspect(hub);

    const makeSnap = (sessionId: string, value: string, status: string, eventType = "NEXT") =>
      ({
        type: "@xstate.snapshot",
        rootId: sessionId,
        actorRef: { id: sessionId, sessionId, src: { id: "boundedMachine" } },
        snapshot: { value, status, context: {} },
        event: { type: eventType },
      }) as unknown as Parameters<typeof inspect>[0];

    // Terminal statuses ("done", "stopped", "error") evict sessionKey immediately.
    for (const terminal of ["done", "stopped", "error"]) {
      const sid = `term-${terminal}`;
      inspect(makeSnap(sid, "running", "active", "START"));
      inspect(makeSnap(sid, terminal, terminal, "END"));
      // Next snapshot with the same sessionKey sees prevState="(init)" because it was evicted.
      inspect(makeSnap(sid, "fresh", "active", "RESTART"));
      const last = hub.query({ limit: 1 })[0]!;
      expect(last.prevState).toBe("(init)");
      expect(last.nextState).toBe("fresh");
    }

    // Cap at 2000 active sessions: emitting 2005 distinct sessions evicts session-0 while keeping session-2004.
    for (let i = 0; i < 2005; i++) {
      inspect(makeSnap(`sess-${i}`, `state-${i}`, "active", "TICK"));
    }
    inspect(makeSnap("sess-0", "after-evict", "active", "TICK"));
    expect(hub.query({ limit: 1 })[0]!.prevState).toBe("(init)");

    inspect(makeSnap("sess-2004", "still-tracked", "active", "TICK"));
    expect(hub.query({ limit: 1 })[0]!.prevState).toBe("state-2004");
  });

  it("MINOR #5: tightens pre-existing permissive NDJSON log files and rotated files to mode 0o600", () => {
    const dir = makeTempDir("omp-turbo-chmod-");
    dirsToClean.push(dir);
    const diskPath = join(dir, "turbo.ndjson");

    // Create a pre-existing non-empty log file with permissive mode 0o644
    writeFileSync(diskPath, '{"seq":0,"pre":true}\n');
    chmodSync(diskPath, 0o644);
    expect(statSync(diskPath).mode & 0o777).toBe(0o644);

    const hub = new TurboLogHub({
      maxEntries: 50,
      diskPath,
      maxFileBytes: 500,
      maxRotatedFiles: 2,
    });

    // First write on pre-existing non-empty file must tighten permissions to 0o600 immediately!
    turboLog({ file: "src/chmod.ts", fn: "test" }, "first", { a: 1 }, "first", hub);
    expect(statSync(diskPath).mode & 0o777).toBe(0o600);

    // Trigger rotation and verify both active and rotated .1 files are 0o600
    for (let i = 0; i < 6; i++) {
      turboLog({ file: "src/chmod.ts", fn: "test" }, "pad", { pad: "z".repeat(150) }, `pad-${i}`, hub);
    }
    expect(existsSync(`${diskPath}.1`)).toBe(true);
    expect(statSync(diskPath).mode & 0o777).toBe(0o600);
    expect(statSync(`${diskPath}.1`).mode & 0o777).toBe(0o600);
  });

  it("singleton turboHub disables disk writes during tests", () => {
    const before = turboHub.stats().totalEmitted;
    turboLog({ file: "test/singleton.ts", fn: "singletonCheck" }, "ok", true, "test-singleton");
    expect(turboHub.stats().totalEmitted).toBe(before + 1);
  });

  it("M1 + n2: exports isTestRuntime() and MAX_QUERY_LIMIT=2000, redacts Effect labels before slicing at 120, and passes explicit file/line", async () => {
    expect(isTestRuntime()).toBe(true);
    expect(MAX_QUERY_LIMIT).toBe(2_000);

    const hub = new TurboLogHub({ maxEntries: 50, diskPath: null });
    // Place a secret straddling the 120-char slice boundary (prefix 105 chars + 36-char secret)
    const boundarySecret = "sk-ant-api03-1234567890abcdef12345678";
    const longMsg = `${"x".repeat(105)} ${boundarySecret} trailing`;

    await Effect.runPromise(
      Effect.logInfo(longMsg).pipe(Effect.provide(createEffectTurboLoggerLayer(hub))),
    );

    const effectEntry = hub.query({ limit: 1 })[0]!;
    expect(effectEntry.label).not.toContain("sk-ant-api03");
    expect(effectEntry.label).toContain("[REDACTED");
    expect(effectEntry.file).toBe("effect/logger");
    expect(effectEntry.line).toBe(0);

    // createTurboInspect also provides explicit file/line (never node_modules/xstate)
    const m = createMachine({ id: "explicitLoc", initial: "idle", states: { idle: {} } });
    const actor = createActor(m, { inspect: createTurboInspect(hub) });
    actor.start();
    actor.stop();
    const inspectEntries = hub.query({ machineId: "explicitLoc" });
    expect(inspectEntries.length).toBeGreaterThan(0);
    for (const e of inspectEntries) {
      expect(e.file).toBe("xstate:explicitLoc");
      expect(e.file).not.toContain("node_modules");
    }
  });
});

describe("src/core/effect-runtime.ts", () => {
  const dirsToClean: string[] = [];

  afterEach(() => {
    while (dirsToClean.length > 0) {
      rmSync(dirsToClean.pop()!, { recursive: true, force: true });
    }
  });

  it("exports all 10 typed Effect v4 Data.TaggedError classes", () => {
    const errors = [
      new OmpProcessError({ message: "proc failed", code: 1 }),
      new DiscordDeliveryError({ message: "discord failed", channelId: "c1" }),
      new StateStoreError({ message: "store failed", path: "/tmp/a.json" }),
      new FmCliError({ message: "fm failed", code: 2 }),
      new HerdrError({ message: "herdr failed", workspace: "ws" }),
      new JudgeError({ message: "judge failed", model: "m" }),
      new ConfigError({ message: "cfg failed", key: "k" }),
      new ValidationError({ message: "bad input", field: "f" }),
      new TimeoutError({ message: "timed out", timeoutMs: 500 }),
      new CancelledError({ message: "cancelled", reason: "user" }),
    ];

    expect(errors.map((e) => e._tag)).toEqual([
      "OmpProcessError",
      "DiscordDeliveryError",
      "StateStoreError",
      "FmCliError",
      "HerdrError",
      "JudgeError",
      "ConfigError",
      "ValidationError",
      "TimeoutError",
      "CancelledError",
    ]);
    for (const err of errors) {
      expect(err).toBeInstanceOf(Error);
      expect(err.message.length).toBeGreaterThan(0);
    }
  });

  it("runBotEffect provides TurboLogHub logger layer", async () => {
    const hub = new TurboLogHub({ maxEntries: 20, diskPath: null });
    const result = await runBotEffect(
      Effect.gen(function* () {
        yield* Effect.logInfo("inside runBotEffect");
        return 42;
      }),
      hub,
    );
    expect(result).toBe(42);
    expect(hub.query().some((e) => e.formatted.includes("inside runBotEffect"))).toBe(true);
  });

  it("atomicWriteJsonEffect writes atomically with mode 0o600, supports concurrent writes, and leaves zero .tmp files", async () => {
    const dir = makeTempDir("omp-atomic-");
    dirsToClean.push(dir);
    const target = join(dir, "state.json");
    const hub = new TurboLogHub({ maxEntries: 20, diskPath: null });

    await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        runBotEffect(atomicWriteJsonEffect(target, { writer: i, ok: true }, { mode: 0o600, hub }), hub),
      ),
    );

    const parsed = JSON.parse(readFileSync(target, "utf8")) as { writer: number; ok: boolean };
    expect(parsed.ok).toBe(true);
    expect(typeof parsed.writer).toBe("number");
    expect(statSync(target).mode & 0o777).toBe(0o600);

    // Zero stray .tmp files
    const files = readdirSync(dir);
    expect(files).toEqual(["state.json"]);

    // Failure case (unserializable circular value) cleans up temp file and returns StateStoreError
    const bad: Record<string, unknown> = {};
    bad.self = bad;
    const exit = await runBotEffectExit(atomicWriteJsonEffect(join(dir, "bad.json"), bad, { hub }), hub);
    expect(Exit.isFailure(exit)).toBe(true);
    expect(readdirSync(dir)).toEqual(["state.json"]);
  });

  it("readJsonSafeEffect validates JSON and backs up corrupt files without wiping them", async () => {
    const dir = makeTempDir("omp-read-safe-");
    dirsToClean.push(dir);
    const hub = new TurboLogHub({ maxEntries: 50, diskPath: null });

    const validator = (raw: unknown): { version: number } => {
      if (!raw || typeof raw !== "object" || !("version" in raw) || typeof raw.version !== "number") {
        throw new Error("missing numeric version");
      }
      return { version: raw.version };
    };

    // 1. Valid JSON
    const goodPath = join(dir, "good.json");
    writeFileSync(goodPath, JSON.stringify({ version: 3 }));
    const good = await runBotEffect(readJsonSafeEffect(goodPath, validator, { hub, label: "good" }), hub);
    expect(good).toEqual({ version: 3 });

    // 2. Corrupt JSON -> NEVER wiped, backed up to .corrupt-<ts>, loud turboError logged
    const corruptPath = join(dir, "corrupt.json");
    const corruptContent = "{ not valid json !!!";
    writeFileSync(corruptPath, corruptContent);

    const corruptExit = await runBotEffectExit(
      readJsonSafeEffect(corruptPath, validator, { hub, label: "corrupt-test" }),
      hub,
    );
    expect(Exit.isFailure(corruptExit)).toBe(true);
    if (Exit.isFailure(corruptExit)) {
      const err = Cause.squash(corruptExit.cause);
      expect(err).toBeInstanceOf(StateStoreError);
      const storeErr = err as StateStoreError;
      expect(storeErr.code).toBe("CORRUPT_JSON");
      expect(storeErr.backupPath).toBeDefined();
      expect(existsSync(storeErr.backupPath!)).toBe(true);
      expect(readFileSync(storeErr.backupPath!, "utf8")).toBe(corruptContent);
    }
    // Original file must remain intact (never silently wiped)
    expect(readFileSync(corruptPath, "utf8")).toBe(corruptContent);
    expect(hub.query({ level: "ERROR" }).some((e) => e.label.includes("corrupt-test:corrupt-json"))).toBe(true);

    // 3. Invalid schema -> backed up and fails with INVALID_SCHEMA
    const invalidPath = join(dir, "invalid.json");
    writeFileSync(invalidPath, JSON.stringify({ version: "wrong" }));
    const invalidExit = await runBotEffectExit(
      readJsonSafeEffect(invalidPath, validator, { hub, label: "schema-test" }),
      hub,
    );
    expect(Exit.isFailure(invalidExit)).toBe(true);
    if (Exit.isFailure(invalidExit)) {
      const err = Cause.squash(invalidExit.cause) as StateStoreError;
      expect(err._tag).toBe("StateStoreError");
      expect(err.code).toBe("INVALID_SCHEMA");
      expect(err.backupPath && existsSync(err.backupPath)).toBe(true);
    }

    // 4. Missing file -> fails with ENOENT
    const missingExit = await runBotEffectExit(
      readJsonSafeEffect(join(dir, "missing.json"), validator, { hub }),
      hub,
    );
    expect(Exit.isFailure(missingExit)).toBe(true);
    if (Exit.isFailure(missingExit)) {
      const err = Cause.squash(missingExit.cause) as StateStoreError;
      expect(err._tag).toBe("StateStoreError");
      expect(err.code).toBe("ENOENT");
    }
  });

  it("execCommandEffect captures stdout/stdin, fails on non-zero, and kills full process tree on timeout and interrupt", async () => {
    const dir = makeTempDir("omp-exec-");
    dirsToClean.push(dir);
    const hub = new TurboLogHub({ maxEntries: 50, diskPath: null });

    // 1. Success + stdin
    const ok = await runBotEffect(
      execCommandEffect("cat", [], { input: "hello-effect\n", hub }),
      hub,
    );
    expect(ok.exitCode).toBe(0);
    expect(ok.stdout).toBe("hello-effect\n");
    expect(ok.durationMs).toBeGreaterThanOrEqual(0);

    // 2. Non-zero exit -> OmpProcessError
    const failExit = await runBotEffectExit(
      execCommandEffect("sh", ["-c", "echo oops >&2; exit 7"], { hub }),
      hub,
    );
    expect(Exit.isFailure(failExit)).toBe(true);
    if (Exit.isFailure(failExit)) {
      const err = Cause.squash(failExit.cause) as OmpProcessError;
      expect(err._tag).toBe("OmpProcessError");
      expect(err.code).toBe(7);
      expect(err.stderr).toContain("oops");
    }

    // 3. Timeout kills detached parent AND grandchild process!
    const pidFile1 = join(dir, "grandchild-timeout.pid");
    const timeoutExit = await runBotEffectExit(
      execCommandEffect(
        "sh",
        ["-c", `sleep 30 & echo $! > "${pidFile1}"; wait`],
        { timeoutMs: 250, killTree: true, killGraceMs: 80, hub },
      ),
      hub,
    );
    expect(Exit.isFailure(timeoutExit)).toBe(true);
    if (Exit.isFailure(timeoutExit)) {
      const err = Cause.squash(timeoutExit.cause) as TimeoutError;
      expect(err._tag).toBe("TimeoutError");
      expect(err.timeoutMs).toBe(250);
    }
    const gcPid1 = Number.parseInt(readFileSync(pidFile1, "utf8").trim(), 10);
    expect(Number.isFinite(gcPid1)).toBe(true);
    // Allow tiny OS reap window
    await Bun.sleep(50);
    expect(isPidAlive(gcPid1)).toBe(false);

    // 4. Fiber interruption kills detached parent AND grandchild process!
    const pidFile2 = join(dir, "grandchild-interrupt.pid");
    await runBotEffect(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          execCommandEffect(
            "sh",
            ["-c", `sleep 30 & echo $! > "${pidFile2}"; wait`],
            { killTree: true, killGraceMs: 80, hub },
          ),
        );
        // Wait until grandchild PID is written
        yield* Effect.promise(async () => {
          const deadline = Date.now() + 2000;
          while (Date.now() < deadline) {
            if (existsSync(pidFile2) && readFileSync(pidFile2, "utf8").trim().length > 0) break;
            await Bun.sleep(20);
          }
        });
        yield* Fiber.interrupt(fiber);
      }),
      hub,
    );
    const gcPid2 = Number.parseInt(readFileSync(pidFile2, "utf8").trim(), 10);
    expect(Number.isFinite(gcPid2)).toBe(true);
    await Bun.sleep(50);
    expect(isPidAlive(gcPid2)).toBe(false);
  });

  it("withRetryEffect retries with exponential backoff, logs turboWarn per retry, and honors while predicate", async () => {
    const hub = new TurboLogHub({ maxEntries: 50, diskPath: null });
    let attempts = 0;

    const flaky = Effect.suspend(() => {
      attempts++;
      if (attempts < 3) {
        return Effect.fail(new DiscordDeliveryError({ message: `transient-${attempts}`, retryable: true }));
      }
      return Effect.succeed("delivered");
    });

    const out = await runBotEffect(
      withRetryEffect(flaky, {
        times: 4,
        baseDelayMs: 10,
        label: "discord-send",
        while: (err) => err.retryable === true,
        hub,
      }),
      hub,
    );
    expect(out).toBe("delivered");
    expect(attempts).toBe(3);

    const retryWarns = hub.query({ level: "WARN" });
    expect(retryWarns).toHaveLength(2);
    expect(retryWarns[0]!.label).toContain("discord-send retry 1/4");
    expect(retryWarns[1]!.label).toContain("discord-send retry 2/4");

    // Non-retryable error stops immediately with zero retries
    const hub2 = new TurboLogHub({ maxEntries: 50, diskPath: null });
    let nonRetryAttempts = 0;
    const fatal = Effect.suspend(() => {
      nonRetryAttempts++;
      return Effect.fail(new DiscordDeliveryError({ message: "403 forbidden", retryable: false }));
    });
    const fatalExit = await runBotEffectExit(
      withRetryEffect(fatal, {
        times: 3,
        baseDelayMs: 10,
        label: "fatal-send",
        while: (err) => err.retryable === true,
        hub: hub2,
      }),
      hub2,
    );
    expect(Exit.isFailure(fatalExit)).toBe(true);
    expect(nonRetryAttempts).toBe(1);
    expect(hub2.query({ level: "WARN" })).toHaveLength(0);
  });

  it("safeStepEffect and safeStepExitEffect never silently swallow errors", async () => {
    const hub = new TurboLogHub({ maxEntries: 50, diskPath: null });

    const ok = await runBotEffect(
      safeStepEffect({ fn: "testFn" }, "sync-ok", () => "value-1", { hub }),
      hub,
    );
    expect(ok).toBe("value-1");

    const failed = await runBotEffect(
      safeStepEffect(
        { fn: "testFn", channelId: "c1" },
        "async-fail",
        async () => {
          throw new Error("boom with sk-ant-1234567890abcdef1234");
        },
        { hub },
      ),
      hub,
    );
    expect(failed).toBeUndefined();

    const errLogs = hub.query({ level: "ERROR" });
    expect(errLogs).toHaveLength(1);
    expect(errLogs[0]!.label).toBe("async-fail");
    expect(errLogs[0]!.formatted).not.toContain("sk-ant-1234567890abcdef1234");
    expect(errLogs[0]!.formatted).toContain("[REDACTED-SECRET]");

    const exitRes = await runBotEffect(
      safeStepExitEffect(
        { fn: "testFn" },
        "warn-fail",
        () => {
          throw new Error("soft-warn");
        },
        { hub, level: "WARN" },
      ),
      hub,
    );
    expect(Exit.isFailure(exitRes)).toBe(true);
    expect(hub.query({ level: "WARN" })).toHaveLength(1);
  });

  it("NIT #11: atomicWriteJsonEffect creates parent dirs with mode 0o700 and readJsonSafeEffect chmods corrupt backups to 0o600", async () => {
    const base = makeTempDir("omp-eff-perms-");
    dirsToClean.push(base);
    const hub = new TurboLogHub({ maxEntries: 50, diskPath: null });

    const nestedDir = join(base, "private-state");
    const target = join(nestedDir, "state.json");
    await runBotEffect(atomicWriteJsonEffect(target, { ok: true }, { hub }), hub);
    expect(statSync(nestedDir).mode & 0o777).toBe(0o700);
    expect(statSync(target).mode & 0o777).toBe(0o600);

    // Corrupt JSON file with permissive 0o644 -> backup must be tightened to 0o600
    const corruptFile = join(base, "corrupt.json");
    writeFileSync(corruptFile, "{bad json");
    chmodSync(corruptFile, 0o644);
    const corruptExit = await runBotEffectExit(
      readJsonSafeEffect(corruptFile, (x) => x, { hub, backupCorrupt: true }),
      hub,
    );
    expect(Exit.isFailure(corruptExit)).toBe(true);
    const corruptBackup = readdirSync(base).find((f) => f.startsWith("corrupt.json.corrupt-"));
    expect(corruptBackup).toBeDefined();
    expect(statSync(join(base, corruptBackup!)).mode & 0o777).toBe(0o600);

    // Invalid schema file with permissive 0o644 -> backup must also be tightened to 0o600
    const invalidFile = join(base, "invalid.json");
    writeFileSync(invalidFile, '{"wrong":1}');
    chmodSync(invalidFile, 0o644);
    const invalidExit = await runBotEffectExit(
      readJsonSafeEffect(
        invalidFile,
        () => {
          throw new Error("bad schema");
        },
        { hub, backupCorrupt: true },
      ),
      hub,
    );
    expect(Exit.isFailure(invalidExit)).toBe(true);
    const invalidBackup = readdirSync(base).find((f) => f.startsWith("invalid.json.corrupt-"));
    expect(invalidBackup).toBeDefined();
    expect(statSync(join(base, invalidBackup!)).mode & 0o777).toBe(0o600);
  });

  it("M8 + m6: synchronous spawn() error produces typed OmpProcessError (not Defect) and rapid corrupt backups get unique hex suffixes", async () => {
    const hub = new TurboLogHub({ maxEntries: 50, diskPath: null });

    // M8: Null byte in command throws synchronously inside child_process.spawn() -> must fail as typed OmpProcessError
    const spawnFailExit = await runBotEffectExit(
      execCommandEffect("bad\0cmd", [], { hub }),
      hub,
    );
    expect(Exit.isFailure(spawnFailExit)).toBe(true);
    if (Exit.isFailure(spawnFailExit)) {
      const err = Cause.squash(spawnFailExit.cause);
      expect(err).toBeInstanceOf(OmpProcessError);
      expect((err as OmpProcessError)._tag).toBe("OmpProcessError");
      expect(Cause.hasDies(spawnFailExit.cause)).toBe(false);
    }

    // m6: Back-to-back corrupt reads produce unique .corrupt-<ts>-<hex4> backup files
    const dir = makeTempDir("omp-corrupt-uniq-");
    dirsToClean.push(dir);
    const badPath = join(dir, "state.json");
    writeFileSync(badPath, "{invalid");

    const [exit1, exit2] = await Promise.all([
      runBotEffectExit(readJsonSafeEffect(badPath, (x) => x, { hub, backupCorrupt: true }), hub),
      runBotEffectExit(readJsonSafeEffect(badPath, (x) => x, { hub, backupCorrupt: true }), hub),
    ]);
    expect(Exit.isFailure(exit1)).toBe(true);
    expect(Exit.isFailure(exit2)).toBe(true);
    const b1 = Exit.isFailure(exit1) ? (Cause.squash(exit1.cause) as StateStoreError).backupPath : undefined;
    const b2 = Exit.isFailure(exit2) ? (Cause.squash(exit2.cause) as StateStoreError).backupPath : undefined;
    expect(b1).toMatch(/\.corrupt-\d+-[0-9a-f]{4}$/);
    expect(b2).toMatch(/\.corrupt-\d+-[0-9a-f]{4}$/);
    expect(b1).not.toBe(b2);
  });
});
