---
id: voice.applyProviderPreset
---
Apply the human's recorded voice provider choice to the voice settings: fills recorded voice, live voice and speech from that provider's built-in preset and keeps keys and every other voice field. Takes no input. Call it after the human answers the voice provider card. A refusal names why: provider_not_chosen (ask the card), legacy_key_host_changed (the human saves the key per host in the web voice settings first), settings_changed_since_answer (ask the card again). changed: false means the parts already match.
