const { app, BrowserWindow, ipcMain, shell, nativeImage } = require('electron');
// тяжёлая библиотека запуска подгружается только при нажатии «Играть», чтобы окно открывалось быстрее
let LauncherClient;
const getClient = () => (LauncherClient = LauncherClient || require('minecraft-launcher-core').Client);
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const { execFile } = require('child_process');
const os = require('os');

// репозиторий мода (должен быть публичным). Переименуешь репозиторий на GitHub - поменяй и эту строку.
// во сколько раз увеличен весь интерфейс лаунчера (окно растёт вместе с ним)
const UI_SCALE = 1.3;
const REPO = 'xwdexx-ux/delvia.sun';
// версии, доступные в лаунчере (первая - по умолчанию)
const VERSIONS = ['1.21.11', '1.21.8', '1.21.4'];
const LOADER = '0.20.1';
const FAPI_PINNED = { '1.21.11': '0.141.3+1.21.11' };
const TEMURIN_21_WIN_X64_ZIP =
  'https://api.adoptium.net/v3/binary/latest/21/ga/windows/x64/jre/hotspot/normal/eclipse?project=jdk';

let win, currentNick = null, busy = false, lastStatus = '';

const root = () => path.join(app.getPath('appData'), '.delvia');
const instanceDir = (mc) => path.join(root(), 'instances', mc);
const validMc = (v) => (VERSIONS.includes(v) ? v : VERSIONS[0]);
// одна папка старого лаунчера переезжает целиком, чтобы не качать Java и игру заново
try {
  const old = path.join(app.getPath('appData'), '.nebulax');
  if (!fs.existsSync(root()) && fs.existsSync(old)) fs.renameSync(old, root());
} catch (e) { /* не вышло - просто начнём с чистой папки */ }
const javaDir = () => path.join(root(), 'java21');
const accountsFile = () => path.join(app.getPath('userData'), 'accounts.json');
const status = (text, pct) => {
  if (!win || win.isDestroyed()) return;
  pct = Math.max(0, Math.min(100, Number(pct) || 0));
  const key = text + '|' + Math.round(pct);
  if (key === lastStatus) return;          // не засыпаем интерфейс одинаковыми сообщениями
  lastStatus = key;
  win.webContents.send('status', { text, pct });
};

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

async function download(url, file, onProgress) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Не удалось скачать ${path.basename(file)} (HTTP ${res.status})`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const total = Number(res.headers.get('content-length') || 0);
  const part = file + '.part';
  fs.rmSync(part, { force: true });

  if (!res.body || !total) {
    fs.writeFileSync(part, Buffer.from(await res.arrayBuffer()));
    fs.renameSync(part, file);
    return;
  }

  const reader = res.body.getReader();
  const chunks = [];
  let loaded = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(Buffer.from(value));
    loaded += value.length;
    if (onProgress) onProgress(Math.min(100, (loaded / total) * 100));
  }
  fs.writeFileSync(part, Buffer.concat(chunks));
  fs.renameSync(part, file);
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

function probeJava(java) {
  return new Promise((resolve) => {
    if (!java || !fs.existsSync(java) && java !== 'java') return resolve(false);
    execFile(java, ['-version'], (err, stdout, stderr) => {
      if (err) return resolve(false);
      const out = `${stdout || ''}\n${stderr || ''}`;
      const v = Number(/version "(\d+)/.exec(out)?.[1]);
      resolve(v >= 21);
    });
  });
}

function findJavaExe(dir) {
  if (!fs.existsSync(dir)) return null;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.name.toLowerCase() === 'java.exe' && full.includes(`${path.sep}bin${path.sep}`)) {
        return full;
      }
    }
  }
  return null;
}

function extractZipWin(zipPath, destDir) {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(destDir, { recursive: true });
    const psCmd = `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`;
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psCmd], (err) => {
      if (err) reject(new Error('Не удалось распаковать Java 21: ' + err.message));
      else resolve();
    });
  });
}

async function ensureJava21(customJava) {
  if (customJava) {
    if (await probeJava(customJava)) return customJava;
    throw new Error('По указанному пути нет рабочей Java 21');
  }

  if (await probeJava('java')) return 'java';

  const bundledExe = findJavaExe(javaDir());
  if (bundledExe && await probeJava(bundledExe)) return bundledExe;

  if (process.platform !== 'win32') {
    throw new Error('Нужна Java 21. Установи её в системе или укажи путь к java');
  }

  status('Скачиваю Java 21...', 0);
  const zipPath = path.join(root(), 'java21.zip');
  await download(TEMURIN_21_WIN_X64_ZIP, zipPath, (pct) => status('Скачиваю Java 21...', pct));

  status('Распаковываю Java 21...', 100);
  fs.rmSync(javaDir(), { recursive: true, force: true });
  await extractZipWin(zipPath, javaDir());
  fs.rmSync(zipPath, { force: true });

  const exe = findJavaExe(javaDir());
  if (!exe || !(await probeJava(exe))) {
    throw new Error('Не удалось настроить Java 21 автоматически');
  }
  return exe;
}

// ищем jar клиента именно под выбранную версию игры (имя вида delvia-1.0.0+1.21.8.jar)
function pickAsset(assets, mc) {
  const jars = assets.filter((a) => a.name.endsWith('.jar') && !a.name.includes('sources'));
  return jars.find((a) => a.name.includes('+' + mc)) || null;
}

async function releaseAssets() {
  const res = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, { headers: { 'User-Agent': 'delvia-launcher' } });
  if (!res.ok) throw new Error(`GitHub ответил ${res.status}`);
  return (await res.json()).assets || [];
}

// возвращает true, если клиент Delvia для этой версии установлен
async function updateMod(mc, mods) {
  status('Проверяю обновления', 0);
  // старый клиент под прежним именем конфликтует с новым - убираем
  for (const f of ['nebulax.jar', 'nebulax.jar.new']) fs.rmSync(path.join(mods, f), { force: true });
  const jar = path.join(mods, 'delvia.jar'), mark = path.join(mods, 'delvia.version');
  try {
    const asset = pickAsset(await releaseAssets(), mc);
    if (!asset) {
      fs.rmSync(jar, { force: true });
      return false;
    }
    if (fs.existsSync(jar) && fs.existsSync(mark) && fs.readFileSync(mark, 'utf8') === String(asset.id)) return true;
    status('Скачиваю обновление клиента', 0);
    const fresh = jar + '.new';
    fs.rmSync(fresh, { force: true });
    await download(asset.browser_download_url, fresh, (p) => status('Скачиваю обновление клиента', p));
    fs.renameSync(fresh, jar);
    fs.writeFileSync(mark, String(asset.id));
    return true;
  } catch (e) {
    if (!fs.existsSync(jar)) throw new Error('Не удалось скачать клиент: ' + e.message);
    return true;
  }
}

// Fabric API под нужную версию игры: закреплённая или самая свежая из maven
async function fabricApiVersion(mc) {
  try {
    const res = await fetch('https://maven.fabricmc.net/net/fabricmc/fabric-api/fabric-api/maven-metadata.xml');
    const xml = await res.text();
    const all = [...xml.matchAll(/<version>([^<]+)<\/version>/g)].map((m) => m[1]).filter((v) => v.endsWith('+' + mc));
    if (all.length) return all[all.length - 1];
  } catch (e) { /* офлайн */ }
  return FAPI_PINNED[mc] || null;
}


// Аватарка аккаунта сайта для игры: мод показывает config/delvia_avatar.png в меню (правый Shift)
async function syncAvatar(inst) {
  const file = path.join(inst, 'config', 'delvia_avatar.png');
  try {
    const st = await Promise.race([siteState(), new Promise((_, no) => setTimeout(() => no(new Error('timeout')), 8000))]);  // спящий сайт не задерживает запуск
    const av = st.user && st.user.avatar;
    const img = av && /^data:image\//.test(av) ? nativeImage.createFromDataURL(av) : null;
    if (img && !img.isEmpty()) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, img.resize({ width: 64, height: 64, quality: 'best' }).toPNG());
    } else if (fs.existsSync(file)) fs.unlinkSync(file);   // вышел или аватарки нет
  } catch (e) { /* сайт спит или нет сети: оставляем прошлую аватарку */ }
}

async function play({ ram, java, version }) {
  const opts = { ram, java, version };
  const siteNick = loadSite().nick;
  if (loadSite().token && /^[a-zA-Z0-9_]{3,16}$/.test(siteNick || '')) { try { addNick(siteNick); } catch (e) { /* оставляем текущий */ } }
  if (!currentNick) throw new Error('Сначала введи ник');
  const MC = validMc(version);
  const maxRam = Math.max(2, Math.floor(os.totalmem() / 1024 ** 3) - 1);
  const gb = Math.max(2, Math.min(maxRam, Math.round(Number(ram)) || 4));
  const javaPath = await ensureJava21(java);
  status('Ставлю Fabric', 0);
  let loader = LOADER;
  try {
    const r = await fetch(`https://meta.fabricmc.net/v2/versions/loader/${MC}`);
    const list = await r.json();
    const v = list.map((x) => x.loader).find((l) => l.stable)?.version;
    if (v && v.localeCompare(LOADER, undefined, { numeric: true }) > 0) loader = v;
  } catch (e) { /* offline: use the pinned version */ }
  const id = `fabric-loader-${loader}-${MC}`;
  const profile = path.join(root(), 'versions', id, `${id}.json`);
  if (!fs.existsSync(profile)) await download(`https://meta.fabricmc.net/v2/versions/loader/${MC}/${loader}/profile/json`, profile);

  // у каждой версии своя папка игры: моды одной версии не попадают в другую
  const inst = instanceDir(MC), mods = path.join(inst, 'mods');
  await syncAvatar(inst);
  fs.mkdirSync(mods, { recursive: true });
  const fapi = await fabricApiVersion(MC);
  try {
    for (const f of fs.readdirSync(mods)) {
      if (/^opt-.*\.jar$/i.test(f) || (f.startsWith('fabric-api-') && fapi && f !== `fabric-api-${fapi}.jar`)) fs.rmSync(path.join(mods, f), { force: true });
    }
  } catch (e) { /* ignore */ }
  if (fapi) {
    const enc = encodeURIComponent(fapi);
    const target = path.join(mods, `fabric-api-${fapi}.jar`);
    if (!fs.existsSync(target)) await download(`https://maven.fabricmc.net/net/fabricmc/fabric-api/fabric-api/${enc}/fabric-api-${enc}.jar`, target);
  }
  const hasClient = await updateMod(MC, mods);
  if (!hasClient) status(`Клиент Delvia для ${MC} ещё не собран - запускаю чистый Fabric`, 0);

  const client = new (getClient())();
  let last = '', started = false;
  client.on('debug', (m) => { last = String(m); });
  client.on('progress', (p) => status('Скачиваю игру: ' + p.type, p.total ? p.task / p.total * 100 : 0));
  client.on('data', (d) => {
    if (!started) { started = true; status('Игра запущена', 100); }
    if (/Sound engine started/.test(String(d))) win && !win.isDestroyed() && win.hide();
  });
  const t0 = Date.now();
  // файл-сигнал для игры: «вышла новая версия»; флаг перезапуска создаёт сама игра по кнопке «Restart now»
  const updFile = path.join(inst, 'delvia-update.txt'), flag = path.join(inst, 'delvia-restart.flag');
  fs.rmSync(updFile, { force: true }); fs.rmSync(flag, { force: true });
  let watch;
  client.on('close', (code) => {
    clearInterval(watch);
    if (fs.existsSync(flag)) {
      fs.rmSync(flag, { force: true }); fs.rmSync(updFile, { force: true });
      busy = true; status('Перезапускаю игру с обновлением…', 5);
      play(opts).catch((e) => { busy = false; status('Ошибка: ' + e.message, 0); win && !win.isDestroyed() && win.show(); });
      return;
    }
    busy = false;
    status(code ? `Игра закрылась с ошибкой ${code}` : 'Готово к запуску', 0);
    if (!code) return app.quit();
    win && !win.isDestroyed() && win.show();
    // открываем отчёт о краше, чтобы было видно причину
    try {
      const dir = path.join(inst, 'crash-reports');
      const report = fs.readdirSync(dir).map((n) => path.join(dir, n)).filter((f) => fs.statSync(f).mtimeMs >= t0).sort().pop();
      if (report) require('electron').shell.showItemInFolder(report);
    } catch (e) { /* no report */ }
  });
  // пока идёт игра, раз в 3 минуты смотрим, не вышел ли новый мод
  watch = setInterval(async () => {
    try {
      const asset = pickAsset(await releaseAssets(), MC), mk = path.join(mods, 'delvia.version');
      if (asset && fs.existsSync(mk) && fs.readFileSync(mk, 'utf8') !== String(asset.id)) fs.writeFileSync(updFile, String(asset.id));
    } catch (e) { /* нет сети */ }
  }, 3 * 60 * 1000);
  const proc = await client.launch({
    authorization: offlineAuth(currentNick),
    customArgs: siteUrl() ? [`-Ddelvia.site=${siteUrl()}`] : [], // чтобы игра знала, откуда брать косметику
    root: root(),
    javaPath,
    version: { number: MC, type: 'release', custom: id },
    memory: { max: `${gb}G`, min: '1G' },
    overrides: { gameDirectory: inst }
  });
  if (!proc) throw new Error('Запуск не удался: ' + last);
}

// какие версии есть и для каких уже собран клиент Delvia
async function versionsInfo() {
  let assets = null;
  try { assets = await releaseAssets(); } catch (e) { /* офлайн */ }
  return VERSIONS.map((v) => ({ id: v, client: assets ? !!pickAsset(assets, v) : null }));
}

const PACK_FORMAT = { '1.21.11': 75, '1.21.8': 64, '1.21.4': 46 };

// папка текстур-паков с готовой заготовкой: осталось положить свои картинки в assets/minecraft/textures
function ensurePacks(mc) {
  const dir = path.join(instanceDir(mc), 'resourcepacks');
  fs.mkdirSync(dir, { recursive: true });
  const starter = path.join(dir, 'Мой текстур-пак');
  try {
    if (!fs.readdirSync(dir).length) {
      fs.mkdirSync(path.join(starter, 'assets', 'minecraft', 'textures', 'block'), { recursive: true });
      fs.mkdirSync(path.join(starter, 'assets', 'minecraft', 'textures', 'item'), { recursive: true });
      fs.writeFileSync(path.join(starter, 'pack.mcmeta'), JSON.stringify({
        pack: { pack_format: PACK_FORMAT[mc] || 75, description: 'Мой текстур-пак для Delvia' }
      }, null, 2), 'utf8');
      fs.writeFileSync(path.join(starter, 'README.txt'),
        'Клади PNG в assets/minecraft/textures/block (блоки) и /item (предметы).\nИмя файла = имя оригинальной текстуры, например stone.png.\nВ игре: Настройки > Наборы ресурсов.', 'utf8');
    }
  } catch (e) { /* пустая папка тоже подойдёт */ }
  return dir;
}

function openFolder(kind, version) {
  const mc = validMc(version);
  const dir = kind === 'root' ? root() : kind === 'mods' ? path.join(instanceDir(mc), 'mods') : kind === 'packs' ? ensurePacks(mc) : instanceDir(mc);
  fs.mkdirSync(dir, { recursive: true });
  return shell.openPath(dir).then((err) => { if (err) throw new Error('Не удалось открыть папку: ' + err); return dir; });
}

ipcMain.handle('restore', restore);
ipcMain.handle('pick', (_, name) => pick(name));
ipcMain.handle('login', (_, nick) => addNick(nick));
ipcMain.handle('logout', removeNick);
ipcMain.handle('winmin', () => win && win.minimize());
ipcMain.handle('winclose', () => win && win.close());
ipcMain.handle('versions', versionsInfo);
ipcMain.handle('openfolder', (_, o) => openFolder(o && o.kind, o && o.version));
ipcMain.handle('sysram', () => Math.max(2, Math.floor(os.totalmem() / 1024 ** 3) - 1));
ipcMain.handle('play', async (_, opts) => {
  if (busy) return;
  busy = true;
  try { await play(opts); } catch (e) { busy = false; throw e; }
});

// ---- аккаунт сайта: один профиль и на сайте, и в лаунчере ----
const SITE = 'https://delviavisuals.onrender.com'; // адрес сайта
const siteFile = () => path.join(app.getPath('userData'), 'site.json');
const loadSite = () => { try { return JSON.parse(fs.readFileSync(siteFile(), 'utf8')); } catch { return {}; } };
const saveSite = (s) => { fs.mkdirSync(path.dirname(siteFile()), { recursive: true }); fs.writeFileSync(siteFile(), JSON.stringify(s)); };
const siteUrl = () => SITE || loadSite().url || '';
const SITE_ERR = { wrong: 'Неверный ник или пароль.', banned: 'Этот аккаунт заблокирован.', slow: 'Слишком много попыток, подожди минуту.', bad: 'Проверь введённые данные.' };

async function web(action, body) {
  let res;
  try {
    // бесплатный Render засыпает, первый ответ может идти почти минуту
    res = await fetch(`${siteUrl()}/api/${action}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(70000) });
  } catch { throw new Error('Нет связи с сайтом.'); }
  const data = await res.json().catch(() => null);
  if (!res.ok || !data) throw Object.assign(new Error(SITE_ERR[data && data.error] || 'Сайт не отвечает, проверь адрес.'), { code: data && data.error });
  return data;
}

async function siteState() {
  const { token } = loadSite();
  if (!token) return { url: siteUrl(), fixed: !!SITE, user: null };
  try {
    const { user } = await web('me', { token });
    const acc = await web('account', { token });
    return { url: siteUrl(), user, balance: acc.balance, wait: Number(acc.wait) || 0, role: acc.owner ? 'Владелец' : acc.op ? 'Админ' : 'Игрок' };
  } catch (e) {
    if (e.code !== 'wrong') throw e;
    saveSite({ url: loadSite().url });
    return { url: siteUrl(), fixed: !!SITE, user: null };
  }
}

async function site(a) {
  if (a.action === 'login') {
    if (!SITE) {
      const url = String(a.url || '').trim().replace(/\/+$/, '');
      // пароль уходит только по https
      if (!/^https:\/\/[\w.-]+(:\d+)?$/.test(url)) throw new Error('Адрес сайта должен начинаться с https://');
      saveSite({ url });
    }
    const d = await web('login', { nick: String(a.nick || '').trim(), pass: String(a.pass || '') });
    saveSite({ url: loadSite().url, token: d.token, nick: d.user.nick });
    // ник сайта становится игровым, если подходит для Minecraft
    if (/^[a-zA-Z0-9_]{3,16}$/.test(d.user.nick)) addNick(d.user.nick);
  }
  if (a.action === 'inv') {
    const { token } = loadSite();
    if (!token) return { login: true };
    if (a.id) await web('cos', { token, id: a.id });
    const c = await web('cos', { token });
    // картинки берём из страницы сайта
    const html = await (await fetch(siteUrl())).text();
    const tex = Object.fromEntries([...html.matchAll(/'(#[0-9a-f]{6})':'(data:image\/png;base64,[^']+)'/g)].map((x) => [x[1], x[2]]));
    return { list: c.own.map((id) => ({ id, name: c.items[id].n, img: tex[c.items[id].c.a], on: c.on.includes(id), sale: c.sale.includes(id) })) };
  }
  const { token } = loadSite();
  if (a.action === 'save' && token) {
    const { user } = await web('me', { token });
    const { name, bio, color, avatar } = { ...user, ...a.patch };
    await web('profile', { token, name, bio, color, avatar });
  }
  if (a.action === 'logout' && token) {
    await web('logout', { token }).catch(() => {});
    saveSite({ url: loadSite().url });
  }
  if (a.action === 'open') return shell.openExternal(siteUrl() + (/^#[\w-]{1,30}$/.test(a.hash || '') ? '/' + a.hash : ''));
  return siteState();
}
// ошибку возвращаем полем, чтобы текст дошёл до окна без служебных приписок
ipcMain.handle('site', (_, a) => site(a).catch((e) => ({ error: e.message })));

app.whenReady().then(() => {
  // будим сайт заранее: на бесплатном хостинге он засыпает, а к входу в аккаунт уже будет готов
  if (siteUrl()) fetch(siteUrl() + '/api/stats').catch(() => {});
  win = new BrowserWindow({
    width: Math.round(860 * UI_SCALE),
    height: Math.round(540 * UI_SCALE),
    minWidth: 860,
    minHeight: 540,
    useContentSize: true,
    resizable: true,
    frame: false,
    autoHideMenuBar: true,
    backgroundColor: '#0d0a14',
    show: false,
    title: 'Delvia',
    icon: ['icon.png', 'icon.ico'].map((f) => path.join(__dirname, f)).find((f) => fs.existsSync(f)),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), spellcheck: false }
  });
  win.loadFile(path.join(__dirname, 'index.html'));
  // окно показываем, когда страница уже нарисована (без белой вспышки); запасной таймер на случай сбоя
  // на весь экран: окно разворачивается, а интерфейс растягивается по размеру окна
  const fit = () => {
    if (!win || win.isDestroyed()) return;
    const [w, h] = win.getContentSize();
    win.webContents.setZoomFactor(Math.max(1, Math.min(2.6, Math.min(w / 860, h / 540))));
  };
  ['resize', 'maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen'].forEach((e) => win.on(e, fit));
  win.webContents.on('did-finish-load', fit);
  win.once('ready-to-show', () => { if (win) { win.maximize(); fit(); win.show(); } });
  setTimeout(() => win && !win.isVisible() && win.show(), 2500);
  win.on('closed', () => { win = null; });
});
// онлайн на сайте: пока открыт лаунчер (и пока идёт игра), раз в 30 секунд отмечаемся
const pingId = () => {
  const f = path.join(app.getPath('userData'), 'visitor');
  try { return fs.readFileSync(f, 'utf8'); } catch (e) {
    const id = require('crypto').randomBytes(8).toString('hex');
    try { fs.writeFileSync(f, id); } catch (err) { /* ignore */ }
    return id;
  }
};
app.whenReady().then(() => {
  const id = pingId(), ping = () => siteUrl() && fetch(`${siteUrl()}/api/stats?id=${id}`).catch(() => {});
  ping();
  setInterval(ping, 30000);
});
ipcMain.handle('relaunch', () => { app.relaunch(); app.exit(0); });
app.on('window-all-closed', () => app.quit());
