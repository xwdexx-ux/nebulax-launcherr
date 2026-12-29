// Starts the launcher at once. The newest files from GitHub are downloaded in the background
// and used on the next start, so a slow connection never delays opening the window.
const { app } = require('electron');
const fs = require('fs'), path = require('path'), Module = require('module');
const FILES = ['main.js', 'preload.js', 'index.html', 'opensans.ttf', 'icon.png'];
const dir = path.join(app.getPath('userData'), 'app');

// cache of compiled code: the next starts load the scripts faster
try { require('module').enableCompileCache(path.join(app.getPath('userData'), 'cc')); } catch (e) { /* older runtime */ }

async function get(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${url}`);
  return res;
}

async function update() {
  const repo = require('./repo.js'); // written by the build workflow
  const { sha } = await (await get(`https://api.github.com/repos/${repo}/commits/HEAD`)).json();
  const mark = path.join(dir, 'sha');
  if (fs.existsSync(mark) && fs.readFileSync(mark, 'utf8') === sha) return false;
  // download everything first, so a broken connection cannot leave a half-updated launcher
  const data = await Promise.all(FILES.map(async (f) =>
    Buffer.from(await (await get(`https://raw.githubusercontent.com/${repo}/${sha}/${f}`)).arrayBuffer())));
  fs.mkdirSync(dir, { recursive: true });
  fs.rmSync(mark, { force: true });
  // write to a temporary name and rename, so a running launcher never reads a half-written file
  FILES.forEach((f, i) => { const t = path.join(dir, f + '.tmp'); fs.writeFileSync(t, data[i]); fs.renameSync(t, path.join(dir, f)); });
  fs.writeFileSync(mark, sha);
  return true;
}

// lets downloaded code find the libraries packed inside the exe
process.env.NODE_PATH = path.join(__dirname, 'node_modules');
Module._initPaths();
try {
  if (!fs.existsSync(path.join(dir, 'sha'))) throw new Error('nothing downloaded');
  require(path.join(dir, 'main.js'));
} catch (e) {
  require('./main.js'); // the copy built into the exe
}

// when new files have been downloaded, the window is told, shows "update ready" and restarts the launcher
app.whenReady().then(() => setTimeout(() => update().then((changed) => {
  if (!changed) return;
  const { BrowserWindow } = require('electron');
  BrowserWindow.getAllWindows().forEach((w) => w.webContents.send('update-ready'));
}).catch((e) => console.log('No update:', e.message)), 4000));
