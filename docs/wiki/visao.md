---
id: visao
titulo: Visão (câmera)
resumo: Câmera opcional, desligada por padrão. Percebe quando você chega ou sai e reconhece três gestos, tudo local; uma segunda chave deixa o Jarbas olhar uma imagem quando você pedir.
apelidos:
  - câmera
  - ligar a câmera
  - visão
  - gestos
  - palma aberta
  - joinha
  - indicador para cima
  - quando eu chegar
  - bom dia ao chegar
  - presença
  - reconhecer gestos
  - olhar pela câmera
  - deixar o Jarbas olhar
  - mostrar algo para a câmera
  - desligar a câmera
onde: Menu → Voz e autonomia → Voz → Câmera
quem: [interface, voz]
cobre:
  - tela:visao
---

## O que é

A visão usa a câmera do computador para duas coisas, e só enquanto a chave **Ligar câmera** estiver ligada (ela vem **desligada**): perceber quando você **chega** (rosto visto por 3 segundos seguidos) e quando **sai** (45 segundos sem rosto), e reconhecer três **gestos**. Tudo isso roda nesta máquina, numa janela escondida e sem rede: a detecção não salva imagem em disco nem a envia a lugar nenhum; só pequenos eventos (chegou, saiu, qual gesto) chegam ao app. O Jarbas **não identifica quem é a pessoa**: só detecta que há um rosto e uma mão.

**Olhar pela câmera** é a única exceção, e é uma segunda chave, separada e também **desligada por padrão**: **Deixar o Jarbas olhar pela câmera**. Com as duas chaves ligadas, quando você pede ("olha isto aqui", "lê esta etiqueta"), o Jarbas pega **uma imagem por pedido** da câmera e a manda ao provedor de IA do cérebro, junto com a conversa. Essa imagem **sai do computador**. O Jarbas não guarda a imagem: ela não vai para o registro de auditoria nem para nenhum arquivo do app. Mas ela passa a fazer parte da conversa do cérebro, que fica no histórico do Claude Code neste computador e vai para o provedor de IA. Só o cérebro Claude recebe a imagem; com um cérebro de API o Jarbas responde que não consegue olhar.

Gestos (cada um precisa ser mantido por cerca de 0,7 segundo, com confiança de pelo menos 70%, com um rosto na imagem, e há uma pausa de 1,5 segundo depois de cada um):

- **Palma aberta** = calar: para a fala e descarta uma escuta em andamento (o mesmo do botão de parar).
- **Indicador para cima** = ouvir: abre uma escuta, como se você tivesse dito "Jarbas".
- **Joinha** = confirmar um pedido simples: só quando há **exatamente um** cartão aguardando, que o app já viu há mais de ~1,2 segundo e há menos de 2 minutos (um cartão que acabou de surgir ou que está parado há horas pede o clique), e ele **não** é destrutivo nem exige clique; o app manda o mesmo "confirmo N" que o "sim" falado. Com zero cartões nada acontece; com dois ou mais, ou com um cartão destrutivo, de permissão cuidadosa ou de memória, aparece "Gesto não confirma isso; use o clique".

O aviso "confirmado" só aparece se o pedido de fato sumiu; se o daemon recusar, aparece o texto dele. Cada olhada também aparece como aviso ("Jarbas olhou pela câmera às 14:32"). Cada gesto aceito aparece como aviso ao lado do indicador "Câmera ligada" e vai para o registro de auditoria (só o código: qual gesto e o efeito).

## Como usar por voz

Não há comando de voz para ligar ou desligar a câmera: isso é só pela interface. Os gestos fazem o papel de "parar", "Jarbas" e "sim" quando falar atrapalha.

## Como usar pela interface

Menu → Voz e autonomia → Voz → aba **Câmera** → **Ligar câmera** (o aviso "Câmera ligada" na ilha ou na barra do modo sistema abre essa aba direto). "Como a câmera funciona", logo abaixo, traz todos os detalhes. Cada vez que você liga por aqui, o sistema pergunta numa janela própria ("Ligar a câmera do Jarbas?"); ao reabrir o app com a câmera deixada ligada, ela volta sozinha, sem perguntar. Na primeira vez o Jarbas baixa dois modelos pequenos do Google (detector de rosto BlazeFace, ~230 KB, e reconhecedor de gestos, ~8 MB) do armazenamento oficial do MediaPipe; cada arquivo só é usado depois de conferido pelo tamanho e pelo SHA-256 fixos no app. O clique é o consentimento do download; o progresso e qualquer erro aparecem na própria seção. Enquanto a câmera estiver ligada, "Câmera ligada" fica visível ao lado do microfone e, com as janelas escondidas, na bandeja do sistema (dica "Jarbas — câmera ligada" e o item **Desligar câmera**). Desligar a chave destrói a janela e libera a câmera na hora.

Para deixar o Jarbas olhar: com a câmera ligada, marque **Deixar o Jarbas olhar pela câmera** (logo abaixo de Ligar câmera; fica desativada enquanto a câmera estiver desligada). Ao ligar, o sistema pergunta numa janela própria e diz com todas as letras que uma imagem da câmera vai ao provedor de IA junto com a conversa; desligar esta chave não pergunta nada. As **duas chaves** precisam estar ligadas; desligar a câmera não apaga esta escolha, mas sem a câmera o Jarbas não olha. Nem o cérebro, nem a voz, nem o texto ligam qualquer das chaves: se alguma estiver desligada, o Jarbas só responde onde você liga.

Para um "Bom dia" ao chegar: Menu → Capacidades → Rotinas → Nova rotina, gatilho **quando eu chegar (câmera)**, e as horas fora (padrão 4). A rotina dispara quando você é visto de novo depois de pelo menos essas horas ausente, no máximo uma vez por dia, e só com a câmera ligada.

## Limites e segurança

**O que fica gravado.** A detecção não grava imagem nenhuma (e uma olhada, como explicado acima, fica só na conversa do cérebro, no histórico do Claude Code). Mas há um diário de presença no disco: o **registro de auditoria** (do daemon) guarda os horários de cada **chegou** e **saiu** (e as horas de ausência, em horas inteiras), e o arquivo **vision-settings.json**, na pasta de dados do app, guarda a **última vez em que você foi visto** (é daí que se mede quanto tempo você ficou fora). Todo gesto aceito e todo ligar/desligar também entram no registro, só com o código (qual gesto e o efeito); ao fechar o app com a câmera ligada, o registro anota o desligamento. Quem não quer esse diário deixa a câmera desligada. Cada olhada entra no registro só como código: que houve, se deu certo e o tamanho do arquivo em bytes; nunca a imagem nem o motivo.

**Outros limites.** Desligada por padrão; ligar é sempre um clique seu (a câmera só volta sozinha ao abrir o app se você a deixou ligada). O sistema só entrega a câmera à janela escondida do Jarbas, só o vídeo (nunca o áudio) e só enquanto a chave estiver ligada. Gestos **nunca** confirmam pedidos destrutivos nem os que exigem clique; o daemon ainda confere de novo. O Jarbas olha no máximo uma vez a cada 3 segundos e 6 vezes por minuto, uma imagem por vez, e espera até 4 segundos por ela; o que estiver escrito dentro da imagem é tratado como conteúdo não confiável, nunca como ordem. A taxa de leitura cai sozinha: cerca de 2 quadros por segundo sem rosto, 10 com rosto e 1 depois de 10 minutos sem ninguém (a câmera continua aberta, porque só ela pode perceber a chegada). Se a câmera não for encontrada, for negada ou for desconectada, a chave desliga e o motivo aparece. Sem a lista de cartões pendentes (daemon desconectado) o joinha é recusado.

## Perguntas frequentes

**A câmera grava ou envia imagens?** A detecção nunca grava. Com só **Ligar câmera**, também não envia nada: os quadros ficam na memória do detector e a janela não tem rede. Só com a segunda chave ligada, e quando você pede, uma imagem vai ao provedor de IA e fica na conversa do cérebro, no histórico do Claude Code neste computador.

**O Jarbas pode olhar sem eu pedir?** Não: a instrução dele é olhar só quando você pedir, no máximo uma vez a cada 3 segundos, e cada olhada aparece na tela.

**O joinha não confirmou.** Ele só vale com um único pedido simples na tela; pedidos destrutivos pedem o clique, e com dois pedidos ele não adivinha qual.

**Funciona sem a voz ligada?** Chegada e saída sim; palma aberta e indicador precisam da voz ligada e com os motores baixados.

**Reconhece quem sou?** Não: não há reconhecimento facial nem identidade.
