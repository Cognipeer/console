/**
 * Session files — the parts that need no database: the settings and their
 * defaults, the inline / paged decision and its boundary, paging, the transcript
 * marker, the Responses `input_file` / `input_image` parsing, the config checks,
 * the approval exemption, and the upload service's quota handling (the object
 * store and the quota guard are faked).
 */

import { randomBytes } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  downloads: new Map<string, string>(),
  db: {
    switchToTenant: vi.fn(),
    listFileRecordsByConversation: vi.fn(),
    countFileRecords: vi.fn(),
    sumFileRecordBytes: vi.fn(),
    findFileBucketByKey: vi.fn(),
    findProviderByKey: vi.fn(),
    deleteFileRecord: vi.fn(),
    findFileRecordById: vi.fn(),
  },
  uploadFile: vi.fn(),
  replaceFileContent: vi.fn(),
  deleteFile: vi.fn(),
  warn: vi.fn(),
  perRequest: vi.fn(),
  rate: vi.fn(),
  resource: vi.fn(),
}));

vi.mock('@/lib/database', () => ({
  getDatabase: vi.fn(async () => hoisted.db),
  runWithTenantScope: vi.fn(async (_n: string, fn: (d: unknown) => unknown) => fn(hoisted.db)),
}));
vi.mock('@/lib/core/logger', () => ({
  createLogger: () => ({ info: vi.fn(), debug: vi.fn(), error: vi.fn(), warn: hoisted.warn }),
}));
vi.mock('@/lib/services/files', () => ({
  uploadFile: hoisted.uploadFile,
  replaceFileContent: hoisted.replaceFileContent,
  deleteFile: hoisted.deleteFile,
  generateFileRelativeKey: (name: string) => `${name.replace(/\.[^.]+$/, '')}-1700000000000-abcd1234${name.includes('.') ? `.${name.split('.').pop()}` : ''}`,
  downloadFile: vi.fn(async (_db: string, _t: string, _p: string, _bucket: string, key: string, options?: { variant?: string }) => {
    const text = hoisted.downloads.get(`${key}${options?.variant === 'markdown' ? ':md' : ''}`);
    if (text === undefined) throw new Error('File record not found.');
    return { data: Buffer.from(text, 'utf8') };
  }),
}));
vi.mock('@/lib/quota/quotaGuard', () => ({
  checkPerRequestLimits: hoisted.perRequest,
  checkRateLimit: hoisted.rate,
  checkResourceQuota: hoisted.resource,
}));

import type { IFileRecord } from '@/lib/database';
import {
  ATTACHMENT_BLOCK_MARKER,
  assembleTurnAttachments,
  attachmentsAvailability,
  appendAgentOutputFile,
  cleanupExpiredSessionFiles,
  buildUserTurnContent,
  conversationFileFacts,
  contentDispositionHeader,
  createSessionImageSource,
  estimateBase64Size,
  estimateTokens,
  findUnsentSessionFiles,
  isImageMime,
  isMimeAllowed,
  pageCount,
  pageText,
  readFileText,
  readSessionImage,
  resolveAttachmentsConfig,
  resolveSessionFilesBucket,
  resolveUploadMimeType,
  saveAgentOutputFile,
  sessionFileDisposition,
  stripAttachmentBlock,
  toSessionFileView,
  uploadSessionFile,
  agentTakesAttachments,
  SESSION_FILES_DEFAULTS,
} from '@/lib/services/agents/sessionFiles';
import { fileTooLargeMessage, maxUploadBytes, normalizeAttachmentsFolder } from '@/lib/services/agents/sessionFilesConfig';
import { sessionFileObjectKey } from '@/lib/services/agents/sessionFilesBucket';
import { InputContentPartError, extractResponseUserInput, namedFileIds } from '@/lib/services/agents/responseInputFiles';
import { isReadOnlyTool, HITL_READ_ONLY_TOOLS } from '@/lib/services/agents/agentHumanInTheLoop';
import { decodeStoredState, serializeForStorage, MAX_STATE_BYTES } from '@/lib/services/agents/agentTurnState';
import { validateAgentConfigShape } from '@/lib/services/agents/agentConfigValidation';
import { AgentAttachmentError, classifyAgentRunError } from '@/lib/services/agents/agentErrors';

const scope = { tenantDbName: 'tenant_x', tenantId: 't1', projectId: 'p1' };

function fileRecord(id: string, overrides: Partial<IFileRecord> = {}): IFileRecord {
  return {
    _id: id, tenantId: 't1', projectId: 'p1', providerKey: 'local', bucketKey: 'docs', key: id,
    name: `${id}.txt`, size: 10, contentType: 'text/plain', markdownStatus: 'succeeded', markdownKey: `${id}.md`,
    purpose: 'conversation', conversationId: 'c1', createdBy: 'u1', ...overrides,
  };
}

describe('the settings and their defaults', () => {
  it('an agent with no attachments config gets the documented defaults — and files are OFF', () => {
    expect(resolveAttachmentsConfig(undefined)).toEqual({
      enabled: false, maxFiles: 10, maxFileSizeMb: 20, allowedMimeTypes: [], inlineMaxTokens: 30_000, readPageChars: 20_000, retentionDays: 30,
      folder: 'agent-sessions', attachNewUploads: true, maxImages: 6, maxBytes: 12_000_000, carryRecentImages: 2,
    });
    expect(SESSION_FILES_DEFAULTS).toMatchObject({
      enabled: false, maxFiles: 10, maxFileSizeMb: 20, inlineMaxTokens: 30_000, readPageChars: 20_000, retentionDays: 30,
      folder: 'agent-sessions', attachNewUploads: true, maxImages: 6, maxBytes: 12_000_000, carryRecentImages: 2,
    });
  });

  it('takes a stored value over the default, and ignores values that make no sense', () => {
    expect(resolveAttachmentsConfig({ enabled: true, maxFiles: 3, maxFileSizeMb: 1.5, inlineMaxTokens: 500, readPageChars: 1000, retentionDays: 2, allowedMimeTypes: ['image/*', ' '], bucketKey: ' mine ', folder: '/uploads//2024/', attachNewUploads: false, maxImages: 3, maxBytes: 5_000_000, carryRecentImages: 0 }))
      .toEqual({
        enabled: true, maxFiles: 3, maxFileSizeMb: 1.5, allowedMimeTypes: ['image/*'], inlineMaxTokens: 500, readPageChars: 1000, retentionDays: 2,
        bucketKey: 'mine', folder: 'uploads/2024', attachNewUploads: false, maxImages: 3, maxBytes: 5_000_000, carryRecentImages: 0,
      });
    expect(resolveAttachmentsConfig({ maxFiles: -1, maxFileSizeMb: 0, readPageChars: Number.NaN, maxImages: 0, maxBytes: -5, carryRecentImages: -1 }))
      .toMatchObject({ maxFiles: 10, maxFileSizeMb: 20, readPageChars: 20_000, maxImages: 6, maxBytes: 12_000_000, carryRecentImages: 2 });
    // 0 is a real choice for "never re-attach", unlike the limits above.
    expect(resolveAttachmentsConfig({ carryRecentImages: 0 }).carryRecentImages).toBe(0);
  });

  it('only "on, with a bucket" takes attachments — not by default, not without a bucket, not a connected agent', () => {
    expect(agentTakesAttachments({ modelKey: 'm' })).toBe(false);
    expect(agentTakesAttachments({ modelKey: 'm', attachments: { enabled: true, bucketKey: 'docs' } })).toBe(true);
    // Older data: switched on, no bucket named — treated as off.
    expect(agentTakesAttachments({ modelKey: 'm', attachments: { enabled: true } })).toBe(false);
    expect(agentTakesAttachments({ modelKey: 'm', attachments: { enabled: true, bucketKey: '  ' } })).toBe(false);
    // A bucket alone does not switch it on.
    expect(agentTakesAttachments({ modelKey: 'm', attachments: { bucketKey: 'docs' } })).toBe(false);
    expect(agentTakesAttachments({ modelKey: 'm', attachments: { enabled: false, bucketKey: 'docs' } })).toBe(false);
    expect(agentTakesAttachments({ kind: 'external', connection: { protocol: 'a2a', url: 'https://x' }, attachments: { enabled: true, bucketKey: 'docs' } } as never)).toBe(false);
    expect(agentTakesAttachments(undefined)).toBe(false);
  });

  it('says why an agent takes no attachments', () => {
    expect(attachmentsAvailability({ modelKey: 'm' })).toEqual({ available: false, reason: 'disabled' });
    expect(attachmentsAvailability({ modelKey: 'm', attachments: { enabled: true } })).toEqual({ available: false, reason: 'not_configured' });
    expect(attachmentsAvailability({ kind: 'external', connection: { protocol: 'a2a', url: 'https://x' } } as never)).toEqual({ available: false, reason: 'external' });
    expect(attachmentsAvailability({ modelKey: 'm', attachments: { enabled: true, bucketKey: 'docs' } })).toMatchObject({ available: true, cfg: { bucketKey: 'docs' } });
  });

  it('normalises the folder: slashes trimmed and collapsed, nothing that could escape the layout', () => {
    expect(normalizeAttachmentsFolder('  /a//b/c/ ')).toEqual({ folder: 'a/b/c' });
    expect(normalizeAttachmentsFolder('a\\b')).toEqual({ folder: 'a/b' });
    expect(normalizeAttachmentsFolder('')).toEqual({ folder: '' });
    expect(normalizeAttachmentsFolder(undefined)).toEqual({ folder: '' });
    expect(normalizeAttachmentsFolder('a.b_c-d/E1')).toEqual({ folder: 'a.b_c-d/E1' });
    for (const bad of ['../x', 'a/../b', 'a/./b', 'a b', 'ü', 'a*', 'x'.repeat(201)]) {
      expect(normalizeAttachmentsFolder(bad).error, bad).toBeTruthy();
    }
    expect(normalizeAttachmentsFolder(5).error).toBeTruthy();
    // A stored folder that is not valid cannot steer where files go: the default applies.
    expect(resolveAttachmentsConfig({ folder: '../../etc' }).folder).toBe('agent-sessions');
    expect(resolveAttachmentsConfig({ folder: '' }).folder).toBe('agent-sessions');
  });

  it('the file types: wildcard, exact, none (= any), and a guess from the name when the upload is opaque', () => {
    expect(isMimeAllowed('image/png', ['image/*'])).toBe(true);
    expect(isMimeAllowed('application/pdf', ['image/*', 'application/pdf; charset=x'])).toBe(true);
    expect(isMimeAllowed('text/plain', ['image/*'])).toBe(false);
    expect(isMimeAllowed('anything/at-all', [])).toBe(true);
    expect(resolveUploadMimeType('application/octet-stream', 'Report.PDF')).toBe('application/pdf');
    expect(resolveUploadMimeType('text/csv; charset=utf-8', 'x.bin')).toBe('text/csv');
    expect(resolveUploadMimeType(undefined, 'noextension')).toBe('application/octet-stream');
    expect(isImageMime('IMAGE/PNG')).toBe(true);
    expect(isImageMime('application/pdf')).toBe(false);
  });

  it('measures a base64 body without decoding it', () => {
    expect(estimateBase64Size(Buffer.from('hello world').toString('base64'))).toBe(11);
    expect(estimateBase64Size(`data:text/plain;base64,${Buffer.from('abc').toString('base64')}`)).toBe(3);
    expect(estimateBase64Size('')).toBe(0);
  });
});

describe('paging', () => {
  it('splits text into pages of readPageChars and reports how many there are', () => {
    const text = 'a'.repeat(1050);
    expect(pageCount(text.length, 500)).toBe(3);
    expect(pageText(text, 1, 500)).toEqual({ text: 'a'.repeat(500), page: 1, pages: 3 });
    expect(pageText(text, 3, 500)).toEqual({ text: 'a'.repeat(50), page: 3, pages: 3 });
  });

  it('is null past the end or for a page that is not a positive whole number; an empty file is one empty page', () => {
    expect(pageText('abc', 2, 500)).toBeNull();
    expect(pageText('abc', 0, 500)).toBeNull();
    expect(pageText('abc', 1.5, 500)).toBeNull();
    expect(pageText('', 1, 500)).toEqual({ text: '', page: 1, pages: 1 });
    expect(pageCount(500, 500)).toBe(1);
    expect(pageCount(501, 500)).toBe(2);
  });
});

describe('the transcript marker', () => {
  it('strips everything the turn added, and nothing from a message without it', () => {
    expect(stripAttachmentBlock(`What is this?${ATTACHMENT_BLOCK_MARKER}<document name="a" id="1">x</document>\n</attachments>`)).toBe('What is this?');
    expect(stripAttachmentBlock('plain message')).toBe('plain message');
    expect(stripAttachmentBlock('')).toBe('');
  });

  it('is the text alone when nothing is attached; text plus image parts when there are images', () => {
    const none = { block: '', images: [], attachments: [], mode: 'none' as const, warnings: [] };
    expect(buildUserTurnContent('hello', none)).toBe('hello');
    const withBlock = { ...none, block: `${ATTACHMENT_BLOCK_MARKER}note\n</attachments>`, mode: 'inline' as const };
    expect(buildUserTurnContent('hello', withBlock)).toBe(`hello${ATTACHMENT_BLOCK_MARKER}note\n</attachments>`);
    const image = { type: 'image_url' as const, image_url: { url: 'session-file://pic' }, fileId: 'pic', name: 'cat "1".png' };
    // Each image is a reference with a text handle in front of it that names the file.
    expect(buildUserTurnContent('look', { ...none, images: [image] })).toEqual([
      { type: 'text', text: 'look' },
      { type: 'text', text: '[Attached image: "cat &quot;1&quot;.png" (id pic)]' },
      image,
    ]);
  });
});

describe('inline or paged', () => {
  beforeEach(() => {
    hoisted.downloads.clear();
  });
  const cfg = (inlineMaxTokens: number, readPageChars = 100) => resolveAttachmentsConfig({ inlineMaxTokens, readPageChars });

  it('inlines when the text is at most inlineMaxTokens (chars / 4) — the boundary is inclusive', async () => {
    hoisted.downloads.set('a:md', 'x'.repeat(400)); // exactly 100 tokens
    expect(estimateTokens(400)).toBe(100);
    const fits = await assembleTurnAttachments({ scope, records: [fileRecord('a')], cfg: cfg(100), supportsVision: false });
    expect(fits.mode).toBe('inline');
    expect(fits.block).toContain('<document name="a.txt" id="a">');
    expect(fits.block).toContain('x'.repeat(400));

    const over = await assembleTurnAttachments({ scope, records: [fileRecord('a')], cfg: cfg(99), supportsVision: false });
    expect(over.mode).toBe('paged');
    expect(over.block).not.toContain('xxxx');
    expect(over.block).toContain('read({ fileId, offset, limit })');
    expect(over.block).toContain('(id a, 400 characters)');
  });

  it('decides for the message as a whole: two files that fit alone but not together are both paged', async () => {
    hoisted.downloads.set('a:md', 'x'.repeat(240));
    hoisted.downloads.set('b:md', 'y'.repeat(240));
    const together = await assembleTurnAttachments({
      scope, records: [fileRecord('a'), fileRecord('b')], cfg: cfg(100), supportsVision: false,
    });
    expect(together.mode).toBe('paged');
    expect(together.block).toContain('"a.txt"');
    expect(together.block).toContain('"b.txt"');
    const alone = await assembleTurnAttachments({ scope, records: [fileRecord('a')], cfg: cfg(100), supportsVision: false });
    expect(alone.mode).toBe('inline');
  });

  it('reads a plain-text file’s own bytes when it was not converted, and says so when nothing is readable', async () => {
    hoisted.downloads.set('raw', 'raw bytes');
    const raw = await assembleTurnAttachments({
      scope, records: [fileRecord('raw', { markdownStatus: 'failed', markdownKey: undefined })], cfg: cfg(1000), supportsVision: false,
    });
    expect(raw.block).toContain('raw bytes');

    const pdf = await assembleTurnAttachments({
      scope, records: [fileRecord('scan', { contentType: 'application/pdf', markdownStatus: 'failed', markdownKey: undefined })], cfg: cfg(1000), supportsVision: false,
    });
    expect(pdf.mode).toBe('none');
    expect(pdf.block).toContain('its text could not be extracted (failed)');
    expect(pdf.attachments).toEqual([{ fileId: 'scan', name: 'scan.txt', mimeType: 'application/pdf', size: 10 }]);
  });

  it('reads the bytes of a file the agent wrote, whatever its type (a yaml file has no text copy)', async () => {
    hoisted.downloads.set('made', 'name: report\n');
    const made = await assembleTurnAttachments({
      scope,
      records: [fileRecord('made', { origin: 'agent_output', contentType: 'application/yaml', markdownStatus: 'skipped', markdownKey: undefined })],
      cfg: cfg(1000),
      supportsVision: false,
    });
    expect(made.block).toContain('name: report');
  });

  it('a file that cannot be downloaded is a warning, never a failure', async () => {
    const result = await assembleTurnAttachments({ scope, records: [fileRecord('gone')], cfg: cfg(1000), supportsVision: false });
    expect(result.warnings).toEqual(['File "gone.txt" could not be read.']);
    expect(result.block).toContain('could not be extracted');
  });

  it('images: a part with vision, a note without, and neither counts toward the text budget', async () => {
    hoisted.downloads.set('pic', 'PNGBYTES');
    const image = fileRecord('pic', { name: 'pic.png', contentType: 'image/png', markdownStatus: 'skipped', markdownKey: undefined });
    const withVision = await assembleTurnAttachments({ scope, records: [image], cfg: cfg(1), supportsVision: true });
    // A reference, not the bytes: nothing was read from the bucket to build the turn.
    expect(withVision.images).toEqual([{ type: 'image_url', image_url: { url: 'session-file://pic' }, fileId: 'pic', name: 'pic.png' }]);
    expect(JSON.stringify(withVision)).not.toContain(Buffer.from('PNGBYTES').toString('base64'));
    // The block names the attachment even when it is the only one.
    expect(withVision.block).toBe(`${ATTACHMENT_BLOCK_MARKER}The person attached 1 file: 1 image shown below.\n</attachments>`);
    expect(withVision.attachments[0]).toMatchObject({ name: 'pic.png', mimeType: 'image/png' });

    const without = await assembleTurnAttachments({ scope, records: [image], cfg: cfg(1), supportsVision: false });
    expect(without.images).toEqual([]);
    expect(without.block).toContain('The person attached 1 file: 1 image not shown.');
    expect(without.block).toContain('cannot read images');
  });

  it('nothing attached adds nothing', async () => {
    expect(await assembleTurnAttachments({ scope, records: [], cfg: cfg(1000), supportsVision: true })).toMatchObject({ block: '', images: [], attachments: [], mode: 'none' });
  });
});

describe('uploads and the project’s file quotas', () => {
  const conversation = { _id: 'c1', agentKey: 'agent' };
  const actor = { userId: 'u1', licenseType: 'FREE' };
  const allowed = { allowed: true, effectiveLimits: { quotas: {} } };
  const bucket = { key: 'docs', providerKey: 'local', status: 'active' };
  const provider = { key: 'local', type: 'file', driver: 'local-filesystem', status: 'active', label: 'Local' };
  /** The attachments setting of an agent that takes files: on, with a bucket, plus any overrides. */
  const on = (attachments: Record<string, unknown> = {}) => ({ enabled: true, bucketKey: 'docs', ...attachments });

  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.db.listFileRecordsByConversation.mockResolvedValue([]);
    hoisted.db.countFileRecords.mockResolvedValue(3);
    hoisted.db.sumFileRecordBytes.mockResolvedValue(1000);
    hoisted.db.findFileBucketByKey.mockResolvedValue(bucket);
    hoisted.db.findProviderByKey.mockResolvedValue(provider);
    hoisted.perRequest.mockResolvedValue(allowed);
    hoisted.rate.mockResolvedValue({ allowed: true });
    hoisted.resource.mockResolvedValue({ allowed: true });
    hoisted.uploadFile.mockResolvedValue({ record: { id: 'f1', name: 'a.txt', contentType: 'text/plain', size: 1, markdownStatus: 'succeeded', bucketKey: 'docs', key: 'agent-sessions/agent/c1/a.txt' } });
  });

  const upload = (data: Buffer | string = Buffer.from('a'), attachments: Record<string, unknown> | null = {}) => uploadSessionFile({
    scope, conversation, agentConfig: { modelKey: 'm', ...(attachments ? { attachments: on(attachments) } : {}) }, fileName: 'a.txt', contentType: 'text/plain', data, actor,
  });

  it('runs the same quota checks the Files API runs, with the file’s size', async () => {
    await upload(Buffer.from('12345'));
    expect(hoisted.perRequest).toHaveBeenCalledWith(expect.objectContaining({ domain: 'file', projectId: 'p1', resourceKey: 'docs' }), { fileSize: 5, filesPerRequest: 1 });
    expect(hoisted.rate).toHaveBeenCalledWith(expect.anything(), { files: 1, requests: 1, storageBytes: 5 });
    expect(hoisted.resource).toHaveBeenCalledWith(expect.anything(), 'filesTotal', 3);
    expect(hoisted.uploadFile).toHaveBeenCalledWith('tenant_x', 't1', 'p1', expect.objectContaining({
      bucketKey: 'docs', convertToMarkdown: true,
      recordExtras: expect.objectContaining({ purpose: 'conversation', conversationId: 'c1', agentKey: 'agent', uploadedBy: 'u1' }),
    }));
  });

  it('puts the object at <folder>/<agentKey>/<sessionId>/<unique name> and reports where', async () => {
    const view = await upload(Buffer.from('a'));
    expect(hoisted.uploadFile.mock.calls[0]![3].keyHint).toBe('agent-sessions/agent/c1/a-1700000000000-abcd1234.txt');
    expect(view).toMatchObject({ bucketKey: 'docs', path: 'agent-sessions/agent/c1/a.txt' });

    await upload(Buffer.from('a'), { folder: '/team//uploads/' });
    expect(hoisted.uploadFile.mock.calls[1]![3].keyHint).toBe('team/uploads/agent/c1/a-1700000000000-abcd1234.txt');
  });

  it('builds the object key from safe segments only', () => {
    expect(sessionFileObjectKey({ folder: 'f', agentKey: 'my agent/../x', conversationId: '64f0c0ffee', uniqueName: 'u.txt' })).toBe('f/my-agent-.-x/64f0c0ffee/u.txt');
    expect(sessionFileObjectKey({ folder: 'f', agentKey: '..', conversationId: 'c', uniqueName: 'u' })).toBe('f/x/c/u');
  });

  it('answers 403 for an agent that takes no files: off by default, no bucket, or a connected agent', async () => {
    const off = await upload(Buffer.from('a'), null).catch((e) => e);
    expect(off).toMatchObject({ status: 403, code: 'attachments_disabled', message: 'This agent does not take attachments.' });
    const noBucket = await upload(Buffer.from('a'), { bucketKey: undefined }).catch((e) => e);
    expect(noBucket).toMatchObject({ status: 403, code: 'attachments_disabled', message: 'Files are not set up for this agent.' });
    expect(hoisted.uploadFile).not.toHaveBeenCalled();
  });

  it('answers 409 storage_unavailable, naming the bucket, when it cannot take a file — before any quota is spent', async () => {
    const refusal = async () => classifyAgentRunError(await upload(Buffer.from('a')).catch((e) => e));

    hoisted.db.findFileBucketByKey.mockResolvedValue(null);
    expect(await refusal()).toMatchObject({ status: 409, error: { code: 'storage_unavailable', message: expect.stringContaining('the bucket "docs" does not exist in this project') } });

    hoisted.db.findFileBucketByKey.mockResolvedValue({ ...bucket, status: 'disabled' });
    expect(await refusal()).toMatchObject({ status: 409, error: { code: 'storage_unavailable', message: expect.stringContaining('the bucket "docs" is disabled') } });

    hoisted.db.findFileBucketByKey.mockResolvedValue(bucket);
    hoisted.db.findProviderByKey.mockResolvedValue({ ...provider, status: 'disabled' });
    expect(await refusal()).toMatchObject({ status: 409, error: { code: 'storage_unavailable', message: expect.stringContaining('"local" of the bucket "docs" is not active') } });

    // Not assigned to this project: exists unscoped, not with the project.
    hoisted.db.findProviderByKey.mockImplementation(async (_t: string, _k: string, projectId?: string) => (projectId ? null : provider));
    expect(await refusal()).toMatchObject({ status: 409, error: { code: 'storage_unavailable', message: expect.stringContaining('is not assigned to this project') } });

    // Gone altogether.
    hoisted.db.findProviderByKey.mockResolvedValue(null);
    expect(await refusal()).toMatchObject({ status: 409, error: { code: 'storage_unavailable', message: expect.stringContaining('no longer exists') } });

    expect(hoisted.perRequest).not.toHaveBeenCalled();
    expect(hoisted.uploadFile).not.toHaveBeenCalled();
  });

  it('resolves the bucket only when one is named: 409 storage_not_configured otherwise', async () => {
    await expect(resolveSessionFilesBucket(scope, resolveAttachmentsConfig({ enabled: true, bucketKey: 'docs' }))).resolves.toBe('docs');
    const error = await resolveSessionFilesBucket(scope, resolveAttachmentsConfig({ enabled: true })).catch((e) => e);
    expect(classifyAgentRunError(error)).toMatchObject({ status: 409, error: { code: 'storage_not_configured' } });
  });

  it('answers 429 when a quota refuses, before anything is stored', async () => {
    for (const [mock, value] of [
      [hoisted.perRequest, { allowed: false, reason: 'file too big for plan', effectiveLimits: {} }],
      [hoisted.rate, { allowed: false, reason: 'slow down' }],
      [hoisted.resource, { allowed: false, reason: 'filesTotal exceeded' }],
    ] as const) {
      hoisted.perRequest.mockResolvedValue(allowed); hoisted.rate.mockResolvedValue({ allowed: true }); hoisted.resource.mockResolvedValue({ allowed: true });
      mock.mockResolvedValue(value);
      const error = await upload().catch((e) => e);
      expect(error).toBeInstanceOf(AgentAttachmentError);
      expect(classifyAgentRunError(error)).toMatchObject({ status: 429, error: { type: 'rate_limit_error', code: 'quota_exceeded' } });
    }
    expect(hoisted.uploadFile).not.toHaveBeenCalled();
  });

  it('answers 429 when the plan’s storage is used up', async () => {
    hoisted.perRequest.mockResolvedValue({ allowed: true, effectiveLimits: { quotas: { maxStorageBytes: 1002 } } });
    const error = await upload(Buffer.from('12345')).catch((e) => e);
    expect(error).toMatchObject({ status: 429, message: expect.stringContaining('storageBytes limit exceeded (1005/1002)') });
    hoisted.perRequest.mockResolvedValue({ allowed: true, effectiveLimits: { quotas: { maxStorageBytes: -1 } } });
    await expect(upload(Buffer.from('12345'))).resolves.toMatchObject({ id: 'f1' });
  });

  it('checks the agent’s limits first: size from a base64 body without decoding it, then type, then count', async () => {
    const big = Buffer.alloc(2048, 1).toString('base64');
    expect(await upload(big, { maxFileSizeMb: 0.001 }).catch((e) => e)).toMatchObject({ status: 413 });
    expect(await upload(Buffer.from('a'), { allowedMimeTypes: ['image/*'] }).catch((e) => e)).toMatchObject({ status: 415 });
    hoisted.db.listFileRecordsByConversation.mockResolvedValue([fileRecord('x'), fileRecord('y')]);
    expect(await upload(Buffer.from('a'), { maxFiles: 2 }).catch((e) => e)).toMatchObject({ status: 409, code: 'too_many_files' });
    expect(hoisted.perRequest).not.toHaveBeenCalled();
  });

  it('does not convert an image to markdown', async () => {
    await uploadSessionFile({ scope, conversation, agentConfig: { modelKey: 'm', attachments: on() }, fileName: 'p.png', contentType: 'image/png', data: Buffer.from([1, 2]), actor });
    expect(hoisted.uploadFile).toHaveBeenCalledWith('tenant_x', 't1', 'p1', expect.objectContaining({ convertToMarkdown: false }));
  });

  it('decodes a data URL', async () => {
    await upload(`data:text/plain;base64,${Buffer.from('hello').toString('base64')}`);
    expect(hoisted.uploadFile.mock.calls[0]![3].data.toString()).toBe('hello');
  });

  it('the file view carries where the file is stored', () => {
    expect(toSessionFileView(fileRecord('a', { key: 'agent-sessions/agent/c1/a.txt' }))).toMatchObject({ id: 'a', bucketKey: 'docs', path: 'agent-sessions/agent/c1/a.txt' });
  });

  it('the file view says when the agent made the file', () => {
    expect(toSessionFileView(fileRecord('a', { origin: 'agent_output' })).origin).toBe('agent_output');
    expect(toSessionFileView(fileRecord('b'))).not.toHaveProperty('origin');
    expect(toSessionFileView(fileRecord('c', { origin: 'import' }))).not.toHaveProperty('origin');
  });
});

describe('the retention sweep when storage is gone', () => {
  const expired = (id: string, overrides: Partial<IFileRecord> = {}) => fileRecord(id, { expiresAt: new Date(0), ...overrides });
  const sweepDb = (rows: IFileRecord[]) => ({ ...hoisted.db, listExpiredConversationFiles: vi.fn(async () => rows) });

  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.db.deleteFileRecord.mockResolvedValue(true);
    hoisted.db.findFileBucketByKey.mockResolvedValue({ key: 'docs', providerKey: 'local', status: 'active' });
    hoisted.db.findProviderByKey.mockResolvedValue({ key: 'local', type: 'file', status: 'active' });
    hoisted.deleteFile.mockResolvedValue(true);
  });

  it('drops the record of an expired file whose bucket is gone and logs the orphaned object with a stable code', async () => {
    hoisted.db.findFileBucketByKey.mockResolvedValue(null);
    const deleted = await cleanupExpiredSessionFiles(sweepDb([expired('a', { key: 'agent-sessions/bot/c1/a.txt' })]) as never, 'tenant_x', new Date());

    expect(deleted).toBe(1);
    expect(hoisted.deleteFile).not.toHaveBeenCalled();
    expect(hoisted.db.deleteFileRecord).toHaveBeenCalledWith('a');
    expect(hoisted.warn).toHaveBeenCalledWith(expect.stringContaining('storage is unavailable'), expect.objectContaining({
      code: 'session_file_orphaned', fileId: 'a', bucketKey: 'docs', objectKey: 'agent-sessions/bot/c1/a.txt', reason: 'bucket_missing',
    }));
  });

  it('does the same for a disabled bucket, and an inactive or unassigned provider — none of them comes back by retrying', async () => {
    const reasons: string[] = [];
    for (const [bucket, provider] of [
      [{ key: 'docs', providerKey: 'local', status: 'disabled' }, { key: 'local', type: 'file', status: 'active' }],
      [{ key: 'docs', providerKey: 'local', status: 'active' }, { key: 'local', type: 'file', status: 'disabled' }],
      [{ key: 'docs', providerKey: 'local', status: 'active' }, null],
    ] as const) {
      hoisted.warn.mockClear();
      hoisted.db.findFileBucketByKey.mockResolvedValue(bucket);
      hoisted.db.findProviderByKey.mockResolvedValue(provider);
      expect(await cleanupExpiredSessionFiles(sweepDb([expired('a')]) as never, 'tenant_x', new Date())).toBe(1);
      reasons.push((hoisted.warn.mock.calls[0]![1] as { reason: string }).reason);
    }
    expect(reasons).toEqual(['bucket_disabled', 'provider_inactive', 'provider_missing']);
    expect(hoisted.deleteFile).not.toHaveBeenCalled();
  });

  it('with a retention cap in force, also asks for the files created before the cap, whatever their own expiry', async () => {
    const now = new Date('2026-11-15T12:00:00.000Z');
    const db = sweepDb([expired('a'), fileRecord('b', { expiresAt: new Date('2027-06-01T00:00:00.000Z') })]);
    expect(await cleanupExpiredSessionFiles(db as never, 'tenant_x', now, { capDays: 90 })).toBe(2);
    expect(db.listExpiredConversationFiles).toHaveBeenCalledWith(now, 200, new Date('2026-08-17T12:00:00.000Z'));
    // No cap in force (none, or one still in its grace): the files' own expiry only.
    const plain = sweepDb([]);
    await cleanupExpiredSessionFiles(plain as never, 'tenant_x', now);
    expect(plain.listExpiredConversationFiles).toHaveBeenCalledWith(now, 200, undefined);
  });

  it('a file in a healthy bucket is deleted through the file service, not dropped', async () => {
    expect(await cleanupExpiredSessionFiles(sweepDb([expired('a')]) as never, 'tenant_x', new Date())).toBe(1);
    expect(hoisted.deleteFile).toHaveBeenCalledWith('tenant_x', 't1', 'p1', 'docs', 'a', 'system');
    expect(hoisted.warn).not.toHaveBeenCalled();
  });

  it('skips a row without a project instead of asking for it again in every batch', async () => {
    const rows = [expired('orphan', { projectId: undefined }), expired('ok')];
    const listing = vi.fn(async (_now: Date, limit: number) => rows.slice(0, limit));
    hoisted.deleteFile.mockImplementation(async (...args: unknown[]) => {
      rows.splice(rows.findIndex((row) => String(row._id) === args[4]), 1);
      return true;
    });
    const deleted = await cleanupExpiredSessionFiles({ ...hoisted.db, listExpiredConversationFiles: listing } as never, 'tenant_x', new Date(), { batchSize: 2, maxBatches: 3 });
    expect(deleted).toBe(1);
    // The second ask is for the batch plus the row it had to skip.
    expect(listing.mock.calls.map((call) => call[1])).toEqual([2, 3]);
  });
});

describe('files nobody has sent yet', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('are the session’s files no message has carried, oldest first, of this project only', async () => {
    hoisted.db.listFileRecordsByConversation.mockResolvedValue([
      fileRecord('sent'),
      fileRecord('new-1'),
      fileRecord('elsewhere', { projectId: 'other' }),
      fileRecord('not-a-session-file', { purpose: undefined }),
      fileRecord('new-2'),
    ]);
    const conversation = {
      _id: 'c1',
      messages: [
        { id: 'm0', seq: 0, role: 'user' as const, content: 'hi', timestamp: new Date(), attachments: [{ fileId: 'sent', name: 'sent.txt', mimeType: 'text/plain', size: 1 }] },
        { id: 'm1', seq: 1, role: 'assistant' as const, content: 'ok', timestamp: new Date() },
      ],
    };
    const unsent = await findUnsentSessionFiles(scope, conversation);
    expect(unsent.map((record) => String(record._id))).toEqual(['new-1', 'new-2']);
  });

  it('are all of them for a session with no messages (upload before the first message)', async () => {
    hoisted.db.listFileRecordsByConversation.mockResolvedValue([fileRecord('a'), fileRecord('b')]);
    expect((await findUnsentSessionFiles(scope, { _id: 'c1', messages: [] })).map((record) => String(record._id))).toEqual(['a', 'b']);
  });
});

describe('the Responses input', () => {
  it('reads the text and the files of the last user message', () => {
    expect(extractResponseUserInput('hi')).toEqual({ text: 'hi', files: [] });
    const input = [
      { role: 'user', content: 'older' },
      {
        role: 'user',
        content: [
          { type: 'input_text', text: 'compare these' },
          { type: 'input_file', file_id: 'f1' },
          { type: 'input_file', file_data: 'data:application/pdf;base64,QUJD', filename: 'a.pdf' },
          { type: 'input_image', image_url: 'data:image/png;base64,QUJD' },
          { type: 'input_image', image_url: 'https://example.com/cat.png' },
          { type: 'input_image', file_id: 'f2' },
        ],
      },
    ];
    expect(extractResponseUserInput(input)).toEqual({
      text: 'compare these',
      files: [
        { kind: 'file', fileId: 'f1' },
        { kind: 'file', data: 'data:application/pdf;base64,QUJD', filename: 'a.pdf' },
        { kind: 'image', data: 'data:image/png;base64,QUJD' },
        { kind: 'image', url: 'https://example.com/cat.png' },
        { kind: 'image', fileId: 'f2' },
      ],
    });
    expect(namedFileIds(extractResponseUserInput(input).files)).toEqual(['f1', 'f2']);
  });

  it('a message with files and no text is still a message; unusable parts are skipped; no user message is null', () => {
    expect(extractResponseUserInput([{ role: 'user', content: [{ type: 'input_file', file_id: 'f1' }] }])).toEqual({ text: null, files: [{ kind: 'file', fileId: 'f1' }] });
    expect(extractResponseUserInput([{ role: 'user', content: [{ type: 'input_file' }, { type: 'input_image' }] }])).toEqual({ text: null, files: [] });
    expect(extractResponseUserInput([{ role: 'assistant', content: 'x' }])).toEqual({ text: null, files: [] });
    expect(extractResponseUserInput(undefined)).toEqual({ text: null, files: [] });
  });

  it('joins every text part of the last user message with a blank line', () => {
    expect(extractResponseUserInput([{ role: 'user', content: [{ type: 'input_text', text: 'a' }, { type: 'input_file', file_id: 'f1' }, { type: 'input_text', text: 'b' }] }]))
      .toEqual({ text: 'a\n\nb', files: [{ kind: 'file', fileId: 'f1' }] });
  });

  it('takes a file by URL (http(s) only) and the chat spelling of the parts', () => {
    expect(extractResponseUserInput([{ role: 'user', content: [{ type: 'input_file', file_url: 'https://example.com/r.pdf', filename: 'r.pdf' }] }]).files)
      .toEqual([{ kind: 'file', url: 'https://example.com/r.pdf', filename: 'r.pdf' }]);
    expect(extractResponseUserInput([{ role: 'user', content: [
      { type: 'text', text: 'see' },
      { type: 'image_url', image_url: { url: 'https://example.com/cat.png' } },
      { type: 'file', file: { file_data: 'data:text/plain;base64,QUJD', filename: 'a.txt' } },
    ] }])).toEqual({
      text: 'see',
      files: [{ kind: 'image', url: 'https://example.com/cat.png' }, { kind: 'file', data: 'data:text/plain;base64,QUJD', filename: 'a.txt' }],
    });
    for (const url of ['file:///etc/hosts', 'ftp://example.com/a.pdf', 'not a url']) {
      expect(() => extractResponseUserInput([{ role: 'user', content: [{ type: 'input_file', file_url: url }] }])).toThrow(InputContentPartError);
    }
  });

  it('refuses a part type it does not take instead of dropping it', () => {
    let caught: unknown;
    try {
      extractResponseUserInput([{ role: 'user', content: [{ type: 'input_text', text: 'hi' }, { type: 'input_audio', input_audio: { data: 'QUJD', format: 'wav' } }] }]);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(InputContentPartError);
    expect(caught).toMatchObject({ status: 400, code: 'unsupported_content_part', param: 'input' });
  });
});

describe('the saved state', () => {
  it('holds an image as a short reference, so it never decides whether a state fits', () => {
    const reference = { type: 'image_url', image_url: { url: 'session-file://pic' }, fileId: 'pic', name: 'cat.png' };
    const text = decodeStoredState(serializeForStorage({
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'look at this' }, reference] },
        { role: 'assistant', content: 'a cat' },
      ],
    } as never)!);
    expect(text).toContain('session-file://pic');
    expect(text).toContain('look at this');
    expect(text.length).toBeLessThan(400);
  });

  it('no longer rewrites image parts to fit: bytes that cannot shrink mean no stored state (the transcript replay takes over)', () => {
    const inline = { type: 'image_url', image_url: { base64: randomBytes(MAX_STATE_BYTES).toString('base64'), media_type: 'image/png' } };
    expect(serializeForStorage({ messages: [{ role: 'user', content: [{ type: 'text', text: 'look' }, inline] }] } as never)).toBeNull();
  });
});

describe('serving a file’s bytes', () => {
  it('pictures open in place; everything else downloads unless an inline-safe type is asked to open', () => {
    expect(sessionFileDisposition('image/png')).toBe('inline');
    expect(sessionFileDisposition('image/jpeg; charset=binary')).toBe('inline');
    expect(sessionFileDisposition('image/png', 'attachment')).toBe('attachment');
    expect(sessionFileDisposition('application/pdf')).toBe('attachment');
    expect(sessionFileDisposition('application/pdf', 'inline')).toBe('inline');
    expect(sessionFileDisposition('text/markdown; charset=utf-8', 'inline')).toBe('inline');
    expect(sessionFileDisposition('application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'inline')).toBe('attachment');
  });

  it('SVG, HTML and the other active types always download, whatever is asked', () => {
    for (const type of ['image/svg+xml', 'text/html', 'TEXT/HTML; charset=utf-8', 'application/xhtml+xml', 'text/xml', 'application/xml', 'text/javascript', 'application/javascript', 'text/css']) {
      expect(sessionFileDisposition(type, 'inline'), type).toBe('attachment');
      expect(sessionFileDisposition(type), type).toBe('attachment');
    }
  });

  it('puts only a safe file name in Content-Disposition, and keeps the real one in filename*', () => {
    expect(contentDispositionHeader('inline', 'cat.png')).toBe('inline; filename="cat.png"; filename*=UTF-8\'\'cat.png');
    const header = contentDispositionHeader('attachment', 'a"b;c\r\nX-Evil: 1/../../etc\\passwd.txt');
    expect(header).not.toMatch(/[\r\n]/);
    expect(header).toContain('filename="a_b_cX-Evil: 1_.._.._etc_passwd.txt"');
    expect(header.split('filename="')[1]!.split('"')[0]).not.toMatch(/["/\\;%]/);
    const turkish = contentDispositionHeader('attachment', 'Çeviri özeti (1).pdf');
    expect(turkish).toContain('filename="_eviri _zeti (1).pdf"');
    expect(turkish).toContain("filename*=UTF-8''%C3%87eviri%20%C3%B6zeti%20%281%29.pdf");
    expect(contentDispositionHeader('attachment', '  \u0000 ')).toContain('filename="file"');
    expect(contentDispositionHeader('attachment', 'x'.repeat(500)).length).toBeLessThan(500);
  });
});

describe('approvals and config checks', () => {
  it('the file tools are read-only: never asked about by default (the old read names stay for stored configs)', () => {
    expect(HITL_READ_ONLY_TOOLS).toEqual(expect.arrayContaining(['session_files_list', 'read', 'session_files_read', 'session_files_view_image', 'sandbox_read_file']));
    expect(isReadOnlyTool('read')).toBe(true);
    expect(isReadOnlyTool('session_files_read')).toBe(true);
    expect(isReadOnlyTool('session_files_list')).toBe(true);
  });

  it('validates the stored settings', () => {
    const shape = (attachments: unknown) => validateAgentConfigShape({ modelKey: 'm', attachments } as never);
    expect(shape(undefined).errors).toEqual([]);
    expect(shape({ enabled: true, bucketKey: 'docs', maxFiles: 5, maxFileSizeMb: 10, inlineMaxTokens: 20_000, readPageChars: 10_000, retentionDays: 14, allowedMimeTypes: ['image/*'], folder: 'uploads/x', attachNewUploads: false }).errors).toEqual([]);
    const errors = shape({ maxFiles: 0, maxFileSizeMb: 100_000, inlineMaxTokens: 5, readPageChars: 10, retentionDays: 0, allowedMimeTypes: [1] }).errors.map((e) => e.field);
    expect(errors).toEqual(expect.arrayContaining([
      'attachments.maxFiles', 'attachments.maxFileSizeMb', 'attachments.inlineMaxTokens', 'attachments.readPageChars', 'attachments.retentionDays', 'attachments.allowedMimeTypes',
    ]));
  });

  it('switching files on needs a bucket; off needs nothing', () => {
    const shape = (attachments: unknown) => validateAgentConfigShape({ modelKey: 'm', attachments } as never);
    expect(shape({ enabled: true }).errors).toEqual([{ field: 'attachments.bucketKey', message: 'Choose a bucket to keep the files in' }]);
    expect(shape({ enabled: true, bucketKey: '  ' }).errors.map((e) => e.field)).toEqual(['attachments.bucketKey']);
    expect(shape({ enabled: false }).errors).toEqual([]);
    expect(shape({ retentionDays: 7 }).errors).toEqual([]);
    expect(shape({ enabled: true, bucketKey: 5 }).errors.map((e) => e.field)).toEqual(['attachments.bucketKey']);
  });

  it('rejects a folder that could leave the layout, and flags that are not flags', () => {
    const shape = (attachments: unknown) => validateAgentConfigShape({ modelKey: 'm', attachments } as never);
    expect(shape({ folder: '../x' }).errors.map((e) => e.field)).toEqual(['attachments.folder']);
    expect(shape({ folder: 'a b' }).errors.map((e) => e.field)).toEqual(['attachments.folder']);
    expect(shape({ enabled: 'yes', attachNewUploads: 1 }).errors.map((e) => e.field)).toEqual(['attachments.enabled', 'attachments.attachNewUploads']);
  });
});


describe('pictures in a format the model cannot be shown (F2-05)', () => {
  const cfg = resolveAttachmentsConfig({ enabled: true, bucketKey: 'docs' });
  const picture = (id: string, contentType: string, name = `${id}.bin`) => fileRecord(id, {
    name, contentType, markdownStatus: 'skipped', markdownKey: undefined,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.downloads.clear();
  });

  it('tiff, svg and heic are ordinary files without text: no image part, a note that says why, and a count of their own', async () => {
    const records = [picture('t', 'image/tiff', 'scan.tiff'), picture('s', 'image/svg+xml', 'logo.svg'), picture('h', 'image/heic', 'shot.heic')];
    const out = await assembleTurnAttachments({ scope, records, cfg, supportsVision: true });

    expect(out.images).toEqual([]);
    expect(out.block).toContain('The person attached 3 files: 3 images in a format the model does not support.');
    expect(out.block).toContain('[Image "scan.tiff" (id t) is attached, but its format (image/tiff) is not supported by the model.]');
    expect(out.block).toContain('(image/svg+xml)');
    expect(out.block).toContain('(image/heic)');
    expect(out.attachments.map((a) => a.name)).toEqual(['scan.tiff', 'logo.svg', 'shot.heic']);
    // Nothing was read from the bucket to build the turn.
    expect(buildUserTurnContent('look', out)).toContain('look');
    expect(typeof buildUserTurnContent('look', out)).toBe('string');
  });

  it('only png, jpeg, gif and webp are sent, and with a model that cannot read images they are the ones noted as such', async () => {
    const mixed = [picture('a', 'image/png'), picture('b', 'image/jpeg'), picture('c', 'image/gif'), picture('d', 'image/webp'), picture('e', 'image/bmp', 'e.bmp')];
    const seeing = await assembleTurnAttachments({ scope, records: mixed, cfg, supportsVision: true });
    expect(seeing.images.map((image) => image.fileId)).toEqual(['a', 'b', 'c', 'd']);
    expect(seeing.block).toContain('4 images shown below, 1 image in a format the model does not support');

    const blind = await assembleTurnAttachments({ scope, records: mixed, cfg, supportsVision: false });
    expect(blind.images).toEqual([]);
    expect(blind.block).toContain('4 images not shown, 1 image in a format the model does not support');
    expect(blind.block).toContain('cannot read images');
  });

  it('what the model could be shown is what the session counts as holding an image', async () => {
    hoisted.db.listFileRecordsByConversation.mockResolvedValue([picture('t', 'image/tiff'), fileRecord('d')]);
    expect(await conversationFileFacts(hoisted.db as never, 'c1')).toEqual({ any: true, images: false });
    hoisted.db.listFileRecordsByConversation.mockResolvedValue([picture('t', 'image/tiff'), picture('p', 'image/png')]);
    expect(await conversationFileFacts(hoisted.db as never, 'c1')).toEqual({ any: true, images: true });
  });

  it('the model wrapper’s source knows only the sendable pictures of the session, and sends image/jpg as image/jpeg', async () => {
    const records: Record<string, IFileRecord> = {
      t: picture('t', 'image/tiff'),
      j: picture('j', 'image/jpg', 'p.jpg'),
      d: fileRecord('d'),
    };
    hoisted.db.findFileRecordById.mockImplementation(async (id: string) => records[id] ?? null);
    hoisted.downloads.set('j', 'JPEGBYTES');
    hoisted.downloads.set('t', 'TIFFBYTES');
    const source = createSessionImageSource(scope, 'c1');

    expect(await source.find('t')).toBeNull();
    expect(await source.find('d')).toBeNull();
    expect(await source.find('j')).toEqual({ name: 'p.jpg', size: 10 });
    expect(await source.read('j')).toEqual({ base64: Buffer.from('JPEGBYTES').toString('base64'), mediaType: 'image/jpeg' });
    // Even asked for by id directly, an unsupported format is never read for a request.
    await expect(source.read('t')).rejects.toThrow('not an image format the model can be shown');
    await expect(readSessionImage(scope, records.t!)).rejects.toThrow('not an image format the model can be shown');
  });

  it('a picture bigger than a model request carries is refused at upload with the words of that limit; a document of that size is not', async () => {
    const conversation = { _id: 'c1', agentKey: 'agent' };
    const actor = { userId: 'u1', licenseType: 'FREE' };
    hoisted.db.listFileRecordsByConversation.mockResolvedValue([]);
    hoisted.db.findFileBucketByKey.mockResolvedValue({ key: 'docs', providerKey: 'local', status: 'active' });
    hoisted.db.findProviderByKey.mockResolvedValue({ key: 'local', type: 'file', driver: 'local-filesystem', status: 'active', label: 'Local' });
    hoisted.db.countFileRecords.mockResolvedValue(0);
    hoisted.db.sumFileRecordBytes.mockResolvedValue(0);
    hoisted.perRequest.mockResolvedValue({ allowed: true, effectiveLimits: { quotas: {} } });
    hoisted.rate.mockResolvedValue({ allowed: true });
    hoisted.resource.mockResolvedValue({ allowed: true });
    hoisted.uploadFile.mockResolvedValue({ record: { id: 'f1', name: 'a', contentType: 'x', size: 1, markdownStatus: 'skipped', bucketKey: 'docs', key: 'k' } });
    const agentConfig = { modelKey: 'm', attachments: { enabled: true, bucketKey: 'docs', maxFileSizeMb: 20, maxBytes: 5_000_000 } };
    const upload = (fileName: string, contentType: string, bytes: number) => uploadSessionFile({
      scope, conversation, agentConfig, fileName, contentType, data: Buffer.alloc(bytes, 1), actor,
    });

    const refused = classifyAgentRunError(await upload('big.png', 'image/png', 6_000_000).catch((e) => e));
    expect(refused).toMatchObject({ status: 413, error: { code: 'file_too_large', message: 'Images larger than 5 MB cannot be shown to the model (the image size limit of this agent).' } });
    expect(hoisted.uploadFile).not.toHaveBeenCalled();
    // The same bytes as a base64 body are refused before decoding.
    const asBase64 = classifyAgentRunError(await uploadSessionFile({
      scope, conversation, agentConfig, fileName: 'big.png', contentType: 'image/png', data: Buffer.alloc(6_000_000, 1).toString('base64'), actor,
    }).catch((e) => e));
    expect(asBase64).toMatchObject({ status: 413, error: { code: 'file_too_large' } });

    await expect(upload('big.pdf', 'application/pdf', 6_000_000)).resolves.toBeTruthy();
    await expect(upload('big.tiff', 'image/tiff', 6_000_000)).resolves.toBeTruthy();
    // Over the per-file limit it is the file limit that speaks, whatever the type.
    const huge = classifyAgentRunError(await upload('huge.pdf', 'application/pdf', 21 * 1024 * 1024).catch((e) => e));
    expect(huge).toMatchObject({ status: 413, error: { message: 'File exceeds the 20 MB limit of this agent.' } });
  });
});


describe('files the agent writes itself', () => {
  const conversation = { _id: 'c1', agentKey: 'agent' };
  const allowed = { allowed: true, effectiveLimits: { quotas: {} } };
  const agentConfig = { modelKey: 'm', attachments: { bucketKey: 'docs', maxFileSizeMb: 20 } };

  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.downloads.clear();
    hoisted.db.listFileRecordsByConversation.mockResolvedValue([]);
    hoisted.db.countFileRecords.mockResolvedValue(3);
    hoisted.db.sumFileRecordBytes.mockResolvedValue(1000);
    hoisted.db.findFileBucketByKey.mockResolvedValue({ key: 'docs', providerKey: 'local', status: 'active' });
    hoisted.db.findProviderByKey.mockResolvedValue({ key: 'local', type: 'file', driver: 'local-filesystem', status: 'active', label: 'Local' });
    hoisted.perRequest.mockResolvedValue(allowed);
    hoisted.rate.mockResolvedValue({ allowed: true });
    hoisted.resource.mockResolvedValue({ allowed: true });
    hoisted.uploadFile.mockResolvedValue({ record: { id: 'f1', name: 'r.md', contentType: 'text/markdown', size: 5, markdownStatus: 'succeeded', bucketKey: 'docs', key: 'k' } });
  });

  const save = (extra: Record<string, unknown> = {}, data = Buffer.from('hello')) => saveAgentOutputFile({
    scope, conversation, agentConfig, fileName: 'r.md', contentType: 'text/markdown', data, actorId: 'u1', ...extra,
  });

  it('is stored as an agent_output file of the session, with no need for attachments.enabled', async () => {
    const saved = await save();
    expect(saved).toMatchObject({ fileId: 'f1', origin: 'agent_output' });
    expect(hoisted.uploadFile).toHaveBeenCalledWith('tenant_x', 't1', 'p1', expect.objectContaining({
      bucketKey: 'docs',
      recordExtras: expect.objectContaining({ purpose: 'conversation', conversationId: 'c1', agentKey: 'agent', origin: 'agent_output' }),
    }));
  });

  it('is stored byte for byte: no text copy is made of what the agent wrote (a markdown file included)', async () => {
    await save({ contentType: 'text/markdown' }, Buffer.from('# r\n\nline 1\n'));
    expect(hoisted.uploadFile).toHaveBeenCalledWith('tenant_x', 't1', 'p1', expect.objectContaining({ convertToMarkdown: false }));
  });

  it('goes through the same quota checks an upload does, before anything is stored', async () => {
    await save({ tokenId: 'tok-1' });
    expect(hoisted.perRequest).toHaveBeenCalledWith(expect.objectContaining({ domain: 'file', resourceKey: 'docs', userId: 'u1', tokenId: 'tok-1' }), { fileSize: 5, filesPerRequest: 1 });
    expect(hoisted.rate).toHaveBeenCalledWith(expect.anything(), { files: 1, requests: 1, storageBytes: 5 });
    expect(hoisted.resource).toHaveBeenCalledWith(expect.anything(), 'filesTotal', 3);

    hoisted.uploadFile.mockClear();
    hoisted.resource.mockResolvedValue({ allowed: false, reason: 'filesTotal limit reached' });
    expect(await save().catch((e) => e)).toMatchObject({ status: 429, code: 'quota_exceeded', message: 'filesTotal limit reached' });
    hoisted.resource.mockResolvedValue({ allowed: true });
    hoisted.perRequest.mockResolvedValue({ allowed: true, effectiveLimits: { quotas: { maxStorageBytes: 1002 } } });
    expect(await save().catch((e) => e)).toMatchObject({ status: 429, message: expect.stringContaining('storageBytes limit exceeded (1005/1002)') });
    expect(hoisted.uploadFile).not.toHaveBeenCalled();
  });

  it('holds a file to the size it was given, else to the agent’s file size', async () => {
    expect(await save({ maxFileBytes: 4 }).catch((e) => e)).toMatchObject({ status: 413, code: 'file_too_large', message: expect.stringContaining('limit for files an agent writes') });
    await expect(save({ maxFileBytes: 5 })).resolves.toBeTruthy();
    expect(await saveAgentOutputFile({
      scope, conversation, agentConfig: { modelKey: 'm', attachments: { bucketKey: 'docs', maxFileSizeMb: 0.00001 } },
      fileName: 'r.md', contentType: 'text/markdown', data: Buffer.alloc(20, 1), actorId: 'u1',
    }).catch((e) => e)).toMatchObject({ status: 413 });
  });

  it('counts the files of a turn against its cap, and a refused file is not counted', async () => {
    const turn = { saved: 0, maxFiles: 2 };
    await save({ turn });
    hoisted.perRequest.mockResolvedValueOnce({ allowed: false, reason: 'nope' });
    await save({ turn }).catch(() => undefined);
    expect(turn.saved).toBe(1);
    await save({ turn });
    expect(turn.saved).toBe(2);
    hoisted.perRequest.mockClear();
    expect(await save({ turn }).catch((e) => e)).toMatchObject({ status: 409, code: 'too_many_files', message: 'At most 2 files can be created in one turn.' });
    expect(hoisted.perRequest).not.toHaveBeenCalled();
  });

  it('does not use up the person’s file count', async () => {
    hoisted.db.listFileRecordsByConversation.mockResolvedValue([
      fileRecord('out-1', { origin: 'agent_output' }), fileRecord('out-2', { origin: 'agent_output' }), fileRecord('mine'),
    ]);
    const upload = () => uploadSessionFile({
      scope, conversation, agentConfig: { modelKey: 'm', attachments: { enabled: true, bucketKey: 'docs', maxFiles: 2 } },
      fileName: 'a.txt', contentType: 'text/plain', data: Buffer.from('a'), actor: { userId: 'u1', licenseType: 'FREE' },
    });
    hoisted.uploadFile.mockResolvedValue({ record: { id: 'f2', name: 'a.txt', contentType: 'text/plain', size: 1, markdownStatus: 'succeeded', bucketKey: 'docs', key: 'k2' } });
    await expect(upload()).resolves.toMatchObject({ id: 'f2' });
    hoisted.db.listFileRecordsByConversation.mockResolvedValue([fileRecord('mine'), fileRecord('mine-2')]);
    expect(await upload().catch((e) => e)).toMatchObject({ status: 409, code: 'too_many_files' });
  });

  it('is never put on the person’s next message', async () => {
    hoisted.db.listFileRecordsByConversation.mockResolvedValue([fileRecord('made', { origin: 'agent_output' }), fileRecord('uploaded')]);
    expect((await findUnsentSessionFiles(scope, { _id: 'c1', messages: [] })).map((record) => String(record._id))).toEqual(['uploaded']);
  });

  describe('appending', () => {
    const own = (overrides: Partial<IFileRecord> = {}) => fileRecord('made', { origin: 'agent_output', agentKey: 'agent', name: 'notes.md', size: 5, key: 'obj/made.md', ...overrides });
    const append = (extra: Record<string, unknown> = {}) => appendAgentOutputFile({
      scope, conversation, fileId: 'made', data: Buffer.from(' more'), actorId: 'u1', maxFileBytes: 1000, ...extra,
    });

    beforeEach(() => {
      hoisted.db.findFileRecordById.mockResolvedValue(own());
      hoisted.downloads.set('obj/made.md', 'hello');
      hoisted.replaceFileContent.mockImplementation(async (_d: string, _t: string, _p: string, _b: string, _k: string, input: { data: Buffer }) => ({
        id: 'made', _id: 'made', name: 'notes.md', contentType: 'text/markdown', size: input.data.length,
      }));
    });

    it('adds the text after the current end, in place, and reports the new size', async () => {
      const result = await append();
      expect(hoisted.replaceFileContent).toHaveBeenCalledTimes(1);
      const [, , , bucket, key, input] = hoisted.replaceFileContent.mock.calls[0]!;
      expect([bucket, key, input.data.toString()]).toEqual(['docs', 'obj/made.md', 'hello more']);
      expect(result).toMatchObject({ fileId: 'made', size: 10, origin: 'agent_output' });
      // Rewritten as bytes: no converted copy of the grown file replaces what the agent wrote.
      expect(input).toMatchObject({ convertToMarkdown: false });
    });

    it('is only for a file of this session that this agent wrote: an upload, another agent’s file or a missing one is refused', async () => {
      for (const record of [own({ origin: undefined }), own({ agentKey: 'someone-else' }), own({ conversationId: 'other' }), null]) {
        hoisted.db.findFileRecordById.mockResolvedValue(record);
        expect(await append().catch((e) => e), String(record?.origin)).toMatchObject({ status: 404, code: 'file_not_found' });
      }
      expect(hoisted.replaceFileContent).not.toHaveBeenCalled();
    });

    it('is only for the text types: a binary file the sandbox produced is left alone', async () => {
      hoisted.db.findFileRecordById.mockResolvedValue(own({ name: 'chart.png', contentType: 'image/png' }));
      expect(await append().catch((e) => e)).toMatchObject({ status: 415, code: 'unsupported_file_type' });
      expect(hoisted.replaceFileContent).not.toHaveBeenCalled();
    });

    it('keeps the grown file within the size cap and the project’s storage quota, checked on the growth only', async () => {
      expect(await append({ maxFileBytes: 9 }).catch((e) => e)).toMatchObject({ status: 413, code: 'file_too_large' });
      hoisted.perRequest.mockResolvedValue({ allowed: true, effectiveLimits: { quotas: { maxStorageBytes: 1004 } } });
      expect(await append().catch((e) => e)).toMatchObject({ status: 429, message: expect.stringContaining('storageBytes limit exceeded (1005/1004)') });
      hoisted.perRequest.mockResolvedValue(allowed);
      await append();
      // The file already exists: no new file for the rate or the total-files limit.
      expect(hoisted.rate).toHaveBeenLastCalledWith(expect.anything(), { files: 0, requests: 1, storageBytes: 5 });
      expect(hoisted.resource).not.toHaveBeenCalled();
      expect(hoisted.replaceFileContent).toHaveBeenCalledTimes(1);
    });
  });
});

describe('OCR for uploads (attachments.ocr)', () => {
  const bucket = { key: 'docs', providerKey: 'disk', status: 'active' };
  const provider = { key: 'disk', type: 'file', status: 'active' };
  const allowed = { allowed: true, effectiveLimits: { quotas: {} }, tenantId: 't1' };
  const actor = { userId: 'u1', licenseType: 'FREE' };
  const conversation = { _id: 'c1', agentKey: 'agent' };
  const OCR = { mode: 'auto' as const, languages: ['tr'], maxPages: 10 };
  const on = (attachments: Record<string, unknown> = {}) => ({ enabled: true, bucketKey: 'docs', ...attachments });
  const png = Buffer.from('89504e47', 'hex');

  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.downloads.clear();
    hoisted.db.listFileRecordsByConversation.mockResolvedValue([]);
    hoisted.db.countFileRecords.mockResolvedValue(3);
    hoisted.db.sumFileRecordBytes.mockResolvedValue(1000);
    hoisted.db.findFileBucketByKey.mockResolvedValue(bucket);
    hoisted.db.findProviderByKey.mockResolvedValue(provider);
    hoisted.perRequest.mockResolvedValue(allowed);
    hoisted.rate.mockResolvedValue({ allowed: true });
    hoisted.resource.mockResolvedValue({ allowed: true });
    hoisted.uploadFile.mockResolvedValue({ record: { id: 'f1', name: 'a.png', contentType: 'image/png', size: 4, markdownStatus: 'succeeded', bucketKey: 'docs', key: 'k' } });
  });

  const upload = (attachments: Record<string, unknown>, fileName: string, contentType: string, data: Buffer = png) => uploadSessionFile({
    scope, conversation, agentConfig: { modelKey: 'm', attachments: on(attachments) }, fileName, contentType, data, actor,
  });
  const uploaded = () => hoisted.uploadFile.mock.calls.at(-1)![3];

  describe('the settings', () => {
    it('are carried sanitised by the resolver, and absent when the agent has none', () => {
      expect(resolveAttachmentsConfig({ enabled: true }).ocr).toBeUndefined();
      expect(resolveAttachmentsConfig({ ocr: { mode: 'always', modelKey: ' ocr-1 ', languages: ['TR', 'tr', 'x1', 5], maxPages: 3.5, images: true } as never }).ocr)
        .toEqual({ mode: 'always', modelKey: 'ocr-1', languages: ['tr'], images: true });
      // A stored value that bypassed the save check is read as "off", never as an error.
      expect(resolveAttachmentsConfig({ ocr: { mode: 'sometimes' } as never }).ocr).toEqual({ mode: 'off' });
      expect(resolveAttachmentsConfig({ ocr: 'yes' as never }).ocr).toBeUndefined();
      expect(resolveAttachmentsConfig({ ocr: [] as never }).ocr).toBeUndefined();
    });

    it('hold a picture to the document limit only when OCR reads pictures', () => {
      const small = { maxFileSizeMb: 20, maxBytes: 1_000_000 };
      expect(maxUploadBytes(resolveAttachmentsConfig(small), 'image/png')).toBe(1_000_000);
      expect(maxUploadBytes(resolveAttachmentsConfig({ ...small, ocr: { mode: 'auto' } }), 'image/png')).toBe(1_000_000);
      expect(maxUploadBytes(resolveAttachmentsConfig({ ...small, ocr: { mode: 'off', images: true } }), 'image/png')).toBe(1_000_000);
      expect(maxUploadBytes(resolveAttachmentsConfig({ ...small, ocr: { mode: 'auto', images: true } }), 'image/png')).toBe(20 * 1024 * 1024);
      expect(fileTooLargeMessage(resolveAttachmentsConfig({ ...small, ocr: { mode: 'auto', images: true } }), 'image/png')).toBe('File exceeds the 20 MB limit of this agent.');
      expect(fileTooLargeMessage(resolveAttachmentsConfig(small), 'image/png')).toContain('cannot be shown to the model');
    });
  });

  describe('at upload', () => {
    it('without OCR the request is as before, plus placeholders for pictures inside documents', async () => {
      await upload({}, 'a.txt', 'text/plain', Buffer.from('a'));
      expect(uploaded()).toMatchObject({ convertToMarkdown: true, extraction: { images: 'placeholder' } });
      expect(uploaded().extraction).not.toHaveProperty('ocr');
    });

    it('with OCR on, a document is converted with the agent’s OCR settings', async () => {
      await upload({ ocr: OCR }, 'scan.pdf', 'application/pdf', Buffer.from('%PDF'));
      expect(uploaded()).toMatchObject({ convertToMarkdown: true, extraction: { ocr: OCR, images: 'placeholder' } });
    });

    it('with OCR switched off the settings are not passed', async () => {
      await upload({ ocr: { mode: 'off', modelKey: 'ocr-1', images: true } }, 'scan.pdf', 'application/pdf', Buffer.from('%PDF'));
      expect(uploaded().extraction).toEqual({ images: 'placeholder' });
    });

    it('a picture is not converted unless OCR is on AND reads pictures', async () => {
      await upload({}, 'a.png', 'image/png');
      expect(uploaded().convertToMarkdown).toBe(false);
      await upload({ ocr: OCR }, 'a.png', 'image/png');
      expect(uploaded().convertToMarkdown).toBe(false);
      await upload({ ocr: { mode: 'off', images: true } }, 'a.png', 'image/png');
      expect(uploaded().convertToMarkdown).toBe(false);
      await upload({ ocr: { ...OCR, images: true } }, 'a.png', 'image/png');
      expect(uploaded()).toMatchObject({ convertToMarkdown: true, extraction: { ocr: { ...OCR, images: true } } });
    });

    it('a picture format OCR cannot read (svg, heic) is never converted', async () => {
      await upload({ ocr: { ...OCR, images: true } }, 'logo.svg', 'image/svg+xml');
      expect(uploaded().convertToMarkdown).toBe(false);
      await upload({ ocr: { ...OCR, images: true } }, 'shot.heic', 'image/heic');
      expect(uploaded().convertToMarkdown).toBe(false);
      await upload({ ocr: { ...OCR, images: true } }, 'scan.tiff', 'image/tiff');
      expect(uploaded().convertToMarkdown).toBe(true);
    });

    it('a picture past the image size limit is accepted for OCR, and refused without it', async () => {
      const big = Buffer.alloc(2_000_000, 1);
      const refused = await upload({ maxBytes: 1_000_000 }, 'big.png', 'image/png', big).catch((e) => e);
      expect(refused).toBeInstanceOf(AgentAttachmentError);
      expect(refused.status).toBe(413);
      await upload({ maxBytes: 1_000_000, ocr: { ...OCR, images: true } }, 'big.png', 'image/png', big);
      expect(uploaded().convertToMarkdown).toBe(true);
    });
  });

  describe('reading a picture back', () => {
    const picture = (id: string, overrides: Partial<IFileRecord> = {}) => fileRecord(id, {
      name: `${id}.png`, contentType: 'image/png', markdownStatus: 'succeeded', markdownKey: `${id}.md`, size: 100, ...overrides,
    });
    const cfg = resolveAttachmentsConfig({ enabled: true, bucketKey: 'docs', inlineMaxTokens: 1000, ocr: { mode: 'auto', images: true } });

    it('readFileText gives the markdown copy of a picture, and still nothing for one that has none', async () => {
      hoisted.downloads.set('p:md', '# Invoice 42');
      expect(await readFileText(scope, picture('p', { key: 'p' }))).toBe('# Invoice 42');
      expect(await readFileText(scope, picture('q', { key: 'q', markdownStatus: 'skipped', markdownKey: undefined }))).toBeNull();
      expect(await readFileText(scope, picture('r', { key: 'r', markdownStatus: 'failed', markdownKey: undefined }))).toBeNull();
    });

    it('a model with vision is shown the picture, with no second copy as text', async () => {
      hoisted.downloads.set('p:md', '# Invoice 42');
      const out = await assembleTurnAttachments({ scope, records: [picture('p', { key: 'p' })], cfg, supportsVision: true });
      expect(out.images.map((image) => image.fileId)).toEqual(['p']);
      expect(out.block).not.toContain('Invoice 42');
      expect(out.mode).toBe('none');
    });

    it('a model without vision gets the text OCR read instead of the "cannot read images" note', async () => {
      hoisted.downloads.set('p:md', '# Invoice 42');
      const out = await assembleTurnAttachments({ scope, records: [picture('p', { key: 'p' })], cfg, supportsVision: false });
      expect(out.images).toEqual([]);
      expect(out.mode).toBe('inline');
      expect(out.block).toContain('<document name="p.png" id="p">\n# Invoice 42\n</document>');
      expect(out.block).not.toContain('cannot read images');
    });

    it('a model without vision keeps the note when OCR found nothing or is not there', async () => {
      hoisted.downloads.set('e:md', '  \n');
      const empty = await assembleTurnAttachments({ scope, records: [picture('e', { key: 'e' })], cfg, supportsVision: false });
      expect(empty.block).toContain('cannot read images');
      const none = await assembleTurnAttachments({ scope, records: [picture('n', { key: 'n', markdownStatus: 'skipped', markdownKey: undefined })], cfg, supportsVision: false });
      expect(none.block).toContain('cannot read images');
    });

    it('a picture too big for one request is read as text even by a model with vision', async () => {
      hoisted.downloads.set('p:md', '# Big scan');
      const big = picture('p', { key: 'p', size: cfg.maxBytes + 1 });
      const out = await assembleTurnAttachments({ scope, records: [big], cfg, supportsVision: true });
      expect(out.images).toEqual([]);
      expect(out.block).toContain('# Big scan');
      // No text to fall back on: shown as before (the model call turns it into a "too large" placeholder).
      const bare = await assembleTurnAttachments({ scope, records: [picture('b', { key: 'b', size: cfg.maxBytes + 1, markdownStatus: 'skipped', markdownKey: undefined })], cfg, supportsVision: true });
      expect(bare.images.map((image) => image.fileId)).toEqual(['b']);
    });

    it('a format no provider takes (tiff) is read as text when OCR has it, else noted as before', async () => {
      hoisted.downloads.set('t:md', 'Scanned tiff text');
      const tiff = fileRecord('t', { key: 't', name: 'scan.tiff', contentType: 'image/tiff', markdownStatus: 'succeeded', markdownKey: 't.md' });
      const read = await assembleTurnAttachments({ scope, records: [tiff], cfg, supportsVision: true });
      expect(read.block).toContain('Scanned tiff text');
      expect(read.block).not.toContain('not supported by the model');
      const bare = await assembleTurnAttachments({ scope, records: [{ ...tiff, markdownStatus: 'skipped', markdownKey: undefined }], cfg, supportsVision: true });
      expect(bare.block).toContain('is not supported by the model');
    });

    it('an unreadable copy never fails the turn', async () => {
      const out = await assembleTurnAttachments({ scope, records: [picture('gone', { key: 'gone' })], cfg, supportsVision: false });
      expect(out.warnings).toEqual(['File "gone.png" could not be read.']);
      expect(out.block).toContain('cannot read images');
    });
  });

  it('the availability of an agent carries the resolved OCR settings', () => {
    const availability = attachmentsAvailability({ modelKey: 'm', attachments: on({ ocr: OCR }) });
    expect(availability).toMatchObject({ available: true, cfg: { ocr: OCR } });
  });
});
