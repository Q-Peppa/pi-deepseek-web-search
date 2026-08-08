/**
 * DeepSeek web_search 注入扩展
 *
 * DeepSeek Responses API 通过 tools 中的 {"type": "web_search"} 启用服务端联网搜索。
 * 本扩展在 before_provider_request 注入该工具，并用 websearch_* 事件渲染 loading。
 *
 * 注入条件（全部满足，避免中转 400）：
 *   provider ∈ providers · baseUrl host ∈ hosts · model ∈ models · api 为 openai-responses（有值时）
 *
 * /websearch [on|off|status]  ·  状态 ~/.pi/agent/websearch-state.json  ·  日志 websearch-events.log
 */
import { type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

// ── paths & constants ──────────────────────────────────────────────

const CONFIG_DIR = join(homedir(), ".pi", "agent");
const STATE_FILE = join(CONFIG_DIR, "websearch-state.json");
const EVENT_LOG = join(CONFIG_DIR, "websearch-events.log");

const WIDGET_KEY = "websearch";
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧"] as const;
const LABEL_IDLE = "web searching…";
const LABEL_FETCHING = "web searching… (fetching results)";

const HINT_MARKER = "web_search tool available";
const SYSTEM_HINT =
	`\n\nYou have the ${HINT_MARKER} (server-side, DeepSeek). ` +
	"Use it proactively for current events, real-time data (prices, news, rankings, weather, sports scores, " +
	"hot searches, etc.), or anything that may be beyond your training data. " +
	"When the user asks for real-time or time-sensitive information, perform a web search " +
	"instead of relying on static knowledge.";

// ── types ──────────────────────────────────────────────────────────

interface WebSearchState {
	enabled: boolean;
	models: string[];
	providers: string[];
	hosts: string[];
}

interface ModelRef {
	id?: string;
	provider?: string;
	baseUrl?: string;
	api?: string;
}

interface ProviderPayload {
	model?: string;
	tools?: unknown[];
	input?: Array<Record<string, unknown>>;
}

const DEFAULT_STATE: WebSearchState = {
	enabled: true,
	models: ["deepseek-v4-flash"],
	providers: ["deepseek"],
	hosts: ["api.deepseek.com"],
};

// ── small utils ────────────────────────────────────────────────────

function ensureDir(): void {
	mkdirSync(CONFIG_DIR, { recursive: true });
}

function stringList(value: unknown, fallback: readonly string[]): string[] {
	if (!Array.isArray(value)) return [...fallback];
	const items = value.filter((x): x is string => typeof x === "string");
	return items.length > 0 ? items : [...fallback];
}

function cloneState(s: WebSearchState): WebSearchState {
	return { enabled: s.enabled, models: [...s.models], providers: [...s.providers], hosts: [...s.hosts] };
}

function hostOf(baseUrl?: string): string {
	try {
		return baseUrl ? new URL(baseUrl).host : "";
	} catch {
		return "";
	}
}

function hostMatches(host: string, allowed: readonly string[]): boolean {
	return allowed.some((h) => host === h || host.endsWith(`.${h}`));
}

function toolTypeIs(t: unknown, type: string): boolean {
	return !!t && typeof t === "object" && (t as { type?: string }).type === type;
}

function logEvent(msg: string): void {
	try {
		ensureDir();
		appendFileSync(EVENT_LOG, `${new Date().toISOString()} ${msg}\n`, "utf8");
	} catch {
		/* non-fatal */
	}
}

function readLastLogLines(n: number): string[] {
	try {
		return readFileSync(EVENT_LOG, "utf8").trim().split("\n").filter(Boolean).slice(-n);
	} catch {
		return [];
	}
}

function modelTag(model?: ModelRef, fallbackId?: string): string {
	const id = model?.id ?? fallbackId ?? "?";
	const provider = model?.provider ?? "?";
	const host = hostOf(model?.baseUrl) || "?";
	return `provider=${provider} model=${id} host=${host}`;
}

// ── state (mtime-cached) ───────────────────────────────────────────

const stateStore = {
	cache: null as WebSearchState | null,
	mtime: null as number | null,

	remember(state: WebSearchState, mtime: number | null): void {
		this.cache = cloneState(state);
		this.mtime = mtime;
	},

	get(): WebSearchState {
		try {
			const mtime = statSync(STATE_FILE).mtimeMs;
			if (this.cache && this.mtime === mtime) return cloneState(this.cache);

			const raw = JSON.parse(readFileSync(STATE_FILE, "utf8")) as Record<string, unknown>;
			const state: WebSearchState = {
				enabled: typeof raw.enabled === "boolean" ? raw.enabled : DEFAULT_STATE.enabled,
				models: stringList(raw.models, DEFAULT_STATE.models),
				providers: stringList(raw.providers, DEFAULT_STATE.providers),
				hosts: stringList(raw.hosts, DEFAULT_STATE.hosts),
			};
			this.remember(state, mtime);
			return cloneState(state);
		} catch {
			// mtime=null ⇒ 无文件/损坏缓存，避免每次请求重复失败
			if (this.cache && this.mtime === null) return cloneState(this.cache);
			const fallback = cloneState(DEFAULT_STATE);
			this.remember(fallback, null);
			return fallback;
		}
	},

	set(state: WebSearchState): void {
		ensureDir();
		writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + "\n", "utf8");
		try {
			this.remember(state, statSync(STATE_FILE).mtimeMs);
		} catch {
			this.remember(state, null);
		}
	},

	setEnabled(enabled: boolean): WebSearchState {
		const state = this.get();
		state.enabled = enabled;
		this.set(state);
		return state;
	},
};

// ── inject guard ───────────────────────────────────────────────────

/** 仅官方 DeepSeek Responses API 支持服务端 web_search */
function shouldInject(state: WebSearchState, model?: ModelRef, payloadModel?: string): boolean {
	if (!state.enabled) return false;

	const id = model?.id ?? payloadModel;
	if (!id || !state.models.includes(id)) return false;
	if (!model?.provider || !state.providers.includes(model.provider)) return false;

	const host = hostOf(model?.baseUrl);
	if (!host || !hostMatches(host, state.hosts)) return false;

	// api 缺省放行；有值则必须是 Responses
	if (model?.api && model.api !== "openai-responses") return false;
	return true;
}

function injectIntoPayload(payload: ProviderPayload, model?: ModelRef): void {
	if (!Array.isArray(payload.tools)) payload.tools = [];
	if (!payload.tools.some((t) => toolTypeIs(t, "web_search"))) {
		payload.tools.push({ type: "web_search" });
		logEvent(`inject web_search (${modelTag(model, payload.model)})`);
	}

	if (!Array.isArray(payload.input)) return;
	const sys = payload.input.find(
		(m) => m && typeof m === "object" && (m.role === "developer" || m.role === "system"),
	);
	if (sys && typeof sys.content === "string" && !sys.content.includes(HINT_MARKER)) {
		sys.content += SYSTEM_HINT;
	}
}

// ── spinner widget ─────────────────────────────────────────────────

const spinner = {
	label: LABEL_IDLE,
	active: false,

	clear(ctx: ExtensionContext): void {
		ctx.ui.setWidget(WIDGET_KEY, undefined);
		this.active = false;
		this.label = LABEL_IDLE;
	},

	show(ctx: ExtensionContext, label = LABEL_IDLE): void {
		// 先 dispose 旧 interval，再挂新实例
		if (this.active) ctx.ui.setWidget(WIDGET_KEY, undefined);
		this.label = label;
		this.active = true;

		const self = this;
		ctx.ui.setWidget(WIDGET_KEY, (tui, theme) => {
			let i = 0;
			const timer = setInterval(() => {
				i = (i + 1) % SPINNER_FRAMES.length;
				tui.requestRender();
			}, 120);
			return {
				render: () => [theme.fg("accent", SPINNER_FRAMES[i]) + theme.fg("muted", " " + self.label)],
				invalidate: () => {},
				dispose: () => clearInterval(timer),
			};
		});
	},

	setLabel(label: string): void {
		this.label = label;
	},
};

// ── command helpers ────────────────────────────────────────────────

function notifyEnabled(ctx: ExtensionContext, enabled: boolean): void {
	ctx.ui.notify(`DeepSeek web_search: ${enabled ? "ON" : "OFF"}`, enabled ? "info" : "warning");
}

function statusMessage(state: WebSearchState, model?: ModelRef): string {
	const parts = [
		`web_search: ${state.enabled ? "ON" : "OFF"}`,
		`activeNow: ${shouldInject(state, model, model?.id) ? "yes" : "no"}`,
		`models: ${state.models.join(", ")}`,
		`providers: ${state.providers.join(", ")}`,
		`hosts: ${state.hosts.join(", ")}`,
	];
	if (model) parts.push(`current: ${model.provider}/${model.id}`);
	const last = readLastLogLines(5);
	if (last.length) parts.push(`last events: ${last.join(" | ")}`);
	return parts.join(" · ");
}

// ── extension entry ────────────────────────────────────────────────

export default function (pi: ExtensionAPI): void {
	console.log("[deepseek-websearch] extension loaded");
	logEvent("extension loaded");

	pi.registerCommand("websearch", {
		description: "Toggle DeepSeek web_search tool injection (on/off/status)",
		getArgumentCompletions: (prefix: string) =>
			["on", "off", "status"]
				.filter((v) => v.startsWith(prefix))
				.map((v) => ({ value: v, label: v })),
		handler: async (args, ctx) => {
			const arg = args.trim().toLowerCase();
			if (arg === "status") {
				const state = stateStore.get();
				ctx.ui.notify(statusMessage(state, ctx.model), state.enabled ? "info" : "warning");
				return;
			}
			const enabled = arg === "on" ? true : arg === "off" ? false : !stateStore.get().enabled;
			notifyEnabled(ctx, stateStore.setEnabled(enabled).enabled);
		},
	});

	pi.on("session_start", (event, ctx) => {
		if (event.reason !== "startup" && event.reason !== "reload") return;
		const state = stateStore.get();
		if (shouldInject(state, ctx.model, ctx.model?.id)) {
			ctx.ui.notify(`deepseek-websearch active for ${ctx.model?.provider}/${ctx.model?.id}`, "info");
		}
	});

	pi.on("before_provider_request", (event, ctx) => {
		const payload = event.payload as ProviderPayload | null;
		if (!payload || typeof payload !== "object") return;

		const state = stateStore.get();
		if (!shouldInject(state, ctx.model, payload.model)) {
			if (state.enabled && (payload.model || ctx.model?.id)) {
				logEvent(`skip web_search (${modelTag(ctx.model, payload.model)} baseUrl=${ctx.model?.baseUrl ?? "?"})`);
			}
			return;
		}
		injectIntoPayload(payload, ctx.model);
	});

	pi.on("message_update", (event, ctx) => {
		const type = event.assistantMessageEvent?.type;
		if (!type) return;

		switch (type) {
			case "websearch_start":
				logEvent(`websearch_start (model ${event.message.model ?? "?"})`);
				spinner.show(ctx);
				break;
			case "websearch_delta":
				logEvent("websearch_delta searching");
				spinner.setLabel(LABEL_FETCHING);
				break;
			case "websearch_end":
				logEvent("websearch_end");
				spinner.clear(ctx);
				break;
		}
	});

	// 兜底：只来 start 不来 end 时清掉 timer
	const clearSpinner = (_event: unknown, ctx: ExtensionContext) => spinner.clear(ctx);
	pi.on("agent_end", clearSpinner);
	pi.on("session_shutdown", clearSpinner);
}
