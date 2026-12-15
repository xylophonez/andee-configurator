import { buildConfig, capabilityById, normalizePeer, strippedKeys } from "./build-config.js";
import {
  CAPABILITIES,
  TUNNEL_IMPL,
  ZONES,
} from "./presets.js";
import { initTheme } from "./theme.js";
import { discoverTunnels, checkTunnelHealth, asTunnelEntry, knownTunnelPeers, offersHint, readTunnelPricing, tunnelPrice, tunnelReviewKey, tunnelOrigin } from "./tunnel-discovery.js";
import "./andee-phone.js";
import { publicConfigPreview } from "./provider-config.js";
import { OWNER_LIMIT_DEFAULT, walletOwnerFromHash } from "./agent-config.js";

const el = (id) => document.getElementById(id);
const inAndee = () => window.AndeeBridge?.isAndee?.() === true;

// What discovery found out about each router, keyed by peer: its live pin and
// any check that failed. Known entries carry no description of their own --
// a known router is not a router we know more about, only one we can check
// before discovery has run.
const liveTunnels = new Map();

// Hints: the routers known-tunnels.json lists, plus the release default when the
// list doesn't name it. Each is health-checked and shown only once it works
// (offersHint); none is trusted for being listed.
let knownTunnels = [];
const hintEntry = (peer) => {
  const host = peer.replace(/^https?:\/\//, "");
  return { id: `known:${host}`, name: host, peer };
};

// Routers found on the network, kept beside the known list rather than
// replacing it: discovery needs a gateway and a working connection, and the
// picker has to stay usable without either.
let discoveredTunnels = [];
const allTunnels = () => {
  const known = knownTunnels.map((tunnel) => {
    const live = liveTunnels.get(tunnel.peer.replace(/\/+$/, ""));
    return live ? { ...tunnel, impl: live.impl, note: live.note } : tunnel;
  });
  return [...known, ...discoveredTunnels];
};

/** The list the page carries (inlined at build), else the file beside it. */
async function loadKnownTunnels() {
  let value;
  try {
    const embedded = el("known-tunnels");
    if (embedded) value = JSON.parse(embedded.textContent);
    else {
      const response = await fetch("./known-tunnels.json", { cache: "no-store", signal: AbortSignal.timeout(5000) });
      if (response.ok) value = await response.json();
    }
  } catch { /* No hints: discovery still runs. */ }
  knownTunnels = knownTunnelPeers(value).map(hintEntry);
}
const findTunnel = (id) => allTunnels().find((tunnel) => tunnel.id === id);
const findTunnelByPeer = (peer) => {
  const wanted = String(peer ?? "").trim().replace(/\/+$/, "");
  return allTunnels().find((tunnel) => tunnel.peer.replace(/\/+$/, "") === wanted);
};

const state = {
  layers: ["full"],
  deployment: null,
  zoneMode: "join",
  advanced: false,
  tunnelEdited: false,
  tunnelId: "custom",
  scanning: false,
  scanned: false,
  scanFailed: false,
};

// Each listed broker's health (checkTunnelHealth) and published rates, keyed by
// origin and read once per broker. A broker still being read is absent.
const tunnelHealth = new Map();
const tunnelQuotes = new Map();
const tunnelReads = new Set();

const CAPABILITY_ICONS = {
  tunnel: '<svg viewBox="0 0 24 24" fill="none"><path d="M4 19v-7a8 8 0 0 1 16 0v7M8 19v-7a4 4 0 0 1 8 0v7M3 19h18" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  zone: '<svg viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="2" fill="currentColor"/><path d="M8.5 8.5a5 5 0 0 0 0 7m7-7a5 5 0 0 1 0 7M5.5 5.5a9.2 9.2 0 0 0 0 13m13-13a9.2 9.2 0 0 1 0 13" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
  bundler: '<svg viewBox="0 0 24 24" fill="none"><path d="m4.5 8 7.5-4 7.5 4v8L12 20l-7.5-4V8Z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="m4.8 8.2 7.2 4 7.2-4M12 12.2V20" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>',
  ouroboros: '<svg viewBox="0 0 24 24" fill="none"><path d="M8.3 8.2C5.4 8.2 4 10 4 12s1.4 3.8 4.3 3.8c3.2 0 4.3-7.6 7.4-7.6C18.6 8.2 20 10 20 12s-1.4 3.8-4.3 3.8c-3.1 0-4.2-7.6-7.4-7.6Z" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>',
};

function capabilityIcon(id) {
  return CAPABILITY_ICONS[id] || CAPABILITY_ICONS.tunnel;
}

const customSelectControllers = [];

function closeCustomSelects(except = null) {
  for (const controller of customSelectControllers) {
    if (controller !== except) controller.close();
  }
}

function setupCustomSelect({ rootId, selectId, triggerId, menuId, optionsId = menuId, describe, icon, onSync }) {
  const root = el(rootId);
  const select = el(selectId);
  const trigger = el(triggerId);
  const menu = el(menuId);
  const options = el(optionsId);
  root.customSelectAbort?.abort();
  if (root.customSelectController) {
    const previous = customSelectControllers.indexOf(root.customSelectController);
    if (previous >= 0) customSelectControllers.splice(previous, 1);
  }
  const events = new AbortController();
  options.replaceChildren();

  for (const option of select.options) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "custom-select__option";
    button.dataset.value = option.value;
    button.setAttribute("role", "option");

    const iconMarkup = icon?.(option.value);
    if (iconMarkup) {
      const optionIcon = document.createElement("span");
      optionIcon.className = "custom-select__option-icon";
      optionIcon.setAttribute("aria-hidden", "true");
      optionIcon.innerHTML = iconMarkup;
      button.classList.add("custom-select__option--with-icon");
      button.append(optionIcon);
    }

    const copy = document.createElement("span");
    copy.className = "custom-select__option-copy";
    const title = document.createElement("strong");
    title.textContent = option.textContent;
    copy.append(title);

    const description = describe?.(option.value);
    if (description) {
      const small = document.createElement("small");
      small.textContent = description;
      copy.append(small);
    }

    const check = document.createElement("span");
    check.className = "custom-select__check";
    check.setAttribute("aria-hidden", "true");
    check.innerHTML = '<svg viewBox="0 0 20 20" fill="none"><path d="m5.5 10 3 3 6-6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    button.append(copy, check);
    options.append(button);
  }

  const controller = {
    close() {
      root.classList.remove("is-open");
      menu.hidden = true;
      trigger.setAttribute("aria-expanded", "false");
    },
    open() {
      closeCustomSelects(controller);
      root.classList.add("is-open");
      menu.hidden = false;
      trigger.setAttribute("aria-expanded", "true");
      menu.scrollTop = 0;
    },
    sync() {
      for (const button of options.querySelectorAll(".custom-select__option")) {
        button.setAttribute("aria-selected", String(button.dataset.value === select.value));
      }
      onSync?.(select.selectedOptions[0]);
    },
  };

  trigger.addEventListener("click", () => {
    if (root.classList.contains("is-open")) controller.close();
    else controller.open();
  }, { signal: events.signal });

  trigger.addEventListener("keydown", (event) => {
    if (["ArrowDown", "Enter", " "].includes(event.key) && !root.classList.contains("is-open")) {
      event.preventDefault();
      controller.open();
    }
  }, { signal: events.signal });

  options.addEventListener("click", (event) => {
    const optionButton = event.target.closest(".custom-select__option");
    if (!optionButton) return;
    select.value = optionButton.dataset.value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
    controller.sync();
    controller.close();
    trigger.focus();
  }, { signal: events.signal });

  root.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !root.classList.contains("is-open")) return;
    event.preventDefault();
    controller.close();
    trigger.focus();
  }, { signal: events.signal });

  document.addEventListener("pointerdown", (event) => {
    if (!root.contains(event.target)) controller.close();
  }, { signal: events.signal });

  customSelectControllers.push(controller);
  root.customSelectAbort = events;
  root.customSelectController = controller;
  controller.sync();
  return controller;
}

let capabilityController = null;
let draggedLayerId = null;

function renderCapabilities() {
  const root = el("capability-picker");
  const trigger = el("capability-trigger");
  const menu = el("capability-menu");
  menu.replaceChildren();

  for (const capability of CAPABILITIES) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "custom-select__option custom-select__option--with-icon";
    button.dataset.value = capability.id;
    button.setAttribute("role", "option");

    const icon = document.createElement("span");
    icon.className = "custom-select__option-icon";
    icon.setAttribute("aria-hidden", "true");
    icon.innerHTML = capabilityIcon(capability.id);

    const copy = document.createElement("span");
    copy.className = "custom-select__option-copy";
    const title = document.createElement("strong");
    title.textContent = capability.name;
    const description = document.createElement("small");
    description.textContent = capability.blurb;
    copy.append(title, description);

    const check = document.createElement("span");
    check.className = "custom-select__check";
    check.setAttribute("aria-hidden", "true");
    check.innerHTML = '<svg viewBox="0 0 20 20" fill="none"><path d="m5.5 10 3 3 6-6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    button.append(icon, copy, check);
    menu.append(button);
  }

  capabilityController = {
    close() {
      root.classList.remove("is-open");
      menu.hidden = true;
      trigger.setAttribute("aria-expanded", "false");
    },
    open() {
      closeCustomSelects(capabilityController);
      root.classList.add("is-open");
      menu.hidden = false;
      trigger.setAttribute("aria-expanded", "true");
    },
    sync() {
      for (const button of menu.querySelectorAll(".custom-select__option")) {
        button.setAttribute("aria-selected", String(state.layers.includes(button.dataset.value)));
      }
      const selected = state.layers.map((id) => capabilityById(id)).filter(Boolean);
      el("capability-count").textContent = selected.length === 1 ? "Profile" : "Custom";
      el("capability-summary").textContent = selected.length
        ? selected.map((capability) => capability.name).join(", ")
        : "Local node only";
    },
  };

  trigger.addEventListener("click", () => {
    if (root.classList.contains("is-open")) capabilityController.close();
    else capabilityController.open();
  });
  trigger.addEventListener("keydown", (event) => {
    if (!["ArrowDown", "Enter", " "].includes(event.key) || root.classList.contains("is-open")) return;
    event.preventDefault();
    capabilityController.open();
  });
  menu.addEventListener("click", (event) => {
    const option = event.target.closest(".custom-select__option");
    if (!option) return;
    const id = option.dataset.value;
    state.layers = ["full", "staked-bundler"].includes(id) ? [id] : state.layers.includes(id)
      ? state.layers.filter((layer) => layer !== id)
      : [...state.layers.filter((layer) => !["full", "staked-bundler"].includes(layer)), id];
    refreshLayerUI();
  });
  root.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    capabilityController.close();
    trigger.focus();
  });
  document.addEventListener("pointerdown", (event) => {
    if (!root.contains(event.target)) capabilityController.close();
  });

  customSelectControllers.push(capabilityController);
  capabilityController.sync();
  renderLayerStack();
}

function renderLayerStack() {
  const list = el("layer-stack");
  list.replaceChildren();
  el("advanced-toggle").setAttribute("aria-pressed", String(state.advanced));

  if (!state.layers.length) {
    const empty = document.createElement("li");
    empty.className = "layer-stack__empty";
    empty.textContent = "No added layers. This node will run locally with its measured defaults.";
    list.append(empty);
    return;
  }

  state.layers.forEach((id, index) => {
    const capability = capabilityById(id);
    if (!capability) return;
    const item = document.createElement("li");
    item.className = "layer-item";
    item.dataset.layer = id;
    item.draggable = true;

    const grip = document.createElement("span");
    grip.className = "layer-item__grip";
    grip.setAttribute("aria-hidden", "true");
    grip.textContent = "⠿";

    const icon = document.createElement("span");
    icon.className = "layer-item__icon";
    icon.setAttribute("aria-hidden", "true");
    icon.innerHTML = capabilityIcon(id);

    const copy = document.createElement("span");
    copy.className = "layer-item__copy";
    const title = document.createElement("strong");
    title.textContent = capability.name;
    const position = document.createElement("small");
    position.textContent = `Layer ${index + 1}`;
    copy.append(title, position);

    const controls = document.createElement("span");
    controls.className = "layer-item__controls";
    controls.append(
      layerActionButton("up", `Move ${capability.name} up`, "↑", index === 0),
      layerActionButton("down", `Move ${capability.name} down`, "↓", index === state.layers.length - 1),
      layerActionButton("remove", `Remove ${capability.name}`, "×"),
    );

    item.append(grip, icon, copy, controls);
    if (state.advanced) {
      const details = document.createElement("span");
      details.className = "layer-item__details";
      const label = document.createElement("small");
      label.textContent = "Adds to next.json";
      const code = document.createElement("code");
      code.textContent = capability.adds.join("\n");
      details.append(label, code);
      item.append(details);
    }
    list.append(item);
  });
}

function layerActionButton(action, label, text, disabled = false) {
  const button = document.createElement("button");
  button.type = "button";
  button.dataset.layerAction = action;
  button.setAttribute("aria-label", label);
  button.textContent = text;
  button.disabled = disabled;
  return button;
}

function refreshLayerUI() {
  capabilityController?.sync();
  renderLayerStack();
  applyLayers();
}

function moveLayer(id, offset) {
  const from = state.layers.indexOf(id);
  const to = from + offset;
  if (from < 0 || to < 0 || to >= state.layers.length) return;
  const layers = [...state.layers];
  [layers[from], layers[to]] = [layers[to], layers[from]];
  state.layers = layers;
  refreshLayerUI();
}

function moveLayerAround(sourceId, targetId, after = false) {
  if (!sourceId || sourceId === targetId) return;
  const layers = state.layers.filter((id) => id !== sourceId);
  const target = layers.indexOf(targetId);
  if (target < 0) return;
  layers.splice(target + (after ? 1 : 0), 0, sourceId);
  state.layers = layers;
  refreshLayerUI();
}

function boot() {
  renderCapabilities();
  el("tunnel-peer").value = "";
  // Bazar opens four gateway reads during bootstrap. Keep enough listeners for
  // that burst plus ordinary background traffic; routers reject excess work
  // rather than queueing it.
  el("tunnel-workers").value = "8";
  el("tunnel-impl").value = TUNNEL_IMPL;
  el("max-items").value = "1000";
  el("max-agents").value = String(OWNER_LIMIT_DEFAULT);
  el("max-spaces").value = String(OWNER_LIMIT_DEFAULT);
  showWalletOwner(walletOwnerFromHash(location.hash));
  renderZoneOptions();
  bindEvents();
  applyLayers();
  // Hints first, so the release default joins them and every one is checked at
  // once; discovery runs beside them so the list is never the only candidate.
  loadKnownTunnels().then(loadDeployment).then(() => {
    // No release default to select: the list still renders, with the URL field.
    if (state.tunnelId === "custom") selectTunnel("custom");
    if (!state.scanned && !state.scanning) runTunnelDiscovery();
  });
}

const workerCount = () => Math.max(1, Math.min(32, parseInt(el("tunnel-workers").value, 10) || 8));

/** One status pill per provider, as the wallet's node setup shows it: Checking,
 *  Unavailable, or its price once it works; then any discovery check that failed. */
function tunnelPills(peer, note) {
  const origin = tunnelOrigin(peer);
  const pills = [];
  if (origin) {
    const health = tunnelHealth.get(origin);
    const price = tunnelPrice(currentQuote(origin), workerCount());
    if (health === "broken") pills.push(pill("Unavailable", "caution"));
    else if (!health || !price) pills.push(pill("Checking", "neutral"));
    else pills.push(pill(price.label, price.kind === "free" ? "positive" : price.kind === "paid" ? "active" : "caution", price.detail));
  }
  for (const check of (note ?? "").split(", ").filter(Boolean)) pills.push(pill(check, "caution"));
  return pills;
}

function pill(text, tone, title = "") {
  const node = document.createElement("span");
  node.className = `pill pill--${tone}`;
  node.textContent = text;
  if (title) node.title = title;
  return node;
}

function renderTunnelList() {
  const list = el("tunnel-options");
  const focused = document.activeElement?.closest?.("#tunnel-options [data-tunnel]")?.dataset.tunnel;
  list.replaceChildren();
  const chosen = el("tunnel-peer").value;
  // Discovered routers answered their probe; hints show only once their check passes.
  const offered = allTunnels().filter((tunnel) => tunnel.discovered ||
    offersHint(tunnel.peer, tunnelHealth.get(tunnelOrigin(tunnel.peer)), state.tunnelId === "custom" ? "" : chosen));
  const choices = [...offered, { id: "custom", name: "Enter a provider URL", peer: chosen }];
  for (const tunnel of choices) {
    const item = document.createElement("li");
    const button = document.createElement("button");
    button.type = "button";
    button.className = "provider";
    button.dataset.tunnel = tunnel.id;
    const selected = tunnel.id === state.tunnelId;
    button.setAttribute("aria-pressed", String(selected));
    // A broken broker cannot be chosen; the one already chosen stays visible as such.
    button.disabled = !selected && tunnel.id !== "custom" &&
      tunnelHealth.get(tunnelOrigin(tunnel.peer)) === "broken";
    const name = document.createElement("span");
    name.className = "provider__name";
    name.textContent = tunnel.name;
    const pills = document.createElement("span");
    pills.className = "provider__pills";
    if (tunnel.id !== "custom" || selected) pills.append(...tunnelPills(tunnel.peer, tunnel.note));
    button.append(name, pills);
    item.append(button);
    list.append(item);
    if (tunnel.id === focused) button.focus();
  }
}

function selectTunnel(id) {
  const tunnel = id === "custom" ? null : findTunnel(id);
  state.tunnelId = tunnel ? id : "custom";
  if (tunnel) el("tunnel-peer").value = tunnel.peer;
  el("tunnel-peer-field").hidden = Boolean(tunnel);
  renderTunnelList();
  readTunnels();
}

/** Keep the list truthful when the URL is edited by hand: typing a known
 *  provider's address selects it, anything else stays on "Enter a provider URL". */
function syncTunnelPickerFromPeer() {
  const match = findTunnelByPeer(el("tunnel-peer").value);
  if (match && state.tunnelId !== match.id) selectTunnel(match.id);
  else readTunnels();
}

/** Check every listed broker once: whether it works, and what it charges. */
function readTunnels() {
  const peers = [...allTunnels().map((tunnel) => tunnel.peer), el("tunnel-peer").value];
  for (const origin of new Set(peers.map((peer) => tunnelOrigin(normalizePeer(peer))).filter(Boolean))) {
    if (tunnelReads.has(origin)) continue;
    tunnelReads.add(origin);
    checkTunnelHealth(origin).then((health) => {
      tunnelHealth.set(origin, health);
      settleTunnels();
    });
    readTunnelPricing(origin).then((quote) => {
      tunnelQuotes.set(origin, quote);
      settleTunnels();
    });
  }
}

/** One line under the list, only when it changes what the user does next: the
 *  chosen provider does not work (and the search for another, or why it
 *  stopped), or the chosen provider is paid. */
function renderTunnelNote() {
  const note = el("tunnel-note");
  const origin = tunnelOrigin(normalizePeer(el("tunnel-peer").value));
  const broken = tunnelHealth.get(origin) === "broken";
  const paid = tunnelHealth.get(origin) === "works" && currentQuote(origin)?.kind === "paid";
  note.textContent = broken
    ? state.scanning
      ? "This tunnel is unavailable. Scanning the network for other options…"
      : state.scanFailed
        ? "This tunnel is unavailable and the search didn’t finish. Search again or enter a provider URL."
        : "This tunnel is unavailable. Choose another."
    : paid ? "Paid tunnel: top it up in your wallet when you connect this node." : "";
  note.hidden = !note.textContent;
}

function settleTunnels() {
  autoPickTunnel();
  render();
}

/** The selected provider's own read, which consent binds to, else the list's read. */
function currentQuote(origin) {
  return origin === pricingPeer && pricingQuote ? pricingQuote : tunnelQuotes.get(origin);
}

/** Until the user picks, choose a provider that works: the first free one, else
 *  a paid one. When none of the listed providers works, look for more once. */
function autoPickTunnel() {
  if (state.tunnelEdited) return;
  const current = tunnelOrigin(el("tunnel-peer").value);
  if (tunnelHealth.get(current) !== "broken") return;
  const working = allTunnels().filter((tunnel) =>
    tunnelHealth.get(tunnelOrigin(tunnel.peer)) === "works" && tunnelQuotes.has(tunnelOrigin(tunnel.peer)));
  const pick = working.find((tunnel) => tunnelQuotes.get(tunnelOrigin(tunnel.peer)).kind === "free") ??
    working.find((tunnel) => tunnelQuotes.get(tunnelOrigin(tunnel.peer)).kind === "paid");
  if (pick) selectTunnel(pick.id);
  else if (!state.scanned && !state.scanning && allTunnels().every((tunnel) =>
    tunnelHealth.has(tunnelOrigin(tunnel.peer)))) runTunnelDiscovery();
}

async function runTunnelDiscovery() {
  const button = el("tunnel-discover");
  const found = el("tunnel-found");
  state.scanning = true;
  button.disabled = true;
  button.setAttribute("aria-busy", "true");
  button.title = "Looking for public tunnels…";
  found.hidden = true;
  renderTunnelNote();
  try {
    const { tunnels } = await discoverTunnels({ timeoutMs: 8000 });
    // A built-in provider that also turns up in discovery keeps its own entry,
    // with any failed check from the scan.
    const known = new Set(knownTunnels.map((tunnel) => tunnel.peer.replace(/\/+$/, "")));
    for (const tunnel of tunnels) liveTunnels.set(tunnel.peer, asTunnelEntry(tunnel));
    discoveredTunnels = tunnels
      .filter((tunnel) => !known.has(tunnel.peer))
      .map(asTunnelEntry);
    found.textContent = `${tunnels.length} found`;
    found.hidden = false;
    state.scanFailed = false;
  } catch {
    state.scanFailed = true;
  } finally {
    state.scanning = false;
    state.scanned = true;
    button.disabled = false;
    button.removeAttribute("aria-busy");
    button.title = "Find public tunnels";
    readTunnels();
    render();
  }
}

function renderZoneOptions() {
  const select = el("zone-select");
  select.replaceChildren();
  for (const zone of ZONES) {
    const option = document.createElement("option");
    option.value = zone.id;
    option.textContent = zone.name;
    select.append(option);
  }
  const custom = document.createElement("option");
  custom.value = "custom";
  custom.textContent = "Other…";
  select.append(custom);
  selectZone(ZONES[0]?.id ?? "custom");
  setupCustomSelect({
    rootId: "zone-picker",
    selectId: "zone-select",
    triggerId: "zone-trigger",
    menuId: "zone-menu",
    describe: (id) => ZONES.find((zone) => zone.id === id)?.note ?? "Enter another zone manually.",
    onSync: (option) => { el("zone-selected-label").textContent = option?.textContent ?? "Other…"; },
  });
}

function selectZone(id) {
  const select = el("zone-select");
  select.value = id;
  const zone = ZONES.find((z) => z.id === id);
  if (zone) {
    el("zone-name").value = zone.name;
    el("zone-peer").value = zone.peer;
    el("zone-note").textContent = zone.note ?? "";
  } else {
    el("zone-note").textContent = "";
  }
}

function syncNumberStepper(input) {
  const stepper = input.closest(".number-stepper");
  if (!stepper || input.value === "") return;
  const value = Number(input.value);
  const decrease = stepper.querySelector('[data-step-direction="down"]');
  const increase = stepper.querySelector('[data-step-direction="up"]');
  decrease.disabled = input.min !== "" && value <= Number(input.min);
  increase.disabled = input.max !== "" && value >= Number(input.max);
}

let typedPeerTimer;

/** The wallet that opened this page handed over its address: show it, short,
 *  instead of a box to paste it into. Change reopens the box. */
function showWalletOwner(owner) {
  el("agent-owner-known").hidden = !owner;
  el("agent-owner-field").hidden = Boolean(owner);
  el("agent-owner-help").hidden = Boolean(owner);
  el("owner-step").hidden = Boolean(owner);
  if (!owner) return;
  el("agent-owner").value = owner;
  el("agent-owner-short").textContent = `${owner.slice(0, 5)}…${owner.slice(-5)}`;
  el("agent-owner-short").title = owner;
}

function bindEvents() {
  for (const button of document.querySelectorAll("[data-zone-mode]")) {
    button.addEventListener("click", () => {
      state.zoneMode = button.dataset.zoneMode;
      for (const modeButton of document.querySelectorAll("[data-zone-mode]")) {
        modeButton.setAttribute("aria-pressed", String(modeButton === button));
      }
      applyLayers();
    });
  }
  el("advanced-toggle").addEventListener("click", () => {
    state.advanced = !state.advanced;
    renderLayerStack();
  });
  el("layer-stack").addEventListener("click", (event) => {
    const action = event.target.closest("[data-layer-action]");
    const item = action?.closest("[data-layer]");
    if (!action || !item) return;
    if (action.dataset.layerAction === "remove") {
      state.layers = state.layers.filter((id) => id !== item.dataset.layer);
      refreshLayerUI();
    } else {
      moveLayer(item.dataset.layer, action.dataset.layerAction === "up" ? -1 : 1);
    }
  });
  el("layer-stack").addEventListener("dragstart", (event) => {
    const item = event.target.closest("[data-layer]");
    if (!item) return;
    draggedLayerId = item.dataset.layer;
    item.classList.add("is-dragging");
    if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
  });
  el("layer-stack").addEventListener("dragend", (event) => {
    event.target.closest("[data-layer]")?.classList.remove("is-dragging");
    draggedLayerId = null;
  });
  el("layer-stack").addEventListener("dragover", (event) => {
    if (!event.target.closest("[data-layer]")) return;
    event.preventDefault();
  });
  el("layer-stack").addEventListener("drop", (event) => {
    const target = event.target.closest("[data-layer]");
    if (!target) return;
    event.preventDefault();
    const after = event.clientY > target.getBoundingClientRect().top + target.offsetHeight / 2;
    moveLayerAround(draggedLayerId, target.dataset.layer, after);
    draggedLayerId = null;
  });
  el("tunnel-options").addEventListener("click", (event) => {
    const button = event.target.closest("[data-tunnel]");
    if (!button || button.disabled || button.dataset.tunnel === state.tunnelId) return;
    state.tunnelEdited = true;
    const custom = button.dataset.tunnel === "custom";
    if (custom) el("tunnel-peer").value = "";
    selectTunnel(button.dataset.tunnel);
    render();
    if (custom) el("tunnel-peer").focus();
  });
  el("tunnel-discover").addEventListener("click", runTunnelDiscovery);
  // A hand-typed provider is checked once the field settles.
  el("tunnel-peer").addEventListener("change", () => syncTunnelPickerFromPeer());
  el("zone-select").addEventListener("change", (event) => {
    if (event.target.value !== "custom") selectZone(event.target.value);
    else el("zone-note").textContent = "";
    render();
  });
  for (const id of [
    "tunnel-peer", "tunnel-workers", "tunnel-impl",
    "zone-name", "zone-peer",
    "beneficiary", "max-items", "disable-hyperbuddy", "agent-owner",
    "inference-provider", "inference-key", "inference-model",
    "max-agents", "max-spaces", "no-owner-limit",
  ]) {
    el(id).addEventListener("input", (event) => {
      syncNumberStepper(event.target);
      if (event.target.id === "tunnel-peer") {
        state.tunnelEdited = true;
        clearTimeout(typedPeerTimer);
        typedPeerTimer = setTimeout(readTunnels, 600);
      }
      if (event.target.id === "no-owner-limit") {
        el("owner-limit-fields").hidden = event.target.checked;
      }
      if (event.target.id === "inference-provider") {
        el("inference-key-fields").hidden = !event.target.value || event.target.value === "apus";
        el("inference-free-note").hidden = event.target.value !== "apus";
      }
      render();
    });
  }
  for (const button of document.querySelectorAll("[data-step-target]")) {
    button.addEventListener("click", () => {
      const input = el(button.dataset.stepTarget);
      if (button.dataset.stepDirection === "up") input.stepUp();
      else input.stepDown();
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  for (const input of document.querySelectorAll(".number-stepper input")) {
    syncNumberStepper(input);
  }
  el("agent-owner-change").addEventListener("click", () => {
    showWalletOwner("");
    el("agent-owner").focus();
    el("agent-owner").select();
  });
  el("download").addEventListener("click", download);
  el("copy-inline").addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    copy();
  });
  el("preview").addEventListener("click", copy);
  el("preview").addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    copy();
  });
}

function applyLayers() {
  const active = new Set(state.layers);
  const full = active.has("full");
  const preset = full || active.has("staked-bundler");
  el("profile-description").textContent = full
    ? "Full includes your agent, free AI and optional ChatGPT or API connections."
    : "Choose the capabilities you want this node to provide.";
  el("setup-guide").hidden = !full && !active.has("ouroboros");
  el("custom-layers").hidden = preset;
  el("bundler-card").open = !full;
  el("agent-card").hidden = !full && !active.has("ouroboros");
  el("tunnel-card").hidden = !preset && !active.has("tunnel");
  el("zone-card").hidden = !active.has("zone");
  el("bundler-card").hidden = !full && !active.has("bundler") && !active.has("staked-bundler");
  el("beneficiary").placeholder = full ? "Same as your extension wallet" : "43-character Arweave address";
  el("beneficiary-help").textContent = full
    ? "Leave blank to receive bundling payments at your extension wallet, or enter another Arweave address you control."
    : "Bundling payments go to this address. Enter an address you control and check it before saving.";
  el("max-items-field").hidden = false;
  el("zone-hint").textContent = state.zoneMode === "host"
    ? "This node may create a zone. Others join it by attesting; a zone reachable only on localhost can be joined by nothing, so keep the tunnel on."
    : "Joined on boot. Admission runs a live measurement check, so only nodes with a matching attestation are admitted.";
  render();
}

let pricingPeer;
let pricingQuote;
let pricingController;
let pricingTimer;

/** A state the user waits through, not a mistake: it holds the button with a
 *  calm line and never shows as an error. */
class Waiting extends Error {}

function tunnelReview() {
  const enabled = state.layers.some((layer) => ["full", "staked-bundler", "tunnel"].includes(layer));
  const peer = enabled ? tunnelOrigin(normalizePeer(el("tunnel-peer").value)) : "";
  const workers = workerCount();
  if (peer !== pricingPeer) {
    clearTimeout(pricingTimer);
    pricingController?.abort();
    pricingController = new AbortController();
    const controller = pricingController;
    pricingQuote = null;
    pricingPeer = peer;
    if (peer) pricingTimer = setTimeout(async () => {
      const result = await readTunnelPricing(peer, { signal: controller.signal });
      if (!controller.signal.aborted) { pricingQuote = result; tunnelQuotes.set(peer, result); render(); }
    }, 180);
  }
  // Consent is the price on screen: applying with a paid provider's price
  // showing accepts it. The config built here is the one for exactly that
  // price and worker count; any change re-renders the price and the config.
  const terms = tunnelReviewKey(pricingQuote, workers);
  const health = peer ? tunnelHealth.get(peer) : "works";
  if (peer && (!pricingQuote || !health)) throw new Waiting("Checking your tunnel…");
  if (health === "broken") {
    throw new Waiting(state.scanning ? "Looking for a tunnel that works…" : "Choose a tunnel that works.");
  }
  return terms ? peer : undefined;
}

function currentChoices() {
  return {
    layers: [...state.layers],
    deployment: state.deployment,
    zoneMode: state.zoneMode,
    tunnelPeer: el("tunnel-peer").value,
    tunnelWorkers: el("tunnel-workers").value,
    tunnelImpl: el("tunnel-impl").value,
    zoneName: el("zone-name").value,
    zonePeer: el("zone-peer").value,
    beneficiary: el("beneficiary").value,
    agentOwner: el("agent-owner").value,
    inference: {
      provider: el("inference-provider").value,
      apiKey: el("inference-key").value,
      model: el("inference-model").value,
    },
    maxItems: el("max-items").value,
    // 0 is no limit; 10 is the node's own default and is not written.
    maxAgents: el("no-owner-limit").checked ? 0 : el("max-agents").value,
    maxSpaces: el("no-owner-limit").checked ? 0 : el("max-spaces").value,
    disableHyperbuddy: !el("disable-hyperbuddy").checked,
  };
}

async function loadDeployment() {
  try {
    const embedded = el("release-deployment");
    let deployment;
    if (embedded) {
      deployment = JSON.parse(embedded.textContent);
    } else {
      const response = await fetch("./deployment.json", { cache: "no-store", signal: AbortSignal.timeout(5000) });
      if (!response.ok) throw new Error("Deployment unavailable");
      deployment = await response.json();
    }
    const peer = new URL(normalizePeer(deployment.tunnel?.peer));
    if (peer.protocol !== "https:" || peer.username || peer.password || peer.search || peer.hash ||
        !["", "/"].includes(peer.pathname)) throw new Error("Invalid release tunnel");
    // render() validates the deployment together with the user's payout address
    // before enabling a download.
    state.deployment = deployment;
    if (!state.tunnelEdited) {
      // The release default is one more hint: checked like the rest, shown while selected.
      if (!findTunnelByPeer(peer.origin)) knownTunnels = [hintEntry(peer.origin), ...knownTunnels];
      selectTunnel(findTunnelByPeer(peer.origin).id);
    }
    el("deployment-status").textContent = deployment.mode === "unavailable"
      ? "This package release is not available yet. Configuration can be saved once it is ready."
      : deployment.mode === "production"
      ? "Ready for AO payments and Arweave uploads."
      : deployment.mode === "live-test"
      ? "Live upload test with real AO payments and Arweave uploads."
      : "Local test setup";
  } catch {
    state.deployment = null;
    el("deployment-status").textContent = "Deployment settings are unavailable. Download requires a valid deployment and your payout address.";
  }
  render();
}

let lastConfigText = "";
let lastPreviewText = "";

function render() {
  const error = el("build-error");
  const beneficiaryError = el("beneficiary-error");
  const needsOwner = state.layers.includes("full") || state.layers.includes("ouroboros");
  const ownerMissing = needsOwner && !el("agent-owner").value.trim();
  const nextStep = inAndee() ? "Next: Apply & close, then reopen PermawebOS." : "Next: Load JSON in PermawebOS, then Apply & close and reopen.";
  el("apply-hint").textContent = ownerMissing ? "Paste your extension wallet address to continue." : nextStep;
  renderTunnelList();
  renderTunnelNote();
  try {
    const reviewedTunnelPeer = tunnelReview();
    const config = buildConfig({ ...currentChoices(), reviewedTunnelPeer });
    const stripped = strippedKeys(config);
    if (stripped.length) {
      // Should be impossible; surfaced rather than silently shipped.
      throw new Error(`Config contains reserved keys: ${stripped.join(", ")}`);
    }
    lastConfigText = `${JSON.stringify(config, null, 2)}\n`;
    lastPreviewText = `${JSON.stringify(publicConfigPreview(config), null, 2)}\n`;
    el("preview").textContent = lastPreviewText;
    error.hidden = true;
    beneficiaryError.hidden = true;
    el("download").disabled = false;
    el("copy-inline").disabled = false;
  } catch (exc) {
    lastConfigText = "";
    lastPreviewText = "";
    el("preview").textContent = "";
    const message = exc instanceof Error ? exc.message : String(exc);
    if (exc instanceof Waiting) {
      if (!ownerMissing) el("apply-hint").textContent = message;
      error.hidden = true;
      beneficiaryError.hidden = true;
    } else if (message.includes("beneficiary")) {
      beneficiaryError.hidden = false;
      error.textContent = "Check your payout address in Bundler settings.";
      error.hidden = false;
    } else {
      error.textContent = message;
      // An untouched required field is guidance, not a failed setup attempt.
      error.hidden = ownerMissing && message.includes("wallet address");
      beneficiaryError.hidden = true;
    }
    el("download").disabled = true;
    el("copy-inline").disabled = true;
  }
}

function download() {
  if (!lastConfigText) return;
  if (inAndee()) {
    const result = window.AndeeBridge.stageNextBootConfig(lastConfigText);
    if (result !== "staged") {
      el("build-error").textContent = "The configuration could not be saved. Check its fields and try again.";
      el("build-error").hidden = false;
    }
    return;
  }
  const blob = new Blob([lastConfigText], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = "next.json";
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

async function copy() {
  if (!lastConfigText) return;
  try {
    await navigator.clipboard.writeText(lastPreviewText);
    const inlineButton = el("copy-inline");
    inlineButton.classList.add("is-copied");
    inlineButton.setAttribute("aria-label", "Copied");
    setTimeout(() => {
      inlineButton.classList.remove("is-copied");
      inlineButton.setAttribute("aria-label", "Copy generated configuration");
    }, 1600);
  } catch {
    // Clipboard is unavailable outside a secure context; selecting the preview
    // is the honest fallback rather than pretending the copy worked.
    const range = document.createRange();
    range.selectNodeContents(el("preview"));
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  }
}

initTheme();
boot();
if (inAndee()) {
  el("download-label").textContent = "Apply to your node";
  el("apply-step").replaceChildren();
  const title = document.createElement("strong");
  title.textContent = "Apply and restart. ";
  el("apply-step").append(title, "Tap Apply to your node, then Apply & close and reopen the app.");
}
