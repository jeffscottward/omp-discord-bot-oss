/**
 * Card bot-board-redraw-minute-stall: long background work gives the event loop back between its steps, so a button tap
 * never waits for a whole redraw (Discord drops a tap after 3 s). An `await` on a value that is ready goes on in the
 * same turn; only a real turn lets the bot read its network data.
 */
let line: Promise<void> = Promise.resolve();

/**
 * Resolves in a new turn of the event loop. All callers wait in one line and each one gets its own turn, so the steps of
 * two boards that redraw at the same time never add up to one long hold.
 */
export function nextTurn(): Promise<void> {
  line = line.then(() => {
    const { promise, resolve } = Promise.withResolvers<void>();
    setImmediate(resolve);
    return promise;
  });
  return line;
}
