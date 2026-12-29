// Stand-in for jarbasd in supervisor tests. Behaviour is chosen by FAKE_DAEMON_MODE; FAKE_DAEMON_DIR collects a log.
import fs from 'node:fs';
import path from 'node:path';

const mode = process.env.FAKE_DAEMON_MODE ?? 'ready';
const dir = process.env.FAKE_DAEMON_DIR;
const rec = (line) => {
  if (dir) fs.appendFileSync(path.join(dir, 'log.txt'), `${process.pid} ${line}\n`);
};
const out = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
const ready = () =>
  out({ type: 'ready', port: 4242, controlToken: `CTRL-${process.pid}`, readToken: `READ-${process.pid}`, nodeId: 'n1', pid: process.pid });

rec(`start ${JSON.stringify(process.argv.slice(2))}`);

const serve = ({ honourStdin }) => {
  ready();
  process.stdin.on('end', () => {
    rec('stdin-end');
    if (honourStdin) process.exit(0);
  });
  process.stdin.resume();
  setInterval(() => {}, 1000);
};

switch (mode) {
  case 'ready':
    process.stdout.write('not json\n');
    process.stderr.write('some log line\n');
    serve({ honourStdin: true });
    break;
  case 'hang':
    serve({ honourStdin: false });
    break;
  case 'already_running':
    out({ type: 'already_running', pid: 999 });
    process.exit(3);
    break;
  case 'already_running_silent':
    process.exit(3);
    break;
  case 'crash':
    ready();
    setTimeout(() => process.exit(1), 30);
    break;
  case 'crash-once': {
    const marker = path.join(dir, 'crashed-once');
    if (!fs.existsSync(marker)) {
      fs.writeFileSync(marker, '1');
      ready();
      setTimeout(() => process.exit(1), 30);
    } else serve({ honourStdin: true });
    break;
  }
  case 'error':
    out({ type: 'error', message: 'bad args' });
    process.exit(2);
    break;
  case 'error-linger':
    out({ type: 'error', message: 'bad args' });
    setInterval(() => {}, 1000);
    break;
  case 'already-once': {
    const marker = path.join(dir, 'already-once');
    if (!fs.existsSync(marker)) {
      fs.writeFileSync(marker, '1');
      out({ type: 'already_running', pid: 999 });
      process.exit(3);
    } else serve({ honourStdin: true });
    break;
  }
  case 'silent':
    setInterval(() => {}, 1000);
    break;
  default:
    process.exit(9);
}
