// Check documentation as it will appear in the repository, without a web server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const fromRoot = path => resolve(root, path);
const read = file => readFileSync(file, 'utf8');
const manuals = ['zh-CN', 'en'].map(lang => fromRoot('docs/guide/' + lang + '.md'));
const readmes = ['README.md', 'README.en.md'].flatMap(name =>
  [fromRoot(name), fromRoot('examples/team-bootstrap/' + name)]);

test('all links, image paths and section anchors resolve in each language', () => {
  for (const file of [...manuals, ...readmes]) {
    for (const [, href] of read(file).matchAll(/\]\(([^)\s]+)\)/g)) {
      if (/^https?:\/\//.test(href)) continue;
      const [path, anchor] = decodeURI(href).split('#');
      const target = path ? resolve(dirname(file), path) : file;
      assert.ok(target.startsWith(root) && statSync(target).isFile(), href);
      if (!anchor) continue;
      const text = read(target);
      const headings = [...text.matchAll(/^#+ (.+)$/gm)].map(([, title]) =>
        title.toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-'));
      assert.ok(text.includes('id="' + anchor + '"') || headings.includes(anchor), href + ' in ' + file);
    }
  }
});

test('the two manuals have matching local screenshots and navigation', () => {
  const entries = manuals.map((file, i) => {
    const lang = i === 0 ? 'zh-CN' : 'en';
    const src = read(file);
    const images = [...src.matchAll(/!\[[^\]]+\]\(([^)]+)\)/g)].map(m => m[1]);
    const prefix = 'images/' + lang + '/';
    assert.equal(new Set(images).size, images.length);
    assert.ok(images.length >= 30);
    assert.deepEqual([...images].sort(), readdirSync(resolve(dirname(file), prefix))
      .filter(name => name.endsWith('.png')).map(name => prefix + name).sort());
    for (const path of images) {
      const data = readFileSync(resolve(dirname(file), path));
      assert.equal(data.toString('hex', 0, 8), '89504e470d0a1a0a');
      assert.equal(data.readUInt32BE(16), 1440, path);
      assert.equal(data.readUInt32BE(20), 940, path);
    }
    return { images: images.map(path => path.slice(prefix.length)), links: [...src.matchAll(/<a id="(.*?)">/g)].map(m => m[1]) };
  });
  assert.deepEqual(entries[0], entries[1]);
});
