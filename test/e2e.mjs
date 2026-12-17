// End-to-end test: real Redis + the compiled node + a mocked n8n supplyData context.
// Run: npm test   (needs redis-server on PATH)
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';

const require = createRequire(import.meta.url);
const { SemanticCache } = require('../dist/nodes/SemanticCache/SemanticCache.node.js');
const { BaseChatModel } = require('@langchain/core/language_models/chat_models');
const { AIMessage, AIMessageChunk, HumanMessage, SystemMessage, ToolMessage } = require('@langchain/core/messages');
const { ChatGenerationChunk } = require('@langchain/core/outputs');
const { createClient } = require('redis');

const PORT = 6391;
spawnSync('redis-server', ['--port', String(PORT), '--daemonize', 'yes', '--save', '', '--appendonly', 'no']);
await new Promise((r) => setTimeout(r, 300));
const redis = createClient({ socket: { port: PORT } });
redis.on('error', () => {});
await redis.connect();
await redis.flushAll();

// ---- fakes ---------------------------------------------------------------
const STOP = new Set(['what', 'is', 'the', 'a', 'an', 'of', 'to', 'do', 'i', 'me', 'tell', 'please', 'in', 'how', 's']);
const fakeEmbeddings = {
	calls: 0,
	async embedQuery(text) {
		this.calls++;
		const v = new Array(256).fill(0);
		for (const w of text.toLowerCase().replace(/'s\b/g, '').split(/[^a-z0-9]+/)) {
			if (!w || STOP.has(w)) continue;
			let h = 0;
			for (const c of w) h = (h * 31 + c.charCodeAt(0)) >>> 0;
			v[h % 256] += 1;
		}
		return v;
	},
};

class FakeChat extends BaseChatModel {
	constructor(reply) {
		super({});
		this.reply = reply; // (messages, options) => AIMessage
		this.calls = 0;
	}
	_llmType() {
		return 'fake-chat';
	}
	bindTools(tools) {
		return this.withConfig({ tools });
	}
	async _generate(messages, options) {
		this.calls++;
		const message = this.reply(messages, options);
		return { generations: [{ text: typeof message.content === 'string' ? message.content : '', message }] };
	}
	async *_streamResponseChunks(messages, options) {
		this.calls++;
		const message = this.reply(messages, options);
		for (const piece of String(message.content).split(' ')) {
			yield new ChatGenerationChunk({ text: piece + ' ', message: new AIMessageChunk(piece + ' ') });
		}
	}
}

// Mimics @langchain/openai 1.x: withConfig()/bindTools() return a NEW model instance.
class CloningFakeChat extends FakeChat {
	withConfig(config) {
		const clone = new CloningFakeChat(this.reply);
		clone.counter = this.counter ?? this;
		clone.defaultOptions = { ...(this.defaultOptions ?? {}), ...config };
		return clone;
	}
	async _generate(messages, options) {
		(this.counter ?? this).calls++;
		const message = this.reply(messages, options);
		return { generations: [{ text: String(message.content), message }] };
	}
}

const answer = (m) => new AIMessage({ content: `ANSWER to: ${m.at(-1).content}`, id: 'run-123' });

function makeContext({ model, params = {}, port = PORT }) {
	const runs = [];
	let idx = 0;
	const values = {
		threshold: 0.8,
		contextMode: 'full',
		options: { keyPrefix: 'test' },
		...params,
	};
	return {
		runs,
		ctx: {
			async getInputConnectionData(type) {
				return type === 'ai_languageModel' ? model : [fakeEmbeddings];
			},
			getNodeParameter(name, _i, fallback) {
				return values[name] ?? fallback;
			},
			async getCredentials() {
				return { host: '127.0.0.1', port, database: 0, ssl: false };
			},
			getNode: () => ({ name: 'Semantic Cache' }),
			logger: { debug() {}, warn() {} },
			addInputData() {
				return { index: idx++ };
			},
			addOutputData(_t, _i, data) {
				runs.push(data[0][0].json);
			},
		},
	};
}

async function supply(opts) {
	const node = new SemanticCache();
	const { ctx, runs } = makeContext(opts);
	const supplied = await node.supplyData.call(ctx, 0);
	return { model: supplied.response, close: supplied.closeFunction, runs };
}

const lookups = (runs) => runs.filter((r) => ['hit', 'miss', 'bypass', 'error'].includes(r.cache));
let passed = 0;
async function test(name, fn) {
	await fn();
	passed++;
	console.log(`  ✓ ${name}`);
}

// ---- scenarios -----------------------------------------------------------
const SYS = new SystemMessage('You are a geography assistant.');

await test('first question is a miss, calls the model and stores the answer', async () => {
	const inner = new FakeChat(answer);
	const { model, runs, close } = await supply({ model: inner });
	const res = await model.invoke([SYS, new HumanMessage('What is the capital of France?')]);
	assert.equal(inner.calls, 1);
	assert.equal(res.content, 'ANSWER to: What is the capital of France?');
	assert.equal(lookups(runs).at(-1).cache, 'miss');
	assert.equal(await redis.zCard((await redis.keys('test:idx:*'))[0]), 1);
	await close();
});

await test('paraphrase is a hit: no model call, zero usage, metadata says why', async () => {
	const inner = new FakeChat(answer);
	const { model, runs, close } = await supply({ model: inner });
	const res = await model.invoke([SYS, new HumanMessage("Tell me France's capital city")]);
	assert.equal(inner.calls, 0);
	assert.equal(res.content, 'ANSWER to: What is the capital of France?');
	assert.equal(res.usage_metadata.total_tokens, 0);
	assert.equal(res.response_metadata.semantic_cache.hit, true);
	assert.equal(res.response_metadata.semantic_cache.matched_question, 'What is the capital of France?');
	assert.ok(res.id !== 'run-123', 'provider id must not be replayed');
	assert.equal(lookups(runs).at(-1).cache, 'hit');
	console.log(`      similarity=${lookups(runs).at(-1).similarity.toFixed(3)}`);
	await close();
});

await test('unrelated question misses and reports the closest score for tuning', async () => {
	const inner = new FakeChat(answer);
	const { model, runs, close } = await supply({ model: inner });
	await model.invoke([SYS, new HumanMessage('What is the capital of Germany?')]);
	assert.equal(inner.calls, 1);
	assert.equal(lookups(runs).at(-1).cache, 'miss');
	assert.ok(lookups(runs).at(-1).closestSimilarity < 0.8 && lookups(runs).at(-1).closestSimilarity > 0);
	console.log(`      closest=${lookups(runs).at(-1).closestSimilarity} ("${lookups(runs).at(-1).closestQuestion}")`);
	await close();
});

await test('different system prompt = different scope (full context mode)', async () => {
	const inner = new FakeChat(answer);
	const { model, close } = await supply({ model: inner });
	await model.invoke([new SystemMessage('You are a pirate.'), new HumanMessage('What is the capital of France?')]);
	assert.equal(inner.calls, 1);
	await close();
});

await test('"question" mode ignores the system prompt', async () => {
	const inner = new FakeChat(answer);
	const { model, close } = await supply({ model: inner, params: { contextMode: 'question' } });
	await model.invoke([new SystemMessage('A'), new HumanMessage('capital of Spain?')]);
	await model.invoke([new SystemMessage('B'), new HumanMessage('What is the capital of Spain')]);
	assert.equal(inner.calls, 1);
	await close();
});

await test('scope key partitions the cache (e.g. per user)', async () => {
	const inner = new FakeChat(answer);
	const a = await supply({ model: inner, params: { options: { keyPrefix: 'test', scopeKey: 'alice' } } });
	await a.model.invoke([SYS, new HumanMessage('capital of Italy?')]);
	const b = await supply({ model: inner, params: { options: { keyPrefix: 'test', scopeKey: 'bob' } } });
	await b.model.invoke([SYS, new HumanMessage('capital of Italy?')]);
	assert.equal(inner.calls, 2);
	await a.close();
	await b.close();
});

await test('agent flow: tool-call responses are not cached, tool results bypass the cache', async () => {
	const tool = { type: 'function', function: { name: 'get_weather', description: 'w', parameters: { type: 'object', properties: {} } } };
	const inner = new FakeChat((m) =>
		m.at(-1)._getType() === 'tool'
			? new AIMessage('It is sunny in Paris.')
			: new AIMessage({ content: '', tool_calls: [{ id: 'c1', name: 'get_weather', args: { city: 'Paris' } }] }),
	);
	const { model, runs, close } = await supply({ model: inner });
	const bound = model.bindTools([tool]);
	const first = await bound.invoke([SYS, new HumanMessage('Weather in Paris?')]);
	assert.equal(first.tool_calls.length, 1);
	assert.equal(lookups(runs).at(-1).cache, 'miss');
	await bound.invoke([SYS, new HumanMessage('Weather in Paris?'), first, new ToolMessage({ content: '21C sunny', tool_call_id: 'c1' })]);
	assert.equal(lookups(runs).at(-1).cache, 'bypass');
	// asking again still goes to the model, since the tool call wasn't stored
	await bound.invoke([SYS, new HumanMessage('Weather in Paris?')]);
	assert.equal(inner.calls, 3);
	await close();
});

await test('agent flow with cacheToolCalls: cached tool call is replayed intact', async () => {
	const tool = { type: 'function', function: { name: 'get_weather', description: 'w', parameters: { type: 'object', properties: {} } } };
	const inner = new FakeChat(() => new AIMessage({ content: '', tool_calls: [{ id: 'c1', name: 'get_weather', args: { city: 'Rome' } }] }));
	const { model, close } = await supply({ model: inner, params: { options: { keyPrefix: 'test', cacheToolCalls: true } } });
	const bound = model.bindTools([tool]);
	await bound.invoke([SYS, new HumanMessage('Weather in Rome?')]);
	const replay = await bound.invoke([SYS, new HumanMessage('weather in Rome')]);
	assert.equal(inner.calls, 1);
	assert.deepEqual(replay.tool_calls.map((c) => [c.name, c.args]), [['get_weather', { city: 'Rome' }]]);
	// same question but no tools bound -> different scope (tools are part of the key)
	await model.invoke([SYS, new HumanMessage('Weather in Rome?')]);
	assert.equal(inner.calls, 2);
	await close();
});

await test('streaming (as the Agent does with streaming on) still hits the cache', async () => {
	const inner = new FakeChat(answer);
	const { model, close } = await supply({ model: inner });
	let text = '';
	for await (const chunk of await model.stream([SYS, new HumanMessage('capital city of France')])) text += chunk.content;
	assert.equal(inner.calls, 0);
	assert.equal(text, 'ANSWER to: What is the capital of France?');
	await close();
});

await test('cache survives providers whose bindTools() clones the model (ChatOpenAI 1.x)', async () => {
	await redis.flushAll();
	const inner = new CloningFakeChat(answer);
	const { model, runs, close } = await supply({ model: inner });
	const tool = { type: 'function', function: { name: 't', description: 't', parameters: { type: 'object', properties: {} } } };
	const bound = model.bindTools([tool]);
	assert.notEqual(bound, model);
	await bound.invoke([SYS, new HumanMessage('What is the capital of Portugal?')]);
	const again = await model.bindTools([tool]).invoke([SYS, new HumanMessage('capital city of Portugal')]);
	assert.equal(inner.calls, 1);
	assert.equal(again.response_metadata.semantic_cache.hit, true);
	assert.deepEqual(lookups(runs).map((r) => r.cache), ['miss', 'hit']);
	await close();
});

await test('per-run call options (like n8n Agent streaming passes) do not split the cache', async () => {
	await redis.flushAll();
	const inner = new FakeChat(answer);
	const { model, close } = await supply({ model: inner });
	await model.invoke([SYS, new HumanMessage('hello')], { runToken: Math.random(), __streamHandler: { id: Math.random() } });
	const res = await model.invoke([SYS, new HumanMessage('hello')], { runToken: Math.random(), __streamHandler: { id: Math.random() } });
	assert.equal(inner.calls, 1);
	assert.equal(res.response_metadata.semantic_cache.hit, true);
	await close();
});

await test("a hit does not fire the model's own callbacks (no phantom model run in n8n), caller callbacks still do", async () => {
	await redis.flushAll();
	const inner = new FakeChat(answer);
	const ownEvents = [];
	inner.callbacks = [{ handleChatModelStart: () => ownEvents.push('start'), handleLLMEnd: () => ownEvents.push('end') }];
	const { model, close } = await supply({ model: inner });
	await model.invoke([SYS, new HumanMessage('capital of Norway?')]);
	assert.deepEqual(ownEvents, ['start', 'end']);
	const tokens = [];
	const res = await model.invoke([SYS, new HumanMessage('capital of Norway?')], {
		callbacks: [{ handleLLMNewToken: (t) => tokens.push(t) }],
	});
	assert.equal(res.response_metadata.semantic_cache.hit, true);
	assert.deepEqual(ownEvents, ['start', 'end'], 'model callbacks must not fire on a hit');
	assert.equal(tokens.join(''), 'ANSWER to: capital of Norway?', 'caller still receives the reply as a token');
	assert.equal(inner.callbacks.length, 1, 'model callbacks restored');
	assert.equal(fakeEmbeddings.calls > 0, true);
	await close();
});

await test('max entries per scope evicts oldest', async () => {
	await redis.flushAll();
	const inner = new FakeChat(answer);
	const { model, close } = await supply({ model: inner, params: { options: { keyPrefix: 'test', maxEntries: 2 } } });
	for (const q of ['alpha question', 'bravo question', 'charlie question']) await model.invoke([SYS, new HumanMessage(q)]);
	const [idx] = await redis.keys('test:idx:*');
	assert.equal(await redis.zCard(idx), 2);
	assert.equal((await redis.keys('test:e:*')).length, 2);
	await close();
});

await test('Redis down: fails open and still answers via the model', async () => {
	const inner = new FakeChat(answer);
	const { model, runs, close } = await supply({ model: inner, port: 6399 });
	const res = await model.invoke([SYS, new HumanMessage('capital of France?')]);
	assert.equal(res.content, 'ANSWER to: capital of France?');
	assert.equal(lookups(runs).at(-1).cache, 'error');
	await close().catch(() => {});
});

console.log(`\n${passed} passed`);
await redis.sendCommand(['SHUTDOWN', 'NOSAVE']).catch(() => {});
process.exit(0);
