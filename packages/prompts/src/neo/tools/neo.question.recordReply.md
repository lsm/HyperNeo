---
id: neo.question.recordReply
---
Record a clear answer in a human reply to an open card. Use the card's questionId and the id from its quoted human-message. For a choice use the exact option text or valid option texts. For yes/no use yes or no. Omit answer on a stored reply-only card or a choice routed to a worker, so the daemon records the human's words. If the daemon requires a button, ask the human to press it. After success, echo the returned answer and exact words in the human's language.
