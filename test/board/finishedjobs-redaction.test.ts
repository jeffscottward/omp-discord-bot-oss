import { expect, test } from "bun:test";
import { formatFinishedJobNtfy, formatFinishedJobReport } from "../../src/board/finishedjobs.ts";

const V = "hunter2hunter2X";

test("the Discord report redacts the card note, the answer summary and the title", () => {
  const note = `Rotated the login.\n{\\"secret\\":\\"${V}\\"}\nAll checks are green.`;
  for (const card of [
    { id: "a", t: "Rotate login", s: "done", n: note },
    { id: "a", t: "Rotate login", s: "done", answers: [{ summary: note }] },
  ]) {
    const msg = formatFinishedJobReport(card);
    expect(msg).not.toContain("hunter2");
    expect(msg).toContain("Rotated the login.");
    expect(msg).toContain("[redacted credential]");
    expect(msg).toContain("All checks are green.");
  }
  expect(formatFinishedJobReport({ id: "a", t: `Set password: ${V}`, s: "done" })).not.toContain("hunter2");
});

test("a removed pane ID and a cut title do not show a value", () => {
  expect(formatFinishedJobReport({ id: "a", t: "Job", s: "done", n: `password (pane wB:p1): ${V}` })).not.toContain("hunter2");
  // The closing quote is behind the 160-character cut.
  const t = `Staging credentials:\n"admin / ${V}\n${"word ".repeat(26)}"`;
  expect(formatFinishedJobNtfy({ id: "a", t, s: "done", n: "x" }).summary).not.toContain("hunter2");
});

test("a label in a hidden value still hides the value behind it after the lines are joined", () => {
  for (const text of [
    `Rotated api_key:\nlogin\ncode: ${V}`,
    `{\\"token\\":\\"login\ncode: ${V}`,
    `{\\"cookie\\":\\"new credentials:\n${V}\\"}`,
    `Staging credentials:\n"admin / ${V}"`,
  ]) {
    for (const card of [{ id: "a", t: "Job", s: "done", n: text }, { id: "a", t: text, s: "done", n: "x" }]) {
      expect(formatFinishedJobNtfy(card).summary).not.toContain("hunter2");
      expect(formatFinishedJobReport(card)).not.toContain("hunter2");
    }
  }
  const t = `Staging credentials: "admin / ${V}\nBasic auth: New [credentials](https://vault.example.com/x)="${V}"`;
  expect(formatFinishedJobNtfy({ id: "a", t, s: "done", n: "x" }).summary).not.toContain("hunter2");
});

test("the Discord report cuts the text below a metadata label, also when a rule takes the label", () => {
  for (const n of [
    `Rotated the token: old one revoked. Evidence: run log\n${V}`,
    `api_key: rotated 🧹 tab closed (x)\n${V}`,
    `Rotated the login token: see vault. Verified: login works\n${V}.\n`,
    `Rotated the login token: see vault. Verified: login works\n${V}.\n\n🧹 tab closed (pane wB:p41X)`,
    `See https://x.io/a?token=abc,Evidence: ${V}`,
    `Deployed\u200bEvidence: ${V}`,
    `token: a. Evidence: x\n${V}\nEvidence: y`,
  ]) expect(formatFinishedJobReport({ id: "a", t: "Job", s: "done", n })).not.toContain("hunter2");
  expect(formatFinishedJobReport({ id: "a", t: "Job", s: "done", stack: `password: ${V}` })).not.toContain("hunter2");
});

test("the Discord report drops only links with a credential", () => {
  const post = (l: string) => formatFinishedJobReport({ id: "a", t: "Job", s: "done", l });
  for (const url of [
    "https://github.com/o/r/issues?assignee=jeff", "https://e.com/r?design=2&keyword=redaction&statusCode=500&passed=12", "https://e.com/?issueKey=AB-12&code=1",
    "https://docs.google.com/document/d/1?resourcekey=0-abcdefgh", "https://e.com/reports/task-sk-implement-the-new-redaction-filter-2/",
    "https://e.com/docs/sk-learn-model-comparison-2026/", "https://e.com/?code=typescript&session=12",
    "https://e.com/?page_token=2&has_password=true&cookie=false", "https://e.com/?key=PROJ-1234&token_count=5000", "https://github.com/o/r/tree/main/services/Tokens/Billing/api",
    "https://github.com/o/r/tree/main/firstmate/setup/README.md",
  ]) expect(post(url)).toContain(url);
  for (const query of ["access_token=", "accessToken=", "X-Amz-Signature=", "api_key=", "key=", "code=", "a=1&sig=", "%74oken=", "login_code=", "passcode="]) expect(post(`https://e.com/r?${query}${V}`)).not.toContain("hunter2");
  for (const url of ["https://e.com/?login_code=482913", `https://u:${V}@e.com/`, `https://e.com/#id_token=${V}`, `https://e.com/secret-drop/${V}`, `https://hooks.slack.com/services/T0/B0/${V}`, `https://e.com/a;jsessionid=${V}`, `https://e.com/a?next=https%3A%2F%2Fu%3A${V}%40h.io`, `https://e.com/x/${"sk-" + "proj-" + V + V}`, `https://e.com/${"ghp_" + "a1".repeat(18)}`]) expect(post(url)).toContain("🗂️ Card: https://");
});

test("the Discord report does not post links with a credential in them", () => {
  const bad = `https://example.com/file?token=${V}`;
  const good = "https://github.com/owner/omp-discord-bot/pull/42";
  const msg = formatFinishedJobReport({ id: "a", t: "Job", s: "done", l: bad, src: bad, n: `See ${bad} and ${good}` });
  expect(msg).not.toContain("hunter2");
  expect(msg).toContain(good);
  // Always one clickable target, also when each link is dropped.
  expect(formatFinishedJobReport({ id: "a", t: "Job", s: "done", l: bad, src: bad })).toContain("🗂️ Card: https://");
});

test("a dropped link does not take the place of a good one, is reported without its credential, and harmless links stay", () => {
  const bad = Array.from({ length: 6 }, (_, i) => `https://example.com/r${i}.html?token=x${i}`);
  const pr = "https://github.com/o/r/pull/42";
  const omitted: string[] = [];
  const msg = formatFinishedJobReport({ id: "a", t: "Job", s: "done", n: `${bad.join("\n")}\n${pr}` }, { onOmittedLink: (b) => omitted.push(b.url) });
  expect(msg).toContain(`🔀 PR: ${pr}`);
  expect(omitted).toEqual(bad.map(() => "[redacted credential URL]"));
  // A link that is also broken, and a good link that is the start of a dropped one.
  omitted.length = 0;
  const broken = `https://discord.com/channels/123/45?token=${V}`;
  const both = { id: "a", t: "Job", s: "done", src: broken, n: `See https://e.com/reports/job-1 and https://e.com/reports/job-10?token=${V} ${broken}` };
  expect(formatFinishedJobReport(both, { onOmittedLink: (b) => omitted.push(b.url) })).toContain("📄 Report: https://e.com/reports/job-1");
  expect(omitted).toHaveLength(3);
  expect(omitted.join()).not.toContain("hunter2");
  for (const url of ["https://github.com/o/r/commits?author=jeff", `https://example.com/reports/${"U" + "1234567"}/`]) {
    expect(formatFinishedJobReport({ id: "a", t: "Job", s: "done", l: url })).toContain(url);
  }
  expect(formatFinishedJobReport({ id: "a", t: "Job", s: "done", l: `https://example.com/?authorization=${V}` })).not.toContain("hunter2");
});
