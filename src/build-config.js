// Turn the form's choices into the operator config the node will import.
//
// Kept free of DOM access so it can be unit-tested directly under node.

import {
  BUNDLER_NAME_RESOLVERS,
  BUNDLER_SIGNERS,
  BUNDLER_TRUSTED,
  CAPABILITIES,
  DEFAULT_NAME_RESOLVERS,
  P4_BOOTSTRAP_DEVICE,
  PAYMENT_DEVICES,
  PROFILES,
  TUNNEL_TRUSTED,
} from "./presets.js";
import { agentConfig, CRON_RESTORE_HOOK } from "./agent-config.js";

// AndEE's andee.json sets `on`, and HyperBEAM merges a node message over its
// defaults shallowly (hb_http_server.erl), so a node gets no request hooks
// unless the config writes them. This is HyperBEAM's default chain
// (hb_opts.erl:539-570) without name@1.0: the tunnel removes its routing host
// before forwarding, and host-name rewriting would keep an empty root from
// reaching HyperBEAM's Hyperbuddy redirect.
const TUNNELLED_REQUEST_HOOKS = [
  { device: "rate-limit@1.0" },
  {
    device: "auth-hook@1.0",
    path: "request",
    when: { keys: ["authorization", "!"] },
    "secret-provider": {
      device: "http-auth@1.0",
      "access-control": { device: "http-auth@1.0" },
    },
  },
  { device: "manifest@1.0" },
  { device: "blacklist@1.0" },
];

export const RESERVED_BOOT_KEYS = [
  "access-remote-cache-for-client",
  "arweave-index-store",
  "cache-control",
  "forge-bootstrap",
  "http-extra-opts",
  "load-remote-devices",
  "loaded-device-store",
  "match-index",
  "measurement-body-source",
  "preloaded-devices-index",
  "preloaded-store",
  "priv-store",
  "store",
  "store-defaults",
];

export function profileById(id) {
  return PROFILES.find((p) => p.id === id) ?? PROFILES[0];
}

export function capabilityById(id) {
  return CAPABILITIES.find((capability) => capability.id === id);
}

/**
 * @param {object} choices
 * @param {string[]} [choices.layers] ordered additive capability IDs
 * @param {string} [choices.profile] legacy exclusive preset ID
 * @param {"join"|"host"} [choices.zoneMode]
 * @param {string} [choices.tunnelPeer]
 * @param {number} [choices.tunnelWorkers]
 * @param {string} [choices.tunnelImpl]
 * @param {string} [choices.zoneName]
 * @param {string} [choices.zonePeer]
 * @param {string} [choices.beneficiary]
 * @param {number} [choices.maxItems]
 * @param {boolean} [choices.disableHyperbuddy]
 */
/**
 * Where push@1.0 keeps its delivery receipts. AndEE's base config sizes every
 * other LMDB store; without this HyperBEAM opens a 2 TiB map, which a phone's
 * address space can't hold, so no receipt is saved and agents re-send every
 * reply on each tick. Outside andee-runtime, so receipts survive APK updates
 * (as ../node-store and ../private-store do in andee.json).
 */
export const ATTESTED_STORE = {
  "store-module": "hb_store_lmdb",
  name: "../attested-store",
  capacity: 1073741824,
  "ao-types": 'atom=("store-module")',
};

export function buildConfig(choices) {
  const config = sortKeys({ ...composeConfig(choices), "attested-store": structuredClone(ATTESTED_STORE) });
  if (!choices.reviewedTunnelPeer) return config;
  const connection = config.on?.start?.find((hook) => hook.device === "tunnel@1.0" && hook.path === "connect");
  // The worker compares tunnel-paid-peers with its connect peer exactly, so write the hook's own string.
  if (!connection || connection.peer !== normalizePeer(choices.reviewedTunnelPeer)) {
    throw new Error("Review the selected tunnel again.");
  }
  return sortKeys({ ...config, "tunnel-paid-peers": [connection.peer] });
}

function composeConfig(choices) {
  if (choices.layers?.includes("full") || choices.profile === "full") {
    if (choices.layers?.some((layer) => layer !== "full")) {
      throw new Error("Full already includes the agent, tunnel and bundler. Select it on its own.");
    }
    agentConfig(choices);
    const beneficiary = String(choices.beneficiary || "").trim() || choices.agentOwner;
    const paid = buildStakedBundler({ ...choices, beneficiary });
    const full = withAgent(paid, choices);
    return sortKeys(withPackageIndex({
      ...full,
      "andee-profile-source": "andee-configurator/full",
      // The owner and beneficiary bundle for free; other signers keep byte pricing
      // (lapee-p4-bootstrap@1.13).
      "faff-allow-list": [...new Set([full.admin, full["bundler-beneficiary"]])],
    }, choices.deployment));
  }
  if (choices.layers?.includes("staked-bundler") || choices.profile === "staked-bundler") {
    if (choices.layers?.some((layer) => layer !== "staked-bundler")) {
      throw new Error("Tunnelled bundler already includes its required capabilities. Select it on its own.");
    }
    return sortKeys(withPackageIndex(buildStakedBundler(choices), choices.deployment));
  }
  const legacyProfile = choices.profile ? profileById(choices.profile) : null;
  const layers = normalizeLayers(
    Array.isArray(choices.layers) ? choices.layers : layersForProfile(legacyProfile),
  );
  const zoneMode = choices.zoneMode || legacyProfile?.zone || "join";
  const activeLayers = new Set(layers);
  const config = {};
  const startHooks = [];
  const trusted = {};
  const nameResolverLists = [];

  for (const layer of layers) {
    if (layer === "tunnel") {
      const peer = normalizePeer(choices.tunnelPeer);
      if (!peer) throw new Error("Tunnel provider URL is required when the tunnel is enabled.");
      startHooks.push({
        device: "tunnel@1.0",
        method: "POST",
        path: "connect",
        peer,
        // Same default as Full and this page: a cold chat's parallel reads queue behind 3.
        workers: clampInt(choices.tunnelWorkers, 1, 32, 8),
        hook: { result: "ignore" },
      });
      Object.assign(trusted, TUNNEL_TRUSTED);
      const pins = tunnelPins(choices.tunnelImpl);
      Object.assign(trusted, pins.trusted);
      if (Object.keys(pins.names).length) nameResolverLists.push([pins.names]);
    }

    if (layer === "zone") {
      const name = (choices.zoneName || "").trim();
      const peer = (choices.zonePeer || "").trim();
      if (zoneMode === "host") {
        config["zone-init-allow"] = true;
        // Rejoining your own zone only makes sense once it exists at a known URL.
        if (name && peer) config["zone-allow"] = { [name]: peer };
      } else {
        if (!name || !peer) throw new Error("Zone name and peer are both required to join a zone.");
        config["zone-allow"] = { [name]: peer };
      }
    }

    if (layer === "ouroboros") {
      config["lapee-allow-request-trusted-ca"] = true;
    }

    if (layer === "bundler") {
      const beneficiary = (choices.beneficiary || "").trim();
      if (!beneficiary) throw new Error("Bundler beneficiary is required when Bundler is enabled.");
      startHooks.push({ device: P4_BOOTSTRAP_DEVICE });
      Object.assign(trusted, BUNDLER_TRUSTED);
      nameResolverLists.push(BUNDLER_NAME_RESOLVERS);
      Object.assign(config, {
        "lapee-allow-request-trusted-ca": true,
        "trusted-device-signers": BUNDLER_SIGNERS,
        "bundler-beneficiary": beneficiary,
        "bundler-max-bundle-dispatch-delay": 2000,
        // P4 prices bundler uploads with arweave-byte-pricing. Everything
        // else falls to simple-pay@1.0, which charges simple-pay-price per
        // message (default 1) and the inner request of an apply@1.0 the same
        // way, so 0 keeps the rest free without listing routes in router-opts.
        "simple-pay-price": 0,
      });
      // Only a non-default batch size is written; dev_bundler defaults to 1000.
      const maxItems = clampInt(choices.maxItems, 1, 10000, 1000);
      if (maxItems !== 1000) config["bundler-max-items"] = maxItems;
      config.on = { ...(config.on || {}), request: [{ device: "manifest@1.0" }] };
    }
  }

  if (choices.disableHyperbuddy) {
    // render-index-page looks like the switch but does not exist in this
    // HyperBEAM. default-index is the key actually read, and it is not reserved.
    config["default-index"] = false;
  }

  if (startHooks.length) {
    config.on = { ...(config.on || {}), start: startHooks };
  }
  if (nameResolverLists.length) {
    config["name-resolvers"] = mergeNameResolvers(nameResolverLists);
  }
  if (Object.keys(trusted).length) {
    config["trusted-devices"] = trusted;
  }

  config["andee-profile-source"] = `andee-configurator/${layers.join("+") || "plain"}`;
  return sortKeys(withPackageIndex(activeLayers.has("ouroboros") ? withAgent(config, choices) : config, choices.deployment));
}

/**
 * tunnel@1.0 pin, by name. withPackageIndex finds the release package's block from the
 * implementation ID; an implementation from the advanced field is pinned the same way.
 */
function tunnelPins(impl) {
  const pin = String(impl ?? "").trim();
  return { names: {}, trusted: pin ? { "tunnel@1.0": pin } : {} };
}

/** Index only the selected release blocks through the node's existing verified Arweave store. */
export function withPackageIndex(config, deployment) {
  if (!deployment?.packageBlocks) return config;
  const pins = new Set([
    ...Object.values(config["trusted-devices"] || {}),
    ...(config["name-resolvers"] || []).flatMap((entry) =>
      entry && typeof entry === "object" && !entry.device ? Object.values(entry) : []),
  ]);
  const blocks = [...new Set([...pins].filter((pin) => pin in deployment.packageBlocks)
    .map((pin) => deployment.packageBlocks[pin]))].sort((a, b) => b - a);
  if (blocks.some((block) => !Number.isSafeInteger(block) || block < 0)) {
    throw new Error("Package confirmation blocks are invalid in this release.");
  }
  // Hooks are rebuilt from the current pins: earlier index hooks are dropped, so a
  // block no longer pinned is never indexed again. copycat's mode defaults to shallow.
  const start = (config.on?.start || []).filter((hook) => !isPackageIndexHook(hook));
  if (!blocks.length) {
    return start.length === (config.on?.start || []).length ? config : { ...config, on: { ...config.on, start } };
  }
  const hooks = blocks.map((block) => ({
    device: "apply@1.0",
    path: "pair",
    base: "base:package-base",
    request: "base:package-request",
    "package-base": { device: "copycat@1.0" },
    "package-request": { path: "arweave", from: block, to: block, reindex: false },
    hook: { result: "ignore" },
  }));
  return { ...config, on: { ...config.on, start: [...hooks, ...start] } };
}

function isPackageIndexHook(hook) {
  return hook?.device === "apply@1.0" && hook["package-base"]?.device === "copycat@1.0";
}

function withAgent(config, choices) {
  const { operator, ...agent } = agentConfig(choices);
  // With a bundler, lapee-p4-bootstrap sets operator to the node's own address
  // at start; the owner is named by admin and ouroboros-operator-address.
  if (!config["bundler-beneficiary"]) agent.operator = operator;
  return {
    ...config,
    ...agent,
    "trusted-devices": { ...config["trusted-devices"], ...agent["trusted-devices"] },
    on: { ...config.on, start: [...(config.on?.start || []), structuredClone(CRON_RESTORE_HOOK)] },
  };
}

/** Compose paid bundling; ao-site selects and joins the zone during staking. */
function buildStakedBundler(choices) {
  const d = choices.deployment;
  if (!d || d.version !== 1) throw new Error("Bundler deployment is not available yet. Download is disabled until it is configured.");
  // Live upload testing is explicit; the zone's production policy is separate.
  if (d.mode === "unavailable") throw new Error("Bundler release is awaiting verified device packages and tunnel settings. Download is disabled.");
  if (!["lab", "live-test", "production"].includes(d.mode)) throw new Error("Unknown deployment mode.");
  const origin = (value, label, httpsOnly = false) => {
    try {
      const url = new URL(value);
      if (!(httpsOnly ? ["https:"] : ["https:", "http:"]).includes(url.protocol) ||
          url.username || url.password || url.search || url.hash ||
          !["", "/"].includes(url.pathname)) throw new Error();
      return url.origin;
    } catch { throw new Error(`${label} must be a valid ${httpsOnly ? "HTTPS" : "HTTP(S)"} origin.`); }
  };
  const id = (value, label) => {
    if (!/^[A-Za-z0-9_-]{43}$/.test(value ?? "")) throw new Error(`${label} is missing or invalid.`);
    return value;
  };
  const peer = origin(normalizePeer(choices.tunnelPeer ?? d.tunnel?.peer), "Tunnel", true);
  const host = new URL(peer).hostname;
  if (host.length > 200 || /^\d+(\.\d+){3}$/.test(host) || !host.split(".").every((label) =>
    label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label))) {
    throw new Error("Tunnel must have a DNS hostname that supports node subdomains.");
  }
  if (d.mode === "production") {
    for (const [value, label] of [[peer, "Tunnel"], [d.gateway, "Upload gateway"]]) {
      const url = new URL(origin(value, label, true));
      if (!url.hostname.includes(".") || /^[\d.]+$/.test(url.hostname) || url.hostname.includes(":") ||
          /\.(local|localhost|lan|home|internal|test|invalid|example|arpa)$/.test(url.hostname)) {
        throw new Error(`${label} must use a public HTTPS DNS name in production.`);
      }
    }
  }
  const gateway = origin(d.gateway, "Upload gateway", d.mode !== "lab");
  const gatewayHost = new URL(gateway).hostname;
  const octets = gatewayHost.split(".").map(Number);
  const privateIPv4 = octets.length === 4 && octets.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) &&
    (octets[0] === 10 || octets[0] === 127 ||
      (octets[0] === 192 && octets[1] === 168) ||
      (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31));
  if (d.mode === "lab" && !privateIPv4 && gatewayHost !== "localhost" && gatewayHost !== "[::1]") {
    throw new Error("Lab upload gateway must be a private or loopback mock origin; public L1 uploads are disabled.");
  }
  // Reuse the paid-bundler composition. Payouts need a durable beneficiary;
  // silently defaulting to an ephemeral node wallet strands operator revenue.
  const paid = buildConfig({
    layers: ["bundler"],
    beneficiary: id((choices.beneficiary || "").trim(), "Bundler beneficiary"),
    maxItems: choices.maxItems,
  });
  if (!d.payments) throw new Error("Reviewed payment deployment is required.");
  if (!Number.isSafeInteger(d.payments.reservationAmount) || d.payments.reservationAmount <= 0) {
    throw new Error("Payment reservation amount must be a positive integer in atomic AO units.");
  }
  paid["ao-payment-reservation-amount"] = d.payments.reservationAmount;
  if (!Array.isArray(d.payments.signers) || d.payments.signers.length === 0) {
    throw new Error("Payment package signers must be configured.");
  }
  d.payments.signers.forEach((signer) => id(signer, "Payment package signer"));
  // Every package this composition loads is pinned in trusted-devices or ships
  // preloaded (faff, p4, simple-pay, metering, tunnel) or in the APK (andock), and
  // pinned loads skip the signer check (hb_device_load.erl:231-241). No signer
  // list, so an unpinned reference is refused instead of fetched.
  delete paid["trusted-device-signers"];
  // The reviewed release replaces the bundler layer's June pins. Each package is
  // pinned by name: HyperBEAM loads trusted-devices by the reference it is given,
  // and lapee-p4-bootstrap@1.13 and arweave-byte-pricing@1.11 use the plain name
  // when name-resolvers has no entry for it.
  // bundler-settlement@1.0 is not pinned: the bootstrap looks its reference up
  // but never uses it, and no other runtime reads it.
  const trusted = {};
  const released = {};
  for (const name of PAYMENT_DEVICES) {
    const pin = d.payments.devices?.[name];
    released[name] = { spec: id(pin?.spec, `${name} specification`), impl: id(pin?.implementation, `${name} implementation`) };
    trusted[name] = released[name].impl;
  }
  // The wallet's payment client (@permaweb/hyperbalance, conventions.js) calls the
  // node at /~ao-payment@1.0/ingest and /~arweave-byte-pricing@1.0/quote and
  // /preflight, so those two names stay pinned to the released implementations.
  trusted["ao-payment@1.0"] = released["ao-payment@1.11"].impl;
  trusted["arweave-byte-pricing@1.0"] = released["arweave-byte-pricing@1.11"].impl;
  // os-ui proves the node runs the reviewed payment release by reading these:
  // name-resolvers/1/pricing-router@1.1 must equal the P4 pricing device, and
  // name-resolvers/1/ao-payment@1.0 with trusted-devices/<its spec> must match
  // the release (hyperbeamBundlerAdapter.ts ownerFreeSession,
  // canReplayDepositImport). Keep exactly those until the wallet reads names.
  const router = released["pricing-router@1.1"];
  const ledger = released["ao-payment@1.11"];
  Object.assign(trusted, { [router.spec]: router.impl, [ledger.spec]: ledger.impl });
  paid["trusted-devices"] = trusted;
  paid["name-resolvers"] = [
    { "ao-payment@1.0": ledger.spec, "pricing-router@1.1": router.spec },
    ...DEFAULT_NAME_RESOLVERS,
  ];
  paid.on.start[0] = { device: "lapee-p4-bootstrap@1.13" };
  // The bootstrap owns the ledger, request/response processors and payout, and
  // prepends P4 to this chain at boot.
  const config = {
    ...paid,
    "andee-profile-source": "andee-configurator/staked-bundler",
    // HyperBEAM already uses https://arweave.net; write only another gateway.
    ...(gateway === "https://arweave.net" ? {} : { gateway }),
    on: { ...paid.on, request: structuredClone(TUNNELLED_REQUEST_HOOKS), start: [
      ...paid.on.start,
      { device: "tunnel@1.0", path: "connect", method: "POST", peer, workers: clampInt(choices.tunnelWorkers, 1, 32, 8), hook: { result: "ignore" } },
    ] },
  };
  const pins = tunnelPins(choices.tunnelImpl);
  Object.assign(config["trusted-devices"], pins.trusted);
  // Fixture routing is explicit. Public compositions inherit RC4's routes.
  if (d.mode === "lab") {
    const opts = { "http-client": "httpc", protocol: "http2", "ao-types": 'atom=("http-client" "protocol")' };
    config.routes = [
      { template: "^/arweave", node: { match: "^/arweave", with: gateway, opts } },
      { template: "/graphql", node: { prefix: gateway, opts } },
    ];
  }
  if (choices.disableHyperbuddy) config["default-index"] = false;
  return sortKeys(config);
}

function layersForProfile(profile) {
  if (!profile) return [];
  const layers = [];
  if (profile.tunnel) layers.push("tunnel");
  if (profile.zone) layers.push("zone");
  if (profile.ouroboros) layers.push("ouroboros");
  if (profile.bundler) layers.push("bundler");
  return layers;
}

function normalizeLayers(layers) {
  const known = new Set(CAPABILITIES.map((capability) => capability.id));
  return [...new Set(layers)].filter((layer) => known.has(layer));
}

/** Keys an operator config cannot set; the node restores its measured values. */
export function strippedKeys(config) {
  return RESERVED_BOOT_KEYS.filter((k) => k in config);
}

/**
 * Fold several resolver lists into one. Device-name pins (`{"andock@1.0": id}`)
 * merge into a single leading map; `{device: ...}` entries and bare strings
 * keep their order and are de-duplicated, so combining profiles cannot emit
 * `arweave@2.9` twice.
 */
function mergeNameResolvers(lists) {
  const pins = {};
  const tail = [];
  const seen = new Set();
  for (const list of lists) {
    for (const entry of list) {
      if (entry && typeof entry === "object" && !("device" in entry)) {
        Object.assign(pins, entry);
        continue;
      }
      const key = JSON.stringify(entry);
      if (seen.has(key)) continue;
      seen.add(key);
      tail.push(entry);
    }
  }
  return Object.keys(pins).length ? [pins, ...tail] : tail;
}

/**
 * A router typed by hand usually arrives as a bare hostname. The connect hook
 * needs an absolute URL: given `tunnel.example.com` the client has no scheme to
 * dial, so it never reaches the router and the node sits on "connecting"
 * forever rather than reporting a bad address. Default to https and drop any
 * trailing slash so the same router is one string however it was entered.
 */
export function normalizePeer(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
  return withScheme.replace(/\/+$/, "");
}

function clampInt(value, min, max, fallback) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function sortKeys(obj) {
  // `on` and `trusted-devices` last: they are the bulky ones and reading the
  // scalar settings first makes a downloaded config far easier to eyeball.
  const tail = ["name-resolvers", "trusted-devices", "on"];
  const keys = Object.keys(obj).sort((a, b) => {
    const ta = tail.indexOf(a);
    const tb = tail.indexOf(b);
    if (ta !== -1 || tb !== -1) return (ta === -1 ? -1 : ta) - (tb === -1 ? -1 : tb);
    return a.localeCompare(b);
  });
  const out = {};
  for (const k of keys) out[k] = obj[k];
  return out;
}
