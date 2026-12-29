import { createPtyFactory, type PtyPreset } from '@jarbas/adapter-pty';
import { runCli } from '../../src/cli';

// An interactive echo: prompt, then `eco:<line>` for every line typed.
const ECHO_SCRIPT = [
  "process.stdout.write('pid='+process.pid+' pronto>');",
  "let buf='';",
  "process.stdin.on('data',(d)=>{buf+=String(d);let i;while((i=buf.search(/\\r|\\n/))>=0){const line=buf.slice(0,i);buf=buf.slice(i+1);if(line)process.stdout.write('eco:'+line+'\\r\\n');}});",
  'setInterval(()=>{},1000);',
].join('');

const testNodePreset: PtyPreset = {
  id: 'node-echo',
  command: process.execPath,
  args: () => ['-e', ECHO_SCRIPT],
  envAllow: [],
};

await runCli({ pty: createPtyFactory([testNodePreset]) });
