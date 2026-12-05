export class WorkforceError extends Error {
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = new.target.name;
    this.code = code;
    this.details = details;
  }
}

export class ValidationError extends WorkforceError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('VALIDATION_ERROR', message, details);
  }
}

export class PermissionDeniedError extends WorkforceError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('PERMISSION_DENIED', message, details);
  }
}

export class ApprovalRequiredError extends WorkforceError {
  readonly approvalId: string;

  constructor(approvalId: string, message: string, details?: Record<string, unknown>) {
    super('APPROVAL_REQUIRED', message, details);
    this.approvalId = approvalId;
  }
}

export class BudgetExceededError extends WorkforceError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('BUDGET_EXCEEDED', message, details);
  }
}

export class ProviderError extends WorkforceError {
  readonly provider: string;
  readonly retryable: boolean;

  constructor(provider: string, message: string, retryable = true, details?: Record<string, unknown>) {
    super('PROVIDER_ERROR', message, details);
    this.provider = provider;
    this.retryable = retryable;
  }
}

export class ToolExecutionError extends WorkforceError {
  readonly toolName: string;

  constructor(toolName: string, message: string, details?: Record<string, unknown>) {
    super('TOOL_EXECUTION_ERROR', message, details);
    this.toolName = toolName;
  }
}

export class TaskCycleError extends WorkforceError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('TASK_CYCLE_ERROR', message, details);
  }
}

export class NotFoundError extends WorkforceError {
  constructor(resource: string, id: string) {
    super('NOT_FOUND', `${resource} '${id}' not found`, { resource, id });
  }
}
