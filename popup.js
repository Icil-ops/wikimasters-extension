// popup.js — panneau rapide
const TOGGLES = ["enabled", "enableOpenPacks", "enableDiscard", "enableAuction", "dryRun"];
const LABELS = {
  openPacks: "ouverture des paquets",
  discard: "défausse",
  auction: "enchères",
  diagnostic: "diagnostic",
  estimate: "estimation des prix",
  auctionCheck: "suivi des ventes",
  market: "analyse du marché",
};
const $ = (id) => document.getElementById(id);
const f = (n) => Math.round(n).toLocaleString("fr-FR");

$("ver").textContent = "v" + chrome.runtime.getManifest().version;

function fmtTime(ts) {
  const d = new Date(ts);
  const sameDay = d.toDateString() === new Date().toDateString();
  return (
    (sameDay ? "" : d.toLocaleDateString("fr-FR", { weekday: "short" }) + " ") +
    d.toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" })
  );
}

async function init() {
  const s = { ...DEFAULT_SETTINGS, ...(await chrome.storage.local.get(TOGGLES)) };
  for (const key of TOGGLES) {
    const el = $(key);
    el.checked = !!s[key];
    el.addEventListener("change", async () => {
      await chrome.storage.local.set({ [key]: el.checked });
      chrome.runtime.sendMessage({ type: "rebuildAlarms" }).catch(() => {});
      render();
    });
  }
  // Journal ouvert/fermé mémorisé
  try {
    $("logDetails").open = localStorage.getItem("wmap-logs-open") === "1";
    $("logDetails").addEventListener("toggle", () => localStorage.setItem("wmap-logs-open", $("logDetails").open ? "1" : "0"));
  } catch (_) {}
  render();
}

function sparkline(hist) {
  const svg = $("spark");
  svg.innerHTML = "";
  const pts = hist.slice(-30).map((h) => h.total);
  if (pts.length < 2) return;
  const min = Math.min(...pts);
  const max = Math.max(...pts);
  const W = 110;
  const H = 38;
  const xy = pts.map((v, i) => [
    (i / (pts.length - 1)) * (W - 4) + 2,
    H - 4 - ((v - min) / (max - min || 1)) * (H - 8),
  ]);
  const d = xy.map((p, i) => (i ? "L" : "M") + p[0].toFixed(1) + " " + p[1].toFixed(1)).join(" ");
  const up = pts[pts.length - 1] >= pts[0];
  const color = up ? "#2ecc71" : "#e57373";
  svg.innerHTML =
    `<path d="${d} L${xy[xy.length - 1][0]} ${H} L${xy[0][0]} ${H} Z" fill="${color}" opacity=".12"/>` +
    `<path d="${d}" fill="none" stroke="${color}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>` +
    `<circle cx="${xy[xy.length - 1][0]}" cy="${xy[xy.length - 1][1]}" r="2.6" fill="${color}"/>`;
}

function renderCapital(st) {
  const v = st.valuation;
  const bal = st.wikibidousBalance;
  if (!v && bal == null) return;
  const coll = v ? v.total : 0;
  $("capBig").innerHTML = `${f(coll + (bal || 0))} <small>W</small>`;
  const hist = st.valuationHistory || [];
  let trend = "";
  if (hist.length >= 2) {
    const d = hist[hist.length - 1].total - hist[hist.length - 2].total;
    trend = ` <span class="trend ${d >= 0 ? "up" : "down"}">${d >= 0 ? "▲ +" : "▼ "}${f(d)}</span>`;
  }
  const parts = [];
  parts.push(bal != null ? `Solde <b>${f(bal)} W</b>` : "Solde inconnu");
  parts.push(v ? `collection ≈ <b>${f(coll)} W</b>${trend}` : "collection pas encore estimée");
  let line2 = "";
  if (v) {
    line2 =
      `${v.priced} carte(s) estimée(s)` +
      (v.unknown ? `, ${v.unknown} en attente` : "") +
      ` · ${fmtTime(v.at)}`;
  }
  $("capSub").innerHTML = parts.join(" · ") + (line2 ? `<br>${line2}` : "");
  sparkline(hist);

  if (v && v.top && v.top.length) {
    $("topWrap").hidden = false;
    $("top").innerHTML = "";
    for (const t of v.top.slice(0, 4)) {
      const row = document.createElement("div");
      const a = document.createElement("span");
      a.className = "t";
      a.textContent = `${t.title} · ${t.rarity}${t.count > 1 ? ` ×${t.count}` : ""}`;
      const b = document.createElement("span");
      b.className = "v";
      b.textContent = `≈ ${f(t.value)} W`;
      row.append(a, b);
      $("top").appendChild(row);
    }
  }
}

async function render() {
  const st = await chrome.storage.local.get([
    "runState", "taskQueue", "attention", "lastRun", "logs", "dryRun", "enabled",
    "valuation", "valuationHistory", "wikibidousBalance", "stats", "lastAuction", "autoBidEnabled",
  ]);
  renderCapital(st);

  const today = new Date().toLocaleDateString("fr-CA");
  const stats = st.stats && st.stats.day === today ? st.stats : { packs: 0, listed: 0, discarded: 0, sold: 0, revenue: 0 };
  $("stRevenue").textContent = "+" + f(stats.revenue || 0);
  $("stSoldLbl").textContent = `W de ventes auj. (${stats.sold || 0} carte${(stats.sold || 0) > 1 ? "s" : ""})`;
  $("stPacks").textContent = stats.packs;
  $("stListed").textContent = stats.listed;
  $("stDiscarded").textContent = stats.discarded;

  // Bandeaux
  const banners = $("banners");
  banners.innerHTML = "";
  for (const [kind, info] of Object.entries(st.attention || {})) {
    const div = document.createElement("div");
    div.className = "banner warn";
    div.textContent = "⚠ " + info.message;
    const btn = document.createElement("button");
    btn.textContent = kind === "auth" ? "Ouvrir WikiMasters" : "Ouvrir la page Paquets";
    btn.onclick = () => chrome.tabs.create({ url: SITE_ORIGIN + (kind === "auth" ? "/" : "/pulls") });
    div.append(document.createElement("br"), btn);
    banners.appendChild(div);
  }
  if (st.dryRun) {
    const div = document.createElement("div");
    div.className = "banner sim";
    div.textContent = "🧪 Mode simulation : la défausse et les enchères sont seulement écrites dans le journal.";
    banners.appendChild(div);
  }

  // Statut
  const alarms = await chrome.alarms.getAll();
  const lines = [];
  if (st.enabled === false) lines.push("<b>⏸ Automatisation en pause.</b>");
  if (st.runState) lines.push(`<span class="spin"></span><b>${LABELS[st.runState.task] || st.runState.task}</b> en cours${st.runState.mode === "tab" ? " (onglet épinglé)" : ""}`);
  if (st.taskQueue && st.taskQueue.length) lines.push(`Ensuite : ${st.taskQueue.map((t) => LABELS[t] || t).join(", ")}`);
  const next = [];
  const a = (n) => alarms.find((x) => x.name === n);
  if (a("wm_open_packs")) next.push(`paquets ${fmtTime(a("wm_open_packs").scheduledTime)}`);
  if (a("wm_auction_check")) next.push(`ventes ${fmtTime(a("wm_auction_check").scheduledTime)}`);
  if (a("wm_auction")) next.push(`enchères ${fmtTime(a("wm_auction").scheduledTime)}`);
  if (a("wm_market")) next.push(`marché ${fmtTime(a("wm_market").scheduledTime)}`);
  if (a("wm_estimate")) next.push(`prix ${fmtTime(a("wm_estimate").scheduledTime)}`);
  if (a("wm_daily_maintenance")) next.push(`défausse ${fmtTime(a("wm_daily_maintenance").scheduledTime)}`);
  if (next.length && st.enabled !== false) lines.push("Prochains passages : " + next.join(" · "));
  if (st.lastRun && !st.runState) {
    lines.push(
      `Dernière tâche : ${LABELS[st.lastRun.task] || st.lastRun.task} à ${fmtTime(st.lastRun.at)} — ` +
        (st.lastRun.ok ? "✔ OK" : `✘ ${st.lastRun.error || "échec"}`)
    );
  }
  if (st.lastAuction) {
    const la = st.lastAuction;
    lines.push(
      `Enchères (${fmtTime(la.at)}) : ` +
        (la.listed ? `✔ ${la.listed} mise(s) en vente` : la.target === 0 && !la.reason ? "emplacements pleins" : `⚠ ${la.reason || "rien mis en vente"}`)
    );
  }
  if (stats.bids || stats.flipProfit) {
    lines.push(`Achat-revente aujourd'hui : ${stats.bids || 0} enchère(s) placée(s)${stats.flipProfit ? `, ${stats.flipProfit >= 0 ? "+" : ""}${f(stats.flipProfit)} W de bénéfice` : ""}`);
  }
  $("status").innerHTML = lines.join("<br>");
  $("cancelBtn").disabled = !st.runState;
  renderLogs(st.logs || []);
}

function renderLogs(logs) {
  const box = $("logs");
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 30;
  box.textContent = logs.length ? logs.slice(-80).join("\n") : "En attente…";
  if (atBottom || !box.dataset.init) box.scrollTop = box.scrollHeight;
  box.dataset.init = "1";
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes.logs) renderLogs(changes.logs.newValue || []);
  const keys = ["runState", "taskQueue", "attention", "lastRun", "valuation", "wikibidousBalance", "stats", "dryRun"];
  if (keys.some((k) => changes[k])) render();
});

document.querySelectorAll("button[data-task]").forEach((btn) => {
  btn.addEventListener("click", () => {
    chrome.runtime.sendMessage({ type: "runNow", task: btn.dataset.task }).catch(() => {});
    btn.disabled = true;
    setTimeout(() => (btn.disabled = false), 1500);
  });
});
$("cancelBtn").addEventListener("click", () => chrome.runtime.sendMessage({ type: "cancel" }).catch(() => {}));
$("openOptions").addEventListener("click", () => chrome.runtime.openOptionsPage());
$("openMarket").addEventListener("click", () => chrome.tabs.create({ url: chrome.runtime.getURL("market.html") }));
$("copyLogs").addEventListener("click", async (ev) => {
  ev.preventDefault();
  ev.stopPropagation();
  const { logs = [] } = await chrome.storage.local.get(["logs"]);
  await navigator.clipboard.writeText(logs.slice(-200).join("\n"));
  $("copyLogs").textContent = "copié ✓";
});

init();
