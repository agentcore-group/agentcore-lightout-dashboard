// Build from the checked-in instructions using the same parser and checks as the server.
// Run after the backend build. The source revision date stays fixed for reproducible ZIPs.
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';

const require = createRequire(import.meta.url);
const { teamTemplateManifest } = require('../backend/dist/domain/team-template-manifest');
const { buildZip } = require('../backend/dist/services/team-package-zip');
const { assemblePackage } = require('../backend/dist/services/team-package-build');
const base = fileURLToPath(new URL('../examples/team-bootstrap/', import.meta.url));
const presets = fileURLToPath(new URL('../backend/presets/', import.meta.url));
const names = ['hd-tl', 'hd-frontend', 'hd-backend', 'hd-dev', 'hd-qa'];
const [leader, ...workers] = names.map(name => ({
  name, instruction: readFileSync(join(base, 'templates', name + '.md'), 'utf8').trim(),
}));
const team = teamTemplateManifest.parse({
  teamName: 'sdlc-team',
  admin: { userName: 'team-admin' },
  // This is a portable definition. Creation requires a user-selected workspace connection.
  model: { name: 'workspace-model', providerType: 'custom', endpoint: '{{MODEL_ENDPOINT}}',
    protocol: 'openai', modelName: '{{MODEL_NAME}}' },
  leader, workers,
});
const name = 'sdlc-delivery';
const data = buildZip([{ name: name + '/SKILL.md', data: readFileSync(join(base, 'skills', name, 'SKILL.md')) }]);
const { zip, fileName } = assemblePackage({
  packageName: 'dev-team', packageVersion: '1.0.0', team, mcps: [], profiles: [],
  skillZips: [{ name, version: '1.0.0', data, contentMd5: null, bindTo: names }],
  provenance: { kind: 'trusted-git', sourceRef: 'examples/team-bootstrap',
    builtAt: '2026-12-30T00:00:00Z', builder: 'scripts/build-dev-team-package.mjs' },
});
const file = join(presets, fileName);
if (process.argv.includes('--check')) {
  assert.ok(readFileSync(file).equals(zip), 'Preset differs from its sources. Rebuild ' + fileName);
} else {
  mkdirSync(presets, { recursive: true });
  writeFileSync(file, zip);
}
console.log(fileName, names.join(', '), zip.length + ' bytes');
