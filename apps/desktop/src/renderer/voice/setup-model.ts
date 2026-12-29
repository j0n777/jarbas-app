/** The voice assistant's fixed PT-BR labels (Plan 3B.1): codes from main, never main's text. */
import type { SetupErrorCode, SetupPhrase, SetupResult, SetupStep, SetupTrainStep } from '@jarbas/protocol';

export const STEP_ORDER: readonly SetupStep[] = ['engines', 'mic', 'record', 'train', 'test'];
export const STEP_TITLE: Record<SetupStep, string> = {
  engines: 'Motores',
  mic: 'Microfone',
  record: 'Gravar a sua voz (opcional)',
  train: 'Retreinar a palavra',
  test: 'Testar',
};
export const TRAIN_STEP_LABEL: Record<SetupTrainStep, string> = {
  prepare: 'preparando o ambiente',
  fetch: 'conferindo os arquivos',
  generate: 'gerando amostras',
  train: 'treinando',
  evaluate: 'medindo',
  verify: 'verificando',
};
/** The phrase of a clip (an enum from main) as it is shown. */
export const PHRASE_LABEL: Record<SetupPhrase, string> = { Jarbas: '“Jarbas”', 'ei Jarbas': '“ei Jarbas”' };
export const SETUP_ERROR_LABEL: Record<SetupErrorCode, string> = {
  record_unavailable: 'gravação indisponível: ligue a voz, tire o mudo e espere o Jarbas parar de ouvir',
  record_failed: 'a gravação falhou; tente de novo',
  record_silent: 'nada foi gravado (muito baixo); tente de novo mais perto do microfone',
  disk_failed: 'não foi possível salvar o clipe',
  too_few_clips: 'grave pelo menos 12 clipes antes de retreinar',
  retrain_unavailable: 'retreino indisponível nesta instalação',
  env_missing: 'prepare o ambiente de treino primeiro',
  env_failed: 'a preparação do ambiente falhou (veja voice/wake/train.log na pasta de dados)',
  train_failed: 'o retreino falhou; o modelo anterior continua',
  train_timeout: 'o retreino passou de 90 minutos e foi interrompido; o modelo anterior continua',
  train_cancelled: 'retreino cancelado; o modelo anterior continua',
  train_interrupted: 'retreino não concluído (o app foi fechado); o modelo anterior continua',
  train_protocol: 'o retreino respondeu fora do formato esperado; o modelo anterior continua',
  verify_failed: 'o modelo novo não passou na verificação; o modelo anterior continua',
  model_invalid: 'o arquivo do modelo novo não conferiu; o modelo anterior continua',
};
export const MODEL_KIND_LABEL: Record<'repo' | 'user', string> = { repo: 'padrão (vozes sintéticas)', user: 'treinado com a sua voz' };

/** 0.93 → "93,0 %". */
export function formatPercent(v: number): string {
  return `${(v * 100).toFixed(1).replace('.', ',')} %`;
}

/** The last retraining as the user reads it (numbers of the synthetic test set; null = not measured). */
export function resultLines(r: SetupResult): string[] {
  const fph = r.falsePerHour === null ? 'não medido' : `${r.falsePerHour.toFixed(1).replace('.', ',')} por hora`;
  return [
    `Detecção (amostras sintéticas): ${r.detection === null ? 'não medida' : formatPercent(r.detection)}`,
    `Disparos falsos (sintéticos): ${fph}`,
    r.verified ? 'Verificação: passou; o modelo da sua voz está ativo' : 'Verificação: não passou; o modelo anterior continua',
    `${r.clips} gravações`,
  ];
}
