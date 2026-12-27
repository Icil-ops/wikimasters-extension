// engine.js — logique métier de WikiMasters Autopilot.
//
// Tout passe par les requêtes internes du site (les mêmes que celles
// qu'envoie l'interface quand tu cliques), au lieu de simuler des clics :
//   GET  /api/my-collection?sort=rarity&page=N&stats=0   → ta collection (50 cartes/page)
//   POST /api/packs/open                                  → ouvre un paquet
//   POST /api/user-cards/bulk-discard {card_ids:[...]}    → défausse
//   GET  /api/marketplace/mine                            → enchères actives / maximum
//   GET  /api/marketplace/cards/:cardId/sales?scope=summary → prix "Moyenne" du marché
//   POST /api/marketplace {card_id, base_amount, duration_minutes} → crée une enchère
//
// Ce fichier est chargé à la fois par le service worker (mode "en fond",
// sans onglet) et par le content script (mode "onglet épinglé", utilisé en
// repli si le navigateur n'envoie pas ta session depuis l'arrière-plan).

(function (root) {
  "use strict";

  const RARITY_ORDER = ["L", "UR", "SR", "R", "PC", "C"];
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const rand = (a, b) => a + Math.random() * (b - a);

  class AuthError extends Error {
    constructor(status) {
      super("Session WikiMasters inaccessible (HTTP " + status + ")");
      this.isAuth = true;
      this.status = status;
    }
  }

  // ------------------------------------------------------------------
  // Client HTTP tolérant aux lenteurs et aux bugs du site :
  // - timeout par requête (le site met parfois 8 s+ à répondre),
  // - relances avec délai croissant sur 5xx / 429 / 408 et sur les 404
  //   aléatoires observés sur les GET,
  // - une requête d'écriture (POST) qui expire n'est JAMAIS rejouée à
  //   l'aveugle : l'appelant vérifie d'abord si elle a abouti.
  // ------------------------------------------------------------------
  function makeApi(baseUrl) {
    return async function api(path, opts = {}) {
      const method = opts.method || "GET";
      const isWrite = method !== "GET";
      const maxAttempts = opts.retries != null ? opts.retries + 1 : isWrite ? 3 : 5;
      const timeoutMs = opts.timeoutMs || 45000;
      const validate = opts.validate || null;
      let lastErr = null;

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), timeoutMs);
        let res, text;
        try {
          res = await fetch(baseUrl + path, {
            method,
            credentials: "include",
            cache: "no-store",
            headers: opts.body !== undefined ? { "Content-Type": "application/json" } : undefined,
            body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
            signal: ctrl.signal,
          });
          text = await res.text();
        } catch (e) {
          clearTimeout(timer);
          if (isWrite) {
            const err = new Error("Pas de réponse du site (" + (e.name === "AbortError" ? "délai dépassé" : "réseau") + ")");
            err.ambiguous = true;
            throw err;
          }
          lastErr = new Error(e.name === "AbortError" ? "délai dépassé" : "erreur réseau");
          if (attempt < maxAttempts) await sleep(backoff(attempt));
          continue;
        }
        clearTimeout(timer);

        let json = null;
        try {
          json = text ? JSON.parse(text) : {};
        } catch (_) {
          json = null;
        }

        // Vérification humaine demandée par le site : ce n'est ni une panne
        // ni un problème de connexion, on rend la main tout de suite.
        if (json && json.human_verification_required) return { ok: false, status: res.status, data: json };

        if (res.status === 401 || res.status === 403) throw new AuthError(res.status);

        if (json === null) {
          // Réponse HTML : page de connexion (session absente) ou page d'erreur de l'hébergeur.
          if (/login|connexion|sign-?in/i.test(res.url) || /<form[^>]*(login|password)/i.test(text)) {
            throw new AuthError(res.status);
          }
          lastErr = new Error("réponse illisible du site (HTTP " + res.status + ")");
        } else if (res.ok && (!validate || validate(json))) {
          return { ok: true, status: res.status, data: json };
        } else if (res.ok) {
          lastErr = new Error("réponse incomplète du site");
        } else {
          const transient =
            res.status >= 500 || res.status === 429 || res.status === 408 || (!isWrite && res.status === 404);
          if (json && json.error) json.error = cleanErr(json.error);
          if (!transient) return { ok: false, status: res.status, data: json };
          lastErr = new Error((json && json.error) || "HTTP " + res.status);
          lastErr.status = res.status;
          lastErr.data = json;
        }
        if (attempt < maxAttempts) await sleep(backoff(attempt));
      }
      throw lastErr || new Error("échec inconnu");
    };
  }

  // Les erreurs du site contiennent parfois une page HTML entière (ex. :
  // "525: SSL handshake failed" renvoyé par l'hébergeur de la base de
  // données). On n'en garde qu'un résumé lisible pour le journal.
  function cleanErr(msg) {
    const s = String(msg == null ? "" : msg);
    if (!/</.test(s)) return s.slice(0, 160);
    const title = s.match(/<title>([^<]*)<\/title>/i);
    if (title) return "erreur temporaire du serveur : " + title[1].trim().slice(0, 100);
    return "erreur temporaire du serveur";
  }

  function backoff(attempt) {
    return Math.min(30000, 2000 * Math.pow(2, attempt - 1)) + rand(0, 1200);
  }

  // ------------------------------------------------------------------
  // Collection
  // ------------------------------------------------------------------
  async function fetchCollection(ctx) {
    const entries = [];
    const pendingTrade = new Set();
    let pageSize = 0;
    for (let page = 0; page < 400; page++) {
      const r = await ctx.api(`/api/my-collection?sort=rarity&page=${page}&stats=0`, {
        validate: (j) => Array.isArray(j.collection),
      });
      if (!r.ok) throw new Error("Impossible de lire la collection (HTTP " + r.status + ")");
      const list = r.data.collection;
      (r.data.pendingTradeCardIds || []).forEach((id) => pendingTrade.add(id));
      entries.push(...list);
      if (page === 0) pageSize = list.length;
      if (list.length === 0 || list.length < pageSize) break;
      await sleep(rand(250, 600));
    }
    // Copie allégée gardée en mémoire : permet d'afficher les prix sur la
    // page Collection instantanément, avant même que le site ait répondu.
    try {
      const snap = entries.map((e) => ({
        id: e.id,
        card_id: e.card_id,
        count: e.count,
        starred: e.starred,
        is_shiny: e.is_shiny,
        card: e.card && { id: e.card.id, rarity: e.card.rarity, wikipedia_title: e.card.wikipedia_title },
      }));
      await (ctx.store || defaultStore()).set({ collectionSnapshot: { at: Date.now(), entries: snap } });
    } catch (_) {
      /* confort uniquement */
    }
    // Cartes achetées aux enchères (repérées lors de tes enchères sur le
    // site ou via l'historique des ventes) : jamais revendues ni défaussées.
    try {
      const { boughtCards = {}, boughtTitles = {}, flipCards = {} } = await (ctx.store || defaultStore()).get([
        "boughtCards",
        "boughtTitles",
        "flipCards",
      ]);
      pendingTrade.boughtCards = new Set(Object.keys(boughtCards));
      pendingTrade.boughtTitles = new Set(Object.keys(boughtTitles));
      pendingTrade.flipCards = new Set(Object.keys(flipCards));
    } catch (_) {
      pendingTrade.boughtCards = new Set();
      pendingTrade.boughtTitles = new Set();
    }
    return { entries, pendingTrade };
  }

  const titleOf = (e) => (e.card && (e.card.wikipedia_title || e.card.id)) || e.id;
  const rarityOf = (e) => (e.card && e.card.rarity) || "?";

  // Étiquette posée par toi sur le site pour protéger une carte
  const KEEP_TAG = /garder|keep|achat|achet|perso|collection/i;

  function protectionReason(e, s, pendingTrade) {
    if (s.respectFavorites && e.starred) return "favori";
    if (s.protectShiny && e.is_shiny) return "brillante";
    if (pendingTrade.has(e.id) || pendingTrade.has(e.card_id)) return "échange en cours";
    const isFlip = pendingTrade.flipCards && e.card && pendingTrade.flipCards.has(e.card.id);
    if (s.protectPurchased !== false && !isFlip) {
      const cardId = e.card && e.card.id;
      if (pendingTrade.boughtCards && (pendingTrade.boughtCards.has(cardId) || pendingTrade.boughtCards.has(e.card_id))) return "achetée";
      if (pendingTrade.boughtTitles && pendingTrade.boughtTitles.has(titleOf(e))) return "achetée";
    }
    if (Array.isArray(e.tags) && e.tags.length && KEEP_TAG.test(JSON.stringify(e.tags))) return "étiquette « garder »";
    return null;
  }

  // Vérifie dans l'historique des ventes de la carte si c'est toi qui l'as
  // achetée. Le format exact de cet historique n'est pas documenté : on
  // cherche ton identifiant dans tout champ "acheteur / gagnant". Résultat
  // gardé en mémoire 7 jours. En cas de doute, on ne conclut rien.
  async function wasBoughtByMe(ctx, entry) {
    const store = ctx.store || defaultStore();
    const key = `bought:${entry.card.id}`;
    const cached = (await store.get([key]))[key];
    if (cached && Date.now() - cached.at < 7 * 24 * 3600 * 1000) return cached.bought;
    const me = entry.user_id;
    if (!me) return false;
    let bought = false;
    try {
      const r = await ctx.api(`/api/marketplace/cards/${entry.card.id}/sales`, { retries: 2, timeoutMs: 60000 });
      if (!r.ok) return false;
      const scan = (o, depth) => {
        if (!o || depth > 4 || bought) return;
        if (Array.isArray(o)) return o.forEach((x) => scan(x, depth + 1));
        if (typeof o !== "object") return;
        for (const [k, v] of Object.entries(o)) {
          if (/buyer|winner|acheteur|gagnant|bidder_won|purchaser/i.test(k)) {
            if (v === me || (v && typeof v === "object" && (v.id === me || v.user_id === me))) bought = true;
          } else if (v && typeof v === "object") scan(v, depth + 1);
        }
      };
      scan(r.data, 0);
    } catch (e) {
      if (e.cancelled || e.isAuth) throw e;
      return false;
    }
    await store.set({ [key]: { bought, at: Date.now() } });
    if (bought) {
      const { boughtCards = {} } = await store.get(["boughtCards"]);
      boughtCards[entry.card.id] = Date.now();
      await store.set({ boughtCards });
    }
    return bought;
  }

  function shuffle(arr) {
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
  }

  function chunks(arr, n) {
    const out = [];
    for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
    return out;
  }

  // ------------------------------------------------------------------
  // Prix du marché : cache par carte (clé "price:<cardId>:<rareté>") dans
  // chrome.storage.local, partagé entre le fond, l'onglet et l'affichage
  // des étiquettes sur la page Collection. Une clé par carte évite que
  // deux écritures simultanées s'écrasent.
  // ------------------------------------------------------------------
  const priceKey = (e) => `price:${e.card.id}:${rarityOf(e)}`;

  let memStore = null;
  function defaultStore() {
    if (memStore) return memStore;
    if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
      return {
        get: (keys) => chrome.storage.local.get(keys),
        set: (obj) => chrome.storage.local.set(obj),
      };
    }
    const mem = {};
    return (memStore = {
      get: async (keys) => Object.fromEntries(keys.filter((k) => k in mem).map((k) => [k, mem[k]])),
      set: async (obj) => Object.assign(mem, obj),
    });
  }

  async function fetchPrice(ctx, entry) {
    const r = await ctx.api(`/api/marketplace/cards/${entry.card.id}/sales?scope=summary`, {
      retries: 4,
      timeoutMs: 60000,
    });
    if (!r.ok || !r.data) return { avg: null, latest: null, sales: 0, at: Date.now() };
    const s = (r.data.summary || {})[rarityOf(entry)] || {};
    const num = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null);
    return { avg: num(s.average), latest: num(s.latest), sales: Number(s.count) || 0, at: Date.now() };
  }

  // Renvoie une Map clé → {avg, latest, sales, at} pour les cartes données.
  // Les prix en cache plus récents que maxAgeMs sont réutilisés ; les autres
  // sont demandés au site (plusieurs en parallèle, dans la limite de budget).
  async function getPrices(ctx, entries, { maxAgeMs, budget = 400, concurrency = 3, label = "" } = {}) {
    const store = ctx.store || defaultStore();
    const unique = new Map();
    for (const e of entries) if (e.card && e.card.id) unique.set(priceKey(e), e);
    const keys = [...unique.keys()];
    const cached = keys.length ? await store.get(keys) : {};
    const out = new Map();
    const todo = [];
    const maxAge = maxAgeMs != null ? maxAgeMs : 24 * 3600 * 1000;
    for (const k of keys) {
      const c = cached[k];
      if (c && Date.now() - c.at < maxAge) out.set(k, c);
      else todo.push(k);
    }
    const toFetch = todo.slice(0, budget);
    if (toFetch.length) {
      ctx.log(`Estimation${label ? " " + label : ""} : ${toFetch.length} prix à demander au site (${out.size} déjà connus)…`);
    }
    let done = 0;
    let idx = 0;
    const worker = async () => {
      while (idx < toFetch.length) {
        const k = toFetch[idx++];
        let p;
        try {
          p = await fetchPrice(ctx, unique.get(k));
        } catch (e) {
          if (e.cancelled || e.isAuth) throw e;
          continue; // prix inconnu pour cette fois, on réessaiera au prochain passage
        }
        out.set(k, p);
        await store.set({ [k]: p });
        done++;
        if (done % 25 === 0) ctx.log(`… ${done}/${toFetch.length} prix récupérés`);
        if (ctx.onPrice) ctx.onPrice(k, p);
        await sleep(rand(200, 700));
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, toFetch.length) }, worker));
    if (todo.length > toFetch.length) {
      ctx.log(`${todo.length - toFetch.length} prix restent à estimer (limite par passage atteinte) — ils le seront au prochain passage.`);
    }
    return out;
  }

  const valueOf = (prices, e) => {
    const p = prices.get(priceKey(e));
    return p ? p.avg : undefined; // undefined = pas encore estimé ; null = aucune vente
  };

  // ------------------------------------------------------------------
  // TÂCHE : ouverture des paquets
  // ------------------------------------------------------------------
  async function taskOpenPacks(ctx) {
    const { api, log } = ctx;
    let opened = 0;
    let lastRemaining = null;

    for (let i = 0; i < 40; i++) {
      let r;
      try {
        r = await api("/api/packs/open", { method: "POST", retries: 2 });
      } catch (e) {
        if (e.ambiguous) {
          log("Le site ne répond pas à l'ouverture, nouvel essai dans quelques secondes…");
          await sleep(rand(4000, 7000));
          continue;
        }
        throw e;
      }

      if (r.ok) {
        opened++;
        const cards = Array.isArray(r.data.cards) ? r.data.cards : [];
        const rarities = cards
          .map((c) => c.rarity || (c.card && c.card.rarity))
          .filter(Boolean)
          .join(" ");
        lastRemaining = typeof r.data.packs_remaining === "number" ? r.data.packs_remaining : null;
        log(
          `Paquet ouvert${rarities ? " : " + rarities : ""}` +
            (lastRemaining != null ? ` — il en reste ${lastRemaining}` : "")
        );
        ctx.clearAttention && ctx.clearAttention("humanVerification");
        if (lastRemaining === 0) break;
        await sleep(rand(1500, 3000));
        continue;
      }

      if (r.data && r.data.human_verification_required) {
        log("⚠ Le site demande une vérification humaine avant d'ouvrir d'autres paquets. Ouvre la page Paquets et valide-la toi-même ; l'extension reprendra ensuite automatiquement.");
        ctx.attention && ctx.attention("humanVerification", "Vérification humaine demandée par WikiMasters (page Paquets).");
        break;
      }

      const msg = (r.data && r.data.error) || "HTTP " + r.status;
      if (opened === 0) log(`Aucun paquet disponible pour le moment (${msg}).`);
      break;
    }

    log(`Paquets : ${opened} ouvert(s).`);
    return { opened, remaining: lastRemaining };
  }

  // ------------------------------------------------------------------
  // TÂCHE : défausse
  // ------------------------------------------------------------------
  const cacheMs = (s) => Math.max(1, Number(s.priceCacheHours) || 24) * 3600 * 1000;

  // Décide si une carte doit être défaussée.
  // - Mode rareté : toutes les cartes des raretés cochées (hors protégées).
  // - Mode valeur : les cartes des raretés cochées SAUF celles qui valent au
  //   moins "valueSellMin" (elles partent aux enchères à la place), PLUS les
  //   cartes des raretés "valueDiscardRarities" qui valent moins de
  //   "valueDiscardBelow" (et, si l'option est cochée, celles sans aucune vente).
  function discardDecision(e, s, pendingTrade, prices, memory) {
    if (protectionReason(e, s, pendingTrade)) return { discard: false, why: "protégée" };
    if (pendingTrade.flipCards && e.card && pendingTrade.flipCards.has(e.card.id)) return { discard: false, why: "achat à revendre" };
    const r = rarityOf(e);
    const inRarity = (s.discardRarities || []).includes(r);
    if (!s.valueMode) return { discard: inRarity };

    // Carte qui ne s'est jamais vendue, même au prix minimum : sa "valeur"
    // affichée est trompeuse, on la défausse (si sa rareté le permet).
    const rec = memory && e.card && memory[e.card.id];
    if (rec && s.discardHopeless !== false) {
      const minPrice = Math.max(1, Number(s.auctionMinPrice) || 1);
      const probe = repricedBid(rec, rec.lastUnsoldBase || minPrice, s, minPrice);
      if (probe.hopeless && ((s.valueDiscardRarities || []).includes(r) || inRarity)) return { discard: true, why: "invendable" };
    }

    // Mode valeur : c'est le prix qui décide, pas la rareté.
    const v = prices ? valueOf(prices, e) : undefined;
    const valueRarity = (s.valueDiscardRarities || []).includes(r);
    if (!valueRarity && !inRarity) return { discard: false }; // rareté jamais défaussée
    if (v === undefined) return { discard: false, why: "pas encore estimée" };
    if (typeof v === "number") {
      if (v >= (Number(s.valueSellMin) || 0)) return { discard: false, why: "rentable" };
      if (v < (Number(s.valueDiscardBelow) || 0) && (valueRarity || inRarity)) return { discard: true, why: "vaut peu" };
      return { discard: false, why: "valeur moyenne" }; // gardée : compte dans ton capital
    }
    // Aucune vente sur le marché : sans valeur de revente connue.
    if (inRarity) return { discard: true, why: "sans marché" };
    if (s.valueDiscardNoSales && valueRarity) return { discard: true, why: "sans marché" };
    return { discard: false, why: "sans marché (gardée)" };
  }
  async function taskDiscard(ctx) {
    const { api, log, settings: s } = ctx;
    const targets = new Set(s.discardRarities || []);
    if (!targets.size && !(s.valueMode && (s.valueDiscardRarities || []).length)) {
      log("Aucune rareté à défausser dans les réglages.");
      return { discarded: 0 };
    }

    let total = 0;
    let prices = null;
    for (let round = 1; round <= 15; round++) {
      const { entries, pendingTrade } = await fetchCollection(ctx);

      // Mode "valeur" : on estime d'abord les cartes concernées pour
      // épargner celles qui valent cher et défausser les rares sans valeur.
      if (s.valueMode && !prices) {
        const concerned = entries.filter(
          (e) =>
            !protectionReason(e, s, pendingTrade) &&
            (targets.has(rarityOf(e)) || (s.valueDiscardRarities || []).includes(rarityOf(e)))
        );
        prices = await getPrices(ctx, concerned, {
          maxAgeMs: cacheMs(s),
          budget: Number(s.priceBudgetPerRun) || 300,
          label: "avant défausse",
        });
      }

      const { memory } = await loadSales(ctx);
      const decisions = entries.map((e) => ({ e, d: discardDecision(e, s, pendingTrade, prices, memory) }));
      const cand = decisions.filter((x) => x.d.discard).map((x) => x.e);

      if (round === 1) {
        const count = (why, disc) => decisions.filter((x) => x.d.why === why && (disc == null || x.d.discard === disc)).length;
        const prot = decisions.filter(
          (x) =>
            x.d.why === "protégée" &&
            (targets.has(rarityOf(x.e)) || (s.valueMode && (s.valueDiscardRarities || []).includes(rarityOf(x.e))))
        ).length;
        if (s.valueMode) {
          const parts = [
            count("vaut peu", true) && `${count("vaut peu", true)} valent < ${s.valueDiscardBelow} W`,
            count("sans marché", true) && `${count("sans marché", true)} sans aucune vente`,
            count("invendable", true) && `${count("invendable", true)} jamais vendues même au prix minimum`,
          ].filter(Boolean);
          const kept = [
            count("rentable") && `${count("rentable")} valent ≥ ${s.valueSellMin} W (gardées pour les enchères)`,
            count("valeur moyenne") && `${count("valeur moyenne")} de valeur moyenne`,
            count("pas encore estimée") && `${count("pas encore estimée")} pas encore estimées`,
            prot && `${prot} protégées (favoris/brillantes/échanges)`,
          ].filter(Boolean);
          log(
            `Défausse selon la valeur : ${cand.length} carte(s) à défausser${parts.length ? ` (${parts.join(", ")})` : ""}.` +
              (kept.length ? ` Gardées : ${kept.join(", ")}.` : "")
          );
        } else {
          log(
            `Défausse [${[...targets].join(", ")}] : ${cand.length} carte(s) à défausser` +
              (prot ? `, ${prot} protégée(s) (favoris/brillantes/échanges)` : "") +
              "."
          );
        }
        const gems = decisions
          .filter((x) => x.d.why === "rentable")
          .sort((a, b) => valueOf(prices, b.e) - valueOf(prices, a.e))
          .slice(0, 5);
        if (gems.length) {
          log(`Pépites épargnées : ${gems.map((x) => `${titleOf(x.e)} (${rarityOf(x.e)}, ≈${valueOf(prices, x.e)})`).join(", ")}.`);
        }
      }
      if (!cand.length) break;

      if (s.dryRun) {
        log(`[SIMULATION] Seraient défaussées : ${cand.slice(0, 15).map(titleOf).join(", ")}${cand.length > 15 ? "…" : ""}`);
        return { discarded: 0, simulated: cand.length };
      }

      let progressed = 0;
      for (const ids of chunks(cand.map((e) => e.id), 50)) {
        let r;
        try {
          r = await api("/api/user-cards/bulk-discard", { method: "POST", body: { card_ids: ids } });
        } catch (e) {
          if (e.ambiguous) {
            log("Le site n'a pas confirmé la défausse à temps ; on relit la collection pour vérifier.");
            progressed = 1; // on relit la collection au tour suivant
            break;
          }
          throw e;
        }
        if (!r.ok) {
          log(`Défausse refusée par le site : ${(r.data && r.data.error) || "HTTP " + r.status}`);
          break;
        }
        const n = r.data.discarded_count || 0;
        const failed = Array.isArray(r.data.failed) ? r.data.failed.length : 0;
        progressed += n;
        total += n;
        log(`${n} carte(s) défaussée(s)${failed ? `, ${failed} refusée(s) par le site` : ""}.`);
        await sleep(rand(900, 1800));
      }
      if (!progressed) break;
    }

    log(`Défausse terminée : ${total} carte(s) au total.`);
    return { discarded: total };
  }

  // ------------------------------------------------------------------
  // TÂCHE : enchères
  // ------------------------------------------------------------------
  async function getMine(ctx) {
    const r = await ctx.api("/api/marketplace/mine", { validate: (j) => typeof j.sellingCount === "number" });
    if (!r.ok) throw new Error("Impossible de lire tes enchères en cours (HTTP " + r.status + ")");
    return {
      selling: r.data.sellingCount || 0,
      max: r.data.maxConcurrentAuctions || 5,
    };
  }

  // Vue complète de ton activité sur le marché (même requête que l'onglet
  // "Mes ventes / Mes enchères / Gagnées / Historique" du site).
  async function fetchMine(ctx) {
    const r = await ctx.api("/api/marketplace?page=1&limit=1&sort=recent&mine=1", {
      validate: (j) => Array.isArray(j.selling) && Array.isArray(j.history),
    });
    if (!r.ok) throw new Error("Impossible de lire tes ventes (HTTP " + r.status + ")");
    const d = r.data;
    const me =
      (d.selling[0] && d.selling[0].seller_id) ||
      (d.history.find((a) => a.seller_id) || {}).seller_id ||
      null;
    return {
      me,
      selling: d.selling,
      bidding: d.bidding || [],
      won: d.won || [],
      history: d.history,
      max: d.maxConcurrentAuctions || 5,
    };
  }

  const auctionCardId = (a) => a.card_id || (a.card && a.card.id);

  function listingsSnapshot(m) {
    return {
      at: Date.now(),
      max: m.max,
      selling: m.selling.map((a) => ({
        id: a.id,
        title: auctionTitle(a),
        rarity: a.snapshot_rarity,
        base: a.base_amount,
        bid: a.current_bid,
        endAt: a.end_at,
      })),
      bidding: m.bidding.length,
    };
  }
  const auctionTitle = (a) => (a.card && a.card.wikipedia_title) || auctionCardId(a);

  // Mémoire des ventes : pour chaque carte, les mises en vente passées
  // (prix de départ, vendue ou non, prix final). Sert à baisser le prix
  // d'une carte qui ne s'est pas vendue et à repérer les invendables.
  async function loadSales(ctx) {
    const store = ctx.store || defaultStore();
    const d = await store.get(["salesMemory", "processedAuctions", "salesLog"]);
    return {
      store,
      memory: d.salesMemory || {},
      processed: d.processedAuctions || {},
      events: d.salesLog || [],
    };
  }

  function repricedBid(rec, computed, s, minPrice) {
    let bid = computed;
    let note = "";
    const maxUnsold = Math.max(1, Number(s.maxUnsoldAttempts) || 3);
    if (rec && rec.unsoldStreak > 0 && rec.lastUnsoldBase) {
      const step = Math.min(90, Math.max(1, Number(s.repriceStepPercent) || 20));
      const cap = Math.round(rec.lastUnsoldBase * (1 - step / 100));
      if (cap < bid) {
        bid = cap;
        note = `invendue ${rec.unsoldStreak}× (dernière fois à ${rec.lastUnsoldBase} W) → -${step}%`;
      }
    }
    bid = Math.max(minPrice, bid);
    const hopeless = !!(rec && rec.unsoldStreak >= maxUnsold && bid <= minPrice);
    return { bid, note, hopeless };
  }

  // ------------------------------------------------------------------
  // TÂCHE : suivi des ventes (rapide, toutes les X minutes)
  // ------------------------------------------------------------------
  async function taskAuctionCheck(ctx) {
    const { log, settings: s } = ctx;
    const m = await fetchMine(ctx);
    const { store, memory, processed, events } = await loadSales(ctx);
    const { flipCards = {}, autoBids = {} } = await store.get(["flipCards", "autoBids"]);
    let flipProfit = 0;
    const firstRun = Object.keys(processed).length === 0;
    let sold = 0;
    let unsold = 0;
    let revenue = 0;
    let imported = 0;

    for (const a of m.history.slice().reverse()) {
      if (!a.id || processed[a.id] || (m.me && a.seller_id !== m.me)) continue;
      if (a.status !== "settled_sold" && a.status !== "settled_unsold") continue;
      const at = Date.parse(a.settled_at || a.end_at) || Date.now();
      processed[a.id] = at;
      const cid = auctionCardId(a);
      const title = auctionTitle(a);
      const rarity = a.snapshot_rarity || (a.card && a.card.rarity) || "?";
      const rec = memory[cid] || (memory[cid] = { title, rarity, attempts: [], unsoldStreak: 0 });
      const base = a.base_amount;
      if (a.status === "settled_sold") {
        const final = a.final_price != null ? a.final_price : a.current_bid != null ? a.current_bid : base;
        rec.attempts.push({ base, sold: true, final, at });
        rec.unsoldStreak = 0;
        rec.lastSoldFinal = final;
        events.push({ at, title, rarity, base, final, sold: true });
        if (firstRun) imported++;
        else {
          sold++;
          revenue += final;
          log(`💰 Vendue : "${title}" pour ${final} W (mise de départ ${base} W${final > base ? `, +${final - base} grâce aux enchères` : ""}).`);
        }
        if (flipCards[cid]) {
          const profit = final - (flipCards[cid].paid || 0);
          if (!firstRun) {
            flipProfit += profit;
            log(`📈 Achat-revente : "${title}" achetée ${flipCards[cid].paid} W, revendue ${final} W → ${profit >= 0 ? "+" : ""}${profit} W.`);
          }
          delete flipCards[cid];
        }
      } else {
        rec.attempts.push({ base, sold: false, at });
        rec.unsoldStreak = (rec.unsoldStreak || 0) + 1;
        rec.lastUnsoldBase = base;
        events.push({ at, title, rarity, base, sold: false });
        if (firstRun) imported++;
        else {
          unsold++;
          const next = repricedBid(rec, base, s, Math.max(1, Number(s.auctionMinPrice) || 1));
          log(
            next.hopeless
              ? `↩ Invendue : "${title}" à ${base} W, pour la ${rec.unsoldStreak}e fois → considérée invendable.`
              : `↩ Invendue : "${title}" à ${base} W → elle sera remise en vente vers ${next.bid} W.`
          );
        }
      }
      if (rec.attempts.length > 12) rec.attempts.splice(0, rec.attempts.length - 12);
    }
    if (firstRun && imported) log(`Historique de ventes importé : ${imported} enchère(s) passée(s) mémorisée(s).`);

    // Cartes remportées aux enchères → protégées
    const { boughtCards = {}, boughtTitles = {} } = await store.get(["boughtCards", "boughtTitles"]);
    for (const a of m.won) {
      const cid = auctionCardId(a);
      const t = auctionTitle(a);
      const mine = autoBids[a.id];
      if (mine) {
        // Remportée par la surenchère automatique : carte à revendre.
        if (!mine.won) {
          const paid = a.final_price != null ? a.final_price : a.current_bid != null ? a.current_bid : mine.lastBid;
          mine.won = Date.now();
          mine.paid = paid;
          if (cid && !flipCards[cid]) flipCards[cid] = { paid, at: Date.now(), title: t, value: mine.value };
          log(`🎉 Enchère remportée : "${t}" pour ${paid} W (vaut ≈${mine.value} W) → elle sera revendue au moins ×${s.flipTargetMultiplier || 2}.`);
        }
        continue;
      }
      if (cid && !boughtCards[cid]) boughtCards[cid] = Date.now();
      if (t && !boughtTitles[t]) boughtTitles[t] = Date.now();
    }
    // Ménage : les enchères suivies de plus de 3 jours sont oubliées
    for (const [id, b] of Object.entries(autoBids)) if (Date.now() - (b.at || 0) > 3 * 86400000) delete autoBids[id];

    const keys = Object.keys(processed);
    if (keys.length > 3000) for (const k of keys.sort((x, y) => processed[x] - processed[y]).slice(0, keys.length - 3000)) delete processed[k];
    while (events.length > 300) events.shift();
    await store.set({
      salesMemory: memory,
      processedAuctions: processed,
      salesLog: events,
      boughtCards,
      boughtTitles,
      flipCards,
      autoBids,
      myListings: listingsSnapshot(m),
    });
    const free = Math.max(0, m.max - m.selling.length);
    return { sold, unsold, revenue, flipProfit, free, selling: m.selling.length, max: m.max };
  }

  // ------------------------------------------------------------------
  // TÂCHE : analyse du marché (repérer les cartes sous-cotées)
  // ------------------------------------------------------------------
  async function taskMarket(ctx) {
    const { log, settings: s } = ctx;
    const store = ctx.store || defaultStore();
    let me = null;
    try {
      me = (await fetchMine(ctx)).me;
    } catch (e) {
      if (e.cancelled || e.isAuth) throw e;
    }
    const rarities = (s.marketRarities && s.marketRarities.length ? s.marketRarities : ["L", "UR", "SR"]);
    const queries = [];
    for (let p = 1; p <= Math.max(1, Number(s.marketEndingPages) || 3); p++) queries.push({ sort: "ending_soon", page: p });
    for (const r of rarities) {
      queries.push({ sort: "price_asc", page: 1, rarity: r });
      queries.push({ sort: "ending_soon", page: 1, rarity: r });
    }
    const byId = new Map();
    for (const q of queries) {
      const qs = `page=${q.page}&limit=50&sort=${q.sort}` + (q.rarity ? `&rarity=${q.rarity}` : "");
      try {
        const r = await ctx.api(`/api/marketplace?${qs}`, { validate: (j) => Array.isArray(j.auctions) });
        if (r.ok) for (const a of r.data.auctions) byId.set(a.id, a);
      } catch (e) {
        if (e.cancelled || e.isAuth) throw e;
      }
      await sleep(rand(300, 800));
    }
    const now = Date.now();
    const live = [...byId.values()].filter(
      (a) => a.status === "active" && Date.parse(a.end_at) > now + 60 * 1000 && (!me || a.seller_id !== me) && a.card
    );
    const pseudo = (a) => ({
      card: { id: a.card.id, rarity: a.snapshot_rarity || a.card.rarity, wikipedia_title: a.card.wikipedia_title },
    });
    log(`Marché : ${live.length} enchère(s) en cours examinée(s).`);
    const prices = await getPrices(ctx, live.map(pseudo), {
      maxAgeMs: cacheMs(s),
      budget: Number(s.marketPriceBudget) || 150,
      label: "du marché",
    });

    const minMargin = Number(s.marketMinMargin) || 20;
    const minPct = (Number(s.marketMinMarginPct) || 30) / 100;
    const items = [];
    for (const a of live) {
      const p = prices.get(priceKey(pseudo(a)));
      if (!p || !p.avg) continue;
      const cost = a.current_bid != null ? a.current_bid + 1 : a.base_amount;
      const margin = Math.round(p.avg - cost);
      items.push({
        id: a.id,
        title: a.card.wikipedia_title,
        rarity: a.snapshot_rarity || a.card.rarity,
        shiny: !!a.is_shiny,
        cost,
        hasBid: a.current_bid != null,
        avg: p.avg,
        sales: p.sales || null,
        margin,
        pct: cost > 0 ? margin / cost : 0,
        endAt: a.end_at,
        owned: !!a.owned,
        seller: a.seller && a.seller.username,
      });
    }
    const opps = items
      .filter((x) => x.margin >= minMargin && x.pct >= minPct && !x.shiny)
      .sort((x, y) => y.margin - x.margin);

    // Repères de prix par rareté (mises actuelles)
    const rarityStats = {};
    for (const r of RARITY_ORDER) {
      const list = live.filter((a) => (a.snapshot_rarity || a.card.rarity) === r).map((a) => a.effective_bid || a.base_amount).sort((x, y) => x - y);
      if (list.length) rarityStats[r] = { count: list.length, median: list[Math.floor(list.length / 2)], min: list[0] };
    }
    await store.set({
      marketScan: { at: Date.now(), examined: live.length, priced: items.length, opportunities: opps.slice(0, 150), rarityStats },
    });
    log(
      opps.length
        ? `Marché : ${opps.length} bonne(s) affaire(s). Meilleures : ${opps
            .slice(0, 3)
            .map((o) => `"${o.title}" (${o.rarity}) à ${o.cost} W, vaut ≈${o.avg} W (+${o.margin})`)
            .join(" ; ")}.`
        : `Marché : aucune affaire avec au moins ${minMargin} W et ${Math.round(minPct * 100)} % de marge pour l'instant.`
    );
    return { opportunities: opps.length, best: opps[0] || null };
  }

  // ------------------------------------------------------------------
  // TÂCHE : surenchère automatique (achat-revente)
  // ------------------------------------------------------------------
  // Enchérit sur les enchères qui se terminent bientôt, uniquement si le
  // prix à payer reste ≤ valeur de revente estimée ÷ N (×2 par défaut).
  // Garde-fous : budget par jour, réserve de solde, plafond par carte,
  // nombre d'enchères par passage.
  const BID = {
    path: (auctionId) => `/api/marketplace/${encodeURIComponent(auctionId)}/bid`,
    body: (amount) => ({ amount }),
  };

  async function placeBid(ctx, auctionId, amount) {
    return ctx.api(BID.path(auctionId), { method: "POST", body: BID.body(amount), retries: 0, timeoutMs: 60000 });
  }

  async function taskAutoBid(ctx) {
    const { log, settings: s } = ctx;
    const store = ctx.store || defaultStore();
    const m = await fetchMine(ctx);
    const me = m.me;
    const { autoBids = {}, wikibidousBalance = null, autoBidDay = {} } = await store.get([
      "autoBids",
      "wikibidousBalance",
      "autoBidDay",
    ]);
    const today = new Date().toLocaleDateString("fr-CA");
    const day = autoBidDay.day === today ? autoBidDay : { day: today, committed: 0 };
    const ratio = 1 / Math.max(1.01, Number(s.autoBidMinMultiplier) || 2);
    const budget = Math.max(0, Number(s.autoBidDailyBudget) || 0);
    const reserve = Math.max(0, Number(s.autoBidReserve) || 0);
    const maxPerCard = Math.max(1, Number(s.autoBidMaxPerCard) || 500);
    const maxPerRun = Math.max(1, Number(s.autoBidMaxPerRun) || 3);
    const inc = Math.max(1, Number(s.autoBidIncrement) || 1);
    const windowMs = Math.max(1, Number(s.autoBidWindowMinutes) || 30) * 60000;

    // Enchères qui se terminent bientôt, dans les raretés choisies
    const rarities = s.autoBidRarities && s.autoBidRarities.length ? s.autoBidRarities : ["L", "UR", "SR"];
    const byId = new Map();
    for (const r of rarities) {
      for (let page = 1; page <= 2; page++) {
        try {
          const res = await ctx.api(`/api/marketplace?page=${page}&limit=50&sort=ending_soon&rarity=${r}`, {
            validate: (j) => Array.isArray(j.auctions),
          });
          if (!res.ok) break;
          for (const a of res.data.auctions) byId.set(a.id, a);
          const last = res.data.auctions[res.data.auctions.length - 1];
          if (!res.data.hasMore || !last || Date.parse(last.end_at) - Date.now() > windowMs) break;
        } catch (e) {
          if (e.cancelled || e.isAuth) throw e;
          break;
        }
        await sleep(rand(300, 700));
      }
    }
    const now = Date.now();
    const live = [...byId.values()].filter((a) => {
      const left = Date.parse(a.end_at) - now;
      return a.status === "active" && left > 20000 && left <= windowMs && a.seller_id !== me && a.card && !a.is_shiny;
    });
    const pseudo = (a) => ({ card: { id: a.card.id, rarity: a.snapshot_rarity || a.card.rarity, wikipedia_title: a.card.wikipedia_title } });
    const prices = await getPrices({ ...ctx, log: () => {} }, live.map(pseudo), { maxAgeMs: cacheMs(s), budget: 80 });

    const plans = [];
    for (const a of live) {
      const p = prices.get(priceKey(pseudo(a)));
      if (!p || !p.avg) continue;
      if (a.current_bidder_id && a.current_bidder_id === me) continue; // déjà en tête
      const cap = Math.min(maxPerCard, Math.floor(p.avg * ratio));
      const needed = a.current_bid != null ? a.current_bid + inc : a.base_amount;
      if (needed > cap || needed < 1) continue;
      plans.push({ a, value: p.avg, cap, needed, margin: p.avg - needed });
    }
    plans.sort((x, y) => y.margin - x.margin);
    if (!plans.length) {
      return { bids: 0, candidates: 0 };
    }

    let bids = 0;
    let balance = wikibidousBalance;
    for (const pl of plans) {
      if (bids >= maxPerRun) break;
      const { a } = pl;
      const title = a.card.wikipedia_title;
      const already = autoBids[a.id];
      // Ce qu'on engage en plus aujourd'hui (une surenchère ne compte que la différence)
      const extra = pl.needed - (already && already.lastBid ? already.lastBid : 0);
      if (budget && day.committed + extra > budget) {
        log(`Surenchère : budget du jour atteint (${day.committed}/${budget} W).`);
        break;
      }
      if (balance != null && balance - pl.needed < reserve) {
        log(`Surenchère : solde insuffisant pour "${title}" (${pl.needed} W, réserve ${reserve} W).`);
        continue;
      }
      const desc = `"${title}" (${a.snapshot_rarity}) à ${pl.needed} W — vaut ≈${pl.value} W, plafond ${pl.cap} W, fin dans ${Math.max(1, Math.round((Date.parse(a.end_at) - Date.now()) / 60000))} min`;
      if (s.dryRun) {
        log(`[SIMULATION] Enchérirait sur ${desc}.`);
        bids++;
        continue;
      }
      let res;
      try {
        res = await placeBid(ctx, a.id, pl.needed);
      } catch (e) {
        if (e.cancelled || e.isAuth) throw e;
        log(`Surenchère sur "${title}" : pas de réponse claire du site (${e.message}), on vérifiera au prochain passage.`);
        continue;
      }
      if (!res.ok) {
        const err = (res.data && res.data.error) || `HTTP ${res.status}`;
        // Le site indique parfois la mise minimum attendue : on réessaie une fois si elle reste sous le plafond.
        const min = Number((String(err).match(/(\d+)\s*(W|wiki)/i) || [])[1]);
        if (min && min > pl.needed && min <= pl.cap) {
          try {
            res = await placeBid(ctx, a.id, min);
            if (res.ok) pl.needed = min;
          } catch (e) {
            if (e.cancelled || e.isAuth) throw e;
          }
        }
        if (!res.ok) {
          if (res.status === 404 || res.status === 405) {
            // La requête d'enchère du site n'est pas celle attendue : on
            // s'arrête net plutôt que d'insister.
            log(`Surenchère : le site ne reconnaît pas la requête d'enchère (HTTP ${res.status}). Surenchère automatique mise en pause.`);
            ctx.attention && ctx.attention("autoBid", "La surenchère automatique est en pause : le site a changé sa façon d'enchérir. Mets l'extension à jour.");
            await store.set({ autoBids, autoBidDay: day });
            return { bids, candidates: plans.length, endpointError: true };
          }
          log(`Surenchère refusée sur "${title}" : ${err}.`);
          continue;
        }
      }
      bids++;
      day.committed += Math.max(0, pl.needed - (already && already.lastBid ? already.lastBid : 0));
      if (balance != null) balance -= pl.needed;
      autoBids[a.id] = {
        cardId: a.card.id,
        title,
        rarity: a.snapshot_rarity,
        value: pl.value,
        cap: pl.cap,
        lastBid: pl.needed,
        endAt: a.end_at,
        at: Date.now(),
      };
      log(`🛒 Enchère placée : ${desc}.`);
      await sleep(rand(1200, 2500));
    }
    await store.set({ autoBids, autoBidDay: day });
    return { bids, candidates: plans.length };
  }

  // Prix frais (≤ 6 h) pour fixer la mise de départ d'une enchère.
  async function getAveragePrice(ctx, entry) {
    const m = await getPrices({ ...ctx, log: () => {} }, [entry], { maxAgeMs: 6 * 3600 * 1000, budget: 1 });
    const p = m.get(priceKey(entry));
    if (!p) throw new Error("prix indisponible");
    return p.avg;
  }

  const auctionEligible = (entries, pendingTrade, s) =>
    entries.filter((e) => {
      if (protectionReason(e, s, pendingTrade)) return false;
      if (s.auctionOnlyDuplicates && !(e.count > 1)) return false;
      return true;
    });

  function buildAuctionPool(entries, pendingTrade, s, log, valuePool) {
    const eligible = auctionEligible(entries, pendingTrade, s);

    const chosen = RARITY_ORDER.filter((r) => (s.auctionRarities || []).includes(r));
    const byRarity = (r) => eligible.filter((e) => rarityOf(e) === r);

    // Mode valeur : les cartes qui valent le plus passent en premier.
    const pool = valuePool ? [...valuePool] : [];
    const seen = new Set(pool.map((e) => e.id));
    // Les raretés choisies sont mélangées ensemble ("au hasard parmi les plus rares")
    for (const e of shuffle(chosen.flatMap(byRarity))) if (!seen.has(e.id)) pool.push(e), seen.add(e.id);
    const counts = chosen.map((r) => `${r} ${byRarity(r).length}`).join(" · ");
    log(`Cartes éligibles dans les raretés choisies : ${counts || "aucune rareté cochée"}.`);

    if (s.auctionFallbackToNextRarity) {
      const minIdx = RARITY_ORDER.indexOf(s.auctionFallbackMinRarity || "SR");
      const discard = new Set(s.discardRarities || []);
      const fallback = RARITY_ORDER.filter(
        (r, i) => i <= minIdx && !chosen.includes(r) && !discard.has(r)
      );
      const extra = [];
      for (const r of fallback) {
        const list = shuffle(byRarity(r));
        if (list.length) extra.push({ r, list });
      }
      if (extra.length) {
        if (!pool.length) {
          log(`Aucune carte éligible dans [${chosen.join(", ")}] → repli sur les raretés suivantes : ${extra.map((x) => `${x.r} (${x.list.length})`).join(", ")}.`);
        }
        for (const x of extra) for (const e of x.list) if (!seen.has(e.id)) pool.push(e), seen.add(e.id);
      }
    }
    return pool;
  }

  async function taskAuction(ctx) {
    const { api, log, settings: s } = ctx;
    const discountPct = Math.min(90, Math.max(0, Number(s.discountBelowRecommendedPercent) || 0));
    const duration = Number(s.auctionDurationMinutes) || 60;
    const minPrice = Math.max(1, Number(s.auctionMinPrice) || 1);

    let selling;
    let max;
    let onSale = new Set();
    try {
      const m = await fetchMine(ctx);
      selling = m.selling.length;
      max = m.max;
      onSale = new Set(m.selling.map(auctionCardId));
    } catch (e) {
      if (e.cancelled || e.isAuth) throw e;
      ({ selling, max } = await getMine(ctx));
    }
    const { memory } = await loadSales(ctx);
    const free = Math.max(0, max - selling);
    const wanted = Math.max(0, Number(s.auctionCountPerDay) || 0);
    const target = Math.min(wanted, free);
    log(`Enchères actives : ${selling}/${max}. Objectif : ${target} nouvelle(s) enchère(s) (réglage : ${wanted}).`);
    if (target === 0) {
      if (free === 0) log("Tous les emplacements d'enchère sont occupés, rien à faire.");
      return { listed: 0 };
    }

    const { entries, pendingTrade } = await fetchCollection(ctx);
    const { flipCards = {} } = await (ctx.store || defaultStore()).get(["flipCards"]);

    let valuePool = null;
    if (s.valueMode) {
      const eligible = auctionEligible(entries, pendingTrade, s);
      const prices = await getPrices(ctx, eligible, {
        maxAgeMs: cacheMs(s),
        budget: Number(s.priceBudgetPerRun) || 300,
        label: "avant enchères",
      });
      const sellMin = Number(s.valueSellMin) || 0;
      const byValue = (a, b) => valueOf(prices, b) - valueOf(prices, a);
      const priced = eligible.filter((e) => typeof valueOf(prices, e) === "number");
      const flips = priced.filter((e) => flipCards[e.card.id]).sort(byValue);
      const valuable = priced.filter((e) => !flipCards[e.card.id] && valueOf(prices, e) >= sellMin).sort(byValue);
      // Emplacements libres restants : on les remplit avec les cartes de
      // valeur moyenne plutôt que de les laisser vides.
      const filler =
        s.fillFreeSlots !== false
          ? priced
              .filter((e) => !flipCards[e.card.id] && valueOf(prices, e) < sellMin && valueOf(prices, e) >= minPrice)
              .sort(byValue)
          : [];
      valuePool = [...flips, ...valuable, ...filler];
      log(
        (flips.length ? `Achats à revendre : ${flips.length}. ` : "") +
          (valuable.length
            ? `Cartes qui valent ≥ ${sellMin} W : ${valuable.length} (en tête : ${valuable.slice(0, 5).map((e) => `${titleOf(e)} ≈${valueOf(prices, e)}`).join(", ")}).`
            : `Aucune carte ne vaut ≥ ${sellMin} W.`) +
          (filler.length ? ` + ${filler.length} carte(s) entre ${minPrice} et ${sellMin} W pour remplir les emplacements.` : "")
      );
    }

    const pool = buildAuctionPool(entries, pendingTrade, s, log, valuePool);
    if (!pool.length) {
      const reason = "aucune carte éligible (toutes protégées, sans prix, ou valeur trop faible)";
      log(`Aucune carte à mettre aux enchères : ${reason}.`);
      return { listed: 0, target, reason };
    }

    let listed = 0;
    let tried = 0;
    const maxTries = Math.min(pool.length, target * 10 + 10);

    for (const entry of pool) {
      if (listed >= target || tried >= maxTries) break;
      tried++;
      const title = titleOf(entry);

      if (onSale.has(entry.card.id) && !(entry.count > 1)) continue; // déjà en vente
      const rec = memory[entry.card.id];
      if (rec && !flipCards[entry.card.id] && rec.unsoldStreak >= Math.max(1, Number(s.maxUnsoldAttempts) || 3) && s.skipHopeless !== false) {
        const probe = repricedBid(rec, rec.lastUnsoldBase || minPrice, s, minPrice);
        if (probe.hopeless) {
          log(`"${title}" : invendue ${rec.unsoldStreak} fois même au prix minimum → on ne la remet plus en vente.`);
          continue;
        }
      }

      if (!flipCards[entry.card.id] && s.protectPurchased !== false && (await wasBoughtByMe(ctx, entry))) {
        log(`"${title}" : tu l'as achetée aux enchères → jamais remise en vente.`);
        continue;
      }

      log(`"${title}" (${rarityOf(entry)}) : lecture du prix moyen du marché…`);
      let avg = null;
      try {
        avg = await getAveragePrice(ctx, entry);
      } catch (e) {
        if (e.cancelled || e.isAuth) throw e;
        log(`"${title}" : le site n'a pas donné de prix (${e.message}) → carte suivante.`);
        continue;
      }
      if (!avg) {
        log(`"${title}" : aucune vente de référence sur le marché → carte suivante.`);
        continue;
      }

      const computed = Math.max(minPrice, Math.round((avg * (100 - discountPct)) / 100));
      const rp = repricedBid(memory[entry.card.id], computed, s, minPrice);
      if (rp.hopeless && s.skipHopeless !== false && !flipCards[entry.card.id]) {
        log(`"${title}" : invendable au prix minimum → carte suivante.`);
        continue;
      }
      let bid = rp.bid;
      const flip = flipCards[entry.card.id];
      let flipNote = "";
      if (flip && flip.paid) {
        // Carte achetée pour la revendre : jamais sous le prix payé + marge
        // minimum, et on vise d'abord ×N le prix d'achat.
        const floor = Math.ceil(flip.paid * (1 + (Number(s.flipMinProfitPct) || 20) / 100));
        const aim = Math.round(flip.paid * (Number(s.flipTargetMultiplier) || 2));
        const rec = memory[entry.card.id];
        bid = Math.max(floor, rec && rec.unsoldStreak ? rp.bid : Math.max(rp.bid, aim));
        flipNote = `, achat-revente : payée ${flip.paid} W, plancher ${floor} W`;
      }
      const desc =
        `moyenne ${avg} → mise de départ ${bid} W (-${discountPct}%` +
        (rp.note ? `, ${rp.note}` : "") +
        flipNote +
        (bid === minPrice && bid > Math.round((avg * (100 - discountPct)) / 100) ? ", plancher" : "") +
        `), durée ${duration >= 60 ? duration / 60 + " h" : duration + " min"}`;

      if (s.dryRun) {
        listed++;
        log(`[SIMULATION] "${title}" : ${desc}.`);
        continue;
      }

      const body = { card_id: entry.id, base_amount: bid, duration_minutes: duration };
      let created = false;
      let stop = false;
      for (let attempt = 1; attempt <= 3 && !created && !stop; attempt++) {
        try {
          const r = await api("/api/marketplace", { method: "POST", body, retries: 0, timeoutMs: 60000 });
          if (r.ok && r.data && r.data.auction_id) {
            created = true;
          } else if (r.ok) {
            // Réponse OK sans identifiant : on vérifie via le compteur.
            const now = await getMine(ctx);
            created = now.selling > selling;
          } else {
            const err = (r.data && r.data.error) || "HTTP " + r.status;
            log(`"${title}" : refusé par le site (${err}).`);
            if (/ench[eè]res actives|maximum|limite/i.test(err)) stop = true;
            break;
          }
        } catch (e) {
          if (e.cancelled || e.isAuth) throw e;
          // Timeout, réseau ou erreur serveur : l'enchère a peut-être été créée
          // quand même. On vérifie le compteur avant toute nouvelle tentative
          // pour ne jamais créer de doublon.
          log(`"${title}" : ${e.message}. Vérification…`);
          await sleep(rand(4000, 7000));
          try {
            const now = await getMine(ctx);
            if (now.selling > selling) created = true;
          } catch (e2) {
            if (e2.cancelled || e2.isAuth) throw e2;
            // Impossible de vérifier : par prudence on ne rejoue pas la
            // création (risque de doublon), on passe à la carte suivante.
            log(`"${title}" : impossible de vérifier si l'enchère a été créée, on n'insiste pas.`);
            break;
          }
          if (!created && attempt < 3) await sleep(backoff(attempt));
        }
      }

      if (created) {
        listed++;
        selling++;
        log(`✔ "${title}" mise aux enchères : ${desc} (${listed}/${target}).`);
        await sleep(rand(1500, 3000));
      } else if (stop) {
        break;
      } else {
        log(`✘ "${title}" : impossible de créer l'enchère après plusieurs essais → carte suivante.`);
      }
    }

    log(`Enchères : ${listed}/${target} carte(s) mise(s) aux enchères${s.dryRun ? " (simulation)" : ""}.`);
    const reason = listed ? null : "aucune des cartes essayées n'a pu être mise en vente (voir le journal)";
    if (listed && !s.dryRun) {
      try {
        const m = await fetchMine(ctx);
        await (ctx.store || defaultStore()).set({ myListings: listingsSnapshot(m) });
      } catch (e) {
        if (e.cancelled || e.isAuth) throw e;
      }
    }
    return { listed, target, reason };
  }

  // ------------------------------------------------------------------
  // TÂCHE : diagnostic (lecture seule)
  // ------------------------------------------------------------------
  async function taskDiagnostic(ctx) {
    const { log, settings: s } = ctx;
    const mine = await getMine(ctx);
    log(`Connexion OK. Enchères actives : ${mine.selling}/${mine.max}.`);
    const { entries, pendingTrade } = await fetchCollection(ctx);
    const parts = RARITY_ORDER.map((r) => {
      const list = entries.filter((e) => rarityOf(e) === r);
      const copies = list.reduce((a, e) => a + (e.count || 1), 0);
      const fav = list.filter((e) => e.starred).length;
      const shiny = list.filter((e) => e.is_shiny).length;
      return `${r} ${list.length}${copies !== list.length ? ` (${copies} ex.)` : ""}${fav ? ` ★${fav}` : ""}${shiny ? ` ✨${shiny}` : ""}`;
    });
    log(`Collection : ${parts.join(" · ")}.`);
    const discardable = entries.filter(
      (e) => (s.discardRarities || []).includes(rarityOf(e)) && !protectionReason(e, s, pendingTrade)
    ).length;
    log(`La défausse toucherait ${discardable} carte(s).`);
    const pool = buildAuctionPool(entries, pendingTrade, s, log);
    log(`Réserve pour les enchères : ${pool.length} carte(s).`);
    return { ok: true };
  }

  // ------------------------------------------------------------------
  // TÂCHE : estimation de la valeur de la collection
  // ------------------------------------------------------------------
  function computeValuation(entries, prices, s) {
    const byRarity = {};
    let total = 0;
    let priced = 0;
    let noSales = 0;
    let unknown = 0;
    for (const e of entries) {
      const v = valueOf(prices, e);
      const r = rarityOf(e);
      byRarity[r] = byRarity[r] || { value: 0, cards: 0 };
      byRarity[r].cards += e.count || 1;
      if (typeof v === "number") {
        total += v * (e.count || 1);
        byRarity[r].value += v * (e.count || 1);
        priced++;
      } else if (v === null) noSales++;
      else unknown++;
    }
    const top = entries
      .filter((e) => typeof valueOf(prices, e) === "number")
      .sort((a, b) => valueOf(prices, b) - valueOf(prices, a))
      .slice(0, 10)
      .map((e) => ({ title: titleOf(e), rarity: rarityOf(e), value: valueOf(prices, e), count: e.count || 1 }));
    const gems = entries
      .filter(
        (e) =>
          (s.discardRarities || []).includes(rarityOf(e)) &&
          !(s.respectFavorites && e.starred) &&
          !(s.protectShiny && e.is_shiny) &&
          typeof valueOf(prices, e) === "number" &&
          valueOf(prices, e) >= (Number(s.valueSellMin) || 0)
      )
      .map((e) => ({ title: titleOf(e), rarity: rarityOf(e), value: valueOf(prices, e) }))
      .sort((a, b) => b.value - a.value);
    return { total: Math.round(total), priced, noSales, unknown, byRarity, top, gems, at: Date.now() };
  }

  async function taskEstimate(ctx) {
    const { log, settings: s } = ctx;
    const store = ctx.store || defaultStore();
    const { entries } = await fetchCollection(ctx);
    const prices = await getPrices(ctx, entries, {
      maxAgeMs: cacheMs(s),
      budget: Number(s.priceBudgetPerRun) || 300,
      label: "de la collection",
    });
    const val = computeValuation(entries, prices, s);
    const fmt = (n) => Math.round(n).toLocaleString("fr-FR");
    log(
      `Valeur estimée de la collection : ≈ ${fmt(val.total)} wikibidous (${val.priced} carte(s) avec un prix moyen, ${val.noSales} sans aucune vente${val.unknown ? `, ${val.unknown} pas encore estimée(s)` : ""}).`
    );
    log(
      "Par rareté : " +
        RARITY_ORDER.filter((r) => val.byRarity[r])
          .map((r) => `${r} ≈ ${fmt(val.byRarity[r].value)}`)
          .join(" · ")
    );
    if (val.top.length) log("Plus précieuses : " + val.top.slice(0, 5).map((t) => `${t.title} (${t.rarity}) ≈${t.value}`).join(", "));
    if (val.gems.length) {
      log(
        `💎 ${val.gems.length} commune(s)/peu commune(s) valent ≥ ${s.valueSellMin} W : ` +
          val.gems.slice(0, 5).map((g) => `${g.title} (${g.rarity}) ≈${g.value}`).join(", ") +
          (s.valueMode ? " — elles seront mises aux enchères au lieu d'être défaussées." : " — active le mode « valeur » pour les vendre au lieu de les défausser.")
      );
    }

    const { valuationHistory = [] } = await store.get(["valuationHistory"]);
    const day = new Date().toLocaleDateString("fr-CA");
    const hist = valuationHistory.filter((h) => h.day !== day);
    hist.push({ day, total: val.total });
    while (hist.length > 90) hist.shift();
    await store.set({ valuation: val, valuationHistory: hist });
    return { total: val.total, priced: val.priced };
  }

  async function run(task, rawCtx) {
    // Chaque requête vérifie d'abord si l'utilisateur a annulé la tâche.
    const check = rawCtx.checkCancel || (() => {});
    const ctx = {
      ...rawCtx,
      api: async (path, opts) => {
        try {
          check();
        } catch (e) {
          e.cancelled = true;
          throw e;
        }
        return rawCtx.api(path, opts);
      },
    };
    if (task === "openPacks") return taskOpenPacks(ctx);
    if (task === "discard") return taskDiscard(ctx);
    if (task === "auction") return taskAuction(ctx);
    if (task === "diagnostic") return taskDiagnostic(ctx);
    if (task === "estimate") return taskEstimate(ctx);
    if (task === "auctionCheck") return taskAuctionCheck(ctx);
    if (task === "market") return taskMarket(ctx);
    if (task === "autoBid") return taskAutoBid(ctx);
    throw new Error("Tâche inconnue : " + task);
  }

  root.WMEngine = {
    run,
    makeApi,
    RARITY_ORDER,
    fetchCollection,
    getPrices,
    priceKey,
    rarityOf,
    titleOf,
    computeValuation,
  };
})(typeof self !== "undefined" ? self : this);
