/**
 * Is a real Chromium available to run browser integration tests against?
 *
 * The browser suites are integration tests on purpose — the defects they
 * exist to catch (a Playwright option that is silently ignored, a locator
 * that resolves to nothing, a recorded target that stops working on the next
 * page load) all pass a mocked test and fail in production. That means they
 * need a browser binary, which CI installs explicitly and a developer's
 * checkout may not have.
 *
 * Missing browsers SKIP rather than fail: a developer who has not run
 * `npx playwright install chromium` should see a clear skip, not 34 red
 * tests that say nothing about their change. CI installs the binary, so the
 * coverage is real where it counts.
 */

import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';

type BrowserName = 'chromium' | 'firefox';

const cached: Partial<Record<BrowserName, boolean>> = {};

function browserAvailable(name: BrowserName, label: string): boolean {
  const known = cached[name];
  if (known !== undefined) return known;

  let available = false;
  try {
    // Resolved lazily and synchronously: this is called in a `describe.skipIf`
    // predicate, which runs during collection and cannot await. `playwright`
    // is a CommonJS package, so a created require is the honest way in.
    const require = createRequire(import.meta.url);
    const launchers = require('playwright') as Record<BrowserName, { executablePath(): string }>;
    // `executablePath()` names the browser Playwright would launch and throws
    // when the download is missing — more accurate than probing the cache
    // directory ourselves.
    const executable = launchers[name].executablePath();
    available = Boolean(executable) && existsSync(executable);
  } catch {
    available = false;
  }
  cached[name] = available;

  if (!available) {
    console.warn(
      `[browser tests] Skipped: no ${label} available. Run \`npx playwright install ${name}\` to run them.`,
    );
  }
  return available;
}

export function chromiumAvailable(): boolean {
  return browserAvailable('chromium', 'Chromium');
}

/**
 * Is a real Firefox available? CI installs only Chromium: the Firefox suites
 * cover what Firefox alone does (a behaviour Chromium does not have) and run
 * where a developer installed it (`npx playwright install firefox`).
 */
export function firefoxAvailable(): boolean {
  return browserAvailable('firefox', 'Firefox');
}
