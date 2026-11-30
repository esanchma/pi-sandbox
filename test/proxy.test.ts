import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProxy } from "../src/network/proxy";
import { parsePolicy } from "../src/network/policy";

const dir = mkdtempSync(join(tmpdir(), "bubble-proxy-test-"));
const path = join(dir, "proxy.sock");
const logs: string[] = [];
const upstream = http.createServer((req, res) => {
  res.end(JSON.stringify({ path: req.url, host: req.headers.host, secret: req.headers["proxy-authorization"], hop: req.headers["x-hop"] }));
});
const echo = net.createServer(socket => socket.pipe(socket));
let proxy: ReturnType<typeof createProxy>;
let httpPort: number;
let echoPort: number;

function listen(server: net.Server, port = 0): Promise<void> {
  return new Promise(resolve => server.listen(port, "127.0.0.1", resolve));
}
function exchange(request: string, socketPath = path): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(socketPath, () => socket.write(request));
    let response = "";
    socket.setTimeout(3000, () => socket.destroy(new Error("timeout")));
    socket.on("data", chunk => { response += chunk.toString(); });
    socket.on("end", () => resolve(response));
    socket.on("error", reject);
  });
}

beforeAll(async () => {
  await listen(upstream);
  await listen(echo);
  httpPort = (upstream.address() as net.AddressInfo).port;
  echoPort = (echo.address() as net.AddressInfo).port;
  // The resolver is injected only to exercise the proxy against local test servers.
  proxy = createProxy(new Set([`allowed.test:${httpPort}`, `allowed.test:${echoPort}`]), message => logs.push(message), async () => ({ address: "127.0.0.1", family: 4 }));
  await new Promise<void>(resolve => proxy.server.listen(path, resolve));
});
afterAll(() => { proxy.close(); upstream.close(); echo.close(); rmSync(dir, { recursive: true, force: true }); });

describe("proxy", () => {
  test("forwards absolute HTTP requests, pins the destination and strips hop headers", async () => {
    const result = await exchange(`GET http://allowed.test:${httpPort}/hello?q=1 HTTP/1.1\r\nHost: forged.test\r\nProxy-Authorization: secret\r\nConnection: close, X-Hop\r\nX-Hop: remove-me\r\n\r\n`);
    expect(result).toContain("200 OK");
    expect(result).toContain(`\"path\":\"/hello?q=1\"`);
    expect(result).toContain(`\"host\":\"allowed.test:${httpPort}\"`);
    expect(result).not.toContain("secret");
    expect(result).not.toContain("remove-me");
  });
  test("denies other hosts, ports and malformed targets", async () => {
    expect(await exchange(`GET http://denied.test:${httpPort}/ HTTP/1.1\r\nHost: denied.test\r\nConnection: close\r\n\r\n`)).toContain("403 Forbidden");
    expect(await exchange(`CONNECT allowed.test:1 HTTP/1.1\r\nHost: allowed.test\r\n\r\n`)).toContain("403 Forbidden");
    expect(await exchange("GET /relative HTTP/1.1\r\nHost: allowed.test\r\nConnection: close\r\n\r\n")).toContain("400 Bad Request");
    expect(await exchange("CONNECT 127.0.0.1:443 HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n")).toContain("403 Forbidden");
    expect(logs.some(line => line.startsWith("DENY"))).toBe(true);
  });
  test("private rules authorize only the exact target for HTTP and CONNECT", async () => {
    const socketPath = join(dir, "private.sock");
    const rules = parsePolicy(`localhost:${httpPort}\nprivate 127.0.0.1:${httpPort}\nprivate 127.0.0.1:${echoPort}\n`);
    const privateProxy = createProxy(rules, () => {});
    await new Promise<void>(resolve => privateProxy.server.listen(socketPath, resolve));
    try {
      expect(await exchange(`GET http://127.0.0.1:${httpPort}/private HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`, socketPath)).toContain('"path":"/private"');
      expect(await exchange(`GET http://localhost:${httpPort}/ HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`, socketPath)).toContain("502 Bad Gateway");
      expect(await exchange("CONNECT 127.0.0.1:1 HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n", socketPath)).toContain("403 Forbidden");
      const result = await new Promise<string>((resolve, reject) => {
        const socket = net.connect(socketPath, () => socket.write(`CONNECT 127.0.0.1:${echoPort} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\nhello`));
        let response = "";
        socket.setTimeout(3000, () => socket.destroy(new Error("timeout")));
        socket.on("data", chunk => {
          response += chunk.toString();
          if (response.includes("hello")) { socket.destroy(); resolve(response); }
        });
        socket.on("error", reject);
      });
      expect(result).toContain("200 Connection Established");
      expect(result).toEndWith("hello");
    } finally {
      privateProxy.close();
    }
  });
  test("private hostname rules pass the private-address exception only for that target", async () => {
    const socketPath = join(dir, "host-rule.sock");
    const calls: Array<[string, boolean | undefined]> = [];
    const rules = parsePolicy(`private internal.test:${httpPort}\npublic.test:${httpPort}\n`);
    const hostProxy = createProxy(rules, () => {}, async (host, allowPrivate) => {
      calls.push([host, allowPrivate]);
      if (!allowPrivate) throw new Error("address denied");
      return { address: "127.0.0.1", family: 4 };
    });
    await new Promise<void>(resolve => hostProxy.server.listen(socketPath, resolve));
    try {
      expect(await exchange(`GET http://internal.test:${httpPort}/ HTTP/1.1\r\nHost: internal.test\r\nConnection: close\r\n\r\n`, socketPath)).toContain("200 OK");
      expect(await exchange(`GET http://public.test:${httpPort}/ HTTP/1.1\r\nHost: public.test\r\nConnection: close\r\n\r\n`, socketPath)).toContain("502 Bad Gateway");
      expect(await exchange(`GET http://internal.test:1/ HTTP/1.1\r\nHost: internal.test\r\nConnection: close\r\n\r\n`, socketPath)).toContain("403 Forbidden");
      expect(calls).toEqual([["internal.test", true], ["public.test", false]]);
    } finally {
      hostProxy.close();
    }
  });
  test("tunnels CONNECT and preserves data sent with the headers", async () => {
    const result = await new Promise<string>((resolve, reject) => {
      const socket = net.connect(path, () => socket.write(`CONNECT allowed.test:${echoPort} HTTP/1.1\r\nHost: allowed.test\r\n\r\nhello`));
      let response = "";
      socket.setTimeout(3000, () => socket.destroy(new Error("timeout")));
      socket.on("data", chunk => {
        response += chunk.toString();
        if (response.includes("hello")) { socket.destroy(); resolve(response); }
      });
      socket.on("error", reject);
    });
    expect(result).toContain("200 Connection Established");
    expect(result).toEndWith("hello");
  });
});
