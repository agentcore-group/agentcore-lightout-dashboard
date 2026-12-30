// After building backend: node --test scripts/test-team-template.mjs
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { randomUUID, randomBytes } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import assert from 'node:assert/strict';

const read = path => readFileSync(new URL('../' + path, import.meta.url));
const load = createRequire(new URL('../backend/dist/index.js', import.meta.url));
const { readZip } = load('./services/team-package-zip');
const { parsePackageManifest, buildChecksums, assertSkillZipContent } = load('./services/team-package-rules');
const { RESOURCE_MANIFEST_CLAUSE } = load('./services/task-resource-manifest');
const draft = load('./services/drafter-templates');
const limits = { maxEntries: 20, maxTotalBytes: 1000000, maxEntryBytes: () => 100000 };
const zip = readZip(read('backend/presets/dev-team-1.0.0.zip'), limits);
const file = name => zip.find(e => e.name === name).data;
const pkg = parsePackageManifest(JSON.parse(file('manifest.json')));
const roles = ['hd-tl', 'hd-frontend', 'hd-backend', 'hd-dev', 'hd-qa'];
const neutral = text => assert.doesNotMatch(text, /云效|yunxiao|\bnba\b|gitea|\bforge\b|heideng-inspect|codeup|admin123|localhost|https?:\/\/|GIT_PAT|npm run build/i);
const ui = runInNewContext(read('assets/js/views-team-create.js').toString() + '\n;({sdlcAgents, sdlcRequestId})',
  { uiText: text => text, crypto: { getRandomValues: a => globalThis.crypto.getRandomValues(a) } });

test('the five team roles match source, the two independent roles stay read-only', () => {
  const all = [pkg.team.leader, ...pkg.team.workers];
  assert.deepEqual(all.map(a => a.name), roles);
  for (const a of all) {
    assert.equal(a.instruction, read('examples/team-bootstrap/templates/' + a.name + '.md').toString().trim());
    neutral(a.instruction);
  }
  for (const name of ['agent-reviewer', 'hd-drafter']) {
    const text = read('examples/team-bootstrap/templates/' + name + '.md').toString();
    neutral(text);
    assert.match(text, /只读/);
  }
  assert.match(pkg.team.leader.instruction, /设计未过审不得进入编码/);
  assert.match(pkg.team.workers.at(-1).instruction, /不改业务代码、不合并/);
  for (const text of [draft.DRAFTER_INSTRUCTION_LITE, draft.DRAFTER_INSTRUCTION_FULL]) {
    neutral(text);
    for (const k of ['title', 'description', 'acceptance', 'priority', 'overlap', 'suggestion', '≥ 60']) assert.ok(text.includes(k));
  }
  neutral(RESOURCE_MANIFEST_CLAUSE);
  assert.match(RESOURCE_MANIFEST_CLAUSE, /heideng-resources/);
});

test('template checksums, skill bindings and generated docs are portable', () => {
  assert.equal(file('checksums.sha256').toString(), buildChecksums(zip.filter(e => e.name !== 'checksums.sha256')));
  assert.deepEqual(pkg.team.mcps, []);
  assert.deepEqual(pkg.team.credentials, []);
  assert.equal(pkg.team.workspaceId, undefined);
  assert.equal(pkg.team.region, undefined);
  for (const e of zip) {
    if (e.name.endsWith('.zip')) continue;
    neutral(e.data.toString());
  }
  const skill = pkg.skillPackages[0];
  assert.deepEqual(skill.bindTo, roles);
  const files = readZip(file(skill.fileName), limits);
  assertSkillZipContent(files, skill.name, skill.version);
  for (const e of files) neutral(e.data.toString());
});

test('team-scoped names work without crypto.randomUUID and never rewrite user content', () => {
  assert.match(ui.sdlcRequestId(), /^[a-f\d-]{14}4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/);
  const agents = ui.sdlcAgents(pkg.team, 'shopping');
  assert.equal(agents[0].name, 'shopping-tl');
  assert.match(agents[0].instruction, /shopping-dev/);
  assert.ok(agents.every(a => !a.instruction.includes('hd-tl')));
  assert.throws(() => ui.sdlcAgents({ ...pkg.team, workers: [] }, 'shopping'));
});

test('mock AgentCore preflight, provisioning and line binding respect roles, STS and secret boundaries', { timeout: 8000 }, async t => {
  process.env.SECRET_MASTER_KEY = randomBytes(32).toString('hex');
  const db = load('./db/pool');
  const agents = [], teams = [], dbWrites = [];
  let bound, finish, fail;
  const finished = new Promise((resolve, reject) => { finish = resolve; fail = reject; });
  t.mock.method(db, 'query', async (sql, params) => {
    if (!/^\s*SELECT\b/i.test(sql)) dbWrites.push(JSON.stringify(params));
    if (sql.includes("status = 'succeeded'")) finish();
    if (sql.includes("status = 'failed'")) fail(new Error('Provisioning failed at a mocked step'));
    return [];
  });
  t.mock.method(db, 'queryOne', async () => null);
  const ac = load('./adapters/agentcore-admin');
  const runtime = load('./adapters/agentcore');
  const managed = load('./adapters/managed-agent-admin');
  const teamService = load('./services/agent-team-service');
  const { preflightAgentTeam } = load('./services/agent-team-preflight-service');
  const { createTeamBody, createAgentTeam } = load('./services/agent-team-provision-service');
  const [leader, ...workers] = ui.sdlcAgents(pkg.team, 'shopping');
  const admin = { userName: 'owner', password: randomUUID() };
  const creds = { instance: 'test', ak: randomUUID(), sk: randomUUID(), securityToken: randomUUID() };
  const model = { connectionId: 'mc-sample', modelName: 'sample-model' };
  const body = createTeamBody.parse({ leader, workers, admin, model, idempotencyKey: ui.sdlcRequestId(),
    teamName: 'shopping', region: 'sample', workspaceId: 'ws-example', requireNewTeam: true });
  t.mock.method(teamService, 'requireProjectAgentCtx', async () => creds);
  t.mock.method(teamService, 'importTeam', async (id, params) => { bound = { id, params }; });
  t.mock.method(runtime, 'listWorkspaces', async () => [{ wsId: body.workspaceId, vSwitchIds: [] }]);
  t.mock.method(runtime, 'listModels', async () => [model]);
  const stub = (target, method, result) => t.mock.method(target, method, async (rt, ...args) => {
    assert.equal(rt.securityToken, creds.securityToken);
    return typeof result === 'function' ? result(...args) : result;
  });
  for (const key of ['listUsers', 'listSkills', 'listMcps', 'listCredentials']) stub(ac, key, []);
  stub(ac, 'listModelConnections', [{ ...model, status: 'Active' }]);
  stub(ac, 'getModelConnection', { status: 'Active' });
  stub(ac, 'createUser', { userId: 'user-owner' });
  stub(ac, 'listManagedAgentsFull', agents);
  stub(ac, 'createManagedAgent', spec => {
    const agent = { ...spec, agentId: 'agent-' + agents.length };
    agents.push(agent);
    return agent;
  });
  stub(managed, 'getManagedAgentSpecification', { latestVersionStatus: 'succeeded' });
  stub(ac, 'listTeamsWithStatus', teams);
  stub(ac, 'createTeam', spec => {
    teams.push({ ...spec, teamId: 'team-example', status: 'Active' });
    return teams[0];
  });
  const before = await preflightAgentTeam(7, body);
  assert.equal(before.summary.conflict + before.summary.missing, 0);
  assert.deepEqual(before.items.filter(item => item.status === 'warn').map(item => item.key), ['quota-agents']);
  assert.equal(agents.length + teams.length, 0);
  assert.equal(dbWrites.length, 0);
  const id = await createAgentTeam(7, body, 1);
  assert.match(id, /^prov-/);
  await finished;
  assert.equal(agents.length, 5);
  assert.equal(teams.length, 1);
  assert.deepEqual(teams[0].agents.map(a => a.teamRole), ['LEADER', 'WORKER', 'WORKER', 'WORKER', 'WORKER']);
  assert.deepEqual(teams[0].agents.map(a => a.agentId), agents.map(a => a.agentId));
  assert.deepEqual(teams[0].users, [{ userId: 'user-owner', teamRole: 'ADMIN' }]);
  assert.equal(bound.id, 7);
  assert.equal(bound.params.teamId, 'team-example');
  assert.equal(bound.params.injectContract, true);
  assert.ok(agents.every(a => a.model.modelConnectionId === model.connectionId && !a.tools.length && !a.skills.length));
  for (const value of [admin.password, creds.ak, creds.sk, creds.securityToken]) {
    assert.ok(!dbWrites.join('\n').includes(value), 'A sensitive value was persisted');
  }
  assert.equal((await preflightAgentTeam(7, body)).summary.conflict, 1);
});
