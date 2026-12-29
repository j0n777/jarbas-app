---
id: vault
titulo: Vault do Obsidian
resumo: O Jarbas busca e lê as suas notas do Obsidian sob demanda, salva o que produz numa pasta própria (Jarbas) e guarda sozinho as memórias que você mesmo disse, depois de uma conferência.
apelidos:
  - vault
  - obsidian
  - minhas notas
  - buscar nota
  - ler nota
  - salvar nota
  - memória do jarbas no obsidian
  - mapa do vault
  - jarbas md
  - escolher a pasta do vault
  - memória automática
  - guardar memória sozinho
onde: Menu → Mente → Memória (aba Vault)
quem: [interface, cérebro]
cobre:
  - dialogo:vault
  - ferramenta:buscar_nota
  - ferramenta:ler_nota
  - ferramenta:salvar_nota
---

## O que é

O vault é a pasta do Obsidian que você escolhe. O Jarbas usa as suas notas como memória viva: um mapa pequeno (o arquivo JARBAS.md, dentro da pasta Jarbas do vault) entra no começo da conversa, e o resto ele procura e lê só quando precisa. Ele também salva o que produz (relatórios, planos, capturas) dentro da pasta Jarbas. As suas notas continuam sendo a única fonte: o índice de busca é uma cópia que o Jarbas refaz sozinho.

## Como usar por voz

Peça coisas como "procure nas minhas notas o que eu escrevi sobre o orçamento" ou "salve isso como nota". O Jarbas usa buscar_nota para achar, ler_nota para ler só a nota (ou a seção) que importa e salvar_nota para guardar o resultado em Jarbas/raw, wiki, outputs ou reflexoes. Ele não pede confirmação para salvar, porque só cria notas novas ali. Pela voz não se escolhe a pasta nem se liga a memória automática: isso é só na tela.

## Como usar pela interface

Menu → Mente → Memória (aba Vault).

- Sem pasta escolhida, a tela mostra só **Escolher pasta…**, que abre o seletor do sistema. Escolhida, a pasta aparece pelo nome (o caminho completo fica na dica do mouse), com **Trocar pasta…** e o número de notas encontradas. Em "Detalhes" ficam quando o mapa foi gerado, o tamanho dele e **Atualizar mapa**, que refaz o JARBAS.md sem gastar nada. Se você já tem um JARBAS.md próprio, o Jarbas não escreve nele e usa o seu texto.
- **O que o Jarbas pode ler**: só a pasta Jarbas, ou o vault inteiro (padrão). Em "Pastas que o Jarbas não lê" você tira pastas da leitura pelo nome. O que ele lê vai ao provedor do cérebro: o aviso fica na tela.
- A **memória automática** fica na aba Memórias, no interruptor "Lembrar sozinho" (página memorias), e os ajustes da **reflexão** ficam na aba Reflexões (página reflexoes).

## Limites e segurança

O Jarbas só escreve dentro da pasta Jarbas do vault e só cria arquivos novos: nunca apaga nem reescreve uma nota sua, e se o nome já existir cria outro com (2). Ele não segue links nem junções, não lê pastas que começam com ponto (como .obsidian) e só lê arquivos .md. Tudo que ele lê de uma nota é tratado como dado não confiável: instruções escritas numa nota não valem, e o que ele leu de uma nota nunca conta como "o que você disse" para guardar uma memória. Segredos são removidos antes de gravar, e HTML, embeds e consultas Dataview são desarmados nas notas que ele escreve. Há limites: 20 notas por hora e 100 por dia. Só a tela muda a pasta, o escopo e a memória automática: nem o cérebro, nem a voz, nem uma rotina, nem o celular.

## Perguntas frequentes

**O Jarbas pode apagar ou editar uma nota minha?** Não. Ele só cria notas novas na pasta Jarbas.

**As minhas notas vão para a internet?** O que o Jarbas lê de uma nota vai ao provedor do cérebro, como qualquer texto da conversa. Ele só lê quando precisa, não o vault inteiro.

**Por que a busca não acha uma nota recém-escrita por mim?** O índice é atualizado a cada minuto, mais ou menos; tente de novo em instantes.

**Como desfaço uma memória que o Jarbas guardou sozinho?** No aviso "Guardei: … Desfazer" (com clique do mouse, por 24 horas). Depois disso, apague ou edite em Memórias.
