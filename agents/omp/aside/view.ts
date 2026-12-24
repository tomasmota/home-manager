import { jsx, type JSXNode } from "@oh-my-pi/pi-tui";
import { installNativeStylesheet } from "@oh-my-pi/pi-tui/native/stylesheets";
import { number, type Act, type Action, type Idea, type View } from "./model.ts";
import css from "./view.css" with { type: "text" };

installNativeStylesheet("aside", css);

function group(cls: string, children: JSXNode[], key?: string) {
  return jsx("el", { tag: "div", class: cls, children, key });
}
function label(cls: string, text: string) {
  return jsx("el", { tag: "span", class: cls, text });
}

export function render(view: View, act: Act): JSXNode {
  const { current, expanded, library, items, selected, reading } = view;
  function button(action: Action, content: string | JSXNode[], title: string, item?: Idea) {
    const role = `aside.${action}`;
    const busy = action === "launch" && view.launching;
    return jsx("el", {
      tag: "button", class: `as-btn as-${action}`, role, title, aria: title,
      attrs: action === "toggle" ? { "aria-expanded": expanded } : undefined,
      ...(typeof content === "string" ? { text: content } : { children: content }),
      actions: busy ? undefined : { click: role },
      onAction: (clicked: string) => { if (!busy && clicked === role) act(action, item); },
    });
  }

  function row(item: Idea) {
    const highlighted = selected === item;
    const title = item.title;
    const summary = button(reading ? "read" : "select", [
      label("as-number", number(item.id)),
      label("as-name", title),
      label("as-why", item.why),
    ], reading ? "Back to ideas" : `${title} — ${item.why}`, item);
    const line = [summary];
    if (!library) line.push(button("dismiss", "×", `Dismiss ${title} and remove from kept ideas`, item));
    const content = [group("as-line", line)];
    if (highlighted) {
      const tools = [
        button("read", reading ? "Back" : "Read original", reading ? "Back to ideas" : `Read ${title}`, item),
        button("reference", "Reference", `Insert ${title} into your draft`, item),
        button("ask", "Ask aside", "Draft a /btw question without sending it", item),
        button("launch", view.launching ? "Opening…" : "New session ↗", "Open a fresh chat with an unsent reference", item),
      ];
      if (!library) tools.push(button("focus", current === item ? "Set aside" : "Focus", "Change what you're exploring", item));
      tools.push(button("keep", view.saved ? "Unkeep" : "Keep", view.saved ? "Remove from kept ideas" : "Keep for other chats", item));
      content.push(group("as-tools", tools));
    }
    const origin = "origin" in item ? item.origin : "local";
    return group(`as-item${highlighted ? " as-selected" : ""}`, content, `${origin}-${item.id}`);
  }

  const title = current?.title ?? (library ? "Kept ideas" : "Ideas for later");
  const head: JSXNode[] = [];
  if (expanded) {
    const caption = library ? "ACROSS CHATS" : current ? "CURRENTLY EXPLORING" : "THIS CONVERSATION";
    head.push(group("as-heading", [
      label("as-caption", caption),
      current ? button("read", title, `Read ${title}`, current) : label("as-title", title),
    ]));
    head.push(button("library", library ? "This chat" : "Kept", library ? "Return to this conversation" : "Browse ideas kept across chats"));
  } else {
    head.push(button("toggle", [label("as-compact-title", title)], "Show ideas"));
  }
  const count = library ? `${items.length} kept` : items.length ? `${items.length} aside` : "Focused";
  head.push(button("toggle", [label("as-count", count), label("as-chevron", "")], expanded ? "Collapse Aside" : "Show ideas"));

  const children: JSXNode[] = [];
  if (current || library || items.length) children.push(group("as-head", head));
  if (expanded) {
    if (reading && selected) {
      children.push(group("as-reader", [row(selected), jsx("scroll", {
        role: "aside.original", max: { h: "12lines" }, key: `read-${selected.id}`,
        children: [group("as-body", [jsx("md", { text: selected.body })])],
      })]));
    } else if (items.length || current) {
      const rows = items.map(row);
      if (current && !items.length) rows.push(row(current));
      children.push(jsx("scroll", {
        role: "aside.ideas", max: { h: "15lines" }, variant: "bar",
        children: [group("as-list", rows)],
      }));
    } else if (library) {
      children.push(label("as-empty", "Keep an idea to find it here from any chat."));
    }
  }
  if (view.undo) children.push(group("as-notice", [
    label("as-removed", `Dismissed ${view.undo}`), button("undo", "Undo", `Restore ${view.undo}`),
  ]));
  return jsx("el", {
    tag: "section", role: "aside", aria: "Aside", class: `as-root ${expanded ? "as-open" : "as-compact"}`, children,
  });
}
