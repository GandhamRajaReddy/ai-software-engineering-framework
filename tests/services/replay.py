"""Run a disposable real Redis/Celery worker and authenticated WebSocket service."""
import contextlib
import http.server
import json
import os
from pathlib import Path
import secrets
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request

import celery
import redis
from websockets.sync.client import connect
from websockets.sync.server import serve

root = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(root / "engine/qualification"))
from async_services import qualify, require, wait_until


@contextlib.contextmanager
def database():
    with contextlib.closing(sqlite3.connect("effects.db")) as db, db:
        yield db


def snapshot():
    with database() as db:
        return tuple(db.execute("SELECT count(*) FROM events WHERE kind=?", (kind,)).fetchone()[0]
                     for kind in ("timeout", "delivery", "effect"))


def application(socket):
    app = celery.Celery("qualification", broker="redis+socket://" + str(socket))
    app.conf.update(accept_content=["json"], task_ignore_result=True, task_acks_late=True)

    @app.task(name="fixture.deliver", bind=True, max_retries=1)
    def deliver(self, key, port):
        try:
            url = f"http://127.0.0.1:{int(port)}/provider"
            with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(url, timeout=0.4) as response:
                require(response.read() == b"ok", "provider failed")
        except TimeoutError as error:
            with database() as db:
                db.execute("INSERT INTO events VALUES ('timeout', ?)", (key,))
            raise self.retry(exc=error, countdown=0.2)
        with database() as db:
            db.execute("INSERT INTO events VALUES ('delivery', ?)", (key,))
            db.execute("INSERT OR IGNORE INTO events VALUES ('effect', ?)", (key,))
    return app, deliver


class Provider(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        if not self.server.delayed:
            self.server.delayed = True
            time.sleep(1)
            return
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b"ok")


@contextlib.contextmanager
def process(*command):
    child = subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                             stderr=subprocess.DEVNULL)
    try:
        yield child
    finally:
        if child.poll() is None:
            child.terminate()
            try:
                child.wait(timeout=6)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait(timeout=5)
                raise RuntimeError("service shutdown expired") from None


def replay():
    socket = Path.cwd() / "redis.sock"
    key = secrets.token_hex(16)
    token = secrets.token_hex(24)
    other = secrets.token_hex(24)

    def realtime(connection):
        if not secrets.compare_digest(connection.request.headers.get("Authorization", ""), "Bearer " + token):
            connection.send("denied")
            return
        with database() as db:
            count = db.execute("SELECT count(*) FROM events WHERE kind='effect' AND id=?", (key,)).fetchone()[0]
        connection.send(json.dumps(["completed", count]))

    with contextlib.ExitStack() as stack:
        with database() as db:
            db.execute("CREATE TABLE events (kind TEXT, id TEXT)")
            db.execute("CREATE UNIQUE INDEX once_only ON events(id) WHERE kind='effect'")
        stack.enter_context(process("redis-server", "--port", "0", "--unixsocket", str(socket),
                                    "--unixsocketperm", "700", "--save", ""))
        wait_until(socket.exists, 5)
        broker = redis.Redis(unix_socket_path=str(socket), socket_timeout=3)
        require(broker.ping(), "broker unavailable")
        app, task = application(socket)
        stack.callback(app.close)
        provider = stack.enter_context(http.server.ThreadingHTTPServer(("127.0.0.1", 0), Provider))
        provider.delayed = False
        threading.Thread(target=provider.serve_forever, daemon=True).start()
        stack.callback(provider.shutdown)
        server = stack.enter_context(serve(realtime, "127.0.0.1", 0))
        threading.Thread(target=server.serve_forever, daemon=True).start()
        stack.callback(server.shutdown)

        def read_event(actor):
            address = f"ws://127.0.0.1:{server.socket.getsockname()[1]}"
            headers = {} if actor == "anonymous" else {
                "Authorization": "Bearer " + (token if actor == "owner" else other)}
            with connect(address, additional_headers=headers, proxy=None, open_timeout=3, close_timeout=3) as ws:
                msg = ws.recv(timeout=3)
                return msg if msg == "denied" else tuple(json.loads(msg))

        def worker():
            return process(sys.executable, "-I", str(Path(__file__).resolve()), "worker")

        # Prove the broker survives worker loss before publishing the job.
        with worker() as first:
            wait_until(lambda: broker.scard("_kombu.binding.celery") > 0)
            first.kill()
            require(first.wait(timeout=5) != 0, "worker fault missing")

        def recover():
            stack.enter_context(worker())

        return qualify(submit=lambda: task.delay(key, provider.server_port),
                       queued=lambda: broker.llen("celery") == 1, recover=recover,
                       snapshot=snapshot, read_event=read_event)


if __name__ == "__main__":
    if sys.argv[1:] == ["worker"]:
        application(Path.cwd() / "redis.sock")[0].worker_main(
            ["worker", "--pool=solo", "--concurrency=1", "--without-gossip", "--without-mingle", "--without-heartbeat"])
    else:
        with tempfile.TemporaryDirectory() as directory, contextlib.chdir(directory):
            result = replay()
        print(json.dumps(result))
