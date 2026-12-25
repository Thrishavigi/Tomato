// Shared JSON schemas: used for request validation AND the OpenAPI docs at /docs.

export const latLngSchema = {
  type: 'object',
  required: ['lat', 'lng'],
  properties: {
    lat: { type: 'number', minimum: -90, maximum: 90 },
    lng: { type: 'number', minimum: -180, maximum: 180 },
  },
} as const;

export const uuidParam = (...names: string[]) => ({
  type: 'object',
  required: names,
  properties: Object.fromEntries(names.map((n) => [n, { type: 'string', format: 'uuid' }])),
});

export const anyObject = { type: 'object', additionalProperties: true } as const;
