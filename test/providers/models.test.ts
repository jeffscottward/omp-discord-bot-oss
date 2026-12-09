import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelOverrides, UNRESTRICTED_MODEL, VENICE_MODELS, allowedModel, defaultModel, pickModels, resolveOverride } from "../../src/providers/models.ts";
import { QWEN_OVERLAY, ompArgs, qwenSessionKey, runModel, runOmp, storedModel } from "../../src/jobs/omp.ts";

describe("/models overrides", () => {
  test("persist across instances and clear with null", () => {
    const f = join(mkdtempSync(join(tmpdir(), "models-")), "o.json");
    new ModelOverrides(f).set("c1", "anthropic/claude-sonnet-5-5");
    expect(new ModelOverrides(f).get("c1")).toBe("anthropic/claude-sonnet-5-5");
    const o = new ModelOverrides(f);
    o.set("c1", null);
    expect(new ModelOverrides(f).get("c1")).toBeNull();
    expect(JSON.parse(readFileSync(f, "utf8"))).toEqual({});
  });
  test("owner 2026-11-23: Antigravity Neon is selectable and pinned first, Venice keeps its slots", () => {
    // The menu caps at 25 slots; before this the Antigravity models were filtered out of /models entirely,
    // so a Discord test could not pick antigravity-cli/gemini-4-neon at all.
    const many = Array.from({ length: 40 }, (_, i) => ({ provider: "venice", selector: `venice/filler-${i}`, kind: "chat" }));
    const list = pickModels({
      models: [
        ...many,
        { provider: "antigravity-cli", selector: "antigravity-cli/gemini-4-neon", kind: "chat" },
        { provider: "antigravity-cli", selector: "antigravity-cli/claude-opus-5-5", kind: "chat" },
      ],
    });
    expect(list[0]).toBe("antigravity-cli/gemini-4-neon"); // pinned ahead of every Venice entry
    expect(list).toContain("antigravity-cli/claude-opus-5-5");
    expect(list.length).toBeLessThanOrEqual(24);
    expect(list.filter((s) => s.startsWith("venice/")).length).toBeGreaterThan(0); // Venice never crowded out
  });
  test("card discord-models-all-providers: every provider allowed (incl. Nous); malformed selectors and retired unrestricted refused", () => {
    const o = new ModelOverrides(join(mkdtempSync(join(tmpdir(), "models-")), "o.json"));
    for (const m of ["openai-codex/gpt-6-astra", "openrouter/~anthropic/claude-opus-latest", "local-coder/local-coder", "nous/qwen/qwen4-max:free", "openai/gpt-5", "google/gemini-3-pro"]) expect(allowedModel(m)).toBe(true);
    for (const m of ["", "anthropic", "/claude", "anthropic/", "a//b", "bad provider/x", "a/b c", "a/\x00b"]) {
      expect(allowedModel(m)).toBe(false);
      expect(() => o.set("c", m)).toThrow();
    }
    expect(allowedModel(UNRESTRICTED_MODEL)).toBe(false); // owner 2026-10-20: unrestricted.sh dropped
  });
  test("menu list: Claude + the Venice models only (owner 2026-10-20; unrestricted.sh dropped), no dated duplicates", () => {
    const list = pickModels({
      models: [
        { provider: "anthropic", selector: "anthropic/claude-opus-5-5" },
        { provider: "anthropic", selector: "anthropic/claude-opus-4-20250514" },
        { provider: "openai-codex", selector: "openai-codex/gpt-5" },
        { provider: "openrouter", selector: "openrouter/a/b" },
        { provider: "unrestricted", selector: UNRESTRICTED_MODEL },
      ],
    });
    expect(list).toEqual(["anthropic/claude-opus-5-5", ...Object.keys(VENICE_MODELS)]);
  });
  test("default model from config.yml", () => {
    const f = join(mkdtempSync(join(tmpdir(), "models-")), "config.yml");
    require("node:fs").writeFileSync(f, "x: 1\nmodelRoles:\n  smol: a/b\n  default: anthropic/claude-opus-5-5\n");
    expect(defaultModel(f)).toBe("anthropic/claude-opus-5-5");
  });
});

describe("runOmp model", () => {
  test("argv includes --model only when set", () => {
    expect(ompArgs("1", "hi", false, undefined, "anthropic/claude-sonnet-5-5")).toEqual(expect.arrayContaining(["--model", "anthropic/claude-sonnet-5-5"]));
    expect(ompArgs("1", "hi", false)).not.toContain("--model");
  });

  test("no override: the configured default goes to every run, also --continue and --resume (old session files keep a stale model)", () => {
    const def = "anthropic/claude-fable-5-2";
    expect(runModel(undefined, def)).toBe(def);
    expect(runModel(null, def)).toBe(def);
    expect(runModel("anthropic/claude-sonnet-5-5", def)).toBe("anthropic/claude-sonnet-5-5");
    expect(runModel("venice/zai-org-glm-5-2", def)).toBe("venice/zai-org-glm-5-2");
    const cont = ompArgs("1", "hi", true, undefined, runModel(undefined, def));
    expect(cont).toEqual(expect.arrayContaining(["--model", def, "--continue"]));
    expect(cont).not.toContain("--config");
    const res = ompArgs("1", "hi", true, "/s/a.jsonl", runModel(undefined, def, "anthropic/claude-opus-5-5"));
    expect(res).toEqual(expect.arrayContaining(["--model", def, "--resume", "/s/a.jsonl"]));
    // A Claude model on the paid OpenRouter route (left by a former fallback chain) moves to the default too.
    expect(runModel(undefined, def, "openrouter/anthropic/claude-opus-5.5")).toBe(def);
    // But a Claude alias inside an isolated provider session (nous/~anthropic/…) keeps its own model:
    // the Claude default never enters a Nous session (card discord-models-all-providers).
    expect(runModel(undefined, def, "nous/~anthropic/claude-opus-latest")).toBeUndefined();
    expect(runModel(undefined, def, "openrouter/~anthropic/claude-opus-latest")).toBeUndefined();
  });

  test("no default is forced: config unreadable, an isolated default, or a resumed pane session on another provider", () => {
    expect(runModel(undefined, undefined)).toBeUndefined();
    expect(ompArgs("1", "hi", true, undefined, runModel(undefined, undefined))).not.toContain("--model");
    expect(runModel(undefined, "venice/zai-org-glm-5-2")).toBeUndefined();
    expect(runModel(undefined, "openrouter/~x")).toBeUndefined();
    expect(runModel(undefined, "anthropic/claude-fable-5-2", "openai-codex/gpt-5.2")).toBeUndefined();
    expect(runModel("anthropic/claude-sonnet-5-5", "anthropic/claude-fable-5-2", "openai-codex/gpt-5.2")).toBe("anthropic/claude-sonnet-5-5");
  });

  test("storedModel: the last model a session file names", () => {
    const d = mkdtempSync(join(tmpdir(), "stored-model-"));
    const f = join(d, "s.jsonl");
    const msg = (provider: string, model: string) => JSON.stringify({ type: "message", message: { role: "assistant", provider, model } });
    writeFileSync(f, [JSON.stringify({ type: "model_change", model: "anthropic/claude-opus-5-5" }), msg("anthropic", "claude-opus-5-5"), JSON.stringify({ type: "message", message: { role: "user", content: 'the "model" word' } })].join("\n") + "\n");
    expect(storedModel(f)).toBe("anthropic/claude-opus-5-5");
    writeFileSync(f, [msg("anthropic", "claude-opus-5-5"), JSON.stringify({ type: "model_change", model: "openrouter/anthropic/claude-opus-5.5", role: "fallback" }), "{broken"].join("\n"));
    expect(storedModel(f)).toBe("openrouter/anthropic/claude-opus-5.5");
    writeFileSync(f, msg("openai-codex", "gpt-5.2") + "\n");
    expect(storedModel(f)).toBe("openai-codex/gpt-5.2");
    expect(storedModel(join(d, "missing.jsonl"))).toBeUndefined();
    rmSync(d, { recursive: true, force: true });
  });
  test("unrestricted qwen: --model plus the Qwen-only overlay and thinking off (no advisor, no Claude roles)", () => {
    const args = ompArgs("1", "hi", false, undefined, UNRESTRICTED_MODEL);
    expect(args).toEqual(expect.arrayContaining(["--model", UNRESTRICTED_MODEL, "--config", QWEN_OVERLAY, "--thinking", "off"]));
    const overlay = readFileSync(QWEN_OVERLAY, "utf8");
    expect(overlay).toMatch(/advisor:\n {2}enabled: false/);
    expect(overlay).not.toMatch(/anthropic\//);
    expect(ompArgs("1", "hi", false, undefined, "anthropic/claude-opus-5-5")).not.toContain("--config");
  });
  test("Qwen and Claude never share a session (owner 2026-10-19)", async () => {
    expect(qwenSessionKey("mirror-123", UNRESTRICTED_MODEL)).toBe("mirror-123-qwen");
    expect(qwenSessionKey("mirror-123", "anthropic/claude-opus-5-5")).toBe("mirror-123");
    expect(qwenSessionKey("mirror-123", undefined)).toBe("mirror-123");
    await expect(runOmp("mirror-123", "/tmp", "hi", { channelId: "x", model: UNRESTRICTED_MODEL })).rejects.toThrow(/-qwen session/);
    await expect(runOmp("mirror-123-qwen", "/tmp", "hi", { channelId: "x", model: UNRESTRICTED_MODEL, resumeFile: "/tmp/pane.jsonl" })).rejects.toThrow(/-qwen session/);
  });
});

describe("/models routing decision", () => {
  // resolveOverride is what handle() calls: thread override first, then parent channel; every pick (qwen included) goes to runOmp.
  const decide = (o: ModelOverrides, ch: string, parent: string | null) => ({ runOmpModel: resolveOverride(o, ch, parent) });
  test("qwen and Claude both route to runOmp with --model, default clears", () => {
    const o = new ModelOverrides(join(mkdtempSync(join(tmpdir(), "models-")), "o.json"));
    o.set("chan", "venice/zai-org-glm-5-2");
    expect(decide(o, "chan", null)).toEqual({ runOmpModel: "venice/zai-org-glm-5-2" });
    expect(decide(o, "thread", "chan")).toEqual({ runOmpModel: "venice/zai-org-glm-5-2" });
    o.set("thread", "anthropic/claude-sonnet-5-5");
    expect(decide(o, "thread", "chan")).toEqual({ runOmpModel: "anthropic/claude-sonnet-5-5" });
    o.set("chan", null);
    expect(decide(o, "chan", null)).toEqual({ runOmpModel: undefined });
  });
});

test("two-tier picker groups every provider OMP reports, incl. Nous (card discord-models-all-providers)", async () => {
  const { groupModels, providerMeta, modelPageSlice, PAGE_SIZE } = await import("../../src/providers/models.ts");
  const g = groupModels({ models: [
    { provider: "anthropic", selector: "anthropic/claude-a" }, { provider: "anthropic", selector: "anthropic/claude-a" },
    { provider: "anthropic", selector: "anthropic/claude-old-20250101" }, // dated duplicate: dropped
    { provider: "venice", selector: "venice/claude-opus-5-5" }, // auto-discovered Claude copy: never offered
    { provider: "openai-codex", selector: "openai-codex/gpt-6-astra" },
    { provider: "nous", selector: "nous/qwen/qwen4-max:free" }, { provider: "nous", selector: "nous/~anthropic/claude-opus-latest" },
    { provider: "openrouter", selector: "openrouter/x/y" }, { provider: "openrouter", selector: "openrouter/~x/y-latest" },
    { selector: "google/gemini-3-pro" }, // no provider field: derived from the selector
    { kind: "embedding", selector: "nous/embed-x" }, // embeddings never listed
  ] });
  expect(g.anthropic).toEqual(["anthropic/claude-a"]); // duplicates and dated copies dropped
  // Venice curation kept (owner 2026-10-21): only models.yml entries, never auto-discovered copies.
  const { VENICE_MODELS } = await import("../../src/providers/models.ts");
  expect(g.venice ?? []).toEqual(Object.keys(VENICE_MODELS));
  expect(g.venice ?? []).not.toContain("venice/claude-opus-5-5");
  expect(g["openai-codex"]).toEqual(["openai-codex/gpt-6-astra"]);
  expect(g.nous).toEqual(["nous/qwen/qwen4-max:free", "nous/~anthropic/claude-opus-latest"]);
  expect(g.openrouter).toEqual(["openrouter/x/y", "openrouter/~x/y-latest"]);
  expect(g.google).toEqual(["google/gemini-3-pro"]);
  expect(providerMeta("nous").label).toBe("Nous Portal");
  expect(providerMeta("google").label).toContain("Google");
  expect(providerMeta("who-knows").label).toBe("who-knows"); // unknown providers still shown
  // Discord hard limit: the provider dropdown must never exceed 25 options (main.ts slices to 25).
  const manyProvs = groupModels({ models: Array.from({ length: 30 }, (_, i) => ({ provider: `p${i}`, selector: `p${i}/m` })) });
  expect(Object.keys(manyProvs).filter((k) => k.startsWith("p")).length).toBe(30); // + curated venice from models.yml
  expect(Object.keys(manyProvs).filter((id) => manyProvs[id]?.length).slice(0, 25).length).toBe(25);
  // Paging: 24 models per page (25 Discord options minus "default"), clamped at both ends.
  const many = Array.from({ length: 50 }, (_, i) => `nous/m-${i}`);
  expect(PAGE_SIZE).toBe(24);
  expect(modelPageSlice(many, 0)).toEqual({ items: many.slice(0, 24), page: 0, totalPages: 3 });
  expect(modelPageSlice(many, 2).items).toEqual(many.slice(48));
  expect(modelPageSlice(many, 9).page).toBe(2);
  expect(modelPageSlice(many, -1).page).toBe(0);
  expect(modelPageSlice([], 0)).toEqual({ items: [], page: 0, totalPages: 1 });
});

test("non-Anthropic picks run in their own session (owner 2026-10-25; all providers 2026-11-18)", async () => {
  const { qwenSessionKey, isolatedTag, modelArgs } = await import("../../src/jobs/omp.ts");
  expect(qwenSessionKey("ch-1", "openai-codex/gpt-6-astra")).toBe("ch-1-codex");
  expect(qwenSessionKey("ch-1", "openrouter/~x/y-latest")).toBe("ch-1-openrouter");
  expect(qwenSessionKey("ch-1", "anthropic/claude-opus-5-5")).toBe("ch-1");
  // Card discord-models-all-providers: newly offered providers are isolated too (never a Claude continue).
  expect(qwenSessionKey("ch-1", "nous/qwen/qwen4-max:free")).toBe("ch-1-nous");
  expect(qwenSessionKey("ch-1", "openai/gpt-5")).toBe("ch-1-openai");
  expect(qwenSessionKey("ch-1", "google/gemini-3-pro")).toBe("ch-1-google");
  expect(isolatedTag("Weird_Prov/x")).toBe("weird-prov"); // sanitized to sessionDir's key guard
  expect(isolatedTag("anthropic/claude-x")).toBeNull();
  expect(isolatedTag(undefined)).toBeNull();
  // Nous gets the isolation overlay (every role the picked model, advisor off); codex/openrouter/local keep no overlay.
  const nous = modelArgs("nous/qwen/qwen4-max:free");
  expect(nous).toContain("--config");
  const overlay = readFileSync(nous[nous.indexOf("--config") + 1]!, "utf8");
  expect(overlay).toContain("nous/qwen/qwen4-max:free");
  expect(overlay).toContain("enabled: false");
  expect(overlay).not.toContain("anthropic");
  expect(modelArgs("openai-codex/gpt-6-astra")).toEqual(["--model", "openai-codex/gpt-6-astra"]);
  expect(modelArgs("openrouter/~x/y-latest")).toEqual(["--model", "openrouter/~x/y-latest"]);
  expect(modelArgs("local-coder/local-coder")).toEqual(["--model", "local-coder/local-coder"]);
});
