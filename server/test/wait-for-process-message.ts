import type { ChildProcess } from 'node:child_process';

export function waitForProcessMessage(child: ChildProcess, expected: string) {
  return new Promise<void>((resolve, reject) => {
    function onMessage(message: unknown) {
      if (message !== expected) return;
      cleanup();
      resolve();
    }
    function onExit(code: number | null) {
      cleanup();
      reject(new Error(`Server exited before ${expected}: ${code}`));
    }
    function cleanup() {
      child.off('message', onMessage);
      child.off('exit', onExit);
    }
    child.on('message', onMessage);
    child.once('exit', onExit);
  });
}
