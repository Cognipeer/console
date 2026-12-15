# Memory

The memory service provides semantic memory stores for AI agents — enabling them to remember context across conversations using vector-based storage and retrieval. Operators manage stores under **Data → Agent Memory**.

## Agent Memory

A *memory store* is the unit that binds an embedding model to a vector index — it's where individual memory items live, scoped to a project. The list view shows total stores, total memories across all stores, and how many stores are currently active.

![Agent Memory list](/screenshots/memory/01-memory-list.png)

Creating the first store requires two prerequisites: a vector provider configured in [Knowledge Index](/guide/vector-stores) and an embedding model deployed in [Model Hub](/guide/model-hub). The **Create First Store** flow walks you through both — it'll halt and point to the missing piece if either isn't ready.

Once a store exists, every memory item carries content, free-form tags, an importance score, and an optional scope. Agents read from the store via the `search()` and `recall()` APIs documented below — `recall()` is the chat-optimised variant that respects a max-tokens budget.

## Concepts

| Concept | Description |
|---------|-------------|
| **Memory Store** | Configuration container linking an embedding model and vector index |
| **Memory Item** | A single memory entry with content, tags, scope, and importance |
| **Search** | Semantic similarity search across stored memories |
| **Recall** | Chat-optimized retrieval with token limit awareness |

## Service Functions

| Function | Description |
|----------|-------------|
| `createMemoryStore()` | Create store with vector index + embedding model |
| `listMemoryStores()` | List stores for project |
| `getMemoryStore()` | Get store by key |
| `updateMemoryStore()` | Update config/status |
| `deleteMemoryStore()` | Delete store + vector index |
| `addMemory()` | Add single item (embed → store) |
| `addMemoryBatch()` | Batch add items |
| `listMemoryItems()` | List items in store |
| `getMemoryItem()` | Get single item |
| `updateMemoryItem()` | Update content (re-embed if changed) |
| `deleteMemoryItem()` | Delete single item |
| `deleteMemoryItemsBulk()` | Bulk delete |
| `searchMemories()` | Semantic search |
| `recallForChat()` | Chat-optimized recall with token limit |

## Create Store Request

```json
{
  "name": "Agent Working Memory",
  "vectorProviderKey": "pinecone-prod",
  "embeddingModelKey": "text-embedding-ada-002"
}
```

The store key is generated automatically, and creating a store provisions the backing vector index.

## Client API

### Create Memory Store

```
POST /api/client/v1/memory/stores
Authorization: Bearer <token>
```

### Add Memory

```
POST /api/client/v1/memory/stores/:storeKey/memories
Authorization: Bearer <token>
```

```json
{
  "content": "User prefers dark mode and concise responses",
  "scope": "user",
  "tags": ["preferences", "ui"],
  "importance": 0.8,
  "metadata": { "userId": "user-123" }
}
```

### Search Memories

```
POST /api/client/v1/memory/stores/:storeKey/search
Authorization: Bearer <token>
```

```json
{
  "query": "What are the user's UI preferences?",
  "topK": 5,
  "scope": "user",
  "scopeId": "user-123",
  "tags": ["preferences"],
  "minScore": 0.7
}
```

Response:

```json
{
  "memories": [
    {
      "id": "mem_123",
      "content": "User prefers dark mode and concise responses",
      "score": 0.94,
      "scope": "user",
      "scopeId": "user-123",
      "tags": ["preferences", "ui"],
      "metadata": { "userId": "user-123" },
      "importance": 0.8
    }
  ],
  "query": "What are the user's UI preferences?",
  "storeKey": "mem-agent-working-memory"
}
```

### Recall for Chat

```
POST /api/client/v1/memory/stores/:storeKey/recall
Authorization: Bearer <token>
```

```json
{
  "query": "What does this user like?",
  "scope": "user",
  "scopeId": "user-123",
  "topK": 5,
  "maxTokens": 500
}
```

The recall function is optimized for chat contexts. It returns a compact `context` string together with the matched `memories`, trimmed to fit the requested token budget.

## Memory Properties

| Field | Description |
|-------|-------------|
| `content` | The memory text |
| `scope` | Categorization (e.g., `user`, `session`, `global`) |
| `source` | Origin identifier |
| `tags` | Array of string tags for filtering |
| `importance` | Float 0-1, stored and returned with the memory; it does not change the ranking |
| `metadata` | Arbitrary key-value pairs |

## Pipeline

**Adding a memory:**

```
Content → Embed (via inference service) → Vector Upsert → Store metadata
```

**Searching memories:**

```
Query → Embed → Vector Search → Drop archived, expired and (if asked) untagged items → Rank by similarity score → Return
```

`importance` is stored with each memory and returned with it, but it does not change the ranking.

## Store Settings

| Setting | Effect |
|---------|--------|
| `deduplication` | Default `true`. Adding content the store already holds returns the existing memory. |
| `defaultScope` | The scope of a memory written without one. |
| `ttlDays` | A memory expires this many days after it is written or its content changes. Expired memories are no longer recalled or searched; they stay listed until deleted. Memories written before the setting was added do not expire. |
| `maxMemories` | Once the store holds this many memories, adding one is refused with `409`. |
| `autoSummarize` | Stored, but has no effect yet. |

## Dependencies

- **Inference Service** — For generating embeddings
- **Vector Service** — For storing and querying vectors

## Using a memory store from an agent

An agent's **Memory** section picks one store from this module. The agent reads and writes facts there in the scope you choose:

- **session** - this conversation only.
- **user** - follows the caller across conversations. The caller is the signed-in person, or the person a delegated user token names. A plain API key is one caller: every end user of an app that calls with the same key shares its `user` memory.
- **workspace** - this agent only (the default).
- **tenant** - shared by every agent that uses the store. Pick it when several agents should share memory.

**Agents saved with several stores:** agents could briefly mount several stores. They now use only the first one, with its access and scope; the other stores are no longer read or written, and their facts stay in this module. Those agents keep the project-wide `workspace` namespace they wrote to. Saving the agent from its Memory section stores the first store as its only one.

## Searching past conversations

An agent's **Memory** section also has **Conversation history**. Turned on, the agent gets a `conversation_search` tool: it looks up what was said before, in the person's own words and with the date it was said. It reads the conversations themselves, so it needs no memory store.

**Where it searches** is your choice, and the agent is not told which:

- **All of the person's conversations with this agent** (the default). Only the person's own private conversations count: the ones they started in Studio or a portal, and their direct messages to the agent in Slack or Teams (when the channel matches people to users). In a room, a Slack or Teams channel or group, or an API, A2A or trigger session, the agent searches that conversation only, so nobody reads another person's history through it.
- **This conversation only.** Useful for long conversations whose early turns were summarised away.

**Show recent conversations** (with the first option) starts every turn with the titles and dates of the person's latest other conversations with the agent, so it knows what was talked about lately without searching. A conversation that used restricted knowledge or files from the person's device is not named there.

How it matches:

- Words, not meaning: the agent gives a few key words, and each matches inside longer words (`fatura` finds `faturası`), whatever their case.
- Only what the person and the agent wrote is searched, not tool results. The latest messages of the current conversation are left out, as the agent has them already.
- A passage from a conversation that used knowledge base documents not open to everyone, or files from the person's device, marks the current conversation the same way.
- A deleted conversation, or messages removed by data retention, are no longer found.
