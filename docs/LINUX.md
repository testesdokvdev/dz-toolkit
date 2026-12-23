# Versão Linux: o que foi feito (notas de 10/11/2026)

Resumo para retomar o trabalho depois. Nada disto foi commitado (branch `main`).

## Estado

- Gerado e aberto no CachyOS + COSMIC (Wayland): janela aparece como cliente X11, teclado/mouse virtuais são criados.
- **Testado com o DayZ aberto (10/11/2026, jogo no gamescope):** detecção do jogo, foco, Auto Run (liga/desliga com o atalho) e Rádio Nasdara captando o som do jogo.
- **Ainda não testado:** Cliques Automáticos (atalho F8) e o Rádio decodificando de fato (precisa de uma transmissão de rádio no jogo).
- AppImage pronto: `dist/DZ-Toolkit-2.6.1.AppImage` (arquivo executável, não é instalado). Sem atalho no menu.

## Premissas

- O DZ roda pelo Proton e é uma janela X11 (XWayland). Com `PROTON_ENABLE_WAYLAND` o app não enxerga o jogo.
- O app precisa rodar como cliente X11 para os atalhos globais (XGrabKey) e a lista de janelas funcionarem.

## Arquivos novos (`src/main/`)

| Arquivo | Função |
|---|---|
| `native.js` | Escolhe `win32.js` ou `linux.js` pela plataforma (toolkit, overlay e gameversion usam ele) |
| `linux.js` | Mesma interface do `win32.js`: janelas, foco e propriedades pelo libX11 (koffi); teclas/cliques; XTest como plano B |
| `linux-input.js` | Teclado e mouse virtuais via `/dev/uinput` (ioctl pelo koffi) |
| `control-linux.js` | Socket local para ligar/desligar Auto Run e Cliques fora do jogo (ver "Modo segundo plano") |
| `appaudio-linux.js` | Captura só o áudio do DZ: `pactl -f json list sink-inputs` + `parec --monitor-stream`; espera e se refaz sozinho |
| `pe-version.js` | Lê a versão de um `.exe` (VS_FIXEDFILEINFO) em JS puro |

Alterados: `toolkit.js`, `overlay.js`, `gameversion.js` (usam `native`; Steam do Linux), `main.js`, `updater.js` (desligado fora do Windows), `scripts/start.js`, `package.json` (`build.linux` + script `dist:linux`), README e `docs/DESENVOLVIMENTO.md`.

## Decisões e armadilhas (aprendidas na prática)

- **Reabrir como X11:** o Electron grava `ozone-platform=wayland` sozinho, então `hasSwitch` é sempre true. A checagem correta é `getSwitchValue('ozone-platform') !== 'x11'`. `appendSwitch` não adianta (o processo principal já escolheu) e `app.relaunch` **não** reabre o AppImage; usa-se `child_process.spawn(process.env.APPIMAGE || process.execPath, [...args, '--ozone-platform=x11'], { detached })` e `app.exit(0)`. Em dev, `scripts/start.js` já passa a flag.
- **`koffi.view` derruba o Electron** (memória externa não permitida). Use `koffi.decode` (função `copyBytes` em `linux.js`).
- **Foco:** `_NET_ACTIVE_WINDOW = 0` (app Wayland nativo em foco) significa "nenhuma janela X11", não "sem informação". Só usa `XGetInputFocus` se a propriedade não existir. Motivo: o uinput é global e um falso "em foco" mandaria Shift+W e cliques para outro programa.
- **uinput:** os dispositivos são criados na abertura do app (`native.init()` no construtor do Toolkit), porque o sistema descarta eventos enviados logo após a criação. Não criar no carregamento do módulo (o processo pai que se reabre criaria e destruiria dispositivos). Teclado com as teclas 1–248 (senão não é reconhecido como teclado).
- **Nome do processo:** vem da linha de comando em `/proc/<pid>/cmdline` (Wine grava `DayZ_x64.exe`), com WM_CLASS e `comm` como reserva.
- **Rádio:** se o jogo ainda não abriu o som, `start()` devolve `ok: true` e fica tentando a cada 2 s (evita cair no `getDisplayMedia`, que não serve no Linux).
- **Atualizador:** Releases não têm `latest-linux.yml`; no Linux atualiza-se refazendo o pacote.
- **Electron 44** baixa o binário só no primeiro uso (`npm start`).
- **`dist:linux` não apaga `dist/`** (lá estão os instaladores do Windows).

## Como rodar e gerar

Requer `nodejs` e `npm` (não estavam instalados). **Use uma cópia do projeto no home do Linux**, não esta pasta NTFS compartilhada com o Windows: o `node_modules` daqui tem só o Electron e o koffi do Windows.

```bash
npm install
npm start              # dev
npm run dist:linux     # gera dist/DZ-Toolkit-<versão>.AppImage
```

## Checklist com o DayZ aberto

1. O DZ aparece selecionado sozinho, processo `DayZ_x64.exe`.
2. O indicador de foco desliga ao ir para um app Wayland nativo (ex.: terminal).
3. F7 / F8 ligam e desligam Auto Run e Cliques dentro do jogo.
4. O Rádio Nasdara capta o som do jogo.
5. Se não detectar: conferir `PROTON_ENABLE_WAYLAND`; `xprop -root _NET_CLIENT_LIST` deve listar a janela do jogo.

## Jogo dentro do gamescope (corrigido em 10/11/2026)

- Sintoma: nenhuma janela do jogo na lista e nada selecionado. Causa: com `gamescope ... -- %command%` (ex.: `game-performance` do CachyOS) o DZ roda no XWayland **do gamescope** (`:2`, `:3`...), não no `:1` do app, e o gamescope não tem `_NET_CLIENT_LIST`.
- `linux.js` agora conecta em todos os sockets de `/tmp/.X11-unix` (o do app primeiro). O `hwnd` é `servidor * 2^32 + id da janela`. Sem `_NET_CLIENT_LIST` usa os filhos da raiz.
- Janelas "Default IME" / "MSCTFIME UI" (auxiliares do Wine) são ignoradas; senão o auto-seletor pegava uma delas em vez de "DayZ".
- Foco do jogo no gamescope é aproximado: vale "em foco" se a janela ativa do gamescope é o jogo e nenhuma janela X11 do sistema tem o foco. Não há como saber se o gamescope tem o foco entre apps Wayland (ex.: terminal): cuidado ao deixar o Auto Run ligado fora do jogo.
- Teste isolado (Electron do sistema + koffi) listou `DayZ_x64.exe` / "DayZ" do `:2`. Falta testar F7/F8 e o rádio no app completo (precisa rebuild do AppImage ou `npm start`).
- **Atalhos (F7/F8/Z) no gamescope:** com o jogo em foco o sistema entrega as teclas ao gamescope (janela Wayland), então o `globalShortcut` do Electron (XGrabKey no `:1`) nunca recebia nada. Agora `linux.js` (`grabShortcuts`/`releaseShortcuts`) faz XGrabKey na raiz do servidor X do gamescope (que repassa o teclado) e lê os eventos por polling de 30 ms; `toolkit.js` (`_syncShortcuts`) usa isso quando o jogo está em outro servidor e cai no `globalShortcut` nos demais casos. Testado: Z apertado dentro do DayZ chega ao app. A tecla do atalho é consumida (não chega ao jogo) enquanto a ferramenta está ligada. Nunca fazer XGrabKey com keycode 0: é "todas as teclas".
- **Gamescope fechando não pode derrubar o app:** o Xlib dá `exit()` num erro fatal de E/S (servidor X morto). `linux.js` instala `XSetIOErrorHandler` (retorna) + `XSetIOErrorExitHandler` (libX11 ≥ 1.7) e descarta conexões mortas (`reapDead`). Só o handler de exit não basta: o padrão de E/S ainda chama `exit()`. Testado matando um Xwayland descartável.
- **Ainda não confirmado:** que o Shift+W virtual (uinput) faz o personagem correr dentro do gamescope. Num teste o atalho disparou e as teclas foram enviadas, mas o usuário disse que o personagem não correu (o jogo pode ter estado em menu/reiniciando). Reteste pendente.

## Modo segundo plano no gamescope (13/11/2026)

Com o DZ no gamescope, Auto Run e Cliques Automáticos continuam com o jogo **fora de foco** (alt-tab, outra janela, outro monitor). Fora do gamescope nada muda: teclado virtual (uinput) e só com o DZ em foco.

- **Por que funciona:** o gamescope tem o XWayland próprio (`:2`...). Dentro dele o DZ é a janela que recebe o teclado, não importa quem tem o foco no COSMIC. O app envia Shift+W e os cliques por **XTest nesse servidor X** (`sendXTest` em `linux.js`), nunca pelo uinput nem pelo X do sistema, então nada cai em outra janela. Testado em 13/11/2026: com o Maestri em foco e o gamescope sem foco (confirmado pelo protocolo `zcosmic_toplevel_info`), o Shift+W por XTest em `:2` chegou ao jogo e o personagem andou (o usuário viu).
- **Quando vale:** o alvo está num servidor X diferente do do app (`backgroundCapable`). É o caso do gamescope; `snapshot().background` fica true e a interface mostra o botão **Iniciar agora / Parar agora**.
- **Só XTest, nunca XSendEvent:** o Wine ignora eventos sintéticos (com a flag send_event). XTest passa pelo caminho normal de entrada do servidor X.
- **Primeiro evento perdido:** o primeiro evento XTest de uma conexão nova se perde (visto num Xwayland descartável). `sendXTest` manda um "soltar" inofensivo antes do primeiro uso de cada conexão.
- **Segurança:** o jogo fechar ou a janela sumir (`_watchTarget`, 200 ms) desliga o Auto Run e os Cliques e solta Shift/W/botão. Desligar, perder o alvo, fechar o app (`dispose`) e `native.shutdown()` soltam tudo; `linux.js` guarda o que ficou apertado por XTest e solta ao fechar. Servidor X que sumiu devolve 0 e não envia a lugar nenhum. SIGTERM/SIGINT/SIGHUP fecham o app pelo caminho normal.
- **Desempenho:** o tick de 50 ms não consulta o sistema com tudo parado; no modo segundo plano não chama `isForeground`. A conexão X é a mesma já aberta para listar janelas (nada abre por tecla).

### Ligar e desligar fora do jogo

O atalho Z/F7/F8 continua valendo com o jogo em foco (XGrabKey no servidor X do gamescope); fora de foco o X do gamescope não recebe a tecla. Para controlar com o jogo em segundo plano:

1. **Botão na interface** (Auto Run e Cliques): "Iniciar agora" / "Parar agora", só no modo segundo plano.
2. **Socket** `$XDG_RUNTIME_DIR/dz-toolkit.sock` (modo 0600), uma linha por comando, resposta em JSON: `autorun on|off|toggle`, `clicker on|off|toggle`, `status`. Ligar só é aceito no modo segundo plano (e liga a chave "armada" da ferramenta); desligar vale sempre. Para um atalho personalizado do COSMIC (Configurações > Teclado > Atalhos personalizados), comando:
   `sh -c 'echo "autorun toggle" | socat - UNIX-CONNECT:$XDG_RUNTIME_DIR/dz-toolkit.sock'` (precisa do `socat`).
3. **Argumento** (mais lento, sobe um processo Electron; não precisa de `socat`): `DZ-Toolkit-<versão>.AppImage --dz-control=autorun:toggle` (`autorun|clicker` : `on|off|toggle`). Fala com a instância já aberta.

Parar sempre funciona: botão, socket (`off`), a chave da ferramenta na interface, o atalho com o jogo em foco, e fechar o jogo ou o app.

### Instruções dentro do app (13/11/2026)

Nas telas do Auto Run e dos Cliques (só no Linux; `snapshot().platform === 'linux'`) há um bloco recolhido **"Modo segundo plano (Linux)"**, logo abaixo do cartão de status, em `renderBackgroundHelp` (`app.js`). Na linha do título uma etiqueta mostra o estado de `snapshot().background`: **Disponível** (verde) ou **Indisponível: inicie o DayZ pelo gamescope**. Aberto, explica em 4 passos e traz duas caixas com botão **Copiar**:

1. A launch option da Steam: `gamescope --backend=wayland -f -W 1920 -H 1080 -- %command%` (ajustar `-W`/`-H` à tela). É a forma testada; o app não exige nenhuma outra flag (nem reshade/MangoHud).
2. O atalho Z/F7/F8 só vale com o jogo em foco; fora dele, o botão **Iniciar agora / Parar agora**.
3. Para um atalho do sistema: o comando do socket com `socat` (precisa do `socat` instalado) ou o AppImage com `--dz-control=<ferramenta>:toggle` (sem `socat`).
4. Sem gamescope o app só age com o jogo em foco.

Exigências reais do modo: o jogo no gamescope (outro servidor X que o do app); o comando externo roda no mesmo usuário e sessão do app (o socket é `$XDG_RUNTIME_DIR/dz-toolkit.sock`, modo 0600; sem `XDG_RUNTIME_DIR` cai em `/tmp/dz-toolkit-<uid>.sock` e o exemplo com `$XDG_RUNTIME_DIR` não serve). Os textos estão em `bg.*` nos 6 idiomas de `src/locales/`.

### Limites e pendências

- Cliques por XTest no servidor do gamescope **não foram testados no jogo** (só o teclado foi visto). O jogo pode tratar o mouse de outro jeito (cursor preso pelo gamescope, `--force-grab-cursor`).
- O indicador "em foco" no gamescope continua aproximado (vale "em foco" com o COSMIC em outro app Wayland). No modo segundo plano isso deixou de importar para o envio.
- Mudar o jogo entre gamescope e direto no meio da sessão: o modo é reavaliado a cada 200 ms; ao sair do segundo plano as teclas presas são soltas pelo mesmo caminho em que foram apertadas.
- O jogo precisa estar rodando de verdade (não em menu/carregando) para o personagem andar; o app não sabe disso.

## Limitações conhecidas

- O relógio na tela pode não aparecer em tela cheia exclusiva no COSMIC; usar janela sem bordas.
- Sem `/dev/uinput` gravável cai no XTest (só alcança janelas X11).

## Efeitos colaterais dos testes (10/11/2026)

- Foram enviados de verdade um Shift, um W e um clique esquerdo na posição do mouse.
- O volume salvo do WirePlumber para streams "DayZ_x64.exe" (`~/.local/state/wireplumber/stream-properties`) ficou quase mudo por engano e foi devolvido a 100%; o valor original é desconhecido.
- Sobrou uma entrada `dztk-test` no mesmo arquivo (inofensiva).
- Electron e ferramentas do AppImage foram baixados para `~/.cache`.
- As diferenças de CRLF em `scripts/` e `src/locales/` já existiam antes.
