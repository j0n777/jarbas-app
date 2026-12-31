/* A small local emoji list with PT-BR search words (the first one is the accessible name). No dependency. */
const RAW = `
📁 pasta arquivos;🗂️ fichario organizar;📦 caixa outras pacote;📌 fixado alfinete;⭐ estrela favorito;🔥 fogo urgente;✨ brilho novo;💡 ideia lampada;🎯 alvo meta foco;🚀 foguete lancamento deploy
🤖 robo bot jarbas ia;🧠 cerebro inteligencia memoria;💬 conversa chat mensagem;🗣️ voz falar;🎙️ microfone gravacao;🔊 som audio alto;🎧 fone musica ouvir;🎵 musica nota;🎬 claquete video trailer filme;🎥 camera filmadora
📷 foto camera imagem;🖼️ quadro imagem arte;🎨 paleta design cor;✏️ lapis editar escrever;📝 nota rascunho texto;📄 documento pagina;📚 livros estudo docs;📖 livro leitura manual;🔖 marcador etiqueta;🗒️ bloco anotacoes
🛒 carrinho checkout compra loja;🛍️ sacolas loja venda;💰 dinheiro saco financeiro;💳 cartao pagamento;💵 nota dolar preco;🏦 banco;📈 grafico alta crescimento;📉 grafico queda;📊 graficos relatorio dados;🧾 recibo fatura nota fiscal
🐛 bug inseto erro;🐞 joaninha defeito;🔧 chave conserto ajuste;🔨 martelo construir build;⚙️ engrenagem configuracao;🛠️ ferramentas manutencao;🧰 caixa de ferramentas;🧪 teste experimento;🔬 microscopio pesquisa analise;🔍 lupa busca procurar
💻 computador notebook codigo;🖥️ monitor desktop tela;📱 celular mobile app;⌨️ teclado digitar;🖱️ mouse clique;💾 disquete salvar backup;🗄️ arquivo banco de dados;🌐 internet web site;🔗 link corrente;📡 antena rede sinal
☁️ nuvem cloud;🐳 baleia docker container;🐍 cobra python;🦀 caranguejo rust;☕ cafe java;⚡ raio rapido desempenho;🔒 cadeado seguranca privado;🔑 chave senha acesso;🛡️ escudo protecao;🚨 sirene alerta incidente
✅ certo pronto feito;❌ errado cancelado;⚠️ aviso atencao;❓ pergunta duvida;❗ importante;⏳ ampulheta espera pendente;⏰ relogio alarme rotina;📅 calendario data agenda;🔁 repetir ciclo;♻️ reciclar refatorar
🏠 casa inicio home;🏢 predio empresa trabalho;🏭 fabrica producao;🏗️ obra construcao arquitetura;🌍 mundo mapa global;🗺️ mapa plano;✈️ aviao viagem;🚗 carro;🚚 caminhao entrega frete;⚓ ancora fixo
👤 pessoa usuario perfil;👥 pessoas time equipe;🤝 aperto de mao parceria cliente;📣 megafone marketing anuncio;📢 alto falante divulgar;📧 email correio;📨 envelope enviar;📞 telefone ligacao;🔔 sino notificacao;🗳️ urna votacao
🎮 controle jogo game;🕹️ joystick arcade;🏆 trofeu vitoria;🥇 medalha primeiro;🎓 formatura curso aula;🧩 peca quebra cabeca plugin;🎁 presente oferta;🎉 festa comemorar;❤️ coracao amor saude;💪 forca treino
🌱 broto semente novo projeto;🌳 arvore;🌵 cacto;🌸 flor;☀️ sol dia;🌙 lua noite;🌧️ chuva;❄️ neve frio;🌊 onda mar;⛰️ montanha
🐶 cachorro;🐱 gato;🦊 raposa;🦉 coruja sabedoria;🐝 abelha;🐢 tartaruga lento;🦄 unicornio;🐙 polvo github;🍕 pizza comida;🍎 maca fruta
⚖️ balanca justica juridico;🏥 hospital medico;💊 remedio saude;🧘 meditacao calma;✝️ cruz fe igreja;📰 jornal noticia;🧹 vassoura limpeza;🗑️ lixeira apagar;🔮 bola de cristal previsao;🧭 bussola direcao guia
`;

export interface EmojiEntry {
  emoji: string;
  words: string;
}

export const EMOJIS: readonly EmojiEntry[] = RAW.split(/[;\n]/)
  .map((s) => s.trim())
  .filter(Boolean)
  .map((s) => ({ emoji: s.slice(0, s.indexOf(' ')), words: s.slice(s.indexOf(' ') + 1) }));
