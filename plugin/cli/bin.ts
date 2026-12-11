// The obsync-cli executable: hands the real process to main (entry.ts) and
// turns its result into the exit code.
import { crashLine, installCrashHandlers } from './crash';
import { main } from './entry';

installCrashHandlers((t) => process.stderr.write(t), (code) => process.exit(code));

main({
  argv: process.argv.slice(2),
  env: process.env,
  version: process.version,
  out: (t) => process.stdout.write(t),
  err: (t) => process.stderr.write(t),
  onSignal: (sig, fn) => process.on(sig, fn),
  exit: (code) => process.exit(code),
}).then(
  (code) => {
    // Not process.exit(): output still buffered for a pipe would be lost. Whatever might
    // keep the process alive after that (a socket kept open for reuse) gets a second.
    process.exitCode = code;
    setTimeout(() => process.exit(code), 1000).unref();
  },
  (err: unknown) => {
    process.stderr.write(crashLine(err));
    process.exit(1);
  },
);
