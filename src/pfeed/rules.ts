/** Buckets and deterministic rules for the personal feed (card personal-email-feed). */
import { isSecretMail } from "./mailredact";

export type FieldMode = "summary" | "money" | "health";

export interface Bucket {
  id: string;
  emoji: string;
  label: string;
  color: number;
  /** Reply button allowed on this bucket's cards. */
  reply: boolean;
  fields: FieldMode;
  /** One-line definition for the classifier prompt. */
  def: string;
}

export const BUCKETS: readonly Bucket[] = [
  { id: "legal", emoji: "⚖️", label: "Legal", color: 0xda373c, reply: true, fields: "summary", def: "lawyers, lawsuits, contracts, court, building or tenant disputes, official notices" },
  { id: "github", emoji: "🐙", label: "GitHub", color: 0x5865f2, reply: false, fields: "summary", def: "GitHub/GitLab notifications: PRs, reviews, issues, CI on repos he is in" },
  { id: "money_out", emoji: "💸", label: "Money out", color: 0xf0b232, reply: false, fields: "money", def: "money sent or spent: payments made, transfers, charges" },
  { id: "bill_due", emoji: "🧾", label: "Bill due", color: 0xf0b232, reply: false, fields: "money", def: "a bill or invoice that must be paid by a date" },
  { id: "receipt", emoji: "🧮", label: "Receipt", color: 0xc69026, reply: false, fields: "money", def: "order confirmations and receipts for purchases" },
  { id: "delivery", emoji: "📦", label: "Delivery", color: 0x23a55a, reply: false, fields: "summary", def: "shipping and delivery updates (Amazon, UPS, FedEx, USPS)" },
  { id: "scheduling", emoji: "🗓", label: "Scheduling", color: 0x00a8fc, reply: true, fields: "summary", def: "appointments, meetings, bookings, reservations, time changes" },
  { id: "health", emoji: "🦷", label: "Health", color: 0xeb459e, reply: true, fields: "health", def: "doctor, dentist, pharmacy, insurance claims, test results" },
  { id: "infra", emoji: "🛠", label: "Infra", color: 0x949ba4, reply: false, fields: "summary", def: "service maintenance, outages, billing of dev infrastructure (RemoteVPS, PlanetScale, Cloudflare, hosting)" },
  { id: "personal", emoji: "👥", label: "Personal", color: 0x9b84ee, reply: true, fields: "summary", def: "a real person writing to him personally (friends, family, neighbours)" },
  { id: "other", emoji: "📰", label: "Other", color: 0x80848e, reply: true, fields: "summary", def: "anything useful that fits no bucket above" },
  { id: "noise", emoji: "🗑", label: "Noise", color: 0x4e5058, reply: false, fields: "summary", def: "marketing, newsletters, promotions, real-estate listings, surveys" },
  { id: "unsorted", emoji: "❔", label: "Unsorted", color: 0x4e5058, reply: false, fields: "summary", def: "" },
];

export const BUCKET_BY_ID: ReadonlyMap<string, Bucket> = new Map(BUCKETS.map((b) => [b.id, b]));
/** Buckets the model may return (unsorted is set by the job only). */
export const MODEL_BUCKETS: readonly string[] = BUCKETS.filter((b) => b.id !== "unsorted").map((b) => b.id);

export function bucket(id: string): Bucket {
  return BUCKET_BY_ID.get(id) ?? BUCKET_BY_ID.get("other")!;
}

export interface RuleInput {
  subject: string;
  snippet: string;
  fromAddr: string;
  fromDomain: string;
  hasUnsubscribe: boolean;
  hasCalendarPart: boolean;
}

export interface RuleCfg {
  noiseSenders: string[];
  secretSenders: string[];
}

export type RuleOutcome = { drop: "secret" | "invite" | "noise" } | { bucket: string } | null;

function inList(addr: string, domain: string, list: string[]): boolean {
  const a = addr.toLowerCase();
  const d = domain.toLowerCase();
  return list.some((s) => a === s || d === s || d.endsWith(`.${s}`));
}

export function ruleFor(m: RuleInput, cfg: RuleCfg): RuleOutcome {
  if (isSecretMail(m.subject, m.snippet, m.fromDomain, cfg.secretSenders)) return { drop: "secret" };
  if (m.hasCalendarPart) return { drop: "invite" };
  if (m.hasUnsubscribe && inList(m.fromAddr, m.fromDomain, cfg.noiseSenders)) return { drop: "noise" };
  const d = m.fromDomain.toLowerCase();
  if (d === "github.com" || d.endsWith(".github.com") || d === "gitlab.com") return { bucket: "github" };
  return null;
}

/** The model's "noise" drops mail only when the mail also has a List-Unsubscribe header (design v2, finding #12). */
export function modelNoiseDrops(hasUnsubscribe: boolean): boolean {
  return hasUnsubscribe;
}

export function isNoReply(addr: string): boolean {
  return /^(?:no-?reply|do-?not-?reply|donotreply|notifications?|mailer-daemon|bounce[s]?)[+@]/i.test(addr);
}
