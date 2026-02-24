from __future__ import annotations

import copy
import difflib
import json
from typing import Any

import nbformat


def load_notebook(path: str) -> dict[str, Any]:
  with open(path, "r", encoding="utf-8") as handle:
    return json.load(handle)


def apply_notebook_update(path: str, notebook: dict[str, Any]) -> None:
  with open(path, "w", encoding="utf-8") as handle:
    json.dump(notebook, handle, indent=1, ensure_ascii=False)
    handle.write("\n")


def diff_notebooks(before: dict[str, Any], after: dict[str, Any]) -> str:
  before_text = json.dumps(before, indent=1, ensure_ascii=False).splitlines()
  after_text = json.dumps(after, indent=1, ensure_ascii=False).splitlines()
  diff = difflib.unified_diff(
    before_text,
    after_text,
    fromfile="before.ipynb",
    tofile="after.ipynb",
    lineterm="",
  )
  return "\n".join(diff)


def propose_edit_fallback(
  notebook: dict[str, Any],
  message: str,
) -> dict[str, Any]:
  normalized = message.lower()
  if "add" not in normalized and "new cell" not in normalized:
    return {
      "summary": "No-op (fallback): message did not request an add.",
      "notebook": notebook,
    }

  proposed = copy.deepcopy(notebook)
  nb = nbformat.from_dict(proposed)
  new_cell = nbformat.v4.new_code_cell(
    "# TODO: Replace with agent-generated code.\nprint('hello from agent')\n"
  )
  nb.cells.append(new_cell)
  proposed = nbformat.writes(nb, version=4)
  proposed = json.loads(proposed)

  return {
    "summary": "Added a new code cell (fallback).",
    "notebook": proposed,
    "new_cell_index": len(nb.cells) - 1,
  }
