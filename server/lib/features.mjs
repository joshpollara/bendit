// Features that are built but switched off. With Picnic off the server never
// signs in to Picnic, so its routes, background jobs and assistant tools stay
// idle. The client has its own switch in src/lib/features.ts; turn both on
// together.
export const PICNIC_ENABLED = false;
