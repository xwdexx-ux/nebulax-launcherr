const { app, BrowserWindow, ipcMain, safeStorage } = require('electron');
const { Client } = require('minecraft-launcher-core');
const { Auth } = require('msmc');
const fs = require('fs'), path = require('path');
const { execFile } = require('child_process');

// репозиторий мода (должен быть публичным)
const REPO = 'xwdexx-ux/nebulax.pro';
const MC = '1.21.11', LOADER = '0.18.1', FAPI = '0.141.3+1.21.11';
let win, mc = null, busy = false;
const root = () => path.join(app.getPath('appData'), '.nebulax');
const tokenFile = () => path.join(app.getPath('userData'), 'token.bin');
const status = (text, pct) => win && !win.isDestroyed() && win.webContents.send('status', { text, pct });

async function download(url, file) {
  if (fs.existsSync(file)) return;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Не удалось скачать ${path.basename(file)} (HTTP ${res.status})`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + '.part', Buffer.from(await res.arrayBuffer()));
  fs.renameSync(file + '.part', file);
}

// аккаунты лежат в одном зашифрованном файле: { current, list: { ник: токен } }
function load() {
  try { return JSON.parse(safeStorage.decryptString(fs.readFileSync(tokenFile()))); }
  catch { return { current: null, list: {} }; }
}
function store(db) {
  if (safeStorage.isEncryptionAvailable())
    fs.writeFileSync(tokenFile(), safeStorage.encryptString(JSON.stringify(db)));
}
const view = () => ({ current: mc ? mc.mclc().name : null, names: Object.keys(load().list) });

async function use(xbox) {
  mc = await xbox.getMinecraft();
  const db = load(), name = mc.mclc().name;
  db.list[name] = xbox.save();
  db.current = name;
  store(db);
  return { current: name, names: Object.keys(db.list) };
}
async function pick(name) {
  const db = load();
  if (!db.list[name]) return view();
  return use(await new Auth('select_account').refresh(db.list[name]));
}
const add = async () => use(await new Auth('select_account').launch('electron'));
function remove() {
  const db = load();
  if (mc) delete db.list[mc.mclc().name];
  mc = null; db.current = null; store(db);
  return view();
}

function checkJava(java) {
  return new Promise((ok, fail) => execFile(java, ['-version'], (err, _, out) => {
    const v = Number(/version "(\d+)/.exec(out || '')?.[1]);
    if (err || !(v >= 21)) fail(new Error('Нужна Java 21. Установи её или укажи путь к java.exe'));
    else ok();
  }));
}

// берёт jar из последнего релиза на GitHub, если он новее скачанного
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
  if (!mc) throw new Error('Сначала войди в аккаунт Microsoft');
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
  client.on('close', (code) => { busy = false; status(code ? `Игра закрылась с ошибкой ${code}` : 'Готово к запуску', 0); win.show(); });
  const proc = await client.launch({
    authorization: mc.mclc(), root: root(), javaPath,
    version: { number: MC, type: 'release', custom: id },
    memory: { max: `${ram}G`, min: '1G' }
  });
  if (!proc) throw new Error('Запуск не удался: ' + last);
}

ipcMain.handle('restore', () => pick(load().current).catch(view));
ipcMain.handle('pick', (_, name) => pick(name));
ipcMain.handle('login', add);
ipcMain.handle('logout', remove);
ipcMain.handle('play', async (_, opts) => {
  if (busy) return;
  busy = true;
  try { await play(opts); } catch (e) { busy = false; throw e; }
});

app.whenReady().then(() => {
  win = new BrowserWindow({ width: 1000, height: 640, useContentSize: true, resizable: false, autoHideMenuBar: true,
    backgroundColor: '#120F1C', webPreferences: { preload: path.join(__dirname, 'preload.js') } });
  win.loadFile('index.html');
});
app.on('window-all-closed', () => app.quit());
