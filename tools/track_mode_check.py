"""Exercise real Unity rolls without forcing a track job or changing physics.
Run locally from the repo root, or pass --url for the deployed game.
"""
import argparse
from contextlib import ExitStack
from functools import partial
from socketserver import TCPServer
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread

from playwright.sync_api import sync_playwright

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--url')
parser.add_argument('--chrome')
parser.add_argument('--screenshots', type=Path)
args = parser.parse_args()


class StaticServer(ThreadingHTTPServer):
    def server_bind(self):
        TCPServer.server_bind(self)
        self.server_name, self.server_port = self.server_address[:2]


class Handler(SimpleHTTPRequestHandler):
    def log_message(self, *unused):
        pass


def run(browser, url, mode, input_type, rng):
    touch = input_type == 'tap'
    page = browser.new_page(viewport={'width': 844, 'height': 390}, has_touch=touch, is_mobile=touch)
    errors = []
    page.on('pageerror', lambda err: errors.append(str(err)))
    page.add_init_script(f"""
        localStorage.setItem('slope-mod.gravity', '{mode}');
        localStorage.setItem('slope-mod.music', 'original');
        localStorage.setItem('slope-mod.stack', '3');
        localStorage.setItem('slope-mod.ramps', 'false');
        Math.random = () => {rng};
    """)
    page.goto(url, wait_until='domcontentloaded', timeout=60000)
    page.wait_for_function("document.documentElement.classList.contains('slope-title')", timeout=45000)
    page.evaluate('SlopeMod.setAutopilot(true)')
    if input_type == 'enter':
        page.keyboard.press('Enter')
    else:
        box = page.locator('#gameContainer canvas').bounding_box()
        x, y = box['x'] + box['width'] * .5, box['y'] + box['height'] * .25 + 162
        if touch:
            page.touchscreen.tap(x, y)
        else:
            page.mouse.click(x, y, delay=50)
    page.wait_for_function('SlopeMod.isPlaying()', timeout=20000)
    page.wait_for_function('Math.abs(SlopeMod.roll() || 0) >= 12 && SlopeMod.isPlaying()', timeout=25000)
    assert page.evaluate('SlopeMod.track().mode') == mode
    assert page.evaluate('SlopeCoins.stats().kinds.slopeP > 0 || SlopeCoins.stats().kinds.slopeN > 0')
    assert page.locator('#hud-stack').evaluate("e => e.classList.contains('muted') && e.value === '3'")
    if args.screenshots:
        args.screenshots.mkdir(parents=True, exist_ok=True)
        page.screenshot(path=args.screenshots / f'{mode}-{input_type}.png')
    # Sample actual player progression over a sustained part of the rolled track,
    # leaving normal geometry, boosts and collisions enabled. The downhill force
    # projection must stay unchanged when the gravity vector rotates.
    sample = page.evaluate('''() => new Promise(resolve => {
        const first = SlopeMod.track().s, ts = performance.now(), samples = [];
        function collect() {
            const t = SlopeMod.track(), roll = SlopeMod.roll(), g = t.grav || [0,0,0];
            samples.push([t.s, roll, (g[2]-g[1])/Math.SQRT2, g[0]]);
            if (!SlopeMod.isPlaying() || performance.now() - ts > 1650) resolve({first, samples, running:SlopeMod.isPlaying()});
            else requestAnimationFrame(collect);
        }
        requestAnimationFrame(collect);
    })''')
    last = sample['samples'][-1]
    assert sample['running'] and last[0] - sample['first'] > 22, (mode, sample['first'], last)
    assert all(abs(row[2] - 9.81/2**.5) < .02 for row in sample['samples'])
    assert any(abs(row[3]) > 4 for row in sample['samples'])
    assert page.evaluate('SlopeMod.spawnTrace().some(r => r[8] !== 0)')
    if mode == 'twists':
        page.wait_for_function('Math.abs(SlopeMod.track().roll) >= 87.75', timeout=12000)
        assert page.evaluate('SlopeMod.spawnTrace().some(r => Math.abs(Math.abs(r[4])-90) <= 2.25)')
    page.evaluate("SlopeMod.setGravity('off')")
    assert page.evaluate('SlopeMod.track().mode') == mode
    assert page.evaluate('SlopeCoins.stats().kinds.slopeP > 0 || SlopeCoins.stats().kinds.slopeN > 0')    # never remove gravity beneath existing geometry
    if input_type == 'enter':
        page.evaluate('SlopeMod.setStack(1); SlopeMod.restart()')
        page.wait_for_function("SlopeMod.isPlaying() && SlopeMod.track().mode === 'off'", timeout=12000)
        assert page.evaluate('SlopeMod.track().grav') == [0, -9.81, 0]
    log = page.evaluate('SlopeMod.log()')
    assert not any('stuck for' in row or 'creeping' in row or 'track error' in row for row in log), log
    assert not errors, errors
    print(f'PASS {mode} via {input_type}: real roll, {last[0]-sample["first"]:.1f} units of downhill travel; gravity projection preserved', flush=True)
    page.close()


with ExitStack() as stack:
    url = args.url
    if not url:
        repo = Path(__file__).resolve().parent.parent
        server = StaticServer(('127.0.0.1', 0), partial(Handler, directory=str(repo)))
        worker = Thread(target=server.serve_forever, daemon=True)
        worker.start()
        stack.callback(worker.join)
        stack.callback(server.server_close)
        stack.callback(server.shutdown)
        url = f'http://127.0.0.1:{server.server_port}/'
    pw = stack.enter_context(sync_playwright())
    browser = pw.chromium.launch(headless=True, executable_path=args.chrome, args=[
        '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox'])
    run(browser, url, 'curves', 'enter', .1)
    run(browser, url, 'twists', 'click', .9)   # .9 used to skip every twist
    run(browser, url, 'twists', 'tap', .1)
    browser.close()
