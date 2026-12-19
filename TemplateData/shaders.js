/* Slope mod: shader system. Post-processing of the game's finished frame,
 * plus a lighting stage that ray-marches against the game's depth buffer.
 *
 * Every requestAnimationFrame callback is wrapped, so after Unity's frame
 * callback returns (and before the browser composites the canvas) the
 * finished frame is run through the selected Light mode and Style, a chain
 * of full-screen passes; the last pass draws onto the canvas. The game's
 * own shaders are not touched. (The previous system rewrote every fragment
 * shader at compile time: it could only recolour pixels, failed per shader,
 * uploaded a uniform before every draw call and could not be changed once
 * the shaders were compiled.) Unity caches GL state and skips redundant
 * calls, so every piece of state the passes use is saved and restored.
 *
 * Styles (STYLES) recolour the frame: with Light = Normal the canvas is
 * copied into a texture (copyTexSubImage2D) and the passes read that.
 *
 * Light = Sunny / Night needs the scene's depth, which the canvas cannot
 * give, so while one of them is on the game's binds of the default
 * framebuffer are redirected to an offscreen framebuffer with a depth-
 * stencil texture (the game cannot tell: it binds null four times a frame
 * and never reads the binding back). The lighting pass reconstructs each
 * pixel's view-space position and normal from that depth, using the real
 * camera: Unity uploads unity_MatrixVP every frame as a vec4[4] uniform,
 * from which the near and far planes, the field of view and the camera's
 * world orientation are recovered (CAMERA below), so the sun and moon are
 * fixed in the world and stay put while the lane rolls. Against that depth
 * it traces, per pixel: a sky ray (procedural sky, sun or moon and stars),
 * a shadow ray toward the light (screen-space ray march), for Night a
 * reflection ray off the lane (screen-space reflections of the neon), and a
 * half-size pass marches toward the light through the sky mask for
 * volumetric light shafts. The lit frame then feeds the Style passes.
 *
 * A pass names a fragment shader (FRAG), the buffer it reads ("scene" is
 * the frame, "a"/"b"/"lit" are full-size, "h1".."h3" half-size), optional
 * second and third inputs, where it writes ("screen" is the canvas) and
 * parameters. The GLSL is ES 1.00 so it runs on WebGL 1 and 2 (WebGL 1
 * needs WEBGL_depth_texture for the lighting's depth; without it the
 * lighting still runs, without shadows and reflections). A compile or
 * link failure disables that style or light (the game keeps rendering)
 * and is counted in stats(). The raw GL entry points are captured here,
 * before mod.js wraps the same prototypes to count the game's draw calls,
 * so the passes are invisible to it. Load order: this file before mod.js,
 * both before the loader.
 *
 * Page API (window.SlopeShaders): styles(), style(), setStyle(id), next(),
 * lights(), light(), setLight(id), nextLight(), intensity(),
 * setIntensity(0..1), enabled(), setEnabled(b), define(id, {name,
 * passes}), passes(id), camera(), stats(). The HUD's Style / Light
 * selects and FX slider, the V key (style) and L key (light) are wired
 * here. Settings persist in localStorage.
 */
(function () {
    "use strict";

    var KEY_STYLE = "slope-mod.style", KEY_FX = "slope-mod.fx", KEY_LIGHT = "slope-mod.light", KEY_RAINBOW_OLD = "slope-mod.rainbow";
    var HUE_PERIOD = 3.5;         // seconds per rainbow cycle (what the old system did at 60 fps)
    var SPEED_REF = 40;           // ball speed (units/s, from SlopeMod.speed()) that counts as "fast" for speed-driven effects
    var ERROR_CHECK_EVERY = 60;   // frames between glGetError polls (each one is a round trip)
    var VP_UNIFORM = /unity_MatrixVP(\[0\])?$/;   // Unity's view-projection matrix: four vec4s (hlslcc_mtx4x4unity_MatrixVP, WebGL 2) or a mat4 (WebGL 1)
    // The course runs down a 45-degree slope: its axis and floor normal in world space (mod.js FWD0 / N0).
    // The sky's "up" is the lane's normal; the sun sits ahead of the player and off to one side, the moon on the other.
    var SKY_UP = [0, 0.70710678, 0.70710678];
    // (course axis + 0.5 lane-up + 0.25 right: the sun sits near the top of the view, 25 degrees above the lane, so shadows are long)
    var SUN_DIR = norm3([0.22, -0.31, 0.92]);
    var MOON_DIR = norm3([-0.25, -0.24, 0.94]);

    function norm3(v) { var l = Math.hypot(v[0], v[1], v[2]) || 1; return [v[0] / l, v[1] / l, v[2] / l]; }
    function lsGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
    function lsSet(k, v) { try { localStorage.setItem(k, String(v)); } catch (e) { /* storage blocked */ } }
    function warn(msg) { if (window.console) console.warn("[slope-shaders] " + msg); }

    // ======================================================================
    // Raw GL entry points, captured before anything else wraps the prototypes
    // ======================================================================
    function captureRaw(P) {
        var o = {};
        if (!P) return o;
        Object.getOwnPropertyNames(P).forEach(function (n) {
            var d = Object.getOwnPropertyDescriptor(P, n);
            if (d && typeof d.value === "function") o[n] = d.value;
        });
        return o;
    }
    var RAW1 = captureRaw(window.WebGLRenderingContext && WebGLRenderingContext.prototype);
    var RAW2 = captureRaw(window.WebGL2RenderingContext && WebGL2RenderingContext.prototype);
    function bindRaw(ctx) {
        var raw = (window.WebGL2RenderingContext && ctx instanceof WebGL2RenderingContext) ? RAW2 : RAW1, g = {};
        Object.keys(raw).forEach(function (n) { var fn = raw[n]; g[n] = function () { return fn.apply(ctx, arguments); }; });
        return g;
    }

    // ======================================================================
    // GLSL
    // ======================================================================
    var VERT = [
        "attribute vec2 aPos;",
        "varying vec2 vUv;",
        "void main() { vUv = aPos * 0.5 + 0.5; gl_Position = vec4(aPos, 0.0, 1.0); }"
    ].join("\n");

    var HEAD = [
        "#ifdef GL_FRAGMENT_PRECISION_HIGH\nprecision highp float;\n#else\nprecision mediump float;\n#endif",
        "varying vec2 vUv;",
        "uniform sampler2D uTex;",     // the pass's input
        "uniform sampler2D uTex2;",    // optional second input
        "uniform sampler2D uTex3;",    // optional third input
        "uniform sampler2D uTex4;",    // optional fourth input (ray-traced reflections: the raw scene)
        "uniform sampler2D uDepth;",   // the scene's depth (lighting passes)
        "uniform vec2 uRes;",          // output size in pixels
        "uniform vec2 uTexel;",        // 1 / input size
        "uniform vec2 uShadowRes;",    // dimensions of the half-resolution shadow mask (uTex2)
        "uniform float uTime;",        // seconds
        "uniform float uHue;",         // 0..1, cycles every HUE_PERIOD
        "uniform float uSpeed;",       // 0..1, ball speed
        "uniform float uReflSteps;",   // reflection ray-march steps (Night)
        "uniform float uAmount;",      // style intensity 0..1
        "uniform float uTrack;",
        "uniform float uLine;",        // white track grid lines: 0 = dim dark joints, 0.5 = dull joints, 1 = the original neon
        "uniform vec3 uCamPos;",       // camera position in world space (white track: the concrete texture sticks to the world)       // track colour: 0 black (the game's own), 1 white (light grey surfaces, no reflections)
        "uniform vec4 uP;",            // pass parameters
        "uniform vec4 uQ;",            // more pass parameters
        "uniform vec4 uCam;",          // projection: x = 1/(tan(fov/2)*aspect), y = 1/tan(fov/2), z = near, w = far
        "uniform mat3 uRot;",          // camera axes in world space (columns: right, up, back): world = uRot * view
        "uniform vec4 uLight;",        // light direction in view space (xyz), w = 1 when depth is available
        "uniform vec4 uLightUV;",      // light's screen position (xy), z = 1 when it is in front of the camera
        "float lum(vec3 c) { return dot(c, vec3(0.299, 0.587, 0.114)); }",
        "vec3 rgb2hsv(vec3 c) {",
        "  vec4 K = vec4(0.0, -1.0 / 3.0, 2.0 / 3.0, -1.0);",
        "  vec4 p = mix(vec4(c.bg, K.wz), vec4(c.gb, K.xy), step(c.b, c.g));",
        "  vec4 q = mix(vec4(p.xyw, c.r), vec4(c.r, p.yzx), step(p.x, c.r));",
        "  float d = q.x - min(q.w, q.y); float e = 1.0e-10;",
        "  return vec3(abs(q.z + (q.w - q.y) / (6.0 * d + e)), d / (q.x + e), q.x);",
        "}",
        "vec3 hsv2rgb(vec3 c) {",
        "  vec4 K = vec4(1.0, 2.0 / 3.0, 1.0 / 3.0, 3.0);",
        "  vec3 p = abs(fract(c.xxx + K.xyz) * 6.0 - K.www);",
        "  return c.z * mix(K.xxx, clamp(p - K.xxx, 0.0, 1.0), c.y);",
        "}",
        "float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }",
        "float hash3(vec3 p) { return fract(sin(dot(p, vec3(12.9898, 78.233, 37.719))) * 43758.5453); }",
        "float noise(vec2 p) { vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);",
        "  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x), f.y); }",
        "float fbm(vec2 p) { float a = 0.5, s = 0.0; for (int i = 0; i < 4; i++) { s += a * noise(p); p = p * 2.03 + 17.1; a *= 0.5; } return s; }",
        // the green neon of the track, which the colour styles recolour; red (the obstacles) is left alone
        "float greenness(vec3 c) {",
        "  float mx = max(c.r, max(c.g, c.b)); float mn = min(c.r, min(c.g, c.b)); float d = mx - mn;",
        "  if (mx <= 0.0 || d < 0.03 * mx) return 0.0;",
        "  float h; if (mx == c.r) h = mod((c.g - c.b) / d, 6.0); else if (mx == c.g) h = (c.b - c.r) / d + 2.0; else h = (c.r - c.g) / d + 4.0;",
        "  return 1.0 - smoothstep(0.7, 1.1, abs(h - 2.0));",
        "}",
        // ---- depth / camera helpers (lighting passes) ----
        "const vec3 SKY_UP = vec3(" + SKY_UP.join(", ") + ");",
        // white track: the colour of the background models, and how far (view distance) geometry fades into it
        "float whiteFar(float lz, float emis) { return smoothstep(0.8 * uCam.w, 0.98 * uCam.w, lz) * (1.0 - emis); }",   // only at the very edge of the view distance, so the concrete keeps its colour all the way ahead
        // white track: the green neon grid lines become unlit green joints in the concrete (no glow; the Grid lines slider sets their contrast)
        "float whiteLine(vec3 c, float emis) { return uTrack > 0.5 ? greenness(c) * emis * (1.0 - smoothstep(0.5, 1.0, uLine)) : 0.0; }",   // above the middle of the slider the neon glow comes back
        "vec3 dullLine(vec3 surf, vec3 c, float gl) { float k = min(uLine * 2.0, 1.0); vec3 tint = c / max(max(c.r, c.g), max(c.b, 1e-3)); return mix(surf, surf * tint * mix(0.22, 1.0, k), gl); }",   // the joints keep the neon's hue (concrete lit through it); below the middle they become a deeper, darker shade of it (fully opaque, so they never wash out paler)
        "float linZ(float d) { float z = d * 2.0 - 1.0; float n = uCam.z, f = uCam.w; return 2.0 * n * f / (f + n - z * (f - n)); }",   // distance along the view axis
        "float depthAt(vec2 uv) { return texture2D(uDepth, uv).r; }",
        "bool isSky(float d) { return d > 0.99999; }",
        "vec3 viewPos(vec2 uv, float lz) { return vec3((uv.x * 2.0 - 1.0) / uCam.x * lz, (uv.y * 2.0 - 1.0) / uCam.y * lz, -lz); }",
        "vec3 proj(vec3 p) { float lz = -p.z; return vec3(0.5 + 0.5 * uCam.x * p.x / lz, 0.5 + 0.5 * uCam.y * p.y / lz, lz); }",   // xy = uv, z = view distance
        "vec3 viewRay(vec2 uv) { return normalize(vec3((uv.x * 2.0 - 1.0) / uCam.x, (uv.y * 2.0 - 1.0) / uCam.y, -1.0)); }",
        // normal from neighbouring depths, taking the smoother side of each axis so edges stay crisp
        "vec3 normalAt(vec2 uv, vec3 P) {",
        "  vec2 dx = vec2(uTexel.x, 0.0), dy = vec2(0.0, uTexel.y);",
        "  vec3 pr = viewPos(uv + dx, linZ(depthAt(uv + dx))), pl = viewPos(uv - dx, linZ(depthAt(uv - dx)));",
        "  vec3 pu = viewPos(uv + dy, linZ(depthAt(uv + dy))), pd = viewPos(uv - dy, linZ(depthAt(uv - dy)));",
        "  vec3 ddx = (abs(pr.z - P.z) < abs(P.z - pl.z)) ? pr - P : P - pl;",
        "  vec3 ddy = (abs(pu.z - P.z) < abs(P.z - pd.z)) ? pu - P : P - pd;",
        "  vec3 n = normalize(cross(ddx, ddy));",
        "  return dot(n, -P) < 0.0 ? -n : n;",
        "}",
        // Directional soft shadows use a half-size visibility buffer shared by all lit presets and dimensions.
        // Store the receiver's log depth in two channels. Reconstruct with a plane-aware bilinear filter:
        // ordinary bilinear filtering blurs the shadow from a foreground block across the track behind it.
        "vec2 shadowUv(vec2 uv) { return (floor(uv / uTexel) + 0.5) * uTexel; }",
        "vec2 packShadowDepth(float z) {",
        "  float code = floor(clamp(log2(1.0 + z) / 16.0, 0.0, 1.0) * 65534.0 + 0.5);",
        "  return vec2(floor(code / 256.0), mod(code, 256.0)) / 255.0;",
        "}",
        "float shadowRay(vec3 P, vec3 N, vec3 L, float phase) {",
        "  float z = -P.z, stp = max(0.06, 0.018 * z); vec3 p = P + N * stp * 1.12 - L * stp * phase;",
        "  float shadow = 0.0;",
        "  for (int i = 0; i < 16; i++) {",
        "    p += L * stp; if (p.z > -uCam.z) break;",
        "    vec3 q = proj(p); if (q.x < 0.0 || q.x > 1.0 || q.y < 0.0 || q.y > 1.0) break;",
        "    float diff = q.z - linZ(depthAt(q.xy));",
        "    float bias = max(stp * 0.34, 0.010 * q.z);",
        // Smooth both front intersection and thickness rejection, rather than count binary hits.
        "    float cover = smoothstep(bias, bias + stp * 0.60, diff) * (1.0 - smoothstep(stp * 3.0, stp * 7.5, diff));",
        "    float edge = min(min(q.x, 1.0 - q.x), min(q.y, 1.0 - q.y));",
        "    cover *= smoothstep(0.0, 0.028, edge) * (1.0 - smoothstep(12.0, 16.0, float(i)));",
        "    shadow = max(shadow, cover); if (shadow > 0.995) break;",
        "    stp *= 1.14;",
        "  }",
        "  return shadow;",
        "}",
        "vec2 shadowTap(vec2 cell, vec3 P, vec3 N, float weight) {",
        "  vec2 uv = (clamp(cell, vec2(0.0), uShadowRes - 1.0) + 0.5) / uShadowRes;",
        "  vec4 tap = texture2D(uTex2, uv);",
        "  float z = exp2(dot(tap.gb, vec2(65280.0, 255.0)) * (16.0 / 65534.0)) - 1.0;",
        "  vec3 Q = viewPos(shadowUv(uv), z); float lz = -P.z;",
        "  float plane = abs(dot(N, Q - P)), delta = abs(z - lz);",
        "  weight *= (1.0 - smoothstep(0.0025 * lz + 0.006, 0.011 * lz + 0.025, plane)) * (1.0 - smoothstep(0.07 * lz, 0.18 * lz + 0.04, delta));",
        "  return vec2(tap.r * weight, weight);",
        "}",
        "float softShadow(vec3 P, vec3 N) {",
        "  vec2 at = vUv * uShadowRes - 0.5, cell = floor(at), f = fract(at);",
        "  vec2 k = shadowTap(cell, P, N, (1.0-f.x)*(1.0-f.y));",
        "  k += shadowTap(cell + vec2(1.,0.), P, N, f.x*(1.0-f.y));",
        "  k += shadowTap(cell + vec2(0.,1.), P, N, (1.0-f.x)*f.y);",
        "  k += shadowTap(cell + vec2(1.,1.), P, N, f.x*f.y);",
        "  return mix(1.0, k.x / max(0.001, k.y), smoothstep(0.0, 0.25, k.y));",
        "}",
        // screen-space reflection: march the reflected ray, return the colour it hits (black when it leaves the screen)
        // marchRefl traces the mirror ray through the depth buffer and returns the colour of frame t where it lands.
        // reflectRay is the lighting passes' version (raw scene, Reflection Steps slider); with Ray Tracing on it
        // returns nothing and rtMix traces the reflection instead, through each bounce's ray-traced lit frame.
        "vec3 marchRefl(sampler2D t, vec3 P, vec3 N, float nSteps, out float hitFade) {",
        "  hitFade = 0.0; vec3 R = reflect(normalize(P), N);",
        "  float stp = max(0.08, 0.03 * -P.z); vec3 p = P + N * stp * 0.5 + R * stp;",
        "  for (int i = 0; i < 96; i++) {",   // finer, longer march (was 24 steps growing 10%) so thin gaps do not show up as slits; nSteps sets the actual count
        "    if (float(i) >= nSteps || p.z > -uCam.z) break;",
        "    vec3 q = proj(p); if (q.x < 0.0 || q.x > 1.0 || q.y < 0.0 || q.y > 1.0) break;",
        "    float bz = linZ(depthAt(q.xy)); float diff = q.z - bz;",
        "    if (diff > 0.0 && diff < stp * 2.0) { hitFade = (1.0 - float(i) / nSteps) * (1.0 - smoothstep(0.7, 1.0, max(abs(q.x - 0.5), abs(q.y - 0.5)) * 2.0));",
        "      vec3 lo = p - R * stp, hi = p;",   // binary refinement: land on the actual surface instead of the quantised step, so the reflected ball is not cut into strips
        "      for (int k = 0; k < 8; k++) { vec3 m = 0.5 * (lo + hi); vec3 qm = proj(m); if (qm.z - linZ(depthAt(qm.xy)) > 0.0) hi = m; else lo = m; }",
        "      vec3 qh = proj(hi); if (qh.x < 0.0 || qh.x > 1.0 || qh.y < 0.0 || qh.y > 1.0) qh = q;",
        "      float res = qh.z - linZ(depthAt(qh.xy));",   // a real surface leaves almost no depth gap after refinement; a big gap is a silhouette edge, which is what smeared (stretched) the ball
        "      if (res < stp * 0.4) return texture2D(t, qh.xy).rgb; }",
        "    p += R * stp; stp *= 1.05;",
        "  }",
        "  return vec3(0.0);",
        "}",
        "vec3 reflectRay(vec3 P, vec3 N, out float hitFade) {",
        "  hitFade = 0.0; if (uQ.w > 0.5 && uLight.w > 0.5) return vec3(0.0);",   // Ray Tracing on: reflections are ray traced in rtMix
        "  return marchRefl(uTex, P, N, uReflSteps, hitFade);",
        "}",
        // ---- white track: white concrete ----
        "float noise3(vec3 p) { vec3 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);",
        "  float a = mix(mix(hash3(i), hash3(i + vec3(1.0, 0.0, 0.0)), f.x), mix(hash3(i + vec3(0.0, 1.0, 0.0)), hash3(i + vec3(1.0, 1.0, 0.0)), f.x), f.y);",
        "  float b = mix(mix(hash3(i + vec3(0.0, 0.0, 1.0)), hash3(i + vec3(1.0, 0.0, 1.0)), f.x), mix(hash3(i + vec3(0.0, 1.0, 1.0)), hash3(i + vec3(1.0, 1.0, 1.0)), f.x), f.y);",
        "  return mix(a, b, f.z); }",
        // ---- Ray Tracing (Experimental) helpers. uQ.w = 1 on a lighting pass when ray tracing is on: its shadows
        // use the shared shadow visibility mask and get ambient occlusion from rtTrace (uTex3, half size, r).
        "float ign(vec2 p) { return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715)))); }",   // interleaved gradient noise: even, blur-friendly
        "vec3 cosDir(vec3 N, vec2 r) {",
        "  vec3 T = normalize(abs(N.y) < 0.9 ? cross(N, vec3(0.0, 1.0, 0.0)) : cross(N, vec3(1.0, 0.0, 0.0))); vec3 B = cross(N, T);",
        "  float a = 6.2831853 * r.x, s = sqrt(r.y); return normalize(T * cos(a) * s + B * sin(a) * s + N * sqrt(1.0 - r.y));",
        "}",
        "bool rtMode() { return uQ.w > 0.5 && uLight.w > 0.5; }",
        "float rtFilter(sampler2D t, vec2 uv, float stride) {",   // depth-aware 3x3 average of a ray-traced term (channel r)
        "  float lz = linZ(depthAt(uv)); float s = 0.0, ws = 0.0;",
        "  for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) { vec2 q = uv + vec2(float(x), float(y)) * stride * uTexel;",
        "    float w = 1.0 / (1.0 + abs(linZ(depthAt(q)) - lz) / max(0.01 * lz, 0.02)); s += texture2D(t, q).r * w; ws += w; }",
        "  return s / ws;",
        "}",
        "float rtAoAt(vec2 uv) { return 1.0 - 0.8 * rtFilter(uTex3, uv, 2.0); }",
        "vec3 worldLighting(vec3 c, float lz, bool hotWorld) {",
        "  if (uQ.y < 0.5 && !rtMode()) return c;",
        "  float ao = rtMode() ? rtAoAt(vUv) : 1.;",
        "  if (uQ.y < 0.5) return c * mix(.56, 1., ao);",
        "  vec3 P = viewPos(vUv, lz), N = normalAt(vUv, P), L = normalize(uLight.xyz);",
        "  float ndl = max(0., dot(N, L)), sh = 1.;",
        "  if (ndl > .01 && lz < 720.) {",
        "    float traced = softShadow(P, N);",
        "    sh = mix(traced, 1., smoothstep(450., 720., lz));",
        "  }",
        "  vec3 amb = uQ.y < 1.5 ? vec3(.61,.66,.74) : uQ.y < 2.5 ? vec3(.39,.32,.40) : vec3(.29,.34,.51);",
        "  vec3 direct = uQ.y < 1.5 ? vec3(.60,.55,.45) : uQ.y < 2.5 ? vec3(1.22,.60,.34) : vec3(.36,.46,.68);",
        "  vec3 factor = amb * ao + direct * ndl * sh;",
        "  return c * (hotWorld ? mix(factor,vec3(1.),.27) : factor);",
        "}",
        // screen-space ambient occlusion: 10 samples in the normal's hemisphere, occluded where the depth buffer is in front of them
        "float ssao(vec2 uv, vec3 P, vec3 N) {",
        "  float r = clamp(0.035 * -P.z, 0.35, 2.5); float occ = 0.0; float ang = hash(floor(uv * uRes)) * 6.2832;",
        "  vec3 t = normalize(cross(N, abs(N.y) < 0.9 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0))); vec3 b = cross(N, t);",
        "  for (int i = 0; i < 10; i++) {",
        "    float h = (float(i) + 0.5) / 10.0; float a = ang + float(i) * 2.39996; float s = sqrt(h);",
        "    vec3 sp = P + normalize(t * cos(a) * s + b * sin(a) * s + N * sqrt(1.0 - h + 0.05)) * r * (0.25 + 0.75 * h * h);",
        "    vec3 q = proj(sp); if (q.x < 0.0 || q.x > 1.0 || q.y < 0.0 || q.y > 1.0) continue;",
        "    float sz = linZ(depthAt(q.xy)); float diff = q.z - sz;",
        "    if (diff > 0.02 + 0.002 * q.z) occ += smoothstep(0.0, 1.0, r / diff);",   // range check: far-away occluders (a silhouette edge) count less
        "  }",
        "  return clamp(1.0 - occ / 10.0 * 1.4, 0.0, 1.0);",
        "}",
        // the concrete: soft blotches, a fine grain and dark/light speckle fixed in world space, under AO and the light
        // White concrete is matte. Mix sky fill and direct light in linear space; contact AO softens the fill
        // without swallowing it, and the existing penumbra mask shadows only the direct term.
        "const vec3 C_DAY_FILL = vec3(0.55, 0.58, 0.61), C_DAY_SUN = vec3(0.54, 0.49, 0.42);",
        "const vec3 C_DUSK_FILL = vec3(0.40, 0.40, 0.47), C_DUSK_SUN = vec3(0.65, 0.41, 0.24);",
        "const vec3 C_NIGHT_FILL = vec3(0.15, 0.19, 0.27), C_NIGHT_SUN = vec3(0.23, 0.27, 0.34);",
        "const vec3 C_OFF_FILL = vec3(0.60, 0.61, 0.62), C_OFF_SUN = vec3(0.43, 0.40, 0.37);",
        "vec3 concreteAo(vec3 P, vec3 N, float lit, vec3 ambient, vec3 direct, float ao) {",
        "  vec3 W = uCamPos + uRot * P; float near = 1.0 - smoothstep(12.0, 45.0, -P.z);",
        "  float blot = noise3(W * 0.18) * 0.6 + noise3(W * 0.55) * 0.4;",
        "  float grain = noise3(W * 4.0) - 0.5; float sp = noise3(W * 26.0 + 7.3);",   // speckle: the peaks and troughs of a fine noise, so the flecks are small and round
        "  float a = 0.80 + 0.12 * (blot - 0.5) + near * (0.07 * grain - 0.12 * smoothstep(0.80, 0.88, sp) + 0.05 * smoothstep(0.2, 0.12, sp));",
        "  float skyFacing = 0.5 + 0.5 * clamp(dot(uRot * N, SKY_UP), -1.0, 1.0);",
        "  float fill = mix(0.66, 1.0, skyFacing) * mix(0.62, 1.0, ao);",
        "  return a * vec3(1.0, 0.985, 0.955) * sqrt(max(ambient * fill + direct * lit, vec3(0.0)));",
        "}",
        "vec3 concrete(vec2 uv, vec3 P, vec3 N, float lit, vec3 ambient, vec3 direct) { return concreteAo(P, N, lit, ambient, direct, rtMode() ? rtAoAt(uv) : ssao(uv, P, N)); }",
        "vec3 concreteFar(vec3 ambient, vec3 direct) { return 0.8 * vec3(1.0, 0.985, 0.955) * sqrt(0.83 * ambient + 0.25 * direct); }"
    ].join("\n");

    var FRAG = {
        // Dimension passes keep the voxel palette and shade the same depth texture as
        // the track. In particular, bright biome blocks are diffuse, not neon emitters.
        nether: [
            "void main() {",
            "  vec4 sampleColor = texture2D(uTex, vUv); vec3 c = sampleColor.rgb; float d = depthAt(vUv);",
            "  float mx = max(c.r, max(c.g, c.b)); float mn = min(c.r, min(c.g, c.b));",
            "  vec2 uv = vUv; float haze = fbm(uv * vec2(8.0, 5.0) + vec2(uTime * 0.045, 0.0));",
            "  vec3 sky = mix(vec3(0.11, 0.032, 0.058), vec3(0.46, 0.105, 0.078), (1.0 - smoothstep(0.38, 0.96, uv.y)) * (0.46 + haze * 0.54));",
            "  if (uQ.y > 2.5) sky *= vec3(.61,.65,.88);",
            "  else if (uQ.y > 1.5) sky *= vec3(1.12,.81,.70);",
            "  else if (uQ.y > .5) sky *= vec3(1.25,1.18,1.24);",
            "  vec2 air = uv * vec2(48.0, 24.0) + vec2(0.16, -0.52) * uTime;",
            "  vec2 cell = floor(air); float seed = hash(cell);",
            "  vec2 spot = vec2(seed, hash(cell + 9.0)) * 0.64 + 0.18;",
            "  sky += vec3(0.76, 0.21, 0.045) * step(0.93, seed) * (1.0 - smoothstep(0.03, 0.072, length(fract(air) - spot)));",
            "  bool depth = uLight.w > 0.5; bool empty = depth ? isSky(d) : mx < 0.008;",
            "  float redLine = greenness(c) * smoothstep(0.045, 0.66, mx);",
            "  float hazard = smoothstep(0.14, 0.8, c.r - max(c.g, c.b));",
            "  float neutral = smoothstep(0.5, 0.97, mn);",
            "  vec3 col = sky;",
            "  if (!(empty && mx < 0.04)) {",
            "    float lz = depth && !empty ? linZ(d) : 12.0;",
            "    float mark = sampleColor.a * 255.; bool terrain = uQ.x > .5 && !empty && mark > .6 && mark < 2.4;",
            "    if (terrain) {",
            "      float glow = step(1.5, mark);",
            "      col = depth ? mix(worldLighting(c, lz, true), c, glow) : c;",
            "      col = mix(col, sky, smoothstep(65., 1730., lz) * (0.83 - glow * 0.36));",
            "    } else {",
            "      col = mix(c * vec3(1.08, 0.49, 0.43), vec3(1., 0.31, 0.105), redLine);",
            "      col = mix(col, vec3(1., 0.075, 0.065), hazard);",
            "      if (depth && !empty) col = mix(worldLighting(col, lz, true), col, max(redLine, hazard));",
            "      col = mix(col, sky, smoothstep(70., 1560., lz) * (0.77 - 0.44 * redLine));",
            "      col = mix(col, c, neutral);",
            "    }",
            "  }",
            // During the rebuild the camera follows the falling sphere through the
            // void. Never sample or expose Unity's reset/menu frames. Fade into
            // the actual start scene only after the rebuilt run is ready.
            "  if (uP.x > 0.) {",
            "    float t = uP.y; float blend = smoothstep(0., 1., uP.z);",
            "    vec3 falling = mix(vec3(0.012, 0.019, 0.020), vec3(0.035, 0.046, 0.045), haze);",
            "    falling = mix(falling, sky, blend);",
            "    vec2 drift = vec2(uv.x * 50., uv.y * 7. - t * 14.);",
            "    float grit = hash(floor(drift));",
            "    float streak = step(0.955, grit) * (1. - smoothstep(0.03, .12, abs(fract(drift.x) - .5))) * sin(fract(drift.y) * 3.14159);",
            "    falling += streak * mix(vec3(.18,.25,.22),vec3(.52,.17,.065),blend);",
            "    if (uP.w < .5) {",
            "      float radius = mix(.082,.101,smoothstep(0.,.3,t));",
            "      vec2 ball = (uv - vec2(.5, .42 + (1. - blend) * .035 * exp(-t * 2.))) * vec2(uRes.x/uRes.y,1.) / radius;",
            "      float d2 = dot(ball,ball);",
            "      if (d2 < 1.) {",
            "        vec3 n = vec3(ball,sqrt(1. - d2));",
            "        float lng = atan(n.x,n.z) * 1.9 + t*.72;",
            "        float lat = asin(clamp(n.y,-1.,1.)) * 2.2 - t*1.85;",
            "        float mesh = 1. - smoothstep(.029,.073,min(abs(fract(lng)-.5),abs(fract(lat)-.5)));",
            "        vec3 rim = mix(vec3(.29,1.,.50),vec3(1.,.32,.10),blend);",
            "        float lit = .7 + .3 * max(0.,dot(n,normalize(vec3(-.4,.7,1.))));",
            "        falling = mix(falling, (vec3(.017,.024,.024) + rim * mesh * lit), 1.-smoothstep(.94,1.,d2));",
            "      }",
            "    }",
            "    col = mix(falling, col, blend);",
            "  }",
            "  gl_FragColor = vec4(col, 1.0);",
            "}"
        ].join("\n"),
        overworld: [
            "void main() {",
            "  vec4 sampleColor = texture2D(uTex, vUv); vec3 c = sampleColor.rgb; float d = depthAt(vUv);",
            "  vec3 sky = mix(vec3(.76,.89,.99),vec3(.29,.63,.93),smoothstep(.04,.96,vUv.y));",
            "  if (uQ.y > 2.5) sky = mix(vec3(.18,.23,.44),vec3(.025,.04,.14),vUv.y);",
            "  else if (uQ.y > 1.5) {",
            "    sky = mix(vec3(.97,.54,.36),vec3(.27,.15,.47), smoothstep(.08,.97,vUv.y));",
            "    vec2 sd = (vUv-uLightUV.xy)*vec2(uRes.x/uRes.y,1.);",
            "    sky += vec3(.5,.32,.12)*(1.-smoothstep(.023,.08,length(sd)));",
            "  } else if (uQ.y > .5) sky = mix(sky,vec3(.48,.66,.91),.23);",
            "  bool depth = uLight.w > .5; bool empty = depth ? isSky(d) : max(c.r,max(c.g,c.b)) < .006;",
            "  float mark = sampleColor.a * 255.; bool terrain = uQ.x > .5 && !empty && mark > .6 && mark < 2.4;",
            "  vec3 col = sky;",
            "  if (!empty || max(c.r,max(c.g,c.b)) > .04) {",
            "    float lz=depth&&!empty?linZ(d):12.;",
            // Tagged voxel scenery receives shadows even when its base color is
            // brighter than the neon threshold of the standard lighting pass.
            "    float neon = terrain ? 0. : smoothstep(.14,.5,max(c.r,max(c.g,c.b)));",
            "    col = depth && !empty ? mix(worldLighting(c,lz,false), c, neon) : c;",
            "    if (terrain) col = mix(col,sky,smoothstep(65.,1740.,lz)*.88);",
            "  }",
            "  float t=smoothstep(0.,1.,uP.x);",
            "  vec3 flash=mix(vec3(.29,.105,.47),vec3(.65,.37,.83),clamp(vUv.y,0.,1.));",
            "  gl_FragColor=vec4(mix(flash,col,t),1.);",
            "}"
        ].join("\n"),
        // Ray Tracing (Experimental): screen-space ray-traced ambient occlusion and three bounces of diffuse light.
        // rtTrace (half size) casts 8 cosine-weighted rays per pixel through the depth buffer, each marching up to
        // 16 steps and refining its hit with a binary search: r = occlusion, gba = the light the rays hit.
        // rtMix blurs that with a 5x5 depth/plane-aware filter and lights the frame with it. The chain runs
        // trace + mix three times, each bounce gathering from the previous bounce's lit frame (uP.x = bounce).
        // Two rays bracket the centre of the light in the image plane. Their separation grows with
        // caster/receiver distance: contact edges stay tight and longer shadows gain a penumbra.
        shadows: [
            "void main() {",
            "  vec2 uv = shadowUv(vUv); float d = depthAt(uv);",
            "  if (uLight.w < 0.5 || isSky(d)) { gl_FragColor = vec4(1.0); return; }",
            "  float lz = linZ(d); vec2 z = packShadowDepth(lz);",
            "  vec3 P = viewPos(uv, lz), N = normalAt(uv, P), L = normalize(uLight.xyz);",
            "  if (dot(N, L) <= 0.001) { gl_FragColor = vec4(1.0, z, 1.0); return; }",
            "  vec3 axis = cross(L, normalize(P));",
            "  if (dot(axis, axis) < 0.0001) axis = cross(L, abs(L.y) < 0.9 ? vec3(0,1,0) : vec3(1,0,0));",
            "  vec3 spread = normalize(axis) * uP.x;",
            "  float a = shadowRay(P, N, normalize(L + spread), 0.15);",
            "  float b = shadowRay(P, N, normalize(L - spread), 0.65);",
            "  gl_FragColor = vec4(1.0 - (a + b) * 0.5, z, 1.0);",
            "}"
        ].join("\n"),
        rtTrace: [
            "void main() {",
            "  float d = depthAt(vUv);",
            "  if (uLight.w < 0.5 || isSky(d)) { gl_FragColor = vec4(0.0); return; }",
            "  float lz = linZ(d); vec3 P = viewPos(vUv, lz); vec3 N = normalAt(vUv, P);",
            "  float occ = 0.0; vec3 bounce = vec3(0.0);",
            "  vec2 fc = floor(gl_FragCoord.xy) + uP.x * vec2(17.0, 31.0);",
            "  float j1 = ign(fc), j2 = ign(fc.yx + 47.0), j3 = ign(fc + 113.0);",
            "  float nr = uP.y > 0.5 ? min(uP.y, 8.0) : 8.0;",   // rays per pixel (uP.y; 0 = 8)
            "  for (int r = 0; r < 8; r++) {",
            "    if (float(r) >= nr) break;",
            "    vec2 rr = vec2(fract(j1 + float(r) * 0.618034), fract((float(r) + j2) / nr));",   // stratified over the hemisphere
            "    vec3 D = cosDir(N, rr); float stp = max(0.04, 0.008 * lz); vec3 p = P + N * stp + D * stp * j3;",
            "    for (int i = 0; i < 16; i++) {",
            "      p += D * stp; if (p.z > -uCam.z) break;",
            "      vec3 q = proj(p); if (q.x < 0.0 || q.x > 1.0 || q.y < 0.0 || q.y > 1.0) break;",
            "      float diff = q.z - linZ(depthAt(q.xy));",
            "      if (diff > 0.002 * q.z && diff < stp * 4.0) {",
            "        vec3 lo = p - D * stp, hi = p;",
            "        for (int k = 0; k < 4; k++) { vec3 m = 0.5 * (lo + hi); vec3 qm = proj(m); if (qm.z - linZ(depthAt(qm.xy)) > 0.0) hi = m; else lo = m; }",
            "        vec3 qh = proj(hi); float f = 1.0 - smoothstep(0.0, 1.0, length(hi - P) / max(0.6, 0.12 * lz));",
            "        occ += f; bounce += texture2D(uTex, clamp(qh.xy, 0.0, 1.0)).rgb * (0.4 + 0.6 * f); break;",
            "      }",
            "      stp *= 1.22;",
            "    }",
            "  }",
            "  float fade = 1.0 - smoothstep(0.6 * uCam.w, 0.95 * uCam.w, lz);",
            "  gl_FragColor = vec4(occ / nr * fade, min(bounce / nr, vec3(1.0)) * fade);",
            "}"
        ].join("\n"),
        rtMix: [
            "void main() {",
            "  vec3 c = texture2D(uTex, vUv).rgb; float d = depthAt(vUv);",
            "  if (uLight.w < 0.5 || isSky(d)) { gl_FragColor = vec4(c, 1.0); return; }",
            "  float lz = linZ(d); vec3 P = viewPos(vUv, lz); vec3 N = normalAt(vUv, P);",
            "  vec4 acc = vec4(0.0); float wsum = 0.0; float tol = max(0.015 * lz, 0.02);",
            "  for (int y = -2; y <= 2; y++) for (int x = -2; x <= 2; x++) {",
            "    vec2 o = vec2(float(x), float(y)); vec2 uv = vUv + o * 2.0 * uTexel;",
            "    vec3 Pt = viewPos(uv, linZ(depthAt(uv)));",
            "    float w = exp(-dot(o, o) / 4.5) * exp(-abs(dot(Pt - P, N)) / tol);",   // same plane as this pixel: no halos across edges
            "    acc += texture2D(uTex2, uv) * w; wsum += w;",
            "  }",
            "  acc /= max(wsum, 1e-4);",
            "  float glow = smoothstep(0.55, 0.95, max(c.r, max(c.g, c.b)));",   // emissive neon is not darkened
            "  vec3 o = c * mix(1.0 - uP.x * acc.r, 1.0, glow) + acc.gba * (0.3 + 0.55 * c);",   // uP.x: AO strength (0 when the lighting pass already took the ray-traced AO)
            // uP.y = 1: ray-traced track reflection (black track, same mask and strength as the lighting passes' own),
            // traced through the previous bounce's lit frame (uTex3); uTex4 = raw scene, for the neon (emissive) mask
            "  if (uP.y > 0.5 && uTrack < 0.5) {",
            "    vec3 sc = texture2D(uTex4, vUv).rgb; float emis = smoothstep(0.12, 0.35, max(sc.r, max(sc.g, sc.b)));",
            "    float upF = smoothstep(0.35, 0.8, dot(uRot * N, SKY_UP)); float floorness = max(upF, 1.0 - smoothstep(35.0, 60.0, lz));",
            "    if (floorness > 0.01 && emis < 0.9) { float fade; vec3 Nr = normalize(mix(N, SKY_UP * uRot, upF)); vec3 rc = marchRefl(uTex3, P, Nr, 96.0, fade);",
            "      float fres = 0.3 + 0.7 * pow(1.0 - max(dot(-normalize(P), N), 0.0), 3.0);",
            "      o += rc * smoothstep(0.06, 0.3, lum(rc)) * fade * fres * floorness * 0.8 * (1.0 - emis); }",
            "  }",
            "  gl_FragColor = vec4(o, 1.0);",
            "}"
        ].join("\n"),
        // The original rainbow: green-hued pixels get their hue replaced by a diagonal rainbow
        // that scrolls with time and ripples with a travelling wave. Everything else keeps its colour.
        rainbow: [
            "void main() {",
            "  vec3 c = texture2D(uTex, vUv).rgb; vec3 r = c;",
            "  float mx = max(c.r, max(c.g, c.b)); float mn = min(c.r, min(c.g, c.b)); float d = mx - mn;",
            "  if (mx > 0.0 && d >= 0.03 * mx) {",
            "    float h; if (mx == c.r) h = mod((c.g - c.b) / d, 6.0); else if (mx == c.g) h = (c.b - c.r) / d + 2.0; else h = (c.r - c.g) / d + 4.0;",
            "    if (abs(h - 2.0) <= 0.9) {",
            "      float band = vUv.x * 1.4 + vUv.y * 0.8;",
            "      float wave = 0.22 * sin(vUv.y * 7.0 - uTime * 2.6) + 0.12 * sin(vUv.x * 11.0 + uTime * 1.7);",
            "      float H = mod((uHue + band + wave) * 6.0 + (h - 2.0), 6.0);",
            "      float C = d; float X = C * (1.0 - abs(mod(H, 2.0) - 1.0)); float m = mx - C; vec3 o;",
            "      if (H < 1.0) o = vec3(C, X, 0.0); else if (H < 2.0) o = vec3(X, C, 0.0); else if (H < 3.0) o = vec3(0.0, C, X);",
            "      else if (H < 4.0) o = vec3(0.0, X, C); else if (H < 5.0) o = vec3(X, 0.0, C); else o = vec3(C, 0.0, X);",
            "      r = mix(c, o + m, uAmount);",
            "    }",
            "  }",
            "  gl_FragColor = vec4(r, 1.0);",
            "}"
        ].join("\n"),

        // Colour grading. uP.x selects: 1 synthwave (greens to magenta/cyan, purple shadows),
        // 2 noir (grey with the reds kept), 3 matrix (green phosphor with the reds kept).
        grade: [
            "void main() {",
            "  vec3 c = texture2D(uTex, vUv).rgb; vec3 o = c;",
            "  float g = greenness(c); float red = smoothstep(0.15, 0.4, c.r - max(c.g, c.b));",
            "  if (uP.x < 1.5) {",
            "    vec3 h = rgb2hsv(c);",
            "    float nh = mix(0.56, 0.88, clamp(vUv.y * 1.3 - 0.1, 0.0, 1.0)) + 0.03 * sin(uTime * 0.7 + vUv.x * 4.0);",
            "    vec3 neon = hsv2rgb(vec3(nh, min(1.0, h.y * 1.25), min(1.0, h.z * 1.12)));",
            "    vec3 tinted = mix(c, c * vec3(1.08, 0.86, 1.22) + vec3(0.02, 0.0, 0.05), 0.45);",
            "    o = mix(tinted, neon, g);",
            "  } else if (uP.x < 2.5) {",
            "    float y = lum(c); y = clamp((y - 0.5) * 1.3 + 0.5, 0.0, 1.0);",
            "    o = mix(vec3(y), c * vec3(1.15, 0.9, 0.9), red);",
            "  } else {",
            "    float y = pow(lum(c), 0.85); float q = floor(y * 14.0 + 0.5) / 14.0;",
            "    o = vec3(0.04, 1.0, 0.28) * mix(y, q, 0.6) + vec3(0.0, 0.03, 0.0);",
            "    o = mix(o, c * vec3(1.2, 0.95, 0.9), red);",
            "  }",
            "  gl_FragColor = vec4(mix(c, o, uAmount * uP.y), 1.0);",
            "}"
        ].join("\n"),

        // Single colour (the rainbow's seven colours, uP.xyz): like Rainbow, only the green-hued parts of the
        // frame (the track) take the colour, keeping their own saturation and brightness; everything else,
        // the red blocks and the speed-up text included, keeps its colour.
        mono: [
            "void main() {",
            "  vec3 c = texture2D(uTex, vUv).rgb;",
            "  vec3 h = rgb2hsv(c); float th = rgb2hsv(uP.xyz).x;",
            "  vec3 o = mix(c, hsv2rgb(vec3(th, clamp(h.y * 1.35 + 0.25, 0.0, 1.0), min(1.0, h.z * 1.08))), smoothstep(0.0, 0.5, greenness(c)));",
            "  gl_FragColor = vec4(mix(c, o, uAmount), 1.0);",
            "}"
        ].join("\n"),

        // Bloom threshold: keeps what is bright or saturated (the neon), written at half size.
        // Night/Sunset lighting bloom must not mistake white diffuse concrete for an emissive surface.
        // Only those two passes pass in the original scene and enable the white-track mask.
        bright: [
            "void main() {",
            "  vec3 c = texture2D(uTex, vUv).rgb;",
            "  float mx = max(c.r, max(c.g, c.b)); float mn = min(c.r, min(c.g, c.b));",
            "  float w = smoothstep(uP.x, uP.x + 0.3, max(lum(c), (mx - mn) * 0.9));",
            "  if (uP.y > 0.5 && uTrack > 0.5 && uLight.w > 0.5 && !isSky(depthAt(vUv))) {",
            "    vec3 src = texture2D(uTex2, vUv).rgb;",
            "    float emis = smoothstep(0.12, 0.35, max(src.r, max(src.g, src.b)));",
            "    w *= emis - whiteLine(src, emis);",
            "  }",
            "  gl_FragColor = vec4(c * w, 1.0);",
            "}"
        ].join("\n"),

        // 9-tap gaussian along uP.xy, radius uP.z texels.
        blur: [
            "void main() {",
            "  vec2 d = uP.xy * uTexel * uP.z;",
            "  vec3 c = texture2D(uTex, vUv).rgb * 0.2270;",
            "  c += (texture2D(uTex, vUv + d).rgb + texture2D(uTex, vUv - d).rgb) * 0.1946;",
            "  c += (texture2D(uTex, vUv + d * 2.0).rgb + texture2D(uTex, vUv - d * 2.0).rgb) * 0.1216;",
            "  c += (texture2D(uTex, vUv + d * 3.0).rgb + texture2D(uTex, vUv - d * 3.0).rgb) * 0.0540;",
            "  c += (texture2D(uTex, vUv + d * 4.0).rgb + texture2D(uTex, vUv - d * 4.0).rgb) * 0.0162;",
            "  gl_FragColor = vec4(c, 1.0);",
            "}"
        ].join("\n"),

        // Screen finish: scene + bloom (uTex2) * uP.x, chromatic aberration uP.y, vignette uP.z,
        // scanlines uP.w, film grain uQ.x, saturation boost uQ.y.
        finish: [
            "void main() {",
            "  vec2 off = (vUv - 0.5) * uP.y * 0.012;",
            "  vec3 c = vec3(texture2D(uTex, vUv + off).r, texture2D(uTex, vUv).g, texture2D(uTex, vUv - off).b);",
            "  vec3 orig = texture2D(uTex, vUv).rgb;",
            "  c += texture2D(uTex2, vUv).rgb * uP.x;",
            "  if (uQ.y > 0.0) { float y = lum(c); c = mix(vec3(y), c, 1.0 + uQ.y); }",
            "  float v = length((vUv - 0.5) * vec2(1.0, uRes.y / max(uRes.x, 1.0)) * 2.0);",
            "  c *= 1.0 - uP.z * smoothstep(0.45, 1.25, v);",
            "  c *= 1.0 - uP.w * 0.45 * (0.5 + 0.5 * sin(vUv.y * uRes.y * 3.14159));",
            "  c += (hash(vUv * uRes + fract(uTime) * 100.0) - 0.5) * uQ.x;",
            "  gl_FragColor = vec4(mix(orig, clamp(c, 0.0, 1.0), uAmount), 1.0);",
            "}"
        ].join("\n"),

        // CRT: barrel curvature uP.x, scanlines uP.y, phosphor mask uP.z, vignette uP.w.
        crt: [
            "void main() {",
            "  vec2 q = vUv * 2.0 - 1.0; q *= 1.0 + uP.x * dot(q, q); vec2 uv = q * 0.5 + 0.5;",
            "  vec3 orig = texture2D(uTex, vUv).rgb; vec3 c = vec3(0.0);",
            "  if (uv.x >= 0.0 && uv.x <= 1.0 && uv.y >= 0.0 && uv.y <= 1.0) {",
            "    vec2 off = (uv - 0.5) * 0.004;",
            "    c = vec3(texture2D(uTex, uv + off).r, texture2D(uTex, uv).g, texture2D(uTex, uv - off).b);",
            "    float line = 0.5 + 0.5 * sin(uv.y * uRes.y * 3.14159);",
            "    c *= 1.0 - uP.y * 0.5 * line;",
            "    float m = mod(gl_FragCoord.x, 3.0); vec3 mask = m < 1.0 ? vec3(1.0, 0.7, 0.7) : (m < 2.0 ? vec3(0.7, 1.0, 0.7) : vec3(0.7, 0.7, 1.0));",
            "    c *= mix(vec3(1.0), mask, uP.z);",
            "    float v = length((uv - 0.5) * 2.0); c *= 1.0 - uP.w * smoothstep(0.6, 1.5, v);",
            "    c *= 1.0 + 0.25 * (uP.y + uP.z);",
            "    float edge = smoothstep(0.0, 0.02, min(min(uv.x, 1.0 - uv.x), min(uv.y, 1.0 - uv.y))); c *= edge;",
            "  }",
            "  gl_FragColor = vec4(mix(orig, clamp(c, 0.0, 1.0), uAmount), 1.0);",
            "}"
        ].join("\n"),

        // Hyperspeed: radial blur from the centre, strength uP.x scaled by the ball's speed,
        // chromatic split uP.y, with a faint colour pulse at speed.
        radial: [
            "void main() {",
            "  vec2 dir = vUv - 0.5; float s = uP.x * (0.2 + 0.8 * uSpeed);",
            "  vec3 orig = texture2D(uTex, vUv).rgb; vec3 c = vec3(0.0);",
            "  for (int i = 0; i < 12; i++) { float k = float(i) / 12.0; c += texture2D(uTex, vUv - dir * s * k).rgb * (1.0 - k * 0.5); }",
            "  c /= 7.25;",
            "  vec2 off = dir * uP.y * 0.02 * uSpeed;",
            "  c = vec3(mix(c.r, texture2D(uTex, vUv + off).r, 0.5), c.g, mix(c.b, texture2D(uTex, vUv - off).b, 0.5));",
            "  c *= 1.0 + 0.15 * uSpeed * (0.5 + 0.5 * sin(uTime * 9.0));",
            "  gl_FragColor = vec4(mix(orig, clamp(c, 0.0, 1.0), uAmount), 1.0);",
            "}"
        ].join("\n"),

        // Pixel: block size uP.x pixels, uP.y colour levels, ordered dither uP.z.
        pixel: [
            "void main() {",
            "  vec2 px = uRes / uP.x; vec2 uv = (floor(vUv * px) + 0.5) / px;",
            "  vec3 orig = texture2D(uTex, vUv).rgb; vec3 c = texture2D(uTex, uv).rgb;",
            "  vec2 cell = mod(floor(vUv * px), 2.0); float bayer = (cell.x + cell.y * 2.0) / 4.0 - 0.375;",
            "  c = floor(c * uP.y + 0.5 + bayer * uP.z) / uP.y;",
            "  gl_FragColor = vec4(mix(orig, clamp(c, 0.0, 1.0), uAmount), 1.0);",
            "}"
        ].join("\n"),

        // ---- Lighting ----
        // Sunny: a ray-marched daytime sky where the depth buffer is empty (gradient, sun disc, haze, drifting
        // clouds), and for geometry a sun-lit grey surface under the game's neon: Lambert from the reconstructed
        // normal, a screen-space shadow ray toward the sun, sky ambient and distance haze. Alpha carries the
        // light-shaft mask (sky brightness near the sun) for the rays pass.
        sunny: [
            "void main() {",
            "  vec3 c = texture2D(uTex, vUv).rgb; float d = depthAt(vUv); bool hasDepth = uLight.w > 0.5;",
            "  bool sky = hasDepth ? isSky(d) : (lum(c) < 0.02);",
            // At this distance bgBlack is exactly 1 for non-emissive geometry.
            // Its final RGB/alpha are zero regardless of sky, shadows or reflections.
            "  if (uTrack < 0.5 && hasDepth && !sky && linZ(d) >= 22.0 && max(c.r, max(c.g, c.b)) <= 0.12) { gl_FragColor = vec4(0.0); return; }",
            "  vec3 L = uLight.xyz;",
            "  vec3 rdW = uRot * viewRay(vUv); float up = dot(rdW, SKY_UP);",
            "  vec3 sunW = uRot * L;",
            "  vec3 zenith = vec3(0.18, 0.40, 0.84), horizon = vec3(0.60, 0.72, 0.88), sunCol = vec3(1.0, 0.93, 0.80);",
            "  float t = clamp(up * 1.6 + 0.1, 0.0, 1.0);",
            "  vec3 skyCol = mix(horizon, zenith, pow(t, 0.7));",
            "  float cosSun = dot(rdW, sunW);",
            "  vec3 hazeCol = mix(horizon, zenith, 0.25);",   // fog colour: the sky without the sun's glow or clouds, so distant geometry does not wash out to white
            "  float disc = 0.0;",   // the sun itself is not drawn: no disc or glow in the sky
            "  if (sky && up > 0.02) { vec3 e1 = vec3(1.0, 0.0, 0.0), e2 = cross(SKY_UP, e1); vec2 cp = vec2(dot(rdW, e1), dot(rdW, e2)) / (up + 0.15);",
            "    float cl = fbm(cp * 2.2 + vec2(uTime * 0.02, 0.0)); cl = smoothstep(0.52, 0.78, cl) * smoothstep(0.02, 0.2, up);",
            "    skyCol = mix(skyCol, vec3(1.0, 0.99, 0.97), cl * 0.85); }",
            "  float mx = max(c.r, max(c.g, c.b)); float emis = smoothstep(0.12, 0.35, mx);",
            "  if (sky) { gl_FragColor = vec4(mix(skyCol, c, emis), (0.04 + 0.6 * pow(max(cosSun, 0.0), 10.0) + 0.6 * disc) * (1.0 - emis)); return; }",   // the UI has no depth: keep it over the sky
            "  vec3 col; float dist = 20.0; float bgBlack = 0.0;",
            "  if (hasDepth) {",
            "    float lz = linZ(d); dist = lz; vec3 P = viewPos(vUv, lz); vec3 N = normalAt(vUv, P);",
            "    float ndl = max(dot(N, L), 0.0);",
            "    float gl = whiteLine(c, emis); emis -= gl;",   // white track: grid lines are dull joints, not neon
            "    float sh = (rtMode() || emis < 1.0) && ndl > 0.0 && hasDepth ? softShadow(P, N) : 1.0;",
            "    float upN = dot(uRot * N, SKY_UP);",
            "    vec3 amb = mix(horizon, zenith, 0.5 + 0.5 * upN) * 0.36 * (rtMode() ? rtAoAt(vUv) : 1.0);",
            "    vec3 direct = sunCol * 1.35 * ndl * sh;",
            "    vec3 surf = vec3(0.15, 0.15, 0.16) * (amb + direct);",   // matte dark albedo so the black track reads as black
            "    if (uTrack > 0.5) surf = dullLine(concrete(vUv, P, N, ndl * sh, C_DAY_FILL, C_DAY_SUN), c, gl);",   // white track: white concrete with AO, shadowed, tinted by the light
            "    vec3 Hv = normalize(L - normalize(P)); float fr = 0.25 + 0.75 * pow(1.0 - max(dot(-normalize(P), N), 0.0), 3.0);",
            "    vec3 spec = sunCol * (0.3 * pow(max(dot(N, Hv), 0.0), 40.0) * fr + 0.06 * pow(max(dot(N, Hv), 0.0), 8.0)) * sh * ndl;",   // tight highlight plus a faint sheen that is lit outside shadows so they stay readable
            "    if (uTrack > 0.5) spec = vec3(0.0);",   // white track: no glint, plain matte concrete
            "    float floorness = smoothstep(0.35, 0.8, upN); vec3 refl = vec3(0.0);",   // faint neon reflections, traced as in Night
            "    float upF = floorness; floorness = max(floorness, 1.0 - smoothstep(35.0, 60.0, lz));",
            "    if (uTrack < 0.5 && floorness > 0.01 && emis < 0.9) { float fade; vec3 Nr = normalize(mix(N, SKY_UP * uRot, upF)); vec3 rc = reflectRay(P, Nr, fade); refl = rc * smoothstep(0.06, 0.3, lum(rc)) * fade;",
            "      float fres = 0.3 + 0.7 * pow(1.0 - max(dot(-normalize(P), N), 0.0), 3.0); refl *= fres * floorness * 0.22; }",
            "    col = c * (1.0 + 0.15 * emis) * (1.0 - gl) + (surf + spec) * (1.0 - emis) + refl * (1.0 - emis);",
            "    bgBlack = smoothstep(10.0, 22.0, lz) * (1.0 - emis);",   // background buildings/towers: plain black, no lighting, spec, blue ambient or fog
            "  } else {",
            "    col = c + vec3(0.55) * mix(horizon, zenith, 0.5) * 0.5 * (1.0 - emis);",
            "  }",
            "  float fog = 1.0 - exp(-dist * 0.008); col = mix(col, hazeCol, fog * 0.75 * (1.0 - 0.6 * emis) * (1.0 - uTrack));",   // white track: no fog, the concrete keeps its colour all the way ahead
            "  col = mix(col, uTrack > 0.5 ? concreteFar(C_DAY_FILL, C_DAY_SUN) : vec3(0.0), uTrack > 0.5 ? whiteFar(dist, emis) : bgBlack);",   // white track: background models flat white, no sky or fog through them
            "  gl_FragColor = vec4(col, 0.0);",
            "}"
        ].join("\n"),

        // Night: a ray-marched night sky (gradient, stars with twinkle, moon disc and halo, a faint band of
        // haze), and for geometry a wet-asphalt surface under moonlight with a screen-space shadow ray, the
        // neon boosted, and screen-space reflections of the neon traced off the lane. Alpha carries the
        // moon-glow mask for the light shafts.
        night: [
            "void main() {",
            "  vec3 c = texture2D(uTex, vUv).rgb; float d = depthAt(vUv); bool hasDepth = uLight.w > 0.5;",
            "  bool sky = hasDepth ? isSky(d) : (lum(c) < 0.02);",
            "  vec3 L = uLight.xyz;",
            "  vec3 rdW = uRot * viewRay(vUv); float up = dot(rdW, SKY_UP);",
            "  vec3 moonW = uRot * L;",
            "  vec3 zenith = vec3(0.015, 0.02, 0.06), horizon = vec3(0.07, 0.07, 0.15), moonCol = vec3(0.62, 0.70, 0.95);",
            "  float t = clamp(up * 1.6 + 0.1, 0.0, 1.0);",
            "  vec3 skyCol = mix(horizon, zenith, pow(t, 0.6));",
            "  float cosMoon = dot(rdW, moonW);",
            "  float disc = 0.0;",   // the moon itself is not drawn: no disc or halo in the sky
            "  vec3 cell = floor(rdW * 170.0); float h = hash3(cell);",
            "  float star = step(0.9935, h) * (0.6 + 0.4 * sin(uTime * (2.0 + 6.0 * hash3(cell + 1.0)) + h * 50.0));",
            "  vec3 cf = fract(rdW * 170.0) - 0.5; star *= (1.0 - smoothstep(0.05, 0.35, length(cf))) * smoothstep(0.0, 0.15, up);",
            "  skyCol += vec3(0.9, 0.93, 1.0) * star * 0.9;",
            "  if (up > 0.02) { vec3 e1 = vec3(1.0, 0.0, 0.0), e2 = cross(SKY_UP, e1); vec2 cp = vec2(dot(rdW, e1), dot(rdW, e2)) / (up + 0.15);",
            "    float haze = fbm(cp * 1.4 + vec2(uTime * 0.01, 3.0)); skyCol += vec3(0.05, 0.06, 0.12) * smoothstep(0.45, 0.8, haze) * smoothstep(0.02, 0.25, up); }",
            "  float mx = max(c.r, max(c.g, c.b)); float emis = smoothstep(0.12, 0.35, mx);",
            "  if (sky) { gl_FragColor = vec4(mix(skyCol, c * (1.0 + 0.3 * emis), emis), (0.35 * pow(max(cosMoon, 0.0), 14.0) + disc * 0.8) * (1.0 - emis)); return; }",   // the UI has no depth: keep it over the sky
            "  vec3 col; float dist = 20.0; float bgBlack = 0.0;",
            "  if (hasDepth) {",
            "    float lz = linZ(d); dist = lz; vec3 P = viewPos(vUv, lz); vec3 N = normalAt(vUv, P);",
            "    float ndl = max(dot(N, L), 0.0);",
            "    float gl = whiteLine(c, emis); emis -= gl;",   // white track: grid lines are dull joints, not neon
            "    float sh = (rtMode() || emis < 1.0) && ndl > 0.0 && hasDepth ? softShadow(P, N) : 1.0;",
            "    bgBlack = smoothstep(10.0, 22.0, lz) * (1.0 - emis);",   // background buildings/towers: plain black, as in Sunny
            "    vec3 amb = vec3(0.05, 0.065, 0.13) * (rtMode() ? rtAoAt(vUv) : 1.0);",
            "    vec3 direct = moonCol * 0.55 * ndl * sh;",
            "    vec3 surf = vec3(0.32, 0.33, 0.38) * (amb + direct);",
            "    if (uTrack > 0.5) surf = dullLine(concrete(vUv, P, N, ndl * sh, C_NIGHT_FILL, C_NIGHT_SUN), c, gl);",   // white track: white concrete with AO, shadowed, tinted by the light
            "    float floorness = smoothstep(0.35, 0.8, dot(uRot * N, SKY_UP));",
            "    vec3 refl = vec3(0.0);",
            "    float upF = floorness; floorness = max(floorness, 1.0 - smoothstep(35.0, 60.0, lz));",   // the course rolls, so reflect on nearby surfaces at any angle, not only ones facing world up
            "    if (uTrack < 0.5 && floorness > 0.01 && emis < 0.9) { float fade; vec3 Nr = normalize(mix(N, SKY_UP * uRot, upF)); vec3 rc = reflectRay(P, Nr, fade); refl = rc * smoothstep(0.06, 0.3, lum(rc)) * fade;",
            "      float fres = 0.3 + 0.7 * pow(1.0 - max(dot(-normalize(P), N), 0.0), 3.0); refl *= fres * floorness * 0.8; }",
            "    col = c * (1.0 + 0.3 * emis) * (1.0 - gl) + surf * (1.0 - emis) + refl * (1.0 - emis);",
            "  } else {",
            "    col = c * (1.0 + 0.3 * emis) + vec3(0.03, 0.035, 0.06) * (1.0 - emis);",
            "  }",
            "  float fog = 1.0 - exp(-dist * 0.016); col = mix(col, skyCol, fog * 0.9 * (1.0 - 0.6 * emis) * (1.0 - uTrack));",   // white track: no fog
            "  col = mix(col, uTrack > 0.5 ? concreteFar(C_NIGHT_FILL, C_NIGHT_SUN) : vec3(0.0), uTrack > 0.5 ? whiteFar(dist, emis) : bgBlack);",   // white track: background models flat white, no sky or fog through them
            "  gl_FragColor = vec4(col, 0.0);",
            "}"
        ].join("\n"),

        // Sunset: a dusk sky with the low sun drawn dead ahead of the track, strong warm sunlight with
        // screen-space shadow rays (as in Sunny) over a dim ambient, and the Night preset's neon reflections.
        sunset: [
            "void main() {",
            "  vec3 c = texture2D(uTex, vUv).rgb; float d = depthAt(vUv); bool hasDepth = uLight.w > 0.5;",
            "  bool sky = hasDepth ? isSky(d) : (lum(c) < 0.02);",
            // At this distance bgBlack is exactly 1 for non-emissive geometry.
            // Its final RGB/alpha are zero regardless of sky, shadows or reflections.
            "  if (uTrack < 0.5 && hasDepth && !sky && linZ(d) >= 22.0 && max(c.r, max(c.g, c.b)) <= 0.12) { gl_FragColor = vec4(0.0); return; }",
            "  vec3 L = uLight.xyz;",
            "  vec3 rdW = uRot * viewRay(vUv); float up = dot(rdW, SKY_UP);",
            "  vec3 zenith = vec3(0.01, 0.014, 0.065), horizon = vec3(0.95, 0.24, 0.07), sunCol = vec3(1.0, 0.36, 0.12);",
            "  vec3 purple = vec3(0.42, 0.09, 0.36);",
            "  float t = clamp(up * 1.6 + 0.1, 0.0, 1.0);",
            "  vec3 skyCol = mix(horizon, purple, smoothstep(0.0, 0.4, t));",
            "  skyCol = mix(skyCol, zenith, smoothstep(0.3, 0.85, t));",
            "  vec2 sd = (vUv - uLightUV.xy) * vec2(uRes.x / uRes.y, 1.0) * 3.0;",   // the sun is pinned to a fixed screen position (uLightUV.xy)
            "  float cosSun = 1.0 - 0.5 * dot(sd, sd);",
            "  float disc = smoothstep(0.989, 0.993, cosSun);",   // the sun's glow and disc are drawn in lcompSky, after the bloom, so they cannot bleed over solid objects
            "  vec3 cell = floor(rdW * 170.0); float h = hash3(cell);",
            "  float star = step(0.9965, h) * (0.6 + 0.4 * sin(uTime * (2.0 + 6.0 * hash3(cell + 1.0)) + h * 50.0));",
            "  vec3 cf = fract(rdW * 170.0) - 0.5; star *= (1.0 - smoothstep(0.05, 0.35, length(cf))) * smoothstep(0.25, 0.6, up);",
            "  skyCol += vec3(0.9, 0.93, 1.0) * star * 0.7;",
            "  float mx = max(c.r, max(c.g, c.b)); float emis = smoothstep(0.12, 0.35, mx);",
            "  if (sky) { gl_FragColor = vec4(mix(skyCol, c * (1.0 + 0.3 * emis), emis), (0.05 + 0.5 * pow(max(cosSun, 0.0), 10.0) + 0.6 * disc) * (1.0 - emis)); return; }",
            "  vec3 col; float dist = 20.0; float bgBlack = 0.0;",
            "  if (hasDepth) {",
            "    float lz = linZ(d); dist = lz; vec3 P = viewPos(vUv, lz); vec3 N = normalAt(vUv, P);",
            "    float ndl = max(dot(N, L), 0.0);",
            "    float sh = (rtMode() || emis < 1.0) && ndl > 0.0 && hasDepth ? softShadow(P, N) : 1.0;",
            "    float gl = whiteLine(c, emis); emis -= gl;",   // white track: grid lines are dull joints, not neon
            "    vec3 amb = vec3(0.07, 0.06, 0.12) * (rtMode() ? rtAoAt(vUv) : 1.0);",
            "    vec3 direct = sunCol * 2.6 * ndl * sh;",
            "    vec3 surf = vec3(0.26, 0.26, 0.29) * (amb + direct);",
            "    if (uTrack > 0.5) surf = dullLine(concrete(vUv, P, N, ndl * sh, C_DUSK_FILL, C_DUSK_SUN), c, gl);",   // white track: white concrete with AO, shadowed, tinted by the light
            "    vec3 Hv = normalize(L - normalize(P));",
            "    surf += sunCol * 0.05 * pow(max(dot(N, Hv), 0.0), 8.0) * sh * ndl * (1.0 - uTrack);",   // sheen: black track only (white is matte concrete)
            "    float floorness = smoothstep(0.35, 0.8, dot(uRot * N, SKY_UP));",
            "    vec3 refl = vec3(0.0);",
            "    float upF = floorness; floorness = max(floorness, 1.0 - smoothstep(35.0, 60.0, lz));",
            "    if (uTrack < 0.5 && floorness > 0.01 && emis < 0.9) { float fade; vec3 Nr = normalize(mix(N, SKY_UP * uRot, upF)); vec3 rc = reflectRay(P, Nr, fade); refl = rc * smoothstep(0.06, 0.3, lum(rc)) * fade;",
            "      float fres = 0.3 + 0.7 * pow(1.0 - max(dot(-normalize(P), N), 0.0), 3.0); refl *= fres * floorness * 0.8; }",
            "    col = c * (1.0 + 0.3 * emis) * (1.0 - gl) + surf * (1.0 - emis) + refl * (1.0 - emis);",
            "    bgBlack = smoothstep(10.0, 22.0, lz) * (1.0 - emis);",   // background buildings/towers: plain black, as in Sunny
            "  } else {",
            "    col = c * (1.0 + 0.3 * emis) + vec3(0.04, 0.03, 0.05) * (1.0 - emis);",
            "  }",
            "  float fog = 1.0 - exp(-dist * 0.012); col = mix(col, skyCol, fog * 0.8 * (1.0 - 0.6 * emis) * (1.0 - uTrack));",   // white track: no fog
            "  col = mix(col, uTrack > 0.5 ? concreteFar(C_DUSK_FILL, C_DUSK_SUN) : vec3(0.0), uTrack > 0.5 ? whiteFar(dist, emis) : bgBlack);",   // white track: background models flat white, no sky or fog through them
            "  gl_FragColor = vec4(col, 0.0);",
            "}"
        ].join("\n"),

        // White track with lighting Off: the game's frame, with every non-emissive surface (track and
        // background models) white concrete under a fixed sun, with no shadows or ambient occlusion; neon and sky untouched.
        white: [
            "void main() {",
            "  vec3 c = texture2D(uTex, vUv).rgb; float d = depthAt(vUv);",
            "  if (uLight.w < 0.5 || isSky(d)) { gl_FragColor = vec4(c, 0.0); return; }",
            "  float mx = max(c.r, max(c.g, c.b)); float emis = smoothstep(0.12, 0.35, mx);",
            "  float lz = linZ(d); vec3 P = viewPos(vUv, lz); vec3 N = normalAt(vUv, P); vec3 L = uLight.xyz;",
            "  float ndl = max(dot(N, L), 0.0);",
            "  float gl = whiteLine(c, emis); emis -= gl;",   // grid lines are dull joints, not neon
            "  vec3 surf = rtMode() ? dullLine(concreteAo(P, N, ndl * softShadow(P, N), C_OFF_FILL, C_OFF_SUN, rtAoAt(vUv)), c, gl) : dullLine(concreteAo(P, N, ndl, C_OFF_FILL, C_OFF_SUN, 1.0), c, gl);",   // lighting Off: no shadows and no ambient occlusion, only the face shading
            "  surf = mix(surf, concreteFar(C_OFF_FILL, C_OFF_SUN), whiteFar(lz, emis));",
            "  gl_FragColor = vec4(mix(surf, c, emis), 0.0);",
            "}"
        ].join("\n"),

        // Light shafts: march from the pixel toward the light through the lighting pass's alpha mask
        // (sky brightness around the sun / moon). uP.x density, uP.y decay, uP.z weight. Half size.
        rays: [
            "void main() {",
            "  float edge = 1.0 - smoothstep(0.5, 1.6, length(uLightUV.xy - 0.5) * 2.0 - 0.3);",
            "  if (uLightUV.z < 0.5 || edge == 0.0 || uP.z == 0.0) { gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0); return; }",
            "  vec2 dir = (uLightUV.xy - vUv) / 32.0 * uP.x; vec2 uv = vUv; float ill = 1.0, acc = 0.0;",
            "  for (int i = 0; i < 32; i++) { uv += dir; acc += texture2D(uTex, uv).a * ill; ill *= uP.y; }",
            "  gl_FragColor = vec4(vec3(acc * uP.z * edge), 1.0);",
            "}"
        ].join("\n"),

        // Lighting composite: lit scene (uTex) + light shafts (uTex2) * light colour uP.rgb + bloom (uTex3) * uQ.x.
        lcomp: [
            "void main() {",
            "  vec3 c = texture2D(uTex, vUv).rgb;",
            "  c += texture2D(uTex2, vUv).rgb * uP.rgb;",
            "  c += texture2D(uTex3, vUv).rgb * uQ.x;",
            "  gl_FragColor = vec4(clamp(c, 0.0, 1.0), 1.0);",
            "}"
        ].join("\n"),

        // Sunset composite: like lcomp, but the light shafts only show over the sky (the lighting pass leaves
        // alpha 0 on solid geometry), so the sun's glow never shows through the ball, track or background.
        lcompSky: [
            "void main() {",
            "  vec4 s = texture2D(uTex, vUv); vec3 c = s.rgb;",
            "  c += texture2D(uTex2, vUv).rgb * uP.rgb * smoothstep(0.0, 0.03, s.a);",
            "  c += texture2D(uTex3, vUv).rgb * uQ.x;",
            "  vec2 sd = (vUv - uLightUV.xy) * vec2(uRes.x / uRes.y, 1.0) * 3.0; float cosSun = 1.0 - 0.5 * dot(sd, sd);",
            "  float sky = smoothstep(0.0, 0.03, s.a); vec3 sunCol = vec3(1.0, 0.36, 0.12);",
            "  vec3 glow = sunCol * (0.45 * pow(max(cosSun, 0.0), 12.0) + 0.5 * pow(max(cosSun, 0.0), 120.0));",
            "  c = mix(c + glow * sky, vec3(1.0, 0.9, 0.7), smoothstep(0.989, 0.993, cosSun) * sky);",
            "  gl_FragColor = vec4(clamp(c, 0.0, 1.0), 1.0);",
            "}"
        ].join("\n")
    };

    // ======================================================================
    // Styles: ordered pass chains
    // ======================================================================
    function bloom(src, threshold, radius) {
        return [
            { fs: "bright", in: src, out: "h1", p: [threshold] },
            { fs: "blur", in: "h1", out: "h2", p: [1, 0, radius] },
            { fs: "blur", in: "h2", out: "h1", p: [0, 1, radius] },
            { fs: "blur", in: "h1", out: "h2", p: [1, 0, radius * 1.8] },
            { fs: "blur", in: "h2", out: "h1", p: [0, 1, radius * 1.8] }
        ];
    }
    var STYLES = {};
    var ORDER = [];
    var BUFFERS = ["scene", "a", "b", "lit", "h1", "h2", "h3"];
    function validChain(passes) {
        for (var i = 0; i < passes.length; i++) {
            var p = passes[i];
            if (!FRAG[p.fs]) return "unknown shader '" + p.fs + "'";
            if (BUFFERS.indexOf(p.in) < 0) return "unknown input '" + p.in + "'";
            if (p.in2 && BUFFERS.indexOf(p.in2) < 0) return "unknown input '" + p.in2 + "'";
            if (p.in3 && BUFFERS.indexOf(p.in3) < 0) return "unknown input '" + p.in3 + "'";
            if (p.out !== "screen" && (BUFFERS.indexOf(p.out) < 0 || p.out === "scene")) return "bad output '" + p.out + "'";
            if (p.in4 && BUFFERS.indexOf(p.in4) < 0) return "unknown input '" + p.in4 + "'";
            if (p.out === p.in || p.out === p.in2 || p.out === p.in3 || p.out === p.in4) return "pass " + i + " reads and writes '" + p.out + "'";
        }
        return null;
    }
    function define(id, def) {
        var bad = validChain(def.passes || []);
        if (bad) { warn("style '" + id + "' rejected: " + bad); return null; }
        if (!STYLES[id]) ORDER.push(id);
        STYLES[id] = { id: id, name: def.name || id, passes: def.passes || [], failed: false };
        return STYLES[id];
    }
    define("classic", { name: "Classic", passes: [] });
    [["red", "Red", 1, 0.05, 0.05], ["orange", "Orange", 1, 0.5, 0.0], ["yellow", "Yellow", 1, 0.95, 0.05], ["green", "Green", 0.1, 1, 0.15],
        ["blue", "Blue", 0.1, 0.35, 1], ["indigo", "Indigo", 0.3, 0.1, 0.85], ["violet", "Violet", 0.65, 0.15, 1]].forEach(function (k) {
        define("color-" + k[0], { name: k[1], passes: [{ fs: "mono", in: "scene", out: "screen", p: [k[2], k[3], k[4], 1] }] });
    });
    define("rainbow", { name: "Rainbow", passes: [{ fs: "rainbow", in: "scene", out: "screen" }] });
    define("neon", { name: "Neon glow", passes: bloom("scene", 0.45, 1.5).concat([
        { fs: "finish", in: "scene", in2: "h1", out: "screen", p: [1.1, 0.15, 0.25, 0], q: [0, 0.15] }]) });
    define("synthwave", { name: "Synthwave", passes: [{ fs: "grade", in: "scene", out: "a", p: [1, 1] }].concat(bloom("a", 0.4, 1.5), [
        { fs: "finish", in: "a", in2: "h1", out: "screen", p: [0.9, 0.5, 0.35, 0.25], q: [0.05, 0.1] }]) });
    define("crt", { name: "CRT arcade", passes: bloom("scene", 0.5, 1.2).concat([
        { fs: "finish", in: "scene", in2: "h1", out: "a", p: [0.45, 0, 0, 0], q: [0, 0] },
        { fs: "crt", in: "a", out: "screen", p: [0.12, 0.45, 0.5, 0.45] }]) });
    define("hyperspeed", { name: "Hyperspeed", passes: [{ fs: "radial", in: "scene", out: "screen", p: [0.09, 0.5] }] });
    define("pixel", { name: "Pixel", passes: [{ fs: "pixel", in: "scene", out: "screen", p: [4, 6, 1] }] });
    define("noir", { name: "Noir", passes: [{ fs: "grade", in: "scene", out: "a", p: [2, 1] },
        { fs: "finish", in: "a", out: "screen", p: [0, 0, 0.5, 0], q: [0.12, 0] }] });
    define("matrix", { name: "Matrix", passes: [{ fs: "grade", in: "scene", out: "a", p: [3, 1] },
        { fs: "finish", in: "a", out: "screen", p: [0, 0, 0.35, 0.35], q: [0.1, 0] }] });

    // Keep object identities so define() replacements are never assumed to be identities.
    var zeroAmountStyles = ORDER.map(function (id) { return STYLES[id]; });

    // Light modes: a pass chain that turns "scene" (+ depth) into the lit frame. The final pass writes to
    // "lit" (or to the screen when the style has no passes); the style's "scene" inputs then read "lit".
    // h3 can be reused by bloom once the lighting pass has consumed the shadow mask.
    function shadowPass(mode) {
        return { fs: "shadows", in: "scene", out: "h3", p: [mode === "sunset" ? 0.050 : mode === "night" ? 0.027 : 0.037] };
    }
    var LIGHTS = {
        normal: { id: "normal", name: "Off", dir: null, passes: [] },
        sunny: { id: "sunny", name: "Sunny", dir: SUN_DIR, failed: false, passes: [
            shadowPass("sunny"),
            { fs: "sunny", in: "scene", out: "a", in2: "h3" },
            { fs: "rays", in: "a", out: "h1", p: [1.0, 0.955, 0.035] },
            { fs: "lcomp", in: "a", in2: "h1", in3: "h1", out: "lit", p: [1.0, 0.92, 0.72], q: [0] }
        ] },
        night: { id: "night", name: "Night", dir: MOON_DIR, failed: false, passes: [
            shadowPass("night"),
            { fs: "night", in: "scene", out: "a", in2: "h3" },
            { fs: "rays", in: "a", out: "h1", p: [1.0, 0.95, 0.045] },
            { fs: "bright", in: "a", in2: "scene", out: "h2", p: [0.5, 1] },
            { fs: "blur", in: "h2", out: "h3", p: [1, 0, 1.6] },
            { fs: "blur", in: "h3", out: "h2", p: [0, 1, 1.6] },
            { fs: "lcomp", in: "a", in2: "h1", in3: "h2", out: "lit", p: [0.55, 0.65, 0.95], q: [0.7] }
        ] }
    };
    // Sunset: the sun sits straight ahead along the course axis, about 18 degrees above the lane.
    LIGHTS.sunset = { id: "sunset", name: "Sunset", dir: norm3([0.0, -0.454, 0.891]), fixedUV: [0.5, 0.6], failed: false, passes: [
        shadowPass("sunset"),
        { fs: "sunset", in: "scene", out: "a", in2: "h3" },
        { fs: "rays", in: "a", out: "h1", p: [1.0, 0.95, 0.05] },
        { fs: "bright", in: "a", in2: "scene", out: "h2", p: [0.5, 1] },
        { fs: "blur", in: "h2", out: "h3", p: [1, 0, 1.6] },
        { fs: "blur", in: "h3", out: "h2", p: [0, 1, 1.6] },
        { fs: "lcompSky", in: "a", in2: "h1", in3: "h2", out: "lit", p: [1.0, 0.4, 0.15], q: [0.6] }
    ] };
    var LIGHT_ORDER = ["normal", "sunny", "sunset", "night"];
    // White track with lighting Off: not in the menu, used in place of "normal" (it needs the depth for shadows)
    var WORLD_LIGHTS = {};
    function worldLight(world, mode) {
        var key = world + "-" + mode;
        if (!WORLD_LIGHTS[key]) {
            var base = LIGHTS[mode] || LIGHTS.normal;
            WORLD_LIGHTS[key] = { id: key, dir: base.dir || SUN_DIR, fixedUV: base.fixedUV, failed: false,
                passes: (mode === "normal" ? [] : [shadowPass(mode)]).concat([{ fs: world, in: "scene", in2: "h3", out: "lit" }]) };
        }
        return WORLD_LIGHTS[key];
    }
    var WHITE_OFF = { id: "normal", name: "Off", dir: SUN_DIR, failed: false, passes: [{ fs: "white", in: "scene", out: "lit" }] };

    // ======================================================================
    // Settings
    // ======================================================================
    var styleId = (function () {
        var s = lsGet(KEY_STYLE);
        if (s && STYLES[s]) return s;
        return lsGet(KEY_RAINBOW_OLD) === "0" ? "classic" : "rainbow";   // the old Rainbow checkbox
    })();
    var lightId = (function () { var s = lsGet(KEY_LIGHT); return s && LIGHTS[s] ? s : "normal"; })();
    document.documentElement.setAttribute("data-slope-light", lightId);
    var intensity = (function () { var v = parseFloat(lsGet(KEY_FX)); return v >= 0 && v <= 1 ? v : 1; })();
    var lineDull = (function () { var v = parseFloat(lsGet("slope.lineDull")); return v >= 0 && v <= 1 ? v : 0.5; })();   // white track grid lines (Grid lines slider)
    var reflSteps = (function () { var v = parseInt(lsGet("slope.reflSteps"), 10); return v >= 8 && v <= 96 ? v : 96; })();
    var trackColor = lsGet("slope.trackColor") === "white" ? "white" : "black";
    var enabled = true;
    var rtOn = lsGet("slope.rt") === "1";   // Ray Tracing (Experimental)
    var rtCache = {};
    var rtSteps = (function () { var v = parseInt(lsGet("slope.rtSteps"), 10); return v >= 1 && v <= 10 ? v : 3; })();   // Ray Traced Steps slider
    function setRtSteps(v) {
        v = parseInt(v, 10); if (!(v >= 1)) v = 1; if (v > 10) v = 10;
        rtSteps = v; lsSet("slope.rtSteps", v);
        var r = document.getElementById("hud-rt-steps"), t = document.getElementById("hud-rt-steps-val");
        if (r && +r.value !== v) r.value = v; if (t) t.textContent = v;
    }
    // The light with the ray-traced passes appended: its last pass writes "b", then three trace/mix bounces end in "lit".
    function rtLight(base) {
        var key = (base === WHITE_OFF ? "white-" : "") + base.id;
        var c = rtCache[key];
        if (c && c.base === base && c.steps === rtSteps) return c;
        // Start with the same visibility pass, then add the experimental AO before lighting. Keep the
        // sky, neon, light shafts, bounce and reflection passes on their original inputs.
        var original = base.passes;
        var baseHasShadow = original.length && original[0].fs === "shadows";
        var shading = baseHasShadow ? original.slice(1) : original;
        var n = shading.length, pre = [], lp = [], src = "scene", aoMix = 0.75;
        if (n) {
            pre = [baseHasShadow ? original[0] : shadowPass(base.id), { fs: "rtTrace", in: "scene", out: "h1", p: [3] }];
            src = n === 1 ? "a" : "b";
            lp = shading.map(function (p, i) {
                var o = Object.assign({}, p);
                if (i === 0) { o.in2 = "h3"; o.in3 = "h1"; o.q = [0, 0, 0, 1]; }
                if (i === n - 1) o.out = src;
                return o;
            });
            aoMix = 0;
        }
        var mid = src === "a" ? "b" : "a";
        // rtSteps bounces (Ray Traced Steps slider): each traces the previous bounce's lit frame and relights the
        // base frame with it; outputs alternate between "lit" and mid so the last one lands in "lit".
        var bounces = [], prev = src;
        for (var i = 0; i < rtSteps; i++) {
            var out = (rtSteps - 1 - i) % 2 === 0 ? "lit" : mid;
            // GPU budget: the first bounce casts 8 rays per pixel, later ones (which only add fainter indirect light) 4;
            // the full-size reflection march runs on the last bounce only (its hit point is the same every bounce)
            var last = i === rtSteps - 1;
            bounces.push({ fs: "rtTrace", in: prev, out: "h1", p: [i >= 3 ? i + 1 : i, i === 0 ? 8 : 4] },   // jitter seed 3 is the pre-pass's
                { fs: "rtMix", in: src, in2: "h1", in3: prev, in4: "scene", out: out, p: [aoMix, n && last ? 1 : 0] });   // p[1]: ray-traced track reflections (lighting modes)
            prev = out;
        }
        c = { id: base.id, name: base.name, dir: base.dir || SUN_DIR, fixedUV: base.fixedUV, failed: false, base: base,
            steps: rtSteps, passes: pre.concat(lp, bounces) };
        var bad = validChain(c.passes); if (bad) { warn("ray tracing chain rejected: " + bad); c.failed = true; }
        rtCache[key] = c;
        return c;
    }
    function setRayTracing(on) {
        rtOn = !!on; lsSet("slope.rt", rtOn ? "1" : "0");
        var cb = document.getElementById("hud-rt"); if (cb && cb.checked !== rtOn) cb.checked = rtOn;
    }

    // ======================================================================
    // Context adoption and frame hooks
    // ======================================================================
    var gl = null, g = null, isGL2 = false, res = null, dirty = false;
    var vaoMode = "none", vaoExt = null;   // "gl2" | "oes" | "none": how the pass quad's vertex state is kept
    var redirectActive = false;   // the game's default-framebuffer binds go to res.main (lighting on)
    var vpMat = null;             // last unity_MatrixVP upload (Float32Array[16], column-major)
    var stats = { frames: 0, presented: 0, passes: 0, errors: 0, failed: 0, lastPassMs: 0, vao: "none", depth: "none" };
    var errorTick = 0, t0 = (window.performance && performance.now) ? performance.now() : Date.now();
    function now() { return ((window.performance && performance.now) ? performance.now() : Date.now()); }

    function adopt(ctx) {
        gl = ctx; g = bindRaw(ctx); isGL2 = !!(window.WebGL2RenderingContext && ctx instanceof WebGL2RenderingContext);
        if (isGL2 && g.createVertexArray) vaoMode = "gl2";
        else { try { vaoExt = g.getExtension("OES_vertex_array_object"); } catch (e) { vaoExt = null; } vaoMode = vaoExt ? "oes" : "none"; }
        stats.vao = vaoMode;
        if (ctx.canvas && ctx.canvas.addEventListener) {
            ctx.canvas.addEventListener("webglcontextlost", function () { res = null; redirectActive = false; }, false);
        }
    }

    // The game's context is the one that draws; the loader's capability probes never do.
    function hookProto(P) {
        if (!P) return;
        var oBind = P.bindFramebuffer, oGetLoc = P.getUniformLocation, oU4 = P.uniform4fv, oM4 = P.uniformMatrix4fv;
        var oInv = P.invalidateFramebuffer, oInvSub = P.invalidateSubFramebuffer;
        P.bindFramebuffer = function (target, fb) {
            var isRead = this.READ_FRAMEBUFFER && target === this.READ_FRAMEBUFFER;
            if (target === this.FRAMEBUFFER) { this.__slopeFbNull = (fb === null); this.__slopeReadNull = (fb === null); }
            else if (isRead) this.__slopeReadNull = (fb === null);
            else this.__slopeFbNull = (fb === null);
            if (fb === null && redirectActive && this === gl && ensureMain()) fb = res.main.fbo;   // the lighting's capture target stands in for the canvas
            return oBind.call(this, target, fb);
        };
        P.getUniformLocation = function (program, name) {
            var loc = oGetLoc.apply(this, arguments);
            if (loc && VP_UNIFORM.test(String(name))) loc.__slopeVP = true;
            return loc;
        };
        function noteVP(ctx, loc, v, srcOffset) {
            if (loc && loc.__slopeVP && ctx === gl && v && v.length >= 16) {
                var off = srcOffset | 0;
                if (!vpMat) vpMat = new Float32Array(16);
                for (var i = 0; i < 16; i++) vpMat[i] = v[off + i];
            }
        }
        P.uniform4fv = function (loc, v, srcOffset) { noteVP(this, loc, v, srcOffset); return oU4.apply(this, arguments); };
        P.uniformMatrix4fv = function (loc, transpose, v, srcOffset) { if (!transpose) noteVP(this, loc, v, srcOffset); return oM4.apply(this, arguments); };
        // Discarding the "canvas" while it is really the lighting's framebuffer would throw away the depth the pass needs.
        function logicalNull(ctx, target) { return (ctx.READ_FRAMEBUFFER && target === ctx.READ_FRAMEBUFFER) ? ctx.__slopeReadNull !== false : ctx.__slopeFbNull !== false; }
        if (oInv) P.invalidateFramebuffer = function (target) { if (redirectActive && this === gl && logicalNull(this, target)) return; return oInv.apply(this, arguments); };
        if (oInvSub) P.invalidateSubFramebuffer = function (target) { if (redirectActive && this === gl && logicalNull(this, target)) return; return oInvSub.apply(this, arguments); };
        function wrapDraw(name) {
            var o = P[name];
            if (!o) return;
            P[name] = function () {
                if (this.__slopeFbNull !== false) {   // undefined = never bound anything = default framebuffer
                    if (!gl) adopt(this);
                    if (this === gl) dirty = true;
                }
                return o.apply(this, arguments);
            };
        }
        ["drawArrays", "drawElements", "drawArraysInstanced", "drawElementsInstanced", "drawRangeElements"].forEach(wrapDraw);
    }
    hookProto(window.WebGLRenderingContext && WebGLRenderingContext.prototype);
    hookProto(window.WebGL2RenderingContext && WebGL2RenderingContext.prototype);

    var origRAF = window.requestAnimationFrame;
    window.requestAnimationFrame = function (cb) {
        if (typeof cb !== "function") return origRAF.call(window, cb);
        return origRAF.call(window, function (t) {
            try { return cb(t); }
            finally { if (dirty) { dirty = false; var sceneState; try { sceneState = runSceneHooks(t); } catch (e) { stats.errors++; warn("scene hook failed: " + e); } try { present(sceneState); } catch (e) { stats.errors++; warn("present failed: " + e); } } }
        });
    };
    // Scene hooks (SlopeShaders.onScene): other modules draw into the game's frame after the game's draws and before
    // the post-processing, with the depth buffer of the frame still there (coins.js). The hook gets the raw entry
    // points, the frame's size and whether the frame is the lighting stand-in; the framebuffer, viewport, program,
    // buffers, textures, vertex array and the enable bits are saved around it like around the passes.
    var sceneHooks = [];
    function runSceneHooks(timestamp) {
        if (!sceneHooks.length || !gl || (gl.isContextLost && gl.isContextLost())) return;
        var w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
        if (!(w > 0 && h > 0)) return;
        var state = saveState();
        try {
            var target = redirectActive && res && res.main && res.main.ok ? res.main.fbo : null;
            g.bindFramebuffer(gl.FRAMEBUFFER, target);
            if (isGL2) g.bindBuffer(gl.PIXEL_UNPACK_BUFFER, null);
            g.viewport(0, 0, w, h);
            var info = { timestamp: timestamp, gl: gl, g: g, isGL2: isGL2, vaoMode: vaoMode, vaoExt: vaoExt, width: w, height: h, redirected: !!target, vp: vpMat };
            for (var i = 0; i < sceneHooks.length; i++) { try { sceneHooks[i](info); } catch (e) { stats.errors++; warn("scene hook: " + e); } }
        } finally { restoreState(state); }
        return state;
    }

    // ======================================================================
    // Camera: near, far, field of view and orientation from unity_MatrixVP
    // ======================================================================
    var CAMERA = { near: 0.3, far: 1000, a: 0, b: 1.7320508, right: [1, 0, 0], up: [0, 1, 0], back: [0, 0, 1], pos: [0, 0, 0], live: false };
    function updateCamera(w, h) {
        var aspect = w / Math.max(1, h);
        var v = vpMat;
        if (v) {
            // VP = P * V. P's last row is (0, 0, -1, 0), so VP's last row is -V's third row (the camera's back axis), its
            // third row is c * (that) + (0, 0, 0, d) with c = -(f+n)/(f-n), d = -2fn/(f-n), and rows 0 and 1 are the right
            // and up axes scaled by 1/(tan(fov/2)*aspect) and 1/tan(fov/2).
            var r3 = [v[3], v[7], v[11], v[15]], r2 = [v[2], v[6], v[10], v[14]];
            var n3 = Math.hypot(r3[0], r3[1], r3[2]);
            if (n3 > 1e-6) {
                var c = -(r2[0] * r3[0] + r2[1] * r3[1] + r2[2] * r3[2]) / (n3 * n3), d = r2[3] + c * r3[3];
                var near = d / (c - 1), far = d / (c + 1);
                var a = Math.hypot(v[0], v[4], v[8]) / n3, b = Math.hypot(v[1], v[5], v[9]) / n3;
                if (isFinite(near) && isFinite(far) && near > 0.001 && far > near * 2 && a > 0.1 && b > 0.1) {
                    CAMERA.near = near; CAMERA.far = Math.min(far, 1e6); CAMERA.a = a; CAMERA.b = b;
                    var na = Math.hypot(v[0], v[4], v[8]) || 1, nb = Math.hypot(v[1], v[5], v[9]) || 1;
                    CAMERA.right = [v[0] / na, v[4] / na, v[8] / na];
                    CAMERA.up = [v[1] / nb, v[5] / nb, v[9] / nb];
                    CAMERA.back = [-r3[0] / n3, -r3[1] / n3, -r3[2] / n3];
                    // camera position: V * (pos, 1) = 0, with V's translation column (v[12] / na, v[13] / nb, -r3[3] / n3)
                    var tx = v[12] / na, ty = v[13] / nb, tz = -r3[3] / n3, R = CAMERA.right, U = CAMERA.up, B = CAMERA.back;
                    CAMERA.pos = [-(tx * R[0] + ty * U[0] + tz * B[0]), -(tx * R[1] + ty * U[1] + tz * B[1]), -(tx * R[2] + ty * U[2] + tz * B[2])];
                    CAMERA.live = true;
                }
            }
        }
        if (!CAMERA.live) { CAMERA.b = 1.7320508; CAMERA.a = CAMERA.b / aspect; }   // Unity's default 60-degree camera until the matrix shows up
        return CAMERA;
    }
    function lightInView(dirW, fixedUV) {
        var C = CAMERA;
        var L = [C.right[0] * dirW[0] + C.right[1] * dirW[1] + C.right[2] * dirW[2], C.up[0] * dirW[0] + C.up[1] * dirW[1] + C.up[2] * dirW[2], C.back[0] * dirW[0] + C.back[1] * dirW[1] + C.back[2] * dirW[2]];
        var uv = [0.5, 0.5], front = 0;
        if (L[2] < -1e-3) { uv = [0.5 + 0.5 * C.a * L[0] / -L[2], 0.5 + 0.5 * C.b * L[1] / -L[2]]; front = 1; }
        if (fixedUV) { uv = fixedUV; front = 1; }
        return { dir: L, uv: uv, front: front };
    }

    // ======================================================================
    // Resources
    // ======================================================================
    function compile(type, src) {
        var sh = g.createShader(type);
        g.shaderSource(sh, src); g.compileShader(sh);
        if (!g.getShaderParameter(sh, gl.COMPILE_STATUS)) { var log = g.getShaderInfoLog(sh); g.deleteShader(sh); throw new Error(log); }
        return sh;
    }
    var UNIFORMS = ["uTex", "uTex2", "uTex3", "uTex4", "uDepth", "uRes", "uTexel", "uShadowRes", "uTime", "uHue", "uSpeed", "uAmount", "uReflSteps", "uTrack", "uLine", "uCamPos", "uP", "uQ", "uCam", "uRot", "uLight", "uLightUV"];
    function program(fsName) {
        var p = res.programs[fsName];
        if (p !== undefined) return p;
        try {
            var vs = compile(gl.VERTEX_SHADER, VERT), fs = compile(gl.FRAGMENT_SHADER, HEAD + "\n" + FRAG[fsName]);
            var prog = g.createProgram();
            g.attachShader(prog, vs); g.attachShader(prog, fs);
            g.bindAttribLocation(prog, 0, "aPos");
            g.linkProgram(prog);
            if (!g.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(g.getProgramInfoLog(prog));
            p = { prog: prog, u: {} };
            UNIFORMS.forEach(function (n) { p.u[n] = g.getUniformLocation(prog, n); });
        } catch (e) {
            stats.failed++; warn("shader '" + fsName + "' failed: " + e.message);
            p = null;
        }
        res.programs[fsName] = p;
        return p;
    }
    function makeTex(w, h, fmt, filter) {
        var tex = g.createTexture();
        g.bindTexture(gl.TEXTURE_2D, tex);
        g.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
        g.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
        g.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        g.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        g.texImage2D(gl.TEXTURE_2D, 0, fmt, w, h, 0, fmt, gl.UNSIGNED_BYTE, null);
        return tex;
    }
    function makeTarget(w, h, fmt) {
        var tex = makeTex(w, h, fmt, gl.LINEAR);
        var fbo = g.createFramebuffer();
        g.bindFramebuffer(gl.FRAMEBUFFER, fbo);
        g.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
        var ok = g.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
        return { tex: tex, fbo: fbo, w: w, h: h, ok: ok };
    }
    function dropTarget(b) { if (!b) return; if (b.fbo) g.deleteFramebuffer(b.fbo); if (b.tex) g.deleteTexture(b.tex); if (b.depth) g.deleteTexture(b.depth); }
    // The lighting's stand-in for the canvas: colour + a depth-stencil texture the passes can sample.
    function makeMain(w, h) {
        var m = { w: w, h: h, tex: makeTex(w, h, gl.RGBA, gl.LINEAR), depth: null, fbo: g.createFramebuffer(), ok: false, depthOk: false };
        g.bindFramebuffer(gl.FRAMEBUFFER, m.fbo);
        g.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, m.tex, 0);
        var depthTexOk = false;
        try {
            if (isGL2) {
                m.depth = g.createTexture(); g.bindTexture(gl.TEXTURE_2D, m.depth);
                g.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); g.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
                g.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); g.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
                g.texImage2D(gl.TEXTURE_2D, 0, gl.DEPTH24_STENCIL8, w, h, 0, gl.DEPTH_STENCIL, gl.UNSIGNED_INT_24_8, null);
                g.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_STENCIL_ATTACHMENT, gl.TEXTURE_2D, m.depth, 0);
                depthTexOk = true;
            } else {
                var ext = g.getExtension("WEBGL_depth_texture");
                if (ext) {
                    m.depth = g.createTexture(); g.bindTexture(gl.TEXTURE_2D, m.depth);
                    g.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); g.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
                    g.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); g.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
                    g.texImage2D(gl.TEXTURE_2D, 0, gl.DEPTH_STENCIL, w, h, 0, gl.DEPTH_STENCIL, ext.UNSIGNED_INT_24_8_WEBGL, null);
                    g.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_STENCIL_ATTACHMENT, gl.TEXTURE_2D, m.depth, 0);
                    depthTexOk = true;
                }
            }
        } catch (e) { depthTexOk = false; }
        if (depthTexOk && g.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE) { m.ok = true; m.depthOk = true; }
        else {
            // no sampleable depth: give the game a plain depth-stencil renderbuffer so it still renders correctly
            if (m.depth) { g.deleteTexture(m.depth); m.depth = null; }
            var rb = g.createRenderbuffer(); g.bindRenderbuffer(gl.RENDERBUFFER, rb);
            g.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_STENCIL, w, h);
            g.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_STENCIL_ATTACHMENT, gl.RENDERBUFFER, rb);
            g.bindRenderbuffer(gl.RENDERBUFFER, null);
            m.rb = rb; m.ok = g.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
        }
        stats.depth = m.depthOk ? (isGL2 ? "texture" : "ext") : "none";
        return m;
    }
    // Called from the game's bindFramebuffer(null) while redirecting: the stand-in must exist and match the canvas size.
    // It allocates in the middle of the game's frame only when the canvas has just been resized.
    function ensureMain() {
        if (!res) return false;
        var w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
        if (!(w > 0 && h > 0)) return false;
        if (res.main && res.main.w === w && res.main.h === h) return res.main.ok;
        var prev = g.getParameter(gl.FRAMEBUFFER_BINDING), prevRead = isGL2 ? g.getParameter(gl.READ_FRAMEBUFFER_BINDING) : null;
        var prevTex = g.getParameter(gl.TEXTURE_BINDING_2D), prevRb = g.getParameter(gl.RENDERBUFFER_BINDING);
        var prevUnpack = isGL2 ? g.getParameter(gl.PIXEL_UNPACK_BUFFER_BINDING) : null;
        if (isGL2) g.bindBuffer(gl.PIXEL_UNPACK_BUFFER, null);
        if (res.main) { dropTarget(res.main); if (res.main.rb) g.deleteRenderbuffer(res.main.rb); }
        res.main = makeMain(w, h);
        g.bindTexture(gl.TEXTURE_2D, prevTex);
        g.bindRenderbuffer(gl.RENDERBUFFER, prevRb);
        if (isGL2) { g.bindBuffer(gl.PIXEL_UNPACK_BUFFER, prevUnpack); g.bindFramebuffer(gl.DRAW_FRAMEBUFFER, prev); g.bindFramebuffer(gl.READ_FRAMEBUFFER, prevRead); }
        else g.bindFramebuffer(gl.FRAMEBUFFER, prev);
        if (!res.main.ok) warn("lighting framebuffer incomplete; lighting disabled");
        return res.main.ok;
    }
    function dropResources() {
        if (!res) return;
        try {
            Object.keys(res.buffers).forEach(function (k) { dropTarget(res.buffers[k]); });
            if (res.main) { dropTarget(res.main); if (res.main.rb) g.deleteRenderbuffer(res.main.rb); }
            Object.keys(res.programs).forEach(function (k) { if (res.programs[k]) g.deleteProgram(res.programs[k].prog); });
            if (res.quad) g.deleteBuffer(res.quad);
            if (res.vao && vaoMode === "gl2") g.deleteVertexArray(res.vao);
            else if (res.vao && vaoExt) vaoExt.deleteVertexArrayOES(res.vao);
        } catch (e) { /* context may be gone */ }
        res = null; redirectActive = false;
    }
    function ensureResources(w, h) {
        if (res && res.w === w && res.h === h) return true;
        var programs = res ? res.programs : null, quad = res ? res.quad : null, vao = res ? res.vao : null, main = res ? res.main : null;
        if (res) { Object.keys(res.buffers).forEach(function (k) { dropTarget(res.buffers[k]); }); }
        var attrs = null; try { attrs = g.getContextAttributes(); } catch (e) { /* ignore */ }
        var sceneFmt = (attrs && attrs.alpha === false) ? gl.RGB : gl.RGBA;   // copyTexSubImage2D needs the texture to match the canvas
        var hw = Math.max(1, Math.round(w / 2)), hh = Math.max(1, Math.round(h / 2));
        res = { w: w, h: h, programs: programs || {}, quad: quad, vao: vao, main: main, buffers: {} };
        res.buffers.scene = { tex: makeTex(w, h, sceneFmt, gl.LINEAR), fbo: null, w: w, h: h, ok: true };   // the capture is never rendered into
        res.buffers.a = makeTarget(w, h, gl.RGBA);
        res.buffers.b = makeTarget(w, h, gl.RGBA);
        res.buffers.lit = makeTarget(w, h, gl.RGBA);
        res.buffers.h1 = makeTarget(hw, hh, gl.RGBA);
        res.buffers.h2 = makeTarget(hw, hh, gl.RGBA);
        res.buffers.h3 = makeTarget(hw, hh, gl.RGBA);
        g.bindFramebuffer(gl.FRAMEBUFFER, null);
        if (!res.quad) {
            res.quad = g.createBuffer();
            g.bindBuffer(gl.ARRAY_BUFFER, res.quad);
            g.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);   // one triangle covers the screen
            if (vaoMode === "gl2") { res.vao = g.createVertexArray(); g.bindVertexArray(res.vao); }
            else if (vaoMode === "oes") { res.vao = vaoExt.createVertexArrayOES(); vaoExt.bindVertexArrayOES(res.vao); }
            if (vaoMode !== "none") {
                g.bindBuffer(gl.ARRAY_BUFFER, res.quad);
                g.enableVertexAttribArray(0);
                g.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
                if (vaoMode === "gl2") g.bindVertexArray(null); else vaoExt.bindVertexArrayOES(null);
            }
        }
        var ok = ["a", "b", "lit", "h1", "h2", "h3"].every(function (k) { return res.buffers[k].ok; });
        if (!ok) warn("framebuffers incomplete; post-processing disabled");
        return ok;
    }

    // ======================================================================
    // Presenting a frame
    // ======================================================================
    var TEX_UNITS = 5, maxAttribs = 0;
    function saveState() {
        var s = {};
        s.program = g.getParameter(gl.CURRENT_PROGRAM);
        s.fb = g.getParameter(gl.FRAMEBUFFER_BINDING);
        if (isGL2) s.readFb = g.getParameter(gl.READ_FRAMEBUFFER_BINDING);
        s.arrayBuf = g.getParameter(gl.ARRAY_BUFFER_BINDING);
        s.activeTex = g.getParameter(gl.ACTIVE_TEXTURE);
        s.tex = [];
        s.samplers = [];
        for (var i = 0; i < TEX_UNITS; i++) {
            g.activeTexture(gl.TEXTURE0 + i); s.tex.push(g.getParameter(gl.TEXTURE_BINDING_2D));
            if (isGL2) { s.samplers.push(g.getParameter(gl.SAMPLER_BINDING)); g.bindSampler(i, null); }   // a sampler object would override the pass textures' filtering
        }
        s.viewport = g.getParameter(gl.VIEWPORT);
        s.scissor = g.isEnabled(gl.SCISSOR_TEST);
        s.blend = g.isEnabled(gl.BLEND);
        s.depth = g.isEnabled(gl.DEPTH_TEST);
        s.stencil = g.isEnabled(gl.STENCIL_TEST);
        s.cull = g.isEnabled(gl.CULL_FACE);
        s.colorMask = g.getParameter(gl.COLOR_WRITEMASK);
        s.sampleCov = g.isEnabled(gl.SAMPLE_COVERAGE); s.a2c = g.isEnabled(gl.SAMPLE_ALPHA_TO_COVERAGE);
        s.renderbuffer = g.getParameter(gl.RENDERBUFFER_BINDING);
        if (isGL2) {
            s.discard = g.isEnabled(gl.RASTERIZER_DISCARD);
            s.unpackBuf = g.getParameter(gl.PIXEL_UNPACK_BUFFER_BINDING);
        }
        if (vaoMode === "gl2") s.vao = g.getParameter(gl.VERTEX_ARRAY_BINDING);
        else if (vaoMode === "oes") s.vao = g.getParameter(vaoExt.VERTEX_ARRAY_BINDING_OES);
        else {
            s.attribs = [];
            var n = maxAttribs || (maxAttribs = g.getParameter(gl.MAX_VERTEX_ATTRIBS));   // constant: query once, not per frame
            for (var a = 0; a < n; a++) {
                var en = g.getVertexAttrib(a, gl.VERTEX_ATTRIB_ARRAY_ENABLED);
                s.attribs.push(en);
                if (en && a > 0) g.disableVertexAttribArray(a);
            }
            s.attrib0 = { buf: g.getVertexAttrib(0, gl.VERTEX_ATTRIB_ARRAY_BUFFER_BINDING), size: g.getVertexAttrib(0, gl.VERTEX_ATTRIB_ARRAY_SIZE), type: g.getVertexAttrib(0, gl.VERTEX_ATTRIB_ARRAY_TYPE),
                norm: g.getVertexAttrib(0, gl.VERTEX_ATTRIB_ARRAY_NORMALIZED), stride: g.getVertexAttrib(0, gl.VERTEX_ATTRIB_ARRAY_STRIDE), off: g.getVertexAttribOffset(0, gl.VERTEX_ATTRIB_ARRAY_POINTER) };
            s.elementBuf = g.getParameter(gl.ELEMENT_ARRAY_BUFFER_BINDING);
        }
        return s;
    }
    function restoreState(s) {
        if (vaoMode === "gl2") g.bindVertexArray(s.vao);
        else if (vaoMode === "oes") vaoExt.bindVertexArrayOES(s.vao);
        else {
            for (var a = 0; a < s.attribs.length; a++) { if (s.attribs[a]) g.enableVertexAttribArray(a); else g.disableVertexAttribArray(a); }
            g.bindBuffer(gl.ARRAY_BUFFER, s.attrib0.buf);
            if (s.attrib0.buf) g.vertexAttribPointer(0, s.attrib0.size, s.attrib0.type, s.attrib0.norm, s.attrib0.stride, s.attrib0.off);
            g.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, s.elementBuf);
        }
        g.bindBuffer(gl.ARRAY_BUFFER, s.arrayBuf);
        for (var i = 0; i < TEX_UNITS; i++) { g.activeTexture(gl.TEXTURE0 + i); g.bindTexture(gl.TEXTURE_2D, s.tex[i]); if (isGL2) g.bindSampler(i, s.samplers[i]); }
        g.activeTexture(s.activeTex);
        g.bindRenderbuffer(gl.RENDERBUFFER, s.renderbuffer);
        if (isGL2) g.bindBuffer(gl.PIXEL_UNPACK_BUFFER, s.unpackBuf);
        g.useProgram(s.program);
        // The game believes the canvas is bound whenever its own binding was null (or our stand-in). Whether that is the
        // real canvas or the lighting framebuffer for the next frame depends on the redirect decided this frame.
        var standIn = redirectActive && res.main ? res.main.fbo : null;
        var fb = gl.__slopeFbNull !== false ? standIn : s.fb;
        var readFb = gl.__slopeReadNull !== false ? standIn : s.readFb;
        if (isGL2) { g.bindFramebuffer(gl.DRAW_FRAMEBUFFER, fb); g.bindFramebuffer(gl.READ_FRAMEBUFFER, readFb); }
        else g.bindFramebuffer(gl.FRAMEBUFFER, fb);
        g.viewport(s.viewport[0], s.viewport[1], s.viewport[2], s.viewport[3]);
        (s.scissor ? g.enable : g.disable)(gl.SCISSOR_TEST);
        (s.blend ? g.enable : g.disable)(gl.BLEND);
        (s.depth ? g.enable : g.disable)(gl.DEPTH_TEST);
        (s.stencil ? g.enable : g.disable)(gl.STENCIL_TEST);
        (s.cull ? g.enable : g.disable)(gl.CULL_FACE);
        if (isGL2) (s.discard ? g.enable : g.disable)(gl.RASTERIZER_DISCARD);
        (s.sampleCov ? g.enable : g.disable)(gl.SAMPLE_COVERAGE);
        (s.a2c ? g.enable : g.disable)(gl.SAMPLE_ALPHA_TO_COVERAGE);
        g.colorMask(s.colorMask[0], s.colorMask[1], s.colorMask[2], s.colorMask[3]);
    }

    function speedNorm() {
        try { var v = window.SlopeMod && SlopeMod.speed ? SlopeMod.speed() : 0; return Math.max(0, Math.min(1, v / SPEED_REF)); } catch (e) { return 0; }
    }

    // The chain for this frame: the light's passes (writing "lit", or the screen when the style has none), then the
    // style's passes with their "scene" inputs reading "lit".
    function buildChain(light, style) {
        var lp = light && !light.failed ? light.passes : [], sp = style && !style.failed ? style.passes : [];
        if (intensity === 0 && zeroAmountStyles.indexOf(style) >= 0) sp = [];
        if (!lp.length) return sp;
        var chain = lp.map(function (p, i) { return Object.assign({}, p, { _light: true, out: (i === lp.length - 1 && !sp.length) ? "screen" : p.out }); });
        sp.forEach(function (p) { chain.push(Object.assign({}, p, { in: p.in === "scene" ? "lit" : p.in, in2: p.in2 === "scene" ? "lit" : p.in2, in3: p.in3 === "scene" ? "lit" : p.in3 })); });
        return chain;
    }

    function present(sceneState) {
        stats.frames++;
        var flight = window.SlopeMod && SlopeMod.netherFlight && SlopeMod.netherFlight();
        var nether = flight || (window.SlopeMod && SlopeMod.netherScene && SlopeMod.netherScene());
        var portalBlend = window.SlopeMod ? SlopeMod.portalBlend() : 1;
        var over = portalBlend < 1 || (window.SlopeMod && SlopeMod.overworldScene());
        var customWorld = nether || over;
        var transitioning = !!flight || portalBlend < 1;
        var mode = enabled && !transitioning ? lightId : "normal";
        var style = enabled && !transitioning ? STYLES[styleId] : null;
        var light = customWorld ? worldLight(over ? "overworld" : "nether", mode) : (lightId === "normal" && trackColor === "white") ? WHITE_OFF : LIGHTS[lightId];
        if (enabled && !transitioning && rtOn && light && !light.failed) { var rl = rtLight(light); if (!rl.failed) light = rl; }
        var wasRedirected = redirectActive && res && res.main && res.main.ok;
        var chain = (enabled || customWorld) && gl ? buildChain(light, style) : [];
        if (!gl || (gl.isContextLost && gl.isContextLost())) { stats.passes = 0; return; }
        var w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
        if (!(w > 0 && h > 0)) return;
        if (!chain.length && !wasRedirected) { stats.passes = 0; redirectActive = false; return; }
        var tStart = now();
        // Scene hooks have just restored this exact state. Reuse their snapshot rather
        // than synchronously querying the driver a second time in the same frame.
        // The no-VAO path still needs saveState's attribute setup side effects.
        var state = sceneState && vaoMode !== "none" ? sceneState : saveState();
        var drawn = 0;
        try {
            if (sceneState && vaoMode !== "none" && isGL2) {
                for (var unit = 0; unit < TEX_UNITS; unit++) g.bindSampler(unit, null);
            }
            g.activeTexture(gl.TEXTURE0);
            if (isGL2) g.bindBuffer(gl.PIXEL_UNPACK_BUFFER, null);
            if (!ensureResources(w, h)) { if (style) style.failed = true; redirectActive = false; return; }
            var sceneBuf;
            if (wasRedirected && res.main.w === w && res.main.h === h) {
                sceneBuf = res.main;   // the game drew into the stand-in this frame: colour and depth are already textures
            } else {
                sceneBuf = res.buffers.scene;
                g.bindFramebuffer(gl.FRAMEBUFFER, null);
                g.activeTexture(gl.TEXTURE0);
                g.bindTexture(gl.TEXTURE_2D, sceneBuf.tex);
                g.copyTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 0, 0, w, h);
            }
            if (!chain.length) {
                // lighting was just switched off while the frame went to the stand-in: show it as it is
                chain = [{ fs: "lcomp", in: "scene", in2: "scene", in3: "scene", out: "screen", p: [0, 0, 0], q: [0] }];
            }
            g.disable(gl.SCISSOR_TEST); g.disable(gl.BLEND); g.disable(gl.DEPTH_TEST); g.disable(gl.STENCIL_TEST); g.disable(gl.CULL_FACE);
            g.disable(gl.SAMPLE_COVERAGE); g.disable(gl.SAMPLE_ALPHA_TO_COVERAGE);
            if (isGL2) g.disable(gl.RASTERIZER_DISCARD);
            g.colorMask(true, true, true, true);
            if (vaoMode === "gl2") g.bindVertexArray(res.vao);
            else if (vaoMode === "oes") vaoExt.bindVertexArrayOES(res.vao);
            else { g.bindBuffer(gl.ARRAY_BUFFER, res.quad); g.enableVertexAttribArray(0); g.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0); }

            var t = (now() - t0) / 1000, hue = (t / HUE_PERIOD) % 1, speed = speedNorm();
            var cam = updateCamera(w, h);
            var hasDepth = !!(sceneBuf.depth) ? 1 : 0;
            var lv = light && light.dir ? lightInView(light.dir, light.fixedUV) : { dir: [0, 0, 1], uv: [0.5, 0.5], front: 0 };
            var rot = [cam.right[0], cam.right[1], cam.right[2], cam.up[0], cam.up[1], cam.up[2], cam.back[0], cam.back[1], cam.back[2]];
            for (var i = 0; i < chain.length; i++) {
                var pass = chain[i], p = program(pass.fs);
                if (!p) { if (pass._light && light) light.failed = true; else if (style) style.failed = true; break; }
                var src = pass.in === "scene" ? sceneBuf : (res.buffers[pass.in] || sceneBuf);
                var src2 = pass.in2 ? (pass.in2 === "scene" ? sceneBuf : res.buffers[pass.in2]) : src;
                var src3 = pass.in3 ? (pass.in3 === "scene" ? sceneBuf : res.buffers[pass.in3]) : src2;
                var src4 = pass.in4 ? (pass.in4 === "scene" ? sceneBuf : res.buffers[pass.in4]) : src3;
                var dst = pass.out === "screen" ? null : res.buffers[pass.out];
                g.bindFramebuffer(gl.FRAMEBUFFER, dst ? dst.fbo : null);
                var ow = dst ? dst.w : w, oh = dst ? dst.h : h;
                g.viewport(0, 0, ow, oh);
                g.useProgram(p.prog);
                g.activeTexture(gl.TEXTURE0); g.bindTexture(gl.TEXTURE_2D, src.tex);
                g.activeTexture(gl.TEXTURE1); g.bindTexture(gl.TEXTURE_2D, src2.tex);
                g.activeTexture(gl.TEXTURE2); g.bindTexture(gl.TEXTURE_2D, src3.tex);
                g.activeTexture(gl.TEXTURE3); g.bindTexture(gl.TEXTURE_2D, sceneBuf.depth || src.tex);
                g.activeTexture(gl.TEXTURE4); g.bindTexture(gl.TEXTURE_2D, src4.tex); if (p.u.uTex4) g.uniform1i(p.u.uTex4, 4);
                if (p.u.uTex) g.uniform1i(p.u.uTex, 0); if (p.u.uTex2) g.uniform1i(p.u.uTex2, 1); if (p.u.uTex3) g.uniform1i(p.u.uTex3, 2); if (p.u.uDepth) g.uniform1i(p.u.uDepth, 3);
                if (p.u.uRes) g.uniform2f(p.u.uRes, ow, oh); if (p.u.uTexel) g.uniform2f(p.u.uTexel, 1 / src.w, 1 / src.h);
                if (p.u.uShadowRes) g.uniform2f(p.u.uShadowRes, src2.w, src2.h);
                if (p.u.uTime) g.uniform1f(p.u.uTime, t); if (p.u.uHue) g.uniform1f(p.u.uHue, hue); if (p.u.uSpeed) g.uniform1f(p.u.uSpeed, speed); if (p.u.uAmount) g.uniform1f(p.u.uAmount, intensity); if (p.u.uReflSteps) g.uniform1f(p.u.uReflSteps, reflSteps); if (p.u.uTrack) g.uniform1f(p.u.uTrack, trackColor === "white" ? 1 : 0); if (p.u.uLine) g.uniform1f(p.u.uLine, lineDull); if (p.u.uCamPos) g.uniform3f(p.u.uCamPos, cam.pos[0], cam.pos[1], cam.pos[2]);
                var P = pass.fs === "nether" && flight ? [1, flight.elapsed, flight.blend, flight.pov ? 1 : 0] : pass.fs === "overworld" ? [portalBlend] : pass.p || [], Q = pass.q || [];
                if (pass.fs === "nether" || pass.fs === "overworld") Q = [wasRedirected ? 1 : 0, Math.max(0, LIGHT_ORDER.indexOf(mode)), 0, Q[3]];
                if (p.u.uP) g.uniform4f(p.u.uP, P[0] || 0, P[1] || 0, P[2] || 0, P[3] || 0);
                if (p.u.uQ) g.uniform4f(p.u.uQ, Q[0] || 0, Q[1] || 0, Q[2] || 0, Q[3] || 0);
                if (p.u.uCam) g.uniform4f(p.u.uCam, cam.a, cam.b, cam.near, cam.far);
                if (p.u.uRot) g.uniformMatrix3fv(p.u.uRot, false, rot);
                if (p.u.uLight) g.uniform4f(p.u.uLight, lv.dir[0], lv.dir[1], lv.dir[2], hasDepth);
                if (p.u.uLightUV) g.uniform4f(p.u.uLightUV, lv.uv[0], lv.uv[1], lv.front, hasDepth);
                g.drawArrays(gl.TRIANGLES, 0, 3);
                drawn++;
            }
        } finally {
            // decide where the game draws next frame, then put its state back
            redirectActive = !!((enabled || customWorld) && light && light.dir && !light.failed && ensureMain());
            restoreState(state);
        }
        stats.passes = drawn;
        if (drawn) stats.presented++;
        stats.lastPassMs = now() - tStart;
        if (++errorTick >= ERROR_CHECK_EVERY) { errorTick = 0; var err = g.getError(); if (err) { stats.errors++; warn("GL error 0x" + err.toString(16) + " after the post pass"); } }
    }

    // ======================================================================
    // Settings, HUD, keyboard
    // ======================================================================
    var styleSel = null, lightSel = null, fxRange = null;
    function setStyle(id) {
        if (!STYLES[id]) return false;
        styleId = id; lsSet(KEY_STYLE, id);
        if (styleSel && styleSel.value !== id) styleSel.value = id;
        return true;
    }
    function setLight(id) {
        if (!LIGHTS[id]) return false;
        lightId = id; lsSet(KEY_LIGHT, id);
        document.documentElement.setAttribute("data-slope-light", id);
        if (lightSel && lightSel.value !== id) lightSel.value = id;
        return true;
    }
    function setIntensity(v) {
        v = parseFloat(v); if (!(v >= 0)) v = 0; if (v > 1) v = 1;
        intensity = v; lsSet(KEY_FX, v);
        if (fxRange && Math.round(parseFloat(fxRange.value)) !== Math.round(v * 100)) fxRange.value = Math.round(v * 100);
    }
    function setTrackColor(c) {
        if (c !== "white" && c !== "black") return false;
        trackColor = c; lsSet("slope.trackColor", c);
        var sel = document.getElementById("hud-track"); if (sel && sel.value !== c) sel.value = c;
        return true;
    }
    function nextStyle(step) {
        var i = ORDER.indexOf(styleId); if (i < 0) i = 0;
        setStyle(ORDER[(i + (step || 1) + ORDER.length) % ORDER.length]);
        return styleId;
    }
    function nextLight(step) {
        var i = LIGHT_ORDER.indexOf(lightId); if (i < 0) i = 0;
        setLight(LIGHT_ORDER[(i + (step || 1) + LIGHT_ORDER.length) % LIGHT_ORDER.length]);
        return lightId;
    }
    function populate() {
        if (styleSel) {
            styleSel.innerHTML = "";
            ORDER.forEach(function (id) { var o = document.createElement("option"); o.value = id; o.textContent = STYLES[id].name; styleSel.appendChild(o); });
            styleSel.value = styleId;
        }
        if (lightSel) {
            lightSel.innerHTML = "";
            LIGHT_ORDER.forEach(function (id) { var o = document.createElement("option"); o.value = id; o.textContent = LIGHTS[id].name; lightSel.appendChild(o); });
            lightSel.value = lightId;
        }
    }
    function wireHud() {
        styleSel = document.getElementById("hud-style");
        lightSel = document.getElementById("hud-light");
        fxRange = document.getElementById("hud-fx");
        populate();
        if (styleSel) styleSel.addEventListener("change", function () { setStyle(styleSel.value); styleSel.blur(); });
        if (lightSel) lightSel.addEventListener("change", function () { setLight(lightSel.value); lightSel.blur(); });
        if (fxRange) {
            fxRange.value = Math.round(intensity * 100);
            fxRange.addEventListener("input", function () { setIntensity(parseFloat(fxRange.value) / 100); });
            fxRange.addEventListener("change", function () { fxRange.blur(); });
        }
        var trackSel = document.getElementById("hud-track");
        if (trackSel) {
            trackSel.value = trackColor;
            trackSel.addEventListener("change", function () { setTrackColor(trackSel.value); trackSel.blur(); });
        }
        var lineRange = document.getElementById("hud-lines");
        if (lineRange) {
            lineRange.value = Math.round(lineDull * 100);
            lineRange.addEventListener("input", function () {
                var v = parseFloat(lineRange.value) / 100; if (!(v >= 0)) v = 0; if (v > 1) v = 1;
                lineDull = v; lsSet("slope.lineDull", v);
            });
            lineRange.addEventListener("change", function () { lineRange.blur(); });
        }
        var rtBox = document.getElementById("hud-rt");
        if (rtBox) {
            rtBox.checked = rtOn;
            rtBox.addEventListener("change", function () { setRayTracing(rtBox.checked); rtBox.blur(); });
        }
        var rtRange = document.getElementById("hud-rt-steps");
        if (rtRange) {
            setRtSteps(rtSteps);
            rtRange.addEventListener("input", function () { setRtSteps(rtRange.value); });
            rtRange.addEventListener("change", function () { rtRange.blur(); });
        }
        var stepsRange = document.getElementById("hud-refl-steps"), stepsVal = document.getElementById("hud-refl-steps-val");
        if (stepsRange) {
            stepsRange.value = reflSteps; if (stepsVal) stepsVal.textContent = reflSteps;
            stepsRange.addEventListener("input", function () {
                var v = parseInt(stepsRange.value, 10); if (!(v >= 8)) v = 8; if (v > 96) v = 96;
                reflSteps = v; lsSet("slope.reflSteps", v); if (stepsVal) stepsVal.textContent = v;
            });
            stepsRange.addEventListener("change", function () { stepsRange.blur(); });
        }
        document.addEventListener("keydown", function (e) {
            var ae = document.activeElement;
            if (ae && (ae.tagName === "INPUT" || ae.tagName === "SELECT" || ae.tagName === "TEXTAREA" || ae.isContentEditable)) return;
            if (e.ctrlKey || e.metaKey || e.altKey) return;
            if (e.key === "v" || e.key === "V") nextStyle(e.shiftKey ? -1 : 1);
            else if (e.key === "l" || e.key === "L") nextLight(e.shiftKey ? -1 : 1);
        });
    }
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", wireHud); else wireHud();

    function passList(list) { return list.map(function (p) { return { fs: p.fs, in: p.in, in2: p.in2, in3: p.in3, in4: p.in4, out: p.out, p: p.p, q: p.q }; }); }
    window.SlopeShaders = {
        styles: function () { return ORDER.map(function (id) { return { id: id, name: STYLES[id].name, failed: STYLES[id].failed }; }); },
        style: function () { return styleId; },
        setStyle: setStyle,
        next: nextStyle,
        trackColor: function () { return trackColor; },
        setTrackColor: setTrackColor,
        lights: function () { return LIGHT_ORDER.map(function (id) { return { id: id, name: LIGHTS[id].name, failed: !!LIGHTS[id].failed }; }); },
        light: function () { return lightId; },
        setLight: setLight,
        nextLight: nextLight,
        intensity: function () { return intensity; },
        setIntensity: setIntensity,
        enabled: function () { return enabled; },
        setEnabled: function (b) { enabled = !!b; },
        define: function (id, def) { define(id, def); populate(); return STYLES[id]; },
        passes: function (id) { var s = STYLES[id || styleId]; return s ? passList(s.passes) : (LIGHTS[id] ? passList(LIGHTS[id].passes) : null); },
        camera: function () { return { live: CAMERA.live, near: +CAMERA.near.toFixed(4), far: +CAMERA.far.toFixed(1), fovY: +(2 * Math.atan(1 / CAMERA.b) * 180 / Math.PI).toFixed(2), aspect: +(CAMERA.b / CAMERA.a).toFixed(4), right: CAMERA.right.map(function (v) { return +v.toFixed(3); }), up: CAMERA.up.map(function (v) { return +v.toFixed(3); }), back: CAMERA.back.map(function (v) { return +v.toFixed(3); }) }; },
        onScene: function (fn) { if (typeof fn === "function" && sceneHooks.indexOf(fn) < 0) sceneHooks.push(fn); },
        offScene: function (fn) { var i = sceneHooks.indexOf(fn); if (i >= 0) sceneHooks.splice(i, 1); },
        rayTracing: function () { return rtOn; },
        setRayTracing: function (on) { setRayTracing(on); return rtOn; },
        rtSteps: function () { return rtSteps; },
        setRtSteps: function (v) { setRtSteps(v); return rtSteps; },
        reset: function () { dropResources(); rtCache = {}; Object.keys(STYLES).forEach(function (k) { STYLES[k].failed = false; }); Object.keys(LIGHTS).forEach(function (k) { LIGHTS[k].failed = false; }); WORLD_LIGHTS = {}; },
        stats: function () {
            return { enabled: enabled, style: styleId, light: lightId, intensity: intensity, glVersion: gl ? (isGL2 ? 2 : 1) : 0, width: res ? res.w : 0, height: res ? res.h : 0,
                frames: stats.frames, presented: stats.presented, passes: stats.passes, errors: stats.errors, failed: stats.failed, lastPassMs: +stats.lastPassMs.toFixed(2), vao: stats.vao,
                redirect: redirectActive, depth: stats.depth, cameraLive: CAMERA.live,
                styleFailed: !!(STYLES[styleId] && STYLES[styleId].failed), lightFailed: !!(LIGHTS[lightId] && LIGHTS[lightId].failed),
                rayTracing: rtOn, rtFailed: Object.keys(rtCache).some(function (k) { return rtCache[k].failed; }) };
        }
    };
})();
