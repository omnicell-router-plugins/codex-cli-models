# Codex CLI models

Outbound model service (`wires: ["codex-cli"]`). The harness that calls the gateway owns the agent loop, tools, skills, and MCP. This plugin runs one Codex turn and returns assistant text or `tool_calls` whose names are the ones that harness declared.

One OCR session maps to one Codex thread. The binding is `<ocrHome>/plugins/codex-cli-models-sessions.json`, so a gateway restart resumes the thread and sends only the new user message. Each login keeps its own binding.

Three doors: this machine's `codex login` (`ocr:machine`, `~/.codex` is never rewritten), a ChatGPT browser sign-in, and an OpenAI API key. A key or a browser sign-in gets a private `CODEX_HOME` under `<ocrHome>/plugins/codex-cli-homes/`. Each door runs its own `codex app-server`.

The client's system text is the thread's base instructions. Plain tool names are `dynamicTools`. A name `mcp__<server>__<tool>` is mounted as that MCP server, and the call is held until the next request brings the harness result, so the model sees the same name the client declared. This machine's Codex skills, project docs, plugins, and MCP servers are not added to the turn. If the CLI still asks to run a shell or edit a file, the plugin declines.

The child process is the one that dials, over HTTPS Responses rather than the built-in WebSocket. Its proxy environment is only the gateway's egress verdict for `https://api.openai.com`; ambient `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` are stripped. `response_format` is accepted for `json_schema` only. Images are `text` and `image_url`.

`bun run plugins:build` packages `plugins/codex-cli-models`.
