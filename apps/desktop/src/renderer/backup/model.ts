/** Pure helpers of the "Backup" dialog (Plan 3S-1): fixed PT-BR labels for codes, phases and the status line. */
import { type BackupCode, type BackupCounts, type BackupPhase, type BackupState, RESTORE_WORD } from '@jarbas/protocol';

export const BACKUP_CODE_LABEL: Record<BackupCode, string> = {
  busy: 'já há um backup ou uma restauração em andamento (ou o treino da palavra de ativação)',
  dest_forbidden: 'essa pasta não pode ser usada: escolha uma fora da pasta de dados, do perfil do app e do repositório',
  dest_unwritable: 'não foi possível escrever na pasta escolhida (ela existe? está acessível?)',
  snapshot_failed: 'o Jarbas não conseguiu copiar o banco (ele está conectado?)',
  copy_failed: 'falha ao copiar os arquivos',
  verify_failed: 'a conferência dos arquivos copiados falhou',
  manifest_invalid: 'a pasta não é um backup válido do Jarbas (manifest.json ausente, inválido ou alterado)',
  hash_mismatch: 'um arquivo do backup não confere com o manifest (alterado ou corrompido)',
  newer_version: 'backup de uma versão mais nova do Jarbas: atualize o app antes de restaurar',
  source_forbidden: 'essa pasta não pode ser restaurada: escolha uma fora da pasta de dados, do perfil do app e do repositório',
  daemon_unavailable: 'o Jarbas não está conectado',
  daemon_external: 'o Jarbas que está rodando não foi iniciado por este app: feche-o e tente de novo',
  stop_failed: 'não foi possível parar o Jarbas; nada foi alterado',
  swap_failed: 'falha ao trocar os arquivos; os dados anteriores foram recolocados',
  unexpected: 'erro inesperado',
  rollback_incomplete:
    'a restauração falhou e não pôde ser desfeita por completo: os seus arquivos atuais estão nas pastas de cópias antigas (restore-aside); não apague as cópias antigas',
};
export const PHASE_LABEL: Record<BackupPhase, string> = {
  snapshot: 'copiando o banco…',
  copy: 'copiando os arquivos…',
  verify: 'conferindo…',
  retention: 'apagando backups antigos…',
  validate: 'conferindo o backup…',
  stopping: 'parando o Jarbas…',
  swapping: 'trocando os dados…',
  starting: 'reiniciando o Jarbas…',
};
export const NO_STATE = 'Backup indisponível: o estado ainda não chegou.';
export const RESTORE_WARNING = 'Restaurar substitui os dados atuais do Jarbas pelos do backup. Os dados atuais ficam guardados como cópias antigas até você apagá-las.';
/** Shown before "Apagar cópias antigas" goes out after a `rollback_incomplete` (the second click sends confirm: true). */
export const ASIDE_DANGER =
  'Atenção: a última restauração não pôde ser desfeita por completo, e essas cópias são os seus arquivos atuais. Apagá-las perde esses dados de vez. Copie as pastas restore-aside para outro lugar antes, se quiser guardá-los.';

/** Shown before a plain "Apagar cópias antigas" goes out (the second real click sends it). */
export const ASIDE_CONFIRM = 'As cópias antigas guardadas pelas restaurações anteriores serão apagadas de vez.';
/** The confirmation screen: the live sessions the restore ends (0: nothing shown). */
export const activeSessionsLabel = (n: number): string => (n === 1 ? '1 sessão ativa será encerrada' : `${n} sessões ativas serão encerradas`);

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1).replace('.', ',')} KB`;
  return `${(n / (1024 * 1024)).toFixed(1).replace('.', ',')} MB`;
}
const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;
export const countsLabel = (c: BackupCounts): string => `${plural(c.sessions, 'sessão', 'sessões')} · ${plural(c.tasks, 'tarefa', 'tarefas')} · ${plural(c.memories, 'memória', 'memórias')}`;
const when = (ts: number): string => new Date(ts).toLocaleString('pt-BR');

/** Nothing is running and the last backup or restore did not work. */
export const lastFailed = (b: BackupState): boolean => b.busy === undefined && (b.lastBackup?.ok === false || b.lastRestore?.ok === false);

/** The status line: what is running now, else the last outcomes. */
export function backupStatus(b: BackupState): string {
  if (b.busy !== undefined) return `${b.busy === 'backup' ? 'backup' : 'restauração'} em andamento: ${b.phase !== undefined ? PHASE_LABEL[b.phase] : '…'}`;
  const parts: string[] = [];
  // a failure the error message below already explains is not explained twice
  const why = (code: BackupCode): string => (code === b.error ? '' : `: ${BACKUP_CODE_LABEL[code]}`);
  const lb = b.lastBackup;
  if (lb) parts.push(lb.ok ? `último backup: ${when(lb.at)} (${plural(lb.files ?? 0, 'arquivo', 'arquivos')}, ${formatBytes(lb.bytes ?? 0)})` : `último backup falhou${why(lb.code ?? 'unexpected')}`);
  const lr = b.lastRestore;
  if (lr) parts.push(lr.ok ? `restaurado em ${when(lr.at)}` : `restauração falhou${why(lr.code ?? 'unexpected')}`);
  return parts.length > 0 ? parts.join(' · ') : 'nenhum backup ainda';
}

/** The asides hold the user's current files (a failed restore whose undo did not finish): deleting needs the second click. */
export const asidesAreCurrent = (b: BackupState): boolean => b.lastRestore?.code === 'rollback_incomplete';

export const wordMatches = (w: string): boolean => w.trim().toLowerCase() === RESTORE_WORD;
