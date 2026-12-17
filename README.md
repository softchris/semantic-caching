# Semantic Cache for n8n AI Agents

**Stop paying for the same answer twice.** A drop-in n8n node that sits between an **AI Agent** and its
**chat model**. When a question means the same as one that was already answered, the answer comes
straight from Redis: no LLM call, no tokens, no waiting.

<p align="center">
  <img src="docs/images/workflow-canvas.png" alt="n8n workflow: Chat Trigger → AI Agent → Semantic Cache → OpenAI Chat Model + Embeddings" width="620">
</p>

> Hackathon project · works with any chat model n8n supports · plain Redis, no vector module needed ·
> tested on n8n 2.50 · 🎬 [2-minute demo script](docs/demo-script.md)

---

## The problem

Chatbots and agents get asked the same things over and over, just worded differently:

> "What is the capital of France?" · "Whats the capital of France?" · "What's France's capital city?"

Each one is a full LLM call: you pay for the tokens and the user waits a second or more, for an answer
you already have. Typical support bots, FAQ assistants and internal help desks repeat the same few
hundred questions all day.

**n8n has no built-in way to avoid this:**

- The model and Agent nodes don't cache responses. The caching options that exist are the *providers'*
  prompt caching, which only discounts a repeated prompt prefix; the model still runs every time.
- Exact-match caches (hash the input) miss every rewording.
- Building semantic caching by hand means wiring vector-store, IF and LLM nodes around each agent, and
  it still doesn't know about agent tools, conversation context or multi-tenant scoping.

## The solution

Put one node in the Agent's **Chat Model** slot and plug your real model into it:

```mermaid
flowchart LR
    T[Chat Trigger] --> A[AI Agent]
    A -- Chat Model slot --> C["<b>Semantic Cache</b><br/>(Redis)"]
    C -- Model --> M[OpenAI / Anthropic / Gemini / Ollama …]
    C -- Embedding --> E[Embeddings model]
```

- **Semantic:** reworded questions hit the cache (cosine similarity over embeddings, with a threshold).
- **Safe by default:** answers are only reused within the same system prompt, model, settings and
  tools, and optionally per user or tenant. Tool results are never served stale.
- **Transparent:** every lookup shows in n8n's execution log as `hit` (with similarity and the matched
  question), `miss` (with the closest score, so you can tune the threshold) or `bypass`, plus whether the
  answer was stored. On a hit the model node doesn't run at all.
- **Fails open:** if Redis or the embedding call is down, the agent just calls the model.

---

## Quickstart (about 5 minutes)

You need Docker (or Node 24+), an OpenAI API key, and any Redis.

### 1. Start Redis

```bash
docker run -d --name redis -p 6379:6379 redis
# or: brew install redis && brew services start redis
```

### 2. Build the node

```bash
git clone https://github.com/softchris/semantic-caching.git
cd semantic-caching
npm install --ignore-scripts   # skips a native build pulled in by a dev dependency
npm run build                  # → dist/
```

### 3. Start n8n with the node loaded

```bash
docker run -it --rm -p 5678:5678 \
  -v ~/.n8n:/home/node/.n8n \
  -v "$PWD":/ext/semantic-cache \
  -e N8N_CUSTOM_EXTENSIONS=/ext/semantic-cache/dist \
  n8nio/n8n
```

n8n loads custom nodes only at startup. Restart it after every `npm run build`.

<details>
<summary>Without Docker (npx), or mapping n8n to a different port</summary>

```bash
# npx (needs Node 24+)
N8N_CUSTOM_EXTENSIONS="$PWD/dist" npx n8n

# Different host port, e.g. 5679? Tell n8n its public URL, or the chat panel can't reach it:
docker run -it --rm -p 5679:5678 \
  -e WEBHOOK_URL=http://localhost:5679/ -e N8N_EDITOR_BASE_URL=http://localhost:5679/ \
  -e N8N_SECURE_COOKIE=false \
  -v ~/.n8n:/home/node/.n8n -v "$PWD":/ext/semantic-cache \
  -e N8N_CUSTOM_EXTENSIONS=/ext/semantic-cache/dist n8nio/n8n
```
</details>

### 4. Import the demo workflow

Open http://localhost:5678, go to **Workflows → Import from File**, and pick
[`demo/semantic-cache-demo.workflow.json`](demo/semantic-cache-demo.workflow.json):
*Chat Trigger → AI Agent → **Semantic Cache** → OpenAI Chat Model + OpenAI Embeddings*.

### 5. Add credentials

| Node | Credential |
|---|---|
| OpenAI Chat Model, Embeddings OpenAI | Your OpenAI API key |
| Semantic Cache | **Redis**: Host `host.docker.internal` (n8n in Docker) or `127.0.0.1` (npx). Port `6379`. Enter the bare host only, no `http://` prefix. |

### 6. Try it

Click **Open chat** and send:

1. `What is the capital of France?`: a **miss**. It goes to the LLM and the answer is stored.
2. `Whats the capital of France?`: a **hit** (similarity ≈ 0.9+). The answer comes from Redis and the
   OpenAI node doesn't run.
3. `What is the capital of Germany?`: a **miss**. The log shows how close it came (`closestSimilarity`).

Click the **Semantic Cache** entry in the *Logs* panel to see each decision.

> **Using chat memory?** Set *Context Matching* to **System Prompt Only**. With *Full Conversation*, the
> growing chat history is part of the key, so repeats in a long conversation won't match.

---

## How it works

### The decision, per LLM call

```mermaid
flowchart TD
    S([Agent calls the model]) --> L{Last message<br/>is the user's?}
    L -- "no (tool result, etc.)" --> BY[BYPASS: call model,<br/>never cache fresh tool output]
    L -- yes --> K["Build the exact-match <b>scope</b><br/>model + settings + tools<br/>+ context (per Context Matching)<br/>+ optional Cache Scope Key"]
    K --> E[Embed the user question]
    E --> Q[(Redis: compare with stored<br/>questions in this scope)]
    Q --> D{best cosine ≥ threshold?}
    D -- yes --> HIT[HIT: return stored answer<br/>0 tokens, model not called]
    D -- no --> MISS[MISS: call the model]
    MISS --> T{Answer is a tool call<br/>and Cache Tool Calls off?}
    T -- yes --> NS[not stored]
    T -- no --> ST[(Store question vector<br/>+ answer, with TTL)]
```

### Two-part key: exact *where*, semantic *what*

| Part | Matched how | What's in it |
|---|---|---|
| **Scope** | exactly (SHA-256) | model name and answer-shaping settings (temperature, tools, response format …), the context selected by *Context Matching*, the optional *Cache Scope Key* |
| **Question** | semantically (cosine) | embedding of the **last user message** only |

So "What's the capital of France?" can reuse "What is the capital of France?", but never across a
different system prompt, a different model, a different tool set, or another user's scope.

### On the n8n canvas

```mermaid
sequenceDiagram
    participant Chat as Chat Trigger
    participant Agent as AI Agent
    participant Cache as Semantic Cache
    participant Emb as Embeddings
    participant Redis
    participant LLM as Chat Model

    Chat->>Agent: "Whats the capital of France?"
    Agent->>Cache: invoke model
    Cache->>Emb: embed question
    Emb-->>Cache: vector
    Cache->>Redis: nearest question in scope
    alt similarity ≥ threshold
        Redis-->>Cache: "The capital of France is Paris."
        Cache-->>Agent: cached answer (0 tokens)
    else miss
        Cache->>LLM: forward the call
        LLM-->>Cache: answer
        Cache->>Redis: store vector + answer (TTL)
        Cache-->>Agent: answer
    end
    Agent-->>Chat: reply (streams as usual)
```

### Storage layout

Works on **any** Redis, Valkey or Upstash. No RediSearch or vector module needed.

```
{prefix}:idx:{scope}   ZSET  entryId → createdAt     (newest kept, trimmed to Max Entries)
{prefix}:e:{entryId}   HASH  q = question, v = float32 vector, g = serialized answer   (TTL)
```

A lookup scans one scope (cosine over at most *Max Entries* vectors), which is fast for hundreds to low
thousands of entries per scope. Storage sits behind a two-method `CacheStore` interface
([`store.ts`](nodes/SemanticCache/store.ts)), so other backends can be added later.

---

## Screenshots

> Captured from a local n8n 2.50 run. For reproducibility they use the offline mock model in
> [`test/fake-openai.mjs`](test/fake-openai.mjs); with real OpenAI embeddings, paraphrase similarities
> typically land around 0.9–0.97.

**Cache hit.** The paraphrase is answered from Redis (similarity 0.90 vs the stored question). The
OpenAI Chat Model **doesn't run at all**: no green check on the canvas, no entry in the log tree.

![Cache hit: Semantic Cache output shows cache hit, matchedQuery, similarity; OpenAI node not executed](docs/images/cache-hit.png)

**Cache miss.** A different question goes to the model and is stored. The log shows the closest stored
question and its score (0.762), which makes tuning the threshold easy.

![Cache miss: closestSimilarity 0.762 against the France question; OpenAI model runs](docs/images/cache-miss.png)

**Node settings.** One credential, a threshold and a context mode; everything else is optional.

<img src="docs/images/node-settings.png" alt="Semantic Cache node parameters" width="420">

---

## How this is different from what already exists

Semantic caching isn't a new idea. What's new is having it **inside the n8n Agent as a drop-in model
sub-node**. Here is the prior work we looked at:

| | Matches paraphrases | Drop-in for an Agent's model slot | Any chat model | Agent-aware (tool results, tool calls) | Scoped by prompt, model, tools, user | Shows up in n8n logs | Plain Redis |
|---|:-:|:-:|:-:|:-:|:-:|:-:|:-:|
| **This node** | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| n8n template: *Semantic caching with Redis Vector Store* ([#10887](https://n8n.io/workflows/10887)) | ✅ | ❌ (a hand-built workflow of vector store, IF and LLM nodes around the agent) | ✅ | ❌ | ❌ | partly | ❌ (needs the Redis query engine) |
| Exact-match cache community nodes (e.g. [`n8n-nodes-smartcache`](https://www.npmjs.com/package/n8n-nodes-smartcache), `n8n-nodes-datatable-cache`) | ❌ (hash of exact input) | ❌ (steps in the main flow) | n/a | ❌ | manual | ✅ | n/a |
| Provider prompt caching (OpenAI *Prompt Cache Key*, Anthropic prompt caching) | ❌ | built in | provider-specific | n/a | n/a | ✅ | n/a |
| Semantic-cache libraries and services (LangChain cache interface, Upstash / BetterDB semantic cache, Redis LangCache) | ✅ | ❌ (code, not n8n nodes) | ✅ | ❌ | manual | ❌ | varies |

**The key differences:**

1. **Prompt caching is not response caching.** Provider prompt caching discounts a repeated *prefix*
   (like a long system prompt), but the model still runs and you still wait for every answer. This node
   skips the model call entirely.
2. **One node instead of a workflow.** The official template shows the pattern, but you rebuild it around
   every agent, and it doesn't know about tools, context or scoping. Here you drop one node into the Chat
   Model slot.
3. **Agent semantics built in.** Calls that carry tool results always bypass the cache. Tool-call decisions
   aren't cached unless you opt in. Different tools, models or prompts never share answers.
4. **Works with n8n's internals rather than around them.** Streaming chat, model clones and execution logs
   all behave correctly (see below). Generic libraries don't handle these, and they matter in practice.
5. **Zero-infra friendly.** Any Redis works, and when Redis fails the agent still answers.

---

## Configuration

| Parameter | Default | Notes |
|---|---|---|
| **Similarity Threshold** | `0.9` | Cosine similarity needed for a hit. Higher is stricter. Use `closestSimilarity` on misses to tune it. |
| **Context Matching** | Full Conversation | **Full Conversation**: system prompt and all history must match (safest; with memory, mostly first questions hit). **System Prompt Only**: ignores history (recommended with chat memory; very short follow-ups like "and tomorrow?" could match another conversation). **Question Only**: ignores the system prompt too. |
| Cache Scope Key | – | Extra exact-match partition, e.g. `{{ $json.userId }}`, a tenant or a language. Use it whenever answers are user-specific. |
| TTL (Seconds) | `86400` | `0` means entries never expire. |
| Max Entries per Scope | `500` | Oldest entries are evicted beyond this. Bounds lookup cost. |
| Cache Tool Calls | off | Also replays the model's *decision* to call a tool (the tool still runs fresh). The arguments come from the similar past question, so use with care. |
| Disable Streaming | on | Needed so streaming chats go through the cache. Replies still appear in streaming chats. |
| Key Prefix | `n8n-semantic-cache` | Redis key namespace. |

Credential: n8n's built-in **Redis** credential (host, port, user, password, DB, TLS).

---

## Under the hood: things we had to solve

Building this inside n8n surfaced several issues that a naive "check cache, else call LLM" wrapper gets
wrong. Each one is covered by a test.

| Problem we hit | What happened | Fix |
|---|---|---|
| **The cache silently fell off** | `ChatOpenAI.withConfig()`, used by `bindTools()`, which the Agent always calls, returns a *new* model instance, without the cache. | The cache follows clones by wrapping `withConfig`. |
| **Every message missed** | In streaming chat mode the Agent passes per-run options to the model, and LangChain's default cache key includes them, so each message got its own empty cache. | The scope uses a stable key: model identity plus answer-shaping options (tools, response format, …) only. |
| **Empty replies in streaming chat** | Streaming bypasses LangChain's cache, so we disable it. But n8n's chat only shows text that arrives as tokens, and a miss produced none. | Both misses and hits emit the reply as a token. |
| **Phantom model runs in the logs** | On a hit, LangChain still fires the model's callbacks, so n8n showed an "OpenAI Chat Model" run with *estimated* tokens even though no call was made. | On a hit, the connected model's own callbacks are skipped (the Agent's still fire): the model node simply doesn't run. |
| **Questions vs. tool output** | An agent call ending in a tool result depends on fresh data. | Only calls whose last message is the user's are cached. |

---

## Tests

```bash
npm test          # builds, then runs test/e2e.mjs against a real redis-server
```

14 end-to-end scenarios against real Redis and the compiled node, driven through a mocked n8n context:
miss → store → hit, paraphrase hits with zero usage, closest-score reporting, scope separation (system
prompt, scope key, tools), the tool-calling agent flow, cached tool-call replay, streaming, models whose
`bindTools()` clones, per-run options, no phantom model runs on hits, eviction, and Redis-down fail-open.

Real n8n, offline: [`test/fake-openai.mjs`](test/fake-openai.mjs) is an OpenAI-compatible mock (canned
answers plus trigram embeddings). With
[`test/n8n-smoke.workflow.json`](test/n8n-smoke.workflow.json) you can run a real Agent through `n8n
execute` without an API key. We verified the node on n8n 2.50 both this way and through a streaming Chat
Trigger.

---

## Limitations and roadmap

**Today**
- Brute-force similarity per scope: great up to low thousands of entries per scope, not millions.
- Only text questions are cached; image and file inputs bypass.
- Dynamic system prompts (e.g. containing `{{ $now }}`) change the scope on every run. Keep them stable,
  or use *Question Only* plus a *Cache Scope Key*.
- Self-hosted n8n only (community node).

**Next**
- Pluggable storage: in-memory, Postgres/pgvector, or an n8n *Vector Store* input.
- Redis 8 / Redis Stack `FT.SEARCH` KNN when available, with brute force as the fallback.
- Exact-match fast path before embedding.
- Hit rate and tokens-saved stats per scope; invalidation ("forget answers similar to X").

---

## Project layout

```
nodes/SemanticCache/
  SemanticCache.node.ts   n8n node: UI, Redis client, wiring, execution-log reporting
  semanticCache.ts        LangChain cache + model wrapper (scope key, prefetch, streaming, clones)
  store.ts                CacheStore interface + plain-Redis implementation
demo/                     importable demo workflow
test/                     e2e tests, offline OpenAI mock, real-n8n smoke workflow
docs/                     screenshots and the demo video script (docs/demo-script.md)
```

## License

MIT
