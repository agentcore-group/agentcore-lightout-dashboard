// 服务名与版本：与独立部署形态的 package.json（create-flow-mcp@0.9.1）一致。宿主内没有各自的 package.json，故写为常量。
export const SERVER_NAME = 'create-flow-mcp';
export const SERVER_VERSION = '0.9.1';

export const TOOL_CREATE_FLOW = 'create_flow_pipeline';
export const TOOL_VALIDATE_YAML = 'validate_flow_yaml';
export const TOOL_GET_FLOW = 'get_flow_pipeline';
export const TOOL_UPDATE_FLOW = 'update_flow_pipeline';
export const TOOL_ENSURE_VAR_GROUP = 'ensure_flow_variable_group';
export const TOOL_RUN_FLOW = 'run_flow_pipeline';
export const TOOL_GET_FLOW_RUN = 'get_flow_pipeline_run';
export const TOOL_WAIT_FLOW_RUN = 'wait_flow_pipeline_run';
export const TOOL_LIST_FLOW_RUNS = 'list_flow_pipeline_runs';
export const TOOL_FLOW_DIAGNOSTICS = 'get_flow_pipeline_diagnostics';

export const TOOL_LIST_FLOW_PIPELINES = 'list_flow_pipelines';
export const TOOL_DELETE_FLOW_PIPELINE = 'delete_flow_pipeline';

export const TOOL_CLONE_FLOW = 'clone_flow_pipeline';

// REQ-2026-1768：项目级发布唯一入口（宿主内进程内直调 BFF startDeployment；不调用其它 MCP 工具）
export const TOOL_START_PROJECT_DEPLOYMENT = 'start_project_deployment';

export const TOOL_K8S_POD_LOGS = 'get_k8s_pod_logs';
export const TOOL_K8S_WORKLOAD_STATUS = 'get_k8s_workload_status';
export const TOOL_K8S_SECRET_KEYS = 'get_k8s_secret_keys';
export const TOOL_K8S_RESTART_DEPLOYMENT = 'restart_k8s_deployment';
export const TOOL_K8S_DELETE_TEMP = 'delete_k8s_temp_resources';

export const TOOL_LIST_TOOLS_SUMMARY = 'list_tools_summary';
export const TOOL_DESCRIBE_TOOL = 'describe_tool';
