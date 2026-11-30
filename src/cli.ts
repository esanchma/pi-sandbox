import { realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createWorkdir, prepare } from './config';
import { sandboxArgs, sandboxPrompt } from './sandbox';
import { launchProxy, stopProxy } from './proxy';

function command(name: string): string {
  const path = Bun.which(name);
  if (!path) throw new Error(`${name} is not available in PATH.`);
  return path;
}

async function main(): Promise<number> {
  let workdir = '';
  let proxy: Awaited<ReturnType<typeof launchProxy>> | null = null;
  let child: ReturnType<typeof Bun.spawn> | null = null;
  let signalStatus = 0;
  const onSignal = (status: number) => {
    if (signalStatus) return;
    signalStatus = status;
    if (child) { try { child.kill('SIGTERM'); } catch {} }
  };
  const onInt = () => onSignal(130);
  const onTerm = () => onSignal(143);
  process.on('SIGINT', onInt);
  process.on('SIGTERM', onTerm);
  try {
    const home = process.env.HOME;
    if (!home) throw new Error('HOME is not set.');
    const project = realpathSync(process.cwd());
    const commands = { pi: command('pi'), bwrap: command('bwrap'), socat: command('socat'), setpriv: command('setpriv') };
    workdir = createWorkdir();
    const config = prepare(project, home, workdir);
    writeFileSync(config.promptFile, sandboxPrompt(config), { mode: 0o600 });
    if (signalStatus) return signalStatus;

    proxy = await launchProxy(config);
    if (signalStatus) return signalStatus;

    console.log(`Entering sandbox for ${project}`);
    const env = { ...process.env };
    if (env.HERDR_ENV === '1') env.HERDR_AGENT = 'pi';
    else delete env.HERDR_AGENT;
    child = Bun.spawn(['env', '--default-signal=INT', '--default-signal=QUIT', commands.bwrap,
      ...sandboxArgs(project, home, config, proxy.socket, commands, process.argv.slice(2))],
    { env, stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' });
    if (signalStatus) { try { child.kill('SIGTERM'); } catch {} }
    const status = await child.exited;
    child = null;
    return signalStatus || status;
  } finally {
    if (child) {
      try { child.kill('SIGTERM'); } catch {}
      await child.exited;
    }
    await stopProxy(proxy);
    if (workdir) rmSync(workdir, { recursive: true, force: true });
    process.off('SIGINT', onInt);
    process.off('SIGTERM', onTerm);
  }
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
