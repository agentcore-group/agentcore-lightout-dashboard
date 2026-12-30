export class TeamAdminError extends Error {
  constructor(message, code = 'TEAM_ADMIN_ERROR', details = undefined) {
    super(message);
    this.name = 'TeamAdminError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

export function toMcpError(error) {
  if (error?.name === 'TeamAdminError') {
    const result = { success: false, code: error.code, message: error.message };
    if (error.details !== undefined) result.details = error.details;
    return result;
  }
  return { success: false, code: 'INTERNAL_ERROR', message: error?.message || String(error) };
}