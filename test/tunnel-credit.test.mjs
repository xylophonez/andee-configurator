import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { readTunnelPricing, describeTunnelPricing, tunnelPrice, tunnelRates, tunnelReviewKey } from "../src/tunnel-discovery.js";
import { buildConfig } from "../src/build-config.js";

const peer = "https://broker.example";
const router = {device: "tunnel@1.0", path:"request"};
const p4 = {device:"p4@1.0","pricing-device":"metering@1.0","ledger-device":"ao-payment@1.12"};
const base = {
  "on/request": {"1+link":"opaque","2+link":"opaque"}, "on/request/1":p4, "on/request/2":router,
  "on/response":p4, "ao-payment-deposit-address":{body:"A".repeat(43)},
  "ao-payment-token":{body:"0syT13r0s0tgPmIed95bJnuSqaD29HQNN8D3ElLSrsc"},
  "metering-rates":{"tunnel-seconds":100000,"request-bytes":1,"response-bytes":1},
  "p4-non-chargable-routes":[{template:"^/~tunnel@1[.]0/(status|call)"}],
};
const quote = (data) => readTunnelPricing(peer, {fetcher: async (url) => {
  const key = new URL(url).pathname.split("/info/")[1];
  return data[key] === undefined ? new Response(null,{status:404}) : Response.json(data[key]);
}});
test("uses both worker routes, worker count and rates in the review", async () => {
  const paid = await quote(base);
  assert.equal(paid.kind, "paid");
  assert.equal(describeTunnelPricing(paid,8), "Connection: 2.0736 AO per 30 days for 8 workers\nBandwidth: 0.000001 AO per MB");
  assert.equal(tunnelRates(paid).connection, "0.2592 AO per worker per 30 days");
  const timeOnly = {...paid, prices:["100000","0","0"]};
  assert.deepEqual(tunnelRates(timeOnly,8), {connection:"2.0736 AO per 30 days for 8 workers", bandwidth:"Free"});
  assert.equal(tunnelRates({...paid, prices:["0","2","1"]},8).bandwidth, "0.000002 AO per MB sent, 0.000001 AO per MB received");
  assert.deepEqual(tunnelRates({kind:"free",peer},8), {connection:"Free", bandwidth:"Free"});
  assert.match(describeTunnelPricing({kind:"unknown",peer},8), /^Rates unavailable/);
  assert.notEqual(tunnelReviewKey(paid,3),tunnelReviewKey(paid,8));
  assert.notEqual(tunnelReviewKey(paid,8),tunnelReviewKey({...paid,deposit:"B".repeat(43)},8));
  assert.equal((await quote({...base,"p4-non-chargable-routes":[{template:"^/~tunnel@1[.]0/"}]})).kind,"free");
  assert.equal((await quote({"on/request":router})).kind,"free");
  assert.equal((await quote({})).kind,"unknown");
  assert.equal((await quote({...base,"on/response":undefined})).kind,"unknown");
});
// A broker that takes `delayMs` to answer each request, on a mocked clock.
// Resolves with the quote and how long the read took.
async function slowQuote(data, delayMs) {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    let result;
    const fetcher = (url, { signal }) => new Promise((resolve, reject) => {
      const key = new URL(url).pathname.split("/info/")[1];
      const timer = setTimeout(() => resolve(data[key] === undefined ? new Response(null, { status: 404 }) : Response.json(data[key])), delayMs);
      signal.addEventListener("abort", () => { clearTimeout(timer); reject(new DOMException("aborted", "AbortError")); }, { once: true });
    });
    const read = readTunnelPricing(peer, { fetcher }).then((quote) => { result = quote; });
    let elapsed = 0;
    for (;;) {
      for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
      if (result) break;
      assert.ok(elapsed < 120000, "read never settled");
      mock.timers.tick(100);
      elapsed += 100;
    }
    await read;
    return { quote: result, elapsed };
  } finally {
    mock.timers.reset();
  }
}
test("reads the rates from a broker that takes 2 s to answer each request", async () => {
  const { quote: slow } = await slowQuote(base, 2000);
  assert.equal(slow.kind, "paid");
  assert.deepEqual(slow.prices, ["100000", "1", "1"]);
});
test("reads a broker in three rounds: hooks, linked entries, linked templates", async () => {
  const linked = {...base,
    "p4-non-chargable-routes": {"1+link": "opaque"},
    "p4-non-chargable-routes/1": {template: "ao:" + "T".repeat(43)},
    "p4-non-chargable-routes/1/template": {body: "^/~tunnel@1[.]0/(status|call)"},
  };
  const { quote: paid, elapsed } = await slowQuote(linked, 2000);
  assert.equal(paid.kind, "paid");
  assert.ok(elapsed <= 6000, `took ${elapsed} ms`);
});
test("a free broker's read cancels the paid settings it asked for early", async () => {
  const pending = new Set();
  const free = await readTunnelPricing(peer, { fetcher: (url, { signal }) => {
    const key = new URL(url).pathname.split("/info/")[1];
    if (key === "on/request") return Promise.resolve(Response.json(router));
    if (key === "on/response" || key.startsWith("ao-payment-")) return Promise.resolve(new Response(null, { status: 404 }));
    pending.add(key);
    return new Promise((_, reject) => signal.addEventListener("abort", () => { pending.delete(key); reject(Error("aborted")); }));
  } , timeoutMs: 60000 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(free.kind, "free");
  assert.deepEqual([...pending], [], "the read left these requests open");
});
test("gives up on a broker request that gets no answer within 9 s", async () => {
  assert.equal((await slowQuote(base, 9500)).quote.kind, "unknown");
});
test("exports exactly the reviewed tunnel and leaves standard configs alone", () => {
  const choices = {profile:"tunnel",tunnelPeer:peer};
  const plain = buildConfig(choices);
  assert.equal(plain["tunnel-paid-peers"],undefined);
  assert.deepEqual(buildConfig({...choices, reviewedTunnelPeer:peer}), {...plain, "tunnel-paid-peers":[peer]});
  assert.throws(() => buildConfig({...choices,reviewedTunnelPeer:"https://other.example"}),/Review/);
});

test("allows optional AO deposits on a free broker without paid worker consent", async () => {
  const free = await quote({
    "on/request": router,
    "ao-payment-deposit-address": base["ao-payment-deposit-address"],
    "ao-payment-token": base["ao-payment-token"],
    "ao-payment-ledger-path": {body: "/~node-process@1.0/ledger"},
  });
  assert.equal(free.kind, "free");
  assert.equal(free.deposit, base["ao-payment-deposit-address"].body);
  assert.equal(free.token, base["ao-payment-token"].body);
  assert.equal(tunnelReviewKey(free, 8), "");
});

test("tunnel-paid-peers is the connect hook's own peer string, also when the review had a trailing slash", () => {
  const plain = buildConfig({profile:"tunnel",tunnelPeer:"tunnel.example.com/"});
  const hook = plain.on.start.find((entry) => entry.device === "tunnel@1.0");
  assert.equal(hook.peer, "https://tunnel.example.com");
  const paid = buildConfig({profile:"tunnel",tunnelPeer:"tunnel.example.com/",reviewedTunnelPeer:"https://tunnel.example.com/"});
  assert.deepEqual(paid["tunnel-paid-peers"], [hook.peer]);
});

test("reads a live P4 tariff: linked hooks, hashpaths, signer exemptions and a PCRE route", async () => {
  const hp = {hashpath: "ao:" + "h".repeat(43)};
  const live = {
    "on/request": {"1": "ao:" + "a".repeat(43), "2": "ao:" + "b".repeat(43)},
    "on/request/1": {...p4, "ledger-path": "/~node-process@1.0/ledger", ...hp},
    "on/request/2": {...router, ...hp},
    "on/response": {...p4, "ledger-path": "/~node-process@1.0/ledger", ...hp},
    "ao-payment-deposit-address": base["ao-payment-deposit-address"],
    "ao-payment-token": base["ao-payment-token"],
    "metering-rates": {"tunnel-seconds": 55010, "request-bytes": 0, "response-bytes": 0, ...hp},
    "p4-non-chargable-routes": {"1": "ao:" + "c".repeat(43), "2": "ao:" + "d".repeat(43)},
    "p4-non-chargable-routes/1": {template: "ao:" + "e".repeat(43), ...hp},
    "p4-non-chargable-routes/1/template": {address: "E".repeat(42) + "A", path: "^(?i)(?=.*?~[^/]*tunnel)(?=.*?/(?:register|response)(?:[&~/]|$))", ...hp},
    "p4-non-chargable-routes/2": {template: "^(?i)(?!(?=.*?~[^/]*tunnel)(?=.*?/(?:register|response)(?:[&~/]|$)))", ...hp},
  };
  const q = await quote(live);
  assert.equal(q.kind, "paid");
  assert.deepEqual(q.prices, ["55010", "0", "0"]);
  assert.deepEqual(q.charged, [true, true]);
  assert.equal(describeTunnelPricing(q, 8), "Connection: 1.14068736 AO per 30 days for 8 workers\nBandwidth: Free");
  // A route this browser cannot compile still needs a review at the broker.
  assert.equal((await quote({...live, "p4-non-chargable-routes/2": {template: "(?<!"}})).kind, "unknown");
});

test("reads a tariff charged through ao-payment@1.13 and refuses ledgers before 1.12", async () => {
  const withLedger = (ledger) => {
    const hook = {...p4, "ledger-device": ledger};
    return {...base, "on/request/1": hook, "on/response": hook};
  };
  assert.equal((await quote(withLedger("ao-payment@1.13"))).kind, "paid");
  assert.equal((await quote(withLedger("ao-payment@1.11"))).kind, "unknown");
  assert.equal((await quote(withLedger("other-ledger@1.13"))).kind, "unknown");
});

test("a provider's price reads as one short label, with the full rates as detail", async () => {
  const paid = await quote(base);
  assert.deepEqual(tunnelPrice(paid, 8), {
    kind: "paid", label: "2.07 AO / 30 days",
    detail: "Connection: 2.0736 AO per 30 days for 8 workers\nBandwidth: 0.000001 AO per MB",
  });
  // Mystical's live tariff, 8 workers: the number Ben saw as 1.14068736 AO.
  assert.equal(tunnelPrice({...paid, prices:["55010","0","0"]}, 8).label, "1.14 AO / 30 days");
  assert.equal(tunnelPrice({...paid, prices:["0","2","1"]}, 8).label, "0.000002 AO / MB");
  assert.equal(tunnelPrice({...paid, charged:[false,true]}, 8).label, "0.000001 AO / MB");
  assert.deepEqual(tunnelPrice({kind:"free",peer}, 8), {kind:"free", label:"Free", detail:""});
  assert.equal(tunnelPrice({kind:"unknown",peer}, 8).label, "No rates");
  assert.equal(tunnelPrice(undefined, 8), undefined);
});
