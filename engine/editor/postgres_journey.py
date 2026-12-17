"""Disposable local or supervisor-authorized HTTPS fixture only. Never emit fixture values or browser logs."""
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


class QuantityMismatch(Exception):
    pass


def matches_quantity(value, expected):
    # Python considers True equal to 1 and False equal to 0.
    return type(value) is int and value == expected


def observe(browser, db, settings, case):
    origin = settings["origin"]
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
        value = rows[0][0] if rows else 0
        require(type(value) is int and value >= 0)
        return value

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
        if not result.ok or not matches_quantity(result.json()["quantity"], sentinel):
            raise OwnershipMismatch()
        context.close()

    verify_other_account()
    anonymous = browser.new_context()
    denied = anonymous.request.post(endpoint, data={}, max_redirects=0, timeout=5000)
    require(denied.status in (401, 403) and quantity() == before)
    anonymous.close()
    require(quantity(other) == sentinel)
    from playwright.sync_api import expect
    page = page_with_session()
    require(page.goto(origin + case["page"]).ok)
    expect(page.get_by_test_id(case["display"])).to_have_text(str(before))
    expect(page.get_by_test_id(case["button"])).to_be_enabled()
    verify_other_account()
    if quantity() != before:
        raise PersistenceMismatch()
    with page.expect_response(match("POST")) as response:
        page.get_by_test_id(case["button"]).click()
    if not response.value.ok or not matches_quantity(response.value.json()["quantity"], before + 1):
        raise QuantityMismatch()
    verify_other_account()
    if quantity() != before + 1:
        raise PersistenceMismatch()
    expect(page.get_by_test_id(case["display"])).to_have_text(str(before + 1))
    require(scripts)
    first_scripts = set(scripts)
    page.context.close()
    scripts.clear()
    fresh = page_with_session()
    with fresh.expect_response(match("GET")) as read:
        require(fresh.goto(origin + case["page"]).ok)
    require(read.value.ok and matches_quantity(read.value.json()["quantity"], before + 1))
    expect(fresh.get_by_test_id(case["display"])).to_have_text(str(before + 1))
    require(scripts)
    fresh.context.close()
    require(quantity() == before + 1)
    verify_other_account()
    return dict(id=case["id"], ownership=True, scripts=sorted(first_scripts.union(scripts)), denied=True, mutation=True, persisted=True, fresh=True)


class TransitionMismatch(Exception):
    pass


class RelatedRowsMismatch(Exception):
    pass


def check_related(db, case, index):
    # Whole projections of small, isolated fixture tables. Compare multisets
    # without conflating SQL booleans with integers or dropping duplicate rows.
    for item in case.get("relatedTables", []):
        expected = item["states"][index]
        query = sql.SQL("SELECT {} FROM public.{} LIMIT 33").format(
            sql.SQL(", ").join(map(sql.Identifier, item["columns"])), sql.Identifier(item["table"]))
        rows = db.execute(query).fetchall()
        if sorted(map(json.dumps, rows)) != sorted(map(json.dumps, expected)):
            raise RelatedRowsMismatch()


def transition(browser, db, settings, case):
    """Assert the targeted row and the other account after every API operation."""
    origin = settings["origin"]
    owner, other = int(settings["OWNER_ID"]), int(settings["OTHER_OWNER_ID"])
    require(owner != other and settings["SESSION_ID"] != settings["OTHER_SESSION_ID"])
    query = sql.SQL("SELECT {} FROM public.{} WHERE {} = %s").format(
        *(sql.Identifier(case[key]) for key in ("column", "table", "owner"))
    )

    def read(account):
        rows = db.execute(query, (account,)).fetchmany(2)
        require(len(rows) == 1)
        return rows[0][0]

    sentinel = read(other)

    def check(value, index):
        with db.transaction():
            db.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
            check_primary(value)
            check_related(db, case, index)

    def check_primary(value):
        if read(other) != sentinel:
            raise OwnershipMismatch()
        actual = read(owner)
        if type(actual) is not type(value) or actual != value:
            raise TransitionMismatch()

    def session(actor):
        context = browser.new_context(service_workers="block")
        if actor != "anonymous":
            key = "SESSION_ID" if actor == "owner" else "OTHER_SESSION_ID"
            context.add_cookies([dict(name="sessionid", value=settings[key], url=origin, httpOnly=True)])
        return context

    passed = []
    for index, step in enumerate(case["steps"]):
        check(step["before"], index)
        context = session(step["actor"])
        page_url = origin + case["page"]
        require(context.request.get(page_url, max_redirects=0, timeout=5000).ok)
        csrf = next((c["value"] for c in context.cookies() if c["name"] == "csrftoken"), "")
        check(step["before"], index)
        result = context.request.fetch(origin + step["api"], method=step["method"],
                                       headers={"X-CSRFToken": csrf, "Origin": origin}, max_redirects=0, timeout=5000,
                                       data=None if step["method"] == "GET" else step["body"])
        require(result.status == step["status"])
        actual = result.json()[step["field"]]
        require(type(actual) is type(step["equals"]) and actual == step["equals"])
        check(step["after"], index + 1)
        context.close()
        passed.append(dict(id=step["id"], status="passed"))

    # A clean browser must render the committed value from the reviewed read API.
    from playwright.sync_api import expect
    context = session("owner")
    scripts = []

    def capture(response):
        if response.request.resource_type == "script" and response.ok:
            require(len(scripts) < 128)
            scripts.append(hashlib.sha256(response.body()).hexdigest())

    context.route("**/*", lambda route: route.continue_()
                  if route.request.url.startswith(origin + "/") else route.abort())
    page = context.new_page()
    page.on("response", capture)
    page.set_default_timeout(8000)
    last = case["steps"][-1]
    with page.expect_response(lambda r: r.url == origin + last["api"] and r.request.method == "GET") as readback:
        require(page.goto(page_url).ok)
    require(readback.value.status == 200)
    value = readback.value.json()[last["field"]]
    require(type(value) is type(last["after"]) and value == last["after"])
    expect(page.get_by_test_id(case["display"])).to_have_text(str(value).lower() if isinstance(value, bool) else str(value))
    require(scripts)
    context.close()
    check(last["after"], -1)
    return dict(id=case["id"], steps=passed, scripts=sorted(set(scripts)))


def runtime(playwright, db, settings, cases, raw):
    """Cross-check fresh authenticated reads against committed rows, without writes."""
    migrations = ["auth.0001_initial", "sessions.0001_initial"]
    for migration in migrations:
        rows = db.execute("SELECT applied FROM public.django_migrations WHERE app=%s AND name=%s",
                          migration.split(".")).fetchmany(2)
        require(len(rows) == 1 and rows[0][0] is not None)
    origin = settings["origin"]
    results = []
    for case in cases:
        last = case["steps"][-1] if "steps" in case else case
        url = origin + last["api"]
        query = sql.SQL("SELECT {} FROM public.{} WHERE {} = %s").format(
            sql.Identifier(case.get("column", "quantity")), sql.Identifier(case["table"]),
            sql.Identifier(case["owner"]))
        rows = db.execute(query, (int(settings["OWNER_ID"]),)).fetchmany(2)
        require(len(rows) == 1)
        client = playwright.request.new_context()
        denied = client.get(url, timeout=5000, max_redirects=0)
        require(denied.status in (401, 403))
        result = client.get(url, headers={"Cookie": "sessionid=" + settings["SESSION_ID"]},
                            timeout=5000, max_redirects=0)
        require(result.status == 200)
        actual = result.json()[last.get("field", "quantity")]
        require(type(actual) is type(rows[0][0]) and actual == rows[0][0])
        client.dispose()
        check_related(db, case, -1)
        results.append(dict(id=case["id"], status=result.status, denied=denied.status, matches=True))
    return dict(schemaVersion=1, contractDigest=hashlib.sha256(raw).hexdigest(),
                          migrations=migrations, generated_at=datetime.now(timezone.utc).isoformat(), results=results)


def editor_input():
    raw = Path(".asef/editor/artifacts/architecture.json").read_bytes()
    state = json.loads(Path(".asef/editor/workflow.json").read_bytes())
    require(state["currentStage"] == 5)
    require(hashlib.sha256(raw).hexdigest() == state["stages"][2]["artifacts"]["architecture.json"])
    cases = json.loads(raw)["journeys"]
    binding = dict(schemaVersion=1)
    if any("steps" in case for case in cases):
        policy = state["acceptancePolicy"]
        reviewed = Path(policy["path"]).read_bytes()
        digest = hashlib.sha256(reviewed).hexdigest()
        require(digest == policy["sha256"] == state["stages"][2]["architecture"]["reviewerDigest"])
        contract = json.loads(reviewed)
        require(contract["schemaVersion"] == 2 and contract["journeys"] == cases)
        cases = contract["journeys"]
        binding = dict(schemaVersion=2, reviewerDigest=digest)
    return raw, cases, binding


def main():
    settings = config()
    external = sys.argv[1:2] == ["--reviewed"] and len(sys.argv) in (2, 3)
    if external and len(sys.argv) == 3:
        from urllib.parse import urlsplit
        target = urlsplit(sys.argv[2])
        require(target.scheme == "https" and target.hostname and not target.username
                and sys.argv[2] == "https://" + target.netloc)
        settings["origin"] = sys.argv[2]
    else:
        settings["origin"] = "http://127.0.0.1:" + str(int(settings["HTTP_PORT"]))
    if external:
        raw = sys.stdin.buffer.read(131073)
        require(0 < len(raw) <= 131072)
        cases = json.loads(raw)["journeys"]
        binding = dict(schemaVersion=2, reviewerDigest=hashlib.sha256(raw).hexdigest())
    else:
        raw, cases, binding = editor_input()
    require(0 < len(cases) <= 32)
    with psycopg.connect(host="127.0.0.1", port=int(settings["DB_PORT"]),
                         dbname="asef_test", user="asef_reader", password=settings["DB_PASSWORD"],
                         connect_timeout=5, autocommit=True,
                         options="-c default_transaction_read_only=on -c statement_timeout=5000") as db:
        with sync_playwright() as playwright:
            if sys.argv[1:] == ["--runtime"]:
                print(json.dumps(runtime(playwright, db, settings, cases, raw)))
                return
            require(external or not sys.argv[1:])
            browser = playwright.chromium.launch(executable_path="/usr/bin/chromium" if Path("/usr/bin/chromium").is_file() else None)
            results = [(transition if "steps" in case else observe)(browser, db, settings, case)
                       for case in cases]
            browser.close()
            report = dict(**binding, contractDigest=hashlib.sha256(raw).hexdigest(),
                          generated_at=datetime.now(timezone.utc).isoformat(), results=results)
            if external:
                report = dict(journey=report, runtime=runtime(playwright, db, settings, cases, raw))
    print(json.dumps(report))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        sys.exit("Local persistence check failed: " + type(error).__name__)
