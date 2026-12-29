import { ClocknextError, FeatureLockedError, ReadOnlyKeyError } from "../api";

/** A successful tool result carrying a JSON payload as pretty text. */
export function jsonResult(data: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
  };
}

/** An error tool result — surfaces the message to the agent, flagged isError. */
export function errorResult(message: string) {
  return {
    content: [{ type: "text" as const, text: message }],
    isError: true as const,
  };
}

/** Turn any thrown value into a helpful one-line message for the agent. */
export function errMsg(err: unknown): string {
  if (err instanceof ClocknextError) {
    // Include the subclass (AuthError, AllowanceError, RateLimitError, …) so
    // callers can branch on the kind, not just the shared status code.
    // A locked feature also names the feature, so the agent can tell the user
    // which part of their Clocknext plan to upgrade.
    const feature = err instanceof FeatureLockedError && err.feature ? ` [feature: ${err.feature}]` : "";
    // An archive or unarchive refusal (SE-680): the message names up to 3 items, so give the code and every one.
    const list = err.usedBy ?? err.archivedEntitlements;
    const blocking = list
      ? ` [code: ${err.code}; ${err.usedBy ? "usedBy" : "archivedEntitlements"}: ${list.map((i) => `${i.type} "${i.name}" (${i.id})`).join(", ")}]`
      : "";
    // A bulk retry refused because one still runs (SE-704) names that job, so the agent can read it.
    const job = err.job ? ` [running job: ${err.job.id} (${err.job.status})]` : "";
    // A read-only key (SE-730) was refused a write: say that a retry fails the same way and which key to use, so the
    // agent stops and tells the user instead of trying again.
    const readOnly =
      err instanceof ReadOnlyKeyError
        ? " [read-only key: this call changes data, so a retry fails the same way. Use the organisation's full-access key to make changes.]"
        : "";
    return `Clocknext ${err.constructor.name}${err.status ? ` (${err.status})` : ""}: ${err.message}${feature}${blocking}${job}${readOnly}`;
  }
  return err instanceof Error ? err.message : String(err);
}
