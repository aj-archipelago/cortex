import net from "node:net";
import test from "ava";
import Redis from "ioredis";
import { createRedisClientOptions } from "../src/redis.js";

test("createRedisClientOptions configures bounded socket/command timeouts, keepAlive, and non-terminal reconnects", (t) => {
  const opts = createRedisClientOptions({});
  t.is(opts.connectTimeout, 10000);
  t.is(opts.keepAlive, 15000);
  t.is(opts.socketTimeout, 4000);
  t.is(opts.commandTimeout, 4000);
  t.is(opts.enableReadyCheck, true);
  t.is(opts.enableOfflineQueue, false);
  t.is(opts.maxRetriesPerRequest, 1);

  // Backoff grows and caps at 30s without permanently giving up after attempt 10.
  t.is(opts.retryStrategy(1), 200);
  t.is(opts.retryStrategy(2), 400);
  t.is(opts.retryStrategy(10), 30000);
  t.is(opts.retryStrategy(25), 30000);

  const custom = createRedisClientOptions({
    REDIS_CONNECT_TIMEOUT_MS: "5000",
    REDIS_KEEPALIVE_MS: "20000",
    REDIS_SOCKET_TIMEOUT_MS: "2500",
    REDIS_COMMAND_TIMEOUT_MS: "3000",
  });
  t.is(custom.connectTimeout, 5000);
  t.is(custom.keepAlive, 20000);
  t.is(custom.socketTimeout, 2500);
  t.is(custom.commandTimeout, 3000);
});

test("ioredis with createRedisClientOptions fails fast and destroys a wedged half-open socket", async (t) => {
  // Simulate a half-open TCP peer: accepts connection, responds to nothing.
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  const opts = createRedisClientOptions({
    REDIS_SOCKET_TIMEOUT_MS: "150",
    REDIS_COMMAND_TIMEOUT_MS: "150",
    REDIS_CONNECT_TIMEOUT_MS: "500",
  });
  // Disable ready check so the client enters "ready" immediately on TCP connect,
  // reproducing a previously-ready connection that subsequently goes silently blackhole.
  const redis = new Redis({
    host: "127.0.0.1",
    port,
    ...opts,
    enableReadyCheck: false,
    retryStrategy: () => null,
  });

  const errors = [];
  let closed = false;
  redis.on("error", (err) => errors.push(err.message));
  redis.on("close", () => {
    closed = true;
  });

  try {
    await new Promise((resolve, reject) => {
      redis.once("ready", resolve);
      redis.once("error", reject);
    });

    const startedAt = Date.now();
    await t.throwsAsync(() => redis.get("test:blackhole"), {
      message: /timed out|Socket timeout|Connection is closed/i,
    });
    const elapsedMs = Date.now() - startedAt;

    // Wait briefly for socketTimeout stream destruction to propagate.
    await new Promise((resolve) => setTimeout(resolve, 100));

    t.true(elapsedMs < 1500, `Expected fast failure (<1500ms), got ${elapsedMs}ms`);
    t.true(closed, "Expected half-open socket to be destroyed and closed");
    t.true(
      errors.some((msg) => /Socket timeout/i.test(msg)),
      `Expected Socket timeout error on destroyed stream, saw: ${JSON.stringify(errors)}`,
    );
  } finally {
    redis.disconnect(false);
    for (const s of sockets) s.destroy();
    await new Promise((resolve) => server.close(resolve));
  }
});
