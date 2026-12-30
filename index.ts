import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
	type ApiKeyCredential,
	createProvider,
	type Model,
	openAICompletionsApi,
	type Provider,
	type ProviderHeaders,
	type ProviderStreams,
	type RefreshModelsContext,
	type ThinkingLevelMap,
} from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export const PROVIDER_ID = "bifrost";
export const BIFROST_SESSION_HEADER = "x-bf-session-id";
/** Generic session header Bifrost v2.0.0+ falls back to without `x-bf-session-id`. */
export const SESSION_AFFINITY_HEADER = "x-session-id";
const PLACEHOLDER_API_KEY = "pi-bifrost-keyless";
const DEFAULT_CONTEXT_WINDOW = 128_000;
const DEFAULT_MAX_TOKENS = 8_192;
/** Fallback model catalog for missing token limits and reasoning controls. */
const METADATA_URL = "https://models.dev/api.json";
const METADATA_CACHE_TTL_MS = 24 * 60 * 60 * 1_000;
const METADATA_TIMEOUT_MS = 10_000;
const METADATA_CACHE_PATH = join(homedir(), ".cache", "pi-bifrost-provider", "models-dev.json");
/**
 * Placeholder baseUrl for models registered without a config (e.g. before
 * /login runs). It is never actually requested: resolve()'s auth.baseUrl
 * overrides it before any request is made.
 */
const UNRESOLVED_BASE_URL = "http://localhost/openai/v1";

export interface BifrostConfig {
	/** Bifrost instance URL or an OpenAI-compatible Bifrost base URL. */
	url: string;
	/** Bifrost/provider API key sent as a Bearer token. */
	apiKey?: string;
	/** Bifrost governance virtual key sent using x-bf-vk. */
	virtualKey?: string;
}

export interface BifrostModelResponse {
	data?: BifrostModel[];
}

export interface BifrostModel {
	id?: string;
	name?: string;
	normalized_name?: string;
	context_length?: number;
	max_input_tokens?: number;
	max_output_tokens?: number;
	architecture?: {
		input_modalities?: string[];
		output_modalities?: string[];
	};
	pricing?: {
		prompt?: string | number;
		completion?: string | number;
		input_cache_read?: string | number;
		input_cache_write?: string | number;
	};
	top_provider?: {
		context_length?: number;
		max_completion_tokens?: number;
	};
	per_request_limits?: {
		prompt_tokens?: number;
		completion_tokens?: number;
	};
	supported_parameters?: string[];
	supported_methods?: string[];
	reasoning?: {
		supported?: boolean;
		mandatory?: boolean;
		default_enabled?: boolean;
		supported_efforts?: string[];
		default_effort?: string;
	};
}

export interface BifrostProviderModel {
	id: string;
	name: string;
	reasoning: boolean;
	thinkingLevelMap?: ThinkingLevelMap;
	input: ("text" | "image")[];
	cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
	contextWindow: number;
	maxTokens: number;
	compat: {
		supportsDeveloperRole: true;
		supportsReasoningEffort: boolean;
		supportsUsageInStreaming: true;
		supportsStrictMode: true;
		maxTokensField: "max_completion_tokens";
		sendSessionAffinityHeaders: true;
		sessionAffinityFormat: "openrouter";
	};
}

type Fetch = typeof globalThis.fetch;

function nonEmpty(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	return trimmed ? trimmed : undefined;
}

/**
 * Extension CLI values are applied after factories run, so startup-time model
 * discovery reads argv directly. In the space-separated form (`--name value`),
 * a value beginning with `--` is treated as the next flag and ignored; use
 * `--name=value` to pass such a value.
 */
export function flagFromArgv(name: string, argv: readonly string[] = process.argv.slice(2)): string | undefined {
	const flag = `--${name}`;
	let result: string | undefined;
	for (let index = 0; index < argv.length; index += 1) {
		const argument = argv[index];
		if (argument.startsWith(`${flag}=`)) {
			result = nonEmpty(argument.slice(flag.length + 1));
		} else if (argument === flag) {
			const next = argv[index + 1];
			if (next && !next.startsWith("--")) result = nonEmpty(next);
		}
	}
	return result;
}

/**
 * Convert an instance URL to the base URL expected by pi's OpenAI Chat
 * Completions adapter. A URL that already ends in /v1 is preserved; otherwise
 * the Bifrost OpenAI integration mount is appended.
 */
export function normalizeBifrostUrl(value: string): string {
	const input = value.trim();
	if (!input) throw new Error("BIFROST_URL is required");

	let parsed: URL;
	try {
		parsed = new URL(input);
	} catch {
		throw new Error(`Invalid BIFROST_URL: ${value}`);
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new Error("BIFROST_URL must use http:// or https://");
	}
	if (parsed.search || parsed.hash) {
		throw new Error("BIFROST_URL must not contain a query string or fragment");
	}

	let path = parsed.pathname.replace(/\/+$/u, "");
	path = path.replace(/\/(?:chat\/completions|models)$/u, "");
	if (!/\/v1$/u.test(path)) {
		path = /\/openai$/u.test(path) ? `${path}/v1` : `${path}/openai/v1`;
	}
	parsed.pathname = path;
	return parsed.toString().replace(/\/$/u, "");
}

/**
 * Build a {@link BifrostConfig} from environment variables and explicit
 * overrides (overrides win). Returns `undefined` when no URL is available
 * from either source, rather than throwing.
 */
export function optionalConfigFromEnvironment(
	env: NodeJS.ProcessEnv = process.env,
	overrides: Partial<BifrostConfig> = {},
): BifrostConfig | undefined {
	const rawUrl = nonEmpty(overrides.url) ?? nonEmpty(env.BIFROST_URL);
	if (!rawUrl) return undefined;
	return {
		url: normalizeBifrostUrl(rawUrl),
		apiKey: nonEmpty(overrides.apiKey) ?? nonEmpty(env.BIFROST_API_KEY),
		virtualKey: nonEmpty(overrides.virtualKey) ?? nonEmpty(env.BIFROST_VIRTUAL_KEY),
	};
}

/**
 * Same as {@link optionalConfigFromEnvironment}, but throws when no
 * BIFROST_URL / --bifrost-url is configured instead of returning `undefined`.
 */
export function configFromEnvironment(
	env: NodeJS.ProcessEnv = process.env,
	overrides: Partial<BifrostConfig> = {},
): BifrostConfig {
	const config = optionalConfigFromEnvironment(env, overrides);
	if (!config) {
		throw new Error(
			"pi-bifrost-provider: BIFROST_URL or --bifrost-url is required (for example, http://localhost:8080)",
		);
	}
	return config;
}

function setHeader(headers: ProviderHeaders, name: string, value: string | null): void {
	for (const key of Object.keys(headers)) {
		if (key.toLowerCase() === name.toLowerCase()) delete headers[key];
	}
	headers[name] = value;
}

/**
 * Build request headers while allowing explicit per-request headers to win.
 *
 * A header value of `null` (for example Authorization when `config.apiKey`
 * is unset) actively suppresses pi's default header for that name — notably
 * the default Authorization pi would otherwise send — whereas simply
 * omitting the key from the result leaves pi's default in place. Callers
 * that issue raw fetches (not routed through pi) must filter out `null`
 * entries themselves before using this as a Headers/fetch init object, as
 * {@link fetchBifrostModels} does.
 */
export function bifrostHeaders(config: BifrostConfig, overrides?: ProviderHeaders): ProviderHeaders {
	const headers: ProviderHeaders = { Accept: "application/json" };
	setHeader(headers, "Authorization", config.apiKey ? `Bearer ${config.apiKey}` : null);
	if (config.virtualKey) setHeader(headers, "x-bf-vk", config.virtualKey);
	for (const [name, value] of Object.entries(overrides ?? {})) setHeader(headers, name, value);
	return headers;
}

function hasHeader(headers: ProviderHeaders | undefined, name: string): boolean {
	const expected = name.toLowerCase();
	return Object.keys(headers ?? {}).some((key) => key.toLowerCase() === expected);
}

/**
 * Attach `options.sessionId` as `x-bf-session-id` and `x-session-id`, leaving
 * any header the caller already supplied (including a `null` suppression) in
 * place. Bifrost prioritizes `x-bf-session-id` when grouping multi-turn harness
 * logs and routing session-sticky requests.
 *
 * `x-session-id` is set here rather than left to the adapter's
 * `sendSessionAffinityHeaders` compat path, which skips it when cache retention
 * is `"none"`. `sessionId` is normalized unconditionally (trimmed, or removed
 * when blank) because the adapter also uses it as `prompt_cache_key`, which
 * must match the session headers.
 */
export function withBifrostSessionHeader<T extends { sessionId?: string; headers?: ProviderHeaders }>(
	options: T | undefined,
): T | undefined {
	if (options?.sessionId === undefined) return options;
	const sessionId = nonEmpty(options.sessionId);
	if (!sessionId) return { ...options, sessionId: undefined };
	const headers: ProviderHeaders = { ...options.headers };
	for (const name of [BIFROST_SESSION_HEADER, SESSION_AFFINITY_HEADER]) {
		if (!hasHeader(headers, name)) headers[name] = sessionId;
	}
	return { ...options, sessionId, headers };
}

function bifrostCompletionsApi(): ProviderStreams {
	const streams = openAICompletionsApi();
	return {
		...streams,
		stream: (model, context, options) => streams.stream(model, context, withBifrostSessionHeader(options)),
		streamSimple: (model, context, options) => streams.streamSimple(model, context, withBifrostSessionHeader(options)),
	};
}

function positiveInteger(...values: unknown[]): number | undefined {
	for (const value of values) {
		if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.floor(value);
	}
	return undefined;
}

/**
 * Bifrost/OpenRouter pricing is normally expressed in dollars per token.
 * Heuristic: values <= 0.01 are assumed to be per-token and are scaled by
 * 1,000,000 to get dollars per million tokens; values above that threshold
 * are assumed to already be per-million. This is ambiguous for genuine
 * per-million prices at or below $0.01 (e.g. very cheap models), which get
 * misread as per-token and inflated by 1,000,000x. There is no reliable way
 * to disambiguate from the number alone, so the threshold is a best guess.
 */
/** Token limits and selectable thinking levels for one model. */
export interface ModelMetadata {
	contextWindow?: number;
	maxTokens?: number;
	thinkingLevelMap?: ThinkingLevelMap;
}

/** Limits use the bare {@link modelKey}; thinking controls use the full `provider/id`. */
export type ModelMetadataIndex = Map<string, ModelMetadata>;

/**
 * Normalize a model id for cross-catalog comparison: lower-case, without a
 * `:free`-style tag or an `-YYYYMMDD` release-date suffix.
 */
export function normalizeModelKey(id: string): string {
	return id
		.trim()
		.toLowerCase()
		.replace(/:[a-z0-9._-]+$/u, "")
		.replace(/-\d{8}$/u, "");
}

/**
 * Bucket key for a registry id: the last path segment, tag- and date-normalized.
 *
 * Gateways spell the same model differently (`minimax-m3`, `minimaxai/minimax-m3`,
 * `CommandCode/MiniMaxAI/MiniMax-M3`) and each spelling is its own registry entry. Keying by
 * spelling lets a lone provider outvote the twelve behind another spelling, so every variant
 * votes in one bucket.
 */
export function modelKey(id: string): string {
	const segments = normalizeModelKey(id).split("/");
	return segments[segments.length - 1] ?? "";
}

/** Resolve metadata for a Bifrost model id, or `undefined` when unknown. */
export function metadataFor(index: ModelMetadataIndex | undefined, modelId: string): ModelMetadata | undefined {
	if (!index) return undefined;
	const limits = index.get(modelKey(modelId));
	// Unlike token limits, accepted efforts can differ across hosts and even between tags.
	const id = modelId.trim().toLowerCase();
	const alias = id.replace(/^ollama\//u, "ollama-cloud/").replace(/^gemini\//u, "google/");
	const levels = index.get(id)?.thinkingLevelMap ?? index.get(alias)?.thinkingLevelMap;
	return levels ? { ...limits, thinkingLevelMap: levels } : limits;
}

function catalogThinkingLevels(entry: Record<string, unknown>): ThinkingLevelMap | undefined {
	if (entry.reasoning !== true || !Array.isArray(entry.reasoning_options)) return undefined;
	const options = entry.reasoning_options.filter(isRecord);
	const toggle = options.some((option) => option.type === "toggle");
	const effort = options.find((option) => option.type === "effort");
	if (effort) {
		if (!Array.isArray(effort.values)) return undefined;
		return effortMap(effort.values, toggle || effort.values.includes("none") ? "none" : null);
	}
	// Bifrost converts Pi's standard efforts to token budgets. A toggle alone has just one on state.
	if (options.some((option) => option.type === "budget_tokens")) return { off: toggle ? "none" : null };
	return toggle ? effortMap(["high"], "none") : undefined;
}

/**
 * Build a lookup from a models.dev `api.json` document. Reasoning controls
 * belong to a specific provider and model id; only limits are pooled.
 *
 * Catalogs list the same model once per gateway, and gateways report different
 * limits: a router that clips a window reports less than the model's own vendor
 * (gpt-5.4: one provider 400k, eight 1.05M; kimi-k3: mostly 1M+, one 262k).
 * Taking the first provider to define an id therefore reports whichever gateway
 * happens to come first — an under-report, which Pi answers by compacting
 * needlessly early. The majority value wins instead, for both the window and
 * the output cap, and ties go to the larger value (limits are clipped far more
 * often than they are inflated).
 */
export function buildMetadataIndex(catalog: unknown): ModelMetadataIndex {
	const index: ModelMetadataIndex = new Map();
	const candidates = new Map<string, ModelMetadata[]>();
	if (!isRecord(catalog)) return index;
	for (const [providerId, provider] of Object.entries(catalog)) {
		if (!isRecord(provider) || !isRecord(provider.models)) continue;
		for (const [id, entry] of Object.entries(provider.models)) {
			if (!isRecord(entry)) continue;
			const levels = catalogThinkingLevels(entry);
			if (levels) index.set(`${providerId}/${id}`.toLowerCase(), { thinkingLevelMap: levels });

			if (!isRecord(entry.limit)) continue;
			const contextWindow = positiveInteger(entry.limit.context);
			const maxTokens = positiveInteger(entry.limit.output);
			if (contextWindow === undefined && maxTokens === undefined) continue;
			const key = modelKey(id);
			if (!key) continue;
			const existing = candidates.get(key);
			if (existing) existing.push({ contextWindow, maxTokens });
			else candidates.set(key, [{ contextWindow, maxTokens }]);
		}
	}

	for (const [key, entries] of candidates) {
		const contextWindow = majorityValue(entries.map((entry) => entry.contextWindow));
		if (contextWindow === undefined) {
			index.set(key, { maxTokens: majorityValue(entries.map((entry) => entry.maxTokens)) });
			continue;
		}
		// Output caps belong to the window they were reported with; mixing them across windows would
		// let a bigger window's cap through.
		const maxTokens = majorityValue(
			entries.filter((entry) => entry.contextWindow === contextWindow).map((entry) => entry.maxTokens),
		);
		index.set(key, { contextWindow, maxTokens });
	}
	return index;
}

/** Most-reported value, ties to the larger one. */
function majorityValue(values: readonly (number | undefined)[]): number | undefined {
	const votes = new Map<number, number>();
	for (const value of values) {
		if (value === undefined) continue;
		votes.set(value, (votes.get(value) ?? 0) + 1);
	}
	let winner: number | undefined;
	for (const [value, count] of votes) {
		if (winner === undefined) {
			winner = value;
			continue;
		}
		const winnerCount = votes.get(winner) ?? 0;
		if (count > winnerCount || (count === winnerCount && value > winner)) winner = value;
	}
	return winner;
}

function isFresh(checkedAt: unknown, now: number): boolean {
	return typeof checkedAt === "number" && now >= checkedAt && now - checkedAt < METADATA_CACHE_TTL_MS;
}

/**
 * Load the fallback catalog, preferring a fresh on-disk cache over a network
 * fetch. Never throws: discovery must survive an unreachable catalog, and a
 * stale cache beats no metadata at all.
 *
 * The `fetch` option is deliberately separate from the Bifrost discovery
 * fetch, so a caller that injects an HTTP mock for Bifrost does not route
 * catalog requests through it.
 */
export async function loadMetadataIndex(
	options: { fetch?: Fetch; signal?: AbortSignal; cachePath?: string; now?: number } = {},
): Promise<ModelMetadataIndex | undefined> {
	const cachePath = options.cachePath ?? METADATA_CACHE_PATH;
	const now = options.now ?? Date.now();
	let cached: { checkedAt?: unknown; catalog?: unknown } | undefined;
	try {
		cached = JSON.parse(await readFile(cachePath, "utf8")) as { checkedAt?: unknown; catalog?: unknown };
	} catch {
		cached = undefined;
	}
	if (cached && isFresh(cached.checkedAt, now)) {
		const fresh = buildMetadataIndex(cached.catalog);
		if (fresh.size > 0) return fresh;
	}

	let catalog: unknown;
	try {
		const timeout = AbortSignal.timeout(METADATA_TIMEOUT_MS);
		const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
		const response = await (options.fetch ?? globalThis.fetch)(METADATA_URL, { signal });
		if (!response.ok) throw new Error(`model catalog responded ${response.status}`);
		catalog = await response.json();
	} catch {
		const stale = buildMetadataIndex(cached?.catalog);
		return stale.size > 0 ? stale : undefined;
	}

	const index = buildMetadataIndex(catalog);
	if (index.size === 0) return undefined;
	try {
		await mkdir(dirname(cachePath), { recursive: true });
		await writeFile(cachePath, JSON.stringify({ checkedAt: now, catalog }));
	} catch {
		// An unwritable cache must not fail discovery; the index is still usable.
	}
	return index;
}

/**
 * User-facing notice sink. Wired to Pi's notification UI by the extension
 * entry point; a provider used directly (SDK, tests) stays silent unless it
 * passes one.
 */
export type DiscoveryNotifier = (message: string, type?: "info" | "warning" | "error") => void;

/** Pinned limits for one model id, as read from models.json modelOverrides. */
export type ModelOverride = { contextWindow?: number; maxTokens?: number };

/** Strips `//` line comments and trailing commas outside string literals, as pi core does before parsing models.json. */
function stripJsonComments(input: string): string {
	return input
		.replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*/g, (match) => (match[0] === '"' ? match : ""))
		.replace(/"(?:\\.|[^"\\])*"|,(\s*[}\]])/g, (match, tail?: string) => tail ?? match);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Read providers.bifrost.modelOverrides — the exact, typed key pi core
 * applies as its topmost user-config layer — from an agent dir's models.json.
 * Parsed the way pi parses it (BOM, `//` comments, trailing commas) but not
 * validated: pi applies no override at all from a file its schema rejects,
 * and only pi can say whether it did (see {@link isModelsJsonRejected}).
 * Never rejects: a missing, unreadable, or unparseable file yields an empty map.
 */
export async function readOverrides(directory: string): Promise<Map<string, ModelOverride>> {
	const overrides = new Map<string, ModelOverride>();
	let document: unknown;
	try {
		const text = await readFile(join(directory, "models.json"), "utf8");
		document = JSON.parse(stripJsonComments(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text));
	} catch {
		return overrides;
	}
	const providers = isRecord(document) ? document.providers : undefined;
	const bifrost = isRecord(providers) ? providers.bifrost : undefined;
	const entries = isRecord(bifrost) ? bifrost.modelOverrides : undefined;
	if (!isRecord(entries)) return overrides;
	for (const [id, value] of Object.entries(entries)) {
		if (!isRecord(value)) continue;
		const contextWindow = positiveInteger(value.contextWindow);
		const maxTokens = positiveInteger(value.maxTokens);
		if (contextWindow === undefined && maxTokens === undefined) continue;
		const entry: ModelOverride = {};
		if (contextWindow !== undefined) entry.contextWindow = contextWindow;
		if (maxTokens !== undefined) entry.maxTokens = maxTokens;
		overrides.set(id, entry);
	}
	return overrides;
}

/**
 * Whether pi's model registry error (`ctx.modelRegistry.getError()`) reports
 * that models.json failed to load, parse, or validate. pi then applies none of
 * the file's overrides, so pins read by {@link readOverrides} are not in effect.
 * The registry also reports unrelated errors (provider composition,
 * availability refresh); every models.json failure names the file.
 */
export function isModelsJsonRejected(registryError: string | undefined): boolean {
	return registryError?.includes("models.json") ?? false;
}

/**
 * pi's getAgentDir() rules, for use without pi: PI_CODING_AGENT_DIR, with a
 * leading `~` expanded the way pi does, or else ~/.pi/agent.
 */
export function agentDirFromEnvironment(env: NodeJS.ProcessEnv = process.env): string {
	const configured = env.PI_CODING_AGENT_DIR;
	if (!configured) return join(homedir(), ".pi", "agent");
	if (configured === "~") return homedir();
	if (configured.startsWith("~/") || (process.platform === "win32" && configured.startsWith("~\\"))) {
		return join(homedir(), configured.slice(2));
	}
	return configured;
}

/**
 * The agent config directory holding models.json. Resolved through pi's own
 * getAgentDir() via a dynamic import because pi-coding-agent is an optional
 * peer at runtime; without it (SDK use outside pi), the same rules apply
 * through {@link agentDirFromEnvironment}.
 */
export async function pickAgentDir(): Promise<string> {
	try {
		const { getAgentDir } = await import("@earendil-works/pi-coding-agent");
		return getAgentDir();
	} catch {
		return agentDirFromEnvironment();
	}
}

/**
 * Announce models left on {@link DEFAULT_CONTEXT_WINDOW} because neither
 * Bifrost nor the fallback catalog knew their limits. Announced once per id
 * per process so refresh loops stay quiet. Ids whose contextWindow is pinned
 * via models.json modelOverrides are withheld — the notice's own advice was
 * followed there — until {@link dropRejectedOverrides} learns that pi did
 * not apply the pins. A maxTokens-only pin still runs on the default window.
 */
const announcedMissingContext = new Set<string>();
const withheldMissingContext = new Set<string>();
function announceMissingContext(
	ids: readonly string[],
	overrides: ReadonlyMap<string, ModelOverride> | undefined,
	notify: DiscoveryNotifier | undefined,
): void {
	if (!notify) return;
	const unannounced: string[] = [];
	for (const id of new Set(ids)) {
		if (announcedMissingContext.has(id)) continue;
		if (overrides?.get(id)?.contextWindow === undefined) unannounced.push(id);
		else withheldMissingContext.add(id);
	}
	if (unannounced.length === 0) return;
	for (const id of unannounced) announcedMissingContext.add(id);
	const preview = `${unannounced.slice(0, 5).join(", ")}${unannounced.length > 5 ? ", ..." : ""}`;
	// Written to the terminal it would overwrite Pi's prompt; the notice sink
	// is the only channel that renders safely while the TUI owns the screen.
	notify(
		`Bifrost reported no context window for ${unannounced.length} model(s): ${preview}. Assuming ${DEFAULT_CONTEXT_WINDOW} tokens; pin exact values with providers.bifrost.modelOverrides in models.json.`,
		"warning",
	);
}

/**
 * Apply pi's verdict on models.json (`ctx.modelRegistry.getError()`) to pins
 * read by {@link readOverrides}. When pi rejected the file it applied none of
 * them, so they are dropped — later discovery stops honoring them — and the
 * default-limits notices they withheld are announced now.
 */
export function dropRejectedOverrides(
	overrides: Map<string, ModelOverride>,
	registryError: string | undefined,
	notify: DiscoveryNotifier,
): void {
	if (overrides.size === 0 || !isModelsJsonRejected(registryError)) return;
	overrides.clear();
	const withheld = [...withheldMissingContext];
	withheldMissingContext.clear();
	announceMissingContext(withheld, undefined, notify);
}

function pricePerMillion(value: string | number | undefined): number | undefined {
	if (value === undefined || value === "") return undefined;
	const parsed = typeof value === "number" ? value : Number.parseFloat(value);
	if (!Number.isFinite(parsed) || parsed < 0) return undefined;
	return parsed <= 0.01 ? parsed * 1_000_000 : parsed;
}

function isChatModel(model: BifrostModel): boolean {
	const methods = model.supported_methods?.map((method) => method.toLowerCase()) ?? [];
	if (methods.length === 0) return true;
	return methods.some((method) => /chat|message|generate|completion/u.test(method));
}

function declaredReasoning(model: BifrostModel): boolean | undefined {
	if (model.reasoning) return model.reasoning.supported !== false;
	if (!model.supported_parameters?.length) return undefined;
	return model.supported_parameters.some((parameter) => parameter.toLowerCase().includes("reasoning"));
}

function effortMap(efforts: readonly unknown[], off: string | null): ThinkingLevelMap | undefined {
	const supported = efforts.filter((effort) => typeof effort === "string").map((effort) => effort.toLowerCase());
	const levels = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
	if (!levels.some((level) => supported.includes(level))) return undefined;
	const map: ThinkingLevelMap = { off };
	for (const level of levels) map[level] = supported.includes(level) ? level : null;
	return map;
}

function thinkingLevelMap(model: BifrostModel, fallback?: ThinkingLevelMap): ThinkingLevelMap | undefined {
	const reasoning = model.reasoning;
	if (reasoning?.supported_efforts?.length) {
		return effortMap(reasoning.supported_efforts, reasoning.mandatory ? null : "off");
	}
	if (reasoning?.mandatory) return { ...fallback, off: null };
	if (reasoning?.mandatory === false && fallback) return { ...fallback, off: "none" };
	return fallback;
}

/** Context window as declared by Bifrost, if any field carries one. */
function declaredContextWindow(model: BifrostModel): number | undefined {
	return positiveInteger(
		model.context_length,
		model.top_provider?.context_length,
		model.max_input_tokens && model.max_output_tokens ? model.max_input_tokens + model.max_output_tokens : undefined,
		model.per_request_limits?.prompt_tokens,
	);
}

/** Output cap as declared by Bifrost, if any field carries one. */
function declaredMaxTokens(model: BifrostModel): number | undefined {
	return positiveInteger(
		model.max_output_tokens,
		model.top_provider?.max_completion_tokens,
		model.per_request_limits?.completion_tokens,
	);
}

/**
 * Convert a Bifrost catalog entry into pi's provider model shape, or
 * `undefined` if the model has no id or is not chat-capable.
 *
 * `contextWindow` and `maxTokens` come from `model.context_length`,
 * `top_provider.context_length`, `max_input_tokens + max_output_tokens`, and
 * `per_request_limits.prompt_tokens` (a per-request cap, not a true context
 * window), plus the matching `max_output_tokens` /
 * `top_provider.max_completion_tokens` /
 * `per_request_limits.completion_tokens` chain. Bifrost reports none of these
 * for a large part of its catalog, so `metadata` (see
 * {@link loadMetadataIndex}) supplies the missing limits before falling back
 * to {@link DEFAULT_CONTEXT_WINDOW} (128k) / {@link DEFAULT_MAX_TOKENS} (8k).
 * Bifrost's own values always win when present.
 */
export function toProviderModel(model: BifrostModel, metadata?: ModelMetadata): BifrostProviderModel | undefined {
	const id = nonEmpty(model.id);
	if (!id || !isChatModel(model)) return undefined;

	const contextWindow = declaredContextWindow(model) ?? metadata?.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
	const maxTokens = Math.min(contextWindow, declaredMaxTokens(model) ?? metadata?.maxTokens ?? DEFAULT_MAX_TOKENS);
	const reasoning = declaredReasoning(model) ?? metadata?.thinkingLevelMap !== undefined;
	const inputModalities = model.architecture?.input_modalities?.map((modality) => modality.toLowerCase()) ?? [];
	const inputPrice = pricePerMillion(model.pricing?.prompt) ?? 0;
	const outputPrice = pricePerMillion(model.pricing?.completion) ?? 0;

	return {
		id,
		name: nonEmpty(model.normalized_name) ?? nonEmpty(model.name) ?? id,
		reasoning,
		thinkingLevelMap: reasoning ? thinkingLevelMap(model, metadata?.thinkingLevelMap) : undefined,
		input: inputModalities.some((modality) => modality.includes("image")) ? ["text", "image"] : ["text"],
		cost: {
			input: inputPrice,
			output: outputPrice,
			cacheRead: pricePerMillion(model.pricing?.input_cache_read) ?? inputPrice,
			// Falling back to the input price when Bifrost omits cache-write
			// pricing underestimates providers that bill cache writes above
			// input (e.g. 1.25x on Anthropic). This is a deliberate
			// conservative default, not a true price.
			cacheWrite: pricePerMillion(model.pricing?.input_cache_write) ?? inputPrice,
		},
		contextWindow,
		maxTokens,
		// These OpenAI-compatibility flags are asserted for every model on the
		// assumption that Bifrost's OpenAI-compatible translation layer
		// normalizes them across upstream providers. This trusts the gateway
		// rather than verifying per-model support.
		compat: {
			supportsDeveloperRole: true,
			supportsReasoningEffort: reasoning,
			supportsUsageInStreaming: true,
			supportsStrictMode: true,
			maxTokensField: "max_completion_tokens",
			sendSessionAffinityHeaders: true,
			sessionAffinityFormat: "openrouter",
		},
	};
}

function errorMessage(body: unknown): string | undefined {
	if (!body || typeof body !== "object") return undefined;
	const candidate = body as { message?: unknown; error?: { message?: unknown } | string };
	if (typeof candidate.error === "string") return candidate.error;
	if (typeof candidate.error?.message === "string") return candidate.error.message;
	if (typeof candidate.message === "string") return candidate.message;
	return undefined;
}

/**
 * Fetch and normalize the model catalog from a Bifrost instance's
 * `/models` endpoint. Throws on a non-OK response, an invalid response
 * shape, or an empty resulting catalog (deduplicated by id).
 *
 * Missing limits and reasoning efforts are filled in from `metadata`
 * (see {@link loadMetadataIndex}) unless `metadata: null` disables the lookup.
 */
export async function fetchBifrostModels(
	config: BifrostConfig,
	options: {
		fetch?: Fetch;
		signal?: AbortSignal;
		metadata?: ModelMetadataIndex | null;
		notify?: DiscoveryNotifier;
		overrides?: ReadonlyMap<string, ModelOverride>;
	} = {},
): Promise<BifrostProviderModel[]> {
	const fetchImpl = options.fetch ?? globalThis.fetch;
	const requestHeaders = Object.fromEntries(
		Object.entries(bifrostHeaders(config)).filter((entry): entry is [string, string] => entry[1] !== null),
	);
	const response = await fetchImpl(`${config.url}/models`, {
		headers: requestHeaders,
		signal: options.signal,
	});

	let body: unknown;
	try {
		body = await response.json();
	} catch {
		body = undefined;
	}
	if (!response.ok) {
		const detail = errorMessage(body);
		throw new Error(`Bifrost model discovery failed (${response.status})${detail ? `: ${detail}` : ""}`);
	}
	const data = (body as BifrostModelResponse | undefined)?.data;
	if (!Array.isArray(data)) throw new Error("Bifrost model discovery returned an invalid response (expected data[])");

	const chatModels = data.filter(isChatModel);
	const missingLimits = (entry: BifrostModel): boolean =>
		declaredContextWindow(entry) === undefined && declaredMaxTokens(entry) === undefined;
	const missingEfforts = (entry: BifrostModel): boolean =>
		declaredReasoning(entry) !== false && !entry.reasoning?.supported_efforts?.length;
	let metadata: ModelMetadataIndex | undefined;
	if (options.metadata !== null && chatModels.some((entry) => missingLimits(entry) || missingEfforts(entry))) {
		metadata = options.metadata ?? (await loadMetadataIndex({ signal: options.signal }));
	}
	const models = data
		.map((entry) => toProviderModel(entry, metadataFor(metadata, entry.id ?? "")))
		.filter((model): model is BifrostProviderModel => model !== undefined);
	const uniqueModels = [...new Map(models.map((model) => [model.id, model])).values()];
	if (uniqueModels.length === 0) {
		throw new Error("Bifrost did not return any chat-completion models");
	}
	announceMissingContext(
		chatModels
			.filter((entry) => missingLimits(entry) && !metadata?.has(modelKey(entry.id ?? "")))
			.map((entry) => nonEmpty(entry.id))
			.filter((id): id is string => id !== undefined),
		options.overrides,
		options.notify,
	);
	return uniqueModels;
}

type BifrostRuntimeModel = Model<"openai-completions">;

function runtimeModels(models: readonly BifrostProviderModel[], baseUrl: string): BifrostRuntimeModel[] {
	return models.map((model) => ({
		...model,
		provider: PROVIDER_ID,
		api: "openai-completions",
		baseUrl,
	}));
}

function credentialConfig(
	credential: ApiKeyCredential | undefined,
	fallback: BifrostConfig | undefined,
): BifrostConfig | undefined {
	const credentialUrl = nonEmpty(credential?.env?.BIFROST_URL);
	const url = credentialUrl ?? fallback?.url;
	if (!url) return undefined;

	// "Owning" means the credential carries its own URL (from a prior
	// /login), so ambient fallbacks (env/argv config) must not leak into it.
	const ownsConfig = credentialUrl !== undefined;
	const key = nonEmpty(credential?.key);
	const apiKey = key && key !== PLACEHOLDER_API_KEY ? key : ownsConfig ? undefined : fallback?.apiKey;
	const credentialVirtualKey = nonEmpty(credential?.env?.BIFROST_VIRTUAL_KEY);
	const virtualKey = ownsConfig ? credentialVirtualKey : (credentialVirtualKey ?? fallback?.virtualKey);
	return { url: normalizeBifrostUrl(url), apiKey, virtualKey };
}

function configCredential(config: BifrostConfig): ApiKeyCredential {
	return {
		type: "api_key",
		key: config.apiKey ?? PLACEHOLDER_API_KEY,
		env: {
			BIFROST_URL: config.url,
			// Preserve an intentionally empty value instead of falling back to an
			// ambient virtual key after /login.
			BIFROST_VIRTUAL_KEY: config.virtualKey ?? "",
		},
	};
}

export interface CreateBifrostProviderOptions {
	config?: BifrostConfig;
	models?: readonly BifrostProviderModel[];
	fetch?: Fetch;
	/** Where discovery notices go; see {@link DiscoveryNotifier}. */
	notify?: DiscoveryNotifier;
	/** models.json modelOverrides; suppresses the context-window notice for ids with a pinned contextWindow. */
	overrides?: ReadonlyMap<string, ModelOverride>;
}

/** Create the native provider used by Pi, including its /login setup flow. */
export function createBifrostProvider(options: CreateBifrostProviderOptions = {}): Provider<"openai-completions"> {
	const fetchImpl = options.fetch ?? globalThis.fetch;
	let ambientConfig = options.config;
	const catalog = runtimeModels(options.models ?? [], ambientConfig?.url ?? UNRESOLVED_BASE_URL);
	let pendingModels = catalog.length > 0 ? [...catalog] : undefined;

	// `catalog` is the single live model list: getModels() on the returned
	// provider reads it directly, and createProvider() below keeps it by
	// reference as its baseline. createProvider()'s own getModels() is a
	// snapshot taken at creation, so it must stay overridden, and updates must
	// mutate `catalog` in place rather than reassign it.
	const replaceCatalog = (models: readonly BifrostRuntimeModel[]): void => {
		catalog.splice(0, catalog.length, ...models);
	};

	const refreshModels = async (context: RefreshModelsContext): Promise<void> => {
		// /login fetches before returning the credential. Its following offline
		// refresh lands here, where the fetched catalog can be persisted safely.
		if (pendingModels) {
			const models = pendingModels;
			if (
				await context.publish({
					persist: { models, checkedAt: Date.now() },
					update: () => replaceCatalog(models),
				})
			) {
				pendingModels = undefined;
			}
			return;
		}

		if (context.stored) {
			const restored = context.stored.models.filter(
				(model): model is BifrostRuntimeModel => model.provider === PROVIDER_ID && model.api === "openai-completions",
			);
			if (!(await context.publish({ update: () => replaceCatalog(restored) }))) return;
		}
		if (!context.allowNetwork || context.signal.aborted) return;

		const config = credentialConfig(
			context.credential?.type === "api_key" ? context.credential : undefined,
			ambientConfig,
		);
		if (!config) return;
		const discovered = runtimeModels(
			await fetchBifrostModels(config, {
				fetch: fetchImpl,
				signal: context.signal,
				notify: options.notify,
				overrides: options.overrides,
			}),
			config.url,
		);
		await context.publish({
			persist: { models: discovered, checkedAt: Date.now() },
			update: () => replaceCatalog(discovered),
		});
	};

	const base = createProvider({
		id: PROVIDER_ID,
		name: "Bifrost AI Gateway",
		baseUrl: ambientConfig?.url,
		auth: {
			apiKey: {
				name: "Bifrost connection",
				async login(interaction) {
					interaction.notify({
						type: "info",
						message: "Configure the Bifrost gateway. API and virtual keys are optional.",
						links: [
							{ url: "https://docs.getbifrost.ai/overview", label: "Bifrost documentation" },
							{ url: "https://www.getmaxim.ai/bifrost", label: "Bifrost homepage" },
						],
					});
					const url = normalizeBifrostUrl(
						await interaction.prompt({
							type: "text",
							message: "Bifrost URL (required)",
							placeholder: ambientConfig?.url ?? "http://localhost:8080",
						}),
					);
					const apiKey = nonEmpty(
						await interaction.prompt({
							type: "secret",
							message: "API key (optional; press Enter to skip)",
						}),
					);
					const virtualKey = nonEmpty(
						await interaction.prompt({
							type: "secret",
							message: "Virtual key (optional; press Enter to skip)",
						}),
					);
					const config = { url, apiKey, virtualKey };
					interaction.notify({ type: "progress", message: "Discovering Bifrost models..." });
					// Deliberately no `notify`: the login dialog reports the flow, and a
					// limits notice here would land mid-prompt. Discovery without a
					// sink stays silent; the next refresh reports it.
					const discovered = runtimeModels(
						await fetchBifrostModels(config, { fetch: fetchImpl, signal: interaction.signal }),
						url,
					);
					ambientConfig = config;
					pendingModels = discovered;
					replaceCatalog(discovered);
					return configCredential(config);
				},
				async resolve({ ctx, credential }) {
					const envConfig = optionalConfigFromEnvironment({
						BIFROST_URL: await ctx.env("BIFROST_URL"),
						BIFROST_API_KEY: await ctx.env("BIFROST_API_KEY"),
						BIFROST_VIRTUAL_KEY: await ctx.env("BIFROST_VIRTUAL_KEY"),
					});
					const config = credentialConfig(credential, ambientConfig ?? envConfig);
					if (!config) return undefined;
					return {
						auth: {
							apiKey: config.apiKey ?? PLACEHOLDER_API_KEY,
							baseUrl: config.url,
							headers: bifrostHeaders(config),
						},
						env: {
							BIFROST_URL: config.url,
							BIFROST_VIRTUAL_KEY: config.virtualKey ?? "",
						},
						source: credential ? "stored Bifrost connection" : "BIFROST_URL",
					};
				},
			},
		},
		models: catalog,
		api: bifrostCompletionsApi(),
	});

	return { ...base, getModels: () => catalog, refreshModels };
}

/** Pi extension entry point. */
export default async function bifrostProvider(pi: ExtensionAPI): Promise<void> {
	pi.registerFlag("bifrost-url", {
		description: "Bifrost instance or OpenAI-compatible base URL (env: BIFROST_URL)",
		type: "string",
	});
	pi.registerFlag("bifrost-api-key", {
		description: "Bifrost API/auth key (optional; prefer env: BIFROST_API_KEY)",
		type: "string",
	});
	pi.registerFlag("bifrost-virtual-key", {
		description: "Bifrost virtual key (optional; prefer env: BIFROST_VIRTUAL_KEY)",
		type: "string",
	});
	const flag = (name: string): string | undefined => {
		const value = pi.getFlag(name);
		return (typeof value === "string" ? nonEmpty(value) : undefined) ?? flagFromArgv(name);
	};
	const config = optionalConfigFromEnvironment(process.env, {
		url: flag("bifrost-url"),
		apiKey: flag("bifrost-api-key"),
		virtualKey: flag("bifrost-virtual-key"),
	});
	// Notices must never be written straight to stderr: Pi's TUI owns the
	// terminal and a raw write lands on the prompt line. The UI context only
	// arrives with the first event, so notices are queued until then and
	// flushed on session start; text output gets them when there is no TUI.
	let ui: ExtensionContext["ui"] | undefined;
	const queuedNotices: Array<{ message: string; type?: "info" | "warning" | "error" }> = [];
	const notify: DiscoveryNotifier = (message, type) => {
		if (ui) {
			ui.notify(message, type);
			return;
		}
		if (!process.stdout.isTTY) {
			process.stderr.write(`pi-bifrost-provider: ${message}\n`);
			return;
		}
		queuedNotices.push({ message, type });
	};
	// Pins from models.json are trusted until pi says otherwise: pi applies no
	// override from a file it rejects, and only reports that through the model
	// registry, which first reaches an extension with session_start.
	const overrides = await readOverrides(await pickAgentDir());
	pi.on("session_start", (_event, ctx) => {
		ui = ctx.ui;
		for (const notice of queuedNotices.splice(0)) ctx.ui.notify(notice.message, notice.type);
		dropRejectedOverrides(overrides, ctx.modelRegistry.getError(), notify);
	});

	// Startup discovery is best-effort: a temporarily-down Bifrost must not
	// prevent the extension from loading. If it fails here, the provider is
	// still registered with `models: undefined`; refreshModels() (using
	// /login-persisted models or a later successful fetch) retries recovery.
	// Overrides (read above) apply regardless of startup config: a /login-only
	// user (no BIFROST_URL/flag config) still has pinned ids and must not hear
	// the "pin exact values" advice from the default-limit notices.
	let models: BifrostProviderModel[] | undefined;
	if (config) {
		try {
			models = await fetchBifrostModels(config, { signal: AbortSignal.timeout(15_000), notify, overrides });
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			notify(`startup model discovery failed, continuing without a preloaded catalog: ${detail}`, "error");
		}
	}

	pi.registerProvider(createBifrostProvider({ config, models, notify, overrides }));
}
