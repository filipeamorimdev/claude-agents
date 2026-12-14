import { test } from "node:test";
import assert from "node:assert/strict";
import { siteAllowed, siteRule } from "../logins.mjs";

test("every site is its main domain, however it was written", () => {
  for (const s of ["olx.pt", "https://www.olx.pt", "https://auth.olx.pt/u/login/identifier?state=x", "*.olx.pt", "www.olx.pt:443", "OLX.PT"]) {
    assert.equal(siteRule(s), "olx.pt", s);
  }
  assert.equal(siteRule("accounts.wallapop.com"), "wallapop.com");
  assert.equal(siteRule("https://www.amazon.co.uk/x"), "amazon.co.uk");
  assert.equal(siteRule("https://www.mercadolivre.com.br"), "mercadolivre.com.br");
  for (const bad of ["", "localhost", "vault", "http://192.168.1.1:8443", "10.0.0.1", "javascript:alert(1)", "co.uk", "pt", "https://user:pw@olx.pt"]) {
    assert.equal(siteRule(bad), null, bad);
  }
});

test("a site opens its domain and every subdomain, nothing else", () => {
  const rules = ["olx.pt", "https://es.wallapop.com"]; // an older entry still counts as its whole domain
  for (const ok of ["https://olx.pt", "https://www.olx.pt", "https://login.olx.pt", "https://a.b.olx.pt", "https://wallapop.com", "https://accounts.wallapop.com"]) {
    assert.ok(siteAllowed(ok, rules), ok);
  }
  for (const no of ["https://notolx.pt", "https://olx.pt.example.com", "https://olx.com", "https://wallapop.es"]) assert.ok(!siteAllowed(no, rules), no);
});

test("a site on shared hosting is that site alone, never the whole host (the Public Suffix List's private section)", () => {
  for (const s of ["myshop.github.io", "foo.vercel.app", "x.herokuapp.com", "acme.blogspot.com", "abc.pages.dev", "x.netlify.app",
    "bucket.s3.amazonaws.com", "foo.azurewebsites.net", "shop.myshopify.com", "x.nome.pt"]) {
    assert.equal(siteRule(`https://www.${s}/path`), s, s);
  }
  for (const suffix of ["github.io", "vercel.app", "s3.amazonaws.com", "blogspot.com", "com.br"]) assert.equal(siteRule(suffix), null, suffix);
  const rules = ["https://myshop.github.io"];
  assert.ok(siteAllowed("https://myshop.github.io/login", rules));
  for (const no of ["https://attacker.github.io", "https://github.io"]) assert.ok(!siteAllowed(no, rules), no);
  assert.equal(siteRule("www.ck"), "www.ck"); // the list's exception rule (!www.ck under *.ck)
  assert.equal(siteRule("münchen.de"), "xn--mnchen-3ya.de");
});
