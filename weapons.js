// Arsenal : noms et visuels originaux. Valeurs inspirées des FPS militaires modernes.
// rpm = cadence (coups/min) ; mode : auto | semi | bolt | pump
// dmg = dégâts par balle (100 PV par joueur) ; head = multiplicateur tête
// range = portée efficace en mètres (au-delà, les dégâts baissent)
// hip / ads = dispersion en pixels (hanche / en visée) ; zoom = grossissement en visée ; scope = lunette

export const WEAPONS = [
  { id: "vanguard", name: "Vanguard AR", cls: "Fusil d'assaut", mode: "auto", rpm: 720, dmg: 25, head: 1.4,
    mag: 30, reserve: 120, reload: 2.3, tacReload: 1.7, range: 35, hip: 40, ads: 5, zoom: 1.35, adsTime: .22, scope: false,
    look: { body: 150, barrel: 70, mag: "curved", stock: "solid", sight: "dot", color: "#3b4148", accent: "#6b7a52" } },
  { id: "hornet", name: "Hornet SMG", cls: "Mitraillette", mode: "auto", rpm: 900, dmg: 20, head: 1.3,
    mag: 32, reserve: 160, reload: 1.9, tacReload: 1.5, range: 15, hip: 28, ads: 9, zoom: 1.2, adsTime: .15, scope: false,
    look: { body: 115, barrel: 30, mag: "straight", stock: "folded", sight: "dot", color: "#2c3036", accent: "#a6aab0" } },
  { id: "bulldog", name: "Bulldog 12", cls: "Fusil à pompe", mode: "pump", rpm: 75, dmg: 16, pellets: 8, head: 1.0,
    mag: 6, reserve: 30, reload: 3.0, tacReload: 2.4, range: 9, hip: 70, ads: 50, zoom: 1.1, adsTime: .2, scope: false,
    look: { body: 140, barrel: 90, mag: "tube", stock: "solid", sight: "bead", color: "#4a3a2c", accent: "#2b2b2b" } },
  { id: "ranger", name: "Ranger DMR", cls: "Fusil tactique", mode: "semi", rpm: 260, dmg: 45, head: 1.8,
    mag: 15, reserve: 60, reload: 2.6, tacReload: 2.0, range: 70, hip: 55, ads: 2, zoom: 2.2, adsTime: .3, scope: true,
    look: { body: 165, barrel: 85, mag: "box", stock: "solid", sight: "scope", color: "#5a5a4a", accent: "#2b2b2b" } },
  { id: "longbow", name: "Longbow .50", cls: "Fusil de précision", mode: "bolt", rpm: 45, dmg: 95, head: 2.5,
    mag: 5, reserve: 25, reload: 3.4, tacReload: 2.8, range: 200, hip: 110, ads: 0, zoom: 3.5, adsTime: .4, scope: true,
    look: { body: 175, barrel: 120, mag: "box", stock: "sniper", sight: "bigscope", color: "#3d4a3a", accent: "#1f1f1f" } },
  { id: "rhino", name: "Rhino LMG", cls: "Mitrailleuse légère", mode: "auto", rpm: 620, dmg: 27, head: 1.3,
    mag: 75, reserve: 150, reload: 5.0, tacReload: 4.2, range: 40, hip: 55, ads: 8, zoom: 1.35, adsTime: .38, scope: false,
    look: { body: 175, barrel: 80, mag: "drum", stock: "solid", sight: "dot", color: "#33373a", accent: "#57603f" } },
];

export const SECONDARIES = [
  { id: "viper", name: "Viper 9", cls: "Pistolet", mode: "semi", rpm: 400, dmg: 28, head: 1.5,
    mag: 12, reserve: 48, reload: 1.5, tacReload: 1.2, range: 15, hip: 22, ads: 6, zoom: 1.15, adsTime: .12, scope: false,
    look: { body: 70, barrel: 10, mag: "grip", stock: "none", sight: "iron", color: "#2a2d31", accent: "#8b9096" } },
  { id: "magnum", name: "Atlas .44", cls: "Revolver", mode: "semi", rpm: 160, dmg: 50, head: 1.6,
    mag: 6, reserve: 24, reload: 2.4, tacReload: 2.4, range: 25, hip: 30, ads: 4, zoom: 1.2, adsTime: .15, scope: false,
    look: { body: 80, barrel: 35, mag: "cylinder", stock: "none", sight: "iron", color: "#9aa0a6", accent: "#4a3426" } },
];

export const ALL = [...WEAPONS, ...SECONDARIES];
export const byId = id => ALL.find(w => w.id === id);

// Dessin de l'arme vue à la 1re personne (profil légèrement tourné, en bas à droite)
export const weaponImg = w => `<img src="models/${w.id}.jpg" alt="" loading="lazy">`;
export const kind = w => (/Pistolet|Revolver/.test(w.cls) ? "pistol" : "rifle");
export function weaponSVG(w) {
  const L = w.look, B = L.body, BR = L.barrel, c = L.color, a = L.accent;
  const x0 = 40, y0 = 60, W = x0 + B + BR + 30;
  const parts = [];
  // crosse
  if (L.stock === "solid") parts.push(`<path d="M0 ${y0 - 4} L${x0} ${y0 - 10} L${x0} ${y0 + 22} L4 ${y0 + 34} Z" fill="${a}"/>`);
  if (L.stock === "sniper") parts.push(`<path d="M0 ${y0 - 8} L${x0} ${y0 - 10} L${x0} ${y0 + 20} L22 ${y0 + 22} L8 ${y0 + 40} L0 ${y0 + 38} Z" fill="${a}"/>`);
  if (L.stock === "folded") parts.push(`<rect x="${x0 - 30}" y="${y0 + 2}" width="34" height="5" fill="${a}"/>`);
  // corps
  parts.push(`<rect x="${x0}" y="${y0 - 12}" width="${B}" height="26" rx="3" fill="${c}"/>`);
  parts.push(`<rect x="${x0 + 8}" y="${y0 - 6}" width="${B * .45}" height="4" fill="${a}" opacity=".7"/>`);
  // poignée
  parts.push(`<path d="M${x0 + B * .32} ${y0 + 14} l18 0 l-6 36 l-18 0 Z" fill="${c}"/>`);
  // chargeur
  const mx = x0 + B * .55;
  if (L.mag === "curved") parts.push(`<path d="M${mx} ${y0 + 14} l20 0 q4 26 14 44 l-20 6 q-12 -22 -14 -50 Z" fill="${a}"/>`);
  if (L.mag === "straight") parts.push(`<rect x="${mx}" y="${y0 + 14}" width="16" height="48" fill="${a}"/>`);
  if (L.mag === "box") parts.push(`<rect x="${mx}" y="${y0 + 14}" width="22" height="24" fill="${a}"/>`);
  if (L.mag === "drum") parts.push(`<circle cx="${mx + 14}" cy="${y0 + 34}" r="22" fill="${a}"/>`);
  if (L.mag === "tube") parts.push(`<rect x="${x0 + B}" y="${y0 + 6}" width="${BR * .8}" height="8" fill="${a}"/>`);
  if (L.mag === "cylinder") parts.push(`<rect x="${x0 + B * .6}" y="${y0 - 14}" width="22" height="22" rx="6" fill="${a}"/>`);
  // canon
  parts.push(`<rect x="${x0 + B}" y="${y0 - 6}" width="${BR}" height="9" fill="${a}"/>`);
  parts.push(`<rect x="${x0 + B + BR}" y="${y0 - 8}" width="12" height="13" fill="${c}"/>`);
  // organes de visée
  if (L.sight === "dot") parts.push(`<rect x="${x0 + B * .45}" y="${y0 - 26}" width="34" height="14" rx="3" fill="#1b1d20"/><circle cx="${x0 + B * .45 + 30}" cy="${y0 - 19}" r="2.5" fill="#ff3344"/>`);
  if (L.sight === "scope" || L.sight === "bigscope") {
    const r = L.sight === "bigscope" ? 13 : 10, sl = L.sight === "bigscope" ? 90 : 64;
    parts.push(`<rect x="${x0 + B * .35}" y="${y0 - 14 - 2 * r}" width="${sl}" height="${2 * r}" rx="${r}" fill="#16181a"/><rect x="${x0 + B * .35 + sl - 6}" y="${y0 - 16 - 2 * r}" width="12" height="${2 * r + 4}" rx="3" fill="#0d0e0f"/>`);
  }
  if (L.sight === "iron" || L.sight === "bead") parts.push(`<rect x="${x0 + B + BR - 4}" y="${y0 - 14}" width="4" height="8" fill="#111"/>`);
  return `<svg viewBox="0 -20 ${W} 130" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">${parts.join("")}</svg>`;
}

// Fiche de stats normalisées 0-1 pour l'écran de sélection
export function stats(w) {
  const dps = w.dmg * (w.pellets || 1) * w.rpm / 60;
  return [
    ["Dégâts", Math.min(1, w.dmg * (w.pellets || 1) / 110)],
    ["Cadence", Math.min(1, w.rpm / 900)],
    ["Portée", Math.min(1, Math.log10(w.range) / Math.log10(200))],
    ["Précision", 1 - Math.min(1, w.ads / 50)],
    ["Maniabilité", 1 - Math.min(1, (w.adsTime - .1) / .35)],
    ["Puissance de feu", Math.min(1, dps / 320)],
  ];
}
