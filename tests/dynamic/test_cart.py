from pathlib import Path
from urllib.request import Request, urlopen
from urllib.error import HTTPError
import json
import pytest


def test_cart_access():
    config = dict(line.split("=", 1) for line in Path(".env.asef-test").read_text().splitlines())
    url = "http://127.0.0.1:" + config["HTTP_PORT"] + "/api/cart/"
    with pytest.raises(HTTPError) as error:
        urlopen(url, timeout=5)
    assert error.value.code in (401, 403)
    request = Request(url, headers={"Cookie": "sessionid=" + config["SESSION_ID"]})
    with urlopen(request, timeout=5) as response:
        assert json.load(response)["quantity"] == 1


def test_booking_access():
    config = dict(line.split("=", 1) for line in Path(".env.asef-test").read_text().splitlines())
    url = "http://127.0.0.1:" + config["HTTP_PORT"] + "/api/book/"
    request = Request(url, headers={"Cookie": "sessionid=" + config["OTHER_SESSION_ID"]})
    with pytest.raises(HTTPError) as error:
        urlopen(request, timeout=5)
    assert error.value.code == 403
