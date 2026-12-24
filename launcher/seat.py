"""Runs fast-agent's event loop with the arguments in a JSON file, so a long prompt needs no command-line quoting."""
import json
import runpy
import sys
from types import SimpleNamespace

from fast_agent.session.session_manager import Session

# event_loop.py reads session.info.name to export the transcript. fast-agent 0.10.82 replaced it with session_id.
if hasattr(Session, "session_id") and not hasattr(Session, "info"):
    Session.info = property(lambda self: SimpleNamespace(name=self.session_id))

with open(sys.argv[1], encoding="utf-8") as f:
    sys.argv = json.load(f)
runpy.run_path(sys.argv[0], run_name="__main__")
