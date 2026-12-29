/** The native confirmation texts of the camera (PT-BR), kept here so they can be tested. */

const CAMERA_DETAIL =
  'A câmera fica ligada até você desligar, com um aviso visível. Por padrão nenhuma imagem é guardada nem enviada: tudo é analisado neste computador. O Jarbas só percebe quando você chega ou sai (os horários ficam no registro de auditoria) e três gestos de mão.';

/** Turning the camera ON; when "olhar pela câmera" is already saved as on, say so (it comes back with the camera). */
export function cameraConfirmDetail(lookIsOn: boolean): string {
  return lookIsOn ? `${CAMERA_DETAIL} Atenção: "olhar pela câmera" também está ligado: quando você pedir, uma imagem vai para o provedor de IA.` : CAMERA_DETAIL;
}

/** Turning "Deixar o Jarbas olhar pela câmera" ON. Truthful about where the image goes and where it stays. */
export function lookConfirmDetail(): string {
  return 'Quando você pedir para o Jarbas olhar, UMA imagem da câmera é enviada ao provedor de IA do cérebro, junto com a conversa. O Jarbas não guarda a imagem: ela passa a fazer parte da conversa do cérebro, que fica no histórico do Claude Code neste computador e vai para o provedor de IA. Só acontece quando você pede, no máximo algumas vezes por minuto, e o Jarbas avisa na tela a cada olhada. Isso só vale para o cérebro Claude; você desliga esta chave quando quiser.';
}
