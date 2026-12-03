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
