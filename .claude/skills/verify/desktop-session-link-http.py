from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import signal
import socket
import subprocess
import sys
from threading import Event, Thread
from urllib.parse import parse_qs, urlsplit


class DaemonPage(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def do_GET(self):
        if self.path.startswith('/result?'):
            self.server.result = parse_qs(urlsplit(self.path).query)
            self.server.received.set()
        body = b'''<!doctype html><script>
        (async () => {
          const bridge = window.__TAURI_INTERNALS__;
          let detail;
          try { await bridge.invoke('plugin:session-links|open', { url: 'invalid-session-link' }); }
          catch (error) { detail = String(error); }
          fetch('/result?' + new URLSearchParams({ invoke: typeof bridge?.invoke, detail }));
        })();
        </script>'''
        self.send_response(200)
        self.send_header('Content-Type', 'text/html')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)


class IPv6Server(ThreadingHTTPServer):
    address_family = socket.AF_INET6


def verify(executable, run):
    for name in ('home', 'data', 'workspace', 'tmp'):
        (run / name).mkdir(parents=True)
    (run / 'data/desktop-setup-complete').touch()
    with IPv6Server(('::1', 0), DaemonPage) as server:
        server.received = Event()
        (run / 'data/runtime.json').write_text(json.dumps({
            'pid': os.getpid(), 'port': server.server_port,
            'url': f'http://[::1]:{server.server_port}',
        }))
        env = dict(
            PATH='/usr/bin:/bin', NODE_ENV='test', HOME=str(run / 'home'),
            CFFIXED_USER_HOME=str(run / 'home'), TMPDIR=str(run / 'tmp'),
            HYPERNEO_DATA_DIR=str(run / 'data'), HYPERNEO_DESKTOP_WORKSPACE=str(run / 'workspace'),
            HYPERNEO_DESKTOP_PORT=str(server.server_port),
        )
        thread = Thread(target=server.serve_forever)
        thread.start()
        try:
            with (run / 'desktop.log').open('wb') as log:
                app = subprocess.Popen([executable], env=env, stdout=log,
                                       stderr=subprocess.STDOUT, start_new_session=True)
                try:
                    assert server.received.wait(15), 'The HTTP WebView did not report an invocation'
                    print(json.dumps(server.result), flush=True)
                    assert server.result == {'invoke': ['function'], 'detail': ['Invalid session link']}
                finally:
                    try:
                        os.killpg(app.pid, signal.SIGTERM)
                    except ProcessLookupError:
                        pass
                    try:
                        app.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        os.killpg(app.pid, signal.SIGKILL)
                        app.wait()
        finally:
            server.shutdown()
            thread.join()


if __name__ == '__main__':
    verify(str(Path(sys.argv[1]).resolve()), Path(sys.argv[2]).resolve())
