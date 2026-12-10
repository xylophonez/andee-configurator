import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { buildConfig } from "../src/build-config.js";
import { CAPABILITIES, PROFILES } from "../src/presets.js";
import { deployment, owner } from "./fixtures/full-deployment.mjs";

const production = JSON.parse(readFileSync(new URL("../deployment.json", import.meta.url), "utf8"));
const filled = (d) => ({
  deployment: d, agentOwner: owner, beneficiary: owner, tunnelPeer: d.tunnel.peer,
  zoneName: "z", zonePeer: "https://zone.example",
});
const isRestore = (h) => h.device === "ouroboros@1.0" && h.path === "push-all";

test("every preset with an agent restores its crons at start, once and last", () => {
  let agents = 0;
  for (const d of [deployment, production]) {
    for (const config of [
      ...PROFILES.map((p) => buildConfig({ ...filled(d), profile: p.id })),
      ...CAPABILITIES.map((c) => buildConfig({ ...filled(d), layers: [c.id] })),
    ]) {
      const start = config.on?.start || [];
      const source = config["andee-profile-source"];
      if (!config["ouroboros-operator-address"]) {
        assert.equal(start.filter(isRestore).length, 0, source);
        continue;
      }
      agents++;
      assert.equal(start.filter(isRestore).length, 1, source);
      assert.deepEqual(start.at(-1), { device: "ouroboros@1.0", hook: { result: "ignore" }, method: "POST", path: "push-all" }, source);
      const connect = start.findIndex((h) => h.device === "tunnel@1.0" && h.path === "connect");
      if (connect >= 0) assert.ok(connect < start.length - 1, `${source}: tunnel connects first`);
    }
  }
  assert.equal(agents, 10, "the agent presets were built, not skipped");
});
