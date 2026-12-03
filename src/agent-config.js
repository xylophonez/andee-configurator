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
