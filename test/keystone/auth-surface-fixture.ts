// Sign-in fixture sites for the auth-surface keystone. One loopback HTTP server
// answers for two sites, told apart by the Host header: `app.test` (the site the
// agent works on) and `idp.test` (an identity provider). Chromium maps both
// names to 127.0.0.1 with --host-resolver-rules, so the two are different
// sites to the browser and to the detection rules.

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export const APP_HOST = "app.test";
export const IDP_HOST = "idp.test";

export interface SignInFixture {
  port: number;
  app: (path: string) => string;
  idp: (path: string) => string;
  close: () => Promise<void>;
}

const page = (title: string, body: string): string =>
  `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`;

const passwordForm = (action: string, extra = ""): string =>
  `<form method="post" action="${action}">
     <input name="user" autocomplete="username">
     <input id="pw" name="pw" type="password">
     <button id="submit">Sign in</button>${extra}
   </form>`;

const HOME = page(
  "Home",
  `<h1>Welcome back</h1><input type="search" name="q" aria-label="Search">
   <input type="email" name="newsletter" placeholder="Newsletter">`,
);

const SPA = (pushPath: string | null): string =>
  page(
    "SPA",
    `<div id="root"></div><script>
      const root = document.getElementById("root");
      root.innerHTML = '<form id="f"><input id="pw" type="password"><button id="submit">Sign in</button></form>';
      document.getElementById("f").addEventListener("submit", async (e) => {
        e.preventDefault();
        await fetch("/api/session", { method: "POST" });
        root.innerHTML = "<h1>Dashboard</h1>";
        ${pushPath ? `history.pushState({}, "", ${JSON.stringify(pushPath)});` : ""}
      });
    </script>`,
  );

/** Static probe cases: page-side function behaviour on one document each. */
const PROBES: Record<string, string> = {
  "hidden-password": `<input type="password" style="display:none"><input type="password" hidden>`,
  honeypot: `<input type="password" style="position:absolute;left:-9999px;top:0">`,
  transparent: `<input type="password" style="opacity:0">`,
  "shadow-password": `<div id="host"></div><script>
      document.getElementById("host").attachShadow({ mode: "open" }).innerHTML = '<input type="password">';
    </script>`,
  "iframe-password": `<iframe src="/probe-frame"></iframe>`,
  "otp-autocomplete": `<input autocomplete="one-time-code" inputmode="numeric">`,
  "otp-named": `<input name="totp" type="text">`,
  "otp-cells": Array.from({ length: 6 }, () => `<input maxlength="1" inputmode="numeric">`).join(
    "",
  ),
  "postal-code": `<input name="zip" inputmode="numeric" maxlength="5"><input name="qty" type="number">`,
  "plain-form": `<input type="search"><input type="email" name="newsletter"><textarea></textarea>`,
  identifier: `<input type="email" autocomplete="username">`,
  // A checkout: card security codes are short numeric codes, not sign-in.
  "card-form": `<input autocomplete="cc-number" inputmode="numeric">
    <input name="security_code" autocomplete="cc-csc" inputmode="numeric" maxlength="4">
    <input name="card-code" inputmode="numeric" maxlength="4">
    <input id="securityCode" aria-label="Security code" inputmode="numeric" maxlength="3">
    <input name="cvv" type="tel" maxlength="4">`,
  // Past the probe's node bound, with a password field after it: the walk
  // cannot see it, so the probe reports unknown, never "no surface".
  "huge-password": `${"<i></i>".repeat(21_000)}<input type="password">`,
  // The page hides its fields from its own DOM methods. The probe runs in an
  // isolated world, which has its own copies of those methods.
  "patched-dom": `<input type="password"><script>
      Document.prototype.querySelectorAll = function () { return []; };
      Element.prototype.getClientRects = function () { return []; };
    </script>`,
};

const CHALLENGE_SCRIPT = "/cdn-cgi/challenge-platform/h/b/scripts/jsch/v1";
const CHALLENGE = page(
  "Just a moment...",
  `<script src="${CHALLENGE_SCRIPT}"></script>
   <p>Checking your browser before accessing app.test.</p>
   <button id="verify" onclick="location.href='/home'">Verify</button>`,
);

type Route = (req: IncomingMessage, res: ServerResponse, f: SignInFixture) => void;

const html = (res: ServerResponse, body: string, status = 200, headers = {}): void => {
  res.writeHead(status, { "content-type": "text/html; charset=utf-8", ...headers });
  res.end(body);
};
const redirect = (res: ServerResponse, to: string): void => {
  res.writeHead(302, { location: to, "set-cookie": "sid=fixture; Path=/" });
  res.end();
};
const form = (title: string, action: string, fields: string, button: string): string =>
  page(title, `<form method="post" action="${action}">${fields}${button}</form>`);

const APP_ROUTES: Record<string, Route> = {
  "GET /login": (_q, r) => html(r, page("Sign in", passwordForm("/login"))),
  "POST /login": (_q, r) => redirect(r, "/home"),
  "GET /home": (_q, r) => html(r, HOME),
  "GET /huge-login": (_q, r) => html(r, page("Sign in", passwordForm("/huge-login"))),
  "POST /huge-login": (_q, r) => redirect(r, "/huge-home"),
  "GET /huge-home": (_q, r) => html(r, page("Home", `${"<i></i>".repeat(21_000)}<h1>Hi</h1>`)),
  "GET /two/email": (_q, r) =>
    html(
      r,
      form(
        "Email",
        "/two/email",
        `<input id="email" type="email" autocomplete="username">`,
        `<button id="next">Next</button>`,
      ),
    ),
  "POST /two/email": (_q, r) => redirect(r, "/two/password"),
  "GET /two/password": (_q, r) =>
    html(
      r,
      form(
        "Password",
        "/two/password",
        `<input id="pw" type="password">`,
        `<button id="submit">Sign in</button>`,
      ),
    ),
  "POST /two/password": (_q, r) => redirect(r, "/home"),
  "GET /mfa-login": (_q, r) => html(r, page("Sign in", passwordForm("/mfa-login"))),
  "POST /mfa-login": (_q, r) => redirect(r, "/mfa"),
  "GET /mfa": (_q, r) =>
    html(
      r,
      form(
        "Two-factor",
        "/mfa",
        `<label>Code <input id="code" name="code" autocomplete="one-time-code" inputmode="numeric" maxlength="6"></label>`,
        `<button id="verify">Verify</button>`,
      ),
    ),
  "POST /mfa": (_q, r) => redirect(r, "/home"),
  "GET /oauth-login": (_q, r, f) =>
    html(
      r,
      page(
        "Sign in",
        passwordForm("/login", `<a id="idp" href="${f.idp("/authorize")}">Sign in with IdP</a>`),
      ),
    ),
  "GET /callback": (_q, r) => redirect(r, "/home"),
  "GET /spa": (_q, r) => html(r, SPA("/spa/dashboard")),
  "GET /spa-same": (_q, r) => html(r, SPA(null)),
  "POST /api/session": (_q, r) => {
    r.writeHead(204, { "set-cookie": "sid=spa; Path=/" });
    r.end();
  },
  "GET /popup-start": (_q, r, f) =>
    html(
      r,
      page(
        "Sign in",
        `<button id="sso" onclick="window.open('${f.idp("/popup-login")}', 'sso', 'width=480,height=600')">Sign in with SSO</button>
         <script>addEventListener("message", (e) => { if (e.data === "signed-in") location.href = "/home"; });</script>`,
      ),
    ),
  "GET /challenge": (_q, r) => html(r, CHALLENGE, 403, { "cf-mitigated": "challenge" }),
  [`GET ${CHALLENGE_SCRIPT}`]: (_q, r) => {
    r.writeHead(200, { "content-type": "text/javascript" });
    r.end("");
  },
  "GET /probe-frame": (_q, r) => html(r, page("frame", `<input type="password">`)),
};

const IDP_ROUTES: Record<string, Route> = {
  "GET /authorize": (_q, r) => redirect(r, "/login"),
  "GET /login": (_q, r) => html(r, page("IdP sign in", passwordForm("/login"))),
  "POST /login": (_q, r) => redirect(r, "/consent"),
  "GET /consent": (_q, r) =>
    html(
      r,
      form(
        "Allow access",
        "/approve",
        `<p>app.test wants to read your profile.</p>`,
        `<button id="allow">Allow</button>`,
      ),
    ),
  "POST /approve": (_q, r, f) => redirect(r, f.app("/callback?code=never-in-a-result")),
  "GET /popup-login": (_q, r) => html(r, page("IdP sign in", passwordForm("/popup-login"))),
  "POST /popup-login": (_q, r) => redirect(r, "/popup-done"),
  "GET /popup-done": (_q, r) =>
    html(
      r,
      page("Done", `<script>window.opener.postMessage("signed-in", "*"); window.close();</script>`),
    ),
};

export async function startSignInFixture(): Promise<SignInFixture> {
  const fixture = {} as SignInFixture;
  const server = createServer((req, res) => {
    req.resume();
    const path = (req.url ?? "/").split("?")[0]!;
    const host = (req.headers.host ?? "").split(":")[0];
    if (host === APP_HOST && path.startsWith("/probe/")) {
      const body = PROBES[path.slice("/probe/".length)];
      if (body) return html(res, page("probe", body));
    }
    const route = (host === IDP_HOST ? IDP_ROUTES : APP_ROUTES)[`${req.method} ${path}`];
    if (route) return route(req, res, fixture);
    html(res, page("Not found", "<p>not found</p>"), 404);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  fixture.port = port;
  fixture.app = (path) => `http://${APP_HOST}:${port}${path}`;
  fixture.idp = (path) => `http://${IDP_HOST}:${port}${path}`;
  fixture.close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return fixture;
}
