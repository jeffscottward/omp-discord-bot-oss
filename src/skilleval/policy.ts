/**
 * Subscription-lane provider allowlist and maker-first cross-model enforcement.
 * Reuses `src/core/model-resolver.ts` so proxy transports (e.g. `antigravity-cli/claude-opus-5-5`)
 * classify by underlying model maker rather than transport name.
 */
import {
  canonicalMakerOf,
  isPooledProvider,
  parseModelSpec,
  type CanonicalMaker,
} from "../core/model-resolver.ts";

export interface ModelPolicyOptions {
  allowPaidProvider?: boolean;
}

export interface CrossModelOptions extends ModelPolicyOptions {
  allowSameFamily?: boolean;
}

export interface CrossModelValidation {
  subjectFamily: CanonicalMaker;
  graderFamily: CanonicalMaker;
  sameFamilyOverride: boolean;
}

/** Resolve canonical model family (maker-first, stripping `:thinking` suffixes). Returns `"unknown"` when unrecognized. */
export function detectModelFamily(modelSelector: string): CanonicalMaker | "unknown" {
  const trimmed = modelSelector.trim();
  if (!trimmed) return "unknown";
  return canonicalMakerOf(trimmed) ?? "unknown";
}

/** Validate a single `provider/model` selector against the subscription-lane allowlist. */
export function validateModelPolicy(
  modelSelector: string,
  role: "subject" | "grader" | "proposer",
  opts: ModelPolicyOptions = {},
): { provider: string; model: string; family: CanonicalMaker } {
  const parsed = parseModelSpec(modelSelector);
  if (!parsed || !parsed.provider || !parsed.modelId) {
    throw new Error(
      `Invalid ${role} model "${modelSelector}": must use explicit provider/model format (e.g. antigravity-cli/gemini-4-neon).`,
    );
  }
  if (!opts.allowPaidProvider && !isPooledProvider(parsed.model)) {
    throw new Error(
      `Disallowed ${role} provider "${parsed.provider}" in "${modelSelector}": only subscription-lane providers (anthropic, antigravity-cli) are allowed unless --allow-paid-provider is set.`,
    );
  }
  const family = canonicalMakerOf(parsed.model);
  if (!family) {
    throw new Error(
      `Unrecognized ${role} model family for "${modelSelector}": cross-model enforcement fails closed on unknown makers.`,
    );
  }
  return { provider: parsed.provider.toLowerCase(), model: parsed.model, family };
}

/** Enforce subscription policy and cross-family separation between subject and grader models. */
export function validateCrossModel(
  subjectModel: string,
  graderModel: string,
  opts: CrossModelOptions = {},
): CrossModelValidation {
  const subject = validateModelPolicy(subjectModel, "subject", opts);
  const grader = validateModelPolicy(graderModel, "grader", opts);
  const sameFamily = subject.family === grader.family;
  if (sameFamily && !opts.allowSameFamily) {
    throw new Error(
      `Cross-model grading required: subject "${subjectModel}" and grader "${graderModel}" both belong to maker "${subject.family}". Choose a different model family or pass --allow-same-family.`,
    );
  }
  return {
    subjectFamily: subject.family,
    graderFamily: grader.family,
    sameFamilyOverride: sameFamily && Boolean(opts.allowSameFamily),
  };
}

/** Verify actual runtime models emitted by OMP JSON events did not silently fail over into the same family or a paid provider. */
export function verifyRuntimeCrossModel(
  actualSubjectModel: string | undefined,
  actualGraderModel: string | undefined,
  opts: { allowSameFamily?: boolean; allowPaidProvider?: boolean; requireRuntimeModels?: boolean } = {},
): { ok: boolean; error?: string } {
  if (actualSubjectModel) {
    try {
      validateModelPolicy(actualSubjectModel, "subject", {
        ...(opts.allowPaidProvider ? { allowPaidProvider: true } : {}),
      });
    } catch (e) {
      return { ok: false, error: `Runtime failover violated provider policy: ${(e as Error).message}` };
    }
  }
  if (actualGraderModel) {
    try {
      validateModelPolicy(actualGraderModel, "grader", {
        ...(opts.allowPaidProvider ? { allowPaidProvider: true } : {}),
      });
    } catch (e) {
      return { ok: false, error: `Runtime failover violated provider policy: ${(e as Error).message}` };
    }
  }

  if (!actualSubjectModel || !actualGraderModel) {
    if (opts.requireRuntimeModels && !opts.allowSameFamily) {
      return {
        ok: false,
        error: `Runtime model identity missing (subject="${actualSubjectModel ?? ""}", grader="${actualGraderModel ?? ""}"); failing closed on cross-model verification.`,
      };
    }
    return { ok: true };
  }

  const sFam = detectModelFamily(actualSubjectModel);
  const gFam = detectModelFamily(actualGraderModel);
  if (sFam === "unknown" || gFam === "unknown") {
    if (opts.allowSameFamily) return { ok: true };
    return {
      ok: false,
      error: `Runtime model family unknown (subject="${actualSubjectModel}" -> ${sFam}, grader="${actualGraderModel}" -> ${gFam}).`,
    };
  }
  if (sFam === gFam && !opts.allowSameFamily) {
    return {
      ok: false,
      error: `Runtime failover violated cross-model grading: subject "${actualSubjectModel}" and grader "${actualGraderModel}" share maker "${sFam}".`,
    };
  }
  return { ok: true };
}

/** Pick the default cross-family subscription grader for a given subject model. */
export function pickDefaultGraderModel(subjectModel: string): string {
  const family = detectModelFamily(subjectModel);
  if (family === "anthropic") return "antigravity-cli/gemini-4-neon";
  return "anthropic/claude-opus-5-5";
}
