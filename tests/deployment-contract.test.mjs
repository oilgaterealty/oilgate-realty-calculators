import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

async function text(path) {
  return readFile(join(root, path), "utf8");
}

async function sourceFiles(directory) {
  const absolute = join(root, directory);
  const entries = await readdir(absolute, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const path = join(absolute, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await sourceFiles(relative(root, path))));
    } else if (/\.(?:ts|tsx|js|jsx)$/.test(entry.name)) {
      files.push(relative(root, path));
    }
  }
  return files;
}

test("container inputs are immutable and readiness checks the built SPA", async () => {
  const dockerfile = await text("Dockerfile");
  const attributes = await text(".gitattributes");
  const images = [...dockerfile.matchAll(/^FROM\s+(\S+)/gm)].map(
    (match) => match[1],
  );
  assert.equal(images.length, 2);
  for (const image of images) {
    assert.match(image, /@sha256:[a-f0-9]{64}(?:\s+AS\s+\w+)?$/i);
  }
  assert.match(dockerfile, /nginxinc\/nginx-unprivileged:/);
  assert.match(dockerfile, /test -s \/usr\/share\/nginx\/html\/index\.html/);
  assert.match(dockerfile, /127\.0\.0\.1:8080\/ready/);
  assert.doesNotMatch(dockerfile, /:latest(?:\s|$)/);
  assert.match(attributes, /^Dockerfile text eol=lf$/m);
  assert.match(attributes, /^nginx\.conf text eol=lf$/m);
});

test("nginx exposes deterministic live, ready, and compatibility routes", async () => {
  const nginx = await text("nginx.conf");
  assert.match(nginx, /location = \/live[\s\S]*?return 200 "live\\n";/);
  assert.match(
    nginx,
    /location = \/ready[\s\S]*?try_files \/index\.html =503;/,
  );
  assert.match(nginx, /location = \/healthz[\s\S]*?return 200 "ok\\n";/);
  assert.match(nginx, /location \/[\s\S]*?\/index\.html;/);
});

test("stateless classification fails closed if persistence or API use appears", async () => {
  const files = await sourceFiles("src");
  const source = (
    await Promise.all(files.map(async (file) => `${file}\n${await text(file)}`))
  ).join("\n");
  assert.doesNotMatch(
    source,
    /\b(?:localStorage|sessionStorage|indexedDB|fetch|XMLHttpRequest|WebSocket|EventSource|supabase|firebase)\b/,
  );

  const packageJson = JSON.parse(await text("package.json"));
  assert.deepEqual(Object.keys(packageJson.dependencies).sort(), [
    "react",
    "react-dom",
  ]);
});

test("runbook binds candidate, rollback, and state gates", async () => {
  const runbook = await text("docs/deployment/coolify.md");
  assert.match(
    runbook,
    /realestatecalculators-candidate\.oilgaterealty\.com/,
  );
  assert.match(runbook, /STATELESS_STATIC/);
  assert.match(runbook, /0ea673e1970fdf3e4658f1bd31fe1c397438c8a9/);
  assert.match(runbook, /existing Netlify production deployment/);
  assert.match(runbook, /exact pre-cutover DNS record/);
  assert.match(runbook, /do not deploy/i);
});
