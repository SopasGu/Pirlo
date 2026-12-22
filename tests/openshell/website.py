"""A synthetic website with accounts, for the web login lab. Every account and password is made up.

It signs people in as real sites do: a plain form, a page that sends JSON, an address first and the
password on the next page, and a form that posts to the site's separate sign-in host. It keeps a ledger of every request that reaches it and
whether the real password was in it, so the lab proves what arrived rather than what code printed.
"""
import html
import json
import secrets
import ssl
import threading
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

STYLE = "<style>body{font:16px sans-serif;max-width:640px;margin:40px auto}label,input{display:block;margin:8px 0}</style>"


def page(title, body):
    return f"<!doctype html><html><head><title>{title}</title>{STYLE}</head><body><h1>{title}</h1>{body}</body></html>"


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def reply(self, status, body="", kind="text/html; charset=utf-8", headers=()):
        data = body.encode()
        self.send_response(status)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(data)))
        for name, value in headers:
            self.send_header(name, value)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    def user(self):
        cookie = SimpleCookie(self.headers.get("Cookie", ""))
        return self.server.sessions.get(cookie["shop_session"].value) if "shop_session" in cookie else None

    def record(self, body=""):
        site = self.server
        # What the site would read: form values decoded, JSON values unescaped.
        values = [v for each in parse_qs(body).values() for v in each]
        try:
            values += [str(v) for v in json.loads(body).values()]
        except (ValueError, AttributeError):
            pass
        everything = values + [body, self.path, str(self.headers)]
        site.ledger.append(dict(method=self.command, path=urlsplit(self.path).path, user=self.user(),
                                password=any(site.password in v for v in everything),
                                placeholder=any("openshell:resolve" in v or "openshell%3Aresolve" in v for v in everything)))

    def signed_in(self, where="/orders"):
        token = secrets.token_hex(16)
        self.server.sessions[token] = self.server.account
        return ("Set-Cookie", f"shop_session={token}; Path=/; HttpOnly; Secure; SameSite=Lax"), ("Location", self.server.home + where)

    def do_GET(self):
        self.record()
        path = urlsplit(self.path).path
        user = self.user()
        form = "<form method=post action=/login>{0}<button>Sign in</button></form>"
        name = "<label for=u>Email</label><input id=u name=user type=email autocomplete=username required>"
        word = "<label for=p>Password</label><input id=p name=pass type=password autocomplete=current-password maxlength=32 required>"
        if path == "/login":
            return self.reply(200, page("Sign in", form.format(name + word)))
        if path == "/login-elsewhere":
            return self.reply(200, page("Sign in", f"<form method=post action='{self.server.other}/login'>{name}{word}<button>Sign in</button></form>"))
        if path == "/login-json":
            return self.reply(200, page("Sign in", f"<form id=f>{name}{word}<button type=submit>Log in</button></form><p id=e></p>"
                "<script>f.onsubmit=async e=>{e.preventDefault();const r=await fetch('/api/login',{method:'POST',"
                "headers:{'Content-Type':'application/json'},body:JSON.stringify({user:u.value,pass:p.value})});"
                "if(r.ok)location='/orders';else document.querySelector('#e').textContent='Wrong password'}</script>"))
        if path == "/login-steps":
            return self.reply(200, page("Sign in", f"<form method=post action=/login-steps>{name}<button>Next</button></form>"))
        if path == "/login-code":
            return self.reply(200, page("Sign in", f"<form method=post action=/login-code>{name}{word}<button>Sign in</button></form>"))
        if not user:
            return self.reply(302, headers=[("Location", "/login")])
        if path in ("/", "/orders"):
            rows = "".join(f"<li class=order>{o['id']}: {o['item']}, {o['state']}</li>" for o in self.server.orders)
            return self.reply(200, page("Your orders", f"<p>Signed in as {html.escape(user)}</p><ul>{rows}</ul>"
                "<img src=https://images.example.test/kettle.png alt=''>"
                "<form method=post action=/orders/1042/cancel><button>Cancel order 1042</button></form>"))
        self.reply(404, page("Not found", ""))

    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0)).decode()
        self.record(body)
        site, path = self.server, urlsplit(self.path).path
        if path == "/api/login":
            try:
                data = json.loads(body)
            except ValueError:
                return self.reply(400, "{}", "application/json")
            if (data.get("user"), data.get("pass")) != (site.account, site.password):
                return self.reply(401, "{}", "application/json")
            return self.reply(200, "{}", "application/json", [self.signed_in()[0]])
        data = {k: v[0] for k, v in parse_qs(body).items()}
        if path == "/login-steps" and "pass" not in data:
            who = html.escape(data.get("user", ""))
            return self.reply(200, page("Welcome", f"<form method=post action=/login><input type=hidden name=user value='{who}'>"
                "<label for=p>Password</label><input id=p name=pass type=password><button>Sign in</button></form>"))
        if path in ("/login", "/login-code"):
            if (data.get("user"), data.get("pass")) != (site.account, site.password):
                # Like many sites, it shows what was typed as the name again. A password there would come back.
                who = html.escape(data.get("user", ""))
                return self.reply(200, page("Sign in", f"<p>That did not match.</p><form method=post action=/login>"
                    f"<input name=user value='{who}'><input name=pass type=password><button>Sign in</button></form>"))
            if path == "/login-code":
                return self.reply(200, page("One more step", "<form method=post action=/code><label for=c>Enter the 6-digit code</label>"
                    "<input id=c name=code inputmode=numeric autocomplete=one-time-code><button>Verify</button></form>"))
            return self.reply(303, headers=self.signed_in())
        if not self.user():
            return self.reply(302, headers=[("Location", "/login")])
        if path == "/orders/1042/cancel":
            site.orders[0]["state"] = "cancelled"
            return self.reply(303, headers=[("Location", "/orders")])
        self.reply(404, page("Not found", ""))


def serve(port, password, cert=None, key=None, account="reader@example.test", host="0.0.0.0", home=""):
    site = ThreadingHTTPServer((host, port), Handler)
    site.account, site.password = account, password
    site.sessions, site.ledger = {}, []
    # Where people land after signing in, and the site's separate sign-in host, when it has one.
    site.home, site.other = home, ""
    site.orders = [dict(id="1042", item="Blue kettle", state="on its way"), dict(id="1038", item="Desk lamp", state="delivered")]
    if cert:
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(cert, key)
        site.socket = context.wrap_socket(site.socket, server_side=True)
    threading.Thread(target=site.serve_forever, daemon=True).start()
    return site
