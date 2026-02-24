# Notebook Agent (JupyterLab 4) - Minimal Example

## What this is

A minimal JupyterLab 4 extension that opens a dialog UI to talk to an ADK-based
agent, propose notebook edits, show unified diffs, and apply or run the changes.

## Status

- JupyterLab 4.5.2 is running in your environment.
- RTC is provided by `jupyter-collaboration` (already installed and enabled).
- The base image also has JupyterLab 3.6.8 on `PATH`. Use
  `/opt/conda/envs/jupyterlab4/bin/jupyter` for extension build/install commands.

## Backend (ADK + FastAPI)

The backend lives in `notebook_agent_jlab4/backend` and exposes:

- `POST /chat` to propose edits
- `POST /apply` to write the notebook

### Run backend

```bash
cd /home/jupyter/notebook_agent_jlab4/backend

# Ensure dependencies
/opt/conda/envs/jupyterlab4/bin/python3.10 -m pip install -r requirements.txt

# Point ADK imports at the local repo
export PYTHONPATH=/home/jupyter/adk-python/src

# If you want a no-LLM fallback:
export ADK_DISABLE_LLM=1

# Start the server
/opt/conda/envs/jupyterlab4/bin/python3.10 -m uvicorn app:app --host 0.0.0.0 --port 8000
```

If you want to use a real model, unset `ADK_DISABLE_LLM` and use ADC
(Application Default Credentials). Make sure Vertex AI API is enabled and set:

```bash
export GOOGLE_CLOUD_PROJECT=your-project-id
export GOOGLE_CLOUD_REGION=us-central1
```

Optional: `export ADK_MODEL=gemini-2.5-flash`

## JupyterLab extension

The extension lives in `notebook_agent_jlab4/labextension`.

### Build and install (JupyterLab 4)

```bash
cd /home/jupyter/notebook_agent_jlab4/labextension

# Install JS deps
jlpm install

# Build extension
jlpm run build

# (equivalent explicit step for JupyterLab 4)
/opt/conda/envs/jupyterlab4/bin/jupyter labextension build .

# Install into JupyterLab 4
/opt/conda/envs/jupyterlab4/bin/jupyter labextension install .

# Restart JupyterLab after install
```

### Use

- Open a notebook.
- Run the command `Notebook Agent` from the command palette.
- Enter a request like "add a new cell that prints hello".
- Review diff, then Accept / Reject / Accept + Run.

## RTC (Real-Time Collaboration)

RTC uses the `jupyter-collaboration` stack in JupyterLab 4. It is already
installed and enabled (`jupyter_server_ydoc` + `@jupyter/collaboration-extension`).
Restart JupyterLab after any changes to ensure it is active.
