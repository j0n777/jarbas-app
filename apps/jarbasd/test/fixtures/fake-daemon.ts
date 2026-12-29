import { FakeAdapterFactory } from '@jarbas/core/testing';
import { runCli } from '../../src/cli';

const factory = new FakeAdapterFactory({ echo: true });
// Test knobs for process-policy tests (never set outside tests).
if (process.env.JARBAS_TEST_HANG_STOP === '1') {
  const create = factory.create.bind(factory);
  factory.create = (info) => {
    const adapter = create(info);
    adapter.stop = () => new Promise<void>(() => {});
    return adapter;
  };
}

await runCli({ pty: factory });

if (process.env.JARBAS_TEST_STRAY_REJECTION === '1') {
  void Promise.reject(new Error('stray rejection (test)'));
}
