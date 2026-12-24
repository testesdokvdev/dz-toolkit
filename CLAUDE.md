# DZ Toolkit

App Electron (Windows; Linux em testes) para DayZ. Detalhes em `README.md`, `docs/DESENVOLVIMENTO.md` e `docs/PUBLICAR.md`.

## Conta GitHub

Tudo neste repositório usa `testesdokvdev`, com o e-mail noreply do `.git/config`. O repositório é público.
Comandos `gh` e `npm run release` precisam do token dessa conta, sem trocar a conta ativa e sem imprimir o token:

```powershell
$env:GH_TOKEN = & 'C:\Program Files\GitHub CLI\gh.exe' auth token --user testesdokvdev
```

## "Faça uma release nova"

Esse pedido vale para o processo inteiro abaixo, incluindo commit, push e publicação. Siga `docs/PUBLICAR.md`.

1. Teste o que mudou e abra o app (`npm start`).
2. `npm run bump` (uma vez por versão).
3. Escreva as novidades em `build/release-notes.md` e `build/release-notes.en.md`.
4. `npm run release -- --dry-run`.
5. Commit e `git push origin main`.
6. `npm run release`, respondendo `s` quando perguntar se pode publicar.
   - A chave do VirusTotal está na variável de ambiente de usuário `VT_API_KEY`. Carregue com
     `$env:VT_API_KEY = [Environment]::GetEnvironmentVariable('VT_API_KEY','User')`, sem imprimir.
   - Sem chave, pare e peça. Não publique por fora do script.
7. Confira o resultado: link de download e VirusTotal limpo. Com detecção ou falha no scan, pare e avise.
8. Atualize o site. O `maestri` pode não estar no PATH; nesse caso abra uma sessão na pasta
   `D:\projetos-ia\criador-de-sites-google-maps` pedindo para seguir o "Fluxo de release" de
   `D:\workspace\dayz-toolkit-site\AGENTS.md`, com a versão, o resultado do scan e o caminho `dist/virustotal.json`.
   - Selo do VirusTotal com scan limpo: publica direto.
   - Textos e prévia do site: preparar, mostrar o que mudou e pedir aprovação antes de publicar.
