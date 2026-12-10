const { app, BrowserWindow, Menu, dialog, ipcMain } = require('electron');
// Do not let Electron interpret user files named *.asar as virtual app archives.
const fs = require('original-fs');
const fsp = fs.promises;
const path = require('node:path');
const os = require('node:os');
const { pipeline } = require('node:stream/promises');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);
const APP_NAME = 'zBackup';
const LEGACY_APP_NAME = 'QBackup';
const SETTINGS_NAME = 'settings.json';
const VERSION = app.getVersion();
let mainWindow;
let errorReportWindow;
let settings = { masterFolders: [], backupDrive: null, lastSuccessfulBackup: null };
let savingSettings = Promise.resolve();
let backupInProgress = false;
let backupAbortController = null;

function settingsFilePath() {
  const folder = app.isPackaged ? path.dirname(app.getPath('exe')) : app.getAppPath();
  return path.join(folder, SETTINGS_NAME);
}

function isWindowsSystemDrive(root) {
  return process.platform === 'win32' && path.parse(root).root.toUpperCase() === 'C:\\';
}

function windowsDriveLabel(root, volumeName = '') {
  const letter = path.parse(root).root.slice(0, 2).toUpperCase();
  return volumeName ? `${volumeName} (${letter})` : `Local Disk (${letter})`;
}

async function listWindowsDrives() {
  const script = "$ErrorActionPreference='Stop'; Get-CimInstance Win32_LogicalDisk | Select-Object DeviceID,VolumeName,DriveType | ConvertTo-Json -Compress";
  let stdout = '';
  try {
    ({ stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true,
      timeout: 7000,
      maxBuffer: 1024 * 1024
    }));
  } catch {
    return [];
  }
  let rows;
  try {
    rows = JSON.parse(stdout.trim() || '[]');
  } catch {
    return [];
  }
  if (!Array.isArray(rows)) rows = [rows];
  return rows
    .filter((row) => typeof row.DeviceID === 'string' && row.DeviceID.toUpperCase() !== 'C:')
    .map((row) => {
      const root = `${row.DeviceID}\\`;
      return { root, label: windowsDriveLabel(root, row.VolumeName || ''), key: root.toUpperCase() };
    })
    .filter((drive) => {
      try { return fs.statSync(drive.root).isDirectory(); } catch { return false; }
    });
}

function linuxMountPoints() {
  const candidates = new Set();
  const mountsFile = '/proc/self/mounts';
  try {
    for (const line of fs.readFileSync(mountsFile, 'utf8').split('\n')) {
      const fields = line.split(' ');
      const mount = (fields[1] || '').replace(/\\040/g, ' ').replace(/\\011/g, '\t').replace(/\\134/g, '\\');
      const device = fields[0] || '';
      const type = fields[2] || '';
      if (!mount || mount === '/' || /^(proc|sysfs|devtmpfs|devpts|tmpfs|cgroup2?|pstore|securityfs|debugfs|tracefs|configfs|fusectl|mqueue|hugetlbfs|autofs|overlay|squashfs|ramfs|bpf|efivarfs)$/.test(type)) continue;
      if (mount.startsWith('/media/') || mount.startsWith('/mnt/') || mount.startsWith('/run/media/') || mount.startsWith('/Volumes/') || device.startsWith('/dev/')) candidates.add(mount);
    }
  } catch {}
  for (const root of ['/media', '/mnt', '/run/media', '/Volumes']) {
    try {
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        const candidate = path.join(root, entry.name);
        try { if (entry.isDirectory() && fs.statSync(candidate).dev !== fs.statSync('/').dev) candidates.add(candidate); } catch {}
      }
    } catch {}
  }
  return [...candidates].filter((mount) => {
    try { return fs.statSync(mount).isDirectory(); } catch { return false; }
  });
}

async function listDrives() {
  if (process.platform === 'win32') return listWindowsDrives();
  const mounts = linuxMountPoints();
  return mounts.map((root) => ({ root, label: path.basename(root) || root, key: path.resolve(root) }));
}

function zbackupPath(driveRoot) {
  return path.join(driveRoot, APP_NAME);
}

function cleanSettings(value) {
  return {
    masterFolders: Array.isArray(value?.masterFolders) ? value.masterFolders.filter((item) => typeof item === 'string') : [],
    backupDrive: typeof value?.backupDrive === 'string' ? value.backupDrive : null,
    lastSuccessfulBackup: typeof value?.lastSuccessfulBackup === 'string' ? value.lastSuccessfulBackup : null
  };
}

async function readDriveSettings(driveRoot) {
  try {
    let raw;
    try { raw = await fsp.readFile(path.join(zbackupPath(driveRoot), SETTINGS_NAME), 'utf8'); }
    catch { raw = await fsp.readFile(path.join(driveRoot, LEGACY_APP_NAME, SETTINGS_NAME), 'utf8'); }
    return cleanSettings(JSON.parse(raw));
  } catch {
    return null;
  }
}

async function writeSettings() {
  const file = settingsFilePath();
  const tmp = `${file}.tmp`;
  await fsp.writeFile(tmp, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
  await fsp.rename(tmp, file);
}

function queueSettingsSave() {
  savingSettings = savingSettings.then(writeSettings);
  return savingSettings;
}

async function loadSettings() {
  const drives = await listDrives();
  try {
    settings = cleanSettings(JSON.parse(await fsp.readFile(settingsFilePath(), 'utf8')));
    if (settings.backupDrive && !drives.some((drive) => drive.key === (process.platform === 'win32'
      ? settings.backupDrive.toUpperCase()
      : path.resolve(settings.backupDrive)))) {
      settings.backupDrive = null;
      await queueSettingsSave();
    }
    return;
  } catch {}

  // Import the newest legacy settings file once, without removing the copy on its drive.
  const stored = [];
  for (const drive of drives) {
    const data = await readDriveSettings(drive.root);
    if (data) {
      let modified = 0;
      try { modified = (await fsp.stat(path.join(zbackupPath(drive.root), SETTINGS_NAME))).mtimeMs; } catch {}
      stored.push({ drive, data, modified });
    }
  }
  stored.sort((a, b) => b.modified - a.modified);
  if (stored.length) {
    settings = { ...stored[0].data, backupDrive: stored[0].drive.root };
    await queueSettingsSave();
  }
}

function driveForPath(sourcePath, drives) {
  const root = path.parse(sourcePath).root;
  const drive = drives.find((item) => process.platform === 'win32'
    ? item.root.toUpperCase() === root.toUpperCase()
    : path.resolve(sourcePath).startsWith(`${path.resolve(item.root)}${path.sep}`) || path.resolve(sourcePath) === path.resolve(item.root));
  if (drive) return drive.label;
  if (process.platform === 'win32' && root) return windowsDriveLabel(root);
  return root || sourcePath;
}

function sourceDriveLabel(folders, drives) {
  const labels = [...new Set(folders.map((folder) => driveForPath(folder, drives)))].sort();
  if (labels.length === 0) return 'No source drive';
  if (labels.length === 1) return labels[0];
  return 'Multiple source drives';
}

async function listBackupContents() {
  if (!settings.backupDrive) return [];
  const root = zbackupPath(settings.backupDrive);
  try {
    return (await fsp.readdir(root, { withFileTypes: true }))
      .map((entry) => ({ name: entry.name, isDirectory: entry.isDirectory() }))
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

async function getState() {
  const drives = await listDrives();
  return {
    version: VERSION,
    settings,
    drives,
    sourceDriveLabel: sourceDriveLabel(settings.masterFolders, drives),
    backupContents: await listBackupContents()
  };
}

function assertMasterFolders(folders, destination) {
  const seenNames = new Set();
  const dest = path.resolve(zbackupPath(destination));
  for (const folder of folders) {
    const resolved = path.resolve(folder);
    const stat = fs.statSync(resolved);
    if (!stat.isDirectory()) throw new Error(`${resolved} is not a folder.`);
    const name = path.basename(resolved);
    if (!name || name.toLowerCase() === SETTINGS_NAME.toLowerCase()) throw new Error(`${name || 'This folder'} cannot be backed up.`);
    if (seenNames.has(name.toLocaleLowerCase())) throw new Error(`More than one Master folder is named ${name}.`);
    seenNames.add(name.toLocaleLowerCase());
    if (resolved === dest || resolved.startsWith(`${dest}${path.sep}`) || dest.startsWith(`${resolved}${path.sep}`)) {
      throw new Error(`${resolved} overlaps the zBackup destination.`);
    }
  }
}

async function measureFiles(folder) {
  throwIfBackupCancelled();
  const stat = await fsp.lstat(folder);
  if (stat.isSymbolicLink() || !stat.isDirectory()) return { files: 1, bytes: stat.size };
  const entries = await fsp.readdir(folder, { withFileTypes: true });
  let files = 0;
  let bytes = 0;
  for (const entry of entries) {
    const measured = await measureFiles(path.join(folder, entry.name));
    files += measured.files;
    bytes += measured.bytes;
  }
  return { files, bytes };
}

function throwIfBackupCancelled() {
  if (backupAbortController?.signal.aborted) {
    const error = new Error('Backup cancelled. Files already copied remain in zBackup.');
    error.code = 'BACKUP_CANCELLED';
    throw error;
  }
}

function reportProgress(progress, source, rootName) {
  progress.currentPath = path.join(rootName, path.relative(progress.root, source));
  mainWindow?.webContents.send('backup-progress', {
    phase: 'copy',
    copied: progress.copied,
    total: progress.total,
    copiedBytes: progress.copiedBytes + progress.currentBytes,
    totalBytes: progress.totalBytes,
    path: path.join(rootName, path.relative(progress.root, source))
  });
}

async function copyFolderTree(source, destination, progress, rootName) {
  throwIfBackupCancelled();
  let stat;
  try { stat = await fsp.lstat(source); }
  catch (error) { progress.errors.push({ path: source, message: error.message }); return; }
  if (stat.isSymbolicLink()) {
    try { await fsp.cp(source, destination, {
      recursive: true,
      force: true,
      errorOnExist: false,
      preserveTimestamps: true,
      dereference: false,
      verbatimSymlinks: true
    }); } catch (error) {
      if (backupAbortController.signal.aborted) throwIfBackupCancelled();
      progress.errors.push({ path: source, message: error.message });
    }
    throwIfBackupCancelled();
    progress.copied += 1;
    progress.copiedBytes += stat.size;
    reportProgress(progress, source, rootName);
    return;
  }

  if (stat.isDirectory()) {
    try { await fsp.mkdir(destination, { recursive: true }); }
    catch (error) { progress.errors.push({ path: source, message: error.message }); return; }
    let entries;
    try { entries = await fsp.readdir(source, { withFileTypes: true }); }
    catch (error) { progress.errors.push({ path: source, message: error.message }); return; }
    for (const entry of entries) {
      await copyFolderTree(
        path.join(source, entry.name),
        path.join(destination, entry.name),
        progress,
        rootName
      );
    }
    await fsp.utimes(destination, stat.atime, stat.mtime).catch(() => {});
    return;
  }

  progress.currentBytes = 0;
  reportProgress(progress, source, rootName);
  try {
    await fsp.mkdir(path.dirname(destination), { recursive: true });
    const readStream = fs.createReadStream(source);
    let lastReportAt = 0;
    readStream.on('data', (chunk) => {
      progress.currentBytes += chunk.length;
      const now = Date.now();
      if (now - lastReportAt >= 100) {
        lastReportAt = now;
        reportProgress(progress, source, rootName);
      }
    });
    await pipeline(
      readStream,
      fs.createWriteStream(destination, { flags: 'w' }),
      { signal: backupAbortController.signal }
    );
    throwIfBackupCancelled();
    await fsp.chmod(destination, stat.mode).catch(() => {});
    await fsp.utimes(destination, stat.atime, stat.mtime);
    progress.currentBytes = 0;
  } catch (error) {
    progress.currentBytes = 0;
    reportProgress(progress, source, rootName);
    if (backupAbortController.signal.aborted) throwIfBackupCancelled();
    progress.errors.push({ path: source, message: error.message });
    progress.copied += 1;
    progress.copiedBytes += stat.size;
    reportProgress(progress, source, rootName);
    return;
  }
  progress.copied += 1;
  progress.copiedBytes += stat.size;
  reportProgress(progress, source, rootName);
}

async function performBackup() {
  if (backupInProgress) throw new Error('A backup is already running.');
  if (!settings.backupDrive) throw new Error('Select a backup drive first.');
  if (isWindowsSystemDrive(settings.backupDrive)) throw new Error('The C: drive cannot be used as a backup destination.');
  if (settings.masterFolders.length === 0) throw new Error('Add at least one folder to Master first.');
  const drives = await listDrives();
  if (!drives.some((drive) => drive.key === (process.platform === 'win32' ? settings.backupDrive.toUpperCase() : path.resolve(settings.backupDrive)))) {
    throw new Error('The selected backup drive is no longer available.');
  }
  assertMasterFolders(settings.masterFolders, settings.backupDrive);
  const backupRoot = zbackupPath(settings.backupDrive);
  backupInProgress = true;
  backupAbortController = new AbortController();
  const folders = [...settings.masterFolders];
  const progress = { root: '', copied: 0, total: 0, copiedBytes: 0, currentBytes: 0, totalBytes: 0, errors: [] };
  try {
    await fsp.mkdir(backupRoot, { recursive: true });
    let total = 0;
    let totalBytes = 0;
    for (const source of folders) {
      mainWindow?.webContents.send('backup-progress', {
        phase: 'scan',
        name: path.basename(path.resolve(source))
      });
      const measured = await measureFiles(source);
      total += measured.files;
      totalBytes += measured.bytes;
    }
    Object.assign(progress, { total, totalBytes });
    for (const sourceFolder of folders) {
      throwIfBackupCancelled();
      const source = path.resolve(sourceFolder);
      const rootName = path.basename(source);
      const destination = path.join(backupRoot, rootName);
      progress.root = source;
      mainWindow?.webContents.send('backup-progress', {
        phase: 'copy', copied: progress.copied, total, copiedBytes: progress.copiedBytes, totalBytes, path: rootName
      });
      await copyFolderTree(source, destination, progress, rootName);
    }
    throwIfBackupCancelled();
    if (progress.errors.length === 0) {
      settings.lastSuccessfulBackup = new Date().toISOString();
      await queueSettingsSave();
    }
  return { ...(await getState()), backupErrors: progress.errors };
  } catch (error) {
    if (error.code === 'BACKUP_CANCELLED') {
      if (progress.root && progress.currentPath) reportProgress(progress, progress.root, path.basename(progress.root));
      return { cancelled: true, state: await getState() };
    }
    throw error;
  } finally {
    backupAbortController = null;
    backupInProgress = false;
  }
}

async function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 820,
    minWidth: 900,
    minHeight: 640,
    backgroundColor: '#090d14',
    icon: path.join(__dirname, 'assets', 'zbackup.ico'),
    title: `zBackup ${VERSION}`,
    autoHideMenuBar: true,
    frame: false,
    transparent: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  mainWindow.setMenu(null);
  mainWindow.setMenuBarVisibility(false);
  await mainWindow.loadFile(path.join(__dirname, 'index.html'));
}

app.whenReady().then(async () => {
  Menu.setApplicationMenu(null);
  if (process.platform === 'win32') app.setAppUserModelId('com.zbackup.desktop');
  await loadSettings();
  await createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });

ipcMain.handle('state:get', getState);
ipcMain.handle('window:minimize', () => mainWindow?.minimize());
ipcMain.handle('window:toggle-maximize', () => {
  if (!mainWindow) return;
  if (mainWindow.isMaximized()) mainWindow.unmaximize();
  else mainWindow.maximize();
});
ipcMain.handle('window:close', () => mainWindow?.close());
ipcMain.handle('folder:add', async () => {
  if (backupInProgress) throw new Error('Wait for the current backup to finish.');
  const result = await dialog.showOpenDialog(mainWindow, { title: 'Add a folder to Master', properties: ['openDirectory'] });
  if (result.canceled || !result.filePaths[0]) return getState();
  const folder = path.resolve(result.filePaths[0]);
  const base = path.basename(folder).toLocaleLowerCase();
  if (settings.masterFolders.some((entry) => path.resolve(entry).toLocaleLowerCase() === folder.toLocaleLowerCase() || path.basename(entry).toLocaleLowerCase() === base)) {
    throw new Error(`A folder named ${path.basename(folder)} is already in Master.`);
  }
  settings.masterFolders.push(folder);
  await queueSettingsSave();
  return getState();
});
ipcMain.handle('folder:remove', async (_event, folder) => {
  if (backupInProgress) throw new Error('Wait for the current backup to finish.');
  settings.masterFolders = settings.masterFolders.filter((entry) => entry !== folder);
  await queueSettingsSave();
  return getState();
});
ipcMain.handle('drive:select', async (_event, driveRoot) => {
  if (backupInProgress) throw new Error('Wait for the current backup to finish.');
  const drives = await listDrives();
  const drive = drives.find((item) => item.root === driveRoot);
  if (!drive || isWindowsSystemDrive(drive.root)) throw new Error('That backup drive is not available.');
  settings.backupDrive = drive.root;
  await queueSettingsSave();
  return getState();
});
ipcMain.handle('backup:start', performBackup);
ipcMain.handle('backup:cancel', () => {
  if (!backupInProgress || !backupAbortController || backupAbortController.signal.aborted) return false;
  backupAbortController.abort();
  return true;
});
ipcMain.handle('dialog:error', (_event, message) => dialog.showMessageBox(mainWindow, { type: 'error', title: 'zBackup', message: String(message) }));
ipcMain.handle('backup:errors', async (_event, errors) => {
  if (errorReportWindow && !errorReportWindow.isDestroyed()) errorReportWindow.close();
  const bounds = mainWindow.getBounds();
  const width = Math.min(900, bounds.width);
  const height = Math.min(700, bounds.height);
  errorReportWindow = new BrowserWindow({
    width, height, parent: mainWindow, modal: true, frame: false,
    backgroundColor: '#090d14', resizable: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true }
  });
  const escape = (value) => String(value).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
  const items = errors.map((error) => `<article><div class="path">${escape(error.path)}</div><div class="reason">${escape(error.message)}</div></article>`).join('');
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
    *{box-sizing:border-box}body{margin:0;height:100vh;padding:12px;background:#090d14;color:#e7eef9;font:14px "Segoe UI",sans-serif;display:flex;flex-direction:column;gap:12px}
    header{height:44px;flex:none;border:1px solid #28384d;border-radius:11px;background:linear-gradient(120deg,#172334,#121a26);display:flex;align-items:center;padding:0 10px 0 16px;-webkit-app-region:drag}
    header strong{font-size:16px}button{margin-left:auto;width:30px;height:28px;border:0;border-radius:6px;background:transparent;color:#cbd8e9;font-size:19px;cursor:pointer;-webkit-app-region:no-drag}button:hover{background:#b33a49;color:white}
    .message{flex:none;margin:2px 4px 0;color:#dbe7f7;line-height:1.5}.list{flex:1;min-height:0;overflow:auto;border:1px solid #28384d;border-radius:12px;padding:7px 14px;background:linear-gradient(150deg,#151f2d,#121a26 70%)}
    article{padding:10px 3px;border-bottom:1px solid #28384d;overflow-wrap:anywhere;line-height:1.45}article:last-child{border-bottom:0}.path{color:#dce9fc}.reason{padding-left:10px;color:#9eafc6;font-size:13px}
    footer{height:38px;flex:none;display:flex;justify-content:flex-end;align-items:center;padding-right:4px}footer button{width:auto;padding:0 20px;border:1px solid #35465e;background:#1b293b;font-size:13px}footer button:hover{background:#243a56;border-color:#4b79ad}
    </style></head><body><header><strong>zBackup — copy errors</strong><button onclick="window.qbackup.closeErrorWindow()" aria-label="Close">×</button></header>
    <div class="message">${errors.length} file or folder error(s) occurred. This may happen when attempting to replace read-only files that are already in \\zBackup. All other files and folders were copied successfully.</div>
    <main class="list">${items}</main><footer><button onclick="window.qbackup.closeErrorWindow()">OK</button></footer></body></html>`;
  await errorReportWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  errorReportWindow.on('closed', () => { errorReportWindow = null; });
});
ipcMain.on('error-window:close', () => errorReportWindow?.close());


