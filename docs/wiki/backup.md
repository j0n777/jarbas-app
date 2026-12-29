---
id: backup
titulo: Backup e restauração
resumo: Copiar os dados do Jarbas para uma pasta, restaurar de um backup e ligar o backup automático diário (mantém os 7 últimos).
apelidos:
  - fazer backup
  - como faço backup
  - copiar os dados
  - restaurar backup
  - restaurar de uma pasta
  - backup automático
  - backup diário
  - salvar meus dados
  - cópias antigas
onde: Menu → Sistema → Backup
quem: [interface]
cobre:
  - dialogo:backup
---

## O que é

Um backup é uma pasta com o banco do Jarbas (sessões, tarefas, memória, histórico e auditoria), o modelo da sua voz, as preferências de voz, as rotinas e o layout. Nunca inclui credenciais. As pastas são sempre escolhidas no seletor do sistema; ninguém digita caminho.

## Como usar por voz

Não há comando de voz para backup nem para restaurar: é só pela tela.

## Como usar pela interface

Menu → Sistema → Backup:

- **Fazer backup agora**: o seletor abre para você escolher a pasta de destino. A caixa "Também guardar gravações da minha voz" leva também os clipes de treino da palavra de ativação. O que entra na cópia está em "O que vai na cópia".
- **Backup automático diário (mantém os 7 últimos)**: marque a caixa e use "Escolher pasta…" ("Trocar pasta…" depois de escolhida). O diálogo mostra a pasta e o último backup.
- **Restaurar de uma pasta…**: escolha uma pasta de backup. O diálogo mostra a data do backup, a versão do app e as contagens, avisa quantas sessões ao vivo vão terminar e pede que você digite **restaurar**; depois clique em **Restaurar** (só vale com clique do mouse). Há também "Cancelar restauração". Ao restaurar, o Jarbas para, troca os dados e volta.
- Depois de uma restauração ficam "cópias antigas de antes de restaurar" (pastas restore-aside, citadas em "Detalhes") com os arquivos de antes. "Apagar cópias antigas (N)" pede dois cliques reais; se a restauração falhou e não foi desfeita por completo, essas cópias guardam os seus arquivos atuais e o diálogo avisa para não apagar.

## Limites e segurança

Escolha pastas fora da pasta de dados do Jarbas, do perfil do app e do repositório. O backup é conferido por hash antes e depois; um backup de uma versão mais nova do Jarbas não pode ser restaurado nesta. Só roda um backup ou restauração por vez. Restaurar exige o Jarbas iniciado por este app, e nada muda se ele não puder parar. Restaurar e apagar cópias antigas exigem clique real do mouse e nunca saem por voz.

## Perguntas frequentes

**Como faço backup?** Menu → Sistema → Backup → Fazer backup agora.

**Quantos backups automáticos ficam?** Os 7 últimos, na pasta escolhida.

**O backup leva minhas senhas?** Não, ele nunca inclui credenciais.

**Preciso treinar a minha voz de novo depois de restaurar?** O backup sempre leva o modelo treinado; os clipes só se você marcar "Também guardar gravações da minha voz".
