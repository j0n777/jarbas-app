# Jarbas

Assistente pessoal por voz e texto, em português do Brasil, que cuida das suas sessões de agentes de programação (Claude Code, Codex, Gemini CLI, Hermes, Antigravity e shells), tarefas e memória. Roda na sua máquina.

> **Estado: teste inicial (alfa), só para Windows.** Ainda não há instalador: você roda a partir do código. O app pode controlar programas e executar comandos no seu computador, então leia [Segurança](#segurança) antes de aumentar a autonomia.

## O que ele faz

- Abre, acompanha e retoma sessões de agentes em vários projetos, numa tela só, e mostra os pedidos de permissão delas como cartões.
- Conversa por texto (Ctrl+J) ou por voz: diga "Jarbas" ou bata duas palmas.
- Guarda tarefas, memórias e histórico num banco local.
- Usa o Claude como cérebro por padrão. Também aceita provedores por API ou um modelo local baixado pelo próprio app.
- Conecta serviços por MCP.
- Fala com outros agentes seus (Menu → Capacidades → Outros agentes): o [Hermes](docs/wiki/hermes.md) deste computador, uma rotina do [Grok Bot](docs/wiki/grok-bot.md) e, de forma experimental e não oficial, o [Muse](docs/wiki/muse.md).

## Agentes que ele orquestra

Cada sessão abre o programa oficial do agente, instalado e conectado por você, dentro de uma janela do Jarbas. O Jarbas não pede a senha nem a chave deles.

| Agente | Programa | Observação |
|---|---|---|
| Claude Code | `claude` | os pedidos de permissão viram cartões do Jarbas; dá para retomar sessões |
| Codex (OpenAI) | `codex` | o próprio Codex pede as permissões; dá para retomar sessões quando o programa aceita |
| Gemini CLI | `gemini` | o próprio programa pede as permissões; com conta Google pessoal, o programa recusa o login e pede chave de API ou o Antigravity |
| Hermes | `hermes` | além da sessão, há uma [ponte](docs/wiki/hermes.md) para perguntas |
| Antigravity | `agy` | o próprio programa pede as permissões |
| Shell | PowerShell | terminal comum |

Você pode deixar vários abertos ao mesmo tempo, cada um num ramo isolado do git, e pedir por voz ou texto o que cada um deve fazer. Veja [docs/wiki/sessoes.md](docs/wiki/sessoes.md).

## Requisitos

- Windows 10 ou 11
- [Node.js 24](https://nodejs.org) ou mais novo
- [pnpm 10](https://pnpm.io/installation)
- [Git](https://git-scm.com)
- Para o cérebro padrão: [Claude Code](https://code.claude.com/docs) instalado e conectado à sua conta. Sem ele, escolha outro cérebro em Menu → Capacidades → Cérebro.

Opcional: placa NVIDIA, para acelerar a transcrição da voz e o modelo local.

## Instalar e abrir

```powershell
git clone https://github.com/j0n777/jarbas-app.git
```

```powershell
cd jarbas-app
```

```powershell
pnpm install
```

```powershell
pnpm desktop
```

Nas próximas vezes, dois cliques em `jarbas.cmd` também abrem o app. O tutorial **Primeiros passos** aparece sozinho na primeira vez.

A voz vem desligada. Para usar, abra Menu → Voz e autonomia → Voz e baixe os motores. O app mostra o tamanho de cada arquivo e nada é baixado sem o seu clique.

## Segurança

- Comandos destrutivos, como apagar arquivos, sempre pedem o seu clique. Voz e texto digitado não liberam.
- Só você muda o nível de autonomia, pela interface. Comece em **Perguntar**.
- Conteúdo de páginas, arquivos e sessões é tratado como dado, nunca como ordem. Essa proteção reduz o risco, mas não o elimina.

## Privacidade

Sessões, tarefas, memórias e histórico ficam em `%APPDATA%\jarbas`. O áudio é processado na sua máquina. O que você conversa vai para o cérebro escolhido: Anthropic, no caso do Claude, ou o provedor de API que você configurar. Com um modelo local, a conversa com o cérebro fica no seu computador. O que você manda a outro agente vai para o serviço dele. Detalhes em [docs/wiki/privacidade.md](docs/wiki/privacidade.md).

## Limites conhecidos

- Não foi validado em macOS nem em Linux.
- O modelo local é bem mais fraco que o Claude: serve para conversa e consultas simples. Memória de vídeo de placas AMD e Intel ainda não é detectada.
- A interface e a voz são só em português do Brasil.

Guia de uso: [docs/wiki](docs/wiki/comecar.md). Problemas comuns: [docs/wiki/problemas.md](docs/wiki/problemas.md).

## Desenvolvimento

```powershell
pnpm check
```

Roda a checagem de tipos e os testes unitários. Os testes de ponta a ponta do app:

```powershell
pnpm --filter @jarbas/desktop e2e:all
```

## Licença

[PolyForm Noncommercial 1.0.0](LICENSE.md): uso, estudo e modificação livres para fins não comerciais. Para uso comercial, fale com o autor. Alguns modelos de voz têm licença própria, também não comercial: veja [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
