let THREE = null;
let OrbitControls = null;
let scene = null;
let camera = null;
let renderer = null;
let controls = null;
let halo = null;
let starField = null;
let trackRoot = null;
let carsRoot = null;
let environmentRoot = null;
let hoverRibbon = null;
let clock = null;
let raycaster = null;
let pointer = null;
let sceneReady = false;

const elements = {
  dayForm: document.querySelector("#day-form"),
  dayInput: document.querySelector("#day-input"),
  loadDayButton: document.querySelector("#load-day-button"),
  sessionSelect: document.querySelector("#session-select"),
  statusBanner: document.querySelector("#status-banner"),
  retryButton: document.querySelector("#retry-button"),
  eventValue: document.querySelector("#event-value"),
  locationValue: document.querySelector("#location-value"),
  sessionValue: document.querySelector("#session-value"),
  sessionDateValue: document.querySelector("#session-date-value"),
  fastestValue: document.querySelector("#fastest-value"),
  lapCountValue: document.querySelector("#lap-count-value"),
  driverColor: document.querySelector("#driver-color"),
  driverTitle: document.querySelector("#driver-title"),
  driverSubtitle: document.querySelector("#driver-subtitle"),
  driverTeam: document.querySelector("#driver-team"),
  driverNumber: document.querySelector("#driver-number"),
  driverState: document.querySelector("#driver-state"),
  driverClock: document.querySelector("#driver-clock"),
  driverSpeed: document.querySelector("#driver-speed"),
  driverRpm: document.querySelector("#driver-rpm"),
  driverThrottle: document.querySelector("#driver-throttle"),
  driverBrake: document.querySelector("#driver-brake"),
  stageTitle: document.querySelector("#stage-title"),
  playToggle: document.querySelector("#play-toggle"),
  speedSelect: document.querySelector("#speed-select"),
  playbackClock: document.querySelector("#playback-clock"),
  playbackTotal: document.querySelector("#playback-total"),
  timeline: document.querySelector("#timeline"),
  timelineLabel: document.querySelector("#timeline-label"),
  overlayPill: document.querySelector("#overlay-pill"),
  overlayText: document.querySelector("#overlay-text"),
  canvas: document.querySelector("#scene"),
  sceneWrap: document.querySelector("#scene-wrap")
};

const state = {
  sessions: [],
  sessionMeta: null,
  data: null,
  driverVisuals: new Map(),
  playbackTime: 0,
  playbackSpeed: Number(elements.speedSelect.value),
  setupFramesLeft: 0,
  isPlaying: false,
  isScrubbing: false,
  hoveredDriverNumber: null,
  pinnedDriverNumber: null,
  trackTransform: null,
  selectableMeshes: [],
  pointerInsideScene: false,
  pointerDown: null,
  loadId: 0,
  overlayShowsLoad: false
};

const RECENT_FALLBACK_LIMIT = 18;
// Building the track and drawing it for the first time can stall for a while. Those frames
// must not advance playback, or a fast speed would skip well past the session start.
const SETUP_FRAMES = 2;
const MAX_FAILED_POLLS = 3;

elements.canvas.addEventListener("pointerdown", onScenePointerDown);
elements.canvas.addEventListener("pointerup", onScenePointerUp);
elements.canvas.addEventListener("pointermove", onScenePointerMove);
elements.canvas.addEventListener("pointerleave", onScenePointerLeave);
elements.loadDayButton.addEventListener("click", () => {
  loadDay(elements.dayInput.value);
});
elements.dayForm.addEventListener("submit", (event) => {
  event.preventDefault();
  loadDay(elements.dayInput.value);
});
elements.sessionSelect.addEventListener("change", () => {
  if (elements.sessionSelect.value !== "") {
    loadSession(Number(elements.sessionSelect.value));
  }
});
elements.retryButton.addEventListener("click", () => {
  loadSession(Number(elements.sessionSelect.value));
});
elements.playToggle.addEventListener("click", () => {
  state.isPlaying = !state.isPlaying;
  syncPlaybackUi();
});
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
  state.isPlaying = false;
  syncPlaybackUi();
  renderCars();
});

window.addEventListener("resize", resize);
syncPlaybackUi();
resetDriverPanel();
init();
animate();

async function init() {
  const { date: initialDate, isExplicit } = getInitialDate();
  elements.dayInput.value = initialDate;
  const sceneInitPromise = initializeScene();
  const result = await loadDay(initialDate, { updateUrl: false });
  if (shouldLoadRecentInstead(result, isExplicit)) {
    await loadRecentFallback(initialDate);
  }
  await sceneInitPromise;
}

// Only replace a day the user did not choose, or one that has no sessions at all.
function shouldLoadRecentInstead(result, isExplicit) {
  if (result.ok || result.cancelled) {
    return false;
  }
  return Boolean(result.noSessions) || (!isExplicit && !affectsEverySession(result.error));
}

async function initializeScene() {
  if (sceneReady) {
    return true;
  }

  elements.overlayPill.textContent = "Loading 3D";
  elements.overlayText.textContent = "Initializing the local Three.js viewer...";

  try {
    const modules = await loadSceneModules();
    THREE = modules.THREE;
    OrbitControls = modules.OrbitControls;

    scene = new THREE.Scene();
    scene.fog = new THREE.FogExp2(0x050709, 0.03);

    camera = new THREE.PerspectiveCamera(55, 1, 0.1, 400);
    camera.position.set(0, 22, 32);

    renderer = new THREE.WebGLRenderer({
      canvas: elements.canvas,
      antialias: true,
      alpha: true
    });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.outputColorSpace = THREE.SRGBColorSpace;

    controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.minDistance = 12;
    controls.maxDistance = 120;
    controls.target.set(0, 0, 0);

    scene.add(new THREE.AmbientLight(0xf0e7d8, 1.3));

    const keyLight = new THREE.DirectionalLight(0xfff1d8, 1.8);
    keyLight.position.set(18, 26, 14);
    scene.add(keyLight);

    const rimLight = new THREE.PointLight(0x64d6df, 45, 120, 2);
    rimLight.position.set(-18, 20, -10);
    scene.add(rimLight);

    const ground = new THREE.Mesh(
      new THREE.CircleGeometry(84, 96),
      new THREE.MeshStandardMaterial({
        color: 0x0b1014,
        transparent: true,
        opacity: 0.74,
        roughness: 0.96,
        metalness: 0.08
      })
    );
    ground.rotation.x = -Math.PI / 2;
    ground.position.y = -2.4;
    scene.add(ground);

    const grid = new THREE.GridHelper(140, 32, 0x3f4b51, 0x20282d);
    grid.position.y = -2.32;
    scene.add(grid);

    halo = new THREE.Mesh(
      new THREE.RingGeometry(28, 44, 96),
      new THREE.MeshBasicMaterial({
        color: 0xff6a13,
        transparent: true,
        opacity: 0.11,
        side: THREE.DoubleSide
      })
    );
    halo.rotation.x = -Math.PI / 2;
    halo.position.y = -0.46;
    scene.add(halo);

    starField = createStarField();
    scene.add(starField);

    trackRoot = new THREE.Group();
    scene.add(trackRoot);

    environmentRoot = new THREE.Group();
    scene.add(environmentRoot);

    carsRoot = new THREE.Group();
    scene.add(carsRoot);

    clock = new THREE.Clock();
    raycaster = new THREE.Raycaster();
    pointer = new THREE.Vector2();
    sceneReady = true;

    resize();

    if (state.data) {
      buildTrack(state.data);
      renderCars();
    } else {
      if (!state.overlayShowsLoad) {
        elements.overlayPill.textContent = "3D ready";
        elements.overlayText.textContent = "The track and car dots appear here after telemetry loads.";
      }
      renderer.render(scene, camera);
    }

    return true;
  } catch (error) {
    handleSceneInitializationError(error);
    return false;
  }
}

async function loadSceneModules() {
  try {
    const [threeModule, controlsModule] = await Promise.all([
      import("three"),
      import("three/addons/controls/OrbitControls.js")
    ]);

    return {
      THREE: threeModule,
      OrbitControls: controlsModule.OrbitControls
    };
  } catch (localError) {
    throw new Error(`Unable to load the local Three.js modules: ${localError.message}`);
  }
}

function handleSceneInitializationError(error) {
  sceneReady = false;
  console.error(error);
  setStatus(`3D viewer startup failed: ${error.message}`, "error");
  elements.overlayPill.textContent = "3D unavailable";
  elements.overlayText.textContent = `The session data can still load, but the 3D viewer failed to start: ${error.message}`;
}

function getInitialDate() {
  const params = new URLSearchParams(window.location.search);
  const dateFromUrl = params.get("date");
  if (dateFromUrl) {
    return { date: dateFromUrl, isExplicit: true };
  }

  const today = new Date();
  const offset = today.getTimezoneOffset();
  const localDate = new Date(today.getTime() - offset * 60_000);
  return { date: localDate.toISOString().slice(0, 10), isExplicit: false };
}

function setUrlDate(dayValue) {
  const nextUrl = new URL(window.location.href);
  nextUrl.searchParams.set("date", dayValue);
  window.history.replaceState({}, "", nextUrl);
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

// The server answers "loading" until the session is ready, so there is no limit on the
// total wait. Stalled downloads are ended by the server, which then reports an error.
async function fetchSession(session, { isCurrent, onProgress }) {
  const query = new URLSearchParams({
    year: session.year,
    round: session.round_number,
    session: session.session_name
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
        const lostError = new Error("Lost contact with the local server. Check that server.py is still running.");
        lostError.isServerLost = true;
        throw lostError;
      }
      await new Promise((resolve) => window.setTimeout(resolve, 1000));
    }
  }

  return null;
}

// A lost connection (502) or a missing F1 sign-in (401) is not about one session.
function affectsEverySession(error) {
  return Boolean(error?.isServerLost) || [401, 502].includes(error?.httpStatus);
}

async function loadDay(dayValue, { preferredSessionName = null, updateUrl = true } = {}) {
  if (!dayValue) {
    return { ok: false, error: new Error("No day selected.") };
  }

  const loadId = ++state.loadId;

  elements.loadDayButton.disabled = true;
  elements.sessionSelect.disabled = true;
  setStatus("Loading sessions scheduled on that day...");

  if (updateUrl) {
    setUrlDate(dayValue);
  }

  let sessionIndex = 0;

  try {
    const payload = await fetchJson(`/api/day?date=${encodeURIComponent(dayValue)}`, {
      timeoutMs: 15000
    });
    if (loadId !== state.loadId) {
      return { ok: false, cancelled: true };
    }
    state.sessions = payload.sessions || [];
    populateSessionSelect(state.sessions);

    if (state.sessions.length === 0) {
      clearSessionState();
      const nearbyText = (payload.nearby || [])
        .map((item) => `${item.date}: ${item.eventName} ${item.sessionName}`)
        .join(" • ");
      setStatus(
        nearbyText
          ? `No F1 sessions were scheduled on ${dayValue}. Nearby race-weekend sessions: ${nearbyText}.`
          : `No F1 sessions were scheduled on ${dayValue}.`,
        "error"
      );
      return { ok: false, noSessions: true };
    }

    if (preferredSessionName) {
      sessionIndex = Math.max(
        0,
        state.sessions.findIndex((session) => session.session_name === preferredSessionName)
      );
    }
    elements.sessionSelect.value = String(sessionIndex);
  } catch (error) {
    if (loadId !== state.loadId) {
      return { ok: false, cancelled: true };
    }
    clearSessionState();
    setStatus(`${error.message}. Start the backend with FastF1 installed.`, "error");
    return { ok: false, error };
  } finally {
    if (loadId === state.loadId) {
      elements.loadDayButton.disabled = false;
      elements.sessionSelect.disabled = state.sessions.length === 0;
    }
  }

  return loadSession(sessionIndex);
}

function populateSessionSelect(sessions) {
  elements.sessionSelect.innerHTML = "";

  if (sessions.length === 0) {
    const option = document.createElement("option");
    option.value = "";
    option.textContent = "No sessions found for this day";
    elements.sessionSelect.appendChild(option);
    return;
  }

  sessions.forEach((session, index) => {
    const option = document.createElement("option");
    option.value = String(index);
    option.textContent = formatSessionOption(session);
    elements.sessionSelect.appendChild(option);
  });

  elements.sessionSelect.value = "0";
}

function formatSessionOption(session) {
  const localTime = formatShortDateTime(session.session_date);
  return `${session.session_name} • ${session.event_name} • ${localTime}`;
}

async function loadSession(sessionIndex) {
  const session = state.sessions[sessionIndex];
  if (!session) {
    return { ok: false, error: new Error("Session not found.") };
  }

  // A newer load, of this or another session, makes this one stop.
  const loadId = ++state.loadId;
  const isCurrent = () => loadId === state.loadId;
  const label = `${session.event_name} ${session.session_name}`;

  clearSessionState();
  state.overlayShowsLoad = true;

  if (!session.telemetry_available) {
    const error = new Error("FastF1 does not expose position telemetry for this session.");
    showSessionLoadError(session, error, { canRetry: false });
    return { ok: false, error };
  }

  elements.stageTitle.textContent = `Loading ${session.session_name}`;
  showSessionProgress(label, { stage: "Starting", elapsedSeconds: 0 });

  try {
    const payload = await fetchSession(session, {
      isCurrent,
      onProgress: (progress) => showSessionProgress(label, progress)
    });
    if (!isCurrent()) {
      return { ok: false, cancelled: true };
    }

    state.sessionMeta = session;
    state.data = payload;
    state.playbackTime = payload.sessionStartSeconds;
    state.setupFramesLeft = SETUP_FRAMES;
    state.isPlaying = true;

    buildTrack(payload);
    updateSessionCards(payload);
    updateTimelineUi();

    elements.playToggle.disabled = false;
    elements.timeline.disabled = false;
    if (sceneReady) {
      elements.overlayPill.textContent = `${payload.eventName} • ${payload.sessionName}`;
      elements.overlayText.textContent = "Drag to orbit, scroll to zoom, hover for the ribbon, and click a dot to pin telemetry.";
    } else {
      elements.overlayPill.textContent = "Telemetry loaded";
      elements.overlayText.textContent =
        "Session data loaded successfully. The 3D viewer is still starting up or is unavailable in this browser.";
    }
    elements.stageTitle.textContent = `${payload.sessionName} track playback`;

    state.hoveredDriverNumber = null;
    state.pinnedDriverNumber = null;
    resetDriverPanel();
    const startHint =
      payload.sessionStartSeconds > 0
        ? " Playback opens at the session start. Drag the timeline back to see earlier footage."
        : "";
    setStatus(`Telemetry loaded for ${payload.eventName} ${payload.sessionName}.${startHint}`, "success");
    return { ok: true, payload };
  } catch (error) {
    if (!isCurrent()) {
      return { ok: false, cancelled: true };
    }
    clearSessionState();
    state.overlayShowsLoad = true;
    showSessionLoadError(session, error);
    return { ok: false, error };
  } finally {
    if (isCurrent()) {
      syncPlaybackUi();
    }
  }
}

function showSessionProgress(label, { stage, elapsedSeconds }) {
  const progress = `${stage}... ${formatClock(elapsedSeconds)} elapsed.`;
  setStatus(
    `Loading ${label}. ${progress} The first load of a session can take several minutes; later loads are quick.`,
    "loading"
  );
  elements.overlayPill.textContent = "Loading telemetry";
  elements.overlayText.textContent = `${label}: ${progress}`;
}

function showSessionLoadError(session, error, { canRetry = true } = {}) {
  const message = `Could not load ${session.event_name} ${session.session_name}. ${formatSessionLoadError(error)}`;
  setStatus(message, "error");
  elements.retryButton.hidden = !canRetry;
  elements.stageTitle.textContent = `${session.session_name} did not load`;
  elements.overlayPill.textContent = "Load failed";
  elements.overlayText.textContent = message;
}

function clearSessionState() {
  state.overlayShowsLoad = false;
  state.sessionMeta = null;
  state.data = null;
  state.playbackTime = 0;
  state.isPlaying = false;
  state.hoveredDriverNumber = null;
  state.pinnedDriverNumber = null;
  clearTrack();
  resetFactCards();
  resetDriverPanel();
  updateTimelineUi();
  syncPlaybackUi();
  elements.playToggle.disabled = true;
  elements.timeline.disabled = true;
  elements.stageTitle.textContent = "Waiting for telemetry";
  elements.overlayPill.textContent = "No session loaded";
  elements.overlayText.textContent = "The track and car dots appear here after telemetry loads.";
}

function resetFactCards() {
  elements.eventValue.textContent = "No session loaded";
  elements.locationValue.textContent = "Circuit information appears here.";
  elements.sessionValue.textContent = "-";
  elements.sessionDateValue.textContent = "Choose a date and session.";
  elements.fastestValue.textContent = "-";
  elements.lapCountValue.textContent = "Lap summary loads with telemetry.";
}

function resetDriverPanel() {
  elements.driverColor.style.background = "linear-gradient(180deg, #ff6a13, rgba(255, 255, 255, 0.2))";
  elements.driverColor.style.boxShadow = "0 0 18px rgba(255, 106, 19, 0.34)";
  elements.driverTitle.textContent = "No car pinned";
  elements.driverSubtitle.textContent = "Click a moving dot to pin telemetry. Hover any dot to see the ribbon above it.";
  elements.driverTeam.textContent = "-";
  elements.driverNumber.textContent = "-";
  elements.driverState.textContent = "-";
  elements.driverClock.textContent = formatClock(state.playbackTime);
  elements.driverSpeed.textContent = "-";
  elements.driverRpm.textContent = "-";
  elements.driverThrottle.textContent = "-";
  elements.driverBrake.textContent = "-";
}

function updateSessionCards(data) {
  elements.eventValue.textContent = data.eventName;
  elements.locationValue.textContent = [data.location, data.country].filter(Boolean).join(", ");
  elements.sessionValue.textContent = data.sessionName;
  elements.sessionDateValue.textContent = formatLongDateTime(data.sessionDate);
  elements.fastestValue.textContent = data.summary.fastestLapDriver
    ? `${data.summary.fastestLapDriver} • ${formatLapTime(data.summary.fastestLapSeconds)}`
    : "No fastest lap";
  elements.lapCountValue.textContent = `${data.summary.lapCount} recorded laps • ${data.summary.driverCount} drivers`;
  elements.playbackTotal.textContent = formatClock(data.durationSeconds);
}

function updateTimelineUi() {
  const total = state.data?.durationSeconds ?? 0;
  elements.timeline.max = String(Math.max(total, 1));
  elements.timeline.value = String(Math.min(state.playbackTime, total));
  elements.timelineLabel.textContent = `${formatClock(state.playbackTime)} / ${formatClock(total)}`;
  elements.playbackClock.textContent = formatClock(state.playbackTime);
  elements.playbackTotal.textContent = formatClock(total);
}

function syncPlaybackUi() {
  elements.playToggle.textContent = state.isPlaying ? "Pause" : "Play";
}

function setStatus(message, tone = "default") {
  elements.statusBanner.textContent = message;
  elements.statusBanner.className = "status-banner";
  elements.retryButton.hidden = true;
  if (tone === "loading") {
    elements.statusBanner.classList.add("is-loading");
  }
  if (tone === "error") {
    elements.statusBanner.classList.add("is-error");
  }
  if (tone === "success") {
    elements.statusBanner.classList.add("is-success");
  }
}

async function loadRecentFallback(failedDate) {
  const loadId = ++state.loadId;
  const searchDate = shiftIsoDate(failedDate, -1);
  setStatus(`Telemetry for ${failedDate} is not ready yet. Looking for the most recent completed session...`);

  try {
    const payload = await fetchJson(
      `/api/recent?date=${encodeURIComponent(searchDate)}&limit=${RECENT_FALLBACK_LIMIT}`,
      { timeoutMs: 15000 }
    );
    if (loadId !== state.loadId) {
      return;
    }

    for (const session of payload.sessions || []) {
      if (!session.telemetry_available) {
        continue;
      }

      const sessionDay = session.session_date.slice(0, 10);
      elements.dayInput.value = sessionDay;

      const result = await loadDay(sessionDay, {
        preferredSessionName: session.session_name,
        updateUrl: false
      });

      if (result.cancelled) {
        return;
      }

      if (result.ok) {
        setUrlDate(sessionDay);
        setStatus(
          `Telemetry for ${failedDate} is not ready yet. Loaded the most recent available session instead: ${session.event_name} ${session.session_name} on ${sessionDay}.`,
          "success"
        );
        return;
      }

      // Older sessions would fail the same way, so leave this error on screen.
      if (affectsEverySession(result.error)) {
        return;
      }
    }

    elements.dayInput.value = failedDate;
    setStatus(
      `Telemetry for ${failedDate} is not ready yet, and no recent completed session could be loaded automatically.`,
      "error"
    );
  } catch (error) {
    if (loadId !== state.loadId) {
      return;
    }
    elements.dayInput.value = failedDate;
    setStatus(`${error.message}.`, "error");
  }
}

function formatSessionLoadError(error) {
  const message = error?.message || String(error);

  if (message.includes("No position samples")) {
    return "FastF1 returned the session, but no usable position samples were available for the cars.";
  }

  return message;
}

function shiftIsoDate(isoDate, dayOffset) {
  const date = new Date(`${isoDate}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + dayOffset);
  return date.toISOString().slice(0, 10);
}

function buildTrack(data) {
  if (!sceneReady || !THREE || !trackRoot || !carsRoot || !environmentRoot) {
    elements.overlayPill.textContent = "3D pending";
    elements.overlayText.textContent = "Telemetry loaded. The 3D viewer is still initializing or unavailable.";
    return;
  }

  clearTrack();

  if (!data.track || data.track.length < 6) {
    elements.overlayText.textContent = "Telemetry loaded, but the track reference could not be reconstructed.";
    return;
  }

  state.trackTransform = createTrackTransform(data.track);
  const transformedTrack = data.track.map((point) => state.trackTransform.toWorld(point));
  const sampledTrack = resampleTrackLoop(transformedTrack, 720);
  const trackFrames = createTrackFrames(sampledTrack);

  const runoff = new THREE.Mesh(
    createTrackStripGeometry(trackFrames, 3.05, -0.06),
    new THREE.MeshStandardMaterial({
      color: 0x11161a,
      roughness: 0.96,
      metalness: 0.05,
      transparent: true,
      opacity: 0.94,
      side: THREE.DoubleSide
    })
  );
  trackRoot.add(runoff);

  const asphalt = new THREE.Mesh(
    createTrackStripGeometry(trackFrames, 2.22, 0.02),
    new THREE.MeshStandardMaterial({
      color: 0x2a3035,
      roughness: 0.94,
      metalness: 0.06,
      side: THREE.DoubleSide
    })
  );
  trackRoot.add(asphalt);

  const sheen = new THREE.Mesh(
    createTrackStripGeometry(trackFrames, 1.96, 0.026),
    new THREE.MeshStandardMaterial({
      color: 0x3a4248,
      roughness: 0.72,
      metalness: 0.12,
      transparent: true,
      opacity: 0.3,
      side: THREE.DoubleSide
    })
  );
  trackRoot.add(sheen);

  const laneLineMaterial = new THREE.LineBasicMaterial({
    color: 0xf6f1e8,
    transparent: true,
    opacity: 0.96
  });
  trackRoot.add(new THREE.LineLoop(createOffsetLineGeometry(trackFrames, 1.02, 0.05), laneLineMaterial));
  trackRoot.add(new THREE.LineLoop(createOffsetLineGeometry(trackFrames, -1.02, 0.05), laneLineMaterial));

  const centerLine = new THREE.LineLoop(
    createOffsetLineGeometry(trackFrames, 0, 0.055),
    new THREE.LineDashedMaterial({
      color: 0xece4d5,
      dashSize: 0.5,
      gapSize: 0.35,
      transparent: true,
      opacity: 0.8
    })
  );
  centerLine.computeLineDistances();
  trackRoot.add(centerLine);

  createCurbSegments(trackFrames).forEach((mesh) => trackRoot.add(mesh));
  createTrackEnvironment(trackFrames, state.trackTransform.bounds).forEach((node) => environmentRoot.add(node));

  hoverRibbon = createHoverRibbonSprite();
  hoverRibbon.visible = false;
  carsRoot.add(hoverRibbon);

  const carGeometry = new THREE.SphereGeometry(0.3, 18, 18);
  const glowGeometry = new THREE.SphereGeometry(0.72, 16, 16);
  const coreGeometry = new THREE.SphereGeometry(0.12, 12, 12);

  data.drivers.forEach((driver) => {
    const group = new THREE.Group();

    const glow = new THREE.Mesh(
      glowGeometry,
      new THREE.MeshBasicMaterial({
        color: driver.color,
        transparent: true,
        opacity: 0.2,
        depthWrite: false
      })
    );

    const car = new THREE.Mesh(
      carGeometry,
      new THREE.MeshStandardMaterial({
        color: driver.color,
        emissive: driver.color,
        emissiveIntensity: 1.05,
        metalness: 0.06,
        roughness: 0.24
      })
    );
    car.userData.driverNumber = driver.number;

    const core = new THREE.Mesh(
      coreGeometry,
      new THREE.MeshBasicMaterial({
        color: 0xf6f8fb,
        transparent: true,
        opacity: 0.94
      })
    );
    core.scale.setScalar(0.92);

    group.add(glow, car, core);
    carsRoot.add(group);

    state.driverVisuals.set(driver.number, {
      driver,
      group,
      car,
      glow,
      core
    });
    state.selectableMeshes.push(car);
  });

  positionCameraForTrack(state.trackTransform.bounds);
  renderCars();
}

function clearTrack() {
  state.driverVisuals.clear();
  state.selectableMeshes = [];
  state.trackTransform = null;
  state.hoveredDriverNumber = null;
  state.pinnedDriverNumber = null;
  state.pointerDown = null;
  hoverRibbon = null;

  if (!trackRoot || !carsRoot || !environmentRoot) {
    return;
  }

  disposeChildren(trackRoot);
  disposeChildren(environmentRoot);
  disposeChildren(carsRoot);
}

function disposeChildren(root) {
  while (root.children.length) {
    const child = root.children[root.children.length - 1];
    root.remove(child);
    disposeObject(child);
  }
}

function disposeObject(object) {
  if (object.geometry) {
    object.geometry.dispose();
  }
  if (object.material) {
    if (Array.isArray(object.material)) {
      object.material.forEach((material) => {
        material.map?.dispose();
        material.dispose();
      });
    } else {
      object.material.map?.dispose();
      object.material.dispose();
    }
  }
  if (object.children) {
    object.children.forEach((child) => disposeObject(child));
  }
}

function createTrackTransform(trackPoints) {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;

  trackPoints.forEach(([x, y, z]) => {
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minY = Math.min(minY, y);
    maxY = Math.max(maxY, y);
    minZ = Math.min(minZ, z);
    maxZ = Math.max(maxZ, z);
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
    bounds: {
      width: spanX * scale,
      depth: spanY * scale,
      height: Math.max((maxZ - minZ) * verticalScale + verticalLift, 2)
    },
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

function createCurbSegments(trackFrames) {
  const leftSegments = [];
  const rightSegments = [];
  const redMaterial = new THREE.MeshBasicMaterial({
    color: 0xdf4938,
    transparent: true,
    opacity: 0.98,
    side: THREE.DoubleSide
  });
  const whiteMaterial = new THREE.MeshBasicMaterial({
    color: 0xf3eee5,
    transparent: true,
    opacity: 0.98,
    side: THREE.DoubleSide
  });

  const segmentWidth = 0.22;
  const offset = 1.17;
  const y = 0.045;

  for (let index = 0; index < trackFrames.length; index += 5) {
    const frames = [];
    for (let inner = 0; inner < 6; inner += 1) {
      frames.push(trackFrames[(index + inner) % trackFrames.length]);
    }

    if (frames.length < 4) {
      continue;
    }

    const material = Math.floor(index / 5) % 2 === 0 ? redMaterial : whiteMaterial;
    leftSegments.push(new THREE.Mesh(createTrackStripGeometry(offsetFrames(frames, offset), segmentWidth, y), material));
    rightSegments.push(new THREE.Mesh(createTrackStripGeometry(offsetFrames(frames, -offset), segmentWidth, y), material));
  }

  return [...leftSegments, ...rightSegments];
}

function offsetFrames(trackFrames, offset) {
  return trackFrames.map((frame) => ({
    center: frame.center.clone().addScaledVector(frame.lateral, offset),
    lateral: frame.lateral.clone(),
    tangent: frame.tangent.clone()
  }));
}

function createTrackEnvironment(trackFrames, bounds) {
  const nodes = [];
  const treeNodes = createTreeRows(trackFrames, bounds);
  const buildingNodes = createPitBuildings(trackFrames, bounds);
  nodes.push(...treeNodes, ...buildingNodes);
  return nodes;
}

function createTreeRows(trackFrames, bounds) {
  const nodes = [];
  const trunkGeometry = new THREE.CylinderGeometry(0.06, 0.08, 0.42, 6);
  const foliageGeometry = new THREE.ConeGeometry(0.28, 0.72, 8);
  const trunkMaterial = new THREE.MeshStandardMaterial({
    color: 0x6c4b2d,
    roughness: 1
  });
  const foliageMaterial = new THREE.MeshStandardMaterial({
    color: 0x284f2e,
    roughness: 0.92
  });

  const stride = Math.max(8, Math.floor(trackFrames.length / 70));
  for (let index = 0; index < trackFrames.length; index += stride) {
    const frame = trackFrames[index];
    const direction = index % (stride * 2) === 0 ? 1 : -1;
    const base = frame.center
      .clone()
      .addScaledVector(frame.lateral, direction * (3.8 + (index % 3) * 0.45))
      .addScaledVector(frame.tangent, (index % 5) * 0.12 - 0.24);

    if (Math.abs(base.x) > bounds.width * 0.72 || Math.abs(base.z) > bounds.depth * 0.72) {
      continue;
    }

    const tree = new THREE.Group();
    const trunk = new THREE.Mesh(trunkGeometry, trunkMaterial);
    trunk.position.copy(base);
    trunk.position.y = -1.98;

    const foliage = new THREE.Mesh(foliageGeometry, foliageMaterial);
    foliage.position.copy(base);
    foliage.position.y = -1.4;
    foliage.rotation.y = (index % 7) * 0.3;

    tree.add(trunk, foliage);
    nodes.push(tree);
  }

  return nodes;
}

function createPitBuildings(trackFrames, bounds) {
  const nodes = [];
  const straightIndex = findLongestStraightIndex(trackFrames);
  const frame = trackFrames[straightIndex];
  const side = 1;
  const base = frame.center
    .clone()
    .addScaledVector(frame.lateral, side * 4.3)
    .addScaledVector(frame.tangent, -2.5);

  const buildingMaterial = new THREE.MeshStandardMaterial({
    color: 0xd4d0c8,
    roughness: 0.84,
    metalness: 0.08
  });
  const roofMaterial = new THREE.MeshStandardMaterial({
    color: 0x4b5258,
    roughness: 0.58,
    metalness: 0.18
  });
  const glassMaterial = new THREE.MeshStandardMaterial({
    color: 0x7aa7bf,
    transparent: true,
    opacity: 0.7,
    roughness: 0.18,
    metalness: 0.22
  });

  const building = new THREE.Group();
  const shell = new THREE.Mesh(new THREE.BoxGeometry(8.4, 1.3, 1.7), buildingMaterial);
  shell.position.copy(base);
  shell.position.y = -1.8;
  alignObjectToTrack(shell, frame);

  const roof = new THREE.Mesh(new THREE.BoxGeometry(8.8, 0.18, 1.9), roofMaterial);
  roof.position.copy(base);
  roof.position.y = -1.05;
  alignObjectToTrack(roof, frame);

  const glass = new THREE.Mesh(new THREE.BoxGeometry(7.8, 0.48, 0.12), glassMaterial);
  glass.position.copy(base.clone().addScaledVector(frame.lateral, -0.92 * side));
  glass.position.y = -1.72;
  alignObjectToTrack(glass, frame);

  const tower = new THREE.Mesh(new THREE.BoxGeometry(0.9, 2.8, 0.9), roofMaterial);
  tower.position.copy(base.clone().addScaledVector(frame.tangent, 3.8).addScaledVector(frame.lateral, 0.5));
  tower.position.y = -1.1;
  alignObjectToTrack(tower, frame);

  const gantry = new THREE.Mesh(
    new THREE.BoxGeometry(0.18, 0.18, Math.min(bounds.width * 0.22, 4.8)),
    new THREE.MeshStandardMaterial({
      color: 0xced7de,
      roughness: 0.4,
      metalness: 0.36
    })
  );
  gantry.position.copy(frame.center.clone().addScaledVector(frame.tangent, 0.6));
  gantry.position.y = -0.72;
  gantry.rotation.y = Math.atan2(frame.tangent.x, frame.tangent.z);
  gantry.rotation.x = Math.PI / 2;

  building.add(shell, roof, glass, tower, gantry);
  nodes.push(building);
  return nodes;
}

function alignObjectToTrack(object, frame) {
  object.rotation.y = Math.atan2(frame.tangent.z, frame.tangent.x);
}

function findLongestStraightIndex(trackFrames) {
  let bestIndex = 0;
  let bestScore = -Infinity;

  for (let index = 0; index < trackFrames.length; index += 1) {
    const previous = trackFrames[(index - 6 + trackFrames.length) % trackFrames.length].tangent;
    const current = trackFrames[index].tangent;
    const next = trackFrames[(index + 6) % trackFrames.length].tangent;
    const score = previous.dot(current) + current.dot(next);
    if (score > bestScore) {
      bestScore = score;
      bestIndex = index;
    }
  }

  return bestIndex;
}

function positionCameraForTrack(bounds) {
  if (!camera || !controls) {
    return;
  }

  const maxSpan = Math.max(bounds.width, bounds.depth, 18);
  camera.position.set(maxSpan * 0.46, Math.max(bounds.height * 4.8, 18), maxSpan * 0.68);
  controls.target.set(0, 0, 0);
  controls.update();
}

function renderCars() {
  if (!sceneReady || !state.data || !state.trackTransform) {
    updateTimelineUi();
    return;
  }

  let hoveredState = null;
  let pinnedState = null;

  state.driverVisuals.forEach((visual, driverNumber) => {
    const isPinned = state.pinnedDriverNumber === driverNumber;
    const telemetry = sampleTelemetry(visual.driver.telemetry, state.playbackTime);
    const snapshot = sampleDriver(visual.driver.positions, state.playbackTime);
    if (!snapshot) {
      visual.group.visible = false;
      if (isPinned) {
        pinnedState = {
          driver: visual.driver,
          snapshot: null,
          telemetry,
          position: null
        };
      }
      return;
    }

    visual.group.visible = true;
    visual.group.position.copy(state.trackTransform.toWorld(snapshot.point));

    const isHovered = state.hoveredDriverNumber === driverNumber;
    visual.group.scale.setScalar(isHovered ? 1.24 : isPinned ? 1.14 : 1);
    visual.glow.material.opacity = isHovered ? 0.42 : isPinned ? 0.3 : 0.2;
    visual.core.material.opacity = isHovered || isPinned ? 1 : 0.94;
    visual.car.material.emissiveIntensity = isHovered ? 1.4 : isPinned ? 1.18 : 1.05;

    if (isHovered) {
      hoveredState = {
        driver: visual.driver,
        snapshot,
        telemetry,
        position: visual.group.position
      };
    }

    if (isPinned) {
      pinnedState = {
        driver: visual.driver,
        snapshot,
        telemetry,
        position: visual.group.position
      };
    }
  });

  updateTimelineUi();
  updatePinnedDriverCard(pinnedState);
  updateHoverRibbon(hoveredState);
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

function setHoveredDriver(driverNumber) {
  state.hoveredDriverNumber = driverNumber;
  renderCars();
}

function clearHoveredDriver({ rerender = true } = {}) {
  state.hoveredDriverNumber = null;
  elements.canvas.style.cursor = "default";
  updateHoverRibbon(null);
  if (rerender) {
    renderCars();
  }
}

function setPinnedDriver(driverNumber) {
  state.pinnedDriverNumber = driverNumber;
  renderCars();
}

function clearPinnedDriver({ rerender = true } = {}) {
  state.pinnedDriverNumber = null;
  resetDriverPanel();
  if (rerender) {
    renderCars();
  }
}

function updatePinnedDriverCard(pinnedState) {
  if (!state.data || !pinnedState?.driver) {
    elements.driverClock.textContent = formatClock(state.playbackTime);
    return;
  }

  const { driver, snapshot, telemetry } = pinnedState;

  elements.driverTitle.textContent = `${driver.abbreviation} #${driver.number}`;
  elements.driverSubtitle.textContent = `${driver.name} · ${driver.team}`;
  elements.driverTeam.textContent = driver.team;
  elements.driverNumber.textContent = `#${driver.number}`;
  elements.driverState.textContent = snapshot?.active ? "Racing" : "No live sample";
  elements.driverClock.textContent = formatClock(state.playbackTime);
  elements.driverSpeed.textContent = formatSpeed(telemetry?.speed);
  elements.driverRpm.textContent = formatRpm(telemetry?.rpm);
  elements.driverThrottle.textContent = formatPercent(telemetry?.throttle);
  elements.driverBrake.textContent = formatPercent(telemetry?.brake);
  elements.driverColor.style.background = `linear-gradient(180deg, ${driver.color}, rgba(255, 255, 255, 0.18))`;
  elements.driverColor.style.boxShadow = `0 0 18px ${hexToRgba(driver.color, 0.45)}`;
}

function onScenePointerDown(event) {
  state.pointerDown = {
    x: event.clientX,
    y: event.clientY
  };
}

function onScenePointerUp(event) {
  if (!state.pointerDown) {
    return;
  }

  const distance = Math.hypot(event.clientX - state.pointerDown.x, event.clientY - state.pointerDown.y);
  state.pointerDown = null;

  if (distance > 6) {
    return;
  }

  const driverNumber = pickDriverNumber(event.clientX, event.clientY);
  if (!driverNumber) {
    clearPinnedDriver();
    return;
  }

  if (state.pinnedDriverNumber === driverNumber) {
    clearPinnedDriver();
    return;
  }

  setPinnedDriver(driverNumber);
}

function onScenePointerMove(event) {
  state.pointerInsideScene = true;
  const driverNumber = pickDriverNumber(event.clientX, event.clientY);
  if (!driverNumber) {
    if (state.hoveredDriverNumber !== null) {
      clearHoveredDriver();
    } else {
      elements.canvas.style.cursor = "default";
    }
    return;
  }

  elements.canvas.style.cursor = "pointer";
  if (state.hoveredDriverNumber !== driverNumber) {
    setHoveredDriver(driverNumber);
  }
}

function onScenePointerLeave() {
  state.pointerInsideScene = false;
  state.pointerDown = null;
  clearHoveredDriver();
}

function pickDriverNumber(clientX, clientY) {
  if (!sceneReady || !raycaster || !camera || !pointer || state.selectableMeshes.length === 0) {
    return null;
  }

  const rect = elements.canvas.getBoundingClientRect();
  pointer.x = ((clientX - rect.left) / rect.width) * 2 - 1;
  pointer.y = -((clientY - rect.top) / rect.height) * 2 + 1;

  raycaster.setFromCamera(pointer, camera);
  const hits = raycaster.intersectObjects(state.selectableMeshes, false);
  if (hits.length === 0) {
    return null;
  }

  return hits[0].object.userData.driverNumber ?? null;
}

function animate() {
  requestAnimationFrame(animate);

  const delta = clock ? clock.getDelta() : 0;
  if (starField) {
    starField.rotation.y += delta * 0.01;
  }
  if (halo) {
    halo.rotation.z += delta * 0.06;
  }

  if (state.data && state.isPlaying && !state.isScrubbing) {
    if (state.setupFramesLeft > 0) {
      if (sceneReady) {
        state.setupFramesLeft -= 1;
      }
    } else {
      state.playbackTime += delta * state.playbackSpeed;
    }
    if (state.playbackTime > state.data.durationSeconds) {
      state.playbackTime = state.data.sessionStartSeconds;
    }
    elements.timeline.value = String(state.playbackTime);
    renderCars();
  }

  if (!sceneReady || !controls || !renderer || !scene || !camera) {
    return;
  }

  controls.update();
  renderer.render(scene, camera);
}

function resize() {
  if (!sceneReady || !renderer || !camera) {
    return;
  }

  const width = elements.sceneWrap.clientWidth;
  const height = elements.sceneWrap.clientHeight;
  camera.aspect = width / height;
  camera.updateProjectionMatrix();
  renderer.setSize(width, height, false);
}

function createHoverRibbonSprite() {
  const canvas = document.createElement("canvas");
  canvas.width = 420;
  canvas.height = 140;
  const ctx = canvas.getContext("2d");
  const texture = new THREE.CanvasTexture(canvas);
  texture.needsUpdate = true;
  texture.colorSpace = THREE.SRGBColorSpace;
  const material = new THREE.SpriteMaterial({
    map: texture,
    transparent: true,
    depthTest: false,
    depthWrite: false
  });
  const sprite = new THREE.Sprite(material);
  sprite.scale.set(7.6, 2.56, 1);
  sprite.renderOrder = 20;
  sprite.userData = {
    canvas,
    ctx,
    texture,
    lastKey: ""
  };
  return sprite;
}

function updateHoverRibbon(hoveredState) {
  if (!hoverRibbon) {
    return;
  }

  if (!hoveredState?.driver || !hoveredState?.position) {
    hoverRibbon.visible = false;
    hoverRibbon.userData.lastKey = "";
    return;
  }

  const { driver, snapshot, telemetry, position } = hoveredState;
  const status = snapshot?.active ? "RACING" : "NO SAMPLE";
  const clockLabel = formatClock(state.playbackTime);
  const cacheKey = [
    driver.number,
    driver.abbreviation,
    driver.team,
    status,
    clockLabel,
    telemetry?.speed ?? "",
    telemetry?.rpm ?? "",
    telemetry?.throttle ?? "",
    telemetry?.brake ?? ""
  ].join("|");

  if (hoverRibbon.userData.lastKey !== cacheKey) {
    drawHoverRibbon(hoverRibbon.userData.ctx, driver, status, clockLabel, telemetry);
    hoverRibbon.userData.texture.needsUpdate = true;
    hoverRibbon.userData.lastKey = cacheKey;
  }

  hoverRibbon.visible = true;
  hoverRibbon.position.copy(position);
  hoverRibbon.position.y += 2.1;
}

function drawHoverRibbon(ctx, driver, status, clockLabel, telemetry) {
  const width = 420;
  const height = 140;
  ctx.clearRect(0, 0, width, height);

  ctx.shadowColor = "rgba(0, 0, 0, 0.42)";
  ctx.shadowBlur = 24;
  ctx.fillStyle = "rgba(8, 11, 15, 0.92)";
  ctx.strokeStyle = hexToRgba(driver.color, 0.95);
  ctx.lineWidth = 3;
  roundRect(ctx, 10, 10, width - 20, 110, 28);
  ctx.fill();
  ctx.stroke();
  ctx.shadowBlur = 0;

  ctx.fillStyle = hexToRgba(driver.color, 0.95);
  roundRect(ctx, 22, 24, 120, 12, 6);
  ctx.fill();

  ctx.fillStyle = "#f7f1e7";
  ctx.font = "700 34px Avenir Next Condensed";
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillText(`${driver.abbreviation}  #${driver.number}`, 24, 62);

  ctx.fillStyle = "#bfc5cd";
  ctx.font = "600 18px Avenir Next Condensed";
  ctx.fillText(driver.team.toUpperCase(), 24, 92);

  ctx.textAlign = "right";
  ctx.fillStyle = "#f7f1e7";
  ctx.font = "700 20px IBM Plex Mono";
  ctx.fillText(clockLabel, width - 28, 52);

  ctx.fillStyle = hexToRgba(driver.color, 0.9);
  ctx.font = "700 18px Avenir Next Condensed";
  ctx.fillText(status, width - 28, 84);

  if (telemetry) {
    ctx.textAlign = "left";
    ctx.fillStyle = "#f7f1e7";
    ctx.font = "700 16px IBM Plex Mono";
    ctx.fillText(
      `${String(telemetry.speed).padStart(3, " ")} KM/H   RPM ${String(telemetry.rpm).padStart(5, " ")}   THR ${String(telemetry.throttle).padStart(3, " ")}%`,
      24,
      108
    );
  }

  ctx.beginPath();
  ctx.moveTo(width / 2 - 18, 120);
  ctx.lineTo(width / 2 + 18, 120);
  ctx.lineTo(width / 2, 134);
  ctx.closePath();
  ctx.fillStyle = "rgba(8, 11, 15, 0.92)";
  ctx.fill();
  ctx.strokeStyle = hexToRgba(driver.color, 0.95);
  ctx.lineWidth = 3;
  ctx.stroke();
}

function createStarField() {
  const count = 1400;
  const positions = new Float32Array(count * 3);
  for (let index = 0; index < count; index += 1) {
    const radius = 90 + Math.random() * 90;
    const theta = Math.random() * Math.PI * 2;
    const phi = Math.acos(2 * Math.random() - 1);

    positions[index * 3] = radius * Math.sin(phi) * Math.cos(theta);
    positions[index * 3 + 1] = radius * Math.cos(phi);
    positions[index * 3 + 2] = radius * Math.sin(phi) * Math.sin(theta);
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));

  return new THREE.Points(
    geometry,
    new THREE.PointsMaterial({
      color: 0xe6ecef,
      size: 0.16,
      transparent: true,
      opacity: 0.8
    })
  );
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
  const safe = Math.max(0, Math.floor(totalSeconds || 0));
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const seconds = safe % 60;

  if (hours > 0) {
    return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  }

  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

function formatLapTime(seconds) {
  if (!seconds && seconds !== 0) {
    return "-";
  }

  const minutes = Math.floor(seconds / 60);
  const remainder = (seconds % 60).toFixed(3).padStart(6, "0");
  return `${minutes}:${remainder}`;
}

function formatLongDateTime(isoValue) {
  if (!isoValue) {
    return "-";
  }
  return new Date(isoValue).toLocaleString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit"
  });
}

function formatShortDateTime(isoValue) {
  if (!isoValue) {
    return "-";
  }
  return new Date(isoValue).toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit"
  });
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

  return `${Number(value).toLocaleString()} rpm`;
}

function formatPercent(value) {
  if (value === null || value === undefined) {
    return "-";
  }

  return `${value}%`;
}

function roundRect(ctx, x, y, width, height, radius) {
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + width, y, x + width, y + height, radius);
  ctx.arcTo(x + width, y + height, x, y + height, radius);
  ctx.arcTo(x, y + height, x, y, radius);
  ctx.arcTo(x, y, x + width, y, radius);
  ctx.closePath();
}

function clampValue(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function lerpValue(start, end, alpha) {
  return start + (end - start) * alpha;
}

function hexToRgba(hex, alpha) {
  const value = hex.replace("#", "");
  const normalized = value.length === 3 ? value.split("").map((part) => part + part).join("") : value;
  const intValue = Number.parseInt(normalized, 16);
  const red = (intValue >> 16) & 255;
  const green = (intValue >> 8) & 255;
  const blue = intValue & 255;
  return `rgba(${red}, ${green}, ${blue}, ${alpha})`;
}
