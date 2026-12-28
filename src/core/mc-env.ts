/**
 * Old environment names (card chief-internal-rename): moves FM_X to MC_X and FIRSTMATE_X to CHIEF_X, in any position
 * (OMP_FM_ITEMS). Same rules as scripts/mc_env.py: when both are set the old name wins, because it was set later.
 * Import this module first in an entry point: other modules read the environment when they load.
 */
const WORDS: readonly [RegExp, string][] = [[/(?<=_|^)FM(?=_|$)/g, "MC"], [/(?<=_|^)FIRSTMATE(?=_|$)/g, "CHIEF"]]; // old-name-ok: map

/** The environment name after the rename. */
export function newEnvName(key: string): string {
  return WORDS.reduce((k, [old, now]) => k.replace(old, now), key);
}

export function adoptOldEnv(env: NodeJS.ProcessEnv): void {
  for (const key of Object.keys(env)) {
    const now = newEnvName(key);
    if (now === key) continue;
    env[now] = env[key];
    delete env[key];
  }
}

adoptOldEnv(process.env);
