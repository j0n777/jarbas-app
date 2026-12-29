---
id: pareamento
titulo: Pareamento com o Jarbas
resumo: Quando o Jarbas já está rodando (aberto por outro app ou pelo console), o app pede um código de 6 dígitos mostrado numa notificação do sistema.
apelidos:
  - parear
  - código de pareamento
  - código de 6 dígitos
  - parear com o jarbas
  - pareamento bloqueado
  - cliente pareado
  - notificação do windows
onde: Diálogo "Parear com o Jarbas" (aparece sozinho quando necessário)
quem: [interface]
cobre:
  - dialogo:pairing
  - tela:Aviso de pareamento
---

## O que é

O daemon do Jarbas controla as sessões. Quando o app abre e o daemon já estava rodando (iniciado por outro app ou pelo console), o app precisa de autorização para controlá-lo: o pareamento. Um código de 6 dígitos aparece numa notificação do Windows (ou do macOS).

## Como usar por voz

Pareamento nunca é feito por voz.

## Como usar pela interface

1. O diálogo "Parear com o Jarbas" aparece sozinho e já pede um código.
2. Leia o código de 6 números na notificação do sistema. Se ela não aparecer, abra "Não apareceu?": verifique as notificações do Windows (Assistente de Foco) e clique em "Gerar novo código".
3. Digite o código no campo "Código de pareamento" e clique em **Parear** (ou Enter). O código vale por 2 minutos; se expirar, gere outro.

Quando um cliente é pareado, o sistema mostra uma notificação e a ilha avisa: "Um cliente foi pareado com o Jarbas agora. Se não foi você, feche o Jarbas e reinicie." O botão "Entendi" dispensa o aviso.

## Limites e segurança

Digite o código só nessa janela do app, nunca num terminal ou chat. Depois de várias tentativas erradas o pareamento bloqueia por alguns minutos ("Espere e gere um novo código"); com excesso de tentativas pode ficar desativado até o Jarbas reiniciar, e então é preciso fechar o Jarbas que está rodando (console ou outro app). O alerta de pareamento é detecção, não prevenção.

## Perguntas frequentes

**Não vejo o código.** Verifique as notificações do Windows e o Assistente de Foco; se preciso, "Gerar novo código".

**"Código inválido ou expirado".** Confira os 6 dígitos ou gere outro; o código dura 2 minutos.

**"Pareamento bloqueado".** Muitas tentativas erradas: espere alguns minutos e gere um novo código.

**Apareceu o aviso "Um cliente foi pareado" e não fui eu.** Feche o Jarbas e reinicie.
