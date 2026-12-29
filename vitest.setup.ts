import fs from 'node:fs';
import os from 'node:os';

// GitHub's Windows runners set TEMP to an 8.3 short path (C:\Users\RUNNER~1\…). Folders made there have two spellings, and the path
// locks fail closed (ask) on the short one: correct for the app, noise for the tests. They all start from the real path.
if (process.platform === 'win32') process.env.TEMP = process.env.TMP = fs.realpathSync.native(os.tmpdir());
