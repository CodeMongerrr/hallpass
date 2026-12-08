import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";

// parse -> validate -> wait for approval -> commit. Each step is retried and persisted by Workflows.
export type ParseParams = { schoolId: string; documentId: string; correlationId: string };

export class ParseDocument extends WorkflowEntrypoint<Env, ParseParams> {
  async run(_event: WorkflowEvent<ParseParams>, _step: WorkflowStep) {}
}
