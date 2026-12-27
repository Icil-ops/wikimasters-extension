// common.js — constantes et réglages par défaut partagés entre le service
// worker, le content script, le popup et la page de réglages.

const SITE_ORIGIN = "https://www.wiki-masters.com";

const RARITIES = [
  { code: "L", label: "Légendaire" },
  { code: "UR", label: "Ultra Rare" },
  { code: "SR", label: "Super Rare" },
  { code: "R", label: "Rare" },
  { code: "PC", label: "Peu Commune" },
  { code: "C", label: "Commune" },
];

// Durées proposées par le site sur l'écran "Mettre aux enchères" (en minutes).
const AUCTION_DURATIONS = [
  { value: 10, label: "10 min" },
  { value: 30, label: "30 min" },
  { value: 60, label: "1 h" },
  { value: 180, label: "3 h" },
  { value: 360, label: "6 h" },
  { value: 720, label: "12 h" },
  { value: 1440, label: "24 h" },
];

const DEFAULT_SETTINGS = {
  enabled: true,

  // "auto" : en fond sans onglet, repli automatique sur un onglet épinglé
  // si le navigateur ne transmet pas la session depuis l'arrière-plan.
  // "tab"  : toujours via un petit onglet épinglé.
  executionMode: "auto",
  closeTabAfterTask: true,

  enableOpenPacks: true,
  openPacksIntervalMinutes: 60,

  enableDiscard: true,
  discardRarities: ["C", "PC"],

  enableAuction: true,
  auctionRarities: ["L", "UR"],
  // Nombre maximum d'enchères lancées à chaque passage (limité par les
  // emplacements libres : 5 enchères actives max sur un compte standard).
  auctionCountPerDay: 5,
  // Si tu n'as pas assez de cartes dans les raretés choisies, on descend
  // vers les raretés suivantes, sans jamais dépasser ce plancher et sans
  // toucher aux raretés défaussées.
  auctionFallbackToNextRarity: true,
  auctionFallbackMinRarity: "SR",
  // Mise de départ = prix "Moyenne" du marché − ce pourcentage.
  discountBelowRecommendedPercent: 35,
  auctionMinPrice: 10,
  auctionDurationMinutes: 720, // 12 h
  auctionOnlyDuplicates: false,
  // 0 = une fois par jour avec la défausse ; sinon toutes les N heures.
  // Toutes les heures par défaut : chaque emplacement libéré par une
  // enchère terminée est réutilisé rapidement.
  auctionEveryHours: 1,
  // Ne jamais remettre en vente une carte que tu as toi-même achetée aux
  // enchères.
  protectPurchased: true,
  // Suivi des ventes : toutes les X minutes, l'extension regarde si une
  // enchère s'est terminée (vendue ou non) et remet aussitôt une carte en
  // vente dans l'emplacement libéré.
  auctionCheckMinutes: 10,
  // Carte invendue : la fois suivante, sa mise de départ baisse de X %.
  repriceStepPercent: 20,
  // Après X échecs au prix minimum, la carte est considérée invendable :
  // elle n'est plus remise en vente (et peut être défaussée).
  maxUnsoldAttempts: 3,
  skipHopeless: true,
  discardHopeless: true,

  // ---- Analyse du marché ----
  marketScanEnabled: true,
  marketScanMinutes: 60,
  marketRarities: ["L", "UR", "SR"],
  marketEndingPages: 3,
  marketPriceBudget: 150,
  marketMinMargin: 20, // bénéfice minimum (W) pour qu'une enchère soit une "bonne affaire"
  marketMinMarginPct: 30, // … et en % du prix à payer
  marketAlert: true,
  marketAlertMargin: 60, // notification si une affaire rapporte au moins ça
  // Remplir les emplacements d'enchère libres avec des cartes de valeur
  // moyenne (entre la mise minimum et le seuil de vente) plutôt que de les
  // laisser vides.
  fillFreeSlots: true,

  // ---- Achat-revente (surenchère automatique) ----
  // Désactivé par défaut : dépense des wikibidous, à activer toi-même.
  autoBidEnabled: false,
  autoBidMinMultiplier: 2, // prix payé ≤ valeur estimée ÷ 2 → revente ×2 minimum
  autoBidRarities: ["L", "UR", "SR"],
  autoBidWindowMinutes: 30, // n'enchérir que sur les enchères qui finissent dans ce délai
  autoBidEveryMinutes: 5,
  autoBidDailyBudget: 300, // W engagés au maximum par jour
  autoBidReserve: 100, // toujours garder au moins ce solde
  autoBidMaxPerCard: 500,
  autoBidMaxPerRun: 3,
  autoBidIncrement: 1,
  flipTargetMultiplier: 2, // revente visée : ×2 le prix payé
  flipMinProfitPct: 20, // jamais revendre à moins de +20 %

  respectFavorites: true,
  protectShiny: true,

  // ---- Valeur marché ----
  // Mode "valeur" : décider défausse / enchères selon le prix moyen du
  // marché plutôt que selon la rareté seule.
  // Activé par défaut : une carte n'est jamais défaussée tant que son prix
  // n'est pas connu, ni si elle vaut assez pour être vendue.
  valueMode: true,
  valueSellMin: 15, // une carte qui vaut au moins ça part aux enchères au lieu d'être défaussée
  valueDiscardRarities: ["SR", "R", "PC", "C"], // raretés défaussables si elles valent peu…
  valueDiscardBelow: 8, // … c'est-à-dire moins que ça (la défausse ne rapporte que quelques W)
  valueDiscardNoSales: false, // … ou si elles n'ont jamais été vendues
  priceCacheHours: 24,
  priceBudgetPerRun: 300,
  dailyEstimate: true,
  // Estimation automatique des prix (nouvelles cartes + prix périmés).
  estimateEveryHours: 3,
  showPriceBadges: true,
  autoPriceVisible: true,
  // Reprendre l'ouverture des paquets dès que tu as validé la
  // vérification humaine du site.
  resumeAfterVerification: true,

  dailyMaintenanceHour: 4,

  dryRun: false,
  notifyOnRun: true,
};

// Migrations : quand une nouvelle version change un réglage par défaut
// important, on l'applique aussi aux installations existantes (une seule
// fois), sans toucher au reste des réglages de l'utilisateur.
const SETTINGS_VERSION = 2;
const SETTINGS_MIGRATIONS = {
  // v2 : mode "capital max" — estimation automatique, décisions selon la
  // valeur, enchères toutes les heures sur tous les emplacements libres.
  // Défausse selon la valeur (et non la rareté), enchères de 12 h.
  2: {
    valueMode: true,
    valueSellMin: 15,
    valueDiscardBelow: 8,
    valueDiscardRarities: ["SR", "R", "PC", "C"],
    auctionEveryHours: 1,
    auctionCountPerDay: 5,
    auctionDurationMinutes: 720,
    estimateEveryHours: 3,
    protectPurchased: true,
  },
};

if (typeof self !== "undefined") {
  self.SETTINGS_VERSION = SETTINGS_VERSION;
  self.SETTINGS_MIGRATIONS = SETTINGS_MIGRATIONS;
  self.SITE_ORIGIN = SITE_ORIGIN;
  self.RARITIES = RARITIES;
  self.AUCTION_DURATIONS = AUCTION_DURATIONS;
  self.DEFAULT_SETTINGS = DEFAULT_SETTINGS;
}
