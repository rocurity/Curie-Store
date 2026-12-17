# Opens the developer console in headless Chromium with a fake Curie ID and a fake Worker.
# Needs: pip install playwright && playwright install chromium     Run: python3 test/console_signin.py
import json, re
from playwright.sync_api import sync_playwright

import os
PAGE = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', 'dev', 'index.html')).read()
CONSOLE = "https://rocurity.github.io/Curie-Store/dev/"
API = "https://rocurity-store-api.rocurity.workers.dev"
ID = "https://curie-id.rocurity.workers.dev"
seen = []

def handle(route):
    req = route.request; url = req.url; seen.append((req.method, url, req.headers.get('authorization')))
    j = lambda d, s=200: route.fulfill(status=s, content_type='application/json', body=json.dumps(d), headers={'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*'})
    if req.method == 'OPTIONS': return route.fulfill(status=204, headers={'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*'})
    if url.startswith(CONSOLE): return route.fulfill(status=200, content_type='text/html', body=PAGE)
    if url.startswith("https://curie-id.pages.dev/authorize.html"):
        q = dict(re.findall(r'[?&]([^=]+)=([^&]*)', url))
        assert q['client_id'] == 'app_48tnd4p643b7kseubm45', q
        assert q['code_challenge_method'] == 'S256' and len(q['code_challenge']) >= 43
        assert q['redirect_uri'] == 'https%3A%2F%2Frocurity.github.io%2FCurie-Store%2Fdev%2F', q['redirect_uri']
        return route.fulfill(status=200, content_type='text/html', body=f"<script>location.replace('{CONSOLE}?code=abc123&state={q['state']}')</script>")
    if url == ID + "/oauth/token":
        body = req.post_data
        assert 'grant_type=authorization_code' in body and 'code_verifier=' in body and 'client_id=app_48tnd4p643b7kseubm45' in body, body
        return j({'access_token': 'tok-console-123456', 'token_type': 'Bearer'})
    if url == ID + "/oauth/userinfo":
        ok = req.headers.get('authorization') == 'Bearer tok-console-123456'
        return j({'sub': '627507658c', 'name': 'Peter', 'preferred_username': 'rocurity'}) if ok else j({}, 401)
    if url.startswith(API + "/apps"): return j({'admin': False, 'apps': []})
    if url.startswith(API + "/submissions"): return j({'submissions': []})
    if url.startswith(API + "/stats"): return j({'apps': {}})
    return j({'error': 'unexpected ' + url}, 500)

with sync_playwright() as p:
    b = p.chromium.launch(); ctx = b.new_context(); pg = ctx.new_page()
    errs = []; pg.on('pageerror', lambda e: errs.append(str(e)))
    ctx.route("**/*", handle)
    pg.goto(CONSOLE); pg.wait_for_selector('text=Sign in with Curie ID')
    assert pg.locator('text=Continue with Curie ID').count() == 1
    pg.click('text=Continue with Curie ID')            # -> authorize (mock) -> back with ?code&state
    pg.wait_for_selector('text=Sign out', timeout=8000)
    assert 'code=' not in pg.url, pg.url                # one-time code removed from the address bar
    sess = json.loads(pg.evaluate("localStorage.getItem('curie-session')"))
    assert sess == {'token': 'tok-console-123456', 'curieId': '627507658c', 'displayName': 'Peter', 'username': 'rocurity'}, sess
    api_calls = [(m, u, a) for m, u, a in seen if u.startswith(API)]
    assert api_calls and all(a == 'Bearer tok-console-123456' for m, u, a in api_calls if m != 'OPTIONS' and not u.endswith('/stats')), api_calls
    print('signed in, session saved, API called with the new token:', sorted({u.replace(API,'') for m,u,a in api_calls if m!='OPTIONS'}))
    # reload keeps the session (validated against userinfo)
    pg.reload(); pg.wait_for_selector('text=Sign out'); print('session survives reload')
    # an old legacy session is rejected and the person sees the sign-in page with a message
    pg.evaluate("localStorage.setItem('curie-session', JSON.stringify({token:'old-legacy-token-xx',curieId:'1c'}))")
    pg.reload(); pg.wait_for_selector('text=Your sign-in expired'); print('old sign-in is refused with a clear message')
    # a bad state is refused
    pg.goto(CONSOLE + "?code=zzz&state=forged"); pg.wait_for_selector('text=did not start from this page'); print('forged state refused')
    assert not errs, errs
    b.close()
