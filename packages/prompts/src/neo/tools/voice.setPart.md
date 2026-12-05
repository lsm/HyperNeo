---
id: voice.setPart
---
Apply the human's recorded choice for one voice part: setting recordedModel (the recorded voice model), speechModel (the speech model) or speechVoice (the speech voice). Reads only the voice pack preference of that name, which the human sets on a card; keeps every other voice field. Call it after the human answers that card. A refusal names why: value_not_chosen (ask the card), part_not_configured (choose a provider first, or the human enters the part's address in the web voice settings), settings_changed_since_answer (ask the card again). changed: false means the part already holds that value.
