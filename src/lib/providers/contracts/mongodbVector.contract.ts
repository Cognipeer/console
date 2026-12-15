import type { Collection, Db, MongoClient } from 'mongodb';
import { getConfig } from '@/lib/core/config';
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
import {
  describeHybrid,
  extractVectorText,
  fuseHybridMatches,
  hybridCandidateCount,
  resolveHybridOptions,
  type VectorHybridChannelHit,
} from '../domains/vectorHybrid';
import { assertMongoUriAllowed, connectProviderMongoClient, validateMongoUriCredential } from './mongoEndpoint';
import { toMongoQueryFilter } from './vectorFilterTranslators';

interface MongoDbVectorCredentials {
  uri: string;
}

interface MongoDbVectorSettings {
  database: string;
  collection: string;
  indexName?: string;
  textIndexName?: string;
  vectorField?: string;
  dimensions?: number;
}

const DEFAULT_DIMENSIONS = 1536;
const DEFAULT_VECTOR_FIELD = 'embedding';
/** Field the keyword channel searches; written on every upsert. */
const CONTENT_FIELD = 'content';

function toChannelHit(doc: Record<string, unknown>): VectorHybridChannelHit {
  return {
    id: doc._id as string,
    score: (doc.score as number) ?? 0,
    metadata: doc.metadata as Record<string, unknown> | undefined,
  };
}

type VectorDocument = {
  _id: string;
  [field: string]: unknown;
  metadata?: Record<string, unknown>;
};

async function getMongoCollection(
  connection: { uri: string; tenantId: string },
  database: string,
  collectionName: string,
): Promise<{ client: MongoClient; db: Db; coll: Collection<VectorDocument> }> {
  const client = await connectProviderMongoClient(connection.uri, connection.tenantId);
  const db = client.db(database);
  const coll = db.collection<VectorDocument>(collectionName);
  return { client, db, coll };
}

export const MongoDbVectorProviderContract: ProviderContract<
  VectorProviderRuntime,
  MongoDbVectorCredentials,
  MongoDbVectorSettings
> = {
  id: 'mongodb',
  version: '1.0.0',
  domains: ['vector'],
  display: {
    label: 'MongoDB Atlas Vector Search',
    description: 'MongoDB Atlas $vectorSearch for semantic similarity search on Atlas deployments.',
  },
  form: {
    sections: [
      {
        title: 'Connection',
        fields: [
          {
            name: 'uri',
            label: 'Connection URI',
            type: 'password',
            required: true,
            placeholder: 'mongodb+srv://user:pass@cluster.mongodb.net',
            description: 'MongoDB Atlas connection string.',
            scope: 'credentials',
          },
        ],
      },
      {
        title: 'Database & Collection',
        fields: [
          {
            name: 'database',
            label: 'Database',
            type: 'text',
            required: true,
            description: 'MongoDB database name.',
            scope: 'settings',
          },
          {
            name: 'collection',
            label: 'Collection',
            type: 'text',
            required: true,
            description: 'MongoDB collection that stores the vector documents.',
            scope: 'settings',
          },
          {
            name: 'indexName',
            label: 'Vector Search Index Name',
            type: 'text',
            required: false,
            placeholder: 'vector_index',
            description:
              'Atlas Vector Search index name. The index must already exist in Atlas UI or via the Atlas API.',
            scope: 'settings',
          },
          {
            name: 'textIndexName',
            label: 'Atlas Search Index Name',
            type: 'text',
            required: false,
            description:
              'Atlas Search (full-text) index covering the "content" field. Required for hybrid '
              + 'search; leave empty and queries stay dense-only. Like the vector index, it must '
              + 'be created in the Atlas UI or API.',
            scope: 'settings',
          },
          {
            name: 'vectorField',
            label: 'Vector Field Name',
            type: 'text',
            required: false,
            placeholder: 'embedding',
            description: 'Name of the field that stores vector embeddings in each document.',
            scope: 'settings',
          },
          {
            name: 'dimensions',
            label: 'Dimensions',
            type: 'number',
            required: false,
            placeholder: '1536',
            description: 'Embedding vector dimensions.',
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
    // Atlas `$vectorSearch.filter` covers comparison and logical operators but
    // not `$exists`; filtered paths must be declared in the Atlas index.
    'vector.filterOperators': [
      '$eq', '$ne', '$gt', '$gte', '$lt', '$lte', '$in', '$nin', '$and', '$or', '$not',
    ],
    'vector.filterRaw': true,
    // Atlas can serve the keyword channel, but only through a full-text index
    // that cannot be created from here. Per query the adapter reports whether
    // one was configured.
    'vector.supportsHybrid': true,
  },
  async validateSettings({ credentials, isOnPrem, tenantId }) {
    await validateMongoUriCredential(credentials?.uri, isOnPrem, tenantId);
  },
  async createRuntime({ tenantId, credentials, settings, providerKey, logger }) {
    if (!credentials?.uri?.trim()) {
      throw new Error('MongoDB connection URI is required.');
    }
    if (!settings?.database?.trim()) {
      throw new Error('MongoDB database name is required.');
    }
    if (!settings?.collection?.trim()) {
      throw new Error('MongoDB collection name is required.');
    }

    const connection = { uri: credentials.uri.trim(), tenantId };
    // Rows saved before the URI was checked, and a name that now answers differently, are not covered by the save-time check
    await assertMongoUriAllowed(connection.uri, getConfig().deployment.isOnPrem, tenantId);
    const database = settings.database.trim();
    const collectionName = settings.collection.trim();
    const indexName = settings.indexName?.trim() || 'vector_index';
    const textIndexName = settings.textIndexName?.trim() || '';
    const vectorField = settings.vectorField?.trim() || DEFAULT_VECTOR_FIELD;
    const dimensions = Number(settings.dimensions) > 0 ? Number(settings.dimensions) : DEFAULT_DIMENSIONS;

    const runtime: VectorProviderRuntime = {
      async createIndex(input: CreateVectorIndexInput): Promise<VectorIndexHandle> {
        // MongoDB Atlas vector search indexes must be created via Atlas UI or API.
        // This method validates connectivity and returns a handle for the configured collection.
        const { client, coll } = await getMongoCollection(connection, database, collectionName);
        try {
          await coll.findOne({}, { projection: { _id: 1 } });
          logger?.info?.('MongoDB Atlas collection verified', { providerKey, database, collectionName });
        } finally {
          await client.close();
        }

        const name = input.name || collectionName;
        const dim = input.dimension || dimensions;
        const metric = input.metric ?? 'cosine';

        return {
          externalId: `${database}/${collectionName}/${indexName}`,
          name,
          dimension: dim,
          metric,
          metadata: {
            ...input.metadata,
            database,
            collectionName,
            indexName,
            textIndexName,
            vectorField,
            provider: 'mongodb',
          },
        };
      },

      async deleteIndex({ externalId }: { externalId: string }): Promise<void> {
        // MongoDB Atlas vector search indexes cannot be dropped programmatically here.
        // This is a no-op; indexes must be deleted via Atlas UI or the Atlas API.
        logger?.warn?.('MongoDB Atlas vector search indexes must be deleted via Atlas UI or API.', {
          providerKey,
          externalId,
        });
      },

      async listIndexes(): Promise<VectorIndexHandle[]> {
        return [
          {
            externalId: `${database}/${collectionName}/${indexName}`,
            name: collectionName,
            dimension: dimensions,
            metric: 'cosine',
            metadata: { database, collectionName, indexName, textIndexName, vectorField, provider: 'mongodb' },
          },
        ];
      },

      async upsertVectors(handle: VectorIndexHandle, items: VectorUpsertItem[]): Promise<void> {
        const meta = handle.metadata ?? {};
        const db = (meta.database as string) || database;
        const coll_ = (meta.collectionName as string) || collectionName;
        const vf = (meta.vectorField as string) || vectorField;

        const { client, coll } = await getMongoCollection(connection, db, coll_);
        try {
          const ops = items.map((item) => ({
            replaceOne: {
              filter: { _id: item.id as unknown },
              replacement: {
                _id: item.id,
                [vf]: item.values,
                metadata: item.metadata ?? {},
                // The keyword channel needs prose in a field of its own; an
                // Atlas Search index over the metadata subdocument would match
                // on field names as readily as on content.
                [CONTENT_FIELD]: extractVectorText(item.metadata) ?? '',
              },
              upsert: true,
            },
          }));
          await coll.bulkWrite(ops as Parameters<typeof coll.bulkWrite>[0]);
          logger?.debug?.('MongoDB upserted vectors', { providerKey, count: items.length });
        } finally {
          await client.close();
        }
      },

      async queryVectors(handle: VectorIndexHandle, query: VectorQueryInput): Promise<VectorQueryResult> {
        const meta = handle.metadata ?? {};
        const db = (meta.database as string) || database;
        const coll_ = (meta.collectionName as string) || collectionName;
        const idx = (meta.indexName as string) || indexName;
        const vf = (meta.vectorField as string) || vectorField;

        const textIdx = (meta.textIndexName as string) || textIndexName;
        const text = query.text?.trim();
        // Atlas needs a full-text index that only its UI/API can create, so the
        // keyword channel exists exactly when an operator has named one.
        const fused = Boolean(text) && Boolean(textIdx);
        const limit = fused ? hybridCandidateCount(query.topK) : query.topK;
        const mongoFilter = query.filter ? toMongoQueryFilter(query.filter) : undefined;

        const { client, coll } = await getMongoCollection(connection, db, coll_);
        try {
          const densePipeline: Record<string, unknown>[] = [
            {
              $vectorSearch: {
                index: idx,
                path: vf,
                queryVector: query.vector,
                numCandidates: limit * 10,
                limit,
                ...(mongoFilter ? { filter: mongoFilter } : {}),
              },
            },
            {
              $project: {
                _id: 1,
                metadata: 1,
                score: { $meta: 'vectorSearchScore' },
              },
            },
          ];

          const dense = await coll.aggregate(densePipeline).toArray();

          if (!fused) {
            const matches = dense.map(toChannelHit);
            return text
              ? { matches, usage: describeHybrid({ ran: false, reason: 'not-configured' }) }
              : { matches };
          }

          const lexicalPipeline: Record<string, unknown>[] = [
            {
              $search: {
                index: textIdx,
                text: { query: text, path: CONTENT_FIELD },
              },
            },
            // $search cannot take our filter tree — its compound syntax is a
            // language of its own — so the filter runs as a $match afterwards.
            // Over-fetching first keeps a filtered hybrid query from thinning
            // to nothing before fusion sees it.
            ...(mongoFilter ? [{ $limit: limit * 4 }, { $match: mongoFilter }] : []),
            { $limit: limit },
            {
              $project: {
                _id: 1,
                metadata: 1,
                score: { $meta: 'searchScore' },
              },
            },
          ];

          const lexical = await coll.aggregate(lexicalPipeline).toArray();

          return {
            matches: fuseHybridMatches({
              dense: dense.map(toChannelHit),
              lexical: lexical.map(toChannelHit),
              topK: query.topK,
              options: query.hybrid,
            }),
            usage: describeHybrid({ ran: true, mode: resolveHybridOptions(query.hybrid).mode }),
          };
        } finally {
          await client.close();
        }
      },

      async deleteVectors(handle: VectorIndexHandle, ids: string[]): Promise<void> {
        if (ids.length === 0) return;
        const meta = handle.metadata ?? {};
        const db = (meta.database as string) || database;
        const coll_ = (meta.collectionName as string) || collectionName;

        const { client, coll } = await getMongoCollection(connection, db, coll_);
        try {
          await coll.deleteMany({ _id: { $in: ids } } as Parameters<typeof coll.deleteMany>[0]);
          logger?.debug?.('MongoDB deleted vectors', { providerKey, count: ids.length });
        } finally {
          await client.close();
        }
      },

      async listVectors(handle: VectorIndexHandle, input?: VectorListInput): Promise<VectorListResult> {
        const meta = handle.metadata ?? {};
        const db = (meta.database as string) || database;
        const coll_ = (meta.collectionName as string) || collectionName;
        const vf = (meta.vectorField as string) || vectorField;
        const limit = input?.limit ?? 100;
        const skip = input?.cursor ? parseInt(input.cursor, 10) : 0;

        const { client, coll } = await getMongoCollection(connection, db, coll_);
        try {
          // Whole-collection total: estimatedDocumentCount reads collection
          // metadata; countDocuments() would scan every document on Cosmos.
          const total = await coll.estimatedDocumentCount();
          const docs = await coll.find({}, { projection: { _id: 1, [vf]: 1, metadata: 1 } })
            .sort({ _id: 1 })
            .skip(skip)
            .limit(limit)
            .toArray();

          const items = docs.map((doc) => ({
            id: doc._id as unknown as string,
            values: Array.isArray(doc[vf]) ? (doc[vf] as number[]) : [],
            metadata: doc.metadata as Record<string, unknown> | undefined,
          }));

          const nextOffset = skip + items.length;
          return {
            items,
            nextCursor: nextOffset < total ? String(nextOffset) : undefined,
            total,
          };
        } finally {
          await client.close();
        }
      },
    };

    return runtime;
  },
};
