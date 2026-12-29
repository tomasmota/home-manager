import { jsx, type JSXNode } from "@oh-my-pi/pi-tui";
import { installNativeStylesheet } from "@oh-my-pi/pi-tui/native/stylesheets";
import type { Action, Issue, Merge, View } from "./model.ts";
import css from "./view.css" with { type: "text" };

installNativeStylesheet("work-links", css);

type Act = (action: Action) => void;
type Tone = "muted" | "good" | "pending" | "bad" | "info";
type Status = { label: string; tone: Tone };
type Item = { source: Issue | Merge; name: string; url?: URL; status: Status };

// Keep remote prose out of markup, action names and CSS.
function plain(value = ""): string {
  return Bun.stripANSI(value.slice(0, 2048))
    .replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, " ")
    .replace(/!?\[([^\]]*)\]\((?:[^()]|\([^()]*\))*\)/g, "$1")
    .replace(/<[^<>]*>|\b[a-z][a-z\d.+-]*:\S+|[*`]|~~|__/gi, "")
    .replace(/\s+/g, " ").trim();
}

function web(raw?: string): URL | undefined {
  if (!raw?.startsWith("https://") || /[\s\\\p{C}]/u.test(raw)) return;
  const url = URL.parse(raw);
  if (url && !url.username && !url.password) return url;
}

function status(source: Issue | Merge, view: View): Status {
  if ("key" in source && source.status) return { label: plain(source.status), tone: "muted" };
  if (source.error) return { label: source.title ? "Stale" : "Unavailable", tone: "pending" };
  if (!("key" in source)) {
    if (source.state === "merged") return { label: "Merged", tone: "info" };
    if (source.state === "closed") return { label: "Closed", tone: "muted" };
    const reason = plain(source.blockers?.[0]);
    if (source.state === "blocked") return { label: reason || "Blocked", tone: "bad" };
    if (reason || source.state === "waiting") return { label: reason || "Waiting", tone: "pending" };
    if (source.state === "ready") return view.stale
      ? { label: "Unverified", tone: "pending" } : { label: "Ready", tone: "good" };
  }
  return { label: view.loading ? "Checking" : "Unknown", tone: "muted" };
}

function item(source: Issue | Merge, view: View): Item {
  const url = web(source.url);
  if ("key" in source) return { source, url, name: plain(source.key), status: status(source, view) };
  const match = url?.pathname.match(/^\/(?:[\w.-]+\/)+([\w.-]+)\/-\/merge_requests\/(\d+)\/?$/);
  if (!match) return { source, name: "MR", status: { label: "Invalid link", tone: "pending" } };
  return { source, url, name: `${match[1]} !${match[2]}`, status: status(source, view) };
}

function group(cls: string, children: JSXNode[], key?: string): JSXNode {
  return jsx("el", { tag: "div", class: cls, children, key });
}

function label(cls: string, text: string, title?: string): JSXNode {
  return jsx("el", { tag: "span", class: cls, text, title });
}

function link(kind: "ticket" | "mr" | "pipeline", text: string, url?: URL): JSXNode {
  return jsx("el", {
    tag: url ? "button" : "span", class: `wl-link wl-${kind}`, role: `work-links.${kind}`,
    text, href: url?.href, title: url?.href ?? text, aria: text,
    actions: url && { click: "open", menu: ["open", "copy"] },
  });
}

function button(text: string, action: Action, act: Act, title: string, busy = false): JSXNode {
  const id = `work-links.${action.type}`;
  return jsx("el", {
    tag: "button", class: `wl-action wl-${action.type}`, role: id, text, title, aria: title,
    actions: busy ? undefined : { click: id },
    onAction: (clicked: string) => { if (!busy && clicked === id) act(action); },
  });
}

function summary(entry: Item, mode: "compact" | "detail"): JSXNode {
  const { name, url, source, status } = entry;
  const ticket = "key" in source;
  const state = ticket && mode === "compact"
    ? jsx("el", {
      tag: "span", class: "wl-phase", title: status.label, aria: status.label,
      attrs: { role: "img", "data-category": source.statusCategory ?? "unknown" },
    })
    : label(`wl-state wl-${status.tone}${ticket ? "" : " wl-dot"}`, status.label, status.label);
  return group("wl-pair", [link(ticket ? "ticket" : "mr", name, url), state], url?.href ?? name);
}

// The composer can be narrower than the pane. Container queries select both
// the visible references and their exact overflow count at that width.
function compact(items: Item[]): JSXNode {
  const children = items.slice(0, 3).map(entry => summary(entry, "compact"));
  for (let n = 1; n <= 3 && n < items.length; n++) {
    const hidden = items.length - n;
    children.push(label(`wl-count wl-after-${n}`, `+${hidden}`, `${hidden} more merge request${hidden === 1 ? "" : "s"}`));
  }
  return group("wl-summary", children);
}

function detail(entry: Item, act: Act): JSXNode {
  const { source, name, url } = entry;
  const title = plain(source.title);
  const remove: Action = "key" in source ? { type: "unpin-ticket" } : { type: "unpin-mr", url: source.url };
  const children = [group("wl-line", [
    summary(entry, "detail"),
    title && label("wl-title", title, title),
    button("×", remove, act, `Unpin ${name} from this conversation`),
  ])];
  if (source.error) children.push(label("wl-error", plain(source.error)));
  if ("key" in source) {
    const comment = plain(source.comment);
    if (comment) children.push(jsx("el", {
      tag: "div", class: "wl-comment", role: "work-links.comment", title: comment,
      children: [label("wl-caption", "Latest comment"), label("wl-quote", comment)],
    }));
  } else {
    const checks: JSXNode[] = [];
    const pipeline = web(source.pipelineUrl);
    if (source.pipeline || pipeline) {
      checks.push(link("pipeline", `Pipeline: ${plain(source.pipeline) || "unknown"}`,
        pipeline?.origin === url?.origin ? pipeline : undefined));
    }
    if (source.approvals) checks.push(label("wl-approvals", `Approvals: ${plain(source.approvals)}`));
    const reasons = source.blockers?.map(plain).filter(reason => reason && reason !== entry.status.label).join(" · ");
    if (reasons) checks.push(label("wl-error", reasons, reasons));
    if (checks.length) children.push(group("wl-checks", checks));
  }
  return group("wl-entry", children, url?.href ?? name);
}

export function render(view: View, act: Act): JSXNode {
  const items = view.ticket ? [item(view.ticket, view)] : [];
  for (const mr of view.mrs) items.push(item(mr, view));
  const partial = view.discoveryError || items.some(entry => entry.source.error);
  const warning = view.stale ? "Stale" : partial && items.some(entry => !entry.source.error) ? "Partial" : "";
  const { expanded, loading } = view;
  const head = group("wl-head", [
    expanded ? group("wl-tools", [
      button("Edit links", { type: "edit" }, act, "Add or change work links"),
      button(loading ? "Checking…" : "Refresh", { type: "refresh" }, act, "Refresh work links", loading),
      view.ticket && button("Draft Jira update", { type: "draft" }, act, "Prepare a draft without posting"),
    ]) : compact(items),
    group("wl-tail", [
      warning && label("wl-error", warning),
      loading && !expanded && jsx("spinner", { style: "dots", title: "Refreshing" }),
      button(expanded ? "Less" : "Details", { type: "toggle" }, act, expanded ? "Hide details" : "Show details"),
    ]),
  ]);
  const children = [head];
  if (expanded) {
    const details = items.map(entry => detail(entry, act));
    if (view.discoveryError) details.push(label("wl-search-error wl-error", `MR search unavailable: ${plain(view.discoveryError)}`));
    children.push(jsx("scroll", {
      role: "work-links.details", variant: "fade", max: { h: "13lines" }, children: details,
    }));
  }
  return jsx("el", { tag: "section", class: expanded ? "wl wl-expanded" : "wl", role: "work-links", aria: "Work links", children });
}
