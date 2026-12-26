export const sessionUnavailable = (status: string): boolean =>
  status === 'ended' || status === 'archived';
