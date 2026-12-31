# jarbas-app — consciência de uso do plano (OpenCode Go) + satélite CyberCYDeck + dados do painel Hermes

Proposta de implementação · 31/12/2026
Base analisada: `j0n777/jarbas-app` (HEAD 30/12/2026), `j0n777/cybercydeck` (HEAD 30/12/2026), painel `~/.hermes/dashboard` (commit `55df73e`).

---

## 1. O que cada peça já tem hoje

### 1.1 Painel Hermes (`~/.hermes/dashboard`, Mac mini 8787/8788)
- `GET /api/data` devolve o objeto `D` com: `noticias, agenda, clima, precos, canais_yt, maquinas, sites, pihole, kanban, sessoes, uso_ia, tokens, plano_claude, alertas, gateway…`
- **Já existe o dado do plano:** `tokens.opencode_go = {rolling_pct, semana_pct, mensal_pct, mensal_reset, semana_reset}` (coletor `tokens`/`planos`, `GRUPOS_COLETORES` em `server.py:59`).
- Só leitura do provedor: `https://opencode.ai/zen/go/v1/usage` com `Authorization: Bearer <OPENCODE_GO_API_KEY>` **+ User-Agent** (sem UA → 403).
- Socket de voz `/ws/agente` (PCM16 16 kHz), endpoint `/api/gadget`, `/api/deck`.

### 1.2 CyberCYDeck (`j0n777/cybercydeck`, ESP32-2432S028R)
- Telas: relógio, Bitcoin, clima, agenda (iCal), manchetes (RSS), seguidores, Pi-hole, Home Assistant, máquinas, **Agente**, rádio, atalhos.
- **Feed HTTP** (`docs/feed.md`): GET a cada 5 min, JSON `{saude, agenda[], manchetes[], maquinas[], ia:{custo_usd, tokens, por_maquina[]}, gerado_em}`.
- **Tela Agente** (`docs/hermes.md`): fala com o **Hermes Gadget SDK** por WS (`ws://<ip>:8765/gadget`), pareamento por código, cartões e aprovações.
- **`host/atalhos.py`**: "stream deck" HTTP local no PC (token + Bearer), botões em `atalhos.json`; ações `abrir, url, comando, teclas, midia, obs, webhook`.
- Modo cyberdeck por serial USB com `host/deckd.py`.

### 1.3 jarbas-app (`j0n777/jarbas-app`)
- Monorepo: `apps/desktop` (Electron: HUD/painel, ilha, dock, diálogos, rotinas), `apps/jarbasd` (daemon), `apps/console`, `packages/{brain,voice,protocol,adapters,core,platform,client}`.
- **Já tem `opencode-go` como cérebro por API:** `packages/protocol/src/brain-provider.ts` → `BrainProviderId` inclui `opencode-zen`/`opencode-go`; baseUrl `https://opencode.ai/inference/go/openai/v1`, header `x-opencode-session`.
- Eventos de `usage` por turno já chegam em `apps/jarbasd/src/brain-host.ts` (~linha 763).
- Rotinas (`packages/protocol/src/routines.ts`) com gatilhos `phrase | claps3 | daily | start | intervalo | chegada` e ações `speak, briefing, news, run_skill, music…`.
- Comandos locais de voz em `packages/voice/src/commands.ts` (nunca vão ao cérebro).
- Ponte com Hermes via CLI (`docs/wiki/hermes.md`), conexões MCP, memórias, wiki em `docs/wiki/*.md` (inclusive `limites.md`, que lista o que ainda não faz).
- **Não** tem servidor HTTP próprio (só mocks nos testes) e **não** tem nenhuma noção de cota/limite do plano.

---

## 2. Lacunas apontadas (o que motiva a proposta)

1. O Jarbas (app) não sabe quanto do plano `opencode-go` foi usado, nem quando reseta — o dado só existe no painel web no Mac mini.
2. Não há contabilidade por sessão/projeto: só o `usage` cru de cada turno.
3. Não avisa antes de estourar (semana/mês) nem sugere trocar de cérebro.
4. A CYD (cybercydeck) precisa de um feed HTTP e de um host no PC — hoje puxa do painel/n8n, não do app.
5. A tela "Agente" da CYD foi feita para o Hermes; o jarbas-app não tem canal para ela.
6. O `hermes usage` é a única forma de ver isso — e está fora do app.

---

## 3. Proposta

### Fase 0 — contrato (1 arquivo, `packages/protocol/src/plan-usage.ts`)

```ts
export const PlanUsage = z.object({
  provider: z.literal('opencode-go'),
  rolling_pct: z.number(),   // janela móvel (~5 h) usada em %
  weekly_pct: z.number(),
  monthly_pct: z.number(),
  resets: z.object({ rolling: z.string(), weekly: z.string(), monthly: z.string() }), // ISO
  fonte: z.enum(['provedor', 'painel', 'cache']),
  ts: z.string(),
});
export type PlanUsage = z.infer<typeof PlanUsage>;
```
+ tipo de mensagem `plan.usage` no protocolo de eventos já existente (`packages/protocol/src/events.ts`).

### Fase 1 — coletor no daemon (`apps/jarbasd/src/plan-usage.ts`)

- `GET https://opencode.ai/zen/go/v1/usage`, `Authorization: Bearer <chave do cofre>`, **`User-Agent: jarbas-app/<versão>`** (sem UA → 403).
- Ler a chave do cofre existente (`brain-api-store.ts`, cifrado) — nunca em log, nunca em texto.
- Cache com TTL de **10 min** + backoff exponencial em falha; 1 request por ciclo não custa token.
- **Fallback:** se o provedor falhar, ler `http://<host-do-painel>:8787/api/data` → `tokens.opencode_go` (já vem com `rolling_pct/semana_pct/mensal_pct/mensal_reset/semana_reset`). Assim funciona com e sem painel.
- Persistir cada leitura numa tabela local (SQLite do daemon) → série histórica para gráfico (o painel já faz isso; no app serve para "uso por dia/sessão").
- Teste: mock HTTP com os 3 payloads (200, 403 sem UA, 500 → cai para o painel).

### Fase 2 — voz e HUD

- **Voz:** comando local `uso` (em `packages/voice/src/commands.ts`) + ferramenta `uso_plano` do cérebro. Resposta curta, no padrão do app:
  "Mês 70% livre, reseta dia 10. Semana 89% livre. Janela de 5 h 100%."
- **HUD/painel** (`apps/desktop/src/renderer/pages/hud` + `dock`): card "Planos" com três anéis (5h / semana / mês) e "reseta em 10d 13h", seguindo o tema atual (aura/orb existente).
- **Avisos:** toast/ilha ao passar de 80% (semana) e 90% (mês); nada destrutivo, só informação — coerente com `confirmacoes.md`.
- **Wiki:** nova página `docs/wiki/planos.md` (e ajuste em `limites.md`, que hoje diz que "Outros cérebros (OpenRouter, opencode) estão nas ideias futuras" — desatualizado frente ao enum real).

### Fase 3 — contabilidade por sessão/projeto

- No `brain-host.ts` (onde já chegam eventos `usage`), acumular por sessão e por projeto raiz: tokens de entrada/saída/cache e **% estimado do plano** (proporcional ao custo, já que o provedor só expõe percentual).
- Expor na tela da sessão e no ranking diário: "sessão `jarbas-app` → 4,2% do mês".
- Alerta de sessão pesada: se uma sessão consumir > 15% do mês, o Jarbas avisa antes do próximo passo.

### Fase 4 — ponte com a CyberCYDeck

Duas opções (recomendo A):

**A) O app vira satélite da placa (reaproveita o protocolo antigo).**
- `apps/jarbasd` ganha servidor HTTP local (127.0.0.1 + LAN) em porta própria (ex.: 8789) com token aleatório em cofre:
  - `GET /api/deck-feed` no **schema do `docs/feed.md`** (o firmware não muda): `{saude, agenda[], manchetes[], maquinas[], ia:{custo_usd, tokens}, plano:{rolling_pct, weekly_pct, mensal_pct, resets}}` + `gerado_em`.
  - `POST /api/deck-action` para os atalhos (whitelist de ações: abrir sessão, perguntar ao Jarbas, parar).
- A placa só troca o endereço do feed para `http://<pc>:8789/api/deck-feed` no portal (Config › Pelo celular).
- Vantagem: o CYD passa a refletir o app (sessão ativa, cartão pendente, uso de plano) e não só o painel.

**B) CYD continua no painel** (minimal): nada no app; só adicionar `plano` no feed que o painel serve.
- Barato, mas o app continua cego e a placa fica desconectada do assistente.

### Fase 5 — escolha inteligente de cérebro (opcional)

- `monthly_pct >= 85` → aviso no cartão de abertura de sessão e sugestão de cérebro alternativo (OpenRouter/OpenAI já suportados por `BrainProviderId`).
- Regra explícita, reversível, e nunca automática sem o clique do usuário (segue `autonomia.md`).

---

## 4. Segurança e custo

- A chave só é lida do cofre cifrado; nunca vai para log, telemetria, wiki nem para o renderer.
- `User-Agent` é obrigatório no endpoint; sem ele o provedor responde 403.
- Servidor HTTP da Fase 4 só na LAN, com token em header; bind em `127.0.0.1` + IP próprio, firewall liberando só a rede local.
- Custo: **um request a cada 10 min**, sem gasto de tokens; payload de poucas centenas de bytes.

---

## 5. Critérios de aceite

1. `hermes usage` e o card do app mostram os **mesmos números** (rolling/semana/mês) no mesmo instante.
2. A resposta por voz sai em < 1 s (cache quente) e sem chamada de rede.
3. Falha do provedor não quebra a UI: cai para o painel e marca `fonte: 'painel'`; sem painel, `cache` com `ts` antigo.
4. Nenhuma chave aparece em log (grep nos testes e no logger).
5. `pnpm vitest` continua verde; novos testes: parse do payload, fallback, TTL.
6. Feed da CYD renderiza com o firmware atual, sem regravar a placa.

---

## 6. Esforço estimado

| Fase | O que é | Esforço |
|---|---|---|
| 0 | schema + tipo de evento | 0,5 dia |
| 1 | coletor + cache + fallback + testes | 1–1,5 dia |
| 2 | voz + card no HUD + wiki | 1 dia |
| 3 | contabilidade por sessão | 1–2 dias |
| 4 | servidor local + feed da CYD | 1–1,5 dia |
| 5 | alerta e sugestão de troca | 0,5 dia |

Caminho mínimo que já resolve a dor: **Fases 0 + 1 + 2** (2–3 dias).
