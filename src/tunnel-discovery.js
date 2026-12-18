// Location records provide candidate endpoints. Live probes report what those
// endpoints say now. Neither is an independent measurement verdict, so a
// discovered entry is never marked verified.

const GATEWAY = "https://arweave.net";

// Legacy scheduler records use title-case tags; current location@1.0 records
// use normalized lower-case tags. Read both while nodes transition.
const LOCATION_TAGS = {
  legacy: '[{name: "Type", values: ["Location", "Scheduler-Location"]}]',
  current: '[{name: "type", values: ["location"]}]',
};

function locationQuery(schema, cursor, limit) {
  return `{ ${schema}: transactions(
    tags: ${LOCATION_TAGS[schema]}, first: ${limit}
    ${cursor ? `, after: ${JSON.stringify(cursor)}` : ""}
  ) { pageInfo { hasNextPage } edges { cursor node {
    id owner { address } block { timestamp } tags { name value }
  } } } }`;
}

/** One page of one schema. Each schema is asked on its own: asked together,
 *  the gateway answers only as fast as the legacy index, which on arweave.net
 *  often takes longer than the page deadline while location@1.0 -- where
 *  tunnels publish -- answers in a second or two. */
async function readLocationPage(gateway, schema, cursor, limit, timeoutMs, signal) {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  const onOuter = () => abort.abort();
  signal?.addEventListener("abort", onOuter, { once: true });
  let payload;
  try {
    const res = await fetch(`${gateway}/graphql`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: locationQuery(schema, cursor, limit) }),
      signal: abort.signal,
      redirect: "error",
    });
    payload = res.ok ? await res.json() : null;
  } catch {
    payload = null;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onOuter);
  }
  if (!payload?.data || payload.errors?.length) {
    throw new Error("Location registry query failed");
  }
  const result = payload.data[schema];
  if (!result?.pageInfo || !Array.isArray(result.edges)) {
    throw new Error("Location registry page is incomplete");
  }
  return result;
}

// Hosts that cannot mean anything to someone else's browser. Records carrying
// them are already in the registry -- `http://127.0.0.1:9000`, `http://ao-su:9000`
// -- because a node with no location-url builds one from node_host and port,
// which default to localhost. They are published permanently and in good faith;
// they are still noise.
//
// HyperBEAM's own location tests (dev_location.erl) sign a record for
// hyperbeam-test-ignore.com with a fresh key on every run. Thousands exist and
// the host does not resolve, so they would fill every probe slot.
const TEST_HOSTS = new Set(["hyperbeam-test-ignore.com"]);

function unroutable(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return true;
  }
  if (!["http:", "https:"].includes(parsed.protocol)) return true;
  if (parsed.username || parsed.password) return true;
  if (parsed.port === "0") return true;
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (TEST_HOSTS.has(host)) return true;
  // Reserved names that never resolve (RFC 2606, RFC 6761). Test suites
  // publish thousands of `<hash>.example` records.
  if (/\.(example|invalid|test)$/.test(host)) return true;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host.endsWith(".local") || host.endsWith(".internal")) return true;
  // Public providers use DNS names. Exclude IP literals in IPv6 form until a
  // parser can distinguish every mapped, private and link-local variant.
  if (host.includes(":")) return true;
  // A bare hostname with no dot is only resolvable inside whatever network
  // published it -- container names like `ao-su` reach nobody else.
  if (!host.includes(".") && !/^\d+\.\d+\.\d+\.\d+$/.test(host)) return true;
  const v4 = host.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 127 || a === 0 || a === 10) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
  }
  return false;
}

// A HyperBEAM node renders a returned map into HTTP *response headers* as well
// as the body. Device names contain `@`, which is not a legal character in an
// HTTP header name, so a response carrying `tunnel@1.0: <id>` is malformed and
// strict clients reject the whole response before the body is read -- Node's
// undici raises "Invalid header token". `accept-bundle` does not avoid it.
//
// So a map whose keys are device names cannot be fetched whole. Ask for the one
// key instead: `.../trusted-devices/tunnel@1.0` returns the value as the body
// with no exploded headers.

/** Fetch with a deadline. A discovery pass must not hang on one dead node, and
 *  many published locations are stale, private or plain unreachable. */
async function getJSON(url, timeoutMs, signal) {
  if (signal?.aborted) return null;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  const onOuter = () => abort.abort();
  signal?.addEventListener("abort", onOuter, { once: true });
  try {
    const res = await fetch(`${url}${url.includes("?") ? "&" : "?"}accept-bundle=true`, {
      signal: abort.signal,
      redirect: "error",
      headers: { accept: "application/json" },
    });
    if (!res.ok) return null;
    const value = await res.json();
    return value?.body && typeof value.body === "object" ? value.body : value;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onOuter);
  }
}

/** Candidate node URLs from published location records, newest first.
 *
 *  Records are superseded per signer and skipped when the page is served over
 *  HTTPS and the record points at HTTP: the browser would block the probe as
 *  mixed content, so offering the node would only produce a router that fails
 *  for reasons the user cannot see. Plenty of published records are `http://`
 *  or point at private hosts. */
export async function locationRecords({
  gateway = GATEWAY,
  limit = 100,
  maxPages = 5,
  timeoutMs = 15000,
  signal,
} = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100 ||
      !Number.isInteger(maxPages) || maxPages < 1 || maxPages > 20) {
    throw new RangeError("Invalid location crawl bounds");
  }
  const cancelled = () => new DOMException("Discovery cancelled", "AbortError");
  // A schema's pages, in order. A page that fails after the first ends that
  // schema early and keeps what came before it; the list is then incomplete.
  async function readSchema(schema) {
    const edges = [];
    let cursor = null;
    for (let page = 0; page < maxPages; page++) {
      if (signal?.aborted) throw cancelled();
      let result;
      try {
        result = await readLocationPage(gateway, schema, cursor, limit, timeoutMs, signal);
      } catch (error) {
        if (page === 0 || signal?.aborted) throw error;
        return { edges, complete: false };
      }
      edges.push(...result.edges);
      if (!result.pageInfo.hasNextPage) return { edges, complete: true };
      const next = result.edges.at(-1)?.cursor;
      if (!next || next === cursor) return { edges, complete: false };
      cursor = next;
    }
    return { edges, complete: false };
  }
  if (signal?.aborted) throw cancelled();
  const reads = await Promise.allSettled(Object.keys(LOCATION_TAGS).map(readSchema));
  if (signal?.aborted) throw cancelled();
  // One schema that cannot be read leaves the list incomplete, not empty. Only
  // when no schema answers is the registry unavailable.
  if (reads.every((read) => read.status === "rejected")) throw reads[0].reason;
  const edges = reads.flatMap((read) => read.status === "fulfilled" ? read.value.edges : []);
  const insecurePage =
    typeof location !== "undefined" && location.protocol === "https:";
  const now = Date.now();
  const best = new Map();
  for (const edge of edges) {
    const tags = Object.fromEntries(
      (edge.node.tags ?? []).map((tag) => [tag.name, tag.value]),
    );
    const url = String(tags.Url ?? tags.url ?? "").trim().replace(/\/+$/, "");
    if (!url || !/^https?:\/\//i.test(url)) continue;
    if (unroutable(url)) continue;
    // A page served over HTTPS cannot probe an HTTP node: the browser blocks
    // it as mixed content, so offering it would produce a router that fails
    // for a reason the user cannot see.
    if (insecurePage && url.startsWith("http://")) continue;

    const ttl = Number(tags["Time-To-Live"] ?? tags["time-to-live"] ?? 0) || 0;
    const published = Number(edge.node.block?.timestamp ?? 0) * 1000;
    const rawNonce = tags.Nonce ?? tags.nonce;
    const parsedNonce = rawNonce === undefined ? null : Number(rawNonce);
    const nonce = Number.isSafeInteger(parsedNonce) && parsedNonce >= 0 ? parsedNonce : null;
    const record = {
      url,
      address: edge.node.owner?.address ?? "",
      nonce,
      ttl,
      published,
      // Expiry is recorded, not enforced. Almost every record in the registry
      // has lapsed -- one-hour TTLs published months ago -- while its URL still
      // serves. The probe decides what is alive; this only ranks and explains.
      expired: Boolean(published && ttl && published + ttl < now),
      record: edge.node.id,
    };
    // Supersession belongs to a signer. A stranger can publish the same URL;
    // keep that competing claim until the live identity check has run.
    const key = record.address || `unsigned:${record.record}`;
    const prior = best.get(key);
    if (!prior || (record.nonce !== null && prior.nonce !== null
      ? record.nonce > prior.nonce ||
        (record.nonce === prior.nonce && record.published > prior.published)
      : record.published > prior.published)) best.set(key, record);
  }
  const records = [...best.values()].sort((a, b) => b.published - a.published);
  Object.defineProperty(records, "truncated", {
    value: reads.some((read) => read.status === "rejected" || !read.value.complete),
  });
  return records;
}

/** Fetch a single scalar as text. Used where a whole map cannot be requested
 *  because its keys would become illegal header names. */
async function getText(url, timeoutMs, signal) {
  if (signal?.aborted) return null;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  const onOuter = () => abort.abort();
  signal?.addEventListener("abort", onOuter, { once: true });
  try {
    const res = await fetch(url, {
      signal: abort.signal,
      redirect: "error",
      headers: { accept: "text/plain" },
    });
    if (!res.ok) return null;
    const body = (await res.text()).trim();
    if (!body) return null;
    try {
      const value = JSON.parse(body);
      return typeof value === "string" ? value : typeof value?.body === "string" ? value.body : null;
    } catch { return body; }
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onOuter);
  }
}

// Routers and tunneled clients load the same device, so both answer status.
// The public router config installs this request hook; a client-side connect
// hook alone is not evidence that the URL can accept public tunnel traffic.
function hasTunnelRequestHook(hooks) {
  if (Array.isArray(hooks)) return hooks.some(hasTunnelRequestHook);
  if (!hooks || typeof hooks !== "object") return false;
  if (hooks.device === "tunnel@1.0" && hooks.path === "request") return true;
  return Object.entries(hooks).some(([key, value]) =>
    /^\d+$/.test(key) && hasTunnelRequestHook(value));
}

// Some HyperBEAM nodes render an ordered hook list as `1+link`, `2+link`,
// rather than embedding each hook. Read only those numbered paths on the same
// node; never follow the link values or probe an unbounded collection.
async function hasAdvertisedTunnelRequestHook(base, hooks, timeoutMs, signal) {
  if (hasTunnelRequestHook(hooks)) return true;
  if (!hooks || typeof hooks !== "object" || Array.isArray(hooks)) return false;
  const indexes = Object.keys(hooks)
    .map((key) => /^([1-9]\d*)\+link$/.exec(key)?.[1])
    .filter(Boolean)
    .map(Number)
    .filter((index) => Number.isSafeInteger(index) && index <= 16)
    .sort((a, b) => a - b)
    .slice(0, 16);
  if (!indexes.length) return false;
  const materialized = await Promise.all(indexes.map((index) =>
    getJSON(`${base}/~meta@1.0/info/on/request/${index}`, timeoutMs, signal)));
  return materialized.some(hasTunnelRequestHook);
}

/** Ask one node whether it advertises the public tunnel handler.
 *
 *  Status is shared by routers and clients. A matching on-request hook is a
 *  configuration claim, not independent measurement or proof of delivery. */
export async function probeTunnel(url, { timeoutMs = 8000, signal } = {}) {
  const base = url.replace(/\/+$/, "");
  const [status, requestHooks, impl, address] = await Promise.all([
    getJSON(`${base}/~tunnel@1.0/status`, timeoutMs, signal),
    getJSON(`${base}/~meta@1.0/info/on/request`, timeoutMs, signal),
    // Single key, not the whole map -- see the header note above.
    getText(
      `${base}/~meta@1.0/info/trusted-devices/tunnel%401.0`,
      timeoutMs,
      signal,
    ),
    // Who the node says it is. Compared against whoever signed the location
    // record; see `identityMatch` in discoverTunnels.
    getText(`${base}/~meta@1.0/info/address`, timeoutMs, signal),
  ]);

  const registrations = Number(status?.["open-registrations"] ?? NaN);
  if (!Number.isFinite(registrations) ||
      !await hasAdvertisedTunnelRequestHook(base, requestHooks, timeoutMs, signal)) return null;

  return {
    peer: base,
    impl,
    address,
    registrations,
  };
}

/** Discover live tunnel routers with their pins.
 *
 *  Probes run in bounded parallel: a discovery pass touches strangers' nodes,
 *  and firing a hundred requests at once is both slow through one browser
 *  connection pool and rude. */
export async function discoverTunnels({
  gateway = GATEWAY,
  limit = 100,
  maxPages = 5,
  maxProbes = 60,
  concurrency = 6,
  timeoutMs = 8000,
  signal,
} = {}) {
  if (!Number.isInteger(maxProbes) || maxProbes < 1 || maxProbes > 500 ||
      !Number.isInteger(concurrency) || concurrency < 1 || concurrency > 20) {
    throw new RangeError("Invalid tunnel probe bounds");
  }
  const candidates = await locationRecords({ gateway, limit, maxPages, signal });
  const probeCandidates = candidates.slice(0, maxProbes);
  const found = [];
  let cursor = 0;

  async function worker() {
    while (cursor < probeCandidates.length) {
      if (signal?.aborted) return;
      const candidate = probeCandidates[cursor++];
      const probe = await probeTunnel(candidate.url, { timeoutMs, signal });
      if (!probe) continue;
      // Anyone can publish a record claiming any URL -- the record is signed by
      // its author, not by the node it names. A test node booted from a
      // production image will happily assert it is the production tunnel. So
      // ask the node who it is and require it to match the signer. A mismatch
      // is not a broken router, it is somebody else's claim about this one.
      const identityMatch =
        Boolean(probe.address) && probe.address === candidate.address;
      found.push({
        ...probe,
        identityMatch,
        measurementVerified: false,
        claimedBy: candidate.address,
        expired: candidate.expired,
        published: candidate.published,
        record: candidate.record,
      });
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(concurrency, probeCandidates.length) }, worker),
  );

  // Matching a location signer is useful but does not attest the machine.
  found.sort((a, b) => Number(b.identityMatch) - Number(a.identityMatch) ||
    b.published - a.published || b.registrations - a.registrations);
  const byURL = new Map();
  for (const tunnel of found) {
    if (!byURL.has(tunnel.peer)) byURL.set(tunnel.peer, tunnel);
  }
  const unique = [...byURL.values()];
  return {
    candidates: candidates.length,
    probed: probeCandidates.length,
    incomplete: Boolean(candidates.truncated) || probeCandidates.length < candidates.length,
    tunnels: unique,
    identityMismatches: unique.filter((tunnel) => !tunnel.identityMatch).length,
  };
}

/** The tunnels known-tunnels.json lists, as HTTPS origins, each once. Anything
 *  else in the file is ignored.
 *
 *  The list is a hint, never the source of truth: it only spares a cold setup
 *  from waiting on the location registry. Every entry is health-checked before
 *  it is offered (see offersHint), and discovery runs beside it, so a tunnel the
 *  list doesn't name is still found and a listed one that died is not shown.
 *  The wallet's node setup reads the same file from the same release. */
export function knownTunnelPeers(value) {
  const list = Array.isArray(value?.tunnels) ? value.tunnels : [];
  return [...new Set(list.map((entry) => tunnelOrigin(typeof entry === "string" ? entry : "")).filter(Boolean))];
}

/** Whether to offer a tunnel nobody has checked yet: a known one, or the
 *  release default. Only once its health check says it works, or while it is
 *  the one selected (so the picker never hides the user's own choice). */
export function offersHint(peer, health, selected) {
  const origin = tunnelOrigin(peer);
  return Boolean(origin) && (health === "works" || origin === tunnelOrigin(selected ?? ""));
}

/** Shape a discovered router like a known-tunnel entry so the picker can
 *  render discovered and known routers through one code path. */
export function asTunnelEntry(tunnel) {
  const host = tunnel.peer.replace(/^https?:\/\//, "");
  const warnings = [];
  // Say what is wrong with it, not just that something is. A user choosing a
  // router can weigh "nobody vouches for this address" themselves; "suspicious"
  // tells them nothing and invites ignoring it.
  // Only checks that ran and failed. No measurement runs here, so none is
  // listed; `verified` stays false until one does.
  if (tunnel.identityMatch === false) warnings.push("record signed by another address");
  if (tunnel.expired) warnings.push("record expired");
  return {
    id: `discovered:${host}`,
    name: host,
    peer: tunnel.peer,
    impl: tunnel.impl,
    registrations: tunnel.registrations,
    discovered: true,
    verified: false,
    note: warnings.join(", "),
  };
}

// More than 32 keys: past that size an Erlang map no longer keeps its keys in order.
const HEALTH_KEYS = Array.from({ length: 40 }, (_, index) => "k" + String(index + 1).padStart(2, "0"));

/** Whether a broker can carry the messages a current node sends: "works" or "broken".
 *
 *  HyperBEAM builds before the sorted-keys fixes of 2026-11-02 (httpsig
 *  9737acee0, message c608a31a0) give the keys of a message of more than 32
 *  keys out of order and encode such messages for the nodes they tunnel to the
 *  same way; current nodes then hang. Their small reads, status included,
 *  still answer. So ask the broker to list the keys of a 40-key message
 *  (`~message@1.0/keys`, read-only) and require them in order. A broker that
 *  does not answer in time does not work either. The wallet's node setup runs
 *  the same check (os-ui tunnelHealth.ts). */
export async function checkTunnelHealth(peer, { signal, fetcher = fetch, timeoutMs = 8000 } = {}) {
  const base = tunnelOrigin(peer);
  if (!base) return "broken";
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const timer = setTimeout(cancel, timeoutMs);
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    const query = HEALTH_KEYS.map((key) => key + "=1").join("&");
    const res = await fetcher(base + "/~message@1.0/keys?" + query, {
      headers: { accept: "application/json" }, redirect: "error", cache: "no-store",
      credentials: "omit", signal: controller.signal,
    });
    if (!res.ok) return "broken";
    let body = await res.json();
    if (body && typeof body === "object" && "body" in body) body = body.body;
    const list = Array.isArray(body) ? body : body && typeof body === "object"
      ? Object.entries(body).filter(([key]) => /^\d+$/.test(key))
        .sort(([a], [b]) => Number(a) - Number(b)).map(([, value]) => value)
      : [];
    const keys = list.filter((key) => HEALTH_KEYS.includes(key));
    return keys.length === HEALTH_KEYS.length && keys.every((key, index) => key === HEALTH_KEYS[index])
      ? "works" : "broken";
  } catch {
    return "broken";
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }
}

// Read the same public configuration that p4 uses for tunnel worker requests.
const TUNNEL_AO = "0syT13r0s0tgPmIed95bJnuSqaD29HQNN8D3ElLSrsc";
const id = /^[A-Za-z0-9_-]{43}$/;
const paths = ["/~tunnel@1.0/register", "/~tunnel@1.0/response"];
const meters = ["tunnel-seconds", "request-bytes", "response-bytes"];

export function tunnelOrigin(peer) {
  try {
    const url = new URL(peer);
    if (url.protocol === "https:" && !url.username && !url.password &&
        url.pathname === "/" && !url.search && !url.hash) return url.origin;
  } catch {}
  return "";
}

// A route expression is only ever tested against the two fixed worker paths,
// so an operator's own policy (lookaheads, a leading PCRE "(?i)") is read as
// written. One this browser cannot compile needs a review at the broker.
function freeRoute(template, path) {
  if (typeof template !== "string" || template.length > 256) throw Error();
  const inline = /^(\^?)\(\?i\)/.exec(template);
  const pattern = inline ? inline[1] + template.slice(inline[0].length) : template;
  return new RegExp(pattern, inline ? "i" : "").test(path);
}

// Keys a HyperBEAM message carries besides its own fields.
const MESSAGE_KEYS = ["commitments", "status", "hashpath", "ao-types"];

// Read one node's public configuration the way p4 reads it, within one
// deadline. `run` gets `info` (one field) and `entries` (a list of hooks or
// routes, given inline or as numbered links on the same node). Anything that
// fails, the deadline included, makes the node's pricing unknown.
async function withNodeInfo(base, { signal, fetcher }, run) {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const timer = setTimeout(cancel, 6000);
  signal?.addEventListener("abort", cancel, { once: true });
  async function info(path, optional = false) {
    const res = await fetcher(base + "/~meta@1.0/info/" + path, {
      headers: { accept: "application/json" }, redirect: "error", cache: "no-store", signal: controller.signal,
    });
    if (optional && res.status === 404) return null;
    if (!res.ok) throw Error();
    const value = await res.json();
    return value?.body ?? value;
  }
  async function entries(path, optional = false) {
    const value = await info(path, optional);
    if (value === null && optional) return [];
    if (Array.isArray(value)) return value;
    if (!value || typeof value !== "object") throw Error();
    if (value.device || value.template) return [value];
    const numbered = Object.keys(value).filter((k) => /^\d+(?:\+link)?$/.test(k));
    if (numbered.length > 32 || (!numbered.length && Object.keys(value).some((k) => !MESSAGE_KEYS.includes(k)))) throw Error();
    return Promise.all(numbered.map((k) => value[k]?.device || value[k]?.template ? value[k] : info(path + "/" + parseInt(k, 10))));
  }
  try {
    if (!base || signal?.aborted) throw Error();
    return await run({ info, entries });
  } catch {
    return { kind: "unknown", peer: base };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }
}

// What a node that prices by metering@1.0 charges: its deposit address and
// AO token, and the rate of each of `keys` in base units per unit. Throws when
// it charges a meter outside `keys`, or charges nothing.
async function meteredTerms(info, keys) {
  const [deposit, token, rates] = await Promise.all([
    info("ao-payment-deposit-address"), info("ao-payment-token"), info("metering-rates"),
  ]);
  if (!id.test(deposit) || token !== TUNNEL_AO || !rates || typeof rates !== "object") throw Error();
  const prices = keys.map((key) => String(rates[key] ?? 0));
  if (!prices.every((n) => /^\d{1,30}$/.test(n)) ||
      Object.entries(rates).some(([k,v]) => !keys.includes(k) && !MESSAGE_KEYS.includes(k) && String(v) !== "0")) throw Error();
  if (!prices.some((n) => BigInt(n) > 0n)) throw Error();
  return { deposit, token, prices };
}

export async function readTunnelPricing(peer, { signal, fetcher = fetch } = {}) {
  const base = tunnelOrigin(peer);
  return withNodeInfo(base, { signal, fetcher }, async ({ info, entries }) => {
    const [req, res] = await Promise.all([entries("on/request"), entries("on/response", true)]);
    if (!req.some((hook) => hook.device === "tunnel@1.0" && hook.path === "request")) throw Error();
    const p4 = (hook) => hook.device === "p4@1.0";
    if (![...req, ...res].some(p4)) {
      const free = { kind: "free", peer: base };
      try {
        const [deposit, token, ledger] = await Promise.all([
          info("ao-payment-deposit-address", true), info("ao-payment-token", true), info("ao-payment-ledger-path", true),
        ]);
        if (id.test(deposit) && token === TUNNEL_AO && ledger === "/~node-process@1.0/ledger")
          return { ...free, deposit, token };
      } catch { /* Optional funding does not affect free admission. */ }
      return free;
    }
    // A route is a path expression, or a message template exempting one signer
    // (address, optionally for some paths), which leaves other nodes' charges as they are.
    const routes = await entries("p4-non-chargable-routes", true);
    const templates = await Promise.all(routes.map(async (r, index) => {
      if (!r || Object.keys(r).some((k) => !["template", ...MESSAGE_KEYS].includes(k))) throw Error();
      const linked = typeof r.template === "string" && /^ao:[A-Za-z0-9_-]{43}$/.test(r.template);
      return linked ? info("p4-non-chargable-routes/" + (index + 1) + "/template") : r.template;
    }));
    const pathTemplates = templates.filter((t) => {
      if (typeof t === "string") return true;
      if (t && typeof t === "object" && id.test(t.address) &&
          Object.keys(t).every((k) => k === "address" || k === "path" || MESSAGE_KEYS.includes(k))) return false;
      throw Error();
    });
    const charged = paths.map((path) => !pathTemplates.some((t) => freeRoute(t, path)));
    if (!charged.some(Boolean)) return { kind: "free", peer: base };
    const [before, after] = [req.filter(p4), res.filter(p4)];
    if (before.length !== 1 || after.length !== 1 ||
        ![before[0], after[0]].every((h) => h["pricing-device"] === "metering@1.0" && paidLedger(h["ledger-device"]) && !h.when)) throw Error();
    const { deposit, token, prices } = await meteredTerms(info, meters);
    return { kind: "paid", peer: base, deposit, token, prices, charged };
  });
}

/** What a node charges for metered work behind p4, paid inference for one: its
 *  deposit address and AO token, and the rate of each of `meters` in base units
 *  per unit, in that order. Paid means every p4 hook settles on an ao-payment
 *  ledger, the response hook prices by metering@1.0 and the request hooks admit
 *  by metering@1.0 or a simple-pay@1.0 hold. A node that charges any meter
 *  outside `meters` is unknown: its price could not be shown. */
export async function readMeteredPricing(peer, { meters: keys = [], signal, fetcher = fetch } = {}) {
  const base = tunnelOrigin(peer);
  return withNodeInfo(base, { signal, fetcher }, async ({ info, entries }) => {
    if (!keys.length) throw Error();
    const [req, res] = await Promise.all([entries("on/request"), entries("on/response", true)]);
    const p4 = (hook) => hook.device === "p4@1.0";
    const settles = (hook) => paidLedger(hook["ledger-device"]) && !hook.when;
    const [before, after] = [req.filter(p4), res.filter(p4)];
    if (!before.length || before.length > 4 || after.length !== 1 ||
        !before.some((h) => h["pricing-device"] === "metering@1.0") ||
        !before.every((h) => ["metering@1.0", "simple-pay@1.0"].includes(h["pricing-device"]) && settles(h)) ||
        after[0]["pricing-device"] !== "metering@1.0" || !settles(after[0])) throw Error();
    const { deposit, token, prices } = await meteredTerms(info, keys);
    return { kind: "paid", peer: base, deposit, token, prices };
  });
}

// The ledger that charges a tunnel leg: ao-payment@1.12, or a later 1.x
// release such as 1.13, which settles the same charges in batches.
function paidLedger(device) {
  const m = /^ao-payment@1\.(\d+)$/.exec(device ?? "");
  return Boolean(m) && Number(m[1]) >= 12;
}

function ao(units) {
  const whole = units / 1000000000000n;
  const fraction = (units % 1000000000000n).toString().padStart(12, "0").replace(/0+$/, "");
  return String(whole) + (fraction ? "." + fraction : "") + " AO";
}

const MONTH = 30n * 86400n;
// Sizes are shown in decimal megabytes, as the wallet shows them.
const MB = 1000000n;

/** The broker's published connection and bandwidth rates, priced for `workers`
 *  (per worker when the count is not known). Undefined when they could not be read. */
export function tunnelRates(quote, workers) {
  if (quote?.kind === "free") return { connection: "Free", bandwidth: "Free" };
  if (quote?.kind !== "paid") return undefined;
  const [seconds, request, response] = quote.prices.map(BigInt);
  const time = quote.charged[0] ? seconds : 0n;
  const count = Number.isInteger(workers) && workers > 0 ? workers : 0;
  const connection = !time
    ? "Free"
    : count
      ? ao(time * BigInt(count) * MONTH) + " per 30 days for " + count + (count === 1 ? " worker" : " workers")
      : ao(time * MONTH) + " per worker per 30 days";
  const bandwidth = !request && !response
    ? "Free"
    : request === response
      ? ao(request * MB) + " per MB"
      : ao(request * MB) + " per MB sent, " + ao(response * MB) + " per MB received";
  return { connection, bandwidth };
}

export function describeTunnelPricing(quote, workers) {
  const rates = tunnelRates(quote, workers);
  if (!rates) return "Rates unavailable. This setup won't let the provider charge your node.";
  return "Connection: " + rates.connection + "\nBandwidth: " + rates.bandwidth;
}

/** An AO amount in base units to three significant digits ("1.14 AO"), as the wallet shows prices. */
function aoShort(units) {
  return new Intl.NumberFormat("en-US", { maximumSignificantDigits: 3, maximumFractionDigits: 12 })
    .format(Number(units) / 1e12) + " AO";
}

/** A provider's price in one short label, the way the wallet's node setup shows
 *  it: Free, what `workers` cost for 30 days, or per MB when only traffic is
 *  charged. `detail` carries the full rates. Undefined until a quote is read. */
export function tunnelPrice(quote, workers) {
  if (!quote) return undefined;
  if (quote.kind === "free") return { kind: "free", label: "Free", detail: "" };
  const rates = tunnelRates(quote, workers);
  if (quote.kind !== "paid" || !rates) {
    return { kind: "unknown", label: "No rates", detail: describeTunnelPricing(quote, workers) };
  }
  const [seconds, request, response] = quote.prices.map(BigInt);
  const time = quote.charged[0] ? seconds : 0n;
  const traffic = request > response ? request : response;
  const count = BigInt(Number.isInteger(workers) && workers > 0 ? workers : 1);
  const label = time
    ? aoShort(time * count * MONTH) + " / 30 days"
    : traffic ? aoShort(traffic * MB) + " / MB" : "Free";
  return { kind: "paid", label, detail: describeTunnelPricing(quote, workers) };
}

export function tunnelReviewKey(quote, workers) {
  return quote?.kind === "paid" ? JSON.stringify([quote.peer, quote.deposit, quote.token, quote.prices, quote.charged, workers]) : "";
}
