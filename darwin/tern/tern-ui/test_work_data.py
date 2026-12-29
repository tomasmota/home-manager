"""Synthetic cases for the stdlib work-links provider; no account or SDK required."""

import importlib.util
import json
from pathlib import Path
import subprocess
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

spec = importlib.util.spec_from_file_location("work_data", Path(__file__).with_name("work_data.py"))
work = importlib.util.module_from_spec(spec)
spec.loader.exec_module(work)

USER = {"id": 17, "web_url": "https://git.example.test/ada"}
PIN = "https://git.example.test/team/app/-/merge_requests/8"
OTHER = "https://git.example.test/org/sub/team.api/-/merge_requests/8"
PATH = "projects/team%2Fapp/merge_requests/8"
OTHER_PATH = "projects/org%2Fsub%2Fteam.api/merge_requests/8"
TICKET = {"key": "EX-12"}
ISSUE = {"fields": {"summary": "Ship the change", "status": {"name": "In review"}}}
APPROVED = {"approvals_required": 1, "approved_by": [{"user": {"id": 3}}]}


def detail(url, **values):
    return {"web_url": url, "title": "[EX-12] fix", "author": USER, "state": "opened",
            "sha": "abcdef", "draft": False, "has_conflicts": False,
            "blocking_discussions_resolved": True, "detailed_merge_status": "mergeable",
            "head_pipeline": {"status": "success", "web_url": "https://git.example.test/team/app/-/pipelines/33"},
            **values}


class GitLabCases(unittest.TestCase):
    def test_discovery_matches_authored_title_only_and_keeps_distinct_projects(self):
        rows = [detail(PIN), detail(OTHER), detail(OTHER),
                detail(PIN + "1", title="no key", description="EX-12"),
                detail(PIN + "2", title="EX-120 XEX-12"),
                detail(PIN + "3", author={"id": 88}), detail(PIN + "4", state="closed"),
                detail(PIN.replace("git.example.test", "other.example.test"))]
        responses = {"user": USER, PATH: detail(PIN), PATH + "/approvals": APPROVED,
                     OTHER_PATH: detail(OTHER, detailed_merge_status="not_approved"),
                     OTHER_PATH + "/approvals": {"approved_by": [], "approvals_required": 1}}

        def get(endpoint):
            if endpoint.startswith("merge_requests?"):
                query = parse_qs(urlsplit(endpoint).query)
                self.assertEqual(query["scope"], ["created_by_me"])
                self.assertEqual(query["search"], ["EX-12"])
                self.assertEqual(query["in"], ["title"])
                self.assertEqual(query["state"], ["opened"])
                return rows
            return responses[endpoint]

        with patch.object(work, "glab", side_effect=get) as api, patch.object(work, "read_ticket", return_value=TICKET):
            data = work.read_work({"ticket": TICKET, "mrs": [PIN], "discover": True})
        self.assertNotIn("discoveryError", data)
        self.assertEqual([mr["url"] for mr in data["mrs"]], [PIN, OTHER])
        self.assertEqual(sum(call.args == (PATH,) for call in api.call_args_list), 1)
        first, second = data["mrs"]
        self.assertEqual(first["state"], "ready")
        self.assertEqual(first["pipelineUrl"], "https://git.example.test/team/app/-/pipelines/33")
        self.assertEqual(second["state"], "waiting")
        self.assertEqual(second["approvals"], "0/1")
        self.assertEqual(second["blockers"], ["Needs 1 approval"])

    def test_removing_an_mr_stops_detail_reads_even_if_search_still_matches(self):
        def get(endpoint):
            if endpoint == "user":
                return USER
            if endpoint.startswith("merge_requests?"):
                return [detail(PIN)]
            self.fail(f"unexpected detail read for an unpinned MR: {endpoint}")

        with patch.object(work, "glab", side_effect=get), patch.object(work, "read_ticket", return_value=TICKET):
            data = work.read_work({"ticket": TICKET, "discover": True, "omitted": [PIN]})
        self.assertEqual(data["mrs"], [])

    def test_terminal_pins_and_foreign_host_do_not_trigger_unrelated_reads(self):
        foreign = PIN.replace("git.example.test", "other.example.test")
        routes = {"user": USER, PATH: detail(PIN, state="merged"), OTHER_PATH: detail(OTHER, state="closed")}
        with patch.object(work, "glab", side_effect=routes.__getitem__):
            data = work.read_work({"mrs": [PIN, OTHER, foreign], "discover": False})
        self.assertEqual([mr["state"] for mr in data["mrs"]], ["merged", "closed", "unknown"])
        self.assertEqual(data["mrs"][2]["url"], foreign)
        self.assertIn("host", data["mrs"][2]["error"])

    def test_read_failures_never_look_ready_or_expose_glab_output(self):
        failed = subprocess.CalledProcessError(1, "glab", stderr=b"private error data")
        with patch.object(work.subprocess, "run", side_effect=failed) as run:
            data = work.read_work({"mrs": [PIN, OTHER]})
        self.assertEqual(run.call_args.args[0], ["glab", "api", "--method", "GET", "user"])
        self.assertEqual([mr["url"] for mr in data["mrs"]], [PIN, OTHER])
        self.assertTrue(all(mr["state"] == "unknown" and mr["error"] for mr in data["mrs"]))
        self.assertNotIn("private", json.dumps(data))

    def test_bad_approvals_do_not_hide_ci_or_enable_merge(self):
        failed = {"status": "failed", "web_url": "https://other.example.test/team/app/-/pipelines/3"}
        routes = {"user": USER, PATH: detail(PIN, head_pipeline=failed, has_conflicts=True),
                  PATH + "/approvals": {"approved_by": [], "approvals_required": False},
                  OTHER_PATH: detail(OTHER, sha=None), OTHER_PATH + "/approvals": APPROVED}
        with patch.object(work, "glab", side_effect=routes.__getitem__):
            first, second = work.read_work({"mrs": [PIN, OTHER]})["mrs"]
        self.assertIn("approvals", first["error"])
        self.assertIn("CI failed", first["blockers"])
        self.assertIn("conflicts", first["blockers"])
        self.assertNotIn("pipelineUrl", first)
        self.assertEqual(second["state"], "unknown")
        self.assertIn("head SHA unknown", second["blockers"])

    def test_discovery_truncation_preserves_manual_pins(self):
        def get(endpoint):
            if endpoint.startswith("merge_requests?"):
                return [detail(OTHER), detail(PIN + "9")]
            return {"user": USER, PATH: detail(PIN), PATH + "/approvals": APPROVED,
                    OTHER_PATH: detail(OTHER), OTHER_PATH + "/approvals": APPROVED}[endpoint]

        with patch.object(work, "glab", side_effect=get), patch.object(work, "MAX_MRS", 2), \
                patch.object(work, "read_ticket", return_value=TICKET):
            data = work.read_work({"ticket": TICKET, "mrs": [PIN], "discover": True})
        self.assertIn("pin", data["discoveryError"])
        self.assertEqual([mr["url"] for mr in data["mrs"]], [PIN, OTHER])


class JiraCases(unittest.TestCase):
    def test_bare_key_resolves_one_site_and_quotes_only_public_recent_text(self):
        def reply(data):
            return ({"result": {"content": [{"text": json.dumps({"data": data})}]}}, "session")

        site = {"id": "site-id", "url": "https://demo.atlassian.net"}
        responses = [({}, "session"), (None, "session"), reply([site, site]), reply(ISSUE),
                     reply({"comments": [{"body": "internal", "jsdPublic": False},
                                         {"body": "restricted", "visibility": {"type": "role"}},
                                         {"body": "<p>Ready &amp; <strong>tested</strong></p>"}]})]
        with patch.object(work, "_mcp_token", return_value="synthetic"), \
                patch.object(work, "_mcp", side_effect=responses) as mcp:
            issue = work.read_work({"ticket": TICKET, "mrs": [], "discover": False})["ticket"]
        self.assertEqual(issue, {"key": "EX-12", "url": "https://demo.atlassian.net/browse/EX-12",
                                 "title": "Ship the change", "status": "In review", "comment": "Ready & tested"})
        comments = mcp.call_args.args[1]["params"]
        self.assertEqual(comments["name"], "listJiraIssueComments")
        self.assertEqual(comments["arguments"]["cloudId"], "site-id")
        self.assertEqual(comments["arguments"]["orderBy"], "-created")

    def test_status_category_is_independent_of_the_workflow_label(self):
        ticket = {**TICKET, "url": "https://demo.atlassian.net/browse/EX-12"}
        for category in ("new", "indeterminate", "done", "other", None):
            with self.subTest(category=category), patch.object(work, "Atlassian") as client:
                status = {"name": "Reviewed", "statusCategory": {"key": category}}
                client.return_value.call.side_effect = [
                    {"fields": {"summary": "Ship the change", "status": status}}, {"comments": []}]
                issue = work.read_ticket(ticket)
                self.assertEqual(issue["status"], "Reviewed")
                self.assertEqual(issue.get("statusCategory"), None if category == "other" else category)

    def test_ambiguous_site_requests_url_without_guessing(self):
        with patch.object(work, "Atlassian") as client:
            client.return_value.call.return_value = [{"url": "https://one.atlassian.net"},
                                                     {"url": "https://two.atlassian.net"}]
            issue = work.read_ticket(TICKET)
        self.assertIn("full Jira URL", issue["error"])
        self.assertNotIn("url", issue)
        client.return_value.call.assert_called_once_with("getAccessibleAtlassianResources")

    def test_url_skips_site_lookup_and_comment_failure_keeps_issue_fields(self):
        url = "https://demo.atlassian.net/browse/EX-12"
        with patch.object(work, "Atlassian") as client:
            client.return_value.call.side_effect = [ISSUE, work.ReadError("Comments unavailable")]
            issue = work.read_ticket({**TICKET, "url": url})
        self.assertEqual(issue["url"], url)
        self.assertEqual(issue["title"], "Ship the change")
        self.assertEqual(issue["status"], "In review")
        self.assertEqual(issue["error"], "Comments unavailable")
        self.assertEqual(client.return_value.call.call_args_list[0].kwargs["cloudId"], "demo.atlassian.net")

    def test_untrusted_site_and_mcp_error_text_are_not_returned_as_links_or_errors(self):
        with patch.object(work, "Atlassian") as client:
            issue = work.read_ticket({**TICKET, "url": "https://demo.atlassian.net@elsewhere.test/browse/EX-12"})
        self.assertNotIn("url", issue)
        self.assertIn("error", issue)
        client.assert_not_called()
        error = {"result": {"isError": True, "content": [{"text": "private error data"}]}}
        with patch.object(work, "_mcp_token", return_value="synthetic"), \
                patch.object(work, "_mcp", side_effect=[({}, "session"), (None, "session"), (error, "session")]):
            issue = work.read_ticket(TICKET)
        self.assertIn("error", issue)
        self.assertNotIn("private", json.dumps(issue))


if __name__ == "__main__":
    unittest.main()
