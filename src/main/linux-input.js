'use strict';
// Teclado e mouse virtuais pelo /dev/uinput (kernel do Linux): funciona em X11 e Wayland, porque o sistema enxerga
// como um teclado e um mouse de verdade. Os dispositivos sao criados uma vez e ficam ate o app fechar (o kernel
// os remove sozinho). Se o /dev/uinput nao der permissao, quem chama usa o XTest como plano B.

const fs = require('fs');
const koffi = require('koffi');

const libc = koffi.load('libc.so.6');
const ioctl = libc.func('int ioctl(int fd, unsigned long request, ...)');

// linux/uinput.h e linux/input-event-codes.h
const UI_DEV_CREATE = 0x5501;
const UI_DEV_DESTROY = 0x5502;
const UI_DEV_SETUP = 0x405c5503; // _IOW('U', 3, struct uinput_setup) com 92 bytes
const UI_SET_EVBIT = 0x40045564;
const UI_SET_KEYBIT = 0x40045565;
const UI_SET_RELBIT = 0x40045566;
const EV_SYN = 0;
const EV_KEY = 1;
const EV_REL = 2;
const SYN_REPORT = 0;
const REL_X = 0;
const REL_Y = 1;
const REL_WHEEL = 8;
const BUS_USB = 0x03;
const KEY_MAX_USED = 248; // todas as teclas comuns: sem isso o sistema nao reconhece como teclado

// Codigos de tecla do Linux (equivalem aos scan codes que o DZ le)
const KEY = { shift: 42, w: 17, s: 31 };
const BUTTON = {
  leftDown: [0x110, 1],
  leftUp: [0x110, 0],
  rightDown: [0x111, 1],
  rightUp: [0x111, 0],
};

class VirtualDevice {
  constructor(name, { keys = [], rel = [] }) {
    this.fd = fs.openSync('/dev/uinput', fs.constants.O_WRONLY | fs.constants.O_NONBLOCK);
    try {
      const bit = (request, value) => {
        if (ioctl(this.fd, request, 'int', value) < 0) throw new Error(`ioctl ${request.toString(16)} falhou`);
      };
      bit(UI_SET_EVBIT, EV_KEY);
      for (const k of keys) bit(UI_SET_KEYBIT, k);
      if (rel.length) {
        bit(UI_SET_EVBIT, EV_REL);
        for (const r of rel) bit(UI_SET_RELBIT, r);
      }
      const setup = Buffer.alloc(92); // struct uinput_setup: input_id (8 bytes), name[80], ff_effects_max
      setup.writeUInt16LE(BUS_USB, 0);
      setup.writeUInt16LE(0x1209, 2);
      setup.writeUInt16LE(0x0d2a, 4);
      setup.writeUInt16LE(1, 6);
      setup.write(name, 8, 79, 'utf8');
      if (ioctl(this.fd, UI_DEV_SETUP, 'void *', setup) < 0) throw new Error('UI_DEV_SETUP falhou');
      if (ioctl(this.fd, UI_DEV_CREATE) < 0) throw new Error('UI_DEV_CREATE falhou');
    } catch (err) {
      fs.closeSync(this.fd);
      throw err;
    }
  }

  /** Um evento seguido do SYN_REPORT que o confirma (struct input_event de 24 bytes em 64 bits) */
  emit(type, code, value) {
    const buf = Buffer.alloc(48);
    buf.writeUInt16LE(type, 16);
    buf.writeUInt16LE(code, 18);
    buf.writeInt32LE(value, 20);
    buf.writeUInt16LE(EV_SYN, 40);
    buf.writeUInt16LE(SYN_REPORT, 42);
    return fs.writeSync(this.fd, buf) === buf.length;
  }

  close() {
    try {
      ioctl(this.fd, UI_DEV_DESTROY);
      fs.closeSync(this.fd);
    } catch {
      // ja fechado
    }
  }
}

let keyboard = null;
let pointer = null;
let failure = null;

/** Cria os dispositivos (uma vez). Devolve true se o uinput esta pronto; false se nao ha permissao ou suporte. */
function init() {
  if (keyboard && pointer) return true;
  if (failure) return false;
  try {
    const keys = Array.from({ length: KEY_MAX_USED }, (_, i) => i + 1);
    keyboard = new VirtualDevice('DZ Toolkit teclado virtual', { keys });
    pointer = new VirtualDevice('DZ Toolkit mouse virtual', { keys: [0x110, 0x111, 0x112], rel: [REL_X, REL_Y, REL_WHEEL] });
    return true;
  } catch (err) {
    failure = err;
    keyboard?.close();
    keyboard = pointer = null;
    return false;
  }
}

const error = () => failure;

function key(name, down) {
  if (!init()) return false;
  return keyboard.emit(EV_KEY, KEY[name], down ? 1 : 0);
}

function mouse(flag) {
  if (!init()) return false;
  const [code, value] = BUTTON[flag];
  return pointer.emit(EV_KEY, code, value);
}

function close() {
  keyboard?.close();
  pointer?.close();
  keyboard = pointer = null;
}

module.exports = { init, error, key, mouse, close, KEY };
