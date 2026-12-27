// First import: every later tmpdir() call (here, in src/ and in the tests) uses this run's private temp root,
// which is removed when the run ends (test/tmproot.ts).
import "./tmproot.ts";
import { copyFileSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

// Tests use a fixed fake config (never the real ~/.config/omp-discord/config.json). Set before src/config.ts loads.
// A tmp copy: a test that saves config (overflow, stack categories) never changes the fixture in the repo.
const fixtureCopy = join(mkdtempSync(join(tmpdir(), "omp-bot-test-config-")), "config.test.json");
copyFileSync(join(import.meta.dir, "fixtures", "config.test.json"), fixtureCopy);
process.env.OMP_BOT_CONFIG = fixtureCopy;
// The stack catalog (src/stackcatalog.ts): never the real ~/.config/omp-discord/stacks.json. Tests that need one set
// their own path; this default does not exist, so the code defaults apply.
process.env.OMP_BOT_STACKS = join(tmpdir(), `omp-bot-test-stacks-${process.pid}-absent.json`);
// Voice debug capture (src/voicedebug.ts): never the live ~/.config/omp-discord/voice-debug flag, so test calls never
// write into ~/.local/state/omp-discord-bot/voice-debug or prune the owner's real captures (card bot-gate-flake).
process.env.OMP_VOICE_DEBUG_FLAG = join(tmpdir(), `omp-bot-test-voice-debug-${process.pid}-absent`);
// Bot state dir (src/config.ts STATE_DIR, incl. veniceOverlay in src/omp.ts and sessions; src/models.ts LIMITWATCH_STATE):
// keep test state inside TMP_ROOT instead of live ~/.local/share/omp-discord-bot (card bwrap-venice-overlay-test-erofs).
process.env.OMP_BOT_STATE_DIR = mkdtempSync(join(tmpdir(), "omp-bot-test-state-"));
// fm-spawn state (queue, slots.lock, spawned.jsonl; read by kit/bin/fm, fm-spawn, fm-autogrind): never the live
// ~/.local/state/fm-spawn. The live fm-tick holds slots.lock for 30-100 s at a time, so `fm destroy` in a test waited for
// it until the test timed out, and a matching card id would have been removed from the live queue
// (card unit-omp-discord-bot-oss-sync-fix).
process.env.FM_SPAWN_STATE = mkdtempSync(join(tmpdir(), "omp-bot-test-fm-spawn-"));
delete process.env.FM_DIR;
// Without this, `firstmate-tests` started by a test ran the owner's live browser suites in $REPORTS_WEB_DIR/firstmate,
// and Chrome dumped core there (card rig-desktop-neon-cleanup, docs/chrome-socket-path/plan.md).
delete process.env.REPORTS_WEB_DIR;
delete process.env.OMP_KIT_ENV; // names a kit.env file that sets the same folders
delete process.env.OMP_FM_ITEMS;

// Copytrade master switch (card copytrade-all-off): tests run with Copytrade ON whatever the rig switch says.
process.env.TEST_SWITCH_FILE ??= `${process.env.TMPDIR ?? "/tmp"}/copytrade-switch-absent-means-on`;

// Card restart-flow-queue-line: board tests never read the live restart-pending state file.
process.env.OMP_RESTART_STATE ??= "/nonexistent/omp-restart-pending.json";

// Card bot-validate-report-links-no-truncate: isolate local /reports/ validation from host ~/Documents/reports/web.
process.env.OMP_LINKVALIDATE_REPORTS_ROOT ??= join(tmpdir(), `omp-bot-test-reports-web-${process.pid}-absent`);

// Dynamic import after process.env setup prevents ESM hoisting from loading any src/ module before isolation runs.
const { seedSecretValuesForTests } = await import("../src/security/secrets.ts");

// Suite-wide: outbound tests must not depend on secret files in the real home directory.
seedSecretValuesForTests([]);
