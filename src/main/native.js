'use strict';
// API nativa do sistema (janelas, foco, teclado e mouse), escolhida pela plataforma. Cada modulo carrega so as
// bibliotecas do proprio sistema, por isso o outro nunca e lido.

module.exports = process.platform === 'win32' ? require('./win32') : require('./linux');
