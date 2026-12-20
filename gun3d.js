// Arme 3D en vue subjective, dessinée par-dessus la caméra (three.js).
// Modèles : pack "Ultimate Guns" de Quaternius (CC0, domaine public).
import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";

// longueur à l'écran (unités 3D) et position "à la hanche" par type d'arme
const FIT = {
  rifle:  { len: 0.72, hip: [0.15, -0.155, -0.40], yaw: 0.06 },
  pistol: { len: 0.26, hip: [0.11, -0.12, -0.36], yaw: 0.10 },
};

let renderer, scene, camera, root, loader, flashSprite, flashLight;
const guns = {};          // id -> {obj, top, muzzle}
let cur = null, ready = false;
// état d'animation
let adsK = 0, adsTarget = 0, adsSpeed = 5, scoped = false;
let kick = 0, kickRot = 0, flashT = 0;
let reloadT = 0, reloadDur = 0, swapT = 0, t0 = performance.now();

export async function init(canvas) {
  renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.0;
  scene = new THREE.Scene();
  const pm = new THREE.PMREMGenerator(renderer);
  scene.environment = pm.fromScene(new RoomEnvironment(), 0.04).texture;
  camera = new THREE.PerspectiveCamera(48, 1, 0.01, 10);
  const key = new THREE.DirectionalLight(0xffffff, 1.6); key.position.set(-1, 2, 1.5); scene.add(key);
  const rim = new THREE.DirectionalLight(0xffd8a8, 0.9); rim.position.set(2, 0.5, -1); scene.add(rim);
  scene.add(new THREE.HemisphereLight(0xdde6ff, 0x30281f, 0.5));
  root = new THREE.Group(); scene.add(root);

  // flash de bouche : sprite + lumière
  const c = document.createElement("canvas"); c.width = c.height = 128;
  const g = c.getContext("2d"), gr = g.createRadialGradient(64, 64, 0, 64, 64, 64);
  gr.addColorStop(0, "rgba(255,250,220,1)"); gr.addColorStop(.25, "rgba(255,190,80,.95)"); gr.addColorStop(.6, "rgba(255,90,10,.35)"); gr.addColorStop(1, "rgba(255,60,0,0)");
  g.fillStyle = gr; g.fillRect(0, 0, 128, 128);
  flashSprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(c), blending: THREE.AdditiveBlending, depthWrite: false, transparent: true }));
  flashSprite.scale.set(0.16, 0.16, 1);
  flashLight = new THREE.PointLight(0xffa040, 0, 1.2);
  loader = new GLTFLoader();
  resize();
  addEventListener("resize", resize);
  ready = true;
}

function resize() {
  if (!renderer) return;
  const w = innerWidth, h = innerHeight;
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  // en paysage, on élargit un peu le champ pour garder l'arme entière
  camera.fov = w > h ? 40 : 48;
  camera.updateProjectionMatrix();
}

function tuneMaterial(mesh) {
  const name = (mesh.name + " " + (mesh.parent?.name || "")).toLowerCase();
  const old = mesh.material;
  const m = new THREE.MeshStandardMaterial({ color: old.color ? old.color.clone() : new THREE.Color(0x222222) });
  if (/wood/.test(name)) { m.color.multiplyScalar(1.5); m.metalness = 0; m.roughness = 0.6; }
  else if (/glass/.test(name)) { m.color.set(0x0b1a2a); m.metalness = 0.3; m.roughness = 0.05; m.envMapIntensity = 2; }
  else if (/light/.test(name)) { m.color.multiplyScalar(2.0); m.metalness = 0.85; m.roughness = 0.32; }
  else { m.color.multiplyScalar(1.6); m.metalness = 0.8; m.roughness = 0.4; }
  mesh.material = m;
}

export async function load(id, kind) {
  if (guns[id]) return guns[id];
  const gltf = await loader.loadAsync(`models/${id}.glb`);
  const model = gltf.scene;
  model.traverse(o => { if (o.isMesh) tuneMaterial(o); });
  // canon le long de +X dans le fichier -> on le tourne vers l'avant (-Z)
  const box = new THREE.Box3().setFromObject(model), size = box.getSize(new THREE.Vector3());
  const f = FIT[kind] || FIT.rifle, s = f.len / size.x;
  model.scale.setScalar(s);
  model.position.set(-box.min.x * s - f.len * 0.62, -(box.min.y + box.max.y) / 2 * s, -(box.min.z + box.max.z) / 2 * s);
  // hauteur du canon au bout de l'arme (pour placer le flash)
  let sumY = 0, n = 0;
  model.traverse(o => {
    if (!o.isMesh) return;
    const p = o.geometry.attributes.position;
    for (let i = 0; i < p.count; i++) if (p.getX(i) > box.max.x - size.x * 0.04) { sumY += p.getY(i); n++; }
  });
  const barrelY = n ? sumY / n : (box.min.y + box.max.y) / 2;
  const inner = new THREE.Group(); inner.add(model);
  inner.rotation.y = Math.PI / 2; // +X -> -Z
  const muzzle = new THREE.Object3D();
  muzzle.position.set(box.max.x * s + model.position.x + 0.02, barrelY * s + model.position.y, 0);
  inner.add(muzzle);
  const obj = new THREE.Group(); obj.add(inner); obj.visible = false; root.add(obj);
  const top = (box.max.y * s + model.position.y);
  guns[id] = { obj, muzzle, top, fit: f };
  return guns[id];
}

export async function show(id, kind) {
  const g = await load(id, kind);
  for (const k in guns) guns[k].obj.visible = false;
  g.obj.visible = true;
  if (flashSprite.parent) flashSprite.parent.remove(flashSprite);
  g.muzzle.add(flashSprite); g.muzzle.add(flashLight);
  cur = g;
}

export function setAds(on, isScoped, time) { adsTarget = on ? 1 : 0; scoped = !!isScoped; adsSpeed = 1 / Math.max(0.08, time || 0.2); }
export function fire(power = 1) { kick = Math.min(1.6, kick + 0.55 * power); kickRot = Math.min(1.6, kickRot + 0.6 * power); flashT = 1; }
export function reload(ms) { reloadDur = ms / 1000; reloadT = 0.0001; }
export function cancelReload() { reloadT = 0; }
export function swap() { swapT = 0.0001; }

const ease = x => x < 0.5 ? 2 * x * x : 1 - (-2 * x + 2) ** 2 / 2;

export function render() {
  if (!ready || !cur) return;
  const now = performance.now(), dt = Math.min(0.05, (now - t0) / 1000); t0 = now;
  // visée
  adsK += Math.sign(adsTarget - adsK) * Math.min(Math.abs(adsTarget - adsK), dt * adsSpeed);
  const a = ease(adsK), f = cur.fit;
  // ressorts du recul
  kick *= Math.exp(-dt * 14); kickRot *= Math.exp(-dt * 10);
  flashT = Math.max(0, flashT - dt * 22);
  // respiration
  const tt = now / 1000, br = (1 - a * 0.85);
  const swayX = Math.sin(tt * 1.3) * 0.004 * br, swayY = Math.sin(tt * 2.6) * 0.003 * br;
  // rechargement / changement d'arme
  let dip = 0, roll = 0;
  if (reloadT > 0) {
    reloadT += dt; const p = reloadT / reloadDur;
    if (p >= 1) reloadT = 0; else { const k = Math.sin(Math.min(1, p * 1.15) * Math.PI); dip = 0.16 * k; roll = 0.65 * k; }
  }
  if (swapT > 0) { swapT += dt; const p = swapT / 0.5; if (p >= 1) swapT = 0; else dip = Math.max(dip, 0.35 * Math.sin(p * Math.PI)); }
  // position hanche -> visée (arme centrée, organe de visée sur l'axe)
  const hip = f.hip, adsPos = [0, -cur.top - 0.012, f === FIT.pistol ? -0.36 : -0.42];
  const o = cur.obj;
  o.position.set(
    hip[0] + (adsPos[0] - hip[0]) * a + swayX,
    hip[1] + (adsPos[1] - hip[1]) * a + swayY - dip - kick * 0.012,
    hip[2] + (adsPos[2] - hip[2]) * a + kick * 0.05,
  );
  o.rotation.set(kickRot * 0.06 - dip * 0.6, f.yaw * (1 - a), -roll * (1 - a * 0.5));
  o.visible = !(scoped && adsK > 0.7);
  // flash
  flashSprite.visible = flashT > 0;
  flashSprite.material.rotation = Math.random() * Math.PI;
  flashSprite.scale.setScalar((0.1 + Math.random() * 0.08) * (f === FIT.pistol ? 0.7 : 1));
  flashLight.intensity = flashT * 3;
  renderer.render(scene, camera);
}
