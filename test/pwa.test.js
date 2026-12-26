import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { THEME_COLOR } from "../theme.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const html = readFileSync(join(root, "index.html"), "utf8");
const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));
const serviceWorker = readFileSync(join(root, "service-worker.js"), "utf8");
const reminders = readFileSync(join(root, "reminders.js"), "utf8");
const workoutAlerts = readFileSync(join(root, "workout-alerts.js"), "utf8");

const ICONS = {
  apple: "icons/spotterai-apple-touch-180.png",
  small: "icons/spotterai-192.png",
  large: "icons/spotterai-512.png",
  maskable: "icons/spotterai-maskable-512.png",
};

function pngSize(relativePath) {
  const absolutePath = join(root, relativePath);
  assert.ok(existsSync(absolutePath), `${relativePath} must exist`);
  const png = readFileSync(absolutePath);
  assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10], `${relativePath} must be a PNG`);
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

test("manifest defines a stable standalone app rooted at SpotterAI", () => {
  assert.equal(manifest.id, "/");
  assert.equal(manifest.start_url, "/");
  assert.equal(manifest.scope, "/");
  assert.equal(manifest.display, "standalone");
});

test("the installed app's title bar and splash are the light page ground", () => {
  // The splash fades into the first paint, and the title bar sits on top of
  // the page. Both were #f5f8f6, an older ground the stylesheet no longer
  // used, so a launch showed one light colour and then another.
  assert.equal(manifest.theme_color, THEME_COLOR.light);
  assert.equal(manifest.background_color, THEME_COLOR.light);
});

test("manifest and iOS metadata use the branded cache-safe icons", () => {
  assert.match(html, new RegExp(`<link rel="apple-touch-icon" sizes="180x180" href="${ICONS.apple}"`));
  assert.match(html, /<meta name="mobile-web-app-capable" content="yes"/);
  assert.match(html, /<meta name="apple-mobile-web-app-capable" content="yes"/);

  assert.deepEqual(manifest.icons, [
    { src: ICONS.small, sizes: "192x192", type: "image/png", purpose: "any" },
    { src: ICONS.large, sizes: "512x512", type: "image/png", purpose: "any" },
    { src: ICONS.maskable, sizes: "512x512", type: "image/png", purpose: "maskable" },
  ]);
});

test("home-screen artwork has the required platform dimensions", () => {
  assert.deepEqual(pngSize(ICONS.apple), { width: 180, height: 180 });
  assert.deepEqual(pngSize(ICONS.small), { width: 192, height: 192 });
  assert.deepEqual(pngSize(ICONS.large), { width: 512, height: 512 });
  assert.deepEqual(pngSize(ICONS.maskable), { width: 512, height: 512 });
});

test("icon source is the forest-green SpotterAI shield and barbell, not the red-ring placeholder", () => {
  const sourcePath = join(root, "icons/spotterai-app-icon.svg");
  assert.ok(existsSync(sourcePath), "the reusable app-icon source must exist");
  const source = readFileSync(sourcePath, "utf8");
  assert.match(source, /#1a5c42/i);
  assert.match(source, /M16 3\.6l9\.4 3\.4v7\.6/);
  assert.match(source, /M12 18h8/);
  assert.doesNotMatch(source, /#ff3b3f|#ff3838/i);
});

test("social previews use the canonical SpotterAI domain", () => {
  assert.match(html, /<meta property="og:url" content="https:\/\/spotterai\.xyz\/"/);
  assert.match(html, /<meta property="og:image" content="https:\/\/spotterai\.xyz\/og-home\.png"/);
  assert.match(html, /<meta name="twitter:image" content="https:\/\/spotterai\.xyz\/og-home\.png"/);
  assert.doesNotMatch(html, /spotterai-flax\.vercel\.app/);
});

test("inline favicon uses the current light forest brand", () => {
  const favicon = html.match(/<link\s+rel="icon"\s+href="([^"]+)"/s)?.[1] || "";
  assert.match(favicon, /%23f5f8f6/i);
  assert.match(favicon, /%231a5c42/i);
  assert.doesNotMatch(favicon, /%230a090f|%238a6dff/i);
});

test("offline shell precaches every current install asset under a fresh cache", () => {
  // Derived, never pinned to a literal. Pinning the version meant every ship had
  // to hand-edit this test, so the assertion drifted into being a chore rather
  // than a guard. What actually matters is that the constant exists and is
  // well-formed, so `activate` can delete every cache that is not it.
  const cache = serviceWorker.match(/const CACHE = "(spotterai-v\d+)"/)?.[1];
  assert.ok(cache, "service worker must declare a versioned CACHE constant");
  for (const path of ["manifest.json", "calendar-export.js", "workout-alerts.js", "reminders.js", ...Object.values(ICONS)]) {
    assert.ok(serviceWorker.includes(`"${path}"`), `${path} must be precached`);
  }
});

test("service worker shows a fixed banner for a push and routes clicks to a fixed same-origin Today URL", () => {
  // The booked rest push (api/rest-push.js) is the one remote path. The worker
  // renders nothing from the payload and never subscribes on its own: the
  // subscription is created by the page, with the key the server publishes.
  assert.match(serviceWorker, /addEventListener\("push"/);
  assert.doesNotMatch(serviceWorker, /PushManager|applicationServerKey|VAPID/i);
  assert.doesNotMatch(serviceWorker, /body:\s*payload\.|title:\s*payload\./);

  // The only notification interaction is a click handler with a FIXED destination.
  assert.match(serviceWorker, /addEventListener\("notificationclick"/);
  assert.match(serviceWorker, /NOTIFICATION_DESTINATION = "\/#\/today"/);
  assert.match(serviceWorker, /clients\.matchAll/);
  assert.match(serviceWorker, /clients\.openWindow/);
  assert.match(serviceWorker, /url\.origin\s*!==\s*self\.location\.origin/);
  // A payload URL must never reach navigate/openWindow.
  assert.doesNotMatch(serviceWorker, /openWindow\(\s*event\.notification\.data/);
  assert.doesNotMatch(serviceWorker, /navigate\(\s*event\.notification\.data/);
});

test("the notification shown is the branded rest alert, and the only server the page talks to for it is our own", () => {
  assert.match(workoutAlerts, /showNotification\(/);
  assert.match(workoutAlerts, /icon:\s*"\/?icons\/spotterai-192\.png"/);
  // The booked-push route: subscribe with the key OUR server publishes, and
  // every fetch goes to the one same-origin endpoint. No third-party URL, no
  // key baked into the client.
  assert.match(workoutAlerts, /userVisibleOnly:\s*true/);
  assert.match(workoutAlerts, /REST_PUSH_ENDPOINT = "\/api\/rest-push"/);
  const fetchTargets = [...workoutAlerts.matchAll(/\bf\((`?[^,)]+)/g)].map((m) => m[1]);
  assert.ok(fetchTargets.length >= 3, "GET config, POST book, DELETE cancel");
  for (const target of fetchTargets) assert.match(target, /REST_PUSH_ENDPOINT/, target);
  assert.doesNotMatch(workoutAlerts, /https?:\/\//, "no absolute URL anywhere in the module");
  assert.doesNotMatch(workoutAlerts, /B[A-Za-z0-9_-]{86}/, "no VAPID public key literal in the client");
});

test("production UI never points users back to the legacy red icons", () => {
  const productionFiles = { html, manifest: JSON.stringify(manifest), serviceWorker, reminders, workoutAlerts };
  const legacyIcon = /icons\/(?:icon-192|icon-512|maskable-512)\.png/;

  for (const [name, contents] of Object.entries(productionFiles)) {
    assert.doesNotMatch(contents, legacyIcon, `${name} must use the branded icon set`);
  }
});

// ============================================================================
// Security headers. /qa found only strict-transport-security set on production
// (2026-08-03): no nosniff, no framing policy, no referrer policy.
// ============================================================================

test("the platform config sets the baseline security headers on every route", () => {
  const cfg = JSON.parse(readFileSync(join(root, "vercel.json"), "utf8"));
  const rule = (cfg.headers || []).find((h) => h.source === "/((?!__/).*)");
  assert.ok(rule, "expected a catch-all header rule");
  const set = Object.fromEntries(rule.headers.map((h) => [h.key, h.value]));

  assert.equal(set["X-Content-Type-Options"], "nosniff");
  assert.equal(set["X-Frame-Options"], "DENY", "nothing in the app is iframed, so deny framing outright");
  assert.match(set["Referrer-Policy"], /strict-origin/);

  // Form check runs MediaPipe on-device, so the camera must stay available to
  // the app itself while everything else is denied.
  assert.match(set["Permissions-Policy"], /camera=\(self\)/);
  assert.match(set["Permissions-Policy"], /microphone=\(\)/);
  assert.match(set["Permissions-Policy"], /geolocation=\(\)/);
});

test("CSP ships report-only until the lazy auth and form-check paths are verified", () => {
  const cfg = JSON.parse(readFileSync(join(root, "vercel.json"), "utf8"));
  const set = Object.fromEntries(cfg.headers[0].headers.map((h) => [h.key, h.value]));
  const csp = set["Content-Security-Policy-Report-Only"];
  assert.ok(csp, "expected a report-only CSP");
  assert.equal(set["Content-Security-Policy"], undefined, "do not enforce until violations have been observed");

  // The directives that would silently break the app if the origin were missing.
  // cdn.jsdelivr.net is the pose model; www.gstatic.com is the Firebase SDK,
  // which still loads on demand for a signed-in user.
  for (const origin of ["https://cdn.jsdelivr.net", "https://www.gstatic.com"]) {
    assert.ok(csp.includes(origin), `${origin} is loaded by the app and must be allowed`);
  }
  assert.match(csp, /object-src 'none'/);
  assert.match(csp, /frame-ancestors 'none'/);
});

test("the CSP no longer allows Google Fonts, because nothing loads from it", () => {
  // Inverted on purpose. This assertion used to REQUIRE fonts.gstatic.com,
  // correctly, because the app linked fonts.googleapis.com. The fonts are
  // self-hosted now, and leaving the origins allow-listed would let a future
  // edit quietly reintroduce the render-blocking third-party request that
  // self-hosting existed to remove, with the CSP raising no objection.
  const cfg = JSON.parse(readFileSync(join(root, "vercel.json"), "utf8"));
  const set = Object.fromEntries(cfg.headers[0].headers.map((h) => [h.key, h.value]));
  const csp = set["Content-Security-Policy-Report-Only"];
  for (const origin of ["fonts.googleapis.com", "fonts.gstatic.com"]) {
    assert.ok(!csp.includes(origin), `${origin} should not be allowed once fonts are self-hosted`);
  }
});

test("nothing in the shipped HTML or CSS still points at Google Fonts", () => {
  // The CSP check above only proves the policy is tight. This proves the app
  // agrees with it, which is the half that would actually break a page.
  //
  // Comments are stripped first. Both files explain in prose WHY the fonts were
  // brought in-house, and naming the origin there is documentation, not a
  // request. A test that cannot tell those apart would push the next person to
  // delete the explanation to get green.
  const stripped = (text) => text.replace(/<!--[\s\S]*?-->/g, "").replace(/\/\*[\s\S]*?\*\//g, "");
  for (const file of ["index.html", "style.css"]) {
    const text = stripped(readFileSync(join(root, file), "utf8"));
    assert.ok(!text.includes("fonts.googleapis.com"), `${file} still links Google Fonts`);
    assert.ok(!text.includes("fonts.gstatic.com"), `${file} still references gstatic fonts`);
  }
});

test("every @font-face in style.css points at a font file that exists", () => {
  // A renamed or missing woff2 degrades silently to a system fallback, which
  // looks like a design regression rather than a missing file.
  const css = readFileSync(join(root, "style.css"), "utf8");
  const urls = [...css.matchAll(/src:\s*url\("([^"]+)"\)/g)].map((m) => m[1]);
  // Two families (Public Sans, JetBrains Mono) x two subsets (latin, latin-ext).
  // Literata went with the serif display face it was loaded for.
  assert.ok(urls.length >= 4, `expected at least 4 @font-face sources, found ${urls.length}`);
  for (const url of urls) {
    const buf = readFileSync(join(root, url));
    assert.equal(buf.subarray(0, 4).toString("hex"), "774f4632", `${url} is not a woff2 file`);
  }
});

test("every precached font is declared in style.css, and vice versa", () => {
  // The two lists drift in opposite directions: a font added to the CSS but not
  // the worker breaks the offline launch, and one precached but unreferenced
  // wastes a download on every install.
  const sw = readFileSync(join(root, "service-worker.js"), "utf8");
  const precached = [...sw.matchAll(/"(fonts\/[^"]+\.woff2)"/g)].map((m) => m[1]).sort();
  const css = readFileSync(join(root, "style.css"), "utf8");
  const declared = [...css.matchAll(/src:\s*url\("(fonts\/[^"]+\.woff2)"\)/g)].map((m) => m[1]).sort();
  assert.deepEqual(precached, declared, "service worker font list and style.css @font-face sources must match");
});
