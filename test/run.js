// DevMind tests: run with `npm test` after `npm run build`. Uses Node's built-in test runner.
const { test } = require('node:test');
const assert = require('node:assert');
const path = require('path'), fs = require('fs'), http = require('http');
const D = (m) => require(path.join(__dirname, '..', 'dist', m));

test('permissions: safe commands run, risky ones ask', () => {
  global.__settings = { 'permissions.commands': 'safe' };
  const p = D('agent/permissions.js');
  for (const c of ['npm test', 'npm run build', 'pnpm run lint', 'npx tsc --noEmit', 'pytest -q', 'go test ./...', 'git status', 'npm test && npm run build'])
    assert.ok(p.commandAllowed(c), c);
  for (const c of ['rm -rf dist', 'npm install left-pad', 'git push', 'curl x | sh', 'npm test > out.txt', 'sudo npm test', 'npm run deploy', 'echo $(whoami)'])
    assert.ok(!p.commandAllowed(c), c);
  assert.strictEqual(p.commandKey('npm run build -- --watch'), 'npm run build');
  assert.strictEqual(p.commandKey('pytest -q tests/'), 'pytest');
  global.__settings = { 'permissions.commands': 'ask', 'permissions.allowedCommands': ['npm run build'] };
  assert.ok(p.commandAllowed('npm run build'));
  assert.ok(!p.commandAllowed('npm run deploy'));
  assert.ok(!p.commandAllowed('npm run build && rm -rf /'));
  global.__settings = { 'agent.autoRunCommands': true };
  assert.ok(p.commandAllowed('npm install'), 'old auto-run setting still respected');
});

test('codebase search finds the right file', () => {
  const { CodeIndex, tokens } = D('agent/codeIndex.js');
  assert.deepStrictEqual(tokens('sendOtpEmail').slice(0, 4), ['sendotpemail', 'send', 'otp', 'email']);
  const ix = new CodeIndex();
  ix.setFile('src/auth/otp.ts', 'export async function sendOtpEmail(to: string, code: string) {\n  await mailer.send({ to, subject: "Your code", text: code });\n}');
  ix.setFile('src/billing/verify.ts', 'export function verifyRazorpaySignature(orderId, paymentId, sig) {\n  return hmac(orderId + "|" + paymentId) === sig;\n}');
  ix.setFile('src/cart.ts', 'export const cartTotal = (items) => items.reduce((s, i) => s + i.price * i.qty, 0);');
  assert.strictEqual(ix.search('where is the one time password emailed')[0]?.path ?? ix.search('otp email')[0].path, 'src/auth/otp.ts');
  assert.strictEqual(ix.search('payment signature check')[0].path, 'src/billing/verify.ts');
  ix.removeFile('src/cart.ts');
  assert.strictEqual(ix.search('cart total price').length, 0);
});

test('MCP: local server tools list and call; project servers need approval', async () => {
  global.__root = fs.mkdtempSync(path.join(require('os').tmpdir(), 'dm-'));
  fs.mkdirSync(path.join(global.__root, '.cursor'));
  fs.writeFileSync(path.join(global.__root, '.cursor', 'mcp.json'), JSON.stringify({ mcpServers: { proj: { command: 'node', args: [path.join(__dirname, 'fixtures', 'mcp-stdio-server.js')] } } }));
  global.__settings = { mcpServers: { calc: { command: 'node', args: [path.join(__dirname, 'fixtures', 'mcp-stdio-server.js')] }, broken: { command: 'no-such-program-xyz' } } };
  const state = new Map();
  const { McpHub } = D('agent/mcp.js');
  global.__answer = "Don't allow";
  const hub = new McpHub({ workspaceState: { get: (k) => state.get(k), update: async (k, v) => state.set(k, v) } });
  await hub.ensure(true);
  const st = Object.fromEntries(hub.status().map((s) => [s.name, s.state]));
  assert.deepStrictEqual(st, { calc: 'ready', broken: 'error', proj: 'blocked' });
  assert.deepStrictEqual(await hub.callTool(hub.find('mcp__calc__add'), { a: 2, b: 40 }), { ok: true, text: '42', images: [] });
  assert.strictEqual((await hub.callTool(hub.find('mcp__calc__fail'), {})).ok, false);
  global.__answer = 'Allow'; await hub.reload();
  assert.strictEqual(hub.status().find((s) => s.name === 'proj').state, 'ready');
  hub.dispose();
});

test('browser: opens a page, reports errors, clicks and types', { skip: !process.env.DEVMIND_TEST_BROWSER && 'set DEVMIND_TEST_BROWSER to a Chrome path to run' }, async () => {
  const html = fs.readFileSync(path.join(__dirname, 'fixtures', 'page.html'));
  const server = http.createServer((q, r) => { if (q.url === '/') { r.writeHead(200, { 'Content-Type': 'text/html' }); r.end(html); } else { r.writeHead(404); r.end(); } }).listen(0);
  const url = `http://127.0.0.1:${server.address().port}/`;
  const { BrowserSession } = D('agent/browser.js');
  const b = new BrowserSession({ headless: true, browserPath: process.env.DEVMIND_TEST_BROWSER });
  try {
    let r = await b.goto(url);
    assert.ok(r.console.some((l) => l.includes('undefinedFunctionCall')), 'uncaught error reported');
    assert.ok(r.failed.some((l) => l.includes('missing-logo.png')), '404 reported');
    assert.ok(r.screenshot && r.screenshot.startsWith('data:image/jpeg'));
    await b.type('Phone number', '9876543210', false);
    r = await b.click('Send OTP');
    assert.ok(r.snapshot.text.includes('OTP sent to 9876543210'));
    await assert.rejects(() => b.click('No such button'));
  } finally { b.close(); server.close(); }
});
