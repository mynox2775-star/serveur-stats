#!/usr/bin/env node
/**
 * check.js
 * --------
 * Script sans dépendance (Node >= 18, fetch natif) qui :
 *   1. interroge l'API publique mcsrvstat.us pour connaître l'état du serveur
 *      Minecraft 91.197.6.19:22751 et la liste des joueurs connectés,
 *   2. lit (ou crée) stats.json à la racine du dépôt,
 *   3. met à jour, pour chaque joueur VU EN LIGNE lors de ce passage :
 *        - firstSeen     : première fois qu'on l'a vu (ne change jamais une fois posé)
 *        - lastSeen      : horodatage de cette exécution
 *        - totalMinutes  : +5 minutes (durée approximative entre deux checks du cron)
 *        - online        : true
 *      et marque online:false tous les joueurs qui ne sont plus dans la liste
 *      (en conservant leur historique / lastSeen inchangé).
 *
 * Conçu pour tourner dans GitHub Actions, mais fonctionne aussi en local :
 *   node check.js
 */

"use strict";

const fs = require("fs");
const path = require("path");

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------
const SERVER_ADDRESS = "91.197.6.19:22751";
const API_URL = `https://api.mcsrvstat.us/3/${SERVER_ADDRESS}`;
const STATS_PATH = path.join(__dirname, "stats.json");

// Durée (en minutes) créditée à chaque joueur en ligne à chaque exécution du
// script. Le workflow tourne toutes les 5 minutes, donc 5 minutes créditées
// par passage est une approximation raisonnable du temps réellement passé
// en jeu entre deux checks.
const MINUTES_PER_RUN = 5;

// Délai max (ms) avant d'abandonner la requête vers l'API, pour ne jamais
// faire traîner le job GitHub Actions indéfiniment.
const FETCH_TIMEOUT_MS = 15000;

// ---------------------------------------------------------------------------
// Utilitaires
// ---------------------------------------------------------------------------

/** Horodatage ISO 8601 (UTC) du moment présent. */
function nowIso() {
  return new Date().toISOString();
}

/**
 * fetch() avec timeout, pour éviter qu'un API lente ou down ne bloque le job.
 */
async function fetchWithTimeout(url, ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fetch(url, {
      signal: controller.signal,
      headers: { "User-Agent": "minecraft-stats-tracker (GitHub Actions)" },
    });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Charge stats.json s'il existe, sinon retourne une structure vide valide.
 * Si le fichier existe mais est corrompu/illisible, on log une erreur claire
 * et on repart d'une structure vide plutôt que de planter tout le workflow.
 */
function loadStats() {
  if (!fs.existsSync(STATS_PATH)) {
    return {
      server: SERVER_ADDRESS,
      lastCheck: null,
      lastOnline: null,
      serverOnline: false,
      players: {},
    };
  }

  try {
    const raw = fs.readFileSync(STATS_PATH, "utf8");
    const parsed = JSON.parse(raw);
    return {
      server: SERVER_ADDRESS,
      lastCheck: parsed.lastCheck ?? null,
      lastOnline: parsed.lastOnline ?? null,
      serverOnline: Boolean(parsed.serverOnline),
      players: parsed.players && typeof parsed.players === "object" ? parsed.players : {},
    };
  } catch (err) {
    console.error(`[check.js] stats.json illisible, on repart de zéro : ${err.message}`);
    return {
      server: SERVER_ADDRESS,
      lastCheck: null,
      lastOnline: null,
      serverOnline: false,
      players: {},
    };
  }
}

/** Ecrit stats.json joliment formaté (diff git propre et lisible). */
function saveStats(stats) {
  fs.writeFileSync(STATS_PATH, JSON.stringify(stats, null, 2) + "\n", "utf8");
}

/**
 * Extrait une clé stable pour identifier un joueur dans stats.json.
 * On préfère l'UUID (stable, unique) ; si le serveur ne l'expose pas
 * (certains serveurs offline-mode / proxys le masquent), on retombe sur
 * le pseudo en minuscules, préfixé pour éviter toute collision avec un
 * vrai UUID.
 */
function playerKey(player) {
  if (player.uuid && typeof player.uuid === "string" && player.uuid.trim() !== "") {
    return player.uuid.trim();
  }
  return `name:${String(player.name || "inconnu").trim().toLowerCase()}`;
}

// ---------------------------------------------------------------------------
// Logique principale
// ---------------------------------------------------------------------------
async function main() {
  const stats = loadStats();
  const timestamp = nowIso();

  let data;
  try {
    const res = await fetchWithTimeout(API_URL, FETCH_TIMEOUT_MS);
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} ${res.statusText}`);
    }
    data = await res.json();
  } catch (err) {
    // L'API est injoignable ou le serveur ne répond pas : on ne casse rien,
    // on log juste l'incident et on quitte sans modifier stats.json.
    console.error(`[check.js] Echec de la requête vers ${API_URL} : ${err.message}`);
    stats.lastCheck = timestamp;
    stats.serverOnline = false;
    saveStats(stats);
    process.exit(0);
  }

  const serverOnline = Boolean(data.online);
  stats.lastCheck = timestamp;
  stats.serverOnline = serverOnline;
  if (serverOnline) stats.lastOnline = timestamp;

  // Liste des joueurs actuellement connectés, si l'API l'expose.
  // Note : mcsrvstat.us ne renvoie la liste nominative que si le plugin/serveur
  // la rend publique ET que le nombre de joueurs reste sous une certaine limite ;
  // si "list" est absent on ne peut pas suivre les joueurs individuellement
  // pour ce passage (mais serverOnline / player count restent à jour).
  const list = serverOnline && data.players && Array.isArray(data.players.list)
    ? data.players.list
    : [];

  const seenKeys = new Set();

  for (const rawPlayer of list) {
    // L'API peut renvoyer soit des objets {name, uuid}, soit (rarement) de
    // simples chaînes selon le serveur interrogé : on gère les deux cas.
    const player = typeof rawPlayer === "string" ? { name: rawPlayer } : rawPlayer;
    if (!player || !player.name) continue;

    const key = playerKey(player);
    seenKeys.add(key);

    const existing = stats.players[key];

    stats.players[key] = {
      name: player.name,
      uuid: player.uuid || (existing && existing.uuid) || null,
      firstSeen: existing?.firstSeen || timestamp,
      lastSeen: timestamp,
      totalMinutes: (existing?.totalMinutes || 0) + MINUTES_PER_RUN,
      online: true,
    };
  }

  // Tous les joueurs connus mais absents de cette liste passent hors-ligne.
  // On NE touche PAS à leur lastSeen / totalMinutes : ils gardent leur
  // historique, seul le statut "online" change.
  for (const key of Object.keys(stats.players)) {
    if (!seenKeys.has(key)) {
      stats.players[key].online = false;
    }
  }

  saveStats(stats);

  console.log(
    `[check.js] ${timestamp} — serveur ${serverOnline ? "en ligne" : "hors ligne"}, ` +
      `${list.length} joueur(s) détecté(s), ${Object.keys(stats.players).length} joueur(s) au total dans l'historique.`
  );
}

main().catch((err) => {
  console.error(`[check.js] Erreur inattendue : ${err.stack || err.message}`);
  process.exit(1);
});
