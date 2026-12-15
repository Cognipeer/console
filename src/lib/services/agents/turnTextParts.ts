/**
 * The words of a running turn, cut into the parts its event log keeps.
 *
 * A turn streams its text as live deltas, which are gone once they were sent.
 * Someone who joins the turn later (a phone that was locked, a reloaded page, a
 * client on another node) would see its tool calls and none of the words between
 * them. So what was streamed is stored as well: before the turn writes any other
 * event (the words then stand where they were said), and while it keeps writing,
 * every {@link PART_INTERVAL_MS}. A short answer without a tool call stores no
 * part: `agent.message` carries it when the turn ends.
 *
 * Places are counted in characters (UTF-16 units) from the start of the turn:
 * `add` returns the place of the chunk it was given, a part names its `end`.
 */

import { SESSION_EVENT_MAX_STRING_CHARS } from './sessionEvents';

/** Streamed text waits at most this long to be stored. */
export const PART_INTERVAL_MS = 3_000;

export interface TurnTextPart {
  text: string;
  /** Where the part ends in the turn's text. It starts at `end - text.length`. */
  end: number;
  [key: string]: unknown;
}

export interface TurnTextParts {
  /** Takes a streamed chunk and returns its place in the turn's text. */
  add(text: string): number;
  /** Stores what is not stored yet. */
  flush(): void;
  /** Stops the clock and forgets what is not stored. */
  stop(): void;
}

export function createTurnTextParts(
  store: (part: TurnTextPart) => void,
  intervalMs: number = PART_INTERVAL_MS,
): TurnTextParts {
  let open = '';
  let end = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const clear = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };

  /** Stores the first `length` characters of what is open (one fewer where that would split a character in two). */
  const storeFirst = (length: number) => {
    const last = open.charCodeAt(length - 1);
    const splits = length < open.length && length > 1 && last >= 0xd800 && last <= 0xdbff;
    const text = open.slice(0, splits ? length - 1 : length);
    open = open.slice(text.length);
    store({ text, end: end - open.length });
  };

  const flush = () => {
    clear();
    while (open) storeFirst(Math.min(open.length, SESSION_EVENT_MAX_STRING_CHARS));
  };

  return {
    add(text) {
      const offset = end;
      open += text;
      end += text.length;
      while (open.length > SESSION_EVENT_MAX_STRING_CHARS) storeFirst(SESSION_EVENT_MAX_STRING_CHARS);
      if (open && !timer) {
        timer = setTimeout(flush, intervalMs);
        timer.unref?.();
      }
      return offset;
    },
    flush,
    stop() {
      clear();
      open = '';
    },
  };
}
