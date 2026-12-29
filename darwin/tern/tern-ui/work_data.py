#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = []
# ///
"""Read-only data for the MR board and the conversation's pinned work links."""

from __future__ import annotations

import html
import json
import re
import sqlite3
import subprocess
import sys
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from html.parser import HTMLParser
from http.client import HTTPException
from pathlib import Path
from typing import Any, Iterator
from urllib.parse import quote

Row = dict[str, Any]
TICKET = re.compile(r"\b([A-Z][A-Z0-9]{1,9}-\d+)\b")
JIRA_LINK = re.compile(r'href="(https?://[^"]*/browse/([A-Z][A-Z0-9]{1,9}-\d+)[^"]*)"')
PIN_KEY = re.compile(r"[A-Z][A-Z0-9]{1,9}-[1-9][0-9]{0,9}")
JIRA_SITE = r"[A-Za-z0-9][A-Za-z0-9-]{0,62}\.atlassian\.net"
HOST = r"[A-Za-z0-9.-]+"
SLUG = r"(?!\.{1,2}/)[A-Za-z0-9_.-]+"
MR_URL = re.compile(rf"https://({HOST})/({SLUG}(?:/{SLUG})+)/-/merge_requests/([1-9][0-9]{{0,9}})")
ACTIVE = {"running", "pending", "created", "scheduled", "preparing", "waiting_for_resource"}
FAILED = {"failed", "canceled"}
HARD_MERGE = {"conflict", "requested_changes"}
MAX_MRS = 20
MAX_URL = 2048
TIMEOUT = 8
MAX_RESPONSE = 8 * 1024 * 1024


class ReadError(RuntimeError):
    """An error safe to display, never raw subprocess, credential or HTTP content."""


def _mapping(value: Any) -> Row:
    return value if isinstance(value, dict) else {}


def _text(value: Any, limit: int) -> str:
    if not isinstance(value, str):
        return ""
    line = " ".join(value[:4096].split())
    line = "".join(c for c in line if c.isprintable())
    return line if len(line) <= limit else line[:limit - 1] + "…"


def glab(path: str) -> Any:
    # Never resolve a host from the conversation's checkout, or pass glab a URL.
    try:
        result = subprocess.run(["glab", "api", "--method", "GET", path], cwd="/",
                                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, timeout=TIMEOUT, check=True)
        if len(result.stdout) > MAX_RESPONSE:
            raise ReadError("GitLab response too large")
        return json.loads(result.stdout)
    except FileNotFoundError:
        raise ReadError("glab not found on PATH") from None
    except subprocess.TimeoutExpired:
        raise ReadError("GitLab timed out") from None
    except (OSError, subprocess.CalledProcessError):
        raise ReadError("GitLab read failed; check glab sign-in and access") from None
    except (ValueError, RecursionError):
        raise ReadError("Invalid GitLab response") from None


def empty_mr(row: Row, error: str | None = None) -> Row:
    full = _mapping(row.get("references")).get("full")
    author = _mapping(row.get("author"))
    return {
        "ref": str(full or f"!{row.get('iid', '?')}"), "iid": row.get("iid"),
        "title": str(row.get("title") or ""), "branch": str(row.get("source_branch") or ""),
        "url": str(row.get("web_url") or ""), "state": str(row.get("state") or "unknown"),
        "draft": bool(row.get("draft") or row.get("work_in_progress")),
        "updated": str(row.get("updated_at") or ""),
        "pipeline": None, "pipeline_url": None, "merge": "unknown", "sha": None,
        "approvals": None, "required": None, "approval_error": None,
        "conflicts": None, "threads": None, "error": error, "tickets": {},
        "author": str(author.get("name") or author.get("username") or "Unknown author"),
    }


def merge_request(row: Row, *, render_html: bool = True) -> Row:
    """Enrich a board row or a URL pin; keep the row even if a detail read fails."""
    item = empty_mr(row)
    pid, iid = row["project_id"], row["iid"]
    path = f"projects/{quote(str(pid), safe='')}/merge_requests/{iid}"
    try:
        if type(iid) is not int or iid <= 0 or pid in (".", ".."):
            raise ReadError("Invalid GitLab reference")
        detail = glab(path + ("?render_html=true" if render_html else ""))
        if not isinstance(detail, dict) or not detail:
            raise ReadError("Invalid merge request response")
        if row.get("web_url") and detail.get("web_url") != row["web_url"]:
            raise ReadError("GitLab returned a different merge request")
    except ReadError as exc:
        item["error"] = item["approval_error"] = str(exc)
        return item

    pipe = _mapping(detail.get("head_pipeline"))
    diff = _mapping(detail.get("diff_refs"))
    draft = detail.get("draft", detail.get("work_in_progress"))
    sha = detail.get("sha") or diff.get("head_sha")
    item.update(
        ref=str(_mapping(detail.get("references")).get("full") or item["ref"]),
        title=str(detail.get("title") or item["title"]),
        branch=str(detail.get("source_branch") or item["branch"]),
        url=str(detail.get("web_url") or item["url"]),
        state=str(detail.get("state") or "unknown"),
        draft=(draft or detail.get("work_in_progress") is True) if isinstance(draft, bool) else None,
        updated=str(detail.get("updated_at") or item["updated"]),
        pipeline=pipe.get("status") if isinstance(pipe.get("status"), str) else None,
        pipeline_url=pipe.get("web_url"),
        merge=str(detail.get("detailed_merge_status") or detail.get("merge_status") or "unknown"),
        sha=sha if isinstance(sha, str) else None,
        conflicts=detail.get("has_conflicts"),
        threads=detail.get("blocking_discussions_resolved"),
    )
    # Only the title names the MR's ticket. GitLab also links key-shaped prose in descriptions.
    for url, key in JIRA_LINK.findall(str(detail.get("title_html") or "")):
        item["tickets"].setdefault(key, html.unescape(url))
    if item["state"] in {"merged", "closed"}:
        return item
    try:
        data = _mapping(glab(path + "/approvals"))
        required, approvals = data.get("approvals_required"), data.get("approved_by")
        if (type(required) is not int or required < 0 or not isinstance(approvals, list)
                or any(not isinstance(approval, dict) for approval in approvals)):
            raise ReadError("Incomplete GitLab approvals")
        if len(approvals) >= required and (data.get("approvals_left") or data.get("approved") is False):
            raise ReadError("GitLab approval rules not satisfied")
        item.update(approvals=len(approvals), required=required)
    except ReadError as exc:
        item["approval_error"] = str(exc)
    return item


def blockers(item: Row) -> list[str]:
    """Every reason a direct merge is unsafe or unknown."""
    pipe = (item["pipeline"] or "").lower()
    bad: list[str] = []
    if item["error"]: bad.append("detail unavailable")
    if item["state"] != "opened": bad.append(f"state {item['state']}")
    if item["draft"] is not False: bad.append("draft" if item["draft"] else "draft status unknown")
    if not item["iid"]: bad.append("IID unknown")
    if not item["sha"]: bad.append("head SHA unknown")
    if item["conflicts"] is not False:
        bad.append("conflict state unknown" if item["conflicts"] is None else "conflicts")
    if item["threads"] is not True:
        bad.append("threads unknown" if item["threads"] is None else "threads unresolved")
    if pipe not in {"success", "skipped"}: bad.append(f"CI {pipe or 'unknown'}")
    have, need = item["approvals"], item["required"]
    if have is None: bad.append("approvals unknown")
    elif need is None: bad.append("required approvals unknown")
    elif have < need:
        bad.append(f"Needs {need - have} approval{'s' if need - have != 1 else ''}")
    merge = item["merge"]
    # Do not repeat a GitLab status that only restates the more specific blocker.
    if merge != "mergeable" and not (
            (merge == "not_approved" and have is not None and need is not None and have < need)
            or (merge == "conflict" and item["conflicts"] is True)
            or (merge in {"ci_still_running", "ci_must_pass"} and (pipe in ACTIVE or pipe in FAILED))):
        bad.append("merge status unknown" if merge == "unknown" else merge.replace("_", " "))
    return bad


def state(item: Row, reasons: list[str] | None = None) -> tuple[str, str, str]:
    """Board bucket, row label and tone. Only empty blockers allow ready."""
    if not (blockers(item) if reasons is None else reasons):
        return "ready", "ready", "success"
    pipe = (item["pipeline"] or "").lower()
    if (pipe in FAILED or item["conflicts"] is True or item["threads"] is False
            or item["merge"] in HARD_MERGE or item["state"] != "opened"):
        tone = "error" if pipe in FAILED or item["conflicts"] is True else "warning"
        return "blocked", "blocked", tone
    if (item["error"] or not item["pipeline"] or item["merge"] == "unknown"
            or item["approvals"] is None or item["required"] is None or item["draft"] is None
            or item["conflicts"] is None or item["threads"] is None or not item["sha"]):
        return "unknown", "unknown", "warning"
    return "waiting", "waiting", "pending"


# omp owns the rotating refresh token. Never refresh it or send it to a site URL.
ATLASSIAN_MCP = "https://mcp.atlassian.com/v2/mcp"
OMP_AUTH_DB = Path.home() / ".omp" / "agent" / "agent.db"


def _mcp_token() -> str:
    try:
        with closing(sqlite3.connect(f"{OMP_AUTH_DB.as_uri()}?mode=ro", uri=True, timeout=5)) as db:
            row = db.execute(
                "SELECT data FROM auth_credentials WHERE provider = ? AND disabled_cause IS NULL"
                " ORDER BY updated_at DESC LIMIT 1",
                (f"mcp_oauth:profile:default:{ATLASSIAN_MCP}",)).fetchone()
        data = _mapping(json.loads(row[0])) if row else {}
        if not data.get("access"):
            raise ReadError("No Atlassian sign-in in omp")
        if float(data.get("expires") or 0) / 1000 < time.time() + 60:
            raise ReadError("Atlassian sign-in expired; use an Atlassian tool in omp to renew it")
        return str(data["access"])
    except (sqlite3.Error, ValueError, TypeError):
        raise ReadError("Cannot read omp's Atlassian sign-in") from None


def _mcp(token: str, body: Row, session: str | None = None) -> tuple[Any, str | None]:
    request = urllib.request.Request(ATLASSIAN_MCP, data=json.dumps(body).encode(), headers={
        "Content-Type": "application/json", "Accept": "application/json, text/event-stream"})
    request.add_unredirected_header("Authorization", f"Bearer {token}")
    if session:
        request.add_unredirected_header("Mcp-Session-Id", session)
    try:
        with urllib.request.urlopen(request, timeout=TIMEOUT) as response:
            raw = response.read(MAX_RESPONSE + 1)
            session = response.headers.get("Mcp-Session-Id") or session
        if len(raw) > MAX_RESPONSE:
            raise ReadError("Atlassian response too large")
        if "id" not in body:  # a notification has no reply
            return None, session
        # The reply is one server-sent event or plain JSON.
        text = raw.decode()
        payload = next((line[5:] for line in text.splitlines() if line.startswith("data:")), text)
        return json.loads(payload), session
    except urllib.error.HTTPError as exc:
        raise ReadError(f"Atlassian MCP returned HTTP {exc.code}") from None
    except (OSError, HTTPException, ValueError, RecursionError):
        raise ReadError("Atlassian MCP unavailable") from None


class Atlassian:
    def __init__(self) -> None:
        self.token = _mcp_token()
        self.id = 1
        _, self.session = _mcp(self.token, {"jsonrpc": "2.0", "id": self.id, "method": "initialize",
            "params": {"protocolVersion": "2025-06-18", "capabilities": {},
                       "clientInfo": {"name": "work-links", "version": "1"}}})
        if not self.session:
            raise ReadError("Atlassian MCP gave no session")
        _mcp(self.token, {"jsonrpc": "2.0", "method": "notifications/initialized"}, self.session)

    def call(self, name: str, **arguments: Any) -> Any:
        self.id += 1
        reply, self.session = _mcp(self.token, {"jsonrpc": "2.0", "id": self.id, "method": "tools/call",
            "params": {"name": name, "arguments": arguments}}, self.session)
        result = _mapping(_mapping(reply).get("result"))
        if not result or result.get("isError"):
            raise ReadError("Jira lookup failed; check site, issue key and access")
        payload = result.get("structuredContent")
        if payload is None:
            try:
                payload = json.loads(result["content"][0]["text"])
            except (KeyError, IndexError, TypeError, ValueError, RecursionError):
                raise ReadError("Invalid Atlassian response") from None
        return payload.get("data", payload) if isinstance(payload, dict) else payload


def jira_summaries(site: str, keys: list[str]) -> dict[str, str]:
    """Board JQL lookup; only keys matched by TICKET enter this query."""
    data = Atlassian().call("searchJiraIssuesUsingJql", cloudId=site, jql=f"key in ({', '.join(keys)})",
                            fields=["summary"], maxResults=len(keys),
                            responseFields=["issues.key", "issues.fields.summary"])
    return {str(issue["key"]): str(issue["fields"]["summary"]) for issue in data["issues"]
            if isinstance(issue, dict) and (issue.get("fields") or {}).get("summary")}


def _jira_site(client: Atlassian) -> tuple[str, str]:
    resources = client.call("getAccessibleAtlassianResources")
    if isinstance(resources, dict):
        resources = resources.get("resources")
    sites = {}
    for resource in resources if isinstance(resources, list) else []:
        site = re.fullmatch(rf"https://({JIRA_SITE})/?", str(_mapping(resource).get("url") or ""))
        if site:
            host = site[1].lower()
            sites[host] = resource.get("id") or resource.get("cloudId") or host
    if len(sites) != 1:
        problem = "Multiple Jira sites" if sites else "No accessible Jira site"
        raise ReadError(f"{problem}; pin the full Jira URL")
    return next(iter(sites.items()))


class _Comment(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self.parts: list[str] = []

    def handle_data(self, data: str) -> None:
        self.parts.append(data)


def _recent_comment(client: Atlassian, site: str, key: str) -> str:
    data = client.call("listJiraIssueComments", cloudId=site, issueIdOrKey=key, orderBy="-created",
                       maxResults=3, view="full", responseContentFormat="html")
    comments = data.get("comments") if isinstance(data, dict) else data
    if not isinstance(comments, list):
        raise ReadError("Invalid Jira comments response")
    for comment in comments:
        if not isinstance(comment, dict) or comment.get("visibility") or comment.get("jsdPublic") is False:
            continue
        body = comment.get("body")
        if isinstance(body, str):
            parser = _Comment()
            parser.feed(body)
            parser.close()
            if text := _text(" ".join(parser.parts), 240):
                return text
    return ""


def read_ticket(ticket: Row) -> Row:
    key = ticket["key"]
    issue = {"key": key}
    try:
        if not PIN_KEY.fullmatch(key):
            raise ReadError("Invalid Jira key")
        if url := ticket.get("url"):
            match = re.fullmatch(rf"https://({JIRA_SITE})/browse/{key}", url)
            if not match:
                raise ReadError("Pin the matching Jira Cloud issue URL")
            host = site = match[1].lower()
            issue["url"] = url
        client = Atlassian()
        if not url:
            host, site = _jira_site(client)
            issue["url"] = f"https://{host}/browse/{key}"
        data = client.call("getJiraIssue", cloudId=site, issueIdOrKey=key,
                           fields=["summary", "status"], view="full")
        fields = _mapping(_mapping(data).get("fields"))
        status = fields.get("status")
        issue["title"] = _text(fields.get("summary"), 256)
        issue["status"] = _text(status.get("name") if isinstance(status, dict) else status, 64)
        if not issue["title"] or not issue["status"]:
            raise ReadError("Incomplete Jira issue response")
        category = _mapping(_mapping(status).get("statusCategory")).get("key")
        if category in ("new", "indeterminate", "done"):
            issue["statusCategory"] = category
        if comment := _recent_comment(client, site, key):
            issue["comment"] = comment
    except ReadError as exc:
        issue["error"] = str(exc)
    return issue


def _discover(key: str, host: str, user_id: int) -> Iterator[str]:
    for page in range(1, 4):
        rows = glab(f"merge_requests?scope=created_by_me&state=opened&search={quote(key)}&in=title"
                    f"&order_by=updated_at&sort=desc&per_page=50&page={page}")
        if not isinstance(rows, list):
            raise ReadError("Invalid GitLab search response")
        for row in rows:
            if (not isinstance(row, dict) or row.get("state") != "opened"
                    or _mapping(row.get("author")).get("id") != user_id
                    or key not in TICKET.findall(str(row.get("title") or ""))):
                continue
            url = str(row.get("web_url") or "")
            match = MR_URL.fullmatch(url) if len(url) <= MAX_URL else None
            if match and match[1].lower() == host:
                yield url
        if len(rows) < 50:
            return
    raise ReadError("GitLab search truncated; pin missing MRs by URL")


def _read_merge(url: str, host: str, discovered_for: str | None = None) -> Row | None:
    match = MR_URL.fullmatch(url) if len(url) <= MAX_URL else None
    if not match:
        return {"url": "", "state": "unknown", "error": "Invalid GitLab MR link"}
    if match[1].lower() != host:
        return {"url": url, "state": "unknown", "error": "Not on the default GitLab host"}
    item = merge_request({"project_id": match[2], "iid": int(match[3]), "web_url": url}, render_html=False)
    if item["error"]:
        return {"url": url, "state": "unknown", "error": item["error"]}
    # A discovered MR can be closed or retitled between search and detail.
    if discovered_for and (item["state"] != "opened" or discovered_for not in TICKET.findall(item["title"])):
        return None
    result: Row = {"url": url, "title": _text(item["title"], 256)}
    if item["pipeline"]:
        result["pipeline"] = _text(item["pipeline"], 48)
    link = item["pipeline_url"]
    if (isinstance(link, str) and len(link) <= MAX_URL
            and re.fullmatch(rf"https://{re.escape(host)}/{SLUG}(?:/{SLUG})+/-/pipelines/[0-9]+", link)):
        result["pipelineUrl"] = link
    if item["state"] in {"merged", "closed"}:
        result["state"] = item["state"]
    else:
        reasons = blockers(item)
        result["state"] = state(item, reasons)[0]
        result["blockers"] = [_text(reason, 80) for reason in reasons]
        if item["approval_error"]:
            result["error"] = item["approval_error"]
        else:
            result["approvals"] = f"{item['approvals']}/{item['required']}"
    return result


def _read_merges(pool: ThreadPoolExecutor, urls: list[str], key: str | None, omitted: set[str]) -> Row:
    result: Row = {"mrs": []}
    if not urls and not key:
        return result
    try:
        user = _mapping(glab("user"))
        origin = re.fullmatch(rf"https://({HOST})/[^/]+", str(user.get("web_url") or ""))
        if not origin or type(user.get("id")) is not int:
            raise ReadError("Cannot verify the default GitLab host")
    except ReadError as exc:
        result["mrs"] = [{"url": url if len(url) <= MAX_URL and MR_URL.fullmatch(url) else "",
                          "state": "unknown", "error": str(exc)} for url in urls]
        if key:
            result["discoveryError"] = str(exc)
        return result

    host = origin[1].lower()
    jobs = {url: pool.submit(_read_merge, url, host) for url in urls}
    if key:
        try:
            for url in _discover(key, host, user["id"]):
                if url in jobs or url in omitted:
                    continue
                if len(jobs) >= MAX_MRS:
                    raise ReadError(f"Showing {MAX_MRS} MRs; pin missing MRs by URL")
                jobs[url] = pool.submit(_read_merge, url, host, key)
        except ReadError as exc:
            result["discoveryError"] = str(exc)
    result["mrs"] = [mr for job in jobs.values() if (mr := job.result())]
    return result


def read_work(pins: Row) -> Row:
    ticket = pins.get("ticket")
    key = ticket["key"] if ticket and pins.get("discover") else None
    if key and not PIN_KEY.fullmatch(key):
        key = None
    urls = list(dict.fromkeys(pins.get("mrs", [])))
    with ThreadPoolExecutor(max_workers=8) as pool:
        issue = pool.submit(read_ticket, ticket) if ticket else None
        result = _read_merges(pool, urls[:MAX_MRS], key, set(pins.get("omitted", [])))
        if len(urls) > MAX_MRS:
            result["discoveryError"] = f"Too many pins; showing the first {MAX_MRS} MRs"
        if issue:
            result["ticket"] = issue.result()
    return result


if __name__ == "__main__":
    print(json.dumps(read_work(json.load(sys.stdin))))
