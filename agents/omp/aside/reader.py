#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["tern-sdk==0.2.0"]
# ///
"""Overview's Tern surface. The chat owns the content; this pane owns navigation."""

from __future__ import annotations

from collections.abc import Callable
from datetime import datetime
from functools import partial
import json
import os
import re
import select
import socket
import sys
from typing import Any, Literal

import tern_sdk as tern
from tern_sdk import ui

Record = dict[str, Any]
Command = Callable[[], None]
MODEL = "openai-codex/gpt-6.1-terra (medium)"
KINDS = {"user": "Request", "answer": "Answer", "note": "Note"}
FILTERS = {"requests": "Requests", "sources": "All", "notes": "Notes"}
SCROLL: dict[str, Literal["line-up", "line-down", "start", "end", "page-up", "page-down"]] = {
    "up": "line-up", "down": "line-down", "home": "start", "end": "end",
    "page_up": "page-up", "page_down": "page-down", "space": "page-down",
}


def identity(item: Record) -> str:
    if "key" in item:
        return f"source-{item['key']}"
    return f"item-{item.get('origin', 'local')}-{item['id']}"


def click(command: Command) -> Callable[[tern.ActionEvent], None]:
    def handle(_event: tern.ActionEvent) -> None:
        command()
    return handle


def heading(label: str, key: str = "label") -> ui.Node:
    return ui.text([ui.span(label, "strong")], wrap="word", key=key)


def has_images(text: str) -> bool:
    # Tern resolves Markdown images (including remote URLs and local files) on draw.
    return "![" in text or bool(re.search(r"<\s*(img|picture)\b", text, re.I))


def prose(text: str, key: str = "body", *, plain: bool = False) -> ui.Node:
    if plain or has_images(text):
        return ui.text(text, wrap="word", max={"w": "72ch"}, key=key)
    return ui.md(text, max={"w": "72ch"}, key=key)


def source_label(source: Record) -> str:
    label = KINDS[source["kind"]]
    if source["at"]:
        local = datetime.fromisoformat(source["at"]).astimezone()
        label += local.strftime(" · %d %b %Y · %H:%M")
    return label


class Reader:
    def __init__(self, send: Callable[[bytes], None]):
        self.send = send
        self.view: Record = {}
        self.keys: dict[str, Command] = {}
        self.closed = False
        self.dirty = True
        self.reveal: str | None = None
        self.page = "brief"
        self.detail: str | None = None
        self.source: str | None = None
        self.reading: Record | None = None
        self.cursor: str | None = None
        self.plain = False

    def receive(self, frame: Record) -> None:
        view = frame["view"]
        self.revision = frame["revision"]
        self.sources = {s["key"]: s for s in view["sources"]}
        self.updated = datetime.fromisoformat(view["updatedAt"]).astimezone() if view["updatedAt"] else None
        self.items = {identity(i): i for group in (view["items"], view["topics"], view["kept"]) for i in group}
        current = {i["id"] for i in view["topics"]}
        self.earlier = [i for i in view["items"] if i["id"] not in current]
        if frame["show"] or not self.view:
            self.show("kept" if view["library"] else "brief")
        self.view = view
        # Never change pages on an automatic refresh. An explicit hide or unkeep
        # can, however, remove the very object under the reader.
        if self.detail and self.detail not in self.items:
            self.show(self.page)
        if self.source:
            if self.source not in self.sources:
                self.back()
            elif (reading := view.get("reading")) and reading["key"] == self.source:
                self.reading = reading
            self.loading = False
        self.dirty = True

    def act(self, kind: str, item: Record | None = None) -> None:
        action: Record = {"type": kind}
        if item is not None:
            if kind == "source":
                action["key"] = item["key"]
            else:
                action["id"] = item["id"]
                if "origin" in item:
                    action["origin"] = item["origin"]
        self.send((json.dumps({"revision": self.revision, "action": action}) + "\n").encode())

    def navigate(self, cursor: str | None = None) -> None:
        self.cursor = cursor
        self.reveal = cursor or "head"
        self.dirty = True

    def show(self, page: str) -> None:
        self.page = page
        self.detail = self.source = self.reading = None
        self.navigate()

    def enter(self, row: Record) -> None:
        self.plain = False
        if "key" in row:
            self.source = row["key"]
            self.reading = None
            self.loading = True
            self.act("source", row)
        else:
            self.detail = identity(row)
        self.navigate()

    def back(self) -> None:
        if self.source:
            target = f"source-{self.source}"
            self.source = self.reading = None
        elif self.detail:
            target = self.detail
            self.detail = None
        else:
            self.show("brief")
            return
        self.navigate(target if any(identity(row) == target for row in self.rows()) else None)

    def rows(self) -> list[Record]:
        if self.detail:
            return [self.sources[k] for k in self.items[self.detail].get("sources", []) if k in self.sources]
        if self.page == "earlier":
            return self.earlier
        if self.page == "kept":
            return self.view["kept"]
        if self.page == "brief":
            return self.view["topics"]
        if self.page == "sources":
            return self.view["sources"]
        kind = "user" if self.page == "requests" else "note"
        return [s for s in self.view["sources"] if s["kind"] == kind]

    def filter(self, event: tern.SelectEvent) -> None:
        if event.item in FILTERS:
            self.show(event.item)

    def toggle_text(self) -> None:
        self.plain = not self.plain
        self.dirty = True

    def close(self) -> None:
        self.closed = True

    def key(self, key: tern.Key, surface: tern.Surface) -> None:
        if key.ctrl and key.name == "c":
            self.close()
        elif key.ctrl or key.meta or key.alt:
            return
        elif command := self.keys.get(key.name):
            command()
        elif key.name in ("escape", "q"):
            self.close()
        elif key.name in SCROLL:
            surface.scroll("main", SCROLL[key.name])
        elif not self.source and self.page in FILTERS and key.name in ("left", "right"):
            pages = tuple(FILTERS)
            step = 1 if key.name == "right" else -1
            self.show(pages[(pages.index(self.page) + step) % len(pages)])
        elif not self.source and self.view and key.name in ("tab", "enter") and (rows := self.rows()):
            pos = next((i for i, row in enumerate(rows) if identity(row) == self.cursor), None)
            if key.name == "enter":
                self.enter(rows[pos or 0])
            else:
                step = -1 if key.shift else 1
                index = (pos + step) % len(rows) if pos is not None else -1 if key.shift else 0
                self.navigate(identity(rows[index]))

    def button(self, name: str, text: str, run: Command, shortcut: str = "", *,
               icon: ui.IconName | None = None, variant: ui.ButtonVariant = "quiet",
               hint: str | None = None) -> ui.Node:
        if shortcut:
            self.keys[shortcut] = run
        keys = ["esc" if shortcut == "escape" else shortcut] if shortcut else None
        return ui.button(text, key=name, role=f"overview.{name}", icon=icon, size="sm", keys=keys,
                         variant=variant, title=hint, aria=hint or text, on_click=click(run))

    def header(self, title: str, *controls: ui.Node) -> ui.Node:
        back = None
        if self.page != "brief" or self.detail or self.source:
            back = self.button("back", "Back", self.back, "escape", icon="arrow-left")
        return ui.row(back, ui.text([ui.span(title, "title")], grow=1, wrap="word", key="title"),
                      *controls, gap="sm", wrap=True, align="center", key="head")

    def row(self, item: Record) -> ui.Node:
        key = identity(item)
        selected = self.cursor == key
        run = partial(self.enter, item)
        if "key" in item:
            caption, text = source_label(item), item["title"]
        else:
            caption, text = item["title"], item["why"]
        if self.page == "brief" and not self.detail:
            count = sum(k in self.sources for k in item["sources"])
            label = "Read more" if not count else f"Read · {count} source{'s' if count != 1 else ''}"
            return ui.card(
                ui.text([ui.span(f"{item['id']:02}  ", "muted mono"), ui.span(caption, "strong")],
                        wrap="word", key="title"),
                prose(text, "why"),
                ui.row(self.button("read", label, run, icon="chev-r", hint=f"Read {caption}"), key="link"),
                selected=selected, role="overview.topic", key=key,
            )
        style = "accent" if selected else "muted" if "key" in item else "strong"
        return ui.row(
            ui.col(ui.text([ui.span(caption, style)], wrap="word", key="caption"),
                   ui.text(text, wrap="word", lines=3, key="preview"), gap="xs", grow=1, basis=0, key="copy"),
            ui.icon("chev-r", tone="accent" if selected else "muted", key="arrow"),
            align="center", gap="sm", key=key, role="overview.source" if "key" in item else "overview.item",
            aria=f"Read {caption}: {text}", on_click=click(run),
        )

    def brief(self) -> list[ui.Node]:
        v = self.view
        tools = []
        if self.earlier:
            tools.append(self.button("earlier", f"Earlier · {len(self.earlier)}", partial(self.show, "earlier"), "e"))
        tools.append(self.button("kept", "Kept", partial(self.show, "kept"), "s", icon="save"))
        body = [self.header("Overview", *tools)]
        if not v["enabled"]:
            body.append(ui.col(
                heading("Updates paused"),
                ui.text(f"Use {MODEL} to update this overview after replies.", tone="muted", wrap="word", key="info"),
                ui.row(self.button("resume", "Enable updates", partial(self.act, "retry"), icon="play", variant="default"), key="tools"),
                gap="sm", key="paused"))
        elif v["status"] == "error":
            last = " Showing the last overview." if v["updatedAt"] else ""
            body.append(ui.card(
                heading("Update failed"), ui.text(f"Couldn’t update with {MODEL}.{last}", wrap="word", key="reason"),
                ui.row(self.button("retry", "Retry", partial(self.act, "retry"), "r", icon="repeat", variant="default"), key="tools"),
                tone="error", key="error"))

        requests = any(s["kind"] == "user" for s in v["sources"])
        originals = None
        if self.sources:
            originals = self.button("originals", "Opening requests" if requests else "All sources",
                                    partial(self.show, "requests" if requests else "sources"), "p", icon="history")
        body.append(ui.col(
            heading("Goal · set by you" if v["pinned"] else "Goal · paraphrased" if v["goal"] else "Goal"),
            ui.text(v["goal"], wrap="word", measure="prose", key="goal") if v["goal"] else None,
            ui.row(originals,
                   self.button("goal", "Change goal…" if v["goal"] else "Set goal…", partial(self.act, "goal"), "g",
                               icon="pen", hint="Edit the goal in chat. Clear it to use the summary again."),
                   wrap=True, gap="sm", key="controls"),
            gap="sm", key="intent"))
        for field, label in (("takeaway", "What we learned"), ("changed", "What changed"), ("open", "Still open")):
            if v[field]:
                body.append(ui.col(heading(label), prose(v[field]), gap="sm", key=field))
        if v["topics"]:
            body.append(ui.rule("In depth", key="topics"))
        elif not any(v[k] for k in ("takeaway", "changed", "open")):
            if v["status"] == "updating":
                body.append(ui.col(ui.spinner("Reading this chat", key="progress"),
                                   ui.skeleton("text", lines=4, key="lines"), gap="md", key="loading"))
            elif v["enabled"] and v["status"] == "idle":
                body.append(ui.empty(title="No overview yet", text="The overview updates after a reply. You can set the goal now.",
                                     variant="inline", key="empty"))
        return body

    def index(self, rows: list[Record]) -> list[ui.Node]:
        if self.page in FILTERS:
            body = [self.header("Sources"), ui.tabs(
                [{"id": k, "label": label} for k, label in FILTERS.items()], active=self.page,
                on_select=self.filter, key="filter", role="overview.filter")]
            if self.page == "requests" and rows:
                body.append(ui.text("From the start of this chat, in order.", tone="muted", key="order"))
            empty = f"No {FILTERS[self.page].lower()} in this chat" if self.page != "sources" else "No sources yet"
        elif self.page == "kept":
            body = [self.header("Kept across chats")]
            empty = "Open a topic and choose Keep to find it here."
        else:
            body = [self.header("Earlier notes and topics")]
            empty = "No earlier items in this chat"
        if not rows:
            body.append(ui.empty(title=empty, variant="inline", key="empty"))
        return body

    def topic(self, item: Record, rows: list[Record]) -> list[ui.Node]:
        saved = "origin" in item or any(k["origin"] == self.view["origin"] and k["id"] == item["id"] for k in self.view["kept"])
        controls = [self.button("unkeep" if saved else "keep", "Unkeep" if saved else "Keep",
                                partial(self.act, "keep", item), "k", icon="save")]
        if "origin" not in item:
            controls.append(self.button("hide", "Hide", partial(self.act, "hide", item), "h",
                                        icon="eye-off", hint="Hide from this overview"))
        title = "Kept" if "origin" in item else f"Earlier · {item['id']:02}" if self.page == "earlier" else f"Topic {item['id']:02}"
        body = [self.header(title, *controls), heading(item["title"], "title"), prose(item["why"], "why"),
                ui.col(ui.row(
                    self.button("reference", "Discuss", partial(self.act, "reference", item), "d", variant="primary"),
                    self.button("ask", "Ask aside", partial(self.act, "ask", item), "a"),
                    self.button("launch", "New session", partial(self.act, "launch", item), "n", icon="open"),
                    gap="sm", wrap=True, key="tools"),
                    ui.text("These actions prepare a draft. Nothing is sent.", tone="muted", wrap="word", key="hint"),
                    gap="xs", key="actions"),
                prose(item["body"])]
        if rows:
            body.append(ui.rule("Sources", key="sources"))
        return body

    def original(self, rows: list[Record]) -> list[ui.Node]:
        source = self.sources[self.source]
        body = [self.header(source_label(source)), heading(source["title"], "title")]
        pos = next((i for i, s in enumerate(rows) if s["key"] == self.source), None)
        controls = []
        if pos is not None and len(rows) > 1:
            if pos:
                controls.append(self.button("previous", "Previous", partial(self.enter, rows[pos - 1]), "["))
            controls.append(ui.text(f"{pos + 1} of {len(rows)}", tone="muted", key="position"))
            if pos + 1 < len(rows):
                controls.append(self.button("next", "Next", partial(self.enter, rows[pos + 1]), "]"))
        if self.reading and source["kind"] != "user" and not has_images(self.reading["text"]):
            controls.append(self.button("format", "Formatted" if self.plain else "Plain text", self.toggle_text, "t"))
        if controls:
            body.append(ui.row(*controls, align="center", gap="sm", wrap=True, key="controls"))
        if self.reading:
            body.append(prose(self.reading["text"], plain=self.plain or source["kind"] == "user"))
        elif self.loading:
            body.append(ui.spinner("Opening source", key="loading"))
        else:
            body.append(ui.empty(self.button("reload", "Try again", partial(self.enter, source), "r"),
                                 title="Source not loaded", variant="inline", key="retry"))
        return body

    def dock(self, brief: bool, selectable: bool) -> list[ui.Node]:
        v = self.view
        dock = []
        if v.get("undo") and self.page != "kept":
            dock.append(ui.row(ui.text(f"Hidden: {v['undo']}", grow=1, basis=0, truncate="end", key="title"),
                               self.button("undo", "Undo", partial(self.act, "undo"), "u", icon="undo"),
                               align="center", gap="sm", key="hidden"))
        parts = []
        if self.page != "kept":
            if v["status"] == "updating":
                parts.append(ui.seg("", ui.spinner("Updating", key="spinner"), key="busy", priority=8))
            elif not v["enabled"] or v["status"] == "error":
                parts.append(ui.seg("Paused" if not v["enabled"] else "Update failed", tone="warning", key="state", priority=8))
            elif self.updated and not v["fresh"]:
                parts.append(ui.seg("Out of date", tone="warning", key="state", priority=8))
            if self.updated:
                fmt = "%H:%M" if self.updated.date() == datetime.now().date() else "%d %b %H:%M"
                parts.append(ui.seg(f"Updated {self.updated.strftime(fmt)}", title=self.updated.strftime("%c"),
                                    key="date", priority=5))
        if self.page in FILTERS and not self.source:
            parts.append(ui.seg([ui.span("left", "key"), ui.span("right", "key"), " filter"], key="filters"))
        if selectable:
            parts.append(ui.seg([ui.span("tab", "key"), " select   ", ui.span("enter", "key"), " read"], key="keys"))
        if brief and v["enabled"]:
            if v["status"] == "idle":
                parts.append(ui.seg("", self.button("refresh", "", partial(self.act, "retry"), "r", icon="repeat",
                                                   hint=f"Refresh with {MODEL}"), side="right", key="refresh", priority=4))
            parts.append(ui.seg("", self.button("pause", "Pause", partial(self.act, "pause"), icon="pause",
                                               hint="Pause automatic updates"), side="right", key="pause", priority=7))
        parts.append(ui.seg("", self.button("close", "Close", self.close, "q"), side="right", key="close", priority=9))
        dock.append(ui.status(*parts, key="status"))
        return dock


def render(reader: Reader) -> dict[str, list[ui.Node]]:
    """Build the current native view without contacting Tern or the chat."""
    reader.keys.clear()
    if not reader.view:
        return {"main": [ui.spinner("Connecting to chat", key="connecting"), ui.skeleton("text", lines=3, key="loading")]}
    rows = reader.rows()
    brief = reader.page == "brief" and not reader.detail and not reader.source
    if reader.source:
        body = reader.original(rows)
    elif reader.detail:
        body = reader.topic(reader.items[reader.detail], rows)
    elif brief:
        body = reader.brief()
    else:
        body = reader.index(rows)
    # Top-level keys anchor the reader at the same paragraph or topic when text above changes.
    if not reader.source:
        body.extend(reader.row(row) for row in rows)
    return {"main": body, "dock": reader.dock(brief, bool(rows) and not reader.source)}


def run(path: str) -> int:
    # Never inherit protocol recording for a surface that can show private messages.
    os.environ.pop("TERN_TSP_RECORD", None)
    session = tern.connect(app="overview", timeout=3)
    if session is None:
        return 1
    with session, session.open(mode="screen", title="Overview", font="sans", keep=False, closable=True) as surface, \
            socket.socket(socket.AF_UNIX) as peer:
        reader = Reader(peer.sendall)
        peer.settimeout(3)
        surface.render(render(reader))
        peer.connect(path)
        pending = bytearray()
        while not reader.closed and not session.closed and not surface.closed:
            ready, _, _ = select.select([peer], [], [], 0)
            if ready:
                chunk = peer.recv(256 * 1024)
                if not chunk:
                    return 0
                start = len(pending)
                pending.extend(chunk)
                while (end := pending.find(b"\n", start)) != -1:
                    reader.receive(json.loads(pending[:end]))
                    del pending[:end + 1]
                    start = 0
            if reader.dirty:
                surface.render(render(reader))
                reader.dirty = False
                if reader.reveal:
                    surface.reveal("main." + reader.reveal, "start" if reader.reveal == "head" else "nearest")
                    reader.reveal = None
            event = session.poll(0 if ready else 0.06)
            if isinstance(event, tern.Key):
                reader.key(event, surface)
            elif isinstance(event, tern.ErrorEvent):
                return 1
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(run(sys.argv[1]))
    except (OSError, ValueError):
        # The host reports connection failures. Never print an event or a chat payload.
        raise SystemExit(1) from None
