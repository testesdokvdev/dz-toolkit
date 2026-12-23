'use strict';
// Estado e logica de todas as ferramentas. A interface so recebe snapshots do
// estado (evento 'state') e chama os metodos publicos via IPC.

const { EventEmitter } = require('events');
const dns = require('dns').promises;
const { globalShortcut, screen } = require('electron');
const native = require('./native');
const a2s = require('./a2s');
const gameVersion = require('./gameversion');
const { RestartWatcher } = require('./restart');

// Atalho no formato do Electron: modificadores opcionais + uma tecla (ex.: "F7", "Control+Shift+F6")
const ACCELERATOR_RE =
  /^(?:(?:Control|Alt|Shift)\+){0,3}(?:[A-Z0-9]|F(?:[1-9]|1\d|2[0-4])|num[0-9]|numadd|numsub|nummult|numdec|Up|Down|Left|Right|Space|Tab|Backspace|Delete|Insert|Home|End|PageUp|PageDown)$/;
// Teclas simples (letras, numeros, setas, Espaco, Tab) costumam ter funcao no DZ. F5-F12, o teclado
// numerico e combinacoes com Ctrl ou Alt em geral ficam livres.
const isRiskyKey = (accelerator) => {
  const parts = accelerator.split('+');
  const key = parts.pop();
  if (parts.includes('Control') || parts.includes('Alt')) return false;
  return /^[A-Z0-9]$/.test(key) || ['Space', 'Tab', 'Backspace', 'Up', 'Down', 'Left', 'Right'].includes(key);
};
// Com o Auto Run o Shift fica preso; para o app "Z" e "Shift+Z" sao a mesma tecla
const keyId = (accelerator) => accelerator.split('+').filter((p) => p !== 'Shift').sort().join('+');
const SHORTCUT_REPEAT_MS = 250; // segurar a tecla repete o atalho; ignora o que vier em seguida
const SERVER_OK_NEEDED = 15; // respostas normais seguidas (1 por segundo) p/ considerar o servidor online de vez
const SERVER_DOWN_NEEDED = 3; // consultas sem resposta seguidas p/ considerar que o servidor saiu do ar
const SERVER_STARTING_MAX_MS = 60 * 1000; // quanto tempo esperar a hora do jogo aparecer nas tags
const OVERLAY_CORNERS = ['tl', 'tr', 'bl', 'br'];
const OVERLAY_OFFSET_LIMIT = 4000; // px; cobre ate monitores 4K
const STATUS_EVERY_MS = 60 * 1000; // intervalo do acompanhamento de status do servidor
const STATUS_FAST_MS = 10 * 1000; // com o relogio na tela ligado, a hora precisa estar fresca
// Move Auto: ordem das teclas, quanto cada uma fica apertada e a pausa depois de soltar
const MOVE_SEQUENCE = ['w', 'w', 's', 's'];
const MOVE_PRESS_MS = 500;
const MOVE_PAUSE_MS = 1000;
const MOVE_CYCLE_PAUSE_MS = 60000; // pausa depois do ultimo S, antes de repetir
const TOOLS = ['autorun', 'clicker', 'move'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Toolkit extends EventEmitter {
  constructor(settings, i18n) {
    super();
    this.settings = settings;
    this.i18n = i18n;
    const s = settings.data;

    this.target = null; // { hwnd, title, process }
    this.recording = null; // ferramenta esperando a proxima tecla
    this._registered = []; // atalhos globais ativos agora
    this._lastShortcutAt = 0;

    this.autorun = { armed: false, active: false, keysHeld: false, heldVia: undefined };
    this.clicker = { armed: false, active: false, holding: false, heldVia: undefined };
    this.move = { armed: false, active: false, key: null, heldVia: undefined, run: 0 };
    // Linux com o jogo no gamescope: as teclas vao por XTest ao servidor X dele e valem com o jogo em segundo plano
    this._bg = false;
    this.server = {
      monitoring: false,
      phase: 'idle', // idle | checking | offline | confirming | online
      attempt: 0,
      okStreak: 0,
      queryPort: null,
      info: null,
      run: 0,
    };
    // Acompanhamento de status: consulta o servidor a cada minuto, sem avisar nada
    this.status = {
      tracking: false,
      phase: 'idle', // idle | checking | online | offline
      info: null,
      ping: null,
      queryPort: null,
      updatedAt: null,
      client: null, // { version, relation } do DZ instalado no PC; relation: same | client-old | server-old
      run: 0,
    };

    this.hotkeys = s.hotkeys;
    // Atalhos de versoes antigas (codigo de tecla, ferramentas removidas) voltam ao padrao ou somem
    for (const feature of Object.keys(this.hotkeys)) {
      const key = this.hotkeys[feature];
      if (!(feature in settings.defaults.hotkeys)) delete this.hotkeys[feature];
      else if (key && !ACCELERATOR_RE.test(key.accelerator || '')) this.hotkeys[feature] = settings.defaults.hotkeys[feature];
    }
    // Duas ferramentas na mesma tecla: so a primeira valeria, a outra ficaria muda
    const kept = [];
    for (const feature of Object.keys(this.hotkeys)) {
      let key = this.hotkeys[feature];
      const taken = (k) => kept.some((id) => id === keyId(k.accelerator));
      if (key && taken(key)) {
        const fallback = settings.defaults.hotkeys[feature];
        key = fallback && !taken(fallback) ? fallback : null;
        this.hotkeys[feature] = key;
      }
      if (key) kept.push(keyId(key.accelerator));
    }

    native.init?.(); // Linux: teclado e mouse virtuais prontos antes do primeiro uso
    this._autorunTimer = setInterval(() => this._autorunTick(), 50);
    this._watchTimer = setInterval(() => this._watchTarget(), 200);
    this._lastFocused = false;
    this._nextSearch = 0;
    this._clickerLoop();
    this._moveLoop();
  }

  /**
   * Acompanha a janela do jogo: quando ela fecha, solta o alvo; enquanto nao ha
   * alvo, procura o DZ a cada 2 s (pega sozinho quando o jogo abre ou reabre).
   * Tambem atualiza a interface quando o DZ ganha/perde o foco.
   */
  _watchTarget() {
    if (this.target && !native.isWindow(this.target.hwnd)) {
      this.target = null;
      this._nextSearch = 0;
      // Jogo fechado no modo segundo plano: para tudo e solta as teclas (nao ha foco que o traga de volta)
      if (this._bg) {
        this.autorun.active = false;
        this.clicker.active = false;
        this.move.active = false;
        this._releaseKeys();
        this._releaseMouse();
        this._releaseMoveKey();
      }
      this._bg = false;
      this._syncShortcuts();
      this.changed();
    }
    const background = !!this.target && !!native.backgroundCapable?.(this.target.hwnd);
    if (background !== this._bg) {
      this._bg = background;
      this.changed();
    }
    if (!this.target && Date.now() >= this._nextSearch) {
      this._nextSearch = Date.now() + 2000;
      this.autoSelectTarget();
    }
    const focused = this.targetFocused();
    if (focused !== this._lastFocused) {
      this._lastFocused = focused;
      this._syncShortcuts();
      this.changed();
    }
  }

  // ------------------------------------------------------------------
  // Estado para a interface
  // ------------------------------------------------------------------

  snapshot() {
    const s = this.settings.data;
    return {
      target: this.target,
      targetFocused: this.target ? native.isForeground(this.target.hwnd) : false,
      background: this._bg,
      platform: process.platform,
      recording: this.recording,
      hotkeys: Object.fromEntries(Object.entries(this.hotkeys)
        .map(([f, k]) => [f, k && { ...k, risky: isRiskyKey(k.accelerator) }])),
      autorun: { armed: this.autorun.armed, active: this.autorun.active },
      clicker: { armed: this.clicker.armed, active: this.clicker.active },
      move: { armed: this.move.armed, active: this.move.active },
      server: {
        monitoring: this.server.monitoring,
        phase: this.server.phase,
        attempt: this.server.attempt,
        okStreak: this.server.okStreak,
        okNeeded: SERVER_OK_NEEDED,
        foundPort: this.server.queryPort,
        info: this.server.info,
        // { key, params } do texto de erro; a interface traduz no idioma atual
        error: this.server.error || null,
        ...s.server,
      },
      status: {
        tracking: this.status.tracking,
        phase: this.status.phase,
        info: this.status.info,
        ping: this.status.ping,
        foundPort: this.status.queryPort,
        updatedAt: this.status.updatedAt,
        client: this.status.client,
      },
      overlay: {
        ...s.overlay,
        displays: screen.getAllDisplays().map((d) => ({
          id: d.id, width: d.bounds.width, height: d.bounds.height,
          primary: d.id === screen.getPrimaryDisplay().id,
        })),
      },
    };
  }

  changed() {
    this.emit('state', this.snapshot());
  }

  /** extra: { detail, duration } do aviso flutuante */
  notify(message, kind = 'info', extra = {}) {
    this.emit('notify', { message, kind, ...extra });
  }

  // ------------------------------------------------------------------
  // Janela alvo
  // ------------------------------------------------------------------

  /** Janelas que podem ser alvo (as do proprio Toolkit ficam de fora) */
  listWindows() {
    return native.listWindows().filter((w) => w.pid !== process.pid);
  }

  /**
   * Seleciona a janela do DZ sozinho se ainda nao houver alvo valido.
   * Procura o executavel do jogo (nao o launcher, que tambem comeca com "DZ").
   */
  autoSelectTarget() {
    if (this.target && native.isWindow(this.target.hwnd)) return this.target;
    const windows = this.listWindows();
    const game =
      windows.find((w) => /^dayz_x64\.exe$/i.test(w.process)) ||
      windows.find((w) => /^dayz$/i.test(w.title));
    if (game || this.target) {
      this.target = game || null;
      this.changed();
    }
    return this.target;
  }

  setTarget(hwnd) {
    const found = this.listWindows().find((w) => w.hwnd === hwnd);
    this.target = found || null;
    this.changed();
  }

  targetFocused() {
    return !!this.target && native.isForeground(this.target.hwnd);
  }

  /**
   * Por onde enviar teclas e cliques agora: { hwnd } com o jogo no gamescope (XTest no X dele, sem exigir foco) ou
   * { hwnd: undefined } com o jogo em foco (teclado virtual do sistema). null = nao enviar. Fora do gamescope o foco
   * continua obrigatorio, para nunca digitar em outra janela.
   */
  _inputRoute() {
    if (!this.target) return null;
    if (this._bg) return { hwnd: this.target.hwnd };
    return this.targetFocused() ? { hwnd: undefined } : null;
  }

  // ------------------------------------------------------------------
  // Teclas de atalho
  //
  // Sao atalhos globais do Windows (RegisterHotKey), a forma indicada para isso:
  // o app nao escuta o teclado, so e avisado das teclas escolhidas. Ficam
  // registrados apenas com o DZ em foco e a chave da ferramenta ligada; nesse
  // periodo a tecla escolhida NAO chega ao jogo. Com a ferramenta desligada, ela
  // e toda do jogo. Por isso o usuario deve escolher teclas que o DZ nao usa.
  // ------------------------------------------------------------------

  _syncShortcuts() {
    for (const accelerator of this._registered) globalShortcut.unregister(accelerator);
    this._registered = [];
    native.releaseShortcuts?.();
    if (this.disposed || this.recording || !this.targetFocused()) return;

    const armed = Object.entries(this.hotkeys).filter(([feature, key]) => key && this[feature]?.armed);
    // O Auto Run segura o Shift. Com ele preso, apertar F7 chega ao sistema como
    // Shift+F7 e o atalho "F7" nao dispara (nao daria para desligar). Enquanto o
    // Shift esta preso, cada atalho tambem vale com Shift.
    const wanted = armed.map(([feature, key]) => [key.accelerator, feature]);
    if (this.autorun.keysHeld) {
      for (const [feature, key] of armed) {
        if (!key.accelerator.split('+').includes('Shift')) wanted.push([`Shift+${key.accelerator}`, feature]);
      }
    }

    // Linux com o jogo em outro servidor X (gamescope): o atalho e registrado la
    const list = wanted.map(([accelerator, feature]) => ({ accelerator, callback: () => this._onShortcut(feature) }));
    if (native.grabShortcuts?.(this.target.hwnd, list)) return;

    const register = (accelerator, feature) => {
      if (this._registered.includes(accelerator)) return true;
      let ok = false;
      try {
        ok = globalShortcut.register(accelerator, () => this._onShortcut(feature));
      } catch {
        // atalho invalido: tratado como indisponivel
      }
      if (ok) this._registered.push(accelerator);
      return ok;
    };

    for (const [accelerator, feature] of wanted) {
      const key = this.hotkeys[feature];
      if (!register(accelerator, feature) && accelerator === key.accelerator && !this._warned?.has(accelerator)) {
        (this._warned ??= new Set()).add(accelerator);
        this.notify(this.i18n.t('toast.keyInUse', { key: key.name }), 'danger');
      }
    }
  }

  _onShortcut(feature) {
    // Segurar a tecla repete o atalho: so vale o primeiro disparo
    const now = Date.now();
    const repeated = now - this._lastShortcutAt < SHORTCUT_REPEAT_MS;
    this._lastShortcutAt = now;
    if (!repeated) this._hotkeyPressed(feature);
  }

  recordHotkey(feature) {
    this.recording = feature;
    this._syncShortcuts();
    this.changed();
  }

  cancelRecording() {
    this.recording = null;
    this._syncShortcuts();
    this.changed();
  }

  /** Outra ferramenta que ja usa essa tecla (com ou sem Shift), ou null */
  _hotkeyOwner(accelerator, except) {
    return Object.keys(this.hotkeys).find((f) => f !== except && this.hotkeys[f]
      && keyId(this.hotkeys[f].accelerator) === keyId(accelerator)) || null;
  }

  /** Recebe o atalho capturado pela interface durante a gravacao */
  setHotkey(accelerator, name) {
    const feature = this.recording;
    if (!feature || !ACCELERATOR_RE.test(accelerator)) return;
    const owner = this._hotkeyOwner(accelerator, feature);
    if (owner) {
      // Continua gravando para a pessoa escolher outra tecla
      this.notify(this.i18n.t('toast.keyTaken', { key: name, feature: this.i18n.t(`nav.${owner}`) }), 'danger');
      return;
    }
    this.recording = null;
    this.hotkeys[feature] = { accelerator, name: String(name).slice(0, 40) };
    this._warned?.delete(accelerator);
    this.settings.save();
    this._syncShortcuts();
    this.changed();
    if (isRiskyKey(accelerator)) {
      this.notify(this.i18n.t('toast.keyRisky', { key: name }), 'info');
    }
  }

  _hotkeyPressed(feature) {
    // Atalhos so valem com o DZ em foco (evita disparar digitando em outro lugar); no gamescope o X do jogo so recebe
    // a tecla com ele em foco de qualquer jeito, e o foco que o app enxerga ali e aproximado
    if (!this._bg && !this.targetFocused()) return;
    if (!this.target) return;
    if (feature === 'autorun' && this.autorun.armed) this.setAutorunActive(!this.autorun.active);
    else if (feature === 'clicker' && this.clicker.armed) this.setClickerActive(!this.clicker.active);
    else if (feature === 'move' && this.move.armed) this.setMoveActive(!this.move.active);
  }

  // ------------------------------------------------------------------
  // Auto Run: segura Shift+W enquanto ativo e o DZ em foco
  // ------------------------------------------------------------------

  setAutorunArmed(armed) {
    this.autorun.armed = armed;
    if (!armed) this.autorun.active = false;
    this._syncShortcuts();
    this.changed();
  }

  setAutorunActive(active) {
    // Auto Run e Move Auto usam o W: ligar um desliga o outro
    if (active && this.move.active) this.setMoveActive(false);
    this.autorun.active = active;
    this.notify(this.i18n.t(active ? 'toast.autorun.on' : 'toast.autorun.off'), active ? 'success' : 'danger');
    this.changed();
  }

  _autorunTick() {
    // Linux/gamescope: com a tecla do atalho apertada o jogo nao recebe teclas; espera soltar
    if (native.shortcutBusy?.() && !this.disposed) return;
    // Parado e sem tecla presa: nada a fazer (o tick de 50 ms nao consulta o sistema)
    if (!this.autorun.active && !this.autorun.keysHeld) return;
    try {
      const route = this.autorun.active ? this._inputRoute() : null;
      if (route && !this.autorun.keysHeld) {
        try {
          if (native.keyDown('shift', route.hwnd) && native.keyDown('w', route.hwnd)) {
            this.autorun.keysHeld = true;
            this.autorun.heldVia = route.hwnd;
            this._syncShortcuts();
          } else {
            native.keyUp('w', route.hwnd);
            native.keyUp('shift', route.hwnd);
          }
        } catch (err) {
          native.keyUp('w', route.hwnd); // nunca deixar so o Shift preso
          native.keyUp('shift', route.hwnd);
          throw err;
        }
      } else if (!route && this.autorun.keysHeld) {
        this._releaseKeys();
        this._syncShortcuts();
      }
    } catch {
      // segue tentando no proximo tick
    }
  }

  /** Solta W e Shift pelo mesmo caminho por onde foram apertados; falhar num nao impede de soltar o outro */
  _releaseKeys() {
    if (!this.autorun.keysHeld) return;
    const via = this.autorun.heldVia;
    let failed = false;
    for (const key of ['w', 'shift']) {
      try {
        native.keyUp(key, via);
      } catch {
        failed = true;
      }
    }
    // uinput que falhou: tenta de novo no proximo tick. XTest: o servidor X sumiu e ja soltou tudo sozinho.
    if (!failed || via !== undefined) {
      this.autorun.keysHeld = false;
      this.autorun.heldVia = undefined;
    }
  }

  _releaseMouse() {
    if (!this.clicker.holding) return;
    const via = this.clicker.heldVia;
    try {
      native.mouse('rightUp', via);
    } catch {
      if (via === undefined) return; // uinput: tenta de novo
    }
    this.clicker.holding = false;
    this.clicker.heldVia = undefined;
  }

  /**
   * Liga, desliga ou alterna uma ferramenta sem depender do atalho de teclado: serve ao botao da interface e ao
   * comando externo (socket), que funcionam com o jogo fora de foco. Ligar so e aceito com o jogo no gamescope
   * (segundo plano); desligar vale sempre.
   */
  controlTool(feature, action) {
    if (!TOOLS.includes(feature)) return { ok: false, error: 'unknown-tool' };
    const tool = this[feature];
    const want = action === 'toggle' ? !tool.active : action === 'on' ? true : action === 'off' ? false : null;
    if (want === null) return { ok: false, error: 'unknown-action' };
    if (want && !this.target) return { ok: false, error: 'no-game' };
    if (want && !this._bg) return { ok: false, error: 'needs-gamescope' };
    if (want && !tool.armed) {
      tool.armed = true;
      this._syncShortcuts();
    }
    const setActive = { autorun: this.setAutorunActive, clicker: this.setClickerActive, move: this.setMoveActive }[feature];
    if (want !== tool.active) setActive.call(this, want);
    return { ok: true, active: tool.active };
  }

  /** Estado resumido para o comando externo */
  controlStatus() {
    return {
      ok: true,
      game: !!this.target,
      background: this._bg,
      autorun: { armed: this.autorun.armed, active: this.autorun.active },
      clicker: { armed: this.clicker.armed, active: this.clicker.active },
      move: { armed: this.move.armed, active: this.move.active },
    };
  }

  // ------------------------------------------------------------------
  // Cliques Automaticos: segura o botao direito e clica o esquerdo repetidamente
  // ------------------------------------------------------------------

  setClickerArmed(armed) {
    this.clicker.armed = armed;
    if (!armed) this.clicker.active = false;
    this._syncShortcuts();
    this.changed();
  }

  setClickerActive(active) {
    this.clicker.active = active;
    this.notify(this.i18n.t(active ? 'toast.clicker.on' : 'toast.clicker.off'), active ? 'success' : 'danger');
    this.changed();
  }

  async _clickerLoop() {
    while (!this.disposed) {
      try {
        const route = this.clicker.active ? this._inputRoute() : null;
        if (route) {
          if (!this.clicker.holding) {
            native.mouse('rightDown', route.hwnd);
            this.clicker.holding = true;
            this.clicker.heldVia = route.hwnd;
          }
          native.mouse('leftDown', route.hwnd);
          await sleep(50);
          native.mouse('leftUp', route.hwnd);
          await sleep(150);
          continue;
        }
        this._releaseMouse();
      } catch {
        // segue tentando
      }
      await sleep(50);
    }
  }

  // ------------------------------------------------------------------
  // Move Auto: dois toques no W e dois no S, repetindo enquanto ativo e o DZ em foco
  // ------------------------------------------------------------------

  setMoveArmed(armed) {
    this.move.armed = armed;
    if (!armed) {
      this.move.active = false;
      this._releaseMoveKey();
    }
    this._syncShortcuts();
    this.changed();
  }

  setMoveActive(active) {
    if (active && this.autorun.active) {
      this.setAutorunActive(false);
      this._releaseKeys(); // solta antes do primeiro toque; o tick do Auto Run chegaria depois
      this._syncShortcuts();
    }
    this.move.active = active;
    this.move.run++; // cada ligada recomeca a sequencia do primeiro W
    if (!active) this._releaseMoveKey();
    this.notify(this.i18n.t(active ? 'toast.move.on' : 'toast.move.off'), active ? 'success' : 'danger');
    this.changed();
  }

  async _moveLoop() {
    let step = 0;
    let run = 0;
    while (!this.disposed) {
      try {
        if (run !== this.move.run) {
          run = this.move.run;
          step = 0;
        }
        const route = this.move.active && !native.shortcutBusy?.() ? this._inputRoute() : null;
        if (route) {
          const key = MOVE_SEQUENCE[step % MOVE_SEQUENCE.length];
          native.keyDown(key, route.hwnd);
          this.move.key = key;
          this.move.heldVia = route.hwnd;
          const held = await this._moveWait(MOVE_PRESS_MS, run);
          this._releaseMoveKey();
          const last = step % MOVE_SEQUENCE.length === MOVE_SEQUENCE.length - 1;
          if (held && (await this._moveWait(last ? MOVE_CYCLE_PAUSE_MS : MOVE_PAUSE_MS, run))) {
            step++;
            continue;
          }
          step = 0; // interrompido: recomeca do primeiro W
        } else {
          step = 0;
          this._releaseMoveKey();
        }
      } catch {
        // segue tentando
      }
      await sleep(50);
    }
  }

  /** Espera ms; devolve false assim que o Move Auto desliga, reinicia ou o jogo perde o foco */
  async _moveWait(ms, run) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      await sleep(Math.min(25, Math.max(0, end - Date.now())));
      if (this.disposed || !this.move.active || this.move.run !== run || !this._inputRoute()) return false;
    }
    return true;
  }

  /** Solta a tecla do Move Auto pelo mesmo caminho por onde foi apertada */
  _releaseMoveKey() {
    if (!this.move.key) return;
    const via = this.move.heldVia;
    try {
      native.keyUp(this.move.key, via);
    } catch {
      if (via === undefined) return; // uinput: tenta de novo
    }
    this.move.key = null;
    this.move.heldVia = undefined;
  }

  // ------------------------------------------------------------------
  // Monitor de servidor
  // ------------------------------------------------------------------

  setServerConfig(cfg) {
    const s = this.settings.data.server;
    this.server.error = null; // o erro era do endereco anterior; so volta se a proxima tentativa falhar
    if (typeof cfg.host === 'string') s.host = cfg.host.trim();
    if ('port' in cfg) s.port = cfg.port;
    if ('queryPort' in cfg) s.queryPort = cfg.queryPort;
    if (Number.isFinite(cfg.volume)) s.volume = Math.min(100, Math.max(0, Math.round(cfg.volume)));
    this.settings.save();
    this.changed();
  }

  /** Relogio na tela: so aceita valores validos. Ao ligar, comeca a acompanhar o servidor (e de la que vem a hora). */
  setOverlayConfig(cfg) {
    const o = this.settings.data.overlay;
    const offset = (n) => Number.isFinite(n) && Math.abs(n) <= OVERLAY_OFFSET_LIMIT;
    if (typeof cfg.enabled === 'boolean') o.enabled = cfg.enabled;
    if (OVERLAY_CORNERS.includes(cfg.corner)) o.corner = cfg.corner;
    if (offset(cfg.x)) o.x = Math.round(cfg.x);
    if (offset(cfg.y)) o.y = Math.round(cfg.y);
    if ('display' in cfg) o.display = Number.isInteger(cfg.display) ? cfg.display : null;
    this.settings.save();
    this.changed();
    if (o.enabled) this.startStatusTracker();
  }

  /** { host, port, queryPort } validos, ou null (e o erro fica em server.error) */
  _serverConfig() {
    const { host, port, queryPort } = this.settings.data.server;
    const valid = (p) => Number.isInteger(p) && p > 0 && p < 65536;
    this.server.error = null;
    if (!host || !valid(port) || (queryPort != null && !valid(queryPort))) {
      this.server.error = { key: 'err.server.invalid' };
      this.changed();
      return null;
    }
    return { host, port, queryPort };
  }

  /** IPv4 do endereco, ou null (e o erro fica em server.error) */
  async _resolveServer(host) {
    try {
      return (await dns.lookup(host, { family: 4 })).address;
    } catch {
      this.server.error = { key: 'err.server.dns', params: { host } };
      return null;
    }
  }

  /** Guarda o que este servidor ja mostrou funcionando (aberto, com hora do jogo) e devolve o registro */
  _learn({ host, port }, info) {
    const all = this.settings.data.server.learned;
    const entry = (all[`${host}:${port}`] ??= { open: false, time: false });
    const before = JSON.stringify(entry);
    if (!info.locked) entry.open = true;
    if (info.time) entry.time = true;
    if (JSON.stringify(entry) !== before) this.settings.save();
    return entry;
  }

  async startServerMonitor() {
    if (this.server.monitoring) return;
    const cfg = this._serverConfig();
    if (!cfg) return;
    const { host, port, queryPort } = cfg;

    const run = ++this.server.run;
    Object.assign(this.server, {
      monitoring: true, phase: 'checking', attempt: 0, okStreak: 0, queryPort: null, info: null,
    });
    this.changed();

    const ip = await this._resolveServer(host);
    if (this.server.run !== run) return;
    if (!ip) {
      this.server.monitoring = false;
      this.server.phase = 'idle';
      this.changed();
      return;
    }

    const ports = a2s.candidatePorts(port, queryPort);
    const watcher = new RestartWatcher({
      confirmNeeded: SERVER_OK_NEEDED, downNeeded: SERVER_DOWN_NEEDED, startingMaxMs: SERVER_STARTING_MAX_MS,
    });
    let known = null;
    while (this.server.run === run && !this.disposed) {
      const started = Date.now();
      this.server.attempt++;
      // Porta de consulta informada a mao: confia nela sem conferir a porta do jogo
      const result = await a2s.queryServer(ip, known ? [known] : ports, { gamePort: queryPort ? null : port });
      if (this.server.run !== run) return;

      let info = null;
      if (result) {
        known = result.port;
        info = result.info;
        this.server.queryPort = result.port;
        this.server.info = info;
      } else {
        known = null; // se o servidor voltar, procura a porta de novo
      }
      const done = watcher.feed(info, info ? this._learn(cfg, info) : null);
      this.server.phase = watcher.phase;
      this.server.okStreak = watcher.okStreak;
      if (done) {
        this.server.monitoring = false;
        this.changed();
        this.emit('server-online', this.server.info);
        return;
      }
      this.changed();
      await sleep(Math.max(0, 1000 - (Date.now() - started)));
    }
  }

  stopServerMonitor() {
    this.server.run++;
    this.server.monitoring = false;
    this.server.phase = 'idle';
    this.changed();
  }

  // ------------------------------------------------------------------
  // Status do servidor: consulta a cada minuto (hora do jogo, fila, jogadores, versao, ping)
  // ------------------------------------------------------------------

  async startStatusTracker() {
    if (this.status.tracking) return;
    const cfg = this._serverConfig();
    if (!cfg) return;

    const run = ++this.status.run;
    Object.assign(this.status, {
      tracking: true, phase: 'checking', info: null, ping: null, queryPort: null, updatedAt: null, client: null,
    });
    gameVersion.forget();
    this.changed();

    const ip = await this._resolveServer(cfg.host);
    if (this.status.run !== run) return;
    if (!ip) {
      Object.assign(this.status, { tracking: false, phase: 'idle' });
      this.changed();
      return;
    }

    const ports = a2s.candidatePorts(cfg.port, cfg.queryPort);
    let known = null;
    while (this.status.run === run && !this.disposed) {
      const started = Date.now();
      const result = await a2s.queryServer(ip, known ? [known] : ports, {
        gamePort: cfg.queryPort ? null : cfg.port,
        timeoutMs: 3000,
      });
      if (this.status.run !== run) return;

      if (result) {
        known = result.port;
        this._learn(cfg, result.info);
        const version = await gameVersion.clientVersion();
        if (this.status.run !== run) return;
        Object.assign(this.status, {
          phase: 'online', info: result.info, ping: result.ping, queryPort: result.port, updatedAt: Date.now(),
          client: version && { version, relation: gameVersion.compareVersions(version, result.info.version) },
        });
      } else {
        known = null; // se o servidor voltar, procura a porta de novo
        Object.assign(this.status, { phase: 'offline', info: null, ping: null, updatedAt: Date.now() });
      }
      this.changed();
      // Espera o intervalo atual; confere de meio em meio segundo porque ele muda quando se liga o relogio
      while (this.status.run === run && !this.disposed && Date.now() - started < this._statusEvery()) await sleep(500);
    }
  }

  /** De quanto em quanto tempo consultar: mais rapido quando o relogio na tela depende da hora */
  _statusEvery() {
    const s = this.settings.data;
    return s.overlay.enabled ? STATUS_FAST_MS : STATUS_EVERY_MS;
  }

  stopStatusTracker() {
    this.status.run++;
    Object.assign(this.status, { tracking: false, phase: 'idle', info: null, ping: null, updatedAt: null, client: null });
    this.changed();
  }

  // ------------------------------------------------------------------
  // Encerramento: nunca deixar tecla ou botao do mouse preso
  // ------------------------------------------------------------------

  dispose() {
    this.disposed = true;
    this.autorun.active = false;
    this.clicker.active = false;
    this.move.active = false;
    this.server.run++;
    this.status.run++;
    clearInterval(this._autorunTimer);
    clearInterval(this._watchTimer);
    try {
      this._releaseKeys();
    } catch {
      // melhor esforco
    }
    try {
      this._releaseMouse();
    } catch {
      // melhor esforco
    }
    try {
      this._releaseMoveKey();
    } catch {
      // melhor esforco
    }
    this._syncShortcuts();
    this.settings.flush();
  }
}

module.exports = { Toolkit };
