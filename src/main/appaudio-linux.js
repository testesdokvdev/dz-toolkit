'use strict';
// Equivalente do appaudio.js para o Linux: captura o som de UM programa (o DZ rodando no Proton), sem pegar o resto do
// PC. O PipeWire/PulseAudio mostra cada programa que toca som como um "sink input"; o `parec --monitor-stream` grava
// so esse. A interface e a mesma do Windows: blocos de ~100 ms, mono, Float32, 48 kHz.
// O jogo so abre o som depois de carregar e recria o fluxo ao mudar de tela: a captura espera e se refaz sozinha.

const fs = require('fs');
const { execFile, spawn } = require('child_process');

const SAMPLE_RATE = 48000;
const FLUSH_MS = 100; // blocos enviados para a interface
const RETRY_MS = 2000; // de quanto em quanto tempo procurar o som do jogo
const BYTES_PER_FRAME = 4; // s16le estereo

/** Fluxos de som tocando agora: [{ index, properties }] (vazio se o pactl nao responde) */
function sinkInputs() {
  return new Promise((resolve) => {
    execFile('pactl', ['-f', 'json', 'list', 'sink-inputs'], { maxBuffer: 16 * 1024 * 1024 }, (err, out) => {
      if (err) return resolve(null);
      try {
        resolve(JSON.parse(out));
      } catch {
        resolve([]);
      }
    });
  });
}

/** pid e todos os processos descendentes dele (o Proton abre o jogo por varios processos) */
function processTree(pid) {
  const children = new Map();
  try {
    for (const name of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const stat = fs.readFileSync(`/proc/${name}/stat`, 'latin1');
        const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
        if (!children.has(ppid)) children.set(ppid, []);
        children.get(ppid).push(Number(name));
      } catch {
        // processo encerrado durante a leitura
      }
    }
  } catch {
    // sem /proc: so o proprio pid
  }
  const tree = new Set([pid]);
  const queue = [pid];
  while (queue.length) {
    for (const child of children.get(queue.pop()) || []) {
      if (!tree.has(child)) {
        tree.add(child);
        queue.push(child);
      }
    }
  }
  return tree;
}

/** O fluxo de som do programa `pid`: pelo processo; na falta, pelo nome do executavel ("DayZ_x64.exe") */
function findStream(pid, inputs) {
  const tree = processTree(pid);
  const props = (i) => i.properties || {};
  return (
    inputs.find((i) => tree.has(Number(props(i)['application.process.id']))) ||
    inputs.find((i) => /dayz/i.test(`${props(i)['application.process.binary']} ${props(i)['application.name']}`)) ||
    null
  );
}

/** Escuta o som de um programa e entrega em blocos de ~100 ms: onChunk(Float32Array, sampleRate) */
class AppAudio {
  constructor(onChunk) {
    this.onChunk = onChunk;
    this.run = 0;
    this.child = null;
    this.retryTimer = null;
    this.flushTimer = null;
    this.pending = [];
    this.rest = Buffer.alloc(0);
  }

  /** { ok: true, pid } ou { ok: false, error } (sem o parec, por exemplo). Sem som do jogo ainda, fica esperando. */
  async start(pid) {
    this.stop();
    const run = ++this.run;
    const inputs = await sinkInputs();
    if (this.run !== run) return { ok: false, error: 'cancelled' };
    if (inputs === null) return { ok: false, error: 'pactl' };
    this.flushTimer = setInterval(() => this._flush(), FLUSH_MS);
    this._attach(pid, run, inputs);
    return { ok: true, pid };
  }

  async _attach(pid, run, knownInputs) {
    if (this.run !== run) return;
    const inputs = knownInputs || (await sinkInputs());
    if (this.run !== run) return;
    const stream = inputs && findStream(pid, inputs);
    if (!stream) return this._retry(pid, run);

    this.rest = Buffer.alloc(0);
    const child = spawn('parec', [
      `--monitor-stream=${stream.index}`, '--raw', '--format=s16le', `--rate=${SAMPLE_RATE}`, '--channels=2',
      '--latency-msec=50',
    ], { stdio: ['ignore', 'pipe', 'ignore'] });
    this.child = child;
    child.stdout.on('data', (data) => this._onData(data));
    child.on('error', () => {}); // parec ausente: o 'close' abaixo tenta de novo
    child.on('close', () => {
      if (this.child === child) this.child = null;
      this._retry(pid, run); // o jogo recriou o fluxo (ou fechou): procura de novo
    });
  }

  _retry(pid, run) {
    if (this.run !== run) return;
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => this._attach(pid, run), RETRY_MS);
  }

  _onData(data) {
    const bytes = Buffer.concat([this.rest, data]);
    const frames = Math.floor(bytes.length / BYTES_PER_FRAME);
    this.rest = bytes.subarray(frames * BYTES_PER_FRAME);
    const mono = new Float32Array(frames);
    for (let i = 0; i < frames; i++) {
      mono[i] = (bytes.readInt16LE(i * 4) + bytes.readInt16LE(i * 4 + 2)) / 65536;
    }
    this.pending.push(mono);
  }

  _flush() {
    if (!this.pending.length) return;
    const total = this.pending.reduce((n, s) => n + s.length, 0);
    const block = new Float32Array(total);
    let at = 0;
    for (const s of this.pending) {
      block.set(s, at);
      at += s.length;
    }
    this.pending = [];
    this.onChunk(block, SAMPLE_RATE);
  }

  stop() {
    this.run++;
    clearInterval(this.flushTimer);
    clearTimeout(this.retryTimer);
    this.flushTimer = this.retryTimer = null;
    this.pending = [];
    if (this.child) {
      this.child.removeAllListeners('close');
      this.child.kill();
      this.child = null;
    }
  }
}

module.exports = { AppAudio, findStream, processTree };
