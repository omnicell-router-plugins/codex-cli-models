import type { ChatMessage, ChatMessageContentPart, Tool, Usage } from '../../backend/src/types/openai.js';
import { BridgeInputError } from './errors.js';
import type { BridgeBlock, BridgeContent, BridgeTool, ToolResultInput, TurnHint } from './session.js';

const KNOWN_INPUT = new Set(['text', 'image', 'audio', 'video', 'pdf']);

export function messageText(content: ChatMessage['content']): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = content as ChatMessageContentPart[];
  const foreign = parts.find((part) => part.type !== 'text');
  if (foreign) {
    throw new BridgeInputError(
      `codex-cli expects a text-only ${foreign.type} content part here; only a user turn can carry an image`,
    );
  }
  return parts.map((part) => part.text ?? '').join('\n\n');
}

/** A user turn: a string while it is text-only, blocks once an image is present. */
export function userContent(content: ChatMessage['content']): BridgeContent {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const blocks: BridgeBlock[] = [];
  let hasImage = false;
  for (const part of content as ChatMessageContentPart[]) {
    if (part.type === 'text') {
      blocks.push({ type: 'text', text: part.text ?? '' });
      continue;
    }
    if (part.type === 'image_url') {
      blocks.push(imageBlock(part.image_url?.url));
      hasImage = true;
      continue;
    }
    throw new BridgeInputError(
      `codex-cli cannot forward a ${part.type} content part; a user turn accepts text and image_url only`,
    );
  }
  if (hasImage) return blocks;
  return blocks.map((block) => (block.type === 'text' ? block.text : '')).join('\n\n');
}

export function contentText(content: BridgeContent): string {
  if (typeof content === 'string') return content;
  return content
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
    .map((block) => block.text)
    .join('\n\n');
}

function imageBlock(url: string | undefined): { type: 'image'; url: string } {
  if (!url) throw new BridgeInputError('codex-cli received an image_url part with no url');
  if (url.startsWith('data:')) {
    if (!/^data:([^;,]+);base64,(.*)$/su.test(url)) {
      throw new BridgeInputError('codex-cli cannot forward this image data URL; only base64 image data URLs are supported');
    }
    return { type: 'image', url };
  }
  if (/^https?:\/\//iu.test(url)) return { type: 'image', url };
  throw new BridgeInputError('codex-cli cannot forward this image_url; only http(s) URLs and base64 data URLs are supported');
}

/** Leading system/developer run, joined the same way the gateway joins system blocks. */
export function systemText(messages: ChatMessage[]): string {
  const parts: string[] = [];
  for (const message of messages) {
    if (message.role !== 'system' && message.role !== 'developer') break;
    const text = messageText(message.content).trim();
    if (text) parts.push(text);
  }
  return parts.join('\n\n');
}

export function bridgeTools(tools: Tool[] | undefined): BridgeTool[] {
  if (!tools?.length) return [];
  return tools
    .filter((tool) => tool.type === 'function' && tool.function?.name)
    .map((tool) => ({
      name: tool.function.name,
      ...(tool.function.description ? { description: tool.function.description } : {}),
      parameters: tool.function.parameters ?? {},
    }));
}

export function fingerprint(model: string, system: string, tools: BridgeTool[]): string {
  const norm = tools
    .map((tool) => ({ name: tool.name, description: tool.description ?? '', parameters: tool.parameters ?? {} }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return JSON.stringify({ model, system, tools: norm });
}

export type TurnAction =
  | { type: 'user'; text: string; blocks?: BridgeBlock[]; stale: ToolResultInput[] }
  | { type: 'tools'; results: ToolResultInput[]; text?: string; blocks?: BridgeBlock[] }
  | { type: 'stale-tools'; results: ToolResultInput[] }
  | { type: 'error'; message: string };

/**
 * Text for a thread that has no transcript of its own. A single user message
 * stays verbatim. A longer client transcript is included, because opening on
 * the last line alone would drop the conversation the client sent.
 */
export function seedPrompt(messages: ChatMessage[]): BridgeContent {
  const turns = messages.filter((message) => message.role !== 'system' && message.role !== 'developer');
  const only = turns[0];
  if (turns.length === 1 && only?.role === 'user') return userContent(only.content);
  const blocks: BridgeBlock[] = [];
  for (const message of turns) {
    if (message.role === 'user') {
      const content = userContent(message.content);
      blocks.push({ type: 'text', text: `User:\n${contentText(content)}` });
      if (typeof content !== 'string') {
        for (const block of content) if (block.type === 'image') blocks.push(block);
      }
      continue;
    }
    if (message.role === 'assistant') {
      const text = messageText(message.content).trim();
      const calls = (message.tool_calls ?? [])
        .map((call) => `${call.id ? `[${call.id}] ` : ''}${call.function.name} ${call.function.arguments}`)
        .join('\n');
      const body = [text, calls].filter((part) => part.length > 0).join('\n');
      if (body) blocks.push({ type: 'text', text: `Assistant:\n${body}` });
      continue;
    }
    if (message.role === 'tool') {
      const id = message.tool_call_id ? `[${message.tool_call_id}] ` : '';
      const mark = isErrorResult(message) ? '(error) ' : '';
      blocks.push({ type: 'text', text: `Tool result:\n${id}${mark}${messageText(message.content)}` });
    }
  }
  if (blocks.some((block) => block.type === 'image')) return blocks;
  return blocks.map((block) => (block.type === 'text' ? block.text : '')).join('\n\n');
}

/**
 * What this HTTP request contributes to an already-open Codex thread.
 * Pending tool calls must be answered in full. Otherwise only the latest
 * user message is forwarded — the thread already holds the earlier turns.
 */
export function decideTurn(messages: ChatMessage[], pendingIds: readonly string[]): TurnAction {
  if (pendingIds.length > 0) {
    const pending = new Set(pendingIds);
    const results: ToolResultInput[] = [];
    for (const message of messages) {
      if (message.role !== 'tool' || !message.tool_call_id || !pending.has(message.tool_call_id)) continue;
      results.push(toolResult(message));
      pending.delete(message.tool_call_id);
    }
    if (results.length === 0) {
      return { type: 'error', message: 'codex is waiting for tool results; this request has none of them' };
    }
    if (pending.size > 0) {
      return { type: 'error', message: `missing tool results: ${[...pending].join(', ')}` };
    }
    const content = lastUserContent(messages);
    return content === undefined
      ? { type: 'tools', results }
      : {
          type: 'tools',
          results,
          text: contentText(content),
          ...(typeof content === 'string' ? {} : { blocks: content }),
        };
  }

  const tail = trailingConversation(messages);
  const last = tail.at(-1);
  if (!last) {
    return { type: 'error', message: 'codex-cli is idle and this request has no new user message to forward' };
  }
  const stale = tail.filter((message) => message.role === 'tool').map(toolResult);
  if (last.role === 'user') {
    const content = userContent(last.content);
    return {
      type: 'user',
      text: contentText(content),
      ...(typeof content === 'string' ? {} : { blocks: content }),
      stale,
    };
  }
  if (last.role === 'tool') return { type: 'stale-tools', results: stale };
  return { type: 'error', message: 'codex-cli is idle and this request has no new user message to forward' };
}

function trailingConversation(messages: ChatMessage[]): ChatMessage[] {
  const tail: ChatMessage[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (!message || message.role === 'system' || message.role === 'developer') continue;
    if (message.role !== 'user' && message.role !== 'tool') break;
    tail.unshift(message);
  }
  return tail;
}

function lastUserContent(messages: ChatMessage[]): BridgeContent | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (!message || message.role === 'system' || message.role === 'developer') continue;
    return message.role === 'user' ? userContent(message.content) : undefined;
  }
  return undefined;
}

function toolResult(message: ChatMessage): ToolResultInput {
  return { id: message.tool_call_id ?? '', content: messageText(message.content), isError: isErrorResult(message) };
}

function isErrorResult(message: ChatMessage): boolean {
  return (message as { is_error?: unknown }).is_error === true;
}

/** `none` is not a Codex effort. Anything else is the client's word, passed through. */
export function effortOf(hint: TurnHint | undefined): string | undefined {
  const value = hint?.effort?.trim();
  if (!value || value === 'none') return undefined;
  return value;
}

/** JSON schema output, or nothing. `json_object` has no schema to hand over. */
export function outputSchemaOf(hint: TurnHint | undefined): unknown | undefined {
  if (!hint?.responseFormat || hint.responseFormat.type === 'text') return undefined;
  if (hint.responseFormat.type === 'json_schema' && hint.responseFormat.json_schema?.schema) {
    return hint.responseFormat.json_schema.schema;
  }
  throw new BridgeInputError('codex-cli does not support response_format ' + (hint.responseFormat.type ?? 'unknown') + ' (unsupported_parameter)');
}

/** Vendor token counts. Missing fields stay absent; an all-zero skeleton is not usage. */
export function usageFromTokens(value: unknown): Usage | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const row = value as Record<string, unknown>;
  const nested = row.usage ?? row.tokenUsage;
  const source = nested && typeof nested === 'object' ? (nested as Record<string, unknown>) : row;
  const input = num(source.inputTokens ?? source.input_tokens);
  const cached = num(source.cachedInputTokens ?? source.cached_input_tokens);
  const output = num(source.outputTokens ?? source.output_tokens);
  if (input === undefined && cached === undefined && output === undefined) return undefined;
  const prompt = (input ?? 0) + (cached ?? 0);
  const completion = output ?? 0;
  if (prompt === 0 && completion === 0) return undefined;
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
    prompt_tokens_details: { cached_tokens: cached ?? 0 },
  };
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function knownModalities(values: readonly string[] | undefined): Array<'text' | 'image' | 'audio' | 'video' | 'pdf'> {
  const out: Array<'text' | 'image' | 'audio' | 'video' | 'pdf'> = [];
  for (const raw of values ?? []) {
    const kind = raw.trim().toLowerCase();
    if (KNOWN_INPUT.has(kind) && !out.includes(kind as 'text')) out.push(kind as 'text');
  }
  return out;
}
