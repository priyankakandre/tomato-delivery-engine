export function buildOpenApiDocument() {
  return {
    openapi: '3.1.0',
    info: {
      title: 'Tomato Real-Time Delivery Dispatch API',
      version: '1.0.0',
      description:
        'High-concurrency delivery dispatch backend with idempotent order creation, strict order state machine, geohash spatial location store, async dispatch queue with atomic offer locking, live SSE & WebSocket tracking with ETA, HMAC-signed payment webhooks, and grounded AI support.',
    },
    servers: [{ url: '/', description: 'Current deployment' }],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
        },
      },
      schemas: {
        ErrorEnvelope: {
          type: 'object',
          properties: {
            error: {
              type: 'object',
              properties: {
                code: { type: 'string' },
                message: { type: 'string' },
                details: { type: 'object' },
                request_id: { type: 'string' },
              },
              required: ['code', 'message', 'request_id'],
            },
          },
        },
        Order: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            status: {
              type: 'string',
              enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
            },
            total: { type: 'number' },
            payment_status: { type: 'string', enum: ['PENDING', 'SUCCEEDED', 'FAILED'] },
            customer_id: { type: 'string' },
            restaurant_id: { type: 'string' },
            assigned_rider_id: { type: ['string', 'null'] },
            batch_id: { type: ['string', 'null'] },
            surge_multiplier: { type: 'number' },
            eta_minutes: { type: ['number', 'null'] },
            pickup_location: {
              type: 'object',
              properties: { lat: { type: 'number' }, lng: { type: 'number' } },
            },
            dropoff_location: {
              type: 'object',
              properties: { lat: { type: 'number' }, lng: { type: 'number' } },
            },
          },
          required: ['id', 'status', 'total'],
        },
      },
    },
    paths: {
      '/health': {
        get: {
          summary: 'Health & runtime stats',
          responses: { '200': { description: 'Service is healthy' } },
        },
      },
      '/api/auth/register': {
        post: {
          summary: 'Register a customer, restaurant, rider, or admin actor',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['email', 'password', 'role'],
                  properties: {
                    email: { type: 'string' },
                    password: { type: 'string' },
                    role: { type: 'string', enum: ['customer', 'restaurant', 'rider', 'admin'] },
                    name: { type: 'string' },
                    capacity: { type: 'integer', default: 2 },
                  },
                },
              },
            },
          },
          responses: { '201': { description: 'Registered actor and JWT token' } },
        },
      },
      '/api/auth/login': {
        post: {
          summary: 'Login and obtain JWT',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['email', 'password'],
                  properties: { email: { type: 'string' }, password: { type: 'string' } },
                },
              },
            },
          },
          responses: { '200': { description: 'Authenticated JWT token' } },
        },
      },
      '/api/eval/actors': {
        post: {
          summary: 'Test hook: mint actors & JWT tokens (requires ENABLE_EVAL_HOOKS=true)',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    riders: { type: 'integer' },
                    restaurants: { type: 'integer' },
                    customers: { type: 'integer' },
                    near: {
                      type: 'object',
                      properties: { lat: { type: 'number' }, lng: { type: 'number' } },
                    },
                    rider_capacity: { type: 'integer', default: 2 },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Minted actor IDs, tokens, and rider capacities',
            },
            '403': { description: 'Eval hook disabled' },
          },
        },
      },
      '/api/orders': {
        get: {
          summary: 'List orders visible to authenticated actor',
          security: [{ bearerAuth: [] }],
          responses: { '200': { description: 'Order list' } },
        },
        post: {
          summary: 'Create an order idempotently',
          security: [{ bearerAuth: [] }],
          parameters: [
            {
              name: 'Idempotency-Key',
              in: 'header',
              required: true,
              schema: { type: 'string' },
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['restaurant_id'],
                  properties: {
                    restaurant_id: { type: 'string' },
                    items: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: {
                          name: { type: 'string' },
                          price: { type: 'number' },
                          quantity: { type: 'integer' },
                        },
                      },
                    },
                    total: { type: 'number' },
                    pickup_location: {
                      type: 'object',
                      properties: { lat: { type: 'number' }, lng: { type: 'number' } },
                    },
                    dropoff_location: {
                      type: 'object',
                      properties: { lat: { type: 'number' }, lng: { type: 'number' } },
                    },
                    apply_surge: { type: 'boolean' },
                  },
                },
              },
            },
          },
          responses: {
            '201': { description: 'Created order' },
            '200': { description: 'Replayed idempotent order' },
            '409': { description: 'Idempotency key conflict' },
          },
        },
      },
      '/api/orders/{id}': {
        get: {
          summary: 'Get order details & timeline',
          security: [{ bearerAuth: [] }],
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': {
              description: 'Order JSON',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } },
            },
          },
        },
      },
      '/api/orders/{id}/status': {
        post: {
          summary: 'Transition order state machine (PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED / CANCELLED)',
          security: [{ bearerAuth: [] }],
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['status'],
                  properties: {
                    status: {
                      type: 'string',
                      enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
                    },
                    reason: { type: 'string' },
                  },
                },
              },
            },
          },
          responses: {
            '200': { description: 'Updated order' },
            '409': { description: 'Illegal transition or payment required' },
          },
        },
      },
      '/api/orders/{id}/track': {
        get: {
          summary: 'Real-time order tracking via SSE (WebSocket also available at /ws/orders/{id}/track)',
          security: [{ bearerAuth: [] }],
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'token', in: 'query', required: false, schema: { type: 'string' } },
          ],
          responses: { '200': { description: 'text/event-stream with snapshot, location, status, ETA events' } },
        },
      },
      '/api/riders/{id}': {
        get: {
          summary: 'Get rider presence, capacity, active load, and last beacon',
          security: [{ bearerAuth: [] }],
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: 'Rider status' } },
        },
      },
      '/api/riders/nearby': {
        get: {
          summary: 'Query nearest online riders around lat/lng',
          security: [{ bearerAuth: [] }],
          parameters: [
            { name: 'lat', in: 'query', required: true, schema: { type: 'number' } },
            { name: 'lng', in: 'query', required: true, schema: { type: 'number' } },
            { name: 'radius_km', in: 'query', required: false, schema: { type: 'number', default: 5 } },
          ],
          responses: { '200': { description: 'Nearby online riders sorted by distance' } },
        },
      },
      '/api/riders/{id}/location': {
        post: {
          summary: 'Ingest high-frequency rider GPS location ping',
          security: [{ bearerAuth: [] }],
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['lat', 'lng'],
                  properties: {
                    lat: { type: 'number' },
                    lng: { type: 'number' },
                    heading: { type: 'number' },
                    speed_kmh: { type: 'number' },
                  },
                },
              },
            },
          },
          responses: { '200': { description: 'Ping ingested and live tracking ETA updated' } },
        },
      },
      '/api/riders/{id}/offers': {
        get: {
          summary: 'List active dispatch offers for a rider',
          security: [{ bearerAuth: [] }],
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: 'Pending offers containing offer_id and order_id' } },
        },
      },
      '/api/riders/{id}/offers/{offerId}/accept': {
        post: {
          summary: 'Atomically accept a dispatch offer (enforces 30s expiry, single-rider lock, and rider capacity)',
          security: [{ bearerAuth: [] }],
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'offerId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: {
            '200': { description: 'Offer accepted and order assigned' },
            '409': { description: 'Offer expired, order already assigned, rider offline, or capacity full' },
          },
        },
      },
      '/api/riders/{id}/offers/{offerId}/reject': {
        post: {
          summary: 'Reject a pending offer and trigger immediate re-dispatch',
          security: [{ bearerAuth: [] }],
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'offerId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: { '200': { description: 'Offer rejected' } },
        },
      },
      '/api/payments/webhook': {
        post: {
          summary: 'Signed payment webhook (HMAC-SHA256 + timestamp replay protection + idempotency)',
          parameters: [
            {
              name: 'X-Signature',
              in: 'header',
              required: true,
              schema: { type: 'string', example: 't=1700000000,v1=deadbeef...' },
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['id', 'type', 'data'],
                  properties: {
                    id: { type: 'string' },
                    type: { type: 'string', example: 'payment.succeeded' },
                    data: {
                      type: 'object',
                      required: ['order_id', 'amount'],
                      properties: {
                        order_id: { type: 'string' },
                        amount: { type: 'number' },
                      },
                    },
                  },
                },
              },
            },
          },
          responses: {
            '200': { description: 'Webhook processed or idempotently skipped' },
            '401': { description: 'Missing, forged, or expired signature' },
            '422': { description: 'Amount mismatch' },
          },
        },
      },
      '/api/support/ask': {
        post: {
          summary: 'Grounded AI support answering order status and delay reasons via live tool calls',
          security: [{ bearerAuth: [] }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['order_id', 'question'],
                  properties: {
                    order_id: { type: 'string' },
                    question: { type: 'string' },
                  },
                },
              },
            },
          },
          responses: { '200': { description: 'Grounded answer, delay classification, and tool call trace' } },
        },
      },
      '/api/ops/delays': {
        get: {
          summary: 'Classified delay reasons across all active orders (admin/restaurant)',
          security: [{ bearerAuth: [] }],
          responses: { '200': { description: 'Delay summary' } },
        },
      },
      '/api/ops/metrics': {
        get: {
          summary: 'Live dispatch metrics, surge status, queue depth, and double-assignment audit',
          security: [{ bearerAuth: [] }],
          responses: { '200': { description: 'Operational metrics' } },
        },
      },
    },
  };
}
