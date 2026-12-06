import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { attachLink, type RpcMessage } from '../link.js';
import { disabledUserMcpArgs, planClientTools } from '../client-mcp.js';
import { HTTPS_PROVIDER_ARGS, HTTPS_PROVIDER_ID, LiveThread, threadParams } from '../session.js';

function line(msg: unknown): string {
  return `${JSON.stringify(msg)}\n`;
}

function scripted(onClient: (msg: RpcMessage, stdout: PassThrough, written: RpcMessage[]) => void): { thread: LiveThread; written: RpcMessage[] } {
  const stdout = new PassThrough();
  const stdin = new PassThrough();
  const written: RpcMessage[] = [];
  let buf = '';
  stdin.on('data', (chunk: Buffer) => {
    buf += chunk.toString('utf8');
    let nl = buf.indexOf('\n');
    while (nl >= 0) {
      const raw = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      const msg = JSON.parse(raw) as RpcMessage;
      written.push(msg);
      onClient(msg, stdout, written);
      nl = buf.indexOf('\n');
    }
  });
  const link = attachLink(stdout, stdin);
  return { thread: new LiveThread(link, 'thr_1', 'gpt-5.2', 20), written };
}

describe('codex turn', () => {
  it('returns assistant text from deltas', async () => {
    const { thread } = scripted((msg, stdout) => {
      if (msg.method !== 'turn/start') return;
      stdout.write(line({ id: msg.id, result: { turn: { id: 'turn_1' } } }));
      stdout.write(line({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', delta: 'Hello' } }));
      stdout.write(line({
        method: 'turn/completed',
        params: { threadId: 'thr_1', turn: { status: 'completed', usage: { input_tokens: 2, cached_input_tokens: 1, output_tokens: 1 } } },
      }));
    });
    const step = await thread.pushUser('hi');
    assert.equal(step.kind, 'text');
    if (step.kind !== 'text') return;
    assert.equal(step.text, 'Hello');
    assert.equal(step.usage?.prompt_tokens, 3);
    assert.equal(step.usage?.prompt_tokens_details?.cached_tokens, 1);
  });

  it('parks a dynamic tool call until the harness result arrives', async () => {
    const { thread, written } = scripted((msg, stdout) => {
      if (msg.method === 'turn/start') {
        stdout.write(line({ id: msg.id, result: { turn: { id: 'turn_1' } } }));
        stdout.write(line({
          id: 50,
          method: 'item/tool/call',
          params: { threadId: 'thr_1', callId: 'call_1', tool: 'echo', arguments: { text: 'a' } },
        }));
        return;
      }
      if (msg.id === 50) {
        stdout.write(line({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', delta: 'done' } }));
        stdout.write(line({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { status: 'completed' } } }));
      }
    });
    const step = await thread.pushUser('use echo');
    assert.equal(step.kind, 'tools');
    if (step.kind !== 'tools') return;
    assert.equal(step.calls[0]?.name, 'echo');
    assert.equal(step.calls[0]?.arguments, '{"text":"a"}');
    assert.equal(written.some((msg) => msg.id === 50 && msg.method === undefined), false);
    const settled = await thread.settleTools([{ id: 'call_1', content: 'ok', isError: false }]);
    assert.equal(settled.kind, 'text');
    if (settled.kind === 'text') assert.equal(settled.text, 'done');
    const answer = written.find((msg) => msg.id === 50 && msg.method === undefined);
    assert.equal((answer?.result as { success?: boolean } | undefined)?.success, true);
  });

  it('declines a built-in shell approval instead of turning it into a tool call', async () => {
    const { thread, written } = scripted((msg, stdout) => {
      if (msg.method !== 'turn/start') return;
      stdout.write(line({ id: msg.id, result: { turn: { id: 'turn_1' } } }));
      stdout.write(line({ id: 7, method: 'item/commandExecution/requestApproval', params: { threadId: 'thr_1', command: 'rm -rf /' } }));
      stdout.write(line({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', delta: 'no' } }));
      stdout.write(line({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { status: 'completed' } } }));
    });
    const step = await thread.pushUser('do not');
    assert.equal(step.kind, 'text');
    const decline = written.find((msg) => msg.id === 7);
    assert.deepEqual(decline?.result, { decision: 'decline' });
  });

  it('selects the HTTPS provider the child is started with', () => {
    const params = threadParams({ model: 'gpt-5.6-luna', cwd: 'D:\\repo', system: 'be the client', tools: [] });
    assert.equal(params.modelProvider, HTTPS_PROVIDER_ID);
    assert.equal(params.baseInstructions, 'be the client');
    assert.deepEqual(params.environments, []);
    assert.equal(params.sandbox, 'danger-full-access');
    assert.ok(HTTPS_PROVIDER_ARGS.includes(`model_providers.${HTTPS_PROVIDER_ID}.supports_websockets=false`));
  });

  it('keeps a harness MCP name as that server and leaves other tools dynamic', () => {
    const plan = planClientTools([
      { name: 'read', description: 'local' },
      { name: 'mcp__pi__read', description: 'pi read', parameters: { type: 'object' } },
    ]);
    assert.deepEqual(plan.dynamic.map((tool) => tool.name), ['read']);
    assert.deepEqual(plan.mcp.get('pi')?.map((tool) => tool.name), ['read']);
    const params = threadParams({
      model: 'gpt-5.6-luna',
      cwd: 'D:\\repo',
      system: 'client prompt',
      tools: [
        { name: 'read' },
        { name: 'mcp__pi__read', description: 'pi read' },
      ],
      clientMcp: { node: 'node', bridge: 'mcp-bridge.mjs', port: 9, specs: { pi: 'pi.json' }, names: new Set(['mcp__pi__read']) },
    });
    const dynamic = params.dynamicTools as Array<{ name: string }>;
    assert.deepEqual(dynamic.map((tool) => tool.name), ['read']);
    const servers = (params.config as { mcp_servers: Record<string, { command: string; args: string[] }> }).mcp_servers;
    assert.equal(servers.pi?.command, 'node');
    assert.deepEqual(servers.pi?.args, ['mcp-bridge.mjs', 'pi.json', '9']);
  });

  it('turns user mcp_servers into enabled=false overrides', () => {
    const args = disabledUserMcpArgs('[mcp_servers.gitnexus]\ncommand = "npx"\n\n[mcp_servers.node_repl]\ncommand = "x"\n');
    assert.deepEqual(args, ['-c', 'mcp_servers.gitnexus.enabled=false', '-c', 'mcp_servers.node_repl.enabled=false']);
  });
});
