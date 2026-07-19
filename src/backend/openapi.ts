/**
 * OpenAPI 3.0 schema + Swagger UI 注册
 *
 * 由 server.ts 调用：fastify.register(swagger, { ... }) + fastify.register(swaggerUi, ...)。
 * /docs 暴露静态 UI；/docs/json 暴露原始 spec。
 *
 * 注意：仅 task 4 涉及 endpoints（health/ready/metrics + cards list/detail），
 * 后续 task（5–8 / 11–12）会追加 /api/v1/scripts/* 与 /api/v1/audit/events 的 schema。
 */

import type { FastifyInstance } from 'fastify';
import fastifySwagger from '@fastify/swagger';
import fastifySwaggerUi from '@fastify/swagger-ui';

export async function registerOpenApi(app: FastifyInstance): Promise<void> {
  await app.register(fastifySwagger, {
    openapi: {
      openapi: '3.0.3',
      info: {
        title: 'Controversy Drug Consult Script Workbench API',
        description:
          '面向门诊 / 记忆门诊医生的离线脚手架 API。L0 离线部署，不接入 HIS/EMR/医保实时接口。',
        version: '0.1.0',
      },
      servers: [{ url: 'http://127.0.0.1:3000', description: 'Local BFF' }],
      tags: [
        { name: 'health', description: 'Liveness / readiness / metrics' },
        { name: 'cards', description: 'Fact card version library' },
      ],
      components: {
        schemas: {
          FactCardPayload: {
            type: 'object',
            required: [
              'drug_name',
              'indication',
              'mmse_required',
              'mri_monitoring',
              'adverse_events',
              'monthly_cost_usd_estimate',
              'alternative_drug',
              'disclaimer',
            ],
            properties: {
              drug_name: { type: 'string' },
              indication: { type: 'string' },
              mmse_required: {
                type: 'object',
                required: ['min', 'max'],
                properties: {
                  min: { type: 'integer', minimum: 0, maximum: 30 },
                  max: { type: 'integer', minimum: 0, maximum: 30 },
                },
              },
              mri_monitoring: {
                type: 'object',
                required: ['frequency'],
                properties: {
                  frequency: { type: 'string' },
                  interval_weeks: { type: 'integer', minimum: 1 },
                },
              },
              adverse_events: {
                type: 'object',
                required: ['aria_e', 'aria_h', 'other'],
                properties: {
                  aria_e: { type: 'string' },
                  aria_h: { type: 'string' },
                  other: { type: 'array', items: { type: 'string' } },
                },
              },
              monthly_cost_usd_estimate: { type: 'number', minimum: 0 },
              alternative_drug: { type: 'string' },
              disclaimer: { type: 'string' },
            },
          },
          FactCard: {
            type: 'object',
            required: [
              'drug_id',
              'version',
              'fda_label_url',
              'cms_ncd_url',
              'fda_status',
              'cms_status',
              'payload',
              'updated_at',
              'ttl_days',
              'isExpired',
            ],
            properties: {
              drug_id: { type: 'string' },
              version: { type: 'integer', minimum: 1 },
              fda_label_url: { type: 'string', format: 'uri' },
              cms_ncd_url: { type: 'string', format: 'uri' },
              fda_status: {
                type: 'string',
                enum: ['accelerated_approval', 'approved', 'withdrawn'],
              },
              cms_status: {
                type: 'string',
                enum: ['covered_with_conditions', 'not_covered', 'local_only'],
              },
              payload: { $ref: '#/components/schemas/FactCardPayload' },
              updated_at: { type: 'string', format: 'date-time' },
              ttl_days: { type: 'integer', minimum: 1 },
              isExpired: { type: 'boolean' },
            },
          },
          CardListResponse: {
            type: 'object',
            required: ['count', 'cards'],
            properties: {
              count: { type: 'integer', minimum: 0 },
              cards: {
                type: 'array',
                items: { $ref: '#/components/schemas/FactCard' },
              },
            },
          },
          ErrorResponse: {
            type: 'object',
            required: ['error'],
            properties: {
              error: { type: 'string' },
              message: { type: 'string' },
            },
          },
        },
        securitySchemes: {
          ApiKeyHeader: {
            type: 'apiKey',
            in: 'header',
            name: 'X-API-Key',
          },
        },
      },
    },
  });

  await app.register(fastifySwaggerUi, {
    routePrefix: '/docs',
    uiConfig: {
      docExpansion: 'list',
      deepLinking: true,
    },
    staticCSP: true,
  });
}