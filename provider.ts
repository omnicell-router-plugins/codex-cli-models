import type { ModelRegistration } from '../../backend/src/config/types.js';
import type { UpstreamEventContext } from '../../backend/src/observability/upstream-events.js';
import type { ChatPluginProvider, ModelServicePluginHost } from '../../backend/src/plugins/types.js';
import type { ChatCompletionChunk, ChatCompletionRequest, ChatCompletionResponse } from '../../backend/src/types/openai.js';
import { BridgeAuthError, BridgeEntitlementError, BridgeInputError, BridgeQuotaError, BridgeTimeoutError } from './errors.js';
import { SessionHub } from './hub.js';
import type { BridgeStep, StepDelta, TurnHint } from './session.js';

const STEP_URL = 'http://127.0.0.1/codex-cli/step';

export function credentialKeyFor(credentialKey: string | undefined, bakedKey: string | undefined): string | undefined {
  const passed = credentialKey?.trim();
  if (passed) return passed;
  const baked = bakedKey?.trim();
  return baked ? baked : undefined;
}

export function createBridgeProvider(host: ModelServicePluginHost, hub: SessionHub, bakedKey?: string): ChatPluginProvider {
  return {
    name: 'codex-cli',
    createCompletion: (request, model, ctx, credential, sessionId) =>
      complete(host, hub, request, model, ctx, credentialKeyFor(credential?.key, bakedKey), sessionId),
    createStream: (request, model, ctx, credential, sessionId) => Promise.resolve(streamLive(
      request.model || model.upstreamModel,
      request.stream_options?.include_usage === true,
      (emit) => complete(host, hub, request, model, ctx, credentialKeyFor(credential?.key, bakedKey), sessionId, emit),
    )),
  };
}

async function complete(
  host: ModelServicePluginHost,
  hub: SessionHub,
  request: ChatCompletionRequest,
  model: ModelRegistration,
  ctx?: UpstreamEventContext,
  secret?: string,
  sessionId?: string,
  onDelta?: (delta: StepDelta) => void,
): Promise<ChatCompletionResponse> {
  const id = sessionId?.trim() ?? '';
  const upstream = model.upstreamModel;
  const exchangeId = host.upstream.requestOnce(ctx, {
    url: STEP_URL,
    method: 'POST',
    requestHeaders: { 'content-type': 'application/json' },
    requestBody: JSON.stringify({ sessionId: id, model: upstream, messages: request.messages.length, tools: request.tools?.length ?? 0 }),
    model: upstream,
  });
  try {
    const step = await hub.handle(id, request.messages, request.tools, upstream, secret, onDelta, hintOf(request));
    const completion = completionFromStep(request.model || upstream, step);
    host.upstream.responseOnce(ctx, {
      exchangeId,
      url: STEP_URL,
      method: 'POST',
      status: 200,
      statusText: 'OK',
      responseHeaders: new Headers({ 'content-type': 'application/json' }),
      responseBody: JSON.stringify(completion),
      model: upstream,
    });
    return completion;
  } catch (err) {
    const mapped = toUpstream(host, err);
    host.upstream.failureOnce(ctx, {
      exchangeId,
      url: STEP_URL,
      method: 'POST',
      status: mapped.status ?? 502,
      statusText: mapped.message,
      error: mapped.message,
      model: upstream,
    });
    throw mapped;
  }
}

export function completionFromStep(model: string, step: BridgeStep): ChatCompletionResponse {
  const base = {
    id: `chatcmpl-${crypto.randomUUID()}`,
    object: 'chat.completion' as const,
    created: Math.floor(Date.now() / 1000),
    model,
  };
  const reasoning = step.reasoning ? { reasoning_content: step.reasoning } : {};
  if (step.kind === 'text') {
    return {
      ...base,
      choices: [{ index: 0, message: { role: 'assistant', content: step.text, ...reasoning }, finish_reason: 'stop' }],
      ...(step.usage ? { usage: step.usage } : {}),
    };
  }
  return {
    ...base,
    choices: [{
      index: 0,
      finish_reason: 'tool_calls',
      message: {
        role: 'assistant',
        content: step.text,
        ...reasoning,
        tool_calls: step.calls.map((call) => ({
          id: call.id,
          type: 'function' as const,
          function: { name: call.name, arguments: call.arguments },
        })),
      },
    }],
  };
}

export async function* streamLive(
  model: string,
  includeUsage: boolean,
  run: (emit: (delta: StepDelta) => void) => Promise<ChatCompletionResponse>,
): AsyncGenerator<ChatCompletionChunk> {
  const queue = new DeltaQueue();
  const pending = run((delta) => queue.push(delta)).then(
    (completion) => { queue.close(); return completion; },
    (err) => { queue.close(); throw err; },
  );
  const id = `chatcmpl-${crypto.randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);
  let streamed = '';
  let role = true;
  for await (const delta of queue) {
    if (!delta.text) continue;
    if (delta.kind === 'text') streamed += delta.text;
    yield frame(id, created, model, {
      ...(role ? { role: 'assistant' as const } : {}),
      ...(delta.kind === 'text' ? { content: delta.text } : { reasoning_content: delta.text }),
    }, null);
    role = false;
  }
  const completion = await pending;
  const choice = completion.choices[0];
  if (!choice) return;
  const full = typeof choice.message.content === 'string' ? choice.message.content : '';
  const rest = full.startsWith(streamed) ? full.slice(streamed.length) : '';
  const toolCalls = choice.message.tool_calls?.map((call, index) => ({ ...call, index }));
  if (rest || toolCalls?.length) {
    yield frame(id, created, model, {
      ...(role ? { role: 'assistant' as const } : {}),
      ...(rest ? { content: rest } : {}),
      ...(toolCalls?.length ? { tool_calls: toolCalls } : {}),
    }, null);
    role = false;
  }
  yield frame(id, created, model, role ? { role: 'assistant' } : {}, choice.finish_reason, includeUsage ? completion.usage : undefined);
}

function frame(
  id: string,
  created: number,
  model: string,
  delta: ChatCompletionChunk['choices'][number]['delta'],
  finish: ChatCompletionChunk['choices'][number]['finish_reason'],
  usage?: ChatCompletionResponse['usage'],
): ChatCompletionChunk {
  return {
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...(usage ? { usage } : {}),
  };
}

class DeltaQueue implements AsyncIterable<StepDelta> {
  private readonly queued: StepDelta[] = [];
  private readonly waiters: Array<(result: IteratorResult<StepDelta>) => void> = [];
  private closed = false;

  push(delta: StepDelta): void {
    if (this.closed || !delta.text) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value: delta, done: false });
    else this.queued.push(delta);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) waiter({ value: undefined as unknown as StepDelta, done: true });
  }

  [Symbol.asyncIterator](): AsyncIterator<StepDelta> {
    return {
      next: () => {
        const delta = this.queued.shift();
        if (delta) return Promise.resolve({ value: delta, done: false });
        if (this.closed) return Promise.resolve({ value: undefined as unknown as StepDelta, done: true });
        return new Promise((resolve) => this.waiters.push(resolve));
      },
    };
  }
}

function hintOf(request: ChatCompletionRequest): TurnHint {
  return {
    ...(request.reasoning_effort ? { effort: request.reasoning_effort } : {}),
    ...(request.service_tier ? { serviceTier: request.service_tier } : {}),
    ...(request.response_format ? { responseFormat: request.response_format } : {}),
  };
}

function toUpstream(host: ModelServicePluginHost, err: unknown): Error & { status?: number } {
  if (err instanceof host.UpstreamError) return err;
  const message = err instanceof Error ? err.message : String(err);
  const status = err instanceof BridgeInputError ? 400
    : err instanceof BridgeAuthError ? 401
    : err instanceof BridgeQuotaError ? 402
    : err instanceof BridgeEntitlementError ? 403
    : err instanceof BridgeTimeoutError ? 504
    : 502;
  return new host.UpstreamError({ message, status, provider: 'codex-cli' });
}
