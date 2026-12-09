export const NEO_TURN_OVERDUE = 'neo_turn_overdue:';
export const neoTurnOverdueCause = (todoId: string) => `${NEO_TURN_OVERDUE}${todoId}`;
export const NEO_ASK_TURN_OVERDUE = 'neo_ask_turn_overdue:';
export const neoAskTurnOverdueCause = (askId: string) => `${NEO_ASK_TURN_OVERDUE}${askId}`;
export const NEO_AUTOMATIC_RETRIES = 2;

export const neoStartRetryDue = (retries: number) => retries < NEO_AUTOMATIC_RETRIES;
