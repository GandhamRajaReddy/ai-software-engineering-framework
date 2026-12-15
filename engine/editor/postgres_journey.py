"""Local disposable fixture only. Never emit fixture values or browser logs."""
import hashlib
import json
import os
import stat
import sys
from datetime import datetime, timezone
from pathlib import Path

import psycopg
from psycopg import sql
from playwright.sync_api import sync_playwright


class OwnershipMismatch(Exception):
    pass


class PersistenceMismatch(Exception):
    pass


def require(condition):
    if not condition:
        raise ValueError("fixture assertion failed")


def config():
    file = Path(".env.asef-test")
    info = file.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_size < 8192)
    if os.name == "posix":
        require(info.st_uid == os.getuid() and not info.st_mode & 0o077)
    return dict(line.split("=", 1) for line in file.read_text().splitlines() if line)


def observe(browser, db, settings, case):
    origin = "http://127.0.0.1:" + str(int(settings["HTTP_PORT"]))
    endpoint = origin + case["api"]
    query = sql.SQL("SELECT {} FROM public.{} WHERE {} = %s").format(
        *(sql.Identifier(case[key]) for key in ("quantity", "table", "owner"))
    )

    owner = int(settings["OWNER_ID"])
    other = int(settings["OTHER_OWNER_ID"])
    require(owner != other and settings["SESSION_ID"] != settings["OTHER_SESSION_ID"])

    def quantity(account=owner):
        rows = db.execute(query, (account,)).fetchmany(2)
        require(len(rows) <= 1)
        return rows[0][0] if rows else 0

    scripts = []

    def capture(response):
        if response.request.resource_type == "script" and response.ok:
            require(len(scripts) < 128)
            scripts.append(hashlib.sha256(response.body()).hexdigest())

    def page_with_session():
        context = browser.new_context(service_workers="block")
        context.add_cookies([dict(name="sessionid", value=settings["SESSION_ID"],
                                  url=origin, httpOnly=True)])
        context.route("**/*", lambda route: route.continue_()
                      if route.request.url.startswith(origin + "/") else route.abort())
        page = context.new_page()
        page.on("response", capture)
        page.set_default_timeout(8000)
        return page

    def match(method):
        return lambda r: r.url == endpoint and r.request.method == method

    before = quantity()
    sentinel = quantity(other)
    require(sentinel not in (before, before + 1))

    def verify_other_account():
        if quantity(other) != sentinel:
            raise OwnershipMismatch()
        context = browser.new_context()
        context.add_cookies([dict(name="sessionid", value=settings["OTHER_SESSION_ID"],
                                  url=origin, httpOnly=True)])
        result = context.request.get(endpoint, max_redirects=0, timeout=5000)
        if not result.ok or result.json()["quantity"] != sentinel:
            raise OwnershipMismatch()
        context.close()

    verify_other_account()
    anonymous = browser.new_context()
    denied = anonymous.request.post(endpoint, data={}, max_redirects=0, timeout=5000)
    require(denied.status in (401, 403) and quantity() == before)
    anonymous.close()
    require(quantity(other) == sentinel)
    page = page_with_session()
    require(page.goto(origin + case["page"]).ok)
    with page.expect_response(match("POST")) as response:
        page.get_by_test_id(case["button"]).click()
    require(response.value.ok and response.value.json()["quantity"] == before + 1)
    verify_other_account()
    if quantity() != before + 1:
        raise PersistenceMismatch()
    require(scripts)
    first_scripts = set(scripts)
    page.context.close()
    scripts.clear()
    fresh = page_with_session()
    with fresh.expect_response(match("GET")) as read:
        require(fresh.goto(origin + case["page"]).ok)
    require(read.value.ok and read.value.json()["quantity"] == before + 1)
    from playwright.sync_api import expect
    expect(fresh.get_by_test_id(case["display"])).to_have_text(str(before + 1))
    require(scripts)
    fresh.context.close()
    require(quantity() == before + 1)
    verify_other_account()
    return dict(id=case["id"], ownership=True, scripts=sorted(first_scripts.union(scripts)), denied=True, mutation=True, persisted=True, fresh=True)


def main():
    settings = config()
    raw = Path(".asef/editor/artifacts/architecture.json").read_bytes()
    state = json.loads(Path(".asef/editor/workflow.json").read_bytes())
    require(state["currentStage"] == 5)
    require(hashlib.sha256(raw).hexdigest() == state["stages"][2]["artifacts"]["architecture.json"])
    cases = json.loads(raw)["journeys"]
    require(0 < len(cases) <= 32)
    with psycopg.connect(host="127.0.0.1", port=int(settings["DB_PORT"]),
                         dbname="asef_test", user="asef_reader", password=settings["DB_PASSWORD"],
                         connect_timeout=5, autocommit=True,
                         options="-c default_transaction_read_only=on -c statement_timeout=5000") as db:
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(executable_path="/usr/bin/chromium" if Path("/usr/bin/chromium").is_file() else None)
            results = [observe(browser, db, settings, case) for case in cases]
            browser.close()
    print(json.dumps(dict(schemaVersion=1, contractDigest=hashlib.sha256(raw).hexdigest(),
                          generated_at=datetime.now(timezone.utc).isoformat(), results=results)))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        sys.exit("Local persistence check failed: " + type(error).__name__)
