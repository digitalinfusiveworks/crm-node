import swaggerJsdoc from 'swagger-jsdoc';

const options: swaggerJsdoc.Options = {
  definition: {
    openapi: '3.0.0',
    info: {
      title: 'KeywordsFly CRM API',
      version: '1.0.0',
      description: 'Backend API for the KeywordsFly CRM SaaS platform.',
    },
    servers: [
      {
        url: `http://localhost:${process.env.PORT || 8000}`,
        description: 'Local development',
      },
    ],
    components: {
      securitySchemes: {
        BearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
          description: 'Enter the JWT token returned from /api/auth/verify-otp',
        },
      },
      schemas: {
        Error: {
          type: 'object',
          properties: {
            message: { type: 'string', example: 'Something went wrong' },
          },
        },
      },
    },
  },
  // Scan all route files for @swagger JSDoc comments
  apis: ['./src/routes/*.ts', './dist/routes/*.js'],
};

export const swaggerSpec = swaggerJsdoc(options);

/**
 * The API docs list every endpoint of a paid product, so they are not served from a production server
 * unless someone turns them on (ENABLE_API_DOCS=true). Everywhere else (dev, test) they stay on.
 */
export function apiDocsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (String(env.ENABLE_API_DOCS || '').toLowerCase() === 'true') return true;
  return env.NODE_ENV !== 'production';
}
