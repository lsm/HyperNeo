type AdoptedVoiceDraft = { sessionId: string; draft: string };

export function neoVoiceAdoption(input: {
  sessionId: string;
  daemonDraft: string | undefined;
  adopted: AdoptedVoiceDraft | null;
  composer: string;
}): { adopt: string } | null {
  const { sessionId, daemonDraft, adopted, composer } = input;
  const draft = daemonDraft?.trim();
  if (!draft || composer.trim() !== '') return null;
  if (adopted?.sessionId === sessionId && adopted.draft === draft) return null;
  return { adopt: draft };
}

export function neoVoiceClearExpected(input: {
  enabled: boolean;
  sessionId: string | null;
  adopted: AdoptedVoiceDraft | null;
  composer: string;
}): string | null {
  const { enabled, sessionId, adopted, composer } = input;
  if (!enabled || !sessionId || adopted?.sessionId !== sessionId) return null;
  return composer.trim() === '' ? adopted.draft : null;
}
