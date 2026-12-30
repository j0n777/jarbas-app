import { utilityProcess } from 'electron';
import { childEnv } from './runner';
import type { AsrChild } from './tinyasr';

/** The fast engine's process: Electron's utilityProcess (its own memory, killable), with the sanitized environment. */
export function spawnTinyAsr(script: string): AsrChild {
  const child = utilityProcess.fork(script, [], { serviceName: 'Jarbas TinyASR', stdio: 'ignore', env: childEnv() });
  return {
    post: (m) => child.postMessage(m),
    kill: () => void child.kill(),
    on: (message, exit) => {
      child.on('message', message);
      child.once('exit', exit);
    },
  };
}
