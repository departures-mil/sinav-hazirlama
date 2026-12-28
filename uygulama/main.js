'use strict';
// Sınav Hazırlama Sistemi — Electron ana süreç.
// Pencere (her açılışta tam ekran, çerçevesiz), sağ üst pencere düğmeleri, GitHub Releases güncellemesi (yama + tam app.asar)
// ve ana süreç hata raporu ortak çekirdekten gelir (cekirdek/electron/fc-electron-main.js). Burada uygulamaya özgü IPC kalır.
// 1.10.0: eski imzalı .sinavyama yama kanalı (boot.js / patcher.js) kaldırıldı; güncelleme yalnız GitHub Releases + latest.json.
const { app, BrowserWindow, ipcMain, dialog, shell, Menu, net } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { pathToFileURL } = require('url');
const { PDFDocument } = require('pdf-lib');
const fc = require('./cekirdek/electron/fc-electron-main');
const { buildDocx } = require('./src/docx-builder');
const { docxToText, decodeText } = require('./src/docx-import');
const tpl = require('./src/template');
const { readTable } = require('./src/table-import');
const { createLan } = require('./src/lan');
const { createDizin } = require('./src/dizin');
const { createCanli } = require('./src/canli');
const canliSayfa = require('./src/canli-sayfa');

let mainWin = null;
// npm kitaplıkları (pdf.js, jszip, docx-preview) paket kökündeki node_modules klasöründen file:// ile yüklenir
const ROOT = path.join(__dirname, '..');
const LIB_URL = pathToFileURL(path.join(ROOT, 'node_modules')).href + '/';
const LIB_ARG = '--sinav-lib=' + LIB_URL;
const SMOKE = !!process.env.SINAV_SMOKE;
const tplDir = () => path.join(app.getPath('userData'), 'template');
const autosavePath = () => path.join(app.getPath('userData'), 'autosave.sinav');

if (!process.env.SINAV_TEST && !SMOKE && !app.requestSingleInstanceLock()) app.quit();
app.on('second-instance', () => { if (mainWin) { if (mainWin.isMinimized()) mainWin.restore(); mainWin.show(); mainWin.focus(); } });
// Windows bildirimleri için uygulama kimliği (eski sürümlerle aynı)
if (process.platform === 'win32') { try { app.setAppUserModelId('com.departures.sinavhazirlama'); } catch { /* yok */ } }

function createWindow() {
  mainWin = new BrowserWindow(fc.windowOptions({
    width: 1400, height: 900, minWidth: 900, minHeight: 560,
    backgroundColor: '#070b14',
    icon: path.join(__dirname, 'assets', 'icon.png'),
    title: 'Sınav Hazırlama Sistemi',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      additionalArguments: [LIB_ARG], backgroundThrottling: !SMOKE,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,          // preload ortak çekirdeğin fc-preload.js'ini require eder (contextIsolation açık)
      spellcheck: false,
    },
  }));
  Menu.setApplicationMenu(null);
  fc.install(mainWin, { channel: 'win-app', show: !SMOKE });   // tam ekran açılış, Küçült/Orta/Tam ekran/Kapat, app.asar güncelleme, ana süreç hataları
  mainWin.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  mainWin.webContents.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown') return;
    if (input.key === 'F11') { mainWin.setFullScreen(!mainWin.isFullScreen()); e.preventDefault(); }
    if (!app.isPackaged && (input.key === 'F12' || (input.control && input.shift && input.key.toLowerCase() === 'i'))) mainWin.webContents.toggleDevTools();
  });
  if (app.isPackaged) mainWin.webContents.on('devtools-opened', () => mainWin.webContents.closeDevTools());
  mainWin.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:\/\//i.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  mainWin.webContents.on('will-navigate', (e, url) => { if (!url.startsWith('file:')) { e.preventDefault(); if (/^https:\/\//i.test(url)) shell.openExternal(url); } });
  // Kapat: önce açık sınav diske yazılır (arayüz window.__beforeClose), sonra pencere kapanır
  let flushed = false;
  mainWin.on('close', (e) => {
    if (flushed || SMOKE) return;
    e.preventDefault();
    const done = () => { flushed = true; if (!mainWin.isDestroyed()) mainWin.close(); };
    const t = setTimeout(done, 4000);
    mainWin.webContents.executeJavaScript('window.__beforeClose ? window.__beforeClose() : true').catch(() => {}).finally(() => { clearTimeout(t); done(); });
  });
  if (SMOKE) smoke();
}

// Electron açılış testi (npm run test:electron): pencere yüklendi mi, çekirdek ve uygulama başladı mı?
function smoke() {
  const out = (result) => {
    const json = JSON.stringify(result);
    if (process.env.SINAV_SMOKE_RESULT) fs.writeFileSync(process.env.SINAV_SMOKE_RESULT, json);
    else process.stdout.write('SINAV_SMOKE ' + json + '\n');
  };
  const consoleErrors = [];
  mainWin.webContents.on('console-message', (e, level, message) => { if (level >= 3) consoleErrors.push(String(message).slice(0, 300)); });
  const fail = setTimeout(() => { out({ ok: false, error: 'timeout' }); app.exit(2); }, 60000);
  mainWin.webContents.on('did-finish-load', () => {
    setTimeout(async () => {
      try {
        const r = await mainWin.webContents.executeJavaScript(`({
          fc: !!(window.FC && FC.updater && FC.topbar && FC.lanMerge), host: window.FC && FC.host.kind, fcHost: !!window.fcHost, api: !!window.api,
          version: window.APP_RELEASE && APP_RELEASE.version, scheme: document.documentElement.dataset.scheme, lang: document.documentElement.lang,
          topbar: !!document.querySelector('.topbar .topbar-actions'), winBtns: document.querySelectorAll('.topbar .win-controls button').length,
          sync: !!document.querySelector('.topbar .sync-act'), lan: !!document.querySelector('.topbar .lan-act'), update: !!document.querySelector('.topbar .update-act'),
          kabuk: !!(window.Kabuk && Kabuk.ready), schemes: (FC.look.schemes ? FC.look.schemes() : []),
          tabs: document.querySelectorAll('.tabs button').length, title: document.title, errors: (window.__shErrors || []).slice(0, 5)
        })`);
        r.oneClickUpdate = await mainWin.webContents.executeJavaScript(`(async () => {
          const bytes = new Uint8Array([1, 2, 3]);
          const sha256 = await FC.updater.sha256(bytes);
          const requests = [];
          const button = document.querySelector('.topbar .update-act');
          const host = FC.host.update;
          const installFull = host.installFull;
          let finish;
          const installed = new Promise((resolve) => { finish = resolve; });
          host.installFull = async (data, meta) => {
            finish(data.length === bytes.length && meta.targetSha256 === sha256 && !meta.deferred);
            return 'done';
          };
          FC.updater.start({
            app: 'sinav-hazirlama', repo: 'sinav-hazirlama', version: APP_RELEASE.version,
            autoCheck: false,
            fetch: async (url) => {
              requests.push(url);
              if (!url.endsWith('latest.json')) return new Response(bytes);
              return Response.json({
                schema: 1, app: 'sinav-hazirlama', version: '999.0.0',
                assets: { 'win-app': { file: 'app.asar', size: bytes.length, sha256 } }
              });
            }
          });
          const checking = FC.updater.check({ silent: true });
          button.click();
          await checking;
          const updated = await Promise.race([installed, new Promise((resolve) => setTimeout(() => resolve(false), 2000))]);
          host.installFull = installFull;
          FC.updater.start({ app: 'sinav-hazirlama', repo: 'sinav-hazirlama', version: APP_RELEASE.version, autoCheck: false });
          return updated && requests.length === 2 && requests[0].endsWith('latest.json') && requests[1].endsWith('app.asar');
        })()`);
        // 1.10.4 araçları: alanlar korunur, onay süzgeci, tablo aktarımı, pencereler hatasız açılır
        r.ekplus = await mainWin.webContents.executeJavaScript(`(async () => {
          const a = window.__app, E = window.EK, o = { side: document.querySelectorAll('.ekside [id^=btnPl]').length };
          const q = a.newQuestion(); q.text.tr = 'Deneme'; q.options[0].tr = 'x'; q.options[1].tr = 'y'; q.correct = 0; q.durum = 't'; q.rev = 'Rev 2'; q.inceleme = { n: 'revizyon', t: 1, not: 'n' };
          const n = a.normalizeExam({ ...a.newExam(), questions: [q] }).questions[0];
          o.keep = n.durum === 't' && n.rev === 'Rev 2' && n.inceleme && n.inceleme.n === 'revizyon';
          const p0 = a.prefs.onayAkisi; a.prefs.onayAkisi = true; o.onay = !E.onayMatch(n) && E.onayMatch({}) && E.onayMatch({ durum: 'o' }); a.prefs.onayAkisi = p0;
          const pr = E.parseRows([['Soru', 'A', 'B', 'C', 'Doğru', 'Konu', 'Zorluk'], ['Stol nedir?', 'Kritik hücum açısı aşımı', 'Hız artışı', 'İtki', 'A', 'M8', 'Orta'], ['', '', '', '', '', '', ''], ['Eksik', 'a', '', '', '', '', '']]);
          o.parse = pr && pr.qs.length === 1 && pr.qs[0].correct === 0 && pr.qs[0].zor === 'o' && pr.bad === 1;
          o.meta = /qdurum/.test(E.metaRow(n));
          o.fits = E.konuFits({ konu: 'M8 Temel Aerodinamik > Stol' }, 'M8 Basic Aerodynamics') && !E.konuFits({ konu: 'M9' }, 'M8');
          const errs = [];
          for (const f of ['onayModal', 'revModal', 'planModal', 'kitModal', 'glossaryModal', 'importModal', 'backupModal']) {
            try { await E[f](); await new Promise((r) => setTimeout(r, 300)); } catch (e) { errs.push(f + ': ' + e.message); }
            document.querySelectorAll('#modalRoot .modal, #modalRoot > *').forEach((m) => m.remove());
          }
          o.modalErrs = errs;
          return o;
        })()`);
        // 1.11.2: soru eskimesi, Part-66 ağırlığı, kılavuzdan soru, soru denetimi, hızlı liste + kalıcı kurallara uygunluk
        r.yeni = await mainWin.webContents.executeJavaScript(`(async () => { try {
          const a = window.__app, E = window.EK, o = { side: document.querySelectorAll('.ekside [id^=btnYn]').length };
          const q = a.newQuestion(); q.text.tr = 'Stol nedir?'; q.text.en = 'What is a stall?'; q.options[0].tr = 'a'; q.options[1].tr = 'b'; q.correct = 0; q.konu = 'M8 Temel Aerodinamik > 8.2 Stol';
          q.kul = [[Date.now() - 86400000, 'Ara sınav', 'B1-26'], [Date.now() - 3 * 86400000, 'Quiz', 'B1-25']]; q.yip = true;
          const n = a.normalizeExam({ ...a.newExam(), questions: [q] }).questions[0];
          o.kul = Array.isArray(n.kul) && n.kul.length === 2 && n.kul[0][2] === 'B1-26' && n.yip === true;
          o.worn = E.isWorn(n) && E.givenTo(n, 'b1-26') && !E.givenTo(n, 'B1-27') && E.useCount(n) === 2;
          const m8 = E.modOf(n, 'B1.1'); o.mod = !!m8 && m8.id === '8' && m8.sub === '8.2 Stol';
          o.mod7 = (E.modOf({ konu: 'Modül 7 Bakım' }, 'B3') || {}).id === '7B' && (E.modOf({ konu: 'Module 11' }, 'B1.2') || {}).id === '11B' && (E.modOf({ konu: 'Human Factors' }, 'B2') || {}).id === '9A' && !E.modOf({ konu: 'Meteoroloji' }, 'B1.1');
          o.app2 = E.countOf66('5', 'B1.1') === 40 && E.countOf66('5', 'B1.2') === 20 && E.countOf66('13', 'B2') === 180 && E.countOf66('4', 'A1') === 0 && E.countOf66('11A', 'B1.1') === 140;
          const mk = (k, i) => ({ id: 'x' + i, konu: k, text: { tr: 't' + i, en: '', ar: '' }, options: [], correct: 0 });
          const qs = [...Array(10)].map((_, i) => mk('M8', i)).concat([...Array(10)].map((_, i) => mk('M10 Mevzuat', 10 + i)));
          const an = E.analyze66(qs, 'B1.1', 5, {});
          o.weights = an.rows.length === 2 && an.rows.find((x) => x.id === '10').bad && an.rows.find((x) => x.id === '8').target === 7;
          const iss = E.offlineIssues({ text: { tr: 'Aşağıdakilerden hangisi stol nedeni değildir', en: 'Which of these is not the cause of a stall at 15 degrees', ar: 'أيّ مما يلي ليس سبب الانهيار عند 12 درجة' }, options: [0, 1, 2, 3, 4].map((k) => ({ tr: 'ş' + k, en: 'o' + k, ar: 'خ' + k })), correct: 0 }, 5, a.letters()).map((x) => x.k);
          o.audit = iss.includes('au_negStem') && iss.includes('au_noQ') && iss.includes('au_numMis');
          o.tok = E.tokensToText([{ text: 'B', x0: .5, x1: .6, y0: .1, y1: .12 }, { text: 'A', x0: .1, x1: .2, y0: .1, y1: .12 }, { text: 'C', x0: .1, x1: .2, y0: .2, y1: .22 }]) === 'A B\\nC';
          o.ev = E.evidenceOk('the angle of attack exceeds the critical angle', 'A stall occurs when the angle of attack exceeds the critical angle of the wing.') && !E.evidenceOk('battery voltage', 'stall angle');
          const cz = E.ruleGenerate([{ n: 3, text: 'During the pre-flight check the operator must inspect the propeller for cracks and damage before every flight of the aircraft.' }], { lang: 'en', count: 2 });
          o.rule = cz.length >= 1 && cz[0].page === 3 && /_____/.test(cz[0].text.en);
          // hızlı liste: 300 soruda kartların çoğu yer tutucu, kaydırınca kurulur, alanlar korunur
          const ex = a.newExam(); ex.questions = [...Array(300)].map((_, i) => { const x = a.newQuestion(); x.text.tr = 'Soru ' + i; x.options[0].tr = 'a'; x.options[1].tr = 'b'; x.correct = 0; return x; });
          const keep = a.exam; await a.openExamObject(ex, 'smoke');
          await new Promise((r) => setTimeout(r, 300));
          o.lazy = document.querySelectorAll('#qList .card.q.lazy').length > 200 && document.querySelectorAll('#qList .card.q').length === 300;
          a.scrollToQ(ex.questions[250].id); await new Promise((r) => setTimeout(r, 200));
          const c250 = document.getElementById('q-' + ex.questions[250].id); o.hydrate = !!c250 && !c250.classList.contains('lazy') && !!c250.querySelector('.stem');
          await a.openExamObject(keep, 'smoke');
          const errs = [];
          for (const f of ['esModal', 'p66Modal', 'kgModal', 'auditModal']) {
            try { await E[f](); await new Promise((r) => setTimeout(r, 400)); } catch (e) { errs.push(f + ': ' + e.message); }
            document.querySelectorAll('#modalRoot .modal, #modalRoot > *').forEach((m) => m.remove());
          }
          o.modalErrs = errs;
          // kalıcı kurallar: sağ üst düğmeler, temalar, Ayarlar (kullanım limitleri, çevrimdışı yapay zekâ, iletişim en son), güncelleme göstergesi
          const s = window.Kabuk.settingsGrid(); document.body.appendChild(s);
          const cards = [...s.querySelectorAll('[data-fc-card]')].map((c) => c.getAttribute('data-fc-card'));
          o.rules = {
            winBtns: document.querySelectorAll('.topbar .win-controls button').length, sync: !!document.querySelector('.topbar .sync-act'), lan: !!document.querySelector('.topbar .lan-act'), update: !!document.querySelector('.topbar .update-act'),
            themes: ['light', 'dark'].every((x) => { try { FC.look.setTheme(x); return FC.look.effective() === x; } catch (e) { return false; } }) && FC.look.schemes().length >= 6,
            usage: cards.includes('usage'), contactLast: cards[cards.length - 1] === 'contact', yz: !!s.querySelector('#yerelZeka') || !(window.FCYZ && FCYZ.available()),
            langs: ['tr', 'en', 'ar'].every((l) => FC.i18n && FC.t && typeof FC.t('fc.p.speed') === 'string'), progress: ['fc.p.left', 'fc.p.speed', 'fc.update.patchMode'].every((k) => FC.t(k) && FC.t(k) !== k),
            offlineTr: !!(window.Ceviri && window.SOZLUK), offlineOcr: !!(window.DocScan && DocScan.ocrCanvas),
          };
          FC.look.setTheme('dark'); s.remove();
          return o;
        } catch (e) { return { err: String(e && e.stack || e).slice(0, 600) }; } })()`);
        const smokeOutput = fs.mkdtempSync(path.join(app.getPath('userData'), 'wizard-'));
        const showDirectory = dialog.showOpenDialog;
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [smokeOutput] });
        try {
          r.examWorkflow = await mainWin.webContents.executeJavaScript(`(async () => {
            const a = window.__app, EK = window.EK;
            const waitFor = async (read) => {
              for (let i = 0; i < 120; i++) {
                const value = await read();
                if (value) return value;
                await new Promise(resolve => setTimeout(resolve, 100));
              }
              throw new Error('Sınav sihirbazı: ' + read.toString() + ' | ' + document.querySelector('#modalRoot')?.innerText.slice(-800) + ' | ' + (window.__shErrors || []));
            };
            const button = key => Array.from(document.querySelectorAll('#modalRoot button')).find(b => b.textContent.trim() === window.t(key));
            const ex = a.newExam();
            ex.title.tr = 'Sihirbaz örneği';
            const q = a.newQuestion();
            q.text.tr = 'Birinci soru?'; q.options[0].tr = 'Bir'; q.options[1].tr = 'İki'; q.correct = 0;
            q.konu = 'Deneme';
            ex.questions = [q];
            await a.openExamObject(ex, 'smoke-wizard');
            document.querySelector('#btnExamWizard').click();
            document.querySelector('#wizClass').value = 'A1';
            button('wizPlan').click();
            const go = await waitFor(() => {
              const el = document.querySelector('#ppGo');
              return el && !el.disabled && el;
            });
            if (!EK.checkQuestions([{ ...q, correct: -1 }], 'tr', 4).errors.length) throw Error('Eksik anahtar kontrolü');
            if (!EK.checkQuestions([q, q], 'tr', 4).warnings.length) throw Error('Tekrarlanan soru kontrolü');
            go.click();
            await waitFor(() => button('wizExport'));
            const selectedId = JSON.parse(localStorage.getItem('ek.wizard.' + a.exam.id)).ex.questions[0].id;
            document.querySelectorAll('#modalRoot > *').forEach(el => el.remove());
            document.querySelector('#btnExamWizard').click();
            button('wizPlan').click();
            (await waitFor(() => button('wizExport'))).click();
            const exportButton = await waitFor(() => document.querySelector('#kGo'));
            const language = document.querySelector('#kL');
            language.value = 'tr';
            language.dispatchEvent(new Event('change'));
            if (exportButton.disabled) throw new Error(document.querySelector('#kSt').textContent);
            exportButton.click();
            await waitFor(() => !exportButton.disabled);
            const list = await window.api.listExamArchive();
            if (list.length !== 1 || list[0].className !== 'A1') throw Error('Sınav arşivinde sınıf bilgisi eksik');
            const savedExam = await window.api.readExamArchive(list[0].id);
            if (savedExam.books.length !== 2 || !Object.values(savedExam.forms).every(f => f.marked)) throw Error('Kitapçık arşivi eksik');
            await window.api.readExamArchive('../not-an-archive.json').then(() => { throw Error('Invalid archive read'); }, () => {});
            document.querySelectorAll('#modalRoot > *').forEach(el => el.remove());
            document.querySelector('#btnExamArchive').click();
            await waitFor(() => [...document.querySelectorAll('#modalRoot button')].find(b => b.textContent.includes('A1')));
            document.querySelectorAll('#modalRoot > *').forEach(el => el.remove());
            document.querySelector('#btnSourceReview').click();
            await waitFor(() => document.querySelector('#modalRoot [data-source]'));
            const draft = a.exam;
            const data = await EK.sonucRead(draft.id);
            const forms = Object.entries(data.formlar);
            if (forms.length !== 2 || draft.questions.length !== 1 || draft.questions[0].id !== selectedId) throw Error('Kitapçık veya optik form eksik.');
            const id = draft.questions[0].id;
            const original = data;
            data.okumalar = [{ id: 'smoke', t: Date.now(), formId: forms[0][0], answers: { [id]: 1 }, ad: 'Test', no: '1' }];
            await EK.sonucWrite(data);
            document.querySelectorAll('#modalRoot > *').forEach(el => el.remove());
            await EK.analysisModal();
            document.querySelector('#anCorrect').click();
            document.querySelector('#scChoices input[value="1"]').checked = true;
            document.querySelector('#scChoices').dispatchEvent(new Event('change'));
            const preview = document.querySelector('#scPreview').textContent;
            document.querySelector('#scReason').value = 'Test gerekçesi';
            button('save').click();
            await waitFor(() => document.querySelector('#anCorrect'));
            await EK.sonucWrite(original);
            const saved = await EK.sonucRead(draft.id);
            const row = { qids: [id], answers: { [id]: 1 }, key: { [id]: 0 } };
            const result = EK.analyse(draft, [row, { ...row, src: 'live' }], saved.puanDuzeltmeleri);
            return { className: a.prefs.sinif, preview: preview.includes('0/1') && preview.includes('1/1'),
              forms: forms.length, points: result.studs.map(student => student.c), journal: saved.puanDuzeltmeleri.length };
          })()`);
          const archives = fs.readdirSync(examArchiveDir());
          const snapshot = JSON.parse(fs.readFileSync(path.join(examArchiveDir(), archives[0]), 'utf8'));
          if (snapshot.books.length !== 2 || Object.keys(snapshot.forms).length !== 2 || snapshot.questions[0].correct !== 0) throw Error('Arşiv içeriği eksik');
          const folder = fs.readdirSync(smokeOutput)[0];
          r.examWorkflow.pdfs = folder ? fs.readdirSync(path.join(smokeOutput, folder)).filter(file => file.endsWith('.pdf')).length : 0;
        } finally {
          dialog.showOpenDialog = showDirectory;
        }
        r.fullscreen = mainWin.isFullScreen(); r.appVersion = app.getVersion();
        r.errors = r.errors.concat(consoleErrors.filter((m) => !/net::|Failed to load resource|ERR_|raw\.githubusercontent|github\.com/.test(m)));
        clearTimeout(fail);
        out(Object.assign({ ok: r.fc && r.host === 'electron' && r.topbar && r.kabuk && r.tabs === 3 && !r.errors.length }, r));
        app.exit(0);
      } catch (e) { out({ ok: false, error: String(e && e.message || e) }); app.exit(3); }
    }, 3500);
  });
}

// Açılışta otomatik kaydın yedeği (son 200 yedek tutulur); sürüm yükseltmelerinde eski veri kaybolmaz
// 1.10.4: çalışırken de 30 dakikada bir (yalnız değiştiyse) yedek; elle "Şimdi yedekle"; yedek bütünlük denetimi
let lastBackupHash = '';
function backupAutosave(force) {
  try {
    const src = autosavePath();
    if (!fs.existsSync(src)) return false;
    const h = require('crypto').createHash('sha256').update(fs.readFileSync(src)).digest('hex');
    if (!force && h === lastBackupHash) return false;
    lastBackupHash = h;
    const dir = path.join(app.getPath('userData'), 'yedekler');
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
    fs.copyFileSync(src, path.join(dir, `otomatik-kayit-${stamp}-v${app.getVersion()}.sinav`));
    const old = fs.readdirSync(dir).filter((f) => f.endsWith('.sinav')).sort();
    old.slice(0, Math.max(0, old.length - 200)).forEach((f) => fs.rmSync(path.join(dir, f), { force: true }));
    return true;
  } catch { return false; /* yedek alınamazsa çalışmaya devam */ }
}
// yedeklerin açılabildiğini denetler (hiçbir dosyayı değiştirmez, silmez)
function verifyBackups() {
  const ud = app.getPath('userData');
  const dirs = [['yedekler', /\.sinav$/], [path.join('yedekler', 'bulut'), /\.json$/], [path.join('yedekler', 'esitleme'), /\.json$/], [path.join('arsiv', 'yedek'), /\.json$/], [path.join('sonuclar', 'yedek'), /\.json$/]];
  const out = { toplam: 0, saglam: 0, bozuk: [], son: 0, gruplar: [] };
  for (const [d, re] of dirs) {
    const full = path.join(ud, d);
    let names = [];
    try { names = fs.readdirSync(full).filter((x) => re.test(x)); } catch { continue; }
    let ok = 0;
    for (const n of names) {
      const f = path.join(full, n);
      out.toplam++;
      try {
        const st = fs.statSync(f);
        if (!st.size) throw new Error('bos');
        JSON.parse(fs.readFileSync(f, 'utf8'));
        ok++; out.saglam++; out.son = Math.max(out.son, st.mtimeMs);
      } catch { out.bozuk.push(path.join(d, n)); }
    }
    out.gruplar.push({ ad: d, n: names.length, ok });
  }
  out.bozuk = out.bozuk.slice(0, 50);
  return out;
}
ipcMain.handle('yedek:simdi', () => backupAutosave(true));
ipcMain.handle('yedek:dogrula', () => verifyBackups());
if (!process.env.SINAV_TEST) setInterval(() => backupAutosave(false), 30 * 60 * 1000).unref();
// Buluttaki sınavların yerel kopyası (günde bir; son 60 kopya tutulur). Buluta hiçbir şey yazmaz.
const cloudBackupDir = () => path.join(app.getPath('userData'), 'yedekler', 'bulut');
ipcMain.handle('backup:cloudLast', () => {
  try { return fs.readdirSync(cloudBackupDir()).filter((f) => /^bulut-.*\.json$/.test(f)).sort().pop() || null; } catch { return null; }
});
ipcMain.handle('backup:cloudWrite', (e, data) => {
  const dir = cloudBackupDir();
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
  const f = path.join(dir, `bulut-${stamp}.json`);
  fs.writeFileSync(f + '.tmp', JSON.stringify(data), 'utf8');
  fs.renameSync(f + '.tmp', f);
  const all = fs.readdirSync(dir).filter((x) => /^bulut-.*\.json$/.test(x)).sort();
  all.slice(0, Math.max(0, all.length - 60)).forEach((x) => fs.rmSync(path.join(dir, x), { force: true }));
  return f;
});
// Soru / senaryo arşivi (Benim arşivim): userData\arsiv\arsiv.json; her yazışta önceki hâli yedeklenir (son 50)
const archiveDir = () => path.join(app.getPath('userData'), 'arsiv');
ipcMain.handle('archive:read', () => {
  try { return JSON.parse(fs.readFileSync(path.join(archiveDir(), 'arsiv.json'), 'utf8')); } catch { return null; }
});
ipcMain.handle('archive:write', (e, data) => {
  const dir = archiveDir();
  const f = path.join(dir, 'arsiv.json');
  fs.mkdirSync(path.join(dir, 'yedek'), { recursive: true });
  if (fs.existsSync(f)) {
    const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
    fs.copyFileSync(f, path.join(dir, 'yedek', `arsiv-${stamp}.json`));
    const old = fs.readdirSync(path.join(dir, 'yedek')).filter((x) => /^arsiv-.*\.json$/.test(x)).sort();
    old.slice(0, Math.max(0, old.length - 50)).forEach((x) => fs.rmSync(path.join(dir, 'yedek', x), { force: true }));
  }
  fs.writeFileSync(f + '.tmp', JSON.stringify(data), 'utf8');
  fs.renameSync(f + '.tmp', f);
  return true;
});
ipcMain.handle('backup:open', () => { const dir = path.join(app.getPath('userData'), 'yedekler'); fs.mkdirSync(dir, { recursive: true }); return shell.openPath(dir); });
// Çevrimdışı yapay zekâ (OCR + çeviri) — paketler kullanıcı klasörüne bir kez iner (ortak çekirdek web/yerel-zeka)
if (!process.env.SINAV_TEST) { try { require('./cekirdek/electron/yerel-zeka/fc-yerel-zeka-main').install({ app, ipcMain }); } catch (e) { console.error('yerel-zeka', e); } }
if (!process.env.SINAV_TEST) app.whenReady().then(() => { backupAutosave(); initLan(); createWindow(); });
app.on('window-all-closed', () => app.quit());

/* ---------------- dialogs & files ---------------- */
ipcMain.handle('dlg:open', async (e, opts) => {
  const r = await dialog.showOpenDialog(mainWin, { properties: ['openFile'], ...opts });
  return r.canceled ? null : r.filePaths[0];
});
ipcMain.handle('dlg:save', async (e, opts) => {
  const r = await dialog.showSaveDialog(mainWin, opts);
  return r.canceled ? null : r.filePath;
});
ipcMain.handle('exam:read', (e, p) => { const d = JSON.parse(fs.readFileSync(p, 'utf8')); try { dizin().noteFile(p, d); } catch { /* yok */ } return d; });
ipcMain.handle('exam:write', (e, p, data) => {
  // atomik: önce geçici dosya, sonra yeniden adlandırma (yarım yazılmış sınav dosyası olmaz)
  const tmp = p + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 1), 'utf8');
  fs.renameSync(tmp, p);
  try { dizin().noteFile(p, data); } catch { /* yok */ }
  return true;
});
const examArchiveDir = () => path.join(app.getPath('userData'), 'sinav-arsivi');
ipcMain.handle('archive:open', () => {
  fs.mkdirSync(examArchiveDir(), { recursive: true });
  return shell.openPath(examArchiveDir());
});
function readExamSnapshot(id) {
  if (typeof id !== 'string' || !/^\d{4}-[\p{L}\p{N}T .-]+\.json$/u.test(id) || id.includes('..')) throw Error('INVALID_ARCHIVE_ID');
  return JSON.parse(fs.readFileSync(path.join(examArchiveDir(), id), 'utf8'));
}
ipcMain.handle('archive:readSnapshot', (_event, id) => readExamSnapshot(id));
ipcMain.handle('archive:listSnapshots', () => {
  if (!fs.existsSync(examArchiveDir())) return [];
  return fs.readdirSync(examArchiveDir()).filter(id => id.endsWith('.json')).sort().reverse().flatMap(id => {
    try {
      const data = readExamSnapshot(id);
      const title = data.exam.title || {};
      return [{ id, date: data.archivedAt || id, title: title[data.lang] || title.tr || title.en || title.ar || id, className: data.className || '' }];
    } catch { return []; }
  });
});
ipcMain.handle('exam:reviewSource', (_event, input) => require('./src/lm-review').review(input));
ipcMain.handle('archive:create', (_event, snapshot) => {
  fs.mkdirSync(examArchiveDir(), { recursive: true });
  const title = String(snapshot.exam.title?.[snapshot.lang] || 'Sinav').replace(/[^\p{L}\p{N} -]/gu, '').slice(0, 60);
  const stamp = new Date().toISOString().replace(/:/g, '-');
  const file = path.join(examArchiveDir(), stamp + '-' + title + '-' + require('crypto').randomUUID() + '.json');
  const temporary = file + '.tmp';
  fs.writeFileSync(temporary, JSON.stringify({ archivedAt: stamp, ...snapshot }, null, 2), { flag: 'wx' });
  fs.chmodSync(temporary, 0o444);
  fs.renameSync(temporary, file);
  return true;
});
ipcMain.handle('autosave:read', () => {
  try { return JSON.parse(fs.readFileSync(autosavePath(), 'utf8')); } catch { return null; }
});
ipcMain.handle('autosave:write', (e, data) => {
  const p = autosavePath();
  fs.writeFileSync(p + '.tmp', JSON.stringify(data), 'utf8');
  fs.renameSync(p + '.tmp', p);
  // Wi-Fi eşitleme açıksa (eşleşmiş cihaz varsa) açık sınav eşitleme deposuna da konur
  try { if (lan && data && data.exam && lan.status().pairs.length) lan.put(data.exam); } catch { /* eşitleme deposu sonra */ }
  try { if (data && data.exam) dizin().noteOpen(data.exam, data.filePath); } catch { /* yok */ }
  return true;
});

/* ---------------- 1.10.1: genel arama dizini ---------------- */
let _dizin = null;
const dizin = () => { if (!_dizin) _dizin = createDizin({ userData: app.getPath('userData') }); return _dizin; };
ipcMain.handle('dizin:search', (e, q, o) => dizin().search(String(q || ''), o || {}));
ipcMain.handle('dizin:get', (e, id) => dizin().get(id));
ipcMain.handle('dizin:rebuild', () => dizin().rebuild());

/* ---------------- 1.10.1: sonuçlar (optik okuma) ---------------- */
const sonucDir = () => path.join(app.getPath('userData'), 'sonuclar');
const sonucFile = (id) => path.join(sonucDir(), String(id || 'x').replace(/[^A-Za-z0-9-]/g, '').slice(0, 60) + '.json');
function readResults(examId) {
  try { return JSON.parse(fs.readFileSync(sonucFile(examId), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
function writeResults(examId, data) {
  fs.mkdirSync(path.join(sonucDir(), 'yedek'), { recursive: true });
  const f = sonucFile(examId);
  // her yazışta önceki hâl yedeklenir (son 100)
  if (fs.existsSync(f)) {
    const stamp = new Date().toISOString().replace(/[:T.]/g, '-').slice(0, 23);
    fs.copyFileSync(f, path.join(sonucDir(), 'yedek', path.basename(f, '.json') + '-' + stamp + '.json'));
    const old = fs.readdirSync(path.join(sonucDir(), 'yedek')).sort();
    old.slice(0, Math.max(0, old.length - 100)).forEach((x) => fs.rmSync(path.join(sonucDir(), 'yedek', x), { force: true }));
  }
  fs.writeFileSync(f + '.tmp', JSON.stringify(data), 'utf8');
  fs.renameSync(f + '.tmp', f);
  return true;
}
ipcMain.handle('sonuc:read', (_e, examId) => { try { return readResults(examId); } catch { return null; } });
ipcMain.handle('sonuc:write', (_e, examId, data) => {
  const current = readResults(examId);
  return writeResults(examId, { ...data, puanDuzeltmeleri: current?.puanDuzeltmeleri ?? [] });
});
ipcMain.handle('sonuc:correct', (_e, examId, expected, change) => {
  const { questionId, choices, reason } = change || {};
  if (!/^[A-Za-z0-9]{6,40}$/.test(examId) || typeof questionId !== 'string' ||
      !questionId || questionId.length > 100 || typeof reason !== 'string' || !reason.trim() ||
      (choices !== null && (!Array.isArray(choices) || choices.length > 5 ||
        choices.some(value => !Number.isInteger(value) || value < 0 || value >= 5)))) {
    throw new Error('INVALID_SCORE_CORRECTION');
  }
  const data = readResults(examId) ?? { examId, formlar: {}, okumalar: [] };
  const history = data.puanDuzeltmeleri ?? [];
  if (history.length !== expected) throw new Error('SCORE_CORRECTION_CHANGED');
  const entry = { questionId, choices: choices === null ? null : [...new Set(choices)].sort(), reason: reason.trim().slice(0, 240), time: Date.now() };
  if (change.undoOf !== undefined) {
    const target = require('./renderer/puanlama').undoChange(history, questionId);
    if (!target || target.undoOf !== change.undoOf || JSON.stringify(target.choices) !== JSON.stringify(entry.choices)) throw new Error('INVALID_UNDO');
    entry.undoOf = target.undoOf;
  }
  const next = [...history, entry];
  writeResults(examId, { ...data, puanDuzeltmeleri: next });
  return next;
});

/* ---------------- 1.10.1: çevrimiçi sınav (aynı ağ) ---------------- */
let _canli = null;
const canli = () => {
  if (!_canli) {
    _canli = createCanli({
      dir: path.join(app.getPath('userData'), 'canli-sinav'), pageHtml: canliSayfa.pageHtml, scanHtml: canliSayfa.scanHtml,
      onChange: (s) => toUi('canli:changed', s),
      onScan: (id, image) => toUi('canli:scan', { id, image }),
      log: (m) => console.warn('[canlı]', m),
    });
  }
  return _canli;
};
const canliCall = (f) => async (e, ...a) => { try { return { ok: true, data: await f(...a) }; } catch (er) { return { ok: false, error: er.code || er.message || 'ERR' }; } };
ipcMain.handle('canli:start', canliCall((o) => canli().start(o || {})));
ipcMain.handle('canli:status', canliCall(() => canli().status()));
ipcMain.handle('canli:setOpen', canliCall((on) => canli().setOpen(on)));
ipcMain.handle('canli:allowRe', canliCall((id, re) => canli().allowRe(String(id), !!re)));
ipcMain.handle('canli:finishAll', canliCall(() => canli().finishAll()));
ipcMain.handle('canli:stop', canliCall(() => canli().stop()));
ipcMain.handle('canli:list', canliCall(() => canli().list()));
ipcMain.handle('canli:get', canliCall((id) => canli().get(String(id))));
ipcMain.handle('canli:scanResult', (e, id, r) => canli().scanResult(String(id), r));
// rapor / CSV gibi metin çıktıları (yol kaydetme penceresinden gelir)
ipcMain.handle('file:writeText', (e, p, text) => { fs.writeFileSync(String(p), String(text), 'utf8'); return true; });
ipcMain.handle('file:writeBase64', (e, p, b64) => { fs.writeFileSync(String(p), Buffer.from(String(b64), 'base64')); return true; });
ipcMain.handle('qr:make', async (e, text) => require('qrcode').toDataURL(String(text || ''), { margin: 1, width: 360, errorCorrectionLevel: 'M' }));
app.on('before-quit', () => { try { if (_canli) _canli.stop(); } catch { /* yok */ } });
// Eşitlemeden önce yerel hâlin yedeği (bulut ya da Wi-Fi'den gelen sürüm açık sınavın yerine geçmeden önce): son 300 tutulur
ipcMain.handle('backup:write', (e, kind, data) => {
  const dir = path.join(app.getPath('userData'), 'yedekler', 'esitleme');
  fs.mkdirSync(dir, { recursive: true });
  const k = String(kind || 'yedek').replace(/[^a-z0-9-]/gi, '').slice(0, 30) || 'yedek';
  const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
  const f = path.join(dir, `${k}-${stamp}-${Math.random().toString(36).slice(2, 6)}.json`);
  fs.writeFileSync(f + '.tmp', JSON.stringify(data), 'utf8');
  fs.renameSync(f + '.tmp', f);
  const all = fs.readdirSync(dir).filter((x) => x.endsWith('.json')).sort();
  all.slice(0, Math.max(0, all.length - 300)).forEach((x) => fs.rmSync(path.join(dir, x), { force: true }));
  return f;
});
ipcMain.handle('shell:open', (e, p) => shell.openPath(p));
ipcMain.handle('shell:showItem', (e, p) => shell.showItemInFolder(p));
ipcMain.handle('app:docsDir', () => app.getPath('documents'));

/* ---------------- import ---------------- */
ipcMain.handle('vocab:readTable', async (e, p) => readTable(p, { findSoffice: tpl.findSoffice }));
ipcMain.handle('file:readBinary', (e, p) => new Uint8Array(fs.readFileSync(p)));
// metin tanıma dil verisi (eng / tur / ara), yamayla birlikte gelir
ipcMain.handle('ocr:data', (e, lang) => {
  if (!/^[a-z]{3}$/.test(lang)) throw new Error('lang');
  return new Uint8Array(fs.readFileSync(path.join(__dirname, 'renderer', 'lib', 'ocr', lang + '.traineddata.gz')));
});

ipcMain.handle('import:readFile', async (e, p) => {
  const buf = fs.readFileSync(p);
  const ext = path.extname(p).toLowerCase();
  if (ext === '.docx') return await docxToText(buf);
  return decodeText(buf);
});

/* ---------------- template ---------------- */
ipcMain.handle('template:get', () => tpl.getMeta(tplDir()));
ipcMain.handle('template:import', async (e, src, opts) => {
  return await tpl.importTemplate(src, tplDir(), opts || {}, { htmlToPdf, renderDocxFallback });
});
ipcMain.handle('template:readBg', () => {
  const p = path.join(tplDir(), 'bg.pdf');
  return fs.existsSync(p) ? new Uint8Array(fs.readFileSync(p)) : null;
});
ipcMain.handle('template:setImages', (e, images, auto) => tpl.setImages(tplDir(), images, auto));
ipcMain.handle('template:setAuto', (e, auto) => tpl.setAuto(tplDir(), auto));
ipcMain.handle('template:readImages', () => tpl.readImages(tplDir()));
ipcMain.handle('template:exportRaw', () => tpl.exportRaw(tplDir()));
ipcMain.handle('template:importRaw', (e, data) => tpl.importRaw(tplDir(), data));
ipcMain.handle('app:info', () => ({ platform: 'desktop', version: app.getVersion(), device: os.hostname(), packaged: app.isPackaged }));
/* ---------------- yazım sözlükleri (ana paketteki dict klasörü; yamalarla taşınmaz) ---------------- */
const DICT_DIR = path.join(__dirname, 'dict');
ipcMain.handle('dict:read', (e, lang) => {
  const rd = (f) => fs.readFileSync(path.join(DICT_DIR, f), 'utf8');
  if (lang === 'en') return { aff: rd('en.aff'), dic: rd('en.dic'), words: rd('en-words.txt') };
  if (lang === 'ar' || lang === 'tr') return { words: rd(lang + '-words.txt') };
  throw new Error('dict');
});
ipcMain.handle('app:focus', () => { if (mainWin) { if (mainWin.isMinimized()) mainWin.restore(); mainWin.show(); mainWin.focus(); } return true; });
ipcMain.handle('app:relaunch', () => { app.relaunch(); app.quit(); });

/* ---------------- Wi-Fi eşitleme (aynı ağdaki bilgisayarlar, PIN ile eşleşme) ---------------- */
let lan = null;
const toUi = (ch, ...a) => { if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send(ch, ...a); };
function initLan() {
  try {
    lan = createLan({
      dir: path.join(app.getPath('userData'), 'wifi-esitleme'), version: app.getVersion(),
      onChanged: (ids, peer) => toUi('lan:changed', { ids, peer }),
      onPaired: (peer) => { lan.setOpen(true).catch(() => {}); toUi('lan:paired', peer); },
      // karşı taraf eşitlerken bu bilgisayarda açık sınavın son hâli depoya yazılmış olsun
      beforeServe: () => (mainWin && !mainWin.isDestroyed() ? mainWin.webContents.executeJavaScript('window.__lanFlush ? window.__lanFlush() : true').catch(() => {}) : null),
      log: (m) => console.warn('[wifi]', m),
    });
  } catch (e) { console.error('wifi eşitleme başlatılamadı', e); lan = null; }
}
const lanCall = (f) => async (e, ...a) => {
  if (!lan) return { ok: false, error: 'NO_LAN' };
  try { return { ok: true, data: await f(...a) }; } catch (er) { return { ok: false, error: er.code || er.message || 'ERR' }; }
};
ipcMain.handle('lan:status', lanCall(() => lan.status()));
ipcMain.handle('lan:setOpen', lanCall((on) => lan.setOpen(!!on)));
ipcMain.handle('lan:pinShow', lanCall(() => lan.showPin()));
ipcMain.handle('lan:pinHide', lanCall(() => lan.hidePin()));
ipcMain.handle('lan:discover', lanCall(() => lan.discover(2500)));
ipcMain.handle('lan:pair', lanCall(async (o) => { const p = await lan.pair(String(o.host || ''), +o.port || 0, String(o.pin || ''), o.id || ''); await lan.setOpen(true); return p; }));
ipcMain.handle('lan:unpair', lanCall((id) => lan.unpair(String(id))));
ipcMain.handle('lan:put', lanCall((exam) => lan.put(exam)));
ipcMain.handle('lan:list', lanCall(() => lan.summary()));
ipcMain.handle('lan:get', lanCall((id) => lan.get(String(id))));
ipcMain.handle('lan:sync', lanCall((peerId) => lan.syncAll(peerId || null)));
ipcMain.handle('lan:openBackups', lanCall(() => { fs.mkdirSync(lan.conflictDir, { recursive: true }); return shell.openPath(lan.conflictDir); }));
app.on('before-quit', () => { try { if (lan) lan.stop(); } catch { /* yok */ } });
ipcMain.handle('template:remove', () => { tpl.remove(tplDir()); return true; });

/* ---------------- PDF output ---------------- */
const IN_PER_CM = 1 / 2.54;

async function htmlToPdf(html, { widthIn, heightIn, margins, footerTemplate, baseDir }) {
  const tmp = path.join(baseDir || os.tmpdir(), `sinav-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.html`);
  fs.writeFileSync(tmp, html, 'utf8');
  const w = new BrowserWindow({ show: false, width: 900, height: 1200, webPreferences: { contextIsolation: true, nodeIntegration: false } });
  try {
    await w.loadFile(tmp);
    await w.webContents.executeJavaScript('(window.__ready ? window.__ready : Promise.resolve()).then(() => document.fonts.ready).then(() => true)');
    const pdf = await w.webContents.printToPDF({
      pageSize: { width: widthIn, height: heightIn },
      margins: margins || { top: 0, bottom: 0, left: 0, right: 0 },
      printBackground: true,
      displayHeaderFooter: !!footerTemplate,
      headerTemplate: '<span></span>',
      footerTemplate: footerTemplate || '<span></span>',
    });
    return pdf;
  } finally {
    w.destroy();
    fs.unlink(tmp, () => {});
  }
}

async function renderDocxFallback(docxBuf, info) {
  // DOCX şablonunu (Word/LibreOffice yoksa) docx-preview ile çizip PDF'e basar
  const w = new BrowserWindow({ show: false, width: 1000, height: 1400, webPreferences: { contextIsolation: true, nodeIntegration: false } });
  try {
    await w.loadFile(path.join(__dirname, 'renderer', 'docx-render.html'), { query: { lib: LIB_URL } });
    const b64 = Buffer.from(docxBuf).toString('base64');
    await w.webContents.executeJavaScript(`window.renderDocx(${JSON.stringify(b64)}, ${JSON.stringify(info)})`);
    return await w.webContents.printToPDF({
      pageSize: { width: info.widthPt / 72, height: info.heightPt / 72 },
      margins: { top: 0, bottom: 0, left: 0, right: 0 },
      printBackground: true,
    });
  } finally { w.destroy(); }
}

async function makePdf({ html, pageNumbers, footerLabel, margins, noTemplate }) {
  // 1.10.1: optik form gibi kendi düzeni olan sayfalar şablonsuz (A4) basılır
  const meta = noTemplate ? null : tpl.getMeta(tplDir());
  let widthPt = 595.28, heightPt = 841.89; // A4
  if (meta) { widthPt = meta.widthPt; heightPt = meta.heightPt; }
  const m = {
    top: margins.top * IN_PER_CM, bottom: margins.bottom * IN_PER_CM,
    left: margins.left * IN_PER_CM, right: margins.right * IN_PER_CM,
  };
  let footerTemplate = null;
  if (pageNumbers) {
    footerTemplate = `<div style="width:100%;font-size:9px;font-family:Arial,sans-serif;text-align:center;color:#444;">${footerLabel ? footerLabel + ' ' : ''}<span class="pageNumber"></span> / <span class="totalPages"></span></div>`;
  }
  const contentBuf = await htmlToPdf(html, { widthIn: widthPt / 72, heightIn: heightPt / 72, margins: m, footerTemplate });
  if (!meta) return contentBuf;

  // Şablonu her sayfanın arkasına yerleştir
  const bgBytes = fs.readFileSync(path.join(tplDir(), 'bg.pdf'));
  const out = await PDFDocument.create();
  const bgDoc = await PDFDocument.load(bgBytes, { ignoreEncryption: true });
  const content = await PDFDocument.load(contentBuf);
  const bgCount = bgDoc.getPageCount();
  const [bgFirst] = await out.embedPdf(bgDoc, [0]);
  const [bgRest] = bgCount > 1 ? await out.embedPdf(bgDoc, [1]) : [bgFirst];
  const pages = await out.embedPdf(content, content.getPageIndices());
  pages.forEach((cp, i) => {
    const pg = out.addPage([widthPt, heightPt]);
    pg.drawPage(i === 0 ? bgFirst : bgRest, { x: 0, y: 0, width: widthPt, height: heightPt });
    pg.drawPage(cp, { x: 0, y: 0, width: widthPt, height: heightPt });
  });
  out.setTitle('Sınav');
  out.setCreator('Sınav Hazırlama Sistemi');
  return Buffer.from(await out.save());
}

// Önizleme: PDF'i gösteren ve istenirse içeriği düzenleyip yeniden üreten pencere
const previews = new Map();
function openPreview(id) {
  const win = new BrowserWindow({
    width: 1100, height: 900, title: (previews.get(id).req.fileName) || 'Önizleme', autoHideMenuBar: true,
    icon: path.join(__dirname, 'assets', 'icon.png'),
    webPreferences: { plugins: true, contextIsolation: true, preload: path.join(__dirname, 'preview-preload.js'), additionalArguments: [LIB_ARG] },
  });
  win.setMenu(null);
  win.maximize();
  win.loadFile(path.join(__dirname, 'renderer', 'preview.html'), { query: { id } });
  win.on('closed', () => {
    const p = previews.get(id);
    if (p) { fs.unlink(p.file, () => {}); previews.delete(id); }
  });
  return win;
}
function previewFile(id) {
  const dir = path.join(os.tmpdir(), 'sinav-onizleme');
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `onizleme-${id}-${Date.now()}.pdf`);
}
ipcMain.handle('pdf:make', async (e, req) => {
  const buf = await makePdf(req);
  if (req.action === 'preview') {
    const id = Math.random().toString(36).slice(2, 10);
    const file = previewFile(id);
    fs.writeFileSync(file, buf);
    previews.set(id, { req, file, html: req.html, buf });
    openPreview(id);
    return { ok: true, preview: true };
  }
  return savePdfBuf(buf, req.fileName, mainWin);
});
async function savePdfBuf(buf, fileName, parent) {
  const target = await dialog.showSaveDialog(parent, {
    defaultPath: path.join(app.getPath('documents'), `${fileName || 'sinav'}.pdf`),
    filters: [{ name: 'PDF', extensions: ['pdf'] }],
  });
  if (target.canceled || !target.filePath) return { ok: false, canceled: true };
  fs.writeFileSync(target.filePath, buf);
  return { ok: true, path: target.filePath };
}
ipcMain.handle('preview:info', (e, id) => {
  const p = previews.get(id);
  if (!p) return null;
  const meta = tpl.getMeta(tplDir());
  const widthPt = meta ? meta.widthPt : 595.28, heightPt = meta ? meta.heightPt : 841.89;
  return { url: pathToFileURL(p.file).href, html: p.html, original: p.req.html, fileName: p.req.fileName, margins: p.req.margins, widthCm: widthPt / 72 * 2.54, heightCm: heightPt / 72 * 2.54 };
});
ipcMain.handle('preview:rebuild', async (e, id, html) => {
  const p = previews.get(id);
  if (!p) return null;
  const buf = await makePdf({ ...p.req, html });
  const old = p.file;
  p.file = previewFile(id); p.html = html; p.buf = buf;
  fs.writeFileSync(p.file, buf);
  fs.unlink(old, () => {});
  return pathToFileURL(p.file).href;
});
ipcMain.handle('preview:save', async (e, id) => {
  const p = previews.get(id);
  if (!p) return null;
  return savePdfBuf(p.buf, p.req.fileName, BrowserWindow.fromWebContents(e.sender));
});
ipcMain.handle('preview:open', (e, file) => shell.openPath(file));

/* ---------------- DOCX output ---------------- */
ipcMain.handle('exam:savePackage', async (_e, files) => {
  if (!Array.isArray(files) || files.length < 2 || files.length > 6) throw new Error('INVALID_EXAM_PACKAGE');
  const names = files.map(({ fileName, kind }) => {
    if (typeof fileName !== 'string' || !fileName || fileName.length > 150 ||
        /[\\/:*?"<>|\u0000-\u001f]/u.test(fileName) || !['pdf', 'docx'].includes(kind)) {
      throw new Error('INVALID_EXAM_PACKAGE');
    }
    return fileName + '.' + kind;
  });
  if (new Set(names.map(name => name.toLowerCase())).size !== names.length) throw new Error('INVALID_EXAM_PACKAGE');
  const choice = await dialog.showOpenDialog(mainWin, { defaultPath: app.getPath('documents'), properties: ['openDirectory', 'createDirectory'] });
  if (choice.canceled || !choice.filePaths[0]) return { canceled: true };
  const documents = [];
  const meta = tpl.getMeta(tplDir());
  for (const file of files) {
    documents.push(file.kind === 'pdf' ? await makePdf(file) : await buildDocx(file.model, { meta, tplDir: tplDir() }));
  }
  const folder = fs.mkdtempSync(path.join(choice.filePaths[0], 'Sinav-'));
  const created = [];
  try {
    names.forEach((name, index) => {
      const target = path.join(folder, name);
      created.push(target);
      fs.writeFileSync(target, documents[index], { flag: 'wx' });
    });
  } catch (error) {
    created.forEach(file => fs.rmSync(file, { force: true }));
    fs.rmdirSync(folder);
    throw error;
  }
  return { path: folder };
});

ipcMain.handle('docx:make', async (e, req) => {
  const meta = tpl.getMeta(tplDir());
  const buf = await buildDocx(req.model, { meta, tplDir: tplDir() });
  const target = await dialog.showSaveDialog(mainWin, {
    defaultPath: path.join(app.getPath('documents'), `${req.fileName || 'sinav'}.docx`),
    filters: [{ name: 'Word', extensions: ['docx'] }],
  });
  if (target.canceled || !target.filePath) return { ok: false, canceled: true };
  fs.writeFileSync(target.filePath, buf);
  return { ok: true, path: target.filePath };
});

/* ---------------- translation ---------------- */
async function fetchJson(url) {
  const r = await net.fetch(url);
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}
ipcMain.handle('translate', async (e, { text, from, to }) => {
  if (!text || !text.trim()) return '';
  try {
    const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${from}&tl=${to}&dt=t&q=${encodeURIComponent(text)}`;
    const j = await fetchJson(url);
    return j[0].map((x) => x[0]).join('');
  } catch (err) {
    // yedek servis
    const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(text)}&langpair=${from}|${to}`;
    const j = await fetchJson(url);
    if (j && j.responseData && j.responseData.translatedText) return j.responseData.translatedText;
    throw err;
  }
});

// Tek kelime için sözlük karşılıkları (Google'ın dt=bd alanı): ana çeviri + alternatifler
ipcMain.handle('translate:dict', async (e, { text, from, to }) => {
  if (!text || !text.trim()) return { text: '', alts: [] };
  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${from}&tl=${to}&dt=t&dt=bd&q=${encodeURIComponent(text)}`;
  const j = await fetchJson(url);
  const main = (j[0] || []).map((x) => x[0]).join('');
  const alts = [];
  (j[1] || []).forEach((pos) => { (pos[1] || []).forEach((w) => alts.push(w)); });
  return { text: main, alts };
});

module.exports = { backupAutosave, makePdf, htmlToPdf, renderDocxFallback, createWindow, getMainWin: () => mainWin };
