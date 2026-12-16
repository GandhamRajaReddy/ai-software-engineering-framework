"""Disposable ASEF fixture only. Run from the supervisor, never the web service."""
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
from http.cookies import SimpleCookie
from pathlib import Path
from subprocess import run
from time import monotonic, sleep
from urllib.error import HTTPError
from urllib.request import Request, urlopen
import json
import sys

import psycopg


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def reserve(origin, session):
    with urlopen(origin + "/booking/", timeout=5) as response:
        cookies = SimpleCookie(response.headers["Set-Cookie"])
    csrf = cookies["csrftoken"].value
    request = Request(origin + "/api/book/", data=b'{"action":"reserve"}', headers={
        "Content-Type": "application/json", "X-CSRFToken": csrf,
        "Cookie": f"sessionid={session}; csrftoken={csrf}"})
    try:
        with urlopen(request, timeout=20) as response:
            require(json.load(response) == {"state": "reserved"}, "unexpected reservation")
            return response.status
    except HTTPError as error:
        require(error.code == 409 and json.load(error) == {"code": "conflict"}, "unexpected denial")
        return error.code


def race(db, config):
    origin = "http://127.0.0.1:" + config["HTTP_PORT"]
    with ThreadPoolExecutor(max_workers=2) as pool:
        with db.transaction():
            db.execute("SELECT * FROM booking FOR UPDATE").fetchall()
            pending = [pool.submit(reserve, origin, config["SESSION_ID"]) for _ in range(2)]
            deadline = monotonic() + 12
            while True:
                db.execute("SELECT pg_stat_clear_snapshot()")
                waiting = db.execute("""SELECT count(*) FROM pg_stat_activity WHERE
                    datname=current_database() AND usename='asef_web' AND wait_event_type='Lock'
                    AND query LIKE 'SELECT state FROM booking%FOR UPDATE%'""").fetchone()[0]
                if waiting == 2:
                    break
                require(monotonic() < deadline, "concurrent lock wait was not observed")
                sleep(0.05)
        codes = sorted(future.result() for future in pending)
    require(codes == [200, 409], "reservation must commit once")
    return codes


def snapshot(db, config):
    booking = db.execute("SELECT owner_id,state FROM booking ORDER BY owner_id").fetchall()
    cart = db.execute("SELECT owner_id,quantity FROM cart ORDER BY owner_id").fetchall()
    owner, other = int(config["OWNER_ID"]), int(config["OTHER_OWNER_ID"])
    require(booking == [(owner, "reserved"), (other, "unavailable")], "booking invariant")
    require(cart == [(owner, 0), (other, 91)], "cart invariant")
    require(db.execute("""SELECT has_table_privilege('asef_web','booking','UPDATE')
        AND NOT has_table_privilege('asef_reader','booking','UPDATE')
        AND NOT has_table_privilege('asef_web','auth_user','UPDATE')""").fetchone()[0], "restore privileges")
    return (booking, cart, db.execute("SELECT * FROM auth_user ORDER BY id").fetchall(),
            db.execute("SELECT * FROM django_session ORDER BY session_key").fetchall(),
            db.execute("SELECT * FROM django_migrations ORDER BY id").fetchall())


def drill(container):
    config = dict(line.split("=", 1) for line in Path(".env.asef-test").read_text().splitlines())
    options = dict(host="127.0.0.1", port=int(config["DB_PORT"]), user="postgres",
                   password=Path(".data/graph/private/admin").read_text(), autocommit=True,
                   connect_timeout=5, options="-c statement_timeout=20000")
    command = ["docker", "exec", "-i", container]
    with psycopg.connect(dbname="asef_test", **options) as db:
        codes = race(db, config)
        original = snapshot(db, config)
        backup = run(command + ["pg_dump", "-U", "postgres", "-Fc", "asef_test"],
                     check=True, capture_output=True, timeout=60).stdout
        require(backup.startswith(b"PGDMP"), "invalid archive")
        db.execute("CREATE DATABASE asef_restore TEMPLATE template0")
        run(command + ["pg_restore", "-U", "postgres", "--single-transaction", "-d", "asef_restore"],
            input=backup, check=True, capture_output=True, timeout=60)
        with psycopg.connect(dbname="asef_restore", **options) as restored:
            require(snapshot(restored, config) == original, "restore mismatch")
            restored.execute("ALTER TABLE booking ADD COLUMN revision integer NOT NULL DEFAULT 1")
            require(restored.execute("SELECT revision FROM booking").fetchall() == [(1,), (1,)], "migration")
            require(snapshot(restored, config) == original, "migration changed history")
            restored.execute("ALTER TABLE booking DROP COLUMN revision")
            require(snapshot(restored, config) == original, "reverse migration mismatch")
        db.execute("DROP DATABASE asef_restore")
    Path(".data/recovery.json").write_text(json.dumps({
        "archiveDigest": sha256(backup).hexdigest(), "statuses": codes,
        "lockedRequests": 2, "restored": True, "migrationReversed": True}))
    print("Verified concurrent reservation, restore, privileges and reversible migration.")


if __name__ == "__main__":
    drill(sys.argv[1])
