"""Offline tests for team_agent_lifecycle. No Pi, tmux, network or live registry."""

import json
import os
import pathlib
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent / "bin"))

import team_agent_lifecycle as lifecycle  # noqa: E402


def _git(cwd: pathlib.Path, *args: str) -> str:
    env = {
        "GIT_AUTHOR_NAME": "t",
        "GIT_AUTHOR_EMAIL": "t@example.invalid",
        "GIT_COMMITTER_NAME": "t",
        "GIT_COMMITTER_EMAIL": "t@example.invalid",
        "PATH": os.environ["PATH"],
        "HOME": str(cwd),
    }
    return subprocess.run(
        ["git", "-C", str(cwd), *args],
        check=True,
        capture_output=True,
        text=True,
        env=env,
    ).stdout


class RewriteTest(unittest.TestCase):
    def test_name_and_display_rewrite(self) -> None:
        text = "# ML Engineer 1 (Beacon)\nbranch agent/ml-eng-1 and agent/ml-eng-1-beacon, ~/agents/ml-eng-1/x; ml-eng-10 stays; ML Engineer 10 stays"
        out, count = lifecycle.rewrite_text(text, "ml-eng-1", "ml-eng-2", "ML Engineer")
        self.assertIn("# ML Engineer 2 (Beacon)", out)
        self.assertIn(
            "agent/ml-eng-2 and agent/ml-eng-2-beacon, ~/agents/ml-eng-2/x", out
        )
        self.assertIn("ml-eng-10 stays; ML Engineer 10 stays", out)
        self.assertEqual(count, 4)

    def test_header_inserted_after_title(self) -> None:
        out, _ = lifecycle.rewrite_agents_md(
            "# T ml-eng-1\nbody\n", "ml-eng-1", "ml-eng-2", None, "2026-12-02"
        )
        lines = out.splitlines()
        self.assertEqual(lines[0], "# T ml-eng-2")
        self.assertIn("Cloned from `ml-eng-1`", out)
        self.assertTrue(out.endswith("body\n"))

    def test_display_base(self) -> None:
        self.assertEqual(
            lifecycle.display_base("ML Engineer 1", "", "1"), "ML Engineer"
        )
        self.assertEqual(
            lifecycle.display_base("x", "# Dev Agent 1 - notes", "1"), "Dev Agent"
        )
        self.assertIsNone(lifecycle.display_base("x", "# nothing", "1"))

    def test_invalid_names(self) -> None:
        for bad in ("Bad", "a_b", "-a", "a-", "1a", "", "a b"):
            with self.assertRaises(lifecycle.LifecycleError):
                lifecycle.validate_name(bad)
        lifecycle.validate_name("ml-eng-2")


class ConfTest(unittest.TestCase):
    def test_parse_active_and_deleted(self) -> None:
        lines = [
            "# comment",
            "a|s1|/x/a|agents",
            "#DELETED|2026-12-02T00:00:00Z|b|s2|/x/b|agents|/x/b/wt1>/x/.git;/x/b/wt2>/x/.git",
        ]
        active, deleted = lifecycle.parse_conf(lines)
        self.assertEqual(list(active), ["a"])
        self.assertEqual(
            [ref.path for ref in deleted["b"].locked_worktrees],
            ["/x/b/wt1", "/x/b/wt2"],
        )
        self.assertEqual(deleted["b"].line(), lines[2])

    def test_malformed_lines_rejected(self) -> None:
        with self.assertRaises(lifecycle.LifecycleError):
            lifecycle.parse_conf(["a|b|c"])
        with self.assertRaises(lifecycle.LifecycleError):
            lifecycle.parse_conf(["#DELETED|x"])


class LiveModelTest(unittest.TestCase):
    def test_newest_entries_found_in_large_file(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            session_dir = pathlib.Path(tmp) / "--x--"
            session_dir.mkdir()
            path = session_dir / "2026_sid1.jsonl"
            filler = json.dumps({"type": "message", "text": "x" * 4000})
            entries = [
                json.dumps(
                    {"type": "model_change", "provider": "old", "modelId": "old-m"}
                ),
                json.dumps({"type": "thinking_level_change", "thinkingLevel": "low"}),
                *([filler] * 600),
                json.dumps(
                    {
                        "type": "model_change",
                        "provider": "claude-bridge",
                        "modelId": "claude-sonnet-5-5",
                    }
                ),
                *([filler] * 5),
                json.dumps({"type": "thinking_level_change", "thinkingLevel": "high"}),
                filler,
            ]
            path.write_text("\n".join(entries) + "\n")
            with mock.patch.dict(os.environ, {"TEAM_AGENT_SESSIONS_DIR": tmp}):
                settings = lifecycle.live_model_settings("sid1")
            self.assertEqual(
                settings,
                lifecycle.ModelSettings("claude-bridge", "claude-sonnet-5-5", "high"),
            )

    def test_missing_or_ambiguous_session_file(self) -> None:
        with (
            tempfile.TemporaryDirectory() as tmp,
            mock.patch.dict(os.environ, {"TEAM_AGENT_SESSIONS_DIR": tmp}),
            self.assertRaises(lifecycle.LifecycleError),
        ):
            lifecycle.live_model_settings("nope")


class WorkflowTest(unittest.TestCase):
    """Clone, delete and undelete against temporary git repos and fakes."""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = pathlib.Path(self._tmp.name)
        self.addCleanup(self._tmp.cleanup)
        tmp = self.tmp

        # The source agent directory is itself a git checkout with a remote,
        # so unpushed-commit detection has a baseline.
        self.agents_root = tmp / "agents"
        self.src_dir = self.agents_root / "ml-eng-1"
        self.src_dir.mkdir(parents=True)
        _git(self.src_dir, "init", "-q", "-b", "master")
        (self.src_dir / "AGENTS.md").write_text(
            "# ML Engineer 1 (Beacon)\nbranch agent/ml-eng-1\n"
        )
        (self.src_dir / "f.txt").write_text("x\n")
        _git(self.src_dir, "add", ".")
        _git(self.src_dir, "commit", "-q", "-m", "init")
        origin = tmp / "origin.git"
        subprocess.run(["git", "init", "-q", "--bare", str(origin)], check=True)
        _git(self.src_dir, "remote", "add", "origin", str(origin))
        _git(self.src_dir, "push", "-q", "origin", "master")

        # A non-git source for the --worktree refusal.
        self.plain_dir = tmp / "agents" / "plain-1"
        self.plain_dir.mkdir()

        self.conf = tmp / "agents.conf"
        self.conf.write_text(
            f"# header\nml-eng-1|sess-src|{self.src_dir}|agents\n"
            f"plain-1|sess-plain|{self.plain_dir}|agents\n"
            f"boot-agent|sess-boot|{tmp}/boot|agents\n"
        )
        os.chmod(self.conf, 0o600)

        sessions = tmp / "sessions" / "--src--"
        sessions.mkdir(parents=True)
        (sessions / "2026_sess-src.jsonl").write_text(
            json.dumps(
                {
                    "type": "model_change",
                    "provider": "claude-bridge",
                    "modelId": "claude-sonnet-5-5",
                }
            )
            + "\n"
            + json.dumps({"type": "thinking_level_change", "thinkingLevel": "high"})
            + "\n"
        )

        self.registration = tmp / "registration.mjs"
        self.registration.write_text(
            "console.log(JSON.stringify({"
            'name: "ML Engineer 1", '
            'duties: "ML Engineer 1 owns ml-eng-1 work", '
            'teams: ["beacon"]}));\n'
        )
        self.team_agent = tmp / "team-agent"
        self.state_file = tmp / "state"
        self.state_file.write_text("stopped")
        self.team_agent.write_text(
            "#!/usr/bin/env bash\n"
            'if [[ "$1" == status ]]; then echo "$2|$(cat '
            + str(self.state_file)
            + ')|fixture"; fi\n'
            'if [[ "$1" == start ]]; then echo "$2" >>'
            + str(tmp / "started")
            + "; fi\n"
        )
        self.boot_unit = tmp / "boot.service"
        self.boot_unit.write_text(
            "ExecStart=/bin/bash -c 'for agent in boot-agent ml-eng-1; do x; done'\n"
        )
        self.team_agent.chmod(self.team_agent.stat().st_mode | stat.S_IXUSR)

        patcher = mock.patch.dict(
            os.environ,
            {
                "TEAM_AGENT_CONFIG": str(self.conf),
                "TEAM_AGENT_SESSIONS_DIR": str(tmp / "sessions"),
                "TEAM_AGENT_BOOTSTRAP_DIR": str(tmp / "bootstrap"),
                "TEAM_AGENT_BIN": str(self.team_agent),
                "TEAM_AGENT_REGISTRATION_HELPER": str(self.registration),
                "TEAM_AGENT_BOOT_UNIT": str(self.boot_unit),
                "TEAM_AGENT_PURGE_DIR": str(tmp / "purged"),
            },
        )
        patcher.start()
        self.addCleanup(patcher.stop)

    def run_cli(self, *argv: str) -> int:
        return lifecycle.main(list(argv))

    def conf_names(self) -> list[str]:
        return [line.split("|")[0] for line in self.conf.read_text().splitlines()]

    def clone(self, *flags: str) -> int:
        return self.run_cli("clone", "ml-eng-1", "ml-eng-2", "--no-start", *flags)

    def test_clone_without_worktree_by_default(self) -> None:
        self.assertEqual(self.clone(), 0)
        target = self.agents_root / "ml-eng-2"
        agents_md = (target / "AGENTS.md").read_text()
        self.assertIn("# ML Engineer 2 (Beacon)", agents_md)
        self.assertIn("agent/ml-eng-2", agents_md)
        self.assertNotIn("ml-eng-1\n", agents_md.split("Cloned from")[0])
        # Default: no git worktree and no new branch.
        self.assertFalse((target / "ml-eng-1").exists())
        self.assertEqual(_git(self.src_dir, "branch", "--list", "agent/ml-eng-2"), "")
        bootstrap = self.tmp / "bootstrap" / "ml-eng-2"
        self.assertEqual((bootstrap / "provider").read_text(), "claude-bridge")
        self.assertEqual((bootstrap / "model").read_text(), "claude-sonnet-5-5")
        self.assertEqual((bootstrap / "thinking").read_text(), "high")
        prompt = (bootstrap / "prompt.txt").read_text()
        self.assertIn('team_register(name="ML Engineer 2", teams=["beacon"]', prompt)
        self.assertIn("ML Engineer 2 owns ml-eng-2 work", prompt)
        self.assertNotIn("ml-eng-1 work", prompt)
        new_line = next(
            line
            for line in self.conf.read_text().splitlines()
            if line.startswith("ml-eng-2|")
        )
        parts = new_line.split("|")
        self.assertEqual((parts[2], parts[3]), (str(target), "agents"))
        self.assertNotEqual(parts[1], "sess-src")
        self.assertEqual(stat.S_IMODE(self.conf.stat().st_mode), 0o600)
        # The source is untouched.
        self.assertIn("ML Engineer 1", (self.src_dir / "AGENTS.md").read_text())

    def test_clone_with_worktree(self) -> None:
        self.assertEqual(self.clone("--worktree"), 0)
        target = self.agents_root / "ml-eng-2"
        worktree = target / "ml-eng-1"
        self.assertTrue((worktree / ".git").exists())
        self.assertIn(
            "agent/ml-eng-2", _git(self.src_dir, "branch", "--list", "agent/ml-eng-2")
        )

    def test_worktree_requires_git_source(self) -> None:
        self.assertEqual(
            self.run_cli("clone", "plain-1", "plain-2", "--no-start", "--worktree"), 2
        )
        self.assertFalse((self.agents_root / "plain-2").exists())

    def test_clone_starts_agent_unless_disabled(self) -> None:
        self.assertEqual(self.run_cli("clone", "ml-eng-1", "ml-eng-2"), 0)
        self.assertEqual((self.tmp / "started").read_text().strip(), "ml-eng-2")

    def test_model_override_and_dry_run(self) -> None:
        self.assertEqual(
            self.run_cli(
                "clone",
                "ml-eng-1",
                "ml-eng-2",
                "--dry-run",
                "--model",
                "p/m",
                "--thinking",
                "low",
            ),
            0,
        )
        self.assertFalse((self.agents_root / "ml-eng-2").exists())
        self.assertNotIn("ml-eng-2", self.conf_names())
        self.assertEqual(
            self.run_cli(
                "clone",
                "ml-eng-1",
                "ml-eng-2",
                "--no-start",
                "--model",
                "p/m",
                "--thinking",
                "low",
            ),
            0,
        )
        bootstrap = self.tmp / "bootstrap" / "ml-eng-2"
        self.assertEqual((bootstrap / "provider").read_text(), "p")
        self.assertEqual((bootstrap / "thinking").read_text(), "low")

    def test_clone_refusals(self) -> None:
        self.assertEqual(self.run_cli("clone", "nope", "ml-eng-2", "--no-start"), 2)
        self.assertEqual(self.run_cli("clone", "ml-eng-1", "ml-eng-1", "--no-start"), 2)
        self.assertEqual(
            self.run_cli("clone", "ml-eng-1", "boot-agent", "--no-start"), 2
        )
        self.assertEqual(self.run_cli("clone", "ml-eng-1", "Bad_Name", "--no-start"), 2)
        (self.agents_root / "ml-eng-2").mkdir()
        self.assertEqual(self.run_cli("clone", "ml-eng-1", "ml-eng-2", "--no-start"), 2)

    def test_failed_clone_rolls_back(self) -> None:
        real_run = lifecycle._run

        def flaky_run(command, **kwargs):
            result = real_run(command, **kwargs)
            if "worktree" in command and "add" in command:
                class Failed:
                    returncode = 1
                    stdout = ""
                    stderr = "boom"
                return Failed()
            return result

        with mock.patch.object(lifecycle, "_run", side_effect=flaky_run):
            self.assertEqual(self.clone("--worktree"), 2)
        self.assertFalse((self.agents_root / "ml-eng-2").exists())
        self.assertFalse((self.tmp / "bootstrap" / "ml-eng-2").exists())
        self.assertNotIn("ml-eng-2", self.conf_names())
        self.assertNotIn("ml-eng-2", _git(self.src_dir, "worktree", "list"))

    def test_existing_branch_is_refused_without_touching_it(self) -> None:
        _git(self.src_dir, "branch", "agent/ml-eng-2")
        self.assertEqual(self.clone("--worktree"), 2)
        self.assertIn(
            "agent/ml-eng-2", _git(self.src_dir, "branch", "--list", "agent/ml-eng-2")
        )
        self.assertFalse((self.agents_root / "ml-eng-2").exists())

    def test_delete_and_undelete_round_trip(self) -> None:
        self.assertEqual(self.clone("--worktree"), 0)
        target = self.agents_root / "ml-eng-2"
        worktree = target / "ml-eng-1"
        (worktree / "wip.txt").write_text("uncommitted work\n")
        before = (
            self.conf.read_text(),
            _git(worktree, "rev-parse", "HEAD"),
        )

        self.assertEqual(self.run_cli("delete", "ml-eng-2"), 0)
        deleted_dir = self.agents_root / "ml-eng-2-DELETED"
        self.assertFalse(target.exists())
        self.assertTrue((deleted_dir / "AGENT-DELETED.txt").exists())
        self.assertTrue((deleted_dir / "ml-eng-1" / "wip.txt").exists())
        self.assertNotIn("ml-eng-2", self.conf_names())
        self.assertTrue(
            any(
                line.startswith("#DELETED|")
                for line in self.conf.read_text().splitlines()
            )
        )
        listing = _git(self.src_dir, "worktree", "list", "--porcelain")
        self.assertIn("locked", listing)
        _git(self.src_dir, "worktree", "prune")
        self.assertIn(
            str(worktree),
            _git(self.src_dir, "worktree", "list", "--porcelain"),
        )
        # A deleted name cannot be cloned over or deleted twice.
        self.assertEqual(self.run_cli("clone", "ml-eng-1", "ml-eng-2", "--no-start"), 2)
        self.assertEqual(self.run_cli("delete", "ml-eng-2"), 2)

        self.assertEqual(self.run_cli("undelete", "ml-eng-2"), 0)
        self.assertTrue(target.is_dir())
        self.assertFalse(deleted_dir.exists())
        self.assertFalse((target / "AGENT-DELETED.txt").exists())
        self.assertEqual(
            (
                self.conf.read_text(),
                _git(worktree, "rev-parse", "HEAD"),
            ),
            before,
        )
        self.assertEqual(
            _git(worktree, "status", "--porcelain").strip(),
            "?? wip.txt",
        )
        self.assertNotIn(
            "locked", _git(self.src_dir, "worktree", "list", "--porcelain")
        )
        self.assertEqual(self.run_cli("undelete", "ml-eng-2"), 2)

    def test_delete_refusals(self) -> None:
        self.assertEqual(self.run_cli("delete", "boot-agent"), 2)  # boot unit
        self.assertEqual(self.run_cli("delete", "ml-eng-1"), 2)  # boot unit
        self.assertEqual(self.clone(), 0)
        for state in ("running", "unknown"):
            self.state_file.write_text(state)
            self.assertEqual(self.run_cli("delete", "ml-eng-2"), 2)
            self.assertTrue((self.agents_root / "ml-eng-2").is_dir())
        self.assertIn("ml-eng-2", self.conf_names())

    def test_undelete_refuses_occupied_path(self) -> None:
        self.assertEqual(self.clone(), 0)
        self.assertEqual(self.run_cli("delete", "ml-eng-2"), 0)
        (self.agents_root / "ml-eng-2").mkdir()
        self.assertEqual(self.run_cli("undelete", "ml-eng-2"), 2)
        self.assertTrue((self.agents_root / "ml-eng-2-DELETED").is_dir())

    # ---- purge ----

    def make_deleted_clone(self, *flags: str) -> tuple[pathlib.Path, pathlib.Path]:
        self.assertEqual(self.clone(*flags), 0)
        self.assertEqual(self.run_cli("delete", "ml-eng-2"), 0)
        return self.agents_root / "ml-eng-2", self.agents_root / "ml-eng-2-DELETED"

    def purge(self, *flags: str) -> int:
        return self.run_cli("purge", "ml-eng-2", *flags)

    def worktree_listing(self) -> str:
        return _git(self.src_dir, "worktree", "list")

    def test_purge_is_a_dry_run_without_yes(self) -> None:
        _, deleted = self.make_deleted_clone("--worktree")
        self.assertEqual(self.purge(), 0)
        self.assertTrue(deleted.is_dir())
        self.assertIn(
            "agent/ml-eng-2", _git(self.src_dir, "branch", "--list", "agent/ml-eng-2")
        )
        self.assertTrue(
            any(
                line.startswith("#DELETED|")
                for line in self.conf.read_text().splitlines()
            )
        )

    def test_clean_purge_removes_everything_it_owns(self) -> None:
        original, deleted = self.make_deleted_clone("--worktree")
        self.assertEqual(self.purge("--yes"), 0)
        self.assertFalse(deleted.exists())
        self.assertFalse(original.exists())
        self.assertNotIn("ml-eng-2", self.worktree_listing())
        self.assertEqual(_git(self.src_dir, "branch", "--list", "agent/ml-eng-2"), "")
        self.assertNotIn("ml-eng-2", self.conf.read_text())
        self.assertEqual(stat.S_IMODE(self.conf.stat().st_mode), 0o600)
        log = [
            json.loads(line)
            for line in (self.tmp / "purged" / "purge.log").read_text().splitlines()
        ]
        self.assertEqual(log[0]["agent"], "ml-eng-2")
        self.assertIn("agent/ml-eng-2", log[0]["branches"])
        self.assertFalse(any((self.tmp / "purged").glob("ml-eng-2-*")))
        # The source agent is untouched.
        self.assertTrue((self.src_dir / "AGENTS.md").is_file())
        self.assertIn(
            "master", _git(self.src_dir, "branch", "--list", "master")
        )

    def test_purge_refuses_unsaved_work_without_discard_flag(self) -> None:
        _, deleted = self.make_deleted_clone("--worktree")
        work = deleted / "ml-eng-1"
        (work / "f.txt").write_text("changed\n")
        (work / "new.txt").write_text("untracked\n")
        self.assertEqual(self.purge(), 0)  # dry run reports and changes nothing
        self.assertEqual(self.purge("--yes"), 2)
        self.assertTrue((work / "new.txt").exists())
        self.assertIn(
            "agent/ml-eng-2", _git(self.src_dir, "branch", "--list", "agent/ml-eng-2")
        )
        self.assertIn("ml-eng-2", self.conf.read_text())

    def test_purge_salvages_unsaved_work(self) -> None:
        _, deleted = self.make_deleted_clone("--worktree")
        work = deleted / "ml-eng-1"
        (work / "f.txt").write_text("changed\n")
        (work / "new.txt").write_text("untracked\n")
        (work / "g.txt").write_text("committed\n")
        _git(work, "add", "g.txt")
        _git(work, "commit", "-q", "-m", "unpushed work")
        committed = _git(work, "rev-parse", "HEAD").strip()
        self.assertEqual(self.purge("--yes", "--discard-work"), 0)
        self.assertFalse(deleted.exists())
        archive = next((self.tmp / "purged").glob("ml-eng-2-*"))
        self.assertEqual(stat.S_IMODE(archive.stat().st_mode), 0o700)
        manifest = json.loads((archive / "manifest.json").read_text())
        self.assertEqual(manifest["branches"]["agent/ml-eng-2"], committed)
        repo_dir = archive / "ml-eng-1"
        self.assertIn("changed", (repo_dir / "tracked.patch").read_text())
        _git(self.src_dir, "bundle", "verify", str(repo_dir / "unpushed.bundle"))
        import tarfile

        with tarfile.open(repo_dir / "untracked.tar.gz") as tar:
            self.assertEqual(tar.getnames(), ["new.txt"])
        self.assertEqual(_git(self.src_dir, "branch", "--list", "agent/ml-eng-2"), "")
        self.assertNotIn("ml-eng-2", self.worktree_listing())

    def test_purge_salvage_limit_and_no_salvage(self) -> None:
        _, deleted = self.make_deleted_clone("--worktree")
        (deleted / "ml-eng-1" / "big.bin").write_bytes(b"x" * 2 * 1024 * 1024)
        self.assertEqual(
            self.purge("--yes", "--discard-work", "--salvage-limit-mb", "1"), 2
        )
        self.assertTrue(deleted.exists())
        self.assertEqual(self.purge("--yes", "--discard-work", "--no-salvage"), 0)
        self.assertFalse(deleted.exists())
        self.assertFalse(any((self.tmp / "purged").glob("ml-eng-2-*")))

    def test_purge_after_manual_directory_removal(self) -> None:
        _, deleted = self.make_deleted_clone("--worktree")
        shutil.rmtree(deleted)
        self.assertEqual(self.purge("--yes"), 0)
        self.assertNotIn("ml-eng-2", self.worktree_listing())
        self.assertEqual(_git(self.src_dir, "branch", "--list", "agent/ml-eng-2"), "")
        self.assertNotIn("ml-eng-2", self.conf.read_text())

    def test_purge_keeps_unpushed_branch_commits_with_no_directory_work(self) -> None:
        _, deleted = self.make_deleted_clone("--worktree")
        work = deleted / "ml-eng-1"
        (work / "g.txt").write_text("committed\n")
        _git(work, "add", "g.txt")
        _git(work, "commit", "-q", "-m", "unpushed")
        shutil.rmtree(deleted)  # directory gone, but the commit lives on the branch
        self.assertEqual(self.purge("--yes"), 2)
        self.assertIn(
            "agent/ml-eng-2", _git(self.src_dir, "branch", "--list", "agent/ml-eng-2")
        )
        self.assertEqual(self.purge("--yes", "--discard-work"), 0)

    def test_purge_archives_sessions_only_when_asked(self) -> None:
        original, _ = self.make_deleted_clone()
        sessions = (
            self.tmp / "sessions" / f"--{str(original).strip('/').replace('/', '-')}--"
        )
        sessions.mkdir(parents=True)
        (sessions / "2026_x.jsonl").write_text("{}\n")
        self.assertEqual(self.purge("--yes"), 0)
        self.assertTrue(sessions.is_dir())

        original, _ = self.make_deleted_clone()
        self.assertEqual(self.purge("--yes", "--archive-sessions"), 0)
        self.assertFalse(sessions.exists())
        archive = next((self.tmp / "purged").glob("ml-eng-2-*"))
        self.assertTrue((archive / "sessions" / "2026_x.jsonl").is_file())

    def test_purge_refusals(self) -> None:
        self.assertEqual(self.purge("--yes"), 2)  # unknown
        self.assertEqual(self.run_cli("purge", "boot-agent", "--yes"), 2)
        self.assertEqual(self.run_cli("purge", "ml-eng-1", "--yes"), 2)  # boot agent
        self.assertEqual(self.clone(), 0)
        self.assertEqual(self.purge("--yes"), 2)  # still active
        self.assertEqual(self.run_cli("delete", "ml-eng-2"), 0)
        deleted = self.agents_root / "ml-eng-2-DELETED"
        for state in ("running", "unknown"):
            self.state_file.write_text(state)
            self.assertEqual(self.purge("--yes"), 2)
        self.state_file.write_text("stopped")
        (deleted / "AGENT-DELETED.txt").unlink()
        self.assertEqual(self.purge("--yes"), 2)  # marker missing
        self.assertTrue(deleted.is_dir())
        (deleted / "AGENT-DELETED.txt").write_text("x\n")
        moved = self.agents_root / "elsewhere"
        deleted.rename(moved)
        deleted.symlink_to(moved)
        self.assertEqual(self.purge("--yes"), 2)  # symlink
        self.assertTrue(moved.is_dir())

    def test_purge_sees_dirty_submodule_in_renamed_worktree(self) -> None:
        sub = self.tmp / "sub-origin"
        sub.mkdir()
        _git(sub, "init", "-q", "-b", "main")
        (sub / "s.txt").write_text("s\n")
        _git(sub, "add", "s.txt")
        _git(sub, "commit", "-q", "-m", "sub")
        _git(
            self.src_dir,
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "add",
            "-q",
            str(sub),
            "vendor/sub",
        )
        _git(self.src_dir, "commit", "-q", "-m", "add submodule")
        _git(self.src_dir, "push", "-q", "origin", "master")
        self.assertEqual(self.clone("--worktree"), 0)
        _git(
            self.agents_root / "ml-eng-2" / "ml-eng-1",
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "update",
            "--init",
            "-q",
        )
        self.assertEqual(self.run_cli("delete", "ml-eng-2"), 0)
        deleted = self.agents_root / "ml-eng-2-DELETED"
        (deleted / "ml-eng-1" / "vendor" / "sub" / "s.txt").write_text("dirty\n")
        self.assertEqual(self.purge("--yes"), 2)
        self.assertEqual(self.purge("--yes", "--discard-work"), 0)
        self.assertFalse(deleted.exists())
        archive = next((self.tmp / "purged").glob("ml-eng-2-*"))
        patch = next(archive.glob("*sub*/tracked.patch"))
        self.assertIn("dirty", patch.read_text())


if __name__ == "__main__":
    unittest.main()
