"""Single source of truth loader for active model priority and fallback selectors (`config/model-priority.json`).

Mirrors `src/providers/model-priority.ts` so Python and TS never drift on active model IDs (P1-3).
Keep non-executable (0644) so kit/install.sh and bot-install do not link it into ~/.local/bin.
"""
import json
import os

HERE = os.path.dirname(os.path.realpath(__file__))
CONFIG_PATH = os.path.join(HERE, "..", "config", "model-priority.json")

_DEFAULTS = {
    # Owner 2026-12-23 (card boat-antigravity-accounts-unknown-model): Claude Opus 5.6 is the global default;
    # Google withdrew Gemini 4 Neon from the Antigravity accounts on 2026-12-20.
    "defaultNeonModel": "anthropic/claude-opus-5-6",
    "anthropicFallback": "anthropic/claude-opus-5-5",
    "fableModel": "anthropic/claude-fable-5-2",
    "unifiedPriority": [
        "anthropic/claude-opus-5-6",
        "anthropic/claude-opus-5-5",
    ],
    "antigravityPinned": [
        "antigravity-cli/gemini-4-neon",
        "antigravity-cli/claude-opus-5-5",
        "antigravity-cli/gemini-4-hydrogen",
        "inkling/inkling-2-mini",
    ],
}


def load_model_priority(path=CONFIG_PATH):
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
        if isinstance(data, dict):
            return {**_DEFAULTS, **data}
    except OSError:
        pass
    return dict(_DEFAULTS)


MODEL_PRIORITY = load_model_priority()
DEFAULT_NEON_MODEL = str(MODEL_PRIORITY["defaultNeonModel"])
ANTHROPIC_FALLBACK_MODEL = str(MODEL_PRIORITY["anthropicFallback"])
FABLE_MODEL = str(MODEL_PRIORITY["fableModel"])
UNIFIED_MODEL_PRIORITY = tuple(MODEL_PRIORITY["unifiedPriority"])
ANTIGRAVITY_PINNED_MODELS = tuple(MODEL_PRIORITY["antigravityPinned"])
