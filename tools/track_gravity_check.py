"""Check lateral acceleration against the actual collider faces in a running Unity course.
Use --baseline to run the corrected sampler with the old gravity calculation.
"""
import argparse
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread

from playwright.sync_api import sync_playwright

p = argparse.ArgumentParser(description=__doc__)
p.add_argument('--baseline', action='store_true')
p.add_argument('--chrome')
p.add_argument('--url', help='test a deployed copy instead of this checkout')
p.add_argument('--screenshots', type=Path)
p.add_argument('--mode', choices=['curves', 'twists', 'both'], action='append')
a = p.parse_args()


class QuietHandler(SimpleHTTPRequestHandler):
    def log_message(self, *_):
        pass


def instrument(route):
    response = route.fetch()
    source = response.text()
    hook = 'writeGravity(g[0], g[1], g[2]);'
    assert source.count(hook) == 1
    if a.baseline:
        correction = 'var forceFrame = ground ? frameAxes(ground.bank) : fr;'
        assert source.count(correction) == 1
        source = source.replace(correction, 'var forceFrame = fr;')
    source = source.replace(hook, hook + '''
        if (window.gravitySamples) {
            var support = SlopeTrackGround.at(ballPos, fr.n);
            if (support && Math.abs(th) >= 0.1) {
                var native = [steer / BALL_MASS, yf / BALL_MASS, zf / BALL_MASS];
                gravitySamples.push({ name: support.mesh, s: sb, distance: support.distance, roll: th, bank: support.bank,
                    steer: native[0], lateral: vdot(vadd(g, native), support.right) - native[0],
                    downhill: vdot(g, FWD0) });
            }
        }''')
    route.fulfill(response=response, body=source)


def run(browser, url, mode):
    coins = mode == 'curves'
    page = browser.new_page(viewport={'width': 800, 'height': 450})
    errors = []
    page.on('pageerror', lambda err: errors.append(str(err)))
    page.route('**/TemplateData/mod.js?*', instrument)
    page.add_init_script(f"""
        localStorage.setItem('slope-mod.gravity', '{mode}');
        localStorage.setItem('slope-mod.music', 'original');
        localStorage.setItem('slope-mod.coins', '{str(coins).lower()}');
        localStorage.setItem('slope-mod.ramps', 'false');
        Math.random = () => {0.9 if mode == 'twists' else 0.1};
        window.gravitySamples = [];
    """)
    page.goto(url, wait_until='domcontentloaded', timeout=60000)
    page.wait_for_function("document.documentElement.classList.contains('slope-title')", timeout=45000)
    page.evaluate('SlopeMod.setAutopilot(true)')
    page.keyboard.press('Enter')
    try:
        page.wait_for_function('SlopeMod.isPlaying() && Math.abs(SlopeMod.roll()) >= 12', timeout=17000)
    except Exception:
        print(page.evaluate('() => ({ t:SlopeMod.track(), pieces:SlopeCoins.stats(), log:SlopeMod.log().slice(-12), samples:gravitySamples.slice(-12) })'), flush=True)
        raise
    if a.screenshots:
        a.screenshots.mkdir(parents=True, exist_ok=True)
        page.screenshot(path=a.screenshots / f'{mode}.png')
    try:
        page.wait_for_function('gravitySamples.length >= 45 || !SlopeMod.isPlaying()', timeout=8000)
    except Exception:
        print(page.evaluate('() => ({ t:SlopeMod.track(), pieces:SlopeCoins.stats(), log:SlopeMod.log().slice(-12), samples:gravitySamples.slice(-12) })'), flush=True)
        raise
    samples = page.evaluate('gravitySamples')
    assert not errors, errors
    assert not any('track error' in row for row in page.evaluate('SlopeMod.log()'))
    assert len(samples) >= 30, (mode, len(samples), page.evaluate('SlopeMod.track()'))
    worst = max(samples, key=lambda row: abs(row['lateral']))
    print(f'{mode}: {len(samples)} grounded frames, {len(set(row["name"] for row in samples))} mesh types; '
          f'peak unintended lateral {abs(worst["lateral"]):.4f} u/s² ({worst["name"]} at {worst["s"]:.2f}), '
          f'max bank offset {max(abs(row["bank"]-row["roll"]) for row in samples) * 180 / 3.14159265:.2f}°', flush=True)
    assert all(abs(row['downhill'] - 9.81 / 2**.5) < 0.01 for row in samples), 'downhill gravity changed'
    page.close()
    return abs(worst['lateral'])


server = ThreadingHTTPServer(('127.0.0.1', 0), partial(QuietHandler, directory=str(Path(__file__).resolve().parent.parent)))
Thread(target=server.serve_forever, daemon=True).start()
try:
    with sync_playwright() as pw:
        with pw.chromium.launch(headless=True, executable_path=a.chrome, args=[
                '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox']) as browser:
            maxima = [run(browser, a.url or f'http://127.0.0.1:{server.server_port}/', mode) for mode in a.mode or ['curves', 'twists', 'both']]
    if a.baseline:
        assert min(maxima) > .018, maxima
    else:
        assert max(maxima) < .001, maxima
finally:
    server.shutdown()
    server.server_close()
