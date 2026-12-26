// Which channels have an open tracker item? The one matcher (src/channels/cleanup.ts matchTrackerItems) for
// scripts/purge-archive.py, which holds every channel this command does not clearly release.
//   stdin:  {"tracker": "<items.json>", "channels": [{"id", "name", "paneId"?, "tabId"?, "threadIds"?, "texts"?}]}
//   stdout: {"<channel id>": "<open cards>" | null}   (null = no open item). Any problem exits non-zero.
import { describeOpenCards, matchTrackerItems } from "../src/channels/cleanup.ts";
import { readTracker } from "../src/channels/openitem.ts";

type Row = { id: string; name: string; paneId?: string; tabId?: string; threadIds?: string[]; texts?: string[] };
const input = (await Bun.stdin.json()) as { tracker: string; channels: Row[] };
const items = readTracker(input.tracker);
const out: Record<string, string | null> = {};
for (const c of input.channels) {
  const m = matchTrackerItems(items, { slug: c.name, channelId: c.id, paneId: c.paneId, tabId: c.tabId, threadIds: c.threadIds, texts: c.texts });
  out[c.id] = m.anyOpen ? describeOpenCards(m.matched) : null;
}
console.log(JSON.stringify(out));
