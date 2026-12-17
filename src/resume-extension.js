// Pi maps this import to the same TUI classes it uses internally.
import { ProcessTerminal, formatProgramResume, formatProgramResumeClear } from '@earendil-works/pi-tui';
import { createHash, timingSafeEqual } from 'node:crypto';

export default function () {
  if (process.env.BUBBLEWRAP_SANDBOX !== '1' || !process.env.PI_SANDBOX_PROJECT_DIR) return;
  const token = process.env.PI_SANDBOX_OSC7577_TOKEN;
  const fake = process.env.PI_SANDBOX_OSC7577_FAKE;
  const prompt = process.env.PI_SANDBOX_OSC7577_PROMPT;
  const extension = process.env.PI_SANDBOX_OSC7577_EXTENSION;
  delete process.env.PI_SANDBOX_OSC7577_TOKEN;
  delete process.env.PI_SANDBOX_OSC7577_FAKE;
  delete process.env.PI_SANDBOX_OSC7577_PROMPT;
  delete process.env.PI_SANDBOX_OSC7577_EXTENSION;
  if (!token || !fake || !prompt || !extension) return;

  const write = ProcessTerminal.prototype.write;
  ProcessTerminal.prototype.write = function (data) {
    if (typeof data !== 'string' || !data.startsWith('\x1b]7577;')) return write.call(this, data);

    // Do not authenticate arbitrary terminal output. Only translate Pi's complete,
    // correctly signed report; leave unsupported formats unable to register a command.
    const match = /^\x1b\]7577;(pid=(\d+):time=(\d+):(.+)):mac=([0-9a-f]{64})\x1b\\$/.exec(data);
    if (!match || Number(match[2]) !== process.pid) return;
    const expected = createHash('sha256').update(`${match[1]}:${fake}`).digest();
    if (!timingSafeEqual(expected, Buffer.from(match[5], 'hex'))) return;
    const sender = { token, pid: process.pid, time: Number(match[3]) };
    let result = formatProgramResumeClear(sender);
    try {
      if (match[4] !== 'clear=1') {
        const fields = /^argv=([A-Za-z0-9+/=,]+)(?::cwd=([A-Za-z0-9+/=]+))?$/.exec(match[4]);
        if (!fields) throw new Error('unsupported report');
        const decode = (value) => {
          const bytes = Buffer.from(value, 'base64');
          if (bytes.toString('base64') !== value) throw new Error('invalid base64');
          return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        };
        const argv = fields[1].split(',').map(decode);
        if (argv[0] !== 'pi') throw new Error('unexpected executable');
        const removeFlag = (name, path) => {
          const index = argv.findIndex((arg, i) => name.includes(arg) && argv[i + 1] === path);
          if (index < 0) throw new Error('missing sandbox argument');
          argv.splice(index, 2);
        };
        removeFlag(['--append-system-prompt'], prompt);
        removeFlag(['-e', '--extension'], extension);
        argv[0] = 'pi-sandbox';
        result = formatProgramResume({ argv, cwd: fields[2] ? decode(fields[2]) : undefined }, sender) ?? result;
      }
    } catch {
      // A changed Pi format must clear any previous resume command, not weaken it.
    }
    return write.call(this, result);
  };
}
