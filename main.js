const { app, BrowserWindow, ipcMain } = require('electron');
const { Client } = require('minecraft-launcher-core');
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const { execFile } = require('child_process');

// репозиторий мода (должен быть публичным)
const REPO = 'xwdexx-ux/nebulax.pro';
const MC = '1.21.11', LOADER = '0.18.1', FAPI = '0.141.3+1.21.11';
let win, currentNick = null, busy = false;

const root = () => path.join(app.getPath('appData'), '.nebulax');
const accountsFile = () => path.join(app.getPath('userData'), 'accounts.json');
const status = (text, pct) => win && !win.isDestroyed() && win.webContents.send('status', { text, pct });

function offlineUuid(name) {
  const md5 = crypto.createHash('md5').update(`OfflinePlayer:${name}`, 'utf8').digest();
  md5[6] = (md5[6] & 0x0f) | 0x30;
  md5[8] = (md5[8] & 0x3f) | 0x80;
  const hex = md5.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function offlineAuth(name) {
  return {
    access_token: '0',
    client_token: '0',
    uuid: offlineUuid(name),
    name,
    user_properties: '{}'
  };
}

async function download(url, file) {
  if (fs.existsSync(file)) return;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Не удалось скачать ${path.basename(file)} (HTTP ${res.status})`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + '.part', Buffer.from(await res.arrayBuffer()));
  fs.renameSync(file + '.part', file);
}

function loadDb() {
  try {
    const raw = JSON.parse(fs.readFileSync(accountsFile(), 'utf8'));
    return {
      current: typeof raw.current === 'string' ? raw.current : null,
      names: Array.isArray(raw.names) ? raw.names : []
    };
  } catch {
    return { current: null, names: [] };
  }
}

function saveDb(db) {
  fs.mkdirSync(path.dirname(accountsFile()), { recursive: true });
  fs.writeFileSync(accountsFile(), JSON.stringify(db, null, 2), 'utf8');
}

const view = () => {
  const db = loadDb();
  return { current: currentNick, names: db.names };
};

function restore() {
  const db = loadDb();
  currentNick = db.current && db.names.includes(db.current) ? db.current : (db.names[0] || null);
  return { current: currentNick, names: db.names };
}

function pick(name) {
  const db = loadDb();
  if (!name || !db.names.includes(name)) {
    currentNick = null;
    db.current = null;
    saveDb(db);
    return view();
  }
  currentNick = name;
  db.current = name;
  saveDb(db);
  return { current: currentNick, names: db.names };
}

function addNick(rawNick) {
  const nick = String(rawNick || '').trim();
  if (!/^[a-zA-Z0-9_]{2,16}$/.test(nick)) {
    throw new Error('Ник должен быть от 2 до 16 символов (латиница, цифры, _)');
  }
  const db = loadDb();
  if (!db.names.includes(nick)) db.names.push(nick);
  db.current = nick;
  currentNick = nick;
  saveDb(db);
  return { current: currentNick, names: db.names };
}

function removeNick() {
  const db = loadDb();
  if (currentNick) {
    db.names = db.names.filter((n) => n !== currentNick);
  }
  currentNick = db.names[0] || null;
  db.current = currentNick;
  saveDb(db);
  return { current: currentNick, names: db.names };
}

function checkJava(java) {
  return new Promise((ok, fail) => execFile(java, ['-version'], (err, _, out) => {
    const v = Number(/version "(\d+)/.exec(out || '')?.[1]);
    if (err || !(v >= 21)) fail(new Error('Нужна Java 21. Установи её или укажи путь к java.exe'));
    else ok();
  }));
}

async function updateMod(mods) {
  status('Проверяю обновления', 0);
  const jar = path.join(mods, 'nebulax.jar'), mark = path.join(root(), 'nebulax.version');
  try {
    const res = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`);
    if (!res.ok) throw new Error(`GitHub ответил ${res.status}`);
    const asset = (await res.json()).assets.find((a) => a.name.endsWith('.jar') && !a.name.includes('sources'));
    if (!asset) throw new Error('В релизе нет jar');
    if (fs.existsSync(jar) && fs.existsSync(mark) && fs.readFileSync(mark, 'utf8') === String(asset.id)) return;
    status('Скачиваю обновление мода', 0);
    const fresh = jar + '.new';
    fs.rmSync(fresh, { force: true });
    await download(asset.browser_download_url, fresh);
    fs.renameSync(fresh, jar);
    fs.writeFileSync(mark, String(asset.id));
  } catch (e) {
    if (!fs.existsSync(jar)) throw new Error('Не удалось скачать мод: ' + e.message);
  }
}

async function play({ ram, java }) {
  if (!currentNick) throw new Error('Сначала введи ник');
  const javaPath = java || 'java';
  await checkJava(javaPath);
  status('Ставлю Fabric', 0);
  const id = `fabric-loader-${LOADER}-${MC}`;
  await download(`https://meta.fabricmc.net/v2/versions/loader/${MC}/${LOADER}/profile/json`,
    path.join(root(), 'versions', id, `${id}.json`));
  const mods = path.join(root(), 'mods');
  const enc = encodeURIComponent(FAPI);
  await download(`https://maven.fabricmc.net/net/fabricmc/fabric-api/fabric-api/${enc}/fabric-api-${enc}.jar`,
    path.join(mods, `fabric-api-${FAPI}.jar`));
  await updateMod(mods);

  const client = new Client();
  let last = '';
  client.on('debug', (m) => { last = String(m); });
  client.on('progress', (p) => status('Скачиваю игру: ' + p.type, p.total ? p.task / p.total * 100 : 0));
  client.on('data', () => status('Игра запущена', 100));
  client.on('close', (code) => {
    busy = false;
    status(code ? `Игра закрылась с ошибкой ${code}` : 'Готово к запуску', 0);
    win && !win.isDestroyed() && win.show();
  });
  const proc = await client.launch({
    authorization: offlineAuth(currentNick),
    root: root(),
    javaPath,
    version: { number: MC, type: 'release', custom: id },
    memory: { max: `${ram}G`, min: '1G' }
  });
  if (!proc) throw new Error('Запуск не удался: ' + last);
}

ipcMain.handle('restore', restore);
ipcMain.handle('pick', (_, name) => pick(name));
ipcMain.handle('login', (_, nick) => addNick(nick));
ipcMain.handle('logout', removeNick);
ipcMain.handle('play', async (_, opts) => {
  if (busy) return;
  busy = true;
  try { await play(opts); } catch (e) { busy = false; throw e; }
});

app.whenReady().then(() => {
  win = new BrowserWindow({
    width: 1000,
    height: 640,
    useContentSize: true,
    resizable: false,
    autoHideMenuBar: true,
    backgroundColor: '#120F1C',
    webPreferences: { preload: path.join(__dirname, 'preload.js') }
  });
  win.loadFile('index.html');
});
app.on('window-all-closed', () => app.quit());
