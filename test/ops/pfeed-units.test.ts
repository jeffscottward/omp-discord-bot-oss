// Personal feed pure units (card personal-email-feed). Fixtures are made up; no real mail.
import { describe, expect, test } from "bun:test";
import { classifyOne, firstJsonObject, parseAnswer, readEvents } from "../../src/pfeed/classify.ts";
import { parseMessage } from "../../src/pfeed/gmailparse.ts";
import { FeedError, GWS_ALLOWLIST, GWS_RETRY_DELAYS_MS, gwsArgv, gwsErrorDetail, gwsFailKind, gwsRead, isTransientGwsError, spawnRunner } from "../../src/pfeed/gwsread.ts";
import { buildEnvelope, isSecretMail, redactMail, safeField } from "../../src/pfeed/mailredact.ts";
import { buttonId, calendarLink, gmailLink, parseButtonId, renderItem, renderPlan } from "../../src/pfeed/render.ts";
import { isNoReply, ruleFor } from "../../src/pfeed/rules.ts";
import { draftFile, replySubject, sendReply, validMessageId } from "../../src/pfeed/send.ts";
import type { Item } from "../../src/pfeed/store.ts";

describe("gwsread allowlist", () => {
  test("exactly three read calls exist", () => {
    expect(Object.keys(GWS_ALLOWLIST).sort()).toEqual(["events.list", "messages.get", "messages.list"]);
    for (const argv of Object.values(GWS_ALLOWLIST)) for (const a of argv) expect(a).not.toMatch(/modify|trash|delete|send|insert|batch|update|patch|watch|import/i);
  });
  test("any other call throws", () => {
    expect(() => gwsArgv("messages.modify" as never, {})).toThrow(/not allowed/);
    expect(() => gwsArgv("toString" as never, {})).toThrow(/not allowed/);
  });
  test("argv is fixed prefix + JSON params", () => {
    expect(gwsArgv("messages.get", { userId: "me", id: "x" }).slice(1)).toEqual(["gmail", "users", "messages", "get", "--params", '{"userId":"me","id":"x"}']);
  });
  test("auth errors are gws-auth", async () => {
    expect(gwsFailKind("error: invalid_grant: Token has been expired or revoked")).toBe("gws-auth");
    expect(gwsFailKind("network unreachable")).toBe("gws");
    const run = async () => ({ code: 1, stdout: "", stderr: "401 Unauthenticated" });
    await expect(gwsRead("messages.list", {}, run)).rejects.toMatchObject({ kind: "gws-auth" });
  });
});
describe("gwsread transient retry and sanitized error detail (card pfeed-gwsread-transient-retry)", () => {
  test("classifies transient transport, DNS, timeout, 429, and 5xx errors; never retries auth or 4xx", () => {
    expect(isTransientGwsError(0, "network unreachable")).toBe(false);
    expect(isTransientGwsError(5, "Using keyring backend: keyring\n")).toBe(true);
    expect(isTransientGwsError(5, '{"error":{"code":500,"message":"error sending request for url (https://www.googleapis.com/calendar/v3/calendars/primary/events): dns error: Temporary failure in name resolution"}}')).toBe(true);
    expect(isTransientGwsError(1, '{"error":{"code":503,"status":"UNAVAILABLE","message":"The service is currently unavailable."}}')).toBe(true);
    expect(isTransientGwsError(1, '{"error":{"code":"503","message":"please try again"}}')).toBe(true);
    expect(isTransientGwsError(1, '{"error":{"code":429,"message":"Too many concurrent requests"}}')).toBe(true);
    expect(isTransientGwsError(1, '{"error":{"code":403,"errors":[{"reason":"userRateLimitExceeded"}],"message":"Rate limit"}}')).toBe(true);
    expect(isTransientGwsError(5, "tcp connect error: Network is unreachable (os error 101)")).toBe(true);
    expect(isTransientGwsError(5, "Software caused connection abort (os error 103)")).toBe(true);
    expect(isTransientGwsError(5, "Network is down (os error 100)")).toBe(true);
    expect(isTransientGwsError(5, "Host is down (os error 112)")).toBe(true);
    expect(isTransientGwsError(137, "timed out after 60000ms")).toBe(true);
    // Auth and permanent client errors must never be retried (even if 400 message mentions "timeout")
    expect(isTransientGwsError(2, "401 Unauthenticated")).toBe(false);
    expect(isTransientGwsError(5, "error: invalid_grant: Token has been expired or revoked")).toBe(false);
    expect(isTransientGwsError(1, '{"error":{"code":400,"message":"Invalid parameter: timeout must be positive"}}')).toBe(false);
    expect(isTransientGwsError(1, '{"error":{"code":403,"message":"Insufficient Permission"}}')).toBe(false);
    expect(isTransientGwsError(1, '{"error":{"code":404,"message":"Requested entity was not found."}}')).toBe(false);
    expect(isTransientGwsError(1, "status500 unrelated identifier")).toBe(false);
  });

  test("extracts and sanitizes gws error detail without leaking tokens, URLs, emails, paths, or data JSON", () => {
    // Realistic Saturday 04:00 WAN drop: keyring noise on stderr, verbose reqwest JSON error with pageToken on stdout
    const wanStdout = JSON.stringify({
      error: {
        code: 500,
        message:
          "error sending request for url (https://www.googleapis.com/gmail/v1/users/me/messages?q=(test)&pageToken=0123456789abcdef): error trying to connect: dns error: failed to lookup address information: Temporary failure in name resolution",
      },
    });
    const wanDetail = gwsErrorDetail("Using keyring backend: keyring\n", wanStdout);
    expect(wanDetail).toContain("dns error");
    expect(wanDetail).toContain("Temporary failure in name resolution");
    expect(wanDetail).not.toContain("https://");
    expect(wanDetail).not.toContain("pageToken");
    expect(wanDetail).not.toContain("0123456789abcdef");
    expect(wanDetail).not.toContain("keyring");
    expect(`gws messages.list exit 5: ${wanDetail}`.length).toBeLessThanOrEqual(120);

    // Structured Google API 503/429 errors emit HTTP <code> so unitheal classifies them as transient
    const api503 = gwsErrorDetail("", '{"error":{"code":503,"status":"UNAVAILABLE","message":"The service is currently unavailable."}}');
    expect(api503).toBe("HTTP 503: The service is currently unavailable.");
    const api503Short = gwsErrorDetail("", '{"error":{"code":503,"status":"UNAVAILABLE","message":"Try again later."}}');
    expect(api503Short).toBe("HTTP 503 UNAVAILABLE: Try again later.");
    const api429 = gwsErrorDetail("", '{"error":{"code":429,"message":"Too many concurrent requests"}}');
    expect(api429).toBe("HTTP 429: Too many concurrent requests");
    const long503 = gwsErrorDetail("", JSON.stringify({ error: { code: 503, message: "upstream proxy: calendar frontend: backend shard overloaded: please retry later" } }), 65);
    expect(long503).toBe("HTTP 503: backend shard overloaded: please retry later");
    expect(long503.length).toBeLessThanOrEqual(65);
    // Deep reqwest tunnel chain preserves HTTP 500 + trailing root cause inside 92 chars
    const tunnelOut = JSON.stringify({
      error: {
        code: 500,
        message:
          "HTTP request failed: error sending request for url (https://www.googleapis.com/calendar/v3/calendars/primary/events?maxResults=1): client error (Connect): tunnel error: failed to create underlying connection: tcp connect error: Connection refused (os error 111)",
        reason: "internalError",
      },
    });
    const tunnelDetail = gwsErrorDetail("error: HTTP request failed", tunnelOut);
    expect(tunnelDetail).toBe("HTTP 500: tcp connect error: Connection refused (os error 111)");
    expect(tunnelDetail).not.toContain("https://");

    // Rust anyhow multi-line Caused by chain picks deepest root cause and stops before Stack backtrace / note
    const anyhow =
      "Using keyring backend: keyring\nError: request failed\n\nCaused by:\n    0: error trying to connect\n    1: Network is unreachable (os error 101)\n\nStack backtrace:\n    0: gws::main\nnote: Some details are omitted, run with `RUST_BACKTRACE=full` for a verbose backtrace.\n";
    expect(gwsErrorDetail(anyhow, "")).toBe("Network is unreachable (os error 101)");

    // Secret, token, OAuth client secret, URL, email, and home-path scrubbing
    const leaky =
      "Authorization: Bearer ya29.a0AfSecretToken1234567890 refresh 1//0gRefreshSecret999999 secret GOCSPX-ClientSecret987654321 for alice@private.example at https://www.googleapis.com/gmail/v1/users/me/messages?q=bank+code&key=AIzaSy123456789012345678901234567890123 in /home/owner/.config/gws/creds.json";
    const clean = gwsErrorDetail(leaky, "", 300);
    expect(clean).not.toContain("ya29.");
    expect(clean).not.toContain("AfSecretToken");
    expect(clean).not.toContain("1//0gRefreshSecret");
    expect(clean).not.toContain("GOCSPX-");
    expect(clean).not.toContain("ClientSecret987654321");
    expect(clean).not.toContain("alice@private.example");
    expect(clean).not.toContain("bank+code");
    expect(clean).not.toContain("AIzaSy");
    expect(clean).not.toContain("owner");

    // Never leak raw Gmail/Calendar data JSON (complete, truncated, prefixed, pretty-printed, or arrays) on stdout
    expect(gwsErrorDetail("", '{"id":"m1","snippet":"Your verification code is 998877"}')).toBe("");
    expect(gwsErrorDetail("", '{"messages":[{"id":"m1","snippet":"secret')).toBe("");
    expect(gwsErrorDetail("", 'Using keyring backend: keyring\n{"messages":[{"id":"m1","snippet":"Your verification code is 998877')).toBe("");
    expect(gwsErrorDetail("", 'Using keyring backend: keyring\n{\n  "id": "m1",\n  "snippet": "Your verification code is 998877"\n')).toBe("");
    expect(gwsErrorDetail("", 'Using keyring backend: keyring\n[{"id":"1","snippet":"secret"},{"id":"2"}]')).toBe("");
  });

  test("handles 30 KB adversarial inputs in linear time (ReDoS guard)", () => {
    const t0 = performance.now();
    expect(isTransientGwsError(1, `status${" ".repeat(30_000)}x`)).toBe(false);
    expect(gwsErrorDetail(`err ${" ".repeat(30_000)}x`, "")).toBe("err");
    expect(gwsErrorDetail(`err ${" ".repeat(1_000)}x`, "")).toBe("err x");
    expect(gwsErrorDetail(`${"a".repeat(30_000)}!`, "").length).toBeLessThanOrEqual(92);
    expect(gwsErrorDetail(`a@${".".repeat(30_000)}!`, "").length).toBeLessThanOrEqual(92);
    expect(performance.now() - t0).toBeLessThan(200);
  });

  test("retries transient exit 5 failures with backoff, shrinks remaining timeout, and succeeds when WAN recovers", async () => {
    let calls = 0;
    let clock = 10_000;
    const seenTimeouts: number[] = [];
    const sleeps: number[] = [];
    const run = async (_argv: string[], timeoutMs: number) => {
      calls++;
      seenTimeouts.push(timeoutMs);
      clock += 500;
      if (calls < 3) {
        return {
          code: 5,
          stdout: '{"error":{"code":5,"message":"error sending request for url (https://www.googleapis.com/calendar/v3/events): dns error: Temporary failure in name resolution"}}',
          stderr: "Using keyring backend: keyring\n",
        };
      }
      return { code: 0, stdout: '{"items":[{"id":"e1"}]}', stderr: "Using keyring backend: keyring\n" };
    };
    const res = await gwsRead("events.list", { calendarId: "primary" }, run, 60_000, {
      retryDelaysMs: [2_000, 4_000, 8_000],
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
    });
    expect(res).toEqual({ items: [{ id: "e1" }] });
    expect(calls).toBe(3);
    expect(sleeps).toEqual([2_000, 4_000]);
    expect(seenTimeouts).toEqual([60_000, 57_500, 53_000]);
  });

  test("exhausts transient retries and throws FeedError with sanitized cause fitting in 120 chars; retryDelaysMs=[] disables retries", async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const run = async () => {
      calls++;
      return {
        code: 5,
        stdout: '{"error":{"code":5,"message":"error sending request for url (https://www.googleapis.com/calendar/v3/calendars/primary/events?timeMin=2026-12-05T09%3A00%3A00Z&access_token=ya29.secret999): error trying to connect: dns error: failed to lookup address information: Temporary failure in name resolution"}}',
        stderr: "Using keyring backend: keyring\n",
      };
    };
    let caught: unknown;
    try {
      await gwsRead("events.list", {}, run, 60_000, {
        retryDelaysMs: GWS_RETRY_DELAYS_MS,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(FeedError);
    const fe = caught as FeedError;
    expect(fe.kind).toBe("gws");
    expect(fe.message).toMatch(/^gws events\.list exit 5: /);
    expect(fe.message).toContain("Temporary failure in name resolution");
    expect(fe.message).not.toContain("https://");
    expect(fe.message).not.toContain("ya29.");
    expect(fe.message.length).toBeLessThanOrEqual(120);
    expect(calls).toBe(GWS_RETRY_DELAYS_MS.length + 1);
    expect(sleeps).toEqual([...GWS_RETRY_DELAYS_MS]);

    // retryDelaysMs: [] disables retries completely
    let noRetryCalls = 0;
    await expect(
      gwsRead("events.list", {}, async () => ({ code: 5, stdout: "", stderr: "dns error" }), 60_000, { retryDelaysMs: [] }),
    ).rejects.toMatchObject({ kind: "gws", message: "gws events.list exit 5: dns error" });
    await expect(
      gwsRead(
        "events.list",
        {},
        async () => {
          noRetryCalls++;
          return { code: 5, stdout: "", stderr: "dns error" };
        },
        60_000,
        { retryDelaysMs: [] },
      ),
    ).rejects.toBeInstanceOf(FeedError);
    expect(noRetryCalls).toBe(1);
  });

  test("never retries auth/4xx errors, handles stdout-only 401 JSON, ignores prefixed data JSON, and enforces min retry budget", async () => {
    // Auth 401 emitted only on stdout JSON with keyring-only stderr
    let authCalls = 0;
    const authSleeps: number[] = [];
    await expect(
      gwsRead(
        "messages.list",
        {},
        async () => {
          authCalls++;
          return { code: 2, stdout: '{"error":{"code":401,"status":"UNAUTHENTICATED","message":"Request had invalid authentication credentials."}}', stderr: "Using keyring backend: keyring\n" };
        },
        60_000,
        { sleep: async (ms) => void authSleeps.push(ms) },
      ),
    ).rejects.toMatchObject({ kind: "gws-auth", message: "gws messages.list exit 2: 401 UNAUTHENTICATED: Request had invalid authentication credentials." });
    expect(authCalls).toBe(1);
    expect(authSleeps).toEqual([]);

    // Prefixed truncated mail JSON on stdout mentioning "401" and "timed out" must neither leak nor affect classification
    let dataCalls = 0;
    await expect(
      gwsRead(
        "messages.get",
        { id: "m1" },
        async () => {
          dataCalls++;
          return { code: 1, stdout: 'Using keyring backend: keyring\n{"id":"m1","snippet":"401 flight timed out code 998877', stderr: "" };
        },
        60_000,
        { sleep: async () => void authSleeps.push(999) },
      ),
    ).rejects.toMatchObject({ kind: "gws", message: "gws messages.get exit 1" });
    expect(dataCalls).toBe(1);

    let notFoundCalls = 0;
    await expect(
      gwsRead(
        "messages.get",
        { id: "missing" },
        async () => {
          notFoundCalls++;
          return { code: 1, stdout: '{"error":{"code":404,"message":"Requested entity was not found."}}', stderr: "" };
        },
        60_000,
        { sleep: async () => void authSleeps.push(999) },
      ),
    ).rejects.toMatchObject({ kind: "gws", message: "gws messages.get exit 1: 404 Requested entity was not found." });
    expect(notFoundCalls).toBe(1);

    // Budget guard: if remaining time after sleep is below the 3 s min attempt window, preserve the original DNS error
    let clock = 1_000;
    let budgetCalls = 0;
    const budgetSleeps: number[] = [];
    await expect(
      gwsRead(
        "events.list",
        {},
        async () => {
          budgetCalls++;
          clock += 56_000; // leaves 4 s; after 2 s sleep only 2 s (< 3 s minAttemptMs) would remain
          return { code: 5, stdout: "", stderr: "dns error: Temporary failure in name resolution" };
        },
        60_000,
        {
          retryDelaysMs: [2_000, 4_000],
          now: () => clock,
          sleep: async (ms) => {
            budgetSleeps.push(ms);
            clock += ms;
          },
        },
      ),
    ).rejects.toMatchObject({ kind: "gws", message: "gws events.list exit 5: dns error: Temporary failure in name resolution" });
    expect(budgetCalls).toBe(1);
    expect(budgetSleeps).toEqual([]);
  });

  test("token-refresh network outage is transient gws (retried), not gws-auth, while hard auth revocation stays gws-auth", async () => {
    const refreshNetErr = JSON.stringify({
      error: {
        code: 401,
        message:
          "Authentication failed: Failed to send token refresh request: error sending request for url (https://oauth2.googleapis.com/token): client error (Connect): tcp connect error: Connection timed out (os error 110)",
        reason: "authError",
      },
    });
    expect(gwsFailKind(refreshNetErr)).toBe("gws");
    expect(isTransientGwsError(2, refreshNetErr)).toBe(true);
    const detail = gwsErrorDetail("", refreshNetErr);
    expect(detail).toContain("Connection timed out (os error 110)");
    expect(detail).not.toContain("https://");
    expect(detail).not.toContain("401");
    expect(detail).not.toMatch(/Authentication failed/i);
    expect(detail.length).toBeLessThanOrEqual(92);

    // Real auth revocation mentioning a refresh URL must still be gws-auth and never retried
    const hardAuth = "Authentication failed: invalid_grant (error sending request for url https://oauth2.googleapis.com/token)";
    expect(gwsFailKind(hardAuth)).toBe("gws-auth");
    expect(isTransientGwsError(2, hardAuth)).toBe(false);

    // gwsRead retries token-refresh transport errors and succeeds when WAN returns
    let calls = 0;
    const sleeps: number[] = [];
    const res = await gwsRead(
      "events.list",
      {},
      async () => {
        calls++;
        if (calls === 1) return { code: 2, stdout: refreshNetErr, stderr: "" };
        return { code: 0, stdout: '{"items":[]}', stderr: "" };
      },
      60_000,
      { retryDelaysMs: [2_000], sleep: async (ms) => void sleeps.push(ms) },
    );
    expect(res).toEqual({ items: [] });
    expect(calls).toBe(2);
    expect(sleeps).toEqual([2_000]);

    // Empty-stderr SIGKILL (code: null) is transient and reports "timed out"
    expect(isTransientGwsError(null, "")).toBe(true);
    await expect(
      gwsRead("events.list", {}, async () => ({ code: null, stdout: "", stderr: "" }), 60_000, { retryDelaysMs: [] }),
    ).rejects.toMatchObject({ kind: "gws", message: "gws events.list exit null: timed out" });
  });

  test("spawnRunner marks SIGKILL timeout in stderr so callers log a transient cause", async () => {
    const r = await spawnRunner(["sleep", "5"], 60);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain("timed out after 60ms");
    expect(isTransientGwsError(r.code, r.stderr)).toBe(true);
  });
});

describe("mail redaction (fixtures)", () => {
  const cases: [string, string][] = [
    ["Your code is 482913", "482913"],
    ["Sign in: https://example.com/magic?token=abc123def", "https://"],
    ["Card 4111 1111 1111 1111 was charged", "4111"],
    ["SSN 123-45-6789 on file", "6789"],
    ["SSN 123 45 6789 on file", "45 6789"],
    ["Routing 021000021 account 123456789012", "021000021"],
    ["Your password: hunter2xyz", "hunter2xyz"],
    ["Write to jane.doe@example.org", "jane.doe@example.org"],
    ["Code: 4F7K92 expires soon", "4F7K92"],
    ["Call 555-123-4567", "4567"],
  ];
  for (const [input, secret] of cases)
    test(`removes ${secret}`, () => {
      const r = redactMail(input);
      expect(r.text).not.toContain(secret);
      expect(Object.keys(r.hits).length).toBeGreaterThan(0);
    });
  test("currency amounts and years stay", () => {
    const r = redactMail("Balance $1,250.00 and €12000 due in 2026");
    expect(r.text).toContain("$1,250.00");
    expect(r.text).toContain("€12000");
    expect(r.text).toContain("2026");
  });
  test("envelope holds only redacted parts", () => {
    const env = buildEnvelope({ fromName: "Bank", fromDomain: "bank.example", labels: ["INBOX"], subject: "Code 482913", body: "Visit https://bank.example/x and use 482913" });
    expect(env).not.toContain("482913");
    expect(env).not.toContain("https://");
    expect(env).toContain("bank.example");
  });
  test("safeField strips links, mentions and ticks", () => {
    expect(safeField("[click](https://x.y) @everyone `x` <@123>", 200)).not.toMatch(/https|@everyone|`|<@/);
    expect(safeField("a".repeat(50), 10)).toHaveLength(10);
  });
  test("secret mail detection", () => {
    expect(isSecretMail("Your verification code", "", "x.com", [])).toBe(true);
    expect(isSecretMail("Hi", "Your code is 123456", "x.com", [])).toBe(true);
    expect(isSecretMail("Login", "", "newsletter.example.com", ["newsletter.example.com"])).toBe(true);
    expect(isSecretMail("Code review requested", "please review", "github.com", [])).toBe(false);
  });
});

describe("rules", () => {
  const base = { subject: "Hello", snippet: "", fromAddr: "a@b.com", fromDomain: "b.com", hasUnsubscribe: false, hasCalendarPart: false };
  const cfg = { noiseSenders: ["listings.example"], secretSenders: [] };
  test("secret, invite, noise, github, none", () => {
    expect(ruleFor({ ...base, subject: "Your login code" }, cfg)).toEqual({ drop: "secret" });
    expect(ruleFor({ ...base, hasCalendarPart: true }, cfg)).toEqual({ drop: "invite" });
    expect(ruleFor({ ...base, fromDomain: "mail.listings.example", hasUnsubscribe: true }, cfg)).toEqual({ drop: "noise" });
    expect(ruleFor({ ...base, fromDomain: "listings.example", hasUnsubscribe: false }, cfg)).toBeNull();
    expect(ruleFor({ ...base, fromDomain: "github.com" }, cfg)).toEqual({ bucket: "github" });
    expect(ruleFor(base, cfg)).toBeNull();
  });
  test("no-reply senders", () => {
    expect(isNoReply("no-reply@x.com")).toBe(true);
    expect(isNoReply("notifications@github.com")).toBe(true);
    expect(isNoReply("jane@x.com")).toBe(false);
  });
});

describe("gmail parsing", () => {
  const b64 = (s: string) => Buffer.from(s).toString("base64url");
  test("headers, plain body, unsubscribe, calendar part", () => {
    const p = parseMessage({
      id: "m1",
      threadId: "t1",
      labelIds: ["INBOX"],
      payload: {
        mimeType: "multipart/mixed",
        headers: [
          { name: "From", value: '"Jane Lee" <Jane@Law.example>' },
          { name: "Reply-To", value: "desk@law.example" },
          { name: "Subject", value: "Sign please" },
          { name: "Message-ID", value: "<abc@law.example>" },
          { name: "List-Unsubscribe", value: "<mailto:x>" },
        ],
        parts: [
          { mimeType: "text/plain", body: { data: b64("Please sign page 4.") } },
          { mimeType: "text/calendar", body: { data: b64("BEGIN:VCALENDAR") } },
        ],
      },
    });
    expect(p).toMatchObject({ fromName: "Jane Lee", fromAddr: "jane@law.example", fromDomain: "law.example", replyTo: "desk@law.example", subject: "Sign please", messageId: "<abc@law.example>", body: "Please sign page 4.", hasUnsubscribe: true, hasCalendarPart: true });
  });
  test("html-only body becomes text", () => {
    const p = parseMessage({ id: "m", threadId: "t", payload: { mimeType: "text/html", body: { data: b64("<p>Hi&nbsp;<b>there</b></p><script>x()</script>") } } });
    expect(p.body).toBe("Hi there");
  });
});

describe("classifier", () => {
  const ok = { bucket: "legal", action: true, summary: "Lawyer needs signature", merchant: null, amount: null, date: null };
  test("parseAnswer accepts the schema and rejects the rest", () => {
    expect(parseAnswer(`x ${JSON.stringify(ok)} y`, "anthropic/m").bucket).toBe("legal");
    expect(() => parseAnswer(JSON.stringify({ ...ok, bucket: "unsorted" }), "m")).toThrow(FeedError);
    expect(() => parseAnswer(JSON.stringify({ ...ok, bucket: "spam" }), "m")).toThrow(/unknown bucket/);
    expect(() => parseAnswer(JSON.stringify({ ...ok, summary: "x".repeat(141) }), "m")).toThrow(/summary/);
    expect(() => parseAnswer(JSON.stringify({ ...ok, action: "yes" }), "m")).toThrow(/action/);
    // Card personal-feed-code-gaps: an off-schema answer is marked rejected (the calendar caches only those).
    expect(() => parseAnswer("no json", "m")).toThrow(expect.objectContaining({ kind: "classify", rejected: true }));
    expect(firstJsonObject('a {"s":"}{"} b')).toBe('{"s":"}{"}');
  });
  const stream = (provider: string, text: string) =>
    [JSON.stringify({ type: "message_end", message: { role: "assistant", provider, model: "claude-haiku-4-5", content: [{ type: "text", text }] } })].join("\n");
  test("readEvents gets text and provider", () => {
    expect(readEvents(stream("anthropic", "hi"))).toMatchObject({ text: "hi", provider: "anthropic" });
  });
  const deps = (stdout: string, code: number | null = 0, timedOut = false, stderr = "") => {
    const seen: { argv: string[]; stdin: string }[] = [];
    return {
      seen,
      d: { ompBin: "/bin/omp", stateDir: `/tmp/pfeed-test-${process.pid}`, run: async (argv: string[], stdin: string) => (seen.push({ argv, stdin }), { code, stdout, stderr, timedOut }) },
    };
  };
  test("prompt goes on stdin, never argv; light flags, no tools, overlay", async () => {
    const { seen, d } = deps(stream("anthropic", JSON.stringify(ok)));
    const r = await classifyOne("SECRET-FIXTURE-TEXT", "mail", d);
    expect(r.bucket).toBe("legal");
    expect(seen[0]!.stdin).toContain("SECRET-FIXTURE-TEXT");
    expect(seen[0]!.argv.join(" ")).not.toContain("SECRET-FIXTURE-TEXT");
    expect(seen[0]!.argv).toContain("--no-tools");
    expect(seen[0]!.argv[0]).toBe("bwrap");
    expect(seen[0]!.argv.join(" ")).toContain("personal-feed-overlay.yml");
    expect(seen[0]!.argv.join(" ")).not.toMatch(/openrouter|typesafe/);
  });
  test("non-anthropic provider fails closed", async () => {
    await expect(classifyOne("x", "mail", deps(stream("openrouter", JSON.stringify(ok))).d)).rejects.toMatchObject({ kind: "classify" });
  });
  test("usage limit and timeout map to limit/timeout", async () => {
    await expect(classifyOne("x", "mail", deps("", 1, false, "Error: usage limit reached, resets at 5pm").d)).rejects.toMatchObject({ kind: "limit" });
    await expect(classifyOne("x", "mail", deps("", null, true).d)).rejects.toMatchObject({ kind: "timeout" });
  });
});

describe("send", () => {
  test("draft file: headers validated, no injection", () => {
    const f = draftFile({ to: "jane@law.example", subject: "Re: x\r\nBcc: evil@x.com", inReplyTo: "<abc@law.example>", body: "Thanks" });
    expect(f).toContain("To: jane@law.example\n");
    expect(f).not.toMatch(/^Bcc:/m);
    expect(f).toContain("In-Reply-To: <abc@law.example>");
    expect(() => draftFile({ to: "a@b.com, c@d.com", subject: "s", inReplyTo: null, body: "" })).toThrow();
    expect(() => draftFile({ to: "a@b.com\nBcc: x@y.com", subject: "s", inReplyTo: null, body: "" })).toThrow();
  });
  test("hostile Message-IDs are dropped", () => {
    expect(validMessageId("<a@b.c>")).toBe(true);
    for (const bad of ["<a@b.c>; shell", "<a`id`@b>", "<a@b>\nX: y", '<"a"@b>', "<a\\@b>", "a@b"]) expect(validMessageId(bad)).toBe(false);
    expect(draftFile({ to: "a@b.com", subject: "s", inReplyTo: "<x@y>; set", body: "" })).not.toContain("In-Reply-To");
  });
  test("neomutt runs with -H <file> only", async () => {
    let argv: string[] = [];
    const r = await sendReply({ to: "a@b.com", subject: "s", inReplyTo: null, body: "hi" }, async (a) => ((argv = a), { code: 0, stderr: "" }));
    expect(r.ok).toBe(true);
    expect(argv[1]).toBe("-H");
    expect(argv).toHaveLength(3);
    expect(argv).not.toContain("-e");
  });
  test("reply subject", () => {
    expect(replySubject("Hello")).toBe("Re: Hello");
    expect(replySubject("RE: Hello")).toBe("RE: Hello");
  });
});

describe("render", () => {
  const item = (o: Partial<Item>): Item =>
    ({
      key: "m:t1", kind: "mail", gmail_id: "g", thread_id: "t1", event_id: null, state: "ready", reason: null, bucket: "legal", action: 1,
      summary: "Sign by Fri https://x.y code 482913", sender: "Jane Lee", sender_domain: "law.example", reply_to: "jane@law.example",
      subject: "s", message_id: "<a@b>", merchant: null, amount: null, date: null, link: null, starts_at: null, tries: 0, msg_ids: "[]",
      last_alert_day: null, created_at: 0, updated_at: 0, ...o,
    }) as Item;
  const urls = (p: unknown) => [...JSON.stringify(p).matchAll(/https?:\/\/[^"\s]+/g)].map((m) => m[0]);
  test("legal card: summary redacted, Gmail link only, Reply + Done", () => {
    const p = renderItem(item({}), "me@gmail.com");
    const s = JSON.stringify(p);
    expect(s).not.toContain("482913");
    expect(urls(p).every((u) => u.startsWith("https://mail.google.com/mail/?authuser="))).toBe(true);
    expect(s).toContain("pf1:reply:m:t1");
    expect(s).toContain("pf1:done:m:t1");
  });
  test("money card shows merchant, amount, date only", () => {
    const s = JSON.stringify(renderItem(item({ bucket: "money_out", action: 0, merchant: "Con Edison", amount: "$142.18", date: "11/14" }), "me@gmail.com").embeds);
    expect(s).toContain("Con Edison · $142.18 · 11/14");
    expect(s).not.toContain("Sign by");
    expect(s).not.toContain("From");
  });
  // Card personal-feed-code-gaps (G4): no sender fallback and no placeholder text on money cards.
  test("a money card with missing fields shows only what the model gave", () => {
    const s = JSON.stringify(renderItem(item({ bucket: "receipt", action: 0, merchant: null, amount: "$9.99", date: null }), "me@gmail.com").embeds);
    expect(s).toContain('"description":"$9.99"');
    expect(s).not.toContain("Jane Lee");
    expect(s).not.toContain("see mail");
    const none = JSON.stringify(renderItem(item({ bucket: "bill_due", action: 0, merchant: null, amount: null, date: null }), "me@gmail.com").embeds);
    expect(none).toContain('"description":"Details in Gmail."');
    expect(none).not.toContain("Jane Lee");
  });
  // G5: day plan lines pass safeField.
  test("day plan lines are escaped", () => {
    const d = String(renderPlan("Today", ["09:30 📅 Scheduling · Call @everyone [x](https://e.vil/a) <@123> `y`"]).embeds[0]!.description);
    expect(d).toBe("09:30 📅 Scheduling · Call @\u200beveryone x 'y'");
  });
  test("health card shows domain only; no-reply hides Reply; no action hides Done", () => {
    expect(JSON.stringify(renderItem(item({ bucket: "health" }), "a@b.c").embeds)).not.toContain("Sign by");
    expect(JSON.stringify(renderItem(item({ reply_to: "no-reply@x.com" }), "a@b.c"))).not.toContain("pf1:reply");
    expect(JSON.stringify(renderItem(item({ action: 0 }), "a@b.c"))).not.toContain("pf1:done");
  });
  test("ids and links", () => {
    expect(parseButtonId(buttonId("send", "abc"))).toEqual({ action: "send", key: "abc" });
    expect(() => buttonId("done", "x".repeat(100))).toThrow();
    expect(gmailLink("me@gmail.com", "t1")).toBe("https://mail.google.com/mail/?authuser=me%40gmail.com#all/t1");
    expect(calendarLink("https://www.google.com/calendar/event?eid=abc")).toBeTruthy();
    expect(calendarLink("https://evil.example/x")).toBeNull();
  });
});

describe("mail step exit code (card unit-personal-feed-fix)", () => {
  test("a usage limit is a wait: exit 0; a full classifier timeout fails: exit 1", async () => {
    const { mailExitCode } = await import("../../scripts/personal-feed.ts");
    expect(mailExitCode("limit")).toBe(0);
    expect(mailExitCode(null)).toBe(0);
    expect(mailExitCode("timeout")).toBe(1);
  });
});
