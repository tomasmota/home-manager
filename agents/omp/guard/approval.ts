import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { Review, ReviewInput } from "./review.ts";

const APPROVAL_TIMEOUT = 120_000;
const verdicts = { routine: "Looks good", check: "Worth checking", mismatch: "Scope mismatch" };

function escapeHtml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function visible(text: string, multiline = false): string {
  return text.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, ch => {
    if (multiline && ch === "\n") return ch;
    const hex = ch.codePointAt(0)!.toString(16);
    return ch.length === 1 ? `\\u${hex.padStart(4, "0")}` : `\\u{${hex}}`;
  });
}

function lineCount(source: string): number {
  let count = source.endsWith("\n") ? 0 : 1;
  for (let i = source.indexOf("\n"); i !== -1; i = source.indexOf("\n", i + 1)) count++;
  return count;
}

function preview(source: string, lines: number): string | undefined {
  if (lines > 3 || source.length > 160) return;
  const text = visible(source, true);
  if (text.length <= 160 && !/[^\n]{101}/.test(text)) return text;
}

export type Approval = boolean | "rollout" | "eviction";

function card(title: string, details: string[], script: string | undefined, canApprove: boolean, preferApproval: boolean, rollout?: string): string {
  return `<form>
    <h2>${title}</h2>
    ${canApprove ? "" : "<p>View the full script before approving.</p>"}
    ${details.map(text => `<p>${escapeHtml(text)}</p>`).join("\n")}
    ${script === undefined ? "" : `<pre>${escapeHtml(script)}</pre>`}
    <label><input type="radio" name="decision" value="reject"${preferApproval ? "" : " checked"}> Reject</label>
    ${canApprove ? `<label><input type="radio" name="decision" value="approve"${preferApproval ? " checked" : ""}> Approve once</label>` : ""}
    ${canApprove && rollout ? `<p>${escapeHtml(rollout)}</p>
    <label><input type="radio" name="decision" value="rollout"> Approve rollout only</label>
    <label><input type="radio" name="decision" value="eviction"> Approve rollout and one verified Deployment pod eviction on a draining node</label>` : ""}
    ${script === undefined ? '<label><input type="radio" name="decision" value="inspect"> View full script</label>' : ""}
  </form>`;
}

export async function requestApproval(
  ui: ExtensionContext["ui"], input: ReviewInput, review: Review | undefined, nonDestructive = false, rollout?: string,
): Promise<Approval> {
  const preferApproval = !rollout && nonDestructive && review?.verdict === "routine";
  // The host can reset its countdown on input, submit the current values on
  // timeout, or ignore the timeout. Bound both dialogs by one wall deadline.
  const deadline = Date.now() + APPROVAL_TIMEOUT;
  const controller = new AbortController();
  const expired = Promise.withResolvers<undefined>();
  const cancel = () => {
    expired.resolve(undefined);
    controller.abort();
  };
  const timer = setTimeout(cancel, APPROVAL_TIMEOUT);
  try {
    const form = ui.formDialog?.bind(ui);
    const lines = lineCount(input.source);
    const headline = `Guard · ${review ? verdicts[review.verdict] : "Review unavailable"}`;
    const details = review ? [review.summary, review.impact] : [];
    details.push(`Guard rule: ${input.reason}`, `${lines} line${lines === 1 ? "" : "s"} of ${input.language} · ${input.where}`);
    const text = details.map(line => visible(line));
    let script = preview(input.source, lines);
    for (;;) {
      // A binary confirmation cannot offer a separate inspection option. Its
      // first Yes on a hidden script means only "show me", never "run it".
      const canApprove = script !== undefined || (form !== undefined && review !== undefined);
      const options = { signal: controller.signal, timeout: deadline - Date.now(), onTimeout: cancel };
      if (options.signal.aborted || options.timeout <= 0) return false;
      let decision: unknown;
      if (form) {
        const result = await Promise.race([expired.promise, form(card(headline, text, script, canApprove, preferApproval, rollout), options)]);
        if (!result || (result.timedOut !== undefined && result.timedOut !== false)) return false;
        decision = result.data?.decision;
      } else {
        const question = canApprove ? "Approve once?" : "View full script before deciding?";
        const message = text.join("\n") + (script === undefined ? "" : `\n\n${script}`);
        const initialIndex = canApprove && preferApproval ? 0 : 1;
        const yes = await Promise.race([expired.promise, ui.confirm(`${headline} — ${question}`, message, { ...options, initialIndex })]);
        if (yes !== true) return false;
        decision = canApprove ? "approve" : "inspect";
      }
      if (options.signal.aborted || Date.now() >= deadline) return false;
      if (canApprove && rollout && (decision === "rollout" || decision === "eviction")) return decision;
      if (decision !== "inspect" || script !== undefined) return canApprove && decision === "approve";
      script = visible(input.source, true);
    }
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}
