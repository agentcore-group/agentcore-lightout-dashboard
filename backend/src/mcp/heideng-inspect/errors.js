export class InspectError extends Error {
  constructor(message, code = 'INSPECT_ERROR', details = undefined) {
    super(message);
    this.name = 'InspectError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

export function toMcpError(error) {
  if (error?.name === 'InspectError') {
    const result = { success: false, code: error.code, message: error.message };
    if (error.details !== undefined) result.details = error.details;
    return result;
  }
  return {
    success: false,
    code: 'INTERNAL_ERROR',
    message: error?.message || String(error),
  };
}