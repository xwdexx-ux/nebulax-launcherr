// Starts the launcher from the newest files of the GitHub repository
const { app } = require('electron');
const fs = require('fs'), path = require('path'), Module = require('module');
const FILES = ['main.js', 'preload.js', 'index.html', 'opensans.ttf', 'icon.png'];

async function get(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${url}`);
  return res;
}

async function update(dir) {
  const repo = require('./repo.js'); // written by the build workflow
  const { sha } = await (await get(`https://api.github.com/repos/${repo}/commits/HEAD`)).json();
  const mark = path.join(dir, 'sha');
  if (fs.existsSync(mark) && fs.readFileSync(mark, 'utf8') === sha) return;
  // download everything first, so a broken connection cannot leave a half-updated launcher
  const data = await Promise.all(FILES.map(async (f) =>
    Buffer.from(await (await get(`https://raw.githubusercontent.com/${repo}/${sha}/${f}`)).arrayBuffer())));
  fs.mkdirSync(dir, { recursive: true });
  fs.rmSync(mark, { force: true });
  FILES.forEach((f, i) => fs.writeFileSync(path.join(dir, f), data[i]));
  fs.writeFileSync(mark, sha);
}

(async () => {
  const dir = path.join(app.getPath('userData'), 'app');
  try { await update(dir); } catch (e) { console.log('No update:', e.message); }
  // lets downloaded code find the libraries packed inside the exe
  process.env.NODE_PATH = path.join(__dirname, 'node_modules');
  Module._initPaths();
  try {
    if (!fs.existsSync(path.join(dir, 'sha'))) throw new Error('nothing downloaded');
    require(path.join(dir, 'main.js'));
  } catch (e) {
    require('./main.js'); // the copy built into the exe
  }
})();
