/**
 * DeepSeek web_search 注入扩展
 *
 * DeepSeek 的 Responses API 通过请求的 tools 数组里加 {"type": "web_search"}
 * 来启用服务端联网搜索（模型在需要时才会调用，tool_choice 默认 auto）。
 * pi 默认只发函数工具，不会带 web_search，本扩展在请求发出前通过
 * before_provider_request 把它注入 tools（已实现，见下方处理器）。
 *
 * 搜索进行时，服务端会流式下发状态事件：
 *   response.web_search_call.in_progress / searching / completed
 * pi 的 OpenAI Responses 适配器会把这三个事件转成归一化的
 *   websearch_start / websearch_delta / websearch_end
 * 通过 message_update 转发给扩展（需要 pi ≥ 0.84 + 本次 core patch）。
 * 本扩展收到后在编辑器上方渲染一个动画 loading（ctx.ui.setWidget）。
 *
 * 作用域（必须全部满足才注入，避免中转供应商 400）：
 *   - provider ∈ providers（默认 deepseek，不含 opencode 等）
 *   - model.baseUrl host ∈ hosts（默认 api.deepseek.com）
 *   - model id ∈ models（默认 deepseek-v4-flash）
 *   - api === openai-responses（若 ctx.model.api 有值）
 *
 * 用法：
 *   /websearch            —— 切换开关（默认开启）
 *   /websearch on|off     —— 开启 / 关闭
 *   /websearch status     —— 查看注入状态与最近事件
 *
 * 状态存于 ~/.pi/agent/websearch-state.json
 * 事件日志追加到 ~/.pi/agent/websearch-events.log
 */
import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readFileSync, writeFileSync, mkdirSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const CONFIG_DIR = join(homedir(), ".pi", "agent");
const STATE_FILE = join(CONFIG_DIR, "websearch-state.json");
const EVENT_LOG = join(CONFIG_DIR, "websearch-events.log");

interface WebSearchState {
	/** 是否注入 web_search 工具 */
	enabled: boolean;
	/** 适用注入的模型 id 列表 */
	models: string[];
	/** 仅对这些 pi provider 注入（官方 deepseek，不包括 opencode 等中转） */
	providers: string[];
	/** 仅当 model.baseUrl host 匹配时注入（防止同名 provider 指到别处） */
	hosts: string[];
}

const DEFAULT_STATE: WebSearchState = {
	enabled: true,
	models: ["deepseek-v4-flash"],
	providers: ["deepseek"],
	hosts: ["api.deepseek.com"],
};

function loadState(): WebSearchState {
	try {
		const parsed = JSON.parse(readFileSync(STATE_FILE, "utf8"));
		return {
			enabled: typeof parsed.enabled === "boolean" ? parsed.enabled : DEFAULT_STATE.enabled,
			models:
				Array.isArray(parsed.models) && parsed.models.length > 0
					? parsed.models
					: DEFAULT_STATE.models,
			providers:
				Array.isArray(parsed.providers) && parsed.providers.length > 0
					? parsed.providers
					: DEFAULT_STATE.providers,
			hosts:
				Array.isArray(parsed.hosts) && parsed.hosts.length > 0
					? parsed.hosts
					: DEFAULT_STATE.hosts,
		};
	} catch {
		return { ...DEFAULT_STATE, models: [...DEFAULT_STATE.models], providers: [...DEFAULT_STATE.providers], hosts: [...DEFAULT_STATE.hosts] };
	}
}

/** 仅官方 DeepSeek Responses API 支持服务端 web_search */
function shouldInject(state: WebSearchState, ctxModel: { id?: string; provider?: string; baseUrl?: string; api?: string } | undefined, payloadModel?: string): boolean {
	if (!state.enabled) return false;

	const modelId = ctxModel?.id ?? payloadModel;
	if (!modelId || !state.models.includes(modelId)) return false;

	// provider 必须是官方 deepseek；opencode / Console Go 等同 id 不注入
	const provider = ctxModel?.provider;
	if (!provider || !state.providers.includes(provider)) return false;

	// baseUrl host 双重校验，避免自定义 provider 名 deepseek 但指到中转
	const baseUrl = ctxModel?.baseUrl ?? "";
	let host = "";
	try {
		host = new URL(baseUrl).host;
	} catch {
		return false;
	}
	if (!state.hosts.some((h) => host === h || host.endsWith(`.${h}`))) return false;

	// web_search 是 Responses API 的内置工具
	if (ctxModel?.api && ctxModel.api !== "openai-responses") return false;

	return true;
}

function saveState(state: WebSearchState): void {
	mkdirSync(CONFIG_DIR, { recursive: true });
	writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + "\n", "utf8");
}

function logEvent(msg: string): void {
	try {
		mkdirSync(CONFIG_DIR, { recursive: true });
		appendFileSync(EVENT_LOG, `${new Date().toISOString()} ${msg}\n`, "utf8");
	} catch {
		// 日志失败不阻断扩展
	}
}

/** 当前搜索阶段文案，供动画 widget 的 render 实时读取 */
let wsLabel = "web searching…";

/** 追加到 system prompt 的提示，让模型主动使用 web_search */
const WEBSEARCH_SYSTEM_HINT =
	"\n\nYou have the web_search tool available (server-side, DeepSeek). " +
	"Use it proactively for current events, real-time data (prices, news, rankings, weather, sports scores, " +
	"hot searches, etc.), or anything that may be beyond your training data. " +
	"When the user asks for real-time or time-sensitive information, perform a web search " +
	"instead of relying on static knowledge.";

export default function (pi: ExtensionAPI): void {
	console.log("[deepseek-websearch] extension loaded");
	logEvent("extension loaded");

	// /websearch [on|off|status] —— 切换注入开关 / 查看状态
	pi.registerCommand("websearch", {
		description: "Toggle DeepSeek web_search tool injection (on/off/status)",
		getArgumentCompletions: (prefix: string) => {
			const values = ["on", "off", "status"].filter((v) => v.startsWith(prefix));
			return values.map((v) => ({ value: v, label: v }));
		},
		handler: async (args, ctx) => {
			const state = loadState();
			const arg = args.trim().toLowerCase();
			if (arg === "on") {
				state.enabled = true;
				saveState(state);
				ctx.ui.notify(`DeepSeek web_search: ON`, "info");
			} else if (arg === "off") {
				state.enabled = false;
				saveState(state);
				ctx.ui.notify(`DeepSeek web_search: OFF`, "warning");
			} else if (arg === "status") {
				const lastLines = readLastLogLines(5);
				const cur = ctx.model;
				const active = shouldInject(state, cur, cur?.id);
				ctx.ui.notify(
					`web_search: ${state.enabled ? "ON" : "OFF"}` +
						` · activeNow: ${active ? "yes" : "no"}` +
						` · models: ${state.models.join(", ")}` +
						` · providers: ${state.providers.join(", ")}` +
						` · hosts: ${state.hosts.join(", ")}` +
						(cur ? ` · current: ${cur.provider}/${cur.id}` : "") +
						(lastLines.length ? ` · last events: ${lastLines.join(" | ")}` : ""),
					state.enabled ? "info" : "warning",
				);
			} else {
				state.enabled = !state.enabled;
				saveState(state);
				ctx.ui.notify(
					`DeepSeek web_search: ${state.enabled ? "ON" : "OFF"}`,
					state.enabled ? "info" : "warning",
				);
			}
		},
	});

	// 启动时仅在当前模型符合注入条件时提示（避免 opencode 等场景误导）
	pi.on("session_start", (_event, ctx) => {
		if (_event.reason === "startup" || _event.reason === "reload") {
			const state = loadState();
			if (shouldInject(state, ctx.model, ctx.model?.id)) {
				ctx.ui.notify(
					`deepseek-websearch active for ${ctx.model?.provider}/${ctx.model?.id}`,
					"info",
				);
			}
		}
	});

	// 请求发出前注入 web_search：开关 + 官方 provider + host + 模型白名单
	pi.on("before_provider_request", (event, ctx) => {
		const state = loadState();

		const payload = event.payload as {
			model?: string;
			tools?: unknown[];
			input?: Array<Record<string, unknown>>;
		} | null;
		if (!payload || typeof payload !== "object") return;

		if (!shouldInject(state, ctx.model, payload.model)) {
			// 跳过时打 debug 日志，便于排查为何没注入
			if (state.enabled && (payload.model || ctx.model?.id)) {
				logEvent(
					`skip web_search (provider=${ctx.model?.provider ?? "?"} model=${ctx.model?.id ?? payload.model ?? "?"} baseUrl=${ctx.model?.baseUrl ?? "?"})`,
				);
			}
			return;
		}

		const modelId = ctx.model?.id ?? payload.model ?? "?";

		// 1) 注入 web_search 工具（防重复）
		if (Array.isArray(payload.tools)) {
			const hasWebSearch = payload.tools.some(
				(t) => t && typeof t === "object" && (t as { type?: string }).type === "web_search",
			);
			if (!hasWebSearch) {
				payload.tools.push({ type: "web_search" });
				logEvent(`inject web_search (provider=${ctx.model?.provider} model=${modelId} host=${(() => { try { return new URL(ctx.model?.baseUrl ?? "").host; } catch { return "?"; } })()})`);
			}
		}

		// 2) 在 system/developer 消息上追加提示，让模型主动搜索
		if (Array.isArray(payload.input)) {
			const sys = payload.input.find(
				(m) => m && typeof m === "object" && (m.role === "developer" || m.role === "system"),
			);
			if (sys && typeof sys.content === "string" && !sys.content.includes("web_search tool available")) {
				sys.content += WEBSEARCH_SYSTEM_HINT;
			}
		}
	});

	// 搜索状态事件 -> 动画 loading（依赖 core 转发 websearch_* 事件）
	pi.on("message_update", (event, ctx) => {
		const ev = event.assistantMessageEvent;
		if (!ev) return;
		switch (ev.type) {
			case "websearch_start":
				wsLabel = "web searching…";
				logEvent(`websearch_start (model ${event.message.model ?? "?"})`);
				// 在编辑器上方渲染一个旋转的搜索 loading（tui/theme 由 setWidget 重载推断类型）
				ctx.ui.setWidget("websearch", (tui, theme) => {
					const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧"];
					let i = 0;
					const timer = setInterval(() => {
						i = (i + 1) % frames.length;
						tui.requestRender();
					}, 120);
					return {
						render: () => [theme.fg("accent", frames[i]) + theme.fg("muted", " " + wsLabel)],
						invalidate: () => {},
						dispose: () => clearInterval(timer),
					};
				});
				break;
			case "websearch_delta":
				wsLabel = "web searching… (fetching results)";
				logEvent("websearch_delta searching");
				break;
			case "websearch_end":
				logEvent("websearch_end");
				ctx.ui.setWidget("websearch", undefined);
				break;
			default:
				break;
		}
	});
}

function readLastLogLines(n: number): string[] {
	try {
		const all = readFileSync(EVENT_LOG, "utf8").trim().split("\n").filter(Boolean);
		return all.slice(-n);
	} catch {
		return [];
	}
}
