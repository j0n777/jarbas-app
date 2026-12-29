import type { VisionState } from '../../shared/vision-ipc';

/*
 * The camera indicator asks the Voz dialog to open on the Câmera tab. One flag in this renderer is enough (no wire
 * message): in system mode the dialog lives in another window and opens on Geral.
 */
let cameraTab = false;
export const requestCameraTab = (): void => void (cameraTab = true);
export const cameraTabRequested = (): boolean => cameraTab;
export const clearCameraTabRequest = (): void => void (cameraTab = false);

/**
 * "Visão (câmera)" in the Voz dialog: the opt-in switch (off by default), what it does in plain words, the model download
 * and the last error. Shows only what vision_state says (never an optimistic value). Every label is a fixed PT-BR text.
 */
export function VisionSection({ state, onSet, onSetLook, disabled }: { state: VisionState | undefined; onSet(enabled: boolean): void; onSetLook(enabled: boolean): void; disabled: boolean }) {
  const on = state?.enabled === true;
  const look = state?.look === true;
  const status = state === undefined || !on ? 'desligada' : state.download !== undefined ? `baixando modelos de visão… ${state.download.percent}%` : state.camera === 'on' ? 'câmera ligada' : 'ligando a câmera…';
  return (
    <fieldset className="jdlg-field jv-group" data-ui="vision" disabled={disabled}>
      <legend>Visão (câmera)</legend>
      <label className="jdlg-check">
        <input type="checkbox" checked={on} onChange={(e) => onSet(e.target.checked)} />
        Ligar câmera
      </label>
      <label className="jdlg-check">
        <input type="checkbox" checked={look} disabled={!on} onChange={(e) => onSetLook(e.target.checked)} data-ui="vision-look" />
        Deixar o Jarbas olhar pela câmera
      </label>
      <span className="jdlg-hint" data-ui="vision-look-hint">
        Uma imagem por pedido, só quando você pedir. O Jarbas não guarda a imagem: ela passa a fazer parte da conversa do cérebro, que fica no histórico do Claude Code neste computador e vai para o provedor de IA.
      </span>
      <span className="jdlg-hint" data-ui="vision-status">{`Estado: ${status}`}</span>
      {state?.download !== undefined && <progress className="jv-progress" max={100} value={state.download.percent} aria-valuenow={state.download.percent} aria-label="Progresso do download dos modelos de visão" />}
      {state?.error !== undefined && (
        <span className="jdlg-error" role="alert" data-ui="vision-error">
          {state.error}
        </span>
      )}
      <p className="jdlg-hint">
        Desligada por padrão. A detecção roda aqui e não guarda imagem. Imagem só sai com “olhar pela câmera”, quando você pedir. Gestos nunca confirmam pedido destrutivo.
      </p>
      <details className="jdlg-more">
        <summary>Como a câmera funciona</summary>
        <div className="jdlg-more-body">
          <p className="jdlg-hint">
            Desligada por padrão. Tudo roda nesta máquina: a detecção não guarda nem envia imagem, e a câmera só fica ligada enquanto esta chave estiver ligada; só a chave “olhar pela câmera” deixa uma imagem sair, e só quando você pedir.
            Ao ligar pela primeira vez, o Jarbas baixa dois modelos pequenos do Google (~8,6 MB) e confere o SHA-256 de cada um. Ele percebe quando você chega e sai
            (uma rotina “quando eu chegar” pode falar bom dia) e reconhece 3 gestos: palma aberta = calar, indicador para cima = ouvir, joinha = confirmar um pedido simples
            (nunca um pedido destrutivo: esses só pelo clique). Não identifica quem é a pessoa.
            O que fica gravado: o registro de auditoria guarda os horários de chegada e de saída, e o arquivo vision-settings.json guarda a última vez em que você foi visto
            (para medir a ausência); nenhuma imagem. Ao ligar, o sistema também pergunta uma vez em uma janela própria.
          </p>
        </div>
      </details>
    </fieldset>
  );
}
