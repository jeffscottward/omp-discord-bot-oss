// Card secret-drop-typed-forms: typed secret-drop form fields (schema parsing, validation, file output, page).
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSecretDropBody, parseFieldArgs } from "../../scripts/secret-drop.ts";
import { formPage, SecretDrops, type Drop } from "../../src/security/secretdrop.ts";
import { checkFields, collectValues, type Field, parseFieldSpec, renderField, serializeValues, TOGGLE_SCRIPT, TOGGLE_SCRIPT_HASH } from "../../src/security/secretfields.ts";
import { createHash } from "node:crypto";

describe("parseFieldSpec", () => {
  test("name:type:label with required default and optional flag", () => {
    expect(parseFieldSpec("full_name:name:Full name")).toEqual({ name: "full_name", type: "name", label: "Full name", required: true });
    expect(parseFieldSpec("phone:tel:Phone:optional")).toMatchObject({ required: false });
    expect(parseFieldSpec("note:text:Time: 10:00:required")).toMatchObject({ label: "Time: 10:00", required: true });
  });
  test("select options and errors", () => {
    expect(parseFieldSpec("plan:select=Basic|Pro:Plan")).toMatchObject({ type: "select", options: ["Basic", "Pro"] });
    expect(parseFieldSpec("plan:select:Plan")).toHaveProperty("error");
    expect(parseFieldSpec("x:color:X")).toHaveProperty("error");
    expect(parseFieldSpec("Bad Name:text:X")).toHaveProperty("error");
    expect(parseFieldSpec("x:text")).toHaveProperty("error");
    expect(parseFieldSpec("x:email=a:X")).toHaveProperty("error");
  });
  test("checkFields refuses duplicates, address-part names and empty schema", () => {
    expect(checkFields([{ name: "home__city", type: "text", label: "A" }])).toHaveProperty("error");
    expect(checkFields([])).toHaveProperty("error");
    expect(checkFields([{ name: "a", type: "text", label: "A" }, { name: "a", type: "text", label: "B" }])).toHaveProperty("error");
  });
});

describe("CLI args", () => {
  test("--field repeated and --schema", () => {
    const f = parseFieldArgs(["--field", "n:name:Name", "--field", "home:address:Home address"]);
    expect(Array.isArray(f) && f.map((x) => x.type)).toEqual(["name", "address"]);
    const s = parseFieldArgs(["--schema", '[{"name":"key","type":"secret","label":"API key"}]']);
    expect(Array.isArray(s) && s[0]!.type).toBe("secret");
    expect(parseFieldArgs(["--schema", "[", "--x"])).toHaveProperty("error");
    expect(parseFieldArgs(["--schema", "[]", "--field", "a:text:A"])).toHaveProperty("error");
    expect(parseFieldArgs(["--name", "x"])).toBeUndefined();
  });
  test("buildSecretDropBody sends fields, reports a bad spec", () => {
    const b = buildSecretDropBody(["--name", "K", "--dest", "~/.config/x/k", "--field", "e:email:Email"], {}, "/home/u");
    expect(b).toMatchObject({ fields: [{ name: "e", type: "email" }] });
    expect(() => buildSecretDropBody(["--name", "K", "--dest", "~/.config/x/k", "--field", "e:nope:E"], {}, "/home/u")).toThrow();
    expect(buildSecretDropBody(["--name", "K", "--dest", "~/.config/x/k"], {}, "/home/u")).not.toHaveProperty("fields");
  });
});

describe("collectValues", () => {
  const fields = checkFields([
    { name: "full_name", type: "name", label: "Full name" },
    { name: "email", type: "email", label: "Email" },
    { name: "home", type: "address", label: "Home" },
    { name: "phone", type: "tel", label: "Phone", required: false },
    { name: "dob", type: "date", label: "Birth date", required: false },
    { name: "plan", type: "select", label: "Plan", options: ["A", "B"], required: false },
  ]) as Field[];
  const base: Record<string, string> = { full_name: " Jane  Doe ", email: "j@x.io", home__street: "1 Main St", home__city: "Town", home__zip: "12345", home__country: "US" };
  const run = (o: Record<string, string>) => collectValues(fields, (k) => o[k] ?? null);
  test("accepts a filled form and nests the address", () => {
    const r = run(base);
    expect(r).toMatchObject({ values: { full_name: "Jane Doe", home: { street: "1 Main St", state: "", zip: "12345" }, phone: "" } });
  });
  test("validates types and required fields (labels only in errors)", () => {
    expect(run({ ...base, email: "nope" })).toEqual({ error: "Email is not a valid email address." });
    expect(run({ ...base, full_name: "" })).toEqual({ error: "Full name is empty." });
    expect(run({ ...base, home__city: "" })).toEqual({ error: "Home (City) is empty." });
    expect(run({ ...base, phone: "abc" })).toHaveProperty("error");
    expect(run({ ...base, dob: "2020-13-45" })).toHaveProperty("error");
    expect(run({ ...base, dob: "2026-02-31" })).toHaveProperty("error");
    expect(run({ ...base, phone: "( )..." })).toHaveProperty("error");
    expect(run({ ...base, plan: "C" })).toHaveProperty("error");
    expect(run({ ...base, phone: "+1 (555) 123-4567", dob: "1990-02-03", plan: "B" })).not.toHaveProperty("error");
  });
  test("serialize: one secret field is the plain value, else JSON", () => {
    const one = checkFields([{ name: "key", type: "secret", label: "Key" }]) as Field[];
    expect(serializeValues(one, { key: "abc" })).toBe("abc");
    expect(JSON.parse(serializeValues(fields, { a: "1" }))).toEqual({ a: "1" });
  });
});

describe("rendering", () => {
  test("only secret fields are masked; others get type, autocomplete and inputmode", () => {
    const [n, e, t, a, s] = checkFields([
      { name: "n", type: "name", label: "Name" },
      { name: "e", type: "email", label: "Email" },
      { name: "t", type: "tel", label: "Phone" },
      { name: "a", type: "address", label: "Address" },
      { name: "s", type: "secret", label: "API key" },
    ]) as Field[];
    if (!n || !e || !t || !a || !s) throw new Error("schema");
    expect(renderField(n)).toContain('autocomplete="name"');
    expect(renderField(e)).toContain('type="email" autocomplete="email" inputmode="email"');
    expect(renderField(t)).toContain('type="tel" autocomplete="tel"');
    const addr = renderField(a);
    for (const ac of ["street-address", "address-level2", "address-level1", "postal-code", "country-name"]) expect(addr).toContain(`autocomplete="${ac}"`);
    expect(renderField(n) + renderField(e) + addr).not.toContain("password");
    expect(renderField(s)).toContain('type="password"');
    expect(renderField(s)).toContain('class="eye"');
  });
  test("CSP hash matches the toggle script", () => {
    expect(TOGGLE_SCRIPT_HASH).toBe(`sha256-${createHash("sha256").update(TOGGLE_SCRIPT).digest("base64")}`);
  });
});

describe("SecretDrops with fields", () => {
  const home = mkdtempSync(join(tmpdir(), "sfields-"));
  mkdirSync(join(home, ".config", "x"), { recursive: true });
  test("writes one 0600 JSON file for a multi-field form", () => {
    const d = new SecretDrops(home);
    const dest = join(home, ".config/x/person.json");
    const a = d.create({ name: "Person", dest, fields: [{ name: "n", type: "name", label: "Name" }, { name: "e", type: "email", label: "Email" }] }) as Drop;
    expect(formPage(a)).toContain("Fill in the form");
    expect(formPage(a)).not.toContain("<script>");
    const vals: Record<string, string> = { n: "Jane", e: "j@x.io" };
    expect(d.receive(a.id, (k) => vals[k] ?? null)).toMatchObject({ chars: 10 });
    expect(JSON.parse(readFileSync(dest, "utf8"))).toEqual({ n: "Jane", e: "j@x.io" });
    expect(statSync(dest).mode & 0o777).toBe(0o600);
  });
  test("single secret field keeps the old plain file and a toggle", () => {
    const d = new SecretDrops(home);
    const dest = join(home, ".config/x/key");
    const a = d.create({ name: "Key", dest, fields: [{ name: "api_key", type: "secret", label: "API key" }] }) as Drop;
    expect(formPage(a)).toContain("<script>");
    expect(d.receive(a.id, (k) => (k === "api_key" ? " sk-123 " : null))).toMatchObject({ chars: 6 });
    expect(readFileSync(dest, "utf8")).toBe("sk-123\n");
    const p = d.create({ name: "Pass", dest: join(home, ".config/x/pw"), fields: [{ name: "pw", type: "secret", label: "Password" }] }) as Drop;
    d.receive(p.id, () => "a  b");
    expect(readFileSync(join(home, ".config/x/pw"), "utf8")).toBe("a  b\n");
  });
  test("invalid schema and a refused submit leave the link usable", () => {
    const d = new SecretDrops(home);
    expect(d.create({ name: "Bad", dest: join(home, ".config/x/b"), fields: [{ name: "x", type: "nope", label: "X" }] })).toHaveProperty("error");
    const a = d.create({ name: "E", dest: join(home, ".config/x/e.json"), fields: [{ name: "e", type: "email", label: "Email" }] }) as Drop;
    expect(d.receive(a.id, () => "bad")).toMatchObject({ status: 400, error: "Email is not a valid email address." });
    expect(d.receive(a.id, () => "ok@x.io")).toMatchObject({ chars: 7 });
  });
});
