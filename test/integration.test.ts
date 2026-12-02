import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import net from 'node:net';
import { basename, dirname, join, resolve } from 'node:path';

const binary = resolve('dist/pi-sandbox');
let root: string;
let runtime: string;
let home: string;
let project: string;
let bin: string;
let state: string;
let config: string;
let env: Record<string, string>;
let allowed: ReturnType<typeof Bun.serve>;
let denied: ReturnType<typeof Bun.serve>;
let mcp: ReturnType<typeof Bun.serve>;

function executable(path: string, script: string) {
  writeFileSync(path, script);
  chmodSync(path, 0o755);
}
async function run(...args: string[]) {
  const child = Bun.spawn([binary, ...args], { cwd: project, env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const [status, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { status, stdout, stderr };
}
function logs() { return readdirSync(join(state, 'pi-sandbox')).map(p => join(state, 'pi-sandbox', p)); }
function proxyDirectories() { return readdirSync(runtime).filter(name => name.startsWith('pi-sandbox.')); }

beforeAll(() => {
  // The bind destinations must remain visible after the sandbox replaces /tmp.
  root = mkdtempSync(join(homedir(), '.cache/pi-sandbox-test-'));
  runtime = mkdtempSync(join(tmpdir(), 'ps-runtime-'));
  home = join(root, 'home'); project = join(root, 'project'); bin = join(project, 'bin');
  state = join(root, 'state'); config = join(root, 'config');
  for (const path of [bin, join(home, '.pi/agent'), join(home, '.cache'), join(home, '.npm'), join(home, '.local/share/kvstore'), join(home, '.local/share/session-rag'), config, join(root, 'workdirs')]) mkdirSync(path, { recursive: true });
  env = { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`, TMPDIR: join(root, 'workdirs'), XDG_RUNTIME_DIR: runtime, XDG_STATE_HOME: state, XDG_CONFIG_HOME: config } as Record<string, string>;
  executable(join(bin, 'bubble-proxy'), `#!/bin/sh\ntouch '${project}/external-proxy-used'\nexit 1\n`);
  allowed = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('allowed-service') });
  denied = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('denied-service') });
  mcp = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('mcp-service') });
});
afterAll(() => { allowed?.stop(true); denied?.stop(true); mcp?.stop(true); rmSync(root, { recursive: true, force: true }); rmSync(runtime, { recursive: true, force: true }); });

describe('compiled launcher with real bubblewrap and embedded proxy', () => {
  test('applies mounts, environment, proxy policy and exit status', async () => {
    const extra = join(root, 'extra path'); mkdirSync(extra);
    writeFileSync(join(project, '.sandbox'), `${extra}\n`);
    writeFileSync(join(project, '.connect'), `private 127.0.0.1:${allowed.port}\nlocalhost:${allowed.port}\n`);
    mkdirSync(join(config, 'pi-safe')); writeFileSync(join(config, 'pi-safe/connect'), `private 127.0.0.1:${denied.port}\n`);
    writeFileSync(join(home, '.pi/agent/mcp.json'), JSON.stringify({ mcpServers: { local: { url: `http://127.0.0.1:${mcp.port}/mcp` } } }));
    executable(join(bin, 'pi'), `#!/bin/bash
set -eu
[[ "$1" == --append-system-prompt ]]
[[ "$2" == /tmp/pi-sandbox.*/system-prompt.txt && -r "$2" ]]
[[ "$(stat -c %a "$2")" == 600 ]]
grep -q PI_SANDBOX_PROJECT_DIR "$2"
if grep -q PI_SAFE_PROJECT_DIR "$2"; then exit 26; fi
if printf x > "$2" 2>/dev/null; then exit 27; fi
printf '%s' "$2" > prompt-path
cp "$2" prompt-seen
shift 2
[[ "$1" == 'arg with spaces' && "$2" == '--version' ]]
[[ "$PI_SANDBOX_PROJECT_DIR" == "$PWD" && -z "\${PI_SAFE_PROJECT_DIR+x}" ]]
[[ -r "$PI_SANDBOX_NETWORK_RULES_FILE" && -r "$PI_SANDBOX_GLOBAL_NETWORK_RULES_FILE" && -r "$PI_SANDBOX_MCP_CONFIG_FILE" ]]
[[ "$PLAYWRIGHT_MCP_PROXY_SERVER" == http://127.0.0.1:3128 ]]
[[ "$PLAYWRIGHT_MCP_SANDBOX" == false ]]
[[ "$CHROME_CONFIG_HOME" == /tmp/pi-sandbox.*/chrome-config && -d "$CHROME_CONFIG_HOME" && -w "$CHROME_CONFIG_HOME" ]]
[[ "$(stat -c %a "$CHROME_CONFIG_HOME")" == 700 && "$XDG_CONFIG_HOME" == '${config}' ]]
printf chromium-config > "$CHROME_CONFIG_HOME/test"
printf success > '${extra}/written'
printf project > project-written
if printf x > .connect 2>/dev/null; then exit 21; fi
if printf x > .sandbox 2>/dev/null; then exit 22; fi
if printf x > '${root}/outside' 2>/dev/null; then exit 23; fi
[[ "$(curl -fsS --max-time 5 -x http://127.0.0.1:3128 --noproxy '' http://127.0.0.1:${allowed.port}/)" == allowed-service ]]
[[ "$(curl -fsS --max-time 5 -x http://127.0.0.1:3128 --noproxy '' http://127.0.0.1:${denied.port}/)" == denied-service ]]
[[ "$(curl -fsS --max-time 5 -x http://127.0.0.1:3128 --noproxy '' http://127.0.0.1:${mcp.port}/other-path)" == mcp-service ]]
[[ "$(curl -fsS --max-time 5 -x http://127.0.0.1:3128 --noproxy '' --proxytunnel http://127.0.0.1:${mcp.port}/)" == mcp-service ]]
[[ "$(curl -sS --max-time 5 -o /dev/null -w '%{http_code}' -x http://127.0.0.1:3128 --noproxy '' http://localhost:${allowed.port}/)" == 502 ]]
[[ "$(curl -sS --max-time 5 -o /dev/null -w '%{http_code}' -x http://127.0.0.1:3128 --noproxy '' http://localhost:${denied.port}/)" == 403 ]]
if curl -fsS --max-time 2 --noproxy '*' http://127.0.0.1:${allowed.port}/ >/dev/null 2>&1; then exit 24; fi
exit 37
`);
    env.PI_SAFE_PROJECT_DIR = 'should-be-unset';
    env.PLAYWRIGHT_MCP_PROXY_SERVER = 'http://127.0.0.1:9999';
    env.PLAYWRIGHT_MCP_SANDBOX = 'true';
    env.CHROME_CONFIG_HOME = '/should-be-overridden';
    const result = await run('arg with spaces', '--version');
    expect(result.status).toBe(37);
    const promptPath = readFileSync(join(project, 'prompt-path'), 'utf8');
    const prompt = readFileSync(join(project, 'prompt-seen'), 'utf8');
    expect(prompt).toContain('This session runs inside a Bubblewrap sandbox launched by pi-sandbox.');
    expect(prompt).toContain('launches Chromium without its own sandbox');
    expect(() => lstatSync(join(env.TMPDIR, basename(dirname(promptPath)), basename(promptPath)))).toThrow();
    expect(readFileSync(join(extra, 'written'), 'utf8')).toBe('success');
    expect(readFileSync(join(project, 'project-written'), 'utf8')).toBe('project');
    expect(readFileSync(join(project, '.connect'), 'utf8')).toBe(`private 127.0.0.1:${allowed.port}\nlocalhost:${allowed.port}\n`);
    const session = logs().at(-1)!;
    expect(lstatSync(session).mode & 0o777).toBe(0o700);
    expect(lstatSync(join(session, 'socat.log')).mode & 0o777).toBe(0o600);
    expect(lstatSync(join(session, 'proxy.log')).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(session, 'proxy.log'), 'utf8')).toContain('DENY HTTP');
    expect(() => lstatSync(join(project, 'external-proxy-used'))).toThrow();
    expect(proxyDirectories()).toEqual([]);
  }, 20000);

  test('keeps project, global and MCP policies at their startup snapshots', async () => {
    const originalProject = `private 127.0.0.1:${allowed.port}\n`;
    const originalGlobal = `private 127.0.0.1:${denied.port}\n`;
    const originalMcp = '{"mcpServers":{}}\n';
    writeFileSync(join(project, '.connect'), originalProject);
    writeFileSync(join(config, 'pi-safe/connect'), originalGlobal);
    writeFileSync(join(home, '.pi/agent/mcp.json'), originalMcp);
    executable(join(bin, 'pi'), `#!/bin/bash\ntouch snapshot-ready\nwhile [[ ! -e snapshot-go ]]; do sleep 0.05; done\ncat .connect > seen-project\ncat "$PI_SANDBOX_GLOBAL_NETWORK_RULES_FILE" > seen-global\ncat "$PI_SANDBOX_MCP_CONFIG_FILE" > seen-mcp\n`);
    const child = Bun.spawn([binary], { cwd: project, env, stdin: 'ignore', stdout: 'ignore', stderr: 'pipe' });
    let ready = false;
    for (let i = 0; i < 100; i++) {
      try { lstatSync(join(project, 'snapshot-ready')); ready = true; break; } catch { await Bun.sleep(50); }
    }
    try {
      expect(ready).toBe(true);
      writeFileSync(join(project, '.connect'), '# changed\n');
      writeFileSync(join(config, 'pi-safe/connect'), '# changed\n');
      writeFileSync(join(home, '.pi/agent/mcp.json'), '{"changed":true}');
      writeFileSync(join(project, 'snapshot-go'), '');
      const [status, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      expect({ status, stderr }).toEqual({ status: 0, stderr: '' });
      expect(readFileSync(join(project, 'seen-project'), 'utf8')).toBe(originalProject);
      expect(readFileSync(join(project, 'seen-global'), 'utf8')).toBe(originalGlobal);
      expect(readFileSync(join(project, 'seen-mcp'), 'utf8')).toBe(originalMcp);
    } finally {
      if (child.exitCode === null) { child.kill('SIGTERM'); await child.exited; }
    }
  }, 15000);

  test('rejects symlinked policy and invalid paths before launch', async () => {
    rmSync(join(project, '.sandbox'));
    symlinkSync(join(root, 'missing'), join(project, '.sandbox'));
    const symlink = await run();
    expect(symlink.status).toBe(1);
    expect(symlink.stderr).toContain('not a symlink');
    rmSync(join(project, '.sandbox'));
    writeFileSync(join(project, '.sandbox'), 'missing\n');
    const missing = await run();
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain('Invalid .sandbox path');
    rmSync(join(project, '.sandbox'));
  }, 10000);

  test('reports invalid proxy policy and cleans temporary files', async () => {
    writeFileSync(join(project, '.connect'), '*.example.org:443\n');
    const result = await run();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('.connect:1');
    expect(proxyDirectories()).toEqual([]);
  }, 10000);

  test('rejects invalid MCP configuration before starting the proxy', async () => {
    writeFileSync(join(project, '.connect'), '');
    writeFileSync(join(home, '.pi/agent/mcp.json'), '{"mcpServers":{"bad":{"url":"not a URL"}}}');
    const result = await run();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('mcp.json: invalid HTTP(S) URL');
    expect(proxyDirectories()).toEqual([]);
    writeFileSync(join(home, '.pi/agent/mcp.json'), '{"mcpServers":{}}');
  }, 10000);

  test('preserves terminal input and handles Ctrl-C', async () => {
    writeFileSync(join(project, '.connect'), '');
    executable(join(bin, 'pi'), `#!/bin/bash\n[[ -t 0 && -t 1 ]] || exit 25\necho TTY_READY\nIFS= read -r input\necho "RECEIVED:$input"\nwhile :; do sleep 0.1; done\n`);
    const check = Bun.spawn(['/usr/bin/python3', resolve('test/tty_check.py'), binary, project], { env, stdout: 'pipe', stderr: 'pipe' });
    const [status, stderr] = await Promise.all([check.exited, new Response(check.stderr).text()]);
    expect({ status, stderr }).toEqual({ status: 0, stderr: '' });
    expect(proxyDirectories()).toEqual([]);
  }, 25000);

  test('SIGTERM stops the sandbox and proxy', async () => {
    writeFileSync(join(project, '.connect'), '');
    executable(join(bin, 'pi'), `#!/bin/bash\nprintf '%s' "$2" > '${project}/term-prompt-path'\ntouch '${project}/ready'\ntrap 'exit 0' TERM\nwhile :; do sleep 0.1; done\n`);
    const child = Bun.spawn([binary], { cwd: project, env, stdin: 'ignore', stdout: 'ignore', stderr: 'pipe' });
    let ready = false;
    for (let i = 0; i < 100; i++) {
      try { lstatSync(join(project, 'ready')); ready = true; break; } catch { await Bun.sleep(50); }
    }
    expect(ready).toBe(true);
    const [directory] = proxyDirectories();
    expect(lstatSync(join(runtime, directory)).mode & 0o777).toBe(0o700);
    expect(lstatSync(join(runtime, directory, 'proxy.sock')).mode & 0o777).toBe(0o600);
    child.kill('SIGTERM');
    expect(await child.exited).toBe(143);
    const promptPath = readFileSync(join(project, 'term-prompt-path'), 'utf8');
    expect(() => lstatSync(join(env.TMPDIR, basename(dirname(promptPath)), basename(promptPath)))).toThrow();
    const stderr = await new Response(child.stderr).text();
    expect(stderr).toBe('');
    expect(proxyDirectories()).toEqual([]);
  }, 15000);

  test('SIGKILL leaves no running proxy or sandbox', async () => {
    writeFileSync(join(project, '.connect'), '');
    executable(join(bin, 'pi'), `#!/bin/bash\necho $$ > '${project}/kill-pid'\ntouch '${project}/kill-ready'\nwhile :; do sleep 0.1; done\n`);
    const child = Bun.spawn([binary], { cwd: project, env, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
    try {
      let ready = false;
      for (let i = 0; i < 100; i++) {
        try { lstatSync(join(project, 'kill-ready')); ready = true; break; } catch { await Bun.sleep(50); }
      }
      expect(ready).toBe(true);
      const pid = Number(readFileSync(join(project, 'kill-pid'), 'utf8'));
      const [directory] = proxyDirectories();
      const socketPath = join(runtime, directory, 'proxy.sock');
      child.kill('SIGKILL');
      await child.exited;
      const connected = await new Promise<boolean>(resolve => {
        const socket = net.connect(socketPath);
        socket.setTimeout(1000, () => { socket.destroy(); resolve(false); });
        socket.once('connect', () => { socket.destroy(); resolve(true); });
        socket.once('error', () => resolve(false));
      });
      expect(connected).toBe(false);
      let stopped = false;
      for (let i = 0; i < 100; i++) {
        try {
          const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
          if (stat.slice(stat.lastIndexOf(') ') + 2).startsWith('Z ')) { stopped = true; break; }
        } catch { stopped = true; break; }
        await Bun.sleep(20);
      }
      expect(stopped).toBe(true);
      // SIGKILL cannot run cleanup, so the private socket directory can remain.
      rmSync(join(runtime, directory), { recursive: true, force: true });
    } finally {
      if (child.exitCode === null) { child.kill('SIGKILL'); await child.exited; }
    }
  }, 15000);
});
