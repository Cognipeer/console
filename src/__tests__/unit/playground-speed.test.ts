import { describe, expect, it } from 'vitest';
import {
  approxTokens,
  createSpeedMeter,
  formatSpeedReading,
  formatTokensPerSecond,
  readCompletionTokens,
  tokensPerSecond,
  type SpeedReading,
} from '@/components/playground/playgroundSpeed';

describe('playground generation speed', () => {
  it('divides tokens by elapsed time, and has no reading without either', () => {
    expect(tokensPerSecond(100, 2000)).toBe(50);
    expect(tokensPerSecond(0, 2000)).toBeNull();
    expect(tokensPerSecond(10, 0)).toBeNull();
    expect(formatTokensPerSecond(19.94)).toBe('19.9 tok/s');
    expect(formatSpeedReading({ tokens: 124, tps: 19.94, exact: false })).toBe('~124 tokens · 19.9 tok/s');
    expect(formatSpeedReading({ tokens: 616, tps: null, exact: true })).toBe('616 tokens');
  });

  it('reads the real count from the usage frame only when it is a positive number', () => {
    expect(readCompletionTokens({ completion_tokens: 616 })).toBe(616);
    expect(readCompletionTokens({ completion_tokens: 'x' })).toBe(0);
    expect(readCompletionTokens(undefined)).toBe(0);
    expect(approxTokens('abcdefgh')).toBe(2);
  });

  it('starts the clock at the first token and updates at most once per interval', () => {
    let t = 1000;
    const seen: SpeedReading[] = [];
    const meter = createSpeedMeter((v) => seen.push(v), () => t, 250);

    meter.tick('abcd'); // first token: starts the clock, no reading yet
    expect(seen).toEqual([]);
    t = 1100;
    meter.tick('abcdabcdabcdabcd'); // 100 ms after the first token: still inside the interval of the first emit
    expect(seen).toHaveLength(0);
    t = 1500;
    meter.tick('a'.repeat(400)); // 100 tokens in 500 ms
    expect(seen).toEqual([{ tokens: 100, tps: 200, exact: false }]);
    t = 1600;
    meter.tick('a'.repeat(800));
    expect(seen).toHaveLength(1); // throttled

    t = 2000;
    const done = meter.finish('', 616); // the usage frame's count, 616 tokens in 1000 ms
    expect(done.exact).toBe(true);
    expect(done.tps).toBeCloseTo(616, 5);
    expect(meter.finish('a'.repeat(400)).exact).toBe(false); // no usage frame: estimated
  });

  it('has no final reading when no token ever arrived', () => {
    expect(createSpeedMeter(() => {}, () => 5).finish('abcd').tps).toBeNull();
  });
});
