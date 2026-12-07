#!/usr/bin/env python3
"""Clone, delete, undelete and purge Pi team agents (invoked through `team-agent`).

clone:    new directory + rewritten AGENTS.md + fresh Pi session on the source's
          live model, with the source's registration duties carried over. No
          conversation context, processes or task state are copied. An optional
          plain `git worktree add` (--worktree) is created when the source
          directory is a git checkout.
delete:   reversible. Renames the directory to <dir>-DELETED, locks any git
          worktrees found under it and comments the agent out of the
          configuration.
undelete: exact inverse of delete.
purge:    permanent removal of a deleted agent. Dry run unless --yes; unsaved
          work must be acknowledged with --discard-work and is salvaged first.
"""

import argparse
import contextlib
import dataclasses
import datetime
import fcntl
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile
import uuid
from collections.abc import Iterator

_NAME_RE = re.compile(r"^[a-z][a-z0-9]*(-[a-z0-9]+)*$")
_THINKING_LEVELS = ("off", "minimal", "low", "medium", "high", "xhigh", "max")
_DELETED_MARKER = "#DELETED"
_DELETED_SUFFIX = "-DELETED"
_MODEL_CHANGE = re.compile(rb'"type"\s*:\s*"model_change"')
_THINKING_CHANGE = re.compile(rb'"type"\s*:\s*"thinking_level_change"')


class LifecycleError(Exception):
    """A validation or environment problem; nothing unsafe was attempted."""


def _env_path(name: str, default: pathlib.Path) -> pathlib.Path:
    return pathlib.Path(os.environ.get(name, str(default)))


def _config_home() -> pathlib.Path:
    return pathlib.Path(os.environ.get("XDG_CONFIG_HOME", pathlib.Path.home() / ".config"))


def _state_home() -> pathlib.Path:
    return pathlib.Path(os.environ.get("XDG_STATE_HOME", pathlib.Path.home() / ".local" / "state"))


def config_path() -> pathlib.Path:
    return _env_path(
        "TEAM_AGENT_CONFIG", _config_home() / "team-agents" / "team-agents.conf"
    )


def run_dir() -> pathlib.Path:
    return _env_path("TEAM_AGENT_RUN_DIR", _state_home() / "team-agents")


def sessions_dir() -> pathlib.Path:
    return _env_path(
        "TEAM_AGENT_SESSIONS_DIR", pathlib.Path.home() / ".pi/agent/sessions"
    )


def bootstrap_root() -> pathlib.Path:
    return _env_path("TEAM_AGENT_BOOTSTRAP_DIR", run_dir() / "bootstrap")


def team_agent_bin() -> pathlib.Path:
    return _env_path("TEAM_AGENT_BIN", pathlib.Path(__file__).resolve().parent / "team-agent")


def registration_helper() -> pathlib.Path:
    return _env_path(
        "TEAM_AGENT_REGISTRATION_HELPER",
        pathlib.Path(__file__).resolve().parent / "team-agent-registration.mjs",
    )


def boot_unit_path() -> pathlib.Path | None:
    """Optional user unit listing boot-protected agents (TEAM_AGENT_BOOT_UNIT)."""
    value = os.environ.get("TEAM_AGENT_BOOT_UNIT")
    return pathlib.Path(value) if value else None


def _utc_now() -> str:
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


@dataclasses.dataclass(frozen=True)
class Agent:
    name: str
    session_id: str
    cwd: str
    tmux: str

    def line(self) -> str:
        return f"{self.name}|{self.session_id}|{self.cwd}|{self.tmux}"


@dataclasses.dataclass(frozen=True)
class WorktreeRef:
    """A git worktree under an agent directory and the repo that owns it."""

    path: str
    git_dir: str

    def token(self) -> str:
        return f"{self.path}>{self.git_dir}"

    @staticmethod
    def parse(token: str) -> "WorktreeRef":
        path, _, git_dir = token.partition(">")
        if not git_dir:
            raise LifecycleError(f"malformed worktree reference: {token!r}")
        return WorktreeRef(path, git_dir)


@dataclasses.dataclass(frozen=True)
class DeletedRecord:
    deleted_at: str
    agent: Agent
    locked_worktrees: tuple[WorktreeRef, ...]

    def line(self) -> str:
        return "|".join(
            (
                _DELETED_MARKER,
                self.deleted_at,
                self.agent.name,
                self.agent.session_id,
                self.agent.cwd,
                self.agent.tmux,
                ";".join(ref.token() for ref in self.locked_worktrees),
            )
        )


def parse_conf(lines: list[str]) -> tuple[dict[str, Agent], dict[str, DeletedRecord]]:
    """Return active agents and the newest deletion record per name."""
    active: dict[str, Agent] = {}
    deleted: dict[str, DeletedRecord] = {}
    for line in lines:
        if not line.strip():
            continue
        if line.startswith(_DELETED_MARKER + "|"):
            parts = line.split("|")
            if len(parts) != 7:
                raise LifecycleError(f"malformed deletion record: {line!r}")
            _, when, name, session, cwd, tmux, worktrees = parts
            refs = tuple(
                WorktreeRef.parse(token)
                for token in worktrees.split(";")
                if token
            )
            deleted[name] = DeletedRecord(when, Agent(name, session, cwd, tmux), refs)
            continue
        if line.startswith("#"):
            continue
        parts = line.split("|")
        if len(parts) != 4:
            raise LifecycleError(f"malformed configuration line: {line!r}")
        active[parts[0]] = Agent(*parts)
    return active, deleted


@contextlib.contextmanager
def locked_config() -> Iterator[list[str]]:
    """Yield the configuration lines under an exclusive lock."""
    path = config_path()
    if not path.is_file():
        raise LifecycleError(f"configuration not found: {path}")
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    lock_path = path.with_name(path.name + ".lock")
    with open(lock_path, "a") as lock:
        os.chmod(lock_path, 0o600)
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield path.read_text().splitlines()


def write_config(lines: list[str]) -> None:
    path = config_path()
    mode = path.stat().st_mode & 0o777 if path.exists() else 0o600
    handle, temporary = tempfile.mkstemp(
        dir=path.parent, prefix=path.name + ".", suffix=".tmp"
    )
    try:
        with os.fdopen(handle, "w") as out:
            out.write("\n".join(lines) + "\n")
        os.chmod(temporary, mode)
        os.replace(temporary, path)
    except BaseException:
        with contextlib.suppress(FileNotFoundError):
            os.unlink(temporary)
        raise


def _run(command: list[str], **kwargs) -> subprocess.CompletedProcess:
    return subprocess.run(
        command, capture_output=True, text=True, check=False, **kwargs
    )


def _git(git_dir: pathlib.Path, *args: str) -> subprocess.CompletedProcess:
    return _run(["git", f"--git-dir={git_dir}", *args])


def _main_git_dir(git_dir: pathlib.Path) -> pathlib.Path:
    """The repository's common git dir (a linked worktree's dir has commondir)."""
    common = git_dir / "commondir"
    if common.is_file():
        target = pathlib.Path(common.read_text().strip())
        return (target if target.is_absolute() else git_dir / target).resolve()
    return git_dir


def validate_name(name: str) -> None:
    if not _NAME_RE.match(name):
        raise LifecycleError(
            f"invalid agent name {name!r}: use lowercase letters, digits and hyphens"
        )


def agent_state(name: str) -> tuple[str, str]:
    """Ask `team-agent status` for the fail-closed live state."""
    result = _run([str(team_agent_bin()), "status", name])
    parts = result.stdout.strip().split("|", 2)
    if len(parts) != 3:
        raise LifecycleError(
            f"cannot determine state of {name}: {result.stdout.strip()} {result.stderr.strip()}"
        )
    return parts[1], parts[2]


# --------------------------------------------------------------------------
# Live model discovery
# --------------------------------------------------------------------------


@dataclasses.dataclass(frozen=True)
class ModelSettings:
    provider: str | None
    model_id: str | None
    thinking: str | None


def find_session_file(session_id: str) -> pathlib.Path:
    matches = sorted(sessions_dir().glob(f"*/*_{session_id}.jsonl"))
    if len(matches) != 1:
        raise LifecycleError(
            f"expected exactly one session file for {session_id}, found {len(matches)}"
        )
    return matches[0]


def _reverse_lines(path: pathlib.Path, block: int = 1 << 20) -> Iterator[bytes]:
    with open(path, "rb") as source:
        position = source.seek(0, os.SEEK_END)
        carry = b""
        while position > 0:
            size = min(block, position)
            position -= size
            source.seek(position)
            parts = (source.read(size) + carry).split(b"\n")
            carry = parts[0]
            yield from reversed(parts[1:])
        yield carry


def live_model_settings(session_id: str) -> ModelSettings:
    """Newest model and thinking level persisted in the session file.

    Pi appends a `model_change` / `thinking_level_change` entry whenever either
    is changed, so the newest entry of each type is what a resumed session uses.
    """
    provider = model_id = thinking = None
    for raw in _reverse_lines(find_session_file(session_id)):
        wants_model = model_id is None and _MODEL_CHANGE.search(raw) is not None
        wants_thinking = thinking is None and _THINKING_CHANGE.search(raw) is not None
        if not (wants_model or wants_thinking):
            continue
        try:
            entry = json.loads(raw)
        except json.JSONDecodeError:
            continue
        if wants_model and entry.get("type") == "model_change":
            provider, model_id = entry.get("provider"), entry.get("modelId")
        elif wants_thinking and entry.get("type") == "thinking_level_change":
            thinking = entry.get("thinkingLevel")
        if model_id is not None and thinking is not None:
            break
    return ModelSettings(provider, model_id, thinking)


# --------------------------------------------------------------------------
# Text rewriting
# --------------------------------------------------------------------------


def _trailing_number(value: str) -> str | None:
    match = re.search(r"(\d+)$", value)
    return match.group(1) if match else None


def display_base(registered_name: str, first_line: str, src_number: str) -> str | None:
    """Human-readable base of a numbered agent name, e.g. "ML Engineer"."""
    for candidate in (registered_name, first_line.lstrip("# ").strip()):
        match = re.match(rf"^(.*?\S)\s+{re.escape(src_number)}\b", candidate)
        if match:
            return match.group(1)
    return None


def rewrite_text(text: str, src: str, dst: str, base: str | None) -> tuple[str, int]:
    """Replace the source's agent name and numbered display name; count edits."""
    src_number, dst_number = _trailing_number(src), _trailing_number(dst)
    text, count = re.subn(rf"(?<![A-Za-z0-9_-]){re.escape(src)}(?![0-9])", dst, text)
    if base and src_number and dst_number:
        text, more = re.subn(
            rf"(?<![A-Za-z0-9]){re.escape(base)} {re.escape(src_number)}(?![0-9])",
            f"{base} {dst_number}",
            text,
        )
        count += more
    return text, count


def clone_header(src: str, dst: str, today: str) -> str:
    return (
        f"> **Cloned from `{src}` on {today} as `{dst}`.** A clone is a fresh session with no\n"
        f"> conversation context. Everything below was copied from `{src}` with its name\n"
        "> rewritten, including standing approvals and any lines describing jobs, supervisors or\n"
        f"> branches that belong to `{src}`: treat those as history, not as yours to touch.\n"
        "> You own this file now; edit it to fit your work.\n"
    )


def rewrite_agents_md(
    text: str, src: str, dst: str, base: str | None, today: str
) -> tuple[str, int]:
    body, count = rewrite_text(text, src, dst, base)
    first, _, rest = body.partition("\n")
    return f"{first}\n\n{clone_header(src, dst, today)}{rest}", count


# --------------------------------------------------------------------------
# clone
# --------------------------------------------------------------------------


def source_registration(source: Agent) -> dict:
    node = os.environ.get("NODE_BIN", "node")
    result = _run(
        [
            node,
            "--experimental-strip-types",
            "--no-warnings",
            str(registration_helper()),
            source.session_id,
            source.cwd,
        ]
    )
    if result.returncode != 0:
        raise LifecycleError(
            f"cannot read the registration of {source.name}: {result.stderr.strip() or result.stdout.strip()}"
        )
    try:
        value = json.loads(result.stdout)
    except json.JSONDecodeError as error:
        raise LifecycleError(f"invalid registration helper output: {error}") from error
    if not isinstance(value.get("name"), str) or not isinstance(
        value.get("duties"), str
    ):
        raise LifecycleError("registration helper returned no name/duties")
    return value


def bootstrap_prompt(
    src: str, dst: str, registered_name: str, duties: str, teams: list[str]
) -> str:
    teams_text = f", teams={json.dumps(teams)}" if teams else ""
    return (
        f"You are `{dst}`, a fresh clone of `{src}`. You have no conversation context from `{src}`; "
        "your instructions are in AGENTS.md in your working directory.\n\n"
        f'First action: call team_register(name="{registered_name}"{teams_text}, duties=<the exact text '
        "between the markers below>). Then reply with one short line saying you are registered and "
        "ready. Do not start any other work until asked.\n\n"
        f"<<<DUTIES\n{duties}\nDUTIES>>>"
    )


def clone(args: argparse.Namespace) -> int:
    src_name, dst_name = args.source, args.target
    validate_name(src_name)
    validate_name(dst_name)
    if src_name == dst_name:
        raise LifecycleError("source and target must differ")
    if args.thinking and args.thinking not in _THINKING_LEVELS:
        raise LifecycleError(
            f"invalid thinking level; use one of {', '.join(_THINKING_LEVELS)}"
        )

    with locked_config() as lines:
        active, deleted = parse_conf(lines)
        if src_name not in active:
            raise LifecycleError(f"unknown source agent: {src_name}")
        if dst_name in active:
            raise LifecycleError(f"agent already exists: {dst_name}")
        if dst_name in deleted:
            raise LifecycleError(
                f"{dst_name} was deleted; run `team-agent undelete {dst_name}` or pick another name"
            )
        source = active[src_name]
        source_dir = pathlib.Path(source.cwd)
        target_dir = (
            pathlib.Path(args.dir) if args.dir else source_dir.parent / dst_name
        )
        if not source_dir.is_dir():
            raise LifecycleError(f"source directory is missing: {source_dir}")
        for path in (
            target_dir,
            target_dir.with_name(target_dir.name + _DELETED_SUFFIX),
        ):
            if path.exists():
                raise LifecycleError(f"path already exists: {path}")
        if bootstrap_root().joinpath(dst_name).exists():
            raise LifecycleError(
                f"stale bootstrap state exists for {dst_name}: {bootstrap_root() / dst_name}"
            )

        # Everything read-only first, so a dry run shows the real plan.
        registration = source_registration(source)
        settings = live_model_settings(source.session_id)
        if args.model:
            provider, _, model_id = args.model.partition("/")
            if not model_id:
                raise LifecycleError("--model must be provider/model-id")
            settings = ModelSettings(
                provider, model_id, args.thinking or settings.thinking
            )
        elif args.thinking:
            settings = dataclasses.replace(settings, thinking=args.thinking)

        agents_md = source_dir / "AGENTS.md"
        original_md = agents_md.read_text() if agents_md.is_file() else None
        first_line = (original_md or "").partition("\n")[0]
        src_number = _trailing_number(src_name)
        base = (
            display_base(registration["name"], first_line, src_number)
            if src_number
            else None
        )
        today = datetime.datetime.now(datetime.timezone.utc).date().isoformat()

        registered_name, _ = rewrite_text(
            registration["name"], src_name, dst_name, base
        )
        duties, _ = rewrite_text(registration["duties"], src_name, dst_name, base)

        # Optional plain `git worktree add`, only for a git-checkout source.
        repo_toplevel: pathlib.Path | None = None
        worktree_path: pathlib.Path | None = None
        worktree_branch = f"agent/{dst_name}"
        if args.worktree:
            if not (source_dir / ".git").exists():
                raise LifecycleError(
                    f"--worktree requires the source directory to be a git checkout: {source_dir}"
                )
            top = _run(
                ["git", "-C", str(source_dir), "rev-parse", "--show-toplevel"]
            )
            if top.returncode != 0:
                raise LifecycleError(
                    f"cannot determine the source repository: {top.stderr.strip()}"
                )
            repo_toplevel = pathlib.Path(top.stdout.strip())
            worktree_path = target_dir / repo_toplevel.name
        session_id = str(uuid.uuid4())
        model_text = (
            f"{settings.provider}/{settings.model_id}:{settings.thinking}"
            if settings.model_id
            else "(Pi default; source model not found)"
        )

        plan = [
            f"clone {src_name} -> {dst_name}",
            f"directory     {target_dir}",
            f"session       {session_id} (fresh; no context copied)",
            f"model         {model_text}",
            f"AGENTS.md     {'rewritten copy' if original_md is not None else 'none in source'}",
            f"worktree      {f'{repo_toplevel.name} on {worktree_branch}' if worktree_path else 'none'}",
            f"registered as {registered_name!r}, teams {registration.get('teams') or []}",
        ]
        print("\n".join(plan))
        if args.dry_run:
            print("dry run: nothing changed")
            return 0

        created_worktree: pathlib.Path | None = None
        created_branch = False
        created_dir = False
        bootstrap = bootstrap_root() / dst_name
        if worktree_path is not None:
            existing = _run(
                [
                    "git",
                    "-C",
                    str(repo_toplevel),
                    "rev-parse",
                    "--verify",
                    "--quiet",
                    f"refs/heads/{worktree_branch}",
                ]
            )
            if existing.returncode == 0:
                raise LifecycleError(
                    f"branch {worktree_branch} already exists in {repo_toplevel}"
                )
            if worktree_path.exists():
                raise LifecycleError(f"path already exists: {worktree_path}")
        try:
            target_dir.mkdir(mode=0o775, parents=True)
            created_dir = True
            os.chmod(target_dir, 0o775)
            if original_md is not None:
                rewritten, count = rewrite_agents_md(
                    original_md, src_name, dst_name, base, today
                )
                (target_dir / "AGENTS.md").write_text(rewritten)
                os.chmod(target_dir / "AGENTS.md", 0o664)
                print(f"AGENTS.md: {count} name occurrence(s) rewritten")
            if worktree_path is not None:
                created_worktree = worktree_path
                helper = _run(
                    [
                        "git",
                        "-C",
                        str(repo_toplevel),
                        "worktree",
                        "add",
                        "-b",
                        worktree_branch,
                        str(worktree_path),
                        "HEAD",
                    ]
                )
                if helper.returncode != 0:
                    raise LifecycleError(
                        f"worktree creation failed: {helper.stderr.strip() or helper.stdout.strip()}"
                    )
                created_branch = True
            bootstrap.mkdir(mode=0o700, parents=True)
            if settings.provider and settings.model_id:
                (bootstrap / "provider").write_text(settings.provider)
                (bootstrap / "model").write_text(settings.model_id)
            if settings.thinking:
                (bootstrap / "thinking").write_text(settings.thinking)
            (bootstrap / "prompt.txt").write_text(
                bootstrap_prompt(
                    src_name,
                    dst_name,
                    registered_name,
                    duties,
                    registration.get("teams") or [],
                )
            )
            write_config(
                [
                    *lines,
                    Agent(dst_name, session_id, str(target_dir), source.tmux).line(),
                ]
            )
        except BaseException:
            shutil.rmtree(bootstrap, ignore_errors=True)
            if created_worktree is not None:
                _run(
                    [
                        "git",
                        "-C",
                        str(repo_toplevel),
                        "worktree",
                        "remove",
                        "--force",
                        str(created_worktree),
                    ]
                )
                if created_branch:
                    _run(
                        [
                            "git",
                            "-C",
                            str(repo_toplevel),
                            "branch",
                            "-D",
                            worktree_branch,
                        ]
                    )
            if created_dir:
                shutil.rmtree(target_dir, ignore_errors=True)
            raise

    print(
        f"{dst_name}: created. Next: `team-agent start {dst_name}` (first start registers the session)."
    )
    if args.no_start:
        return 0
    return subprocess.run(
        [str(team_agent_bin()), "start", dst_name], check=False
    ).returncode


# --------------------------------------------------------------------------
# delete / undelete
# --------------------------------------------------------------------------


def protected_agents() -> set[str]:
    """Boot-recovery agents parsed from the optional user unit (TEAM_AGENT_BOOT_UNIT)."""
    names: set[str] = set()
    unit = boot_unit_path()
    if unit is not None and unit.is_file():
        for match in re.finditer(r"for agent in ([a-z0-9 -]+); do", unit.read_text()):
            names.update(match.group(1).split())
    return names


def _gitdirs_under(directory: pathlib.Path) -> list[pathlib.Path]:
    """Admin git dirs of every repository at or under `directory`, deduplicated."""
    seen: set[pathlib.Path] = set()
    result: list[pathlib.Path] = []
    for repo in find_repos(directory):
        git_dir = _resolve_git_dir(repo)
        if git_dir not in seen:
            seen.add(git_dir)
            result.append(git_dir)
    return result


def _worktree_entries(
    git_dir: pathlib.Path, *, strict: bool = True
) -> list[tuple[str, str | None, bool]]:
    """Repo worktrees as (path, branch or None, locked).

    strict=False tolerates repositories whose worktree list cannot be read
    (e.g. a submodule under a renamed deleted directory with a stale
    core.worktree); callers probing a deleted directory use that.
    """
    result = _git(git_dir, "worktree", "list", "--porcelain")
    if result.returncode != 0:
        if strict:
            raise LifecycleError(f"cannot list worktrees: {result.stderr.strip()}")
        print(
            f"warning: cannot list worktrees of {git_dir}: {result.stderr.strip()}",
            file=sys.stderr,
        )
        return []
    entries: list[tuple[str, str | None, bool]] = []
    path: str | None = None
    branch: str | None = None
    locked = False
    for line in [*result.stdout.splitlines(), ""]:
        if line.startswith("worktree "):
            path, branch, locked = line[len("worktree ") :], None, False
        elif line.startswith("branch "):
            branch = line[len("branch ") :].removeprefix("refs/heads/")
        elif line.startswith("locked"):
            locked = True
        elif not line and path is not None:
            entries.append((path, branch, locked))
            path = None
    return entries


def agent_worktrees(directory: pathlib.Path) -> list[tuple[WorktreeRef, bool]]:
    """Worktrees of repos under `directory` located under it, as (ref, locked)."""
    found: dict[str, tuple[WorktreeRef, bool]] = {}
    prefix = str(directory) + "/"
    for git_dir in _gitdirs_under(directory):
        for path, _, locked in _worktree_entries(git_dir):
            if path.startswith(prefix) and path not in found:
                found[path] = (WorktreeRef(path, str(git_dir)), locked)
    return [found[path] for path in sorted(found)]


def delete(args: argparse.Namespace) -> int:
    name = args.name
    validate_name(name)
    if name in protected_agents():
        raise LifecycleError(
            f"{name} is a protected boot-recovery agent and cannot be deleted"
        )
    with locked_config() as lines:
        active, _ = parse_conf(lines)
        if name not in active:
            raise LifecycleError(f"unknown or already deleted agent: {name}")
        agent = active[name]
        state, reason = agent_state(name)
        if state != "stopped":
            raise LifecycleError(
                f"{name} is {state} ({reason}); stop it first. Only stopped agents can be deleted"
            )
        directory = pathlib.Path(agent.cwd)
        target = directory.with_name(directory.name + _DELETED_SUFFIX)
        if not directory.is_dir():
            raise LifecycleError(f"agent directory is missing: {directory}")
        if target.exists():
            raise LifecycleError(f"path already exists: {target}")
        worktrees = agent_worktrees(directory)
        for ref, _ in worktrees:
            if any(ch in ref.path for ch in "|;>"):
                raise LifecycleError(f"unsupported character in worktree path: {ref.path}")

        locked_by_us: list[WorktreeRef] = []
        renamed = False
        try:
            reason_text = (
                f"agent {name} deleted; restore with: team-agent undelete {name}"
            )
            for ref, already_locked in worktrees:
                if already_locked:
                    continue
                result = _git(
                    pathlib.Path(ref.git_dir),
                    "worktree",
                    "lock",
                    "--reason",
                    reason_text,
                    ref.path,
                )
                if result.returncode != 0:
                    raise LifecycleError(
                        f"cannot lock worktree {ref.path}: {result.stderr.strip()}"
                    )
                locked_by_us.append(ref)
            os.rename(directory, target)
            renamed = True
            (target / "AGENT-DELETED.txt").write_text(
                f"Agent {name} was deleted on {_utc_now()}.\n"
                f"Restore with: team-agent undelete {name}\n"
                "Do not start Pi in this directory; its sessions are keyed by the original path.\n"
            )
            record = DeletedRecord(_utc_now(), agent, tuple(locked_by_us))
            write_config(
                [record.line() if line == agent.line() else line for line in lines]
            )
        except BaseException:
            if renamed:
                with contextlib.suppress(OSError):
                    (target / "AGENT-DELETED.txt").unlink()
                os.rename(target, directory)
            for ref in locked_by_us:
                _git(pathlib.Path(ref.git_dir), "worktree", "unlock", ref.path)
            raise
    print(f"{name}: deleted (reversible). Directory is now {target}")
    print(f"locked git worktrees: {len(locked_by_us)}")
    print("left untouched: Pi sessions, team registration, remote branches")
    print(f"restore with: team-agent undelete {name}")
    return 0


def undelete(args: argparse.Namespace) -> int:
    name = args.name
    validate_name(name)
    with locked_config() as lines:
        active, deleted = parse_conf(lines)
        if name in active:
            raise LifecycleError(f"{name} is already active")
        if name not in deleted:
            raise LifecycleError(f"no deletion record for {name}")
        record = deleted[name]
        directory = pathlib.Path(record.agent.cwd)
        source = directory.with_name(directory.name + _DELETED_SUFFIX)
        if not source.is_dir():
            raise LifecycleError(f"deleted directory is missing: {source}")
        if directory.exists():
            raise LifecycleError(f"original path is occupied: {directory}")

        os.rename(source, directory)
        with contextlib.suppress(FileNotFoundError):
            (directory / "AGENT-DELETED.txt").unlink()
        by_git_dir: dict[str, list[str]] = {}
        for ref in record.locked_worktrees:
            if pathlib.Path(ref.path).is_dir():
                by_git_dir.setdefault(ref.git_dir, []).append(ref.path)
        for git_dir, paths in by_git_dir.items():
            if not pathlib.Path(git_dir).exists():
                continue
            repaired = _git(pathlib.Path(git_dir), "worktree", "repair", *paths)
            if repaired.returncode != 0:
                print(
                    f"warning: git worktree repair reported: {repaired.stderr.strip()}",
                    file=sys.stderr,
                )
        for ref in record.locked_worktrees:
            if pathlib.Path(ref.git_dir).exists():
                _git(pathlib.Path(ref.git_dir), "worktree", "unlock", ref.path)
        replacement = [
            record.agent.line() if line == record.line() else line for line in lines
        ]
        write_config(replacement)
    print(f"{name}: restored at {directory}. Start it with `team-agent start {name}`.")
    return 0


# --------------------------------------------------------------------------
# purge
# --------------------------------------------------------------------------

_SKIP_DIRS = frozenset({".git", "node_modules", ".venv", "venv", "__pycache__"})
_MAX_REPO_DEPTH = 5
_MIB = 1024 * 1024


@dataclasses.dataclass
class RepoReport:
    """Unsaved state of one git repository found under a deleted agent."""

    path: pathlib.Path
    relative: str
    git_dir: pathlib.Path
    standalone: bool
    head: str
    branch: str | None
    tracked_changes: int
    untracked: list[str]
    untracked_bytes: int
    unpushed: int

    @property
    def dirty(self) -> bool:
        return bool(self.tracked_changes or self.untracked or self.unpushed)

    def summary(self) -> str:
        return (
            f"{self.relative}: {self.tracked_changes} changed, {len(self.untracked)} untracked "
            f"({self.untracked_bytes / _MIB:.1f} MiB), {self.unpushed} unpushed commit(s)"
        )


def purge_root() -> pathlib.Path:
    return _env_path(
        "TEAM_AGENT_PURGE_DIR", _state_home() / "team-agents" / "purged-agents"
    )


def session_dir_for(cwd: pathlib.Path) -> pathlib.Path:
    """Pi stores sessions under `--<path with / as ->--`."""
    return sessions_dir() / f"--{str(cwd).strip('/').replace('/', '-')}--"


def _repo_git(
    git_dir: pathlib.Path, work_tree: pathlib.Path, *args: str
) -> subprocess.CompletedProcess:
    # Explicit --git-dir/--work-tree: a renamed worktree's submodules still have a
    # core.worktree pointing at the old path, which would otherwise mislead git.
    # Callers must also pass --ignore-submodules=dirty for superproject status/diff;
    # submodules are inspected as their own repositories.
    command = ["git", f"--git-dir={git_dir}", f"--work-tree={work_tree}", *args]
    return _run(command, cwd=work_tree)


def _resolve_git_dir(path: pathlib.Path) -> pathlib.Path:
    marker = path / ".git"
    if marker.is_dir():
        return marker
    text = marker.read_text().strip()
    if not text.startswith("gitdir:"):
        raise LifecycleError(f"unrecognized .git file in {path}")
    target = pathlib.Path(text[len("gitdir:") :].strip())
    return (target if target.is_absolute() else path / target).resolve()


def find_repos(root: pathlib.Path) -> list[pathlib.Path]:
    """Git repositories (plain, linked worktrees, submodules) at or under `root`."""
    found: list[pathlib.Path] = []
    for dirpath, dirnames, filenames in os.walk(root):
        current = pathlib.Path(dirpath)
        depth = len(current.relative_to(root).parts)
        if ".git" in dirnames or ".git" in filenames:
            found.append(current)
        dirnames[:] = (
            [name for name in dirnames if name not in _SKIP_DIRS]
            if depth < _MAX_REPO_DEPTH
            else []
        )
    return found


def inspect_repo(root: pathlib.Path, path: pathlib.Path) -> RepoReport:
    git_dir = _resolve_git_dir(path)
    standalone = (path / ".git").is_dir()

    def git(*args: str) -> str:
        result = _repo_git(git_dir, path, *args)
        if result.returncode != 0:
            raise LifecycleError(
                f"git {args[0]} failed in {path}: {result.stderr.strip()}"
            )
        return result.stdout

    head = (
        git("rev-parse", "--verify", "--quiet", "HEAD").strip()
        if _repo_has_head(git_dir, path)
        else ""
    )
    # A detached HEAD (typical for submodules) makes symbolic-ref exit nonzero.
    branch_result = _repo_git(
        git_dir, path, "symbolic-ref", "--short", "--quiet", "HEAD"
    )
    branch = (
        branch_result.stdout.strip() or None
        if head and branch_result.returncode == 0
        else None
    )
    tracked = [
        line
        for line in git(
            "status", "--porcelain", "--untracked-files=no", "--ignore-submodules=dirty"
        ).splitlines()
        if line
    ]
    untracked = [
        name
        for name in git("ls-files", "--others", "--exclude-standard", "-z").split("\0")
        if name
    ]
    untracked_bytes = 0
    for name in untracked:
        with contextlib.suppress(OSError):
            untracked_bytes += (path / name).lstat().st_size
    unpushed = 0
    if head:
        revisions = ["HEAD", "--branches"] if standalone else ["HEAD"]
        unpushed = int(
            git("rev-list", "--count", *revisions, "--not", "--remotes").strip()
        )
    relative = str(path.relative_to(root)) or "."
    return RepoReport(
        path,
        relative,
        git_dir,
        standalone,
        head,
        branch,
        len(tracked),
        untracked,
        untracked_bytes,
        unpushed,
    )


def _repo_has_head(git_dir: pathlib.Path, path: pathlib.Path) -> bool:
    return (
        _repo_git(git_dir, path, "rev-parse", "--verify", "--quiet", "HEAD").returncode
        == 0
    )


def salvage(report: RepoReport, destination: pathlib.Path) -> dict:
    """Write a recoverable copy of a repo's unsaved work; returns its manifest."""
    destination.mkdir(mode=0o700, parents=True)
    entry: dict = {
        "repo": report.relative,
        "head": report.head,
        "branch": report.branch,
        "tracked_changes": report.tracked_changes,
        "untracked_files": len(report.untracked),
        "unpushed_commits": report.unpushed,
    }
    if report.unpushed:
        revisions = ["HEAD", "--branches"] if report.standalone else ["HEAD"]
        result = _repo_git(
            report.git_dir,
            report.path,
            "bundle",
            "create",
            str(destination / "unpushed.bundle"),
            *revisions,
            "--not",
            "--remotes",
        )
        if result.returncode != 0:
            raise LifecycleError(
                f"cannot bundle {report.relative}: {result.stderr.strip()}"
            )
        entry["bundle"] = "unpushed.bundle"
    if report.tracked_changes:
        result = _repo_git(
            report.git_dir,
            report.path,
            "diff",
            "HEAD",
            "--binary",
            "--ignore-submodules=dirty",
        )
        if result.returncode != 0:
            raise LifecycleError(
                f"cannot diff {report.relative}: {result.stderr.strip()}"
            )
        (destination / "tracked.patch").write_text(result.stdout)
        entry["patch"] = "tracked.patch"
    if report.untracked:
        import tarfile

        with tarfile.open(destination / "untracked.tar.gz", "w:gz") as archive:
            for name in report.untracked:
                archive.add(report.path / name, arcname=name, recursive=False)
        entry["untracked_archive"] = "untracked.tar.gz"
    return entry


def purge_worktree_refs(
    directory: pathlib.Path, record: DeletedRecord
) -> list[tuple[WorktreeRef, bool]]:
    """Live worktree entries under `directory` merged with the deletion record."""
    found: dict[str, tuple[WorktreeRef, bool]] = {}
    prefix = str(directory) + "/"
    for git_dir in _gitdirs_under(directory):
        for path, _, locked in _worktree_entries(git_dir, strict=False):
            if path.startswith(prefix):
                found.setdefault(path, (WorktreeRef(path, str(git_dir)), locked))
    for ref in record.locked_worktrees:
        found.setdefault(ref.path, (ref, True))
    return [found[path] for path in sorted(found)]


def purge_branch_refs(
    directory: pathlib.Path, record: DeletedRecord
) -> dict[str, str]:
    """`agent/<name>` branches, in the repos that own the agent's worktrees."""
    branch = f"agent/{record.agent.name}"
    git_dirs = {
        str(_main_git_dir(pathlib.Path(ref.git_dir)))
        for ref in record.locked_worktrees
    }
    git_dirs |= {str(_main_git_dir(g)) for g in _gitdirs_under(directory)}
    found: dict[str, str] = {}
    for git_dir in sorted(git_dirs):
        result = _git(pathlib.Path(git_dir), "rev-parse", "--verify", "--quiet", f"refs/heads/{branch}")
        if result.returncode == 0:
            found.setdefault(branch, git_dir)
    return found


def _branch_unpushed(git_dir: pathlib.Path, branch: str) -> int:
    result = _git(git_dir, "rev-list", "--count", branch, "--not", "--remotes")
    return int(result.stdout.strip()) if result.returncode == 0 else 1


def purge(args: argparse.Namespace) -> int:
    name = args.name
    validate_name(name)
    if name in protected_agents():
        raise LifecycleError(
            f"{name} is a protected boot-recovery agent and cannot be purged"
        )
    with locked_config() as lines:
        active, deleted = parse_conf(lines)
        if name in active:
            raise LifecycleError(
                f"{name} is active; run `team-agent delete {name}` first"
            )
        if name not in deleted:
            raise LifecycleError(
                f"no deletion record for {name}; purge only works on deleted agents"
            )
        record = deleted[name]
        original = pathlib.Path(record.agent.cwd)
        directory = original.with_name(original.name + _DELETED_SUFFIX)
        state, reason = agent_state(name)
        if state != "stopped":
            raise LifecycleError(f"{name} is {state} ({reason}); refusing to purge")

        directory_present = directory.exists() or directory.is_symlink()
        if directory_present:
            if directory.is_symlink() or directory.resolve() != directory:
                raise LifecycleError(
                    f"refusing to purge a symlinked or non-canonical path: {directory}"
                )
            if (
                not directory.is_dir()
                or not (directory / "AGENT-DELETED.txt").is_file()
            ):
                raise LifecycleError(
                    f"{directory} lacks the AGENT-DELETED.txt marker; refusing"
                )
        reports = (
            [inspect_repo(directory, repo) for repo in find_repos(directory)]
            if directory_present
            else []
        )
        findings = [report for report in reports if report.dirty]
        entries = purge_worktree_refs(directory, record)
        branches = purge_branch_refs(directory, record)
        unsafe_branches = [
            branch
            for branch, git_dir in branches.items()
            if _branch_unpushed(pathlib.Path(git_dir), branch)
        ]
        total_untracked = sum(report.untracked_bytes for report in findings)
        limit = int(args.salvage_limit_mb * _MIB)

        print(f"purge {name}")
        print(
            f"directory   {directory} ({'present' if directory_present else 'already removed'})"
        )
        print(f"repos       {len(reports)} found, {len(findings)} with unsaved work")
        for report in findings:
            print(f"  - {report.summary()}")
        print(f"worktrees   {len(entries)} registered under {original}")
        print(f"branches    {', '.join(branches) or 'none'}")
        if unsafe_branches:
            print(f"  unpushed commits on: {', '.join(unsafe_branches)}")
        print(f"sessions    {'archived' if args.archive_sessions else 'left in place'}")

        needs_discard = bool(findings or unsafe_branches)
        if needs_discard and not args.discard_work:
            print(
                "\nUnsaved work found. Re-run with --discard-work to salvage it and purge anyway."
            )
            return 0 if not args.yes else 2
        if needs_discard and not args.no_salvage and total_untracked > limit:
            largest = sorted(
                ((path / name).lstat().st_size, f"{report.relative}/{name}")
                for report in findings
                for path, name in ((report.path, n) for n in report.untracked)
                if (path / name).exists()
            )[-5:]
            listing = ", ".join(
                f"{label} ({size / _MIB:.0f} MiB)" for size, label in reversed(largest)
            )
            raise LifecycleError(
                f"untracked files total {total_untracked / _MIB:.0f} MiB, over the {args.salvage_limit_mb:g} MiB "
                f"salvage limit (largest: {listing}); raise --salvage-limit-mb or use --no-salvage"
            )
        if not args.yes:
            print("\ndry run: nothing changed. Re-run with --yes to purge.")
            return 0

        stamp = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        archive = purge_root() / f"{name}-{stamp}"
        manifest: dict = {
            "agent": name,
            "purged_at": _utc_now(),
            "directory": str(directory),
            "repos": [],
            "branches": {},
        }
        if needs_discard and not args.no_salvage:
            archive.mkdir(mode=0o700, parents=True)
            for report in findings:
                manifest["repos"].append(
                    salvage(report, archive / report.relative.replace("/", "__"))
                )
        for branch, git_dir in branches.items():
            result = _git(
                pathlib.Path(git_dir), "rev-parse", "--verify", "--quiet", f"refs/heads/{branch}"
            )
            manifest["branches"][branch] = result.stdout.strip()
        if archive.exists():
            (archive / "manifest.json").write_text(
                json.dumps(manifest, indent=2) + "\n"
            )

        if directory_present:
            shutil.rmtree(directory)
        for ref, locked in entries:
            git_dir = pathlib.Path(ref.git_dir)
            if not git_dir.exists():
                print(
                    f"warning: repository for worktree {ref.path} is gone; skipping",
                    file=sys.stderr,
                )
                continue
            if locked:
                _git(git_dir, "worktree", "unlock", ref.path)
            removal = _git(git_dir, "worktree", "remove", "--force", ref.path)
            if removal.returncode != 0:
                print(
                    f"warning: worktree {ref.path}: {removal.stderr.strip()}",
                    file=sys.stderr,
                )
        kept: list[str] = []
        for branch, git_dir in branches.items():
            if branch in unsafe_branches and not args.discard_work:
                kept.append(branch)
                continue
            removal = _git(pathlib.Path(git_dir), "branch", "-D", branch)
            if removal.returncode != 0:
                kept.append(branch)
                print(
                    f"warning: branch {branch}: {removal.stderr.strip()}",
                    file=sys.stderr,
                )

        sessions_note = "left in place"
        if args.archive_sessions:
            sessions = session_dir_for(original)
            if sessions.is_dir():
                archive.mkdir(mode=0o700, parents=True, exist_ok=True)
                shutil.move(str(sessions), str(archive / "sessions"))
                sessions_note = f"archived to {archive / 'sessions'}"
            else:
                sessions_note = "none found"

        # A clone that was never started leaves its first-launch files behind.
        shutil.rmtree(bootstrap_root() / name, ignore_errors=True)
        write_config([line for line in lines if line != record.line()])
        purge_root().mkdir(mode=0o700, parents=True, exist_ok=True)
        log = purge_root() / "purge.log"
        with open(log, "a") as out:
            out.write(
                json.dumps(
                    {
                        **manifest,
                        "kept_branches": kept,
                        "sessions": sessions_note,
                        "archive": str(archive),
                    }
                )
                + "\n"
            )
        os.chmod(log, 0o600)

    print(
        f"{name}: purged. Salvage archive: {archive if archive.exists() else 'none needed'}"
    )
    if kept:
        print(f"branches kept (unpushed): {', '.join(kept)}")
    print(f"sessions: {sessions_note}")
    print("left untouched: team registration and remote branches")
    for branch in branches:
        print(f"  if pushed once, delete remote: git push origin --delete {branch}")
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="team-agent")
    commands = parser.add_subparsers(dest="command", required=True)
    clone_parser = commands.add_parser(
        "clone", help="clone an agent into a fresh session"
    )
    clone_parser.add_argument("source")
    clone_parser.add_argument("target")
    clone_parser.add_argument(
        "--model", help="provider/model-id override (default: source's live model)"
    )
    clone_parser.add_argument(
        "--thinking", help="thinking level override (default: source's live level)"
    )
    clone_parser.add_argument(
        "--dir", help="target directory (default: sibling of the source directory)"
    )
    clone_parser.add_argument(
        "--worktree",
        action="store_true",
        help="plain `git worktree add` of the source repo into the target directory",
    )
    clone_parser.add_argument("--no-start", action="store_true")
    clone_parser.add_argument("--dry-run", action="store_true")
    for command in ("delete", "undelete"):
        sub = commands.add_parser(command)
        sub.add_argument("name")
    purge_parser = commands.add_parser(
        "purge", help="permanently remove a deleted agent (dry run unless --yes)"
    )
    purge_parser.add_argument("name")
    purge_parser.add_argument(
        "--yes",
        action="store_true",
        help="execute; without it only the plan is printed",
    )
    purge_parser.add_argument(
        "--discard-work",
        action="store_true",
        help="allow purging unsaved work (salvaged first)",
    )
    purge_parser.add_argument(
        "--no-salvage",
        action="store_true",
        help="with --discard-work: do not write a salvage archive",
    )
    purge_parser.add_argument(
        "--salvage-limit-mb",
        type=float,
        default=500.0,
        help="max untracked data to salvage",
    )
    purge_parser.add_argument(
        "--archive-sessions",
        action="store_true",
        help="move Pi session files into the archive",
    )
    return parser


def main(argv: list[str]) -> int:
    args = build_parser().parse_args(argv)
    handler = {"clone": clone, "delete": delete, "undelete": undelete, "purge": purge}[
        args.command
    ]
    try:
        return handler(args)
    except LifecycleError as error:
        print(f"team-agent: {error}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
