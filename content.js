// content.js — exécute une tâche depuis un onglet WikiMasters.
// Utilisé seulement en repli (ou si tu choisis le mode "onglet épinglé") :
// le moteur (engine.js) envoie les mêmes requêtes que l'interface du site,
// depuis la page, donc avec ta session. Aucun clic simulé, aucune
// navigation : l'onglet peut rester en arrière-plan.

(function () {
  const running = new Set();
  const cancelled = new Set();

  const send = (msg) => chrome.runtime.sendMessage(msg).catch(() => {});

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || !msg.type) return;
    if (msg.type === "ping") {
      sendResponse({ ok: true });
      return;
    }
    if (msg.type === "cancel") {
      cancelled.add(msg.runId);
      return;
    }
    if (msg.type === "runTask") {
      sendResponse({ accepted: true });
      if (running.has(msg.runId)) return;
      running.add(msg.runId);
      runTask(msg);
    }
  });

  // ====================================================================
  // Étiquettes de valeur sur la page Collection
  // ====================================================================
  // Chaque carte affichée reçoit une petite étiquette "≈ 56 W" (prix moyen
  // du marché). Un encart en bas à droite résume la valeur estimée de la
  // collection + ton solde de wikibidous. Les prix viennent du cache
  // partagé avec l'extension ; les cartes affichées qui n'ont pas encore de
  // prix sont estimées progressivement (option dans les réglages).
  const overlay = {
    index: null, // clé "titre|rareté" → entrée de collection
    indexAt: 0,
    entries: [],
    prices: new Map(),
    pricing: false,
    settings: null,
    api: null,
    scheduled: false,
  };

  const onCollectionPage = () => location.pathname.startsWith("/collection");
  const keyOf = (title, rarity) => `${title}|${rarity || ""}`;
  const fmt = (n) => Math.round(n).toLocaleString("fr-FR");

  function injectStyles() {
    if (document.getElementById("wmap-style")) return;
    const st = document.createElement("style");
    st.id = "wmap-style";
    st.textContent = `
      .wmap-badge{position:absolute;top:34px;left:8px;z-index:31;pointer-events:none;
        font:600 11px/1 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;
        padding:4px 7px;border-radius:999px;background:rgba(10,10,10,.82);color:#ddd;
        border:1px solid rgba(255,255,255,.15);box-shadow:0 1px 4px rgba(0,0,0,.4);white-space:nowrap}
      .wmap-badge.hi{color:#2ecc71;border-color:#2ecc71}
      .wmap-badge.mid{color:#f1c40f;border-color:rgba(241,196,15,.6)}
      .wmap-badge.lo{color:#999}
      .wmap-badge.none{color:#777;font-weight:500}
      .wmap-chip{position:fixed;right:16px;bottom:84px;z-index:9999;max-width:320px;
        font:12px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;color:#eee;
        background:rgba(18,18,18,.95);border:1px solid #2ecc71;border-radius:10px;padding:10px 12px;
        box-shadow:0 4px 18px rgba(0,0,0,.5)}
      .wmap-chip b{color:#2ecc71;font-size:14px}
      .wmap-chip .muted{color:#888;font-size:11px}
      .wmap-chip button{margin-top:6px;background:transparent;color:#2ecc71;border:1px solid #2ecc71;
        border-radius:6px;padding:3px 8px;font-size:11px;cursor:pointer}
      .wmap-chip .x{position:absolute;top:4px;right:8px;cursor:pointer;color:#666}
      @media (min-width:1024px){.wmap-chip{bottom:16px}}`;
    document.documentElement.appendChild(st);
  }

  let lastBalance = null;
  function readBalance() {
    const btn = document.querySelector('button[aria-label*="WikiBidous" i]');
    const n = btn && parseInt((btn.textContent || "").replace(/\D/g, ""), 10);
    if (!Number.isFinite(n)) return lastBalance;
    if (n !== lastBalance) {
      lastBalance = n;
      chrome.storage.local.set({ wikibidousBalance: n, wikibidousBalanceAt: Date.now() });
    }
    return n;
  }

  function cardFaces() {
    return Array.from(document.querySelectorAll('main button[aria-label*="favoris" i]'))
      .map((b) => b.parentElement && b.parentElement.parentElement)
      .filter((f) => f && f.querySelector("h3"));
  }

  function faceInfo(face) {
    const title = face.querySelector("h3").textContent.trim();
    const badge = Array.from(face.children).find((c) => /^(L|UR|SR|R|PC|C)$/.test((c.textContent || "").trim()));
    return { title, rarity: badge ? badge.textContent.trim() : null };
  }

  function entryForFace(face) {
    if (!overlay.index) return null;
    const { title, rarity } = faceInfo(face);
    return overlay.index.get(keyOf(title, rarity)) || overlay.index.get(keyOf(title, ""));
  }

  function renderBadges() {
    const s = overlay.settings;
    const sellMin = Number(s.valueSellMin) || 20;
    const low = Number(s.valueDiscardBelow) || 5;
    for (const face of cardFaces()) {
      const e = entryForFace(face);
      let el = face.querySelector(":scope > .wmap-badge");
      if (!e) {
        if (el) el.remove();
        continue;
      }
      const p = overlay.prices.get(WMEngine.priceKey(e));
      let text;
      let cls;
      if (!p) {
        text = overlay.pricing && s.autoPriceVisible ? "≈ …" : "≈ ?";
        cls = "none";
      } else if (p.avg == null) {
        text = "pas de vente";
        cls = "none";
      } else {
        text = `≈ ${fmt(p.avg)} W`;
        cls = p.avg >= sellMin ? "hi" : p.avg < low ? "lo" : "mid";
      }
      if (!el) {
        el = document.createElement("div");
        face.appendChild(el);
      }
      el.className = "wmap-badge " + cls;
      if (el.textContent !== text) el.textContent = text;
      el.title = p && p.avg != null ? `Prix moyen du marché (${p.sales || "?"} vente(s))` : "";
    }
    renderChip();
  }

  function renderChip() {
    let chip = document.getElementById("wmap-chip");
    if (!onCollectionPage() || !overlay.index || sessionStorage.getItem("wmap-chip-closed")) {
      if (chip) chip.remove();
      return;
    }
    const val = WMEngine.computeValuation(overlay.entries, overlay.prices, overlay.settings);
    const balance = readBalance();
    if (!chip) {
      chip = document.createElement("div");
      chip.id = "wmap-chip";
      chip.className = "wmap-chip";
      document.body.appendChild(chip);
    }
    const unknown = val.unknown;
    const sig = [val.total, val.priced, val.noSales, unknown, val.gems.length, balance].join("|");
    if (chip.dataset.sig === sig) return;
    chip.dataset.sig = sig;
    chip.innerHTML = "";
    const x = document.createElement("span");
    x.className = "x";
    x.textContent = "×";
    x.onclick = () => {
      sessionStorage.setItem("wmap-chip-closed", "1");
      chip.remove();
    };
    const l1 = document.createElement("div");
    l1.innerHTML = `Collection ≈ <b>${fmt(val.total)} W</b>`;
    const l2 = document.createElement("div");
    l2.className = "muted";
    l2.textContent =
      (balance != null ? `Solde ${fmt(balance)} W · capital ≈ ${fmt(val.total + balance)} W · ` : "") +
      `${val.priced} estimée(s), ${val.noSales} sans vente` +
      (unknown ? `, ${unknown} en attente` : "");
    chip.append(x, l1, l2);
    if (val.gems.length) {
      const g = document.createElement("div");
      g.className = "muted";
      g.textContent = overlay.settings.valueMode
        ? `💎 ${val.gems.length} commune(s)/peu commune(s) valent ≥ ${overlay.settings.valueSellMin} W : elles seront vendues, pas défaussées`
        : `💎 ${val.gems.length} carte(s) « à défausser » valent ≥ ${overlay.settings.valueSellMin} W (active la défausse selon la valeur)`;
      chip.appendChild(g);
    }
    if (unknown) {
      const btn = document.createElement("button");
      btn.textContent = "Estimer toute la collection";
      btn.onclick = () => {
        chrome.runtime.sendMessage({ type: "runNow", task: "estimate" }).catch(() => {});
        btn.textContent = "Estimation lancée (voir le journal)";
        btn.disabled = true;
      };
      chip.appendChild(btn);
    }
  }

  let indexLoading = null;
  async function ensureIndex(force) {
    // 1) Affichage immédiat à partir de la dernière copie gardée en mémoire
    if (!overlay.index) {
      const { collectionSnapshot } = await chrome.storage.local.get(["collectionSnapshot"]);
      if (collectionSnapshot && Array.isArray(collectionSnapshot.entries) && collectionSnapshot.entries.length) {
        await setIndex(collectionSnapshot.entries);
      }
    }
    // 2) Mise à jour depuis le site (en arrière-plan si on a déjà un index)
    const fresh = overlay.fromApi && Date.now() - overlay.indexAt < 5 * 60 * 1000;
    if (!force && fresh) return;
    if (!indexLoading) {
      indexLoading = (async () => {
        try {
          const { entries } = await WMEngine.fetchCollection({ api: overlay.api, log: () => {} });
          await setIndex(entries);
          overlay.fromApi = true;
          scheduleRender();
          priceVisible();
        } finally {
          indexLoading = null;
        }
      })();
    }
    if (!overlay.index) await indexLoading;
    else indexLoading.catch(() => {});
  }

  async function setIndex(entries) {
    const idx = new Map();
    for (const e of entries) {
      const t = WMEngine.titleOf(e);
      idx.set(keyOf(t, WMEngine.rarityOf(e)), e);
      if (!idx.has(keyOf(t, ""))) idx.set(keyOf(t, ""), e);
    }
    overlay.entries = entries;
    overlay.index = idx;
    overlay.indexAt = Date.now();
    // Prix déjà connus (même anciens) pour un affichage immédiat
    const keys = [...new Set(entries.filter((e) => e.card && e.card.id).map(WMEngine.priceKey))].filter(
      (k) => !overlay.prices.has(k)
    );
    const cached = keys.length ? await chrome.storage.local.get(keys) : {};
    for (const [k, v] of Object.entries(cached)) overlay.prices.set(k, v);
  }

  async function priceVisible() {
    const s = overlay.settings;
    if (!s.autoPriceVisible || overlay.pricing) return;
    const maxAge = Math.max(1, Number(s.priceCacheHours) || 24) * 3600 * 1000;
    const visible = cardFaces()
      .map(entryForFace)
      .filter(Boolean)
      .filter((e) => {
        const p = overlay.prices.get(WMEngine.priceKey(e));
        return !p || Date.now() - p.at > maxAge;
      });
    if (!visible.length) return;
    overlay.pricing = true;
    renderBadges();
    try {
      await WMEngine.getPrices(
        {
          api: overlay.api,
          log: () => {},
          onPrice: (k, p) => {
            overlay.prices.set(k, p);
            scheduleRender();
          },
        },
        visible,
        { maxAgeMs: maxAge, budget: 60, concurrency: 2 }
      );
    } catch (_) {
      /* site indisponible : on réessaiera plus tard */
    } finally {
      overlay.pricing = false;
      scheduleRender();
    }
  }

  function scheduleRender() {
    if (overlay.scheduled) return;
    overlay.scheduled = true;
    setTimeout(() => {
      overlay.scheduled = false;
      if (onCollectionPage()) renderBadges();
      else renderChip();
    }, 250);
  }

  let lastRefresh = 0;
  async function refreshOverlay() {
    if (!onCollectionPage()) return renderChip();
    const s = { ...DEFAULT_SETTINGS, ...(await chrome.storage.local.get(Object.keys(DEFAULT_SETTINGS))) };
    overlay.settings = s;
    if (!s.showPriceBadges) {
      document.querySelectorAll(".wmap-badge, #wmap-chip").forEach((n) => n.remove());
      return;
    }
    injectStyles();
    overlay.api = overlay.api || WMEngine.makeApi(location.origin);
    try {
      // Nouvelles cartes à l'écran (paquet ouvert entre-temps) → on relit la collection
      const unknownFace = overlay.index && cardFaces().some((f) => !entryForFace(f));
      const force = unknownFace && Date.now() - overlay.indexAt > 60 * 1000;
      await ensureIndex(force);
    } catch (_) {
      return; // site indisponible pour le moment
    }
    renderBadges();
    priceVisible();
  }

  function startOverlay() {
    let timer = null;
    const obs = new MutationObserver((muts) => {
      // on ignore les changements causés par nos propres étiquettes / encart
      const ours = (n) => {
        const el = n && (n.nodeType === 1 ? n : n.parentElement);
        return !!(el && el.closest && el.closest("#wmap-chip, .wmap-badge"));
      };
      const isOurNode = (n) => n.nodeType === 1 && (n.id === "wmap-chip" || n.classList.contains("wmap-badge"));
      if (muts.every((m) => ours(m.target) || [...m.addedNodes, ...m.removedNodes].every(isOurNode))) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (Date.now() - lastRefresh < 400) return;
        lastRefresh = Date.now();
        refreshOverlay();
      }, 500);
    });
    obs.observe(document.body, { childList: true, subtree: true });
    refreshOverlay();
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local") return;
      let touched = false;
      for (const [k, c] of Object.entries(changes)) {
        if (k.startsWith("price:") && c.newValue) {
          overlay.prices.set(k, c.newValue);
          touched = true;
        }
      }
      if (touched) scheduleRender();
      if (changes.showPriceBadges || changes.valueSellMin || changes.valueDiscardBelow) refreshOverlay();
    });
  }

  // ====================================================================
  // Vérification humaine du site (page Paquets)
  // ====================================================================
  // L'extension ne la remplit jamais à ta place. Elle repère simplement
  // quand elle apparaît (pour te prévenir) et quand tu l'as validée (pour
  // reprendre aussitôt l'ouverture des paquets).
  function startVerificationWatch() {
    let seen = false;
    setInterval(() => {
      if (!location.pathname.startsWith("/pulls")) return;
      const present = /je ne suis pas un robot|v[ée]rification rapide/i.test(document.body.innerText || "");
      if (present && !seen) {
        seen = true;
        send({
          type: "attention",
          kind: "humanVerification",
          message: "Vérification humaine demandée par WikiMasters : coche « Je ne suis pas un robot » puis « Continuer » sur la page Paquets.",
        });
      } else if (!present && seen) {
        seen = false;
        send({ type: "humanVerified" });
      }
    }, 1500);
  }

  // ====================================================================
  // Cartes achetées aux enchères
  // ====================================================================
  // Quand tu enchéris / achètes une carte sur le Marché, son titre est noté
  // pour qu'elle ne soit jamais remise en vente ni défaussée par l'extension.
  function startPurchaseWatch() {
    document.addEventListener(
      "click",
      (ev) => {
        if (!location.pathname.startsWith("/marketplace")) return;
        const btn = ev.target && ev.target.closest && ev.target.closest("button");
        if (!btn) return;
        const label = (btn.textContent || "").trim();
        if (!/ench[ée]rir|surench|acheter|miser|placer (une|l'|mon) (offre|ench)/i.test(label)) return;
        if (/mettre aux ench/i.test(label)) return;
        let node = btn;
        let title = null;
        while (node && node !== document.body && !title) {
          const h = node.querySelector && node.querySelector("h1, h2, h3");
          if (h && h.textContent.trim()) title = h.textContent.trim();
          node = node.parentElement;
        }
        if (!title) return;
        chrome.storage.local.get(["boughtTitles"]).then(({ boughtTitles = {} }) => {
          boughtTitles[title] = Date.now();
          const keys = Object.keys(boughtTitles);
          if (keys.length > 2000) delete boughtTitles[keys[0]];
          chrome.storage.local.set({ boughtTitles });
        });
      },
      true
    );
  }

  function startAll() {
    startOverlay();
    startVerificationWatch();
    startPurchaseWatch();
  }
  if (document.body) startAll();
  else document.addEventListener("DOMContentLoaded", startAll);

  async function runTask({ task, runId, settings }) {
    const heartbeat = setInterval(() => send({ type: "heartbeat", runId }), 15000);
    const ctx = {
      api: WMEngine.makeApi(location.origin),
      settings,
      log: (m) => {
        console.log("[WikiMasters Autopilot]", m);
        send({ type: "log", msg: m, runId });
      },
      attention: (kind, message) => send({ type: "attention", kind, message }),
      clearAttention: (kind) => send({ type: "clearAttention", kind }),
      checkCancel: () => {
        if (cancelled.has(runId)) throw new Error("annulé par l'utilisateur");
      },
    };
    try {
      const result = await WMEngine.run(task, ctx);
      send({ type: "taskFinished", runId, task, result });
    } catch (e) {
      send({ type: "taskFinished", runId, task, error: (e && e.message) || String(e) });
    } finally {
      clearInterval(heartbeat);
      running.delete(runId);
    }
  }
})();
