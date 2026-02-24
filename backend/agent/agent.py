from __future__ import annotations

import json
import os
import re
import uuid
from typing import Any

from google.adk.agents import LlmAgent
from google.adk.runners import Runner
from google.adk.sessions import InMemorySessionService
from google.genai import types

MODEL = os.environ.get("ADK_MODEL", "gemini-2.5-flash")

INSTRUCTION = (
  "You are a notebook editing agent. "
  "Given a notebook JSON and a user request, propose an updated notebook. "
  "Respond ONLY with JSON in this schema: "
  "{\"summary\": str, \"notebook\": object, "
  "\"new_cell_index\": int | null}. "
  "Do not include markdown."
)

root_agent = LlmAgent(
  name="notebook_editor",
  model=MODEL,
  instruction=INSTRUCTION,
  description="Edits Jupyter notebooks from user requests.",
)

runner = Runner(
  app_name="notebook-agent-ui",
  agent=root_agent,
  session_service=InMemorySessionService(),
  auto_create_session=True,
)


def _extract_json_text(text: str) -> str | None:
  fenced = re.search(r"```(?:json)?\s*(\{.*\})\s*```", text, flags=re.DOTALL)
  if fenced:
    return fenced.group(1)

  start = text.find("{")
  end = text.rfind("}")
  if start >= 0 and end > start:
    return text[start : end + 1]
  return None


def _parse_payload(text: str) -> dict[str, Any] | None:
  # First, try extracting a fenced JSON block or broad object slice.
  payload_text = _extract_json_text(text)
  if payload_text is not None:
    try:
      parsed = json.loads(payload_text)
      if isinstance(parsed, dict):
        return parsed
    except json.JSONDecodeError:
      pass

  # Then, scan for the first decodable JSON object anywhere in the text.
  decoder = json.JSONDecoder()
  for i, ch in enumerate(text):
    if ch != "{":
      continue
    try:
      parsed, _ = decoder.raw_decode(text[i:])
    except json.JSONDecodeError:
      continue
    if isinstance(parsed, dict):
      return parsed
  return None


async def run_agent(
  notebook: dict[str, Any],
  message: str,
) -> dict[str, Any] | None:
  prompt = {
    "notebook": notebook,
    "request": message,
  }
  events = []
  async for event in runner.run_async(
    user_id="notebook-agent-user",
    session_id=f"session-{uuid.uuid4().hex}",
    new_message=types.Content(
      role="user",
      parts=[types.Part.from_text(text=json.dumps(prompt))],
    ),
  ):
    events.append(event)

  # Last text response should contain the JSON payload.
  text = ""
  for event in reversed(events):
    if getattr(event, "text", None):
      text = event.text
      break
    content = getattr(event, "content", None)
    parts = getattr(content, "parts", None)
    if parts:
      chunks = [getattr(part, "text", "") for part in parts]
      candidate = "".join(chunk for chunk in chunks if chunk)
      if candidate:
        text = candidate
        break

  if not text:
    return None

  return _parse_payload(text)
