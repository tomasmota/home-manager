import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { Review, ReviewInput } from "./review.ts";

const APPROVAL_TIMEOUT = 120_000;
const verdicts = {
  read_only: "Review says read-only; guard requires confirmation",
  routine: "Looks good", check: "Worth checking", mismatch: "Scope mismatch",
};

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
export type Prompt = {
  surface: "form" | "confirm";
  preselected: "approve" | "reject";
  decision: "approve" | "reject" | "inspect" | "rollout" | "eviction" | "cancel" | "timeout" | "invalid" | "error";
};

function card(title: string, details: string[], script: string | undefined, approval: "selected" | "first" | "last" | undefined, rollout?: string): string {
  const reject = `<label><input type="radio" name="decision" value="reject"${approval === "selected" ? "" : " checked"}> Reject</label>`;
  const approve = approval ? `<label><input type="radio" name="decision" value="approve"${approval === "selected" ? " checked" : ""}> Approve once</label>` : "";
  return `<form>
    <h2>${title}</h2>
    ${approval ? "" : "<p>View the full script before approving.</p>"}
    ${details.map(text => `<p>${escapeHtml(text)}</p>`).join("\n")}
    ${script === undefined ? "" : `<pre>${escapeHtml(script)}</pre>`}
    ${approval === "last" ? reject + approve : approve + reject}
    ${approval && rollout ? `<p>${escapeHtml(rollout)}</p>
    <label><input type="radio" name="decision" value="rollout"> Approve rollout only</label>
    <label><input type="radio" name="decision" value="eviction"> Approve rollout and one verified Deployment pod eviction on a draining node</label>` : ""}
    ${script === undefined ? '<label><input type="radio" name="decision" value="inspect"> View full script</label>' : ""}
  </form>`;
}

export async function requestApproval(
  ui: ExtensionContext["ui"], input: ReviewInput, review: Review | undefined, nonDestructive = false, rollout?: string,
  prompts?: Prompt[],
): Promise<Approval> {
  // A routine verdict controls the order, not permission to default to Yes.
  const approval = review?.verdict !== "routine" ? "last" : nonDestructive && !rollout ? "selected" : "first";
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
      if (!form && typeof ui.confirm !== "function") return false;
      const preferApproval = canApprove && approval === "selected";
      const prompt: Prompt = {
        surface: form ? "form" : "confirm", preselected: preferApproval ? "approve" : "reject", decision: "error",
      };
      prompts?.push(prompt);
      let decision: unknown;
      let timedOut = false;
      if (form) {
        const result = await Promise.race([expired.promise, form(card(headline, text, script, canApprove ? approval : undefined, rollout), options)]);
        timedOut = result?.timedOut !== undefined && result.timedOut !== false;
        decision = result ? result.data?.decision : "cancel";
      } else {
        const question = canApprove ? "Approve once?" : "View full script before deciding?";
        const message = text.join("\n") + (script === undefined ? "" : `\n\n${script}`);
        const initialIndex = preferApproval ? 0 : 1;
        const yes = await Promise.race([expired.promise, ui.confirm(`${headline} — ${question}`, message, { ...options, initialIndex })]);
        decision = yes === true ? (canApprove ? "approve" : "inspect") : yes === false ? "reject" : "cancel";
      }
      if (timedOut || options.signal.aborted || Date.now() >= deadline) {
        prompt.decision = "timeout";
        return false;
      }
      if (canApprove && rollout && (decision === "rollout" || decision === "eviction")) {
        prompt.decision = decision;
        return decision;
      }
      if (decision !== "inspect" || script !== undefined) {
        const approved = canApprove && decision === "approve";
        prompt.decision = approved ? "approve" : decision === "reject" || decision === "cancel" ? decision : "invalid";
        return approved;
      }
      prompt.decision = "inspect";
      script = visible(input.source, true);
    }
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}
