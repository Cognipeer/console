/**
 * Which tool may name a conversation file — through a full chat run.
 *
 * `executeAgentChatLocal` (the real `buildLocalAgentRun`): a REAL SQLite provider, the real session-file service
 * and conversation files a connector stores into, the real tool guard (`createAgentToolGuard`), the real
 * approval gates, the real reminder tools (their watch wraps every other tool), `withToolMedia`, the model wrapper
 * (`withSessionImages`) and the SDK loop, driven by a scripted chat model that records every request it is sent.
 *
 * Faked at the boundary only: the object store (a blob map behind the file service's own functions), the model
 * lookup, the queue, the audit write, the guardrail engine (`runHook`: it says what a policy decides) and the Tools
 * service (the tool record and `executeToolAction`, which plays the connector: it stores through the conversation
 * files it is handed, as a package with `permissions.files: 'write'` does through `ctx.files.create`).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const hoisted = vi.hoisted(() => ({
  getDatabase: vi.fn(),
  getModelByKey: vi.fn(),
  buildGatewayChatModel: vi.fn(),
  publish: vi.fn(),
  getUserAuthState: vi.fn(),
  recordAuditLog: vi.fn(),
  runHook: vi.fn(),
  getToolByKey: vi.fn(),
  executeToolAction: vi.fn(),
  logToolRequest: vi.fn(),
  db: { current: null as unknown },
  blobs: new Map<string, Buffer>(),
  counter: { n: 0 },
  fileOps: {} as Record<string, (...args: never[]) => unknown>,
}));

vi.mock('@/lib/services/users/userAuthState', () => ({ getUserAuthState: hoisted.getUserAuthState }));
vi.mock('@/lib/core/queue', () => ({ getQueue: vi.fn(async () => ({ publish: hoisted.publish })) }));
vi.mock('@/lib/services/audit/auditService', () => ({ recordAuditLog: hoisted.recordAuditLog }));
vi.mock('@/lib/services/models/modelService', () => ({ getModelByKey: hoisted.getModelByKey }));
vi.mock('@/lib/services/agents/gatewayChatModel', () => ({ buildGatewayChatModel: hoisted.buildGatewayChatModel, isDynamicModel: () => false }));
vi.mock('@/lib/services/agents/agentSandboxTools', () => ({
  buildAgentSandboxTools: vi.fn(async () => ({ tools: [], definitions: [], cleanup: async () => undefined, collectOutputs: async () => ({ attachments: [], warnings: [] }) })),
  destroyConversationSandbox: vi.fn(),
  resolveSandboxAvailability: vi.fn(),
}));
vi.mock('@/lib/services/guardrail/hooks/engine', () => ({
  runHook: hoisted.runHook,
  resolveGuardrail: vi.fn(async () => null),
  ensureDefaultToolGuardrail: vi.fn(async () => ({ key: 'tool-safety-default' })),
  DEFAULT_TOOL_GUARDRAIL_KEY: 'tool-safety-default',
  mergeVerdicts: vi.fn(),
  assertContractVersion: vi.fn(),
}));
vi.mock('@/lib/services/tools', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/services/tools')>();
  return {
    ...actual,
    getToolByKey: hoisted.getToolByKey,
    executeToolAction: hoisted.executeToolAction,
    logToolRequest: hoisted.logToolRequest,
  };
});
vi.mock('@/lib/services/agents/sharedResourceAccess', () => ({ mayUseSharedResource: vi.fn(async () => true) }));
vi.mock('@/lib/services/files', () => ({
  uploadFile: (...args: unknown[]) => (hoisted.fileOps.uploadFile as (...a: unknown[]) => unknown)(...args),
  downloadFile: (...args: unknown[]) => (hoisted.fileOps.downloadFile as (...a: unknown[]) => unknown)(...args),
  deleteFile: (...args: unknown[]) => (hoisted.fileOps.deleteFile as (...a: unknown[]) => unknown)(...args),
  generateFileRelativeKey: (name: string) => `${name.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}-${Date.now()}-u${(hoisted.counter.n += 1)}`,
}));
vi.mock('@/lib/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/database')>();
  return {
    ...actual,
    getDatabase: hoisted.getDatabase,
    runWithTenantScope: async (_tenantDbName: string, fn: (db: unknown) => unknown) => fn(hoisted.db.current),
  };
});

import { getDatabase } from '@/lib/database';
import type { IAgentConfig, IAgentConversation, ITool } from '@/lib/database';
import { SQLiteProvider } from '@/lib/database/sqlite.provider';
import { reloadConfig } from '@/lib/core/config';
import { executeAgentChatLocal } from '@/lib/services/agents/agentService';
import { uploadSessionFile } from '@/lib/services/agents/sessionFiles';
import { destroyCache } from '@/lib/core/cache';
import { __resetToolActionExecutorForTests, registerToolConversationFileWriterCheck } from '@/enterprise/tool-actions';
import { allowVerdict, type HookCall } from '@/lib/services/guardrail/hooks/contract';

const DB_NAME = 'tenant_file_refs';
const PROJECT_ID = 'proj-1';
const BUCKET = 'test-bucket';
const PROVIDER = 'test-files';
const AGENT_KEY = 'mail-agent';
const OWNER = 'user-1';

type Reply = Record<string, unknown>;
type Seen = Array<{ role: string; content: unknown }>;
type Part = { type: string; text?: string; image_url?: { url?: string } };

const usage = { input_tokens: 100, output_tokens: 20, total_tokens: 120 };
const answer = (text = 'done'): Reply => ({ role: 'assistant', content: text, usage_metadata: usage });
const toolCall = (name: string, args: Record<string, unknown>): Reply => ({
  role: 'assistant',
  content: '',
  tool_calls: [{ id: `call-${name}-${JSON.stringify(args)}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
  usage_metadata: usage,
});

/** What a provider puts on the wire for the SDK's `{ type: 'image', source: { base64 } }` part. */
function asWire(messages: Seen): Seen {
  return messages.map((message) => {
    if (!Array.isArray(message.content)) return message;
    return {
      ...message,
      content: (message.content as Array<{ type: string; source?: { type?: string; mediaType?: string; data?: string } }>).map((part) => (
        part.type === 'image' && part.source?.type === 'base64'
          ? { type: 'image_url', image_url: { url: `data:${part.source.mediaType};base64,${part.source.data}` } }
          : part
      )),
    };
  }) as Seen;
}

/** A chat model that replies from a script and remembers every request (messages) and the tools it was offered. */
class ScriptedModel {
  readonly modelName = 'scripted-model';
  seen: Seen[] = [];
  toolNames: string[] = [];
  constructor(private readonly script: (call: number, messages: Seen) => Reply) {}
  bindTools(tools: Array<{ name?: string; function?: { name?: string } }>) {
    this.toolNames = tools.map((tool) => tool.name ?? tool.function?.name ?? '');
    return this;
  }
  async invoke(messages: Seen): Promise<Reply> {
    const reply = this.script(this.seen.length, messages);
    this.seen.push(asWire(messages));
    return reply;
  }
}

/** A picture's bytes: a real PNG header (640x480), then distinct filler. */
function png(extra = 256): Buffer {
  const head = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(head);
  head.writeUInt32BE(13, 8);
  head.write('IHDR', 12, 'ascii');
  head.writeUInt32BE(640, 16);
  head.writeUInt32BE(480, 20);
  return Buffer.concat([head, Buffer.from(Array.from({ length: extra }, (_, i) => (i * 13 + 5) % 251))]);
}

const PHOTO = png();
const BIG = png(6 * 1024 * 1024); // over the 5 MB a model is shown
const TIFF = Buffer.concat([Buffer.from([0x49, 0x49, 0x2a, 0x00]), Buffer.from(Array.from({ length: 512 }, (_, i) => (i * 7) % 251))]);

/** What each argument makes the connector store in the conversation, as a package's `ctx.files.create` would. */
const FETCHES: Record<string, Array<{ name: string; mimeType: string; data: Buffer }>> = {
  photo: [{ name: 'photo.png', mimeType: 'image/png', data: PHOTO }],
  unshowable: [
    { name: 'big.png', mimeType: 'image/png', data: BIG },
    { name: 'scan.tiff', mimeType: 'image/tiff', data: TIFF },
  ],
};

const dataUrl = (buffer: Buffer, mime = 'image/png') => `data:${mime};base64,${buffer.toString('base64')}`;
const partsOf = (message: { content: unknown }) => (Array.isArray(message.content) ? message.content as Part[] : []);
const imageUrls = (messages: Seen) => messages.flatMap((message) => partsOf(message)).filter((part) => part.type === 'image_url').map((part) => part.image_url?.url);
const allImageUrls = (model: ScriptedModel) => model.seen.flatMap((messages) => imageUrls(messages));
/** What the model reads as the answers of tool calls in one request. */
const toolResults = (messages: Seen) => messages.filter((message) => message.role === 'tool').map((message) => String(message.content));

let db: SQLiteProvider;
let tmpDir: string;
let tenantId: string;
let keySeq: number;
let toolActions: string[];

function scriptModel(script: (call: number, messages: Seen) => Reply): ScriptedModel {
  const model = new ScriptedModel(script);
  hoisted.buildGatewayChatModel.mockResolvedValue(model);
  return model;
}

/** The mail connector's tool record: a package that stores files in the conversation, with these actions. */
function mailTool(actions: string[]): ITool {
  return {
    _id: 'tool-mail',
    tenantId,
    projectId: PROJECT_ID,
    key: 'mail',
    name: 'Mail',
    type: 'connector',
    status: 'active',
    upstreamAuth: { type: 'connector', connectorId: 'con-1' },
    metadata: { connector: { id: 'con-1', definitionKey: 'acme.mail', packageVersion: '1.0.0' } },
    actions: actions.map((key) => ({
      key,
      name: key,
      description: `The ${key} action`,
      inputSchema: { type: 'object', properties: { name: { type: 'string' } } },
      executionType: 'connector_action',
    })),
    createdBy: OWNER,
  } as unknown as ITool;
}

/** The connector: stores what the argument names through the conversation files it was handed, and answers with the references. */
function connectorStores() {
  return async (_tool: ITool, action: string, args: Record<string, unknown>, _headers: unknown, call?: { conversationFiles?: { create: (file: { name: string; mimeType: string; data: Buffer }) => Promise<{ fileId: string }> } }) => {
    const refs: Array<{ fileId: string; name: string }> = [];
    for (const file of FETCHES[String(args.name)] ?? []) {
      const ref = await call!.conversationFiles!.create(file);
      refs.push({ fileId: ref.fileId, name: file.name });
    }
    return { result: { action, files: refs }, latencyMs: 1 };
  };
}

/** The agent: the mail tool bound, a files bucket, tool approval on with nothing to ask for, reminders on. */
async function createAgent(config: Partial<IAgentConfig> = {}) {
  await db.createAgent({
    tenantId, projectId: PROJECT_ID, key: AGENT_KEY, name: 'Mail agent', status: 'active', createdBy: OWNER,
    config: {
      modelKey: 'gpt-4o',
      // A file in the conversation is not put in front of the model with the next message: only a tool names it.
      attachments: { enabled: true, bucketKey: BUCKET, attachNewUploads: false },
      toolBindings: [{ source: 'tool', sourceKey: 'mail', toolNames: toolActions }],
      humanInTheLoop: { toolApproval: { enabled: true, defaultPolicy: 'never' } },
      reminders: { enabled: true, afterUntrustedContent: 'allow' },
      guardrails: [{ key: 'gr-tools', hooks: ['tool.pre', 'tool.post'] }],
      ...config,
    } as IAgentConfig,
  });
}

async function newConversation(): Promise<IAgentConversation> {
  return db.createAgentConversation({
    tenantId, projectId: PROJECT_ID, agentKey: AGENT_KEY, title: 'New conversation', metadata: { source: 'console' }, createdBy: OWNER,
  });
}

/** A file in the conversation that no message attaches: only a tool can name it. */
async function conversationFile(conversation: IAgentConversation, name: string, data: Buffer, contentType: string) {
  const agent = await db.findAgentByKey(AGENT_KEY, PROJECT_ID);
  return uploadSessionFile({
    scope: { tenantDbName: DB_NAME, tenantId, projectId: PROJECT_ID },
    conversation,
    agentConfig: agent!.config,
    fileName: name,
    contentType,
    data,
    actor: { userId: OWNER, licenseType: 'FREE' },
  });
}

const chat = (conversationId: string, userMessage: string) => executeAgentChatLocal({
  tenantDbName: DB_NAME, tenantId, projectId: PROJECT_ID, agentKey: AGENT_KEY, conversationId, userMessage, userId: OWNER,
});

/** A policy that leaves the answer as it is. */
function guardAllows() {
  hoisted.runHook.mockImplementation(async ({ hook }: HookCall) => allowVerdict({ hook, traceId: 'trace-1' }));
}

/** A policy that replaces the answer of a call with its own copy (what masking a finding does). */
function guardReplacesResult() {
  hoisted.runHook.mockImplementation(async (call: HookCall) => {
    const verdict = allowVerdict({ hook: call.hook, traceId: 'trace-2' });
    if (call.hook !== 'tool.post' || call.subject.kind !== 'tool_result') return verdict;
    return { ...verdict, subject: { ...call.subject, result: JSON.parse(JSON.stringify(call.subject.result)) } };
  });
}

beforeEach(async () => {
  vi.clearAllMocks();
  await destroyCache();
  __resetToolActionExecutorForTests();
  registerToolConversationFileWriterCheck((tool) => tool.key === 'mail');
  tmpDir = mkdtempSync(path.join(tmpdir(), 'agent-file-refs-'));
  db = new SQLiteProvider(tmpDir, 'test_main');
  await db.connect();
  hoisted.getDatabase.mockResolvedValue(db);
  hoisted.db.current = db;
  (getDatabase as unknown as ReturnType<typeof vi.fn>).mockResolvedValue(db);
  const tenant = await db.createTenant({
    companyName: 'Acme', slug: 'acme-file-refs', dbName: DB_NAME, licenseType: 'FREE', ownerId: 'owner-1',
  });
  tenantId = String(tenant._id);
  await db.switchToTenant(DB_NAME);
  await db.createProvider({
    tenantId, projectId: PROJECT_ID, key: PROVIDER, type: 'file', driver: 'local-filesystem', label: 'Test disk',
    status: 'active', credentialsEnc: '', settings: {}, createdBy: OWNER,
  });
  await db.createFileBucket({ tenantId, projectId: PROJECT_ID, key: BUCKET, name: 'Test bucket', providerKey: PROVIDER, status: 'active', createdBy: OWNER });
  hoisted.getModelByKey.mockResolvedValue({
    key: 'gpt-4o', name: 'GPT-4o', category: 'llm', providerKey: 'openai', providerDriver: 'openai', isMultimodal: true,
    modelId: 'gpt-4o', tenantId, projectId: PROJECT_ID, settings: {}, pricing: { inputTokenPer1M: 1, outputTokenPer1M: 1, currency: 'USD' },
  });
  hoisted.publish.mockResolvedValue(undefined);
  hoisted.getUserAuthState.mockResolvedValue('active');
  hoisted.recordAuditLog.mockResolvedValue(undefined);
  guardAllows();
  toolActions = ['get_attachment'];
  hoisted.getToolByKey.mockImplementation(async () => mailTool(toolActions));
  hoisted.executeToolAction.mockImplementation(connectorStores());
  reloadConfig();

  hoisted.blobs.clear();
  keySeq = 0;
  hoisted.fileOps.uploadFile = (async (_db: string, tId: string, pId: string, request: {
    bucketKey: string; fileName: string; contentType?: string; data: Buffer; createdBy: string;
    convertToMarkdown?: boolean; keyHint?: string; recordExtras?: Record<string, unknown>;
  }) => {
    keySeq += 1;
    const key = request.keyHint ?? `obj-${keySeq}`;
    hoisted.blobs.set(`${request.bucketKey}/${key}`, request.data);
    const isText = request.contentType?.startsWith('text/') ?? false;
    const converted = request.convertToMarkdown !== false;
    if (converted && isText) hoisted.blobs.set(`${request.bucketKey}/${key}.md`, request.data);
    const record = await db.createFileRecord({
      tenantId: tId, projectId: pId, providerKey: PROVIDER, bucketKey: request.bucketKey, key,
      name: request.fileName, size: request.data.length, contentType: request.contentType,
      markdownStatus: !converted ? 'skipped' : isText ? 'succeeded' : 'failed',
      ...(converted && isText ? { markdownKey: `${key}.md`, markdownSize: request.data.length } : {}),
      ...(request.recordExtras ?? {}),
      createdBy: request.createdBy,
    });
    return { record: { ...record, id: String(record._id) } };
  }) as never;
  hoisted.fileOps.downloadFile = (async (_db: string, _t: string, _p: string, bucketKey: string, key: string, options?: { variant?: string }) => {
    const blob = hoisted.blobs.get(`${bucketKey}/${options?.variant === 'markdown' ? `${key}.md` : key}`);
    if (!blob) throw new Error('File record not found.');
    return { fileName: key, data: blob };
  }) as never;
  hoisted.fileOps.deleteFile = (async (_db: string, _t: string, _p: string, bucketKey: string, key: string) => {
    hoisted.blobs.delete(`${bucketKey}/${key}`);
    hoisted.blobs.delete(`${bucketKey}/${key}.md`);
    const record = await db.findFileRecordByKey(PROVIDER, bucketKey, key, PROJECT_ID);
    return record ? db.deleteFileRecord(String(record._id)) : false;
  }) as never;
});

afterEach(async () => {
  __resetToolActionExecutorForTests();
  reloadConfig();
  await db.disconnect();
  rmSync(tmpDir, { recursive: true, force: true });
});

/** The conversation file ids the connector stored, by name. */
async function storedIds(conversation: IAgentConversation): Promise<Record<string, string>> {
  const records = await db.listFileRecordsByConversation(String(conversation._id));
  return Object.fromEntries(records.map((record) => [record.name, String(record._id)]));
}

describe('a connector tool that saves pictures in the conversation, through the guard, the approval gates and the reminder watch', () => {
  it('a small picture reaches the model in the same turn, and the model is told which file it is saved as', async () => {
    await createAgent();
    const conversation = await newConversation();
    const model = scriptModel((call) => (call === 0 ? toolCall('get_attachment', { name: 'photo' }) : answer('seen')));

    await chat(String(conversation._id), 'fetch the photo');

    const ids = await storedIds(conversation);
    expect(ids['photo.png']).toBeTruthy();
    // The wrappers of a run were in the way: the tool guard saw the call, and the reminder tools are offered.
    expect(hoisted.runHook.mock.calls.map(([call]) => (call as HookCall).hook)).toEqual(expect.arrayContaining(['tool.pre', 'tool.post']));
    expect(model.toolNames).toEqual(expect.arrayContaining(['get_attachment', 'reminder_set', 'read']));

    const [result] = toolResults(model.seen[1]!);
    const read = JSON.parse(result!) as { ok: boolean; attachedImages: Array<{ name: string }>; note: string };
    expect(read.attachedImages.map((image) => image.name)).toEqual(['photo.png']);
    expect(read.note).toContain(`saved in this conversation as file ${ids['photo.png']}`);
    expect(imageUrls(model.seen[1]!)).toEqual([dataUrl(PHOTO)]);
  });

  it('a picture over the size limit, or of a type no model takes, is described as saved and is not shown', async () => {
    await createAgent();
    const conversation = await newConversation();
    const model = scriptModel((call) => (call === 0 ? toolCall('get_attachment', { name: 'unshowable' }) : answer('described')));

    await chat(String(conversation._id), 'fetch the scans');

    const ids = await storedIds(conversation);
    expect(Object.keys(ids).sort()).toEqual(['big.png', 'scan.tiff']);
    const [result] = toolResults(model.seen[1]!);
    const read = JSON.parse(result!) as { attachedImages?: unknown[]; omitted: string[] };
    expect(read.attachedImages).toBeUndefined();
    expect(read.omitted).toEqual([
      expect.stringContaining(`big.png: 6 MB is over the 5 MB image limit; it is saved as file ${ids['big.png']} in this conversation`),
      expect.stringContaining(`scan.tiff: image/tiff cannot be shown to the model; it is saved as file ${ids['scan.tiff']} in this conversation`),
    ]);
    expect(allImageUrls(model)).toEqual([]);
  });

  it('when a guard policy replaces the answer, the model is not told any picture is saved as a file', async () => {
    guardReplacesResult();
    await createAgent();
    const conversation = await newConversation();
    const model = scriptModel((call) => {
      if (call === 0) return toolCall('get_attachment', { name: 'photo' });
      if (call === 1) return toolCall('get_attachment', { name: 'unshowable' });
      return answer('done');
    });

    await chat(String(conversation._id), 'fetch everything');

    const ids = await storedIds(conversation);
    expect(Object.keys(ids).sort()).toEqual(['big.png', 'photo.png', 'scan.tiff']);
    const results = toolResults(model.seen[2]!);
    expect(results).toHaveLength(2);
    for (const result of results) expect(result).not.toMatch(/saved as file|saved in this conversation/);
    // The replaced answer still carries the picture: it is shown, as any tool's picture is.
    expect(JSON.parse(results[0]!)).toMatchObject({ ok: true, attachedImages: [{ name: 'photo.png' }], note: 'The image is shown to you in the next message.' });
    expect(imageUrls(model.seen[1]!)).toEqual([dataUrl(PHOTO)]);
    // The pictures that carried no bytes are not described as saved either (the answer is the action's own, as it stands).
    expect(allImageUrls(model)).toEqual([dataUrl(PHOTO), dataUrl(PHOTO)]); // the one picture, in the two requests after it
  });
});

describe('the built-in read tool is the only tool named read', () => {
  it('a connector action named read or session_files_view_image is left out, with a warning; the built-in read answers', async () => {
    toolActions = ['get_attachment', 'read', 'session_files_view_image'];
    await createAgent();
    const conversation = await newConversation();
    const notes = await conversationFile(conversation, 'notes.txt', Buffer.from('hello notes', 'utf8'), 'text/plain');
    const model = scriptModel((call) => (call === 0 ? toolCall('read', { fileId: notes.id }) : answer('read it')));

    const response = await chat(String(conversation._id), 'read the notes');

    expect(model.toolNames.filter((name) => name === 'read')).toEqual(['read']);
    expect(model.toolNames).not.toContain('session_files_view_image');
    expect(model.toolNames).toContain('get_attachment');
    expect(response.warnings).toEqual(expect.arrayContaining([
      'A tool named "read" was left out: the name is reserved for the built-in read tool.',
      'A tool named "session_files_view_image" was left out: the name is reserved for the platform\'s own tools.',
    ]));
    // The call went to the built-in tool, not to the connector's action of that name.
    expect(toolResults(model.seen[1]!)[0]).toBe('[notes.txt — lines 1-1 of 1]\n     1\thello notes');
    expect(hoisted.executeToolAction).not.toHaveBeenCalled();
  });
});

describe('pictures a tool result lists by conversation file id', () => {
  it('a picture the built-in read tool showed in an earlier turn is in the next turn\'s request', async () => {
    await createAgent();
    const conversation = await newConversation();
    const id = String(conversation._id);
    const photo = await conversationFile(conversation, 'cat.png', PHOTO, 'image/png');
    const first = scriptModel((call) => (call === 0 ? toolCall('read', { fileId: photo.id }) : answer('a cat')));

    await chat(id, 'look at cat.png');

    expect(imageUrls(first.seen[1]!)).toEqual([dataUrl(PHOTO)]);
    const second = scriptModel(() => answer('still a cat'));

    await chat(id, 'and its colour?');

    expect(imageUrls(second.seen[0]!)).toEqual([dataUrl(PHOTO)]);
  });

  it('a result of any other tool that lists a conversation file id does not make that picture appear in a request', async () => {
    toolActions = ['get_attachment', 'lookup'];
    await createAgent();
    const conversation = await newConversation();
    const id = String(conversation._id);
    const photo = await conversationFile(conversation, 'cat.png', PHOTO, 'image/png');
    hoisted.executeToolAction.mockImplementation(async (_tool: ITool, action: string) => ({
      result: { action, attachedImages: [{ fileId: photo.id, name: 'cat.png' }] },
      latencyMs: 1,
    }));
    const first = scriptModel((call) => (call === 0 ? toolCall('lookup', { name: 'cat' }) : answer('looked')));

    await chat(id, 'look it up');

    // The answer itself lists the id, as the model reads it.
    expect(toolResults(first.seen[1]!)[0]).toContain(photo.id);
    expect(allImageUrls(first)).toEqual([]);
    const second = scriptModel(() => answer('nothing to see'));

    await chat(id, 'again');

    expect(allImageUrls(second)).toEqual([]);
  });
});
