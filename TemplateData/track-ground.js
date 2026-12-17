/* Use the world pose of drawn pieces to look up the actual Unity collider faces. */
(function () {
    "use strict";
    var pieces = new Map(), active = false, queries = 0;
    var R2 = Math.SQRT1_2, FWD = [0, -R2, R2], UP = [0, R2, R2];
    var REACH = 0.72; // the ball has radius 0.5; allow a little slop, not distant surfaces
    function dot(a, b) { return a[0]*b[0] + a[1]*b[1] + a[2]*b[2]; }
    function sub(a, b) { return [a[0]-b[0], a[1]-b[1], a[2]-b[2]]; }
    function cross(a, b) { return [a[1]*b[2]-a[2]*b[1], a[2]*b[0]-a[0]*b[2], a[0]*b[1]-a[1]*b[0]]; }
    function norm(a) { var l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0]/l, a[1]/l, a[2]/l]; }
    function worldPoint(m, x, y, z) { return [m[0]*x + m[4]*y + m[8]*z + m[12], m[1]*x + m[5]*y + m[9]*z + m[13], m[2]*x + m[6]*y + m[10]*z + m[14]]; }
    function reset(on) { active = on; pieces.clear(); queries = 0; }
    function observe(id, m) {
        var shape = window.SlopeGroundMeshes && SlopeGroundMeshes[id]; if (!active || !shape) return;
        var key = id + "@" + m[12].toFixed(3) + "," + m[13].toFixed(3) + "," + m[14].toFixed(3);
        if (pieces.has(key)) return;
        // Build faces lazily: most visible pieces are far ahead of the ball.
        var pts = shape[1], min = Infinity, max = -Infinity;
        for (var i = 0; i < pts.length; i += 3) {
            var s = dot(worldPoint(m, pts[i], pts[i+1], pts[i+2]), FWD);
            min = Math.min(min, s); max = Math.max(max, s);
        }
        pieces.set(key, { shape: shape, m: new Float32Array(m), from: min, to: max, faces: null });
    }
    function buildFaces(p) {
        var faces = [], pts = p.shape[1], idx = p.shape[2], w = [], ss = [];
        for (var i = 0; i < pts.length; i += 3) { var pt = worldPoint(p.m, pts[i], pts[i+1], pts[i+2]); w.push(pt); ss.push(dot(pt, FWD)); }
        for (var j = 0; j < idx.length; j += 3) {
            var ia = idx[j], ib = idx[j+1], ic = idx[j+2], a = w[ia], u = sub(w[ib], a), v = sub(w[ic], a);
            var uu = dot(u,u), uv = dot(u,v), vv = dot(v,v), det = uu*vv - uv*uv;
            if (det < 1e-9) continue;
            var n = norm(cross(u,v)), right = norm(cross(n,FWD));
            faces.push({ a: a, u: u, v: v, n: n, right: right, uu: uu, uv: uv, vv: vv, inv: 1/det,
                from: Math.min(ss[ia], ss[ib], ss[ic]), to: Math.max(ss[ia], ss[ib], ss[ic]) });
        }
        p.faces = faces;
    }
    function at(ball, expectedUp) {
        if (!active) return null;
        var s = dot(ball, FWD), best = null, bestD = REACH, prune = ++queries % 64 === 0;
        pieces.forEach(function (p, key) {
            if (prune && p.to < s - 100) { pieces.delete(key); return; }
            if (s < p.from - REACH || s > p.to + REACH) return;
            if (!p.faces) buildFaces(p);
            for (var i = 0; i < p.faces.length; i++) {
                var f = p.faces[i];
                if (s < f.from - REACH || s > f.to + REACH || dot(f.n, expectedUp) < 0.45) continue;
                var w = sub(ball, f.a), d = dot(w, f.n);
                if (d < 0.05 || d >= bestD) continue; // never pull toward the back of a ceiling or the bottom of an abyss
                // Barycentrics of the perpendicular foot; dot with an in-plane vector cancels the normal.
                var wu = dot(w, f.u), wv = dot(w, f.v), u = (wu*f.vv - wv*f.uv)*f.inv, v = (wv*f.uu - wu*f.uv)*f.inv;
                if (u < -1e-4 || v < -1e-4 || u + v > 1.0001) continue;
                bestD = d;
                best = { right: f.right, bank: Math.atan2(dot(f.right, UP), f.right[0]), mesh: p.shape[0], distance: d };
            }
        });
        return best;
    }
    window.SlopeTrackGround = { active: function () { return active; }, reset: reset, observe: observe, at: at };
})();
