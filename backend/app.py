from __future__ import annotations

import asyncio
import os
import time
import uuid
from typing import Any

from fastapi import FastAPI, HTTPException
from pydantic import BaseModel

from notebook_ops import (
  apply_notebook_update,
  diff_notebooks,
  load_notebook,
  propose_edit_fallback,
)

try:
  from agent.agent import run_agent
except Exception:
  run_agent = None


class ExecutionResultRef(BaseModel):
  cell_index: int
  status: str
  error: dict[str, Any] | None = None
  outputs: list[dict[str, Any]] | None = None


class ChatRequest(BaseModel):
  notebook_path: str
  message: str
  notebook: dict[str, Any] | None = None
  execution_result: ExecutionResultRef | None = None


class ChatResponse(BaseModel):
  summary: str
  proposed_notebook: dict[str, Any]
  diff: str
  new_cell_index: int | None = None
  is_fallback: bool = False


class ChatStartResponse(BaseModel):
  job_id: str
  status: str


class ChatStatusResponse(BaseModel):
  status: str
  result: ChatResponse | None = None
  error: str | None = None


class ApplyRequest(BaseModel):
  notebook_path: str
  proposed_notebook: dict[str, Any]


class ApplyResponse(BaseModel):
  status: str


class ExecutionResultRequest(BaseModel):
  notebook_path: str
  cell_index: int
  cell: dict[str, Any] | None = None
  execution_count: int | None = None
  status: str | None = None
  outputs: list[dict[str, Any]] | None = None
  error: dict[str, Any] | None = None
  ran_at: float | None = None


class ExecutionResultResponse(BaseModel):
  status: str


app = FastAPI()
chat_jobs: dict[str, dict[str, Any]] = {}
MAX_CHAT_JOBS = 200
CHAT_JOB_TIMEOUT_SECONDS = int(os.environ.get("CHAT_JOB_TIMEOUT_SECONDS", "180"))
execution_results: list[dict[str, Any]] = []
MAX_EXECUTION_RESULTS = 500


def _trim_execution_results() -> None:
  if len(execution_results) <= MAX_EXECUTION_RESULTS:
    return
  del execution_results[: len(execution_results) - MAX_EXECUTION_RESULTS]


def _trim_chat_jobs() -> None:
  if len(chat_jobs) <= MAX_CHAT_JOBS:
    return
  oldest = sorted(
    chat_jobs.items(),
    key=lambda item: item[1].get("created_at", 0.0),
  )[: len(chat_jobs) - MAX_CHAT_JOBS]
  for job_id, _ in oldest:
    chat_jobs.pop(job_id, None)


async def _generate_chat_response(request: ChatRequest) -> ChatResponse:
  if request.notebook is None:
    notebook = load_notebook(request.notebook_path)
  else:
    notebook = request.notebook

  # Augment the message with execution error context when the last run failed.
  message = request.message
  if request.execution_result and request.execution_result.status == "error":
    err = request.execution_result.error or {}
    ename = err.get("ename", "Error")
    evalue = err.get("evalue", "")
    error_str = f"{ename}: {evalue}".strip(": ")
    message = (
      f"{request.message}\n\n"
      f"The cell at index {request.execution_result.cell_index} was just executed "
      f"and failed with: {error_str}\n"
      f"Please fix the notebook to resolve this error "
      f"(e.g. add a '!pip install <package>' cell before the failing cell, "
      f"or correct the code)."
    )

  result: dict[str, Any] | None
  used_fallback = False
  if run_agent is None or os.environ.get("ADK_DISABLE_LLM") == "1":
    result = propose_edit_fallback(notebook, message)
    used_fallback = True
  else:
    invalid_model_response = False
    result = None
    attempts = [
      message,
      (
        f"{message}\n\n"
        "IMPORTANT: Respond with strict JSON only in schema "
        "{\"summary\": str, \"notebook\": object, \"new_cell_index\": int | null}. "
        "Do not include markdown."
      ),
      (
        f"{message}\n\n"
        "Return ONLY valid JSON object with keys summary, notebook, new_cell_index. "
        "No prose, no backticks."
      ),
    ]
    for prompt in attempts:
      try:
        candidate = await run_agent(notebook, prompt)
      except Exception:
        candidate = None
      if isinstance(candidate, dict) and "notebook" in candidate:
        result = candidate
        break
      invalid_model_response = True

    # Fall back to deterministic behavior if the model still fails.
    if result is None or not isinstance(result, dict) or "notebook" not in result:
      result = propose_edit_fallback(notebook, message)
      used_fallback = True
      if invalid_model_response:
        result["summary"] = (
          "Fallback proposal generated because the model response was invalid."
        )

  if result is None:
    raise HTTPException(status_code=400, detail="No proposal produced")

  proposed = result["notebook"]
  diff = diff_notebooks(notebook, proposed)
  return ChatResponse(
    summary=result.get("summary", "Proposed notebook edit"),
    proposed_notebook=proposed,
    diff=diff,
    new_cell_index=result.get("new_cell_index"),
    is_fallback=used_fallback,
  )


async def _run_chat_job(job_id: str, request: ChatRequest) -> None:
  chat_jobs[job_id]["status"] = "running"
  chat_jobs[job_id]["updated_at"] = time.time()
  try:
    result = await asyncio.wait_for(
      _generate_chat_response(request),
      timeout=CHAT_JOB_TIMEOUT_SECONDS,
    )
    chat_jobs[job_id]["status"] = "completed"
    chat_jobs[job_id]["result"] = result
  except asyncio.TimeoutError:
    chat_jobs[job_id]["status"] = "failed"
    chat_jobs[job_id]["error"] = (
      f"Timed out while generating proposal after {CHAT_JOB_TIMEOUT_SECONDS} seconds."
    )
  except Exception as exc:
    chat_jobs[job_id]["status"] = "failed"
    chat_jobs[job_id]["error"] = str(exc)
  finally:
    chat_jobs[job_id]["updated_at"] = time.time()


@app.post("/chat", response_model=ChatResponse)
async def chat(request: ChatRequest) -> ChatResponse:
  return await _generate_chat_response(request)


@app.post("/chat/start", response_model=ChatStartResponse)
async def chat_start(request: ChatRequest) -> ChatStartResponse:
  job_id = uuid.uuid4().hex
  chat_jobs[job_id] = {
    "status": "pending",
    "result": None,
    "error": None,
    "created_at": time.time(),
    "updated_at": time.time(),
  }
  _trim_chat_jobs()
  asyncio.create_task(_run_chat_job(job_id, request))
  return ChatStartResponse(job_id=job_id, status="pending")


@app.get("/chat/status/{job_id}", response_model=ChatStatusResponse)
async def chat_status(job_id: str) -> ChatStatusResponse:
  job = chat_jobs.get(job_id)
  if job is None:
    raise HTTPException(status_code=404, detail="Chat job not found")
  return ChatStatusResponse(
    status=job["status"],
    result=job["result"],
    error=job["error"],
  )


@app.post("/apply", response_model=ApplyResponse)
async def apply(request: ApplyRequest) -> ApplyResponse:
  try:
    apply_notebook_update(request.notebook_path, request.proposed_notebook)
  except Exception as exc:
    raise HTTPException(status_code=500, detail=str(exc)) from exc
  return ApplyResponse(status="ok")


@app.post("/execution/result", response_model=ExecutionResultResponse)
async def execution_result(request: ExecutionResultRequest) -> ExecutionResultResponse:
  payload = request.dict()
  payload["received_at"] = time.time()
  execution_results.append(payload)
  _trim_execution_results()
  return ExecutionResultResponse(status="ok")
