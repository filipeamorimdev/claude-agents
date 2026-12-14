// Sites the browser may open are whole domains: allowing olx.pt (or https://www.olx.pt, or *.olx.pt) opens olx.pt
// and every address under it (www.olx.pt, auth.olx.pt, ...). Shared by the browser's guard (navigation.cjs, which
// is copied with this file into the browser container) and the app (logins.mjs).
//
// A site's domain is its registrable domain by the Public Suffix List (public_suffix_list.dat, next to this file),
// private section included: there, github.io, vercel.app, blogspot.com, pages.dev, s3.amazonaws.com... are suffixes
// where anyone can make a site, like .pt or .co.uk. So allowing myshop.github.io allows that site, never all of
// github.io. Update the list with:
//   curl -fsSL https://publicsuffix.org/list/public_suffix_list.dat -o app/browser/public_suffix_list.dat

const { readFileSync } = require("node:fs");
const path = require("node:path");
const { domainToASCII } = require("node:url");

const LABEL = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;

// The list's rules: plain (co.uk), wildcard (*.ck: every label under ck is a suffix) and exception (!www.ck: not one).
const plain = new Set(), wildcard = new Set(), exception = new Set();
for (const line of readFileSync(path.join(__dirname, "public_suffix_list.dat"), "utf8").split("\n")) {
  const rule = line.trim().split(/\s/)[0];
  if (!rule || rule.startsWith("//")) continue;
  const [set, name] = rule.startsWith("!") ? [exception, rule.slice(1)] : rule.startsWith("*.") ? [wildcard, rule.slice(2)] : [plain, rule];
  const ascii = domainToASCII(name);
  if (ascii) set.add(ascii);
}
if (!plain.size) throw new Error("public_suffix_list.dat is empty");

/** How many of these labels (from the right) are a public suffix, by the list's algorithm. */
function suffixLabels(labels) {
  for (let i = 0; i < labels.length; i++) if (exception.has(labels.slice(i).join("."))) return labels.length - i - 1;
  for (let i = 0; i < labels.length; i++) { // the longest matching rule wins
    if (plain.has(labels.slice(i).join("."))) return labels.length - i;
    if (i + 1 < labels.length && wildcard.has(labels.slice(i + 1).join("."))) return labels.length - i;
  }
  return 1; // no rule: the top-level label alone (the list's implicit "*")
}

/**
 * The main domain of a host or a site rule: "auth.olx.pt", "https://www.olx.pt/x", "*.olx.pt" and "olx.pt" all give
 * "olx.pt"; "www.amazon.co.uk" gives "amazon.co.uk"; "myshop.github.io" stays "myshop.github.io".
 * Null for an IP, a bare name, a public suffix (co.uk, github.io) or anything else.
 */
function domainOf(site) {
  let host = String(site ?? "").trim().toLowerCase().replace(/^\*\./, "");
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(host)) {
    try { const u = new URL(host); if (!/^https?:$/.test(u.protocol) || u.username || u.password) return null; host = u.hostname; }
    catch { return null; }
  } else host = host.replace(/[/?#].*$/, "").replace(/:\d{1,5}$/, "").replace(/^\*\./, "");
  host = domainToASCII(host.replace(/\.$/, ""));
  const labels = host.split(".");
  if (labels.length < 2 || !labels.every((l) => LABEL.test(l)) || /^\d+$/.test(labels.at(-1))) return null;
  const n = suffixLabels(labels) + 1; // the suffix and the one label someone registered under it
  return labels.length >= n ? labels.slice(-n).join(".") : null;
}

/** Whether a host is on one of these domains (the domain itself or any subdomain). */
const onDomain = (host, domains) => {
  const h = String(host ?? "").toLowerCase().replace(/\.$/, "");
  return domains.some((d) => h === d || h.endsWith(`.${d}`));
};

module.exports = { domainOf, onDomain };
