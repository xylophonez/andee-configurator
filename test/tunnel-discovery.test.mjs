import test from "node:test";
import assert from "node:assert/strict";
import {
  discoverTunnels,
  locationRecords,
  probeTunnel,
  asTunnelEntry,
  readMeteredPricing,
  readTunnelPricing,
} from "../src/tunnel-discovery.js";

/** Stand in for the network. Routes by substring so a test only has to
 *  describe the endpoints it cares about; anything unlisted 404s, which is
 *  what an unrelated node looks like. */
function stubFetch(routes) {
  return async (url, init) => {
    const target = String(url);
    for (const [needle, reply] of Object.entries(routes)) {
      if (!target.includes(needle)) continue;
      const value = typeof reply === "function" ? reply(target, init) : reply;
      if (value === "throw") throw new TypeError("fetch failed");
      return {
        ok: true,
        status: 200,
        json: async () => value,
        text: async () => (typeof value === "string" ? value : JSON.stringify(value)),
      };
    }
    return { ok: false, status: 404, json: async () => null, text: async () => "" };
  };
}

function graphqlReply(records) {
  const edges = (schema) => records
    .filter((record) => (record.schema ?? "legacy") === schema)
    .map((record) => {
      const current = schema === "current";
      return {
        node: {
          id: record.id ?? "tx",
          owner: { address: record.address ?? `addr:${record.url.replace(/\/+$/, "")}` },
          block: { timestamp: record.published ?? Math.floor(Date.now() / 1000) },
          tags: [
            { name: current ? "type" : "Type", value: current ? "location" : "Scheduler-Location" },
            { name: current ? "url" : "Url", value: record.url },
            { name: current ? "time-to-live" : "Time-To-Live", value: String(record.ttl ?? 3600000) },
            ...(record.nonce === undefined ? [] : [{ name: current ? "nonce" : "Nonce", value: String(record.nonce) }]),
          ],
        },
      };
    });
  return {
    data: {
      legacy: { pageInfo: { hasNextPage: false }, edges: edges("legacy") },
      current: { pageInfo: { hasNextPage: false }, edges: edges("current") },
    },
  };
}

const realFetch = globalThis.fetch;
const routerHook = { device: "tunnel@1.0", path: "request", status: 200 };
function withFetch(routes, run) {
  globalThis.fetch = stubFetch(routes);
  return run().finally(() => { globalThis.fetch = realFetch; });
}

test("location records are deduplicated by url", async () => {
  await withFetch(
    { "/graphql": graphqlReply([
        { url: "https://a.example.com" },
        { url: "https://a.example.com/" },
        { url: "https://b.example.com" },
      ]) },
    async () => {
      const records = await locationRecords({});
      assert.deepEqual(records.map((r) => r.url), ["https://a.example.com", "https://b.example.com"]);
    },
  );
});

test("the location query applies its limit to both schemas", async () => {
  const queries = [];
  await withFetch(
    { "/graphql": (_url, init) => {
        const { query } = JSON.parse(init.body);
        queries.push(query);
        assert.doesNotMatch(query, /%LIMIT%/);
        assert.equal([...query.matchAll(/first: 7/g)].length, 1);
        return graphqlReply([]);
      } },
    async () => assert.deepEqual(await locationRecords({ limit: 7 }), []),
  );
  // Each schema is its own request, so a slow index cannot hold up the other.
  assert.deepEqual(queries.map((query) => /\{ (\w+):/.exec(query)[1]).sort(), ["current", "legacy"]);
});

test("location crawl follows cursors and stops at the page bound", async () => {
  let calls = 0;
  const edge = (id, cursor) => ({ cursor, node: {
    id, owner: { address: id }, block: { timestamp: Math.floor(Date.now() / 1000) },
    tags: [{ name: "type", value: "location" }, { name: "url", value: `https://${id}.example.com` }],
  } });
  await withFetch({ "/graphql": (_url, init) => {
    calls++;
    const { query } = JSON.parse(init.body);
    if (query.includes("legacy:")) {
      assert.doesNotMatch(query, /after:/);
      return { data: { legacy: { pageInfo: { hasNextPage: false }, edges: [] } } };
    }
    if (!query.includes("after:")) return { data: {
      current: { pageInfo: { hasNextPage: true }, edges: [edge("one", "next-page")] },
    } };
    assert.match(query, /after: "next-page"/);
    return { data: { current: {
      pageInfo: { hasNextPage: false }, edges: [edge("two", "page-three")],
    } } };
  } }, async () => {
    const records = await locationRecords({ limit: 1, maxPages: 2 });
    assert.deepEqual(records.map((record) => record.address).sort(), ["one", "two"]);
    assert.equal(records.truncated, false);
    assert.equal(calls, 3);
  });
});

test("an incomplete crawl reports truncation instead of implying a full market", async () => {
  await withFetch({ "/graphql": { data: {
    legacy: { pageInfo: { hasNextPage: true }, edges: [{ cursor: "more", node: {
      id: "one", owner: { address: "one" }, block: { timestamp: 1 }, tags: []
    } }] },
    current: { pageInfo: { hasNextPage: false }, edges: [] },
  } } }, async () => {
    const records = await locationRecords({ maxPages: 1 });
    assert.equal(records.truncated, true);
  });
});

// arweave.net answers the legacy index in anything from 2 to 17 s, against a
// 15 s page deadline, while location@1.0 answers in one to four.
test("a legacy index slower than the page deadline does not hide location@1.0 records", async () => {
  globalThis.fetch = async (_url, init) => {
    const { query } = JSON.parse(init.body);
    if (query.includes("legacy:")) {
      return new Promise((_resolve, reject) => init.signal.addEventListener("abort",
        () => reject(new DOMException("This operation was aborted", "AbortError"))));
    }
    return Response.json(graphqlReply([{ schema: "current", url: "https://tunnel.example.com" }]));
  };
  try {
    const records = await locationRecords({ timeoutMs: 50 });
    assert.deepEqual(records.map((record) => record.url), ["https://tunnel.example.com"]);
    assert.equal(records.truncated, true);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a page that fails after the first keeps the pages before it", async () => {
  const edge = { cursor: "next-page", node: {
    id: "one", owner: { address: "one" }, block: { timestamp: Math.floor(Date.now() / 1000) },
    tags: [{ name: "type", value: "location" }, { name: "url", value: "https://one.example.com" }],
  } };
  await withFetch({ "/graphql": (_url, init) => {
    const { query } = JSON.parse(init.body);
    if (query.includes("legacy:")) return { data: { legacy: { pageInfo: { hasNextPage: false }, edges: [] } } };
    if (query.includes("after:")) return "throw";
    return { data: { current: { pageInfo: { hasNextPage: true }, edges: [edge] } } };
  } }, async () => {
    const records = await locationRecords({});
    assert.deepEqual(records.map((record) => record.address), ["one"]);
    assert.equal(records.truncated, true);
  });
});

test("a registry failure is not reported as an empty registry", async () => {
  await withFetch({ "/graphql": "throw" }, async () => {
    await assert.rejects(locationRecords({}), /registry query failed/);
  });
});

test("current location records supersede legacy records for the same url", async () => {
  await withFetch(
    { "/graphql": graphqlReply([
        { url: "https://a.example.com", id: "legacy", published: 1000 },
        { url: "https://a.example.com/", id: "current", published: 2000, schema: "current" },
        { url: "https://b.example.com", id: "other", schema: "current" },
      ]) },
    async () => {
      const records = await locationRecords({});
      assert.deepEqual(records.map((r) => r.url), ["https://b.example.com", "https://a.example.com"]);
      assert.equal(records.find((record) => record.url === "https://a.example.com").record, "current");
    },
  );
});

test("records without an http(s) url are discarded", async () => {
  await withFetch(
    { "/graphql": graphqlReply([
        { url: "ao-su:9000" },
        { url: "" },
        { url: "https://good.example.com" },
      ]) },
    async () => {
      const records = await locationRecords({});
      assert.deepEqual(records.map((r) => r.url), ["https://good.example.com"]);
    },
  );
});

test("a node that does not answer the tunnel status is not a router", async () => {
  await withFetch(
    {},
    async () => {
      assert.equal(await probeTunnel("https://not-a-tunnel.example.com"), null);
    },
  );
});

test("a tunneled phone with its own client pool is not listed as a provider", async () => {
  await withFetch(
    {
      "/graphql": graphqlReply([{ url: "https://phone.smoke.solutions", address: "PHONE" }]),
      "/~tunnel@1.0/status": {
        "open-registrations": 0, "open-client-pools": 1, "open-client-workers": 8, status: 200,
      },
      "/~meta@1.0/info/on/request": { "1+link": "client-hook", status: 200 },
      "/~meta@1.0/info/address": "PHONE",
    },
    async () => {
      const result = await discoverTunnels({});
      assert.equal(result.candidates, 1);
      assert.deepEqual(result.tunnels, []);
    },
  );
});

test("a provider's numbered request-hook links are materialized on the same node", async () => {
  await withFetch(
    {
      "/~tunnel@1.0/status": { "open-registrations": 1, status: 200 },
      "/~meta@1.0/info/on/request/1": { device: "manifest@1.0", status: 200 },
      "/~meta@1.0/info/on/request/2": routerHook,
      "/~meta@1.0/info/on/request": {
        "1+link": "opaque-first-hook", "2+link": "opaque-tunnel-hook", status: 200,
      },
    },
    async () => {
      const probe = await probeTunnel("https://linked-router.example.com");
      assert.equal(probe.peer, "https://linked-router.example.com");
      assert.equal(probe.registrations, 1);
    },
  );
});

test("a numbered client hook does not make a tunneled phone a provider", async () => {
  await withFetch(
    {
      "/~tunnel@1.0/status": {
        "open-registrations": 0, "open-client-pools": 1, status: 200,
      },
      "/~meta@1.0/info/on/request/1": { device: "tunnel@1.0", path: "connect", status: 200 },
      "/~meta@1.0/info/on/request": { "1+link": "opaque-client-hook", status: 200 },
    },
    async () => assert.equal(await probeTunnel("https://linked-client.example.com"), null),
  );
});

test("a new router with no registrations keeps its listing when its request hook is present", async () => {
  await withFetch(
    {
      "/~tunnel@1.0/status": { "open-registrations": 0, status: 200 },
      "/~meta@1.0/info/on/request": [
        { device: "manifest@1.0" }, routerHook,
      ],
    },
    async () => {
      const probe = await probeTunnel("https://new-router.example.com");
      assert.equal(probe.registrations, 0);
      assert.equal(probe.peer, "https://new-router.example.com");
    },
  );
});

test("a status response without a tunnel request hook is not provider evidence", async () => {
  await withFetch(
    {
      "/~tunnel@1.0/status": { "open-registrations": 99, status: 200 },
      "/~meta@1.0/info/on/request": { device: "manifest@1.0", status: 200 },
    },
    async () => assert.equal(await probeTunnel("https://not-a-router.example.com"), null),
  );
});

test("a router reports its live pin and registration count, and no price", async () => {
  await withFetch(
    {
      "/~tunnel@1.0/status": { "open-registrations": 16, status: 200 },
      "/~meta@1.0/info/on/request": routerHook,
      "/~meta@1.0/info/trusted-devices/tunnel%401.0": "PINPINPIN\n",
    },
    async () => {
      const probe = await probeTunnel("https://router.example.com/");
      assert.equal(probe.peer, "https://router.example.com");
      assert.equal(probe.impl, "PINPINPIN");
      assert.equal(probe.registrations, 16);
      assert.ok(!("free" in probe) && !("rates" in probe), "tunnels carry no price");
    },
  );
});

test("an unreadable pin is reported as unknown, not guessed", async () => {
  await withFetch(
    {
      "/~tunnel@1.0/status": { "open-registrations": 1, status: 200 },
      "/~meta@1.0/info/on/request": routerHook,
      // Device names contain `@`, which a node renders into an illegal HTTP
      // header name; strict clients reject the whole response.
      "/~meta@1.0/info/trusted-devices": "throw",
    },
    async () => {
      const probe = await probeTunnel("https://noping.example.com");
      assert.equal(probe.impl, null);
      assert.doesNotMatch(asTunnelEntry(probe).note, /implementation pin unavailable/);
    },
  );
});

test("a discovered router is shaped like a built-in one", () => {
  const entry = asTunnelEntry({
    peer: "https://x.example.com", impl: "PIN", registrations: 1,
  });
  for (const key of ["id", "name", "peer", "impl", "registrations", "note"]) {
    assert.ok(key in entry, `missing ${key}`);
  }
  assert.equal(entry.name, "x.example.com");
  assert.equal(entry.discovered, true);
  assert.equal(entry.registrations, 1);
  assert.ok(!("free" in entry), "tunnels carry no price");
  assert.doesNotMatch(entry.note, /price|payment/);
  // No measurement runs, so none is listed as a failed check; verified stays false.
  assert.equal(entry.note, "");
  assert.equal(entry.verified, false);
  const stale = asTunnelEntry({ peer: "https://y.example.com", identityMatch: false, expired: true });
  assert.equal(stale.note, "record signed by another address, record expired");
});

test("hosts nobody else can reach are discarded", async () => {
  const junk = [
    "http://localhost:8734", "http://127.0.0.1:9000", "http://10.1.2.3:8734",
    "http://192.168.1.185:8734", "http://172.20.0.5:8734", "http://169.254.1.1:8734",
    "http://ao-su:9000", "https://box.local:8734", "https://100.64.1.2",
    "https://user:pass@public.example.com", "http://[fd00::1]",
    "https://hyperbeam-test-ignore.com", "https://HyperBEAM-Test-Ignore.com/",
    "https://public.example.com:0", "https://abc123.example", "https://x.invalid", "https://t.test",
  ];
  await withFetch(
    { "/graphql": graphqlReply([...junk.map((url) => ({ url })), { url: "https://real.example.com" }]) },
    async () => {
      const records = await locationRecords({});
      assert.deepEqual(records.map((r) => r.url), ["https://real.example.com"]);
    },
  );
});

test("a republished record supersedes the node's older one", async () => {
  await withFetch(
    { "/graphql": graphqlReply([
        { url: "https://a.example.com", id: "old", published: 1000 },
        { url: "https://a.example.com", id: "new", published: 2000 },
      ]) },
    async () => {
      const records = await locationRecords({});
      assert.equal(records.length, 1);
      assert.equal(records[0].record, "new");
    },
  );
});

test("a higher nonce wins even when GraphQL timestamps arrive out of order", async () => {
  await withFetch({ "/graphql": graphqlReply([
    { url: "https://new.example.com", address: "NODE", id: "new", nonce: 9, published: 1000 },
    { url: "https://old.example.com", address: "NODE", id: "old", nonce: 8, published: 2000 },
  ]) }, async () => {
    const records = await locationRecords({});
    assert.equal(records.length, 1);
    assert.equal(records[0].url, "https://new.example.com");
  });
});

test("a lapsed record is flagged, not dropped", async () => {
  // Almost every record in the live registry has lapsed while its URL still
  // serves, so expiry must not be a filter or discovery returns nothing.
  await withFetch(
    { "/graphql": graphqlReply([{ url: "https://old.example.com", published: 1000, ttl: 3600000 }]) },
    async () => {
      const records = await locationRecords({});
      assert.equal(records.length, 1);
      assert.equal(records[0].expired, true);
    },
  );
});

test("matching the signer proves no measurement verdict", async () => {
  await withFetch(
    {
      "/graphql": graphqlReply([{ url: "https://honest.example.com", address: "NODEADDR" }]),
      "/~tunnel@1.0/status": { "open-registrations": 2, status: 200 },
      "/~meta@1.0/info/on/request": routerHook,
      "/~meta@1.0/info/address": "NODEADDR",
    },
    async () => {
      const { tunnels, identityMismatches } = await discoverTunnels({});
      assert.equal(tunnels.length, 1);
      assert.equal(tunnels[0].identityMatch, true);
      assert.equal(tunnels[0].measurementVerified, false);
      assert.equal(identityMismatches, 0);
    },
  );
});

test("a record claiming someone else's node is marked unverified", async () => {
  // The impersonation case: a throwaway node booted from a production image
  // publishes "I am at <the production URL>". The URL answers -- it is a real
  // tunnel -- but the signer is not the node serving it.
  await withFetch(
    {
      "/graphql": graphqlReply([{ url: "https://real-tunnel.example.com", address: "IMPOSTOR" }]),
      "/~tunnel@1.0/status": { "open-registrations": 9, status: 200 },
      "/~meta@1.0/info/on/request": routerHook,
      "/~meta@1.0/info/address": "THE-REAL-NODE",
    },
    async () => {
      const { tunnels, identityMismatches } = await discoverTunnels({});
      assert.equal(tunnels[0].identityMatch, false);
      assert.equal(tunnels[0].claimedBy, "IMPOSTOR");
      assert.equal(identityMismatches, 1);
      assert.match(asTunnelEntry(tunnels[0]).note, /signed by another address/);
    },
  );
});

test("a competing URL claim cannot displace the real node's listing", async () => {
  await withFetch({
    "/graphql": graphqlReply([
      { url: "https://provider.example.com", address: "REAL", id: "real", published: 1000 },
      { url: "https://provider.example.com", address: "IMPOSTOR", id: "fake", published: 2000 },
    ]),
    "/~tunnel@1.0/status": { "open-registrations": 2 },
    "/~meta@1.0/info/on/request": routerHook,
    "/~meta@1.0/info/address": "REAL",
  }, async () => {
    const result = await discoverTunnels({});
    assert.equal(result.candidates, 2);
    assert.equal(result.tunnels.length, 1);
    assert.equal(result.tunnels[0].claimedBy, "REAL");
    assert.equal(result.tunnels[0].identityMatch, true);
    assert.equal(result.tunnels[0].measurementVerified, false);
  });
});

test("a bounded probe reports that the provider list is incomplete", async () => {
  await withFetch({
    "/graphql": graphqlReply([
      { url: "https://one.example.com", address: "ONE", published: 2000 },
      { url: "https://two.example.com", address: "TWO", published: 1000 },
    ]),
    "/~tunnel@1.0/status": { "open-registrations": 1 },
    "/~meta@1.0/info/on/request": routerHook,
    "one.example.com/~meta@1.0/info/address": "ONE",
  }, async () => {
    const result = await discoverTunnels({ maxProbes: 1 });
    assert.equal(result.candidates, 2);
    assert.equal(result.probed, 1);
    assert.equal(result.incomplete, true);
  });
});

test("matching location identities sort above mismatches", async () => {
  await withFetch(
    {
      "/graphql": graphqlReply([
        { url: "https://busy-fake.example.com", address: "IMPOSTOR" },
        { url: "https://quiet-real.example.com", address: "REAL" },
      ]),
      "busy-fake.example.com/~tunnel@1.0/status": { "open-registrations": 99, status: 200 },
      "quiet-real.example.com/~tunnel@1.0/status": { "open-registrations": 1, status: 200 },
      "/~meta@1.0/info/on/request": routerHook,
      "busy-fake.example.com/~meta@1.0/info/address": "SOMEONE-ELSE",
      "quiet-real.example.com/~meta@1.0/info/address": "REAL",
    },
    async () => {
      const { tunnels } = await discoverTunnels({ concurrency: 1 });
      // Busiest would put the impostor first; verification must outrank it.
      assert.equal(tunnels[0].peer, "https://quiet-real.example.com");
      assert.equal(tunnels[0].identityMatch, true);
    },
  );
});

test("RC4 bundled responses and scalar address wrappers need no forced tunnel pin", async () => {
  await withFetch({
    "/~tunnel@1.0/status": { body: { "open-registrations": 16 } },
    "/~meta@1.0/info/on/request": { body: [routerHook] },
    "/~meta@1.0/info/address": { "ao-result": "body", body: "native-node" },
  }, async () => {
    const probe = await probeTunnel("https://smoke.solutions");
    assert.equal(probe.registrations, 16);
    assert.equal(probe.address, "native-node");
    assert.equal(probe.impl, null);
  });
});

test("a rate-limited location index fails without contacting an alternative service", async () => {
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    return new Response("Rate limit exceeded", { status: 429 });
  };
  try {
    await assert.rejects(discoverTunnels({}), /registry query failed/);
    assert.deepEqual(calls, ["https://arweave.net/graphql", "https://arweave.net/graphql"]);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("cancellation between initial probes and linked hooks starts no further requests", async () => {
  const controller = new AbortController();
  let linkedRequests = 0;
  await withFetch({
    "/~tunnel@1.0/status": { "open-registrations": 0 },
    "/~meta@1.0/info/on/request/1": () => {
      linkedRequests++;
      return routerHook;
    },
    "/~meta@1.0/info/on/request": { "1+link": "opaque-tunnel-hook" },
    "/~meta@1.0/info/address": () => {
      controller.abort();
      return "NODE";
    },
  }, async () => {
    assert.equal(await probeTunnel("https://provider.example.com", { signal: controller.signal }), null);
    assert.equal(linkedRequests, 0);
  });
});

test("an already cancelled probe does not start any scalar or JSON requests", async () => {
  const controller = new AbortController();
  controller.abort();
  let requests = 0;
  await withFetch({ "/": () => { requests++; return {}; } }, async () => {
    assert.equal(await probeTunnel("https://provider.example.com", { signal: controller.signal }), null);
    assert.equal(requests, 0);
  });
});

test("a broker that lists a 40-key message out of order does not work", async () => {
  const { checkTunnelHealth } = await import("../src/tunnel-discovery.js");
  const keys = Array.from({ length: 40 }, (_, i) => "k" + String(i + 1).padStart(2, "0"));
  const answer = (body, status = 200) => async (url) => {
    assert.match(url, /^https:\/\/broker\.example\.com\/~message@1\.0\/keys\?k01=1&k02=1/);
    return status === 200 ? Response.json(body) : new Response(null, { status });
  };
  const check = (fetcher) => checkTunnelHealth("https://broker.example.com", { fetcher });
  assert.equal(await check(answer(keys)), "works");
  // HyperBEAM renders a list as a map numbered from 1, with its own keys beside it.
  assert.equal(await check(answer({ body: { ...Object.fromEntries(keys.map((k, i) => [String(i + 1), k])), status: 200 } })), "works");
  // iloveao.online on 2026-12-02 (cfb1035e): every key there, out of order.
  assert.equal(await check(answer([...keys.slice(20), ...keys.slice(0, 20)])), "broken");
  assert.equal(await check(answer(keys.slice(1))), "broken");
  assert.equal(await check(answer(null, 404)), "broken");
  assert.equal(await check(async () => { throw new TypeError("offline"); }), "broken");
  assert.equal(await checkTunnelHealth("http://broker.example.com", { fetcher: answer(keys) }), "broken");
});

test("known tunnels are read as HTTPS origins, each once; anything else is dropped", async () => {
  const { knownTunnelPeers } = await import("../src/tunnel-discovery.js");
  assert.deepEqual(knownTunnelPeers({ tunnels: [
    "https://a.example", "https://a.example/", "http://plain.example", "https://b.example/path",
    "https://user:pw@c.example", 7, { peer: "https://d.example" }, "not a url", "https://e.example",
  ] }), ["https://a.example", "https://e.example"]);
  for (const value of [undefined, null, {}, { tunnels: "https://a.example" }, []]) {
    assert.deepEqual(knownTunnelPeers(value), [], JSON.stringify(value));
  }
});

test("a hint is offered only once it works, or while it is the selected one", async () => {
  const { offersHint } = await import("../src/tunnel-discovery.js");
  const peer = "https://a.example";
  assert.equal(offersHint(peer, "works", ""), true);
  assert.equal(offersHint(peer, undefined, ""), false, "still being checked");
  assert.equal(offersHint(peer, "broken", ""), false);
  assert.equal(offersHint(peer, "broken", "https://other.example"), false);
  assert.equal(offersHint(peer, "broken", "https://a.example/"), true, "the user's own choice stays visible");
  assert.equal(offersHint(peer, undefined, peer), true);
  assert.equal(offersHint("http://a.example", "works", ""), false);
});

// A paid node's public configuration under ~meta@1.0/info, as JSON.
const AO_TOKEN = "0syT13r0s0tgPmIed95bJnuSqaD29HQNN8D3ElLSrsc";
const DEPOSIT = "D".repeat(43);
const meteredHook = { device: "p4@1.0", "pricing-device": "metering@1.0", "ledger-device": "ao-payment@1.13" };
function nodeInfo(fields) {
  return stubFetch(Object.fromEntries(Object.entries(fields).map(([path, value]) => ["/~meta@1.0/info/" + path, value])));
}
const paidTunnel = {
  "on/request": [{ device: "tunnel@1.0", path: "request" }, meteredHook],
  "on/response": [meteredHook],
  "ao-payment-deposit-address": DEPOSIT,
  "ao-payment-token": AO_TOKEN,
  "metering-rates": { "tunnel-seconds": 100000, "request-bytes": 1, "response-bytes": 2 },
};

test("a paid tunnel's rates, ledger and charged worker paths are read", async () => {
  assert.deepEqual(await readTunnelPricing("https://broker.example", { fetcher: nodeInfo(paidTunnel) }), {
    kind: "paid", peer: "https://broker.example", deposit: DEPOSIT, token: AO_TOKEN,
    prices: ["100000", "1", "2"], charged: [true, true],
  });
});

test("a tunnel that charges another meter has no rates the wallet can show", async () => {
  const fetcher = nodeInfo({ ...paidTunnel, "metering-rates": { ...paidTunnel["metering-rates"], "output-tokens": 5 } });
  assert.deepEqual(await readTunnelPricing("https://broker.example", { fetcher }), { kind: "unknown", peer: "https://broker.example" });
});

test("a tunnel with no p4 hook is free", async () => {
  const fetcher = nodeInfo({ "on/request": [{ device: "tunnel@1.0", path: "request" }] });
  assert.deepEqual(await readTunnelPricing("https://broker.example", { fetcher }), { kind: "free", peer: "https://broker.example" });
});

const TOKEN_METERS = ["input-tokens", "cached-input-tokens", "output-tokens"];
const holdHook = { ...meteredHook, "pricing-device": "simple-pay@1.0" };
const paidInference = {
  "on/request": [holdHook, meteredHook, { device: "rate-limit@1.0" }],
  "on/response": meteredHook,
  "ao-payment-deposit-address": DEPOSIT,
  "ao-payment-token": AO_TOKEN,
  "metering-rates": { "input-tokens": 100000, "output-tokens": 400000 },
};
const readInference = (fields, peer = "https://infer.example") =>
  readMeteredPricing(peer, { meters: TOKEN_METERS, fetcher: nodeInfo(fields) });

test("a metered node's token rates are read in the order asked, unset ones as zero", async () => {
  assert.deepEqual(await readInference(paidInference), {
    kind: "paid", peer: "https://infer.example", deposit: DEPOSIT, token: AO_TOKEN,
    prices: ["100000", "0", "400000"],
  });
});

test("numbered hook links on the node are followed", async () => {
  const fetcher = stubFetch({
    "/~meta@1.0/info/on/request/1": holdHook,
    "/~meta@1.0/info/on/request/2": meteredHook,
    "/~meta@1.0/info/on/request": { "1+link": "x", "2+link": "y" },
    "/~meta@1.0/info/on/response": meteredHook,
    "/~meta@1.0/info/ao-payment-deposit-address": DEPOSIT,
    "/~meta@1.0/info/ao-payment-token": AO_TOKEN,
    "/~meta@1.0/info/metering-rates": paidInference["metering-rates"],
  });
  const quote = await readMeteredPricing("https://infer.example", { meters: TOKEN_METERS, fetcher });
  assert.equal(quote.kind, "paid");
});

test("a metered node is unknown unless metering settles both sides on a paid ledger", async () => {
  const unknown = { kind: "unknown", peer: "https://infer.example" };
  for (const fields of [
    { ...paidInference, "on/request": [holdHook] },
    { ...paidInference, "on/response": [] },
    { ...paidInference, "on/response": holdHook },
    { ...paidInference, "on/request": [{ ...meteredHook, "ledger-device": "ao-payment@1.11" }] },
    { ...paidInference, "on/request": [{ ...meteredHook, when: { keys: ["x"] } }] },
    { ...paidInference, "on/request": [{ ...meteredHook, "pricing-device": "faff@1.0" }] },
  ]) assert.deepEqual(await readInference(fields), unknown);
});

test("a metered node that charges a meter it does not show, or nothing, is unknown", async () => {
  const unknown = { kind: "unknown", peer: "https://infer.example" };
  assert.deepEqual(await readInference({ ...paidInference, "metering-rates": { "output-tokens": 1, "provider-cost": 482 } }), unknown);
  assert.deepEqual(await readInference({ ...paidInference, "metering-rates": { "output-tokens": 0 } }), unknown);
  assert.deepEqual(await readInference({ ...paidInference, "ao-payment-token": "T".repeat(43) }), unknown);
  assert.deepEqual(await readInference(paidInference, "http://infer.example"), { kind: "unknown", peer: "" });
});

test("a tunnel's terms are not read as a metered service's", async () => {
  assert.deepEqual(await readMeteredPricing("https://broker.example", { meters: TOKEN_METERS, fetcher: nodeInfo(paidTunnel) }),
    { kind: "unknown", peer: "https://broker.example" });
});
