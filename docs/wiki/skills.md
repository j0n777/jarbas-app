---
id: skills
titulo: Skills
resumo: Skills são instruções prontas (SKILL.md) para sessões do Claude Code: o Jarbas lista, mostra e roda por voz, cria as próprias com desfazer, e o que vem de você ou de fora passa pela tela.
apelidos:
  - skill
  - skills
  - habilidade
  - rodar skill
  - roda a skill
  - listar skills
  - instalar skill
  - skills do github
  - melhorar skill
  - fontes de skills
  - skills do hermes
  - proposta de skill
  - pesquisa profunda
  - pesquisa a fundo
  - pesquisar na internet com fontes
  - monitor de mudanças
  - skills embutidas
  - openclaw
  - skills do openclaw
onde: Menu → Capacidades → Skills
quem: [interface, voz]
cobre:
  - dialogo:skills
  - ferramenta:listar_skills
  - ferramenta:ver_skill
  - ferramenta:rodar_skill
---

## O que é

Uma skill é uma pasta com um arquivo SKILL.md: instruções que uma sessão do Claude Code segue quando você a chama. As skills do Jarbas ficam numa base própria, dentro da pasta de dados do Jarbas, e chegam às sessões do Claude pelo prefixo /jarbas-skills: (por exemplo /jarbas-skills:eco). O Jarbas não mexe na sua pasta de skills do Claude nem em nenhum arquivo fora da pasta de dados dele.

## Como usar por voz

- "Jarbas, quais skills eu tenho?": o Jarbas lista as skills instaladas e disponíveis (listar_skills).
- "Jarbas, o que a skill eco faz?": ele lê o SKILL.md inteiro e explica (ver_skill). O texto da skill é tratado como dado, nunca como ordem.
- "Jarbas, roda a skill eco no projeto jarbas": abre uma sessão nova do Claude Code nesse projeto e roda a skill (rodar_skill). Dependendo do nível de autonomia do projeto aparece o cartão "Rodar a skill eco no projeto jarbas" para você confirmar; um pedido destrutivo só pelo clique.
- "Jarbas, pesquisa a fundo o preço do aço na China" (ou "faz uma pesquisa profunda sobre…"): o Jarbas roda a skill pesquisa-profunda numa sessão do Claude Code na pasta Pesquisas, que já vem registrada como projeto (DocumentosJarbasPesquisas). A sessão faz várias buscas, abre fontes primárias, confere cada afirmação em mais de uma fonte e grava um relatório em markdown na pasta, em português, com citações numeradas [n], a lista de fontes com endereço e data e "não confirmado" no que não se comprovou. Quando termina, o Jarbas avisa, resume em três frases e, se houver vault, guarda uma nota em outputs com o resumo e o caminho do arquivo. Leva alguns minutos e usa a sua assinatura do Claude como qualquer sessão.
- Não existe comando de voz para instalar, atualizar ou aprovar uma skill: isso é só pela tela.

## Como usar pela interface

Menu → Capacidades → Skills tem três abas.

- **Instaladas:** um cartão por skill com a descrição, o interruptor "Usar nas sessões" (desligado, a skill sai das sessões) e os botões **Ver** (o texto inteiro) e **Rodar…** (escolhe o projeto e um pedido de uma linha, sem aspas, % ou !). Em **Detalhes** ficam a origem, a versão, o comando /jarbas-skills:nome, o interruptor "Usar sem eu pedir" (desligado por padrão: o agente só roda a skill quando você a chama), **Histórico** (as últimas versões, com **Reverter…**), **Verificar atualização** (só skill do GitHub) e **Remover** (pede "Confirmar: remover"). Se o Claude deste PC não consegue rodar skills daqui, um aviso no alto diz o que fazer. Uma skill alterada fora do Jarbas sai das sessões e mostra **Restaurar a aprovada** e **Aceitar esta…**, ambos com o texto inteiro e as diferenças na tela.
- **Skills do Jarbas:** as que a reflexão criou e o Jarbas instalou sozinho aparecem em Instaladas com origem "proposta"; **Ver** mostra o texto inteiro, e o aviso "Criei a skill X — Desfazer" (24 horas) remove uma nova ou devolve a versão anterior de uma melhoria; o histórico fica. Elas nascem sem uso automático pelo agente, e uma melhoria feita pelo Jarbas sempre volta com o uso automático desligado ("Atualizei a skill X (uso automático desligado até você religar)"), mesmo que você o tivesse ligado para o texto antigo.
- **Propostas:** os rascunhos que a reflexão deixou e o Jarbas não instalou sozinho (limite de 3 por dia, texto com comando ou link, melhoria de uma skill que não é dele), de skill nova ou melhoria de uma instalada. **Ver conteúdo e aprovar** abre o conteúdo inteiro (e, numa melhoria, as diferenças, marcadas com "adicionada" e "removida" além da cor); **Editar rascunho** muda a descrição e o texto antes da prévia; **Descartar** não instala nada. Se a skill instalada mudou depois da proposta, aparece "a skill mudou" e a aprovação fica desativada. Propostas expiram em 30 dias.
- **Fontes:** a lista de lugares de onde você aceita skills, que começa vazia. Dá para adicionar um repositório do GitHub (cole o link, como github.com/dono/nome; a branch, tag ou commit fica em **Avançado** e é "main" se você não mudar), as skills do Hermes que já estão neste PC ou, com um clique em **Adicionar OpenClaw**, o repositório de skills da comunidade OpenClaw (github.com/openclaw/skills, organizado em skills/dono/skill). **Procurar** lista o que a fonte tem; **Ver e instalar…** abre a prévia. O repositório do OpenClaw é enorme e o GitHub corta a listagem inteira: nesse caso a busca precisa do nome do dono (ou dono/skill), abre no máximo 5 donos por vez e mostra as skills deles; "Verificar atualização" de uma skill do OpenClaw nessa situação não funciona, reinstale pela busca.
- **Embutidas:** o Jarbas já traz duas skills, que aparecem em Instaladas com origem "do Jarbas": pesquisa-profunda e monitor. Entram sozinhas na primeira abertura e se atualizam quando uma versão nova do app muda o texto delas, com o mesmo hash conferido de qualquer skill; nascem com uso automático desligado. Se você remover uma, ela não volta sozinha; uma cópia alterada fora do Jarbas não é sobrescrita. Uma skill sua com o mesmo nome nunca é tocada.

Nenhum botão de instalar, aprovar ou atualizar funciona antes de o conteúdo inteiro estar na tela, e a aprovação só vale com um clique de mouse. A exceção é a skill que o Jarbas cria sozinho a partir de uma reflexão (no máximo 3 instalações por dia, contadas no banco: melhorar a mesma skill de novo, desfazer ou reiniciar não zera a conta): ela passa pelas mesmas regras de formato (só o corpo vem do modelo; o cabeçalho é montado pelo programa com uso automático desligado; sem shell, scripts, links, referências a arquivos; uma varredura fixa recusa ainda comando com código embutido, instalação de pacotes, apagar em lote, endereços e caminhos de rede, arquivos de credenciais e linguagem que tente mudar regras, permissões ou autonomia; e uma conferência confirma que você mesmo pediu ou fez aquele procedimento), não mexe em nenhuma skill que você ou uma fonte instalou e tem desfazer. O que vem de fora (GitHub, Hermes, cópia alterada), um rascunho que ficou pendente e a inclusão de uma fonte ainda pedem uma confirmação numa janela do sistema, que repete a origem, o commit, o número de arquivos, o tamanho e o hash curto. Ligar "Usar sem eu pedir" também pede essa confirmação. Se você negar, nada é instalado nem mudado. A prévia mostra o texto completo de todos os arquivos da skill, não só do SKILL.md, e avisa "contém instruções suspeitas" quando acha no texto um padrão típico de injeção (mandar o modelo assumir outro papel, ignorar o que veio antes, citar o prompt do sistema, comentário HTML escondido, imagem que envia dados para um endereço); o aviso só alerta, a instalação continua dependendo do seu clique, e rodar uma skill vale só para a versão que você viu: se ela mudou no meio do caminho, o Jarbas recusa e pede para conferir de novo.

**De onde vêm.**

- **Reflexão:** depois de um trabalho terminado o Jarbas pode deixar um rascunho de skill (página reflexoes). Quem escreve só o texto é o modelo; o cabeçalho do arquivo é sempre montado pelo Jarbas.
- **GitHub, nas fontes que você adicionar:** só consulta o repositório e a ref que você escolheu, sem token, só quando você clica. O Jarbas fixa o commit exato e instala exatamente o que você viu. Sem token o GitHub permite 60 consultas por hora; uma busca grande gasta quase tudo, e se o limite estourar o Jarbas diz até quando e não tenta de novo sozinho.
- **Hermes:** só lê a pasta de skills do Hermes que já existe neste PC; não roda o Hermes e não usa a busca dele.

**Atualizar.** Skill do GitHub só atualiza quando você clica em **Verificar atualização**: o Jarbas consulta de novo, mostra as diferenças e espera o seu clique. Não existe verificação nem atualização automática. Rotinas que rodam a skill continuam pelo nome; a prévia diz quantas rotinas usam a skill.

## Limites e segurança

- Só Claude Code: o Codex ainda não recebe as skills do Jarbas.
- Nunca scripts: uma skill com scripts, programas ou qualquer arquivo que não seja texto é recusada, com o motivo. Também são recusados os campos que dariam poderes ao agente (permissões de ferramentas, hooks, shell), comandos que rodariam sozinhos ao carregar a skill (qualquer "!" colado a uma crase), referências a arquivos do computador (um "@" seguido de caminho ou nome de arquivo, como @~/notas.md: o agente poderia incluir o arquivo no pedido), outra skill dentro da skill e texto com caracteres invisíveis.
- Nada de fora se instala, atualiza ou baixa sozinho: sempre o seu clique, depois de ver o conteúdo inteiro. Só as skills que o próprio Jarbas escreve numa reflexão entram sozinhas, com desfazer.
- Skill é instrução e pode conter ordens para o modelo: por isso o texto de uma skill, principalmente de uma baixada de fora, é sempre tratado como dado pelo cérebro e nunca vira instrução.
- O cérebro só lista, lê e roda. Instalar, atualizar, aprovar, buscar fora e editar skill não são ferramentas dele.
- A skill nunca muda o nível de autonomia nem as regras do projeto: a sessão que ela abre passa pelas mesmas confirmações de qualquer outra.
- No máximo três skills por resposta, e uma skill por projeto de cada vez. O Jarbas não espera a skill terminar: acompanhe a sessão na lista.
- A auditoria guarda só o jeito de rodar e se deu certo, nunca o nome nem o texto da skill.

## Perguntas frequentes

**Por que a skill não aparece no meu Claude fora do Jarbas?** Porque as skills do Jarbas só chegam às sessões que o próprio Jarbas abre, com o prefixo /jarbas-skills:. Elas não são copiadas para a sua pasta de skills.

**Posso pedir ao Jarbas para instalar uma skill?** Não. Instalar, atualizar e aprovar uma skill sua ou de fora só se faz pela tela, depois de ver o conteúdo inteiro. O Jarbas só cria sozinho as skills que ele mesmo escreve numa reflexão.

**Por que uma skill foi recusada?** A tela mostra o motivo em uma frase: campo não permitido (por exemplo ferramentas liberadas ou hooks), comando que rodaria sozinho, referência a arquivo com "@" (tire o "@" do texto), skill dentro de skill, arquivo que não é texto, caractere invisível, tamanho acima do limite (32 KB o SKILL.md, 256 KB o pacote, 20 arquivos) ou caminho de arquivo inválido.

**A skill não aparece no menu de comandos do meu Claude.** Ela só existe nas sessões abertas pelo Jarbas, com o prefixo /jarbas-skills: (por exemplo /jarbas-skills:eco).

**Uma skill mudou o nível de autonomia?** Nunca: a sessão que ela abre usa o nível do projeto e pede as mesmas confirmações.
