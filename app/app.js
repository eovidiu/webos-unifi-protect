(() => {
  "use strict";

  const SERVICE_URI = "luna://com.eovidiu.unifiprotect.service";
  // The build writes config.js from .env. Without the file, the fields on the sign-in screen start empty.
  const CONFIG = window.UNIFI_CONFIG || {};

  // The Magic Remote has no colour or letter keys: everything works with these six.
  const KEY = { LEFT: 37, UP: 38, RIGHT: 39, DOWN: 40, OK: 13, BACK: 461 };
  // Only the user name is remembered. Passwords and API keys are never stored by the page.
  const STORE = { email: "unifiprotect.lastEmail" };

  const { initSegmentEnd, codecsOf, concatBytes, channelOrder, buildViews, wallLayout, nextTile, pairingCountdown } = window.UnifiLib;
  const WALL_MAX_VIDEO_HEIGHT = 720;
  const LIVE_FOCUS_DELAY_MS = 600;
  const LIVE_START_TIMEOUT_MS = 8000;
  const LIVE_RETRY_MS = 5000;
  // The TV reports "playing" about 2 seconds before a 4K picture appears, and never fires requestVideoFrameCallback.
  const LIVE_REVEAL_DELAY_MS = 3000;
  const LIVE_TARGET_LAG_S = 1;
  const LIVE_MAX_LAG_S = 4;
  const LIVE_HOUSEKEEPING_MS = 2000;
  const LIVE_BUFFER_KEEP_S = 5;
  const LIVE_QUEUE_LIMIT = 300;
  // On the wall one camera changes its picture at a time, in order. This is the time from one camera to the next.
  const SNAPSHOT_STEP_MS = 200;
  // A snapshot is requested this long before the camera's turn, so that the picture is ready in time.
  const SNAPSHOT_LEAD_MS = 1000;
  const STILL_MIN_GAP_MS = 500;
  const BLOB_GRACE_MS = 5000;
  // The Options button shows while the pointer is inside this top right corner area.
  const OPTIONS_CORNER = { width: 520, height: 260 };
  const SOLO_BAR_MS = 5000;
  const CONSOLE_RETRY_MS = 5000;

  const $ = (id) => document.getElementById(id);
  const el = {
    app: $("app"),
    status: $("status"),
    loginScreen: $("login-screen"),
    grid: $("camera-grid"),
    toolbar: $("toolbar"),
    toolbarTitle: $("toolbar-title"),
    btnView: $("btn-view"),
    btnReload: $("btn-reload"),
    btnAccount: $("btn-account"),
    btnCloseOptions: $("btn-close-options"),
    btnOptions: $("btn-options"),
    liveLayer: $("live-layer"),
    liveVideo: $("live-video"),
    liveStill: $("live-still"),
    liveLabel: $("live-label"),
    soloBar: $("solo-bar"),
    soloName: $("solo-name"),
    accountModal: $("account-modal"),
    accountInfo: $("account-info"),
    btnCloseModal: $("btn-close-modal"),
    btnLogout: $("btn-logout"),
    toast: $("toast"),
    mfaWrap: $("mfa-wrap"),
    loginError: $("login-error"),
    inpEmail: $("inp-email"),
    inpPassword: $("inp-password"),
    btnTogglePass: $("btn-toggle-pass"),
    inpMfa: $("inp-mfa"),
    inpConsole: $("inp-console"),
    btnSignin: $("btn-signin"),
    qrBox: $("qr-box"),
    phoneSteps: $("phone-steps"),
    pairingTime: $("pairing-countdown"),
    pairingStatus: $("pairing-status"),
  };

  const state = {
    screen: "loading", // "loading" | "login" | "wall" | "solo"
    bridge: null, // { port, key } of the service's local HTTP bridge
    nvrName: "",
    views: [], // [{ name, isDefault, cameras }]
    viewIdx: 0,
    tiles: [], // [{ cam, el, img }]
    focusIdx: 0,
    zone: "grid", // "grid" | "toolbar" while on the wall
    soloIdx: 0,
    modalOpen: false,
    keyboardVisible: false,
  };

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function toast(msg, ms = 3000) {
    el.toast.textContent = msg;
    el.toast.classList.remove("hidden");
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => el.toast.classList.add("hidden"), ms);
  }

  // ---- Service -------------------------------------------------------------

  function lunaCall(method, parameters = {}) {
    return new Promise((resolve, reject) => {
      webOS.service.request(SERVICE_URI, {
        method,
        parameters,
        onSuccess: resolve,
        onFailure: (err) => reject(new Error(err.errorText || "Service call failed")),
      });
    });
  }

  // The service stops 5 seconds after its last request unless a subscription is open.
  // This subscription keeps it, and its camera bridge, alive while the app is visible.
  let sessionRequest = null;

  function closeSession() {
    if (sessionRequest) sessionRequest.cancel();
    sessionRequest = null;
  }

  function openSession() {
    closeSession();
    return new Promise((resolve, reject) => {
      sessionRequest = webOS.service.request(SERVICE_URI, {
        method: "session",
        subscribe: true,
        onSuccess: (res) => {
          state.bridge = { port: res.bridgePort, key: res.bridgeKey };
          resolve(res);
        },
        onFailure: (err) => reject(new Error(err.errorText || "Service unavailable")),
      });
    });
  }

  const bridgeUrl = (kind, camId, extra = "") =>
    `http://127.0.0.1:${state.bridge.port}/${kind}/${encodeURIComponent(camId)}?k=${state.bridge.key}${extra}`;

  // ---- Live video ----------------------------------------------------------

  // Plays one fragmented-MP4 stream from the bridge. Calls onPlaying once frames show and onFailed(reason) when the stream cannot continue.
  function createLivePlayer(video, onPlaying, onFailed) {
    let run = null;

    function stop() {
      if (!run) return;
      const ended = run;
      run = null;
      ended.abort.abort();
      clearInterval(ended.housekeeping);
      clearTimeout(ended.startTimer);
      video.pause();
      video.removeAttribute("src");
      video.load();
      URL.revokeObjectURL(ended.objectUrl);
    }

    function fail(me, reason) {
      if (run !== me) return;
      stop();
      onFailed(reason);
    }

    video.addEventListener("playing", () => {
      if (!run || run.playing) return;
      run.playing = true;
      clearTimeout(run.startTimer);
      onPlaying();
    });
    video.addEventListener("error", () => run && fail(run, "decode"));

    function housekeeping(me) {
      if (run !== me || !me.sourceBuffer || !video.buffered.length) return;
      const start = video.buffered.start(0);
      const end = video.buffered.end(video.buffered.length - 1);
      if (video.currentTime < start || end - video.currentTime > LIVE_MAX_LAG_S) {
        video.currentTime = Math.max(start, end - LIVE_TARGET_LAG_S);
        return;
      }
      if (me.playing) {
        me.stuckTicks = video.currentTime === me.lastTime ? me.stuckTicks + 1 : 0;
        me.lastTime = video.currentTime;
        if (me.stuckTicks >= 4) return fail(me, "stalled");
      }
      // The TV has little memory: drop video that has already been shown.
      if (!me.sourceBuffer.updating && !me.queue.length && video.currentTime - start > 2 * LIVE_BUFFER_KEEP_S) {
        me.sourceBuffer.remove(start, video.currentTime - LIVE_BUFFER_KEEP_S);
      }
    }

    async function start(url) {
      stop();
      const mediaSource = new MediaSource();
      const me = (run = {
        abort: new AbortController(),
        objectUrl: URL.createObjectURL(mediaSource),
        sourceBuffer: null,
        queue: [],
        playing: false,
        lastTime: 0,
        stuckTicks: 0,
        startTimer: setTimeout(() => fail(me, "timeout"), LIVE_START_TIMEOUT_MS),
        housekeeping: setInterval(() => housekeeping(me), LIVE_HOUSEKEEPING_MS),
      });
      const pump = () => {
        if (run !== me || !me.sourceBuffer || me.sourceBuffer.updating || !me.queue.length) return;
        try {
          me.sourceBuffer.appendBuffer(me.queue.shift());
        } catch (err) {
          fail(me, err.name);
        }
      };
      try {
        const opened = new Promise((resolve) => mediaSource.addEventListener("sourceopen", resolve, { once: true }));
        video.src = me.objectUrl;
        video.play().catch(() => {});
        await opened;
        const response = await fetch(url, { signal: me.abort.signal });
        if (!response.ok) return fail(me, response.status === 401 ? "auth" : `http ${response.status}`);
        const reader = response.body.getReader();
        let init = new Uint8Array(0);
        for (;;) {
          const { value, done } = await reader.read();
          if (run !== me) return;
          if (done) return fail(me, "ended");
          if (me.sourceBuffer) {
            me.queue.push(value);
          } else {
            init = concatBytes(init, value);
            const initEnd = initSegmentEnd(init);
            if (!initEnd) continue;
            me.sourceBuffer = mediaSource.addSourceBuffer(`video/mp4; codecs="${codecsOf(init.subarray(0, initEnd))}"`);
            me.sourceBuffer.addEventListener("updateend", pump);
            me.queue.push(init);
          }
          if (me.queue.length > LIVE_QUEUE_LIMIT) return fail(me, "backlog");
          pump();
        }
      } catch (err) {
        if (err.name !== "AbortError") fail(me, err.message);
      }
    }

    return { start, stop };
  }

  const live = createLivePlayer(el.liveVideo, onLivePlaying, onLiveFailed);
  let liveWant = null; // { cam, channels, attempt }: the camera that should be live right now
  let liveTimer = 0;

  function placeLiveLayer() {
    const style = el.liveLayer.style;
    if (state.screen === "solo") {
      style.left = style.top = "0";
      style.width = style.height = "100%";
      return;
    }
    const rect = state.tiles[state.focusIdx].el.getBoundingClientRect();
    style.left = `${rect.left}px`;
    style.top = `${rect.top}px`;
    style.width = `${rect.width}px`;
    style.height = `${rect.height}px`;
  }

  // A camera without video channels (for example an offline camera) shows refreshed snapshots instead of video.
  let stillRun = 0;
  let stillUrl = "";

  async function startStill(cam) {
    const run = ++stillRun;
    while (run === stillRun) {
      const started = Date.now();
      try {
        const response = await fetch(bridgeUrl("snap", cam.id));
        if (run !== stillRun) return;
        if (response.status === 401) return sessionExpired();
        if (response.ok) {
          const previous = stillUrl;
          stillUrl = URL.createObjectURL(await response.blob());
          el.liveStill.src = stillUrl;
          if (previous) setTimeout(() => URL.revokeObjectURL(previous), BLOB_GRACE_MS);
        }
      } catch (err) {
        await openSession().catch(() => {});
      }
      await sleep(Math.max(0, STILL_MIN_GAP_MS - (Date.now() - started)));
    }
  }

  function startLiveAttempt() {
    if (!liveWant) return;
    const { cam, channels, attempt } = liveWant;
    // On the wall a camera without video keeps its own snapshot tile.
    if (!channels.length && state.screen !== "solo") return;
    const tile = state.tiles.find((t) => t.cam === cam);
    placeLiveLayer();
    if (tile && tile.img.src.startsWith("blob:")) el.liveStill.src = tile.img.src;
    else el.liveStill.removeAttribute("src");
    el.liveLabel.textContent = cam.name;
    el.app.dataset.live = channels.length ? "connecting" : "still";
    if (channels.length) live.start(bridgeUrl("live", cam.id, `&channel=${channels[attempt % channels.length]}`));
    else startStill(cam);
  }

  // Makes `cam` the live camera after `delayMs`, or turns live video off when cam is null.
  function wantLive(cam, maxHeight, delayMs) {
    clearTimeout(liveTimer);
    stillRun += 1;
    live.stop();
    delete el.app.dataset.live;
    liveWant = cam ? { cam, channels: cam.isConnected ? channelOrder(cam, maxHeight) : [], attempt: 0 } : null;
    if (liveWant) liveTimer = setTimeout(startLiveAttempt, delayMs);
  }

  // The TV shows black between the "playing" event and the first visible frame.
  // Keep the still on top for a fixed time, because the TV gives no signal for the first frame.
  function onLivePlaying() {
    const want = liveWant;
    setTimeout(() => {
      if (liveWant === want && el.app.dataset.live === "connecting") el.app.dataset.live = "playing";
    }, LIVE_REVEAL_DELAY_MS);
  }

  async function onLiveFailed(reason) {
    if (!liveWant) return;
    if (reason === "auth") return sessionExpired();
    const want = liveWant;
    want.attempt += 1;
    const triedAllChannels = want.attempt % want.channels.length === 0;
    // On the wall the tile's own snapshot shows through while live video is down.
    if (state.screen === "wall") delete el.app.dataset.live;
    if (triedAllChannels) {
      if (state.screen === "solo") toast("Live video is not available. Retrying…");
      await openSession().catch(() => {});
    }
    if (liveWant === want) liveTimer = setTimeout(startLiveAttempt, triedAllChannels ? LIVE_RETRY_MS : 300);
  }

  // ---- Snapshots -----------------------------------------------------------

  let snapshotRun = 0;
  let snapshotTimer = 0;

  function showSnapshot(tile, url) {
    const previous = tile.img.src;
    tile.img.src = url;
    // The previous frame may still be the live layer's still for a moment.
    if (previous.startsWith("blob:")) setTimeout(() => URL.revokeObjectURL(previous), BLOB_GRACE_MS);
  }

  function stopSnapshots() {
    snapshotRun += 1;
    clearInterval(snapshotTimer);
  }

  // The cameras take turns: every step, the next camera in order shows its newest snapshot.
  // A snapshot is requested a few steps ahead of the turn, and waits in tile.ready until the turn comes.
  function startSnapshots() {
    stopSnapshots();
    const run = snapshotRun;
    const lead = Math.ceil(SNAPSHOT_LEAD_MS / SNAPSHOT_STEP_MS);
    let turn = 0;
    let failures = 0;

    const request = async (tile) => {
      if (tile.loading || !tile.cam.isConnected) return;
      tile.loading = true;
      try {
        const response = await fetch(bridgeUrl("snap", tile.cam.id));
        if (run !== snapshotRun) return;
        if (response.status === 401) return sessionExpired();
        failures = 0;
        if (!response.ok) return; // the console sometimes answers 500: keep the previous frame
        const url = URL.createObjectURL(await response.blob());
        if (tile.ready) URL.revokeObjectURL(tile.ready);
        // A tile that has no picture yet shows the first one at once.
        if (tile.img.src) tile.ready = url;
        else showSnapshot(tile, url);
      } catch (err) {
        // The bridge address changes when the service restarts: ask for it again.
        if (run === snapshotRun && ++failures >= 3) {
          failures = 0;
          await openSession().catch(() => {});
        }
      } finally {
        tile.loading = false;
      }
    };

    snapshotTimer = setInterval(() => {
      const tiles = state.tiles; // a view switch replaces the tiles
      const now = tiles[turn % tiles.length];
      if (now.ready) {
        showSnapshot(now, now.ready);
        now.ready = "";
      }
      request(tiles[(turn + lead) % tiles.length]);
      turn += 1;
    }, SNAPSHOT_STEP_MS);
  }

  // ---- Focus helpers -------------------------------------------------------

  function focusElement(node) {
    document.querySelectorAll(".focused").forEach((n) => n.classList.remove("focused"));
    node.classList.add("focused");
    node.focus();
  }

  function moveLinearFocus(container, selector, step) {
    const items = Array.from(container.querySelectorAll(selector)).filter((n) => n.offsetParent !== null);
    if (!items.length) return;
    const current = items.indexOf(document.activeElement);
    focusElement(items[current < 0 ? 0 : (current + step + items.length) % items.length]);
  }

  function clickFocused(e) {
    if (!document.activeElement || document.activeElement.tagName !== "BUTTON") return;
    e.preventDefault();
    document.activeElement.click();
  }

  // ---- Screens -------------------------------------------------------------

  function enterScreen(name) {
    if (name !== "login") stopPairing();
    stopSnapshots();
    wantLive(null);
    state.screen = name;
    el.app.dataset.screen = name;
    if (name === "wall") {
      startSnapshots();
      focusGrid(state.focusIdx);
    } else if (name === "solo") {
      const cam = state.tiles[state.soloIdx].cam;
      const note = !cam.isConnected ? " (offline)" : cam.channels.length ? "" : " (snapshots)";
      el.soloName.textContent = cam.name + note;
      wantLive(cam, Infinity, 0);
      showBar(el.soloBar, SOLO_BAR_MS);
    }
  }

  function showLogin(message) {
    state.tiles = [];
    enterScreen("login");
    el.loginError.textContent = message || "";
    el.loginError.classList.toggle("hidden", !message);
    focusElement(el.inpEmail.value ? el.inpPassword : el.inpEmail);
    startPairing();
  }

  function sessionExpired() {
    showLogin("Your session expired. Please sign in again.");
  }

  function showBar(bar, autoHideMs) {
    bar.classList.remove("bar-hidden");
    clearTimeout(bar.hideTimer);
    if (autoHideMs) bar.hideTimer = setTimeout(() => bar.classList.add("bar-hidden"), autoHideMs);
  }

  // ---- Camera wall ---------------------------------------------------------

  function renderWall() {
    const view = state.views[state.viewIdx];
    const count = view.cameras.length;
    const { cols, hero } = wallLayout(count);
    el.grid.style.setProperty("--cols", cols);
    state.tiles.forEach((tile) => URL.revokeObjectURL(tile.img.src));
    el.grid.textContent = "";
    state.tiles = view.cameras.map((cam, idx) => {
      const tile = document.createElement("div");
      tile.className = hero && idx === 0 ? "cam-tile hero" : "cam-tile";
      const img = document.createElement("img");
      img.alt = "";
      const label = document.createElement("div");
      label.className = "cam-label";
      const dot = document.createElement("span");
      dot.className = cam.isConnected ? "cam-dot" : "cam-dot off";
      label.append(dot, cam.isConnected ? cam.name : `${cam.name} (offline)`);
      tile.append(img, label);
      tile.addEventListener("mouseenter", () => focusGrid(idx));
      tile.addEventListener("click", () => openSolo(idx));
      el.grid.appendChild(tile);
      return { cam, el: tile, img };
    });
    state.focusIdx = 0;
    el.toolbarTitle.textContent = state.nvrName;
    el.btnView.textContent = `View: ${view.name}`;
    el.btnView.classList.toggle("hidden", state.views.length < 2);
  }

  // Puts the remote's focus on a tile; that tile then goes live.
  function focusGrid(idx) {
    const cam = state.tiles[idx].cam;
    state.zone = "grid";
    el.app.dataset.zone = "grid";
    el.toolbar.classList.add("bar-hidden");
    state.focusIdx = idx;
    document.querySelectorAll(".focused").forEach((n) => n.classList.remove("focused"));
    if (document.activeElement) document.activeElement.blur();
    state.tiles[idx].el.classList.add("focused");
    if (!liveWant || liveWant.cam !== cam) wantLive(cam, WALL_MAX_VIDEO_HEIGHT, LIVE_FOCUS_DELAY_MS);
  }

  function focusToolbar() {
    state.zone = "toolbar";
    el.app.dataset.zone = "toolbar";
    el.btnOptions.classList.remove("shown");
    showBar(el.toolbar);
    focusElement(el.btnView.classList.contains("hidden") ? el.btnReload : el.btnView);
  }

  // Moves the focus in the pressed direction. Returns false at the edge of the wall.
  function moveGridFocus(dir) {
    const next = nextTile(
      state.tiles.map((tile) => tile.el.getBoundingClientRect()),
      state.focusIdx,
      dir
    );
    if (next < 0) return false;
    focusGrid(next);
    return true;
  }

  function openSolo(idx) {
    state.soloIdx = idx;
    enterScreen("solo");
  }

  function stepSolo(step) {
    openSolo((state.soloIdx + step + state.tiles.length) % state.tiles.length);
  }

  function showWall() {
    state.focusIdx = state.soloIdx;
    enterScreen("wall");
  }

  async function loadWall() {
    let res;
    try {
      if (!state.bridge) await openSession();
      res = await lunaCall("bootstrap");
      // The wall needs at least one camera to focus.
      if (res.ok && !res.cameras.length) res = { ok: false, error: "The console reports no cameras" };
    } catch (err) {
      res = { ok: false, error: err.message };
    }
    if (res.ok) {
      state.nvrName = res.nvrName;
      state.views = buildViews(res.cameras, res.liveviews);
      const preferred = state.views.findIndex((view) => view.name === CONFIG.liveviewName);
      state.viewIdx = Math.max(0, preferred >= 0 ? preferred : state.views.findIndex((view) => view.isDefault));
      renderWall();
      enterScreen("wall");
    } else if (res.authRequired) {
      sessionExpired();
    } else if (state.screen === "loading") {
      // Right after the TV powers on the network may not be ready yet: keep trying.
      el.status.textContent = `Cannot reach the console. Retrying… (${res.error})`;
      setTimeout(() => state.screen === "loading" && loadWall(), CONSOLE_RETRY_MS);
    } else {
      toast(res.error || "Could not load cameras");
    }
  }

  // ---- Account panel -------------------------------------------------------

  async function openAccount() {
    state.modalOpen = true;
    el.accountModal.classList.remove("hidden");
    focusElement(el.btnCloseModal);
    const info = await lunaCall("session").catch(() => ({}));
    const saved = info.updatedAt ? new Date(info.updatedAt).toLocaleString() : "unknown";
    el.accountInfo.textContent = `Signed in as ${info.email || "unknown"}\nConsole ${info.target || "unknown"}\nSession saved ${saved}`;
  }

  function closeAccount() {
    state.modalOpen = false;
    el.accountModal.classList.add("hidden");
    focusToolbar();
  }

  // ---- Login ---------------------------------------------------------------

  function setSecretVisible(input, button, visible) {
    input.type = visible ? "text" : "password";
    button.textContent = visible ? "Hide" : "Show";
  }

  const setPasswordVisible = (visible) => setSecretVisible(el.inpPassword, el.btnTogglePass, visible);

  async function submitLogin(e) {
    e.preventDefault();
    el.loginError.classList.add("hidden");
    el.btnSignin.disabled = true;
    el.btnSignin.textContent = "Signing in...";
    const payload = {
      email: el.inpEmail.value.trim(),
      password: el.inpPassword.value,
      mfaCode: el.inpMfa.value.trim(),
      localHost: el.inpConsole.value.trim(),
    };
    localStorage.setItem(STORE.email, payload.email);
    try {
      const res = await lunaCall("login", payload);
      if (res.mfaRequired) {
        el.mfaWrap.classList.remove("hidden");
        focusElement(el.inpMfa);
        toast("Enter your 2FA code");
      } else if (!res.ok) {
        el.loginError.textContent = res.error || "Sign in failed";
        el.loginError.classList.remove("hidden");
      } else {
        el.inpPassword.value = el.inpMfa.value = "";
        el.mfaWrap.classList.add("hidden");
        setPasswordVisible(false);
        await loadWall();
      }
    } catch (err) {
      el.loginError.textContent = err.message;
      el.loginError.classList.remove("hidden");
    } finally {
      el.btnSignin.disabled = false;
      el.btnSignin.textContent = "Sign In";
    }
  }

  // ---- Phone sign-in -------------------------------------------------------

  // While this subscription is open, the service listens on the local network for one encrypted submission from the
  // phone page, and signs in with it (OpenSpec capability `phone-sign-in`). Leaving the sign-in screen cancels the subscription.
  const PAIRING_PREFILL_DEBOUNCE_MS = 1000;
  const QR_QUIET_ZONE = 4;
  const SVG_NS = "http://www.w3.org/2000/svg";
  const pairing = { request: null, rotatesAt: 0, warnAt: 0, note: "", tick: null, prefillTimer: null };

  // The non-secret values of the TV form. The QR code carries them, so the phone form starts with the same values.
  function pairingPrefill() {
    return { email: el.inpEmail.value.trim(), localHost: el.inpConsole.value.trim() };
  }

  function drawQr(url) {
    const qr = window.qrcode(0, "M");
    qr.addData(url);
    qr.make();
    const count = qr.getModuleCount();
    let d = "";
    for (let row = 0; row < count; row++) {
      for (let col = 0; col < count; col++) if (qr.isDark(row, col)) d += `M${col + QR_QUIET_ZONE} ${row + QR_QUIET_ZONE}h1v1h-1z`;
    }
    const size = count + QR_QUIET_ZONE * 2;
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", `0 0 ${size} ${size}`);
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("d", d);
    path.setAttribute("fill", "#000");
    svg.appendChild(path);
    // replaceChildren needs Chrome 86; webOS 5 TVs run Chrome 68.
    while (el.qrBox.firstChild) el.qrBox.removeChild(el.qrBox.firstChild);
    el.qrBox.appendChild(svg);
  }

  function showPairingCode(visible) {
    el.qrBox.classList.toggle("hidden", !visible);
    el.phoneSteps.classList.toggle("hidden", !visible);
    el.pairingTime.classList.toggle("hidden", !visible);
  }

  function updatePairingCountdown() {
    const { text, warning } = pairingCountdown(Date.now(), pairing.rotatesAt, pairing.warnAt);
    el.pairingTime.textContent = text;
    el.pairingTime.classList.toggle("warning", warning);
  }

  function showPairingUnavailable(reason) {
    clearInterval(pairing.tick);
    showPairingCode(false);
    el.pairingStatus.textContent = `Sign-in with a phone is not available: ${reason}`;
  }

  function onPairingEvent(res) {
    if (res.state === "ready") {
      pairing.rotatesAt = res.rotatesAt;
      pairing.warnAt = res.warnAt;
      drawQr(res.url);
      showPairingCode(true);
      clearInterval(pairing.tick);
      pairing.tick = setInterval(updatePairingCountdown, 1000);
      updatePairingCountdown();
      el.pairingStatus.textContent =
        res.step === "mfa" ? "Enter the 2FA code on your phone. Scan the new code." : pairing.note || "Waiting for your phone";
    } else if (res.state === "received") {
      pairing.note = "";
      el.pairingStatus.textContent = "Signing in";
    } else if (res.state === "result") {
      if (res.ok) {
        stopPairing();
        loadWall();
      } else if (!res.mfaRequired) {
        // The error stays until the next submission; the TV form keeps what the user typed.
        pairing.note = `${String(res.error || "Sign in failed").replace(/\.+$/, "")}. Scan the new code to try again`;
        el.pairingStatus.textContent = pairing.note;
      }
    } else if (res.state === "unavailable") {
      showPairingUnavailable(res.error);
    }
  }

  function stopPairing() {
    if (pairing.request) pairing.request.cancel();
    pairing.request = null;
    clearInterval(pairing.tick);
    clearTimeout(pairing.prefillTimer);
  }

  function startPairing() {
    stopPairing();
    pairing.note = "";
    showPairingCode(false);
    el.pairingStatus.textContent = "";
    const request = webOS.service.request(SERVICE_URI, {
      method: "pairing",
      parameters: { prefill: pairingPrefill() },
      subscribe: true,
      onSuccess: (res) => request === pairing.request && onPairingEvent(res),
      onFailure: (err) => request === pairing.request && showPairingUnavailable(err.errorText || "the app service did not answer"),
    });
    pairing.request = request;
  }

  // A changed field on the TV changes the values in the QR code. The token stays the same.
  function schedulePairingPrefill() {
    if (!pairing.request) return;
    clearTimeout(pairing.prefillTimer);
    pairing.prefillTimer = setTimeout(async () => {
      const res = await lunaCall("pairing", { prefill: pairingPrefill() }).catch(() => ({}));
      if (pairing.request && res.url) drawQr(res.url);
    }, PAIRING_PREFILL_DEBOUNCE_MS);
  }

  // ---- Remote control ------------------------------------------------------

  // Back closes the innermost layer first. On the entry screen webOS shows its own exit prompt.
  function goBack() {
    if (state.keyboardVisible) return; // the system closes the on-screen keyboard itself
    if (state.modalOpen) closeAccount();
    else if (state.screen === "solo") showWall();
    else if (state.screen === "wall" && state.zone === "toolbar") focusGrid(state.focusIdx);
    else webOS.platformBack();
  }

  function onKeyDown(e) {
    const key = e.keyCode;
    if (key === KEY.BACK) {
      e.preventDefault();
      goBack();
    } else if (state.modalOpen) {
      if (key === KEY.LEFT || key === KEY.UP) moveLinearFocus(el.accountModal, ".nav-item", -1);
      else if (key === KEY.RIGHT || key === KEY.DOWN) moveLinearFocus(el.accountModal, ".nav-item", 1);
      else if (key === KEY.OK) clickFocused(e);
    } else if (state.screen === "login") {
      const typing = document.activeElement && document.activeElement.tagName === "INPUT";
      if (key === KEY.UP) moveLinearFocus(el.loginScreen, ".nav-item", -1);
      else if (key === KEY.DOWN) moveLinearFocus(el.loginScreen, ".nav-item", 1);
      else if (key === KEY.LEFT && !typing) moveLinearFocus(el.loginScreen, ".nav-item", -1);
      else if (key === KEY.RIGHT && !typing) moveLinearFocus(el.loginScreen, ".nav-item", 1);
      else if (key === KEY.OK) clickFocused(e);
    } else if (state.screen === "solo") {
      showBar(el.soloBar, SOLO_BAR_MS);
      if (key === KEY.LEFT) stepSolo(-1);
      else if (key === KEY.RIGHT) stepSolo(1);
      else if (key === KEY.OK) showWall();
    } else if (state.screen === "wall" && state.zone === "toolbar") {
      if (key === KEY.LEFT || key === KEY.UP) moveLinearFocus(el.toolbar, ".tool-btn", -1);
      else if (key === KEY.RIGHT || key === KEY.DOWN) moveLinearFocus(el.toolbar, ".tool-btn", 1);
      else if (key === KEY.OK) clickFocused(e);
    } else if (state.screen === "wall") {
      if (key === KEY.LEFT) moveGridFocus("left");
      else if (key === KEY.RIGHT) moveGridFocus("right");
      else if (key === KEY.DOWN) moveGridFocus("down");
      else if (key === KEY.UP) moveGridFocus("up") || focusToolbar();
      else if (key === KEY.OK) openSolo(state.focusIdx);
    }
  }

  // ---- Start ---------------------------------------------------------------

  // Runs at launch and every time the app becomes visible again.
  async function resume() {
    try {
      const session = await openSession();
      if (!session.authenticated) showLogin();
      else if (!state.tiles.length) await loadWall();
      else enterScreen(state.screen);
    } catch (err) {
      const message = `The app service did not start: ${err.message}`;
      if (state.screen === "loading") el.status.textContent = message;
      else toast(message);
    }
  }

  function init() {
    el.inpConsole.value = CONFIG.consoleHost || "";
    el.inpEmail.value = localStorage.getItem(STORE.email) || "";

    el.btnTogglePass.addEventListener("click", () => setPasswordVisible(el.inpPassword.type === "password"));
    $("login-form").addEventListener("submit", submitLogin);
    for (const input of [el.inpEmail, el.inpConsole]) input.addEventListener("input", schedulePairingPrefill);

    el.btnView.addEventListener("click", () => {
      state.viewIdx = (state.viewIdx + 1) % state.views.length;
      renderWall();
      wantLive(state.tiles[0].cam, WALL_MAX_VIDEO_HEIGHT, LIVE_FOCUS_DELAY_MS);
    });
    el.btnReload.addEventListener("click", loadWall);
    el.btnAccount.addEventListener("click", openAccount);
    el.btnCloseOptions.addEventListener("click", () => focusGrid(state.focusIdx));
    el.toolbar.addEventListener("click", (e) => e.target === el.toolbar && focusGrid(state.focusIdx));
    el.btnCloseModal.addEventListener("click", closeAccount);
    el.btnLogout.addEventListener("click", async () => {
      await lunaCall("logout");
      state.modalOpen = false;
      el.accountModal.classList.add("hidden");
      showLogin();
      toast("Signed out");
    });

    $("btn-prev").addEventListener("click", () => stepSolo(-1));
    $("btn-next").addEventListener("click", () => stepSolo(1));
    $("btn-grid").addEventListener("click", showWall);
    el.liveLayer.addEventListener("click", () => state.screen === "wall" && openSolo(state.focusIdx));

    // Pointer mode: the Options button appears in the top right corner, and the single-camera bar on any movement.
    el.btnOptions.addEventListener("click", focusToolbar);
    document.addEventListener("mousemove", (e) => {
      const inCorner = e.clientX > window.innerWidth - OPTIONS_CORNER.width && e.clientY < OPTIONS_CORNER.height;
      el.btnOptions.classList.toggle("shown", inCorner);
      if (state.screen === "solo") showBar(el.soloBar, SOLO_BAR_MS);
    });
    document.addEventListener("cursorStateChange", (e) => {
      if (!(e.detail && e.detail.visibility)) el.btnOptions.classList.remove("shown");
    });
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("keyboardStateChange", (e) => {
      state.keyboardVisible = Boolean(e.detail && e.detail.visibility);
    });
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) return resume();
      // In the background: stop all camera traffic and let the service exit.
      stopSnapshots();
      wantLive(null);
      closeSession();
      stopPairing();
    });

    resume();
  }

  window.addEventListener("DOMContentLoaded", init);
})();
