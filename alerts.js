// Rules shared by the page and the notification service, so both agree on what means "shelter".
export const SHELTER = ['Tornado Warning', 'Extreme Wind Warning', 'Shelter In Place Warning'];

export const endOf = a => Date.parse(a.ends || a.expires);

export const isLive = a => a.status === 'Actual' && a.messageType !== 'Cancel' && !(endOf(a) < Date.now());
