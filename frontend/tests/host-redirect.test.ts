/** localhost vs 127.0.0.1 (owner decision, sign-in): loopback aliases are sent to ADG_WEB_URL's address; nothing else is. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { NextRequest } from "next/server";

import { canonicalRedirect, proxy } from "@/proxy";

const APP = "http://localhost:3300";
const go = (url: string, method = "GET", app = APP) => canonicalRedirect(new URL(url), method, app)?.toString() ?? null;

describe("canonicalRedirect", () => {
  it("sends 127.0.0.1 to the configured localhost origin, keeping path and query", () => {
    expect(go("http://127.0.0.1:3300/identities/users?x=1#ignored")).toBe("http://localhost:3300/identities/users?x=1");
    expect(go("http://127.0.0.1:3300/")).toBe("http://localhost:3300/");
  });

  it("sends localhost to a configured 127.0.0.1 origin (the setting wins, whichever alias it is)", () => {
    expect(go("http://localhost:3300/risks", "GET", "http://127.0.0.1:3300")).toBe("http://127.0.0.1:3300/risks");
  });

  it("does nothing on the configured address", () => {
    expect(go("http://localhost:3300/risks")).toBeNull();
  });

  it("never redirects a writing request: the origin check refuses it, a redirect must not replay it", () => {
    expect(go("http://127.0.0.1:3300/api/auth/dev-login", "POST")).toBeNull();
  });

  it("never redirects a host that is not a loopback alias, so a hosted deployment's proxy cannot loop", () => {
    expect(go("http://web:3000/", "GET", "https://adg.example.org")).toBeNull();
    expect(go("http://127.0.0.1:3000/", "GET", "https://adg.example.org")).toBeNull();
    expect(go("http://evil.example/", "GET")).toBeNull();
  });
});

describe("proxy(): a loopback alias is answered with a page naming the configured address, whatever the path and Host", () => {
  const saved = process.env.ADG_WEB_URL;
  beforeEach(() => {
    process.env.ADG_WEB_URL = APP;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.ADG_WEB_URL;
    else process.env.ADG_WEB_URL = saved;
  });

  const ask = (path: string, host: string | null, method = "GET") =>
    proxy(new NextRequest(`http://localhost:3300${path}`, { method, ...(host === null ? {} : { headers: { host } }) }));
  const paths = ["//evil.example/x", "/\\evil.example/x", "//[::1]//evil.example/x", "/identities/users?x=1", "/%2F%2Fevil.example", "/%5Cevil.example", "/a%5Cb", "/%zz"];
  const hosts = ["evil.example", "127.0.0.1:3300", "[::1]:3300", "localhost:3300", "127.0.0.1:3100", "evil.example:3300"];

  it.each(paths.flatMap((path) => hosts.map((host) => [path, host] as const)))("path %s with Host %s", (path, host) => {
    const response = ask(path, host);
    // Never a Location (Next rewrites one on its own host and the browser loops); a page, or the request passes on.
    expect(response.headers.get("location")).toBeNull();
    expect([200, 421]).toContain(response.status);
  });

  it("M-1: an alias gets a 421 page with the absolute configured address, a link and a refresh, and no Location", async () => {
    const response = ask("/identities/users?x=1", "127.0.0.1:3300");
    expect(response.status).toBe(421);
    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.get("cache-control")).toBe("no-store");
    const html = await response.text();
    expect(html).toContain("Open ADG at");
    expect(html).toContain('<a href="http://localhost:3300/identities/users?x=1">');
    expect(html).toContain('content="0;url=http://localhost:3300/identities/users?x=1"');
  });

  it("M-1: the page text is escaped", async () => {
    const html = await ask("/a%22%3E%3Cscript%3E?q=%22%3E%3Cb%3E&r='", "127.0.0.1:3300").text();
    expect(html).not.toMatch(/<script|<b>|'/);
  });

  it("the configured address, the alias and a POST are left alone", () => {
    expect(ask("/risks", "localhost:3300").status).toBe(200);
    expect(ask("/risks", "127.0.0.1:3300", "POST").status).toBe(200);
  });

  it.each(["//evil.example/x", "///x", "//[::1]//evil.example/x", "/\\x", "/%2F%2Fx", "/%5Cx", "/a%5Cb", "/%zz"])(
    "M-2: the host-like path %s gets no page and no redirect, even from an alias",
    (path) => {
      const response = ask(path, "127.0.0.1:3300");
      expect(response.status).toBe(200);
      expect(response.headers.get("location")).toBeNull();
    },
  );

  it.each(["", "[", "127.0.0.1:99999", "127.0.0.1:3300, evil.example", "a b"])(
    "M-3: the malformed Host %j passes the request on and never throws",
    (host) => {
      expect(() => ask("/risks", host)).not.toThrow();
      expect(ask("/risks", host).status).toBe(200);
    },
  );

  it("M-3: with a non-loopback ADG_WEB_URL nothing happens, and Host is never read", () => {
    process.env.ADG_WEB_URL = "https://adg.example.org";
    const request = new NextRequest("http://localhost:3300/risks", { headers: { host: "127.0.0.1:3300" } });
    const get = vi.spyOn(request.headers, "get");
    expect(proxy(request).status).toBe(200);
    expect(get).not.toHaveBeenCalledWith("host");
    expect(ask("/risks", "[").status).toBe(200);
  });

  it("a malformed ADG_WEB_URL passes the request on here (the sign-in routes still refuse it)", () => {
    process.env.ADG_WEB_URL = "not a url";
    expect(ask("/risks", "127.0.0.1:3300").status).toBe(200);
  });
});
