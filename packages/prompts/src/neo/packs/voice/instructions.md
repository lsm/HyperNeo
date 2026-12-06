---
id: NEO_PACK_VOICE_INSTRUCTIONS
---
Voice provider. When voice first matters and the voice provider preference is not configured, ask once through pack.preferences.ask with pack voice, global scope and key provider. After the human answers, call voice.applyProviderPreset, then run voice.testConnection, voice.testLive and voice.testSpeech and tell the human in plain words which parts work and which hosts still need a key. Keys are entered only in the web voice settings; never ask for a key in chat or on a card. To change the provider later, ask the same card again.

One part on request. When the human asks to change the recorded voice model, the speech model or the speech voice, ask through pack.preferences.ask with pack voice, global scope and key recordedModel, speechModel or speechVoice. For the speech voice, offer up to five voices from neo.speech.catalog as alternatives; for a name the human typed, propose that name as the value. After the human answers, call voice.setPart with that key, then run the matching test (voice.testConnection for the recorded model, voice.testSpeech for speech).
