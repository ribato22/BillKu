// Run after next build. Exercise the same standalone server as the Docker image.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";

const host = "127.0.0.1";
const serverFile = [".next/standalone/server.js", ".next/standalone/frontend/server.js"].find(existsSync);

async function listen(server) {
  server.listen(0, host);
  await once(server, "listening");
  return server.address().port;
}

async function fixture(t, health) {
  const probes = [], requests = [];
  const api = createServer(async (req, res) => {
    if (req.url === "/health") {
      probes.push({ method: req.method, authorization: req.headers.authorization, cookie: req.headers.cookie });
      return health(probes.length, res);
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push({ url: req.url, method: req.method, headers: req.headers, body, probes: probes.length });
    if (req.url === "/api/v1/expenses") {
      res.writeHead(201, { "Set-Cookie": ["a=ok; HttpOnly", "b=ok; HttpOnly"] }).end("saved");
    } else if (req.url === "/api/v1/error") res.writeHead(500).end("application error");
    else res.writeHead(401, { "Cache-Control": "private, no-store" }).end("unauthorized");
  });
  const apiPort = await listen(api);
  t.after(() => { api.closeAllConnections(); api.close(); });
  const reservation = createServer();
  const port = await listen(reservation);
  await new Promise(resolve => reservation.close(resolve));
  assert.ok(serverFile, "Run next build before testing API readiness");
  const web = spawn(process.execPath, [serverFile], {
    env: { ...process.env, HOSTNAME: host, PORT: String(port), NODE_ENV: "production",
      BACKEND_URL: "http://" + host + ":" + apiPort },
    stdio: "inherit", windowsHide: true,
  });
  t.after(async () => {
    if (web.exitCode === null && web.signalCode === null) {
      const done = once(web, "exit");
      web.kill();
      await done;
    }
  });
  const base = "http://" + host + ":" + port;
  for (let i = 0; i < 100; i++) {
    const ready = await fetch(base + "/login").catch(() => null);
    if (ready) {
      await ready.body?.cancel();
      assert.equal(ready.status, 200);
      assert.equal(probes.length, 0, "opening the login page should not wake the API");
      return { base, probes, requests };
    }
    if (web.exitCode !== null) break;
    await delay(100);
  }
  assert.fail("Standalone web server did not start");
}

test("one cold start gates parallel reads and a debit without replaying the user request", async t => {
  const { base, probes, requests } = await fixture(t, (attempt, res) => {
    if (attempt === 1) res.destroy();
    else if (attempt === 2) res.writeHead(503).end();
    else res.writeHead(200).end('{"status":"ok"}');
  });
  const path = "/api/v1/reports/dashboard?currencyCode=IDR";
  const headers = { authorization: "Bearer test", cookie: "session=test", "content-type": "application/json" };
  const body = JSON.stringify({ description: "Biaya bank", amount: 6500 });
  const [read, second, debit] = await Promise.all([
    fetch(base + path, { headers }),
    fetch(base + path),
    fetch(base + "/api/v1/expenses", { method: "POST", headers, body }),
  ]);
  assert.equal(read.status, 401);
  assert.equal(second.status, 401);
  assert.equal(debit.status, 201);
  assert.equal(await debit.text(), "saved");
  assert.match(read.headers.get("cache-control"), /no-store/);
  assert.equal(debit.headers.getSetCookie().length, 2);
  assert.equal(probes.length, 3);
  assert.ok(requests.every(request => request.probes === 3));
  for (const probe of probes) assert.deepEqual(probe, { method: "GET", authorization: undefined, cookie: undefined });
  assert.equal(requests.filter(r => r.url === path).length, 2);
  const posted = requests.filter(r => r.method === "POST");
  assert.equal(posted.length, 1);
  assert.equal(posted[0].body, body);
  assert.equal(posted[0].headers.authorization, headers.authorization);
  assert.equal(posted[0].headers.cookie, headers.cookie);
  const failed = await fetch(base + "/api/v1/error");
  assert.equal(failed.status, 500);
  assert.equal(await failed.text(), "application error");
  assert.equal(requests.length, 4);
  assert.equal(probes.length, 3, "warm reads reuse recent readiness");
});

test("an idle web process waits again after readiness expires without polling in the background", async t => {
  const { base, probes, requests } = await fixture(t, (attempt, res) => {
    if (attempt === 2) return; // Simulate a stalled listener on the second wake.
    res.writeHead(200).end('{"status":"ok"}');
  });
  const endpoint = base + "/api/v1/reports/dashboard";
  assert.equal((await fetch(endpoint)).status, 401);
  await delay(15500);
  assert.equal(probes.length, 1);
  assert.equal((await fetch(endpoint)).status, 401);
  assert.equal(probes.length, 3);
  assert.deepEqual(requests.map(r => r.probes), [1, 3]);
});

test("an unavailable API gets no write, reports temporary unavailability and can recover", async t => {
  let available = false;
  const { base, probes, requests } = await fixture(t, (_, res) => {
    if (available) res.writeHead(200).end('{"status":"ok"}');
    else res.writeHead(503).end();
  });
  const down = await fetch(base + "/api/v1/expenses", { method: "POST", body: "must not be sent",
    signal: AbortSignal.timeout(15000) });
  assert.equal(down.status, 503);
  assert.match(down.headers.get("cache-control"), /no-store/);
  assert.ok(Number(down.headers.get("retry-after")) > 0);
  assert.ok(probes.length > 1 && probes.length <= 12);
  assert.equal(requests.length, 0);
  available = true;
  const back = await fetch(base + "/api/v1/reports/dashboard");
  assert.equal(back.status, 401);
  assert.deepEqual(requests.map(r => r.method), ["GET"]);
});
