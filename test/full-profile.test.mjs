import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { buildConfig, strippedKeys } from "../src/build-config.js";
import { AGENT_DEVICES, CAPABILITIES, PROFILES, TUNNEL_IMPL, TUNNEL_SPEC } from "../src/presets.js";
import { publicConfigPreview } from "../src/provider-config.js";
import { knownTunnelPeers } from "../src/tunnel-discovery.js";
import { deployment, owner } from "./fixtures/full-deployment.mjs";

const TUNNEL_PEER = JSON.parse(readFileSync(new URL("../deployment.json", import.meta.url), "utf8")).tunnel.peer;
const KNOWN = knownTunnelPeers(JSON.parse(readFileSync(new URL("../known-tunnels.json", import.meta.url), "utf8")));

const choices = { layers: ["full"], deployment, agentOwner: owner };

test("production profiles without a tunnel choice use the visible default", () => {
  const production = JSON.parse(readFileSync(new URL("../deployment.json", import.meta.url), "utf8"));
  for (const layers of [["full"], ["staked-bundler"]]) {
    const config = buildConfig({ layers, deployment: production, agentOwner: owner, beneficiary: owner });
    assert.equal(config.on.start.find((hook) => hook.device === "tunnel@1.0").peer, TUNNEL_PEER);
  }
});

test("Full is first and preserves the complete paid composition while adding the agent", () => {
  assert.equal(CAPABILITIES[0].id, "full");
  assert.equal(PROFILES[0].name, "Full");
  const config = buildConfig(choices);
  const paid = buildConfig({ layers: ["staked-bundler"], deployment, beneficiary: owner });
  assert.deepEqual(config.on.start.slice(0, -1), paid.on.start, "Full keeps the paid start hooks in order");
  assert.deepEqual(config.on.start.at(-1), { device: "ouroboros@1.0", hook: { result: "ignore" }, method: "POST", path: "push-all" });
  assert.deepEqual(config.routes, paid.routes);
  assert.deepEqual(paid.on.request, config.on.request, "the tunnelled bundler gets Full's request protection");
  assert.equal(config["allow-rejected-peer-attestation"], undefined, "HyperBEAM defaults it to false");
  assert.equal(config["zone-allow"], undefined, "staking owns zone selection");
  assert.equal(config["bundler-beneficiary"], owner);
  assert.equal(config["ao-payment-ledger-path"], paid["ao-payment-ledger-path"]);
  for (const [name, pin] of Object.entries(paid["trusted-devices"])) {
    assert.equal(config["trusted-devices"][name], pin);
  }
  assert.ok(!JSON.stringify(config).includes("bundler-gc"));
  assert.deepEqual(strippedKeys(config), []);
  assert.equal(config["andee-profile-source"], "andee-configurator/full");
});

test("tunneled Full preserves request protection and lets the bare root reach Hyperbuddy", () => {
  const config = buildConfig(choices);
  assert.ok(config.on.start.some((hook) => hook.device === "tunnel@1.0" && hook.workers > 0));
  assert.deepEqual(config.on.request, [
    { device: "rate-limit@1.0" },
    {
      device: "auth-hook@1.0", path: "request", when: { keys: ["authorization", "!"] },
      "secret-provider": { device: "http-auth@1.0", "access-control": { device: "http-auth@1.0" } },
    },
    { device: "manifest@1.0" },
    { device: "blacklist@1.0" },
  ]);
  assert.ok(config["trusted-devices"]["intelligence-pool@1.0"], "the package is pinned by name");
  assert.equal(config["default-index"], undefined, "retain the runtime's enabled Hyperbuddy index");
  assert.equal(buildConfig({ profile: "plain" }).on, undefined);
  // AndEE's andee.json sets on, so a chain that is not written is not there.
  assert.deepEqual(buildConfig({ layers: ["staked-bundler"], deployment, beneficiary: owner }).on.request, config.on.request);
});

test("Full lets the owner bundle for free and leaves the staked bundler priced", () => {
  assert.deepEqual(buildConfig(choices)["faff-allow-list"], [owner]);
  const other = "B".repeat(43);
  assert.deepEqual(buildConfig({ ...choices, beneficiary: other })["faff-allow-list"], [owner, other]);
  assert.equal(buildConfig({ layers: ["staked-bundler"], deployment, beneficiary: owner })["faff-allow-list"], undefined);
});

test("the owner exemption uses the same normalized addresses as the node configuration", () => {
  assert.deepEqual(buildConfig({ ...choices, agentOwner: ` ${owner} ` })["faff-allow-list"], [owner]);
  const beneficiary = "B".repeat(43);
  const config = buildConfig({ ...choices, agentOwner: ` ${owner} `, beneficiary: ` ${beneficiary} ` });
  assert.deepEqual(config["faff-allow-list"], [config.admin, config["bundler-beneficiary"]]);
  assert.deepEqual(config["faff-allow-list"], [owner, beneficiary]);
});

test("Full pins the released payment devices by name, plus the references os-ui checks", () => {
  const config = buildConfig(choices);
  for (const [name, pin] of Object.entries(deployment.payments.devices)) {
    assert.equal(config["trusted-devices"][name], pin.implementation, name);
  }
  for (const alias of ["lapee-p4-bootstrap@1.0", "pricing-router@1.0"]) {
    assert.equal(config["trusted-devices"][alias], undefined, alias);
  }
  // The wallet's payment client calls /~ao-payment@1.0/ingest and /~arweave-byte-pricing@1.0/quote.
  assert.equal(config["trusted-devices"]["ao-payment@1.0"], deployment.payments.devices["ao-payment@1.11"].implementation);
  assert.equal(config["trusted-devices"]["arweave-byte-pricing@1.0"], deployment.payments.devices["arweave-byte-pricing@1.11"].implementation);
  assert.deepEqual(config.on.start.find((hook) => hook.device?.startsWith("lapee-p4-bootstrap")),
    { device: "lapee-p4-bootstrap@1.13" });
  // hyperbeamBundlerAdapter.ts: ownerFreeSession and canReplayDepositImport read exactly these.
  const router = deployment.payments.devices["pricing-router@1.1"];
  const ledger = deployment.payments.devices["ao-payment@1.11"];
  assert.deepEqual(config["name-resolvers"][0], { "ao-payment@1.0": ledger.spec, "pricing-router@1.1": router.spec });
  assert.equal(config["trusted-devices"][router.spec], router.implementation);
  assert.equal(config["trusted-devices"][ledger.spec], ledger.implementation);
  assert.deepEqual(config["name-resolvers"].slice(1), [
    { device: "arweave@2.9" }, { device: "b32-name@1.0" },
    "G_gb7SAgogHMtmqycwaHaC6uC-CZ3akACdFv5PUaEE8~json@1.0/deserialize&target=data",
  ], "a written list replaces HyperBEAM's own resolvers, so it restates them");
});

test("every agent dependency loads through normal pins and the owner stays consistent", () => {
  const config = buildConfig(choices);
  for (const name of AGENT_DEVICES) {
    assert.equal(config["trusted-devices"][name], deployment.agent.devices[name].implementation);
  }
  const router = deployment.payments.devices["pricing-router@1.1"];
  const ledger = deployment.payments.devices["ao-payment@1.11"];
  assert.deepEqual(Object.keys(config["trusted-devices"]).filter((key) => !key.includes("@")).sort(),
    [router.spec, ledger.spec].sort(), "only the two references os-ui checks are pinned by specification");
  assert.equal(config.operator, undefined, "the bootstrap sets operator to the node address");
  assert.equal(config.admin, owner);
  assert.equal(config["ouroboros-operator-address"], owner);
  assert.equal(config["intelligence-pool-subscription-owner"], owner);
  assert.equal(config["ouroboros-execution-device"], "andock@1.0");
  assert.equal(config["trusted-devices"]["andock@1.0"], undefined);
  assert.equal(config["intelligence-pool-directory"], "../intelligence-pool");
  assert.equal(config["intelligence-pool-compute-mode"], "shared");
  assert.equal(config["intelligence-pool-oauth-listener"], false);
  assert.equal(config["inference-provider"], "intelligence-pool");
  assert.deepEqual(config["inference-provider-priority"], ["intelligence-pool", "apus"]);
  assert.equal(config["inference-providers"]["intelligence-pool"]["inference-device"], "intelligence-pool@1.0");
  assert.ok(!JSON.stringify(config).includes("callback"));
});

test("a distinct payout address never changes agent ownership", () => {
  const payout = "k".repeat(43);
  const config = buildConfig({ ...choices, beneficiary: payout });
  assert.equal(config["bundler-beneficiary"], payout);
  assert.equal(config["intelligence-pool-subscription-owner"], owner);
});

test("an API key uses private provider configuration without removing Pool", () => {
  const config = buildConfig({ ...choices, inference: { provider: "openai", apiKey: "synthetic-secret", model: "synthetic-model" } });
  assert.equal(config["inference-providers"].openai.priv["api-key"], "synthetic-secret");
  assert.equal(config["inference-provider"], "openai");
  assert.deepEqual(config["inference-provider-priority"], ["openai", "intelligence-pool", "apus"]);
  assert.ok(config["inference-providers"]["intelligence-pool"]);
  assert.ok(!JSON.stringify(publicConfigPreview(config)).includes("synthetic-secret"));
});

test("incomplete releases, bad ownership and mixed presets cannot produce a configuration", () => {
  for (const agentOwner of ["", "A".repeat(43), "d".repeat(43), "not-a-wallet"]) {
    assert.throws(() => buildConfig({ ...choices, agentOwner }), /wallet address/);
  }
  assert.throws(() => buildConfig({ ...choices, deployment: { ...deployment, mode: "unavailable" } }), /not available/);
  for (const missing of AGENT_DEVICES) {
    const next = structuredClone(deployment);
    delete next.agent.devices[missing];
    assert.throws(() => buildConfig({ ...choices, deployment: next }), /package is missing/);
  }
  assert.throws(() => buildConfig({ ...choices, layers: ["full", "zone"] }), /on its own/);
});

test("Full uses the visible tunnel controls in its startup composition", () => {
  const config = buildConfig({ ...choices, tunnelPeer: "https://another.tunnel.test/", tunnelWorkers: 5, tunnelImpl: "T".repeat(43) });
  const hook = config.on.start.find((entry) => entry.device === "tunnel@1.0");
  assert.equal(hook.peer, "https://another.tunnel.test");
  assert.equal(hook.workers, 5);
  assert.equal(config["trusted-devices"]["tunnel@1.0"], "T".repeat(43));
  assert.equal(buildConfig({ ...choices, tunnelWorkers: 99 }).on.start[1].workers, 32);
  assert.throws(() => buildConfig({ ...choices, tunnelPeer: "" }), /Tunnel/);
});

test("a selected tunnel provider still passes production validation", () => {
  const production = { ...deployment, mode: "production", gateway: "https://arweave.net", tunnel: { peer: "https://smoke.solutions" } };
  for (const tunnelPeer of ["https://private.home", "https://127.0.0.1", "https://smoke.solutions/path", "http://smoke.solutions"]) {
    assert.throws(() => buildConfig({ ...choices, deployment: production, tunnelPeer }), /Tunnel/);
  }
  const config = buildConfig({ ...choices, deployment: production, tunnelPeer: "https://relay.smoke.solutions", tunnelWorkers: 3 });
  assert.equal(config.on.start[1].peer, "https://relay.smoke.solutions");
  assert.equal(config.on.start[1].workers, 3);
});

test("choosing a known provider only changes Full's tunnel peer", () => {
  const selected = buildConfig({ ...choices, tunnelPeer: TUNNEL_PEER, tunnelImpl: TUNNEL_IMPL });
  for (const peer of KNOWN) {
    const alternate = buildConfig({ ...choices, tunnelPeer: peer, tunnelImpl: TUNNEL_IMPL });
    const hook = alternate.on.start.find((entry) => entry.device === "tunnel@1.0");
    assert.equal(hook.peer, peer);
    hook.peer = TUNNEL_PEER;
    assert.deepEqual(selected, alternate);
  }
  assert.equal(selected["trusted-devices"]["tunnel@1.0"], TUNNEL_IMPL);
});

test("Full pins the release tunnel package by name", () => {
  const config = buildConfig({ ...choices, tunnelPeer: TUNNEL_PEER, tunnelImpl: TUNNEL_IMPL });
  assert.equal(config["name-resolvers"][0]["tunnel@1.0"], undefined);
  assert.equal(config["trusted-devices"]["tunnel@1.0"], TUNNEL_IMPL);
  assert.equal(config["trusted-devices"][TUNNEL_SPEC], undefined);
  const custom = buildConfig({ ...choices, tunnelPeer: TUNNEL_PEER, tunnelImpl: "T".repeat(43) });
  assert.equal(custom["name-resolvers"][0]["tunnel@1.0"], undefined);
  assert.equal(custom["trusted-devices"][TUNNEL_SPEC], undefined);
});

test("Full sets no signer list: every package it loads is pinned or ships with the node", () => {
  const config = buildConfig(choices);
  assert.equal(config["trusted-device-signers"], undefined);
  assert.throws(() => buildConfig({ ...choices, deployment: { ...deployment, payments: { ...deployment.payments, signers: [] } } }), /signers/);
  assert.equal(buildConfig({ layers: ["staked-bundler"], deployment, beneficiary: owner })["trusted-device-signers"], undefined);
});

test("every built config gives push receipts a sized store outside the runtime, which import keeps", async () => {
  const { ATTESTED_STORE } = await import("../src/build-config.js");
  const config = buildConfig(choices);
  assert.deepEqual(config["attested-store"], ATTESTED_STORE);
  assert.equal(config["attested-store"].name, "../attested-store");
  assert.ok(config["attested-store"].capacity <= 1024 ** 3);
  assert.ok(!strippedKeys(config).includes("attested-store"));
});
