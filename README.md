<div align="center">

<img src="apps/desktop/resources/icon/jarbas.png" width="112" alt="Ícone do Jarbas">

# JARBAS

**O seu PC, com alguém no comando.**

Assistente por voz e texto, em português do Brasil, que orquestra<br>
**Claude Code · Codex · Gemini · OpenCode · Hermes** numa tela só, na sua máquina.

![Windows 10 e 11](https://img.shields.io/badge/Windows-10%20%7C%2011-0a84ff?style=for-the-badge)
![Estado: alfa](https://img.shields.io/badge/estado-alfa-ff9f0a?style=for-the-badge)
![Português do Brasil](https://img.shields.io/badge/idioma-pt--BR-30d158?style=for-the-badge)
[![Licença PolyForm Noncommercial](https://img.shields.io/badge/licen%C3%A7a-n%C3%A3o%20comercial-5ac8fa?style=for-the-badge)](LICENSE.md)

[**Ver o filme**](#-o-filme) · [**Instalar**](#-instalar) · [**O que ele faz**](#-o-que-ele-faz) · [**Segurança**](#️-segurança) · [**Guia de uso**](docs/wiki/comecar.md)

<img src="docs/media/hero.webp" width="880" alt="Trecho do filme: os quatro agentes abertos dentro do Jarbas e o mapa ao vivo">

</div>

> [!WARNING]
> **Teste inicial (alfa), só para Windows.** Ainda não há instalador: você roda a partir do código. O app pode controlar programas e executar comandos no seu computador, então leia [Segurança](#️-segurança) antes de aumentar a autonomia.

## 🎬 O filme

https://github.com/user-attachments/assets/ded1d33c-9d65-4fa9-af5b-846937efc316

<sub>58 segundos, com som. As telas são do app funcionando, com conteúdo encenado; o rosto e a voz do autor foram gerados por IA. English version below.</sub>

<details>
<summary><b>🇺🇸 English version</b></summary>

<br>

https://github.com/user-attachments/assets/8ad07161-ad21-44f2-a6f8-73a8942996f3

**Jarbas** is a voice and text assistant for Windows that runs Claude Code, Codex, Gemini, OpenCode and Hermes side by side, each in its own CLI. The interface and the voice are in Brazilian Portuguese only for now. Early alpha, source available for noncommercial use.

</details>

## ⚡ O que ele faz

| | |
|---|---|
| 🎙️ **Atende pela voz** | Diga "Jarbas" ou bata duas palmas. Prefere digitar? Ctrl+J. |
| 🧠 **Comanda vários agentes** | Abre, acompanha e retoma sessões em vários projetos, lado a lado. |
| ✋ **Pede a sua confirmação** | O que é destrutivo só acontece com o seu clique. |
| 💾 **Lembra** | Tarefas, memórias e histórico num banco local. |
| 🌍 **Mostra o mundo agora** | Mapa ao vivo e manchetes do [endtimes.live](https://endtimes.live). |
| ⏰ **Roda rotinas** | "Bom dia", "boa tarde" e "boa noite" já vêm prontas: música, notícias, mercado e o resumo do dia. |
| 🏝️ **Vira uma ilha** | Guarda todas as telas e deixa só uma ilha no topo, que cresce quando você chama (Ctrl+Alt+J). |
| 🗣️ **Pede licença falando** | Avisa qual sessão quer fazer o quê, e você responde "autorizo" ou "não autorizo". |
| 🔌 **Fala com outros agentes** | [Hermes](docs/wiki/hermes.md), [Grok Bot](docs/wiki/grok-bot.md) e, de forma experimental e não oficial, [Muse](docs/wiki/muse.md). |
| 🧩 **Troca de cérebro** | Claude por padrão, provedores por API ou um modelo local. Conecta serviços por MCP. |

## 🖥️ Por dentro

| | |
|:---:|:---:|
| <img src="docs/media/agentes.jpg" alt="Claude Code, Codex, Gemini CLI e Hermes abertos ao mesmo tempo"><br>**Quatro agentes, uma tela** | <img src="docs/media/painel.jpg" alt="Painel com o núcleo 3D, tarefas, conversa e manchetes"><br>**O painel na segunda tela** |
| <img src="docs/media/confirmacao.jpg" alt="Cartão pedindo confirmação para abrir uma sessão"><br>**Quem decide é você** | <img src="docs/media/mapa.jpg" alt="Mapa ao vivo do End Times dentro do Jarbas"><br>**O mundo, ao vivo** |
| <img src="docs/media/memorias.jpg" alt="Lista de memórias do Jarbas"><br>**Ele lembra** | <img src="docs/media/hermes.jpg" alt="Tela para perguntar ao Hermes"><br>**E chama reforço** |

## 🤖 Os agentes, cada um no seu CLI

Cada sessão abre o programa oficial do agente, instalado e conectado por você, dentro de uma janela do Jarbas. O Jarbas não pede a senha nem a chave deles.

| Agente | Programa | Observação |
|---|---|---|
| Claude Code | `claude` | os pedidos de permissão viram cartões do Jarbas; dá para retomar sessões |
| Codex (OpenAI) | `codex` | o próprio Codex pede as permissões (cartões do Jarbas só com a aprovação por missão ligada); dá para retomar sessões quando o programa aceita |
| Gemini CLI (antigo) | `gemini` | o próprio programa pede as permissões; com conta Google pessoal, o programa recusa o login e pede chave de API ou o Antigravity |
| Hermes | `hermes` | além da sessão, há uma [ponte](docs/wiki/hermes.md) para perguntas |
| Gemini (Antigravity) | `agy` | o próprio programa pede as permissões (cartões do Jarbas só com a aprovação por missão ligada) |
| OpenCode 2 | `opencode` | experimental; por padrão ele não pergunta nada, e com a aprovação por missão ligada os pedidos passam pelo Jarbas |
| Shell | PowerShell | terminal comum |

Você pode deixar vários abertos ao mesmo tempo, cada um num ramo isolado do git, e pedir por voz ou texto o que cada um deve fazer. Veja [docs/wiki/sessoes.md](docs/wiki/sessoes.md).

## 🧭 Como funciona

<img src="docs/media/como-funciona.svg" width="880" alt="Você fala ou digita; o Jarbas pede o seu clique quando precisa e aciona os agentes">

O que precisa de clique depende do nível de [autonomia](docs/wiki/autonomia.md), que só você muda. O destrutivo precisa sempre.

**Aprovação por missão** (opcional, por projeto): comando inofensivo do Claude Code, do Codex, do Gemini (Antigravity) ou do OpenCode que bate com o que você pediu à sessão roda sem cartão; quem confere é o Hermes ou o Claude, sem ferramentas. [Como funciona e o que não faz](docs/wiki/permissoes.md).

## 🚀 Instalar

### Requisitos

- Windows 10 ou 11
- [Node.js 24](https://nodejs.org) ou mais novo
- [pnpm 10](https://pnpm.io/installation)
- [Git](https://git-scm.com)
- Para o cérebro padrão: [Claude Code](https://code.claude.com/docs) instalado e conectado à sua conta. Sem ele, escolha outro cérebro em Menu → Capacidades → Cérebro.

Opcional: placa NVIDIA, para acelerar a transcrição da voz e o modelo local.

### Baixar e abrir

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

## 🛡️ Segurança

- Comandos destrutivos, como apagar arquivos, sempre pedem o seu clique. Texto digitado nunca libera; a voz, só na permissão de uma sessão, se você ligar essa opção e disser "autorizo o pedido" com o número.
- Só você muda o nível de autonomia, pela interface. Comece em **Perguntar**.
- Conteúdo de páginas, arquivos e sessões é tratado como dado, nunca como ordem. Essa proteção reduz o risco, mas não o elimina.

## 🔒 Privacidade

Sessões, tarefas, memórias e histórico ficam em `%APPDATA%\jarbas`. O áudio é processado na sua máquina. O que você conversa vai para o cérebro escolhido: Anthropic, no caso do Claude, ou o provedor de API que você configurar. Com um modelo local, a conversa com o cérebro fica no seu computador. O que você manda a outro agente vai para o serviço dele. Detalhes em [docs/wiki/privacidade.md](docs/wiki/privacidade.md).

## 🚧 Limites conhecidos

- Não foi validado em macOS nem em Linux.
- O modelo local é bem mais fraco que o Claude: serve para conversa e consultas simples. Memória de vídeo de placas AMD e Intel ainda não é detectada.
- A interface e a voz são só em português do Brasil.

Guia de uso: [docs/wiki](docs/wiki/comecar.md). Problemas comuns: [docs/wiki/problemas.md](docs/wiki/problemas.md).

## 🧪 Desenvolvimento

```powershell
pnpm check
```

Roda a checagem de tipos e os testes unitários. Os testes de ponta a ponta do app:

```powershell
pnpm --filter @jarbas/desktop e2e:all
```

## 📜 Licença

[PolyForm Noncommercial 1.0.0](LICENSE.md): uso, estudo e modificação livres para fins não comerciais. Para uso comercial, fale com o autor. Alguns modelos de voz têm licença própria, também não comercial: veja [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
