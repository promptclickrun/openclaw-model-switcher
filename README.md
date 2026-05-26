# OpenClaw Model Switcher

OpenClaw Model Switcher is a small, zero-dependency local web app for changing the default model in an OpenClaw installation. It reads configured model providers from `openclaw.json`, presents the available models in a searchable picker, lets you choose a thinking mode, updates matching config/session state, validates the config, restarts the gateway, and streams progress to the browser in real time.

The app is designed to run locally next to an existing OpenClaw installation. It does not bundle OpenClaw and does not require any frontend build step.

Project homepage: https://promptclickrun.github.io/openclaw-model-switcher/

## Features

- Auto-detects configured model providers from `openclaw.json`
- Shows provider summary cards with configured model counts
- Lists configured models across providers in a searchable dropdown
- Shows model metadata such as context window, reasoning support, provider, and highest detected thinking mode
- Lets you choose the thinking mode explicitly from a dropdown
- Defaults the thinking-mode dropdown to the highest supported mode for the selected model
- Replaces the current default primary model with the selected model
- Moves the previous primary model into the first fallback position
- Updates matching active session metadata to the new model and selected thinking level
- Validates the OpenClaw config
- Restarts the OpenClaw gateway
- Checks gateway health
- Streams each step to the browser via Server-Sent Events
- Runs with no third-party npm dependencies

## How It Works

When you select a model and start a switch, the server performs these steps:

1. Reads `openclaw.json` and identifies the current default primary model.
2. Validates that the selected model is present in the configured provider/model list.
3. Replaces config references to the previous primary model with the selected model.
4. Rewrites fallback chains so the previous primary becomes the first fallback.
5. Applies the selected thinking mode to relevant agent defaults.
6. Updates matching session entries under `.openclaw/agents/**/sessions/sessions.json`.
7. Runs `openclaw config validate`.
8. Runs `openclaw gateway restart`.
9. Polls the local OpenClaw gateway health endpoint.
10. Streams progress and completion status to the UI.

## Requirements

- Node.js 18 or newer
- An installed OpenClaw CLI available as `openclaw`, or configured through `OPENCLAW_BIN`
- An existing OpenClaw config directory, usually `~/.openclaw`
- Permission to edit the OpenClaw config and session metadata files

## Quick Start

```bash
npm start
```

Then open:

```text
http://127.0.0.1:7744
```

The server binds to `127.0.0.1` by default for safety.

## Configuration

The app is configured entirely through environment variables.

| Variable | Default | Description |
| --- | --- | --- |
| `OPENCLAW_DIR` | `~/.openclaw` | Path to the OpenClaw config/runtime directory. |
| `OPENCLAW_BIN` | `openclaw` | OpenClaw executable to use for validation and gateway restart. |
| `PORT` | `7744` | HTTP port for the local web app. |
| `HOST` | `127.0.0.1` | Host/interface to bind. Keep local unless you add auth. |
| `MODEL_SWITCHER_HOST` | unset | Alternative host variable; used when `HOST` is not set. |
| `MODEL_SWITCHER_TOKEN` | unset | Optional bearer token required for `/api/switch` when serving beyond loopback. |

Examples:

```bash
OPENCLAW_DIR=/path/to/.openclaw npm start
```

```bash
OPENCLAW_BIN=/usr/local/bin/openclaw PORT=8787 npm start
```

For a remote/shared deployment, set an auth token and explicitly bind to the desired interface:

```bash
MODEL_SWITCHER_TOKEN='replace-with-a-long-random-token' HOST=0.0.0.0 npm start
```

Requests to `POST /api/switch` must then include:

```text
Authorization: Bearer replace-with-a-long-random-token
```

## Thinking Mode Resolution

The app reads configured model metadata and offers a thinking-mode dropdown for the selected model. The dropdown defaults to the highest supported option the app can infer.

Current built-in policy:

- Non-reasoning models: `off`
- Generic reasoning models: `off`, `minimal`, `low`, `medium`, `high`
- GitHub Copilot GPT 5.x models known to support xhigh: adds `xhigh`
- GitHub Copilot Claude Opus 4.6 / Sonnet 4.6: highest `high`
- GitHub Copilot Claude Opus 4.7 variants: adds `xhigh`, `adaptive`, and `max`

The user can always choose a lower available thinking mode before applying the switch.

## Security Notes

This app edits OpenClaw config and session metadata. Treat it as a local admin tool.

Security defaults and safeguards:

- Binds to `127.0.0.1` by default
- Does not expose provider `baseUrl`, tokens, passwords, or API keys to the browser
- Does not store secrets
- Does not use third-party npm packages
- Validates selected model references against configured models before writing files
- Limits JSON request body size
- Escapes config-derived strings before rendering them in the UI
- Supports bearer-token auth with `MODEL_SWITCHER_TOKEN`

Before exposing the app outside localhost, set `MODEL_SWITCHER_TOKEN` and use HTTPS or a trusted reverse proxy.

## API

### `GET /api/models`

Returns provider cards, configured models, current primary model, current fallback chain, and current default thinking mode.

The response intentionally omits sensitive provider fields such as API keys, passwords, tokens, and base URLs.

### `POST /api/switch`

Starts a model switch and streams progress as Server-Sent Events.

Request body:

```json
{
  "modelId": "github-copilot/claude-opus-4.6-1m",
  "thinkingMode": "high"
}
```

`modelId` may be provider-qualified (`provider/model`) or bare only when it uniquely matches one configured model.

Progress events are emitted as SSE frames:

```text
data: {"step":"patch_config","status":"done","message":"Replaced 12 model references","ts":1770000000000}
```

Known steps:

- `read_config`
- `patch_config`
- `patch_fallbacks`
- `patch_thinking`
- `patch_sessions`
- `validate`
- `restart`
- `health`
- `complete`
- `error`

## Project Structure

```text
.
├── index.html      # Single-page frontend
├── package.json    # npm scripts and Node engine metadata
├── README.md       # Documentation
└── server.mjs      # Local HTTP/SSE server and OpenClaw update logic
```

## Development

Run a syntax check:

```bash
npm run check
```

Start the app:

```bash
npm start
```

The app has no build step. Refresh the browser after editing `index.html` or restart the server after editing `server.mjs`.

## Operational Notes

- The app writes pretty-printed JSON back to `openclaw.json` and session metadata files.
- The app updates sessions whose current `model` or `modelOverride` matches the previous default primary model.
- The app does not update historical transcript JSONL files.
- The app validates the OpenClaw config before restarting the gateway.
- If validation fails, the switch reports an error and stops before restart.
- Keep backups or version control around your OpenClaw config if you are experimenting heavily.

## Troubleshooting

### The app cannot find OpenClaw

Set `OPENCLAW_BIN`:

```bash
OPENCLAW_BIN=/path/to/openclaw npm start
```

### The app cannot find the config

Set `OPENCLAW_DIR`:

```bash
OPENCLAW_DIR=/path/to/.openclaw npm start
```

### The switch endpoint returns unauthorized

If `MODEL_SWITCHER_TOKEN` is set or the app is not bound to a loopback host, include a bearer token:

```bash
curl -H 'Authorization: Bearer your-token' ...
```

### The model list is empty

Confirm that `openclaw.json` contains configured model providers under:

```text
models.providers
```

### Gateway health check fails

The app uses `gateway.port` from `openclaw.json`, falling back to `18790`. Confirm the gateway is running and reachable on localhost.
