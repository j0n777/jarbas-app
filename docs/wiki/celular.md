---
id: celular
titulo: Comandar o Jarbas pelo celular
resumo: Um app instalado no celular acompanha e comanda o Jarbas pela sua rede Tailscale. Começa desligado; parear e aprovar exigem a digital ou o rosto, e cada celular entra com um clique no PC.
apelidos:
  - celular
  - telefone
  - acesso remoto
  - de fora de casa
  - parear celular
  - tailscale
  - aplicativo de celular
onde: Menu → Capacidades → Celular
quem: [interface]
cobre:
  - dialogo:remote
---

## O que é

Um aplicativo web que você instala no celular. Ele mostra as sessões, os pedidos de permissão, as tarefas e a conversa, e deixa você falar com o Jarbas, encerrar uma sessão, mandar uma linha a um agente, criar uma tarefa e responder pedidos. O caminho é só a sua rede Tailscale: nada fica aberto para a internet. O computador precisa estar ligado, com o Jarbas aberto.

## Como usar por voz

Nada do acesso pelo celular se liga, pareia ou muda por voz, nem o Jarbas faz isso por conta própria.

## Como usar pela interface

1. Instale o Tailscale no computador e no celular, na mesma conta, e ligue o HTTPS no painel do Tailscale.
2. Abra Menu → Capacidades → Celular. A tela diz se o Tailscale está pronto e mostra o comando que "Ligar" vai rodar.
3. Clique em **Ligar** e depois em **Parear um celular**: aparece um código QR que vale por 2 minutos.
4. Aponte a câmera do celular para ele e crie a chave de acesso (digital, rosto ou senha do aparelho).
5. Confira se o número de 6 dígitos é o mesmo nos dois e clique em **Permitir**.
6. No celular, instale a página na tela inicial. No iPhone, é preciso instalar para receber avisos.

Para tirar um celular, clique em **Remover**. Para desligar, **Desligar acesso remoto** (os celulares continuam na lista até você removê-los); se o endereço continuar publicado, a tela oferece desfazer no Tailscale.

## Limites e segurança

- Começa desligado. Até 10 celulares.
- O nome do computador no Tailscale passa a constar num registro público de certificados. Outra VPN ligada junto pode entrar em conflito.
- O Jarbas não sobrescreve o que você já publicou no Tailscale Serve.
- Aprovar no celular pede a biometria a cada pedido, e vale só uma vez: nunca cria regra.
- Pedidos destrutivos ficam só no PC, a menos que você ligue **Aprovar pedidos destrutivos pelo celular**. Fora da pasta do projeto, a configuração do próprio agente e o que não dá para ler ficam só no PC mesmo assim.
- Escrever numa sessão vale para Claude Code, Codex e Antigravity, uma linha de texto, e só quando ela terminou de responder e está parada: não vale enquanto trabalha, espera uma resposta ou antes da primeira resposta dela.
- O celular nunca vê o terminal, as memórias, o Vault nem as chaves.
- A sessão do celular acaba depois de 30 minutos parada, ou em 12 horas.
- Os avisos passam pelo serviço de notificação do navegador (Google, Apple, Mozilla ou Microsoft) e dizem só o tipo: pedido, terminou ou teste.

## Perguntas frequentes

**O celular diz que não há contato.** Veja se o computador está ligado (e não dormindo), com o Jarbas aberto, e se o Tailscale está conectado nos dois.

**Perdi o celular.** No PC, clique em "Remover": o acesso dele cai na hora.

**"Só no PC".** O pedido é daqueles que o celular não aprova; responda no computador. Recusar pelo celular sempre funciona.

**"A porta 443 já está em uso".** Outra coisa sua usa o Tailscale Serve nessa porta; o Jarbas não mexe nela.
