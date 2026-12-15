import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const page = await readFile(new URL("../index.html", import.meta.url), "utf8");
const app = await readFile(new URL("../src/app.js", import.meta.url), "utf8");

test("applying with a price on screen is the consent: no checkbox, no review error", () => {
  assert.doesNotMatch(page, /tunnel-consent|Accept these rates/);
  assert.doesNotMatch(app, /Review the tunnel rates/);
  // Waiting for a tunnel's price is not a mistake and never shows as one.
  assert.match(app, /class Waiting extends Error/);
  assert.match(app, /new Waiting\("Checking your tunnel…"\)/);
});

test("the address the wallet hands over fills the owner, so the page doesn't ask", async () => {
  const { walletOwnerFromHash } = await import("../src/agent-config.js");
  const owner = "fBunwIGyYqGJHqv9McdwM6t_BKDw-NbSnbW-SpDXcRw";
  assert.equal(walletOwnerFromHash(`#owner=${owner}`), owner);
  assert.equal(walletOwnerFromHash(`#tab=1&owner=${owner}`), owner);
  for (const hash of ["", "#", "#owner=", `#owner=${owner.slice(1)}`, `#owner=${"A".repeat(43)}`, "#owner=<script>", undefined]) {
    assert.equal(walletOwnerFromHash(hash), "", String(hash));
  }
  assert.match(app, /showWalletOwner\(walletOwnerFromHash\(location\.hash\)\)/);
  assert.match(page, /id="agent-owner-known" hidden/);
});

test("the page carries no middle dots and no lines nothing acts on", async () => {
  const styles = await readFile(new URL("../styles.css", import.meta.url), "utf8");
  for (const [name, text] of [["index.html", page], ["app.js", app], ["styles.css", styles]]) {
    assert.doesNotMatch(text, /·/, `${name} uses a middle dot`);
  }
  for (const line of [
    "Generated on this device",
    "configured together",
    "No API key or callback URL is needed here",
    "This screen does not set a fixed upload price",
    "Scan for alternative tunnels",
    "This scan covers recent location records",
  ]) {
    assert.ok(!page.includes(line) && !app.includes(line), line);
  }
});

test("known tunnels are hints: checked before shown, never the only candidate", async () => {
  // Hints render through offersHint; discovered routers answered their own probe.
  assert.match(app, /tunnel\.discovered \|\|\s*offersHint\(/);
  // Discovery runs at load, beside the hints, not only when they all fail.
  assert.match(app, /loadKnownTunnels\(\)\.then\(loadDeployment\)\.then\(\(\) => \{[\s\S]*?runTunnelDiscovery\(\)/);
  const { ASSETS } = await import("../build.mjs");
  assert.ok(ASSETS.some(([path]) => path === "known-tunnels.json"), "published beside deployment.json for the wallet");
});
