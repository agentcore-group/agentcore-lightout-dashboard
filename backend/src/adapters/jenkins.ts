import { AdapterError, Tester } from '../domain/ports';
import { basic, httpProbe, normalizeBaseUrl, requireString, timed } from './http-util';

/**
 * Jenkins：用户名 + API Token（非登录口令）。
 * API Token 认证可豁免 CSRF crumb（Jenkins 2.96+ / 2.107 LTS+）。
 */
export const testJenkins: Tester = input => timed(async () => {
  const base = normalizeBaseUrl(requireString(input.config, 'baseUrl', 'Jenkins URL'));
  const username = requireString(input.secrets, 'username', '用户名');
  const apiToken = requireString(input.secrets, 'apiToken', 'API Token');

  await httpProbe(base + '/api/json',
    { headers: { Authorization: basic(username, apiToken), Accept: 'application/json' } },
    status => status === 401
      ? '凭证无效（401）：请核对用户名与 API Token（Jenkins → 用户 → 安全 → API Token）'
      : status === 403
        ? '认证通过但无权限（403）：请确认账号对目标 Job 有读权限'
        : `Jenkins 返回 ${status}`);

  return { ok: true, detail: `已认证为 ${username}（Jenkins）· API Token 认证可豁免 CSRF crumb` };
});

export interface JenkinsBuild {
  number: number;
  result: string | null; // null = 进行中
  building: boolean;
  timestamp: number;     // epoch ms
  duration: number;      // ms（进行中为 0）
}

export interface JenkinsJob {
  name: string;
  color: string;         // blue / red / notbuilt / blue-anime（构建中）
  url: string;
  lastBuild: JenkinsBuild | null;
}

async function jGet<T>(base: string, username: string, apiToken: string, path: string): Promise<T> {
  const res = await fetch(base + path, {
    headers: { Authorization: basic(username, apiToken), Accept: 'application/json' },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new AdapterError(`Jenkins ${path} 返回 ${res.status}：${(await res.text()).slice(0, 160)}`);
  return (await res.json()) as T;
}

/** Job 列表 + 最近一次构建概要（M3 轮询用） */
export async function listJobs(base: string, username: string, apiToken: string): Promise<JenkinsJob[]> {
  const data = await jGet<{ jobs: Array<Record<string, unknown>> }>(
    base, username, apiToken,
    '/api/json?tree=jobs[name,color,url,lastBuild[number,result,building,timestamp,duration]]');
  return data.jobs.map(j => ({
    name: String(j.name ?? ''),
    color: String(j.color ?? 'notbuilt'),
    url: String(j.url ?? ''),
    lastBuild: (j.lastBuild as Record<string, unknown> | undefined) ? {
      number: Number((j.lastBuild as Record<string, unknown>).number ?? 0),
      result: ((j.lastBuild as Record<string, unknown>).result as string | null) ?? null,
      building: Boolean((j.lastBuild as Record<string, unknown>).building),
      timestamp: Number((j.lastBuild as Record<string, unknown>).timestamp ?? 0),
      duration: Number((j.lastBuild as Record<string, unknown>).duration ?? 0),
    } : null,
  }));
}

export interface JenkinsParameterDef {
  name: string;
  type: string;          // StringParameterDefinition / ChoiceParameterDefinition / ...
  description: string;
  defaultValue: string;
  choices: string[];
}

/** 某 Job 的参数定义（立即运行弹窗预填用；非参数化 Job 返回空数组） */
export async function listJobParameters(
  base: string, username: string, apiToken: string, jobName: string,
): Promise<JenkinsParameterDef[]> {
  const data = await jGet<{ property?: Array<{ parameterDefinitions?: Array<Record<string, unknown>> }> }>(
    base, username, apiToken,
    `/job/${encodeURIComponent(jobName)}/api/json?tree=property[parameterDefinitions[_class,name,description,type,choices,defaultParameterValue[value]]]`);
  const defs = (data.property ?? []).flatMap(p => p.parameterDefinitions ?? []);
  return defs.map(d => {
    const type = String(d.type ?? '').replace(/^.*\./, '') || String(d._class ?? '').split('.').pop() || 'StringParameterDefinition';
    const rawDefault = (d.defaultParameterValue as Record<string, unknown> | undefined)?.value;
    const defaultValue = type === 'PasswordParameterDefinition' || rawDefault == null
      ? ''
      : typeof rawDefault === 'object' ? JSON.stringify(rawDefault) : String(rawDefault);
    return {
      name: String(d.name ?? ''),
      type,
      description: String(d.description ?? ''),
      defaultValue,
      choices: Array.isArray(d.choices) ? d.choices.map(c => String(c)) : [],
    };
  }).filter(d => d.name);
}

/** 某 Job 最近 N 次构建（流水线详情运行记录） */
export async function listBuilds(
  base: string, username: string, apiToken: string, jobName: string, count = 10,
): Promise<JenkinsBuild[]> {
  const data = await jGet<{ builds: Array<Record<string, unknown>> }>(
    base, username, apiToken,
    `/job/${encodeURIComponent(jobName)}/api/json?tree=builds[number,result,building,timestamp,duration]{0,${count - 1}}`);
  return data.builds.map(b => ({
    number: Number(b.number ?? 0),
    result: (b.result as string | null) ?? null,
    building: Boolean(b.building),
    timestamp: Number(b.timestamp ?? 0),
    duration: Number(b.duration ?? 0),
  }));
}
