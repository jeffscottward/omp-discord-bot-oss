/** A fake tap on an approval message. `expired` fails the tap answers in the way discord.js does. */
export interface PressCall { kind: string; arg?: unknown }

export function fakePress(customId: string, o: { content?: string; expired?: boolean; hang?: boolean; noReply?: boolean; editFails?: boolean; archived?: boolean } = {}) {
  const calls: PressCall[] = [];
  let acked = false;
  let archived = o.archived ?? false;
  const i = {
    customId,
    user: { id: "u" },
    createdTimestamp: Date.now(),
    message: {
      content: o.content ?? "🔐 Approval needed",
      channel: { setArchived: async (on: boolean) => { calls.push({ kind: "setArchived", arg: on }); archived = on; } },
      edit: async (arg: unknown) => {
        calls.push({ kind: "message.edit", arg });
        if (o.editFails) throw new Error("Service Unavailable");
        if (archived) throw Object.assign(new Error("Thread is archived"), { code: 50083 });
      },
      reply: async (arg: unknown) => {
        if (o.noReply) throw new Error("Missing Permissions");
        calls.push({ kind: "message.reply", arg });
        archived = false; // a post opens an archived thread
      },
    },
    reply: async (arg: unknown) => void calls.push({ kind: "reply", arg }),
    deferUpdate: async () => {
      calls.push({ kind: "deferUpdate" });
      if (o.hang) await new Promise(() => {});
      if (o.expired) throw Object.assign(new Error("Unknown interaction"), { code: 10062 });
      acked = true;
    },
    followUp: async (arg: unknown) => {
      if (!acked) throw new Error("The reply to this interaction has not been sent or deferred.");
      calls.push({ kind: "followUp", arg });
    },
  };
  return { i, calls };
}
