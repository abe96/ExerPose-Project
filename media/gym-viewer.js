// The gym viewer: ExerPose's 3D skeleton beside the lifter's camera video, turned with the mouse or a finger.
// The skeleton is the shaded renderer's geometry (sets.json and <set>.bin, one record per video frame): joint spheres,
// tapered bones, the head and hands as ellipsoids, the rib cage on the trunk's frame and the pelvis on its own frame,
// in the renderer's colours. The bars show each repetition's mean velocity once it finishes, and the flagged
// repetition is marked.
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";

const SIDE_COLOURS = { left: [0.92, 0.33, 0.31], right: [0.27, 0.56, 0.96], centre: [0.85, 0.85, 0.82] };
const JOINT_TOWARDS_WHITE = 0.45;   // joint spheres: the side colour mixed this much with white
const SHAPE_TOWARDS_WHITE = 0.15;   // head and hands
const LIFT_ORDER = ["G1SQ3", "G1DL3", "G2SQ3", "G2DL3"];
const UP = new THREE.Vector3(0, 1, 0);

const root = document.getElementById("gym-viewer");
const select = document.getElementById("gym-set");
const video = document.getElementById("gym-video");
const stage = document.getElementById("gym-3d");
const bars = document.getElementById("gym-bars");
const status = document.getElementById("gym-status");

let meta = null, current = null, values = null, parts = null, lastFrame = -1;
let latestChoice = 0;   // counts the dropdown's choices, so a slower earlier load never replaces a later choice
let videoProblem = null;   // a failed video's message, kept in the status line until the next choice

function setStatus(text) {
  status.textContent = videoProblem || text;
}

// ---------------------------------------------------------------------------------------------- the scene
const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.outputColorSpace = THREE.SRGBColorSpace;
stage.appendChild(renderer.domElement);

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(32, 1, 0.05, 60);
const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.dampingFactor = 0.08;
controls.minDistance = 1.2;
controls.maxDistance = 9;

scene.add(new THREE.HemisphereLight(0xe8edf5, 0x24272e, 1.1));
const keyLight = new THREE.DirectionalLight(0xffffff, 2.0);
keyLight.castShadow = true;
keyLight.shadow.mapSize.set(1024, 1024);
keyLight.shadow.radius = 4;
for (const side of ["left", "right", "top", "bottom"]) keyLight.shadow.camera[side] = side === "left" || side === "bottom" ? -2.5 : 2.5;
scene.add(keyLight, keyLight.target);

const floor = new THREE.Mesh(new THREE.PlaneGeometry(12, 12), new THREE.ShadowMaterial({ opacity: 0.35 }));
floor.rotation.x = -Math.PI / 2;
floor.receiveShadow = true;
const grid = new THREE.GridHelper(8, 16, 0x4a505c, 0x30343c);
scene.add(floor, grid);

function sideColour(side, towardsWhite = 0) {
  const rgb = SIDE_COLOURS[side] || SIDE_COLOURS.centre;
  const mixed = rgb.map(value => value + (1 - value) * towardsWhite);
  return new THREE.Color().setRGB(mixed[0], mixed[1], mixed[2], THREE.SRGBColorSpace);
}

function material(side, towardsWhite = 0) {
  return new THREE.MeshStandardMaterial({ color: sideColour(side, towardsWhite), roughness: 0.55, metalness: 0.0 });
}

// The data's world is z up (metres); three.js is y up. This is a rotation, so axes stay right-handed.
function toThree(x, y, z) { return new THREE.Vector3(x, z, -y); }

function placeBone(mesh, start, end) {
  const direction = new THREE.Vector3().subVectors(end, start);
  const length = direction.length();
  if (length < 1e-6) { mesh.visible = false; return; }
  mesh.visible = true;
  mesh.position.copy(start).addScaledVector(direction, 0.5);
  mesh.quaternion.setFromUnitVectors(UP, direction.divideScalar(length));
  mesh.scale.set(1, length, 1);
}

function boneMesh(radiusStart, radiusEnd, side) {
  const shape = new THREE.CylinderGeometry(radiusEnd, radiusStart, 1, 18, 1);   // +y: towards the bone's end
  const mesh = new THREE.Mesh(shape, material(side));
  mesh.castShadow = true;
  return mesh;
}

function rigidGroup() {
  const group = new THREE.Group();
  group.matrixAutoUpdate = false;
  scene.add(group);
  return group;
}

function plateMesh(pointsMm, rows, columns) {
  const positions = new Float32Array(rows * columns * 3);
  pointsMm.flat(2).forEach((value, index) => { positions[index] = value / 1000; });
  const indices = [];
  for (let row = 0; row < rows - 1; row++) {
    for (let column = 0; column < columns - 1; column++) {
      const a = row * columns + column, b = a + 1, c = a + columns, d = c + 1;
      indices.push(a, c, b, b, c, d);
    }
  }
  const shape = new THREE.BufferGeometry();
  shape.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  shape.setIndex(indices);
  shape.computeVertexNormals();
  const mesh = new THREE.Mesh(shape, new THREE.MeshStandardMaterial({ color: sideColour("centre"), roughness: 0.6,
                                                                      side: THREE.DoubleSide }));
  mesh.castShadow = true;
  return mesh;
}

// ---------------------------------------------------------------------------------------------- one set's skeleton
function clearParts() {
  if (!parts) return;
  for (const mesh of [...parts.spheres, ...parts.bones, ...parts.ellipsoids]) scene.remove(mesh);
  scene.remove(parts.trunk, parts.pelvis);
  parts = null;
}

function buildParts(set) {
  clearParts();
  const layout = set.layout;
  const spheres = layout.spheres.map(part => {
    const mesh = new THREE.Mesh(new THREE.SphereGeometry(part.radius_m, 20, 14), material(part.side, JOINT_TOWARDS_WHITE));
    mesh.castShadow = true;
    scene.add(mesh);
    return mesh;
  });
  const bones = layout.bones.map(part => {
    const mesh = boneMesh(part.radius_start_m, part.radius_end_m, part.side);
    scene.add(mesh);
    return mesh;
  });
  const ellipsoids = layout.ellipsoids.map(part => {
    const mesh = new THREE.Mesh(new THREE.SphereGeometry(1, 24, 16), material(part.side, SHAPE_TOWARDS_WHITE));
    mesh.matrixAutoUpdate = false;
    mesh.castShadow = true;
    scene.add(mesh);
    return mesh;
  });
  const trunk = rigidGroup(), pelvis = rigidGroup();
  const local = (point) => new THREE.Vector3(point[0] / 1000, point[1] / 1000, point[2] / 1000);
  set.rigid.trunk_bones_mm.forEach(([start, end], index) => {
    const mesh = boneMesh(layout.trunk_bones[index].radius_m, layout.trunk_bones[index].radius_m, "centre");
    placeBone(mesh, local(start), local(end));
    trunk.add(mesh);
  });
  set.rigid.pelvis_bones_mm.forEach(([start, end], index) => {
    const mesh = boneMesh(layout.pelvis_bones[index].radius_m, layout.pelvis_bones[index].radius_m, "centre");
    placeBone(mesh, local(start), local(end));
    pelvis.add(mesh);
  });
  set.rigid.plates_mm.forEach((points, index) => {
    pelvis.add(plateMesh(points, layout.plates[index].rows, layout.plates[index].columns));
  });
  parts = { spheres, bones, ellipsoids, trunk, pelvis };
}

function showFrame(frame) {
  const set = current, missing = meta.missing, scale = meta.axis_scale;
  let at = frame * set.values_per_frame;
  const read = (count) => { const block = values.subarray(at, at + count); at += count; return block; };
  const absent = (block) => block.some(value => value === missing);
  const point = (block, offset, divisor) => toThree(block[offset] / divisor, block[offset + 1] / divisor, block[offset + 2] / divisor);
  for (const mesh of parts.spheres) {
    const block = read(3);
    mesh.visible = !absent(block);
    if (mesh.visible) mesh.position.copy(point(block, 0, 1000));
  }
  for (const mesh of parts.bones) {
    const block = read(6);
    if (absent(block)) { mesh.visible = false; continue; }
    placeBone(mesh, point(block, 0, 1000), point(block, 3, 1000));
  }
  for (const mesh of parts.ellipsoids) {
    const block = read(12);
    mesh.visible = !absent(block);
    if (mesh.visible) mesh.matrix.makeBasis(point(block, 3, 1000), point(block, 6, 1000), point(block, 9, 1000))
                                 .setPosition(point(block, 0, 1000));
  }
  for (const group of [parts.trunk, parts.pelvis]) {
    const origin = read(3), axes = read(9);
    group.visible = !absent(origin) && !absent(axes);
    if (group.visible) group.matrix.makeBasis(point(axes, 0, scale), point(axes, 3, scale), point(axes, 6, scale))
                                   .setPosition(point(origin, 0, 1000));
  }
}

// ---------------------------------------------------------------------------------------------- the bars
function drawBars(set, frame) {
  const reps = set.per_rep;
  const top = Math.max(...reps.map(rep => rep.mean_velocity_m_s)) * 1.18;
  const width = 100 / reps.length;
  bars.innerHTML = reps.map((rep, index) => {
    const done = rep.finished_frame !== null && rep.finished_frame <= frame;
    const height = (rep.mean_velocity_m_s / top) * 100;
    const flagged = set.stop_rep !== null && rep.rep === set.stop_rep;
    return `<div class="bar${done ? "" : " waiting"}${flagged && done ? " flagged" : ""}" style="left:${index * width}%;width:${width}%">
      <span class="fill" style="height:${height}%"><span class="value">${rep.mean_velocity_m_s.toFixed(2)}</span></span>
      <span class="rep">${rep.rep}</span>${flagged && done ? '<span class="flag">flag</span>' : ""}</div>`;
  }).join("");
  const finished = reps.filter(rep => rep.finished_frame !== null && rep.finished_frame <= frame);
  const last = finished[finished.length - 1];
  if (!last) { setStatus("Mean velocity of each repetition (m/s) appears as the repetition finishes."); return; }
  const details = [`Repetition ${last.rep}: ${last.mean_velocity_m_s.toFixed(2)} m/s`];
  if (last.velocity_loss_pct !== null) details.push(`velocity loss ${last.velocity_loss_pct.toFixed(0)}%`);
  if (last.rest_s !== null) details.push(`rest before it ${last.rest_s.toFixed(1)} s`);
  const flaggedNow = set.stop_rep !== null && finished.some(rep => rep.rep === set.stop_rep);
  setStatus(details.join(" · ") + (flaggedNow ? ` · the rule flagged repetition ${set.stop_rep}` : ""));
}

// ---------------------------------------------------------------------------------------------- loading and the loop
function resize() {
  const width = stage.clientWidth, height = stage.clientHeight;
  renderer.setSize(width, height, false);
  camera.aspect = width / Math.max(1, height);
  camera.updateProjectionMatrix();
}

// The dropdown's text for a set: "Lifter 1 squat, 50 kg" (the set's title, "Lifter 1, squat", without its comma).
function setLabel(set) {
  return `${set.title.replace(",", "")}, ${set.load_kg} kg`;
}

async function choose(setId) {
  const set = meta.sets[setId];
  const choice = ++latestChoice;
  root.classList.add("loading");
  current = null;                                   // the loop pauses the skeleton until this set's geometry arrives
  videoProblem = null;
  setStatus(`Loading ${setLabel(set)}…`);
  video.src = `media/gym/${set.video}`;             // the video starts loading at once, beside the geometry
  video.load();
  const response = await fetch(`media/gym/${set.geometry}`);
  if (!response.ok) throw new Error(`media/gym/${set.geometry}: HTTP ${response.status}`);
  const geometry = new Int16Array(await response.arrayBuffer());
  if (choice !== latestChoice) return;              // another set was chosen meanwhile
  values = geometry;
  current = set;
  buildParts(set);
  const target = toThree(...set.target_m), eye = toThree(...set.eye_m);
  camera.position.copy(eye);
  controls.target.copy(target);
  keyLight.position.copy(target).add(new THREE.Vector3(1.5, 4.0, 2.0));
  keyLight.target.position.copy(target);
  floor.position.y = set.floor_z_m;
  grid.position.y = set.floor_z_m + 0.001;
  controls.update();
  lastFrame = -1;
  video.play().catch(() => {});
  root.classList.remove("loading");
}

function showLoadError(error) {
  status.textContent = `The 3D viewer could not load (${error.message}).`;
  root.classList.remove("loading");
  console.error(error);
}

function loop() {
  requestAnimationFrame(loop);
  if (current && values) {
    const frame = Math.min(current.frames - 1, Math.max(0, Math.round(video.currentTime * meta.fps)));
    if (frame !== lastFrame) {
      showFrame(frame);
      drawBars(current, frame);
      lastFrame = frame;
    }
  }
  controls.update();
  renderer.render(scene, camera);
}

async function start() {
  meta = await (await fetch("media/gym/sets.json")).json();
  select.innerHTML = LIFT_ORDER.filter(id => meta.sets[id])
    .map(id => `<option value="${id}">${setLabel(meta.sets[id])}</option>`).join("");
  select.addEventListener("change", () => choose(select.value).catch(showLoadError));
  video.addEventListener("error", () => {
    videoProblem = `The video ${video.currentSrc.split("/").pop()} could not load.`;
    setStatus("");
  });
  new ResizeObserver(resize).observe(stage);
  resize();
  await choose(select.value);
  loop();
}

start().catch(showLoadError);
