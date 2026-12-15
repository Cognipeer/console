import { describe, expect, it } from 'vitest';
import { describeCreditEntry, utcMonth, type CreditLedgerEntry } from '@/components/usage/creditsApi';
import { platformCreditsText, readPlatformModelCredits } from '@/lib/shared/platformCredits';
import { redeemErrorCode } from '@/components/usage/UsageCreditsTab';
import { ApiError } from '@/lib/api/client';

/** Echoes the key and its values, so the assertions read the structure, not a language. */
const t = (key: string, values?: Record<string, string | number>) =>
  values ? `${key}(${Object.entries(values).map(([k, v]) => `${k}=${v}`).join(',')})` : key;
const n = (value: number) => String(value);

function entry(overrides: Partial<CreditLedgerEntry>): CreditLedgerEntry {
  return { id: 'e1', at: '2026-11-09T10:00:00.000Z', kind: 'charge', credits: -2, ...overrides };
}

describe('describeCreditEntry', () => {
  it('describes a chat charge with its model, tokens, cached tokens and agent', () => {
    const text = describeCreditEntry(
      entry({
        model: 'platform.model-a',
        modelLabel: 'Model A',
        details: { service: 'chat', inputTokens: 40_000, cachedInputTokens: 30_000, outputTokens: 900, agentKey: 'support-bot' },
      }),
      t,
      n,
    );
    expect(text).toBe(
      'Model A · credits.describe.tokens(input=40000,output=900) · credits.describe.cached(cached=30000) · credits.describe.agent(agent=support-bot)',
    );
  });

  it('names the size tier of a chat charge under the per-call rule', () => {
    const text = describeCreditEntry(
      entry({ model: 'platform.model-a', details: { service: 'chat', tier: 'l', inputTokens: 2000, outputTokens: 10 } }),
      t,
      n,
    );
    expect(text).toBe('platform.model-a · credits.describe.tier(tier=l) · credits.describe.tokens(input=2000,output=10)');
  });

  it('says when a chat charge was the call minimum', () => {
    const text = describeCreditEntry(
      entry({ model: 'platform.model-a', details: { service: 'chat', inputTokens: 10, outputTokens: 5, minimumApplied: true } }),
      t,
      n,
    );
    expect(text).toBe('platform.model-a · credits.describe.tokens(input=10,output=5) · credits.describe.minimum');
  });

  it('marks estimated counts and falls back to the model key without a label', () => {
    const text = describeCreditEntry(
      entry({ model: 'platform.embed', details: { service: 'embedding', inputTokens: 1200, estimated: true, source: 'rag' } }),
      t,
      n,
    );
    expect(text).toBe('platform.embed · credits.describe.embeddingTokens(input=1200) · credits.describe.estimated · credits.describe.source(source=rag)');
  });

  it('describes a speech-to-text charge by the seconds of audio', () => {
    const text = describeCreditEntry(
      entry({ model: 'cognipeer.transcribe', modelLabel: 'Transcribe', details: { service: 'stt', audioSeconds: 61 } }),
      t,
      n,
    );
    expect(text).toBe('Transcribe · credits.describe.audioSeconds(seconds=61)');
  });

  it('describes a text-to-speech charge by the characters spoken', () => {
    const text = describeCreditEntry(
      entry({ model: 'cognipeer.speak', modelLabel: 'Speak', details: { service: 'tts', characters: 1234 } }),
      t,
      n,
    );
    expect(text).toBe('Speak · credits.describe.characters(characters=1234)');
  });

  it('describes an OCR charge by the pages read', () => {
    const text = describeCreditEntry(
      entry({ model: 'cognipeer.read', modelLabel: 'Read', details: { service: 'ocr', pages: 12, estimated: true } }),
      t,
      n,
    );
    expect(text).toBe('Read · credits.describe.pages(pages=12) · credits.describe.estimated');
  });

  it('describes a search by its units', () => {
    expect(describeCreditEntry(entry({ model: 'search', details: { service: 'search', units: 2 } }), t, n)).toBe(
      'credits.describe.search(count=2)',
    );
  });

  it('describes grants, redemptions and expiries without details', () => {
    expect(describeCreditEntry(entry({ kind: 'monthly_grant', credits: 1000 }), t, n)).toBe('credits.describe.monthlyGrant');
    expect(describeCreditEntry(entry({ kind: 'redeem', credits: 500 }), t, n)).toBe('credits.describe.redeem');
    expect(describeCreditEntry(entry({ kind: 'expire', credits: -10 }), t, n)).toBe('credits.describe.expire');
  });

  it('keeps model and note for a charge written before details existed', () => {
    expect(describeCreditEntry(entry({ model: 'platform.model-a', note: 'chat tier=standard in=10 out=5' }), t, n)).toBe(
      'platform.model-a · chat tier=standard in=10 out=5',
    );
  });
});

describe('platformCreditsText', () => {
  it('shows token rates, credits per call (the per-call rule) and credits per 1M tokens', () => {
    expect(platformCreditsText({ inputPer1K: 1, cachedInputPer1K: 0.05, outputPer1K: 4, minimumPerCall: 2 }, t, n)).toBe(
      'platform.creditsInputPer1KOne(count=1) · platform.creditsCachedPer1K(count=0.05) · platform.creditsOutputPer1K(count=4) · platform.creditsMinimum(count=2)',
    );
    expect(platformCreditsText({ perCall: 2 }, t, n)).toBe('platform.creditsPerCall(count=2)');
    expect(platformCreditsText({ perCall: 1 }, t, n)).toBe('platform.creditsPerCallOne(count=1)');
    expect(platformCreditsText({ perMillionTokens: 3 }, t, n)).toBe('platform.creditsPerMillion(count=3)');
    expect(platformCreditsText(undefined, t, n)).toBeUndefined();
  });

  it('reads only the known fields of a record, perCall included', () => {
    expect(readPlatformModelCredits({ perCall: 2, tierMultiplier: 3 })).toEqual({ perCall: 2 });
    expect(readPlatformModelCredits({ perCall: 0 })).toBeUndefined();
  });

  it('shows a speech-to-text model\'s credits per minute of audio and its call minimum', () => {
    const credits = readPlatformModelCredits({ perMinute: 3, minimumPerCall: 1 });
    expect(credits).toEqual({ perMinute: 3, minimumPerCall: 1 });
    expect(platformCreditsText(credits, t, n)).toBe('platform.creditsPerMinute(count=3) · platform.creditsMinimum(count=1)');
    expect(platformCreditsText({ perMinute: 1 }, t, n)).toBe('platform.creditsPerMinuteOne(count=1)');
  });

  it('shows a text-to-speech model\'s credits per 1K characters and its call minimum', () => {
    const credits = readPlatformModelCredits({ per1KCharacters: 7.5, minimumPerCall: 1 });
    expect(credits).toEqual({ per1KCharacters: 7.5, minimumPerCall: 1 });
    expect(platformCreditsText(credits, t, n)).toBe('platform.creditsPer1KCharacters(count=7.5) · platform.creditsMinimum(count=1)');
    expect(platformCreditsText({ per1KCharacters: 1 }, t, n)).toBe('platform.creditsPer1KCharactersOne(count=1)');
  });

  it('shows an OCR model\'s credits per page and its call minimum', () => {
    const credits = readPlatformModelCredits({ perPage: 0.75, minimumPerCall: 1 });
    expect(credits).toEqual({ perPage: 0.75, minimumPerCall: 1 });
    expect(platformCreditsText(credits, t, n)).toBe('platform.creditsPerPage(count=0.75) · platform.creditsMinimum(count=1)');
    expect(platformCreditsText({ perPage: 1 }, t, n)).toBe('platform.creditsPerPageOne(count=1)');
  });
});

describe('utcMonth', () => {
  it('formats the UTC month and steps back across a year', () => {
    const date = new Date('2026-01-15T12:00:00Z');
    expect(utcMonth(date)).toBe('2026-01');
    expect(utcMonth(date, 1)).toBe('2025-12');
  });
});

describe('redeemErrorCode', () => {
  it('names a voided code instead of the generic failure', () => {
    expect(redeemErrorCode(new ApiError('void', 409, { code: 'code_void' }))).toBe('code_void');
    expect(redeemErrorCode(new ApiError('odd', 409, { code: 'something_else' }))).toBe('unknown');
  });
});
