'use strict';
/* TikGames — Windows (PC) uygulaması: tüm oyunlar (Tıkır Kule, Box Ringi, Kar Küreme, Zombi Gecesi, Düğün Halayı) kendi penceresinde açılır.
   TikTok LIVE Studio'da "pencere yakalama" ile yayına alınabilir. */
const { app, BrowserWindow, Menu, session, shell } = require('electron');
const path = require('path');

/* ses kullanıcı tıklamasını beklemesin; pencere arkada/örtülü kalsa da oyun ve yayın akışı yavaşlamasın */
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');

const IZINLI = ['media', 'fullscreen', 'pointerLock', 'clipboard-sanitized-write'];   // mikrofon (oda sesli sohbeti) dahil
let win = null;

function pencereAc() {
  win = new BrowserWindow({
    width: 1280,
    height: 720,
    minWidth: 640,
    minHeight: 360,
    useContentSize: true,
    show: false,
    title: 'TikGames',
    backgroundColor: '#070b1c',
    autoHideMenuBar: true,
    icon: path.join(__dirname, 'build', 'icon.png'),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      backgroundThrottling: false,
    },
  });

  win.once('ready-to-show', () => win.show());
  /* pencere başlığı hep aynı kalsın (yayın programında pencere seçerken kolay bulunsun) */
  win.on('page-title-updated', (e) => e.preventDefault());

  /* F11: tam ekran aç/kapat · Ctrl+Shift+I: geliştirici konsolu */
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown') return;
    if (input.key === 'F11') { win.setFullScreen(!win.isFullScreen()); e.preventDefault(); }
    else if (input.control && input.shift && String(input.key).toLowerCase() === 'i') { win.webContents.toggleDevTools(); e.preventDefault(); }
  });

  /* dış bağlantılar (gizlilik, destek vb.) varsayılan tarayıcıda açılır; oyun penceresi başka sayfaya gitmez */
  const disari = (url) => { if (/^https?:\/\//i.test(url)) shell.openExternal(url); };
  win.webContents.setWindowOpenHandler(({ url }) => { disari(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => { if (!/^file:/i.test(url)) { e.preventDefault(); disari(url); } });

  /* kayıt (kullanıcı adı, ilerleme) kapanırken diske yazılsın */
  win.on('close', () => { try { session.defaultSession.flushStorageData(); } catch (err) { /* geç */ } });
  win.on('closed', () => { win = null; });

  win.loadFile(path.join(__dirname, 'app', 'index.html'));
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
  app.on('window-all-closed', () => app.quit());
  app.whenReady().then(() => {
    Menu.setApplicationMenu(null);
    const ses = session.defaultSession;
    ses.setPermissionRequestHandler((wc, permission, cb) => cb(IZINLI.includes(permission)));
    ses.setPermissionCheckHandler((wc, permission) => IZINLI.includes(permission));
    pencereAc();
  });
}
