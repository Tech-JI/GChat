import { StringDecoder } from 'node:string_decoder';
import type { ChildProcess } from 'node:child_process';

const events = ['issuer_ready', 'idp_ready', 'wallet_ready', 'worker_ready', 'request_rejected',
  'provider_error', 'expiration_retry', 'expiration_batch', 'runtime_warning', 'process_failed',
  'diagnostic_suppressed'] as const;
export type DiagnosticEvent = typeof events[number];

export function diagnostic(event: DiagnosticEvent) {
  process.stderr.write(`${JSON.stringify({ event })}\n`);
}

// Reconstruct records instead of redacting arbitrary text. No untrusted fields survive.
export function safeDiagnostic(line: string): string {
  try {
    const value = JSON.parse(line);
    if (value && events.includes(value.event) && Object.keys(value).length === 1)
      return `${JSON.stringify({ event: value.event })}\n`;
  } catch { /* Unknown output is suppressed, never echoed. */ }
  return '{"event":"diagnostic_suppressed"}\n';
}

export function diagnosticEnvironment(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { ...process.env, ...extra, DEBUG: '', NODE_DEBUG: '', NODE_DEBUG_NATIVE: '', NODE_OPTIONS: '', NODE_ENV: 'production' };
}

export function captureDiagnostics(child: ChildProcess, emit: (line: string) => void) {
  for (const stream of [child.stdout, child.stderr]) {
    if (!stream) continue;
    const sink = diagnosticSink(emit);
    stream.on('data', chunk => sink.write(chunk));
    stream.on('end', () => sink.end());
  }
}

export function diagnosticSink(emit: (line: string) => void) {
  const decoder = new StringDecoder('utf8');
  let pending = '', overflow = false;
  function consume(text: string) {
    for (const character of text) {
      if (character === '\n') {
        emit(overflow ? safeDiagnostic('') : safeDiagnostic(pending));
        pending = ''; overflow = false;
      } else if (!overflow) {
        if (pending.length === 1024) { pending = ''; overflow = true; }
        else pending += character;
      }
    }
  }
  return {
    write(chunk: Buffer | string) { consume(typeof chunk === 'string' ? chunk : decoder.write(chunk)); },
    end() {
      consume(decoder.end());
      if (pending || overflow) emit(safeDiagnostic(''));
      pending = ''; overflow = false;
    },
  };
}
