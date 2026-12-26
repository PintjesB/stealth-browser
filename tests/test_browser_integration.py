"""Exercise the real containerized Patchright/Chrome service against a local fixture.

No internet access, external services, or additional test dependencies required.
"""
import json
import subprocess
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

IMAGE = "stealth-browser:ci"
# The image owns this directory as its runtime user, so a new named volume
# mounted here is writable.
PROFILES = "/home/nonroot/.stealth-browser/browser-contexts"
API = "http://127.0.0.1:17333"
PAGE = """<!doctype html>
<html><head><title>Browser fixture</title></head><body>
<main>
<h1>Local browser integration fixture</h1>
<input id="name" aria-label="Your name">
<button id="save">Save</button>
<p id="result"></p>
<a href="/next">Navigate to next page</a>
</main>
<script>
if (document.cookie.includes('visited=1')) {
  document.querySelector('#result').textContent = 'Returning session';
}
document.querySelector('#save').addEventListener('click', () => {
  document.cookie = 'visited=1; Path=/; Max-Age=86400; SameSite=Lax';
  document.querySelector('#result').textContent =
    'Saved: ' + document.querySelector('#name').value;
});
</script>
</body></html>"""
LINK_PAGE = """<!doctype html><title>Link limit fixture</title><main>
<a href="/items/0">Go</a>
<a href="/items/0">Privacy</a>
<a href="/items/0" aria-label=" Item   zero "></a>
<a href="/items/./0">Alternate label</a>
<a href="https://example.invalid/items/1">Offsite link</a>
<a href="mailto:fixture@example.invalid">Mail link</a>
<a href="http://[">Invalid URL</a>
<a href="/messages">Inbox link</a>
""" + "\n".join(f'<a href="items/{index}">Item {index}</a>' for index in range(1, 100)) + """
<a href="/category/widgets">Widgets</a>
</main>"""


class Fixture(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/test":
            body = PAGE
        elif self.path == "/next":
            body = "<html><title>Next page</title><main><h1>Navigation succeeded</h1></main></html>"
        elif self.path == "/links":
            body = LINK_PAGE
        else:
            self.send_error(404)
            return
        data = body.encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *_args):
        pass


def call(path, body=None, timeout=25):
    data = json.dumps(body).encode() if body is not None else None
    request = urllib.request.Request(
        API + path,
        data=data,
        headers={"Content-Type": "application/json"} if data is not None else {},
    )
    with urllib.request.urlopen(request, timeout=timeout) as response:
        return json.load(response)


def require(condition, description):
    if not condition:
        raise AssertionError(description)


def wait_until_ready():
    deadline = time.monotonic() + 40
    while True:
        try:
            health = call("/health", timeout=2)
            if health["warmup_succeeded"]:
                break
            if health["warmup_attempted"] and health["warmup_error"]:
                raise AssertionError(f"Chrome warmup failed: {health['warmup_error']}")
        except (urllib.error.URLError, TimeoutError, ConnectionError):
            pass
        require(time.monotonic() < deadline, "containerized Chrome did not become ready")
        time.sleep(0.5)


def container_logs(cid):
    logs = subprocess.run(["docker", "logs", cid], capture_output=True, text=True)
    return logs.stdout + logs.stderr


def signal_chrome(cid, name):
    """Signal the browser that owns the fixture's profile, from inside its container."""
    script = (
        "const lock = require('fs').readlinkSync('/contexts/127.0.0.1/SingletonLock');"
        f"process.kill(Number(lock.split('-').pop()), '{name}');"
    )
    subprocess.run(["docker", "exec", cid, "/nodejs/bin/node", "-e", script], check=True)


def check_browser_recovery(cid, url):
    """A crashing, closing or frozen browser must not leave its domain broken."""
    results = []

    def scrape_in_background(body):
        thread = threading.Thread(target=lambda: results.append(call("/scrape", body)))
        thread.start()
        return thread

    require(call("/scrape", {"url": url}).get("success"), "scrape before crash failed")
    pending = scrape_in_background({"url": url, "actions": [{"type": "wait", "ms": 4000}]})
    time.sleep(1.5)
    signal_chrome(cid, "SIGKILL")
    pending.join()
    require(results and results[0].get("success"), "scrape was not retried after a crash")

    for _ in range(5):
        results.clear()
        clearing = threading.Thread(target=lambda: results.append(
            call("/context/clear", {"domain": "127.0.0.1"})))
        clearing.start()
        time.sleep(0.02)
        require(call("/scrape", {"url": url}).get("success"), "scrape during close failed")
        clearing.join()
        require(results and results[0].get("success"), "context clear during scrape failed")

    signal_chrome(cid, "SIGSTOP")
    try:
        call("/scrape", {"url": url, "timeout": 1000}, timeout=60)
        raise AssertionError("scrape in a frozen browser succeeded")
    except urllib.error.HTTPError as error:
        require(error.code == 504, f"frozen browser returned {error.code}, not 504")
    failing = call("/health")["failing_domains"]
    require(failing.get("127.0.0.1", {}).get("consecutive_failures") == 1,
            "health does not report the failing domain")
    require(call("/scrape", {"url": url}).get("success"), "frozen browser was not replaced")
    require(call("/health")["failing_domains"] == {}, "health still reports a recovered domain")
    print("PASS: recovery from a crashed, closing and frozen browser")


def check_profile_reuse(url):
    """Reuse one profile volume across killed, stopped and recreated containers."""
    volume = subprocess.check_output(["docker", "volume", "create"], text=True).strip()
    cid = None

    def start(hostname):
        nonlocal cid
        cid = subprocess.check_output([
            "docker", "run", "-d", "--network", "host", "--hostname", hostname,
            "--tmpfs", "/tmp:size=256m,mode=1777", "-v", f"{volume}:{PROFILES}",
            "-e", "PORT=17333", "-e", "HOST=127.0.0.1",
            "-e", "XDG_CONFIG_HOME=/tmp/.config", "-e", "XDG_CACHE_HOME=/tmp/.cache",
            "-e", f"CONTEXTS_DIR={PROFILES}", "-e", "BROWSER_WARMUP_ON_START=1",
            IMAGE,
        ], text=True).strip()
        wait_until_ready()

    def end(*command):
        nonlocal cid
        subprocess.run(["docker", *command, cid], check=True, stdout=subprocess.DEVNULL)
        subprocess.run(["docker", "rm", cid], check=True, stdout=subprocess.DEVNULL)
        cid = None

    try:
        start("host-a")
        require(call("/scrape", {"url": url}).get("success"), "scrape before kill failed")
        end("kill")

        start("host-b")
        require("removed stale Chrome locks from 1 profile(s)" in container_logs(cid),
                "locks of the killed container were not cleaned")
        saved = call("/scrape", {
            "url": url, "actions": [{"type": "click", "selector": "#save"}],
        })
        require("Saved:" in saved.get("text", ""), "scrape after kill failed")
        end("stop")

        start("host-c")
        require("removed stale Chrome locks from 0 profile(s)" in container_logs(cid),
                "a normal stop left Chrome locks behind")
        require("Returning session" in call("/scrape", {"url": url}).get("text", ""),
                "a normal stop lost the profile's cookie")
        print("PASS: profile volume reused after docker kill and docker stop")
    except Exception:
        if cid:
            print("Chrome container logs:\n", container_logs(cid)[-5000:])
        raise
    finally:
        if cid:
            subprocess.run(["docker", "rm", "-f", cid], stdout=subprocess.DEVNULL,
                           stderr=subprocess.DEVNULL, check=False)
        subprocess.run(["docker", "volume", "rm", volume], stdout=subprocess.DEVNULL,
                       stderr=subprocess.DEVNULL, check=False)


def run():
    server = ThreadingHTTPServer(("127.0.0.1", 0), Fixture)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    cid = None
    try:
        # GitHub-hosted Linux runners support host networking. It keeps both
        # the test fixture and browser private to the ephemeral CI host.
        cid = subprocess.check_output([
            "docker", "run", "--rm", "-d", "--network", "host",
            "--tmpfs", "/tmp:size=256m,mode=1777",
            "--tmpfs", "/contexts:size=256m,mode=1777",
            "-e", "PORT=17333", "-e", "HOST=127.0.0.1",
            "-e", "HOME=/tmp", "-e", "XDG_CONFIG_HOME=/tmp/.config",
            "-e", "XDG_CACHE_HOME=/tmp/.cache", "-e", "CONTEXTS_DIR=/contexts",
            "-e", "BROWSER_WARMUP_ON_START=1",
            IMAGE,
        ], text=True).strip()

        wait_until_ready()

        url = f"http://127.0.0.1:{port}/test"
        first = call("/scrape", {
            "url": url,
            "actions": [
                {"type": "wait_for", "selector": "#name"},
                {"type": "type", "selector": "#name", "value": "Patchright CI"},
                {"type": "click", "selector": "#save"},
            ],
        })
        require(first.get("success"), "first scrape failed")
        require(first.get("title") == "Browser fixture", "page title not extracted")
        require("Saved: Patchright CI" in first.get("text", ""), "typing/clicking failed")
        require(any(link["href"].endswith("/next") for link in first.get("links", [])),
                "DOM link extraction failed")

        origin = f"http://127.0.0.1:{port}"
        link_page = call("/scrape", {"url": f"{origin}/links"})
        expected_links = [{"text": "Item zero", "href": f"{origin}/items/0"}] + [
            {"text": f"Item {index}", "href": f"{origin}/items/{index}"}
            for index in range(1, 80)
        ]
        require(link_page.get("links") == expected_links, "first 80 qualifying links do not match")
        require(link_page.get("category_hints") == ["Widgets"], "late category hint was lost")
        expected_link_text = "\n".join(
            f"{link['text']} => {link['href']}" for link in expected_links
        )
        require(link_page["text"].endswith(f"\n\nLINKS:\n{expected_link_text}"),
                "formatted links do not match the extracted links")

        session = call("/scrape", {"url": url})
        require("Returning session" in session.get("text", ""),
                "persistent Chrome context did not retain its cookie")

        navigation = call("/scrape", {
            "url": url,
            "actions": [{"type": "click", "selector": "a[href='/next']"}],
        })
        require(navigation.get("url", "").endswith("/next"), "navigation URL incorrect")
        require("Navigation succeeded" in navigation.get("text", ""), "navigation failed")

        cleared = call("/context/clear", {"domain": "127.0.0.1"})
        require(cleared.get("success"), "context clear failed")
        after_clear = call("/scrape", {"url": url})
        require("Returning session" not in after_clear.get("text", ""),
                "context clear left persistent cookies behind")
        print("PASS: real Chrome navigation, DOM extraction, click/type, persistence and clear")
        check_browser_recovery(cid, url)

        subprocess.run(["docker", "rm", "-f", cid], check=True, stdout=subprocess.DEVNULL)
        cid = None
        check_profile_reuse(url)
    except Exception:
        if cid:
            logs = subprocess.run(["docker", "logs", cid], capture_output=True, text=True)
            print("Chrome container logs:\n", logs.stdout[-5000:], logs.stderr[-5000:])
        raise
    finally:
        if cid:
            subprocess.run(["docker", "rm", "-f", cid], stdout=subprocess.DEVNULL,
                           stderr=subprocess.DEVNULL, check=False)
        server.shutdown()
        server.server_close()
        thread.join(timeout=3)


if __name__ == "__main__":
    run()
