import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { buildConfig } from "../src/build-config.js";
import { ownerLimit } from "../src/agent-config.js";
import { CAPABILITIES, PROFILES } from "../src/presets.js";
import { deployment, owner } from "./fixtures/full-deployment.mjs";

const production = JSON.parse(readFileSync(new URL("../deployment.json", import.meta.url), "utf8"));
const KEYS = ["ouroboros-max-agents", "ouroboros-max-spaces"];
const filled = (d) => ({
  deployment: d, agentOwner: owner, beneficiary: owner, tunnelPeer: d.tunnel.peer,
  zoneName: "z", zonePeer: "https://zone.example",
});

test("every preset profile and capability keeps the node's 10: neither limit key is written", () => {
  let agents = 0;
  for (const d of [deployment, production]) {
    const built = [
      ...PROFILES.map((p) => buildConfig({ ...filled(d), profile: p.id })),
      ...CAPABILITIES.map((c) => buildConfig({ ...filled(d), layers: [c.id] })),
    ];
    for (const config of built) {
      if (config["ouroboros-operator-address"]) agents++;
      for (const key of KEYS) assert.ok(!(key in config), `${config["andee-profile-source"]} writes ${key}`);
    }
  }
  assert.equal(agents, 10, "the agent presets were built, not skipped");
});

test("a limit is written only when it differs from 10, and No limit writes 0", () => {
  for (const layers of [["full"], ["ouroboros"]]) {
    const at = (maxAgents, maxSpaces) => buildConfig({ ...filled(deployment), layers, maxAgents, maxSpaces });
    assert.deepEqual(KEYS.map((k) => at(10, "10")[k]), [undefined, undefined]);
    assert.deepEqual(KEYS.map((k) => at(25, 3)[k]), [25, 3]);
    assert.deepEqual(KEYS.map((k) => at(0, 0)[k]), [0, 0]);
    assert.deepEqual(KEYS.map((k) => at(40, 10)[k]), [40, undefined]);
  }
  // Nothing to limit without the agent layer.
  assert.ok(!("ouroboros-max-agents" in buildConfig({ profile: "plain", maxAgents: 0 })));
});

test("a typed limit reads as the device reads it", () => {
  for (const [value, limit] of [
    [undefined, 10], ["", 10], ["abc", 10], [-3, 10], ["1.5", 1],
    [0, 0], ["0", 0], ["none", 0], ["12", 12], [5000, 1000],
  ]) assert.equal(ownerLimit(value), limit, String(value));
});

test("the limits sit with the agent, start at 10 and offer No limit", () => {
  const page = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const app = readFileSync(new URL("../src/app.js", import.meta.url), "utf8");
  const card = page.slice(page.indexOf('id="agent-card"'), page.indexOf('id="tunnel-card"'));
  for (const id of ["max-agents", "max-spaces", "no-owner-limit", "owner-limit-fields"]) assert.match(card, new RegExp(`id="${id}"`));
  assert.match(card, /every owner on this node, you included/);
  assert.match(app, /el\("max-agents"\)\.value = String\(OWNER_LIMIT_DEFAULT\)/);
  assert.match(app, /no-owner-limit"\)\.checked \? 0/);
});
