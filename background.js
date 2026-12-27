// background.js — service worker (Manifest V3) : planification, file de
// tâches, exécution en fond (ou via un onglet épinglé en repli), journal.
importScripts("common.js", "engine.js");

const ALARM_OPEN_PACKS = "wm_open_packs";
const ALARM_DAILY = "wm_daily_maintenance";
const ALARM_AUCTION = "wm_auction";
const ALARM_WATCHDOG = "wm_watchdog";
const ALARM_ESTIMATE = "wm_estimate";
const ALARM_CHECK = "wm_auction_check";
const ALARM_MARKET = "wm_market";
const ALARM_AUTOBID = "wm_autobid";
// Tâches fréquentes et silencieuses : elles n'écrivent dans le journal que
// s'il se passe quelque chose.
const QUIET_TASKS = new Set(["auctionCheck", "autoBid"]);
const TASK_TIMEOUT_MS = 20 * 60 * 1000;
const LABELS = {
  openPacks: "ouverture des paquets",
  discard: "défausse",
  auction: "enchères",
  diagnostic: "diagnostic",
  estimate: "estimation de la valeur",
  auctionCheck: "suivi des ventes",
  market: "analyse du marché",
  autoBid: "surenchère automatique",
};

// ======================================================================
// Réglages, journal, badge, notifications
// ======================================================================
async function getSettings() {
  const s = await chrome.storage.local.get(Object.keys(DEFAULT_SETTINGS));
  return { ...DEFAULT_SETTINGS, ...s };
}

// Écritures du journal sérialisées (sinon des lignes se perdent quand
// plusieurs messages arrivent en même temps).
let logChain = Promise.resolve();
function addLog(text) {
  logChain = logChain
    .then(async () => {
      const stamp = new Date().toLocaleString("fr-FR");
      const { logs = [] } = await chrome.storage.local.get(["logs"]);
      logs.push(`[${stamp}] ${text}`);
      while (logs.length > 400) logs.shift();
      await chrome.storage.local.set({ logs });
    })
    .catch(() => {});
  return logChain;
}

async function notify(message, { force = false, urgent = false, target = "/pulls" } = {}) {
  try {
    const { notifyOnRun } = await chrome.storage.local.get(["notifyOnRun"]);
    if (!force && notifyOnRun === false) return;
    chrome.notifications.create("wm_" + target + "_" + Date.now(), {
      type: "basic",
      iconUrl: "icons/icon128.png",
      title: "WikiMasters Autopilot",
      message,
      priority: urgent ? 2 : 0,
      requireInteraction: urgent,
    });
  } catch (_) {}
}

chrome.notifications.onClicked.addListener((id) => {
  const m = id.match(/^wm_(\/[^_]*)_/);
  chrome.tabs.create({ url: SITE_ORIGIN + (m ? m[1] : "/pulls") });
  chrome.notifications.clear(id);
});

async function refreshBadge() {
  const { runState, attention } = await chrome.storage.local.get(["runState", "attention"]);
  if (attention && Object.keys(attention).length) {
    chrome.action.setBadgeText({ text: "!" });
    chrome.action.setBadgeBackgroundColor({ color: "#e67e22" });
  } else if (runState) {
    chrome.action.setBadgeText({ text: "…" });
    chrome.action.setBadgeBackgroundColor({ color: "#2ecc71" });
  } else {
    chrome.action.setBadgeText({ text: "" });
  }
}

async function setAttention(kind, message) {
  const { attention = {} } = await chrome.storage.local.get(["attention"]);
  const isNew = !attention[kind];
  attention[kind] = { message, at: Date.now() };
  await chrome.storage.local.set({ attention });
  await refreshBadge();
  if (isNew) notify(message, { force: true, urgent: true, target: kind === "auth" ? "/" : "/pulls" });
}

async function clearAttention(kind) {
  const { attention = {} } = await chrome.storage.local.get(["attention"]);
  if (!attention[kind]) return;
  delete attention[kind];
  await chrome.storage.local.set({ attention });
  await refreshBadge();
}

// ======================================================================
// Alarmes
// ======================================================================
chrome.runtime.onInstalled.addListener(async () => {
  const current = await chrome.storage.local.get(null);
  const merged = { ...DEFAULT_SETTINGS };
  for (const k of Object.keys(DEFAULT_SETTINGS)) if (k in current) merged[k] = current[k];
  // Nouveaux réglages par défaut importants appliqués une seule fois aux
  // installations existantes (voir SETTINGS_MIGRATIONS dans common.js).
  const from = Number(current.settingsVersion) || (current.logs ? 1 : SETTINGS_VERSION);
  for (let v = from + 1; v <= SETTINGS_VERSION; v++) Object.assign(merged, SETTINGS_MIGRATIONS[v] || {});
  merged.settingsVersion = SETTINGS_VERSION;
  // Anciennes clés (v1/v2 pilotées par clics) devenues inutiles
  await chrome.storage.local.remove(["task", "taskTabId", "taskStartedAt", "maxActiveListings", "priceMode", "pricePercent", "runState", "taskQueue"]);
  await chrome.storage.local.set(merged);
  await rebuildAlarms();
  await refreshBadge();
});

chrome.runtime.onStartup.addListener(async () => {
  await chrome.storage.local.remove(["runState"]);
  await rebuildAlarms();
  await refreshBadge();
  pump();
  setTimeout(() => catchUpDaily(), 20000);
});

async function rebuildAlarms() {
  const s = await getSettings();
  await chrome.alarms.clear(ALARM_OPEN_PACKS);
  await chrome.alarms.clear(ALARM_DAILY);
  await chrome.alarms.clear(ALARM_AUCTION);
  await chrome.alarms.clear(ALARM_ESTIMATE);
  await chrome.alarms.clear(ALARM_CHECK);
  await chrome.alarms.clear(ALARM_MARKET);
  await chrome.alarms.clear(ALARM_AUTOBID);

  if (s.enableOpenPacks !== false) {
    const period = Math.max(15, Number(s.openPacksIntervalMinutes) || 60);
    chrome.alarms.create(ALARM_OPEN_PACKS, { delayInMinutes: 1, periodInMinutes: period });
  }
  chrome.alarms.create(ALARM_DAILY, {
    when: nextOccurrenceOf(Number(s.dailyMaintenanceHour) || 0),
    periodInMinutes: 24 * 60,
  });
  const checkMin = Number(s.auctionCheckMinutes) || 0;
  if (s.enableAuction !== false && checkMin > 0) {
    // Le suivi des ventes remet des cartes en vente dès qu'un emplacement
    // se libère : il remplace le passage "toutes les N heures".
    chrome.alarms.create(ALARM_CHECK, { delayInMinutes: 1, periodInMinutes: Math.max(1, checkMin) });
  } else if (s.enableAuction !== false && Number(s.auctionEveryHours) > 0) {
    chrome.alarms.create(ALARM_AUCTION, {
      delayInMinutes: 2,
      periodInMinutes: Math.max(1, Number(s.auctionEveryHours)) * 60,
    });
  }
  if (Number(s.estimateEveryHours) > 0) {
    chrome.alarms.create(ALARM_ESTIMATE, {
      delayInMinutes: 3,
      periodInMinutes: Math.max(1, Number(s.estimateEveryHours)) * 60,
    });
  }
  if (s.marketScanEnabled && Number(s.marketScanMinutes) > 0) {
    chrome.alarms.create(ALARM_MARKET, { delayInMinutes: 5, periodInMinutes: Math.max(10, Number(s.marketScanMinutes)) });
  }
  if (s.autoBidEnabled) {
    chrome.alarms.create(ALARM_AUTOBID, { delayInMinutes: 1, periodInMinutes: Math.max(2, Number(s.autoBidEveryMinutes) || 5) });
  }
  chrome.alarms.create(ALARM_WATCHDOG, { periodInMinutes: 5 });
}

function nextOccurrenceOf(hour) {
  const now = new Date();
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, 0, 0, 0);
  if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1);
  return next.getTime();
}

const todayKey = () => new Date().toLocaleDateString("fr-CA"); // AAAA-MM-JJ local

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  const keys = ["enableOpenPacks", "openPacksIntervalMinutes", "dailyMaintenanceHour", "enableAuction", "auctionEveryHours", "estimateEveryHours", "auctionCheckMinutes", "marketScanEnabled", "marketScanMinutes", "autoBidEnabled", "autoBidEveryMinutes"];
  if (keys.some((k) => changes[k])) rebuildAlarms();
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === ALARM_WATCHDOG) return watchdog();
  const s = await getSettings();
  if (s.enabled === false) return;

  if (alarm.name === ALARM_OPEN_PACKS && s.enableOpenPacks !== false) {
    enqueue("openPacks");
    catchUpDaily();
  }
  if (alarm.name === ALARM_DAILY) runDaily();
  if (alarm.name === ALARM_ESTIMATE) enqueue("estimate");
  if (alarm.name === ALARM_CHECK && s.enableAuction !== false) enqueue("auctionCheck");
  if (alarm.name === ALARM_MARKET && s.marketScanEnabled) enqueue("market");
  if (alarm.name === ALARM_AUTOBID && s.autoBidEnabled) enqueue("autoBid");
  if (alarm.name === ALARM_AUCTION && s.enableAuction !== false) {
    // En mode valeur, les prix sont rafraîchis juste avant de vendre.
    if (s.valueMode) await enqueue("estimate");
    enqueue("auction");
  }
});

async function runDaily() {
  const s = await getSettings();
  if (s.enabled === false) return;
  await chrome.storage.local.set({ lastDailyRun: todayKey() });
  // L'estimation passe en premier : elle remplit le cache de prix utilisé
  // ensuite par la défausse et les enchères en mode "valeur".
  if (s.dailyEstimate !== false || s.valueMode) await enqueue("estimate");
  if (s.enableDiscard !== false) await enqueue("discard");
  if (s.enableAuction !== false && !(Number(s.auctionEveryHours) > 0)) await enqueue("auction");
}

// Rattrapage : si Chrome était fermé à l'heure prévue, la maintenance du
// jour est lancée dès que possible.
async function catchUpDaily() {
  const s = await getSettings();
  if (s.enabled === false) return;
  const { lastDailyRun } = await chrome.storage.local.get(["lastDailyRun"]);
  if (lastDailyRun === todayKey()) return;
  if (new Date().getHours() < (Number(s.dailyMaintenanceHour) || 0)) return;
  addLog("Maintenance quotidienne manquée (navigateur fermé ?) → rattrapage.");
  runDaily();
}

// ======================================================================
// File de tâches : une seule à la fois, les suivantes attendent.
// ======================================================================
// Verrou : les lectures/écritures de la file sont sérialisées pour ne pas
// perdre une tâche quand plusieurs demandes arrivent en même temps.
let queueLock = Promise.resolve();
function withQueueLock(fn) {
  const p = queueLock.then(fn);
  queueLock = p.catch(() => {});
  return p;
}

async function enqueue(task) {
  await withQueueLock(async () => {
    const { taskQueue = [], runState } = await chrome.storage.local.get(["taskQueue", "runState"]);
    if ((runState && runState.task === task) || taskQueue.includes(task)) return;
    taskQueue.push(task);
    await chrome.storage.local.set({ taskQueue });
  });
  pump();
}

async function dequeue() {
  return withQueueLock(async () => {
    const { taskQueue = [] } = await chrome.storage.local.get(["taskQueue"]);
    const task = taskQueue.shift();
    await chrome.storage.local.set({ taskQueue });
    return task;
  });
}

let pumping = false;
async function pump() {
  if (pumping) return;
  pumping = true;
  try {
    for (;;) {
      const { runState } = await chrome.storage.local.get(["runState"]);
      if (runState) {
        if (!isStale(runState)) return; // une tâche tourne déjà
        addLog(`La tâche « ${LABELS[runState.task]} » ne répond plus, abandon.`);
        if (runState.mode === "tab" && runState.createdTab) chrome.tabs.remove(runState.tabId).catch(() => {});
        await chrome.storage.local.remove(["runState"]);
        await refreshBadge();
      }
      const task = await dequeue();
      if (!task) return;
      await startTask(task);
      // En mode onglet, la tâche se termine par un message : on s'arrête ici,
      // finishTask() relancera la file.
      const { runState: rs } = await chrome.storage.local.get(["runState"]);
      if (rs) return;
    }
  } finally {
    pumping = false;
  }
}

// Une tâche est considérée comme bloquée si :
// - elle dépasse le délai maximum, ou
// - elle tournait en fond mais le service worker a redémarré entre-temps, ou
// - elle tournait dans un onglet qui ne donne plus signe de vie depuis 2 min.
let activeRunId = null;
const cancelled = new Set();
function isStale(rs) {
  if (Date.now() - rs.startedAt > TASK_TIMEOUT_MS) return true;
  if (rs.mode === "background" && activeRunId !== rs.runId) return true;
  if (rs.mode === "tab" && Date.now() - (rs.lastBeat || rs.startedAt) > 2 * 60 * 1000) return true;
  return false;
}

async function watchdog() {
  const { runState } = await chrome.storage.local.get(["runState"]);
  if (runState && isStale(runState)) {
    await finishTask(runState.runId, { error: "la tâche ne répondait plus (site trop lent ou onglet fermé)" });
  } else if (!runState) {
    pump();
  }
}

async function beat(runId) {
  const { runState } = await chrome.storage.local.get(["runState"]);
  if (runState && runState.runId === runId) {
    await chrome.storage.local.set({ runState: { ...runState, lastBeat: Date.now() } });
  }
}

// Garde le service worker éveillé pendant une tâche (appel d'API extension
// périodique = méthode documentée par Chrome).
let keepAliveTimer = null;
function keepAlive(on) {
  if (on && !keepAliveTimer) keepAliveTimer = setInterval(() => chrome.runtime.getPlatformInfo(() => {}), 20000);
  if (!on && keepAliveTimer) {
    clearInterval(keepAliveTimer);
    keepAliveTimer = null;
  }
}

async function startTask(task) {
  const s = await getSettings();
  const runId = `${task}_${Date.now()}`;
  activeRunId = runId;
  await chrome.storage.local.set({ runState: { task, runId, startedAt: Date.now(), mode: "background" } });
  await refreshBadge();
  keepAlive(true);
  if (!QUIET_TASKS.has(task)) addLog(`▶ ${LABELS[task]}${s.dryRun && task !== "openPacks" ? " (mode simulation)" : ""}`);

  if (s.executionMode !== "tab") {
    try {
      const result = await WMEngine.run(task, makeCtx(WMEngine.makeApi(SITE_ORIGIN), s, runId));
      await finishTask(runId, { result });
      return;
    } catch (e) {
      if (!e.isAuth) {
        await finishTask(runId, { error: e.message });
        return;
      }
      addLog("Session non transmise en arrière-plan → passage par un petit onglet épinglé.");
    }
  }

  try {
    await startInTab(task, runId, s);
  } catch (e) {
    await finishTask(runId, { error: e.message });
  }
}

function makeCtx(api, settings, runId) {
  return {
    api,
    settings,
    log: (m) => addLog(m),
    attention: (kind, msg) => setAttention(kind, msg),
    clearAttention: (kind) => clearAttention(kind),
    checkCancel: () => {
      if (cancelled.has(runId)) throw new Error("annulé par l'utilisateur");
    },
  };
}

// ---- Repli : exécution dans un onglet épinglé, inactif, tout à gauche ----
async function startInTab(task, runId, s) {
  const { workerTabId } = await chrome.storage.local.get(["workerTabId"]);
  let tab = null;
  let created = false;
  if (workerTabId != null) tab = await chrome.tabs.get(workerTabId).catch(() => null);
  if (tab && !(tab.url || tab.pendingUrl || "").startsWith(SITE_ORIGIN)) tab = null; // ne jamais détourner un onglet de l'utilisateur
  if (!tab) {
    tab = await chrome.tabs.create({ url: SITE_ORIGIN + "/collection", active: false, pinned: true, index: 0 });
    created = true;
    await chrome.storage.local.set({ workerTabId: tab.id });
  }
  const rs = (await chrome.storage.local.get(["runState"])).runState || {};
  await chrome.storage.local.set({
    runState: { ...rs, mode: "tab", tabId: tab.id, createdTab: created, lastBeat: Date.now() },
  });

  await waitTabComplete(tab.id, 90000);
  // Le content script peut mettre un instant à être prêt
  let ready = false;
  for (let i = 0; i < 20 && !ready; i++) {
    ready = await chrome.tabs
      .sendMessage(tab.id, { type: "ping" })
      .then((r) => !!(r && r.ok))
      .catch(() => false);
    if (!ready) await new Promise((r) => setTimeout(r, 1500));
  }
  if (!ready) throw new Error("l'onglet WikiMasters n'a pas répondu (site trop lent ?)");
  await chrome.tabs.sendMessage(tab.id, { type: "runTask", task, runId, settings: s });
}

function waitTabComplete(tabId, timeout) {
  return new Promise((resolve) => {
    const done = () => {
      chrome.tabs.onUpdated.removeListener(listener);
      clearTimeout(t);
      resolve();
    };
    const listener = (id, info) => {
      if (id === tabId && info.status === "complete") done();
    };
    const t = setTimeout(done, timeout);
    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs.get(tabId).then((tab) => tab.status === "complete" && done()).catch(done);
  });
}

// Après chaque vérification des ventes : notification des ventes et
// remise en vente immédiate dans les emplacements libérés.
async function afterAuctionCheck(r, s) {
  if (r.sold) notify(`💰 ${r.sold} carte(s) vendue(s) : +${r.revenue} W`);
  if (!r.free || s.enabled === false || s.enableAuction === false) return;
  const { auctionIdleUntil = 0 } = await chrome.storage.local.get(["auctionIdleUntil"]);
  if (!r.sold && !r.unsold && Date.now() < auctionIdleUntil) return;
  addLog(`${r.free} emplacement(s) d'enchère libre(s) → remise en vente.`);
  if (s.valueMode) await enqueue("estimate");
  await enqueue("auction");
}

async function marketAlert(best, s) {
  if (!s.marketAlert || best.margin < (Number(s.marketAlertMargin) || 60)) return;
  const { notifiedAuctions = {}, wikibidousBalance } = await chrome.storage.local.get(["notifiedAuctions", "wikibidousBalance"]);
  if (notifiedAuctions[best.id]) return;
  if (wikibidousBalance != null && best.cost > wikibidousBalance) return;
  notifiedAuctions[best.id] = Date.now();
  const keys = Object.keys(notifiedAuctions);
  if (keys.length > 500) delete notifiedAuctions[keys[0]];
  await chrome.storage.local.set({ notifiedAuctions });
  notify(`📈 Bonne affaire : "${best.title}" (${best.rarity}) à ${best.cost} W, vaut ≈ ${best.avg} W (+${best.margin} W)`, {
    force: true,
    target: "/marketplace/" + best.id,
  });
}

// Compteurs du jour affichés dans le panneau
async function bumpStats(task, result) {
  if (!result) return;
  const { stats = {} } = await chrome.storage.local.get(["stats"]);
  const day = todayKey();
  const st = stats.day === day ? stats : { day, packs: 0, discarded: 0, listed: 0, sold: 0, revenue: 0 };
  st.sold = st.sold || 0;
  st.revenue = st.revenue || 0;
  if (task === "auctionCheck") {
    st.sold += result.sold || 0;
    st.revenue += result.revenue || 0;
    st.flipProfit = (st.flipProfit || 0) + (result.flipProfit || 0);
  }
  if (task === "autoBid") st.bids = (st.bids || 0) + (result.bids || 0);
  if (task === "openPacks") st.packs += result.opened || 0;
  if (task === "discard") st.discarded += result.discarded || 0;
  if (task === "auction" && !result.simulated) st.listed += result.listed || 0;
  await chrome.storage.local.set({ stats: st });
}

async function finishTask(runId, { result, error } = {}) {
  const { runState } = await chrome.storage.local.get(["runState"]);
  if (!runState || runState.runId !== runId) return;
  const task = runState.task;
  const s = await getSettings();

  if (error) {
    addLog(`✘ ${LABELS[task]} : ${error}`);
    if (/Session WikiMasters inaccessible/.test(error)) {
      setAttention("auth", "Connecte-toi à WikiMasters dans Chrome pour que l'automatisation fonctionne.");
    }
    notify(`Échec : ${LABELS[task]} (${error})`);
  } else {
    if (!QUIET_TASKS.has(task)) addLog(`✔ ${LABELS[task]} terminé`);
    clearAttention("auth");
    if (task === "auction" && result && result.listed) notify(`Enchères : ${result.listed} carte(s) mise(s) en vente`);
    else if (task === "discard" && result && result.discarded) notify(`Défausse : ${result.discarded} carte(s)`);
    await bumpStats(task, result);
    // Nouvelles cartes → on estime leur prix tout de suite (seules les
    // cartes inconnues sont demandées au site, le reste vient du cache).
    if (task === "openPacks" && result && result.opened > 0 && (s.valueMode || s.showPriceBadges)) {
      await enqueue("estimate");
    }
    if (task === "auctionCheck" && result) await afterAuctionCheck(result, s);
    if (task === "auction" && result) {
      // Rien d'éligible à vendre : inutile de réessayer à chaque vérification.
      const until = result.target > 0 && result.listed === 0 ? Date.now() + 60 * 60 * 1000 : 0;
      await chrome.storage.local.set({ auctionIdleUntil: until });
    }
    if (task === "market" && result && result.best) await marketAlert(result.best, s);
    if (task === "autoBid" && result && result.endpointError) {
      await chrome.storage.local.set({ autoBidEnabled: false });
    } else if (task === "autoBid") {
      clearAttention("autoBid");
    }
  }

  if (runState.mode === "tab" && runState.createdTab && s.closeTabAfterTask) {
    chrome.tabs.remove(runState.tabId).catch(() => {});
  }
  if (activeRunId === runId) activeRunId = null;
  await chrome.storage.local.remove(["runState"]);
  if (!QUIET_TASKS.has(task) || error) {
    await chrome.storage.local.set({ lastRun: { task, at: Date.now(), ok: !error, error: error || null, result: result || null } });
  }
  if (task === "auction") {
    await chrome.storage.local.set({
      lastAuction: { at: Date.now(), ok: !error, listed: result ? result.listed : 0, target: result ? result.target : 0, reason: error || (result && result.reason) || null },
    });
  }
  keepAlive(false);
  await refreshBadge();
  pump();
}

// ======================================================================
// Messages : content script, popup, page de réglages
// ======================================================================
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return;
  switch (msg.type) {
    case "log":
      addLog(msg.msg);
      if (msg.runId) beat(msg.runId);
      break;
    case "heartbeat":
      beat(msg.runId);
      break;
    case "attention":
      setAttention(msg.kind, msg.message);
      break;
    case "clearAttention":
      clearAttention(msg.kind);
      break;
    case "humanVerified":
      // Tu viens de valider la vérification du site toi-même : on reprend
      // l'ouverture des paquets sans attendre le prochain passage.
      chrome.storage.local.get(["attention"]).then(async ({ attention = {} }) => {
        if (!attention.humanVerification) return;
        await clearAttention("humanVerification");
        const s = await getSettings();
        if (s.resumeAfterVerification !== false && s.enabled !== false) {
          addLog("Vérification validée par toi → reprise de l'ouverture des paquets.");
          enqueue("openPacks");
        }
      });
      break;
    case "taskFinished":
      finishTask(msg.runId, { result: msg.result, error: msg.error });
      break;
    case "runNow":
      enqueue(msg.task);
      sendResponse({ ok: true });
      break;
    case "cancel":
      chrome.storage.local.get(["runState"]).then(({ runState }) => {
        chrome.storage.local.set({ taskQueue: [] });
        if (!runState) return;
        cancelled.add(runState.runId);
        if (runState.mode === "tab" && runState.tabId != null) {
          chrome.tabs.sendMessage(runState.tabId, { type: "cancel", runId: runState.runId }).catch(() => {});
        }
        finishTask(runState.runId, { error: "annulé par l'utilisateur" });
      });
      break;
    case "rebuildAlarms":
      rebuildAlarms();
      break;
  }
});
