"""Disposable integration fixture for the editor observer."""
import os
import secrets
import socket
from pathlib import Path
from socketserver import ThreadingMixIn
from wsgiref.simple_server import WSGIServer, make_server

import django
from django.conf import settings

web = os.getenv("ASEF_FIXTURE_WEB") == "1"
provision = os.getenv("ASEF_PROVISION") == "1"
private = Path("/run/secrets") if web else Path(".data/graph/private")
flags = Path(".data") if web else Path(".data/flags")
bind_address = socket.gethostbyname(socket.gethostname()) if web else "127.0.0.1"
settings.configure(
    SECRET_KEY=(private / "signing").read_text() if web or provision else secrets.token_hex(32), ROOT_URLCONF=__name__, ALLOWED_HOSTS=["127.0.0.1", bind_address],
    INSTALLED_APPS=["django.contrib.auth", "django.contrib.contenttypes", "django.contrib.sessions", "rest_framework"],
    MIDDLEWARE=["django.contrib.sessions.middleware.SessionMiddleware", "django.contrib.auth.middleware.AuthenticationMiddleware"],
    DATABASES={"default": dict(ENGINE="django.db.backends.postgresql", NAME="asef_test",
                               USER="asef_web" if web else "postgres", HOST="db" if web else "127.0.0.1",
                               PORT=5432 if web else os.environ["DB_PORT"],
                               PASSWORD=(private / ("application" if web else "admin")).read_text()
                               if web or provision else os.environ["POSTGRES_PASSWORD"])},
)
django.setup()

from django.contrib.auth.models import User
from django.core.management import call_command
from django.core.wsgi import get_wsgi_application
from django.db import connection, transaction
from django.http import HttpResponse
from django.test import Client
from django.urls import path
from django.views.decorators.csrf import ensure_csrf_cookie
from rest_framework.decorators import api_view, permission_classes
from rest_framework.permissions import IsAuthenticated
from rest_framework.response import Response


@ensure_csrf_cookie
def home(request):
    mode = 'local' if (flags / 'ui-only').exists() else 'server'
    return HttpResponse(f'<!doctype html><html lang="en"><title>Cart</title><main id="app" data-mode="{mode}"></main><script src="/app.js"></script></html>')


@api_view(["GET", "POST"])
@permission_classes([IsAuthenticated])
def cart(request):
    with connection.cursor() as cursor:
        cursor.execute("SELECT quantity FROM cart WHERE owner_id=%s", [request.user.pk])
        count = cursor.fetchone()[0]
        if (flags / "write-on-load").exists():
            if request.method == "GET" and count == 0:
                cursor.execute("UPDATE cart SET quantity=1 WHERE owner_id=%s", [request.user.pk])
            # Return the old value on load and the already committed value on POST.
        elif request.method == "POST":
            count += 1
            if (flags / "wrong-owner").exists():
                cursor.execute("UPDATE cart SET quantity=quantity+1 WHERE owner_id<>%s", [request.user.pk])
            elif not (flags / "fake").exists():
                cursor.execute("UPDATE cart SET quantity=quantity+1 WHERE owner_id=%s RETURNING quantity",
                               [request.user.pk])
                count = cursor.fetchone()[0]
            if (flags / "boolean-count").exists():
                count = True
    return Response({"quantity": count})


@api_view(["GET", "POST"])
def book(request):
    if not request.user.is_authenticated or request.user.pk != user.pk:
        return Response({"code": "denied"}, status=403)
    with transaction.atomic(), connection.cursor() as cursor:
        cursor.execute("SELECT state FROM booking WHERE owner_id=%s FOR UPDATE", [request.user.pk])
        state = cursor.fetchone()[0]
        if request.method == "POST":
            if state != "open" or request.data.get("action") != "reserve":
                return Response({"code": "conflict"}, status=409)
            cursor.execute("UPDATE booking SET state='reserved' WHERE owner_id=%s", [request.user.pk])
            cursor.execute("UPDATE inventory SET stock=stock-1 WHERE product=7")
            if not (flags / "missing-receipt").exists():
                cursor.execute("INSERT INTO receipt VALUES (%s, 7)", [request.user.pk])
            state = "reserved"
            if (flags / "rollback").exists():
                transaction.set_rollback(True)
    return Response({"state": state})


urlpatterns = [path("booking/", home), path("api/book/", book), path("", home), path("api/cart/", cart),
               path("app.js", lambda request: HttpResponse(Path("dist/app.js").read_bytes(), content_type="text/javascript"))]

if web:
    class ConcurrentServer(ThreadingMixIn, WSGIServer):
        daemon_threads = True

    user = User.objects.get(username="buyer")
    with make_server(bind_address, 8080, get_wsgi_application(), server_class=ConcurrentServer) as server:
        server.serve_forever()
    raise SystemExit

call_command("migrate", verbosity=0)
user = User.objects.create_user("buyer")
client = Client()
client.force_login(user)
other = User.objects.create_user("other_buyer")
other_client = Client()
other_client.force_login(other)
reader = secrets.token_hex(24)
with connection.cursor() as cursor:
    cursor.execute("CREATE TABLE booking (owner_id integer PRIMARY KEY, state text NOT NULL)")
    cursor.execute("INSERT INTO booking VALUES (%s, 'open'), (%s, 'unavailable')", [user.pk, other.pk])
    cursor.execute("CREATE TABLE cart (owner_id integer PRIMARY KEY, quantity integer NOT NULL)")
    cursor.execute("INSERT INTO cart VALUES (%s, 0)", [user.pk])
    cursor.execute("INSERT INTO cart VALUES (%s, 91)", [other.pk])
    cursor.execute("CREATE TABLE inventory (product integer PRIMARY KEY, stock integer CHECK(stock>=0))")
    cursor.execute("INSERT INTO inventory VALUES (7,1)")
    cursor.execute("CREATE TABLE receipt (owner_id integer, product integer)")
    if provision:
        cursor.execute("CREATE ROLE asef_web LOGIN PASSWORD '" + (private / "application").read_text() + "'")
        cursor.execute("GRANT SELECT, UPDATE ON inventory TO asef_web")
        cursor.execute("GRANT INSERT ON receipt TO asef_web")
        cursor.execute("GRANT SELECT ON auth_user, django_session TO asef_web")
        cursor.execute("GRANT SELECT, UPDATE ON cart, booking TO asef_web")
    cursor.execute("CREATE ROLE asef_reader LOGIN PASSWORD '" + reader + "'")
    cursor.execute("GRANT SELECT (app, name, applied) ON django_migrations TO asef_reader")
    cursor.execute("GRANT SELECT ON cart, booking, inventory, receipt TO asef_reader")

with make_server("127.0.0.1", 0, get_wsgi_application()) as server:
    with open(".env.asef-test", "x", opener=lambda name, flags: os.open(name, flags, 0o600)) as config:
        config.write(f"HTTP_PORT={server.server_port}\nDB_PORT={os.environ['DB_PORT']}\n"
                     f"OTHER_OWNER_ID={other.pk}\nOTHER_SESSION_ID={other_client.cookies['sessionid'].value}\n"
                     f"OWNER_ID={user.pk}\nSESSION_ID={client.cookies['sessionid'].value}\nDB_PASSWORD={reader}\n")
    if not provision:
        server.serve_forever()
