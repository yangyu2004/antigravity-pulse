import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

const UI_FILES = [
  'sidecars/panel/styles.css',
  'sidecars/panel/app.js',
  'sidecars/panel/index.html',
  'compat/inline-widget.cjs',
  'compat/usage-ui.cjs',
  'compat/update-ui.cjs',
  'compat/i18n.cjs',
];

async function loadSources() {
  const entries = await Promise.all(
    UI_FILES.map(async (rel) => [rel, await readFile(join(repoRoot, rel), 'utf8')]),
  );
  return Object.fromEntries(entries);
}

test('UI stylesheets eliminate transition:all, sluggish 300ms+ transitions, and spring overshoot', async () => {
  const sources = await loadSources();
  for (const [rel, text] of Object.entries(sources)) {
    for (const match of text.matchAll(/transition\s*:[^;{}"'\n]+/g)) {
      const rule = match[0];
      assert.doesNotMatch(rule, /\ball\b/, `${rel} must not use transition: all (${rule})`);
      assert.doesNotMatch(rule, /\b[3-9]\d\dms\b|\b\d+(?:\.\d+)?s\b/, `${rel} must not use >=300ms transition (${rule})`);
      assert.doesNotMatch(rule, /\blinear\b|\bease(?:-in|-out|-in-out)?\b(?!-)/, `${rel} must use damped bezier curves (${rule})`);
    }
    for (const scaleMatch of text.matchAll(/scale\(\s*(1\.\d+)\s*\)/g)) {
      const factor = Number(scaleMatch[1]);
      assert.ok(factor <= 1.02, `${rel} must not overshoot > 1.02 (found scale(${factor}))`);
    }
  }
});

test('panel and inline widgets implement critically-damped curves, 80ms tactile press, and sliding pills', async () => {
  const sources = await loadSources();
  for (const rel of ['sidecars/panel/styles.css', 'compat/inline-widget.cjs', 'compat/usage-ui.cjs']) {
    const css = sources[rel];
    assert.match(css, /cubic-bezier\(0\.22,\s*1,\s*0\.36,\s*1\)/, `${rel} missing silky curve`);
    assert.match(css, /cubic-bezier\(0\.16,\s*1,\s*0\.3,\s*1\)/, `${rel} missing expo curve`);
    assert.match(css, /cubic-bezier\(0\.2,\s*0,\s*0,\s*1\)/, `${rel} missing press curve`);
    assert.match(css, /\.sliding-pill:not\(\[data-ready=true\]\)\{transition:none!important\}/, `${rel} missing first-frame pill guard`);
    assert.match(css, /tabular-nums/, `${rel} missing tabular-nums`);
    assert.match(css, /@media print/, `${rel} missing @media print reset`);
    assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)/, `${rel} missing reduced-motion support`);
  }
  assert.match(sources['sidecars/panel/app.js'], /translate3d\(/);
  assert.match(sources['sidecars/panel/app.js'], /new ResizeObserver/);
  assert.match(sources['compat/inline-widget.cjs'], /translate3d\(/);
  assert.match(sources['compat/usage-ui.cjs'], /translate3d\(/);
});

test('in-place button morphing, collapsible drawer shell, and floating capsule toast are wired', async () => {
  const sources = await loadSources();
  assert.match(sources['sidecars/panel/index.html'], /<symbol id="copy"/);
  assert.match(sources['sidecars/panel/index.html'], /<symbol id="check"/);
  assert.match(sources['sidecars/panel/styles.css'], /\.morph-btn>.morph-done\{[^}]*scale\(\.88\)[^}]*blur\(2px\)/);
  assert.match(sources['sidecars/panel/styles.css'], /\.board-banner\{[^}]*border-radius:999px/);
  assert.match(sources['sidecars/panel/styles.css'], /\.board-drawer-shell\{/);
  assert.match(sources['sidecars/panel/app.js'], /data-card-action="copy"/);
  assert.match(sources['sidecars/panel/app.js'], /morphButtonText\(/);
  assert.match(sources['compat/inline-widget.cjs'], /data-todo-copy="1"/);
  assert.match(sources['compat/inline-widget.cjs'], /\.todo-copy-btn>.morph-done\{[^}]*scale\(\.88\)[^}]*blur\(2px\)/);
  assert.match(sources['compat/inline-widget.cjs'], /morphInlineBtn\(/);
});
