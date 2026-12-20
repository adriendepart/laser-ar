// Laser AR — prototype web de laser game en réalité augmentée.
// Détection : IA MediaPipe qui repère les personnes à la caméra.
// Identification : chaque joueur est photographié de face et de dos avant la partie.
//   On en tire une "signature" (histogramme des couleurs du haut et du bas + empreinte IA de l'image).
//   Au tir, la personne visée est comparée aux signatures de tous les joueurs.
// Réseau : messages MQTT via un broker public (WebSocket sécurisé), pas de serveur à nous.

import { FilesetResolver, ObjectDetector, ImageEmbedder } from "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.2.3/vision_bundle.mjs";
import { WEAPONS, SECONDARIES, byId, weaponSVG, stats } from "./weapons.js";

// ---------- Réglages ----------
const CFG = {
  hp: 100,
  regenDelay: 4000,   // ms sans dégâts avant régénération
  regenPerSec: 35,
  respawnMs: 5000,
  limitFfa: 10,       // éliminations pour gagner (mêlée)
  limitTdm: 20,       // éliminations d'équipe pour gagner
  headZone: 0.17,     // haut de la silhouette compté comme tête
  personH: 1.7,       // taille moyenne (m) pour estimer la distance
  detectEveryMs: 90,
  // Reconnaissance
  wHist: 0.65,        // poids des couleurs de la tenue
  wEmb: 0.35,         // poids de l'empreinte IA
  minScore: 0.55,     // score mini pour accepter une reconnaissance
  minMargin: 0.04,    // écart mini avec le 2e candidat
};
const VISION = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.2.3/wasm";
const DET_MODEL = "https://storage.googleapis.com/mediapipe-models/object_detector/efficientdet_lite0/float16/1/efficientdet_lite0.tflite";
const EMB_MODEL = "https://storage.googleapis.com/mediapipe-models/image_embedder/mobilenet_v3_small/float32/1/mobilenet_v3_small.tflite";
const BROKERS = ["wss://broker.hivemq.com:8884/mqtt", "wss://broker.emqx.io:8084/mqtt"];
const TOPIC = code => `laserar/v3/${code}`;

// ---------- État ----------
const $ = id => document.getElementById(id);
const me = {
  id: Math.random().toString(36).slice(2, 10),
  name: "", team: "A", hp: CFG.hp, alive: true, kills: 0, joinedAt: Date.now(),
  sigs: { front: null, back: null },  // signatures {hist, emb, thumb}
};
let room = null, client = null, players = {}, mode = "ffa";
let running = false, training = false;
let loadout = { prim: "vanguard", sec: "viper" };
try { const l = JSON.parse(localStorage.getItem("laserar.loadout") || "null"); if (l && byId(l.prim) && byId(l.sec)) loadout = l; } catch {}
let detector = null, embedder = null, visionFiles = null;
let stream = null, lastDetect = 0, people = [], debug = false, lastTs = 0;
let heartbeat = null;
let trainTargets = []; // entraînement : [{name, sig}]

// ---------- Écrans ----------
function show(id) { document.querySelectorAll(".screen").forEach(s => s.classList.toggle("on", s.id === id)); }
const homeMsg = t => ($("homeMsg").textContent = t || "");
const lobbyMsg = t => ($("lobbyMsg").textContent = t || "");
const esc = s => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const str = (v, n) => String(v ?? "").slice(0, n);
const ts = () => (lastTs = Math.max(lastTs + 1, performance.now())); // horodatage toujours croissant pour l'IA

// ---------- Accueil ----------
try { me.name = localStorage.getItem("laserar.name") || ""; } catch {}
$("name").value = me.name;

function readProfile() {
  me.name = $("name").value.trim().slice(0, 14);
  if (!me.name) { homeMsg("Choisis un pseudo."); return false; }
  try { localStorage.setItem("laserar.name", me.name); } catch {}
  return true;
}
$("btnCreate").addEventListener("click", () => {
  if (!readProfile()) return;
  const L = "ABCDEFGHJKLMNPQRSTUVWXYZ";
  let c = ""; for (let i = 0; i < 4; i++) c += L[Math.floor(Math.random() * L.length)];
  enterRoom(c);
});
$("btnJoin").addEventListener("click", () => {
  if (!readProfile()) return;
  const c = $("code").value.trim().toUpperCase();
  if (!/^[A-Z]{4}$/.test(c)) { homeMsg("Le code fait 4 lettres."); return; }
  enterRoom(c);
});
$("btnTrain").addEventListener("click", async () => {
  training = true; running = true;
  resetPlayer();
  $("trainBox").classList.remove("hidden");
  drawTrain();
  await startGameScreen();
  center("1) Vise un ami et touche « Mémoriser ». 2) Tire : le jeu dit qui il reconnaît.", 6000);
});

// ---------- IA ----------
async function loadVision() {
  visionFiles = visionFiles || await FilesetResolver.forVisionTasks(VISION);
  if (!detector) {
    const o = d => ({ baseOptions: { modelAssetPath: DET_MODEL, delegate: d }, runningMode: "VIDEO",
                      scoreThreshold: 0.35, categoryAllowlist: ["person"], maxResults: 6 });
    try { detector = await ObjectDetector.createFromOptions(visionFiles, o("GPU")); }
    catch { detector = await ObjectDetector.createFromOptions(visionFiles, o("CPU")); }
  }
  if (!embedder) {
    const o = d => ({ baseOptions: { modelAssetPath: EMB_MODEL, delegate: d }, runningMode: "IMAGE", l2Normalize: true });
    try { embedder = await ImageEmbedder.createFromOptions(visionFiles, o("GPU")); }
    catch { embedder = await ImageEmbedder.createFromOptions(visionFiles, o("CPU")); }
  }
}
function detectPeople(video) {
  try { return detector.detectForVideo(video, ts()).detections.map(d => d.boundingBox); } catch { return []; }
}

// Découpe la personne (cadre en pixels vidéo) dans un canvas
function crop(video, box, maxH = 256) {
  const s = Math.min(1, maxH / box.height);
  const c = document.createElement("canvas");
  c.width = Math.max(8, Math.round(box.width * s)); c.height = Math.max(8, Math.round(box.height * s));
  c.getContext("2d", { willReadFrequently: true }).drawImage(video, box.originX, box.originY, box.width, box.height, 0, 0, c.width, c.height);
  return c;
}

// Histogramme de couleurs : 12 teintes x 2 saturations + 4 niveaux de gris = 28 cases
const BINS = 28;
function histRegion(data, W, y0, y1, x0, x1) {
  const h = new Array(BINS).fill(0); let n = 0;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    const i = (y * W + x) * 4;
    const [hue, sat, val] = hsv(data[i], data[i + 1], data[i + 2]);
    let b;
    if (sat < 0.22 || val < 0.12) b = 24 + Math.min(3, Math.floor(val * 4));
    else b = Math.floor(hue / 30) % 12 * 2 + (sat > 0.55 ? 1 : 0);
    h[b]++; n++;
  }
  return h.map(v => n ? v / n : 0);
}
function hsv(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  let h = 0;
  if (d) { h = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4; h *= 60; if (h < 0) h += 360; }
  return [h, mx ? d / mx : 0, mx];
}

// Signature d'une personne découpée
function signature(c, withThumb = false) {
  const W = 32, H = 64, sm = document.createElement("canvas");
  sm.width = W; sm.height = H;
  const g = sm.getContext("2d", { willReadFrequently: true });
  g.drawImage(c, 0, 0, W, H);
  const d = g.getImageData(0, 0, W, H).data;
  // haut du corps (15 à 52 %) et bas (52 à 92 %), en ignorant les bords (fond)
  const x0 = Math.round(W * 0.2), x1 = Math.round(W * 0.8);
  const hist = [...histRegion(d, W, Math.round(H * 0.15), Math.round(H * 0.52), x0, x1),
                ...histRegion(d, W, Math.round(H * 0.52), Math.round(H * 0.92), x0, x1)].map(v => Math.round(v * 1000) / 1000);
  let emb = null;
  try { emb = Array.from(embedder.embed(c).embeddings[0].floatEmbedding).map(v => Math.round(v * 127)); } catch {}
  const sig = { hist, emb };
  if (withThumb) {
    const t = document.createElement("canvas"); t.width = 72; t.height = Math.round(72 * c.height / c.width);
    t.getContext("2d").drawImage(c, 0, 0, t.width, t.height);
    sig.thumb = t.toDataURL("image/jpeg", 0.6);
  }
  return sig;
}
function histSim(a, b) { // intersection, moyenne haut/bas
  let s1 = 0, s2 = 0;
  for (let i = 0; i < BINS; i++) s1 += Math.min(a[i], b[i]);
  for (let i = BINS; i < 2 * BINS; i++) s2 += Math.min(a[i], b[i]);
  return (s1 + s2) / 2;
}
function embSim(a, b) {
  if (!a || !b || a.length !== b.length) return null;
  let d = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? d / Math.sqrt(na * nb) : null;
}
function sigScore(s, ref) {
  const h = histSim(s.hist, ref.hist), e = embSim(s.emb, ref.emb);
  return e === null ? h : CFG.wHist * h + CFG.wEmb * Math.max(0, e);
}
// candidats : [{key, label, sigs:[sig...]}] -> meilleur + scores
function recognize(sig, candidates) {
  const scored = candidates.map(c => ({ ...c, score: Math.max(0, ...c.sigs.filter(Boolean).map(r => sigScore(sig, r))) }))
    .sort((a, b) => b.score - a.score);
  const best = scored[0], second = scored[1];
  const ok = best && best.score >= CFG.minScore && (!second || best.score - second.score >= CFG.minMargin);
  return { best: ok ? best : null, scored };
}
const validSig = s => s && Array.isArray(s.hist) && s.hist.length === 2 * BINS && s.hist.every(Number.isFinite) &&
  (s.emb == null || (Array.isArray(s.emb) && s.emb.length <= 4096 && s.emb.every(Number.isFinite)));

// ---------- Prise de photo ----------
let snapSide = null, snapStream = null, snapFacing = "environment", snapBox = null, snapRaf = 0;
async function openSnap(side) {
  snapSide = side;
  $("snapTitle").textContent = side === "front" ? "Photo de face" : "Photo de dos";
  $("snapMsg").textContent = "Chargement…";
  $("snapTake").disabled = true;
  show("snap");
  try { await loadVision(); await startSnapCam(); }
  catch (e) { $("snapMsg").textContent = "Caméra ou IA indisponible : " + (e.message || e); return; }
  snapLoop();
}
async function startSnapCam() {
  snapStream?.getTracks().forEach(t => t.stop());
  snapStream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: snapFacing }, width: { ideal: 1280 }, height: { ideal: 720 } } });
  $("snapCam").srcObject = snapStream; await $("snapCam").play();
}
function closeSnap() {
  clearTimeout(snapRaf);
  snapStream?.getTracks().forEach(t => t.stop()); snapStream = null;
  show("lobby");
}
function snapLoop() {
  const v = $("snapCam");
  if (!snapStream) return;
  if (v.readyState >= 2) {
    const boxes = detectPeople(v);
    snapBox = boxes.sort((a, b) => b.width * b.height - a.width * a.height)[0] || null;
    const full = snapBox && snapBox.height > v.videoHeight * 0.45;
    $("snapTake").disabled = !snapBox;
    $("snapMsg").textContent = !snapBox ? "Personne détectée : cadre le joueur en entier." : full ? "Parfait, prends la photo." : "Rapproche-toi un peu.";
    const c = $("snapOverlay"); c.width = innerWidth; c.height = innerHeight;
    const g = c.getContext("2d"); g.clearRect(0, 0, c.width, c.height);
    if (snapBox) { const m = coverMap(v); g.strokeStyle = "#3ee08f"; g.lineWidth = 4; g.strokeRect(snapBox.originX * m.s + m.ox, snapBox.originY * m.s + m.oy, snapBox.width * m.s, snapBox.height * m.s); }
  }
  snapRaf = setTimeout(() => requestAnimationFrame(snapLoop), 120);
}
$("snapTake").addEventListener("click", () => {
  if (!snapBox) return;
  const sig = signature(crop($("snapCam"), snapBox), true);
  me.sigs[snapSide] = sig;
  sendSig(snapSide);
  drawShots(); closeSnap(); drawLobby();
});
$("snapCancel").addEventListener("click", closeSnap);
$("snapFlip").addEventListener("click", async () => { snapFacing = snapFacing === "environment" ? "user" : "environment"; try { await startSnapCam(); } catch {} });
$("shotFront").addEventListener("click", () => openSnap("front"));
$("shotBack").addEventListener("click", () => openSnap("back"));
function drawShots() {
  for (const [side, id] of [["front", "shotFront"], ["back", "shotBack"]]) {
    const s = me.sigs[side], b = $(id);
    b.classList.toggle("done", !!s);
    b.querySelector("img").src = s?.thumb || "";
  }
}

// ---------- Réseau ----------
function connect(i = 0) {
  return new Promise((resolve, reject) => {
    if (!window.mqtt) { reject(new Error("Librairie réseau non chargée")); return; }
    const c = window.mqtt.connect(BROKERS[i], { clientId: "laserar_" + me.id, clean: true, connectTimeout: 6000, reconnectPeriod: 2000 });
    let done = false;
    const fail = () => {
      if (done) return; done = true; c.end(true);
      if (i + 1 < BROKERS.length) connect(i + 1).then(resolve, reject); else reject(new Error("Connexion impossible"));
    };
    const t = setTimeout(fail, 7000);
    c.on("connect", () => { $("netState").textContent = "Connecté"; if (!done) { done = true; clearTimeout(t); resolve(c); } });
    c.on("reconnect", () => ($("netState").textContent = "Reconnexion…"));
    c.on("offline", () => ($("netState").textContent = "Hors ligne, reconnexion…"));
    c.on("error", () => { if (!done) { clearTimeout(t); fail(); } });
  });
}
function send(msg) {
  if (!client || !room) return;
  msg.from = me.id;
  client.publish(TOPIC(room), JSON.stringify(msg));
}
function sendState() {
  send({ t: "st", name: me.name, team: me.team, hp: me.hp, alive: me.alive, kills: me.kills, joinedAt: me.joinedAt,
         has: [!!me.sigs.front, !!me.sigs.back], mode: isHost() ? mode : undefined, running });
}
function sendSig(side) { if (me.sigs[side]) send({ t: "sig", side, sig: me.sigs[side] }); }

async function enterRoom(code) {
  homeMsg("Connexion…");
  room = code; players = {};
  try { client = await connect(); }
  catch { homeMsg("Impossible de joindre le serveur de jeu. Vérifie ta connexion Internet."); room = null; return; }
  client.subscribe(TOPIC(room));
  client.on("message", (_t, buf) => {
    let m; try { m = JSON.parse(buf.toString()); } catch { return; }
    if (!m || typeof m !== "object" || m.from === me.id) return;
    onMessage(m);
  });
  homeMsg("");
  $("lobbyCode").textContent = room;
  drawShots(); show("lobby");
  sendState(); sendSig("front"); sendSig("back");
  send({ t: "hi" });
  clearInterval(heartbeat);
  heartbeat = setInterval(() => { sendState(); prune(); drawLobby(); }, 2000);
  drawLobby();
}
function leaveRoom() {
  clearInterval(heartbeat);
  if (client) { send({ t: "bye" }); client.end(); }
  client = null; room = null; players = {}; running = false;
  stopCamera(); show("home");
}
function prune() { const now = Date.now(); for (const id in players) if (now - players[id].seen > 8000) delete players[id]; }

function onMessage(m) {
  const id = str(m.from, 16);
  switch (m.t) {
    case "hi": sendState(); sendSig("front"); sendSig("back"); break;
    case "bye": delete players[id]; drawLobby(); break;
    case "st": {
      const p = players[id] || { sigs: { front: null, back: null } };
      Object.assign(p, {
        id, name: str(m.name, 14) || "?", team: m.team === "B" ? "B" : "A",
        hp: Math.max(0, Math.min(CFG.hp, +m.hp || 0)), alive: !!m.alive,
        kills: Math.max(0, +m.kills || 0), joinedAt: +m.joinedAt || 0, seen: Date.now(),
      });
      players[id] = p;
      // il a des photos que je n'ai pas reçues : je les redemande
      if (Array.isArray(m.has) && ((m.has[0] && !p.sigs.front) || (m.has[1] && !p.sigs.back))) send({ t: "need", to: id });
      if (m.mode && id === hostId()) setMode(cleanMode(m.mode), false);
      drawLobby(); drawScore();
      break;
    }
    case "sig": {
      if (!players[id] || !["front", "back"].includes(m.side) || !validSig(m.sig)) return;
      const t = typeof m.sig.thumb === "string" && m.sig.thumb.length < 20000 && /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(m.sig.thumb) ? m.sig.thumb : null;
      players[id].sigs[m.side] = { hist: m.sig.hist, emb: m.sig.emb || null, thumb: t };
      drawLobby();
      break;
    }
    case "need": if (m.to === me.id) { sendSig("front"); sendSig("back"); } break;
    case "start": if (id === hostId()) { setMode(cleanMode(m.mode), false); startMatch(); } break;
    case "hit": onHit(m, id); break;
    case "kill": {
      const k = players[str(m.by, 16)], v = players[id], w = byId(m.w);
      if (m.by === me.id) onMyKill(v, !!m.head);
      feed(`${k ? k.name : m.by === me.id ? me.name : "?"} [${w ? w.name : "?"}${m.head ? " · tête" : ""}] ${v ? v.name : "?"}`);
      break;
    }
    case "end": if (id === hostId()) endMatch(m); break;
  }
}
function hostId() {
  const all = [{ id: me.id, joinedAt: me.joinedAt }, ...Object.values(players)];
  all.sort((a, b) => a.joinedAt - b.joinedAt || (a.id < b.id ? -1 : 1));
  return all[0].id;
}
const isHost = () => hostId() === me.id;

// ---------- Salle d'attente ----------
function setMode(m, broadcast = true) {
  mode = m;
  document.querySelectorAll(".mode").forEach(b => b.classList.toggle("sel", b.dataset.mode === m));
  $("teamBox").classList.toggle("hidden", m !== "tdm");
  if (broadcast) sendState();
}
document.querySelectorAll(".mode").forEach(b => b.addEventListener("click", () => { if (isHost()) setMode(b.dataset.mode); }));
document.querySelectorAll(".team").forEach(b => b.addEventListener("click", () => {
  me.team = b.dataset.team;
  document.querySelectorAll(".team").forEach(x => x.classList.toggle("sel", x === b));
  sendState(); drawLobby();
}));
const nPhotos = p => (p.sigs.front ? 1 : 0) + (p.sigs.back ? 1 : 0);
function drawLobby() {
  if (!room) return;
  const list = [me, ...Object.values(players)];
  const host = hostId();
  $("players").innerHTML = list.map(p => {
    const th = p.sigs.front?.thumb || p.sigs.back?.thumb;
    const tags = [p.id === host ? "hôte" : "", mode === "tdm" ? (p.team === "B" ? "Bravo" : "Alpha") : "",
                  `${nPhotos(p)}/2 photos`, p.id === me.id ? "toi" : ""].filter(Boolean).join(" · ");
    return `<li><span class="dot" ${th ? `style="background-image:url('${th}')"` : ""}></span>${esc(p.name)}<span class="tag">${tags}</span></li>`;
  }).join("");
  const h = isHost(), missing = list.filter(p => nPhotos(p) === 0).map(p => p.name);
  $("btnStart").disabled = !h || missing.length > 0;
  $("btnStart").textContent = h ? "Lancer la partie" : "En attente de l'hôte…";
  document.querySelectorAll(".mode").forEach(b => (b.disabled = !h));
  lobbyMsg(missing.length ? `Photos manquantes : ${missing.join(", ")}` : "");
}
$("btnStart").addEventListener("click", () => { if (!isHost()) return; send({ t: "start", mode }); startMatch(); });
$("btnLeave").addEventListener("click", leaveRoom);
const cleanMode = m => (["ffa", "tdm", "elim"].includes(m) ? m : "ffa");

// ---------- Équipement ----------
function drawLoadout() {
  const card = (w, slot) => `<button class="wcard ${loadout[slot] === w.id ? "sel" : ""}" data-w="${w.id}" data-slot="${slot}">
    ${weaponSVG(w)}<span><b>${w.name}</b><span class="cls">${w.cls} · ${w.mag} coups · ${{ auto: "automatique", semi: "semi-auto", bolt: "à verrou", pump: "à pompe" }[w.mode]}${w.scope ? " · lunette" : ""}</span>
    <span class="bars">${stats(w).map(([k, v]) => `${k}<i style="--v:${Math.round(v * 100)}%"></i>`).join("")}</span></span></button>`;
  $("primList").innerHTML = WEAPONS.map(w => card(w, "prim")).join("");
  $("secList").innerHTML = SECONDARIES.map(w => card(w, "sec")).join("");
  $("loadPrim").textContent = byId(loadout.prim).name + " (" + byId(loadout.prim).cls + ")";
  $("loadSec").textContent = byId(loadout.sec).name + " (" + byId(loadout.sec).cls + ")";
}
$("loadout").addEventListener("click", e => {
  const b = e.target.closest(".wcard"); if (!b) return;
  loadout[b.dataset.slot] = b.dataset.w;
  try { localStorage.setItem("laserar.loadout", JSON.stringify(loadout)); } catch {}
  drawLoadout();
});
$("btnLoadout").addEventListener("click", () => { drawLoadout(); show("loadout"); });
$("btnLoadoutHome").addEventListener("click", () => { drawLoadout(); show("loadout"); });
$("loadDone").addEventListener("click", () => show(room ? "lobby" : "home"));
drawLoadout();

// ---------- Partie ----------
let slots = [], cur = 0;            // armes en main : [{w, mag, reserve}]
let ads = false, triggerHeld = false, triggerFresh = false;
let lastShot = 0, bloom = 0, reloadT = null, swapping = false, lastDamage = 0, streak = 0;
let respawnT = null, lastStateSent = 0;
const W = () => slots[cur].w;

function resetPlayer() {
  me.hp = CFG.hp; me.alive = true;
  slots = [byId(loadout.prim), byId(loadout.sec)].map(w => ({ w, mag: w.mag, reserve: w.reserve }));
  cur = 0; streak = 0; bloom = 0;
  clearTimeout(reloadT); reloadT = null; swapping = false;
  setAds(false); drawGun(); drawHud();
}
async function startMatch() {
  training = false; running = true; me.kills = 0;
  clearTimeout(respawnT); $("respawn").classList.add("hidden");
  resetPlayer();
  $("trainBox").classList.add("hidden");
  $("endBox").classList.add("hidden");
  $("feed").innerHTML = "";
  await startGameScreen();
  sendState();
  center({ ffa: `Mêlée générale : 1er à ${CFG.limitFfa} éliminations`, tdm: `Match à mort par équipe : 1re équipe à ${CFG.limitTdm}`, elim: "Élimination : une seule vie" }[mode], 2500);
}
async function startGameScreen() {
  show("game");
  $("score").classList.toggle("hidden", training);
  drawGun(); drawHud();
  if (!stream) {
    $("loading").classList.remove("hidden");
    try { await loadVision(); await startCamera(); }
    catch (e) { $("loading").textContent = "Impossible d'ouvrir la caméra ou l'IA : " + (e.message || e) + ". Autorise la caméra dans le navigateur, puis recharge la page."; return; }
    $("loading").classList.add("hidden");
    requestAnimationFrame(loop);
  }
  try { await navigator.wakeLock?.request("screen"); } catch {}
}
async function startCamera() {
  stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 } } });
  $("cam").srcObject = stream; await $("cam").play();
}
function stopCamera() { stream?.getTracks().forEach(t => t.stop()); stream = null; triggerHeld = false; }

// vidéo (object-fit: cover, zoom de visée) -> écran
function coverMap(v, zoom = 1) {
  const W = innerWidth, H = innerHeight, s = Math.max(W / v.videoWidth, H / v.videoHeight) * zoom;
  return { s, ox: W / 2 - v.videoWidth * s / 2, oy: H / 2 - v.videoHeight * s / 2, W, H };
}
const curZoom = () => (ads && slots.length ? W().zoom : 1);
function screenBoxes() {
  const v = $("cam"); if (!v.videoWidth) return [];
  const { s, ox, oy } = coverMap(v, curZoom());
  return people.map(b => ({ box: b, x: b.originX * s + ox, y: b.originY * s + oy, w: b.width * s, h: b.height * s }));
}
function boxAt(boxes, px, py) {
  let best = null;
  for (const b of boxes) if (px >= b.x && px <= b.x + b.w && py >= b.y && py <= b.y + b.h && (!best || b.w * b.h < best.w * best.h)) best = b;
  return best;
}
// distance estimée (m) à partir de la hauteur de la silhouette
function distance(box) {
  const v = $("cam"), f = Math.max(v.videoWidth, v.videoHeight) * 0.785;
  const cut = box.originY < 3 || box.originY + box.height > v.videoHeight - 3; // personne coupée = proche
  const d = f * CFG.personH / Math.max(1, box.height);
  return cut ? Math.min(d, 3) : d;
}
const spread = () => (ads ? W().ads : W().hip) * (1 + bloom);

function loop(now) {
  if (!stream) return;
  const v = $("cam");
  if (detector && v.readyState >= 2 && now - lastDetect > CFG.detectEveryMs) { lastDetect = now; people = detectPeople(v); }
  // tir automatique tant que la détente est enfoncée
  if (triggerHeld) tryFire(now);
  // retour de la dispersion
  bloom = Math.max(0, bloom - 0.04);
  $("cross").style.setProperty("--g", Math.max(6, spread()) + "px");
  // régénération de la vie
  if (running && me.alive && me.hp < CFG.hp && Date.now() - lastDamage > CFG.regenDelay) {
    me.hp = Math.min(CFG.hp, me.hp + CFG.regenPerSec / 60);
    drawHud();
    if (Date.now() - lastStateSent > 1000) { lastStateSent = Date.now(); sendState(); }
  }
  drawOverlay();
  requestAnimationFrame(loop);
}
function drawOverlay() {
  const c = $("overlay");
  if (c.width !== innerWidth || c.height !== innerHeight) { c.width = innerWidth; c.height = innerHeight; }
  const g = c.getContext("2d"); g.clearRect(0, 0, c.width, c.height);
  const boxes = screenBoxes(), t = boxAt(boxes, innerWidth / 2, innerHeight / 2);
  $("cross").classList.toggle("lock", !!t); $("dot").classList.toggle("lock", !!t);
  if (!debug) return;
  g.lineWidth = 3; g.font = "14px system-ui"; g.fillStyle = "#fff";
  for (const b of boxes) {
    g.strokeStyle = t === b ? "#ff3b5c" : "rgba(255,255,255,.7)"; g.strokeRect(b.x, b.y, b.w, b.h);
    g.strokeStyle = "rgba(255,200,0,.6)"; g.strokeRect(b.x, b.y, b.w, b.h * CFG.headZone);
    g.fillText(distance(b.box).toFixed(1) + " m", b.x + 4, b.y + b.h - 6);
  }
}

// ---------- Visée ----------
function setAds(on) {
  ads = !!on && running && me.alive && !swapping && slots.length > 0;
  const w = slots.length ? W() : null;
  const gm = $("game");
  gm.classList.toggle("ads", ads);
  gm.classList.toggle("scoped", ads && !!w?.scope);
  $("scope").classList.toggle("hidden", !(ads && w?.scope));
  gm.style.setProperty("--zoom", ads && w ? w.zoom : 1);
  gm.style.setProperty("--adsT", (w ? w.adsTime : .2) + "s");
  $("btnAds").classList.toggle("on", ads);
  if (on && ads) sfx("ads");
}
$("btnAds").addEventListener("click", () => { unlockAudio(); setAds(!ads); });

// ---------- Tir ----------
function tryFire(now) {
  const w = W(), sl = slots[cur];
  if (!running || !me.alive || swapping) return;
  if (reloadT) {
    // un fusil à pompe / revolver peut interrompre son rechargement s'il reste des cartouches
    if (sl.mag > 0 && (w.mode === "pump")) { clearTimeout(reloadT); reloadT = null; $("weapon").classList.remove("reloading"); } else return;
  }
  if (now - lastShot < 60000 / w.rpm) return;
  if (w.mode !== "auto" && !triggerFresh) return;
  triggerFresh = false;
  if (sl.mag <= 0) { sfx("empty"); if (sl.reserve > 0) reload(); return; }
  lastShot = now; sl.mag--;
  shoot(w);
  bloom = Math.min(1.2, bloom + (w.mode === "auto" ? 0.12 : 0.35));
  if (w.mode === "bolt" || w.mode === "pump") setTimeout(() => sfx(w.mode), 250);
  drawHud();
  if (sl.mag === 0 && sl.reserve > 0) setTimeout(reload, 250);
}

function shoot(w) {
  sfx("shot", w); navigator.vibrate?.(w.mode === "auto" ? 15 : 35);
  const wp = $("weapon"); wp.classList.remove("kick"); void wp.offsetWidth; wp.classList.add("kick");
  $("muzzle").classList.add("on"); setTimeout(() => $("muzzle").classList.remove("on"), 50);
  // impacts (plusieurs plombs pour le fusil à pompe)
  const boxes = screenBoxes(), cx = innerWidth / 2, cy = innerHeight / 2, r = spread();
  const hits = new Map();
  for (let i = 0; i < (w.pellets || 1); i++) {
    const a = Math.random() * 2 * Math.PI, d = r * Math.sqrt(Math.random());
    const px = cx + Math.cos(a) * d, py = cy + Math.sin(a) * d;
    const b = boxAt(boxes, px, py); if (!b) continue;
    const h = hits.get(b) || { n: 0, head: 0 };
    h.n++; if (py < b.y + b.h * CFG.headZone) h.head++;
    hits.set(b, h);
  }
  if (!hits.size) return;
  // la silhouette la plus touchée
  const [b, h] = [...hits.entries()].sort((x, y) => y[1].n - x[1].n)[0];
  const dist = distance(b.box);
  const fall = dist <= w.range ? 1 : w.pellets ? Math.max(0.15, (w.range / dist) ** 2) : Math.max(0.5, w.range / dist);
  const dmg = Math.round(w.dmg * fall * ((h.n - h.head) + h.head * w.head));
  const head = h.head > 0;
  const sig = signature(crop($("cam"), b.box));
  if (training) trainShot(sig, dmg, head, dist);
  else gameShot(sig, dmg, head, w);
}

function gameShot(sig, dmg, head, w) {
  const foes = Object.values(players).filter(p => p.alive && nPhotos(p) && !(mode === "tdm" && p.team === me.team));
  // on compare aussi aux alliés et aux éliminés : si la cible leur ressemble plus, on ne touche personne par erreur
  const others = Object.values(players).filter(p => !foes.includes(p) && nPhotos(p));
  const cands = [...foes, ...others].map(p => ({ key: p.id, label: p.name, sigs: [p.sigs.front, p.sigs.back], foe: foes.includes(p), hp: p.hp }));
  if (!cands.length) return;
  const { best, scored } = recognize(sig, cands);
  if (debug) feed(scored.slice(0, 3).map(s => `${s.label} ${pct(s.score)}`).join(" · "));
  if (!best) return;
  if (!best.foe) { center(mode === "tdm" ? `Allié : ${best.label}` : `${best.label} est à terre`, 700); return; }
  send({ t: "hit", to: best.key, dmg, head, w: w.id });
  hitMarker(best.hp - dmg <= 0, head);
  if (debug) center(`${best.label} −${dmg}${head ? " (tête)" : ""}`, 600);
}
function trainShot(sig, dmg, head, dist) {
  hitMarker(false, head);
  if (!trainTargets.length) { center(`Touché : −${dmg}${head ? " tête" : ""} à ${dist.toFixed(0)} m. Mémorise une cible pour tester la reconnaissance.`, 2000); return; }
  const { best, scored } = recognize(sig, trainTargets.map((t, i) => ({ key: i, label: t.name, sigs: t.sigs })));
  center(`${best ? best.label : "Inconnu"} : −${dmg}${head ? " (tête)" : ""} à ${dist.toFixed(0)} m`, 1500);
  feed(scored.map(s => `${s.label} ${pct(s.score)}`).join(" · "));
}
const pct = x => Math.round(x * 100) + " %";

$("btnLearn").addEventListener("click", () => {
  const t = boxAt(screenBoxes(), innerWidth / 2, innerHeight / 2);
  if (!t) { center("Vise d'abord une personne", 1200); return; }
  const sig = signature(crop($("cam"), t.box), true);
  const last = trainTargets[trainTargets.length - 1];
  if (last && last.pending) { last.sigs.push(sig); last.pending = false; center(`${last.name} : dos mémorisé`, 1200); }
  else { trainTargets.push({ name: `Cible ${trainTargets.length + 1}`, sigs: [sig], pending: true }); center(`Cible ${trainTargets.length} mémorisée. Mémorise aussi son dos.`, 2000); }
  drawTrain();
});
function drawTrain() {
  $("trainList").innerHTML = trainTargets.map(t => `${esc(t.name)} (${t.sigs.length === 2 ? "face + dos" : "1 photo"})`).join("<br>") +
    (trainTargets.length ? `<br><button id="btnNext">Nouvelle cible</button>` : "");
  $("btnNext")?.addEventListener("click", () => { const l = trainTargets[trainTargets.length - 1]; if (l) l.pending = false; center("Vise la cible suivante et mémorise-la", 1500); });
}

function reload() {
  const sl = slots[cur], w = sl.w;
  if (reloadT || swapping || sl.mag === w.mag || sl.reserve <= 0 || !me.alive) return;
  const t = (sl.mag > 0 ? w.tacReload : w.reload) * 1000;
  if (w.scope) setAds(false);
  const wp = $("weapon"); wp.style.setProperty("--relT", t + "ms");
  wp.classList.remove("reloading"); void wp.offsetWidth; wp.classList.add("reloading");
  sfx("magout"); setTimeout(() => reloadT && sfx("magin"), t * 0.7);
  reloadT = setTimeout(() => {
    const need = w.mag - sl.mag, take = Math.min(need, sl.reserve);
    sl.mag += take; sl.reserve -= take; reloadT = null;
    wp.classList.remove("reloading"); drawHud();
  }, t);
  drawHud();
}
function swap() {
  if (swapping || !me.alive || !running) return;
  clearTimeout(reloadT); reloadT = null; $("weapon").classList.remove("reloading");
  setAds(false); swapping = true;
  const wp = $("weapon"); wp.classList.remove("swap"); void wp.offsetWidth; wp.classList.add("swap");
  sfx("swap");
  setTimeout(() => { cur = 1 - cur; drawGun(); drawHud(); }, 250);
  setTimeout(() => { swapping = false; wp.classList.remove("swap"); }, 500);
}

function onHit(m, fromId) {
  if (m.to !== me.id || !running || !me.alive) return;
  const shooter = players[fromId];
  if (mode === "tdm" && shooter && shooter.team === me.team) return;
  const dmg = Math.max(0, Math.min(250, Math.round(+m.dmg || 0)));
  me.hp = Math.max(0, me.hp - dmg); lastDamage = Date.now();
  sfx("hurt"); navigator.vibrate?.([60, 40, 60]);
  $("flash").classList.add("on"); setTimeout(() => $("flash").classList.remove("on"), 80);
  if (me.hp <= 0) die(fromId, shooter, m);
  drawHud(); sendState();
  if (isHost()) checkEnd();
}
function die(fromId, shooter, m) {
  me.alive = false; me.hp = 0; streak = 0;
  setAds(false); triggerHeld = false;
  send({ t: "kill", by: fromId, w: str(m.w, 12), head: !!m.head });
  const w = byId(m.w);
  feed(`${shooter ? shooter.name : "?"} [${w ? w.name : "?"}${m.head ? " · tête" : ""}] ${me.name}`);
  const box = $("respawn"); box.classList.remove("hidden");
  if (mode === "elim") { box.textContent = `Éliminé par ${shooter ? shooter.name : "?"}. Attends la fin de la manche.`; return; }
  let n = Math.round(CFG.respawnMs / 1000);
  const tick = () => {
    if (!running) { box.classList.add("hidden"); return; }
    if (n <= 0) { box.classList.add("hidden"); resetPlayer(); sendState(); center("De retour au combat", 1000); return; }
    box.textContent = `Tué par ${shooter ? shooter.name : "?"}${w ? " (" + w.name + ")" : ""}\nRéapparition dans ${n} s`;
    n--; respawnT = setTimeout(tick, 1000);
  };
  tick();
}
function onMyKill(victim, head) {
  me.kills++; streak++;
  hitMarker(true, head);
  center(`${head ? "Tir à la tête ! " : ""}Élimination${victim ? " : " + victim.name : ""}${streak >= 3 ? ` · Série de ${streak}` : ""}`, 1600);
  sfx("kill"); sendState();
  if (isHost()) checkEnd();
}

// Commandes
const fireBtn = $("btnFire");
fireBtn.addEventListener("pointerdown", e => {
  e.preventDefault(); unlockAudio();
  fireBtn.setPointerCapture?.(e.pointerId);
  triggerHeld = true; triggerFresh = true; fireBtn.classList.add("held");
  tryFire(performance.now());
});
for (const ev of ["pointerup", "pointercancel", "lostpointercapture"]) fireBtn.addEventListener(ev, () => { triggerHeld = false; fireBtn.classList.remove("held"); });
$("btnReload").addEventListener("click", reload);
$("btnSwap").addEventListener("click", swap);
$("btnDebug").addEventListener("click", () => { debug = !debug; $("btnDebug").classList.toggle("sel", debug); });
$("btnQuit").addEventListener("click", () => {
  running = false; setAds(false);
  clearTimeout(respawnT); $("respawn").classList.add("hidden");
  if (training) { training = false; $("trainBox").classList.add("hidden"); stopCamera(); show("home"); return; }
  me.alive = false; sendState(); stopCamera(); show("lobby");
});

// ---------- Fin de partie (décidée par l'hôte) ----------
setInterval(() => { if (room && running && !training && isHost()) checkEnd(); }, 1000);
function teamKills(all, t) { return all.filter(p => p.team === t).reduce((a, p) => a + p.kills, 0); }
function checkEnd() {
  const all = [me, ...Object.values(players)];
  if (all.length < 2 || !running) return;
  let winner = null;
  if (mode === "tdm") {
    const a = teamKills(all, "A"), b = teamKills(all, "B");
    if (a >= CFG.limitTdm || b >= CFG.limitTdm) winner = a >= b ? "Équipe Alpha" : "Équipe Bravo";
  } else if (mode === "ffa") {
    const top = all.slice().sort((x, y) => y.kills - x.kills)[0];
    if (top.kills >= CFG.limitFfa) winner = top.name;
  } else {
    const alive = all.filter(p => p.alive);
    if (alive.length <= 1) winner = alive[0] ? alive[0].name : "Personne";
  }
  if (winner === null) return;
  const ranking = all.slice().sort((a, b) => (b.kills - a.kills) || (b.alive - a.alive)).map(p => [p.name, p.kills]);
  const msg = { t: "end", winner, ranking };
  send(msg); endMatch(msg);
}
function endMatch(m) {
  if (!running) return;
  running = false; setAds(false); triggerHeld = false;
  clearTimeout(respawnT); $("respawn").classList.add("hidden");
  $("endTitle").textContent = "Victoire : " + str(m.winner, 30);
  $("endList").innerHTML = (Array.isArray(m.ranking) ? m.ranking : []).slice(0, 12).map(r => `<li>${esc(str(r[0], 14))} — ${+r[1] || 0} élim.</li>`).join("");
  $("btnAgain").classList.toggle("hidden", !isHost());
  $("endBox").classList.remove("hidden");
  sfx("end");
}
$("btnAgain").addEventListener("click", () => { if (isHost()) { send({ t: "start", mode }); startMatch(); } });
$("btnBack").addEventListener("click", () => { stopCamera(); show("lobby"); });

// ---------- HUD ----------
function drawGun() { if (slots.length) { $("gun").innerHTML = weaponSVG(W()); $("wName").textContent = W().name; } }
function drawHud() {
  $("hpFill").style.width = (me.hp / CFG.hp * 100) + "%";
  $("hpFill").style.background = me.hp > 50 ? "var(--ok)" : me.hp > 25 ? "#ffc53d" : "var(--acc)";
  $("hpTxt").textContent = Math.round(me.hp);
  if (slots.length) {
    const sl = slots[cur];
    $("ammo").textContent = reloadT ? "…" : sl.mag;
    $("reserve").textContent = "/ " + sl.reserve;
    $("ammoBox").classList.toggle("low", sl.mag <= Math.ceil(sl.w.mag / 4));
  }
  $("btnFire").disabled = !me.alive;
  drawScore();
}
function drawScore() {
  if (training) return;
  const all = [me, ...Object.values(players)];
  let head = "";
  if (mode === "tdm") head = `<div><b>Alpha ${teamKills(all, "A")} — ${teamKills(all, "B")} Bravo</b> (objectif ${CFG.limitTdm})</div>`;
  if (mode === "ffa") head = `<div><b>Objectif : ${CFG.limitFfa} élim.</b></div>`;
  $("score").innerHTML = head + all.slice().sort((a, b) => b.kills - a.kills)
    .map(p => `<div>${esc(p.name)}${mode === "tdm" ? (p.team === "B" ? " (B)" : " (A)") : ""} · ${p.kills} élim. ${p.alive ? "" : "✕"}</div>`).join("");
}
let centerT = null;
function center(t, ms) { $("center").textContent = t; clearTimeout(centerT); centerT = setTimeout(() => ($("center").textContent = ""), ms); }
function feed(t) { const d = document.createElement("div"); d.textContent = t; $("feed").prepend(d); setTimeout(() => d.remove(), 6000); }
function hitMarker(kill, head) {
  const h = $("hitmark"); h.classList.toggle("kill", !!kill); h.classList.add("on");
  setTimeout(() => h.classList.remove("on"), kill ? 350 : 160);
  sfx(head ? "headshot" : "hit");
}

// ---------- Sons (synthétisés, aucun fichier) ----------
let ac = null, noiseBuf = null;
function unlockAudio() {
  try {
    ac = ac || new (window.AudioContext || window.webkitAudioContext)(); ac.resume();
    if (!noiseBuf) { noiseBuf = ac.createBuffer(1, ac.sampleRate * 0.6, ac.sampleRate); const d = noiseBuf.getChannelData(0); for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1; }
  } catch {}
}
function noise(t, dur, freq, vol, q = 0.7) {
  const n = ac.createBufferSource(), f = ac.createBiquadFilter(), g = ac.createGain();
  n.buffer = noiseBuf; f.type = "lowpass"; f.frequency.value = freq; f.Q.value = q;
  g.gain.setValueAtTime(vol, t); g.gain.exponentialRampToValueAtTime(0.001, t + dur);
  n.connect(f).connect(g).connect(ac.destination); n.start(t); n.stop(t + dur);
}
function tone(t, f0, f1, dur, type, vol = 0.2) {
  const o = ac.createOscillator(), g = ac.createGain();
  o.type = type; o.frequency.setValueAtTime(f0, t); o.frequency.exponentialRampToValueAtTime(f1, t + dur);
  g.gain.setValueAtTime(vol, t); g.gain.exponentialRampToValueAtTime(0.001, t + dur);
  o.connect(g).connect(ac.destination); o.start(t); o.stop(t + dur);
}
function sfx(kind, w) {
  if (!ac || !noiseBuf) return;
  const t = ac.currentTime;
  switch (kind) {
    case "shot": {
      const c = w?.cls || "";
      if (/précision/.test(c)) { noise(t, .5, 900, .9); tone(t, 120, 40, .4, "sine", .5); }
      else if (/pompe/.test(c)) { noise(t, .35, 1400, .9); tone(t, 90, 40, .25, "sine", .4); }
      else if (/Mitraillette|Pistolet/.test(c)) { noise(t, .12, 3500, .5); tone(t, 300, 90, .06, "square", .12); }
      else if (/Revolver|tactique/.test(c)) { noise(t, .3, 1800, .8); tone(t, 150, 50, .2, "sine", .35); }
      else { noise(t, .18, 2400, .65); tone(t, 180, 60, .1, "sine", .25); }
      break;
    }
    case "hit": tone(t, 2200, 2000, .05, "square", .08); break;
    case "headshot": tone(t, 2600, 2600, .05, "square", .1); tone(t + .06, 3200, 3200, .06, "square", .1); break;
    case "kill": tone(t, 600, 1200, .15, "triangle", .2); tone(t + .12, 1200, 1200, .2, "triangle", .15); break;
    case "hurt": tone(t, 160, 60, .25, "square", .25); break;
    case "empty": tone(t, 1800, 1500, .03, "square", .1); break;
    case "magout": noise(t, .06, 5000, .3, 4); tone(t, 700, 500, .05, "square", .08); break;
    case "magin": noise(t, .05, 5000, .4, 4); tone(t + .02, 900, 600, .05, "square", .12); break;
    case "bolt": case "pump": noise(t, .07, 4000, .35, 3); noise(t + .18, .07, 3000, .35, 3); break;
    case "swap": noise(t, .1, 2500, .2, 2); break;
    case "ads": noise(t, .06, 1500, .12); break;
    case "end": tone(t, 440, 880, .5, "sine", .2); break;
  }
}
document.addEventListener("pointerdown", unlockAudio, { once: true });
