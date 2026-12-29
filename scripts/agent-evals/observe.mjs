// Turns a transcript and the sandbox's command log into the facts the checks use.

// Failures caused by how the command was started, not by the code under test.
const setupError = /Command "[^"]+" not found|ERR_PNPM_\w+|EBADDEVENGINES|unexpected argument '[^']+' found|ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|Cannot find (?:module|package) '[^']+'|[\w-]+: (?:command )?not found|^build-domain: dependencies are not installed/m;
const text = content => typeof content === 'string' ? content : (content ?? []).map(part => part.text ?? '').join('\n');

export function observe(events, log, read, status) {
  const calls = new Map();
  for (const event of events) for (const part of event.message?.content ?? []) {
    if (part.type === 'tool_use' && part.name === 'Bash')
      calls.set(part.id, { command: part.input.command ?? '', output: '' });
    if (part.type === 'tool_result' && calls.has(part.tool_use_id))
      calls.get(part.tool_use_id).output = text(part.content);
  }
  const list = [...calls.values()];
  const commands = log.split('\n').filter(Boolean).map(line => {
    const [, code, args] = line.split('\t');
    return { code: Number(code), args };
  });
  const result = events.findLast(event => event.type === 'result');
  return {
    calls: list, commands, read, status,
    setupErrors: list.map(call => call.output.match(setupError)?.[0]).filter(Boolean),
    answer: result?.result ?? '', finished: Boolean(result) && !result.is_error,
    models: Object.keys(result?.modelUsage ?? {}), seconds: Math.round((result?.duration_ms ?? 0) / 1000),
  };
}
