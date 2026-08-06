# pi-deepseek-web-search

A [pi](https://github.com/earendil-works/pi-coding-agent) extension that enables DeepSeek's server-side `web_search` tool in the official DeepSeek Responses API.

DeepSeek's Responses API turns on server-side web search by including `{"type": "web_search"}` in the request's `tools` array. pi only sends function tools by default, so this extension injects `web_search` right before the provider request is sent. While the search runs, a small animated spinner is rendered above the editor.

## Features

- Injects `{"type": "web_search"}` into the provider request for matching models (no duplicate injection).
- Appends a system-prompt hint so the model proactively searches for real-time or time-sensitive questions (news, prices, rankings, weather, sports scores, hot searches, etc.).
- Renders an animated loading widget while the server-side search is in progress, via `websearch_start` / `websearch_delta` / `websearch_end` events forwarded by pi.
- Toggle and inspect injection state at runtime with `/websearch`.
- Double-checks the model provider and `baseUrl` host before injecting, so non-official DeepSeek endpoints (proxies, relay providers) are never touched.

## Requirements

- pi ≥ 0.84 (with the core patch that forwards `websearch_*` events to extensions)
- An official DeepSeek API endpoint (`https://api.deepseek.com`) and a model that supports the Responses API (default whitelist: `deepseek-v4-flash`)

## Installation

```bash
pi install git:github.com/Q-Peppa/pi-deepseek-web-search
```

Or try it without installing:

```bash
pi -e git:github.com/Q-Peppa/pi-deepseek-web-search
```

For development, you can also drop `extensions/deepseek-websearch.ts` into `~/.pi/agent/extensions/` and run `/reload` in pi.

## Usage

```bash
/websearch            # toggle on/off (default: on)
/websearch on         # enable injection
/websearch off        # disable injection
/websearch status     # show injection state, active model, whitelists, and recent events
```

## How it works

1. `before_provider_request` – if the current model, provider, and `baseUrl` host match the whitelists and `web_search` is not already present, the extension pushes `{"type": "web_search"}` into `payload.tools` and appends the search hint to the system/developer message.
2. During the turn, DeepSeek streams search status events. pi normalizes them to `websearch_start` / `websearch_delta` / `websearch_end`, which `message_update` handlers use to show and clear an animated loading widget above the editor.

## Configuration

State is stored in `~/.pi/agent/websearch-state.json`:

```json
{
  "enabled": true,
  "models": ["deepseek-v4-flash"],
  "providers": ["deepseek"],
  "hosts": ["api.deepseek.com"]
}
```

- `models` – model IDs that get the injection (e.g. add your model if it supports server-side web search).
- `providers` – pi provider names that are allowed to receive injection (official DeepSeek only by default).
- `hosts` – allowed `baseUrl` hosts. Injection is skipped when the host does not match, even if the provider name does.

The extension skips injection unless **all** of these match: provider, host, model, and `api === "openai-responses"`.

## Logs

Diagnostics are appended to `~/.pi/agent/websearch-events.log` (injections, skips, search lifecycle events). Use `/websearch status` to see the last few entries without opening the file.

## License

MIT
