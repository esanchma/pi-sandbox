import { afterEach, beforeEach, expect, test } from 'bun:test';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepare, writablePaths } from '../src/config';

let root: string;
let home: string;
let project: string;
let work: string;
const oldConfig = process.env.XDG_CONFIG_HOME;
const oldState = process.env.XDG_STATE_HOME;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ps-config-'));
  home = join(root, 'home'); project = join(root, 'project'); work = join(root, 'work');
  for (const dir of [home, project, work]) mkdirSync(dir);
  process.env.XDG_CONFIG_HOME = join(root, 'config');
  process.env.XDG_STATE_HOME = join(root, 'state');
});
afterEach(() => {
  if (oldConfig === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = oldConfig;
  if (oldState === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = oldState;
  rmSync(root, { recursive: true, force: true });
});

test('missing optional policies become private empty snapshots', () => {
  const config = prepare(project, home, work);
  expect(config.hasConnect).toBe(false);
  expect(config.globalResolved).toBeNull();
  expect(readFileSync(config.connectSnapshot, 'utf8')).toBe('');
  expect(readFileSync(config.globalSnapshot, 'utf8')).toBe('');
  expect(readFileSync(config.mcpSnapshot, 'utf8')).toBe('{"mcpServers":{}}\n');
  for (const file of [config.connectSnapshot, config.globalSnapshot, config.mcpSnapshot]) {
    expect(lstatSync(file).mode & 0o777).toBe(0o600);
  }
});

test('copies existing snapshots with private permissions', () => {
  mkdirSync(join(home, '.pi/agent'), { recursive: true });
  mkdirSync(join(process.env.XDG_CONFIG_HOME!, 'pi-sandbox'), { recursive: true });
  writeFileSync(join(project, '.connect'), 'example.org:443\n', { mode: 0o644 });
  writeFileSync(join(process.env.XDG_CONFIG_HOME!, 'pi-sandbox/connect'), 'example.net:443\n', { mode: 0o644 });
  writeFileSync(join(home, '.pi/agent/mcp.json'), '{}', { mode: 0o644 });
  const config = prepare(project, home, work);
  expect(readFileSync(config.globalSnapshot, 'utf8')).toBe('example.net:443\n');
  for (const file of [config.connectSnapshot, config.globalSnapshot, config.mcpSnapshot]) {
    expect(lstatSync(file).mode & 0o777).toBe(0o600);
  }
});

test('expands and validates additional writable paths without splitting spaces', () => {
  mkdirSync(join(project, 'with spaces'));
  mkdirSync(join(home, 'home path'));
  writeFileSync(join(project, '.sandbox'), '# comment\nwith spaces\n~/home path\n~\n');
  expect(writablePaths(project, home).paths).toEqual([join(project, 'with spaces'), join(home, 'home path'), home]);
});

test('rejects dangling MCP and global-policy symlinks', () => {
  mkdirSync(join(home, '.pi/agent'), { recursive: true });
  symlinkSync(join(root, 'missing'), join(home, '.pi/agent/mcp.json'));
  expect(() => prepare(project, home, work)).toThrow();
  rmSync(join(home, '.pi/agent/mcp.json'));
  mkdirSync(process.env.XDG_CONFIG_HOME!, { recursive: true });
  symlinkSync(join(root, 'missing'), join(process.env.XDG_CONFIG_HOME!, 'pi-sandbox'));
  expect(() => prepare(project, home, work)).toThrow('global policy directory');
});
