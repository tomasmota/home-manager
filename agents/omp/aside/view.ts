import { jsx, type JSXNode } from "@oh-my-pi/pi-tui";
import { installNativeStylesheet } from "@oh-my-pi/pi-tui/native/stylesheets";
import type { Widget } from "./model.ts";
import css from "./view.css" with { type: "text" };

installNativeStylesheet("overview", css);

export function render(widget: Widget, open: () => void): JSXNode {
  const role = "overview.open";
  const state = widget.status === "updating" ? "Updating…" : widget.status === "error" ? "Update failed" : "";
  const hint = widget.enabled ? "Open Overview beside this chat" : "Open Overview and enable updates for this chat with GPT-6.1 Terra";
  const title = [hint, state, widget.title].filter(Boolean).join(" · ");
  return jsx("el", {
    tag: "div", class: "ov", children: [jsx("el", {
      tag: "button", class: "ov-open", role, title, aria: title, actions: { click: role },
      onAction: (clicked: string) => { if (clicked === role) open(); },
      children: [
        jsx("el", { tag: "span", class: "ov-label", text: "Overview" }),
        state && jsx("el", { tag: "span", class: `ov-${widget.status}`, text: state }),
      ],
    })],
  });
}
