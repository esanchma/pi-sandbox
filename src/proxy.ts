import { chmodSync, closeSync, lstatSync, mkdtempSync, openSync, readFileSync, rmSync, writeSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { prepare } from './config';
import { parseMcpPolicy, parsePolicy } from './network/policy';
import { createProxy } from './network/proxy';

type Proxy = {
  socket: string;
  directory: string;
  server: ReturnType<typeof createProxy>;
  logFd: number;
};

function closeServer(server: ReturnType<typeof createProxy>): Promise<void> {
  return new Promise(resolve => {
    server.server.once('close', resolve);
    server.close();
  });
}

export async function launchProxy(config: ReturnType<typeof prepare>): Promise<Proxy> {
  const policy = parsePolicy(readFileSync(config.connectSnapshot, 'utf8'));
  const globalSource = config.globalResolved ? join(config.globalResolved, 'connect') : 'global connect';
  for (const target of parsePolicy(readFileSync(config.globalSnapshot, 'utf8'), globalSource)) policy.add(target);
  const mcpPolicy = parseMcpPolicy(readFileSync(config.mcpSnapshot, 'utf8'));

  const runtime = process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.()}`;
  if (!isAbsolute(runtime)) throw new Error('XDG_RUNTIME_DIR must be an absolute path.');
  const stat = lstatSync(runtime);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
    throw new Error(`Runtime directory must be owned by the current user and private: ${runtime}`);
  }
  const directory = mkdtempSync(join(runtime, 'pi-sandbox.'));
  const socket = join(directory, 'proxy.sock');
  let logFd: number | undefined;
  let server: ReturnType<typeof createProxy> | undefined;
  try {
    logFd = openSync(config.proxyLog, 'a');
    const fd = logFd;
    const log = (message: string) => {
      try { writeSync(fd, `${new Date().toISOString()} ${message}\n`); }
      catch { /* Logging failures must not crash the proxy. */ }
    };
    server = createProxy(policy, log, undefined, mcpPolicy);
    const instance = server;
    await new Promise<void>((resolve, reject) => {
      instance.server.once('error', reject);
      instance.server.listen(socket, () => {
        instance.server.off('error', reject);
        resolve();
      });
    });
    server.server.on('error', error => log(`Server error: ${error.message}`));
    chmodSync(socket, 0o600);
    log(`Listening on ${socket}; loaded ${policy.size} project/global rule(s) and ${mcpPolicy.size} MCP destination(s)`);
    return { socket, directory, server, logFd };
  } catch (error) {
    if (server?.server.listening) await closeServer(server);
    if (logFd !== undefined) closeSync(logFd);
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

export async function stopProxy(proxy: Proxy | null): Promise<void> {
  if (!proxy) return;
  try {
    await closeServer(proxy.server);
  } finally {
    closeSync(proxy.logFd);
    rmSync(proxy.directory, { recursive: true, force: true });
  }
}
