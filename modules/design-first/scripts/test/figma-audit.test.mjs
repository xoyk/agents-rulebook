/*
 * Runs figma-audit.mjs against invented canvases saved the way the REST API
 * would have answered, through --from. Nothing here touches the network or a
 * token. Every name, id and colour is made up.
 *
 *   node --test modules/design-first/scripts/test/figma-audit.test.mjs
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'figma-audit.mjs');

const rgb = (hex) => ({
  r: parseInt(hex.slice(1, 3), 16) / 255,
  g: parseInt(hex.slice(3, 5), 16) / 255,
  b: parseInt(hex.slice(5, 7), 16) / 255,
  a: 1,
});
const solid = (hex, extra = {}) => ({ type: 'SOLID', color: rgb(hex), ...extra });
const bound = (hex) => solid(hex, { boundVariables: { color: { type: 'VARIABLE_ALIAS', id: 'VariableID:1:1' } } });
const box = (x, y, width, height) => ({ absoluteBoundingBox: { x, y, width, height } });

let serial = 0;
const id = () => `9:${(serial += 1)}`;

/* Light, token-bound text on a dark frame: nothing any rule should mind. */
const text = (characters, x, y, fill = bound('#f0f0f0')) => ({
  id: id(), type: 'TEXT', name: characters, characters, fills: [fill],
  style: { fontSize: 12 }, ...box(x, y, 200, 16),
});
const frame = (name, x, y, width, height, children = [], extra = {}) => ({
  id: id(), type: 'FRAME', name, fills: [bound('#101010')], children, ...box(x, y, width, height), ...extra,
});
const section = (name, x, y, width, height, children = [], sectionId = id()) => ({
  id: sectionId, type: 'SECTION', name, fills: [bound('#fafafa')], children, ...box(x, y, width, height),
});

function run(root, { page, rulebook } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'figma-audit-'));
  const saved = join(dir, 'saved');
  mkdirSync(saved);
  writeFileSync(join(saved, 'nodes.json'), JSON.stringify({ nodes: { [root.id]: { document: root } } }));
  if (page) {
    writeFileSync(join(saved, 'file.json'), JSON.stringify({ document: { type: 'DOCUMENT', children: [page] } }));
  }
  if (rulebook) {
    mkdirSync(join(dir, '.claude'));
    writeFileSync(join(dir, '.claude', 'rulebook.json'), JSON.stringify({ figma: rulebook }));
  }
  const result = spawnSync(process.execPath, [SCRIPT, '--from', saved, root.id], {
    cwd: dir, encoding: 'utf8', env: { ...process.env, FIGMA_TOKEN: '' },
  });
  return { code: result.status, out: result.stdout + result.stderr };
}

test('--from audits a saved response without a token or a file key', () => {
  const root = frame('Screen / home', 0, 0, 400, 800, [text('Hello, runner', 16, 16)]);
  const { code, out } = run(root);
  assert.equal(code, 0, out);
  assert.match(out, /Clean: 1 frame\(s\) audited/);
});

/* ---- sections overlap ---- */

const pageOf = (...children) => ({ id: '0:1', type: 'CANVAS', name: 'Drafts', children });

test('an audited section clear of its neighbours passes', () => {
  const mine = section('Feature · pancake timer', 0, 0, 1000, 1000);
  const { code, out } = run(mine, { page: pageOf(mine, section('Feature · tea log', 1200, 0, 800, 800)) });
  assert.equal(code, 0, out);
  assert.doesNotMatch(out, /overlap/);
});

test('an audited section that grew into a neighbour blocks', () => {
  const mine = section('Feature · pancake timer', 0, 0, 1000, 1000);
  const { code, out } = run(mine, { page: pageOf(mine, section('Feature · tea log', 900, 600, 800, 800)) });
  assert.equal(code, 1, out);
  assert.match(out, /sections overlap — 1\n\s+Feature · pancake timer: Feature · tea log \[SECTION\] — the two sections overlap by 100 × 400 px/);
});

test('two neighbours overlapping each other are reported without blocking', () => {
  const mine = section('Feature · pancake timer', 0, 0, 1000, 1000);
  const page = pageOf(mine, section('Feature · tea log', 2000, 0, 800, 800), section('Feature · kite map', 2500, 500, 800, 800));
  const { code, out } = run(mine, { page });
  assert.equal(code, 0, out);
  assert.match(out, /sections overlap elsewhere on the page — 1/);
  assert.match(out, /do not block/);
});

test('sections nested inside the audited one are judged without the page', () => {
  const inner = [section('Row · morning', 0, 0, 600, 400), section('Row · evening', 0, 300, 600, 400)];
  const mine = section('Feature · pancake timer', 0, 0, 1000, 1000, inner);
  const { code, out } = run(mine);
  assert.equal(code, 1, out);
  assert.match(out, /Row · morning: Row · evening \[SECTION\] — the two sections overlap by 600 × 100 px/);
  assert.match(out, /note: .*no file\.json/);
});

test('sections that only touch do not overlap', () => {
  const mine = section('Feature · pancake timer', 0, 0, 1000, 1000);
  const { code, out } = run(mine, { page: pageOf(mine, section('Feature · tea log', 1000, 0, 800, 800)) });
  assert.equal(code, 0, out);
});

/* ---- frames out of line in a row ---- */

const screen = (name, x, y) => frame(name, x, y, 400, 800);

test('a row of frames on one top line passes, and the next row is not a drift', () => {
  const mine = section('Feature · pancake timer', 0, 0, 2000, 2000, [
    screen('01 / Batter', 100, 100), screen('02 / Flip', 600, 100),
    screen('03 / Stack', 100, 1100), screen('04 / Syrup', 600, 1100),
  ]);
  const { code, out } = run(mine);
  assert.equal(code, 0, out);
  assert.doesNotMatch(out, /out of line/);
});

test('a frame that slipped below its row blocks', () => {
  const mine = section('Feature · pancake timer', 0, 0, 2000, 2000, [
    screen('01 / Batter', 100, 100), screen('02 / Flip', 600, 124),
  ]);
  const { code, out } = run(mine);
  assert.equal(code, 1, out);
  assert.match(out, /frames out of line in a row — 1\n\s+Feature · pancake timer: 02 \/ Flip \[FRAME\] — starts 24 px below «01 \/ Batter» beside it/);
});

test('a caption that wrapped pushes its frame down inside an auto-layout row', () => {
  const cell = (caption, x, frameY) => frame(`Cell / ${caption}`, x, 100, 400, 900, [
    text(caption, x, 100, bound('#16171a')), screen(caption, x, frameY),
  ], { layoutMode: 'VERTICAL', fills: [] });
  const row = (secondY) => section('Feature · pancake timer', 0, 0, 2000, 2000, [
    frame('Row / main', 100, 100, 1000, 900, [cell('Batter', 100, 120), cell('Flip', 600, secondY)],
      { layoutMode: 'HORIZONTAL', fills: [] }),
  ]);
  const clean = run(row(120));
  assert.equal(clean.code, 0, clean.out);
  const drifted = run(row(136));
  assert.equal(drifted.code, 1, drifted.out);
  assert.match(drifted.out, /Row \/ main: Flip \[FRAME\] — starts 16 px below «Batter» beside it/);
});

test('a caption on a light section is judged against the section, not against nothing', () => {
  const board = (fill) => ({ ...section('Feature · pancake timer', 0, 0, 2000, 2000, [
    frame('Row / main', 100, 100, 1000, 200, [text('A1 · Batter', 100, 100, bound('#16171a'))], { fills: [] }),
  ]), fills: [bound(fill)] });
  const light = run(board('#fff1c2'));
  assert.equal(light.code, 0, light.out);
  const dark = run(board('#101010'));
  assert.equal(dark.code, 1, dark.out);
  assert.match(dark.out, /#16171a on #101010/);
});

/* ---- text colour not from a token ---- */

const onScreen = (...labels) => frame('Screen / tea log', 0, 0, 400, 800, labels);

test('a label painted with a literal blocks; a bound one or a colour style passes', () => {
  const styled = { ...text('Cups today', 16, 40, solid('#f0f0f0')), styles: { fill: 'S:tea-text' } };
  const clean = run(onScreen(text('Oolong', 16, 16), styled));
  assert.equal(clean.code, 0, clean.out);

  const { code, out } = run(onScreen(text('Oolong', 16, 16), text('Sencha', 16, 40, solid('#eeeeee'))));
  assert.equal(code, 1, out);
  assert.match(out, /text colour not from a token — 1\n\s+Screen \/ tea log: "Sencha" — #eeeeee typed as a literal/);
});

test('a literal in one run of a bound label is caught, a literal base under full overrides is not', () => {
  const runs = (characters, ids, table, base) => ({
    ...text(characters, 16, 16, base), characterStyleOverrides: ids, styleOverrideTable: table,
  });
  const mixed = runs('Green 3', [0, 0, 0, 0, 0, 0, 1], { 1: { fills: [solid('#dddddd')] } }, bound('#f0f0f0'));
  const hidden = runs('ab', [1, 1], { 1: { fills: [bound('#f0f0f0')] } }, solid('#f0f0f0'));
  const { code, out } = run(onScreen(mixed, hidden));
  assert.equal(code, 1, out);
  assert.match(out, /"Green 3" — #dddddd typed as a literal, no variable or colour style behind it \(in one run of several\)/);
  assert.doesNotMatch(out, /"ab" — .*typed as a literal/);
});

test('textTokens: false turns the rule off and says so', () => {
  const { code, out } = run(onScreen(text('Sencha', 16, 16, solid('#eeeeee'))), { rulebook: { textTokens: false } });
  assert.equal(code, 0, out);
  assert.match(out, /note: figma\.textTokens is false/);
});

/* ---- stroke cut by its frame ---- */

const field = (align) => ({
  id: id(), type: 'INSTANCE', name: 'Input / Text field', ...box(16, 16, 240, 48),
  children: [{
    id: id(), type: 'FRAME', name: 'Field border', ...box(16, 16, 240, 48),
    strokes: [bound('#d0d0d0')], strokeAlign: align, strokeWeight: 1,
  }],
});
const wrapper = (child, clipsContent) =>
  frame('Field / page path', 16, 16, 240, 48, [child], { clipsContent });

test('an OUTSIDE border cut by the wrapper around its input blocks', () => {
  const { code, out } = run(onScreen(wrapper(field('OUTSIDE'), true)));
  assert.equal(code, 1, out);
  assert.match(out, /stroke cut by its frame — 1\n\s+Screen \/ tea log: .*Field border.* — OUTSIDE stroke cut by «Field \/ page path» — top by 1 px, right by 1 px, bottom by 1 px, left by 1 px/);
});

test('the same input passes once the wrapper stops clipping, or the border is INSIDE', () => {
  for (const root of [onScreen(wrapper(field('OUTSIDE'), false)), onScreen(wrapper(field('INSIDE'), true))]) {
    const { code, out } = run(root);
    assert.equal(code, 0, out);
    assert.doesNotMatch(out, /stroke cut by its frame/);
  }
});

test('a clip inside the same library instance is the library\'s business', () => {
  const inner = { ...field('OUTSIDE'), clipsContent: true };
  const { code, out } = run(onScreen(inner));
  assert.equal(code, 0, out);
});
