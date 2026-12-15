/**
 * Generation speed shown while a playground answer streams.
 * The clock starts at the first token: the wait for it (queue, relay hop, model load) is not speed.
 */

/** Rough estimate: ~4 chars/token. Used until the gateway's usage frame says the real count. */
export function approxTokens(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.round(text.length / 4));
}

/** The answer's real token count from a stream's usage frame; 0 when the frame is missing. */
export function readCompletionTokens(usage: unknown): number {
  if (!usage || typeof usage !== 'object') return 0;
  const value = Number((usage as Record<string, unknown>).completion_tokens);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

/** Tokens per second, or null while there is nothing to divide (no elapsed time, no tokens). */
export function tokensPerSecond(tokens: number, ms: number): number | null {
  if (!(tokens > 0) || !(ms > 0)) return null;
  return (tokens * 1000) / ms;
}

export function formatTokensPerSecond(tps: number): string {
  return `${tps.toFixed(1)} tok/s`;
}

/** What the badge shows: how many tokens so far and how fast. */
export interface SpeedReading {
  tokens: number;
  /** Null until there is elapsed time to divide by. */
  tps: number | null;
  /** True when `tokens` came from the usage frame, false when estimated from the text. */
  exact: boolean;
}

/** "~124 tokens · 19.9 tok/s" — the `~` marks an estimate. */
export function formatSpeedReading(r: SpeedReading): string {
  const count = `${r.exact ? '' : '~'}${r.tokens} tokens`;
  return r.tps === null ? count : `${count} · ${formatTokensPerSecond(r.tps)}`;
}

/** Updates a live reading at most every `intervalMs`, so a fast stream does not re-render per token. */
export function createSpeedMeter(
  onSpeed: (reading: SpeedReading) => void,
  now: () => number = () => performance.now(),
  intervalMs = 250,
) {
  let firstTokenAt = 0;
  let lastEmitAt = 0;
  return {
    /** Call on every streamed delta with the text generated so far. */
    tick(generatedText: string) {
      const t = now();
      if (!firstTokenAt) {
        firstTokenAt = t;
        lastEmitAt = t;
        return;
      }
      if (t - lastEmitAt < intervalMs) return;
      lastEmitAt = t;
      const tokens = approxTokens(generatedText);
      onSpeed({ tokens, tps: tokensPerSecond(tokens, t - firstTokenAt), exact: false });
    },
    /** Final reading from the text, or from the usage frame's real count when it gave one. */
    finish(generatedText: string, realTokens = 0): SpeedReading {
      const tokens = realTokens || approxTokens(generatedText);
      return {
        tokens,
        tps: firstTokenAt ? tokensPerSecond(tokens, now() - firstTokenAt) : null,
        exact: realTokens > 0,
      };
    },
  };
}
