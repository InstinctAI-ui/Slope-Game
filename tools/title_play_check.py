"""Real browser regression for Slope's title button on desktop and touch viewports.
Usage: python tools/title_play_check.py [--chrome /path/to/chrome] [--screenshots dir]
"""
import argparse
from contextlib import ExitStack
from pathlib import Path
import subprocess
import sys

from playwright.sync_api import sync_playwright

p = argparse.ArgumentParser()
p.add_argument('--chrome')
p.add_argument('--screenshots', type=Path)
p.add_argument('--url', default='http://127.0.0.1:8891/')
a = p.parse_args()
sizes = [('desktop', 1280, 720, False, 1), ('wide-desktop', 1300, 500, False, 1),
         ('phone', 390, 844, True, 3), ('landscape-phone', 844, 390, True, 3)]

with ExitStack() as stack:
    if a.url == 'http://127.0.0.1:8891/':
        here = Path(__file__).resolve().parent
        srv = subprocess.Popen([sys.executable, str(here / 'serve.py'), '8891', '--bind', '127.0.0.1',
                                '--directory', str(here.parent)])
        stack.callback(srv.wait)
        stack.callback(srv.terminate)
    pw = stack.enter_context(sync_playwright())
    browser = pw.chromium.launch(executable_path=a.chrome, headless=True, args=[
        '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox'])
    for name, w, h, touch, dpr in sizes:
        ctx = browser.new_context(viewport={'width': w, 'height': h}, has_touch=touch,
                                  is_mobile=touch, device_scale_factor=dpr)
        for off in (9, 37, 65):
            page = ctx.new_page()
            errors = []
            page.on('pageerror', lambda err: errors.append(str(err)))
            page.goto(a.url, timeout=30000)
            page.wait_for_function("document.documentElement.classList.contains('slope-title')", timeout=30000)
            box = page.locator('#gameContainer canvas').bounding_box()
            play_x, play_y = box['x'] + box['width'] * .5, box['y'] + box['height'] * .25 + 125 + off
            # Ensure the settings still opens and that the swipe hint or any other
            # page element does not cover the title Play center on touch screens.
            if off == 37:
                page.locator('#mod-menu-button').click()
                assert page.locator('#mod-menu').is_visible()
                page.locator('#mod-menu-close').click()
                assert not page.locator('#mod-menu').is_visible()
                if a.screenshots:
                    a.screenshots.mkdir(parents=True, exist_ok=True)
                    page.screenshot(path=a.screenshots / f'play-after-{name}.png', scale='css')
            assert page.evaluate('([x,y]) => document.elementFromPoint(x,y).tagName', [play_x, play_y]) == 'CANVAS'
            if touch:
                page.touchscreen.tap(play_x, play_y)
            else:
                page.mouse.click(play_x, play_y, delay=50)
            page.wait_for_function('window.SlopeMod && SlopeMod.isPlaying()', timeout=10000)
            assert not errors, errors
            print(f'PASS {name}, button offset {off}px', flush=True)
            page.close()
        ctx.close()
    browser.close()
