/**
 * Where an answer ran, as every database provider keeps it: the concrete model that produced an assistant
 * message (`producedBy`: the person's device, the fallback that stood in for it, or a plain model) and the person's
 * device a Cowork call ran on (`steps[].device`). A message or step without them reads back without them.
 */

import { beforeEach, expect, it } from 'vitest';
import type { IAgentConversationMessage } from '@/lib/database/provider/types.domain';
import { describeForEachProvider } from './db-parity.helper';
import { readConversation } from '../helpers/conversationMessages';

describeForEachProvider('An answer keeps where it ran', (getDb) => {
  let tenantId: string;
  const projectId = 'proj-1';

  beforeEach(async () => {
    const slug = `src-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const dbName = `tenant_${slug}`;
    const db = getDb();
    const tenant = await db.createTenant({ companyName: 'Acme', slug, dbName, licenseType: 'FREE', ownerId: 'pending' });
    tenantId = String(tenant._id);
    await db.switchToTenant(dbName);
  });

  const conversation = async () => getDb().createAgentConversation({
    tenantId, projectId, agentKey: 'bot', createdBy: 'ann', metadata: { source: 'portal' },
  } as never);

  const at = new Date('2026-11-27T10:00:00.000Z');
  const answer = (extra: Partial<IAgentConversationMessage>): IAgentConversationMessage => ({
    role: 'assistant', content: 'Done.', timestamp: at, ...extra,
  });

  it('keeps the device and model of an answer, and the device of each Cowork step', async () => {
    const db = getDb();
    const created = await conversation();
    const id = String(created._id);
    await db.appendAgentConversationMessages(id, [
        { role: 'user', content: 'Read a.txt', timestamp: at },
        answer({
          producedBy: { modelKey: 'on-device-qwen', providerKey: 'device', route: 'device', device: { id: 'dev-1', name: 'Ayşe\'s MacBook' } },
          steps: [
            { name: 'cowork_read_file', args: { path: 'a.txt' }, status: 'success', device: { id: 'dev-2', name: 'Mac Studio' } },
            { name: 'web_search', args: { q: 'x' }, status: 'success' },
          ],
        }),
    ]);

    const read = await readConversation(db, id);
    const stored = read!.messages[1];
    expect(stored.producedBy).toEqual({ modelKey: 'on-device-qwen', providerKey: 'device', route: 'device', device: { id: 'dev-1', name: 'Ayşe\'s MacBook' } });
    expect(stored.steps?.[0].device).toEqual({ id: 'dev-2', name: 'Mac Studio' });
    expect(stored.steps?.[1]).not.toHaveProperty('device');
    expect(read!.messages[0]).not.toHaveProperty('producedBy');
  });

  it('keeps a fallback answer with the device model it stood in for, and a plain model answer as just the model', async () => {
    const db = getDb();
    const id = String((await conversation())._id);
    await db.appendAgentConversationMessages(id, [
        { role: 'user', content: 'one', timestamp: at },
        answer({ producedBy: { modelKey: 'gpt-cloud', providerKey: 'prov-cloud', route: 'fallback', forModelKey: 'on-device-qwen' } }),
        { role: 'user', content: 'two', timestamp: at },
        answer({ producedBy: { modelKey: 'gpt-cloud', route: 'model' } }),
        { role: 'user', content: 'three', timestamp: at },
        answer({}),
    ]);

    const messages = (await readConversation(db, id)).messages;
    expect(messages[1].producedBy).toEqual({ modelKey: 'gpt-cloud', providerKey: 'prov-cloud', route: 'fallback', forModelKey: 'on-device-qwen' });
    expect(messages[3].producedBy).toEqual({ modelKey: 'gpt-cloud', route: 'model' });
    // an answer stored before it was recorded (or with nothing to say) reads back without it
    expect(messages[5].producedBy ?? undefined).toBeUndefined();
  });
});
