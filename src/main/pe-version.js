'use strict';
// Le a versao do arquivo (a.b.c.d) gravada num executavel do Windows (.exe), sem usar a API do Windows: serve no
// Linux, onde o DZ roda pelo Proton e o DayZ_x64.exe e so um arquivo. Percorre o cabecalho PE ate o recurso
// RT_VERSION e le o VS_FIXEDFILEINFO, lendo so os pedacos necessarios (o .exe do DZ tem centenas de MB).

const fs = require('fs');

const RT_VERSION = 16;
const FIXED_FILE_INFO_SIGNATURE = 0xfeef04bd;

function readAt(fd, offset, length) {
  const buf = Buffer.alloc(length);
  const read = fs.readSync(fd, buf, 0, length, offset);
  return read === length ? buf : buf.subarray(0, read);
}

/** [a, b, c, d] a partir do conteudo do recurso de versao, ou null */
function fixedFileInfo(resource) {
  for (let i = 0; i + 16 <= resource.length; i += 4) {
    if (resource.readUInt32LE(i) !== FIXED_FILE_INFO_SIGNATURE) continue;
    // assinatura, versao da estrutura, versao do arquivo (alta e baixa)
    const ms = resource.readUInt32LE(i + 8);
    const ls = resource.readUInt32LE(i + 12);
    return [ms >>> 16, ms & 0xffff, ls >>> 16, ls & 0xffff];
  }
  return null;
}

/** Versao do arquivo [a, b, c, d] ou null se o arquivo nao for um PE valido ou nao tiver recurso de versao */
function peFileVersion(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const dos = readAt(fd, 0, 64);
    if (dos.length < 64 || dos.toString('latin1', 0, 2) !== 'MZ') return null;
    const peOffset = dos.readUInt32LE(0x3c);

    const head = readAt(fd, peOffset, 4096);
    if (head.length < 24 || head.toString('latin1', 0, 4) !== 'PE\0\0') return null;
    const sectionCount = head.readUInt16LE(6);
    const optionalSize = head.readUInt16LE(20);
    const optional = 24;
    const magic = head.readUInt16LE(optional);
    const dirsAt = optional + (magic === 0x20b ? 112 : 96); // PE32+ (64 bits) ou PE32
    const resourceRva = head.readUInt32LE(dirsAt + 2 * 8);
    if (!resourceRva) return null;

    const sectionsAt = optional + optionalSize;
    const sections = [];
    for (let i = 0; i < sectionCount; i++) {
      const at = sectionsAt + i * 40;
      if (at + 40 > head.length) break;
      sections.push({
        virtualSize: head.readUInt32LE(at + 8),
        virtualAddress: head.readUInt32LE(at + 12),
        rawSize: head.readUInt32LE(at + 16),
        rawPointer: head.readUInt32LE(at + 20),
      });
    }
    const toFile = (rva) => {
      const s = sections.find((x) => rva >= x.virtualAddress && rva < x.virtualAddress + Math.max(x.virtualSize, x.rawSize));
      return s ? s.rawPointer + (rva - s.virtualAddress) : null;
    };
    const resourceRoot = toFile(resourceRva);
    if (resourceRoot === null) return null;

    // Entradas de um diretorio de recursos: [{ id, offset, isDir }] (offset relativo a raiz dos recursos)
    const entries = (dirOffset) => {
      const dir = readAt(fd, resourceRoot + dirOffset, 16);
      if (dir.length < 16) return [];
      const count = dir.readUInt16LE(12) + dir.readUInt16LE(14);
      const raw = readAt(fd, resourceRoot + dirOffset + 16, count * 8);
      const list = [];
      for (let i = 0; i + 8 <= raw.length; i += 8) {
        const target = raw.readUInt32LE(i + 4);
        list.push({ id: raw.readUInt32LE(i), offset: target & 0x7fffffff, isDir: !!(target & 0x80000000) });
      }
      return list;
    };

    const type = entries(0).find((e) => e.id === RT_VERSION && e.isDir);
    if (!type) return null;
    const name = entries(type.offset).find((e) => e.isDir);
    if (!name) return null;
    const language = entries(name.offset).find((e) => !e.isDir);
    if (!language) return null;

    const data = readAt(fd, resourceRoot + language.offset, 16);
    if (data.length < 8) return null;
    const dataFile = toFile(data.readUInt32LE(0));
    const size = Math.min(data.readUInt32LE(4), 64 * 1024);
    if (dataFile === null || !size) return null;
    return fixedFileInfo(readAt(fd, dataFile, size));
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

module.exports = { peFileVersion };
