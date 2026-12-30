// Run with: node --test scripts/test-i18n.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
const dir = new URL('../assets/js/', import.meta.url);
const read = file => readFileSync(new URL(file, dir), 'utf8');
const catalog = read('i18n-en.js');
const runtime = read('i18n.js');

function start(preference, { dirty = false, accept = true, storage = true, withCatalog = true } = {}) {
  const state = new Map([['hd-language', preference], ['hd-theme', 'light'], ['hd-token', 'fixture']]);
  const effects = { reloads: 0, confirmations: [], alerts: [] };
  const document = {
    title: '黑灯产线', documentElement: {},
    getElementById: () => null,
    querySelector: () => dirty ? {} : null,
    addEventListener(key, fn) { this[key] = fn; },
  };
  const window = {
    location: { reload() { effects.reloads++; } },
    confirm(message) { effects.confirmations.push(message); return accept; },
    alert(message) { effects.alerts.push(message); },
  };
  const localStorage = {
    getItem(key) { if (!storage) throw new Error('blocked'); return state.get(key); },
    setItem(key, value) { if (!storage) throw new Error('blocked'); state.set(key, value); },
  };
  const app = runInNewContext((withCatalog ? catalog : '') + '\n' + runtime +
    '\n;({ HDLocale, uiText, languageSwitch })', {
    document, window, localStorage,
    h: (name, props, value) => ({ name, props, value }),
  });
  return { ...app, document, state, effects };
}

test('Chinese is the default, including on unsupported preferences and missing catalog', () => {
  for (const app of [start(), start('zh-CN'), start('fr'), start('en', { withCatalog: false })]) {
    assert.equal(app.document.documentElement.lang, 'zh-CN');
    assert.equal(app.uiText('登录'), '登录');
    assert.equal(app.languageSwitch(true).value.value, 'English');
    assert.equal(app.languageSwitch(false).value.value, 'EN');
    assert.equal(app.HDLocale.tenThousands(2.5), '2.5 万');
  }
});

test('the switch stores only the language and reloads once, preserving theme and session', () => {
  const zh = start();
  zh.languageSwitch(true).props.onclick();
  const en = start(zh.state.get('hd-language'));
  assert.equal(en.document.documentElement.lang, 'en');
  assert.equal(en.document.title, 'Lightout');
  assert.equal(en.uiText('登录'), 'Sign in');
  assert.equal(en.languageSwitch(false).value.value, '中文');
  en.languageSwitch(false).props.onclick();
  assert.equal(en.state.get('hd-language'), 'zh-CN');
  for (const app of [zh, en]) {
    assert.equal(app.effects.reloads, 1);
    assert.equal(app.state.get('hd-token'), 'fixture');
    assert.equal(app.state.get('hd-theme'), 'light');
  }
});

test('declining to discard a draft or losing browser storage prevents a reload', () => {
  const app = start('en', { dirty: true, accept: false });
  app.HDLocale.change();
  assert.equal(app.effects.confirmations.length, 1);
  assert.equal(app.state.get('hd-language'), 'en');
  assert.equal(app.effects.reloads, 0);
  const blocked = start('en', { storage: false });
  assert.equal(blocked.HDLocale.en, false);
  blocked.HDLocale.change();
  assert.equal(blocked.effects.alerts.length, 1);
  assert.equal(blocked.effects.reloads, 0);
});

test('substitution never reinterprets user data or translates provider messages', () => {
  const { HDLocale: locale, uiText } = start('en');
  const value = '星桥 {1} $& <test>';
  assert.equal(uiText('{0} → {1}', value, 'done'), value + ' → done');
  assert.equal(locale.label('toString'), 'toString');
  assert.equal(locale.errorDetail(value), value);
  assert.equal(locale.errorDetail('用户名「' + value + '」已被使用'), 'Username “' + value + '” is already in use.');
  assert.equal(locale.errorDetail('用户名或密码错误'), 'Incorrect username or password');
  assert.equal(locale.criteriaIndex('x[Acceptance criteria]\n'), 1);
  assert.equal(locale.criteriaIndex('x【验收标准】'), 1);
  assert.equal(locale.criteriaIndex('Other'), -1);
});

test('delivery metrics convert token units and system labels without changing API data', () => {
  const { HDLocale: locale } = start('en');
  const source = { label: '按需求去重', teamName: '单兵', title: '按需求去重', unit: '万',
    children: [{ teamKey: 'solo', teamName: '单兵', label: '第 3 轮 · 重试 2', taskId: 'A2' }] };
  const original = JSON.stringify(source);
  const result = locale.metrics(source);
  assert.equal(result.label, 'Unique requirements');
  assert.equal(result.teamName, '单兵');
  assert.equal(result.title, source.title);
  assert.equal(result.unit, '万');
  assert.equal(result.children[0].teamName, 'Solo');
  assert.match(result.children[0].label, /3.*2/);
  assert.equal(result.children[0].taskId, 'A2');
  assert.equal(JSON.stringify(source), original);
  assert.equal(start().HDLocale.metrics(source), source);
  assert.equal(locale.tenThousands(25.25), '252.5K');
  assert.equal(locale.tenThousands(325), '3.25M');
});

test('every literal UI key has a translation and all arguments are preserved', () => {
  const dict = runInNewContext(catalog + ';HD_EN');
  const args = message => [...message.matchAll(/\{(\d+)\}/g)].map(m => m[1]).sort();
  for (const [key, translated] of Object.entries(dict)) {
    assert.ok(translated.trim(), key);
    assert.deepEqual(args(translated), args(key), key);
    assert.doesNotMatch(translated, /\p{Script=Han}/u, key);
  }
  const missing = new Set();
  for (const file of readdirSync(dir).filter(file => file.endsWith('.js') && file !== 'i18n-en.js')) {
    for (const [, literal] of read(file).matchAll(/\buiText\(\s*('(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*")/g)) {
      // Only decode matched quoted literals, never load application modules in the test.
      const key = literal.startsWith('"') ? JSON.parse(literal) :
        literal.slice(1, -1).replace(/\\(['"\\nrt])/g, (_, c) => ({ n: '\n', r: '\r', t: '\t' })[c] || c);
      if (!Object.hasOwn(dict, key)) missing.add(file + ' ' + key);
    }
  }
  assert.deepEqual([...missing], []);
});
