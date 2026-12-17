import http, { type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import net, { type Socket } from "node:net";
import { networkHost, authority, resolveHost, targetKey } from "./policy";

const TIMEOUT = 30_000;
const MAX_HEADERS = 16 * 1024;
type Logger = (message: string) => void;

function cleanHeaders(headers: IncomingHttpHeaders): IncomingHttpHeaders {
  const result = { ...headers };
  const named = String(headers.connection ?? "").split(",").map(value => value.trim().toLowerCase());
  for (const name of ["connection", "proxy-connection", "proxy-authorization", "proxy-authenticate", "keep-alive", "te", "trailer", "transfer-encoding", "upgrade", ...named]) {
    delete result[name];
  }
  return result;
}

function errorResponse(response: ServerResponse, status: number, message: string) {
  if (response.headersSent) return response.destroy();
  response.writeHead(status, { "content-type": "text/plain", connection: "close" });
  response.end(`${message}\n`);
}

export function createProxy(policy: Set<string>, log: Logger, resolve = resolveWithTimeout, mcpPolicy = new Set<string>()) {
  const connections = new Set<Socket>();
  const upstreams = new Set<Socket>();
  const allowsPrivate = (target: string) => policy.has(`private ${target}`) || mcpPolicy.has(target);
  const allows = (target: string) => policy.has(target) || allowsPrivate(target);
  let pendingLookups = 0;
  async function resolveLimited(host: string, target: string) {
    if (pendingLookups >= 128) throw new Error("too many pending DNS lookups");
    pendingLookups++;
    try { return await resolve(host, allowsPrivate(target)); }
    finally { pendingLookups--; }
  }
  const server = http.createServer({ maxHeaderSize: MAX_HEADERS }, async (req, res) => {
    req.on("error", () => {});
    let url: URL;
    let host: string;
    let port: number;
    try {
      url = new URL(req.url ?? "");
      if (url.protocol !== "http:" || url.username || url.password || url.hash) throw new Error();
      host = networkHost(url.hostname);
      port = Number(url.port || 80);
    } catch {
      errorResponse(res, 400, "Expected an absolute HTTP URL");
      return;
    }
    const target = targetKey(host, port);
    if (!allows(target)) {
      log(`DENY HTTP ${target}`);
      errorResponse(res, 403, "Destination denied");
      return;
    }
    try {
      const resolved = await resolveLimited(host, target);
      if (req.destroyed || res.destroyed) return;
      log(`ALLOW HTTP ${target} ${resolved.address}`);
      const headers = cleanHeaders(req.headers);
      headers.host = url.host;
      const outgoing = http.request({
        host: resolved.address, family: resolved.family, port, method: req.method,
        path: `${url.pathname}${url.search}`, headers,
      }, upstream => {
        res.writeHead(upstream.statusCode ?? 502, cleanHeaders(upstream.headers));
        upstream.on("error", () => res.destroy());
        upstream.pipe(res);
      });
      outgoing.on("socket", socket => {
        upstreams.add(socket);
        socket.once("close", () => upstreams.delete(socket));
      });
      outgoing.setTimeout(TIMEOUT, () => outgoing.destroy(new Error("upstream timeout")));
      outgoing.on("error", error => {
        log(`ERROR HTTP ${target}: ${error.message}`);
        errorResponse(res, 502, "Upstream connection failed");
      });
      req.on("aborted", () => outgoing.destroy());
      res.on("close", () => { if (!res.writableFinished) outgoing.destroy(); });
      req.pipe(outgoing);
    } catch (error) {
      log(`ERROR HTTP ${target}: ${errorMessage(error)}`);
      errorResponse(res, 502, "Name resolution failed or address denied");
    }
  });

  server.on("connect", async (req, client, head) => {
    const socket = client as Socket;
    let target: string;
    let host: string;
    let port: number;
    try {
      ({ host, port } = authority(req.url ?? "", true));
      target = targetKey(host, port);
    } catch {
      rejectTunnel(socket, 400, "Bad Request");
      return;
    }
    if (!allows(target)) {
      log(`DENY CONNECT ${target}`);
      rejectTunnel(socket, 403, "Forbidden");
      return;
    }
    try {
      const resolved = await resolveLimited(host, target);
      if (socket.destroyed) return;
      const upstream = net.connect({ host: resolved.address, family: resolved.family, port });
      upstreams.add(upstream);
      upstream.once("close", () => upstreams.delete(upstream));
      upstream.setTimeout(TIMEOUT, () => upstream.destroy(new Error("upstream timeout")));
      let established = false;
      upstream.once("connect", () => {
        if (socket.destroyed) return upstream.destroy();
        established = true;
        log(`ALLOW CONNECT ${target} ${resolved.address}`);
        socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) upstream.write(head);
        socket.pipe(upstream);
        upstream.pipe(socket);
      });
      upstream.on("error", error => {
        log(`ERROR CONNECT ${target}: ${error.message}`);
        if (established) socket.destroy();
        else rejectTunnel(socket, 502, "Bad Gateway");
      });
      socket.once("close", () => upstream.destroy());
      upstream.once("close", () => { if (established) socket.destroy(); });
    } catch (error) {
      log(`ERROR CONNECT ${target}: ${errorMessage(error)}`);
      rejectTunnel(socket, 502, "Bad Gateway");
    }
  });
  server.on("upgrade", (_req, socket) => rejectTunnel(socket as Socket, 400, "Bad Request"));
  server.on("connection", socket => {
    connections.add(socket);
    socket.once("close", () => connections.delete(socket));
    socket.on("error", () => socket.destroy());
    socket.setTimeout(TIMEOUT, () => socket.destroy());
  });
  server.on("clientError", (_error, socket) => rejectTunnel(socket as Socket, 400, "Bad Request"));
  server.maxConnections = 128;
  server.maxHeadersCount = 100;
  server.headersTimeout = TIMEOUT;
  server.requestTimeout = TIMEOUT;
  return {
    server,
    close() {
      server.close();
      for (const socket of connections) socket.destroy();
      for (const socket of upstreams) socket.destroy();
    },
  };
}

function rejectTunnel(socket: Socket, status: number, message: string) {
  if (!socket.destroyed) socket.end(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function resolveWithTimeout(host: string, allowPrivate = false) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      resolveHost(host, allowPrivate),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("DNS timeout")), TIMEOUT); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
