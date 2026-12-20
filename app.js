// Laser AR — prototype web de laser game en réalité augmentée.
// Détection : IA MediaPipe qui repère les personnes à la caméra.
// Identification : chaque joueur est photographié de face et de dos avant la partie.
//   On en tire une "signature" (histogramme des couleurs du haut et du bas + empreinte IA de l'image).
//   Au tir, la personne visée est comparée aux signatures de tous les joueurs.
// Réseau : messages MQTT via un broker public (WebSocket sécurisé), pas de serveur à nous.

import { FilesetResolver, ObjectDetector, ImageEmbedder } from "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.2.3/vision_bundle.mjs";

// ---------- Réglages ----------
const CFG = {
  hp: 100,
  dmg: 20,            // dégâts par tir réussi
  mag: 8,             // balles par chargeur
  reloadMs: 1800,
  fireMs: 280,        // délai mini entre deux tirs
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
const TOPIC = code => `laserar/v2/${code}`;

// ---------- État ----------
const $ = id => document.getElementById(id);
const me = {
  id: Math.random().toString(36).slice(2, 10),
  name: "", team: "A", hp: CFG.hp, alive: true, kills: 0, joinedAt: Date.now(),
  sigs: { front: null, back: null },  // signatures {hist, emb, thumb}
};
let room = null, client = null, players = {}, mode = "ffa";
let running = false, training = false;
let ammo = CFG.mag, reloading = false, lastShot = 0;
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
  me.hp = CFG.hp; me.alive = true; ammo = CFG.mag;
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
      if (m.mode && id === hostId()) setMode(m.mode === "teams" ? "teams" : "ffa", false);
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
    case "start": if (id === hostId()) { setMode(m.mode === "teams" ? "teams" : "ffa", false); startMatch(); } break;
    case "hit": onHit(m, id); break;
    case "kill": {
      const k = players[str(m.by, 16)], v = players[id];
      if (m.by === me.id) { me.kills++; center("Élimination !", 1500); }
      feed(`${k ? k.name : m.by === me.id ? me.name : "?"} ⟶ ${v ? v.name : "?"}`);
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
  $("teamBox").classList.toggle("hidden", m !== "teams");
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
    const tags = [p.id === host ? "hôte" : "", mode === "teams" ? (p.team === "B" ? "Bravo" : "Alpha") : "",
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

// ---------- Partie ----------
async function startMatch() {
  training = false; running = true;
  me.hp = CFG.hp; me.alive = true; me.kills = 0;
  ammo = CFG.mag; reloading = false;
  $("trainBox").classList.add("hidden");
  $("endBox").classList.add("hidden");
  $("feed").innerHTML = "";
  await startGameScreen();
  sendState();
  center("Go !", 1200);
}
async function startGameScreen() {
  show("game");
  $("score").classList.toggle("hidden", training);
  drawHud();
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
function stopCamera() { stream?.getTracks().forEach(t => t.stop()); stream = null; }

// vidéo (object-fit: cover) -> écran
function coverMap(v) {
  const W = innerWidth, H = innerHeight, s = Math.max(W / v.videoWidth, H / v.videoHeight);
  return { s, ox: (W - v.videoWidth * s) / 2, oy: (H - v.videoHeight * s) / 2, W, H };
}
function loop(now) {
  if (!stream) return;
  const v = $("cam");
  if (detector && v.readyState >= 2 && now - lastDetect > CFG.detectEveryMs) { lastDetect = now; people = detectPeople(v); }
  drawOverlay();
  requestAnimationFrame(loop);
}
function targetUnderCross() {
  const v = $("cam"); if (!v.videoWidth) return null;
  const { s, ox, oy, W, H } = coverMap(v), cx = W / 2, cy = H / 2, pad = 10;
  let best = null;
  for (const b of people) {
    const x = b.originX * s + ox, y = b.originY * s + oy, w = b.width * s, h = b.height * s;
    if (cx >= x - pad && cx <= x + w + pad && cy >= y - pad && cy <= y + h + pad && (!best || w * h < best.w * best.h)) best = { box: b, w, h };
  }
  return best;
}
function drawOverlay() {
  const c = $("overlay");
  if (c.width !== innerWidth || c.height !== innerHeight) { c.width = innerWidth; c.height = innerHeight; }
  const g = c.getContext("2d"); g.clearRect(0, 0, c.width, c.height);
  const t = targetUnderCross();
  $("cross").classList.toggle("lock", !!t);
  if (!debug) return;
  const { s, ox, oy } = coverMap($("cam"));
  g.lineWidth = 3;
  for (const b of people) { g.strokeStyle = t && t.box === b ? "#ff3b5c" : "rgba(255,255,255,.7)"; g.strokeRect(b.originX * s + ox, b.originY * s + oy, b.width * s, b.height * s); }
}
const pct = x => Math.round(x * 100) + " %";

// ---------- Tir ----------
function fire() {
  if (!running || !me.alive || reloading) return;
  const now = performance.now();
  if (now - lastShot < CFG.fireMs) return;
  if (ammo <= 0) { reload(); return; }
  lastShot = now; ammo--;
  sfx("shot"); navigator.vibrate?.(30); drawHud();
  const t = targetUnderCross();
  if (t) {
    const sig = signature(crop($("cam"), t.box));
    if (training) trainShot(sig);
    else gameShot(sig);
  }
  if (ammo === 0) reload();
}
function gameShot(sig) {
  const foes = Object.values(players).filter(p => p.alive && nPhotos(p) && !(mode === "teams" && p.team === me.team));
  // on compare aussi à soi-même et aux alliés : si la personne visée leur ressemble plus, on ne touche pas un adversaire par erreur
  const others = Object.values(players).filter(p => !foes.includes(p) && nPhotos(p));
  const cands = [...foes, ...others].map(p => ({ key: p.id, label: p.name, sigs: [p.sigs.front, p.sigs.back], foe: foes.includes(p) }));
  if (!cands.length) { center("Personne à toucher", 900); return; }
  const { best, scored } = recognize(sig, cands);
  if (debug) feed(scored.slice(0, 3).map(s => `${s.label} ${pct(s.score)}`).join(" · "));
  if (!best) { center("Cible non reconnue", 900); return; }
  if (!best.foe) { center(mode === "teams" ? `Allié : ${best.label}` : `${best.label} est déjà éliminé`, 900); return; }
  send({ t: "hit", to: best.key, dmg: CFG.dmg });
  hitMarker(); center(`Touché : ${best.label}`, 700);
}
function trainShot(sig) {
  if (!trainTargets.length) { center("Personne détectée. Mémorise-la d'abord.", 1500); return; }
  const { best, scored } = recognize(sig, trainTargets.map((t, i) => ({ key: i, label: t.name, sigs: t.sigs })));
  hitMarker();
  center(best ? `Reconnu : ${best.label}` : "Pas sûr de qui c'est", 1500);
  feed(scored.map(s => `${s.label} ${pct(s.score)}`).join(" · "));
}
$("btnLearn").addEventListener("click", () => {
  const t = targetUnderCross();
  if (!t) { center("Vise d'abord une personne", 1200); return; }
  const sig = signature(crop($("cam"), t.box), true);
  const last = trainTargets[trainTargets.length - 1];
  // si on vient de mémoriser quelqu'un, la 2e prise (de dos) s'ajoute à la même personne
  if (last && last.sigs.length < 2 && last.pending) { last.sigs.push(sig); last.pending = false; center(`${last.name} : dos mémorisé`, 1200); }
  else { trainTargets.push({ name: `Cible ${trainTargets.length + 1}`, sigs: [sig], pending: true }); center(`Cible ${trainTargets.length} mémorisée. Tu peux ajouter son dos.`, 2000); }
  drawTrain();
});
function drawTrain() {
  $("trainList").innerHTML = trainTargets.map(t => `${esc(t.name)} (${t.sigs.length === 2 ? "face + dos" : "1 photo"})`).join("<br>") +
    (trainTargets.length ? `<br><button id="btnNext">Nouvelle cible</button>` : "");
  $("btnNext")?.addEventListener("click", () => { const l = trainTargets[trainTargets.length - 1]; if (l) l.pending = false; center("Vise la cible suivante et mémorise-la", 1500); });
}

function onHit(m, fromId) {
  if (m.to !== me.id || !running || !me.alive) return;
  const shooter = players[fromId];
  if (mode === "teams" && shooter && shooter.team === me.team) return;
  me.hp = Math.max(0, me.hp - Math.max(0, Math.min(50, +m.dmg || 0)));
  sfx("hurt"); navigator.vibrate?.([60, 40, 60]);
  $("flash").classList.add("on"); setTimeout(() => $("flash").classList.remove("on"), 60);
  if (me.hp <= 0) {
    me.alive = false;
    send({ t: "kill", by: fromId });
    feed(`${shooter ? shooter.name : "?"} ⟶ ${me.name}`);
    center("Éliminé", 3000);
  }
  drawHud(); sendState();
  if (isHost()) checkEnd();
}
function reload() {
  if (reloading || ammo === CFG.mag) return;
  reloading = true; drawHud(); sfx("reload");
  setTimeout(() => { ammo = CFG.mag; reloading = false; drawHud(); }, CFG.reloadMs);
}
$("btnFire").addEventListener("pointerdown", e => { e.preventDefault(); unlockAudio(); fire(); });
$("btnReload").addEventListener("click", reload);
$("btnDebug").addEventListener("click", () => { debug = !debug; $("btnDebug").classList.toggle("sel", debug); });
$("btnQuit").addEventListener("click", () => {
  running = false;
  if (training) { training = false; $("trainBox").classList.add("hidden"); stopCamera(); show("home"); return; }
  me.alive = false; sendState(); stopCamera(); show("lobby");
});

// ---------- Fin de partie (décidée par l'hôte) ----------
setInterval(() => { if (room && running && !training && isHost()) checkEnd(); }, 1000);
function checkEnd() {
  const all = [me, ...Object.values(players)];
  if (all.length < 2) return;
  const alive = all.filter(p => p.alive);
  let winner = null;
  if (mode === "teams") {
    const teams = new Set(alive.map(p => p.team));
    if (teams.size <= 1) winner = teams.size ? (alive[0].team === "B" ? "Équipe Bravo" : "Équipe Alpha") : "Personne";
  } else if (alive.length <= 1) winner = alive[0] ? alive[0].name : "Personne";
  if (winner === null) return;
  const ranking = all.slice().sort((a, b) => (b.alive - a.alive) || (b.kills - a.kills)).map(p => [p.name, p.kills]);
  const msg = { t: "end", winner, ranking };
  send(msg); endMatch(msg);
}
function endMatch(m) {
  if (!running) return;
  running = false;
  $("endTitle").textContent = "Victoire : " + str(m.winner, 30);
  $("endList").innerHTML = (Array.isArray(m.ranking) ? m.ranking : []).slice(0, 12).map(r => `<li>${esc(str(r[0], 14))} — ${+r[1] || 0} élim.</li>`).join("");
  $("btnAgain").classList.toggle("hidden", !isHost());
  $("endBox").classList.remove("hidden");
  sfx("end");
}
$("btnAgain").addEventListener("click", () => { if (isHost()) { send({ t: "start", mode }); startMatch(); } });
$("btnBack").addEventListener("click", () => { stopCamera(); show("lobby"); });

// ---------- HUD ----------
function drawHud() {
  $("hpFill").style.width = (me.hp / CFG.hp * 100) + "%";
  $("hpFill").style.background = me.hp > 50 ? "var(--ok)" : me.hp > 25 ? "#ffc53d" : "var(--acc)";
  $("hpTxt").textContent = me.hp;
  $("ammo").textContent = reloading ? "Recharge…" : `${ammo} / ${CFG.mag}`;
  $("btnFire").disabled = !me.alive;
  drawScore();
}
function drawScore() {
  if (training) return;
  $("score").innerHTML = [me, ...Object.values(players)].map(p => `<div>${esc(p.name)} ${p.alive ? p.hp : "✕"}</div>`).join("");
}
let centerT = null;
function center(t, ms) { $("center").textContent = t; clearTimeout(centerT); centerT = setTimeout(() => ($("center").textContent = ""), ms); }
function feed(t) { const d = document.createElement("div"); d.textContent = t; $("feed").prepend(d); setTimeout(() => d.remove(), 6000); }
function hitMarker() { $("cross").classList.add("hitm"); setTimeout(() => $("cross").classList.remove("hitm"), 200); sfx("hit"); }

// ---------- Sons (synthétisés) ----------
let ac = null;
function unlockAudio() { try { ac = ac || new (window.AudioContext || window.webkitAudioContext)(); ac.resume(); } catch {} }
function sfx(kind) {
  if (!ac) return;
  const o = ac.createOscillator(), g = ac.createGain(), t = ac.currentTime;
  const p = { shot: [900, 120, .12, "sawtooth"], hit: [1400, 1800, .08, "square"], hurt: [180, 60, .25, "square"],
              reload: [300, 500, .15, "triangle"], end: [440, 880, .5, "sine"] }[kind];
  o.type = p[3];
  o.frequency.setValueAtTime(p[0], t); o.frequency.exponentialRampToValueAtTime(p[1], t + p[2]);
  g.gain.setValueAtTime(.25, t); g.gain.exponentialRampToValueAtTime(.001, t + p[2]);
  o.connect(g).connect(ac.destination); o.start(t); o.stop(t + p[2]);
}
document.addEventListener("pointerdown", unlockAudio, { once: true });
