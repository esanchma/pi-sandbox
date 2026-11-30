import { describe, expect, test } from "bun:test";
import { authority, hostname, parseMcpPolicy, parsePolicy, publicAddress, resolveHost, resolvePublic } from "../src/network/policy";

describe("policy", () => {
  test("parses exact hosts and ports, comments, IDNs and trailing dots", () => {
    expect([...parsePolicy("# comment\nEXAMPLE.com.:443\n bücher.example:80\n\n")]).toEqual([
      "example.com:443", "xn--bcher-kva.example:80",
    ]);
    expect(authority("example.com:00080")).toEqual({ host: "example.com", port: 80 });
  });
  test("parses explicit private rules with hostnames and IPv4/IPv6 addresses", () => {
    expect([...parsePolicy("private LOCALHOST.:080\nprivate 192.168.39.162:8443\nprivate [0:0:0:0:0:0:0:1]:1234\n")]).toEqual([
      "private localhost:80", "private 192.168.39.162:8443", "private [::1]:1234",
    ]);
  });
  test("rejects invalid rules and unmarked IP literals", () => {
    for (const rule of ["*.example.com:443", "example.com", "example.com:0", "example.com:65536", "example.com:443 # comment", "127.0.0.1:443", "[::1]:443", "private *.example.com:443", "private 127.0.0.1:0", "private localhost:443 # comment", "private private localhost:80", "user@example.com:443", "example.com:443/path"]) {
      expect(() => parsePolicy(rule)).toThrow(".connect:1");
    }
    for (const name of ["", "-a.com", "a..com", "a.com/", "127.0.0.1", "[::1]"]) {
      expect(() => hostname(name)).toThrow();
    }
  });
  test("loads and deduplicates MCP URL destinations, including literal IPs", () => {
    const config = JSON.stringify({ mcpServers: {
      remote: { url: "https://API.example.com/mcp" },
      another: { url: "http://127.0.0.1:19797/mcp/one" },
      same: { url: "http://127.0.0.1:19797/mcp/two" },
      ipv6: { url: "http://[::1]:8080/mcp" },
      localProcess: { command: "some-tool" },
    } });
    expect([...parseMcpPolicy(config)]).toEqual(["api.example.com:443", "127.0.0.1:19797", "[::1]:8080"]);
    expect(authority("[::1]:8080", true)).toEqual({ host: "::1", port: 8080 });
    for (const value of ["", "{", '{"mcpServers":[]}', '{"mcpServers":{"x":{"url":"ftp://example.com"}}}', '{"mcpServers":{"x":{"url":3}}}', '{"mcpServers":{"x":{"url":"http://example.com:0"}}}']) {
      expect(() => parseMcpPolicy(value)).toThrow();
    }
  });
  test("rejects private resolution unless explicitly allowed", async () => {
    await expect(resolvePublic("localhost")).rejects.toThrow("no permitted public address");
    await expect(resolveHost("127.0.0.1")).rejects.toThrow("address denied");
    expect(await resolveHost("127.0.0.1", true)).toEqual({ address: "127.0.0.1", family: 4 });
    expect(publicAddress((await resolveHost("localhost", true)).address)).toBe(false);
  });
  test("rejects non-public IPv4 and IPv6, including mapped addresses", () => {
    for (const address of ["0.0.0.0", "10.0.0.1", "100.64.0.1", "127.0.0.1", "169.254.1.1", "172.31.1.1", "192.168.1.1", "198.18.0.1", "224.0.0.1", "::1", "fc00::1", "fe80::1", "::ffff:8.8.8.8", "2001:db8::1", "2002::1", "not-an-ip"]) {
      expect(publicAddress(address)).toBe(false);
    }
    expect(publicAddress("8.8.8.8")).toBe(true);
    expect(publicAddress("2606:4700:4700::1111")).toBe(true);
  });
});
