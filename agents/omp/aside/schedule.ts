import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { Status } from "./model.ts";

export function schedule(ctx: ExtensionContext, run: (signal: AbortSignal) => Promise<void>, state: (status: Status) => void) {
  let timer: Timer | undefined;
  let active: AbortController | undefined;
  let status: Status = "idle";

  function publish(next: Status) {
    if (status === next) return;
    status = next;
    state(next);
  }

  function replace(next?: Timer) {
    if (timer !== undefined) ctx.clearTimer(timer);
    timer = next;
    const previous = active;
    active = undefined;
    // Abort listeners can synchronously cancel or request another refresh.
    previous?.abort();
    if (timer === next) publish(next === undefined ? "idle" : "updating");
  }

  function request() {
    const pending = ctx.setTimeout(async () => {
      if (timer !== pending) return;
      timer = undefined;
      const task = new AbortController();
      active = task;
      let result: Status = "idle";
      try {
        await run(task.signal);
      } catch {
        result = "error";
      }
      if (active !== task) return;
      active = undefined;
      publish(result);
    }, 350);
    replace(pending);
  }

  return { request, cancel: () => replace() };
}
