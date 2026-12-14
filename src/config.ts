import { accessSync, chmodSync, constants, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';
import { tmpdir } from 'node:os';

function optionalRegularFile(path: string): boolean {
  let info;
  try { info = lstatSync(path); } catch (error: any) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
  if (!info.isFile() || info.isSymbolicLink()) {
    throw new Error(`The file must be a readable regular file, not a symlink: ${path}`);
  }
  accessSync(path, constants.R_OK);
  return true;
}

function copyPrivate(source: string, destination: string): void {
  copyFileSync(source, destination);
  chmodSync(destination, 0o600);
}

function absoluteEnv(name: string, fallback: string): string {
  const value = process.env[name] || fallback;
  if (!isAbsolute(value)) throw new Error(`${name} must be an absolute path.`);
  return value;
}

export function writablePaths(project: string, home: string): { paths: string[]; config: string | null } {
  const config = join(project, '.sandbox');
  if (!optionalRegularFile(config)) return { paths: [], config: null };
  const paths = readFileSync(config, 'utf8').split('\n').filter(line => line && !line.startsWith('#')).map(line => {
    let path = line;
    if (line === '~') path = home;
    else if (line.startsWith('~/')) path = join(home, line.slice(2));
    else if (!isAbsolute(line)) path = join(project, line);
    try {
      const resolved = realpathSync(path);
      const info = statSync(resolved);
      if (!info.isFile() && !info.isDirectory()) throw new Error('not a file or directory');
      return resolved;
    } catch {
      throw new Error(`Invalid .sandbox path (must be an existing file or directory): ${path}`);
    }
  });
  return { paths, config };
}

function optionalDirectory(path: string): string | null {
  try { lstatSync(path); } catch (error: any) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  try {
    const resolved = realpathSync(path);
    if (statSync(resolved).isDirectory()) return resolved;
  } catch { /* A dangling symlink is invalid, not an absent directory. */ }
  throw new Error(`The global policy directory must be an existing directory: ${path}`);
}

function snapshotMcp(source: string, destination: string): void {
  try { copyPrivate(source, destination); } catch (error: any) {
    if (error.code !== 'ENOENT') throw error;
    try { lstatSync(source); } catch (statError: any) {
      if (statError.code !== 'ENOENT') throw statError;
      writeFileSync(destination, '{"mcpServers":{}}\n', { mode: 0o600 });
      return;
    }
    throw error; // An existing dangling symlink is not a missing file.
  }
}

export function createWorkdir(): string {
  return mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'pi-sandbox.'));
}

export function prepare(project: string, home: string, workdir: string) {
  const writable = writablePaths(project, home);
  const configHome = absoluteEnv('XDG_CONFIG_HOME', join(home, '.config'));
  const stateHome = absoluteEnv('XDG_STATE_HOME', join(home, '.local/state'));
  const connect = join(project, '.connect');
  const connectSnapshot = join(workdir, '.connect');
  const hasConnect = optionalRegularFile(connect);
  if (hasConnect) copyPrivate(connect, connectSnapshot); else writeFileSync(connectSnapshot, '', { mode: 0o600 });

  const globalDir = join(configHome, 'pi-sandbox');
  const globalFile = join(globalDir, 'connect');
  const globalSnapshot = join(workdir, 'global-connect');
  const globalResolved = optionalDirectory(globalDir);
  const hasGlobal = optionalRegularFile(globalFile);
  if (hasGlobal) copyPrivate(globalFile, globalSnapshot);
  else writeFileSync(globalSnapshot, '', { mode: 0o600 });

  const mcp = join(home, '.pi/agent/mcp.json');
  const mcpSnapshot = join(workdir, 'mcp.json');
  snapshotMcp(mcp, mcpSnapshot);

  const stateDir = join(stateHome, 'pi-sandbox');
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const logDir = mkdtempSync(join(stateDir, 'session.'));
  const proxyLog = join(logDir, 'proxy.log');
  const socatLog = join(logDir, 'socat.log');
  writeFileSync(proxyLog, '', { mode: 0o600 });
  writeFileSync(socatLog, '', { mode: 0o600 });
  return { writable, connect, connectSnapshot, hasConnect, globalResolved, hasGlobal, globalSnapshot, mcpSnapshot, logDir, proxyLog, socatLog, promptFile: join(workdir, 'system-prompt.txt'), privateDir: `/tmp/${basename(workdir)}` };
}
