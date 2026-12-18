/* Slope mod runtime.
 *
 * 1. Network shim: the Unity build phones home to id.net / y8.com for ads,
 *    autologin and leaderboards, and to Unity Analytics. Every XHR, fetch
 *    and injected <script> aimed at those hosts is failed locally before it
 *    leaves the browser. The game already handles "failed to load ads".
 *
 * 2. Stacked courses, built instantly. The game is a set of PlayMaker state
 *    machines, and Unity's SendMessage bridge can switch their states by
 *    name. The mod spawns N-1 hidden courses directly (ball and spawn point
 *    back to the origin, a start section, a few laps each), then triggers the
 *    game's own restart state for the live course. Nothing on that path
 *    despawns old blocks; only a game over's delayed "death complete" does.
 *    When the ball dies the mod waits half a second, despawns the blocks
 *    itself and rebuilds the stack in place, so there is no game-over screen
 *    and no waiting: this is the rapid-Enter glitch without the Enter.
 *
 * 3. Visual styles (Rainbow, Neon glow, Synthwave, CRT, ...) are post-
 *    processing passes over the finished frame, in TemplateData/shaders.js
 *    (loaded before this file). This file only exposes the ball's speed to
 *    it (SlopeMod.speed) and keeps its own draw-call counting hook.
 *
 * 4. HUD: fullscreen (F, whole page so the HUD stays), R restarts, T pauses, V cycles
 *    the style, session timer, Courses / Style / Music / Track controls,
 *    auto-hide while playing.
 *
 * 5. Track shaping (Curves / Turns): the course itself bends, built by
 *    rotating the spawn point; camera, forces and gravity follow (WASM heap).
 */
(function () {
    "use strict";
    // ---- game clock (installed before Unity loads): Unity reads time through performance.now() / Date.now(); while
    // the game is paused (T) both stand still, and afterwards they run on minus the paused time, so on resume the
    // game does not catch up on the seconds it was paused
    var clockPaused = false, clockPauseAt = 0, clockOffset = 0;
    var realPerfNow = performance.now.bind(performance), realDateNow = Date.now.bind(Date);
    performance.now = function () { return (clockPaused ? clockPauseAt : realPerfNow()) - clockOffset; };
    Date.now = function () { return realDateNow() - clockOffset - (clockPaused ? realPerfNow() - clockPauseAt : 0); };
    function freezeClock(on) {
        if (on && !clockPaused) { clockPauseAt = realPerfNow(); clockPaused = true; }
        else if (!on && clockPaused) { clockOffset += realPerfNow() - clockPauseAt; clockPaused = false; }
    }
    // ---- GPU choice (installed before Unity loads): ask the browser for the high-performance (discrete) GPU when the
    // game creates its WebGL context, so dual-GPU machines do not run the post passes on the integrated one
    function preferDiscreteGpu() {
        var proto = window.HTMLCanvasElement && HTMLCanvasElement.prototype, orig = proto && proto.getContext;
        if (!orig || orig.__slopeGpu) return;
        var wrapped = function (type, attrs) {
            if (/^(webgl2?|experimental-webgl)$/.test(type)) {
                var a = {}; if (attrs) for (var k in attrs) a[k] = attrs[k];
                if (!a.powerPreference) a.powerPreference = "high-performance";
                return orig.call(this, type, a);
            }
            return orig.apply(this, arguments);
        };
        wrapped.__slopeGpu = true;
        proto.getContext = wrapped;
    }
    try { preferDiscreteGpu(); } catch (e) { /* keep the browser default */ }

    // ======================================================================
    // Settings (localStorage, with safe fallbacks)
    // ======================================================================
    var KEY_STACK = "slope-mod.stack";
    var KEY_MUSIC = "slope-mod.music";
    var KEY_GRAVITY = "slope-mod.gravity";
    var STACK_MAX = 99;

    function lsGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
    function lsSet(k, v) { try { localStorage.setItem(k, String(v)); } catch (e) { /* storage blocked */ } }

    var stackTarget = (function () { var n = parseInt(lsGet(KEY_STACK), 10); return (n >= 1 && n <= STACK_MAX) ? n : 1; })();
    var TRACKS = [
        { id: "original", name: "Original" },
        { id: "aria", name: "Aria Math (Phonk Remix)", file: "TemplateData/music/aria-math-phonk-remix.mp3" },
        { id: "billie", name: "Mort Jackson \u2013 Billie Jean", file: "TemplateData/music/mort-jackson-billie-jean.mp3" },
        { id: "sax", name: "Epic Sax Gandalf", file: "TemplateData/music/epic-sax-gandalf.mp3" }
    ];
    var GRAVITY_MODES = ["off", "curves", "twists", "both"];
    var gravityMode = (function () { var m = lsGet(KEY_GRAVITY); return GRAVITY_MODES.indexOf(m) >= 0 ? m : "off"; })();
    var nextGravityMode = gravityMode;  // the setting applies when the next course starts
    var musicId = (function () { var id = lsGet(KEY_MUSIC); return TRACKS.some(function (t) { return t.id === id; }) ? id : "original"; })();

    function themeSetting(name) { var saved = lsGet("slope-mod." + name); return saved === null ? musicId === "billie" : saved === "true"; }
    var mortEnabled = musicId === "billie", julienEnabled = musicId === "billie";
    function setMort(on) { mortEnabled = !!on; lsSet("slope-mod.mort", mortEnabled); var el = document.getElementById("hud-mort"); if (el) el.checked = mortEnabled; syncBuilding(); }
    function setJulien(on) { julienEnabled = !!on; lsSet("slope-mod.julien", julienEnabled); var el = document.getElementById("hud-julien"); if (el) el.checked = julienEnabled; }

    // ======================================================================
    // 1. Network shim
    // ======================================================================
    var BLOCKED = [/(^|\.)id\.net$/i, /(^|\.)y8\.com$/i, /(^|\.)doubleclick\.net$/i,
                   /(^|\.)googlesyndication\.com$/i, /(^|\.)google-analytics\.com$/i,
                   /(^|\.)unity3d\.com$/i];

    function hostOf(url) {
        try { return new URL(String(url), location.href).hostname; } catch (e) { return ""; }
    }
    function isBlocked(url) {
        var h = hostOf(url);
        for (var i = 0; i < BLOCKED.length; i++) if (BLOCKED[i].test(h)) return true;
        return false;
    }

    var blockedCount = 0;
    function noteBlocked(kind, url) {
        blockedCount++;
        if (window.console && console.debug) console.debug("[slope-mod] blocked " + kind + " " + url);
    }

    var xhrOpen = XMLHttpRequest.prototype.open;
    var xhrSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (method, url) {
        this.__slopeBlocked = isBlocked(url);
        if (this.__slopeBlocked) noteBlocked("xhr", url);
        return xhrOpen.apply(this, arguments);
    };
    XMLHttpRequest.prototype.send = function () {
        if (this.__slopeBlocked) {
            var xhr = this;
            // Behave like a network failure, asynchronously, so Unity's
            // UnityWebRequest sees isNetworkError and moves on.
            setTimeout(function () {
                try { xhr.abort(); } catch (e) { /* ignore */ }
                if (typeof xhr.onerror === "function") xhr.onerror(new ProgressEvent("error"));
                else xhr.dispatchEvent(new ProgressEvent("error"));
            }, 0);
            return;
        }
        return xhrSend.apply(this, arguments);
    };

    if (window.fetch) {
        var origFetch = window.fetch;
        window.fetch = function (input) {
            var url = (input && input.url) || input;
            if (isBlocked(url)) {
                noteBlocked("fetch", url);
                return Promise.reject(new TypeError("Blocked by slope-mod: " + url));
            }
            return origFetch.apply(this, arguments);
        };
    }

    var srcDesc = Object.getOwnPropertyDescriptor(HTMLScriptElement.prototype, "src");
    if (srcDesc && srcDesc.set) {
        Object.defineProperty(HTMLScriptElement.prototype, "src", {
            configurable: true,
            enumerable: srcDesc.enumerable,
            get: srcDesc.get,
            set: function (v) {
                if (isBlocked(v)) { noteBlocked("script", v); return; }
                srcDesc.set.call(this, v);
            }
        });
    }
    var origSetAttr = Element.prototype.setAttribute;
    Element.prototype.setAttribute = function (name, value) {
        if (this instanceof HTMLScriptElement && String(name).toLowerCase() === "src" && isBlocked(value)) {
            noteBlocked("script", value);
            return;
        }
        return origSetAttr.apply(this, arguments);
    };

    // ======================================================================
    // WebGL hook: draw-call counts for the stacker. (The visual styles live in
    // shaders.js, which captured the raw entry points before this wrapper, so
    // its own passes are not counted here.)
    // ======================================================================
    // Draw-call fingerprint of this build: a 5190-index draw is the city
    // skyline, which the game spawns once per restart (one second in) and
    // which lives in the same pool as the blocks, so it is a reliable sign
    // that the world has been cleared (count drops to 0) or is in a run.
    var COURSE_BATCH = 5190;

    var frameDraws = [];          // index counts of draws in the frame being rendered
    var gameReadyAt = 0, sceneSeen = false;   // loading finished / first full scene frame drawn (SlopeMod.loaded)

    // Keep the original title and Play controls; hide the legacy account,
    // download, feedback and score controls in the compiled title menu.
    var titleMenu = false, titleDraws = [], titleStart = -1, titlePlayLabel = -1;
    var TITLE_UI_SIGS = [
        [30, 54, 54, 48, 6, 30, 54, 30, 54, 24, 54, 42, 54, 66, 54, 48],
        [30, 54, 48, 6, 54, 30, 54, 30, 54, 24, 54, 42, 54, 66, 54, 48]  // narrow portrait layout
    ];
    var TITLE_PLAY_LABEL = 9;  // Play box and label are draws 8 and 9 of this sequence.
    var overMenu = false, frameUi = [], uiOrd = 0, OVER_UI_SIG = [54, 6, 54, 66, 54, 30, 54, 24];
    function isOverMenu(ui) {
        if (gameRunning || ui.length < OVER_UI_SIG.length) return false;
        for (var i = 0; i < OVER_UI_SIG.length; i++) if (ui[i] !== OVER_UI_SIG[i]) return false;
        return true;
    }
    function hookContext(P) {
        var origDE = P.drawElements, origDA = P.drawArrays;
        var origDEI = P.drawElementsInstanced, origDAI = P.drawArraysInstanced;
        P.drawElements = function (mode, count, type, offset) {
            frameDraws.push(count);
            if (count === COURSE_BATCH && sideWorld() && !titleMenu && !overMenu) return;
            var draw = titleDraws.length;
            if (!gameRunning && draw < 40) titleDraws.push(count + "@" + offset);
            if (count < 300) {
                var ord = uiOrd++;
                frameUi.push(count);
                if (overMenu && (ord === 2 || ord === 3 || ord >= 8)) return;
            }
            if (titleMenu && !(draw === titleStart && count === 30) &&
                !(titlePlayLabel > 0 && (draw === titlePlayLabel - 1 || draw === titlePlayLabel))) return;
            return origDE.apply(this, arguments);
        };
        P.drawArrays = function (mode, first, count) { frameDraws.push(count); return origDA.apply(this, arguments); };
        if (origDEI) P.drawElementsInstanced = function (mode, count) { frameDraws.push(count); return origDEI.apply(this, arguments); };
        if (origDAI) P.drawArraysInstanced = function (mode, first, count) { frameDraws.push(count); return origDAI.apply(this, arguments); };
    }
    if (window.WebGLRenderingContext) hookContext(WebGLRenderingContext.prototype);
    if (window.WebGL2RenderingContext) hookContext(WebGL2RenderingContext.prototype);

    ["pointerdown", "pointerup", "mousedown", "mouseup", "click", "dblclick", "auxclick"].forEach(function (type) {
        window.addEventListener(type, function (event) {
            var el = event.target;
            if ((!titleMenu && !overMenu) || !el || el.tagName !== "CANVAS") return;
            var r = el.getBoundingClientRect(), x = (event.clientX - r.left) / r.width;
            var yPx = event.clientY - r.top, y = yPx / r.height;
            // Unity anchors the Play box to 25% of the menu height, then adds
            // a fixed pixel offset. A fixed percentage gate clipped the lower
            // half on desktop and blocked the whole button in wide viewports.
            var playTop = r.height * .25 + 125;
            var kept = titleMenu ? x >= .32 && x <= .68 && yPx >= playTop - 2 && yPx <= playTop + 76 :
                ((x <= .24 || (x >= .31 && x <= .69)) && y >= .86) || (x >= .78 && y <= .10);
            // Let pointer events reach the touch-to-mouse tap handler. Blocking
            // pointerdown also cancels compatibility mousedown on real mice.
            if (!kept || (titleMenu && type.indexOf("pointer") !== 0 && (bootPlayAt || bootPlayBlocked()))) {
                if (kept && type === "mousedown" && event.button === 0) queueBootPlay();
                event.preventDefault(); event.stopImmediatePropagation();
            }
        }, true);
    });
    window.addEventListener("keydown", function (e) {
        if (!titleMenu || !(bootPlayAt || bootPlayBlocked()) || e.key !== "Enter" || (e.target.closest && e.target.closest("#hud"))) return;
        e.preventDefault(); e.stopImmediatePropagation();
        if (!e.repeat) queueBootPlay();
    }, true);
    var openWindow = window.open;
    window.open = function (url) {
        if (typeof url === "string" && isBlocked(url)) { noteBlocked("window", url); return null; }
        return openWindow.apply(this, arguments);
    };

    // ======================================================================
    // Audio hook: the run's music track (a ~24 s buffer) is stopped at the
    // instant the ball dies, for falls and crashes alike, and restarted on
    // every restart. That is the earliest death signal there is. The same
    // hook swaps the music: with a custom track selected the game's own
    // track is never started and an <audio> element plays instead, paused
    // and resumed exactly when the game would stop and start its track.
    // ======================================================================
    var MUSIC_MIN_SECONDS = 10;
    var musicStopped = false, musicStarted = false;   // flags for the frame being examined
    var musicNode = null;          // the currently audible (or suppressed) source
    var musicRoot = null;          // the source Unity owns and will stop on death
    var audioEl = null;            // custom track player
    var absStart = null, absStop = null;

    function isCustomMusic() { return musicId !== "original"; }
    function trackById(id) { for (var i = 0; i < TRACKS.length; i++) if (TRACKS[i].id === id) return TRACKS[i]; return TRACKS[0]; }
    function ensureAudio() {
        if (audioEl) return audioEl;
        audioEl = new Audio();
        audioEl.loop = true; audioEl.preload = "auto"; audioEl.volume = 0.8;
        return audioEl;
    }
    function playCustom() {
        var t = trackById(musicId); if (!t.file) return;
        var el = ensureAudio();
        var src = new URL(t.file, location.href).href;
        if (el.src !== src) { el.src = src; }
        var p = el.play(); if (p && p.catch) p.catch(function () { /* autoplay blocked until a gesture; the next restart retries */ });
    }
    function musicPlayedOut(node) {
        if (node.__slopeEnded) return true;
        if (node.loop || node.__slopeT0 === undefined || !node.context) return false;
        var rate = node.playbackRate && node.playbackRate.value > 0 ? node.playbackRate.value : 1;
        return (node.__slopeOffset || 0) + (node.context.currentTime - node.__slopeT0) * rate >= node.__slopeDur - 0.1;
    }
    function pauseCustom() { if (audioEl && !audioEl.paused) audioEl.pause(); }
    function musicNodeElapsed(node) {
        if (!node || node.__slopeStartedAt === undefined) return node && node.__slopeOffset || 0;
        return (node.__slopeOffset || 0) + (node.context.currentTime - node.__slopeStartedAt);
    }

    if (window.AudioBufferSourceNode) {
        absStart = AudioBufferSourceNode.prototype.start; absStop = AudioBufferSourceNode.prototype.stop;
        AudioBufferSourceNode.prototype.start = function (when, offset) {
            if (this.context) gameAudioCtx = this.context;
            this.__slopeDur = this.buffer ? this.buffer.duration : 0;
            if (this.__slopeDur < MUSIC_MIN_SECONDS) return absStart.apply(this, arguments);
            musicStarted = true;
            musicRoot = musicNode = this;
            this.__slopeDead = false;
            this.__slopeOffset = offset || 0;
            this.__slopeT0 = this.context.currentTime;
            if (isCustomMusic()) {
                this.__slopeSuppressed = true;              // the game's track stays silent
                playCustom();
                return;
            }
            this.__slopeStartedAt = this.context.currentTime;
            var self = this; this.addEventListener("ended", function () { self.__slopeEnded = true; });
            return absStart.apply(this, arguments);
        };
        AudioBufferSourceNode.prototype.stop = function () {
            if (this.__slopeDur >= MUSIC_MIN_SECONDS && this === musicRoot && musicPlayedOut(this)) {
                // A non-looping track that has played to its end and is then stopped (or its pooled object despawned)
                // is not a death: on a slow first lap this used to land just before the first speed-up and restart the run.
                note("music track ended by itself (not a death)");
                this.__slopeDead = true;
            } else if (this.__slopeDur >= MUSIC_MIN_SECONDS && this === musicRoot) {
                musicStopped = true;
                pauseCustom();
                this.__slopeDead = true;
                if (musicNode && musicNode !== this) {
                    // Switching back to Original creates a source Unity does not know about.
                    // Its lifetime must still follow the source Unity stops.
                    if (!musicNode.__slopeDead && !musicNode.__slopeSuppressed) absStop.apply(musicNode, arguments);
                    musicNode.__slopeDead = true;
                }
            }
            if (this.__slopeSuppressed) return;            // never started, or already stopped for a music switch
            return absStop.apply(this, arguments);
        };
    }

    function setMusic(id) {
        var t = trackById(id); id = t.id;
        if (id === musicId) return;
        var was = musicId; musicId = id; lsSet(KEY_MUSIC, id);
        setMort(id === "billie"); setJulien(id === "billie");   // the Mort and King Julien themes follow the Mort Jackson track
        var node = musicNode;
        if (!node || node.__slopeDead) return;             // changing the selection after death must stay silent
        if (was === "original" && isCustomMusic()) {
            // original playing -> silence it, keep its position, start the custom track
            node.__slopeOffset = musicNodeElapsed(node); node.__slopeStartedAt = undefined;
            try { absStop.call(node); } catch (e) { /* already stopped */ }
            node.__slopeSuppressed = true;
            playCustom();
        } else if (isCustomMusic()) {
            playCustom();                                   // custom -> another custom
        } else if (node.__slopeSuppressed && !node.__slopeDead) {
            // custom -> original: start the game's node where it would have been
            pauseCustom();
            var off = (node.__slopeOffset || 0) % (node.__slopeDur || 1);
            try {
                // a stopped node cannot be restarted: build a fresh one on the same route
                var ctx = node.context, fresh = ctx.createBufferSource();
                fresh.buffer = node.buffer; fresh.loop = node.loop; fresh.loopStart = node.loopStart; fresh.loopEnd = node.loopEnd;
                fresh.__slopeDur = node.__slopeDur; fresh.__slopeOffset = off; fresh.__slopeStartedAt = ctx.currentTime;
                fresh.connect(node.__slopeDest || ctx.destination);
                absStart.call(fresh, 0, off);
                node.__slopeDead = true; musicNode = fresh;
            } catch (e) { /* no route known: resumes at the next restart */ }
        }
    }
    if (window.AudioNode) {
        var nodeConnect = AudioNode.prototype.connect;
        AudioNode.prototype.connect = function (dest) {
            if (this instanceof AudioBufferSourceNode) this.__slopeDest = dest;
            return nodeConnect.apply(this, arguments);
        };
    }

    // ======================================================================
    // 2. Stacked courses: instant builder, instant restart (death or R)
    // ======================================================================
    // Hidden courses are spawned directly: Sphere "Restart Game" puts the
    // ball and the spawn point back at the origin, t_Spawner "spawn go tunnel
    // run" drops a start section there, and each "Check score" generates one
    // lap (the spawner's own per-speed-up path, so laps go easy -> medium ->
    // hard like a real run). Only the last course goes through the normal
    // EventManager "resetGame" restart, so the game's own state is clean;
    // "start game" is forced right after it (it wakes the ball and restores
    // the time scale). Sphere "Restart Game" also resets the spawn point, so
    // it is sent only right before a start section (never during laps, or
    // the laps would land inside the start tunnel) and once more just before
    // the final reset, so the live run begins with the ball at the top of the
    // drop whatever the build took.
    //
    // Clearing the world: t_Spawner "DestroyBlocksPool" despawns every block
    // but also sets the time scale to 0, and the despawn only executes once
    // time runs again, so "start game" is forced in the same frame and the
    // build starts two frames later on an empty world.
    //
    // Death: the game queues a "death complete" broadcast 3 s after a death
    // (that is what despawns the course and freezes time at the game-over
    // screen). A restart issued before it lands defuses it, so the mod does
    // a plain restart half a second after the death, then clears, rebuilds
    // and restarts again a few frames later. No game-over screen, no Enter.
    var LAPS_PER_COURSE = 8;       // laps pre-generated on every hidden course
    var FINAL_SETTLE = 8;          // frames between the last lift and the final reset (lets its delayed destroySelf land first)
    var START_AFTER = 2;           // frames after a reset to force "start game"
    var RESET_TIMEOUT = 45;        // frames to wait for the final reset's music restart before one retry
    var DEATH_BEAT = 30;           // frames to show the death before the instant restart
    var DEFUSE_FRAMES = 10;        // frames between the defusing restart and the clear
    var CLEAR_FRAMES = 2;          // frames for the despawn to execute before building
    var RESTART_GRACE = 15;        // a restart also stops the previous track a frame or two later
    var SPAWNER = "t_Spawner", EVENT_MANAGER = "EventManager", SPHERE = "Sphere";

    var lastCourseCount = 0;      // skyline draws in the last frame (diagnostics)
    var builds = 0, resetsSent = 0, deaths = 0, restarts = 0, stuckRestarts = 0;
    var lastRestart = -1000, lastRestartAt = 0, gameRunning = false;
    var frameNo = 0, debugLog = [];   // debugLog: last 40 decisions, for diagnostics
    var lastLoopT = 0, worstGap = 0, worstGapFrame = 0, bigGaps = [], lastDraws = [];
    var perf = { fps: 0, frameMs: 0, worstMs: 0 }, perfWin = { n: 0, sum: 0, max: 0, t0: 0 };   // last completed 1 s window of frame intervals (SlopeMod.stats().fps)   // diagnostics: main-thread stalls between frames, last frame's draw list
    function note(ev) { debugLog.push(frameNo + ':' + ev); if (debugLog.length > 40) debugLog.shift(); }

    // build: null | { phase: "course" | "laps" | "settle" | "final", hidden, hiddenTarget, laps, since, started, tries, lastLift, startSent }
    var build = null;
    // restart: null | { phase: "beat" | "defuse" | "clear", since }
    var restartSeq = null;
    var nether = false, overworld = false, worldCarry = null, resetWorldScore = false, netherFlight = null, portalArrival = null;
    function sideWorld() { return nether || overworld; }
    // The skyline chunks translate by (x, -2190, 2190). Their base is therefore
    // constant in y+z, independent of chunk/spawn position. These are the lower
    // bounds of the transformed meshes (see sharedassets0), with room for the ball.
    var CITY_BASE = -3175, FIGURE_BASE = -145;
    var netherFallSent = false, sawCity = false, lastNetherDepth = null;
    function setNether(on) {
        nether = on; overworld = false; portalArrival = null;
        writeFloatVar("ModNoTowers", on ? 1 : 0);
        if (window.SlopeRamps) SlopeRamps.reset();
        document.documentElement.classList.toggle("slope-nether", on);
        if (!on) { worldCarry = null; resetWorldScore = true; netherFlight = null; }
    }
    function enterNether() {
        if (sideWorld() || restartSeq || build) return;
        worldCarry = readTrackCounter("Score");
        netherFlight = { at: performance.now(), readyAt: null, from: ballPos.slice(), pov: ballPov };
        setNether(true);
        gravityMode = "off";
        if (gravWritten) writeGravity(0, G0, 0);
        requestRestart(false, true);
        note("fall -> Nether, score " + worldCarry + ", below skyline y+z=" + (ballPos[1] + ballPos[2]).toFixed(0));
    }
    function enterOverworld() {
        var carry = readTrackCounter("Score");
        setNether(false);
        overworld = true; worldCarry = carry; resetWorldScore = false;
        portalArrival = { readyAt: null };
        requestRestart(false, true);
        note("Nether portal -> Overworld, score " + carry);
    }
    function portalBlend() {
        if (!portalArrival) return 1;
        if (portalArrival.readyAt === null) return 0;
        var blend = Math.min(1, (performance.now() - portalArrival.readyAt) / 480);
        if (blend === 1) portalArrival = null;
        return blend;
    }
    function fallPhase() {
        if (!netherFlight) return null;
        var t = performance.now(), f = netherFlight;
        var blend = f.readyAt === null ? 0 : Math.min(1, (t - f.readyAt) / 590);
        if (blend >= 1) { netherFlight = null; return null; }
        return { elapsed: (t - f.at) / 1000, blend: blend, pov: f.pov, from: f.from };
    }
    function stepDeepFall(now) {
        if (!ballPos || !track) return false;
        if (sideWorld()) {
            // The native kill box still catches normal falls. The backstop must
            // measure below the local road, not below a fixed altitude: the
            // native road can sink farther every time a new section joins.
            var below = window.SlopeNether ? SlopeNether.trackDepth(ballPos) : null;
            if (below !== null && below < -100 && lastNetherDepth !== null && below < lastNetherDepth - .01 && !netherFallSent) {
                netherFallSent = true; setState("t_fallOutZone", "entered");
            }
            lastNetherDepth = below;
            return false;
        }
        var depth = ballPos[1] + ballPos[2], base = sawCity ? CITY_BASE : FIGURE_BASE;
        var ground = window.SlopeTrackGround;
        // The skyline bounds determine when the transition can be drawn, not
        // whether the player fell. Below them, require sustained descent and
        // no supporting road. Collect straight-track colliders only near the
        // threshold; rolled tracks already sample them for steering.
        if (ground && gravityMode === "off") {
            if (!ground.active() && depth < base + 120) ground.reset(true);
            else if (ground.active() && depth > base + 160) ground.reset(false);
        }
        if (depth > base + 120) { track.descent.length = 0; return false; }
        var recent = track.descent, last = recent[recent.length - 1];
        if (last && now - last[0] > 200) recent.length = 0;
        recent.push([now, depth]);
        while (recent.length > 1 && now - recent[1][0] >= 240) recent.shift();
        var elapsed = now - recent[0][0];
        if (depth >= base || elapsed < 160 || recent[0][1] - depth <= elapsed * .025 || !last || depth >= last[1]) return false;
        var up = gravityMode === "off" ? N0 : frameAxes(sectionRollAt(vdot(ballPos, FWD0))).n;
        if (ground && ground.at(ballPos, up)) return false;
        enterNether();
        return true;
    }
    function consumeFallSignal() {
        var u = heapU32(), objs = H.vars.ModFallSignal, triggered = false;
        if (!u || !varKlass.int || !objs) return false;
        for (var i = 0; i < objs.length; i++) {
            var a = objs[i], at = (a + 24) >> 2;
            if (u[a >> 2] === varKlass.int && u[at] === 1) { triggered = true; u[at] = 0; }
        }
        return triggered;
    }

    function setState(obj, state) {
        if (!game || typeof game.SendMessage !== "function") return false;
        try { game.SendMessage(obj, "SetState", state); return true; } catch (e) { note("SendMessage failed: " + e); return false; }
    }
    function plainRestart() { setState(EVENT_MANAGER, "resetGame"); }
    function clearWorld() { setState(SPAWNER, "DestroyBlocksPool"); setState(EVENT_MANAGER, "start game"); }
    function liftBall() { setState(SPHERE, "Restart Game"); build.lastLift = frameNo; }
    // Hidden stacks are straight and cut through a rolled lane, trapping the ball.
    // Keep the player's chosen count for straight runs.
    function stackWanted(mode) { return !sideWorld() && (mode || gravityMode) === "off" ? stackTarget : 1; }
    function refreshStackNote() {
        if (!stackInput) return;
        var disabledForRoll = nextGravityMode !== "off";
        stackInput.classList.toggle("muted", disabledForRoll); stackInput.classList.remove("warn");
        stackInput.title = disabledForRoll ? "Rolled tracks use one course. Your count still applies on Straight." : "Type a number: 1 = normal game";
    }
    function startBuild(existing) {
        // `existing` courses are already in the world with their start section
        // at the origin (1 right after a restart, 0 after a clear); they become
        // hidden layers under the ones built here
        build = { phase: existing > 0 ? "laps" : "course", hidden: existing, hiddenTarget: Math.max(stackWanted(nextGravityMode) - 1, 0),
                  laps: 0, since: frameNo, started: frameNo, tries: 0, lastLift: -1000, startSent: false };
        if (build.hidden >= build.hiddenTarget) build.phase = "settle";
        builds++; note("building " + stackWanted() + " courses from " + existing);
    }
    function sendFinalReset() {
        resetsSent++; build.tries++;
        setState(EVENT_MANAGER, "resetGame");
        build.phase = "final"; build.since = frameNo; build.startSent = false;
    }
    function finishBuild(how) {
        note("stack of " + (build.hidden + 1) + " " + how + " in " + (frameNo - build.started) + " frames");
        build = null;
        if (sideWorld()) {
            if (worldCarry !== null) {
                writeScore(worldCarry, false);
                worldCarry = null;
            }
            if (netherFlight) netherFlight.readyAt = performance.now();
            if (portalArrival) portalArrival.readyAt = performance.now();
        }
    }
    function stepBuild(restarted) {
        if (build.phase === "course") {
            liftBall();                                   // ball to the top, SpawnPos -> origin
            setState(SPAWNER, "spawn go tunnel run");     // start section there
            build.hidden++; build.laps = 0; build.phase = "laps";
        } else if (build.phase === "laps") {
            if (build.laps < LAPS_PER_COURSE) { setState(SPAWNER, "Check score"); build.laps++; }
            else if (build.hidden < build.hiddenTarget) build.phase = "course";
            else { build.phase = "settle"; build.since = frameNo; }
        } else if (build.phase === "settle") {
            if (build.lastLift < 0) liftBall();
            if (frameNo - build.lastLift >= FINAL_SETTLE) { build.tries = 0; sendFinalReset(); }
        } else {                                          // final
            if (!build.startSent && frameNo - build.since >= START_AFTER) { setState(EVENT_MANAGER, "start game"); build.startSent = true; }
            if (restarted) finishBuild("complete");
            else if (frameNo - build.since > RESET_TIMEOUT) {
                if (build.tries < 2) { note("final reset not confirmed, one retry"); sendFinalReset(); }
                else finishBuild("unconfirmed");
            }
        }
    }
    function stepRestart() {
        var r = restartSeq;
        if (r.phase === "beat") {
            if (frameNo - r.since >= DEATH_BEAT) { plainRestart(); r.phase = "defuse"; r.since = frameNo; r.startSent = false; }
        } else if (r.phase === "defuse") {
            if (!r.startSent && frameNo - r.since >= START_AFTER) { setState(EVENT_MANAGER, "start game"); r.startSent = true; }
            if (frameNo - r.since >= DEFUSE_FRAMES) { clearWorld(); r.phase = "clear"; r.since = frameNo; }
        } else if (frameNo - r.since >= CLEAR_FRAMES) {   // clear
            restartSeq = null;
            startBuild(0);
        }
    }
    function requestRestart(withBeat, keepWorld) {
        if (restartSeq) return;
        if (sideWorld() && !keepWorld) setNether(false);
        if (titleMenu && bootPlayBlocked()) { queueBootPlay(); return; }
        build = null; restarts++;
        restartSeq = withBeat ? { phase: "beat", since: frameNo } : { phase: "defuse", since: frameNo - DEFUSE_FRAMES, startSent: true };
        if (!keepWorld) note(withBeat ? "death -> instant restart" : "R -> restart");
    }

    // A ball that cannot move forward never dies: wedged between two stacked courses at a section drop (the ball sits
    // alive in the gap, steering still slides it sideways), or in a kink of a rolled lane. In the modded modes (a
    // stack, or a track mode) such a run is restarted like a death; in a plain game the ball is left alone.
    var stuck = { pos: null, since: 0, lastTick: 0, sRef: 0, sSince: 0 };
    var STUCK_SECONDS = 1.5, STUCK_GRACE_MS = 4000, STUCK_MAX_GAP_MS = 500;
    var CREEP_SECONDS = 2, CREEP_UNITS = 10;   // a ball that advances less than this along the course in this time is creeping in a wedge (a rolled lane against a hidden straight one)
    function stepStuckWatch() {
        var now = performance.now(), gap = now - stuck.lastTick; stuck.lastTick = now;
        // Startup waits are measured in seconds, independent of display refresh rate.
        // A suspended tab or delayed frame is not evidence that physics is stuck:
        // Unity has not had a chance to advance the ball when this callback runs.
        if (!gameRunning || build || restartSeq || (gravityMode !== "off" && !rollTrackReady()) || now - lastRestartAt < STUCK_GRACE_MS || document.hidden || gap > STUCK_MAX_GAP_MS || (stackWanted() <= 1 && gravityMode === "off")) { stuck.pos = null; return; }
        trackBall(); var p = ballPos; if (!p) return;
        var sNow = vdot(p, FWD0);
        // A ball in free fall needs the fall handler, not the low-progress restart.
        if (track && track.fallSince) { stuck.pos = null; return; }
        if (!stuck.pos) { stuck.pos = p.slice(); stuck.since = now; stuck.sRef = sNow; stuck.sSince = now; return; }
        if (Math.abs(p[1] - stuck.pos[1]) > 0.05 || Math.abs(p[2] - stuck.pos[2]) > 0.05) { stuck.pos = p.slice(); stuck.since = now; }   // any forward or vertical movement resets; sideways alone does not
        if (sNow - stuck.sRef > CREEP_UNITS) { stuck.sRef = sNow; stuck.sSince = now; }
        var why = now - stuck.since > STUCK_SECONDS * 1000 ? "stuck for " + STUCK_SECONDS + " s" : now - stuck.sSince > CREEP_SECONDS * 1000 ? "creeping (under " + (CREEP_UNITS / CREEP_SECONDS) + " u/s)" : null;
        if (why) { stuckRestarts++; note("ball " + why + " at s=" + sNow.toFixed(0) + ", restarting"); stuck.pos = null; requestRestart(false); }
    }
    function examineFrame(draws) {
        var c = 0;
        for (var i = 0; i < draws.length; i++) if (draws[i] === COURSE_BATCH) c++;
        lastCourseCount = c;
        if (c && !sideWorld()) sawCity = true;
        var wasRunning = gameRunning;
        var restarted = musicStarted;
        if (restarted) {
            if (sideWorld() && !restartSeq && !build && !wasRunning) setNether(false);
            lastRestart = frameNo; lastRestartAt = performance.now(); gameRunning = true; resetTrackRun();
            netherFallSent = false; lastNetherDepth = null;
            if (window.SlopeNether) SlopeNether.reset();
            if (!sideWorld()) {
                sawCity = !buildingWritten || buildingWritten === (buildingPtr && buildingPtr.original);
                setState("t_fallOutZone", "do nothing");
            } else {
                parkKillZone(false);
                setState("t_fallOutZone", "listener");
            }
            if (resetWorldScore && !restartSeq) { writeScore(0, false); resetWorldScore = false; }
        }
        var died = musicStopped && !musicStarted && frameNo - lastRestart > RESTART_GRACE;
        if (died) gameRunning = false;                 // (the skyline draw count is not used here: the camera may simply be looking away)
        musicStopped = musicStarted = false;

        consumeFallSignal();   // game-over still uses the native event; it never starts the Nether
        if (restartSeq) {
            stepRestart();
        } else if (build) {
            stepBuild(restarted);
        } else if (restarted && !wasRunning) {          // Enter at the menu / game over, not a late reset confirmation
            if (stackWanted() > 1) startBuild(1);
        } else if (died) {
            deaths++;
            if (gravityMode !== "off") setState(SPAWNER, "Offset Buildings to Match Spawner");   // park a run that is still spawning block by block before the game's death flow interrupts it
            if (stackWanted() > 1) requestRestart(true);  // instant restart with the stack rebuilt
        }
        stepStuckWatch();
    }

    // Background pillars use the Mort toggle, otherwise follow the music. Skyline chunks use
    // ModBuilding (tools/patch_buildings.py): original pillars, Aria zombies, Mort models or Gandalf cards (tools/patch_gandalf.py).
    // Changes apply to new chunks, or the whole crowd after restarting.
    var buildingPtr = null, buildingWritten = 0;
    function syncBuilding() {
        if (!H.vars.ModBuilding) return;
        if (!buildingPtr) {
            var p0 = readGoVar("ModBuildingFlat"), pz = readGoVar("ModBuildingZombie"), pm = readGoVar("ModBuildingMort"), pg = H.vars.ModBuildingGandalf ? readGoVar("ModBuildingGandalf") : 0;
            if (!(p0 && pz && pm && readGoVar("ModBuilding") === p0)) return;   // not discovered yet, or not the layout we expect
            buildingPtr = { original: p0, aria: pz, billie: pm, sax: pg || p0 }; note("building prefabs: flat " + p0 + " zombie " + pz + " mort " + pm + " gandalf " + pg);
        }
        var want = sideWorld() ? buildingPtr.original : mortEnabled ? buildingPtr.billie : musicId === "aria" ? buildingPtr.aria : musicId === "sax" ? buildingPtr.sax : buildingPtr.original;
        if (want !== buildingWritten) { writeGoVar("ModBuilding", want); buildingWritten = want; }
    }
    // ---- pause (T): freezes Unity's main loop (Emscripten Module.pauseMainLoop), suspends the game's WebAudio
    // context and the custom track, and holds every mod sequencer and watchdog so nothing counts frames meanwhile
    var paused = false, pauseOverlay = null, pauseResumeAudio = false, gameAudioCtx = null;
    function setPaused(on, alreadyFrozen) {
        var M = game && game.Module; on = !!on;
        if (on && freecam) setFreecam(false);
        if (on === paused || !M || typeof M.pauseMainLoop !== "function") return;
        paused = on;
        if (on) {
            if (!alreadyFrozen) {
                freezeClock(true);
                if (gameAudioCtx && gameAudioCtx.state === "running") gameAudioCtx.suspend();
                pauseResumeAudio = !!(audioEl && !audioEl.paused); if (pauseResumeAudio) audioEl.pause();
            }
            M.pauseMainLoop();
            if (autoKey) { keyEvent("keyup", autoKey, autoKey === "ArrowLeft" ? 37 : 39); autoKey = null; }
        } else {
            if (gameAudioCtx && gameAudioCtx.state === "suspended") gameAudioCtx.resume();
            if (pauseResumeAudio && audioEl) { var pr = audioEl.play(); if (pr && pr.catch) pr.catch(function () {}); }
            lastLoopT = 0; lastFrameT = 0;                               // no giant frame gap after the pause
            freezeClock(false);
            M.resumeMainLoop();
        }
        if (!pauseOverlay) {
            pauseOverlay = document.createElement("div"); pauseOverlay.className = "pause-overlay";
            pauseOverlay.innerHTML = '<div class="pause-title">PAUSED</div><div class="pause-hint">press T to resume</div>';
            document.body.appendChild(pauseOverlay);
        }
        pauseOverlay.classList.toggle("on", on);
        note(on ? "paused" : "resumed");
    }
    // ---- freecam (type "freecam" during a run): the camera detaches from the mod's follow logic while Unity keeps
    // rendering. T toggles the ball's motion. On exit, preserve the ball's current running or frozen state.
    var freecam = false, freecamCam = null, FREECAM_WORD = "freecam", fcTyped = "", fcLastT = 0, fcFsBefore = false;
    function readCameraPose() {
        var f = heap32(), o = H.vars && H.vars.ModCameraOffset, q = H.vars && H.vars.ModQCamera;
        if (cameraFollowing && f && o && o.length && q && q.length) {
            var a = (o[0] + 24) >> 2, b = (q[0] + 24) >> 2;
            var off = [f[a], f[a + 1], f[a + 2]], rot = [f[b], f[b + 1], f[b + 2], f[b + 3]];
            if (off.concat(rot).every(isFinite)) return { offset: off, rotation: rot };
        }
        return { offset: CAMERA_OFFSET.slice(), rotation: CAMERA_ROTATION.slice() };
    }
    function holdFreecam() {
        var f = heap32(), objs = H.vars && H.vars.ModCameraOffset; if (!f || !freecamCam || !objs || !objs.length) return;
        moveFreecam();
        var o = freecamWorldOffset();
        objs.forEach(function (a) { var i = (a + 24) >> 2; f[i] = o[0]; f[i + 1] = o[1]; f[i + 2] = o[2]; });
        writeQuatVar("ModQCamera", freecamCam.rotation);
        if (!cameraFollowing || fsmFloat("ModCameraTick") < 0.5) setState("CameraDummy/Main Camera", "Mod follow roll");
        writeFloatVar("ModCameraTick", 0); cameraFollowing = true;
    }
    // freecam stays put in the world: Unity places the camera at ball + offset, so the offset written each frame is
    // the freecam's offset from where the ball was on entry (its anchor) minus how far the ball has since moved.
    // This runs before Unity's update, so the ball's next position is predicted from its last per-frame step.
    function freecamBallRaw() {
        var f = heap32();
        if (f && H.ball >= 0) { var p = [f[H.ball], f[H.ball + 1], f[H.ball + 2]]; if (p.every(isFinite) && Math.abs(p[0]) < 1e5) return p; }
        return ballPos ? ballPos.slice() : null;
    }
    function freecamWorldOffset() {
        var p = freecamBallRaw(), c = freecamCam; if (!p) return c.offset;
        if (!c.anchor) { c.anchor = p; c.prevBall = p; }
        var step = c.prevBall ? [p[0] - c.prevBall[0], p[1] - c.prevBall[1], p[2] - c.prevBall[2]] : [0, 0, 0];
        if (fcFrozen || vlen(step) > 15) step = [0, 0, 0];
        c.prevBall = p;
        return [c.offset[0] + c.anchor[0] - p[0] - step[0], c.offset[1] + c.anchor[1] - p[1] - step[1], c.offset[2] + c.anchor[2] - p[2] - step[2]];
    }
    // Freecam starts with the ball's existing pause state. T freezes and unfreezes the ball (game clock + audio)
    // without the pause screen, while the camera stays free.
    var fcFrozen = false;
    function setFreecamFrozen(on) {
        on = !!on; if (on === fcFrozen) return fcFrozen;
        fcFrozen = on;
        if (on) {
            freezeClock(true);
            if (gameAudioCtx && gameAudioCtx.state === "running") gameAudioCtx.suspend();
            pauseResumeAudio = !!(audioEl && !audioEl.paused); if (pauseResumeAudio) audioEl.pause();
            if (autoKey) { keyEvent("keyup", autoKey, autoKey === "ArrowLeft" ? 37 : 39); autoKey = null; }
        } else {
            if (gameAudioCtx && gameAudioCtx.state === "suspended") gameAudioCtx.resume();
            if (pauseResumeAudio && audioEl) { var pr = audioEl.play(); if (pr && pr.catch) pr.catch(function () {}); }
            pauseResumeAudio = false;
            lastLoopT = 0; lastFrameT = 0;
            freezeClock(false);
        }
        note(on ? "freecam: ball frozen" : "freecam: ball running");
        return fcFrozen;
    }
    function setFreecam(on) {
        on = !!on;
        if (on === freecam || (on && (!gameRunning || build || restartSeq))) return freecam;
        var M = game && game.Module;
        if (on && paused && !(M && typeof M.resumeMainLoop === "function")) return freecam;
        freecam = on;
        if (on) {
            povWritten = false; syncCrosshair(false);
            freecamCam = readCameraPose(); freecamCam.anchor = null; freecamCam.prevBall = null;
            if (paused) {
                // leave the pause silently: Unity renders again, but the clock and audio stay frozen
                paused = false; fcFrozen = true;
                if (pauseOverlay) pauseOverlay.classList.remove("on");
                lastLoopT = 0; lastFrameT = 0;
                M.resumeMainLoop();
            } else fcFrozen = false;
        } else if (fcFrozen && M && typeof M.pauseMainLoop === "function") {
            // Hand the existing clock/audio freeze to normal pause without briefly resuming either.
            fcFrozen = false;
            setPaused(true, true);
        } else {
            setFreecamFrozen(false);
        }
        setFcDrag(false); clearFreecamKeys(); fcMoveT = 0;
        note(on ? "freecam on" + (fcFrozen ? " (ball frozen)" : "") : "freecam off");
        return freecam;
    }
    // freecam mouse look: hold the right button and drag to turn the camera (yaw about world up, pitch about the
    // camera's own right axis; Unity is left-handed, so +yaw turns right and +pitch looks down).
    var fcDrag = false, fcLockTarget = null, fcLocked = false, FREECAM_LOOK = 0.25 * Math.PI / 180;
    function setFcDrag(on) {
        fcDrag = !!on;
        document.documentElement.classList.toggle("fc-drag", fcDrag);
        if (!fcDrag && fcLockTarget && document.pointerLockElement === fcLockTarget && document.exitPointerLock) document.exitPointerLock();
    }
    function startFcDrag() {
        if (fcDrag) return;
        setFcDrag(true);
        var canvas = document.querySelector("#gameContainer canvas");
        if (!canvas || !canvas.requestPointerLock || document.pointerLockElement) return;
        fcLockTarget = canvas;
        try {
            // Request from the trusted mouse gesture; denied/unsupported browsers keep normal drag.
            var granted = canvas.requestPointerLock();
            if (granted && granted.catch) granted.catch(function () {});
        } catch (e) { /* normal drag still works */ }
    }
    function turnFreecam(dx, dy) {
        if (!freecamCam || (!dx && !dy)) return;
        var q = freecamCam.rotation;
        q = qmul(qaxis([0, 1, 0], dx * FREECAM_LOOK), q);
        q = qmul(q, qaxis([1, 0, 0], dy * FREECAM_LOOK));
        var n = Math.hypot(q[0], q[1], q[2], q[3]) || 1;
        freecamCam.rotation = [q[0] / n, q[1] / n, q[2] / n, q[3] / n];
    }
    // freecam movement: W flies along the camera's view direction (its local +z in Unity), S the opposite,
    // D strafes along the camera's right (local +x), A to the left; moves the camera's offset from the ball's
    // entry position (see freecamWorldOffset), scaled by real elapsed time. Diagonals are normalised so they are not faster.
    var fcKeys = { w: false, s: false, a: false, d: false }, fcMoveT = 0, FREECAM_SPEED = 12, fcShift = false, FREECAM_SHIFT_MUL = 3;   // world units per second; held left Shift = 3x
    function clearFreecamKeys() { fcKeys.w = fcKeys.s = fcKeys.a = fcKeys.d = fcShift = false; }
    function moveFreecam() {
        var t = realPerfNow(), dt = fcMoveT ? Math.min((t - fcMoveT) / 1000, 0.1) : 0; fcMoveT = t;
        var fz = (fcKeys.w ? 1 : 0) - (fcKeys.s ? 1 : 0), fx = (fcKeys.d ? 1 : 0) - (fcKeys.a ? 1 : 0);
        if ((!fz && !fx) || !dt || !freecamCam) return;
        var q = freecamCam.rotation, step = FREECAM_SPEED * (fcShift ? FREECAM_SHIFT_MUL : 1) * dt / Math.hypot(fz, fx);
        var move = vadd(v3(qrot(q, [0, 0, 1]), fz), v3(qrot(q, [1, 0, 0]), fx));
        freecamCam.offset = vadd(freecamCam.offset, v3(move, step));
    }
    function installFreecamMouse() {
        window.addEventListener("mousedown", function (e) {
            if (!freecam || e.button !== 2 || (modMenu && modMenu.open)) return;
            startFcDrag(); e.preventDefault(); e.stopPropagation();
        }, true);
        window.addEventListener("mousemove", function (e) {
            if (!freecam || !fcDrag) return;
            if (!fcLocked && !(e.buttons & 2)) { setFcDrag(false); return; }
            turnFreecam(e.movementX || 0, e.movementY || 0);
        }, true);
        window.addEventListener("mouseup", function (e) { if (e.button === 2) setFcDrag(false); }, true);
        document.addEventListener("pointerlockchange", function () {
            var locked = !!fcLockTarget && document.pointerLockElement === fcLockTarget, hadLock = fcLocked;
            fcLocked = locked;
            if ((locked && !fcDrag) || (hadLock && !locked)) setFcDrag(false);
        });
        document.addEventListener("visibilitychange", function () { if (document.hidden) setFcDrag(false); });
        window.addEventListener("blur", function () { setFcDrag(false); clearFreecamKeys(); });
        window.addEventListener("keydown", function (e) {
            var k = e.key && e.key.toLowerCase(), ae = document.activeElement;
            if (e.code === "ShiftLeft") fcShift = !!freecam;
            if (!freecam || !fcKeys.hasOwnProperty(k) || e.ctrlKey || e.metaKey || e.altKey) return;
            if (ae && (ae.tagName === "INPUT" || ae.tagName === "SELECT" || ae.tagName === "TEXTAREA")) return;
            fcKeys[k] = true;
        }, true);
        window.addEventListener("keyup", function (e) {
            var k = e.key && e.key.toLowerCase();
            if (e.code === "ShiftLeft") fcShift = false;
            if (fcKeys.hasOwnProperty(k)) fcKeys[k] = false;
        }, true);
        window.addEventListener("contextmenu", function (e) { if (freecam) e.preventDefault(); }, true);
    }
    installFreecamMouse();
    function frameLoop() {
        if (paused) { requestAnimationFrame(frameLoop); return; }
        frameNo++;
        var nowL = performance.now(); if (lastLoopT) { var gapL = nowL - lastLoopT; if (gapL > worstGap) { worstGap = gapL; worstGapFrame = frameNo; } if (gapL > 300) { bigGaps.push([frameNo, Math.round(gapL)]); if (bigGaps.length > 60) bigGaps.shift(); }
            perfWin.n++; perfWin.sum += gapL; if (gapL > perfWin.max) perfWin.max = gapL; if (!perfWin.t0) perfWin.t0 = nowL;
            else if (nowL - perfWin.t0 >= 1000) { perf = { fps: Math.round(perfWin.n * 1000 / (nowL - perfWin.t0)), frameMs: +(perfWin.sum / perfWin.n).toFixed(1), worstMs: Math.round(perfWin.max) }; perfWin = { n: 0, sum: 0, max: 0, t0: nowL }; } } lastLoopT = nowL;
        var draws = frameDraws; frameDraws = lastDraws; frameDraws.length = 0;
        if (!sceneSeen && gameReadyAt && draws.length >= 12) sceneSeen = true;   // Unity's splash draws a few quads; the menu scene draws many
        lastDraws = draws;
        var wasTitleMenu = titleMenu;
        titleStart = findTitleStart();
        titleMenu = titleStart >= 0 || isCleanTitle(draws);
        if (titleMenu && !wasTitleMenu) {
            // Returning through the native Menu button does not restart the run.
            if (sideWorld()) setNether(false);
            else if (window.SlopeRamps) SlopeRamps.reset();
            if (window.SlopeCoins) SlopeCoins.reset();
        }
        titlePlayLabel = titleStart >= 0 ? titleStart + TITLE_PLAY_LABEL : titleMenu ? titleDraws.findIndex(function (key, i) { return key === "24@0" && titleDraws[i - 1] === "54@0"; }) : -1;
        if (titleMenu && titleStart < 0) titleStart = 0;
        titleDraws.length = 0;

        overMenu = isOverMenu(frameUi); frameUi = []; uiOrd = 0;
        document.documentElement.classList.toggle("slope-menu", titleMenu || overMenu);
        document.documentElement.classList.toggle("slope-title", titleMenu);
        if (freecam && fcFrozen) { try { holdFreecam(); } catch (e) { /* never break the game loop */ } requestAnimationFrame(frameLoop); return; }
        stepBootPlay();
        try { examineFrame(draws); } catch (e) { /* never break the game loop */ }
        try { syncBuilding(); } catch (e) { /* diagnostics only */ }
        try { stepAhead(); } catch (e) { /* never break the game loop */ }
        var playing = gameRunning && !build && !restartSeq, cameraFrame;
        try { cameraFrame = stepTrack(playing); } catch (e) { if (!trackDebug.err) { trackDebug.err = String(e); note("track error: " + e); } }
        try { stepCamera(gameRunning && !build && !restartSeq, cameraFrame); } catch (e) { syncCrosshair(false); }
        // freecam with the ball running: the game plays on, the camera pose written last (after the follow camera) wins;
        // the run ending or restarting leaves freecam
        if (freecam) {
            if (!gameRunning || build || restartSeq) setFreecam(false);
            else { try { holdFreecam(); } catch (e) { /* never break the game loop */ } }
        }
        requestAnimationFrame(frameLoop);
    }
    requestAnimationFrame(frameLoop);   // registered before Unity's loop, so it runs first each frame

    // ======================================================================
    // 6. Track shaping: the course rolls about its own centre line.
    //    A roll profile theta(s) is planned along the course axis (s = distance
    //    along FWD0 from the start). The spawner builds a lap by translating the
    //    SpawnPos transform forward in its own frame and every block copies its
    //    rotation (scene patch), so each frame the transform gets the rotation
    //    for its current s and is shifted sideways so the lane's centre line
    //    stays put while the lane turns about it (the lane spans 0..10 along
    //    the spawner's lateral axis; the ball rides 5 in). Gravity, the forward
    //    push, steering (all hard-wired to world axes in the game; the mod reads
    //    the magnitudes from the PlayMaker variables and adds the difference
    //    through gravity) and the camera rig use the frame at the ball's own s,
    //    so the ball rides the twisting ribbon continuously. Everything is found
    //    in the WebAssembly heap by value once, at the menu.
    // ======================================================================
    var G0 = -9.8100004196167, BALL_MASS = 30;
    var PITCH_SX = -0.70710678, PITCH_CX = 0.70710678;         // SpawnPos rest rotation after the scene patch: -90 degrees about x (blocks copy it)
    var H = { grav: [], spawn: [], spawnLive: -1, spawnCache: -1, rig: -1, chase: -1, ball: -1, ballCands: [], vars: {}, kill: -1 };
    var ballPos = null, ballVel = [0, 0, 0], motion = [];
    var VELOCITY_WINDOW = 60;    // milliseconds, several Unity physics ticks, regardless of render rate
    var CAMERA_OFFSET = [0, 3.0560860633850098, -1.2071590423583984];
    var CAMERA_ROTATION = [0.4355890154838562, 0, 0, 0.9001456499099731];
    var cameraFollowing = false;
    var track = null;                 // per-run state, see resetTrackRun()
    var keysHeld = { left: false, right: false };
    var trackDebug = { laps: 0, twists: 0 };
    var spawnTrace = [];              // debug: [frame, s] whenever the game moved the spawn point
    var twistQueue = [];              // debug/test: forced rolls in degrees for the next planned laps (0 = straight lap)
    var LANE_HALF = 5;                // the ball's line is 5 along the lateral axis from the spawn point
    var BLOCK_LEN = 14.1421;          // a lane block along the course
    var RATE_DEG = 4.5, RATE = RATE_DEG * Math.PI / 180;   // roll per block inside a roll: the twisted block prefabs (scene patch) are helicoids of exactly this much
    var RATE_U = RATE / BLOCK_LEN;    // ...i.e. this much per unit of course: every twisted piece (tools/patch_twist_pieces.py) is a helicoid at this rate over its own length
    var TWIST_TOL = RATE / 2;         // a 90-degree twist ends within half a block's roll of 90
    // the spawner's piece variables (scene patch): each spawn of a course piece reads its prefab from one of these, and
    // <var>Flat / <var>P / <var>N hold the flat prefab and its two helicoids
    var PIECE_VARS = ["ModBlock", "ModTwArrows", "ModTwTiltL", "ModTwTiltR", "ModTwThin", "ModTwThinNJ", "ModTwDogleg", "ModTwJump", "ModTwJumpGap",
                      "ModTwDropTunnel", "ModTwTunnel", "ModTwArc", "ModTwArcDanger", "ModTwArcLong", "ModTwArcLongDanger", "ModTwRoof"];
    var TWIST_AT = 30;                // a 90-degree twist (20 blocks) starts this far into the lap
    var CURVE_AT = 10;                // a slow roll (120..240 degrees, one block at a time) starts this far into the lap
    var SECTION_DELAY = 0.001;        // ModSectionDelay (scene patch): any positive Wait takes a frame, so one block per frame
    var sectionDelayWritten = -1, frameDt = 1 / 60, lastFrameT = 0;
    var sectionDelayOverride = null;   // debug/test
    var autopilot = false, autoKey = null, autoErr = null, autoPred = null;   // debug/test: steer the ball toward the lane's centre line
    var gravBadge = null, gravWritten = false;

    function heap32() { return game && game.Module ? game.Module.HEAPF32 : null; }
    function heapU32() { return game && game.Module ? game.Module.HEAPU32 : null; }
    function heapU8() { return game && game.Module ? game.Module.HEAPU8 : null; }
    function heapU16() { return game && game.Module ? game.Module.HEAPU16 : null; }
    function fbits(f) { var b = new Float32Array([f]); return new Uint32Array(b.buffer)[0]; }
    function findTriple(a, b, c) {
        var u = heapU32(); if (!u) return [];
        var A = fbits(a), B = fbits(b), C = fbits(c), out = [];
        for (var i = 0, n = u.length - 2; i < n; i++) if (u[i] === A && u[i + 1] === B && u[i + 2] === C) out.push(i);
        return out;
    }
    function nearSeq(vals, eps) { return nearSeqMulti([[vals, eps]])[0]; }
    function nearSeqMulti(specs) {          // tolerant scans for runs of floats, all in one pass over the heap
        var f = heap32(); if (!f) return specs.map(function () { return []; });
        var outs = specs.map(function () { return []; }), n = f.length - 10, m = specs.length, i, j, k, sp, vals, eps;
        for (i = 0; i < n; i++) {
            var v = f[i];
            for (j = 0; j < m; j++) {
                sp = specs[j]; vals = sp[0]; eps = sp[1];
                if (!(Math.abs(v - vals[0]) < eps)) continue;                      // NaN never matches
                for (k = 1; k < vals.length; k++) if (!(Math.abs(f[i + k] - vals[k]) < eps)) break;
                if (k === vals.length) outs[j].push(i);
            }
        }
        return outs;
    }
    // PlayMaker FsmFloat objects: managed string "name" <- NamedVariable.name at obj+12, value at obj+24
    function findStringObjects(str) {
        var u16 = heapU16(), u = heapU32(); if (!u16) return [];
        var out = [], first = str.charCodeAt(0), n = u16.length - str.length, k;
        for (var i = 0; i < n; i++) {
            if (u16[i] !== first) continue;
            for (k = 1; k < str.length; k++) if (u16[i + k] !== str.charCodeAt(k)) break;
            if (k < str.length) continue;
            var byteAddr = i * 2; if (byteAddr % 4) continue;
            if (u[(byteAddr - 4) >> 2] === str.length) out.push(byteAddr - 12);
        }
        return out;
    }
    // All names at once: the string objects' addresses go into a bitmap, then ONE pass over the heap finds every
    // object whose +12 field points at one of them (a per-string pass took seconds each: 80 copies of a name = 16 s).
    function findFsmFloatsMulti(names) {
        var u = heapU32(), out = {}, owner = {}, flags = new Uint8Array((u.length >> 3) + 1), any = false;
        names.forEach(function (nm) {
            out[nm] = [];
            findStringObjects(nm).forEach(function (a) { owner[a] = nm; flags[a >> 5] |= 1 << ((a >> 2) & 7); any = true; });
        });
        if (!any) return out;
        for (var i = 0, n = u.length; i < n; i++) {
            var v = u[i];
            if ((v & 3) === 0 && (flags[v >> 5] & (1 << ((v >> 2) & 7))) && owner[v] !== undefined) out[owner[v]].push(i * 4 - 12);   // object whose +12 field is the name
        }
        return out;
    }
    function findFsmFloats(name) { return findFsmFloatsMulti([name])[name]; }
    function fsmFloat(name) {                 // the live one: largest magnitude among the candidates
        var objs = H.vars[name]; if (!objs || !objs.length) return 0;
        var f = heap32(), best = 0;
        for (var i = 0; i < objs.length; i++) { var v = f[(objs[i] + 24) >> 2]; if (isFinite(v) && Math.abs(v) > Math.abs(best)) best = v; }
        return best;
    }
    // Live objects are allocated above the raw asset data that stays mapped in the heap,
    // so matches below this float index are copies inside the data file, not the scene.
    var LIVE_MIN = 3000000;
    function liveOnly(list) { return list.filter(function (a) { return a >= LIVE_MIN; }); }
    // A variable-name match is only the object itself when it has an object header: a class pointer (4-aligned, inside
    // the heap), a zero monitor word, and the class shared by the known variables of that type (FsmFloat: the game's
    // own zforce/yforce; FsmQuaternion: the ModQ variable resting at the spawn rotation). The other matches are the
    // name inside raw FSM data and unrelated objects whose field happens to point at the string: writing the value
    // at +24 of those corrupted memory the game uses at lap spawns and at game over (an abort(218) a few seconds later).
    var varKlass = {};
    function headerOk(a) { var u = heapU32(); if (!u) return false; var k = u[a >> 2]; return k > 0 && (k & 3) === 0 && k < u.length * 4 && u[(a + 4) >> 2] === 0; }
    function majorityKlass(addrs) { var u = heapU32(), n = {}, best = 0, bk = 0; addrs.forEach(function (a) { if (!headerOk(a)) return; var k = u[a >> 2]; n[k] = (n[k] || 0) + 1; if (n[k] > best) { best = n[k]; bk = k; } }); return bk; }
    var RAMP_COLLIDER_COUNT = 4;  // matches tools/patch_ramp_colliders.py
    var rampColliderNames = [];
    for (var rc = 0; rc < RAMP_COLLIDER_COUNT; rc++) rampColliderNames.push("ModRampPosition" + rc, "ModQRamp" + rc);
    function varKind(nm) { return /^(?:ModCamera(?:Offset|Position)|ModRampPosition[0-3])$/.test(nm) ? "vec3" : /^ModQ/.test(nm) ? "quat" : /^Mod(Block|Building|Tw)/.test(nm) ? "go" : /^(Score|SpeedUpCount|LapsComplete|ModGeneratedLaps|ModLayoutScore|ModHorizon|ModFallSignal)$/.test(nm) ? "int" : "float"; }
    function learnKlasses(found) {
        var u = heapU32(), f = heap32(); if (!u) return;
        if (!varKlass.float) varKlass.float = majorityKlass(["zforce", "yforce", "SteerForceLeft", "SteerForceRight"].reduce(function (acc, nm) { return acc.concat(liveOnly(found[nm] || H.vars[nm] || [])); }, []));
        if (!varKlass.quat) { var qs = ["ModQ1", "ModQ2", "ModQ3"].reduce(function (acc, nm) { return acc.concat(liveOnly(found[nm] || H.vars[nm] || [])); }, []);
            var rest = qs.filter(function (a) { return headerOk(a) && Math.abs(f[(a + 24) >> 2] - PITCH_SX) < 1e-3 && Math.abs(f[(a + 36) >> 2] - PITCH_CX) < 1e-3; });
            varKlass.quat = rest.length ? u[rest[0] >> 2] : majorityKlass(qs); }
        if (!varKlass.vec3) {
            var offsets = liveOnly(found.ModCameraOffset || H.vars.ModCameraOffset || []).filter(function (a) {
                if (!headerOk(a)) return false;
                var x = f[(a + 24) >> 2], y = f[(a + 28) >> 2], z = f[(a + 32) >> 2], len = Math.sqrt(x * x + y * y + z * z);
                if (Math.abs(x) < 1e-3 && Math.abs(y - CAMERA_OFFSET[1]) < 1e-3 && Math.abs(z - CAMERA_OFFSET[2]) < 1e-3) return true;
                // a rescan after the mod has written it: the rolled follow offset, or the Ball POV lift (0.2 along up)
                return Math.abs(len - vlen(CAMERA_OFFSET)) < 1e-2 || Math.abs(len - 0.2) < 1e-2;
            });
            varKlass.vec3 = majorityKlass(offsets);
        }
        // FsmInt (the game's Score, counted by the ScorePoint triggers, and SpeedUpCount): same layout as FsmFloat, value at +24
        if (!varKlass.int) varKlass.int = majorityKlass(["Score", "SpeedUpCount"].reduce(function (acc, nm) { return acc.concat(liveOnly(found[nm] || H.vars[nm] || [])); }, []));
        if (!varKlass.go) varKlass.go = majorityKlass(Object.keys(found).filter(function (nm) { return varKind(nm) === "go"; }).reduce(function (acc, nm) { return acc.concat(liveOnly(found[nm])); }, []));
    }
    function varObjects(nm, list) { var u = heapU32(), k = varKlass[varKind(nm)]; if (varKind(nm) === "vec3" && !k) return []; return liveOnly(list).filter(function (a) { return headerOk(a) && (!k || u[a >> 2] === k); }); }
    // Heap discovery runs in slices (one per frame) so the page never freezes: pass A walks the heap as u32 with
    // exact bit patterns as cheap prefilters, pass B finds the managed strings of the FSM variable names, pass C
    // finds the variable objects pointing at them. trackReady() turns true when all three are done.
    var discover = null;
    function discoverHeap() {
        if (discover) return;
        var u = heapU32(), f = heap32(), u16 = heapU16(); if (!u) return;
        var t0 = performance.now(), N = u.length, STEP = 1 << 15;
        var B = { g: fbits(G0), b5: fbits(5), b105: fbits(10.5), bm4: fbits(-4), one: fbits(1), b10: fbits(10), bm10: fbits(-10), b300: fbits(300) };
        var names = ["zforce", "yforce", "SteerForceLeft", "SteerForceRight", "Score", "SpeedUpCount", "LapsComplete", "ModGeneratedLaps", "ModLayoutScore", "ModHorizon", "ModFallSignal", "ModNoTowers", "ModSectionDelay", "ModQ1", "ModBuilding", "ModBuildingFlat", "ModBuildingZombie", "ModBuildingMort", "ModBuildingGandalf", "ModHold", "ModMark", "ModSpan", "ModCameraOffset", "ModQCamera", "ModCameraTick"].concat(rampColliderNames, PIECE_VARS.reduce(function (acc, v) { return acc.concat([v, v + "Flat", v + "P", v + "N"]); }, [])).filter(function (nm) { return !H.vars[nm] || !H.vars[nm].length; });
        var firsts = {}; names.forEach(function (nm) { firsts[nm.charCodeAt(0)] = (firsts[nm.charCodeAt(0)] || []).concat([nm]); });
        var strs = {}, owner = {}, flags = null, found = {};
        names.forEach(function (nm) { strs[nm] = []; found[nm] = []; });
        var grav = [], ballCands = [], rigCands = [], spawnCands = [], chase = [], kill = [];
        var st = { pass: 0, i: 0 };
        function passA(i0, i1) {
            for (var i = i0; i < i1; i++) {
                var v = u[i];
                if (v === 0) {
                    if (u[i + 1] === B.g && u[i + 2] === 0) grav.push(i);
                    if (u[i + 1] === 0 && u[i + 2] === 0 && u[i + 3] === B.one && Math.abs(f[i + 4] - 5) < 2e-3 && Math.abs(f[i + 5] - 6.482) < 2e-3 && Math.abs(f[i + 6] + 4.737) < 2e-3 && u[i + 7] === B.one && u[i + 8] === B.one && u[i + 9] === B.one) rigCands.push(i);
                } else if (v === B.b5) { if (u[i + 1] === B.b105 && u[i + 2] === B.bm4) ballCands.push(i); }
                else if (v === B.b10) { if (u[i + 1] === B.bm10 && u[i + 2] === B.b300) kill.push(i); }
                else if (u[i + 1] === 0 && u[i + 2] === 0) {
                    var x = f[i];
                    if (Math.abs(x - PITCH_SX) < 3e-4 && Math.abs(f[i + 3] - PITCH_CX) < 3e-4) spawnCands.push(i);
                    else if (Math.abs(x - 0.43559) < 3e-4 && Math.abs(f[i + 3] - 0.90015) < 3e-4 && Math.abs(f[i + 4]) < 3e-4 && Math.abs(f[i + 5] - 3.056) < 3e-4 && Math.abs(f[i + 6] + 1.207) < 3e-4 && u[i + 7] === B.one && u[i + 8] === B.one && u[i + 9] === B.one) chase.push(i);
                }
            }
        }
        function passB(i0, i1) {               // managed strings: length at obj+8, chars at obj+12
            for (var i = i0; i < i1; i++) {
                var cands = firsts[u16[i]]; if (!cands) continue;
                for (var c = 0; c < cands.length; c++) {
                    var nm = cands[c], k;
                    for (k = 1; k < nm.length; k++) if (u16[i + k] !== nm.charCodeAt(k)) break;
                    if (k < nm.length) continue;
                    var byteAddr = i * 2; if (byteAddr % 4) continue;
                    if (u[(byteAddr - 4) >> 2] === nm.length) { var a = byteAddr - 12; strs[nm].push(a); owner[a] = nm; }
                }
            }
        }
        function passC(i0, i1) {
            for (var i = i0; i < i1; i++) { var v = u[i]; if ((v & 3) === 0 && (flags[v >> 5] & (1 << ((v >> 2) & 7))) && owner[v] !== undefined) found[owner[v]].push(i * 4 - 12); }
        }
        function finish() {
            try {
                if (!H.grav.length) H.grav = grav;
                if (!H.ballCands.length) H.ballCands = liveOnly(ballCands);
                if (!H.spawn.length) {
                    var all = liveOnly(spawnCands); H.spawnCacheCands = all.slice();
                    for (var i0 = 0; i0 < all.length; i0++) {
                        var a0 = all[i0];
                        if (f[a0 - 3] === 0 && f[a0 - 2] === 0 && f[a0 - 1] === 0 && Math.abs(f[a0 + 4] - 1) < 1e-3 && Math.abs(f[a0 + 5] - 1) < 1e-3 && Math.abs(f[a0 + 6] - 1) < 1e-3) H.spawn.push(a0);
                    }
                }
                if (!H.rigCands || !H.rigCands.length) H.rigCands = liveOnly(rigCands);
                if (H.chase < 0) { var c = liveOnly(chase); if (c.length) H.chase = c[c.length - 1]; }
                if (H.kill < 0) { var ks = liveOnly(kill); for (var k = 0; k < ks.length; k++) { var a = ks[k] - 7; if (Math.abs(f[a] - 0.125) < 0.01 && Math.abs(f[a + 1] + 5.15) < 0.01 && Math.abs(f[a + 2] - 18.779) < 0.01) { H.kill = a; break; } } if (H.kill < 0) H.kill = -2; }
                learnKlasses(found);
                names.forEach(function (nm) { H.vars[nm] = varObjects(nm, found[nm]); });
                note("heap (" + Math.round(performance.now() - t0) + " ms, sliced): gravity x" + H.grav.length + ", spawn recs " + H.spawn.length + ", rig cands " + H.rigCands.length + ", chase " + (H.chase >= 0) + ", kill " + (H.kill >= 0) + ", vars z/L/R/delay/q " + [H.vars.zforce, H.vars.SteerForceLeft, H.vars.SteerForceRight, H.vars.ModSectionDelay, H.vars.ModQ1].map(function (v) { return v ? v.length : 0; }).join("/"));
            } catch (e) { note("heap scan failed: " + e); }
            discover = null;
            rediscoverIfMissing();
        }
        function slice() {
            try {
                var budget = performance.now() + 2;       // small chunks keep discovery from blocking a frame
                while (performance.now() < budget) {
                    if (st.pass === 0) { if (st.i >= N - 10) { st.pass = 1; st.i = 0; continue; } var e = Math.min(st.i + STEP, N - 10); passA(st.i, e); st.i = e; }
                    else if (st.pass === 1) { if (!names.length || st.i >= u16.length - 20) { st.pass = 2; st.i = 0; flags = new Uint8Array((N >> 3) + 1); Object.keys(owner).forEach(function (a) { a = +a; flags[a >> 5] |= 1 << ((a >> 2) & 7); }); continue; } var e1 = Math.min(st.i + 2 * STEP, u16.length - 20); passB(st.i, e1); st.i = e1; }
                    else if (st.pass === 2) { if (!names.length || st.i >= N) { finish(); return; } var e2 = Math.min(st.i + STEP, N); passC(st.i, e2); st.i = e2; }
                }
            } catch (e) { note("heap scan failed: " + e); discover = null; return; }
            discover = setTimeout(slice, 0);
        }
        discover = setTimeout(slice, 0);
    }
    // The single scan 300 ms after load can miss what the game has not built yet (the push variables the super ramps
    // write, the spawner, the rig); without a retry the ramps then never launch until a lucky reload. Scan again for
    // whatever is still missing, every few seconds, until it is all there.
    var rediscoverTries = 0;
    function rediscoverIfMissing() {
        var missing = !rollTrackReady() || !(H.vars.zforce && H.vars.zforce.length) || !(H.vars.yforce && H.vars.yforce.length) || (ballPov && !cameraVarsLive());
        if (!missing || rediscoverTries >= 40) return;
        rediscoverTries++;
        setTimeout(discoverHeap, 3000);
    }
    function trackReady() { return H.grav.length > 0 && H.spawn.length > 0 && H.rigCands && H.rigCands.length > 0 && H.chase >= 0; }
    function rollTrackReady() {
        return trackReady() && H.ballCands.length > 0 && piecePtr &&
            ["ModHold", "ModMark", "ModSpan", "ModQ1", "zforce", "yforce"].every(function (v) { return H.vars[v] && H.vars[v].length; });
    }
    // The spawner and the ball must be located at their known menu poses.
    // Starting the first run while the scan is still on those records makes
    // both move. Later scans may miss them entirely or pick an unrelated object.
    var bootPlayAt = 0, bootPlayExpired = false;
    function bootPlayBlocked() { return !bootPlayExpired && !rollTrackReady(); }
    function trackNotice(text, clearMs) {
        var el = document.getElementById("track-start-status");
        if (!el) return;
        el.textContent = text; el.hidden = !text;
        if (clearMs) setTimeout(function () { if (el.textContent === text) el.hidden = true; }, clearMs);
    }
    function queueBootPlay() {
        if (bootPlayAt) return;
        bootPlayAt = performance.now();
        trackNotice("Getting the track ready…");
    }
    function stepBootPlay() {
        if (!titleMenu || !bootPlayAt) return;
        if (!rollTrackReady()) {
            if (performance.now() - bootPlayAt < 12000) return;
            bootPlayExpired = true;
            trackNotice(nextGravityMode === "off" ? "" : "Track shaping couldn't load. Playing straight this run.", 5000);
        } else trackNotice("");
        bootPlayAt = 0;
        keyEvent("keydown", "Enter", 13);
        setTimeout(function () { keyEvent("keyup", "Enter", 13); }, 100);
    }
    function resolveRig() {                   // the rig's rotation record is unique; its position is derived from the ball below
        if (H.rig < 0 && H.rigCands && H.rigCands.length) { H.rig = H.rigCands[H.rigCands.length - 1]; note("rig record " + H.rig); }
    }
    function writeGravity(x, y, z) {
        var f = heap32(); if (!f || !H.grav.length) return;
        for (var i = 0; i < H.grav.length; i++) { var a = H.grav[i]; f[a] = x; f[a + 1] = y; f[a + 2] = z; }
        gravWritten = !(x === 0 && y === G0 && z === 0);
    }
    function plausible(x, y, z) { return isFinite(x) && isFinite(y) && isFinite(z) && Math.abs(x) < 1e4 && Math.abs(y) < 1e4 && Math.abs(z) < 1e4; }
    function resolveSpawn() {
        // The spawn transform's local record: rest rotation, at the origin with scale 1 while in the menu, and the
        // only such record that then moves when a run starts (H.spawn is filtered to origin+scale-1 at discovery).
        // Its cached world copy is the record in the [quat, pos] layout holding the same rotation and position.
        var f = heap32(); if (!f) return false;
        for (var i = 0; i < H.spawn.length; i++) {
            var a = H.spawn[i], x = f[a - 3], y = f[a - 2], z = f[a - 1];
            if (!plausible(x, y, z) || (x === 0 && y === 0 && z === 0)) continue;
            H.spawnLive = a; H.spawnCache = -1;
            var caches = H.spawnCacheCands || [];
            for (var j = 0; j < caches.length; j++) {
                var b = caches[j];
                if (Math.abs(f[b + 4] - x) < 1e-3 && Math.abs(f[b + 5] - y) < 1e-3 && Math.abs(f[b + 6] - z) < 1e-3 && Math.abs(f[b] - f[a]) < 1e-3 && Math.abs(f[b + 3] - f[a + 3]) < 1e-3) { H.spawnCache = b; break; }
            }
            note("spawn transform: local " + a + ", cache " + H.spawnCache);
            return true;
        }
        return false;
    }
    function shiftSpawnBy(d) {
        var f = heap32(); if (!f || H.spawnLive < 0) return;
        var a = H.spawnLive, b = H.spawnCache;
        f[a - 3] += d[0]; f[a - 2] += d[1]; f[a - 1] += d[2];
        if (b >= 0) { f[b + 4] += d[0]; f[b + 5] += d[1]; f[b + 6] += d[2]; }
    }
    function spawnPos() {
        var f = heap32(); if (!f) return null;
        if (H.spawnLive < 0 && !resolveSpawn()) return null;
        var a = H.spawnLive;
        return [f[a - 3], f[a - 2], f[a - 1]];
    }
    // CameraDummy copies the ball position, clamping x to 3..7 in close mode.
    // This diagnostic reproduces that rule; the rolled camera reads Sphere directly.
    function rigPos() { return ballPos ? [Math.min(7, Math.max(3, ballPos[0])), ballPos[1], ballPos[2]] : null; }
    function writeChaseLocal(x, y, z) { var f = heap32(); if (!f || H.chase < 0) return; f[H.chase + 4] = x; f[H.chase + 5] = y; f[H.chase + 6] = z; }

    function trackBall() {
        var f = heap32(); if (!f) return;
        if (H.ball < 0) {
            for (var i = 0; i < H.ballCands.length; i++) { var a = H.ballCands[i]; if (a < LIVE_MIN) continue; if (Math.abs(f[a] - 5) > 0.05 || Math.abs(f[a + 1] - 10.5) > 0.05 || Math.abs(f[a + 2] + 4) > 0.05) { H.ball = a; note("ball tracked at " + a); break; } }
            if (H.ball < 0) { povBallFallback(); return; }
        }
        var p = [f[H.ball], f[H.ball + 1], f[H.ball + 2]];
        if (!isFinite(p[0]) || !isFinite(p[1]) || !isFinite(p[2]) || Math.abs(p[0]) > 1e5) { H.ball = -1; povBallFallback(); return; }
        setBallSample(p);
    }
    // Ball POV backup: when the ball's heap record is not found, take its position from the ball's draw call (coins.js).
    function povBallFallback() { var p = ballPov && window.SlopeCoins && SlopeCoins.ballPos(); if (p && isFinite(p[0])) setBallSample(p); }
    function motionMix(dt, at60) { return 1 - Math.pow(1 - at60, dt * 60); }
    function setBallSample(p) {
        var now = performance.now(), prev = motion[motion.length - 1];
        ballPos = p;
        // Several readers can call trackBall() before the same Unity update. Don't count
        // those as new velocity samples. Never carry velocity across a restart or a stall.
        if (prev && now - prev.t < 2) return;
        if (!prev || now - prev.t > 250 || vlen(vsub(p, prev.p)) > 15) {
            motion = [{ t: now, p: p }]; ballVel = [0, 0, 0]; return;
        }
        motion.push({ t: now, p: p });
        var cut = now - VELOCITY_WINDOW;
        while (motion.length > 2 && motion[1].t <= cut) motion.shift();
        var a = motion[0], b = motion[1], from = Math.max(a.t, cut);
        if (now - from < 20) return;
        var u = (from - a.t) / (b.t - a.t), scale = 1000 / (now - from), mix = motionMix((now - prev.t) / 1000, .5);
        for (var j = 0; j < 3; j++) {
            var base = a.p[j] + u * (b.p[j] - a.p[j]);
            ballVel[j] += ((p[j] - base) * scale - ballVel[j]) * mix;
        }
    }

    // ---- quaternion helpers (x, y, z, w) ---------------------------------------
    function qmul(a, b) { return [a[3]*b[0] + a[0]*b[3] + a[1]*b[2] - a[2]*b[1], a[3]*b[1] - a[0]*b[2] + a[1]*b[3] + a[2]*b[0], a[3]*b[2] + a[0]*b[1] - a[1]*b[0] + a[2]*b[3], a[3]*b[3] - a[0]*b[0] - a[1]*b[1] - a[2]*b[2]]; }
    function qconj(q) { return [-q[0], -q[1], -q[2], q[3]]; }
    function qrot(q, v) { var r = qmul(qmul(q, [v[0], v[1], v[2], 0]), qconj(q)); return [r[0], r[1], r[2]]; }
    function qaxis(axis, ang) { var h = ang / 2, s = Math.sin(h); return [axis[0] * s, axis[1] * s, axis[2] * s, Math.cos(h)]; }
    var Q_REST = [PITCH_SX, 0, 0, PITCH_CX];                   // the spawn point's rest rotation
    var FWD0 = [0, -0.70710678, 0.70710678], N0 = [0, 0.70710678, 0.70710678];   // course axis and floor normal of a straight lap
    function frameQ(roll) { return qaxis(FWD0, roll); }        // world rotation of the course frame: roll about the course axis
    function spawnQ(roll) { return qmul(frameQ(roll), Q_REST); }
    function frameAxes(roll) {                                  // axes of the frame at a roll angle
        var R = frameQ(roll);
        return { R: R, n: qrot(R, N0), xh: qrot(R, [1, 0, 0]), yh: qrot(R, [0, 1, 0]), zh: qrot(R, [0, 0, 1]) };
    }
    function v3(a, s) { return [a[0] * s, a[1] * s, a[2] * s]; }
    function vadd(a, b) { return [a[0] + b[0], a[1] + b[1], a[2] + b[2]]; }
    function vsub(a, b) { return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; }
    function vdot(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
    function vlen(a) { return Math.sqrt(vdot(a, a)); }
    // ---- per-run track state -------------------------------------------------
    function resetTrackRun() {
        gravityMode = !sideWorld() && rollTrackReady() ? nextGravityMode : "off";
        if (window.SlopeTrackGround) SlopeTrackGround.reset(gravityMode !== "off");
        track = { jobs: [], sections: [], roll: 0, lastS: 0, lastL: 0, lastDir: 0, twistedUntil: -1e9, flatUntil: -1e9, lastSpawn: null, moving: false, stillFrames: 0, laps: 0, camQ: [0, 0, 0, 1], dApplied: [0, 0, 0], fallSince: 0, fallDistance: 0, exitFrame: null, exitAt: 0, descent: [], lastPlanS: -1000 };
        note("track reset" + (twistQueue.length ? " (forced " + twistQueue[0] + ")" : ""));
        if (gravityMode !== "off") planNextLap(0);
        else if (gravWritten) writeGravity(0, G0, 0);
        ballPos = null; ballVel = [0, 0, 0]; motion = []; povDir = null; povTime = 0; cameraFollowing = false; povWritten = false; cameraMisses = 0; syncCrosshair(false);
        if (window.SlopeRamps && SlopeRamps.reset) SlopeRamps.reset();
        if (window.SlopeCoins) SlopeCoins.reset();   // a new run: the coins of the old course are gone with it
        writeSpawnRot(spawnQ(0)); writeQuatVar("ModQ1", spawnQ(0)); writeBlockChoice(0); writeRigQ([0, 0, 0, 1]); writeChaseLocal(0, 3.056, -1.207);
    }
    function writeSpawnRot(q) {
        var f = heap32(); if (!f || H.spawnLive < 0) return;
        var a = H.spawnLive, b = H.spawnCache;
        f[a] = q[0]; f[a + 1] = q[1]; f[a + 2] = q[2]; f[a + 3] = q[3];
        if (b >= 0) { f[b] = q[0]; f[b + 1] = q[1]; f[b + 2] = q[2]; f[b + 3] = q[3]; }
    }
    function writeRigQ(q) { var f = heap32(); if (!f || H.rig < 0) return; f[H.rig] = q[0]; f[H.rig + 1] = q[1]; f[H.rig + 2] = q[2]; f[H.rig + 3] = q[3]; }
    // The roll of the course as actually built: every block record carries the roll at its start (a0) and end (a1); a
    // twisted block is a helicoid between them, so the frame is linear within a block and continuous across blocks.
    function sectionIndexAt(s) {      // index of the block record the ball is on (the course as actually built)
        var secs = track.sections, k = -1;
        for (var i = 0; i < secs.length; i++) { if (s < secs[i].s0) break; k = i; }
        return k;
    }
    function sectionAt(s) { var k = sectionIndexAt(s); return k >= 0 ? track.sections[k] : null; }
    function sectionRollAt(s) {
        var secs = track.sections, k = sectionIndexAt(s); if (k < 0) return 0;
        var a = secs[k];
        if (s >= a.s1) { if (k + 1 < secs.length && secs[k + 1].s0 > a.s1) { var b = secs[k + 1]; return a.a1 + (b.a0 - a.a1) * Math.min(1, (s - a.s1) / (b.s0 - a.s1)); } return a.a1; }
        return a.a0 + (a.a1 - a.a0) * (s - a.s0) / (a.s1 - a.s0);
    }
    function rollAt(s) { return track ? sectionRollAt(s) : 0; }
    function keyEvent(type, key, code) {
        var e = new KeyboardEvent(type, { key: key, code: key, bubbles: true, cancelable: true });
        try { Object.defineProperty(e, "keyCode", { get: function () { return code; } }); Object.defineProperty(e, "which", { get: function () { return code; } }); } catch (x) {}
        document.dispatchEvent(e); var c = document.querySelector("canvas"); if (c) c.dispatchEvent(e);
    }
    function stepAutopilot(sb, fr) {   // debug/test: lateral error from the lane's centre line; optionally hold left/right
        var sec = sectionAt(sb), want = null;
        autoErr = null; autoPred = null;
        if (sec && sec.lat !== undefined) { var err = vdot(ballPos, fr.xh) - sec.lat, vLat = vdot(ballVel, fr.xh), pred = err + vLat * 0.25; autoErr = +err.toFixed(2); autoPred = +pred.toFixed(2); want = pred > 0.3 ? "ArrowLeft" : pred < -0.3 ? "ArrowRight" : null; }
        if (!autopilot) return;
        if (want === autoKey) return;
        if (autoKey) keyEvent("keyup", autoKey, autoKey === "ArrowLeft" ? 37 : 39);
        if (want) keyEvent("keydown", want, want === "ArrowLeft" ? 37 : 39);
        autoKey = want;
    }
    function rollingAt(s) { var sec = sectionAt(s); return sec && sec.a1 !== sec.a0 ? sec : null; }
    // A roll is a job: from s0 on, every piece the spawner puts down is its helicoid copy (+-RATE per block over the
    // piece's own length) until the roll reaches `angle` (a 90-degree twist lands within TWIST_TOL of it: a piece that
    // would overshoot is spawned flat and the roll resumes with the next piece that fits) or, for a slow curve, until
    // the course has run angle / RATE_U past s0 (the last piece finishes its own twist, so a curve may end a little past
    // its nominal angle). Pieces that overlap a twisted piece (a tunnel over the next blocks, the thin switch's offset
    // lanes) are twisted too, so the geometry never meets a flat piece. Jobs run in order.
    function planNextLap(sEnd) {              // called when a run has finished spawning: decide the roll of the next one
        var mode = gravityMode, step = 0, at = 0, kind = "twist";
        if (sEnd < track.lastPlanS + 20) return;   // the spawner idling where it already planned (start of a run)
        track.lastPlanS = sEnd; track.laps++;
        if (twistQueue.length) { step = twistQueue.shift(); at = TWIST_AT; }
        else if (currentJob()) return;  // one roll at a time; long curves can span several laps
        else if (mode === "twists" || (mode === "both" && Math.random() < 0.5)) {
            step = Math.random() < 0.5 ? -90 : 90; at = TWIST_AT;
        } else if (mode === "curves" || mode === "both") {
            step = (Math.random() < 0.5 ? -1 : 1) * (120 + Math.random() * 120); at = CURVE_AT; kind = "curve";
        }
        if (!step) return;
        var dir = step > 0 ? 1 : -1, angle = Math.abs(step) * Math.PI / 180;
        track.jobs.push({ s0: sEnd + at, dir: dir, angle: angle, kind: kind, aStart: null, done: false }); trackDebug.twists++;
        note("lap " + track.laps + ": " + kind + " " + Math.round(step) + " from s " + Math.round(sEnd + at));
    }
    function currentJob() { for (var i = 0; i < track.jobs.length; i++) if (!track.jobs[i].done) return track.jobs[i]; return null; }
    // The spawner holds between moving its spawn point and spawning there (scene patch): at every hold it has published
    // ModMark (the length along the course of the floor piece about to spawn, 0 if none) and ModSpan (how far any
    // twist-capable piece spawned there reaches). The mod then knows where the piece starts and how long it is, decides
    // its twist, and writes its start roll (the spawn transform and ModQ1), its prefab variant and the sideways shift of
    // the spawn point that keeps the lane's centre line where the game's own spawn line + 5 puts it.
    function watchSpawner() {
        var sp = spawnPos(); if (!sp) return;
        var gamePos = vsub(sp, track.dApplied);                  // where the game itself has put the spawn point
        if (!track.lastSpawn) {
            track.lastSpawn = gamePos; track.lastS = vdot(gamePos, FWD0);
            if (track.lastS > 1) { track.moving = true; track.stillFrames = 7; }   // already built: treat as a chain at rest
            return;
        }
        var sNow = vdot(gamePos, FWD0);
        if (vlen(vsub(gamePos, track.lastSpawn)) > 0.05) {
            track.moving = true; track.stillFrames = 0;
            var ds = sNow - track.lastS, floorL = fsmFloat("ModMark"), spanL = fsmFloat("ModSpan");
            // the roll here: along the previous piece's own twist up to where this one starts (its end, if there is a gap)
            var a0 = track.roll + track.lastDir * RATE_U * Math.max(0, Math.min(ds, track.lastL));
            var job = currentJob(), dir = 0, forced = sNow < track.twistedUntil - 1, flat = sNow < track.flatUntil - 1, remaining = 0;   // a span that ends on this piece's start does not reach it (pieces are 14+ long; the spawner's steps carry float fuzz)
            if (job && !flat) {
                if (job.aStart === null && (sNow >= job.s0 || forced)) job.aStart = a0;
                if (job.aStart !== null) {
                    remaining = job.angle - Math.abs(a0 - job.aStart);
                    if (job.kind === "twist") {
                        var fits = RATE_U * spanL <= remaining + TWIST_TOL;
                        dir = (forced || (remaining > TWIST_TOL && fits && floorL > 0)) ? job.dir : 0;
                        if (remaining <= TWIST_TOL && !forced) job.done = true;
                    } else {
                        dir = (forced || sNow < job.s0 + job.angle / RATE_U) ? job.dir : 0;
                        if (!dir) job.done = true;
                    }
                }
            }
            if (dir) track.twistedUntil = Math.max(track.twistedUntil, sNow + spanL);          // what overlaps a twisted piece twists too...
            else if (spanL > 0) track.flatUntil = Math.max(track.flatUntil, sNow + spanL);     // ...and what overlaps a flat one stays flat
            var a1 = a0 + dir * RATE_U * floorL, fr = frameAxes(a0);
            if (sNow > track.lastS && floorL > 0) track.sections.push({ s0: sNow, s1: sNow + floorL, a0: a0, a1: a1, center: vadd(gamePos, [LANE_HALF, 0, 0]), lat: vdot(gamePos, fr.xh) + LANE_HALF * fr.xh[0] });   // lane centre = game spawn line + 5 along world x, along the piece's lateral axis
            writeSpawnRot(spawnQ(a0)); writeQuatVar("ModQ1", spawnQ(a0)); writeVariants(dir);
            var d = v3(vsub(fr.xh, [1, 0, 0]), -LANE_HALF), dd = vsub(d, track.dApplied);
            if (vlen(dd) > 1e-4) { shiftSpawnBy(dd); track.dApplied = d; }
            track.roll = a0; track.lastS = sNow;
            if (floorL > 0) { track.lastL = floorL; track.lastDir = dir; } else track.lastL = Math.max(0, track.lastL - Math.max(0, ds));   // nothing spawned here: the previous piece goes on past this point
            spawnTrace.push([frameNo, +sNow.toFixed(1), +gamePos[0].toFixed(1), +(a0 * 180 / Math.PI).toFixed(1), +(a1 * 180 / Math.PI).toFixed(1), +ds.toFixed(0), +floorL.toFixed(1), +spanL.toFixed(1), dir, +(remaining * 180 / Math.PI).toFixed(1), forced ? "T" : flat ? "F" : ""]); if (spawnTrace.length > 400) spawnTrace.shift();
        }
        else if (track.moving && ++track.stillFrames >= 8) { track.moving = false; planNextLap(sNow); }   // a run just finished: the jump block sits here
        track.lastSpawn = gamePos;
    }

    function writeQuatVar(name, q) {       // FsmQuaternion variable objects: value (4 floats) at +24, like FsmFloat's
        var f = heap32(), objs = H.vars[name]; if (!f || !objs) return;
        for (var i = 0; i < objs.length; i++) { var a = (objs[i] + 24) >> 2; f[a] = q[0]; f[a + 1] = q[1]; f[a + 2] = q[2]; f[a + 3] = q[3]; }
    }
    var CAMERA_VARS = ["ModCameraOffset", "ModQCamera", "ModCameraTick"];
    function cameraVarsLive() {
        var u = heapU32(), u16 = heapU16();
        if (!u || !u16) return false;
        return CAMERA_VARS.every(function (name) {
            var klass = varKlass[varKind(name)], objs = H.vars[name];
            return klass && objs && objs.length && objs.every(function (addr) {
                if (!headerOk(addr) || u[addr >> 2] !== klass) return false;
                var str = u[(addr + 12) >> 2];
                if (!str || u[(str + 8) >> 2] !== name.length) return false;
                for (var i = 0; i < name.length; i++) if (u16[((str + 12) >> 1) + i] !== name.charCodeAt(i)) return false;
                return true;
            });
        });
    }
    var cameraRescanAt = 0, cameraMisses = 0, povWritten = false;
    function rescanCameraVars() {
        // A cached load can discover the scene before its live camera objects exist. Also recover
        // if the located variables stop receiving the native heartbeat after a restart.
        if (discover) return;
        var now = performance.now(); if (now < cameraRescanAt) return;
        cameraRescanAt = now + 3000;
        CAMERA_VARS.forEach(function (name) { H.vars[name] = []; });
        cameraFollowing = povWritten = false; cameraMisses = 0;
        note("ball pov: camera variables missing or inactive, rescanning");
        discoverHeap();
    }
    // Set the actual Unity mesh collider pose via the scene's native PlayMaker actions.
    function moveRampCollider(slot, position, rotation) {
        if (!(slot >= 0 && slot < RAMP_COLLIDER_COUNT)) return false;
        var f = heap32(), u = heapU32(), pName = "ModRampPosition" + slot, qName = "ModQRamp" + slot;
        var ps = H.vars[pName], qs = H.vars[qName];
        if (!f || !u || !ps || !ps.length || !qs || !qs.length) return false;
        function good(a, kind) { return !!varKlass[kind] && headerOk(a) && u[a >> 2] === varKlass[kind]; }
        if (!ps.every(function (a) { return good(a, "vec3"); }) || !qs.every(function (a) { return good(a, "quat"); })) return false;
        ps.forEach(function (a) { f.set(position, (a + 24) >> 2); });
        writeQuatVar(qName, rotation);
        return setState("ModRampCollider" + slot, "Move ramp collider");
    }
    function stepCamera(playing, frame) {
        // Freecam owns its pose, even if the Ball POV setting is still on.
        if (!playing || freecam || !(ballPov || cameraFollowing || frame)) {
            povWritten = false; cameraMisses = 0;
            syncCrosshair(false); return;
        }
        if (!cameraVarsLive()) {
            if (ballPov) rescanCameraVars();
            povWritten = false; syncCrosshair(false); return;
        }
        var heartbeat = fsmFloat("ModCameraTick") >= 0.5;
        // Trust a heartbeat only if it followed a frame that actually wrote the POV pose.
        syncCrosshair(!!(ballPov && povWritten && heartbeat));
        if (!ballPov || heartbeat) cameraMisses = 0;
        else if (++cameraMisses >= 8) { rescanCameraVars(); if (!cameraVarsLive()) return; }
        frame = frame || [0, 0, 0, 1];
        var f = heap32(), pov = ballPov ? povCamera(frame) : null;
        var offset = pov ? pov[0] : qrot(frame, CAMERA_OFFSET);
        H.vars.ModCameraOffset.forEach(function (a) { f.set(offset, (a + 24) >> 2); });
        writeQuatVar("ModQCamera", pov ? pov[1] : qmul(frame, CAMERA_ROTATION));
        // Re-enter every frame in first person so native camera events cannot take over.
        var sent = cameraFollowing;
        if (!sent || pov || !heartbeat) sent = setState("CameraDummy/Main Camera", "Mod follow roll");
        writeFloatVar("ModCameraTick", 0);
        cameraFollowing = sent;
        povWritten = !!(pov && sent);
    }
    function writeFloatVar(name, v) { var f = heap32(), objs = H.vars[name]; if (!f || !objs) return; for (var i = 0; i < objs.length; i++) f[(objs[i] + 24) >> 2] = v; }
    function readGoVar(name) { var u = heapU32(), objs = H.vars[name]; return u && objs && objs.length ? u[(objs[0] + 24) >> 2] : 0; }   // FsmGameObject value: a reference at +24
    function writeGoVar(name, ptr) { var u = heapU32(), objs = H.vars[name]; if (!u || !objs || !ptr) return; for (var i = 0; i < objs.length; i++) u[(objs[i] + 24) >> 2] = ptr; }
    // ---- super ramps (TemplateData/ramps.js): a timed push. The game's FSM adds zforce (+z) and yforce (-y, ten times
    // zforce) to the ball every physics step from these variables, so writing them is an impulse the game itself applies:
    // forward until the speed reaches the target, upward for the launch, then the game's values come back.
    var boost = null;
    // The push variables found by the heap scan can be empty (an empty list passed the old truthiness check, so the
    // launch "fired" into nothing) or stale objects that no longer hold the game's values. Check them before every
    // launch and rescan when they are gone, instead of silently pushing nothing.
    function livePushVars(name) { var u = heapU32(), k = varKlass.float; if (!u) return []; return (H.vars[name] || []).filter(function (a) { return headerOk(a) && (!k || u[a >> 2] === k); }); }
    var lastPushRescan = -1e9;
    function lostPushVars(why) {
        var now = performance.now(); if (now - lastPushRescan < 3000) return; lastPushRescan = now;
        H.vars.zforce = []; H.vars.yforce = []; varKlass.float = 0; rediscoverTries = 0;
        note("super ramp: push variables " + why + ", rescanning");
        if (!discover) discoverHeap();
    }
    function startBoost(speedMul, upMul, maxMs, upMs) {
        if (nether || !gameRunning || boost) return false;
        var zs = livePushVars("zforce"), ys = livePushVars("yforce");
        if (!zs.length || !ys.length) { lostPushVars("missing"); return false; }
        H.vars.zforce = zs; H.vars.yforce = ys;
        var z0 = fsmFloat("zforce"), y0 = fsmFloat("yforce"), v0 = Math.max(6, SlopeModSpeed());
        if (!(z0 > 0 && z0 < 1000) || !y0 || Math.abs(y0) > 20000) { lostPushVars("stale (z " + z0 + ", y " + y0 + ")"); return false; }
        // yforce is the game's downward hold (ten times zforce, 24..110 -> 240..1100 N on 30 kg); the launch turns it
        // upward and multiplies it: upMul 4 is about 90 u/s^2 net upward, 25 u/s after a quarter second
        boost = { z0: z0, y0: y0, target: v0 * speedMul, up: Math.max(Math.abs(y0), 600) * upMul, t0: performance.now(), maxMs: maxMs || 350, upMs: upMs || 250 };
        return true;
    }
    function SlopeModSpeed() { return Math.sqrt(ballVel[0] * ballVel[0] + ballVel[1] * ballVel[1] + ballVel[2] * ballVel[2]); }
    function stepBoost() {
        if (!boost) return;
        var el = performance.now() - boost.t0;
        var fwdDone = el > boost.maxMs || (el >= 50 && SlopeModSpeed() >= boost.target), upDone = el > boost.upMs;
        if (nether || !gameRunning || (fwdDone && upDone)) { writeFloatVar("zforce", boost.z0); writeFloatVar("yforce", boost.y0); boost = null; return; }
        // the shove closes the remaining speed gap in about a tenth of a second (F = m dv / dt), so a slow headless frame
        // with many physics steps inside it overshoots no more than a fast one
        var need = Math.max(0, boost.target - SlopeModSpeed()) * BALL_MASS / 0.1;
        writeFloatVar("zforce", fwdDone ? boost.z0 : Math.max(boost.z0, Math.min(4800, need)));
        writeFloatVar("yforce", upDone ? boost.y0 : boost.up);                           // and up for a fixed quarter second: the launch
    }
    var piecePtr = null;                   // per piece variable: its flat / P / N prefab pointers, read once from <var>Flat / <var>P / <var>N
    function writeVariants(dir) {          // the prefab every course piece spawns from until the next hold: flat, or its helicoid of +RATE / -RATE
        if (!piecePtr) {
            var table = {};
            for (var i = 0; i < PIECE_VARS.length; i++) {
                var v = PIECE_VARS[i], p0 = readGoVar(v + "Flat"), p1 = readGoVar(v + "P"), p2 = readGoVar(v + "N");
                if (!(p0 && p1 && p2)) return;                                       // not discovered yet
                table[v] = { "0": p0, "1": p1, "-1": p2 };
            }
            if (readGoVar("ModBlock") !== table.ModBlock["0"]) return;              // not the layout we expect
            piecePtr = table; note("piece prefabs: " + PIECE_VARS.length + " variables, flat block " + table.ModBlock["0"]);
        }
        for (var k = 0; k < PIECE_VARS.length; k++) writeGoVar(PIECE_VARS[k], piecePtr[PIECE_VARS[k]][String(dir)]);
    }
    var writeBlockChoice = writeVariants;
    function setSectionDelay(v) {
        var f = heap32(), objs = H.vars.ModSectionDelay; if (!f || !objs || !objs.length) return;
        for (var i = 0; i < objs.length; i++) f[(objs[i] + 24) >> 2] = v;
        sectionDelayWritten = v;
    }
    function stepTrack(playing) {
        stepBoost();                       // always: a boost left running while the track was not ready blocked every later launch
        if (!piecePtr && !gameRunning) writeVariants(0);  // cache the prefab table before opening play
        if (!trackReady()) { if (playing) povBallFallback(); return; }
        if (playing) trackBall();
        if (nether) writeFloatVar("ModNoTowers", 1);
        var nowT = performance.now(); if (lastFrameT) frameDt = frameDt * 0.9 + Math.min(0.1, (nowT - lastFrameT) / 1000) * 0.1; lastFrameT = nowT;
        // Release one spawn step per frame during live play, including straight
        // tracks. Hidden stack construction still uses the original burst path.
        var perFrame = gameRunning && !build && !restartSeq && (sectionDelayOverride === null || sectionDelayOverride > 0);
        writeFloatVar("ModHold", perFrame ? 1000 : 0);               // every spawner step re-arms its Wait from this: 0 = burst, 1000 s = hold
        setSectionDelay(0);                                          // ...and the mod releases one step per frame (the step re-arms before any further update)
        if (playing) resolveRig();
        if (playing && !sideWorld()) parkKillZone(true);
        if (playing && nether && !netherFlight && window.SlopeNether && SlopeNether.touchesPortal(ballPos)) {
            enterOverworld();
            return [0, 0, 0, 1];
        }
        if (playing && stepDeepFall(nowT)) return gravityMode === "off" ? [0, 0, 0, 1] : (track && track.camQ);
        if (gravityMode === "off" || !playing || !track) {
            setTrackBadge(playing && sideWorld() ? (nether ? "Nether" : "Overworld") : "");
            if (gravWritten) writeGravity(0, G0, 0);
            if (autopilot && playing && gravityMode === "off") { trackBall(); if (ballPos) { var wantS = ballPos[0] > 5.6 ? "ArrowLeft" : ballPos[0] < 4.4 ? "ArrowRight" : null; if (wantS !== autoKey) { if (autoKey) keyEvent("keyup", autoKey, autoKey === "ArrowLeft" ? 37 : 39); if (wantS) keyEvent("keydown", wantS, wantS === "ArrowLeft" ? 37 : 39); autoKey = wantS; } } }   // test: straight-lane autopilot
            if (track && gravityMode === "off") { writeSpawnRot(spawnQ(0)); writeQuatVar("ModQ1", spawnQ(0)); writeBlockChoice(0); writeRigQ([0, 0, 0, 1]); if (sideWorld()) parkKillZone(false); if (vlen(track.dApplied) > 0) { shiftSpawnBy(v3(track.dApplied, -1)); track.dApplied = [0, 0, 0]; } }
            return;
        }
        trackBall(); watchSpawner();
        if (H.spawnLive < 0) return;                                       // not until the live spawn record has shown itself
        parkKillZone(true);                                                // the kill box is a child of the spawner and would rotate into the lane
        if (!ballPos) return;
        var sb = vdot(ballPos, FWD0), th = sectionRollAt(sb), fr = track.exitFrame || frameAxes(th);
        stepAutopilot(sb, fr);
        // Use the supporting collider's bank when grounded; the section roll
        // alone ignores banks and the small facets built into the mesh.
        var ground = window.SlopeTrackGround && SlopeTrackGround.at(ballPos, fr.n);
        if (ground) { track.fallSince = 0; track.exitFrame = null; fr = frameAxes(th); }
        // A rolled lane can throw the ball sideways or up. Only turn gravity
        // back toward the world floor after the ball has left the lane envelope
        // and kept moving away. Keep left/right aligned with the held view.
        var sec = sectionAt(sb), offAxis = vsub(ballPos, sec ? sec.center : [LANE_HALF, 0, 0]);
        var fallDistance = Math.hypot(offAxis[0], vdot(offAxis, N0));
        if (!ground && fallDistance > 36) {
            if (!track.fallSince) { track.fallSince = nowT; track.fallDistance = fallDistance; }
            if (!track.exitFrame && nowT - track.fallSince > 220 && fallDistance > track.fallDistance + 4) {
                track.exitFrame = fr; track.exitAt = nowT;
            }
        } else track.fallSince = 0;
        var forceFrame = ground ? frameAxes(ground.bank) : fr;
        // --- force compensation: the game pushes along world y / z / x; the frame rotates those axes
        var zf = fsmFloat("zforce"), yf = fsmFloat("yforce"), sL = fsmFloat("SteerForceLeft"), sR = fsmFloat("SteerForceRight");
        var steer = (keysHeld.left ? sL : 0) + (keysHeld.right ? sR : 0);
        var g = v3(forceFrame.yh, G0);
        g = vadd(g, v3(vsub(forceFrame.zh, [0, 0, 1]), zf / BALL_MASS));
        g = vadd(g, v3(vsub(forceFrame.yh, [0, 1, 0]), yf / BALL_MASS));
        if (track.exitFrame) {
            var blend = Math.min(1, (nowT - track.exitAt) / 750);
            g = vadd(v3(g, 1 - blend), [0, G0 * blend, 0]);
        }
        g = vadd(g, v3(vsub(forceFrame.xh, [1, 0, 0]), steer / BALL_MASS));
        writeGravity(g[0], g[1], g[2]);
        // Native transform actions mark the camera dirty and run after physics.
        // Raw writes into the rig's stale local record never rolled the rendered view.
        track.camQ = fr.R.slice();
        var deg = Math.round(rollAt(sb) * 180 / Math.PI), rolling = rollingAt(sb);
        var label = rolling ? "rolling " + deg + "°" : (deg % 360 === 0 ? "" : deg + "°");
        setTrackBadge(label);
        return fr.R;
    }
    function setTrackBadge(label) {
        if (gravBadge && gravBadge.textContent !== label) { gravBadge.textContent = label; gravBadge.classList.toggle("on", !!label); }
    }
    // The fall-out box hangs under the spawner; with the spawner rolled it can cut through the lane.
    // Straight tracks (including the Nether) leave it at its native position.
    function parkKillZone(park) {
        var f = heap32(); if (!f) return;
        if (H.kill < 0) return;                                            // found by discoverHeap (-2: not there)
        var a = H.kill;
        if (Math.abs(f[a] - 0.125) < 0.01 && Math.abs(f[a + 2] - 18.779) < 0.01) {
            var want = park ? -5000 : -5.15;
            if (Math.abs(f[a + 1] - want) > 0.01) f[a + 1] = want;
        }
    }
    // "Always Show Speed Trail" (settings): tools/patch_trail.py gave the Sphere FSM a ModTrailAlways bool and
    // states that keep the speed-up trail on. The FSM keeps the bool across restarts; it is sent only during a
    // live run, since the menu's "start game" state holds the ball still and must not be left early.
    var KEY_TRAIL = "slope-mod.alwaysTrail";
    var alwaysTrail = lsGet(KEY_TRAIL) === "true", trailSent = false;
    function syncTrail() {
        if (alwaysTrail === trailSent || !gameRunning || build || restartSeq) return;
        if (setState(SPHERE, alwaysTrail ? "Mod Trail Always On" : "Mod Trail Always Off")) trailSent = alwaysTrail;
    }
    // Ball POV (Settings checkbox): the follow camera sits inside the ball and looks ahead along
    // the ball's velocity, with the course frame's "up" as its up. The camera state reads the Sphere's position
    // itself each LateUpdate, so the offset is just a lift along "up".
    var KEY_POV = "slope-mod.ballPov";
    var ballPov = lsGet(KEY_POV) === "true", povDir = null, povTime = 0;
    function povLookQ(fw, up) {               // Unity rotation whose +z is fw and +y is up (fw, up orthonormal)
        var r = [up[1] * fw[2] - up[2] * fw[1], up[2] * fw[0] - up[0] * fw[2], up[0] * fw[1] - up[1] * fw[0]];
        var m00 = r[0], m01 = up[0], m02 = fw[0], m10 = r[1], m11 = up[1], m12 = fw[1], m20 = r[2], m21 = up[2], m22 = fw[2];
        var t = m00 + m11 + m22, s;
        if (t > 0) { s = 0.5 / Math.sqrt(t + 1); return [(m21 - m12) * s, (m02 - m20) * s, (m10 - m01) * s, 0.25 / s]; }
        if (m00 > m11 && m00 > m22) { s = 2 * Math.sqrt(1 + m00 - m11 - m22); return [0.25 * s, (m01 + m10) / s, (m02 + m20) / s, (m21 - m12) / s]; }
        if (m11 > m22) { s = 2 * Math.sqrt(1 + m11 - m00 - m22); return [(m01 + m10) / s, 0.25 * s, (m12 + m21) / s, (m02 - m20) / s]; }
        s = 2 * Math.sqrt(1 + m22 - m00 - m11); return [(m02 + m20) / s, (m12 + m21) / s, 0.25 * s, (m10 - m01) / s];
    }
    function povCamera(frame) {               // Unity finds the ball; JS only needs velocity for the look direction
        var up = qrot(frame, N0), sp = Math.sqrt(ballVel[0] * ballVel[0] + ballVel[1] * ballVel[1] + ballVel[2] * ballVel[2]);
        var ahead = ballPos && sp > 2 ? [ballVel[0] / sp, ballVel[1] / sp, ballVel[2] / sp] : [FWD0[0], FWD0[1], FWD0[2]];
        var now = performance.now(), mix = motionMix(Math.min(.1, (now - povTime) / 1000), .2);
        povDir = povDir ? vadd(v3(povDir, 1 - mix), v3(ahead, mix)) : ahead;
        povTime = now;
        var d = vdot(povDir, up), fw = [povDir[0] - up[0] * d, povDir[1] - up[1] * d, povDir[2] - up[2] * d];
        var n = Math.sqrt(fw[0] * fw[0] + fw[1] * fw[1] + fw[2] * fw[2]);
        if (n < 0.05) { fw = [FWD0[0], FWD0[1], FWD0[2]]; d = vdot(fw, up); fw = [fw[0] - up[0] * d, fw[1] - up[1] * d, fw[2] - up[2] * d]; n = Math.sqrt(fw[0] * fw[0] + fw[1] * fw[1] + fw[2] * fw[2]) || 1; }
        fw = [fw[0] / n, fw[1] / n, fw[2] / n];
        // keep the velocity's pitch (down a slope the view looks down it), but never past 60 degrees off the plane
        var pitch = Math.max(-0.85, Math.min(0.85, vdot(povDir, up) / (Math.sqrt(vdot(povDir, povDir)) || 1))), c = Math.sqrt(1 - pitch * pitch);
        var look = [fw[0] * c + up[0] * pitch, fw[1] * c + up[1] * pitch, fw[2] * c + up[2] * pitch];
        var camUp = [up[0] * c - fw[0] * pitch, up[1] * c - fw[1] * pitch, up[2] * c - fw[2] * pitch];
        // the "Mod follow roll" camera state already reads Sphere's live position natively (patch_camera.py), so the
        // offset is only the small lift above the ball's centre: adding a ball-minus-rig term shifted the view sideways
        var off = [up[0] * 0.2, up[1] * 0.2, up[2] * 0.2];
        return [off, povLookQ(look, camUp)];
    }
    function setBallPov(on) {
        ballPov = !!on; lsSet(KEY_POV, ballPov); povDir = null; povTime = 0; povWritten = false; cameraMisses = 0;
        syncCrosshair(false);
        var el = document.getElementById("hud-pov"); if (el) el.checked = ballPov;
    }
    // Show the crosshair only while the native follow camera confirms a Ball POV frame.
    var crosshairEl = null, crosshairOn = false;
    function syncCrosshair(want) {
        if (want === crosshairOn) return;
        crosshairOn = want;
        if (!crosshairEl) {
            crosshairEl = document.createElement("div");
            crosshairEl.className = "pov-crosshair";
            document.body.appendChild(crosshairEl);
        }
        crosshairEl.classList.toggle("on", want);
    }
    function setAlwaysTrail(on) {
        alwaysTrail = !!on; lsSet(KEY_TRAIL, alwaysTrail);
        var el = document.getElementById("hud-trail"); if (el) el.checked = alwaysTrail;
        syncTrail();
    }

    function setGravityMode(m) {
        if (GRAVITY_MODES.indexOf(m) < 0) m = "off";
        nextGravityMode = m; lsSet(KEY_GRAVITY, m); refreshStackNote();
        if (gameRunning && m !== gravityMode) trackNotice("Track change applies to the next run. Press R to restart now.", 4500);
    }
    ["keydown", "keyup"].forEach(function (type) {
        window.addEventListener(type, function (e) {
            var t = e.target; if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT")) return;
            var down = type === "keydown", k = e.key;
            if (k === "ArrowLeft" || k === "a" || k === "A" || k === "q" || k === "Q") keysHeld.left = down;
            else if (k === "ArrowRight" || k === "d" || k === "D") keysHeld.right = down;
        }, true);
    });
    window.addEventListener("blur", function () { keysHeld.left = keysHeld.right = false; });
    // stuck steering keys: when left/right are mashed, a key's down and up can land in the same Unity frame and the
    // engine keeps the key held. After every real release, repeat the keyup a few frames later while it is still up.
    var STEER_CODES = { ArrowLeft: 37, ArrowRight: 39, KeyA: 65, KeyD: 68, KeyQ: 81 }, steerDown = {};
    function resendKeyup(code, key) {
        if (steerDown[code] || autopilot) return;
        var e = new KeyboardEvent("keyup", { key: key, code: code, bubbles: true, cancelable: true }), kc = STEER_CODES[code];
        try { Object.defineProperty(e, "keyCode", { get: function () { return kc; } }); Object.defineProperty(e, "which", { get: function () { return kc; } }); } catch (x) {}
        document.dispatchEvent(e);
    }
    ["keydown", "keyup"].forEach(function (type) {
        window.addEventListener(type, function (e) {
            if (!e.isTrusted || !STEER_CODES[e.code]) return;
            var t = e.target; if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT")) return;
            if (type === "keydown") { steerDown[e.code] = true; return; }
            steerDown[e.code] = false;
            var code = e.code, key = e.key;
            [50, 150, 400].forEach(function (ms) { setTimeout(function () { resendKeyup(code, key); }, ms); });
        }, true);
    });
    window.addEventListener("blur", function () { steerDown = {}; });

    // ======================================================================
    // 4. HUD
    // ======================================================================
    // Unity registers capture-phase key listeners on window that call
    // preventDefault() on every key event, which kills typing in any page
    // input. This listener is registered first (mod.js loads before the Unity
    // loader), so it can shield the HUD's input: events aimed at it stop here.
    ["keydown", "keypress", "keyup"].forEach(function (type) {
        window.addEventListener(type, function (e) {
            var t = e.target;
            if (!t || !t.closest || !t.closest("#hud")) return;
            // Returning focus to the closed menu button must still allow play.
            if (t.id === "mod-menu-button" && !(modMenu && modMenu.open) && /^(ArrowLeft|ArrowRight|[aAdDqQrRfFvVlL])$/.test(e.key)) return;
            e.stopImmediatePropagation();
            if (type !== "keydown") return;
            // The shield also stops events reaching target/document listeners, so handle
            // menu shortcuts here before returning control to the browser.
            if (e.key === "Escape" && modMenu && modMenu.open) { e.preventDefault(); modMenu.close(); }
            else if (e.key === "Escape" || (e.key === "Enter" && t.tagName !== "BUTTON" && t.type !== "checkbox")) { e.preventDefault(); t.blur(); }
        }, true);
    });

    var game = null;
    var hud, timerEl, fsBtn, stackInput, musicSel, gravSel, modMenu;
    var startedAt = Date.now();
    var hideTimer = null;

    function pad(n) { return (n < 10 ? "0" : "") + n; }
    function tickTimer() {
        if (!timerEl) return;
        var s = Math.floor((Date.now() - startedAt) / 1000);
        var m = Math.floor(s / 60); s %= 60;
        var h = Math.floor(m / 60); m %= 60;
        timerEl.textContent = (h ? h + ":" : "") + pad(m) + ":" + pad(s);
    }

    function showHud() {
        if (!hud) return;
        hud.classList.remove("hidden");
        clearTimeout(hideTimer);
        hideTimer = setTimeout(function () {
            var ae = document.activeElement;
            if (modMenu && modMenu.open) return;
            if (ae && hud.contains(ae) && ae.tagName !== "BUTTON") return;   // keep it visible while choosing
            hud.classList.add("hidden");
        }, 2500);
    }

    // Render distance queues track in the native spawner, which services the
    // request only after finishing its current lap. The distance changes how
    // early a section is built, not its layout or the ball's speed/score.
    var KEY_VIEW = "slope-mod.viewDist", VIEW_MAX = 50;
    var viewDist = (function () { var n = parseInt(lsGet(KEY_VIEW), 10); return (n >= 1 && n <= VIEW_MAX) ? n : 1; })();
    var aheadLeft = 0;
    function readTrackCounter(name) {
        var u = heapU32(), objs = H.vars[name];
        if (!u || !varKlass.int || !objs || !objs.length) return null;
        var best = null;
        for (var i = 0; i < objs.length; i++) {
            if (u[objs[i] >> 2] !== varKlass.int) continue;
            var v = u[(objs[i] + 24) >> 2] | 0;
            if (v >= 0) best = best === null ? v : Math.max(best, v);
        }
        return best;
    }
    function writeScore(n, relative) {
        // Coins and the Nether carry share the game's own FsmInt score.
        var u = heapU32(), objs = H.vars.Score;
        if (!u || !varKlass.int || !objs || !gameRunning) return 0;
        var changed = 0;
        for (var i = 0; i < objs.length; i++) {
            var a = objs[i], k = (a + 24) >> 2;
            if (u[a >> 2] !== varKlass.int) continue;
            u[k] = Math.max(0, (relative ? u[k] | 0 : 0) + (n | 0)); changed++;
        }
        return changed;
    }
    function stepAhead() {
        var u = heapU32(), objs = H.vars.ModHorizon;
        if (!u || !varKlass.int || !objs || !objs.length) return;
        var laps = readTrackCounter("LapsComplete"), generated = readTrackCounter("ModGeneratedLaps");
        var active = gameRunning && !build && !restartSeq && gravityMode === "off" && viewDist > 1;
        var horizon = active && laps !== null ? laps + viewDist - 1 : 0;
        for (var i = 0; i < objs.length; i++) {
            var a = objs[i];
            if (u[a >> 2] === varKlass.int && u[(a + 24) >> 2] !== horizon) u[(a + 24) >> 2] = horizon;
        }
        aheadLeft = generated === null ? 0 : Math.max(0, horizon - generated);
    }
    function setViewDist(n) {
        n = parseInt(n, 10);
        if (!(n >= 1)) n = 1;
        if (n > VIEW_MAX) n = VIEW_MAX;
        viewDist = n; lsSet(KEY_VIEW, n);
        var rng = document.getElementById("hud-view"), val = document.getElementById("hud-view-val");
        if (rng && String(rng.value) !== String(n)) rng.value = n;
        if (val) val.textContent = n;
    }

    // Show FPS: a frame counter appended to the hint in the top bar ("... | 60 FPS"), only running while the box is checked.
    var KEY_FPS = "slope-mod.showFps";
    function initFpsCounter() {
        var box = document.getElementById("hud-fps"), hint = document.querySelector(".hud-hint");
        if (!box || !hint) return;
        var out = document.createElement("span"); out.id = "hud-fps-val"; out.className = "hud-fps";out.style.display = "none"; hint.parentNode.insertBefore(out, hint.nextSibling);
        var on = false, frames = 0, last = 0;
        function loop(t) {
            if (!on) return;
            frames++;
            if (!last) last = t;
            if (t - last >= 500) {
                var pacing = window.SlopePerformance && SlopePerformance.stats();
                out.textContent = paused ? "| Paused" : pacing && pacing.fps ? "| " + Math.round(pacing.fps) + " FPS · 1% low " + Math.round(pacing.low1Fps) : "| ... FPS";
                out.title = "Frame pacing over the last 300 rendered frames";
                frames = 0; last = t;
            }
            requestAnimationFrame(loop);
        }
        function set(v) {
            v = !!v; box.checked = v; lsSet(KEY_FPS, v ? "1" : "0");
            if (v === on) return;
            on = v; out.style.display = v ? "" : "none"; frames = 0; last = 0; out.textContent = "| ... FPS";
            if (v) requestAnimationFrame(loop);
        }
        box.addEventListener("change", function () { set(box.checked); });
        set(lsGet(KEY_FPS) === "1");
    }
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", initFpsCounter); else initFpsCounter();

    // Schedule through the browser's display-synced animation frames. The optional
    // frame cap can skip refreshes. Use the real clock so pause and resume still render.
    var KEY_CAP = "slope-mod.frameCap";
    var capStep = parseInt(lsGet(KEY_CAP), 10);
    if (!(capStep >= 1 && capStep <= 25)) capStep = 25;
    var resetPacer;
    (function installFramePacer() {
        var rawRaf = window.requestAnimationFrame.bind(window), rawCaf = window.cancelAnimationFrame.bind(window);
        var queue = new Map(), running = null, nextId = 1, frame = 0, epoch = 0, due = 0;
        function interval() { return capStep >= 25 ? 0 : 1000 / (capStep * 10); }
        function deliver(t, now) {
            var iv = interval();
            // Carry phase through short rounding/refresh mismatches, but don't catch up by
            // running duplicate frames after an idle tab or a long renderer stall.
            due = !iv ? 0 : due && now - due < iv ? due + iv : now + iv;
            var q = running = queue; queue = new Map();
            q.forEach(function (cb) { try { cb(t); } catch (e) { setTimeout(function () { throw e; }, 0); } });
            running = null;
            kick();
        }
        function kick() {
            if (!queue.size || frame) return;
            var generation = epoch;
            frame = rawRaf(function (t) {
                if (generation !== epoch) return;
                frame = 0;
                var now = realPerfNow();
                if (interval() && now + 0.8 < due) { kick(); return; }
                deliver(t, now);
            });
        }
        resetPacer = function () {
            epoch++; due = 0;
            if (frame) rawCaf(frame);
            frame = 0; kick();
        };
        document.addEventListener("visibilitychange", resetPacer);
        window.requestAnimationFrame = function (cb) {
            var id = -(nextId++); queue.set(id, cb); kick(); return id;
        };
        window.cancelAnimationFrame = function (id) {
            if (id >= 0) { rawCaf(id); return; }
            queue.delete(id); if (running) running.delete(id);
        };
    })();
    function initFrameSettings() {
        var cap = document.getElementById("hud-cap"), val = document.getElementById("hud-cap-val");
        if (cap) {
            var show = function () { if (val) val.textContent = capStep >= 25 ? "Unlimited" : String(capStep * 10); };
            cap.value = capStep; show();
            cap.addEventListener("input", function () { capStep = parseInt(cap.value, 10) || 25; lsSet(KEY_CAP, capStep); show(); resetPacer(); });
        }
    }
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", initFrameSettings); else initFrameSettings();

    // Version picker: versions.js builds #hud-version asynchronously from versions/index.json; mark known-broken
    // releases (by tag prefix) whose index entry does not say so.
    var BROKEN_TAGS = ["v115"];
    function markBrokenVersions() {
        var sel = document.getElementById("hud-version");
        if (!sel) return false;
        Array.prototype.forEach.call(sel.options, function (o) {
            var hit = BROKEN_TAGS.some(function (t) { return o.value === t || o.value.indexOf(t + "-") === 0; });
            if (hit && !/BROKEN/.test(o.textContent)) o.textContent = "⚠ " + o.textContent + " – BROKEN";
        });
        return true;
    }
    (function waitVersionPicker(n) {
        if (!markBrokenVersions() && n < 120) setTimeout(function () { waitVersionPicker(n + 1); }, 500);
    })(0);

    function setStackTarget(n) {
        n = parseInt(n, 10);
        if (!(n >= 1)) n = 1;
        if (n > STACK_MAX) n = STACK_MAX;
        stackTarget = n;                                // applies at the next run, restart or R
        lsSet(KEY_STACK, n);
        if (stackInput && String(stackInput.value) !== String(n)) stackInput.value = n;
        refreshStackNote();
    }

    function toggleFullscreen() {
        // the whole page goes fullscreen (not just the canvas) so the HUD stays usable
        if (document.fullscreenElement) {
            if (document.exitFullscreen) document.exitFullscreen();
            return;
        }
        var root = document.documentElement;
        if (root.requestFullscreen) root.requestFullscreen().catch(function () { /* denied */ });
    }

    function isCleanTitle(draws) {
        // Some viewport sizes emit a different UI sequence with no world draws.
        if (gameRunning || !draws.length || draws.length >= 40) return false;
        for (var i = 0; i < draws.length; i++) if (draws[i] > 300) return false;
        return draws.indexOf(42) >= 0 && draws.indexOf(48) >= 0;
    }
    function findTitleStart() {
        // Unity can still draw world geometry before the title UI (for example,
        // 2304 indices and a 4-vertex pass on return from the Nether). Match
        // the contiguous title UI itself rather than requiring an empty world.
        if (gameRunning) return -1;
        for (var k = 0; k < TITLE_UI_SIGS.length; k++) {
            var sig = TITLE_UI_SIGS[k];
            for (var i = 0; i <= titleDraws.length - sig.length; i++) {
                var j = 0;
                while (j < sig.length && titleDraws[i + j].indexOf(sig[j] + "@") === 0) j++;
                if (j === sig.length) return i;
            }
        }
        return -1;
    }
    window.SlopeMod = {
        blockedCount: function () { return blockedCount; },
        stackTarget: function () { return stackTarget; },
        courseBatches: function () { return lastCourseCount; },
        log: function () { return debugLog.slice(); },
        frame: function () { return frameNo; },
        overMenu: function () { return overMenu; },   // on the game-over screen (OVER_UI_SIG)
        inMenu: function () { return titleMenu || overMenu; },
        stats: function () { return { builds: builds, resetsSent: resetsSent, deaths: deaths, restarts: restarts, stuckRestarts: stuckRestarts, renderDistance: viewDist, aheadLeft: aheadLeft, building: !!build, restarting: !!restartSeq, running: gameRunning, phase: build ? build.phase : restartSeq ? restartSeq.phase : null, frame: frameNo, fps: perf.fps, frameMs: perf.frameMs, worstMs: perf.worstMs, worstGap: Math.round(worstGap), worstGapFrame: worstGapFrame, bigGaps: bigGaps.slice(), music: musicId, shaders: window.SlopeShaders ? SlopeShaders.stats() : null }; },
        setStack: setStackTarget,
        setLaps: function (n) { LAPS_PER_COURSE = n; },
        setMusic: setMusic,
        music: function () { return musicId; },
        mort: function () { return mortEnabled; },
        julien: function () { return julienEnabled; },
        setMort: setMort,
        setJulien: setJulien,
        setGravity: setGravityMode,
        setTwistQueue: function (q) { twistQueue = q.slice(); },   // degrees per upcoming lap, 0 = straight
        setLaneHalf: function (v) { LANE_HALF = +v; },               // debug/test
        setSpawnerState: function (name) { setState(SPAWNER, name); },   // debug/test: jump the spawner to a state (e.g. a section) at its current spawn point
        setCameraOffset: function (v) { CAMERA_OFFSET = v ? v.slice() : [0, 3.0560860633850098, -1.2071590423583984]; },   // debug/test: the follow camera's offset in the course frame (null = the game's own)
        setSectionDelay: function (v) { sectionDelayOverride = v; },   // debug/test (null = automatic)
        key: function (type, k) { keyEvent(type, k, k === "ArrowLeft" ? 37 : 39); },   // debug/test
        setAutopilot: function (on) { autopilot = !!on; if (!on && autoKey) { keyEvent("keyup", autoKey, autoKey === "ArrowLeft" ? 37 : 39); autoKey = null; } },
        frameDt: function () { return frameDt; },
        pause: function (on) { setPaused(on === undefined ? !paused : on); return paused; },
        freecam: function (on) { return setFreecam(on === undefined ? !freecam : on); },   // debug: freeze the ball, free the camera
        freecamPose: function () { return freecamCam; },                                    // the held camera pose ({offset, rotation}), for future controls
        paused: function () { return paused; },
        isPlaying: function () { return gameRunning && !build && !restartSeq; },
        speed: function () { return Math.sqrt(ballVel[0] * ballVel[0] + ballVel[1] * ballVel[1] + ballVel[2] * ballVel[2]); },
        score: function () { return readTrackCounter("Score"); },
        nether: function () { return nether; },
        netherFlight: fallPhase,
        netherBase: function () { return sawCity ? CITY_BASE : FIGURE_BASE; },
        netherScene: function () { return nether && !build && !restartSeq && !overMenu && !titleMenu; },
        overworldScene: function () { return overworld && !build && !restartSeq && !overMenu && !titleMenu; },
        overworld: function () { return overworld; },
        portalBlend: portalBlend,
        ballPosition: function () { return ballPos; },
        moveRampCollider: moveRampCollider,
        boost: startBoost,                     // boost(speedMul, upMul, maxMs, upMs): the super ramps' launch (TemplateData/ramps.js)
        boosting: function () { return !!boost; },
        addScore: function (n) { return writeScore(n, true); },
        spawnTrace: function () { return spawnTrace.slice(); },
        profileScans: function () { var r = {}, t; t = performance.now(); findTriple(0, G0, 0); r.triple = Math.round(performance.now() - t); t = performance.now(); nearSeqMulti([[[PITCH_SX, 0, 0, PITCH_CX], 3e-4], [[0, 0, 0, 1, 5, 6.482, -4.737, 1, 1, 1], 2e-3], [[0.43559, 0, 0, 0.90015, 0, 3.056, -1.207, 1, 1, 1], 3e-4]]); r.near3 = Math.round(performance.now() - t); t = performance.now(); nearSeq([PITCH_SX, 0, 0, PITCH_CX], 3e-4); r.near1 = Math.round(performance.now() - t); t = performance.now(); ["zforce", "yforce", "SteerForceLeft", "SteerForceRight", "ModSectionDelay"].forEach(findStringObjects); r.strings5 = Math.round(performance.now() - t); t = performance.now(); findFsmFloatsMulti(["zforce", "yforce", "SteerForceLeft", "SteerForceRight", "ModSectionDelay"]); r.multi = Math.round(performance.now() - t); return r; },
        fsmGet: function (name) { var f = heap32(); return varObjects(name, findFsmFloats(name)).map(function (a) { return [a, f[(a + 24) >> 2]]; }); },
        fsmGetInt: function (name) { var u = heapU32(); return varObjects(name, findFsmFloats(name)).map(function (a) { return [a, u[(a + 24) >> 2] | 0]; }); },
        fsmSet: function (name, v) { var f = heap32(), objs = varObjects(name, findFsmFloats(name)); objs.forEach(function (a) { f[(a + 24) >> 2] = v; }); return objs.length; },
        setTwistParams: function (o) { if (o.at) TWIST_AT = o.at; },   // debug/test
        roll: function () { return track && ballPos ? +(rollAt(vdot(ballPos, FWD0)) * 180 / Math.PI).toFixed(1) : null; },
        track: function () { var f = heap32(); return { mode: gravityMode, heap: { grav: H.grav.length, spawn: H.spawn.length, spawnLive: H.spawnLive, spawnCache: H.spawnCache, rigCands: H.rigCands ? H.rigCands.length : -1, rig: H.rig, chase: H.chase, ball: H.ball, vars: Object.keys(H.vars).map(function (k) { return k + ":" + H.vars[k].length; }) }, pos: ballPos, vel: ballVel.map(function (v) { return +v.toFixed(1); }), s: ballPos ? +vdot(ballPos, FWD0).toFixed(1) : null, sections: track ? track.sections.length : 0, latErr: autoErr, latPred: autoPred, jobs: track ? track.jobs.map(function (j) { return [Math.round(j.s0), j.dir, j.blocks]; }) : null, hold: fsmFloat("ModHold"), delay: fsmFloat("ModSectionDelay"), running: gameRunning, build: !!build, restarting: !!restartSeq, roll: track ? +(track.roll * 180 / Math.PI).toFixed(1) : null, piecePtr: !!piecePtr, secHead: track ? track.sections.slice(0, 4).map(function (x) { return [Math.round(x.s0), +(x.a0 * 180 / Math.PI).toFixed(1), +(x.a1 * 180 / Math.PI).toFixed(1)]; }) : null, secTail: track ? track.sections.slice(-3).map(function (x) { return [Math.round(x.s0), +(x.a0 * 180 / Math.PI).toFixed(1), +(x.a1 * 180 / Math.PI).toFixed(1)]; }) : null, camQ: track ? track.camQ.map(function (v) { return +v.toFixed(2); }) : null, kill: H.kill, laps: track ? track.laps : 0, spawnPos: spawnPos(), spawnQ: (function () { var f = heap32(); return f && H.spawnLive >= 0 ? [f[H.spawnLive], f[H.spawnLive + 1], f[H.spawnLive + 2], f[H.spawnLive + 3]].map(function (v) { return +v.toFixed(3); }) : null; })(), dApplied: track ? track.dApplied.map(function (v) { return +v.toFixed(2); }) : null, rigPos: rigPos(), zforce: fsmFloat("zforce"), yforce: fsmFloat("yforce"), steer: [fsmFloat("SteerForceLeft"), fsmFloat("SteerForceRight")], grav: f && H.grav.length ? [f[H.grav[0]], f[H.grav[0] + 1], f[H.grav[0] + 2]].map(function (v) { return +v.toFixed(2); }) : null, keys: keysHeld }; },
        audio: function () { var a = audioEl; return a ? { paused: a.paused, time: a.currentTime, ready: a.readyState, src: a.src.split("/").pop(), error: a.error && a.error.code } : null; },
        restart: function () { if (game) requestRestart(false); },
        drawCounts: function () { return lastDraws.slice(); },   // test: index/vertex counts of the last frame's draw calls
        heapVars: function () { return H.vars; },   // test: the variable objects per FSM variable name
        varKlass: function () { return varKlass; },
        init: function (gameInstance) {
            game = gameInstance;
            hud = document.getElementById("hud");
            modMenu = document.getElementById("mod-menu");
            var menuButton = document.getElementById("mod-menu-button");
            if (modMenu && menuButton) {
                menuButton.addEventListener("click", function () { keyEvent("keyup", "ArrowLeft", 37); keyEvent("keyup", "ArrowRight", 39); modMenu.showModal(); menuButton.setAttribute("aria-expanded", "true"); showHud(); });
                document.getElementById("mod-menu-close").addEventListener("click", function () { modMenu.close(); });
                modMenu.addEventListener("close", function () { if (modMenu.open) return; menuButton.setAttribute("aria-expanded", "false"); menuButton.focus(); showHud(); });
                modMenu.addEventListener("click", function (e) { if (e.target === modMenu) { var r = modMenu.getBoundingClientRect(); if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) modMenu.close(); } });
            }
            [["hud-mort", mortEnabled, setMort], ["hud-julien", julienEnabled, setJulien], ["hud-trail", alwaysTrail, setAlwaysTrail], ["hud-pov", ballPov, setBallPov]].forEach(function (item) {
                var el = document.getElementById(item[0]); if (!el) return;
                el.checked = item[1]; el.addEventListener("change", function () { item[2](el.checked); });
            });
            timerEl = document.getElementById("hud-timer");
            fsBtn = document.getElementById("hud-fs");
            stackInput = document.getElementById("hud-stack");
            musicSel = document.getElementById("hud-music");
            gravSel = document.getElementById("hud-gravity");
            gravBadge = document.getElementById("hud-gravity-badge");
            if (gravSel) {
                gravSel.value = gravityMode;
                gravSel.addEventListener("change", function () { setGravityMode(gravSel.value); gravSel.blur(); });
                gravSel.addEventListener("focus", showHud);
                gravSel.addEventListener("blur", showHud);
            }

            var viewRange = document.getElementById("hud-view");
            if (viewRange) {
                viewRange.value = viewDist; var viewVal = document.getElementById("hud-view-val"); if (viewVal) viewVal.textContent = viewDist;
                viewRange.addEventListener("input", function () { setViewDist(viewRange.value); });
                viewRange.addEventListener("change", function () { viewRange.blur(); });
            }
            if (stackInput) {
                stackInput.value = stackTarget; refreshStackNote();
                stackInput.addEventListener("input", function () { setStackTarget(stackInput.value); });
                stackInput.addEventListener("change", function () { setStackTarget(stackInput.value); stackInput.blur(); });
                stackInput.addEventListener("focus", showHud);
                stackInput.addEventListener("blur", showHud);
            }
            if (musicSel) {
                musicSel.innerHTML = "";
                TRACKS.forEach(function (t) { var o = document.createElement("option"); o.value = t.id; o.textContent = t.name; musicSel.appendChild(o); });
                musicSel.value = musicId;
                musicSel.addEventListener("change", function () { setMusic(musicSel.value); musicSel.blur(); });
                musicSel.addEventListener("focus", showHud);
                musicSel.addEventListener("blur", showHud);
            }
            if (fsBtn) fsBtn.addEventListener("click", function () {
                toggleFullscreen();
                fsBtn.blur(); // give the keyboard back to the game
            });
            document.addEventListener("keydown", function (e) {
                var ae = document.activeElement;
                if (ae && (ae.tagName === "INPUT" || ae.tagName === "SELECT" || ae.tagName === "TEXTAREA")) return;
                if (e.ctrlKey || e.metaKey || e.altKey) return;
                // "freecam" starts with F (fullscreen) and R (restart): R right after F does not restart, and the
                // fullscreen toggle from that F is undone when the word completes
                var fk = e.key && e.key.length === 1 ? e.key.toLowerCase() : "", fnow = realPerfNow();
                if (fk) {
                    if (fnow - fcLastT > 1500) fcTyped = "";
                    fcLastT = fnow; fcTyped += fk;
                    if (FREECAM_WORD.indexOf(fcTyped) !== 0) fcTyped = fk === "f" ? "f" : "";
                    if (fcTyped === "f") fcFsBefore = !!(document.fullscreenElement || document.webkitFullscreenElement);
                    if (fcTyped === FREECAM_WORD) {
                        fcTyped = "";
                        if (!!(document.fullscreenElement || document.webkitFullscreenElement) !== fcFsBefore) toggleFullscreen();
                        setFreecam(!freecam); return;
                    }
                }
                if (e.key === "f" || e.key === "F") toggleFullscreen();
                else if (e.key === "r" || e.key === "R") { if (fcTyped === "fr") return; if (freecam) setFreecam(false); if (paused) setPaused(false); requestRestart(false); }
                else if (e.key === "t" || e.key === "T") { if (freecam) setFreecamFrozen(!fcFrozen); else setPaused(!paused); }
            });
            window.addEventListener("blur", function () { /* keep the player's choice: no auto-resume, no auto-pause */ });
            ["mousemove", "touchstart"].forEach(function (ev) {
                document.addEventListener(ev, showHud, { passive: true });
            });
            setInterval(tickTimer, 1000);
            tickTimer();
            showHud();
        },
        // true once the loading bar and Unity's splash are gone (first full scene frame, or 8 s after load as a fallback)
        loaded: function () { return !!gameReadyAt && (sceneSeen || Date.now() - gameReadyAt > 8000); },
        onGameReady: function () {
            gameReadyAt = Date.now();
            startedAt = Date.now();
            setTimeout(discoverHeap, 0);
            setInterval(syncTrail, 500);
            tickTimer();
            showHud();
        }
    };
})();
