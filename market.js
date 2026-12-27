// market.js — tableau de bord "Marché & ventes"
const $ = (id) => document.getElementById(id);
const f = (n) => Math.round(n).toLocaleString("fr-FR");
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
let sortKey = "margin";
let sortDir = -1;
let data = {};

function inTime(iso) {
  const ms = Date.parse(iso) - Date.now();
  if (!(ms > 0)) return "terminée";
  const m = Math.round(ms / 60000);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h} h ${String(m % 60).padStart(2, "0")}` : `${Math.floor(h / 24)} j ${h % 24} h`;
}
const pill = (r) => `<span class="pill r-${esc(r)}">${esc(r)}</span>`;

function buildRarityChips() {
  const wrap = $("oppRarities");
  for (const { code } of RARITIES) {
    const l = document.createElement("label");
    l.className = "chip checked";
    l.innerHTML = `<input type="checkbox" value="${code}" checked /> ${code}`;
    l.querySelector("input").addEventListener("change", (e) => {
      l.classList.toggle("checked", e.target.checked);
      renderOpps();
    });
    wrap.appendChild(l);
  }
}

function renderOpps() {
  const scan = data.marketScan;
  $("scanMeta").textContent = scan
    ? `analyse de ${new Date(scan.at).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" })} · ${scan.examined} enchères examinées, ${scan.priced} avec prix`
    : "pas encore d'analyse";
  const rar = new Set([...document.querySelectorAll("#oppRarities input:checked")].map((i) => i.value));
  const minMargin = Number($("fMargin").value) || 0;
  const bal = data.wikibidousBalance;
  let list = (scan && scan.opportunities) || [];
  list = list.filter(
    (o) =>
      rar.has(o.rarity) &&
      o.margin >= minMargin &&
      Date.parse(o.endAt) > Date.now() &&
      (!$("fBudget").checked || bal == null || o.cost <= bal) &&
      (!$("fOwned").checked || !o.owned)
  );
  list.sort((a, b) => {
    const va = sortKey === "endAt" ? Date.parse(a.endAt) : a[sortKey];
    const vb = sortKey === "endAt" ? Date.parse(b.endAt) : b[sortKey];
    return (va > vb ? 1 : va < vb ? -1 : 0) * sortDir;
  });
  $("kOpps").textContent = list.length;
  $("opps").innerHTML = list
    .slice(0, 100)
    .map(
      (o) => `<tr>
        <td class="title" title="${esc(o.title)}">${esc(o.title)}${o.owned ? ' <span class="muted">(déjà à toi)</span>' : ""}</td>
        <td>${pill(o.rarity)}</td>
        <td class="num">${f(o.cost)} W${o.hasBid ? ' <span class="muted">(offre)</span>' : ""}</td>
        <td class="num">${f(o.avg)} W</td>
        <td class="num good">+${f(o.margin)} W</td>
        <td class="num">${Math.round(o.pct * 100)} %</td>
        <td class="num">${inTime(o.endAt)}</td>
        <td><a class="go" target="_blank" href="${SITE_ORIGIN}/marketplace/${encodeURIComponent(o.id)}">Voir ↗</a></td>
      </tr>`
    )
    .join("");
  $("oppsEmpty").hidden = list.length > 0;
}

function renderSales() {
  const ev = data.salesLog || [];
  const sold = ev.filter((e) => e.sold);
  const revenue = sold.reduce((a, e) => a + (e.final || 0), 0);
  $("kRevenue").textContent = `${f(revenue)} W`;
  $("kRate").textContent = ev.length ? `${Math.round((sold.length / ev.length) * 100)} %` : "—";
  const prem = sold.filter((e) => e.base > 0).map((e) => e.final / e.base);
  $("kPremium").textContent = prem.length ? `×${(prem.reduce((a, b) => a + b, 0) / prem.length).toFixed(2)}` : "—";

  const ml = data.myListings;
  $("kSelling").textContent = ml ? `${ml.selling.length}/${ml.max}` : "—";
  $("listMeta").textContent = ml ? `mis à jour ${new Date(ml.at).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" })}` : "";
  const rows = (ml && ml.selling) || [];
  $("selling").innerHTML = rows
    .map(
      (a) => `<tr><td class="title">${pill(a.rarity)} ${esc(a.title)}</td><td class="num">${f(a.base)} W</td>
      <td class="num">${a.bid != null ? `<span class="good">${f(a.bid)} W</span>` : '<span class="muted">aucune</span>'}</td>
      <td class="num">${inTime(a.endAt)}</td></tr>`
    )
    .join("");
  $("sellingEmpty").hidden = rows.length > 0;

  const by = {};
  for (const e of ev) {
    const b = (by[e.rarity] = by[e.rarity] || { n: 0, sold: 0, rev: 0 });
    b.n++;
    if (e.sold) {
      b.sold++;
      b.rev += e.final || 0;
    }
  }
  const order = RARITIES.map((r) => r.code).filter((r) => by[r]);
  $("bars").innerHTML = order
    .map((r) => {
      const b = by[r];
      const pct = Math.round((b.sold / b.n) * 100);
      return `<div>${pill(r)}<span class="bar"><i style="width:${pct}%"></i></span><span class="muted">${pct} % · ${b.sold}/${b.n} · ${f(b.rev)} W</span></div>`;
    })
    .join("");
  $("barsEmpty").hidden = order.length > 0;

  const recent = ev.slice(-40).reverse();
  $("events").innerHTML = recent
    .map(
      (e) => `<tr><td class="muted">${new Date(e.at).toLocaleString("fr-FR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })}</td>
      <td class="title">${esc(e.title)}</td><td>${pill(e.rarity)}</td><td class="num">${f(e.base)} W</td>
      <td class="num">${e.sold ? `<span class="good">vendue ${f(e.final)} W</span>` : '<span class="bad">invendue</span>'}</td></tr>`
    )
    .join("");
  $("eventsEmpty").hidden = recent.length > 0;

  const s = { ...DEFAULT_SETTINGS, ...data.settings };
  const maxUnsold = Math.max(1, Number(s.maxUnsoldAttempts) || 3);
  const minPrice = Math.max(1, Number(s.auctionMinPrice) || 1);
  const step = Number(s.repriceStepPercent) || 20;
  const hopeless = Object.values(data.salesMemory || {}).filter(
    (r) => r.unsoldStreak >= maxUnsold && Math.max(minPrice, Math.round((r.lastUnsoldBase || 0) * (1 - step / 100))) <= minPrice
  );
  $("hopeless").innerHTML = hopeless
    .map((r) => `<tr><td class="title">${esc(r.title)}</td><td>${pill(r.rarity)}</td><td class="num">${r.unsoldStreak}</td><td class="num">${f(r.lastUnsoldBase || 0)} W</td></tr>`)
    .join("");
  $("hopelessEmpty").hidden = hopeless.length > 0;
}

function renderFlips() {
  const bids = Object.entries(data.autoBids || {}).map(([id, b]) => ({ id, ...b }));
  const flips = data.flipCards || {};
  const rows = bids
    .sort((a, b) => (b.at || 0) - (a.at || 0))
    .slice(0, 60)
    .map((b) => {
      const won = !!b.won;
      const pending = won && flips[b.cardId];
      const state = won
        ? pending
          ? `<span class="good">gagnée ${f(b.paid || b.lastBid)} W · à revendre</span>`
          : `<span class="muted">gagnée · revendue</span>`
        : Date.parse(b.endAt) > Date.now()
        ? `en cours (${inTime(b.endAt)})`
        : '<span class="muted">terminée</span>';
      return `<tr><td class="title">${esc(b.title)}</td><td>${pill(b.rarity)}</td><td class="num">${f(b.lastBid)} W</td><td class="num">${f(b.cap)} W</td><td class="num">${f(b.value)} W</td><td class="num">${state}</td></tr>`;
    });
  $("flips").innerHTML = rows.join("");
  $("flipsEmpty").hidden = rows.length > 0;
  $("flipMeta").textContent = `${Object.keys(flips).length} carte(s) à revendre`;
}

async function load() {
  const keys = ["marketScan", "salesLog", "salesMemory", "myListings", "wikibidousBalance", "autoBids", "flipCards"];
  data = await chrome.storage.local.get(keys);
  data.settings = await chrome.storage.local.get(Object.keys(DEFAULT_SETTINGS));
  if (data.settings.marketMinMargin != null && !$("fMargin").dataset.touched) $("fMargin").value = data.settings.marketMinMargin;
  renderOpps();
  renderSales();
  renderFlips();
}

function toast(msg) {
  $("toast").textContent = msg;
  $("toast").className = "show";
  setTimeout(() => ($("toast").className = ""), 1800);
}

buildRarityChips();
for (const id of ["fMargin", "fBudget", "fOwned"]) {
  $(id).addEventListener("input", () => {
    $(id).dataset.touched = "1";
    renderOpps();
  });
}
document.querySelectorAll("th[data-sort]").forEach((th) =>
  th.addEventListener("click", () => {
    const k = th.dataset.sort;
    sortDir = sortKey === k ? -sortDir : k === "title" || k === "cost" || k === "endAt" ? 1 : -1;
    sortKey = k;
    renderOpps();
  })
);
document.querySelectorAll("button[data-task]").forEach((b) =>
  b.addEventListener("click", () => {
    chrome.runtime.sendMessage({ type: "runNow", task: b.dataset.task }).catch(() => {});
    toast(b.dataset.task === "market" ? "Analyse lancée (1 à 5 min selon le site)…" : "Vérification lancée…");
  })
);
chrome.storage.onChanged.addListener((ch, area) => {
  if (area !== "local") return;
  if (["marketScan", "salesLog", "salesMemory", "myListings", "wikibidousBalance", "autoBids", "flipCards"].some((k) => ch[k])) load();
});
setInterval(() => {
  renderOpps();
  renderSales();
}, 30000);
load();
