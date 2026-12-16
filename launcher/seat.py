"""Runs fast-agent's event loop with the arguments in a JSON file, so a long prompt needs no command-line quoting."""
import json
import runpy
import sys

with open(sys.argv[1], encoding="utf-8") as f:
    sys.argv = json.load(f)
runpy.run_path(sys.argv[0], run_name="__main__")
