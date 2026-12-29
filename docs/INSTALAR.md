# Instalar o Jarbas em outro computador

Guia para levar o Jarbas para outra máquina **com a mesma configuração** (voz treinada, memórias, tarefas, rotinas). Escrito a partir do que foi aprendido rodando de verdade nesta máquina (Windows 10, GTX 1080, i7-7700K, microfone USB FIFINE K658).

## 1. O que precisa estar instalado

| Item | Para quê | Como conferir |
|---|---|---|
| Windows 10/11 x64 | sistema suportado hoje (macOS depois) | — |
| Node.js **24** | daemon e app | `node -v` |
| pnpm **10** | instalar e rodar o projeto | `pnpm -v` |
| Git | baixar o código | `git --version` |
| `claude` (Claude Code) **logado** | é o cérebro do Jarbas (usa a sua assinatura, sem chave de API) e o agente das sessões | `claude --version` e abrir `claude` uma vez |
| `codex`, `opencode` (opcional) | sessões desses agentes | `where codex`, `where opencode` |
| Placa NVIDIA + driver atual (opcional, recomendado) | transcrição rápida (whisper CUDA ~1,2 s; só CPU fica bem mais lento) | `nvidia-smi` |
| Python **3.11** (opcional) | só para **retreinar** a palavra "Jarbas" na sua voz; o app oferece **Preparar ambiente** | `py -3.11 --version` |
| ffmpeg (opcional) | só para a ferramenta de teste real `tools/voice-proof` | `ffmpeg -version` |

## 2. Baixar e rodar

```
git clone https://github.com/j0n777/jarbas-app.git
cd jarbas-app
pnpm install --frozen-lockfile
pnpm desktop
```

O atalho `jarbas.cmd` (raiz do repositório) faz o mesmo e pode virar um atalho na área de trabalho.

Onde ficam os dados (fora do repositório, nunca vão para o git):

- `%APPDATA%\jarbas\` — dados do daemon: banco (`jarbas.db`: conversas, memórias, tarefas, sessões, auditoria), motores e modelos de voz (`voice\`), modelo da palavra treinado (`voice\wake\`).
- `%APPDATA%\Jarbas Desktop\` — perfil do app: `voice-settings.json`, `appearance.json`, `routines.json`, `backup.json`, `layout.json`.
- `~/jarbas-wakeword-recordings/` — seus clipes de voz para o treino (só se você gravou).

## 3. Levar a SUA configuração (o jeito certo: Backup)

Na máquina antiga: **Menu → Sistema → Backup → Fazer backup** (marque **Também guardar gravações da minha voz** se quiser poder retreinar lá). O backup leva banco, memórias, tarefas, rotinas, configurações de voz, o modelo da palavra treinado e o pino (SHA-256) dele — verificado por manifesto.

Na máquina nova: instale (seção 2), abra o Jarbas, **Menu → Sistema → Backup → Restaurar**, escolha a pasta do backup e digite `restaurar`. Não precisa regravar nem retreinar a palavra.

Os **motores de voz** (whisper, piper — ~1–2 GB) não vão no backup: na máquina nova, **Menu → Voz e autonomia → Voz → Configurar…** e escolha o pacote (Leve / Padrão / Super Jarbas). Todos são conferidos por SHA-256.

## 4. Configuração de voz recomendada (aprendida no teste real)

- **Modelo de transcrição: `small`.** Na GTX 1080 o `medium` dá o mesmo texto e é mais lento; o pacote "Super Jarbas" já instala o `small`.
- O Jarbas guarda o cache de kernels da NVIDIA em `%APPDATA%\jarbas\voice\cache\cuda`. **A primeira transcrição depois de instalar demora ~15–20 s** (a placa compila os kernels uma vez); as seguintes, ~1,2 s. Se toda transcrição demorar ~20 s, o cache não está sendo usado — veja o log `voice: whisper call`.
- Supressão de ruído e ganho automático do microfone ficam **ligados** (o teste real A/B favoreceu ligado, e o modelo da palavra foi treinado assim).
- Microfone: use o dispositivo **padrão** do Windows ou escolha em **Voz → Microfone**. Fale a uns 30–50 cm.
- Depois de instalar, rode o assistente **Voz → Configurar…** passo ⑤ (Testar) para conferir palavra e palmas.

## 5. Conferir que funciona de verdade (não só os testes)

```
pnpm check
pnpm --filter @jarbas/desktop e2e:all
```

Isso prova o código com motores falsos. Para provar a **voz real**, use `tools/voice-proof/` (toca frases pelo alto-falante, o Jarbas ouve pelo microfone, e a ferramenta lê no banco se ele acordou, o que entendeu e quanto demorou — veja o README da ferramenta). Rode à mão, nunca em CI.

## 6. Problemas conhecidos

- **Alto-falante corta o começo do som** depois de silêncio: afeta testes tocados pelo alto-falante (e o começo das respostas faladas). A voz de uma pessoa no microfone não tem esse problema.
- Palavra "Jarbas" tocada pelo alto-falante acorda pouco; falada por você, acorda bem.
