import { createLogger, type Logger } from "../log";
import type { DiscordRest } from "./rest";

const DEFAULT_INTERVAL_MS = 8000;

const defaultLog = createLogger("discord");

export function startTypingTicker(
  rest: DiscordRest,
  channelId: string,
  intervalMs: number = DEFAULT_INTERVAL_MS,
  logger: Logger = defaultLog,
): () => void {
  const fire = (): void => {
    rest.triggerTyping(channelId).catch((err: unknown) => logger.warn(`typing failed for channel ${channelId}`, err));
  };

  fire();
  const timer = setInterval(fire, intervalMs);
  return () => clearInterval(timer);
}
