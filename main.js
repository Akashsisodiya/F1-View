import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";

const elements = {
  raceSelect: document.querySelector("#race-select"),
  stage: document.querySelector("#stage"),
  canvas: document.querySelector("#scene"),
  carLabel: document.querySelector("#car-label"),
  message: document.querySelector("#message"),
  messageText: document.querySelector("#message-text"),
  retryButton: document.querySelector("#retry-button"),
  driverCard: document.querySelector("#driver-card"),
  driverTitle: document.querySelector("#driver-title"),
  driverTeam: document.querySelector("#driver-team"),
  driverSpeed: document.querySelector("#driver-speed"),
  driverRpm: document.querySelector("#driver-rpm"),
  driverThrottle: document.querySelector("#driver-throttle"),
  driverBrake: document.querySelector("#driver-brake"),
  playToggle: document.querySelector("#play-toggle"),
  timeline: document.querySelector("#timeline"),
  playbackClock: document.querySelector("#playback-clock"),
  speedSelect: document.querySelector("#speed-select")
};

const state = {
  races: [],
  data: null,
  cars: [],
  trackTransform: null,
  playbackTime: 0,
  playbackSpeed: Number(elements.speedSelect.value),
  setupFramesLeft: 0,
  isPlaying: false,
  isScrubbing: false,
  hoveredCar: null,
  pinnedCar: null,
  pointerDown: null,
  needsRender: true,
  loadId: 0
};

// Building the track and drawing it for the first time can stall for a while. Those frames
// must not advance playback, or a fast speed would skip well past the race start.
const SETUP_FRAMES = 2;
const MAX_FAILED_POLLS = 3;
// How close to a car, in screen pixels, the pointer has to be to select it.
const PICK_RADIUS = 18;

const TRACK_WIDTH = 0.8;

let view = null;

elements.canvas.addEventListener("pointerdown", onPointerDown);
elements.canvas.addEventListener("pointerup", onPointerUp);
elements.canvas.addEventListener("pointermove", onPointerMove);
elements.canvas.addEventListener("pointerleave", () => setHoveredCar(null));
elements.raceSelect.addEventListener("change", () => loadRace(elements.raceSelect.selectedIndex));
elements.retryButton.addEventListener("click", () => {
  if (state.races.length === 0) {
    loadRaceList();
  } else {
    loadRace(elements.raceSelect.selectedIndex);
  }
});
elements.playToggle.addEventListener("click", () => setPlaying(!state.isPlaying));
elements.speedSelect.addEventListener("change", () => {
  state.playbackSpeed = Number(elements.speedSelect.value);
});
elements.timeline.addEventListener("pointerdown", () => {
  state.isScrubbing = true;
});
elements.timeline.addEventListener("pointerup", () => {
  state.isScrubbing = false;
});
elements.timeline.addEventListener("input", () => {
  state.playbackTime = Number(elements.timeline.value);
  setPlaying(false);
  updateCars();
});

try {
  view = createView();
  new ResizeObserver(resize).observe(elements.stage);
  requestAnimationFrame(animate);
  loadRaceList();
} catch (error) {
  console.error(error);
  showMessage(`The 3D view could not start: ${error.message}`);
}

function createView() {
  const renderer = new THREE.WebGLRenderer({ canvas: elements.canvas, antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));

  const camera = new THREE.PerspectiveCamera(55, 1, 0.1, 400);
  const controls = new OrbitControls(camera, elements.canvas);
  controls.enableDamping = true;
  controls.minDistance = 12;
  controls.maxDistance = 120;
  controls.addEventListener("change", () => {
    state.needsRender = true;
  });

  const scene = new THREE.Scene();
  const trackRoot = new THREE.Group();
  const carsRoot = new THREE.Group();
  scene.add(trackRoot, carsRoot);

  return { renderer, camera, controls, scene, trackRoot, carsRoot, clock: new THREE.Clock() };
}

async function loadRaceList() {
  showMessage("Loading the race list...");
  try {
    const payload = await fetchJson("/api/races");
    state.races = payload.races;
  } catch (error) {
    showMessage(`Could not load the race list. ${error.message}`, { canRetry: true });
    return;
  }

  if (state.races.length === 0) {
    showMessage("No races are available.");
    return;
  }

  elements.raceSelect.replaceChildren(...state.races.map((race) => new Option(raceLabel(race))));
  elements.raceSelect.disabled = false;
  loadRace(initialRaceIndex());
}

function raceLabel(race) {
  return `${race.year} ${race.eventName}`;
}

// The race in the link, or else the newest one that opens without a download.
function initialRaceIndex() {
  const linked = new URLSearchParams(window.location.search).get("race");
  const linkedIndex = state.races.findIndex((race) => raceKey(race) === linked);
  if (linkedIndex >= 0) {
    return linkedIndex;
  }
  return Math.max(0, state.races.findIndex((race) => race.isSaved));
}

function raceKey(race) {
  return `${race.year}-${race.round}`;
}

async function loadRace(index) {
  const race = state.races[index];
  // A newer load, of this or another race, makes this one stop.
  const loadId = ++state.loadId;
  const isCurrent = () => loadId === state.loadId;

  clearRace();
  elements.raceSelect.selectedIndex = index;
  window.history.replaceState({}, "", `?race=${raceKey(race)}`);
  showProgress(race, { stage: "Starting", elapsedSeconds: 0 });

  try {
    const data = await fetchRace(race, { isCurrent, onProgress: (progress) => showProgress(race, progress) });
    if (!isCurrent()) {
      return;
    }
    showRace(data);
  } catch (error) {
    if (!isCurrent()) {
      return;
    }
    clearRace();
    showMessage(`Could not load ${raceLabel(race)}. ${error.message}`, { canRetry: true });
  }
}

function showProgress(race, { stage, elapsedSeconds }) {
  const firstLoadHint = race.isSaved ? "" : " The first load of a race is slow; after that it opens quickly.";
  showMessage(`Loading ${raceLabel(race)}. ${stage}, ${formatClock(elapsedSeconds)}.${firstLoadHint}`);
}

function showMessage(text, { canRetry = false } = {}) {
  elements.messageText.textContent = text;
  elements.retryButton.hidden = !canRetry;
  elements.message.hidden = false;
}

function showRace(data) {
  if (data.track.length < 6) {
    throw new Error("The track could not be drawn from this race's data.");
  }

  state.data = data;
  state.playbackTime = data.sessionStartSeconds;
  state.setupFramesLeft = SETUP_FRAMES;
  buildTrack(data);
  buildCars(data);

  elements.message.hidden = true;
  elements.timeline.max = String(data.durationSeconds);
  elements.timeline.disabled = false;
  elements.playToggle.disabled = false;
  setPlaying(true);
  updateCars();
}

function clearRace() {
  state.data = null;
  state.cars = [];
  state.trackTransform = null;
  state.playbackTime = 0;
  state.hoveredCar = null;
  state.pinnedCar = null;
  state.pointerDown = null;
  disposeChildren(view.trackRoot);
  disposeChildren(view.carsRoot);
  setPlaying(false);
  elements.playToggle.disabled = true;
  elements.timeline.disabled = true;
  elements.driverCard.hidden = true;
  updateClock();
  updateCarLabel();
  state.needsRender = true;
}

function setPlaying(isPlaying) {
  state.isPlaying = isPlaying;
  elements.playToggle.textContent = isPlaying ? "Pause" : "Play";
}

async function fetchJson(url, { timeoutMs = 15000 } = {}) {
  const controller = new AbortController();
  const timeoutId = window.setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, { signal: controller.signal });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      const message = payload.error || `Request failed: ${response.status}`;
      const error = new Error(message);
      error.httpStatus = response.status;
      throw error;
    }
    return payload;
  } catch (error) {
    if (error.name === "AbortError") {
      throw new Error("The local server did not answer in time");
    }
    throw error;
  } finally {
    window.clearTimeout(timeoutId);
  }
}

// The server answers "loading" until the race is ready, so there is no limit on the
// total wait. Stalled downloads are ended by the server, which then reports an error.
async function fetchRace(race, { isCurrent, onProgress }) {
  const query = new URLSearchParams({
    year: race.year,
    round: race.round,
    session: "Race"
  });
  let failedPolls = 0;

  while (isCurrent()) {
    try {
      const payload = await fetchJson(`/api/session?${query}`, { timeoutMs: 30000 });
      failedPolls = 0;
      if (payload.status !== "loading") {
        return payload;
      }
      if (isCurrent()) {
        onProgress(payload);
      }
    } catch (error) {
      if (error.httpStatus) {
        throw error;
      }
      failedPolls += 1;
      if (failedPolls >= MAX_FAILED_POLLS) {
        throw new Error("Lost contact with the local server. Check that server.py is still running.");
      }
      await new Promise((resolve) => window.setTimeout(resolve, 1000));
    }
  }

  return null;
}

function buildTrack(data) {
  state.trackTransform = createTrackTransform(data.track);
  const points = data.track.map((point) => state.trackTransform.toWorld(point));
  const frames = createTrackFrames(resampleTrackLoop(points, 720));

  view.trackRoot.add(
    new THREE.Mesh(
      createTrackStripGeometry(frames, TRACK_WIDTH),
      new THREE.MeshBasicMaterial({ color: 0x33373d, side: THREE.DoubleSide })
    )
  );
  const edgeMaterial = new THREE.LineBasicMaterial({ color: 0x7d828a });
  [TRACK_WIDTH / 2, -TRACK_WIDTH / 2].forEach((offset) => {
    view.trackRoot.add(new THREE.LineLoop(createOffsetLineGeometry(frames, offset, 0.02), edgeMaterial));
  });
  positionCameraForTrack(points);
}

function buildCars(data) {
  const geometry = new THREE.SphereGeometry(0.3, 16, 12);
  state.cars = data.drivers.map((driver) => {
    const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({ color: driver.color }));
    view.carsRoot.add(mesh);
    return { driver, mesh };
  });
}

function createTrackTransform(trackPoints) {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let minZ = Infinity;

  trackPoints.forEach(([x, y, z]) => {
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minY = Math.min(minY, y);
    maxY = Math.max(maxY, y);
    minZ = Math.min(minZ, z);
  });

  const spanX = maxX - minX;
  const spanY = maxY - minY;
  const longestSpan = Math.max(spanX, spanY, 1);
  const scale = 26 / longestSpan;
  const verticalScale = Math.max(scale * 4.6, 0.06);
  const centerX = (minX + maxX) / 2;
  const centerY = (minY + maxY) / 2;
  const verticalLift = (-minZ * verticalScale) + 0.42;

  return {
    toWorld([x, y, z]) {
      return new THREE.Vector3((x - centerX) * scale, z * verticalScale + verticalLift, -(y - centerY) * scale);
    }
  };
}

function resampleTrackLoop(points, sampleCount) {
  const loopPoints = [...points, points[0]];
  const segmentLengths = [];
  const cumulative = [0];
  let totalLength = 0;

  for (let index = 0; index < loopPoints.length - 1; index += 1) {
    const length = loopPoints[index].distanceTo(loopPoints[index + 1]);
    segmentLengths.push(length);
    totalLength += length;
    cumulative.push(totalLength);
  }

  if (totalLength === 0) {
    return points.map((point) => point.clone());
  }

  const sampled = [];
  for (let index = 0; index < sampleCount; index += 1) {
    const targetDistance = (index / sampleCount) * totalLength;
    let segmentIndex = 0;

    while (segmentIndex < segmentLengths.length - 1 && cumulative[segmentIndex + 1] < targetDistance) {
      segmentIndex += 1;
    }

    const segmentStart = loopPoints[segmentIndex];
    const segmentEnd = loopPoints[segmentIndex + 1];
    const segmentLength = segmentLengths[segmentIndex] || 1;
    const segmentOffset = targetDistance - cumulative[segmentIndex];
    const alpha = clampValue(segmentOffset / segmentLength, 0, 1);
    sampled.push(segmentStart.clone().lerp(segmentEnd, alpha));
  }

  return sampled;
}

function createTrackFrames(points) {
  const up = new THREE.Vector3(0, 1, 0);
  let previousLateral = new THREE.Vector3(1, 0, 0);

  return points.map((point, index) => {
    const previousPoint = points[(index - 1 + points.length) % points.length];
    const nextPoint = points[(index + 1) % points.length];
    const tangent = nextPoint.clone().sub(previousPoint);

    if (tangent.lengthSq() === 0) {
      tangent.set(1, 0, 0);
    } else {
      tangent.normalize();
    }

    const lateral = new THREE.Vector3().crossVectors(up, tangent);
    if (lateral.lengthSq() < 1e-6) {
      lateral.copy(previousLateral);
    } else {
      lateral.normalize();
      previousLateral = lateral.clone();
    }

    return {
      center: point.clone(),
      lateral,
      tangent
    };
  });
}

function createTrackStripGeometry(trackFrames, width, elevation = 0) {
  const geometry = new THREE.BufferGeometry();
  const vertices = [];
  const indices = [];
  const normals = [];
  const halfWidth = width / 2;

  trackFrames.forEach((frame) => {
    const left = frame.center.clone().addScaledVector(frame.lateral, halfWidth);
    const right = frame.center.clone().addScaledVector(frame.lateral, -halfWidth);
    left.y += elevation;
    right.y += elevation;

    vertices.push(left.x, left.y, left.z, right.x, right.y, right.z);
    normals.push(0, 1, 0, 0, 1, 0);
  });

  for (let index = 0; index < trackFrames.length; index += 1) {
    const nextIndex = (index + 1) % trackFrames.length;
    const base = index * 2;
    const nextBase = nextIndex * 2;

    indices.push(base, base + 1, nextBase);
    indices.push(base + 1, nextBase + 1, nextBase);
  }

  geometry.setAttribute("position", new THREE.Float32BufferAttribute(vertices, 3));
  geometry.setAttribute("normal", new THREE.Float32BufferAttribute(normals, 3));
  geometry.setIndex(indices);
  return geometry;
}

function createOffsetLineGeometry(trackFrames, offset, elevation = 0) {
  const points = trackFrames.map((frame) => {
    const point = frame.center.clone().addScaledVector(frame.lateral, offset);
    point.y += elevation;
    return point;
  });

  return new THREE.BufferGeometry().setFromPoints(points);
}

// Looks down on the middle of the track from just far enough away to see all of it.
function positionCameraForTrack(points) {
  const { camera, controls } = view;
  const center = new THREE.Box3().setFromPoints(points).getCenter(new THREE.Vector3());
  const direction = new THREE.Vector3(0.25, 1, 0.6).normalize();
  const isInView = (point) => {
    const projected = point.clone().project(camera);
    return Math.abs(projected.x) < 0.88 && Math.abs(projected.y) < 0.88;
  };

  let distance = controls.minDistance;
  do {
    distance += 1;
    camera.position.copy(center).addScaledVector(direction, distance);
    camera.lookAt(center);
    camera.updateMatrixWorld();
  } while (distance < controls.maxDistance && !points.every(isInView));

  controls.target.copy(center);
  controls.update();
}

function disposeChildren(root) {
  root.children.forEach((child) => {
    child.geometry.dispose();
    child.material.dispose();
  });
  root.clear();
}

function updateCars() {
  state.cars.forEach((car) => {
    const snapshot = sampleDriver(car.driver.positions, state.playbackTime);
    car.mesh.visible = Boolean(snapshot);
    if (snapshot) {
      car.mesh.position.copy(state.trackTransform.toWorld(snapshot.point));
      car.mesh.scale.setScalar(car === state.pinnedCar || car === state.hoveredCar ? 1.5 : 1);
    }
  });
  updateClock();
  updateDriverCard();
  state.needsRender = true;
}

// Time is counted from the race start, so footage from before it has a minus sign.
function updateClock() {
  const start = state.data?.sessionStartSeconds ?? 0;
  const total = (state.data?.durationSeconds ?? 0) - start;
  elements.timeline.value = String(state.playbackTime);
  setText(elements.playbackClock, `${formatClock(state.playbackTime - start)} / ${formatClock(total)}`);
}

function updateDriverCard() {
  elements.driverCard.hidden = !state.pinnedCar;
  if (!state.pinnedCar) {
    return;
  }

  const { driver } = state.pinnedCar;
  const telemetry = sampleTelemetry(driver.telemetry, state.playbackTime);
  setText(elements.driverTitle, driver.name);
  setText(elements.driverTeam, driver.team);
  setText(elements.driverSpeed, formatSpeed(telemetry?.speed));
  setText(elements.driverRpm, formatRpm(telemetry?.rpm));
  setText(elements.driverThrottle, formatPercent(telemetry?.throttle));
  setText(elements.driverBrake, formatPercent(telemetry?.brake));
}

function updateCarLabel() {
  const car = state.hoveredCar ?? state.pinnedCar;
  elements.carLabel.hidden = !car?.mesh.visible;
  if (elements.carLabel.hidden) {
    return;
  }
  const { x, y } = projectToStage(car.mesh.position);
  setText(elements.carLabel, car.driver.abbreviation);
  elements.carLabel.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px) translate(-50%, -160%)`;
}

function setText(element, text) {
  if (element.textContent !== text) {
    element.textContent = text;
  }
}

function projectToStage(position) {
  const point = position.clone().project(view.camera);
  return {
    x: ((point.x + 1) / 2) * elements.stage.clientWidth,
    y: ((1 - point.y) / 2) * elements.stage.clientHeight
  };
}

function pickCar(event) {
  const rect = elements.canvas.getBoundingClientRect();
  let closest = null;
  let closestDistance = PICK_RADIUS;

  state.cars.forEach((car) => {
    if (!car.mesh.visible) {
      return;
    }
    const { x, y } = projectToStage(car.mesh.position);
    const distance = Math.hypot(event.clientX - rect.left - x, event.clientY - rect.top - y);
    if (distance < closestDistance) {
      closest = car;
      closestDistance = distance;
    }
  });
  return closest;
}

function onPointerDown(event) {
  state.pointerDown = { x: event.clientX, y: event.clientY };
}

function onPointerUp(event) {
  const down = state.pointerDown;
  state.pointerDown = null;
  // A longer movement was a drag that turned the camera.
  if (!down || Math.hypot(event.clientX - down.x, event.clientY - down.y) > 6) {
    return;
  }
  const car = pickCar(event);
  state.pinnedCar = car === state.pinnedCar ? null : car;
  updateCars();
}

function onPointerMove(event) {
  setHoveredCar(pickCar(event));
}

function setHoveredCar(car) {
  if (car === state.hoveredCar) {
    return;
  }
  state.hoveredCar = car;
  elements.canvas.style.cursor = car ? "pointer" : "default";
  updateCars();
}

function animate() {
  requestAnimationFrame(animate);
  const delta = view.clock.getDelta();

  if (state.data && state.isPlaying && !state.isScrubbing) {
    if (state.setupFramesLeft > 0) {
      state.setupFramesLeft -= 1;
    } else {
      state.playbackTime += delta * state.playbackSpeed;
    }
    if (state.playbackTime > state.data.durationSeconds) {
      state.playbackTime = state.data.sessionStartSeconds;
    }
    updateCars();
  }

  // Nothing is drawn while the picture stands still, so a paused race costs no power.
  view.controls.update();
  if (state.needsRender) {
    state.needsRender = false;
    view.renderer.render(view.scene, view.camera);
    updateCarLabel();
  }
}

function resize() {
  const { clientWidth: width, clientHeight: height } = elements.stage;
  view.camera.aspect = width / height;
  view.camera.updateProjectionMatrix();
  view.renderer.setSize(width, height, false);
  state.needsRender = true;
}

function sampleDriver(samples, currentTime) {
  if (!samples || samples.length === 0) {
    return null;
  }

  if (samples.length === 1) {
    return samples[0][5] === 1 ? { point: samples[0].slice(1, 4), onTrack: true, active: true } : null;
  }

  if (currentTime <= samples[0][0]) {
    return samples[0][5] === 1 ? { point: samples[0].slice(1, 4), onTrack: true, active: true } : null;
  }

  let low = 0;
  let high = samples.length - 1;

  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const middleTime = samples[middle][0];

    if (middleTime === currentTime) {
      return samples[middle][5] === 1 ? { point: samples[middle].slice(1, 4), onTrack: true, active: true } : null;
    }

    if (middleTime < currentTime) {
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }

  const previousIndex = Math.max(0, low - 1);
  const nextIndex = Math.min(samples.length - 1, low);
  const previous = samples[previousIndex];
  const next = samples[nextIndex];

  if (!previous || !next) {
    return null;
  }

  if (previous[4] !== 1 || next[4] !== 1 || previous[5] !== 1 || next[5] !== 1) {
    return null;
  }

  const gap = next[0] - previous[0];
  if (gap <= 0 || gap > 6) {
    return null;
  }

  const alpha = clampValue((currentTime - previous[0]) / gap, 0, 1);
  return {
    point: [
      lerpValue(previous[1], next[1], alpha),
      lerpValue(previous[2], next[2], alpha),
      lerpValue(previous[3], next[3], alpha)
    ],
    onTrack: true,
    active: true
  };
}

function sampleTelemetry(samples, currentTime) {
  if (!samples || samples.length === 0) {
    return null;
  }

  if (samples.length === 1) {
    return normalizeTelemetrySample(samples[0]);
  }

  if (currentTime <= samples[0][0]) {
    return normalizeTelemetrySample(samples[0]);
  }

  let low = 0;
  let high = samples.length - 1;

  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const middleTime = samples[middle][0];

    if (middleTime === currentTime) {
      return normalizeTelemetrySample(samples[middle]);
    }

    if (middleTime < currentTime) {
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }

  const previousIndex = Math.max(0, low - 1);
  const nextIndex = Math.min(samples.length - 1, low);
  const previous = samples[previousIndex];
  const next = samples[nextIndex];

  if (!previous || !next) {
    return null;
  }

  const gap = next[0] - previous[0];
  if (gap <= 0 || gap > 6) {
    return normalizeTelemetrySample(previous);
  }

  const alpha = clampValue((currentTime - previous[0]) / gap, 0, 1);
  return {
    speed: Math.round(lerpValue(previous[1], next[1], alpha)),
    rpm: Math.round(lerpValue(previous[2], next[2], alpha)),
    throttle: Math.round(lerpValue(previous[3], next[3], alpha)),
    brake: alpha < 0.5 ? previous[4] : next[4]
  };
}

function normalizeTelemetrySample(sample) {
  if (!sample) {
    return null;
  }

  return {
    speed: sample[1],
    rpm: sample[2],
    throttle: sample[3],
    brake: sample[4]
  };
}

function formatClock(totalSeconds) {
  const seconds = Math.floor(Math.abs(totalSeconds));
  const sign = totalSeconds <= -1 ? "-" : "";
  const parts = [Math.floor(seconds / 60) % 60, seconds % 60];
  if (seconds >= 3600) {
    parts.unshift(Math.floor(seconds / 3600));
  }
  return sign + parts.map((part) => String(part).padStart(2, "0")).join(":");
}

function formatSpeed(value) {
  if (value === null || value === undefined) {
    return "-";
  }

  return `${value} km/h`;
}

function formatRpm(value) {
  if (value === null || value === undefined) {
    return "-";
  }

  return `${Number(value).toLocaleString()}`;
}

function formatPercent(value) {
  if (value === null || value === undefined) {
    return "-";
  }

  return `${value}%`;
}

function clampValue(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function lerpValue(start, end, alpha) {
  return start + (end - start) * alpha;
}
