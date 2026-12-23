'use strict';
// Comando externo do Linux: um socket Unix local que liga, desliga ou alterna o Auto Run e os Cliques Automaticos sem
// o atalho de teclado. Serve a um atalho personalizado do desktop (COSMIC etc.) e funciona com o jogo fora de foco no
// modo gamescope. Uma linha por comando ("autorun toggle", "clicker off", "status"), uma linha JSON de resposta.
//   echo "autorun toggle" | socat - UNIX-CONNECT:$XDG_RUNTIME_DIR/dz-toolkit.sock

const fs = require('fs');
const net = require('net');
const path = require('path');

const MAX_LINE = 128;
const IDLE_MS = 2000;

function socketPath() {
  const dir = process.env.XDG_RUNTIME_DIR;
  return dir ? path.join(dir, 'dz-toolkit.sock') : `/tmp/dz-toolkit-${process.getuid()}.sock`;
}

/** "autorun toggle" -> resposta do Toolkit */
function run(toolkit, line) {
  const [what, action] = line.trim().toLowerCase().split(/\s+/);
  if (what === 'status') return toolkit.controlStatus();
  return toolkit.controlTool(what, action);
}

class Control {
  constructor(toolkit) {
    this.toolkit = toolkit;
    this.path = socketPath();
    this.server = null;
  }

  start() {
    this._removeStale();
    this.server = net.createServer((conn) => {
      let buf = '';
      conn.setTimeout(IDLE_MS, () => conn.destroy());
      conn.on('error', () => {});
      conn.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        if (buf.length > MAX_LINE) return conn.destroy();
        const end = buf.indexOf('\n');
        if (end < 0) return undefined;
        let reply;
        try {
          reply = run(this.toolkit, buf.slice(0, end));
        } catch (err) {
          reply = { ok: false, error: String(err.message || err) };
        }
        conn.end(JSON.stringify(reply) + '\n');
        return undefined;
      });
    });
    this.server.on('error', (err) => console.warn('[control] socket indisponivel:', err.message));
    this.server.listen(this.path, () => {
      try {
        fs.chmodSync(this.path, 0o600);
      } catch {
        // o diretorio do usuario ja e privado
      }
    });
  }

  /** So existe uma instancia (trava do Electron), entao um socket velho e resto de uma queda; so apaga o que e nosso */
  _removeStale() {
    try {
      const st = fs.lstatSync(this.path);
      if (st.isSocket() && st.uid === process.getuid()) fs.unlinkSync(this.path);
    } catch {
      // nao existe
    }
  }

  stop() {
    try {
      this.server?.close();
    } catch {
      // ja fechado
    }
    this.server = null;
    this._removeStale();
  }
}

module.exports = { Control, socketPath, run };
