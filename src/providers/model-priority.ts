/**
 * Single source of truth loader for active model priority and fallback selectors (`config/model-priority.json`).
 * Mirrors `scripts/fm_model_priority.py` so TS and Python never drift on active model IDs (P1-3).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

export interface ModelPriorityConfig {
  readonly defaultNeonModel: string;
  readonly anthropicFallback: string;
  readonly fableModel: string;
  readonly unifiedPriority: readonly string[];
  readonly antigravityPinned: readonly string[];
}

export const MODEL_PRIORITY_PATH = join(import.meta.dir, "..", "..", "config", "model-priority.json");

const parsed = JSON.parse(readFileSync(MODEL_PRIORITY_PATH, "utf8")) as ModelPriorityConfig;

export const MODEL_PRIORITY: ModelPriorityConfig = parsed;
export const DEFAULT_NEON_MODEL: string = parsed.defaultNeonModel;
export const ANTHROPIC_FALLBACK_MODEL: string = parsed.anthropicFallback;
export const FABLE_MODEL_ID: string = parsed.fableModel;
export const UNIFIED_MODEL_PRIORITY: readonly string[] = Object.freeze([...parsed.unifiedPriority]);
export const ANTIGRAVITY_PINNED_MODELS: readonly string[] = Object.freeze([...parsed.antigravityPinned]);
