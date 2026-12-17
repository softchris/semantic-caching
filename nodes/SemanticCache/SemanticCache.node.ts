import {
	NodeConnectionTypes,
	NodeOperationError,
	type INodeType,
	type INodeTypeDescription,
	type ISupplyDataFunctions,
	type SupplyData,
} from 'n8n-workflow';
import { createClient } from 'redis';
import { attachSemanticCache, SemanticLLMCache, type CacheEvent, type ContextMode } from './semanticCache';
import { RedisBruteForceStore, type RedisLike } from './store';

function firstConnection<T>(value: unknown): T | undefined {
	return (Array.isArray(value) ? value[0] : value) as T | undefined;
}

export class SemanticCache implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Semantic Cache',
		name: 'semanticCache',
		icon: 'file:semanticCache.svg',
		group: ['transform'],
		version: 1,
		description:
			'Answers from Redis when a semantically similar question was already answered, otherwise calls the connected model',
		defaults: {
			name: 'Semantic Cache',
		},
		codex: {
			categories: ['AI'],
			subcategories: {
				AI: ['Language Models'],
			},
		},
		inputs: [
			{
				type: NodeConnectionTypes.AiLanguageModel,
				displayName: 'Model',
				required: true,
				maxConnections: 1,
			},
			{
				type: NodeConnectionTypes.AiEmbedding,
				displayName: 'Embedding',
				required: true,
				maxConnections: 1,
			},
		],
		outputs: [NodeConnectionTypes.AiLanguageModel],
		outputNames: ['Model'],
		credentials: [
			{
				name: 'redis',
				required: true,
			},
		],
		properties: [
			{
				displayName:
					'Plug this node into the Chat Model slot of an AI Agent or Chain, then connect your real chat model and an embedding model to it.',
				name: 'notice',
				type: 'notice',
				default: '',
			},
			{
				displayName: 'Similarity Threshold',
				name: 'threshold',
				type: 'number',
				typeOptions: { minValue: 0, maxValue: 1, numberPrecision: 2 },
				default: 0.9,
				description:
					'Cosine similarity (0-1) a past question needs to be served from cache. Higher = stricter. Misses report the closest score, use that to tune.',
			},
			{
				displayName: 'Context Matching',
				name: 'contextMode',
				type: 'options',
				default: 'full',
				description:
					'Which part of the conversation must match exactly (the last user question is matched semantically)',
				options: [
					{
						name: 'Full Conversation',
						value: 'full',
						description:
							'System prompt and all earlier messages must be identical. Safest; with chat memory, mostly first questions hit.',
					},
					{
						name: 'System Prompt Only',
						value: 'system',
						description:
							'Ignore chat history. More hits, but follow-ups like "and tomorrow?" can match the wrong conversation.',
					},
					{
						name: 'Question Only',
						value: 'question',
						description: 'Ignore system prompt and history. Only model settings and tools must match.',
					},
				],
			},
			{
				displayName: 'Options',
				name: 'options',
				type: 'collection',
				placeholder: 'Add Option',
				default: {},
				options: [
					{
						displayName: 'Cache Scope Key',
						name: 'scopeKey',
						type: 'string',
						default: '',
						description:
							'Extra exact-match partition, e.g. {{ $json.userId }} or a tenant ID, so answers never leak across scopes',
					},
					{
						displayName: 'TTL (Seconds)',
						name: 'ttlSeconds',
						type: 'number',
						typeOptions: { minValue: 0 },
						default: 86400,
						description: 'How long cached answers live. 0 = forever.',
					},
					{
						displayName: 'Max Entries per Scope',
						name: 'maxEntries',
						type: 'number',
						typeOptions: { minValue: 1 },
						default: 500,
						description:
							'Oldest entries are evicted beyond this. Lookups scan one scope, so keep this modest.',
					},
					{
						displayName: 'Cache Tool Calls',
						name: 'cacheToolCalls',
						type: 'boolean',
						default: false,
						description:
							'Whether to also cache responses where the model decided to call a tool. Tools still run fresh, but their arguments come from the similar past question.',
					},
					{
						displayName: 'Disable Streaming',
						name: 'disableStreaming',
						type: 'boolean',
						default: true,
						description:
							'Whether to turn off token streaming on the model. Streaming bypasses the cache, so leave on unless you need streaming more than caching.',
					},
					{
						displayName: 'Key Prefix',
						name: 'keyPrefix',
						type: 'string',
						default: 'n8n-semantic-cache',
					},
				],
			},
		],
	};

	async supplyData(this: ISupplyDataFunctions, itemIndex: number): Promise<SupplyData> {
		const model = firstConnection<object>(
			await this.getInputConnectionData(NodeConnectionTypes.AiLanguageModel, itemIndex),
		);
		if (!model) {
			throw new NodeOperationError(this.getNode(), 'No chat model connected', { itemIndex });
		}
		const embeddings = firstConnection<{ embedQuery(text: string): Promise<number[]> }>(
			await this.getInputConnectionData(NodeConnectionTypes.AiEmbedding, itemIndex),
		);
		if (!embeddings) {
			throw new NodeOperationError(this.getNode(), 'No embedding model connected', { itemIndex });
		}

		const threshold = this.getNodeParameter('threshold', itemIndex, 0.9) as number;
		const contextMode = this.getNodeParameter('contextMode', itemIndex, 'full') as ContextMode;
		const options = this.getNodeParameter('options', itemIndex, {}) as {
			scopeKey?: string;
			ttlSeconds?: number;
			maxEntries?: number;
			cacheToolCalls?: boolean;
			disableStreaming?: boolean;
			keyPrefix?: string;
		};

		const credentials = await this.getCredentials('redis');
		const socket: Record<string, unknown> = {
			host: credentials.host as string,
			port: credentials.port as number,
			tls: credentials.ssl === true,
			connectTimeout: 3000,
			// Give up quickly so a dead Redis degrades to "no cache" instead of hanging the agent.
			reconnectStrategy: (retries: number) =>
				retries >= 2 ? new Error('Redis unreachable') : 100 * (retries + 1),
		};
		if (credentials.ssl === true && credentials.disableTlsVerification === true) {
			socket.rejectUnauthorized = false;
		}
		const client = createClient({
			socket,
			database: credentials.database as number,
			username: (credentials.user as string) || undefined,
			password: (credentials.password as string) || undefined,
		});
		client.on('error', () => {
			// surfaced via failed commands; cache fails open
		});
		let connecting: Promise<unknown> | undefined;
		const getClient = async () => {
			if (!client.isOpen) {
				connecting ??= client.connect().catch((error: unknown) => {
					connecting = undefined;
					throw error;
				});
				await connecting;
			}
			return client as unknown as RedisLike;
		};

		const store = new RedisBruteForceStore(getClient, options.keyPrefix || 'n8n-semantic-cache');

		// Show every lookup as a run of this node in the execution view.
		const report = (event: CacheEvent) => {
			this.logger.debug(`Semantic cache: ${event.type}`, { ...event });
			const input =
				'query' in event ? { question: event.query } : { question: null as string | null };
			const { index } = this.addInputData(NodeConnectionTypes.AiLanguageModel, [[{ json: input }]]);
			this.addOutputData(NodeConnectionTypes.AiLanguageModel, index, [[{ json: { cache: event.type, ...event } }]]);
		};

		const cache = new SemanticLLMCache(
			embeddings,
			store,
			{
				threshold,
				contextMode,
				scopeKey: options.scopeKey ?? '',
				ttlSeconds: options.ttlSeconds ?? 86400,
				maxEntries: options.maxEntries ?? 500,
				cacheToolCalls: options.cacheToolCalls ?? false,
			},
			report,
		);

		try {
			attachSemanticCache(model, cache, { disableStreaming: options.disableStreaming ?? true });
		} catch (error) {
			throw new NodeOperationError(this.getNode(), (error as Error).message, { itemIndex });
		}

		return {
			response: model,
			closeFunction: async () => {
				if (client.isOpen) await client.quit();
			},
		};
	}
}
