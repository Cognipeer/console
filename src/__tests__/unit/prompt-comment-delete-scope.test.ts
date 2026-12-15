/**
 * A prompt comment is deleted only inside its own project and prompt, and (unless the caller moderates)
 * only by its author.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { SQLiteProvider } from '@/lib/database/sqlite.provider';

let tmpDir = '';
let db: SQLiteProvider;

beforeAll(async () => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'cognipeer-prompt-comments-'));
  db = new SQLiteProvider(tmpDir, 'prompt_comments_main');
  await db.connect();
  await db.switchToTenant('prompt_comments_tenant');
});

afterAll(async () => {
  await db.disconnect();
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

async function comment(projectId: string, promptId: string, createdBy: string) {
  const c = await db.createPromptComment({ tenantId: 't1', projectId, promptId, content: 'x', createdBy });
  return String(c._id);
}

describe('deletePromptComment scope', () => {
  it('refuses a comment of another project or another prompt', async () => {
    const id = await comment('p1', 'prompt-1', 'u1');
    expect(await db.deletePromptComment(id, { projectId: 'p2', promptId: 'prompt-1' })).toBe(false);
    expect(await db.deletePromptComment(id, { projectId: 'p1', promptId: 'prompt-2' })).toBe(false);
    expect(await db.deletePromptComment(id, { projectId: 'p1', promptId: 'prompt-1' })).toBe(true);
  });

  it('lets only the author delete when an author is required', async () => {
    const id = await comment('p1', 'prompt-1', 'u1');
    expect(await db.deletePromptComment(id, { projectId: 'p1', promptId: 'prompt-1', createdBy: 'u2' })).toBe(false);
    expect(await db.deletePromptComment(id, { projectId: 'p1', promptId: 'prompt-1', createdBy: 'u1' })).toBe(true);
  });
});
