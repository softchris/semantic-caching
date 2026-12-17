# Demo video script: Semantic Cache for n8n (2:00)

**Format:** screen recording of n8n (1440×900 or 1920×1080) with voice-over. Narration is about 255 words (~1:40 spoken),
leaving ~20 s for pauses while answers appear.
**Callout legend:** 🔲 highlight box · 🔍 zoom in · ➜ arrow · 💬 on-screen caption/text overlay · ✂️ cut

---

## Before you hit record

- [ ] Use **real OpenAI** credentials, so the answers and the token counts in the logs are real.
- [ ] Clear the cache: `redis-cli FLUSHDB` (add `-a <password>` if Redis has one).
- [ ] Workflow imported from `demo/semantic-cache-demo.workflow.json`. Semantic Cache settings:
      **Similarity Threshold 0.90**, **Context Matching: System Prompt Only**.
- [ ] Do one dry run first and note the similarity score your paraphrase gets. With OpenAI embeddings,
      "Whats the capital of France?" vs "What is the capital of France?" is usually well above 0.9. If
      not, use the paraphrase that scored highest.
- [ ] Close the "Production checklist" popup. Start a **new chat session** (↺ next to *Session* in the
      chat panel). Collapse the left sidebar.
- [ ] Browser zoom 110–125% so the JSON in the log panel is readable.
- [ ] Questions ready to paste:
  1. `What is the capital of France?`
  2. `Whats the capital of France?`
  3. `What is the capital of Germany?`

---

## Scene 1: The hook (0:00–0:12)

**On screen:** Title card over the blurred n8n canvas: *"Semantic Cache for n8n AI Agents"*.

**Narration:**
> "Your AI agent gets asked the same questions all day, just worded differently. And every time, you pay
> for a full LLM call, and your user waits for it."

**Callouts:**
- 💬 0:03 Three bubbles pop in one by one: *"What is the capital of France?"*, *"Whats the capital of
  France?"*, *"What's France's capital city?"*
- 💬 0:08 Under them: *"3 questions → 3 LLM calls → same answer"*

---

## Scene 2: What it is (0:12–0:28)

**On screen:** The demo workflow canvas, zoomed to fit.

**Narration:**
> "So we built Semantic Cache, a drop-in node for n8n. It goes into the AI Agent's chat-model slot, and
> your real model and an embeddings model plug into it. If a new question means the same as one we've
> already answered, the answer comes straight from Redis."

**Callouts:**
- 🔲 0:15 Highlight the **Semantic Cache** node.
- ➜ 0:18 Arrow from the Agent's **Chat Model** handle down to Semantic Cache. 💬 *"Sits where the model
  normally goes"*
- ➜ 0:21 Arrows to **OpenAI Chat Model** and **Embeddings OpenAI**. 💬 *"Any chat model · any embeddings"*

---

## Scene 3: Configuration (0:28–0:40)

**On screen:** Double-click Semantic Cache. The parameters panel opens.

**Narration:**
> "Setup is one Redis credential, a similarity threshold, and how much of the conversation has to match.
> Any plain Redis works, no vector module needed."

**Callouts:**
- 🔲 0:30 **Credential** field. 💬 *"Plain Redis / Valkey / Upstash"*
- 🔲 0:33 **Similarity Threshold: 0.90**
- 🔲 0:36 **Context Matching**. 💬 *"Answers never leak across prompts, models or tools"*

✂️ Close the panel.

---

## Scene 4: First question, a miss (0:40–0:58)

**On screen:** Click **Open chat**, paste question 1, press Enter. When the reply arrives, click
**Semantic Cache** in the *Logs* panel.

**Narration:**
> "First question: what is the capital of France? The cache is empty, so it's a miss. The call goes to
> OpenAI, and the answer is stored, keyed by the question's meaning."

**Callouts:**
- 🔍 0:47 Zoom on the log tree: **Semantic Cache → OpenAI Chat Model** with its token count.
- 🔲 0:50 In the output JSON: `"cache": "miss"`
- 💬 0:53 *"Miss → LLM called → answer stored"*
- (optional) 🔲 the second Semantic Cache entry: `"cache": "stored"`

---

## Scene 5: The paraphrase, a hit (0:58–1:22) ⭐ *the money shot*

**On screen:** Paste question 2 (the reworded one), press Enter. The reply appears almost instantly.
Click **Semantic Cache** in the logs.

**Narration:**
> "Now the same question, worded differently. Instant answer. The log says it's a hit: ninety percent
> similar to the question we already answered. And look at the canvas: the OpenAI node didn't run at
> all. Zero tokens, near-zero latency."

**Callouts:**
- 💬 1:02 Stopwatch overlay beside the chat reply: *"⚡ instant"* (or show the execution time from the logs
  header).
- 🔲 1:06 In the output JSON: `"cache": "hit"`, `"similarity": 0.9…`,
  `"matchedQuery": "What is the capital of France?"`
- 🔍 1:12 Zoom on the canvas: **OpenAI Chat Model has no green check** and isn't in the log tree.
  ➜ 💬 *"Model never called"*
- 💬 1:17 *"0 tokens"*

---

## Scene 6: A different question, a miss with a score (1:22–1:38)

**On screen:** Paste question 3, press Enter, then click **Semantic Cache** in the logs.

**Narration:**
> "But it's not just fuzzy matching. Ask about Germany and it's a miss, because the meaning is different.
> The log even shows how close it came, which makes tuning the threshold easy."

**Callouts:**
- 🔲 1:30 `"closestSimilarity": 0.7…` and `"closestQuestion": "What is the capital of France?"`
- 💬 1:33 *"Different meaning → miss (0.76 < 0.90)"* (use your real number)

---

## Scene 7: Why it's different (1:38–1:52)

**On screen:** The README's comparison table, or a simple slide with three ✅ lines.

**Narration:**
> "Prompt caching only discounts a repeated prefix; the model still runs. Exact-match caches miss every
> rewording. This node is agent-aware: tool results are never served stale, and it falls back to the
> model if Redis is down."

**Callouts:**
- 💬 1:40 ✅ *"Skips the LLM call, not just a discount"*
- 💬 1:44 ✅ *"Catches paraphrases"*
- 💬 1:48 ✅ *"Agent-aware · scoped · fails open"*

---

## Scene 8: Call to action (1:52–2:00)

**On screen:** End card with the repo URL and the canvas screenshot.

**Narration:**
> "One node, fewer tokens, faster answers. It's open source: grab it on GitHub."

**Callouts:**
- 💬 *"github.com/softchris/semantic-caching"*
- 💬 small text: *"n8n community node · MIT"*

---

## Full narration (for teleprompter / voice-over)

> Your AI agent gets asked the same questions all day, just worded differently. And every time, you pay
> for a full LLM call, and your user waits for it.
>
> So we built Semantic Cache, a drop-in node for n8n. It goes into the AI Agent's chat-model slot, and
> your real model and an embeddings model plug into it. If a new question means the same as one we've
> already answered, the answer comes straight from Redis.
>
> Setup is one Redis credential, a similarity threshold, and how much of the conversation has to match.
> Any plain Redis works, no vector module needed.
>
> First question: what is the capital of France? The cache is empty, so it's a miss. The call goes to
> OpenAI, and the answer is stored, keyed by the question's meaning.
>
> Now the same question, worded differently. Instant answer. The log says it's a hit: ninety percent
> similar to the question we already answered. And look at the canvas: the OpenAI node didn't run at
> all. Zero tokens, near-zero latency.
>
> But it's not just fuzzy matching. Ask about Germany and it's a miss, because the meaning is different.
> The log even shows how close it came, which makes tuning the threshold easy.
>
> Prompt caching only discounts a repeated prefix; the model still runs. Exact-match caches miss every
> rewording. This node is agent-aware: tool results are never served stale, and it falls back to the
> model if Redis is down.
>
> One node, fewer tokens, faster answers. It's open source: grab it on GitHub.

---

## If you have extra time (cut for the 2:00 version)

- **Per-user scoping:** set *Cache Scope Key* to `{{ $json.sessionId }}` and show that two sessions don't
  share answers.
- **Fail-open:** `docker stop redis`, ask a question, and show the agent still answers while the log says
  `"cache": "error"`.
- **Redis view:** `redis-cli --scan --pattern 'n8n-semantic-cache:*'` to show one entry per answered
  question.
