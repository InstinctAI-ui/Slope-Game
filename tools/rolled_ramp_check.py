"""Verify visible super ramps, native contact and launch on rolled Unity track.
Run locally from the repo root, or pass --url for the deployed game.
"""
import argparse
from contextlib import ExitStack
from pathlib import Path
import subprocess
import sys

from playwright.sync_api import TimeoutError, sync_playwright

p = argparse.ArgumentParser(description=__doc__)
p.add_argument('--chrome')
p.add_argument('--url')
p.add_argument('--screenshot', type=Path)
a = p.parse_args()

BOOT = '''contact => {
    SlopeMod.setAutopilot(true);
    Object.assign(SlopeRamps.params, {every: 1, minGap: 2, minAhead: 10, minS: 85});
    const boost = SlopeMod.boost;
    window.rampHits = []; window.rampSurface = [];
    SlopeMod.boost = (...args) => {
        const ok = !contact && boost(...args);
        const p = SlopeCoins.ballPos(), active = SlopeRamps.colliderKeys();
        for (const f of SlopeRamps.frames()) {
            if (!f.kind.match(/^slope[PN]$/) || !active.includes(f.key)) continue;
            const d = p.map((v,i) => v-f.org[i]);
            const s = f.fwd.reduce((v, n, i) => v+n*d[i], 0);
            if (ok && s > 6 && s < 15) rampHits.push([f.kind, SlopeMod.roll(), SlopeMod.track().s]);
        }
        return ok;
    };
    SlopeShaders.onScene(() => {
        const p = SlopeCoins.ballPos();
        if (!p || !SlopeMod.isPlaying()) return;
        const active = SlopeRamps.colliderKeys();
        for (const f of SlopeRamps.frames()) {
            if (!f.kind.match(/^slope[PN]$/) || !active.includes(f.key)) continue;
            const d = p.map((v,i) => v-f.org[i]);
            const dot = axis => axis.reduce((sum,v,i) => sum+v*d[i], 0);
            const s = dot(f.fwd), n = dot(f.up), x = dot(f.right);
            if (s >= 8.5 && s <= 12 && x > 1 && x < 9) {
                const normal = n - 2.8*(s-7.5)/6.5;
                rampSurface.push({key:f.key,s,n,normal,drawn:SlopeRamps.stats().drawn});
            }
        }
    });
}'''


def run(browser, url, mode, contact, seed, spawn_only=False):
    page = browser.new_page(viewport={'width': 800, 'height': 500})
    errors = []
    page.on('pageerror', lambda err: errors.append(str(err)))
    page.add_init_script(f"localStorage.setItem('slope-mod.gravity','{mode}'); localStorage.setItem('slope-mod.music','original'); Math.random=()=>{seed};")
    page.goto(url, wait_until='domcontentloaded', timeout=60000)
    page.wait_for_function("document.documentElement.classList.contains('slope-title')", timeout=45000)
    page.evaluate(BOOT, contact)
    page.keyboard.press('Enter')
    cond = ('''rampSurface.some(a => a.drawn && a.s>=10.4 && a.normal>.37 && a.normal<.87 &&
        rampSurface.some(b => a.key===b.key && b.s<10.1 && b.normal>.37 && b.normal<.87 && a.n>b.n+.22))'''
        if contact else 'rampHits.some(x=>Math.abs(x[1])>10)')
    if spawn_only:
        cond = 'SlopeRamps.frames().some(f=>/^slope[PN]$/.test(f.kind)) && SlopeRamps.stats().drawn > 0'
    for attempt in range(4):
        try:
            page.wait_for_function(cond, timeout=14000)
            break
        except TimeoutError:
            if attempt == 3:
                raise AssertionError(page.evaluate('({rampHits,rampSurface,kinds:SlopeCoins.stats().kinds,ramps:SlopeRamps.ramps(),logs:SlopeMod.log()})'))
            page.evaluate('SlopeMod.restart()')
    if spawn_only:
        print(f'PASS {mode}: twisted ramps generated and drawn', flush=True)
    elif contact:
        if a.screenshot:
            page.screenshot(path=a.screenshot)
        print(f'PASS {mode}: visible twisted ramp with native rising-face contact, boost disabled for measurement', flush=True)
    else:
        hit = page.evaluate('rampHits.find(x=>Math.abs(x[1])>10)')
        page.wait_for_function('SlopeMod.isPlaying() && SlopeMod.track().s > ' + str(hit[2] + 12), timeout=5000)
        print(f'PASS {mode}: {hit[0]} ramp launched at {hit[1]}° and the ball continued forward', flush=True)
    assert not errors and page.evaluate('SlopeRamps.stats().errors === 0'), errors
    page.close()


with ExitStack() as stack:
    url = a.url or 'http://127.0.0.1:8894/'
    if not a.url:
        root = Path(__file__).resolve().parent.parent
        server = subprocess.Popen([sys.executable, str(root / 'tools/serve.py'), '8894', '--bind', '127.0.0.1', '--directory', str(root)], stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        # The built-in server's logging is not part of the result.
        from threading import Thread
        tenant = Thread(target=lambda: list(server.stdout), daemon=True)
        tenant.start()
        stack.callback(server.wait)
        stack.callback(server.terminate)
    pw = stack.enter_context(sync_playwright())
    browser = pw.chromium.launch(headless=True, executable_path=a.chrome, args=[
        '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox'])
    run(browser, url, 'curves', True, .9)
    run(browser, url, 'twists', False, .1)
    run(browser, url, 'both', False, .9, spawn_only=True)
    browser.close()
