import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8");
const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");

test("every switch draws a checked box as on", () => {
  assert.match(css, /\.switch-row input:checked \+ \.switch \{[^}]*var\(--positive\)/);
  assert.doesNotMatch(css, /input:not\(:checked\) \+ \.switch \{[^}]*var\(--positive\)/);
  assert.doesNotMatch(css + html, /switch-row--/);
});

test("Hyperbuddy starts checked, which is the UI served", () => {
  assert.match(html, /<input id="disable-hyperbuddy" type="checkbox" checked \/>/);
  const app = readFileSync(new URL("../src/app.js", import.meta.url), "utf8");
  assert.match(app, /disableHyperbuddy: !el\("disable-hyperbuddy"\)\.checked/);
});
