import { readFileSync } from 'node:fs';
import { connect } from 'node:net';

// Stdio MCP server Codex spawns for one harness server name.
// tools/call is forwarded to the plugin and held until the harness posts the result.
const specPath = process.argv[2];
const port = Number(process.argv[3]);

let buf = Buffer.alloc(0);
let newline = false;
process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    if (buf[0] === 0x7b) {
      newline = true;
      const nl = buf.indexOf(0x0a);
      if (nl < 0) return;
      const line = buf.subarray(0, nl).toString('utf8').trim();
      buf = buf.subarray(nl + 1);
      if (line) handle(JSON.parse(line));
      continue;
    }
    const headerEnd = buf.indexOf('\r\n\r\n');
    if (headerEnd < 0) return;
    const match = /Content-Length:\s*(\d+)/i.exec(buf.subarray(0, headerEnd).toString('utf8'));
    if (!match) {
      buf = buf.subarray(headerEnd + 4);
      continue;
    }
    const start = headerEnd + 4;
    const len = Number(match[1]);
    if (buf.length < start + len) return;
    const body = buf.subarray(start, start + len).toString('utf8');
    buf = buf.subarray(start + len);
    handle(JSON.parse(body));
  }
});

function send(msg) {
  const json = JSON.stringify(msg);
  if (newline) process.stdout.write(`${json}\n`);
  else process.stdout.write(`Content-Length: ${Buffer.byteLength(json)}\r\n\r\n${json}`);
}

function spec() {
  return JSON.parse(readFileSync(specPath, 'utf8'));
}

function handle(msg) {
  if (msg.id === undefined) return;
  if (msg.method === 'server/discover') {
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'method not found' } });
    return;
  }
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: msg.params?.protocolVersion || '2024-11-05',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'ocr-client', version: '0.1.3' },
      },
    });
    return;
  }
  if (msg.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: msg.id, result: { tools: spec().tools } });
    return;
  }
  if (msg.method === 'ping') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.method !== 'tools/call') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  const sock = connect(port, '127.0.0.1', () => {
    sock.write(`${JSON.stringify({ server: spec().server, tool: msg.params?.name, arguments: msg.params?.arguments ?? {} })}\n`);
  });
  let line = '';
  const fail = (text) => {
    send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text }], isError: true } });
    sock.destroy();
  };
  sock.on('data', (chunk) => {
    line += chunk.toString('utf8');
    const nl = line.indexOf('\n');
    if (nl < 0) return;
    const result = JSON.parse(line.slice(0, nl));
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { content: [{ type: 'text', text: String(result.text ?? '') }], isError: Boolean(result.isError) },
    });
    sock.end();
  });
  sock.on('error', (err) => fail(err instanceof Error ? err.message : String(err)));
}
