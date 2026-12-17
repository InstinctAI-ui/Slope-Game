"""Play the real Unity game and check Nether entry, appearance, score and the next death."""
import argparse
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread

from playwright.sync_api import sync_playwright

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--chrome')
parser.add_argument('--url')
parser.add_argument('--screenshots', type=Path)
parser.add_argument('--mode', choices=['off', 'curves', 'twists', 'both'], action='append')
args = parser.parse_args()


class Quiet(SimpleHTTPRequestHandler):
    def log_message(self, *unused):
        pass


def run(browser, url, mode):
    page = browser.new_page(viewport={'width': 800, 'height': 450})
    errors = []
    page.on('pageerror', lambda err: errors.append(str(err)))
    page.add_init_script(f"""
        localStorage.setItem('slope-mod.gravity', '{mode}');
        localStorage.setItem('slope-mod.music', 'original');
        localStorage.setItem('slope-mod.ramps', 'true');
        localStorage.setItem('slope-mod.endOnFall', 'false');
        localStorage.setItem('slope.trackColor', 'black');
        localStorage.setItem('slope-mod.style', 'classic');
        localStorage.setItem('slope-mod.light', 'normal');
        Math.random = () => .1;
    """)
    page.goto(url, wait_until='domcontentloaded', timeout=60000)
    page.wait_for_function("document.documentElement.classList.contains('slope-title')", timeout=45000)
    assert page.locator('#hud-endfall').count() == 0
    page.keyboard.press('Enter')
    page.wait_for_function('SlopeMod.isPlaying() && SlopeMod.track().s > 15', timeout=18000)
    assert page.evaluate('SlopeMod.track().mode') == mode
    assert page.evaluate('SlopeMod.addScore(17)') > 0
    if mode == 'off':
        # Use the real Unity fall-out state, not a mocked JS transition.
        page.evaluate("gameInstance.SendMessage('t_fallOutZone', 'SetState', 'entered')")
        page.wait_for_function('SlopeMod.nether()', timeout=4000)
    else:
        # Keep the center line until the rolled start is visible, then drive off the course.
        page.evaluate('SlopeMod.setAutopilot(true)')
        page.wait_for_function('SlopeMod.nether() || SlopeMod.track().s > 110', timeout=17000)
        if not page.evaluate('SlopeMod.nether()'):
            page.evaluate('SlopeMod.setAutopilot(false)')
            page.keyboard.down('ArrowLeft')
            try:
                page.wait_for_function('SlopeMod.nether() || !SlopeMod.isPlaying()', timeout=9500)
            finally:
                page.keyboard.up('ArrowLeft')
    assert page.evaluate('SlopeMod.nether()'), page.evaluate('SlopeMod.log()')
    page.evaluate("SlopeShaders.setTrackColor('white'); SlopeShaders.setStyle('rainbow')")
    page.wait_for_function('SlopeMod.isPlaying() && SlopeMod.track().s > 24', timeout=16000)
    started = page.evaluate('''() => ({ score: SlopeMod.score(), track: SlopeMod.track(), ramps: SlopeRamps.stats(),
        slots: SlopeRamps.colliderKeys(), color: SlopeShaders.trackColor(), original: localStorage.getItem('slope-mod.gravity') })''')
    assert started['score'] >= 17, started
    assert started['track']['mode'] == 'off' and started['track']['roll'] == 0, started
    assert started['track']['grav'] == [0, -9.81, 0], started
    assert started['color'] == 'white' and started['original'] == mode, started
    assert started['ramps']['enabled'] and started['ramps']['ramps'] == 0 and not any(started['slots']), started
    assert page.locator('#hud-gravity-badge').text_content() == 'Nether'
    assert not page.locator('#nether-transition').is_visible()
    page.wait_for_function('SlopeMod.track().s > 77', timeout=12000)
    if args.screenshots:
        args.screenshots.mkdir(parents=True, exist_ok=True)
        page.screenshot(path=args.screenshots / f'nether-{mode}.png')
    assert page.evaluate('SlopeRamps.ramps().length === 0 && SlopeRamps.stats().drawn === 0')
    assert page.evaluate('SlopeMod.score()') >= started['score']
    # Test the same native fall-out event in the Nether: this time it must end the run.
    page.evaluate("SlopeShaders.setTrackColor('black'); SlopeShaders.setStyle('classic'); gameInstance.SendMessage('t_fallOutZone', 'SetState', 'entered')")
    page.wait_for_function('SlopeMod.overMenu()', timeout=16000)
    assert page.evaluate('SlopeMod.stats().deaths === 1 && SlopeMod.log().filter(s => s.includes("fall -> Nether")).length === 1')
    assert not page.evaluate('SlopeMod.netherScene()')
    page.keyboard.press('Enter')
    page.wait_for_function('SlopeMod.isPlaying() && !SlopeMod.nether() && SlopeMod.track().s > 12', timeout=16000)
    assert page.evaluate('SlopeMod.track().mode') == mode
    assert page.evaluate('SlopeMod.score()') < started['score'], page.evaluate("[SlopeMod.score(), SlopeMod.fsmGetInt('Score'), SlopeMod.log()]")
    assert not errors, errors
    shader = page.evaluate('SlopeShaders.stats()')
    assert not shader['errors'] and not shader['failed'], shader
    print(f'PASS {mode}: actual fall; score {started["score"]} carried over; straight, no ramps; second fall game over; next run restores settings', flush=True)
    page.close()


server = ThreadingHTTPServer(('127.0.0.1', 0), partial(Quiet, directory=str(Path(__file__).resolve().parent.parent)))
Thread(target=server.serve_forever, daemon=True).start()
try:
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True, executable_path=args.chrome, args=[
            '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox'])
        for mode in args.mode or ('off', 'curves', 'twists', 'both'):
            run(browser, args.url or f'http://127.0.0.1:{server.server_port}/', mode)
        browser.close()
finally:
    server.shutdown()
    server.server_close()
