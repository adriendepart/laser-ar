// Laser AR — prototype web de laser game en réalité augmentée.
// Détection : IA MediaPipe (personnes) + couleur du vêtement pour savoir QUI est touché.
// Réseau : messages MQTT via un broker public (WebSocket sécurisé), pas de serveur à nous.

import { FilesetResolver, ObjectDetector } from "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.2.3/vision_bundle.mjs";

// ---------- Réglages du jeu ----------
const CFG = {
  hp: 100,
  dmg: 20,          // dégâts par tir réussi
  mag: 8,           // balles par chargeur
  reloadMs: 1800,
  fireMs: 280,      // délai mini entre deux tirs
  detectEveryMs: 90,
  minColorShare: 0.035, // part mini de pixels de la couleur dans la silhouette
};

// Couleurs portées par les joueurs : teinte (0-360) et tolérance
const COLORS = [
  { id: "rouge",  css: "#ff2d3d", hue: 355, tol: 16 },
  { id: "jaune",  css: "#ffe227", hue: 55,  tol: 14 },
  { id: "vert",   css: "#22d65a", hue: 125, tol: 30 },
  { id: "cyan",   css: "#14d6e6", hue: 185, tol: 16 },
  { id: "bleu",   css: "#2f5bff", hue: 225, tol: 22 },
  { id: "violet", css: "#c23bff", hue: 290, tol: 24 },
];
const colorById = id => COLORS.find(c => c.id === id);

const BROKERS = [
  "wss://broker.hivemq.com:8884/mqtt",
  "wss://broker.emqx.io:8084/mqtt",
];
const TOPIC = code => `laserar/v1/${code}`;

// ---------- État ----------
const $ = id => document.getElementById(id);
const me = {
  id: Math.random().toString(36).slice(2, 10),
  name: "", color: null, team: "A",
  hp: CFG.hp, alive: true, kills: 0, joinedAt: Date.now(),
};
let room = null;       // code
let client = null;     // client MQTT
let players = {};      // id -> état reçu
let mode = "ffa";
let running = false;   // partie en cours
let training = false;
let ammo = CFG.mag, reloading = false, lastShot = 0;
let detector = null, stream = null, lastDetect = 0, people = [], debug = false;
let heartbeat = null;

// ---------- Écrans ----------
function show(id) {
  document.querySelectorAll(".screen").forEach(s => s.classList.toggle("on", s.id === id));
}
const homeMsg = t => ($("homeMsg").textContent = t || "");
const lobbyMsg = t => ($("lobbyMsg").textContent = t || "");

// ---------- Accueil ----------
try {
  me.name = localStorage.getItem("laserar.name") || "";
  me.color = localStorage.getItem("laserar.color") || null;
} catch {}
$("name").value = me.name;

function drawColors(taken = []) {
  $("colors").innerHTML = COLORS.map(c =>
    `<button data-c="${c.id}" aria-label="${c.id}" class="${c.id === me.color ? "sel" : ""} ${taken.includes(c.id) ? "taken" : ""}" style="background:${c.css}"></button>`
  ).join("");
}
drawColors();
$("colors").addEventListener("click", e => {
  const b = e.target.closest("button[data-c]");
  if (!b) return;
  me.color = b.dataset.c;
  drawColors();
});

function readProfile() {
  me.name = $("name").value.trim().slice(0, 14);
  if (!me.name) { homeMsg("Choisis un pseudo."); return false; }
  if (!me.color) { homeMsg("Choisis la couleur que tu portes."); return false; }
  try { localStorage.setItem("laserar.name", me.name); localStorage.setItem("laserar.color", me.color); } catch {}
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
  me.hp = CFG.hp; me.alive = true;
  await startGameScreen();
  center("Vise une personne habillée en couleur, puis tire.", 4000);
});

// ---------- Réseau ----------
function connect(brokerIdx = 0) {
  return new Promise((resolve, reject) => {
    if (!window.mqtt) { reject(new Error("Librairie réseau non chargée")); return; }
    const url = BROKERS[brokerIdx];
    const c = window.mqtt.connect(url, {
      clientId: "laserar_" + me.id, clean: true, connectTimeout: 6000, reconnectPeriod: 2000,
    });
    let done = false;
    const fail = () => {
      if (done) return; done = true; c.end(true);
      if (brokerIdx + 1 < BROKERS.length) connect(brokerIdx + 1).then(resolve, reject);
      else reject(new Error("Connexion impossible"));
    };
    const t = setTimeout(fail, 7000);
    c.on("connect", () => {
      $("netState").textContent = "Connecté";
      if (done) return; done = true; clearTimeout(t); resolve(c);
    });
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
  send({ t: "st", name: me.name, color: me.color, team: me.team, hp: me.hp, alive: me.alive,
         kills: me.kills, joinedAt: me.joinedAt, mode: isHost() ? mode : undefined, running });
}

async function enterRoom(code) {
  homeMsg("Connexion…");
  room = code;
  players = {};
  try { client = await connect(); }
  catch (e) { homeMsg("Impossible de joindre le serveur de jeu. Vérifie ta connexion Internet."); room = null; return; }
  client.subscribe(TOPIC(room));
  client.on("message", (_t, buf) => {
    let m; try { m = JSON.parse(buf.toString()); } catch { return; }
    if (!m || typeof m !== "object" || m.from === me.id) return;
    onMessage(m);
  });
  homeMsg("");
  $("lobbyCode").textContent = room;
  show("lobby");
  sendState();
  send({ t: "hi" });
  clearInterval(heartbeat);
  heartbeat = setInterval(() => { sendState(); prune(); drawLobby(); }, 2000);
  drawLobby();
}

function leaveRoom() {
  clearInterval(heartbeat);
  if (client) { send({ t: "bye" }); client.end(); }
  client = null; room = null; players = {}; running = false;
  stopCamera();
  show("home");
}

function prune() {
  const now = Date.now();
  for (const id in players) if (now - players[id].seen > 8000) delete players[id];
}

function str(v, n) { return String(v ?? "").slice(0, n); }

function onMessage(m) {
  const id = str(m.from, 16);
  switch (m.t) {
    case "hi": sendState(); break;
    case "bye": delete players[id]; drawLobby(); break;
    case "st": {
      if (!colorById(m.color)) return;
      players[id] = {
        id, name: str(m.name, 14), color: m.color, team: m.team === "B" ? "B" : "A",
        hp: Math.max(0, Math.min(CFG.hp, +m.hp || 0)), alive: !!m.alive,
        kills: Math.max(0, +m.kills || 0), joinedAt: +m.joinedAt || 0, seen: Date.now(),
      };
      if (m.mode && id === hostId()) setMode(m.mode === "teams" ? "teams" : "ffa", false);
      drawLobby(); drawScore();
      break;
    }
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

// L'hôte = le joueur arrivé en premier encore présent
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

function esc(s) { return String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }

function drawLobby() {
  if (!room) return;
  const list = [{ ...me, id: me.id }, ...Object.values(players)];
  const host = hostId();
  $("players").innerHTML = list.map(p => {
    const c = colorById(p.color);
    const tags = [p.id === host ? "hôte" : "", mode === "teams" ? (p.team === "B" ? "Bravo" : "Alpha") : "", p.id === me.id ? "toi" : ""].filter(Boolean).join(" · ");
    return `<li><span class="dot" style="background:${c ? c.css : "#555"}"></span>${esc(p.name)}<span class="tag">${tags}</span></li>`;
  }).join("");
  const dup = Object.values(players).some(p => p.color === me.color);
  const h = isHost();
  $("btnStart").disabled = !h;
  $("btnStart").textContent = h ? "Lancer la partie" : "En attente de l'hôte…";
  document.querySelectorAll(".mode").forEach(b => (b.disabled = !h));
  lobbyMsg(dup ? "Un autre joueur a la même couleur que toi : changez, sinon les tirs seront confondus." : "");
}

$("btnStart").addEventListener("click", () => {
  if (!isHost()) return;
  send({ t: "start", mode });
  startMatch();
});
$("btnLeave").addEventListener("click", leaveRoom);

// ---------- Partie ----------
async function startMatch() {
  training = false;
  running = true;
  me.hp = CFG.hp; me.alive = true; me.kills = 0;
  ammo = CFG.mag; reloading = false;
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
    try {
      await startCamera();
      await loadDetector();
    } catch (e) {
      $("loading").textContent = "Impossible d'ouvrir la caméra ou l'IA : " + (e.message || e) + ". Autorise la caméra dans le navigateur, puis recharge la page.";
      return;
    }
    $("loading").classList.add("hidden");
    requestAnimationFrame(loop);
  }
  try { await navigator.wakeLock?.request("screen"); } catch {}
}

async function startCamera() {
  stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 } },
  });
  const v = $("cam");
  v.srcObject = stream;
  await v.play();
}
function stopCamera() {
  stream?.getTracks().forEach(t => t.stop());
  stream = null;
}

async function loadDetector() {
  if (detector) return;
  const files = await FilesetResolver.forVisionTasks("https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.2.3/wasm");
  const opts = model => ({
    baseOptions: { modelAssetPath: "https://storage.googleapis.com/mediapipe-models/object_detector/efficientdet_lite0/float16/1/efficientdet_lite0.tflite", delegate: model },
    runningMode: "VIDEO", scoreThreshold: 0.35, categoryAllowlist: ["person"], maxResults: 6,
  });
  try { detector = await ObjectDetector.createFromOptions(files, opts("GPU")); }
  catch { detector = await ObjectDetector.createFromOptions(files, opts("CPU")); }
}

// Conversion coordonnées vidéo -> écran (la vidéo est en object-fit: cover)
function coverMap() {
  const v = $("cam"), W = innerWidth, H = innerHeight;
  const vw = v.videoWidth, vh = v.videoHeight;
  const s = Math.max(W / vw, H / vh);
  return { s, ox: (W - vw * s) / 2, oy: (H - vh * s) / 2, W, H };
}

function loop(now) {
  if (!stream) return;
  const v = $("cam");
  if (detector && v.readyState >= 2 && now - lastDetect > CFG.detectEveryMs) {
    lastDetect = now;
    try { people = detector.detectForVideo(v, now).detections.map(d => d.boundingBox); } catch { people = []; }
  }
  drawOverlay();
  requestAnimationFrame(loop);
}

function targetUnderCross() {
  const { s, ox, oy, W, H } = coverMap();
  const cx = W / 2, cy = H / 2, pad = 10;
  let best = null;
  for (const b of people) {
    const x = b.originX * s + ox, y = b.originY * s + oy, w = b.width * s, h = b.height * s;
    if (cx >= x - pad && cx <= x + w + pad && cy >= y - pad && cy <= y + h + pad) {
      if (!best || w * h < best.w * best.h) best = { box: b, x, y, w, h }; // la plus proche du viseur = la plus petite qui le contient
    }
  }
  return best;
}

function drawOverlay() {
  const c = $("overlay");
  if (c.width !== innerWidth || c.height !== innerHeight) { c.width = innerWidth; c.height = innerHeight; }
  const g = c.getContext("2d");
  g.clearRect(0, 0, c.width, c.height);
  const t = targetUnderCross();
  $("cross").classList.toggle("lock", !!t);
  if (!debug) return;
  const { s, ox, oy } = coverMap();
  g.lineWidth = 3;
  for (const b of people) {
    g.strokeStyle = t && t.box === b ? "#ff3b5c" : "rgba(255,255,255,.7)";
    g.strokeRect(b.originX * s + ox, b.originY * s + oy, b.width * s, b.height * s);
  }
}

// Lit la couleur dominante portée par la personne visée
const sampler = document.createElement("canvas");
function identifyColor(box) {
  const v = $("cam");
  // zone : buste et bras (centre de la silhouette)
  const x = box.originX + box.width * 0.12, y = box.originY + box.height * 0.15;
  const w = box.width * 0.76, h = box.height * 0.55;
  const SW = 64, SH = Math.max(16, Math.round(64 * h / Math.max(1, w)));
  sampler.width = SW; sampler.height = SH;
  const g = sampler.getContext("2d", { willReadFrequently: true });
  g.drawImage(v, x, y, w, h, 0, 0, SW, SH);
  const px = g.getImageData(0, 0, SW, SH).data;
  const counts = Object.fromEntries(COLORS.map(c => [c.id, 0]));
  const total = SW * SH;
  for (let i = 0; i < px.length; i += 4) {
    const [hue, sat, val] = hsv(px[i], px[i + 1], px[i + 2]);
    if (sat < 0.45 || val < 0.28) continue;
    for (const c of COLORS) {
      let d = Math.abs(hue - c.hue); if (d > 180) d = 360 - d;
      if (d <= c.tol) { counts[c.id]++; break; }
    }
  }
  let bestId = null, bestN = 0;
  for (const id in counts) if (counts[id] > bestN) { bestN = counts[id]; bestId = id; }
  return bestN / total >= CFG.minColorShare ? bestId : null;
}
function hsv(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  let h = 0;
  if (d) {
    if (mx === r) h = ((g - b) / d) % 6; else if (mx === g) h = (b - r) / d + 2; else h = (r - g) / d + 4;
    h *= 60; if (h < 0) h += 360;
  }
  return [h, mx ? d / mx : 0, mx];
}

// ---------- Tir ----------
function fire() {
  if (!running || !me.alive || reloading) return;
  const now = performance.now();
  if (now - lastShot < CFG.fireMs) return;
  if (ammo <= 0) { reload(); return; }
  lastShot = now; ammo--;
  sfx("shot"); navigator.vibrate?.(30);
  drawHud();
  const t = targetUnderCross();
  if (!t) { if (ammo === 0) reload(); return; }
  const colorId = identifyColor(t.box);
  if (training) {
    center(colorId ? `Touché : couleur ${colorId}` : "Personne touchée, couleur non reconnue", 1500);
    hitMarker();
  } else if (!colorId) {
    center("Couleur non reconnue", 900);
  } else if (colorId === me.color) {
    center("C'est ta propre couleur ?", 900);
  } else {
    const target = Object.values(players).find(p => p.color === colorId);
    if (!target) center(`Aucun joueur en ${colorId}`, 900);
    else if (mode === "teams" && target.team === me.team) center("Allié !", 900);
    else if (!target.alive) center(`${target.name} est déjà éliminé`, 900);
    else { send({ t: "hit", to: target.id, dmg: CFG.dmg }); hitMarker(); center(`Touché : ${target.name}`, 700); }
  }
  if (ammo === 0) reload();
}

function onHit(m, fromId) {
  if (m.to !== me.id || !running || !me.alive) return;
  const shooter = players[fromId];
  if (mode === "teams" && shooter && shooter.team === me.team) return;
  const dmg = Math.max(0, Math.min(50, +m.dmg || 0));
  me.hp = Math.max(0, me.hp - dmg);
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
  if (training) { training = false; stopCamera(); show("home"); return; }
  me.alive = false; sendState();
  stopCamera(); show("lobby");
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
  $("endList").innerHTML = (Array.isArray(m.ranking) ? m.ranking : []).slice(0, 12)
    .map(r => `<li>${esc(str(r[0], 14))} — ${+r[1] || 0} élim.</li>`).join("");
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
  const all = [me, ...Object.values(players)];
  $("score").innerHTML = all.map(p => {
    const c = colorById(p.color);
    return `<div><span class="dot" style="display:inline-block;width:10px;height:10px;background:${c ? c.css : "#555"}"></span> ${esc(p.name)} ${p.alive ? p.hp : "✕"}</div>`;
  }).join("");
}
let centerT = null;
function center(t, ms) {
  $("center").textContent = t;
  clearTimeout(centerT); centerT = setTimeout(() => ($("center").textContent = ""), ms);
}
function feed(t) {
  const d = document.createElement("div"); d.textContent = t;
  $("feed").prepend(d);
  setTimeout(() => d.remove(), 6000);
}
function hitMarker() {
  $("cross").classList.add("hitm");
  setTimeout(() => $("cross").classList.remove("hitm"), 200);
  sfx("hit");
}

// ---------- Sons (synthétisés, aucun fichier) ----------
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
