import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { buildConfig } from "../src/build-config.js";
import { SPACE_TICK } from "../src/agent-config.js";
import { CAPABILITIES, PROFILES } from "../src/presets.js";
import { deployment, owner } from "./fixtures/full-deployment.mjs";

const production = JSON.parse(readFileSync(new URL("../deployment.json", import.meta.url), "utf8"));
const filled = (d) => ({
  deployment: d, agentOwner: owner, beneficiary: owner, tunnelPeer: d.tunnel.peer,
  zoneName: "z", zonePeer: "https://zone.example",
});

test("every preset with an agent ticks spaces every 10 seconds; the rest write no tick", () => {
  let agents = 0;
  for (const d of [deployment, production]) {
    for (const config of [
      ...PROFILES.map((p) => buildConfig({ ...filled(d), profile: p.id })),
      ...CAPABILITIES.map((c) => buildConfig({ ...filled(d), layers: [c.id] })),
    ]) {
      if (config["ouroboros-operator-address"]) {
        agents++;
        assert.equal(config["ouroboros-space-tick"], "10-second", config["andee-profile-source"]);
      } else {
        assert.ok(!("ouroboros-space-tick" in config), config["andee-profile-source"]);
      }
    }
  }
  assert.equal(agents, 10, "the agent presets were built, not skipped");
});

test("the tick is one cron@1.0 reads (dev_cron parse_time: N-unit)", () => {
  assert.match(SPACE_TICK, /^[1-9]\d*-(millisecond|second|minute|hour|day)s?$/);
});
