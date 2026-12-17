"""Exercise the rendered Ball POV, not just the settings checkbox.

Run: python tools/pov_transition_check.py [--chrome /path/to/chrome] [--screenshots DIR]
--repo can point at a clean checkout to verify the regression fails before the fix.
"""
import argparse
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread

from playwright.sync_api import sync_playwright

p = argparse.ArgumentParser(description=__doc__)
p.add_argument('--chrome')
p.add_argument('--repo', type=Path, default=Path(__file__).resolve().parent.parent)
p.add_argument('--screenshots', type=Path)
p.add_argument('--case', choices=['all', 'missing-sample'], default='all')
a = p.parse_args()
if a.screenshots:
    a.screenshots.mkdir(parents=True, exist_ok=True)


class QuietHandler(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


def toggle(page, on):
    page.locator('#hud-pov').evaluate('''(input, on) => {
        input.checked = on;
        input.dispatchEvent(new Event('change', {bubbles: true}));
    }''', on)


def verify_view(page, first_person):
    page.wait_for_function('''first => {
        const {eye, ball} = SlopeCoins.stats();
        if (!SlopeMod.isPlaying() || !eye || !ball) return false;
        const d = Math.hypot(...eye.map((x, i) => x - ball[i]));
        const crosshair = !!document.querySelector('.pov-crosshair.on');
        return first ? crosshair && d < .6 : !crosshair && d > 1.5;
    }''', arg=first_person, timeout=7000)
    eye, ball = page.evaluate('() => { const {eye, ball} = SlopeCoins.stats(); return [eye, ball]; }')
    print(f'  {"first-person" if first_person else "chase"}: eye {eye}, ball {ball}', flush=True)


def play(page):
    page.wait_for_function("document.documentElement.classList.contains('slope-title')", timeout=45000)
    page.keyboard.press('Enter')
    page.wait_for_function('SlopeMod.isPlaying()', timeout=12000)


def fault_route(route):
    # Optional browser-only fault injection, with normal Unity binaries and renderer.
    # Delay camera discovery or prevent JS position samples without stopping Unity.
    response = route.fetch()
    source = response.text()
    for anchor, guard in [
        ('function setBallSample(p) {', 'if (window.withholdBallSample) return;'),
        ('function discoverHeap() {', 'if (window.withholdDiscovery) return;'),
    ]:
        assert source.count(anchor) == 1, anchor
        source = source.replace(anchor, anchor + '\n        ' + guard)
    route.fulfill(response=response, body=source)


def run(url):
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=a.chrome, headless=True, args=[
            '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox'])
        errors = []
        if a.case == 'all':
            context = browser.new_context(viewport={'width': 640, 'height': 400})
            page = context.new_page()
            errors = []
            page.on('pageerror', lambda error: errors.append(str(error)))
            page.add_init_script("localStorage.setItem('slope-mod.music','original'); localStorage.setItem('slope-mod.mort','false');")
            page.goto(url, timeout=45000)
            play(page)
            verify_view(page, False)
            if a.screenshots:
                page.screenshot(path=a.screenshots / 'chase.png')
            toggle(page, True)
            verify_view(page, True)
            if a.screenshots:
                page.screenshot(path=a.screenshots / 'first-person.png')
            toggle(page, False)
            verify_view(page, False)
            page.evaluate('SlopeMod.freecam(true)')
            toggle(page, True)
            verify_view(page, False)
            page.evaluate('SlopeMod.freecam(false)')
            verify_view(page, True)
            print('PASS: live toggle, chase restoration, freecam handoff', flush=True)
            page.reload(wait_until='domcontentloaded')  # routing is not installed yet, so normal browser caching is enabled
            play(page)
            verify_view(page, True)
            assert page.locator('#hud-pov').is_checked()
            print('PASS: saved POV on a cached reload', flush=True)
            assert not errors, errors
            context.close()

        context = browser.new_context(viewport={'width': 640, 'height': 400})
        page = context.new_page()
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.route('**/TemplateData/mod.js?*', fault_route)
        page.add_init_script('window.withholdBallSample = true;')
        page.goto(url, timeout=45000)
        play(page)
        verify_view(page, False)
        toggle(page, True)
        try:
            verify_view(page, True)
        except Exception:
            print(page.evaluate('''() => ({crosshair: !!document.querySelector('.pov-crosshair.on'),
                drawing: SlopeCoins.stats(), ball: SlopeMod.track().pos, log: SlopeMod.log().slice(-6)})'''), flush=True)
            raise
        assert page.evaluate('SlopeMod.track().pos === null')
        print('PASS: camera still rides the ball without a JavaScript ball sample', flush=True)
        page.evaluate('''() => {
            window.withholdDiscovery = true;
            for (const name of ['ModCameraOffset', 'ModQCamera', 'ModCameraTick']) {
                SlopeMod.heapVars()[name] = [];
            }
        }''')
        page.wait_for_function("!document.querySelector('.pov-crosshair.on')", timeout=5000)
        assert page.locator('#hud-pov').is_checked()  # unavailable view does not discard the preference
        page.evaluate('window.withholdDiscovery = false')
        page.wait_for_function("(SlopeMod.heapVars().ModCameraOffset || []).length > 0", timeout=15000)
        # A long JS tracker outage can let an unsteered ball fall; restart if the run ended.
        page.keyboard.press('r')
        try:
            verify_view(page, True)
        except Exception:
            print(page.evaluate('''() => ({draw: SlopeCoins.stats(), s: SlopeMod.stats(),
                crosshair: !!document.querySelector('.pov-crosshair.on'),
                vars: Object.fromEntries(Object.entries(SlopeMod.heapVars()).filter(([n]) => n.includes('Camera')).map(([n,a]) => [n,a.map(x => Array.from(gameInstance.Module.HEAPF32.subarray((x+24)>>2,(x+40)>>2)))])),
                log: SlopeMod.log().slice(-12)})'''), flush=True)
            raise
        print('PASS: crosshair waits for the native camera and POV recovers after rediscovery', flush=True)
        assert not errors, errors
        browser.close()


server = ThreadingHTTPServer(('127.0.0.1', 0), partial(QuietHandler, directory=str(a.repo.resolve())))
Thread(target=server.serve_forever, daemon=True).start()
try:
    run(f'http://127.0.0.1:{server.server_port}/')
finally:
    server.shutdown()
    server.server_close()
