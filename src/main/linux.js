'use strict';
// Equivalente do win32.js para o Linux, com a mesma interface. O DZ roda pelo Proton, como uma janela X11 (XWayland
// no Wayland); por isso janelas e foco vem do X11 (libX11, via koffi) e as teclas e cliques saem por um teclado e
// um mouse virtuais (/dev/uinput), com o XTest como plano B. "hwnd" aqui e o id da janela X11, como inteiro.

const fs = require('fs');
const koffi = require('koffi');
const input = require('./linux-input');
const { peFileVersion } = require('./pe-version');

const x11 = koffi.load('libX11.so.6');
const XOpenDisplay = x11.func('void *XOpenDisplay(const char *name)');
const XInternAtom = x11.func('unsigned long XInternAtom(void *display, const char *name, int onlyIfExists)');
const XDefaultRootWindow = x11.func('unsigned long XDefaultRootWindow(void *display)');
const XGetWindowProperty = x11.func(
  'int XGetWindowProperty(void *display, unsigned long window, unsigned long property, long offset, long length, ' +
  'int del, unsigned long reqType, _Out_ unsigned long *actualType, _Out_ int *actualFormat, ' +
  '_Out_ unsigned long *nitems, _Out_ unsigned long *bytesAfter, _Out_ void **data)');
const XGetInputFocus = x11.func('int XGetInputFocus(void *display, _Out_ unsigned long *focus, _Out_ int *revert)');
const XQueryTree = x11.func(
  'int XQueryTree(void *display, unsigned long window, _Out_ unsigned long *root, _Out_ unsigned long *parent, ' +
  '_Out_ void **children, _Out_ unsigned int *count)');
const XFree = x11.func('int XFree(void *data)');
const XFlush = x11.func('int XFlush(void *display)');
const XSync = x11.func('int XSync(void *display, int discard)');
const XStringToKeysym = x11.func('unsigned long XStringToKeysym(const char *name)');
const XKeysymToKeycode = x11.func('unsigned int XKeysymToKeycode(void *display, unsigned long keysym)');
const XGrabKey = x11.func(
  'int XGrabKey(void *display, int keycode, unsigned int modifiers, unsigned long window, int ownerEvents, ' +
  'int pointerMode, int keyboardMode)');
const XUngrabKey = x11.func('int XUngrabKey(void *display, int keycode, unsigned int modifiers, unsigned long window)');
const XPending = x11.func('int XPending(void *display)');
const XNextEvent = x11.func('int XNextEvent(void *display, void *event)');
// Uma janela que some no meio de uma consulta gera um erro do X11 que, sem tratador, derruba o processo
const XErrorHandler = koffi.proto('int XErrorHandler(void *display, void *event)');
const XSetErrorHandler = x11.func('void *XSetErrorHandler(XErrorHandler *handler)');
XSetErrorHandler(koffi.register(() => 0, koffi.pointer(XErrorHandler)));

// Servidor X que fecha (ex.: gamescope ao sair do jogo) e erro fatal de E/S: por padrao o Xlib encerra o processo
// inteiro. XSetIOErrorExitHandler (libX11 >= 1.7) deixa o programa seguir; a conexao morta so nao pode mais ser usada.
let ioFailed = false;
let ioGuard = false;
try {
  const XIOErrorExitHandler = koffi.proto('void XIOErrorExitHandler(void *display, void *data)');
  const XSetIOErrorExitHandler = x11.func('void XSetIOErrorExitHandler(void *display, XIOErrorExitHandler *handler, void *data)');
  const ioHandler = koffi.register(() => {
    ioFailed = true;
  }, koffi.pointer(XIOErrorExitHandler));
  // O tratador padrao de E/S chama exit(); um proprio que apenas retorna faz o Xlib seguir para o "exit handler"
  const XIOErrorHandler = koffi.proto('int XIOErrorHandler(void *display)');
  const XSetIOErrorHandler = x11.func('void *XSetIOErrorHandler(XIOErrorHandler *handler)');
  XSetIOErrorHandler(koffi.register(() => 0, koffi.pointer(XIOErrorHandler)));
  ioGuard = (display) => XSetIOErrorExitHandler(display, ioHandler, null) || true;
} catch {
  ioGuard = false; // Xlib antigo: sobra a checagem do socket antes de cada consulta
}

// O DZ pode nao estar no servidor X do app: com o gamescope (ex.: "gamescope -f -- %command%") o jogo roda no XWayland
// proprio dele (:2, :3...), sem _NET_CLIENT_LIST. Por isso o app conecta em todos os servidores X que achar em
// /tmp/.X11-unix e o "hwnd" leva o numero do servidor: hwnd = servidor * 2^32 + id da janela X11.
const X11_SOCKETS = '/tmp/.X11-unix';
const ID_SPACE = 2 ** 32;
const RETRY_MS = 5000;
// Janelas auxiliares que o Wine cria para cada programa; no Windows nao aparecem (sao invisiveis), aqui sim
const WINE_HELPER_TITLE = /^(Default IME|MSCTFIME UI)$/;

const servers = new Map(); // numero -> { display, root, number } ou { failedAt }
let primary; // servidor do app (variavel DISPLAY)
const atoms = {};

function displayNumber() {
  const match = /^[^:]*:(\d+)/.exec(process.env.DISPLAY || '');
  return match ? Number(match[1]) : 0;
}

function openServer(number) {
  let display = null;
  try {
    display = XOpenDisplay(`:${number}`) || null;
  } catch {
    display = null;
  }
  if (!display) return { failedAt: Date.now() };
  if (ioGuard) ioGuard(display);
  return { display, root: Number(XDefaultRootWindow(display)), number };
}

/** Servidor X pelo numero (conecta na primeira vez); null se nao respondeu */
function server(number) {
  let entry = servers.get(number);
  if (entry?.failedAt && Date.now() - entry.failedAt < RETRY_MS) return null;
  if (!entry || entry.failedAt) servers.set(number, (entry = openServer(number)));
  return entry.display ? entry : null;
}

/** Esquece o servidor cujo socket sumiu (ex.: gamescope fechado): consultar uma conexao morta derruba o processo */
function dropIfGone(number) {
  if (!fs.existsSync(`${X11_SOCKETS}/X${number}`)) {
    servers.delete(number);
    return true;
  }
  return false;
}

function connect() {
  if (primary === undefined) primary = displayNumber();
  return server(primary);
}

/**
 * Depois de um erro fatal de E/S do X, esquece as conexoes mortas (sem fechar: o Xlib ja as abandonou). Se nenhum socket
 * sumiu (o servidor reabriu com o mesmo numero), esquece todas as secundarias para reconectar.
 */
function reapDead() {
  if (!ioFailed) return false;
  ioFailed = false;
  const gone = [...servers.keys()].filter((number) => dropIfGone(number));
  if (!gone.length) for (const number of [...servers.keys()]) if (number !== primary) servers.delete(number);
  grabs = grabs.filter((g) => servers.get(g.srv.number) === g.srv);
  return true;
}

/** Servidores X disponiveis agora: o do app primeiro, depois os outros sockets (gamescope etc.) */
function liveServers() {
  reapDead();
  const first = connect();
  const list = first ? [first] : [];
  let names = [];
  try {
    names = fs.readdirSync(X11_SOCKETS);
  } catch {
    // sem /tmp/.X11-unix
  }
  for (const name of names) {
    const match = /^X(\d+)$/.exec(name);
    if (!match || Number(match[1]) === primary) continue;
    const other = server(Number(match[1]));
    if (other) list.push(other);
  }
  for (const number of [...servers.keys()]) {
    if (number !== primary && !names.includes(`X${number}`)) dropIfGone(number);
  }
  return list;
}

/** hwnd -> { srv, window } (srv null se o servidor nao existe mais) */
function resolve(hwnd) {
  const number = Math.floor(hwnd / ID_SPACE);
  if (number !== primary && dropIfGone(number)) return { srv: null, window: 0 };
  return { srv: server(number), window: hwnd % ID_SPACE };
}

const makeHwnd = (srv, window) => srv.number * ID_SPACE + window;

function atom(srv, name) {
  const key = `${srv.number}:${name}`;
  return (atoms[key] ??= Number(XInternAtom(srv.display, name, 0)));
}

/** Copia `length` bytes de memoria nativa. koffi.view derrubaria o Electron (memoria externa nao e permitida), por isso decode. */
function copyBytes(pointer, length) {
  return length > 0 ? Buffer.from(koffi.decode(pointer, koffi.array('uint8', length))) : Buffer.alloc(0);
}

const ANY_PROPERTY_TYPE = 0;
const XA_CARDINAL = 6;
const XA_WINDOW = 33;
const XA_STRING = 31;
const X_SUCCESS = 0;

/** Propriedade de uma janela: { format, count, data: Buffer } ou null (nao existe ou a janela sumiu) */
function property(srv, window, name, type = ANY_PROPERTY_TYPE, maxLongs = 4096) {
  const actualType = [0];
  const format = [0];
  const count = [0];
  const after = [0];
  const data = [null];
  const status = XGetWindowProperty(srv.display, window, atom(srv, name), 0, maxLongs, 0, type, actualType, format, count, after, data);
  if (status !== X_SUCCESS || !data[0]) return null;
  try {
    if (!actualType[0] || !count[0]) return null;
    // Formato 32 vem como array de "long" (8 bytes em 64 bits); 8 e texto
    const bytes = format[0] === 32 ? count[0] * 8 : format[0] === 16 ? count[0] * 2 : count[0];
    return { format: format[0], count: count[0], data: copyBytes(data[0], bytes) };
  } finally {
    XFree(data[0]);
  }
}

/** Valores inteiros (CARDINAL, WINDOW, ATOM) de uma propriedade de formato 32 */
function longs(srv, window, name, type) {
  const p = property(srv, window, name, type);
  if (!p || p.format !== 32) return [];
  const list = [];
  for (let i = 0; i < p.count; i++) list.push(Number(p.data.readBigUInt64LE(i * 8)));
  return list;
}

function windowTitle(srv, window) {
  const utf8 = property(srv, window, '_NET_WM_NAME', atom(srv, 'UTF8_STRING'));
  if (utf8) return utf8.data.toString('utf8');
  const legacy = property(srv, window, 'WM_NAME', XA_STRING);
  return legacy ? legacy.data.toString('latin1') : '';
}

/** Classe da janela (WM_CLASS: "instancia\0Classe\0"); o Wine usa o nome do .exe */
function windowClass(srv, window) {
  const p = property(srv, window, 'WM_CLASS', XA_STRING);
  return p ? p.data.toString('latin1').split('\0').filter(Boolean) : [];
}

function windowPid(srv, window) {
  return longs(srv, window, '_NET_WM_PID', XA_CARDINAL)[0] || 0;
}

const baseName = (p) => p.split(/[\\/]/).pop();

/**
 * Nome do programa dono da janela. Programas do Windows rodando no Proton aparecem como "DayZ_x64.exe": o Wine grava
 * esse nome na linha de comando do processo (o caminho vem no estilo do Windows) e tambem na classe da janela.
 */
function processName(pid, wmClass = []) {
  try {
    const first = fs.readFileSync(`/proc/${pid}/cmdline`, 'latin1').split('\0')[0];
    const name = first && baseName(first);
    if (name && /\.exe$/i.test(name)) return name;
  } catch {
    // processo de outro usuario ou ja encerrado
  }
  const exeClass = wmClass.find((c) => /\.exe$/i.test(c));
  if (exeClass) return exeClass;
  try {
    return fs.readFileSync(`/proc/${pid}/comm`, 'latin1').trim() || '?';
  } catch {
    return wmClass[0] || '?';
  }
}

function isHidden(srv, window) {
  const state = longs(srv, window, '_NET_WM_STATE', 4 /* XA_ATOM */);
  return state.includes(atom(srv, '_NET_WM_STATE_SKIP_TASKBAR'));
}

/** Janelas de topo: a lista do gerenciador de janelas e, se ele nao fornece (gamescope), os filhos da raiz */
function topLevelWindows(srv) {
  const clients = longs(srv, srv.root, '_NET_CLIENT_LIST', XA_WINDOW);
  if (clients.length) return clients;
  const parent = [0];
  const rootOut = [0];
  const children = [null];
  const count = [0];
  if (!XQueryTree(srv.display, srv.root, rootOut, parent, children, count) || !children[0]) return [];
  try {
    const raw = copyBytes(children[0], count[0] * 8);
    return Array.from({ length: count[0] }, (_, i) => Number(raw.readBigUInt64LE(i * 8)));
  } finally {
    XFree(children[0]);
  }
}

/** Janelas visiveis com titulo: [{ hwnd, title, process, pid }], de todos os servidores X */
function listWindows() {
  const result = [];
  for (const srv of liveServers()) {
    for (const window of topLevelWindows(srv)) {
      try {
        const title = windowTitle(srv, window).trim();
        const pid = windowPid(srv, window);
        if (!title || !pid || WINE_HELPER_TITLE.test(title) || isHidden(srv, window)) continue;
        result.push({ hwnd: makeHwnd(srv, window), title, process: processName(pid, windowClass(srv, window)), pid });
      } catch {
        // janela sumiu no meio da enumeracao
      }
    }
  }
  return result;
}

function isWindow(hwnd) {
  if (!hwnd) return false;
  const { srv, window } = resolve(hwnd);
  if (!srv) return false;
  // Janela que nao existe mais responde com erro (BadWindow); a que existe sempre responde com sucesso
  const data = [null];
  const status = XGetWindowProperty(srv.display, window, atom(srv, '_NET_WM_PID'), 0, 1, 0, ANY_PROPERTY_TYPE, [0], [0], [0], [0], data);
  if (data[0]) XFree(data[0]);
  if (status !== X_SUCCESS) reapDead();
  return status === X_SUCCESS;
}

/**
 * Janela em foco: a "ativa" do gerenciador de janelas. Com um programa Wayland nativo em foco ela vale 0 (nenhuma
 * janela X11): isso e uma resposta, nao falta de informacao. So sem a propriedade usa o foco de teclado do X11. Como as
 * teclas saem por um teclado virtual global, um falso "em foco" mandaria Shift+W e cliques para outro programa.
 *
 * Jogo no gamescope: ele e uma janela Wayland do ponto de vista do sistema (a ativa do servidor do app vale 0) e
 * mantem o proprio foco interno. Vale como "em foco" quando a ativa do gamescope e o jogo e nenhuma janela X11 do
 * sistema tem o foco. Nao ha como saber se o gamescope tem o foco entre os apps Wayland, entao esse caso e aproximado.
 */
function isForeground(hwnd) {
  if (!hwnd) return false;
  const { srv, window } = resolve(hwnd);
  if (!srv) return false;
  const main = connect();
  if (srv !== main) {
    if (main) {
      const mainActive = longs(main, main.root, '_NET_ACTIVE_WINDOW', XA_WINDOW);
      if (mainActive[0]) return false;
    }
    return longs(srv, srv.root, '_NET_ACTIVE_WINDOW', XA_WINDOW)[0] === window;
  }
  const active = longs(srv, srv.root, '_NET_ACTIVE_WINDOW', XA_WINDOW);
  if (active.length) return active[0] === window;
  const focus = [0];
  XGetInputFocus(srv.display, focus, [0]);
  return Number(focus[0]) === window;
}

// --- Atalhos no servidor X do jogo ---------------------------------------------

// Com o jogo no gamescope, o foco do sistema e uma janela Wayland: o servidor X do app (onde o Electron registra os
// atalhos globais) nao recebe nenhuma tecla. O gamescope repassa o teclado ao servidor X dele, entao o atalho e
// registrado la, na raiz, e as teclas chegam mesmo com o jogo em foco.
const SHIFT_MASK = 1;
const LOCK_MASK = 2; // Caps Lock
const MOD2_MASK = 16; // Num Lock
const MODIFIER_MASKS = { Shift: SHIFT_MASK, Control: 4, Alt: 8 };
const KEY_PRESS = 2;
const KEY_RELEASE = 3;
const RELEASE_SETTLE_MS = 80; // a repeticao automatica manda soltar+apertar juntos; so e soltar de verdade se nada vier em seguida
const STALE_HELD_MS = 3000;
const SHORTCUT_POLL_MS = 30;
const KEYSYMS = {
  Up: 'Up', Down: 'Down', Left: 'Left', Right: 'Right', Space: 'space', Tab: 'Tab', Backspace: 'BackSpace',
  Delete: 'Delete', Insert: 'Insert', Home: 'Home', End: 'End', PageUp: 'Prior', PageDown: 'Next',
  numadd: 'KP_Add', numsub: 'KP_Subtract', nummult: 'KP_Multiply', numdec: 'KP_Decimal',
};

/** Atalho do Electron ("Shift+F7") -> { keysym, mask } */
function parseAccelerator(accelerator) {
  const parts = accelerator.split('+');
  const key = parts.pop();
  const mask = parts.reduce((m, name) => m | (MODIFIER_MASKS[name] || 0), 0);
  let keysym = KEYSYMS[key];
  if (!keysym) keysym = /^num\d$/.test(key) ? `KP_${key.slice(3)}` : /^[A-Z]$/.test(key) ? key.toLowerCase() : key;
  return { keysym, mask };
}

let grabs = []; // { srv, keycode, mask, callback }
const held = new Map(); // keycode -> { down, at }: estado das teclas dos atalhos
let grabTimer = null;

function shortcutPump() {
  for (const srv of new Set(grabs.map((g) => g.srv))) {
    if (dropIfGone(srv.number)) {
      grabs = grabs.filter((g) => g.srv !== srv);
      continue;
    }
    const event = Buffer.alloc(192); // XEvent
    // Cada rodada le so o que ja chegou: nunca bloqueia o processo principal
    for (let n = 0; n < 32 && !ioFailed && XPending(srv.display) > 0; n++) {
      XNextEvent(srv.display, event);
      const type = event.readInt32LE(0);
      if (type === KEY_RELEASE) {
        held.set(event.readUInt32LE(84), { down: false, at: Date.now() });
        continue;
      }
      if (type !== KEY_PRESS) continue;
      held.set(event.readUInt32LE(84), { down: true, at: Date.now() });
      const state = event.readUInt32LE(80) & ~(LOCK_MASK | MOD2_MASK);
      const keycode = event.readUInt32LE(84);
      for (const g of grabs) if (g.srv === srv && g.keycode === keycode && g.mask === state) g.callback();
    }
  }
  reapDead();
  if (!grabs.length) {
    clearInterval(grabTimer);
    grabTimer = null;
  }
}

/**
 * True enquanto uma tecla de atalho esta apertada (ou acabou de ser solta). Enquanto ela esta apertada o X entrega o
 * teclado so ao app: Shift/W apertados ou soltos nesse intervalo nao chegam ao jogo. Quem envia teclas deve esperar.
 */
function shortcutBusy() {
  const now = Date.now();
  for (const { down, at } of held.values()) {
    if (down ? now - at < STALE_HELD_MS : now - at < RELEASE_SETTLE_MS) return true;
  }
  return false;
}

/** Solta os atalhos registrados por grabShortcuts */
function releaseShortcuts() {
  for (const g of grabs) {
    if (dropIfGone(g.srv.number)) continue;
    for (const extra of [0, LOCK_MASK, MOD2_MASK, LOCK_MASK | MOD2_MASK]) XUngrabKey(g.srv.display, g.keycode, g.mask | extra, g.srv.root);
    XFlush(g.srv.display);
  }
  grabs = [];
  clearInterval(grabTimer);
  grabTimer = null;
}

/**
 * Registra atalhos [{ accelerator, callback }] no servidor X do jogo. Devolve false quando o jogo esta no mesmo servidor
 * do app (ai o globalShortcut do Electron basta) ou nao ha como registrar.
 */
function grabShortcuts(hwnd, list) {
  releaseShortcuts();
  const { srv } = resolve(hwnd);
  if (!srv || srv === connect()) return false;
  for (const { accelerator, callback } of list) {
    const { keysym, mask } = parseAccelerator(accelerator);
    const code = XStringToKeysym(keysym);
    const keycode = code ? Number(XKeysymToKeycode(srv.display, code)) : 0;
    if (!keycode) continue;
    // Caps Lock e Num Lock mudam o estado das teclas: registra todas as combinacoes
    for (const extra of [0, LOCK_MASK, MOD2_MASK, LOCK_MASK | MOD2_MASK]) {
      XGrabKey(srv.display, keycode, mask | extra, srv.root, 1, 1, 1);
    }
    grabs.push({ srv, keycode, mask, callback });
  }
  XSync(srv.display, 0);
  if (grabs.length && !grabTimer) grabTimer = setInterval(shortcutPump, SHORTCUT_POLL_MS);
  return true;
}

// --- Teclas e cliques -------------------------------------------------------

// Plano B (XTest): so alcanca janelas X11, mas o DZ no Proton e uma. Codigo de tecla do X11 = codigo do Linux + 8
const xtest = (() => {
  try {
    const lib = koffi.load('libXtst.so.6');
    return {
      key: lib.func('int XTestFakeKeyEvent(void *display, unsigned int keycode, int press, unsigned long delay)'),
      button: lib.func('int XTestFakeButtonEvent(void *display, unsigned int button, int press, unsigned long delay)'),
    };
  } catch {
    return null;
  }
})();
const X_BUTTON = { leftDown: [1, 1], leftUp: [1, 0], rightDown: [3, 1], rightUp: [3, 0] };
let warned = false;

function viaXTest(fn) {
  const main = connect();
  if (!xtest || !main) return false;
  fn(main.display);
  XFlush(main.display);
  return true;
}

function noInput() {
  if (!warned) {
    warned = true;
    console.warn('[linux] sem /dev/uinput e sem XTest: teclas e cliques nao serao enviados.', input.error()?.message ?? '');
  }
  return false;
}

// Jogo no gamescope (servidor X diferente do app): as teclas e cliques vao por XTest NO SERVIDOR X DO GAMESCOPE, nunca
// pelo uinput nem pelo X do sistema. Ali dentro o DZ e o alvo do teclado mesmo com o gamescope sem foco no desktop,
// entao funciona com o jogo em segundo plano e nada cai em outra janela. So XTest: o Wine ignora XSendEvent.
// A conexao do servidor e reaproveitada (a mesma de consultar janelas), nada e aberto por tecla.
const warmed = new WeakSet(); // conexoes que ja enviaram o primeiro evento
const xtestHeld = new Map(); // "servidor:k<tecla>" ou "servidor:b<botao>" -> { number, kind, code }: o que ainda esta apertado

/** True se o alvo roda em outro servidor X que o do app (gamescope) e da para enviar por XTest */
function backgroundCapable(hwnd) {
  if (!xtest || !hwnd) return false;
  if (primary === undefined) primary = displayNumber();
  return Math.floor(hwnd / ID_SPACE) !== primary;
}

/** Envia por XTest ao servidor do alvo. 0 se o servidor sumiu (nada e enviado a outro lugar) */
function sendXTest(hwnd, kind, code, press) {
  const { srv } = resolve(hwnd);
  if (!srv || srv === connect() || !srv.display) return 0;
  const id = `${srv.number}:${kind}${code}`;
  // O primeiro evento XTest de uma conexao nova se perde (visto no Xwayland): um "soltar" inofensivo abre o caminho
  if (!warmed.has(srv)) {
    warmed.add(srv);
    if (kind === 'k') xtest.key(srv.display, code, 0, 0);
    else xtest.button(srv.display, code, 0, 0);
    XSync(srv.display, 0);
  }
  if (kind === 'k') xtest.key(srv.display, code, press ? 1 : 0, 0);
  else xtest.button(srv.display, code, press ? 1 : 0, 0);
  XFlush(srv.display);
  if (reapDead()) {
    xtestHeld.delete(id);
    return 0;
  }
  if (press) xtestHeld.set(id, { number: srv.number, kind, code });
  else xtestHeld.delete(id);
  return 1;
}

/** Solta tudo o que o XTest deixou apertado (ao fechar o app); o servidor que sumiu ja soltou sozinho */
function releaseHeld() {
  for (const [id, { number, kind, code }] of [...xtestHeld]) {
    xtestHeld.delete(id);
    try {
      if (dropIfGone(number)) continue;
      const srv = server(number);
      if (!srv || srv === connect()) continue;
      if (kind === 'k') xtest.key(srv.display, code, 0, 0);
      else xtest.button(srv.display, code, 0, 0);
      XFlush(srv.display);
    } catch {
      // melhor esforco
    }
  }
}

/** hwnd (opcional): janela do jogo; no gamescope as teclas vao ao servidor X dele por XTest, nos demais pelo uinput */
function sendKey(name, down, hwnd) {
  if (hwnd !== undefined && backgroundCapable(hwnd)) return sendXTest(hwnd, 'k', input.KEY[name] + 8, down);
  if (input.key(name, down)) return 1;
  const sent = viaXTest((display) => xtest.key(display, input.KEY[name] + 8, down ? 1 : 0, 0));
  return sent || noInput() ? 1 : 0;
}

const keyDown = (name, hwnd) => sendKey(name, true, hwnd);
const keyUp = (name, hwnd) => sendKey(name, false, hwnd);

function mouse(flag, hwnd) {
  const [button, press] = X_BUTTON[flag];
  if (hwnd !== undefined && backgroundCapable(hwnd)) return sendXTest(hwnd, 'b', button, press);
  if (input.mouse(flag)) return 1;
  const sent = viaXTest((display) => xtest.button(display, button, press, 0));
  return sent || noInput() ? 1 : 0;
}

/** O Windows impoe altura minima as janelas sem moldura; no Linux nao ha o que ajustar */
function makePopup() {}

function windowText(hwnd) {
  const { srv, window } = resolve(hwnd);
  return srv ? windowTitle(srv, window) : '';
}

/** Versao do arquivo (a.b.c.d) gravada no .exe, ou null */
function fileVersion(file) {
  return peFileVersion(file);
}

/**
 * Cria o teclado e o mouse virtuais ao abrir o app. O sistema leva um instante para reconhecer um dispositivo novo e
 * descarta o que ele recebe antes disso: criar so na primeira tecla perderia o primeiro Auto Run.
 */
function init() {
  input.init();
}

/** Libera os dispositivos virtuais ao fechar o app */
function shutdown() {
  releaseHeld();
  input.close();
}

module.exports = {
  listWindows,
  isWindow,
  isForeground,
  backgroundCapable,
  keyDown,
  keyUp,
  mouse,
  grabShortcuts,
  releaseShortcuts,
  shortcutBusy,
  windowText,
  fileVersion,
  makePopup,
  init,
  shutdown,
  // exportados para teste
  processName,
};
