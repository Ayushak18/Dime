import { sockets, frames } from "../metrics/registry.ts";
import { log, failure } from "../lib/logger.ts";
import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { parse } from "cookie";
import { WebSocket, WebSocketServer } from "ws";
import { verifyAccessToken } from "../services/auth.service.ts";

type Quote = { symbol: string; price: number; updatedAt: Date };
type Client = { userId: string; symbols: Set<string>; alive: boolean; expiresAt: number };

const MAX_SYMBOLS = 100;
const MAX_BUFFER_BYTES = 256 * 1024;

function send(socket: WebSocket, message: { type: string; [key: string]: unknown }) {
  if (socket.readyState !== WebSocket.OPEN) return;
  if (socket.bufferedAmount > MAX_BUFFER_BYTES) {
    socket.terminate();
    return;
  }
  socket.send(JSON.stringify(message));
  frames.inc({ type: message.type });
}

function updateSubscriptions(socket: WebSocket, client: Client, text: string) {
  let message;
  try {
    message = JSON.parse(text);
  } catch {
    return send(socket, { type: "error", message: "Invalid JSON" });
  }

  const { type, symbols } = message ?? {};
  if (
    (type !== "subscribe" && type !== "unsubscribe") ||
    !Array.isArray(symbols) ||
    !symbols.length ||
    symbols.length > MAX_SYMBOLS ||
    !symbols.every((s) => typeof s === "string" && /^[A-Z0-9.-]{1,16}$/.test(s))
  ) {
    return send(socket, {
      type: "error",
      message: "Expected subscribe or unsubscribe with 1–100 uppercase symbols",
    });
  }

  const next = new Set(client.symbols);
  for (const symbol of symbols) {
    if (type === "subscribe") next.add(symbol);
    else next.delete(symbol);
  }
  if (next.size > MAX_SYMBOLS) {
    return send(socket, { type: "error", message: "Too many subscriptions" });
  }
  client.symbols = next;
  send(socket, { type: "subscriptions", symbols: [...next] });
}

export function attachPriceFeed(
  server: Server,
  path = "/api/v1/ws",
  allowedOrigin = process.env.WEB_ORIGIN ?? "http://localhost:3000",
) {
  const feed = new WebSocketServer({
    noServer: true,
    maxPayload: 4096,
    clientTracking: false,
  });
  const clients = new Map<WebSocket, Client>();

  function upgrade(request: IncomingMessage, socket: Duplex, head: Buffer) {
    const reject = (status: string) =>
      socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
    if (request.url !== path) return reject("404 Not Found");
    const { origin, cookie } = request.headers;
    if (origin !== undefined && origin !== allowedOrigin) {
      return reject("403 Forbidden");
    }

    let owner: string;
    let expiresAt: number;
    try {
      const { accessToken } = parse(cookie ?? "");
      if (!accessToken) return reject("401 Unauthorized");
      const { exp, userId } = verifyAccessToken(accessToken);
      if (!userId || !exp) return reject("401 Unauthorized");
      owner = userId;
      expiresAt = exp * 1000;
    } catch {
      return reject("401 Unauthorized");
    }

    feed.handleUpgrade(request, socket, head, (ws) => {
      const client: Client = { userId: owner, symbols: new Set(), alive: true, expiresAt };
      clients.set(ws, client);
      sockets.inc();
      log.debug({ connections: clients.size }, "ws.connected");
      ws.on("close", code => {
        if (clients.delete(ws)) sockets.dec();
        log.debug({ connections: clients.size, code }, "ws.closed");
      });
      ws.on("error", error => {
        log.warn(failure(error), "ws.failed");
        ws.terminate();
      });
      ws.on("pong", () => {
        client.alive = true;
      });
      ws.on("message", (data, binary) => {
        if (Date.now() >= expiresAt)
          return ws.close(4001, "Access token expired");
        if (binary) return ws.close(1003, "Text messages only");
        updateSubscriptions(ws, client, data.toString());
      });
    });
  }
  server.on("upgrade", upgrade);

  const heartbeat = setInterval(() => {
    for (const [ws, client] of clients) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      if (!client.alive) ws.terminate();
      else if (Date.now() >= client.expiresAt)
        ws.close(4001, "Access token expired");
      else {
        client.alive = false;
        ws.ping();
      }
    }
  }, 30_000);
  heartbeat.unref();

  return {
    notify(userId: string, id?: string) {
      for (const [ws, client] of clients) {
        if (client.userId !== userId) continue;
        if (Date.now() >= client.expiresAt) ws.close(4001, "Access token expired");
        else send(ws, { type: "notifications", id });
      }
    },
    publish(quotes: Quote[]) {
      for (const [ws, client] of clients) {
        if (Date.now() >= client.expiresAt) {
          ws.close(4001, "Access token expired");
          continue;
        }
        const data = quotes.filter((quote) => client.symbols.has(quote.symbol));
        if (data.length) send(ws, { type: "prices", data });
      }
    },
    reconnectClients() {
      for (const ws of clients.keys()) ws.close(1012, "Price feed restored");
    },
    close() {
      server.off("upgrade", upgrade);
      clearInterval(heartbeat);
      for (const ws of clients.keys()) ws.terminate();
      feed.close();
    },
  };
}
