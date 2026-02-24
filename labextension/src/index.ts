import {
  JupyterFrontEnd,
  JupyterFrontEndPlugin
} from '@jupyterlab/application';
import { ICommandPalette } from '@jupyterlab/apputils';
import { PageConfig } from '@jupyterlab/coreutils';
import { NotebookActions, INotebookTracker } from '@jupyterlab/notebook';
import { Message } from '@lumino/messaging';
import { Widget } from '@lumino/widgets';

interface ChatResponse {
  summary: string;
  proposed_notebook: unknown;
  diff: string;
  new_cell_index?: number | null;
  is_fallback?: boolean;
}

interface ChatStartResponse {
  job_id: string;
  status: string;
}

interface ChatStatusResponse {
  status: 'pending' | 'running' | 'completed' | 'failed';
  result?: ChatResponse | null;
  error?: string | null;
}

interface HistoryItem {
  ts: number;
  notebook_path: string;
  message: string;
  summary: string;
  is_fallback: boolean;
}

const HISTORY_STORAGE_KEY = 'notebook-agent-ui:history';
const HISTORY_MAX_ITEMS = 40;

class AgentSidebarWidget extends Widget {
  private readonly tracker: INotebookTracker;
  private readonly backendBaseUrl: string;
  private readonly messageInput: HTMLTextAreaElement;
  private readonly sendButton: HTMLButtonElement;
  private readonly acceptButton: HTMLButtonElement;
  private readonly acceptRunButton: HTMLButtonElement;
  private readonly rejectButton: HTMLButtonElement;
  private readonly summaryEl: HTMLDivElement;
  private readonly historyEl: HTMLDivElement;
  private readonly historyToggleBtn: HTMLButtonElement;
  private isBusy = false;
  private historyHidden = false;
  private lastNotebook: any | null = null;
  private proposedNotebook: any | null = null;
  private newCellIndex: number | null = null;
  private previewOriginalNotebook: any | null = null;
  private isPreviewApplied = false;
  private previewChangedCellIndexes: number[] = [];
  private lastExecutionResult: any | null = null;
  private historyItems: HistoryItem[] = [];
  private lineDiffGeneration = 0;

  constructor(tracker: INotebookTracker) {
    super({ node: document.createElement('div') });
    this.tracker = tracker;
    this.addClass('jp-NotebookAgentSidebar');

    this.backendBaseUrl =
      PageConfig.getOption('notebookAgentBaseUrl') ||
      `${PageConfig.getBaseUrl()}proxy/8000`;

    const messageLabel = document.createElement('label');
    messageLabel.textContent = 'Message';

    this.messageInput = document.createElement('textarea');
    this.messageInput.placeholder =
      'Example: add a code cell that prints numbers 1 to 10';
    this.messageInput.addEventListener('keydown', event => {
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        if (!this.isBusy) {
          void this.send();
        }
      }
    });

    const buttonRow = document.createElement('div');
    buttonRow.className = 'jp-NotebookAgentButtons';

    this.sendButton = document.createElement('button');
    this.sendButton.type = 'button';
    this.sendButton.textContent = 'Send';
    this.sendButton.onclick = () => {
      void this.send();
    };

    this.sendButton.onkeydown = event => {
      if (event.key === 'Enter') {
        event.preventDefault();
        event.stopPropagation();
        this.sendButton.click();
      }
    };

    this.node.addEventListener(
      'keydown',
      event => {
        if (event.key !== 'Enter') {
          return;
        }
        if (document.activeElement !== this.sendButton) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        this.sendButton.click();
      },
      true
    );

    this.acceptButton = document.createElement('button');
    this.acceptButton.textContent = 'Accept';
    this.acceptButton.onclick = () => {
      void this.accept(false);
    };

    this.acceptRunButton = document.createElement('button');
    this.acceptRunButton.textContent = 'Accept + Run';
    this.acceptRunButton.onclick = () => {
      void this.accept(true);
    };

    this.rejectButton = document.createElement('button');
    this.rejectButton.textContent = 'Reject';
    this.rejectButton.onclick = () => {
      void this.rejectProposal();
    };

    buttonRow.appendChild(this.sendButton);
    buttonRow.appendChild(this.acceptButton);
    buttonRow.appendChild(this.acceptRunButton);
    buttonRow.appendChild(this.rejectButton);
    this.setProposalActionsVisible(false);

    this.summaryEl = document.createElement('div');
    this.summaryEl.className = 'jp-NotebookAgentSummary';
    this.summaryEl.textContent = '';

    const historyHeader = document.createElement('div');
    historyHeader.className = 'jp-NotebookAgentHistoryHeader';

    const historyTitle = document.createElement('span');
    historyTitle.className = 'jp-NotebookAgentHistoryTitle';
    historyTitle.textContent = 'History';

    this.historyToggleBtn = document.createElement('button');
    this.historyToggleBtn.type = 'button';
    this.historyToggleBtn.textContent = 'Hide';
    this.historyToggleBtn.className = 'jp-NotebookAgentHistoryAction';
    this.historyToggleBtn.onclick = () => this.toggleHistory();

    const historyClearBtn = document.createElement('button');
    historyClearBtn.type = 'button';
    historyClearBtn.textContent = 'Clear';
    historyClearBtn.className = 'jp-NotebookAgentHistoryAction';
    historyClearBtn.onclick = () => this.clearHistory();

    historyHeader.appendChild(historyTitle);
    historyHeader.appendChild(this.historyToggleBtn);
    historyHeader.appendChild(historyClearBtn);

    this.historyEl = document.createElement('div');
    this.historyEl.className = 'jp-NotebookAgentHistory';

    this.node.appendChild(messageLabel);
    this.node.appendChild(this.messageInput);
    this.node.appendChild(buttonRow);
    this.node.appendChild(this.summaryEl);
    this.node.appendChild(historyHeader);
    this.node.appendChild(this.historyEl);

    this.loadHistory();
    this.renderHistory();
  }

  protected onAfterAttach(msg: Message): void {
    super.onAfterAttach(msg);
    window.setTimeout(() => {
      this.messageInput.focus();
    }, 0);
  }

  private toggleHistory(): void {
    this.historyHidden = !this.historyHidden;
    this.historyEl.style.display = this.historyHidden ? 'none' : '';
    this.historyToggleBtn.textContent = this.historyHidden ? 'Show' : 'Hide';
  }

  private clearHistory(): void {
    this.historyItems = [];
    this.saveHistory();
    this.renderHistory();
  }

  private loadHistory(): void {
    try {
      const raw = window.localStorage.getItem(HISTORY_STORAGE_KEY);
      if (!raw) {
        this.historyItems = [];
        return;
      }
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        this.historyItems = parsed as HistoryItem[];
      } else {
        this.historyItems = [];
      }
    } catch {
      this.historyItems = [];
    }
  }

  private saveHistory(): void {
    try {
      window.localStorage.setItem(
        HISTORY_STORAGE_KEY,
        JSON.stringify(this.historyItems.slice(0, HISTORY_MAX_ITEMS))
      );
    } catch {
      // Ignore storage errors.
    }
  }

  private addHistoryItem(item: HistoryItem): void {
    this.historyItems = [item, ...this.historyItems].slice(0, HISTORY_MAX_ITEMS);
    this.saveHistory();
    this.renderHistory();
  }

  private renderHistory(): void {
    this.historyEl.textContent = '';
    if (this.historyItems.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'jp-NotebookAgentHistoryEmpty';
      empty.textContent = 'No messages yet.';
      this.historyEl.appendChild(empty);
      return;
    }

    for (const item of this.historyItems) {
      const row = document.createElement('div');
      row.className = 'jp-NotebookAgentHistoryItem';

      const meta = document.createElement('div');
      meta.className = 'jp-NotebookAgentHistoryMeta';
      const stamp = new Date(item.ts).toLocaleString();
      const fallbackSuffix = item.is_fallback ? ' (fallback)' : '';
      meta.textContent = `${stamp} - ${item.notebook_path}${fallbackSuffix}`;

      const prompt = document.createElement('div');
      prompt.className = 'jp-NotebookAgentHistoryPrompt';
      prompt.textContent = item.message;

      const summary = document.createElement('div');
      summary.className = 'jp-NotebookAgentHistorySummary';
      summary.textContent = item.summary;

      row.appendChild(meta);
      row.appendChild(prompt);
      row.appendChild(summary);
      this.historyEl.appendChild(row);
    }
  }

  private setSummary(
    text: string,
    type: 'info' | 'success' | 'warn' | 'error' = 'info'
  ): void {
    this.summaryEl.textContent = text;
    this.summaryEl.className = `jp-NotebookAgentSummary na-has-text na-${type}`;
  }

  private clearSummary(): void {
    this.summaryEl.textContent = '';
    this.summaryEl.className = 'jp-NotebookAgentSummary';
  }

  private clearProposal(): void {
    this.proposedNotebook = null;
    this.newCellIndex = null;
    this.setProposalActionsVisible(false);
    this.setSummary('Proposal rejected.', 'warn');
  }

  private async rejectProposal(): Promise<void> {
    if (this.isBusy) {
      return;
    }
    this.setBusy(true);
    try {
      await this.restorePreview();
      this.clearProposal();
      this.messageInput.value = '';
    } finally {
      this.setBusy(false);
    }
  }

  private setProposalActionsVisible(visible: boolean): void {
    const display = visible ? '' : 'none';
    this.acceptButton.style.display = display;
    this.acceptRunButton.style.display = display;
    this.rejectButton.style.display = display;
  }

  private setBusy(busy: boolean): void {
    this.isBusy = busy;
    this.sendButton.disabled = busy;
    this.acceptButton.disabled = busy;
    this.acceptRunButton.disabled = busy;
    this.rejectButton.disabled = busy;
    this.messageInput.disabled = busy;
  }

  private async readError(response: Response): Promise<string> {
    const fallback = `Request failed (${response.status}).`;
    try {
      const payload = (await response.json()) as { detail?: string };
      return payload.detail ? `${fallback} ${payload.detail}` : fallback;
    } catch {
      try {
        const text = (await response.text()).trim();
        return text ? `${fallback} ${text.slice(0, 300)}` : fallback;
      } catch {
        return fallback;
      }
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise(resolve => {
      window.setTimeout(resolve, ms);
    });
  }

  private getCellSource(cell: any): string {
    if (!cell || cell.source === undefined || cell.source === null) {
      return '';
    }
    if (Array.isArray(cell.source)) {
      return cell.source.join('');
    }
    if (typeof cell.source === 'string') {
      return cell.source;
    }
    return '';
  }

  private computeChangedCellIndexes(): number[] {
    if (!this.lastNotebook || !this.proposedNotebook) {
      return [];
    }
    const beforeCells = this.lastNotebook.cells || [];
    const afterCells = this.proposedNotebook.cells || [];
    const maxCells = Math.max(beforeCells.length, afterCells.length);
    const changed: number[] = [];
    for (let i = 0; i < maxCells; i++) {
      const beforeCell = beforeCells[i];
      const afterCell = afterCells[i];
      const beforeSource = this.getCellSource(beforeCell);
      const afterSource = this.getCellSource(afterCell);
      const beforeType = beforeCell?.cell_type ?? 'none';
      const afterType = afterCell?.cell_type ?? 'none';
      if (beforeSource !== afterSource || beforeType !== afterType) {
        changed.push(i);
      }
    }
    return changed;
  }

  // LCS-based line diff. Returns ops in order: 'eq' | 'ins' | 'del'.
  private computeLineDiff(
    before: string,
    after: string
  ): Array<{ op: 'eq' | 'ins' | 'del'; line: string }> {
    const a = before.length === 0 ? [] : before.split('\n');
    const b = after.length === 0 ? [] : after.split('\n');
    // Skip expensive diff for very large cells.
    if (a.length > 500 || b.length > 500) {
      return b.map(l => ({ op: 'ins' as const, line: l }));
    }
    const m = a.length;
    const n = b.length;
    const dp: number[][] = Array.from({ length: m + 1 }, () =>
      new Array(n + 1).fill(0)
    );
    for (let i = 1; i <= m; i++) {
      for (let j = 1; j <= n; j++) {
        dp[i][j] =
          a[i - 1] === b[j - 1]
            ? dp[i - 1][j - 1] + 1
            : Math.max(dp[i - 1][j], dp[i][j - 1]);
      }
    }
    const result: Array<{ op: 'eq' | 'ins' | 'del'; line: string }> = [];
    let i = m;
    let j = n;
    while (i > 0 || j > 0) {
      if (i > 0 && j > 0 && a[i - 1] === b[j - 1]) {
        result.unshift({ op: 'eq', line: b[j - 1] });
        i--;
        j--;
      } else if (j > 0 && (i === 0 || dp[i][j - 1] >= dp[i - 1][j])) {
        result.unshift({ op: 'ins', line: b[j - 1] });
        j--;
      } else {
        result.unshift({ op: 'del', line: a[i - 1] });
        i--;
      }
    }
    return result;
  }

  // Stamps diff colours directly onto CodeMirror's DOM.
  // 'ins' lines get a green class; 'del' lines become ghost elements injected
  // between the live .cm-line nodes.
  private applyLineDiffHighlights(
    cellNode: HTMLElement,
    before: string,
    after: string
  ): void {
    const ops = this.computeLineDiff(before, after);
    const cmContent = cellNode.querySelector('.cm-content');
    if (!cmContent) {
      return;
    }
    // Only direct .cm-line children — skip existing ghost elements.
    const cmLines = Array.from(
      cmContent.querySelectorAll(':scope > .cm-line')
    ) as HTMLElement[];

    let lineIdx = 0; // tracks position in the rendered (ins + eq) lines
    for (const { op, line } of ops) {
      if (op === 'eq') {
        lineIdx++;
      } else if (op === 'ins') {
        if (lineIdx < cmLines.length) {
          cmLines[lineIdx].classList.add('na-diff-add');
        }
        lineIdx++;
      } else {
        // Deleted line: inject a read-only ghost div before the current line.
        const ghost = document.createElement('div');
        ghost.className = 'na-diff-del';
        ghost.dataset.naDiffGhost = '1';
        ghost.textContent = line || '\u00a0';
        const ref = lineIdx < cmLines.length ? cmLines[lineIdx] : null;
        if (ref) {
          cmContent.insertBefore(ghost, ref);
        } else {
          cmContent.appendChild(ghost);
        }
      }
    }
  }

  private clearLineDiffHighlights(): void {
    const panel = this.tracker.currentWidget;
    if (!panel) {
      return;
    }
    for (const el of Array.from(
      panel.node.querySelectorAll('[data-na-diff-ghost]')
    )) {
      el.parentNode?.removeChild(el);
    }
    for (const el of Array.from(
      panel.node.querySelectorAll('.na-diff-add')
    )) {
      (el as HTMLElement).classList.remove('na-diff-add');
    }
  }

  private clearNotebookPreviewHighlights(): void {
    this.lineDiffGeneration++; // cancel any pending line-diff timeout
    const panel = this.tracker.currentWidget;
    if (!panel) {
      return;
    }
    const widgets = panel.content.widgets || [];
    for (const cell of widgets) {
      cell.removeClass('jp-NotebookAgentPreviewCell');
    }
    this.clearLineDiffHighlights();
  }

  private applyNotebookPreviewHighlights(): void {
    const panel = this.tracker.currentWidget;
    if (!panel) {
      return;
    }
    this.clearNotebookPreviewHighlights();
    const changedIndexes = this.computeChangedCellIndexes();
    this.previewChangedCellIndexes = changedIndexes;
    const widgets = panel.content.widgets || [];
    for (const idx of changedIndexes) {
      if (idx >= 0 && idx < widgets.length) {
        widgets[idx].addClass('jp-NotebookAgentPreviewCell');
      }
    }

    // Apply line-level diff colours after CodeMirror has rendered.
    const beforeCells: any[] = (this.lastNotebook as any)?.cells ?? [];
    const afterCells: any[] = (this.proposedNotebook as any)?.cells ?? [];
    const gen = ++this.lineDiffGeneration;
    window.setTimeout(() => {
      if (gen !== this.lineDiffGeneration) {
        return; // a newer highlight pass or a clear superseded this one
      }
      for (const idx of changedIndexes) {
        const cellWidget = widgets[idx];
        if (!cellWidget) {
          continue;
        }
        const before = this.getCellSource(beforeCells[idx]);
        const after = this.getCellSource(afterCells[idx]);
        this.applyLineDiffHighlights(cellWidget.node, before, after);
      }
    }, 150);
  }

  private applyPreviewToNotebook(): void {
    const panel = this.tracker.currentWidget;
    if (!panel || !this.proposedNotebook) {
      return;
    }
    if (!this.isPreviewApplied) {
      this.previewOriginalNotebook = panel.context.model.toJSON();
    }
    panel.context.model.fromJSON(this.proposedNotebook);
    this.isPreviewApplied = true;
    this.applyNotebookPreviewHighlights();
  }

  private async restorePreview(): Promise<void> {
    if (!this.isPreviewApplied) {
      return;
    }
    const panel = this.tracker.currentWidget;
    if (!panel || !this.previewOriginalNotebook) {
      this.isPreviewApplied = false;
      this.previewOriginalNotebook = null;
      this.previewChangedCellIndexes = [];
      return;
    }
    this.clearNotebookPreviewHighlights();
    panel.context.model.fromJSON(this.previewOriginalNotebook);
    this.isPreviewApplied = false;
    this.previewOriginalNotebook = null;
    this.previewChangedCellIndexes = [];
  }

  private async pollChatJob(jobId: string): Promise<ChatResponse> {
    const maxAttempts = 240;
    const intervalMs = 1000;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const response = await fetch(
        `${this.backendBaseUrl}/chat/status/${encodeURIComponent(jobId)}`
      );
      if (!response.ok) {
        throw new Error(await this.readError(response));
      }
      const status = (await response.json()) as ChatStatusResponse;
      if (status.status === 'completed' && status.result) {
        return status.result;
      }
      if (status.status === 'failed') {
        throw new Error(status.error || 'Chat job failed.');
      }
      await this.sleep(intervalMs);
    }

    throw new Error('Timed out waiting for proposal.');
  }

  private async send(): Promise<void> {
    if (this.isBusy) {
      return;
    }
    const panel = this.tracker.currentWidget;
    if (!panel) {
      this.setSummary('No active notebook.', 'warn');
      return;
    }
    const message = this.messageInput.value.trim();
    if (!message) {
      this.setSummary('Enter a message first.', 'warn');
      return;
    }

    const notebookJson = panel.context.model.toJSON();
    this.lastNotebook = notebookJson;
    const executionResult = this.lastExecutionResult;
    this.lastExecutionResult = null;
    const basePayload = {
      notebook_path: panel.context.path,
      message,
      notebook: notebookJson
    };
    const payload = executionResult
      ? { ...basePayload, execution_result: executionResult }
      : basePayload;

    this.proposedNotebook = null;
    this.newCellIndex = null;
    this.setProposalActionsVisible(false);
    this.setBusy(true);
    this.setSummary('Queued request...', 'info');
    try {
      const startResponse = await fetch(`${this.backendBaseUrl}/chat/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });

      if (!startResponse.ok) {
        this.setSummary(await this.readError(startResponse), 'error');
        return;
      }

      const startData = (await startResponse.json()) as ChatStartResponse;
      this.setSummary('Generating proposal...', 'info');
      const data = await this.pollChatJob(startData.job_id);
      this.proposedNotebook = data.proposed_notebook;
      this.newCellIndex = data.new_cell_index ?? null;
      this.setProposalActionsVisible(!!this.proposedNotebook);
      if (data.is_fallback) {
        this.setSummary(`${data.summary}\nPreview not applied automatically.`, 'warn');
      } else {
        this.setSummary(`${data.summary}\nPreview applied — accept or reject below.`, 'success');
        this.applyPreviewToNotebook();
      }

      this.addHistoryItem({
        ts: Date.now(),
        notebook_path: panel.context.path,
        message,
        summary: data.summary,
        is_fallback: !!data.is_fallback
      });
    } catch (error) {
      const errorText = error instanceof Error ? error.message : String(error);
      this.setSummary(`Failed to contact backend: ${errorText}`, 'error');
    } finally {
      this.setBusy(false);
    }
  }

  private async accept(runAfter: boolean): Promise<void> {
    if (this.isBusy) {
      return;
    }
    if (!this.proposedNotebook) {
      this.summaryEl.textContent = 'No proposal to apply.';
      return;
    }

    const panel = this.tracker.currentWidget;
    if (!panel) {
      this.setSummary('No active notebook.', 'warn');
      return;
    }

    this.setBusy(true);
    this.setSummary('Applying proposal...', 'info');
    try {
      const runIndex =
        this.newCellIndex ??
        (this.previewChangedCellIndexes.length > 0
          ? this.previewChangedCellIndexes[0]
          : panel.content.activeCellIndex);

      panel.context.model.fromJSON(this.proposedNotebook);
      this.proposedNotebook = null;
      this.newCellIndex = null;
      this.setProposalActionsVisible(false);
      await panel.context.save();
      this.setSummary('Applied proposal.', 'success');

      if (runAfter) {
        panel.content.activeCellIndex = Math.max(0, runIndex);
        await NotebookActions.run(panel.content, panel.context.sessionContext);

        // Capture execution result from the updated notebook model.
        const updatedNb = panel.context.model.toJSON() as any;
        const updatedCells: any[] = updatedNb.cells ?? [];
        const ranCell =
          runIndex >= 0 && runIndex < updatedCells.length
            ? updatedCells[runIndex]
            : null;

        if (ranCell && ranCell.cell_type === 'code') {
          const cellOutputs: any[] = ranCell.outputs ?? [];
          const errorOutput =
            cellOutputs.find((o: any) => o.output_type === 'error') ?? null;
          const execStatus = errorOutput ? 'error' : 'ok';

          void fetch(`${this.backendBaseUrl}/execution/result`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              notebook_path: panel.context.path,
              cell_index: runIndex,
              execution_count: ranCell.execution_count ?? null,
              status: execStatus,
              outputs: cellOutputs,
              error: errorOutput
                ? {
                    ename: errorOutput.ename ?? '',
                    evalue: errorOutput.evalue ?? '',
                    traceback: errorOutput.traceback ?? []
                  }
                : null,
              ran_at: Date.now() / 1000
            })
          }).catch(() => undefined);

          if (errorOutput) {
            const errMsg = [errorOutput.ename, errorOutput.evalue]
              .filter(Boolean)
              .join(': ');
            this.lastExecutionResult = {
              cell_index: runIndex,
              status: 'error',
              error: {
                ename: errorOutput.ename ?? '',
                evalue: errorOutput.evalue ?? '',
                traceback: errorOutput.traceback ?? []
              },
              outputs: cellOutputs
            };
            this.setSummary(`Cell ran but failed:\n${errMsg}`, 'error');
            this.messageInput.value = `Fix the error: ${errMsg}`;
          } else {
            this.lastExecutionResult = null;
            this.setSummary('Cell ran successfully.', 'success');
            this.messageInput.value = '';
          }
        } else {
          this.setSummary('Applied proposal and ran the cell.', 'success');
          this.messageInput.value = '';
        }
      } else {
        this.messageInput.value = '';
      }

      this.clearNotebookPreviewHighlights();
      this.isPreviewApplied = false;
      this.previewOriginalNotebook = null;
      this.previewChangedCellIndexes = [];
    } catch (error) {
      const errorText = error instanceof Error ? error.message : String(error);
      this.setSummary(`Failed to apply proposal:\n${errorText}`, 'error');
    } finally {
      this.setBusy(false);
    }
  }
}

const plugin: JupyterFrontEndPlugin<void> = {
  id: 'notebook-agent-ui',
  autoStart: true,
  requires: [INotebookTracker, ICommandPalette],
  activate: (
    app: JupyterFrontEnd,
    tracker: INotebookTracker,
    palette: ICommandPalette
  ) => {
    const sidebar = new AgentSidebarWidget(tracker);
    sidebar.id = 'jp-notebook-agent-sidebar';
    sidebar.title.label = '';
    sidebar.title.caption = 'Notebook Agent';
    sidebar.title.closable = false;
    sidebar.title.iconClass = 'jp-NotebookAgentSideIcon';

    app.shell.add(sidebar, 'left', { rank: 600 });

    app.commands.addCommand('notebook-agent-ui:open', {
      label: 'Notebook Agent',
      execute: () => {
        app.shell.activateById(sidebar.id);
      }
    });

    palette.addItem({
      command: 'notebook-agent-ui:open',
      category: 'Notebook Operations'
    });

    app.shell.addClass('jp-NotebookAgentShell');
  }
};

export default plugin;
