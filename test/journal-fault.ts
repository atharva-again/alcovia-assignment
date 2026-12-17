import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

// Inject once on the fresh server, not when that server restarts to replay the log.
const existingLog = process.env.ACTION_LOG_PATH && fs.existsSync(process.env.ACTION_LOG_PATH);
if (!existingLog && new URL(import.meta.url).search === '?partial') {
  const write = fs.writeFileSync;
  fs.writeFileSync = (file, data, options) => {
    if (typeof file === 'number' && typeof data === 'string') {
      fs.writeFileSync = write;
      syncBuiltinESMExports();
      write(file, data.slice(0, Math.floor(data.length / 2)), options);
      throw new Error('Injected partial journal write');
    }
    write(file, data, options);
  };
} else if (!existingLog) {
  const flush = fs.fsyncSync;
  fs.fsyncSync = () => {
    fs.fsyncSync = flush;
    syncBuiltinESMExports();
    throw new Error('Injected journal flush failure');
  };
}
syncBuiltinESMExports();
