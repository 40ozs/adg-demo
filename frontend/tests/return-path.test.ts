import { describe, expect, it } from "vitest";

import { returnCookie, safeReturnPath, RETURN_PATH_MAX } from "@/lib/auth/return-path";

const APP = "https://adg.example.com";
const back = (raw: string | null | undefined) => safeReturnPath(raw, APP);

describe("a path inside ADG is returned to, filters included", () => {
  it.each([
    "/",
    "/identities/users",
    "/identities/users#sort=-name&q=contractor",
    "/identities/users?sort=-name&q=contractor#page=2",
    "/resources/directory?key=%5C%5Cfs01%5Cfinance",
    "/resources/directory?key=%5C%5Cfs01%5Cfinance&tab=access#acl",
    "/identities/principal/principal%7CS-1-5-21-1-2-3-1104/access",
    "/risks/alerts/" + "a".repeat(64),
    "/search?q=100%25",
    "/search?q=100%",
    "/access/explain?principal=a&resource=http://x",
    "/changes/compare?before=1&after=2#row=%5Cx",
    "/a%20b",
    "/caf%C3%A9",
    "/Apixx",
  ])("%s", (raw) => {
    expect(back(raw)).toBe(raw);
  });
});

describe("anything else is the Overview", () => {
  it.each<[string, string | null | undefined]>([
    ["nothing", undefined],
    ["null", null],
    ["empty", ""],
    ["no leading slash", "identities/users"],
    ["a full address", "https://evil.example/x"],
    ["our own full address", "https://adg.example.com/x"],
    ["a scheme with no slashes", "javascript:alert(1)"],
    ["a protocol-relative address", "//evil.example/x"],
    ["three slashes", "///evil.example"],
    ["a backslash host", "/\\evil.example"],
    ["a backslash anywhere", "/a\\b"],
    ["a backslash in the query", "/a?x=\\\\fs01"],
    ["a double slash inside the path", "/a//b"],
    ["a double slash at a deeper level", "/a/b//c?x=1"],
    ["an encoded slash", "/a%2fb"],
    ["an encoded slash, upper case", "/a%2Fb"],
    ["an encoded slash as the host marker", "/%2f/evil.example"],
    ["an encoded backslash", "/a%5cb"],
    ["an encoded backslash host", "/%5Cevil.example"],
    ["a doubly encoded slash", "/a%252fb"],
    ["a triply encoded backslash", "/a%25255cb"],
    ["a dot segment", "/a/./b"],
    ["a parent segment", "/a/../b"],
    ["an encoded parent segment", "/a/%2e%2e/b"],
    ["a half-encoded parent segment", "/a/.%2e/b"],
    ["a doubly encoded parent segment", "/a/%252e%252e/b"],
    ["a trailing parent segment", "/a/.."],
    ["an encoded newline", "/a%0ab"],
    ["an encoded NUL", "/a%00b"],
    ["an encoded tab", "/a%09b"],
    ["an encoded DEL", "/a%7fb"],
    ["a raw newline", "/a\nb"],
    ["a raw carriage return in the fragment", "/a#x\ry"],
    ["a raw tab", "/a\tb"],
    ["a raw space", "/a b"],
    ["a no-break space", "/a\u00a0b"],
    ["a raw control character in the query", "/a?x=\u0001"],
    ["malformed percent encoding", "/a%zz"],
    ["a lone percent in the path", "/a%"],
    ["a truncated escape in the path", "/a%2"],
    ["more layers of encoding than an honest link has", "/" + "%25".repeat(8) + "2f"],
    ["the API", "/api/adg/identities"],
    ["the API, upper case", "/API/adg"],
    ["the API, encoded", "/%61pi/adg"],
    ["the API, doubly encoded", "/%2561pi/adg"],
    ["the API root", "/api"],
    ["sign-in", "/auth/anything"],
    ["the sign-in start", "/api/auth/oidc/start"],
    ["the login page", "/login?error=x"],
    ["health", "/health/ready"],
    ["the build output", "/_next/static/x.js"],
    ["too long", "/" + "a".repeat(RETURN_PATH_MAX)],
  ])("%s", (_name, raw) => {
    expect(back(raw)).toBe("/");
  });

  it("an address whose host is not ours, however it is spelled", () => {
    expect(safeReturnPath("/ok", "not a url")).toBe("/");
  });
});

describe("the cookie the header's Sign in link sets", () => {
  const at = (pathname: string, search = "", hash = "", protocol = "https:") => ({ pathname, search, hash, protocol });

  it("holds the path, query and fragment, encoded, for five minutes on the sign-in routes only", () => {
    const cookie = returnCookie(at("/resources/directory", "?key=%5C%5Cfs01", "#acl"));
    expect(cookie).toBe(
      `adg_oidc_return=${encodeURIComponent("/resources/directory?key=%5C%5Cfs01#acl")}; Path=/api/auth/oidc; Max-Age=300; SameSite=Lax; Secure`,
    );
    expect(decodeURIComponent(cookie.split(";")[0]!.split("=")[1]!)).toBe("/resources/directory?key=%5C%5Cfs01#acl");
  });

  it("is Secure only on https", () => {
    expect(returnCookie(at("/a", "", "", "http:"))).not.toContain("Secure");
  });

  it("returns to the Overview clean from the Overview, dropping a failed sign-in's error and detail", () => {
    expect(returnCookie(at("/", "?error=x&detail=y", "#z"))).toContain(`adg_oidc_return=${encodeURIComponent("/")};`);
  });
});
