import { AGENT_DEVICES } from "./presets.js";
import { APUS_PROVIDER, providerConfig } from "./provider-config.js";

/** Compose the existing personal-agent and Pool contracts; no login credentials at boot. */
const isOwnerAddress = (value) =>
  /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(value) && value !== "A".repeat(43);

/** The owner a wallet handed over when it opened this page: `#owner=<address>`.
 *  The wallet knows its own address, so the page need not ask for it. A
 *  fragment never reaches the server. Anything else hands over nothing. */
export function walletOwnerFromHash(hash) {
  const owner = new URLSearchParams(String(hash ?? "").replace(/^#/, "")).get("owner")?.trim() ?? "";
  return isOwnerAddress(owner) ? owner : "";
}

/** Agents and groups each owner may have. ouroboros@1.0 reads ouroboros-max-agents
 *  and ouroboros-max-spaces on every create (owner_limits), counts the operator
 *  like any other owner, and treats unset as 10 and 0 as no limit. 10 is not
 *  written, as other keys that equal their node default are not. */
export const OWNER_LIMIT_DEFAULT = 10;
export const OWNER_LIMIT_MAX = 1000;

export function ownerLimit(value) {
  if (value === 0 || value === "0" || value === "none") return 0;
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n) || n < 1) return OWNER_LIMIT_DEFAULT;
  return Math.min(OWNER_LIMIT_MAX, n);
}

function ownerLimits(choices) {
  const limits = {};
  for (const [key, value] of [["ouroboros-max-agents", choices.maxAgents], ["ouroboros-max-spaces", choices.maxSpaces]]) {
    const limit = ownerLimit(value);
    if (limit !== OWNER_LIMIT_DEFAULT) limits[key] = limit;
  }
  return limits;
}

/** How often ouroboros@1.0 ticks each space's delivery cron (space_tick/1;
 *  1-second when unset). Every tick passes the node's rate limit, 1000
 *  requests a minute: at 1 second a phone holding about 15 spaces, agents'
 *  home spaces included, runs out and stops delivering. At 10 seconds a
 *  post reaches its space's members within 10 s. */
export const SPACE_TICK = "10-second";

/** ouroboros@1.0 runs its space and agent crons in memory (cron@1.0), so
 *  a restart stops them and spaces stop delivering. push-all registers them
 *  again at the current ticks; it is the only call that does. HyperBEAM runs
 *  on.start hooks before it serves (hb_http_server new_server). Last, after
 *  the tunnel connect, as in lapee sample-configs/andee-ouroboros-with-tunnel.json. */
export const CRON_RESTORE_HOOK = Object.freeze({
  device: "ouroboros@1.0", path: "push-all", method: "POST", hook: Object.freeze({ result: "ignore" }),
});

export function agentConfig(choices) {
  const owner = String(choices.agentOwner || "").trim();
  if (!isOwnerAddress(owner)) {
    throw new Error("Enter your extension's Arweave wallet address to connect your agent.");
  }
  const deployment = choices.deployment;
  if (!deployment?.agent || deployment.mode === "unavailable") {
    throw new Error("The agent package release is not available yet.");
  }
  // Pinned by name: Ouroboros loads its devices by name (it clears
  // name-resolvers in its own requests), and HyperBEAM looks trusted-devices up
  // by the reference it is given.
  const trusted = {};
  for (const name of AGENT_DEVICES) {
    const pin = deployment.agent.devices?.[name];
    if (!/^[A-Za-z0-9_-]{43}$/.test(pin?.spec || "") ||
        !/^[A-Za-z0-9_-]{43}$/.test(pin?.implementation || "")) {
      throw new Error(`The ${name} package is missing from this release.`);
    }
    trusted[name] = pin.implementation;
  }
  const provider = providerConfig(choices.inference);
  return {
    admin: owner,
    operator: owner,
    "ouroboros-operator-address": owner,
    "ouroboros-execution-device": "andock@1.0",
    "ouroboros-space-tick": SPACE_TICK,
    ...ownerLimits(choices),
    "trusted-devices": trusted,
    "intelligence-pool-directory": "../intelligence-pool",
    "intelligence-pool-compute-mode": "shared",
    "intelligence-pool-provider": "openai-subscription",
    "intelligence-pool-subscription-owner": owner,
    "intelligence-pool-oauth-listener": false,
    "inference-provider": choices.inference?.provider || "intelligence-pool",
    "inference-provider-priority": [...new Set([
      ...(provider["inference-provider-priority"] || []).filter((id) => id !== "apus"),
      "intelligence-pool", "apus",
    ])],
    "inference-providers": {
      "intelligence-pool": { "inference-device": "intelligence-pool@1.0" },
      ...provider["inference-providers"],
      apus: structuredClone(APUS_PROVIDER),
    },
  };
}
