import type { TranscriptionProvider } from '@weave-in/transcribe';

export interface IssuedToken { provider: TranscriptionProvider; token: string }

export async function requestTranscriptionToken(signal?: AbortSignal): Promise<IssuedToken> {
  const timeout = AbortSignal.timeout(10_000);
  const response = await fetch('/api/transcription-token', {
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
    cache: 'no-store',
    credentials: 'same-origin',
  });
  if (response.status === 503) {
    const payload: unknown = await response.json().catch(() => null);
    const code = payload && typeof payload === 'object' && 'code' in payload ? payload.code : null;
    if (code === 'TOKEN_SERVICE_UNAVAILABLE') {
      throw new Error('Captions are unavailable right now. Talking and chat still work.');
    }
    throw new Error('Speech transcription is temporarily unavailable. Please try again.');
  }
  if (!response.ok) throw new Error('The meeting could not obtain a temporary transcription token.');
  const payload: unknown = await response.json();
  const record = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : null;
  const provider = record?.['provider'];
  const token = typeof record?.['token'] === 'string' ? record['token'].trim() : '';
  if ((provider !== 'gemini' && provider !== 'openai') || !token) {
    throw new Error('The meeting received an invalid token response.');
  }
  return { provider, token };
}

