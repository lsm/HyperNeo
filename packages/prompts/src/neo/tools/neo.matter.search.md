---
id: neo.matter.search
---
Search work cards by text across matter titles, requests, outcomes, todo titles, states, next actions, reports, evidence and question text and answers. Returns pointer rows with matterId for attached work or questionId alone for a standalone card, plus the matched field, score and snippet. Use neo.matter.read for attached work and neo.question.get for standalone cards. Terms of three or more characters use substring matching, with titles ranked above status and next actions above reports. A single one- or two-character query uses literal matching across all fields, ordered by recency then id with fixed scores. Mixed queries search only terms of three or more characters.
