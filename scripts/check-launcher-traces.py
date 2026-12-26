"""Offline integration check on Windows. Build the server, then run with the launcher's
uv run --no-project --python 3.13 --with fast-agent-mcp==0.11.5 python scripts/check-launcher-traces.py <pinned event_loop.py>
"""
import json
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import atif

ROOT = Path(__file__).resolve().parents[1]
LAUNCHER = ROOT / "launcher"
LOOP = Path(sys.argv[1]).resolve(strict=True)


def check(path, *expected):
    text = path.read_text(encoding="utf-8")
    assert text and all(s in text for s in expected), (path, expected)
    for line in text.splitlines():
        json.loads(line)
    if path.name.endswith(".atif.jsonl"):
        for finding in atif.validate(path, format="v2_trajectories"):
            assert not finding.severity.at_least("WARNING"), finding


def exercise(folder, mode):
    folder.mkdir()
    prefix = str(folder / "test-")
    (folder / "test-host.log").write_text("example\n", encoding="utf-8")
    config = {
        "default_model": "passthrough",
        "logger": {"level": "error", "type": "console"},
        "mcp": {"servers": {"forge": {
            "command": "node", "args": [str(ROOT / "dist/index.js"), "helper"],
            "protocol_mode": "modern",
            "env": {"FORGE_HELPER_SESSION": str(folder / "no-host.json"), "FORGE_HELPER_LOGS": prefix},
            "events": [{"name": "forge.help", "wake": True}],
        }}},
    }
    (folder / "fastagent.config.yaml").write_text(json.dumps(config), encoding="utf-8")
    # Call a real tool, then let a fresh turn discard that question from context.
    args = [str(LOOP), "--config", str(folder / "fastagent.config.yaml"), "--model", "passthrough",
            "--server", "forge", "--start", "***CALL_TOOL forge__forge_helper_logs {}"]
    output = folder / "test-agent.atif.jsonl"
    journal = folder / "test-agent.atif-e.jsonl"
    stop = folder / "test-agent.stop"
    command = [sys.executable, str(LAUNCHER / "seat.py"), "argv.json", str(output)]
    if mode == "clean":
        args.extend(["--stop-on", "kind=none", "--stop-count", "0", "--export", str(folder / "seat.jsonl")])
    elif mode == "fresh":
        args.extend(["--fresh", "--stop-on", "kind=none", "--stop-count", "0", "--finish", "another question"])
    elif mode == "helper":
        args.append("--fresh")
        command.append(str(stop))
    (folder / "argv.json").write_text(json.dumps(args), encoding="utf-8")
    env = dict(os.environ, FAST_AGENT_HOME=str(folder / ".fast-agent"), PYTHONUTF8="1")
    with subprocess.Popen(command, cwd=folder, env=env) as proc:
        try:
            if mode in ("killed", "helper"):
                deadline = time.monotonic() + 75
                while not journal.exists() or b"host.log" not in journal.read_bytes():
                    if proc.poll() is not None or time.monotonic() > deadline:
                        raise RuntimeError(f"{mode} did not journal the tool result")
                    time.sleep(0.1)
                if mode == "killed":
                    proc.kill()
                else:
                    stop.touch()
            code = proc.wait(timeout=90)
        finally:
            if proc.poll() is None:
                proc.kill()
    check(journal, "forge_helper_logs", "host.log")
    if mode == "killed":
        assert code and not output.exists()
    else:
        assert code == 0, (mode, code)
        check(output, "forge_helper_logs", "host.log")
        if mode == "fresh":
            check(output, "another question")
        if mode == "clean":
            check(folder / "seat.jsonl", "forge_helper_logs", "host.log")
    print(f"{mode} passed", flush=True)


def fixer(folder):
    # Passthrough only echoes the task. Placeholder clones keep the watcher offline.
    reports = folder / "reports"
    reports.mkdir()
    work = folder / "work"
    for repo in ("forge-agent-bridge", "forge-mcp-server"):
        (work / repo / ".git").mkdir(parents=True)
    (reports / "demo.report.md").write_text("# Example", encoding="utf-8")
    subprocess.run(["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File",
                    str(LAUNCHER / "fixer.ps1"), "-Reports", str(reports), "-Work", str(work),
                    "-Model", "passthrough", "-FastAgent", "0.11.5", "-Once", "-Minutes", "1"],
                   env=dict(os.environ, UV_OFFLINE="1"), cwd=folder, check=True, timeout=90)
    for ext in ("atif-e.jsonl", "atif.jsonl"):
        check(reports / f"demo.fixer.{ext}", "demo.report.md")
    assert (reports / "demo.history.json").stat().st_size
    print("fixer passed")


with tempfile.TemporaryDirectory(prefix="forge trace ") as tmp:
    for mode in ("clean", "fresh", "helper", "killed"):
        exercise(Path(tmp) / mode, mode)
    fixer(Path(tmp))
