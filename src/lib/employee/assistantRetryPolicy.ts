import type { ToolExecutionResult } from "@/lib/toolCalling";

const READ_ONLY_ASSISTANT_TOOL_NAMES = new Set([
  "search_projects",
  "get_project_details",
  "list_tasks",
  "get_task_details",
  "check_approvals",
]);

export interface AssistantToolCall {
  function: {
    name: string;
  };
}

export function isReadOnlyAssistantTool(toolName: string): boolean {
  return READ_ONLY_ASSISTANT_TOOL_NAMES.has(toolName);
}

export function restrictAssistantToolsToReadOnly<T extends AssistantToolCall>(
  tools: readonly T[]
): T[] {
  return tools.filter((tool) => isReadOnlyAssistantTool(tool.function.name));
}

export function createAssistantToolRetryGuard(
  executeTool: (
    toolName: string,
    rawArguments: string
  ) => Promise<ToolExecutionResult>,
  readOnlyRetry = false
) {
  let consequentialToolAttempted = false;

  return {
    executeTool: async (
      toolName: string,
      rawArguments: string
    ): Promise<ToolExecutionResult> => {
      if (!isReadOnlyAssistantTool(toolName)) {
        if (readOnlyRetry) {
          return {
            ok: false,
            error: "This recovery attempt is read-only. No action was performed.",
          };
        }
        consequentialToolAttempted = true;
      }

      return executeTool(toolName, rawArguments);
    },
    canFallback: () => !consequentialToolAttempted,
  };
}

export function shouldOfferAssistantRetry(
  payload: unknown,
  status: number,
  networkFailure = false
): boolean {
  if (networkFailure) return true;

  if (
    typeof payload === "object" &&
    payload !== null &&
    !Array.isArray(payload) &&
    "retryable" in payload &&
    typeof payload.retryable === "boolean"
  ) {
    return payload.retryable;
  }

  return status === 408 || status === 429 || status >= 500;
}
