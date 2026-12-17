import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { BaseCache, deserializeStoredGeneration, serializeGeneration } from '@langchain/core/caches';
import type { Generation } from '@langchain/core/outputs';
import type { CacheStore } from './store';

/** What part of the conversation must match *exactly* for two prompts to share cache entries. */
export type ContextMode = 'full' | 'system' | 'question';

export interface SemanticCacheOptions {
	threshold: number;
	contextMode: ContextMode;
	/** Extra exact-match partition, e.g. tenant / user / language. */
	scopeKey: string;
	ttlSeconds: number;
	maxEntries: number;
	/** Also cache responses that are tool calls (not just final text answers). */
	cacheToolCalls: boolean;
}

export type CacheEvent =
	| { type: 'hit'; query: string; similarity: number; matchedQuery: string; key?: ScopeDebug }
	| { type: 'miss'; query: string; closestSimilarity?: number; closestQuestion?: string; scanned: number; key?: ScopeDebug }
	| { type: 'bypass'; reason: string }
	| { type: 'stored'; query: string; key?: ScopeDebug }
	| { type: 'not_stored'; query: string; reason: string; key?: ScopeDebug }
	| { type: 'error'; stage: 'lookup' | 'store'; message: string };

export interface EmbeddingsLike {
	embedQuery(text: string): Promise<number[]>;
}

interface MessageLike {
	type?: string;
	getType?: () => string;
	_getType?: () => string;
	content: unknown;
	tool_calls?: Array<{ name: string; args: unknown }>;
	tool_call_id?: string;
}

export interface ScopeDebug {
	scope: string;
	/** Short hashes of each part of the exact-match key, so two runs can be compared */
	modelSettingsHash: string;
	contextHash: string;
	contextMessages: number;
	/** The model/call settings that are part of the key (truncated) */
	modelSettings: string;
}

interface PendingCall {
	messages: MessageLike[];
	/** Stable identity of model + answer-shaping call options (see modelKey) */
	modelKey: string;
	debug?: ScopeDebug;
	query?: string;
	vector?: number[];
	scope?: string;
	bypassed?: boolean;
	/** Set when the lookup already ran in the generate() wrapper (see attachSemanticCache) */
	prefetched?: { result: Generation[] | null };
}

interface CallContext {
	byPrompt: Map<string, PendingCall>;
}

const als = new AsyncLocalStorage<CallContext>();
const WRAPPED = Symbol.for('n8n-semantic-cache.wrapped');

function messageType(m: MessageLike): string {
	if (typeof m.getType === 'function') return m.getType();
	if (typeof m._getType === 'function') return m._getType();
	return m.type ?? 'unknown';
}

function contentText(content: unknown): string {
	if (typeof content === 'string') return content;
	if (Array.isArray(content)) {
		return content
			.map((p) => (typeof p === 'string' ? p : p && typeof p === 'object' && 'text' in p ? String(p.text) : ''))
			.join('')
			.trim();
	}
	return '';
}

function hasNonTextContent(content: unknown): boolean {
	return (
		Array.isArray(content) &&
		content.some((p) => p && typeof p === 'object' && 'type' in p && p.type !== 'text')
	);
}

function fingerprint(m: MessageLike) {
	return {
		t: messageType(m),
		c: typeof m.content === 'string' ? m.content : JSON.stringify(m.content),
		tc: m.tool_calls?.map((c) => [c.name, c.args]),
		id: m.tool_call_id,
	};
}

/**
 * LangChain cache implementation. LangChain only hands `lookup` a flattened prompt string,
 * so the wrapped `generate` (see attachSemanticCache) stashes the structured messages in
 * AsyncLocalStorage, keyed by that same string.
 */
export class SemanticLLMCache extends BaseCache {
	constructor(
		private readonly embeddings: EmbeddingsLike,
		private readonly store: CacheStore,
		private readonly options: SemanticCacheOptions,
		private readonly onEvent: (event: CacheEvent) => void = () => {},
	) {
		super();
	}

	private prepare(prompt: string, llmKey: string): PendingCall | null {
		const call = als.getStore()?.byPrompt.get(prompt);
		if (!call) {
			this.onEvent({ type: 'bypass', reason: 'Call did not go through generate()' });
			return null;
		}
		const { messages } = call;
		const last = messages[messages.length - 1];
		const bypass = (reason: string) => {
			call.bypassed = true;
			this.onEvent({ type: 'bypass', reason });
			return null;
		};

		if (!last || messageType(last) !== 'human') {
			// e.g. the agent is feeding a tool result back to the model: the answer depends on
			// fresh tool output, so never serve it from cache.
			return bypass(`Last message is "${last ? messageType(last) : 'none'}", not a user question`);
		}
		if (hasNonTextContent(last.content)) return bypass('Question contains non-text content (images/files)');
		const query = contentText(last.content);
		if (!query) return bypass('Empty question');

		const context = messages.slice(0, -1);
		const contextParts =
			this.options.contextMode === 'full'
				? context.map(fingerprint)
				: this.options.contextMode === 'system'
					? context.filter((m) => messageType(m) === 'system').map(fingerprint)
					: [];

		const h = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 12);
		call.query = query;
		call.scope = createHash('sha256')
			.update(JSON.stringify([call.modelKey, this.options.scopeKey, this.options.contextMode, contextParts]))
			.digest('hex')
			.slice(0, 32);
		call.debug = {
			scope: call.scope,
			modelSettingsHash: h(call.modelKey),
			contextHash: h(contextParts),
			contextMessages: contextParts.length,
			modelSettings: call.modelKey.length > 600 ? `${call.modelKey.slice(0, 600)}…` : call.modelKey,
		};
		return call;
	}

	async lookup(prompt: string, llmKey: string): Promise<Generation[] | null> {
		const pending = als.getStore()?.byPrompt.get(prompt);
		if (pending?.prefetched) return pending.prefetched.result;
		return this.doLookup(prompt, llmKey);
	}

	/** Runs the lookup ahead of LangChain's own cache check and remembers the result for it. */
	async prefetch(prompt: string): Promise<Generation[] | null> {
		const pending = als.getStore()?.byPrompt.get(prompt);
		if (!pending) return null;
		const result = await this.doLookup(prompt, '');
		pending.prefetched = { result };
		return result;
	}

	private async doLookup(prompt: string, llmKey: string): Promise<Generation[] | null> {
		const call = this.prepare(prompt, llmKey);
		if (!call) return null;
		try {
			call.vector = await this.embeddings.embedQuery(call.query!);
			const { hit: found, closest, scanned } = await this.store.search(
				call.scope!,
				call.vector,
				this.options.threshold,
			);
			if (!found) {
				this.onEvent({
					type: 'miss',
					query: call.query!,
					closestSimilarity: closest ? Number(closest.similarity.toFixed(4)) : undefined,
					closestQuestion: closest?.query,
					scanned,
					key: call.debug,
				});
				return null;
			}
			this.onEvent({
				type: 'hit',
				query: call.query!,
				similarity: found.similarity,
				matchedQuery: found.query,
				key: call.debug,
			});
			return (found.generations as Parameters<typeof deserializeStoredGeneration>[0][]).map((g) => {
				const gen = deserializeStoredGeneration(g) as Generation & {
					message?: { response_metadata?: Record<string, unknown> };
				};
				if (gen.message) {
					gen.message.response_metadata = {
						...gen.message.response_metadata,
						semantic_cache: {
							hit: true,
							similarity: Number(found.similarity.toFixed(4)),
							matched_question: found.query,
						},
					};
				}
				return gen;
			});
		} catch (error) {
			// Fail open: a broken cache must never break the agent.
			call.bypassed = true;
			this.onEvent({ type: 'error', stage: 'lookup', message: (error as Error).message });
			return null;
		}
	}

	async update(prompt: string, _llmKey: string, value: Generation[]): Promise<void> {
		const call = als.getStore()?.byPrompt.get(prompt);
		if (!call || call.bypassed || !call.vector || !call.scope || !call.query) return;

		const isToolCall = value.some((g) => {
			const msg = (g as { message?: MessageLike }).message;
			return !!msg?.tool_calls?.length;
		});
		if (isToolCall && !this.options.cacheToolCalls) {
			this.onEvent({ type: 'not_stored', query: call.query, reason: 'Response is a tool call', key: call.debug });
			return;
		}
		if (!isToolCall && value.every((g) => !g.text?.trim())) {
			this.onEvent({ type: 'not_stored', query: call.query, reason: 'Empty response', key: call.debug });
			return;
		}

		try {
			await this.store.add(
				call.scope,
				{
					query: call.query,
					vector: call.vector,
					generations: value.map((g) => {
						const s = serializeGeneration(g) as { message?: { data?: Record<string, unknown> } };
						// Don't replay provider-specific ids / usage from the original call.
						if (s.message?.data) {
							delete s.message.data.id;
							delete s.message.data.usage_metadata;
						}
						return s;
					}),
				},
				this.options.ttlSeconds,
				this.options.maxEntries,
			);
			this.onEvent({ type: 'stored', query: call.query, key: call.debug });
		} catch (error) {
			this.onEvent({ type: 'error', stage: 'store', message: (error as Error).message });
		}
	}
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ChatModel = any;

/**
 * Call options that change what the model would answer. Everything else LangChain passes per call
 * (run ids, stream handlers, tracing metadata, abort signals, ...) is deliberately ignored: n8n's
 * Agent passes per-run values there, which would give every message its own empty cache.
 */
const ANSWER_SHAPING_OPTIONS = [
	'tools',
	'tool_choice',
	'functions',
	'function_call',
	'response_format',
	'text',
	'stop',
	'strict',
	'parallel_tool_calls',
	'reasoning',
	'reasoning_effort',
	'ls_structured_output_format',
];
const MODEL_FIELDS = [
	'model',
	'modelName',
	'temperature',
	'topP',
	'top_p',
	'maxTokens',
	'max_tokens',
	'frequencyPenalty',
	'presencePenalty',
	'seed',
	'reasoning',
];

function toolName(t: unknown): unknown {
	if (!t || typeof t !== 'object') return t;
	const o = t as Record<string, unknown> & { function?: Record<string, unknown> };
	// name + parameters identify a tool; descriptions/ids are irrelevant noise
	if (o.function) return [o.function.name, o.function.parameters];
	if ('name' in o) return [o.name, (o as { schema?: unknown }).schema ?? (o as { parameters?: unknown }).parameters];
	return o;
}

export function modelKey(model: ChatModel, options: unknown): string {
	const opts: Record<string, unknown> = {
		...((model?.defaultOptions as Record<string, unknown>) ?? {}),
		...(options && typeof options === 'object' && !Array.isArray(options) ? (options as Record<string, unknown>) : {}),
	};
	const picked: Record<string, unknown> = {};
	for (const k of ANSWER_SHAPING_OPTIONS) {
		if (opts[k] !== undefined) picked[k] = k === 'tools' && Array.isArray(opts[k]) ? (opts[k] as unknown[]).map(toolName) : opts[k];
	}
	const identity: Record<string, unknown> = {
		type: typeof model?._llmType === 'function' ? model._llmType() : model?.constructor?.name,
	};
	for (const f of MODEL_FIELDS) {
		const v = model?.[f];
		if (v !== undefined && (typeof v !== 'object' || v === null || Array.isArray(v) || Object.keys(v).length < 20)) identity[f] = v;
	}
	const stable = (v: unknown): unknown =>
		Array.isArray(v)
			? v.map(stable)
			: v && typeof v === 'object'
				? Object.fromEntries(Object.keys(v).sort().map((k) => [k, stable((v as Record<string, unknown>)[k])]))
				: v;
	try {
		return JSON.stringify(stable({ identity, options: picked }));
	} catch {
		return JSON.stringify(identity);
	}
}

/**
 * Installs the cache on a LangChain chat model instance (in place, like n8n's Model Selector).
 * Works through bindTools()/withConfig() because those bindings call back into this instance.
 */
export function attachSemanticCache(
	model: ChatModel,
	cache: SemanticLLMCache,
	opts: { disableStreaming: boolean },
): ChatModel {
	const toPromptValue = model?.constructor?._convertInputToPromptValue;
	if (typeof model?.generate !== 'function' || typeof toPromptValue !== 'function') {
		throw new Error('The connected model is not a LangChain chat model');
	}

	if (!model[WRAPPED]) {
		const originalGenerate = model.generate.bind(model);
		model.generate = (messages: unknown[][], options?: unknown, callbacks?: unknown) => {
			const byPrompt = new Map<string, PendingCall>();
			for (const list of messages) {
				const pv = toPromptValue.call(model.constructor, list);
				byPrompt.set(pv.toString(), { messages: pv.messages as MessageLike[], modelKey: modelKey(model, options) });
			}
			return als.run({ byPrompt }, async () => {
				const cache = model.cache as SemanticLLMCache | undefined;
				if (byPrompt.size === 1 && cache instanceof SemanticLLMCache) {
					const [prompt] = byPrompt.keys();
					const hit = await cache.prefetch(prompt);
					if (hit) {
						// Serve the hit without the connected model's own callbacks: otherwise n8n's tracer
						// logs a run of e.g. "OpenAI Chat Model" with *estimated* tokens although no call was
						// made. Callbacks passed in by the caller (the Agent, its stream) still fire.
						const ownCallbacks = model.callbacks;
						model.callbacks = undefined;
						try {
							return await originalGenerate(messages, options, callbacks);
						} finally {
							model.callbacks = ownCallbacks;
						}
					}
				}
				return originalGenerate(messages, options, callbacks);
			});
		};
		// Some providers (e.g. ChatOpenAI in @langchain/openai 1.x) implement withConfig() - and
		// therefore bindTools(), which the Agent always calls - by constructing a *new* model
		// instance. Follow those clones so the cache travels with them.
		if (typeof model.withConfig === 'function') {
			const originalWithConfig = model.withConfig.bind(model);
			model.withConfig = (config: unknown) => {
				const result = originalWithConfig(config);
				const isChatModelClone =
					result &&
					result !== model &&
					typeof result.generate === 'function' &&
					typeof result.constructor?._convertInputToPromptValue === 'function';
				return isChatModelClone ? attachSemanticCache(result, model.cache, opts) : result;
			};
		}
		// With streaming disabled, a cache miss produces no token events, and n8n's streaming chat only
		// shows text that arrives as tokens (empty reply). Cache hits already emit the text as one
		// token (LangChain does that), so do the same for misses unless the provider emitted tokens itself.
		if (opts.disableStreaming && typeof model._generate === 'function') {
			const originalGenerateInner = model._generate.bind(model);
			model._generate = async (messages: unknown, options: unknown, runManager?: ChatModel) => {
				let emitted = false;
				const tracked = runManager
					? new Proxy(runManager, {
							get(target, prop) {
								const value = target[prop];
								if (prop === 'handleLLMNewToken') {
									return (...args: unknown[]) => {
										emitted = true;
										return value.apply(target, args);
									};
								}
								return typeof value === 'function' ? value.bind(target) : value;
							},
						})
					: runManager;
				const result = await originalGenerateInner(messages, options, tracked);
				const text = result?.generations?.[0]?.text;
				if (!emitted && runManager && typeof text === 'string' && text.length > 0) {
					await runManager.handleLLMNewToken(text);
				}
				return result;
			};
		}
		model[WRAPPED] = true;
	}

	model.cache = cache;
	// Token streaming goes through _streamIterator, which skips LangChain's cache.
	// With streaming disabled, .stream() falls back to invoke() -> generate() -> cache.
	if (opts.disableStreaming) model.disableStreaming = true;
	return model;
}
