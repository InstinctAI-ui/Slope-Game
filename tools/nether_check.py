"""Play the real Unity game and check Nether entry, appearance, score and the next death."""
import argparse
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread

from playwright.sync_api import TimeoutError as PlaywrightTimeoutError, sync_playwright

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--chrome')
parser.add_argument('--url')
parser.add_argument('--screenshots', type=Path)
parser.add_argument('--mode', choices=['off', 'curves', 'twists', 'both'], action='append')
parser.add_argument('--low-road', action='store_true', help='also simulate a road below the skyline cutoff')
parser.add_argument('--via-menu', action='store_true', help='Return to the title with the native Menu button after a Nether death')
args = parser.parse_args()


class Quiet(SimpleHTTPRequestHandler):
    def log_message(self, *unused):
        pass


def run(browser, url, mode, attempt):
    page = browser.new_page(viewport={'width': 800, 'height': 450})
    errors = []
    page.on('pageerror', lambda err: errors.append(str(err)))
    page.add_init_script(f"""
        localStorage.setItem('slope-mod.gravity', '{mode}');
        localStorage.setItem('slope-mod.music', 'original');
        localStorage.setItem('slope-mod.ramps', 'true');
        localStorage.setItem('slope-mod.coins', 'true');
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
    # Follow the normal runtime. The straight start eventually drops the idle
    # ball; the banked modes need steering out of the lane. Avoid the start tunnel.
    steer = None
    page.evaluate('''() => {
        window.fallSamples = [];
        const sample = () => {
            if (SlopeMod.netherFlight() || SlopeMod.overMenu()) return;
            const t = SlopeMod.track();
            if (t.pos && t.grav) fallSamples.push([performance.now(), t.pos, t.grav, t.keys.left]);
            requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
    }''')
    if mode != 'off':
        page.evaluate('SlopeMod.setAutopilot(true)')
        page.wait_for_function('SlopeMod.overMenu() || SlopeMod.nether() || SlopeMod.track().s > ' + str((110, 67, 98, 81)[attempt]), timeout=14000)
        if page.evaluate('SlopeMod.overMenu()'):
            print(f'{mode}: ordinary game over before steering on course {attempt + 1}', flush=True)
            page.close()
            return False
        page.evaluate('SlopeMod.setAutopilot(false)')
        steer = ('ArrowRight', 'ArrowLeft')[attempt % 2]
        page.keyboard.down(steer)
    try:
        if mode == 'off':
            page.wait_for_function('SlopeMod.track().pos[1]+SlopeMod.track().pos[2] < -60 || SlopeMod.overMenu()', timeout=16000)
            steer = 'ArrowLeft'
            page.keyboard.down(steer)
        page.wait_for_function('SlopeMod.netherFlight()?.blend === 0 || SlopeMod.overMenu()', timeout=30000)
    except PlaywrightTimeoutError:
        print(f'{mode}: no clear fall on course {attempt + 1}', flush=True)
        page.close()
        return False
    finally:
        if steer and not page.is_closed():
            page.keyboard.up(steer)
    if page.evaluate('SlopeMod.overMenu()'):
        # An obstacle can end the run before reaching a gap on a random course.
        assert not page.evaluate('SlopeMod.nether()')
        print(f'{mode}: ordinary game over before the fall on course {attempt + 1}', flush=True)
        page.close()
        return False
    samples = page.evaluate('fallSamples')
    assert len(samples) > 10 and all(abs(row[2][1]) < 90 for row in samples), 'artificial fall acceleration'
    if mode == 'off':
        steered = [row for row in samples if row[3] and sum(row[1][1:]) < -95]
        assert len(steered) > 8 and steered[0][1][0] - steered[-1][1][0] > 5, 'held steering did not move the falling ball'
        assert all(row[2] == [0, -9.81, 0] for row in steered), 'straight fall must retain normal gravity'
    flight = page.evaluate('SlopeMod.netherFlight()')
    assert flight and sum(flight['from'][1:]) < page.evaluate('SlopeMod.netherBase()'), flight
    assert not page.locator('#nether-transition').count()
    if args.screenshots:
        args.screenshots.mkdir(parents=True, exist_ok=True)
        page.screenshot(path=args.screenshots / f'fall-{mode}.png')
    page.wait_for_function('SlopeMod.netherScene() && SlopeMod.track().pos?.[2] < 0', timeout=8000)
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
    assert page.evaluate('!SlopeMod.netherFlight() && SlopeNether.stats().chunks > 0')
    page.wait_for_function('SlopeMod.track().s > 87', timeout=15000)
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
    disclosure = page.locator('.ai-disclosure')
    assert not disclosure.is_visible()
    if args.via_menu:
        # At 800x450 the native Menu button is in the lower-left corner.
        assert page.evaluate('SlopeMod.nether() && SlopeCoins.enabled()')
        # The draw signature appears during the transition, before Unity's Menu button accepts input.
        page.wait_for_function('frame => SlopeMod.frame() >= frame + 20', arg=page.evaluate('SlopeMod.frame()'))
        for click in range(2):
            page.mouse.click(58, 421, delay=110)
            try:
                page.wait_for_function("document.documentElement.classList.contains('slope-title')", timeout=3000)
                break
            except PlaywrightTimeoutError:
                if click or not page.evaluate('SlopeMod.overMenu()'):
                    if args.screenshots:
                        page.screenshot(path=args.screenshots / f'menu-return-failed-{mode}.png')
                    raise
        assert disclosure.is_visible()
        assert page.evaluate('!SlopeMod.nether() && SlopeCoins.stats().drawn === 0 && !SlopeNether.stats().chunks')
        assert page.evaluate("(() => { const towers = SlopeMod.fsmGet('ModNoTowers'); return towers.length > 0 && towers.every(([, v]) => v === 0); })()")
        if args.screenshots:
            page.screenshot(path=args.screenshots / f'title-after-nether-{mode}.png')
        # Restart with the visible native Play button, not the Enter shortcut.
        page.mouse.click(400, 269, delay=110)
    else:
        page.keyboard.press('Enter')
    page.wait_for_function('SlopeMod.isPlaying() && !SlopeMod.nether() && SlopeMod.track().s > 12', timeout=16000)
    assert not disclosure.is_visible()
    assert page.evaluate('SlopeMod.track().mode') == mode
    assert page.evaluate('SlopeMod.score()') < started['score'], page.evaluate("[SlopeMod.score(), SlopeMod.fsmGetInt('Score'), SlopeMod.log()]")
    assert not errors, errors
    shader = page.evaluate('SlopeShaders.stats()')
    assert not shader['errors'] and not shader['failed'], shader
    print(f'PASS {mode}: actual fall; score {started["score"]} carried over; straight, no ramps; second fall game over; next run restores settings', flush=True)
    page.close()
    return True


def check_low_road(browser, url):
    """Move the skyline comparison relative to a real, supported Unity road."""
    page = browser.new_page(viewport={'width': 800, 'height': 450})
    page.add_init_script("""
        localStorage.setItem('slope-mod.gravity', 'off');
        localStorage.setItem('slope-mod.music', 'original');
        localStorage.setItem('slope-mod.ramps', 'false');
        localStorage.setItem('slope-mod.coins', 'false');
        Math.random = () => .1;
        window.lowRoadGuards = 0;
    """)

    def instrument(route):
        response = route.fetch()
        source = response.text()
        for old, new in (
            ('var depth = ballPos[1] + ballPos[2]', 'var depth = ballPos[1] + ballPos[2] - 190 - 2 * vdot(ballPos, FWD0)'),
            ('var CITY_BASE = -3175, FIGURE_BASE = -145;', 'var CITY_BASE = -200, FIGURE_BASE = -200;'),
            ('if (ground && ground.at(ballPos, up)) return false;',
             'if (ground && ground.at(ballPos, up)) { window.lowRoadGuards++; return false; }'),
        ):
            assert source.count(old) == 1
            source = source.replace(old, new)
        route.fulfill(response=response, body=source)

    page.route('**/TemplateData/mod.js?*', instrument)
    page.goto(url, wait_until='domcontentloaded', timeout=60000)
    page.wait_for_function("document.documentElement.classList.contains('slope-title')", timeout=45000)
    page.keyboard.press('Enter')
    page.wait_for_function('SlopeMod.isPlaying() && SlopeMod.track().s > 60', timeout=20000)
    guards, gravity, nether = page.evaluate('[lowRoadGuards, SlopeMod.track().grav, SlopeMod.nether()]')
    assert guards > 10 and gravity == [0, -9.81, 0] and not nether, (guards, gravity, nether)
    print(f'PASS low road: supporting collider blocked false entry on {guards} frames', flush=True)
    page.close()


server = ThreadingHTTPServer(('127.0.0.1', 0), partial(Quiet, directory=str(Path(__file__).resolve().parent.parent)))
Thread(target=server.serve_forever, daemon=True).start()
try:
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True, executable_path=args.chrome, args=[
            '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox'])
        url = args.url or f'http://127.0.0.1:{server.server_port}/'
        if args.low_road:
            check_low_road(browser, url)
        for mode in args.mode or ('off', 'curves', 'twists', 'both'):
            assert any(run(browser, url, mode, n) for n in range(4)), mode
        browser.close()
finally:
    server.shutdown()
    server.server_close()
