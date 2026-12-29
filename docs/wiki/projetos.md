---
id: projetos
titulo: Projetos e regras do projeto
resumo: Registrar a pasta de um projeto para o Jarbas poder criar sessões nela e definir os comandos liberados sem perguntar.
apelidos:
  - registrar projeto
  - adicionar projeto
  - cadastrar pasta
  - regras do projeto
  - comandos liberados
  - liberar comando
  - allowlist
  - projeto não registrado
onde: Menu → Trabalho → Projetos (aba Meus projetos); Menu → Trabalho → Projetos (aba Regras)
quem: [interface, cérebro]
cobre:
  - dialogo:register_project
  - dialogo:project_rules
  - ferramenta:list_projects
---

## O que é

Um projeto é uma pasta do seu computador que você registrou no Jarbas. Só em projetos registrados o Jarbas cria sessões, e é o projeto que tem as regras (comandos liberados) e, se você quiser, o seu próprio nível de autonomia.

## Como usar por voz

Não existe comando de voz para registrar projeto nem para mudar regras: isso é só pela interface. O Jarbas pode listar os projetos registrados e abrir sessões neles pelo caminho exato; se você pedir um projeto que não está registrado, ele explica que precisa registrar na interface.

## Como usar pela interface

**Meus projetos** (Menu → Trabalho → Projetos): a lista dos projetos registrados, cada um com o nome, a pasta (o caminho completo aparece ao passar o mouse) e os botões **Nova sessão** e **Regras**.

**Adicionar projeto** (botão no pé da lista; sem nenhum projeto o formulário já abre direto): clique em "Escolher pasta…" (o seletor do sistema abre), confira o Nome e clique em **Registrar**; "← Voltar" volta à lista. A raiz do disco e a pasta de dados do Jarbas são recusadas, com o motivo. Ao terminar, dá para ir direto para "Regras do projeto" ou "Nova sessão neste projeto".

**Regras do projeto** (Menu → Trabalho → Projetos (aba Regras)): escolha o Projeto; a lista "Comandos liberados" mostra o que roda sem perguntar. Cada entrada libera exatamente aquele comando, ou ele seguido de espaço e argumentos. Digite em "Novo comando" (por exemplo "pnpm test"), clique em **Adicionar** e em **Salvar** (o que ficou digitado no campo entra junto no **Salvar**, pelas mesmas conferências); "Remover" tira um comando. No máximo 100 comandos de até 200 caracteres. Sem comandos liberados, tudo que não for leitura pede confirmação. Comandos arriscados mostram um aviso e exigem marcar "Liberar mesmo assim". Mais abaixo, **Regras aprendidas** lista o que o Jarbas aprendeu dos seus cliques nos cartões de permissão, com tipo, data e origem, e **Remover** tira uma na hora; o seletor **Estilo de uso** (abra "Estilo de uso") troca o que o Jarbas aprende, vale na hora e para todos os projetos (página permissoes). Salvar a lista de comandos não mexe nas regras aprendidas.

## Limites e segurança

Liberar um test runner ou build, e permitir edição dentro do projeto, equivale a permitir execução de código sem perguntar: o diálogo avisa isso. As regras ficam no banco do Jarbas e não em arquivos do projeto, para uma sessão não conseguir editar as próprias regras. O Jarbas nunca registra projeto nem edita regras. Comandos destrutivos pedem confirmação mesmo quando parecem estar liberados.

## Perguntas frequentes

**O Jarbas diz que o projeto não está registrado.** Registre em Menu → Trabalho → Projetos → "Adicionar projeto".

**Como libero "pnpm test" sem ele perguntar sempre?** Em Regras do projeto, adicione o comando e salve.

**Dá para ter autonomia diferente por projeto?** Sim, em Menu → Voz e autonomia → Autonomia (página autonomia).
