import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { domainToASCII } from "node:url";

const blocked = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10],
  ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24],
  ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) blocked.addSubnet(address, prefix, "ipv4");
for (const [address, prefix] of [
  ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20],
] as const) blocked.addSubnet(address, prefix, "ipv6");

export function publicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !blocked.check(address, "ipv4");
  // Limit IPv6 to global unicast and reject special-purpose subnets.
  if (family === 6) {
    const first = Number.parseInt(address.split(":")[0] || "0", 16);
    return first >= 0x2000 && first <= 0x3fff && !blocked.check(address, "ipv6");
  }
  return false;
}

export function hostname(input: string): string {
  if (!input || input !== input.trim() || /[\s/:@[\]?#%\\]/.test(input)) throw new Error("invalid hostname");
  const name = domainToASCII(input.replace(/\.$/, "")).toLowerCase();
  const labels = name.split(".");
  if (!name || name.length > 253 || isIP(name) || /^\d+$/.test(labels.at(-1)!) ||
      labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
    throw new Error("invalid hostname");
  }
  return name;
}

export function networkHost(input: string): string {
  if (input.startsWith("[") && input.endsWith("]")) {
    const address = input.slice(1, -1);
    if (isIP(address) !== 6) throw new Error("invalid IP address");
    return new URL(`http://[${address}]/`).hostname.slice(1, -1);
  }
  if (isIP(input) === 4) return input;
  return hostname(input);
}

export function targetKey(host: string, port: number): string {
  const address = isIP(host) === 6 ? `[${host}]` : host;
  return `${address}:${port}`;
}

export function authority(input: string, allowIP = false): { host: string; port: number } {
  const match = /^(\[[^\]]+\]|[^:]+):(\d{1,5})$/.exec(input);
  if (!match) throw new Error("expected hostname:port");
  const port = Number(match[2]);
  if (port < 1 || port > 65535) throw new Error("invalid port");
  const host = networkHost(match[1]);
  if (!allowIP && isIP(host)) throw new Error("IP addresses are not permitted");
  return { host, port };
}

export function parsePolicy(text: string, source = ".connect"): Set<string> {
  const policy = new Set<string>();
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    try {
      const privateRule = line.startsWith("private ");
      const { host, port } = authority(privateRule ? line.slice(8) : line, privateRule);
      policy.add(`${privateRule ? "private " : ""}${targetKey(host, port)}`);
    } catch {
      throw new Error(`${source}:${index + 1}: expected an exact hostname:port or private host:port`);
    }
  }
  return policy;
}

function mcpTarget(value: unknown): string {
  if (typeof value !== "string") throw new Error();
  const url = new URL(value);
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error();
  const host = networkHost(url.hostname);
  const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
  if (port < 1 || port > 65535) throw new Error();
  return targetKey(host, port);
}

export function parseMcpPolicy(text: string): Set<string> {
  let config: any;
  try { config = JSON.parse(text); }
  catch { throw new Error("mcp.json: invalid JSON"); }
  if (!config || typeof config !== "object" || !config.mcpServers || typeof config.mcpServers !== "object" || Array.isArray(config.mcpServers)) {
    throw new Error("mcp.json: expected an mcpServers object");
  }
  const policy = new Set<string>();
  for (const [name, entry] of Object.entries(config.mcpServers)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error(`mcp.json: invalid server ${name}`);
    const value = (entry as { url?: unknown }).url;
    if (value == null) continue;
    try {
      policy.add(mcpTarget(value));
    } catch {
      throw new Error(`mcp.json: invalid HTTP(S) URL for server ${name}`);
    }
  }
  return policy;
}

export async function resolveHost(host: string, allowPrivate = false): Promise<{ address: string; family: number }> {
  const family = isIP(host);
  if (family) {
    if (!allowPrivate && !publicAddress(host)) throw new Error("address denied");
    return { address: host, family };
  }
  const results = await lookup(host, { all: true, verbatim: true });
  const result = results.find(item => allowPrivate || publicAddress(item.address));
  if (!result) throw new Error("no permitted public address");
  return result;
}

export function resolvePublic(host: string) {
  return resolveHost(host);
}
