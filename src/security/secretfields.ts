/**
 * Card secret-drop-typed-forms (owner 2026-11-29): a secret-drop form fits what is asked, like a credit-card form.
 * Only `secret` fields (API keys, passwords) are masked (with a show/hide toggle); every other field is visible and
 * has the matching input type, autocomplete token and inputmode, so the phone keyboard and autofill work.
 *
 * Field spec (CLI `--field`): `name:type:label[:required|optional]`. `select` takes its options as
 * `select=a|b|c`. The label may contain `:`. Schema (CLI `--schema`, HTTP `fields`): a JSON array of
 * `{name, type, label, required?, options?}`.
 */
import { createHash } from "node:crypto";

export const FIELD_TYPES = ["text", "name", "email", "tel", "address", "date", "number", "textarea", "select", "secret"] as const;
export type FieldType = (typeof FIELD_TYPES)[number];
export interface Field {
  name: string;
  type: FieldType;
  label: string;
  required: boolean;
  options?: string[];
  /** Internal: the legacy one-value form (masked textarea, keeps multi-line keys such as PEM). */
  multiline?: boolean;
}
export const MAX_FIELDS = 20;
export const MAX_FIELD_VALUE = 16 * 1024;

/** Parts of an `address` field: [key, label, autocomplete, inputmode?]. */
export const ADDRESS_PARTS: [string, string, string, string?][] = [
  ["street", "Street address", "street-address"],
  ["city", "City", "address-level2"],
  ["state", "State / region", "address-level1"],
  ["zip", "ZIP / postal code", "postal-code", "numeric"],
  ["country", "Country", "country-name"],
];

/** The legacy form: one masked value, saved as the plain file (backward compatible). */
export const LEGACY_FIELDS: Field[] = [{ name: "value", type: "secret", label: "Value", required: true, multiline: true }];

const NAME_RE = /^[a-z][a-z0-9_]{0,39}$/;

/** Validate one field object (from JSON or a parsed spec). */
export function checkField(x: unknown): Field | { error: string } {
  if (!x || typeof x !== "object") return { error: "field must be an object" };
  const o = x as Record<string, unknown>;
  const name = typeof o.name === "string" ? o.name.trim() : "";
  if (!NAME_RE.test(name)) return { error: `field name "${String(o.name)}": use a-z, 0-9, _ (start with a letter, max 40)` };
  if (typeof o.type !== "string" || !(FIELD_TYPES as readonly string[]).includes(o.type)) return { error: `field ${name}: type must be one of ${FIELD_TYPES.join(", ")}` };
  const label = typeof o.label === "string" ? o.label.trim() : "";
  if (!label || label.length > 80) return { error: `field ${name}: label 1-80 characters` };
  if (o.required !== undefined && typeof o.required !== "boolean") return { error: `field ${name}: required must be a boolean` };
  const f: Field = { name, type: o.type as FieldType, label, required: o.required !== false };
  if (f.type === "select") {
    const opts = Array.isArray(o.options) ? o.options.filter((v): v is string => typeof v === "string").map((v) => v.trim()).filter(Boolean) : [];
    if (opts.length < 1 || opts.length > 50 || opts.some((v) => v.length > 80)) return { error: `field ${name}: select needs 1-50 options (max 80 characters each)` };
    f.options = [...new Set(opts)];
  } else if (o.options !== undefined) return { error: `field ${name}: only select takes options` };
  return f;
}

/** Validate a whole schema: 1-20 fields, unique names. */
export function checkFields(x: unknown): Field[] | { error: string } {
  if (!Array.isArray(x) || x.length < 1 || x.length > MAX_FIELDS) return { error: `fields: 1-${MAX_FIELDS} fields` };
  const out: Field[] = [];
  for (const raw of x) {
    const f = checkField(raw);
    if ("error" in f) return f;
    if (f.name.includes("__")) return { error: `field name "${f.name}": no "__" (reserved for address parts)` };
    if (out.some((g) => g.name === f.name)) return { error: `field name "${f.name}" is used twice` };
    out.push(f);
  }
  return out;
}

/** Parse one CLI spec `name:type:label[:required|optional]` (`select=a|b|c` for select options). */
export function parseFieldSpec(spec: string): Field | { error: string } {
  const parts = spec.split(":");
  if (parts.length < 3) return { error: `--field "${spec}": expected name:type:label[:required]` };
  const [name, typeRaw] = parts as [string, string];
  let rest = parts.slice(2);
  let required = true;
  const last = rest[rest.length - 1]?.trim().toLowerCase();
  if (rest.length > 1 && (last === "required" || last === "optional")) {
    required = last === "required";
    rest = rest.slice(0, -1);
  }
  const [type, opts] = typeRaw.split("=", 2) as [string, string | undefined];
  return checkField({ name, type: type.trim(), label: rest.join(":"), required, ...(opts !== undefined ? { options: opts.split("|") } : {}) });
}

/** True when the drop is a single secret field: the file holds the plain value (old format). */
export const isSingleSecret = (fields: Field[]) => fields.length === 1 && fields[0]!.type === "secret";

export type FieldValues = Record<string, string | Record<string, string>>;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const TEL_RE = /^(?=(?:\D*\d){3})\+?[0-9 ().-]{3,30}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const NUM_RE = /^-?\d+([.,]\d+)?$/;

/**
 * Read and check the submitted values. `get(key)` returns the raw form value for an input name. The error text
 * names the field label only, never a value.
 */
export function collectValues(fields: Field[], get: (key: string) => string | null): { values: FieldValues; chars: number } | { error: string } {
  const values: FieldValues = {};
  let chars = 0;
  const clean = (f: Field, v: string | null) => {
    const s = (v ?? "").replace(/\r\n/g, "\n");
    // Secrets keep inner whitespace (passphrases); only the ends are trimmed, as in the old form.
    return f.type === "textarea" || f.type === "secret" ? s.trim() : s.replace(/\s+/g, " ").trim();
  };
  for (const f of fields) {
    if (f.type === "address") {
      const a: Record<string, string> = {};
      for (const [k, label] of ADDRESS_PARTS) {
        const v = clean(f, get(`${f.name}__${k}`));
        if (v.length > 500) return { error: `${f.label} (${label}) is too long.` };
        if (!v && f.required && k !== "state") return { error: `${f.label} (${label}) is empty.` };
        a[k] = v;
        chars += v.length;
      }
      values[f.name] = a;
      continue;
    }
    const v = clean(f, get(f.name));
    if (!v) {
      if (f.required) return { error: `${f.label} is empty.` };
      values[f.name] = "";
      continue;
    }
    if (v.length > MAX_FIELD_VALUE) return { error: `${f.label} is too long.` };
    if (f.type === "email" && !EMAIL_RE.test(v)) return { error: `${f.label} is not a valid email address.` };
    if (f.type === "tel" && !TEL_RE.test(v)) return { error: `${f.label} is not a valid phone number.` };
    if (f.type === "date" && (!DATE_RE.test(v) || Number.isNaN(Date.parse(v)) || new Date(v).toISOString().slice(0, 10) !== v)) return { error: `${f.label} is not a valid date.` };
    if (f.type === "number" && !NUM_RE.test(v)) return { error: `${f.label} is not a number.` };
    if (f.type === "select" && !f.options!.includes(v)) return { error: `${f.label}: choose one of the options.` };
    values[f.name] = v;
    chars += v.length;
  }
  return { values, chars };
}

/** File content: the plain value for one secret field (old format), else pretty JSON. */
export function serializeValues(fields: Field[], values: FieldValues): string {
  return isSingleSecret(fields) ? String(values[fields[0]!.name]) : JSON.stringify(values, null, 2);
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Show/hide toggle for secret fields. Allowed by its CSP hash (no other script runs on the page). */
export const TOGGLE_SCRIPT =
  'document.querySelectorAll("button.eye").forEach(function(b){b.addEventListener("click",function(){var i=document.getElementById(b.dataset.for);var show=b.getAttribute("aria-pressed")!=="true";if(i.tagName==="INPUT")i.type=show?"text":"password";else i.classList.toggle("shown",show);b.setAttribute("aria-pressed",String(show));b.textContent=show?"🙈 Hide":"👁 Show";b.setAttribute("aria-label",(show?"Hide ":"Show ")+b.dataset.label);});});';
export const TOGGLE_SCRIPT_HASH = `sha256-${createHash("sha256").update(TOGGLE_SCRIPT).digest("base64")}`;

export const FIELD_CSS =
  ".f{margin:16px 0}.f>label,.f legend{display:block;margin:0 0 6px;font-weight:600}.f fieldset{border:0;padding:0;margin:0}.f legend{padding:0}.req{color:#e88}input,select,textarea{width:100%;box-sizing:border-box;font:16px system-ui,sans-serif;background:#1c1c1c;color:#eee;border:1px solid #444;border-radius:8px;padding:12px;min-height:46px}input:focus,select:focus,textarea:focus{outline:2px solid #4c9be8;border-color:#4c9be8}input:user-invalid,textarea:user-invalid{border-color:#e55}textarea{min-height:96px}.mono,textarea.secret{font:15px ui-monospace,monospace}textarea.secret{-webkit-text-security:disc}textarea.secret.shown{-webkit-text-security:none}.row{display:flex;gap:8px}.row>input,.row>textarea{flex:1}.eye{margin:0;width:auto;min-width:88px;background:#2a2a2a;border:1px solid #444;font-size:15px;padding:0 12px}.sub{margin-top:10px}.sub label{font-weight:400;font-size:14px;color:#bbb;display:block;margin:0 0 4px}.two{display:grid;grid-template-columns:1fr 1fr;gap:10px}@media (max-width:360px){.two{grid-template-columns:1fr}}";

function inputAttrs(f: Field): string {
  const req = f.required ? " required" : "";
  switch (f.type) {
    case "name":
      return `type="text" autocomplete="name" autocapitalize="words" spellcheck="false"${req}`;
    case "email":
      return `type="email" autocomplete="email" inputmode="email" autocapitalize="off" spellcheck="false"${req}`;
    case "tel":
      return `type="tel" autocomplete="tel" inputmode="tel"${req}`;
    case "date":
      return `type="date"${req}`;
    case "number":
      return `type="text" inputmode="decimal" pattern="-?[0-9]+([.,][0-9]+)?"${req}`;
    default:
      return `type="text" autocomplete="on"${req}`;
  }
}

/** HTML for one field (labels, types and autocomplete; secret fields masked with a toggle). */
export function renderField(f: Field): string {
  const id = `f_${f.name}`;
  const star = f.required ? ' <span class="req" aria-hidden="true">*</span>' : "";
  const lab = `<label for="${id}">${esc(f.label)}${star}</label>`;
  const req = f.required ? " required" : "";
  if (f.type === "secret") {
    const eye = `<button type="button" class="eye" data-for="${id}" data-label="${esc(f.label)}" aria-pressed="false" aria-label="Show ${esc(f.label)}">👁 Show</button>`;
    const box = f.multiline
      ? `<textarea id="${id}" name="${f.name}" class="secret"${req} autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false"></textarea>`
      : `<input id="${id}" name="${f.name}" class="mono" type="password" autocomplete="new-password" autocapitalize="off" autocorrect="off" spellcheck="false"${req}>`;
    return `<div class="f">${lab}<div class="row">${box}${eye}</div></div>`;
  }
  if (f.type === "textarea") return `<div class="f">${lab}<textarea id="${id}" name="${f.name}"${req}></textarea></div>`;
  if (f.type === "select") {
    const opts = f.options!.map((o) => `<option value="${esc(o)}">${esc(o)}</option>`).join("");
    return `<div class="f">${lab}<select id="${id}" name="${f.name}"${req}><option value="">Choose…</option>${opts}</select></div>`;
  }
  if (f.type === "address") {
    const part = ([k, label, ac, im]: [string, string, string, string?]) => {
      const r = f.required && k !== "state" ? " required" : "";
      const tag = k === "street" ? "textarea" : "input";
      const attrs = `id="${id}__${k}" name="${f.name}__${k}" autocomplete="${ac}"${im ? ` inputmode="${im}"` : ""}${r}`;
      const el = tag === "textarea" ? `<textarea ${attrs} rows="2" style="min-height:64px"></textarea>` : `<input type="text" ${attrs}>`;
      return `<div class="sub"><label for="${id}__${k}">${label}</label>${el}</div>`;
    };
    const [street, city, state, zip, country] = ADDRESS_PARTS;
    return `<div class="f"><fieldset><legend>${esc(f.label)}${star}</legend>${part(street!)}${part(city!)}<div class="two">${part(state!)}${part(zip!)}</div>${part(country!)}</fieldset></div>`;
  }
  return `<div class="f">${lab}<input id="${id}" name="${f.name}" ${inputAttrs(f)}></div>`;
}
