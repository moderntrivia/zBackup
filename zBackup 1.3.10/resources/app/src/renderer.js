const $ = (selector) => document.querySelector(selector);
const masterList = $('#master-list');
const backupList = $('#backup-list');
const driveSelect = $('#drive-select');
const backupButton = $('#backup-button');
const backupStatus = $('#backup-status');
const liveStatus = $('#live-status');
const progressLabel = $('#progress-label');
const progressCount = $('#progress-count');
const progressTrack = $('#progress-track');
const progressFill = $('#progress-fill');
let state;
let selectedFolder = null;
let busy = false;
let cancelRequested = false;

function renderMaster() {
  masterList.replaceChildren();
  const folders = state.settings.masterFolders;
  if (folders.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = 'No folders selected';
    masterList.append(empty);
  }
  for (const folder of folders) {
    const row = document.createElement('button');
    row.className = `folder-entry${selectedFolder === folder ? ' selected' : ''}`;
    row.type = 'button';
    row.setAttribute('role', 'option');
    row.setAttribute('aria-selected', String(selectedFolder === folder));
    row.textContent = folder;
    row.title = folder;
    row.addEventListener('click', () => {
      selectedFolder = selectedFolder === folder ? null : folder;
      renderMaster();
    });
    masterList.append(row);
  }
  $('#remove-folder').disabled = busy || !selectedFolder;
  $('#source-drive').textContent = state.sourceDriveLabel;
}

function renderDrives() {
  const current = state.settings.backupDrive || '';
  driveSelect.replaceChildren();
  const placeholder = document.createElement('option');
  placeholder.value = '';
  placeholder.textContent = state.drives.length ? 'Select a drive' : 'No drives available';
  driveSelect.append(placeholder);
  for (const drive of state.drives) {
    const option = document.createElement('option');
    option.value = drive.root;
    option.textContent = drive.label;
    driveSelect.append(option);
  }
  driveSelect.value = current;
  driveSelect.disabled = busy || state.drives.length === 0;
  $('#destination-drive').textContent = current
    ? state.drives.find((drive) => drive.root === current)?.label || current
    : 'Select a backup drive';
}

function renderContents() {
  backupList.replaceChildren();
  if (!state.settings.backupDrive) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = 'Select a backup drive';
    backupList.append(empty);
    return;
  }
  if (state.backupContents.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = 'zBackup is empty';
    backupList.append(empty);
    return;
  }
  for (const item of state.backupContents) {
    const row = document.createElement('div');
    row.className = 'folder-entry destination-entry';
    row.textContent = item.name + (item.isDirectory ? '/' : '');
    backupList.append(row);
  }
}

function formatBytes(bytes) {
  if (bytes >= 1024 ** 3) return `${(bytes / (1024 ** 3)).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / (1024 ** 2)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function render() {
  $('#version').textContent = `version ${state.version}`;
  const lastBackup = state.settings.lastSuccessfulBackup;
  let lastBackupLabel = 'Never';
  if (lastBackup) {
    const timestamp = new Date(lastBackup);
    const includesTime = /T\d{2}:\d{2}/.test(lastBackup);
    lastBackupLabel = Number.isNaN(timestamp.getTime()) || !includesTime ? lastBackup : new Intl.DateTimeFormat('en-US', {
      weekday: 'long', month: 'long', day: 'numeric', year: 'numeric',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true
    }).format(timestamp);
  }
  $('#last-backup').textContent = `Last Backup on ${lastBackupLabel}`;
  backupButton.disabled = cancelRequested;
  backupButton.setAttribute('aria-label', busy ? (cancelRequested ? 'Cancelling backup' : 'Cancel backup') : 'Start backup');
  backupButton.title = busy ? (cancelRequested ? 'Cancelling backup…' : 'Click to cancel backup') : 'Start backup';
  $('#add-folder').disabled = busy;
  driveSelect.disabled = busy || state.drives.length === 0;
  renderMaster();
  renderDrives();
  renderContents();
}

async function refresh() {
  state = await window.qbackup.getState();
  if (selectedFolder && !state.settings.masterFolders.includes(selectedFolder)) selectedFolder = null;
  render();
}

async function handle(action) {
  liveStatus.textContent = '';
  try {
    state = await action();
    render();
  } catch (error) {
    liveStatus.textContent = error.message || String(error);
  }
}

$('#add-folder').addEventListener('click', () => handle(() => window.qbackup.addFolder()));
$('#window-minimize').addEventListener('click', () => window.qbackup.minimizeWindow());
$('#window-maximize').addEventListener('click', () => window.qbackup.toggleMaximize());
$('#window-close').addEventListener('click', () => window.qbackup.closeWindow());
$('#remove-folder').addEventListener('click', () => {
  if (!selectedFolder) return;
  const folder = selectedFolder;
  selectedFolder = null;
  handle(() => window.qbackup.removeFolder(folder));
});
driveSelect.addEventListener('change', () => {
  if (driveSelect.value) handle(() => window.qbackup.selectDrive(driveSelect.value));
});
backupButton.addEventListener('click', async () => {
  if (busy) {
    if (cancelRequested) return;
    cancelRequested = true;
    backupStatus.textContent = 'Cancelling backup…';
    render();
    try {
      const cancelled = await window.qbackup.cancelBackup();
      if (!cancelled) cancelRequested = false;
    } catch (error) {
      cancelRequested = false;
      liveStatus.textContent = error.message || String(error);
    }
    render();
    return;
  }
  busy = true;
  cancelRequested = false;
  liveStatus.textContent = '';
  backupStatus.textContent = 'Backing up…';
  progressLabel.textContent = 'Scanning folders…';
  progressCount.textContent = '';
  progressFill.classList.add('indeterminate');
  progressFill.style.width = '28%';
  progressTrack.setAttribute('aria-valuenow', '0');
  render();
  try {
    const result = await window.qbackup.startBackup();
    if (result.cancelled) {
      state = result.state;
      progressLabel.textContent = 'Backup cancelled';
      backupStatus.textContent = 'Backup cancelled. Completed files remain in zBackup.';
      if (progressFill.classList.contains('indeterminate')) {
        progressFill.style.width = '0%';
        progressTrack.setAttribute('aria-valuenow', '0');
      }
    } else {
      state = result;
      backupStatus.textContent = result.backupErrors?.length ? `Backup finished with ${result.backupErrors.length} error(s).` : 'Backup complete.';
      progressFill.classList.remove('indeterminate');
      progressFill.style.width = '100%';
      progressTrack.setAttribute('aria-valuenow', '100');
      if (result.backupErrors?.length) await window.qbackup.showBackupErrors(result.backupErrors);
    }
    render();
  } catch (error) {
    backupStatus.textContent = 'Backup failed.';
    liveStatus.textContent = error.message || String(error);
  } finally {
    busy = false;
    cancelRequested = false;
    progressFill.classList.remove('indeterminate');
    render();
  }
});

window.qbackup.onBackupProgress((progress) => {
  if (progress.phase === 'scan') {
    progressLabel.textContent = `Scanning ${progress.name}…`;
    progressCount.textContent = '';
    progressFill.classList.add('indeterminate');
    progressFill.style.width = '28%';
    backupStatus.textContent = 'Scanning folders…';
    return;
  }

  const total = progress.total || 0;
  const copied = progress.copied || 0;
  const totalBytes = progress.totalBytes || 0;
  const copiedBytes = progress.copiedBytes || 0;
  const percent = totalBytes ? Math.floor((copiedBytes / totalBytes) * 100) : total ? Math.floor((copied / total) * 100) : 100;
  progressLabel.textContent = progress.path ? `Copying ${progress.path}` : 'Copying folders…';
  progressCount.textContent = total ? `${copied.toLocaleString()} of ${total.toLocaleString()} files` : 'Folder structure';
  progressFill.classList.remove('indeterminate');
  progressFill.style.width = `${percent}%`;
  progressTrack.setAttribute('aria-valuenow', String(percent));
  backupStatus.textContent = total
    ? `${formatBytes(copiedBytes)} / ${formatBytes(totalBytes)} · ${percent}%`
    : 'Copying folder structure…';
});

refresh().catch((error) => { liveStatus.textContent = error.message || String(error); });

