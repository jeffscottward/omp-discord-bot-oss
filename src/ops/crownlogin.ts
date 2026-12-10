// Public OSS stub: optional private newsletter login helper is omitted from the public build.
import type { ButtonInteraction, ModalSubmitInteraction, SendableChannels } from "discord.js";

export const CROWN_PREFIX = "optlogin:";

export async function hoursLeft(): Promise<number | null> {
  return null;
}

export class CrownLogin {
  constructor(
    _channel: () => Promise<SendableChannels | null>,
    _allowed: (userId: string) => boolean,
    _log: (m: string) => void,
  ) {}

  async tick(): Promise<void> {}
  async onButton(_i: ButtonInteraction): Promise<void> {}
  async onModal(_i: ModalSubmitInteraction): Promise<void> {}
}
