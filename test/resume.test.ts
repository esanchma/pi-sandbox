import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const pi = Bun.which('pi');

function fixture(): string {
  const root = mkdtempSync(join(homedir(), '.cache/pi-resume-test-'));
  for (const path of ['bin', 'project', 'home/.pi/agent', 'home/.cache', 'home/.npm', 'home/.local/share/kvstore', 'home/.local/share/session-rag', 'runtime']) {
    mkdirSync(join(root, path), { recursive: true, mode: 0o700 });
  }
  return root;
}

test('a Pi that does not load the extension cannot sign a resume report', async () => {
  const root = fixture();
  try {
    const pi = join(root, 'bin/pi');
    writeFileSync(pi, `#!/usr/bin/env python3
import base64, hashlib, os
body = 'pid=%d:time=1:argv=%s' % (os.getpid(), base64.b64encode(b'pi').decode())
mac = hashlib.sha256((body + ':' + os.environ['OSC7577_TOKEN']).encode()).hexdigest()
print('\\x1b]7577;' + body + ':mac=' + mac + '\\x1b\\\\')
`);
    chmodSync(pi, 0o755);
    const token = 'test-terminal-token';
    const env = { HOME: join(root, 'home'), PATH: `${join(root, 'bin')}:${process.env.PATH}`, XDG_CONFIG_HOME: join(root, 'config'), XDG_STATE_HOME: join(root, 'state'), XDG_RUNTIME_DIR: join(root, 'runtime'), OSC7577_TOKEN: token };
    const child = Bun.spawn([resolve('dist/pi-sandbox')], { cwd: join(root, 'project'), env, stdout: 'pipe', stderr: 'pipe' });
    const [status, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect({ status, stderr }).toEqual({ status: 0, stderr: '' });
    const match = /\x1b\]7577;([^\x1b]+):mac=([a-f0-9]{64})\x1b\\/.exec(stdout);
    expect(match).not.toBeNull();
    expect(match![2]).not.toBe(createHash('sha256').update(`${match![1]}:${token}`).digest('hex'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 20000);

test.skipIf(!pi)('resumes the selected Pi session inside a fresh sandbox', async () => {
  // /tmp is replaced inside the sandbox, so the fixture must live elsewhere.
  const root = fixture();
  try {
    const binary = resolve('dist/pi-sandbox');
    symlinkSync(pi!, join(root, 'bin/pi'));
    symlinkSync(binary, join(root, 'bin/pi-sandbox'));
    const child = Bun.spawn(['python3', resolve('test/resume_pty.py'), binary, root], { stdout: 'pipe', stderr: 'pipe' });
    const [status, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect({ status, stdout, stderr }).toEqual({ status: 0, stdout: 'OSC 7577 resume, session switch, shutdown and extension failure passed\n', stderr: '' });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 90000);
