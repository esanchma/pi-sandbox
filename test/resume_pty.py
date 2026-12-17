import base64
import fcntl
import hashlib
import json
import os
import pty
import re
import select
import signal
import struct
import sys
import termios
import time
from pathlib import Path

binary, root_arg = sys.argv[1:]
root = Path(root_arg)
project = root / 'project'
home = root / 'home'
agent = project / 'agent'
agent.mkdir(parents=True)
sessions = [project / 'session1.jsonl', project / 'session2.jsonl']
for i, session in enumerate(sessions):
    session.write_text(json.dumps({'type': 'session', 'version': 3, 'id': f'cccb2bf6-ef7b-4fc7-9646-7591e1ba162{i}', 'timestamp': '2026-01-01T00:00:00.000Z', 'cwd': str(project)}) + '\n' + json.dumps({'type': 'message', 'id': '12345678', 'parentId': None, 'timestamp': '2026-01-01T00:00:00.000Z', 'message': {'role': 'user', 'content': 'Test session', 'timestamp': 1767225600000}}) + '\n')

observer = project / 'observer.js'
observer.write_text("""
import { appendFileSync } from 'node:fs';
export default function (pi) {
  appendFileSync(process.env.PROBE_LOG, JSON.stringify({ argv: process.argv, leaked: Object.keys(process.env).filter(k => k.includes('OSC7577')) }) + '\\n');
  pi.registerCommand('probe-switch', { description: 'Switch test session', handler: async (_args, ctx) => { await ctx.switchSession(process.env.PROBE_SESSION); } });
}
""")
user_prompt = project / 'user prompt.txt'
user_prompt.write_text('Additional test instructions')
broken = project / 'broken.js'
broken.write_text("export default function () { throw new Error('intentional extension failure'); }\n")
log = project / 'observer.log'
pattern = re.compile(rb'\x1b\]7577;([^\x1b\x07]*)(?:\x1b\\|\x07)')


def run(args, token, action):
    env = {
        'HOME': str(home), 'PATH': str(root / 'bin') + ':' + os.environ['PATH'],
        'XDG_CONFIG_HOME': str(root / 'config'), 'XDG_STATE_HOME': str(root / 'state'), 'XDG_RUNTIME_DIR': str(root / 'runtime'),
        'TERM': 'xterm-256color', 'OSC7577_TOKEN': token, 'PI_SKIP_VERSION_CHECK': '1',
        'PROBE_LOG': str(log), 'PROBE_SESSION': str(sessions[1]),
    }
    pid, fd = pty.fork()
    if pid == 0:
        os.chdir(project)
        os.execvpe(args[0], args, env)
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', 35, 120, 0, 0))
    output = b''
    status = None
    stage = 0
    since = 0
    trusted = False
    try:
        deadline = time.monotonic() + 25
        while time.monotonic() < deadline:
            if select.select([fd], [], [], 0.05)[0]:
                try:
                    output += os.read(fd, 65536)
                except OSError:
                    pass
            matches = pattern.findall(output)
            if not trusted and b'Trust project folder?' in output:
                os.write(fd, b'\r')
                trusted = True
            if matches and stage == 0:
                stage = 1
                since = time.monotonic()
            if stage == 1 and time.monotonic() - since > 0.7:
                if action == 'switch':
                    os.write(fd, b'/probe-switch\r')
                    stage = 2
                elif action == 'exit':
                    os.write(fd, b'\x04')
                    stage = 3
            if stage == 2 and len(matches) >= 2:
                os.kill(pid, signal.SIGTERM)
                stage = 3
            done, status = os.waitpid(pid, os.WNOHANG)
            if done:
                break
        else:
            raise RuntimeError(f'Pi timed out, stage={stage}, reports={matches!r}: ' + repr(output[-2000:]))
        while select.select([fd], [], [], 0)[0]:
            try:
                chunk = os.read(fd, 65536)
            except OSError:
                break
            if not chunk:
                break
            output += chunk
    finally:
        if status is None:
            os.kill(pid, signal.SIGKILL)
            os.waitpid(pid, 0)
        os.close(fd)

    reports = []
    for match in pattern.findall(output):
        body, mac = match.decode().rsplit(':mac=', 1)
        fields = dict(pair.split('=', 1) for pair in body.split(':'))
        valid = hashlib.sha256((body + ':' + token).encode()).hexdigest() == mac
        argv = [base64.b64decode(x).decode() for x in fields['argv'].split(',')] if 'argv' in fields else None
        reports.append((valid, argv, fields.get('clear')))
    return os.waitstatus_to_exitcode(status), reports, output


initial = [binary, '--offline', '--agent-dir', str(agent), '--no-extensions', '--no-mcp', '--no-skills', '--no-context-files', '--session', str(sessions[0]), '-e', str(observer), '--append-system-prompt', str(user_prompt)]
status, reports, output = run(initial, 'terminal-token-one', 'switch')
assert status == 143 and len(reports) == 2, (status, reports, output[-2000:])
for valid, argv, clear in reports:
    assert valid and not clear and argv[0] == 'pi-sandbox'
    assert not any(arg.startswith('/tmp/pi-sandbox.') for arg in argv)
    assert str(observer) in argv and str(user_prompt) in argv
assert reports[0][1][reports[0][1].index('--session') + 1] == str(sessions[0])
resume = reports[1][1]
assert resume[resume.index('--session') + 1] == str(sessions[1])

status, reports, output = run(resume, 'terminal-token-two', 'exit')
assert status == 0 and len(reports) == 2, (status, reports, output[-2000:])
assert reports[0][0] and reports[0][1][0] == 'pi-sandbox'
assert reports[0][1][reports[0][1].index('--session') + 1] == str(sessions[1])
assert reports[1] == (True, None, '1')
observations = [json.loads(line) for line in log.read_text().splitlines()]
assert len(observations) >= 2 and all(not item['leaked'] for item in observations), observations
prompts = {item['argv'][item['argv'].index('--append-system-prompt') + 1] for item in observations}
assert len(prompts) == 2 and all(not Path(path).exists() for path in prompts), prompts

status, reports, output = run(initial + ['-e', str(broken)], 'terminal-token-three', 'failure')
assert status != 0 and not any(valid for valid, _, _ in reports), (status, reports)
assert b'intentional extension failure' in output

# Loading the extension directly in ordinary Pi must not change its reports.
extension = Path(binary).parent.parent / 'src/resume-extension.js'
plain = ['pi', '--offline', '--agent-dir', str(agent), '--no-extensions', '--no-mcp', '--no-skills', '--no-context-files', '--session', str(sessions[0]), '-e', str(extension)]
status, reports, output = run(plain, 'terminal-token-four', 'exit')
assert status == 0 and len(reports) == 2, (status, reports, output[-2000:])
assert reports[0][0] and reports[0][1][0] == 'pi' and reports[1] == (True, None, '1')
print('OSC 7577 resume, session switch, shutdown and extension failure passed')
