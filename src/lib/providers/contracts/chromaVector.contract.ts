import type { ProviderContract } from '../types';
import type {
  CreateVectorIndexInput,
  VectorIndexHandle,
  VectorProviderRuntime,
  VectorQueryInput,
  VectorQueryResult,
  VectorUpsertItem,
  VectorListInput,
  VectorListResult,
} from '../domains/vector';
import { chromaServer } from './chromaEndpoint';
import { assertVectorUrlAllowed, guardedVectorFetchOptions } from './vectorEndpoint';
import { toChromaWhere } from './vectorFilterTranslators';

interface ChromaCredentials {
  apiKey?: string;
}

interface ChromaSettings {
  host?: string;
  port?: number;
  scheme?: string;
  baseUrl?: string;
  tenant?: string;
  database?: string;
  collectionName?: string;
  defaultDimension?: number;
}

type ChromaClient = {
  getOrCreateCollection: (opts: { name: string; metadata?: Record<string, unknown> }) => Promise<ChromaCollection>;
  getCollection: (opts: { name: string }) => Promise<ChromaCollection>;
  deleteCollection: (opts: { name: string }) => Promise<void>;
  listCollections: () => Promise<Array<{ name: string; id: string; metadata?: Record<string, unknown> }>>;
};

type ChromaCollection = {
  id: string;
  name: string;
  metadata?: Record<string, unknown>;
  query: (opts: {
    queryEmbeddings: number[][];
    nResults: number;
    where?: Record<string, unknown>;
  }) => Promise<{
    ids: string[][];
    distances: number[][];
    metadatas: Array<Array<Record<string, unknown> | null>>;
  }>;
  add: (opts: {
    ids: string[];
    embeddings: number[][];
    metadatas?: Array<Record<string, unknown>>;
    documents?: string[];
  }) => Promise<void>;
  upsert: (opts: {
    ids: string[];
    embeddings: number[][];
    metadatas?: Array<Record<string, unknown>>;
    documents?: string[];
  }) => Promise<void>;
  delete: (opts: { ids?: string[]; where?: Record<string, unknown> }) => Promise<void>;
  count: () => Promise<number>;
  get: (opts: { limit: number; offset: number; include: string[] }) => Promise<{
    ids: string[];
    embeddings: number[][] | null;
    metadatas: Array<Record<string, unknown> | null> | null;
  }>;
};

function buildClient(
  url: string,
  fetchOptions: Record<string, unknown> | undefined,
  credentials: ChromaCredentials,
  settings: ChromaSettings,
  ChromaClientClass: new (config: Record<string, unknown>) => ChromaClient,
): ChromaClient {
  const { apiKey } = credentials;
  const { tenant, database } = settings;

  const config: Record<string, unknown> = { path: url, ...(fetchOptions ? { fetchOptions } : {}) };

  if (tenant) {
    config.tenant = tenant;
  }
  if (database) {
    config.database = database;
  }
  if (apiKey) {
    config.auth = { provider: 'token', credentials: apiKey };
  }

  return new ChromaClientClass(config);
}

async function listIndexesFromChroma(
  client: ChromaClient,
): Promise<VectorIndexHandle[]> {
  const collections = await client.listCollections();
  return collections.map((col) => ({
    externalId: col.id || col.name,
    name: col.name,
    dimension: (col.metadata?.dimension as number) ?? 0,
    metric: ((col.metadata?.metric as string) ?? 'cosine') as VectorIndexHandle['metric'],
    metadata: col.metadata,
  }));
}

export const ChromaVectorProviderContract: ProviderContract<
  VectorProviderRuntime,
  ChromaCredentials,
  ChromaSettings
> = {
  id: 'chroma',
  version: '1.0.0',
  domains: ['vector'],
  display: {
    label: 'ChromaDB',
    description: 'Open-source AI-native vector database. Supports self-hosted and Chroma Cloud deployments.',
  },
  form: {
    sections: [
      {
        title: 'Connection',
        fields: [
          {
            name: 'baseUrl',
            label: 'Base URL',
            type: 'text',
            required: false,
            placeholder: 'http://localhost:8000',
            description: 'Full server URL. Overrides host, port and scheme when set.',
            scope: 'settings',
          },
          {
            name: 'host',
            label: 'Host',
            type: 'text',
            required: false,
            placeholder: 'localhost',
            description: 'Chroma server host. Ignored when Base URL is set.',
            scope: 'settings',
          },
          {
            name: 'port',
            label: 'Port',
            type: 'number',
            required: false,
            placeholder: '8000',
            description: 'Chroma server port. Ignored when Base URL is set.',
            scope: 'settings',
          },
          {
            name: 'scheme',
            label: 'Scheme',
            type: 'select',
            required: false,
            defaultValue: 'http',
            options: [
              { label: 'HTTP', value: 'http' },
              { label: 'HTTPS', value: 'https' },
            ],
            scope: 'settings',
          },
        ],
      },
      {
        title: 'Authentication',
        fields: [
          {
            name: 'apiKey',
            label: 'API Key / Token',
            type: 'password',
            required: false,
            description: 'Token for Chroma Cloud or token-authenticated self-hosted instances.',
            scope: 'credentials',
          },
          {
            name: 'tenant',
            label: 'Tenant',
            type: 'text',
            required: false,
            description: 'Chroma Cloud tenant identifier.',
            scope: 'settings',
          },
          {
            name: 'database',
            label: 'Database',
            type: 'text',
            required: false,
            description: 'Chroma database name within the tenant.',
            scope: 'settings',
          },
        ],
      },
      {
        title: 'Defaults',
        fields: [
          {
            name: 'collectionName',
            label: 'Default Collection Name',
            type: 'text',
            required: false,
            description: 'Default collection name used when creating new indexes.',
            scope: 'settings',
          },
          {
            name: 'defaultDimension',
            label: 'Default Dimension',
            type: 'number',
            required: false,
            placeholder: '1536',
            description: 'Default embedding dimension for new collections.',
            scope: 'settings',
          },
        ],
      },
    ],
  },
  capabilities: {
    supportsUpsert: true,
    supportsQuery: true,
    supportsDelete: true,
    'vector.filterOperators': ['$eq', '$ne', '$gt', '$gte', '$lt', '$lte', '$in', '$nin', '$and', '$or'],
    'vector.filterRaw': true,
    // Chroma's only document-side predicate is `where_document` substring
    // containment — a yes/no test, not a ranked keyword channel there is
    // anything to fuse with.
    'vector.supportsHybrid': false,
  },
  async validateSettings({ settings, tenantId }) {
    const server = chromaServer(settings);
    await assertVectorUrlAllowed(server.field, server.url, { tenantId });
  },
  async createRuntime({ tenantId, operatorConnection, credentials, settings, providerKey, logger }) {
    const owner = { tenantId, operatorConnection };
    const server = chromaServer(settings);
    await assertVectorUrlAllowed(server.field, server.url, owner);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/ban-ts-comment
    // @ts-ignore – chromadb is an optional peer dependency
    const { ChromaClient } = await import(/* webpackIgnore: true */ 'chromadb') as any;
    const client: ChromaClient = buildClient(server.url, guardedVectorFetchOptions(owner), credentials, settings, ChromaClient);

    const runtime: VectorProviderRuntime = {
      async createIndex(input: CreateVectorIndexInput): Promise<VectorIndexHandle> {
        const name = input.name || settings.collectionName;
        if (!name) {
          throw new Error('Collection name is required to create a Chroma index.');
        }
        const dimension = input.dimension || settings.defaultDimension || 1536;
        const metric = input.metric ?? 'cosine';
        const collection = await client.getOrCreateCollection({
          name,
          metadata: { ...input.metadata, dimension, metric, provider: 'chroma' },
        });
        logger?.info?.('Chroma collection created/retrieved', { providerKey, name });
        return {
          externalId: collection.id || name,
          name,
          dimension,
          metric,
          metadata: { ...input.metadata, dimension, metric, provider: 'chroma' },
        };
      },

      async deleteIndex({ externalId }: { externalId: string }): Promise<void> {
        await client.deleteCollection({ name: externalId });
        logger?.info?.('Chroma collection deleted', { providerKey, externalId });
      },

      async listIndexes(): Promise<VectorIndexHandle[]> {
        return listIndexesFromChroma(client);
      },

      async upsertVectors(handle: VectorIndexHandle, items: VectorUpsertItem[]): Promise<void> {
        const collection = await client.getCollection({ name: handle.name });
        const ids = items.map((i) => i.id);
        const embeddings = items.map((i) => i.values);
        const metadatas = items.map((i) => i.metadata ?? {});
        await collection.upsert({ ids, embeddings, metadatas });
        logger?.debug?.('Chroma upserted vectors', { providerKey, count: items.length });
      },

      async queryVectors(handle: VectorIndexHandle, query: VectorQueryInput): Promise<VectorQueryResult> {
        const collection = await client.getCollection({ name: handle.name });
        const result = await collection.query({
          queryEmbeddings: [query.vector],
          nResults: query.topK,
          where: query.filter ? toChromaWhere(query.filter) : undefined,
        });

        const ids = result.ids[0] ?? [];
        const distances = result.distances[0] ?? [];
        const metadatas = result.metadatas[0] ?? [];

        return {
          matches: ids.map((id, idx) => ({
            id,
            score: 1 - (distances[idx] ?? 0),
            metadata: metadatas[idx] ?? undefined,
          })),
        };
      },

      async deleteVectors(handle: VectorIndexHandle, ids: string[]): Promise<void> {
        const collection = await client.getCollection({ name: handle.name });
        await collection.delete({ ids });
        logger?.debug?.('Chroma deleted vectors', { providerKey, count: ids.length });
      },

      async listVectors(handle: VectorIndexHandle, input?: VectorListInput): Promise<VectorListResult> {
        const limit = input?.limit ?? 100;
        const offset = input?.cursor ? parseInt(input.cursor, 10) : 0;

        const collection = await client.getCollection({ name: handle.name });
        const total: number = await collection.count();

        const result = await collection.get({
          limit,
          offset,
          include: ['embeddings', 'metadatas'] as string[],
        });

        const ids = result.ids ?? [];
        const embeddings = (result.embeddings ?? []) as number[][];
        const metadatas = (result.metadatas ?? []) as (Record<string, unknown> | null)[];

        const items = ids.map((id: string, i: number) => ({
          id,
          values: embeddings[i] ?? [],
          metadata: metadatas[i] ?? undefined,
        }));

        const nextOffset = offset + items.length;
        return {
          items,
          nextCursor: nextOffset < total ? String(nextOffset) : undefined,
          total,
        };
      },
    };

    return runtime;
  },
};
