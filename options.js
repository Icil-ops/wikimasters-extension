// options.js — page de réglages (common.js est chargé avant).
// Chaque champ porte data-key (nom du réglage) et éventuellement
// data-type (int, chips, radio-bool) ; tout est enregistré dès qu'il change.

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));
let settings = {};

function toast(msg, err) {
  const t = $("#toast");
  t.textContent = msg;
  t.className = "show" + (err ? " err" : "");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.className = ""), 1600);
}

function fillSelect(el, options) {
  el.innerHTML = "";
  for (const { value, label } of options) {
    const o = document.createElement("option");
    o.value = value;
    o.textContent = label;
    el.appendChild(o);
  }
}

function buildChips(container) {
  container.innerHTML = "";
  for (const { code, label } of RARITIES) {
    const wrap = document.createElement("label");
    wrap.className = "chip";
    const input = document.createElement("input");
    input.type = "checkbox";
    input.value = code;
    const span = document.createElement("span");
    span.textContent = `${code} · ${label}`;
    wrap.append(input, span);
    container.appendChild(wrap);
  }
}

function readField(el) {
  const type = el.dataset.type;
  if (type === "chips") return $$(`[data-key="${el.dataset.key}"] input:checked`).map((i) => i.value);
  if (type === "radio-bool") {
    const c = el.querySelector("input:checked");
    return c ? c.value === "true" : settings[el.dataset.key];
  }
  if (el.type === "checkbox") return el.checked;
  if (type === "int") {
    const v = parseInt(el.value, 10);
    const min = el.min !== "" ? Number(el.min) : -Infinity;
    const max = el.max !== "" ? Number(el.max) : Infinity;
    return Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : DEFAULT_SETTINGS[el.dataset.key];
  }
  return el.value;
}

function writeField(el, value) {
  const type = el.dataset.type;
  if (type === "chips") {
    for (const i of el.querySelectorAll("input")) {
      i.checked = (value || []).includes(i.value);
      i.closest(".chip").classList.toggle("checked", i.checked);
    }
  } else if (type === "radio-bool") {
    for (const i of el.querySelectorAll("input")) {
      i.checked = String(value) === i.value;
      i.closest(".radio-card").classList.toggle("checked", i.checked);
    }
  } else if (el.type === "checkbox") el.checked = !!value;
  else el.value = String(value);
}

function refreshDependent() {
  for (const el of $$(".depends")) {
    const dep = el.dataset.depends;
    const on = dep ? settings[dep] !== false : true;
    const valueOnlyOff = el.classList.contains("value-only") && !settings.valueMode;
    el.classList.toggle("off", !on || valueOnlyOff);
    el.style.display = valueOnlyOff ? "none" : "";
  }
  const every = document.getElementById("everyHoursField");
  if (every) every.style.display = Number(settings.auctionCheckMinutes) > 0 ? "none" : "";
  $("#discardChipsTitle").textContent = settings.valueMode
    ? "Défausser aussi les cartes sans aucune vente dans ces raretés"
    : "Raretés à défausser";
  $("#discardChipsHint").textContent = settings.valueMode
    ? "Une carte qui n'a jamais été vendue n'a pas de valeur de revente connue."
    : "Toutes les cartes de ces raretés sont défaussées, sauf les cartes protégées.";
  const pct = settings.discountBelowRecommendedPercent;
  const bid = Math.max(settings.auctionMinPrice || 1, Math.round((56 * (100 - pct)) / 100));
  $("#priceExample").textContent = `Exemple : prix moyen 56 W → mise de départ ${bid} W.`;
}

async function save(el) {
  const key = el.dataset.key;
  const value = readField(el);
  const patch = { [key]: value };
  if (key === "discardRarities" || key === "auctionRarities") {
    const other = key === "discardRarities" ? settings.auctionRarities : settings.discardRarities;
    const clash = value.filter((r) => other.includes(r));
    if (clash.length && !settings.valueMode) {
      toast(`${clash.join(", ")} ne peut pas être à la fois défaussée et vendue`, true);
      writeField(el, settings[key]);
      return;
    }
  }
  Object.assign(settings, patch);
  await chrome.storage.local.set(patch);
  chrome.runtime.sendMessage({ type: "rebuildAlarms" }).catch(() => {});
  writeField(el, value);
  refreshDependent();
  toast("Enregistré ✓");
}

async function load() {
  settings = { ...DEFAULT_SETTINGS, ...(await chrome.storage.local.get(Object.keys(DEFAULT_SETTINGS))) };
  for (const el of $$("[data-key]")) writeField(el, settings[el.dataset.key]);
  refreshDependent();
}

function init() {
  fillSelect($("#auctionDurationMinutes"), AUCTION_DURATIONS);
  fillSelect(
    $("#auctionFallbackMinRarity"),
    RARITIES.filter((r) => !["PC", "C"].includes(r.code)).map((r) => ({ value: r.code, label: `${r.code} · ${r.label}` }))
  );
  fillSelect(
    $("#dailyMaintenanceHour"),
    Array.from({ length: 24 }, (_, h) => ({ value: h, label: `${String(h).padStart(2, "0")}:00` }))
  );
  for (const c of $$('[data-type="chips"]')) buildChips(c);

  for (const el of $$("[data-key]")) {
    const handler = () => save(el);
    if (el.dataset.type === "chips" || el.dataset.type === "radio-bool") el.addEventListener("change", handler);
    else if (el.tagName === "SELECT" || el.type === "checkbox") el.addEventListener("change", handler);
    else el.addEventListener("change", handler); // champs numériques : à la validation
  }

  $("#resetBtn").addEventListener("click", async () => {
    const { logs } = await chrome.storage.local.get(["logs"]);
    await chrome.storage.local.set({ ...DEFAULT_SETTINGS, logs: logs || [] });
    await load();
    chrome.runtime.sendMessage({ type: "rebuildAlarms" }).catch(() => {});
    toast("Réglages recommandés remis ✓");
  });
  $("#clearLogsBtn").addEventListener("click", async () => {
    await chrome.storage.local.set({ logs: [] });
    toast("Journal vidé ✓");
  });
  $("#clearPricesBtn").addEventListener("click", async () => {
    const all = await chrome.storage.local.get(null);
    const keys = Object.keys(all).filter((k) => k.startsWith("price:") || k.startsWith("bought:"));
    await chrome.storage.local.remove(keys.concat(["valuation"]));
    toast(`${keys.length} prix effacés`);
  });

  load();
}

init();
