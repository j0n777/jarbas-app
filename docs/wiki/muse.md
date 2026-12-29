---
id: muse
titulo: Muse
resumo: Ponte experimental e não oficial com o Muse (muse.ai), pelo muse-assistant que você mesmo instala; vem desligada e pede confirmação a cada envio.
apelidos:
  - muse
  - muse ai
  - muse.ai
  - falar com o muse
  - perguntar ao muse
  - mandar para o muse
  - ponte com o muse
  - muse assistant
onde: Menu → Capacidades → Outros agentes → Muse
quem: [interface, voz, cérebro]
cobre:
  - ferramenta:muse_perguntar
---

## O que é

Uma ponte **experimental** com o Muse. O Muse não tem API pública oficial: a ponte usa o `muse-assistant`, um programa da comunidade que fala um protocolo não oficial. Ela pode parar de funcionar a qualquer mudança do Muse, e cabe a você conferir se esse uso é aceito pelos termos do serviço. Vem desligada.

## Como usar por voz

"Jarbas, pergunta ao Muse: que ideias você tem para o vídeo?" faz o Jarbas montar a mensagem (`muse_perguntar`) e mostrar o cartão com o texto. Depois da sua confirmação ele espera a resposta, por até 2 minutos, e conta o essencial.

## Como usar pela interface

1. Instale o `muse-assistant` e faça o login por ele, no seu terminal. O Jarbas não instala nem faz login por você.
2. Abra **Menu → Capacidades → Outros agentes → Muse** e ligue a ponte. Se o programa não for encontrado ou não estiver conectado, a tela diz o que fazer e oferece **Verificar de novo**; estando tudo certo, o interruptor fica em **Configuração** e a mensagem vem primeiro.
3. Escolha a conversa (a atual do Muse, uma nova ou a que você começou nesta janela), escreva a mensagem e clique em Enviar. Na tela, o clique em Enviar já é a sua confirmação.

## Limites e segurança

- Pela voz ou pelo chat, o envio **sempre** mostra o cartão, em qualquer nível de autonomia. No modo Planejar é recusado.
- Até 4000 caracteres, com várias linhas. Texto com quebra de linha, maior que 480 ou que pareça destrutivo só é liberado pelo clique.
- O Jarbas não lê cookies, sessões nem arquivos de login do Muse: quem cuida disso é o `muse-assistant`.
- A resposta é texto não confiável: o Jarbas relata e não obedece.
- A auditoria guarda códigos e contagens; nunca a mensagem nem a resposta.
- Continuar uma conversa depende de a versão instalada do `muse-assistant` aceitar isso; se não aceitar, o Jarbas avisa, e a opção "Conversa atual do Muse" continua funcionando.

## Perguntas frequentes

**O Muse foi testado de verdade?** A ponte foi testada com um programa falso que imita o `muse-assistant`, não com uma conta real do Muse.

**O Muse pode usar o Jarbas?** Não. O Jarbas não abre nenhuma porta para a internet.

**Cancelei a espera. A mensagem foi enviada?** Pode ter sido: o Jarbas encerra o programa, mas o Muse pode já ter recebido o texto.
