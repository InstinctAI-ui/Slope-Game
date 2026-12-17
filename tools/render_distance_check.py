"""Playback regression for the Slope render-distance and scenery fix.

python tools/render_distance_check.py . [--chrome /path/to/chrome] [--screenshot /tmp/slope.png]
Use --url to verify the same release on Pages. Requires Chrome and Playwright.
"""
import argparse
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread

from playwright.sync_api import sync_playwright

p = argparse.ArgumentParser(description=__doc__)
p.add_argument('repo', nargs='?', default='.')
p.add_argument('--url')
p.add_argument('--chrome')
p.add_argument('--screenshot')
a = p.parse_args()

BOOT = '''distance => {
    window.readInt = name => {
        const vars = SlopeMod.heapVars()[name] || [], h = gameInstance.Module.HEAP32;
        return vars.length === 1 ? h[(vars[0] + 24) >> 2] : null;
    };
    window.placedSkyline = [];
    for (const C of [window.WebGLRenderingContext, window.WebGL2RenderingContext]) {
        const P = C.prototype, u4 = P.uniform4fv, m4 = P.uniformMatrix4fv, draw = P.drawElements;
        let origin;
        function save(loc, v, at) {
            if (loc && loc.__coinO2W) origin = [v[at+12], v[at+13], v[at+14]];
        }
        P.uniform4fv = function (loc, v, at) { save(loc, v, at || 0); return u4.apply(this, arguments); };
        P.uniformMatrix4fv = function (loc, tr, v, at) { save(loc, v, at || 0); return m4.apply(this, arguments); };
        P.drawElements = function (mode, count) {
            if (count === 5190 && origin && origin.every(Number.isFinite)) {
                placedSkyline.push([SlopeMod.frame(), ...origin]);
            }
            return draw.apply(this, arguments);
        };
    }
    SlopeMod.setAutopilot(true);
    const setting = document.getElementById('hud-view');
    window.distance = n => { setting.value = n; setting.dispatchEvent(new Event('input')); };
    window.distance(distance);
    window.samples = [];
    function sample() {
        if (SlopeMod.isPlaying()) {
            const pos = SlopeMod.track().spawnPos;
            if (pos) samples.push({lap:readInt('LapsComplete'), gen:readInt('ModGeneratedLaps'),
                layout:readInt('ModLayoutScore'), target:readInt('ModHorizon'), speed:readInt('SpeedUpCount'), pos});
        }
        requestAnimationFrame(sample);
    }
    requestAnimationFrame(sample);
}'''


def start(browser, url, distance):
    page = browser.new_page(viewport={'width': 800, 'height': 500})
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.add_init_script("localStorage.setItem('slope-mod.music','original'); localStorage.setItem('slope-mod.mort','false');")
    page.goto(url, timeout=60000)
    page.wait_for_function("window.SlopeMod && (SlopeMod.heapVars().ModHorizon || []).length === 1", timeout=90000)
    page.evaluate(BOOT, distance)
    page.keyboard.press('Enter')
    page.wait_for_function('SlopeMod.isPlaying()', timeout=20000)
    return page, errors


def run(url):
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True, executable_path=a.chrome, args=[
            '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox'])
        page, errors = start(browser, url, 1)
        page.wait_for_function('readInt("SpeedUpCount") === 1 && readInt("ModGeneratedLaps") === 1', timeout=22000)
        assert page.evaluate('readInt("ModHorizon")') == 0
        assert page.evaluate('readInt("LapsComplete")') == 1
        assert page.evaluate('samples.every(x => x.gen === 0 || x.lap >= 1)')
        assert not errors, errors
        page.close()
        print('PASS render distance 1: the first real boost still builds a lap', flush=True)

        page, errors = start(browser, url, 50)
        page.wait_for_function('samples.some(x => x.gen >= 2 && x.speed === 0 && x.target === 49)', timeout=25000)
        page.wait_for_function('samples.some(x => x.gen >= 3 && x.speed === 1 && x.target === 50)', timeout=25000)
        page.wait_for_function('samples.some(x => x.gen >= 4 && x.layout >= 20)', timeout=25000)
        lengths = page.evaluate('''() => [1,2,3].map(n => {
            const lap = samples.filter(x => x.gen === n), z = lap.map(x => x.pos[2]);
            return Math.round(Math.max(...z) - Math.min(...z));
        })''')
        assert lengths[0] > 180 and lengths[1] > lengths[0] and lengths[2] > 430, lengths
        assert page.evaluate('samples.every(x => x.gen === null || (x.gen >= 0 && x.gen <= 50))')
        page.wait_for_function('placedSkyline.length >= 10', timeout=14000)
        skyline = page.evaluate('placedSkyline.filter(x => Math.abs(x[3]) < 5).map(x => x[1])')
        assert len(skyline) >= 10 and max(skyline) - min(skyline) < 0.01, skyline[:25]
        if a.screenshot:
            page.screenshot(path=a.screenshot)
        # Lowering the slider suppresses new extra laps. It does not remove
        # pieces that have already been built under or in front of the player.
        page.evaluate('window.distance(1)')
        page.wait_for_function('readInt("ModHorizon") === 0', timeout=8000)
        count = page.evaluate('readInt("ModGeneratedLaps")')
        frame = page.evaluate('SlopeMod.frame()')
        page.wait_for_function('SlopeMod.frame() > ' + str(frame + 12), timeout=12000)
        assert page.evaluate('readInt("ModGeneratedLaps")') == count
        page.evaluate('SlopeMod.restart()')
        page.wait_for_function('SlopeMod.isPlaying() && readInt("ModGeneratedLaps") === 0 && readInt("SpeedUpCount") === 0', timeout=18000)
        assert not errors, errors
        print(f'PASS render distance 50: real boost holds, sections grow ({lengths} z-units traced), visible skyline x stays {skyline[0]:.1f}, lowering stops preload, restart resets counters', flush=True)
        browser.close()


if a.url:
    run(a.url)
else:
    class Handler(SimpleHTTPRequestHandler):
        def log_message(self, *args):
            pass
    server = ThreadingHTTPServer(('127.0.0.1', 0), partial(Handler, directory=str(Path(a.repo).resolve())))
    worker = Thread(target=server.serve_forever, daemon=True)
    worker.start()
    try:
        run(f'http://127.0.0.1:{server.server_port}/')
    finally:
        server.shutdown()
        server.server_close()
        worker.join()
