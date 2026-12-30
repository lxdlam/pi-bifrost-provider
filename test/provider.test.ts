import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	createModels,
	getSupportedThinkingLevels,
	type SimpleStreamOptions,
	type StreamOptions,
} from "@earendil-works/pi-ai/compat";
import { getAgentDir, ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
	agentDirFromEnvironment,
	BIFROST_SESSION_HEADER,
	type BifrostConfig,
	type BifrostProviderModel,
	bifrostHeaders,
	buildMetadataIndex,
	configFromEnvironment,
	createBifrostProvider,
	dropRejectedOverrides,
	fetchBifrostModels,
	flagFromArgv,
	isModelsJsonRejected,
	loadMetadataIndex,
	metadataFor,
	normalizeBifrostUrl,
	normalizeModelKey,
	pickAgentDir,
	readOverrides,
	SESSION_AFFINITY_HEADER,
	toProviderModel,
	withBifrostSessionHeader,
} from "../index.ts";

const TEST_MODE = process.env.BIFROST_TEST_MODE ?? "mock";
const INTEGRATION_URL = process.env.BIFROST_TEST_URL;
if (TEST_MODE !== "mock" && TEST_MODE !== "integration") {
	throw new Error(`Unknown BIFROST_TEST_MODE: ${TEST_MODE}`);
}
if (TEST_MODE === "integration" && !INTEGRATION_URL) {
	throw new Error("BIFROST_TEST_URL is required in integration mode");
}
const IS_INTEGRATION = TEST_MODE === "integration";
const EXPECTED_MODEL_ID = "openai/gpt-4";
const EXPECTED_RESPONSE = "Bifrost provider test passed.";

function mockDiscoveryResponse(): Response {
	return Response.json({
		data: [
			{
				id: EXPECTED_MODEL_ID,
				name: "GPT-4 Mock",
				context_length: 8_192,
				max_output_tokens: 4_096,
				reasoning: { supported: false },
				supported_methods: ["chat.completions"],
			},
		],
	});
}

async function activeBackend(): Promise<{
	config: BifrostConfig;
	models: BifrostProviderModel[];
}> {
	if (IS_INTEGRATION) {
		const config = { url: normalizeBifrostUrl(INTEGRATION_URL!) };
		return { config, models: await fetchBifrostModels(config) };
	}
	const config = { url: "https://mock.bifrost.test/openai/v1" };
	return {
		config,
		models: await fetchBifrostModels(config, { fetch: async () => mockDiscoveryResponse() }),
	};
}

test("reads extension flags in both CLI forms", () => {
	assert.equal(flagFromArgv("bifrost-url", ["--bifrost-url", "https://one.example"]), "https://one.example");
	assert.equal(flagFromArgv("bifrost-url", ["--bifrost-url=https://two.example"]), "https://two.example");
	assert.equal(flagFromArgv("bifrost-url", ["--bifrost-url"]), undefined);
});

test("normalizes Bifrost instance and API URLs", () => {
	assert.equal(normalizeBifrostUrl("http://localhost:8080"), "http://localhost:8080/openai/v1");
	assert.equal(normalizeBifrostUrl("https://example.com/gateway/"), "https://example.com/gateway/openai/v1");
	assert.equal(normalizeBifrostUrl("https://example.com/openai"), "https://example.com/openai/v1");
	assert.equal(normalizeBifrostUrl("https://example.com/openai/v1/"), "https://example.com/openai/v1");
	assert.equal(normalizeBifrostUrl("https://example.com/v1/chat/completions"), "https://example.com/v1");
	assert.throws(() => normalizeBifrostUrl(""), /required/u);
	assert.throws(() => normalizeBifrostUrl("file:///tmp/bifrost"), /http/u);
});

test("requires URL and trims optional environment parameters", () => {
	assert.throws(() => configFromEnvironment({}), /BIFROST_URL .* required/u);
	assert.deepEqual(
		configFromEnvironment({
			BIFROST_URL: " http://localhost:8080 ",
			BIFROST_API_KEY: " api-secret ",
			BIFROST_VIRTUAL_KEY: " sk-bf-test ",
		}),
		{
			url: "http://localhost:8080/openai/v1",
			apiKey: "api-secret",
			virtualKey: "sk-bf-test",
		},
	);
	assert.deepEqual(
		configFromEnvironment(
			{ BIFROST_URL: "https://env.example", BIFROST_API_KEY: "env-key" },
			{ url: "https://flag.example/v1", apiKey: "flag-key", virtualKey: "flag-vk" },
		),
		{
			url: "https://flag.example/v1",
			apiKey: "flag-key",
			virtualKey: "flag-vk",
		},
	);
});

test("builds independent API authentication and governance headers", () => {
	assert.deepEqual(bifrostHeaders({ url: "https://example.com/openai/v1" }), {
		Accept: "application/json",
		Authorization: null,
	});
	assert.deepEqual(
		bifrostHeaders({
			url: "https://example.com/openai/v1",
			apiKey: "api-secret",
			virtualKey: "sk-bf-test",
		}),
		{
			Accept: "application/json",
			Authorization: "Bearer api-secret",
			"x-bf-vk": "sk-bf-test",
		},
	);
	assert.deepEqual(
		bifrostHeaders(
			{ url: "https://example.com/openai/v1", apiKey: "configured", virtualKey: "configured-vk" },
			{ authorization: "Bearer override", "X-BF-VK": "override-vk" },
		),
		{
			Accept: "application/json",
			authorization: "Bearer override",
			"X-BF-VK": "override-vk",
		},
	);
});

test("attaches session headers from sessionId without overriding explicit headers", () => {
	const both = (value: string) => ({ [BIFROST_SESSION_HEADER]: value, [SESSION_AFFINITY_HEADER]: value });
	assert.equal(withBifrostSessionHeader(undefined), undefined);
	assert.deepEqual(withBifrostSessionHeader({ headers: { a: "b" } }), { headers: { a: "b" } });
	// A blank ID is dropped so the adapter cannot send it as a header or prompt_cache_key.
	assert.deepEqual(withBifrostSessionHeader({ sessionId: "   " }), { sessionId: undefined });
	assert.deepEqual(withBifrostSessionHeader({ sessionId: "session-123" }), {
		sessionId: "session-123",
		headers: both("session-123"),
	});
	assert.deepEqual(withBifrostSessionHeader({ sessionId: "  session-123  " }), {
		sessionId: "session-123",
		headers: both("session-123"),
	});
	// Header keys are matched case-insensitively, a null value is the suppression
	// sentinel that keeps the caller's choice in place, and sessionId is still
	// normalized when the caller supplies its own header.
	for (const value of ["custom-session", null]) {
		assert.deepEqual(
			withBifrostSessionHeader({
				sessionId: "  session-123  ",
				headers: { "X-BF-Session-Id": value, "X-Session-Id": value },
			}),
			{
				sessionId: "session-123",
				headers: { "X-BF-Session-Id": value, "X-Session-Id": value },
			},
		);
	}
});

test("maps Bifrost model metadata into a pi model", () => {
	const model = toProviderModel({
		id: "anthropic/claude-sonnet-4-6",
		normalized_name: "Claude Sonnet 4.6",
		context_length: 200_000,
		max_output_tokens: 32_000,
		architecture: { input_modalities: ["text", "image"] },
		pricing: {
			prompt: "0.000003",
			completion: "0.000015",
			input_cache_read: "0.0000003",
			input_cache_write: "0.00000375",
		},
		supported_parameters: ["tools", "reasoning_effort"],
		reasoning: { supported_efforts: ["low", "medium", "high"] },
		supported_methods: ["chat.completions"],
	});

	assert.ok(model);
	assert.equal(model.id, "anthropic/claude-sonnet-4-6");
	assert.equal(model.name, "Claude Sonnet 4.6");
	assert.equal(model.contextWindow, 200_000);
	assert.equal(model.maxTokens, 32_000);
	assert.deepEqual(model.input, ["text", "image"]);
	assert.deepEqual(model.cost, { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 });
	assert.equal(model.reasoning, true);
	assert.deepEqual(model.thinkingLevelMap, {
		off: "off",
		minimal: null,
		low: "low",
		medium: "medium",
		high: "high",
		xhigh: null,
		max: null,
	});
	assert.equal(model.compat.sendSessionAffinityHeaders, true);
	assert.equal(model.compat.sessionAffinityFormat, "openrouter");
});

test("omits models that advertise only non-chat methods", () => {
	assert.equal(toProviderModel({ id: "openai/text-embedding-3-small", supported_methods: ["embeddings"] }), undefined);
});

test("discovers models from the active test backend", async () => {
	const { models } = await activeBackend();
	const model = models.find((candidate) => candidate.id === EXPECTED_MODEL_ID);
	assert.ok(model, `${EXPECTED_MODEL_ID} was not returned by ${TEST_MODE} discovery`);
	assert.ok(model.contextWindow > 0);
	assert.ok(model.maxTokens > 0);
});

test("maps discovery responses, forwards headers, and de-duplicates IDs", async () => {
	let requestedUrl: string | undefined;
	let requestedHeaders: Headers | undefined;
	const mockFetch: typeof fetch = async (input, init) => {
		requestedUrl = String(input);
		requestedHeaders = new Headers(init?.headers);
		return Response.json({
			data: [
				{ id: "openai/gpt-test", context_length: 64_000, max_output_tokens: 4_096 },
				{ id: "openai/gpt-test", context_length: 128_000, max_output_tokens: 8_192 },
				{ id: "openai/embed-test", supported_methods: ["embeddings"] },
			],
		});
	};

	const models = await fetchBifrostModels(
		{
			url: "https://bifrost.example/openai/v1",
			apiKey: "api-secret",
			virtualKey: "sk-bf-test",
		},
		{ fetch: mockFetch, metadata: null },
	);

	assert.equal(requestedUrl, "https://bifrost.example/openai/v1/models");
	assert.equal(requestedHeaders?.get("authorization"), "Bearer api-secret");
	assert.equal(requestedHeaders?.get("x-bf-vk"), "sk-bf-test");
	assert.equal(models.length, 1);
	assert.equal(models[0]?.contextWindow, 128_000);
});

test("does not send an Authorization header for a keyless model-list request", async () => {
	let requestedHeaders: Headers | undefined;
	const mockFetch: typeof fetch = async (_input, init) => {
		requestedHeaders = new Headers(init?.headers);
		return Response.json({ data: [{ id: "ollama/qwen3" }] });
	};

	await fetchBifrostModels({ url: "http://localhost:8080/openai/v1" }, { fetch: mockFetch, metadata: null });
	assert.equal(requestedHeaders?.has("authorization"), false);
});

test("configures and persists the native provider through /login", async () => {
	const requests: Array<{ url: string; headers: Headers }> = [];
	const loginUrl = IS_INTEGRATION ? INTEGRATION_URL! : "https://login.example";
	const virtualKey = IS_INTEGRATION ? "" : "sk-bf-login";
	const mockFetch: typeof fetch = async (input, init) => {
		requests.push({ url: String(input), headers: new Headers(init?.headers) });
		return mockDiscoveryResponse();
	};
	const provider = createBifrostProvider({ fetch: IS_INTEGRATION ? fetch : mockFetch });
	assert.equal(provider.name, "Bifrost AI Gateway");
	const login = provider.auth.apiKey?.login;
	assert.ok(login);
	const answers = [loginUrl, "", virtualKey];
	const notifications: string[] = [];
	const infoLinks: string[] = [];
	const credential = await login({
		signal: new AbortController().signal,
		prompt: async () => answers.shift() ?? "",
		notify: (event) => {
			notifications.push(event.type);
			if (event.type === "info") infoLinks.push(...(event.links?.map((link) => link.url) ?? []));
		},
	});
	const normalizedLoginUrl = normalizeBifrostUrl(loginUrl);

	assert.deepEqual(credential, {
		type: "api_key",
		key: "pi-bifrost-keyless",
		env: {
			BIFROST_URL: normalizedLoginUrl,
			BIFROST_VIRTUAL_KEY: virtualKey,
		},
	});
	if (!IS_INTEGRATION) {
		assert.equal(requests[0]?.url, "https://login.example/openai/v1/models");
		assert.equal(requests[0]?.headers.get("authorization"), null);
		assert.equal(requests[0]?.headers.get("x-bf-vk"), "sk-bf-login");
	}
	assert.deepEqual(notifications, ["info", "progress"]);
	assert.deepEqual(infoLinks, ["https://docs.getbifrost.ai/overview", "https://www.getmaxim.ai/bifrost"]);
	assert.ok(provider.getModels().some((model) => model.id === EXPECTED_MODEL_ID));

	let persistedModels: readonly unknown[] | undefined;
	await provider.refreshModels?.({
		credential,
		allowNetwork: false,
		signal: new AbortController().signal,
		publish: async (publication) => {
			persistedModels = publication.persist?.models;
			publication.update?.();
			return true;
		},
	});
	assert.ok(persistedModels?.length);

	const resolved = await provider.auth.apiKey?.resolve({
		credential,
		signal: new AbortController().signal,
		ctx: { env: async () => undefined, fileExists: async () => false },
	});
	assert.equal(resolved?.auth.baseUrl, normalizedLoginUrl);
	assert.equal(resolved?.auth.headers?.Authorization, null);
	assert.equal(resolved?.auth.headers?.["x-bf-vk"], virtualKey || undefined);
});

/** OpenAI-compatible SSE body carrying `EXPECTED_RESPONSE` in one text delta. */
function completionsSseResponse(): Response {
	const body = [
		`data: ${JSON.stringify({
			id: "chatcmpl-test",
			model: EXPECTED_MODEL_ID,
			choices: [{ index: 0, delta: { role: "assistant", content: EXPECTED_RESPONSE }, finish_reason: null }],
		})}`,
		`data: ${JSON.stringify({
			id: "chatcmpl-test",
			model: EXPECTED_MODEL_ID,
			choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
			usage: { prompt_tokens: 4, completion_tokens: 5, total_tokens: 9 },
		})}`,
		"data: [DONE]",
		"",
	].join("\n\n");
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

test("streams chat completions through the active test backend", async () => {
	const { config, models: discovered } = await activeBackend();
	const provider = createBifrostProvider({ config, models: discovered });
	const models = createModels();
	models.setProvider(provider);
	const model = models.getModel("bifrost", EXPECTED_MODEL_ID);
	assert.ok(model);

	let requestedUrl: string | undefined;
	let requestedHeaders: Headers | undefined;
	const mockFetch: typeof fetch = async (input, init) => {
		requestedUrl = String(input);
		requestedHeaders = new Headers(init?.headers);
		return completionsSseResponse();
	};
	// Cache retention "none" makes the adapter skip its own affinity headers;
	// the provider must still send both session headers.
	const streamOptions: SimpleStreamOptions = {
		signal: AbortSignal.timeout(15_000),
		sessionId: "test-session-id",
		cacheRetention: "none",
	};
	if (!IS_INTEGRATION) streamOptions.fetch = mockFetch;
	const response = await models.completeSimple(
		model,
		{
			messages: [{ role: "user", content: "pi bifrost provider test", timestamp: Date.now() }],
		},
		streamOptions,
	);
	const text = response.content
		.filter((block) => block.type === "text")
		.map((block) => block.text)
		.join("");
	assert.equal(text, EXPECTED_RESPONSE);
	assert.equal(response.stopReason, "stop");
	if (!IS_INTEGRATION) {
		assert.equal(requestedUrl, "https://mock.bifrost.test/openai/v1/chat/completions");
		assert.equal(requestedHeaders?.get(BIFROST_SESSION_HEADER), "test-session-id");
		assert.equal(requestedHeaders?.get(SESSION_AFFINITY_HEADER), "test-session-id");
	}
});

test("sends one normalized session ID on the typed stream path", async () => {
	const { config, models: discovered } = await activeBackend();
	const provider = createBifrostProvider({ config, models: discovered });
	const models = createModels();
	models.setProvider(provider);
	const model = models.getModel("bifrost", EXPECTED_MODEL_ID);
	assert.ok(model);

	let requestedHeaders: Headers | undefined;
	let requestedBody: { prompt_cache_key?: string } | undefined;
	const mockFetch: typeof fetch = async (_input, init) => {
		requestedHeaders = new Headers(init?.headers);
		requestedBody = JSON.parse(String(init?.body));
		return completionsSseResponse();
	};
	// Long retention makes the adapter send sessionId as prompt_cache_key too.
	const options: StreamOptions = {
		signal: AbortSignal.timeout(15_000),
		sessionId: "  stream-session-id  ",
		cacheRetention: "long",
	};
	if (!IS_INTEGRATION) options.fetch = mockFetch;
	const response = await models.complete(
		model,
		{
			messages: [{ role: "user", content: "pi bifrost provider test", timestamp: Date.now() }],
		},
		options,
	);
	assert.equal(response.stopReason, "stop");
	if (!IS_INTEGRATION) {
		assert.equal(requestedHeaders?.get(BIFROST_SESSION_HEADER), "stream-session-id");
		assert.equal(requestedHeaders?.get(SESSION_AFFINITY_HEADER), "stream-session-id");
		assert.equal(requestedBody?.prompt_cache_key, "stream-session-id");
	}
});

test("keeps an unconfigured native provider available for /login", async () => {
	const provider = createBifrostProvider();
	assert.ok(provider.auth.apiKey?.login);
	assert.deepEqual(provider.getModels(), []);
	assert.equal(
		await provider.auth.apiKey?.resolve({
			signal: new AbortController().signal,
			ctx: { env: async () => undefined, fileExists: async () => false },
		}),
		undefined,
	);
});

test("surfaces Bifrost model discovery errors", async () => {
	const mockFetch: typeof fetch = async () =>
		Response.json({ error: { message: "virtual key is invalid" } }, { status: 403 });
	await assert.rejects(
		fetchBifrostModels({ url: "https://example.com/openai/v1" }, { fetch: mockFetch }),
		/Bifrost model discovery failed \(403\): virtual key is invalid/u,
	);
});

/** Shape-compatible subset of models.dev `api.json`. */
const CATALOG = {
	anthropic: { models: { "claude-opus-5-5": { limit: { context: 1_000_000, output: 128_000 } } } },
	// A gateway that clips the window must not win over the two providers that agree.
	openrouter: { models: { "claude-opus-5-5": { limit: { context: 200_000, output: 64_000 } } } },
	deepseek: { models: { "deepseek-v4.1-flash": { limit: { context: 1_000_000 } } } },
};

const DISCOVERY_URL = "https://bifrost.example/openai/v1";
const OPUS_MODEL = "CommandCode/claude-opus-5-5";

async function tempCachePath(): Promise<string> {
	return join(await mkdtemp(join(tmpdir(), "pi-bifrost-metadata-")), "models-dev.json");
}

function discoveryFetch(entries: unknown[]): typeof fetch {
	return async () => Response.json({ data: entries });
}

async function tempAgentDir(): Promise<string> {
	return mkdtemp(join(tmpdir(), "bifrost-agent-"));
}

const offlineFetch: typeof fetch = async () => {
	throw new Error("offline");
};

test("normalizes catalog keys across Bifrost prefixes, tags, and dates", () => {
	assert.equal(normalizeModelKey(" CommandCode/Claude-Opus-5-5 "), "commandcode/claude-opus-5-5");
	assert.equal(normalizeModelKey("poolside/laguna-s-2.1:free"), "poolside/laguna-s-2.1");
	assert.equal(normalizeModelKey("claude-opus-4-5-20251101"), "claude-opus-4-5");
});

test("takes the most-reported window, not whichever provider comes first", () => {
	const majority = buildMetadataIndex({
		abacus: { models: { "gpt-5.4": { limit: { context: 400_000, output: 128_000 } } } },
		azure: { models: { "gpt-5.4": { limit: { context: 1_050_000, output: 128_000 } } } },
		"302ai": { models: { "gpt-5.4": { limit: { context: 1_050_000, output: 64_000 } } } },
		freemodel: { models: { "gpt-5.4": { limit: { context: 1_050_000, output: 32_000 } } } },
		// 2-2 on the window: the tie must resolve to the larger one.
		other: { models: { "tie-model": { limit: { context: 1_048_576 } } } },
		third: { models: { "tie-model": { limit: { context: 262_144 } } } },
		// One provider spells the id with a vendor prefix and claims a 1M output cap; the twelve
		// behind the bare spelling say 512k, and both spellings must vote in one bucket.
		minimax: { models: { "minimax-m3": { limit: { context: 1_048_576, output: 512_000 } } } },
		"minimax-cn": { models: { "minimax-m3": { limit: { context: 1_048_576, output: 512_000 } } } },
		"outlier-host": { models: { "minimaxai/minimax-m3": { limit: { context: 1_048_576, output: 1_048_576 } } } },
	});
	assert.deepEqual(metadataFor(majority, "gpt-5.4"), { contextWindow: 1_050_000, maxTokens: 128_000 });
	assert.deepEqual(metadataFor(majority, "tie-model"), { contextWindow: 1_048_576, maxTokens: undefined });
	assert.deepEqual(metadataFor(majority, "minimax-m3"), { contextWindow: 1_048_576, maxTokens: 512_000 });
	assert.deepEqual(metadataFor(majority, "CommandCode/MiniMaxAI/MiniMax-M3"), {
		contextWindow: 1_048_576,
		maxTokens: 512_000,
	});
});

test("resolves limits through gateway and vendor path segments", () => {
	const index = buildMetadataIndex(CATALOG);
	assert.deepEqual(metadataFor(index, OPUS_MODEL), { contextWindow: 1_000_000, maxTokens: 128_000 });
	assert.deepEqual(metadataFor(index, "deepseek/deepseek-v4.1-flash"), {
		contextWindow: 1_000_000,
		maxTokens: undefined,
	});
	assert.equal(metadataFor(index, "CommandCode/unknown-model"), undefined);
	assert.equal(metadataFor(undefined, OPUS_MODEL), undefined);
	assert.equal(buildMetadataIndex(undefined).size, 0);
	assert.equal(buildMetadataIndex({ broken: { models: "not-an-object" } }).size, 0);
});

test("prefers Bifrost limits and fills only the ones it omits", () => {
	const metadata = metadataFor(buildMetadataIndex(CATALOG), OPUS_MODEL);
	const declared = toProviderModel({ id: OPUS_MODEL, context_length: 200_000, max_output_tokens: 8_192 }, metadata);
	assert.equal(declared?.contextWindow, 200_000);
	assert.equal(declared?.maxTokens, 8_192);

	const partial = toProviderModel({ id: OPUS_MODEL, context_length: 300_000 }, metadata);
	assert.equal(partial?.contextWindow, 300_000);
	assert.equal(partial?.maxTokens, 128_000);

	const filled = toProviderModel({ id: OPUS_MODEL }, metadata);
	assert.equal(filled?.contextWindow, 1_000_000);
	assert.equal(filled?.maxTokens, 128_000);

	const unfilled = toProviderModel({ id: OPUS_MODEL });
	assert.equal(unfilled?.contextWindow, 128_000);
	assert.equal(unfilled?.maxTokens, 8_192);
});

test("caches the catalog on disk and reuses it without network access", async () => {
	const cachePath = await tempCachePath();
	let calls = 0;
	const fetchImpl: typeof fetch = async () => {
		calls += 1;
		return Response.json(CATALOG);
	};
	const first = await loadMetadataIndex({ fetch: fetchImpl, cachePath });
	assert.equal(calls, 1);
	assert.deepEqual(metadataFor(first, OPUS_MODEL), { contextWindow: 1_000_000, maxTokens: 128_000 });
	assert.match(await readFile(cachePath, "utf8"), /claude-opus-5-5/u);

	const cached = await loadMetadataIndex({ fetch: offlineFetch, cachePath });
	assert.deepEqual(metadataFor(cached, OPUS_MODEL), { contextWindow: 1_000_000, maxTokens: 128_000 });
});

test("falls back to a stale cache and tolerates a missing one", async () => {
	const cachePath = await tempCachePath();
	await loadMetadataIndex({ fetch: async () => Response.json(CATALOG), cachePath });
	const stale = await loadMetadataIndex({
		fetch: offlineFetch,
		cachePath,
		now: Date.now() + 7 * 24 * 60 * 60 * 1_000,
	});
	assert.deepEqual(metadataFor(stale, "claude-opus-5-5"), { contextWindow: 1_000_000, maxTokens: 128_000 });
	assert.equal(await loadMetadataIndex({ fetch: offlineFetch, cachePath: await tempCachePath() }), undefined);
});

test("fills discovery results from the fallback catalog", async () => {
	const options = { fetch: discoveryFetch([{ id: OPUS_MODEL }]) };
	const filled = await fetchBifrostModels(
		{ url: DISCOVERY_URL },
		{ ...options, metadata: buildMetadataIndex(CATALOG) },
	);
	assert.equal(filled[0]?.contextWindow, 1_000_000);
	assert.equal(filled[0]?.maxTokens, 128_000);

	const unfilled = await fetchBifrostModels({ url: DISCOVERY_URL }, { ...options, metadata: null });
	assert.equal(unfilled[0]?.contextWindow, 128_000);
	assert.equal(unfilled[0]?.maxTokens, 8_192);
});

test("discovers thinking levels even when Bifrost supplies both token limits", async () => {
	const id = "ollama/glm-5.4";
	const metadata = buildMetadataIndex({
		"ollama-cloud": {
			models: {
				"glm-5.4": { reasoning: true, reasoning_options: [{ type: "effort", values: ["low", "high", "max"] }] },
			},
		},
	});
	const config = { url: DISCOVERY_URL };
	const fetch = discoveryFetch([{ id, context_length: 1_048_576, max_output_tokens: 128_000 }]);
	const discovered = await fetchBifrostModels(config, { fetch, metadata });
	const models = createModels();
	models.setProvider(createBifrostProvider({ config, models: discovered }));
	const model = models.getModel("bifrost", id);
	assert.ok(model);
	assert.deepEqual(getSupportedThinkingLevels(model), ["low", "high", "max"]);
	assert.equal(model.contextWindow, 1_048_576);
	assert.equal(model.maxTokens, 128_000);

	let body: { reasoning_effort?: string } | undefined;
	const response = await models.completeSimple(
		model,
		{ messages: [{ role: "user", content: "test", timestamp: Date.now() }] },
		{
			reasoning: "max",
			fetch: async (_input, init) => {
				body = JSON.parse(String(init?.body));
				return completionsSseResponse();
			},
		},
	);
	assert.equal(response.stopReason, "stop");
	assert.equal(body?.reasoning_effort, "max");
	const [unfilled] = await fetchBifrostModels(config, { fetch, metadata: null });
	assert.equal(unfilled.reasoning, false);
});

test("keeps thinking controls specific to the provider and full model id", async () => {
	const name = "deepseek-v4.1-flash:1214";
	const metadata = buildMetadataIndex({
		"ollama-cloud": {
			models: {
				[name]: {
					reasoning: true,
					reasoning_options: [{ type: "toggle" }, { type: "effort", values: ["low", "high", "max"] }],
				},
			},
		},
		other: {
			models: {
				[name]: { reasoning: true, reasoning_options: [{ type: "effort", values: ["none", "medium"] }] },
			},
		},
	});
	const ids = [`ollama/${name}`, `other/${name}`, "ollama/deepseek-v4.1-flash:1017", `unknown/${name}`];
	const notices: string[] = [];
	const models = await fetchBifrostModels(
		{ url: DISCOVERY_URL },
		{
			fetch: discoveryFetch(ids.map((id) => ({ id }))),
			metadata,
			notify: (message) => notices.push(message),
		},
	);
	const [tagged, other, differentTag, unknown] = createBifrostProvider({ models }).getModels();
	assert.deepEqual(getSupportedThinkingLevels(tagged), ["off", "low", "high", "max"]);
	assert.equal(tagged.thinkingLevelMap?.off, "none");
	assert.deepEqual(getSupportedThinkingLevels(other), ["off", "medium"]);
	assert.equal(other.thinkingLevelMap?.off, "none");
	assert.equal(differentTag.reasoning, false);
	assert.equal(unknown.reasoning, false);
	assert.match(notices[0] ?? "", /for 4 model/u);
});

test("preserves Bifrost reasoning declarations and fills only missing efforts", () => {
	const id = "gemini/gemini-4-neon";
	const metadata = metadataFor(
		buildMetadataIndex({
			google: {
				models: {
					"gemini-4-neon": { reasoning: true, reasoning_options: [{ type: "effort", values: ["low", "xhigh"] }] },
				},
			},
		}),
		id,
	);
	const declared = toProviderModel({ id, reasoning: { mandatory: true, supported_efforts: ["medium"] } }, metadata);
	assert.equal(declared?.thinkingLevelMap?.medium, "medium");
	assert.equal(declared?.thinkingLevelMap?.xhigh, null);
	assert.equal(declared?.thinkingLevelMap?.off, null);
	const partial = toProviderModel({ id, supported_parameters: ["reasoning_effort"] }, metadata);
	assert.equal(partial?.thinkingLevelMap?.xhigh, "xhigh");
	const limited = toProviderModel({ id, supported_parameters: ["temperature", "tools"] }, metadata);
	assert.equal(limited?.reasoning, false);
	const mandatory = toProviderModel(
		{ id, reasoning: { mandatory: true } },
		{ thinkingLevelMap: { off: "none", high: "high" } },
	);
	assert.equal(mandatory?.thinkingLevelMap?.off, null);
	assert.equal(mandatory?.thinkingLevelMap?.high, "high");
	const optional = toProviderModel({ id, reasoning: { mandatory: false } }, metadata);
	assert.equal(optional?.thinkingLevelMap?.off, "none");
	const disabled = toProviderModel({ id, reasoning: { supported: false } }, metadata);
	assert.equal(disabled?.reasoning, false);
	assert.equal(disabled?.compat.supportsReasoningEffort, false);
	assert.equal(disabled?.thinkingLevelMap, undefined);
});

test("distinguishes toggles, budgets and unusable catalog options", async () => {
	const entries = {
		toggle: { reasoning: true, reasoning_options: [{ type: "toggle" }] },
		budget: { reasoning: true, reasoning_options: [{ type: "budget_tokens", min: 128 }] },
		unknown: { reasoning: true, reasoning_options: [{ type: "effort", values: [null, "default"] }] },
		broken: { reasoning: true, reasoning_options: [null, { type: "effort", values: "high" }] },
		disabled: { reasoning: false, reasoning_options: [{ type: "toggle" }] },
	};
	const models = await fetchBifrostModels(
		{ url: DISCOVERY_URL },
		{
			fetch: discoveryFetch(Object.keys(entries).map((name) => ({ id: `host/${name}` }))),
			metadata: buildMetadataIndex({ host: { models: entries } }),
		},
	);
	const [toggle, budget, ...unavailable] = createBifrostProvider({ models }).getModels();
	assert.deepEqual(getSupportedThinkingLevels(toggle), ["off", "high"]);
	assert.deepEqual(getSupportedThinkingLevels(budget), ["minimal", "low", "medium", "high"]);
	for (const model of unavailable) {
		assert.deepEqual(getSupportedThinkingLevels(model), ["off"], model.id);
		assert.equal(model.compat?.supportsReasoningEffort, false, model.id);
	}
});

test("reports models left on the default limits through the notice sink", async () => {
	const notices: Array<{ message: string; type?: string }> = [];
	const notify = (message: string, type?: "info" | "warning" | "error") => notices.push({ message, type });
	const options = { fetch: discoveryFetch([{ id: "CommandCode/unknown-model" }]), metadata: null, notify };

	await fetchBifrostModels({ url: DISCOVERY_URL }, options);
	assert.equal(notices.length, 1);
	assert.equal(notices[0]?.type, "warning");
	assert.match(notices[0]?.message ?? "", /CommandCode\/unknown-model/u);

	// Announced once per id per process, so refresh loops stay quiet.
	await fetchBifrostModels({ url: DISCOVERY_URL }, options);
	assert.equal(notices.length, 1);

	// A provider used without a sink (SDK, headless) stays silent.
	assert.doesNotThrow(() => fetchBifrostModels({ url: DISCOVERY_URL }, { ...options, notify: undefined }));
});

test("readOverrides parses providers.bifrost.modelOverrides into a map", async () => {
	const dir = await tempAgentDir();
	await writeFile(
		join(dir, "models.json"),
		JSON.stringify({
			providers: {
				bifrost: {
					modelOverrides: {
						"vllm/Mistral-Large-4-1T-A52B-NVFP4": { contextWindow: 131072, maxTokens: 32768 },
					},
				},
			},
		}),
	);
	const overrides = await readOverrides(dir);
	assert.deepEqual(overrides.get("vllm/Mistral-Large-4-1T-A52B-NVFP4"), { contextWindow: 131072, maxTokens: 32768 });
	assert.equal(overrides.size, 1);
});

test("readOverrides reads only the exact bifrost key and honors one-sided pins", async () => {
	const dir = await tempAgentDir();
	await writeFile(
		join(dir, "models.json"),
		JSON.stringify({
			providers: {
				"my-bifrost-proxy": { modelOverrides: { "kept/out": { contextWindow: 1000 } } },
				bifrost: { modelOverrides: { "kept/in": { maxTokens: 1000 } } },
			},
		}),
	);
	const overrides = await readOverrides(dir);
	assert.deepEqual(overrides.get("kept/in"), { maxTokens: 1000 });
	assert.equal(overrides.get("kept/out"), undefined);
	assert.equal(overrides.size, 1);
});

test("readOverrides drops non-positive limits per entry, empty map on broken JSON", async () => {
	const dir = await tempAgentDir();
	await writeFile(
		join(dir, "models.json"),
		JSON.stringify({
			providers: {
				bifrost: { modelOverrides: { "a/b": { contextWindow: 0, maxTokens: -1 }, "c/d": { contextWindow: 1000 } } },
			},
		}),
	);
	assert.deepEqual(await readOverrides(dir), new Map([["c/d", { contextWindow: 1000 }]]));

	await writeFile(join(dir, "models.json"), "{ not json at all");
	assert.deepEqual(await readOverrides(dir), new Map());
});

const pinned = { bifrost: { modelOverrides: { "some/Id": { contextWindow: 131072 } } } };

/** A models.json pi accepts, with other providers and keys beside the bifrost pins. */
const busyModelsJson = {
	$schema: "https://pi.dev/models.schema.json",
	providers: {
		other: {
			name: "Other",
			baseUrl: "http://other/v1",
			apiKey: "OTHER_KEY",
			api: "openai-completions",
			headers: { "x-a": "b" },
			compat: { supportsStore: false },
			authHeader: true,
			models: [
				{
					id: "m",
					cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, tiers: [] },
					input: ["text", "image"],
					thinkingLevelMap: { off: null, high: "high" },
					samplingParams: { temperature: 0.2 },
				},
			],
		},
		bifrost: {
			modelOverrides: {
				"some/Id": {
					contextWindow: 131072,
					maxTokens: 32768,
					name: "Some",
					reasoning: true,
					cost: { input: 1, tiers: [{ inputTokensAbove: 200000, input: 2, output: 4, cacheRead: 0, cacheWrite: 0 }] },
					headers: { "x-b": "c" },
				},
			},
		},
	},
};

test("readOverrides reads bifrost pins from a busy models.json and strips a BOM like pi", async () => {
	const dir = await tempAgentDir();
	const expected = new Map([["some/Id", { contextWindow: 131072, maxTokens: 32768 }]]);
	await writeFile(join(dir, "models.json"), JSON.stringify(busyModelsJson));
	assert.deepEqual(await readOverrides(dir), expected);
	await writeFile(join(dir, "models.json"), `\uFEFF${JSON.stringify(busyModelsJson)}`);
	assert.deepEqual(await readOverrides(dir), expected);
});

/** models.json texts and whether pi accepts them; a rejected file has none of its overrides applied. */
const piVerdicts: Array<{ name: string; text: string; accepted: boolean }> = [
	{ name: "busy file", text: JSON.stringify(busyModelsJson), accepted: true },
	{ name: "BOM prefix", text: `\uFEFF${JSON.stringify({ providers: pinned })}`, accepted: true },
	{
		name: "comments and trailing commas",
		text: `{ // pins\n"providers": ${JSON.stringify(pinned)}, }`,
		accepted: true,
	},
	{ name: "unparseable", text: "{ not json", accepted: false },
	{
		name: "missing providers",
		text: JSON.stringify({ modelOverrides: pinned.bifrost.modelOverrides }),
		accepted: false,
	},
	{
		name: "one bad compat key on another provider",
		text: JSON.stringify({ providers: { ...pinned, other: { compat: { supportsStore: "x" } } } }),
		accepted: false,
	},
	{
		name: "empty apiKey on another provider",
		text: JSON.stringify({ providers: { ...pinned, other: { apiKey: "" } } }),
		accepted: false,
	},
	{
		name: "non-positive contextWindow in another entry",
		text: JSON.stringify({
			providers: { bifrost: { modelOverrides: { ...pinned.bifrost.modelOverrides, "c/d": { contextWindow: 0 } } } },
		}),
		accepted: false,
	},
];

test("isModelsJsonRejected matches pi's own models.json verdict", async () => {
	const dir = await tempAgentDir();
	for (const { name, text, accepted } of piVerdicts) {
		await writeFile(join(dir, "models.json"), text);
		const runtime = await ModelRuntime.create({
			modelsPath: join(dir, "models.json"),
			authPath: join(dir, "auth.json"),
			modelsStorePath: join(dir, "models-store.json"),
			allowModelNetwork: false,
		});
		assert.equal(isModelsJsonRejected(runtime.getError()), !accepted, name);
	}
	assert.equal(isModelsJsonRejected(undefined), false);
	assert.equal(isModelsJsonRejected('Provider "other": composition failed'), false);
});

test("readOverrides tolerates a missing models.json", async () => {
	assert.deepEqual(await readOverrides(await tempAgentDir()), new Map());
});

test("readOverrides parses comment-bearing models.json the way pi does", async () => {
	const dir = await tempAgentDir();
	await writeFile(
		join(dir, "models.json"),
		`{
	// pinned limits for the private vLLM catalog
	"providers": {
		"bifrost": {
			"baseUrl": "http://host/v1", // url literal must survive the strip
			"modelOverrides": {
				"some/Id": { "contextWindow": 131072, "maxTokens": 32768, },
			},
		},
	},
}
`,
	);
	const overrides = await readOverrides(dir);
	assert.deepEqual(overrides.get("some/Id"), { contextWindow: 131072, maxTokens: 32768 });
	assert.equal(overrides.size, 1);
});

test("readOverrides yields an empty map when stripping comments cannot rescue the JSON", async () => {
	const dir = await tempAgentDir();
	await writeFile(
		join(dir, "models.json"),
		`{
	// unbalanced brace
	"providers": { "bifrost": { "modelOverrides": { "some/Id": { "contextWindow": 1000, },
`,
	);
	assert.deepEqual(await readOverrides(dir), new Map());
});

test("reports models left on defaults but skips ids with a pinned contextWindow", async () => {
	const notices: Array<{ message: string; type?: string }> = [];
	const notify = (message: string, type?: "info" | "warning" | "error") => notices.push({ message, type });
	const options = { fetch: discoveryFetch([{ id: "pinned/context-window" }]), metadata: null, notify };
	const overrides = new Map([["pinned/context-window", { contextWindow: 200_000, maxTokens: 100_000 }]]);

	await fetchBifrostModels({ url: DISCOVERY_URL }, { ...options, overrides });
	assert.equal(notices.length, 0);

	await fetchBifrostModels({ url: DISCOVERY_URL }, options);
	assert.equal(notices.length, 1);
	assert.match(notices[0]?.message ?? "", /pinned\/context-window/u);
});

test("a withheld notice is announced once pi rejects the models.json its pin came from", async () => {
	const notices: string[] = [];
	const notify = (message: string) => notices.push(message);
	const overrides = new Map([["withheld/model", { contextWindow: 200_000 }]]);
	const options = { fetch: discoveryFetch([{ id: "withheld/model" }]), metadata: null, notify, overrides };

	await fetchBifrostModels({ url: DISCOVERY_URL }, options);
	dropRejectedOverrides(overrides, undefined, notify);
	dropRejectedOverrides(overrides, 'Provider "other": composition failed', notify);
	assert.equal(notices.length, 0);
	assert.equal(overrides.size, 1);

	dropRejectedOverrides(overrides, "Invalid models.json schema:\n  - providers.other.apiKey: too short", notify);
	assert.equal(overrides.size, 0);
	assert.equal(notices.length, 1);
	assert.match(notices[0] ?? "", /withheld\/model/u);

	// Later discovery no longer honors the dropped pin, and still announces each id once.
	await fetchBifrostModels({ url: DISCOVERY_URL }, options);
	assert.equal(notices.length, 1);
});

test("announces each model once, by the trimmed id that pins match", async () => {
	const notices: string[] = [];
	await fetchBifrostModels(
		{ url: DISCOVERY_URL },
		{
			fetch: discoveryFetch([{ id: "twice/model" }, { id: "twice/model" }, { id: " padded/model " }]),
			metadata: null,
			notify: (message) => notices.push(message),
			overrides: new Map([["padded/model", { contextWindow: 1000 }]]),
		},
	);
	assert.equal(notices.length, 1);
	assert.match(notices[0] ?? "", /for 1 model\(s\): twice\/model\./u);
});

test("a maxTokens-only pin keeps the context-window notice", async () => {
	const notices: string[] = [];
	await fetchBifrostModels(
		{ url: DISCOVERY_URL },
		{
			fetch: discoveryFetch([{ id: "pinned/max-only" }]),
			metadata: null,
			notify: (message) => notices.push(message),
			overrides: new Map([["pinned/max-only", { maxTokens: 4096 }]]),
		},
	);
	assert.equal(notices.length, 1);
	assert.match(notices[0] ?? "", /pinned\/max-only/u);
});

test("pickAgentDir honors PI_CODING_AGENT_DIR and falls back to ~/.pi/agent", async () => {
	const dir = await tempAgentDir();
	const saved = process.env.PI_CODING_AGENT_DIR;
	try {
		process.env.PI_CODING_AGENT_DIR = dir;
		assert.equal(await pickAgentDir(), dir);
		delete process.env.PI_CODING_AGENT_DIR;
		assert.equal(await pickAgentDir(), join(homedir(), ".pi", "agent"));
	} finally {
		if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = saved;
	}
});

test("agentDirFromEnvironment applies pi's getAgentDir rules", async () => {
	const dir = await tempAgentDir();
	const saved = process.env.PI_CODING_AGENT_DIR;
	try {
		for (const value of [undefined, "", dir, "~", "~/custom/agent"]) {
			if (value === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = value;
			assert.equal(agentDirFromEnvironment(), getAgentDir(), JSON.stringify(value));
		}
	} finally {
		if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = saved;
	}
});
