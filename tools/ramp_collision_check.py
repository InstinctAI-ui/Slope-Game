"""Browser regression for the native ramp mesh. Requires Playwright and Chromium.
Usage: python tools/ramp_collision_check.py . [--chrome /path/to/chrome]
Set --screenshot to save the real WebGL frame once the ball is on the ramp.
"""
import argparse
import json
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread

from playwright.sync_api import sync_playwright

p = argparse.ArgumentParser()
p.add_argument('repo', nargs='?', default='.')
p.add_argument('--chrome')
p.add_argument('--screenshot')
args = p.parse_args()

class Handler(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass

server = ThreadingHTTPServer(('127.0.0.1', 0), partial(Handler, directory=str(Path(args.repo).resolve())))
thread = Thread(target=server.serve_forever, daemon=True)
thread.start()

setup = '''mode => {
    SlopeMod.setAutopilot(true);
    Object.assign(SlopeRamps.params, {every: 1, minGap: 2, minS: 30, minAhead: 10});
    if (mode !== 'boost') SlopeMod.boost = () => false;
    window.rampSamples = [];
    window.nearLog = [];
    const boost = SlopeMod.boost;
    if (mode === 'boost') SlopeMod.boost = (...args) => { const ok = boost(...args); if (nearLog.length<30) nearLog.push([ok, SlopeMod.track().zforce, SlopeMod.track().yforce]); return ok; };
    SlopeShaders.onScene(() => {
        const b = SlopeCoins.ballPos();
        if (!b || !SlopeMod.isPlaying()) return;
        const keys = SlopeRamps.colliderKeys();
        for (const f of SlopeCoins.frames()) {
            if (!keys.includes(f.key)) continue;
            const delta = b.map((v, i) => v - f.org[i]);
            const dot = axis => axis.reduce((sum, v, i) => sum + v * delta[i], 0);
            const s = dot(f.fwd);
            if (s >= 8.5 && s <= 12) window.rampSamples.push([s, dot(f.up)]);
        }
    });
}'''
one_ramp = "window.rampSamples.some(([s,n])=>s>=10.5 && s<=12)"
try:
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True, executable_path=args.chrome, args=[
            '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox'])
        samples = {}
        for mode in ('contact', 'boost'):
            page = browser.new_page(viewport={'width': 800, 'height': 500})
            errors = []
            page.on('pageerror', lambda error: errors.append(str(error)))
            page.goto(f'http://127.0.0.1:{server.server_port}/')
            page.wait_for_function("window.SlopeMod && SlopeMod.log().some(line=>line.includes('heap ('))", timeout=90000)
            page.evaluate(setup, mode)
            page.keyboard.press('Enter')
            def attempt(condition):
                for i in range(5):
                    try:
                        page.wait_for_function(condition, timeout=7500)
                        return
                    except Exception:
                        print('Retry', mode, i, page.evaluate('({r:SlopeRamps.stats(), near:window.nearLog, m:SlopeMod.log().slice(-5)})'),flush=True)
                        page.keyboard.press('r')
                raise AssertionError('No reachable ramp for ' + mode)
            if mode == 'boost':
                attempt('SlopeRamps.stats().launches >= 1')
                page.evaluate('SlopeRamps.setEnabled(false)')
                assert page.evaluate('SlopeRamps.colliderKeys().every(key=>key===null)')
                page.evaluate('SlopeRamps.setEnabled(true)')
                page.keyboard.press('r')
                page.wait_for_function('SlopeMod.isPlaying() && SlopeRamps.colliderKeys().some(Boolean)', timeout=20000)
                attempt('SlopeRamps.stats().launches >= 2')
            else:
                attempt(one_ramp)
                samples[mode] = page.evaluate('window.rampSamples.slice()')
                if mode == 'contact' and args.screenshot:
                    page.screenshot(path=args.screenshot)
                assert page.evaluate('SlopeRamps.stats().launches === 0')
            assert not errors, errors
            assert page.evaluate('SlopeRamps.stats().errors === 0')
            print(f'PASS {mode}', flush=True)
            page.close()
        # Check that the unboosted ball stays one radius above the rising surface,
        # rather than continuing down through it. Compare two points on the face.
        seq = samples['contact']
        low, high = (min(seq, key=lambda sn: abs(sn[0] - s)) for s in (9.5, 11.0))
        print(json.dumps(dict(low=low, high=high)))
        assert high[1] > low[1] + 0.35, (low, high)
        for s, n in (low, high):
            clearance = n - 2.8 * (s - 7.5) / 6.5
            assert 0.40 < clearance < 0.83, (s, n, clearance)
        browser.close()
finally:
    server.shutdown()
    server.server_close()
    thread.join()
