import 'reflect-metadata';
import { MetadataScanner, ModulesContainer } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { before } from '@nestjs/swagger/plugin';
import { Buffer } from 'node:buffer';
import { generateKeyPairSync } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import process from 'node:process';
import { format, resolveConfig } from 'prettier';
import ts from 'typescript';

const output = resolve('dist/openapi');
const require = createRequire(import.meta.url);
const errorSchema = { $ref: '#/components/schemas/HttpError' };
const string = { type: 'string' };
const refreshExample = Buffer.alloc(32, 'example').toString('base64url');

function compileControllers() {
  const report = (diagnostic) => {
    throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
  };
  const config = ts.getParsedCommandLineOfConfigFile(
    'tsconfig.build.json',
    { outDir: output },
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: report,
    },
  );
  if (!config) throw new Error('Could not read the build configuration');
  if (config.errors.length) report(config.errors[0]);
  const program = ts.createProgram(config.fileNames, config.options);
  const emit = program.emit(undefined, undefined, undefined, false, {
    before: [
      before(
        {
          dtoFileNameSuffix: ['-dto.ts', 'pagination.ts', 'checkout-controller.ts'],
          controllerFileNameSuffix: [],
          classValidatorShim: true,
        },
        program,
      ),
    ],
  });
  const errors = [...ts.getPreEmitDiagnostics(program), ...emit.diagnostics];
  if (errors.length) report(errors[0]);
}

function controllerAccess(app, publicRouteKey, rolesKey) {
  const methods = new MetadataScanner();
  const access = new Map();
  for (const module of app.get(ModulesContainer).values()) {
    for (const { metatype } of module.controllers.values()) {
      const prototype = metatype.prototype;
      for (const method of methods.getAllMethodNames(prototype)) {
        const handler = prototype[method];
        const find = (key) =>
          Reflect.getMetadata(key, handler) ?? Reflect.getMetadata(key, metatype);
        access.set(`${metatype.name}.${method}`, {
          public: find(publicRouteKey),
          roles: find(rolesKey),
        });
      }
    }
  }
  return access;
}

function errorResponse(description) {
  return { description, content: { 'application/json': { schema: errorSchema } } };
}

function documentAccess(document, access, prefix) {
  document.components.schemas.HttpError = {
    type: 'object',
    required: ['statusCode', 'error', 'message', 'details', 'path', 'timestamp', 'correlationId'],
    properties: {
      statusCode: { type: 'integer' },
      code: string,
      error: string,
      message: string,
      details: {
        nullable: true,
        description: 'Additional error information or validation messages.',
      },
      path: string,
      timestamp: { ...string, format: 'date-time' },
      correlationId: string,
    },
  };

  for (const [path, item] of Object.entries(document.paths)) {
    for (const operation of Object.values(item)) {
      const route = access.get(operation.operationId);
      if (!route) throw new Error(`Could not resolve ${operation.operationId} to its controller`);
      if (!route.public) {
        operation.security = [{ accessToken: [] }];
        if (route.roles?.length) operation['x-roles'] = route.roles;
        operation.responses['401'] = errorResponse(
          'Missing or invalid access token, or membership changed.',
        );
        operation.responses['403'] = errorResponse(
          'Inactive account, suspended organization, expired grant, or insufficient permission.',
        );
        if (path.includes('{'))
          operation.responses['404'] = errorResponse('Resource unavailable in the current scope.');
      }
      if (!path.startsWith(`/${prefix}/`)) continue;
      operation.responses['400'] ??= errorResponse('Invalid input.');
      operation.responses['403'] ??= errorResponse('Origin or requested action is forbidden.');
      operation.responses['429'] = {
        ...errorResponse('Request limit exceeded.'),
        headers: {
          'Retry-After': {
            schema: { type: 'integer' },
            description: 'Seconds until another request is allowed.',
          },
        },
      };
      operation.responses['503'] = errorResponse('The request rate limiter is unavailable.');
    }
  }
}

function authExamples(document, prefix, cookie, cookiePath) {
  const path = `/${prefix}/auth`;
  const login = document.paths[`${path}/login`].post;
  const refresh = document.paths[`${path}/refresh`].post;
  const logout = document.paths[`${path}/logout`].post;
  const credentials = {
    email: 'member@example.test',
    password: 'Example password for documentation',
  };
  login.requestBody.content['application/json'].examples = {
    web: { summary: 'Web sign-in', value: { ...credentials, client: 'web' } },
    mobile: { summary: 'Native mobile sign-in', value: { ...credentials, client: 'mobile' } },
  };

  for (const operation of [refresh, logout]) {
    operation.security = [{ refreshCookie: [] }, {}];
    operation.requestBody.required = false;
    operation.requestBody.content['application/json'].examples = {
      web: { summary: 'Web session using the cookie', value: { client: 'web' } },
      mobile: {
        summary: 'Native mobile session',
        value: { client: 'mobile', refreshToken: refreshExample },
      },
    };
  }

  for (const operation of [login, refresh, logout]) {
    operation.parameters ??= [];
    operation.parameters.push({
      in: 'header',
      name: 'Origin',
      schema: string,
      description:
        'Required for web requests and must match the configured origin allowlist. Native apps can omit it.',
    });
  }
  const cookieHeader = {
    description: `Web refresh cookie scoped to ${cookiePath}. Native clients receive the refresh token in JSON.`,
    schema: string,
    example: `${cookie}=${refreshExample}; Path=${cookiePath}; HttpOnly; Secure; SameSite=None`,
  };
  for (const operation of [login, refresh]) {
    const required = ['accessToken'];
    const accessToken = { ...string, description: 'RS256 bearer access token.' };
    operation.responses['200'] = {
      description: 'Session tokens issued.',
      headers: { 'Set-Cookie': cookieHeader },
      content: {
        'application/json': {
          schema: {
            oneOf: [
              {
                type: 'object',
                required,
                additionalProperties: false,
                properties: { accessToken },
              },
              {
                type: 'object',
                required: [...required, 'refreshToken'],
                additionalProperties: false,
                properties: { accessToken, refreshToken: string },
              },
            ],
          },
          examples: {
            web: { value: { accessToken: 'eyJhbGciOiJSUzI1NiJ9.example.signature' } },
            mobile: {
              value: {
                accessToken: 'eyJhbGciOiJSUzI1NiJ9.example.signature',
                refreshToken: refreshExample,
              },
            },
          },
        },
      },
    };
  }
  login.responses['401'] = errorResponse('Invalid email or password.');
  refresh.responses['401'] = errorResponse('Invalid, expired, or reused refresh token.');
  logout.responses['204'].headers = {
    'Set-Cookie': { ...cookieHeader, description: 'Clears the web refresh cookie.' },
  };
  document.paths[`${path}/forgot-password`].post.requestBody = {
    required: true,
    content: { 'application/json': { schema: { $ref: '#/components/schemas/EmailDto' } } },
  };
}

function documentOtherCredentials(document, prefix) {
  const path = `/${prefix}`;
  for (const operation of [
    document.paths[`${path}/checkout`].post,
    document.paths[`${path}/checkout/{registrationRequestId}`].get,
    document.paths[`${path}/subscription-recovery/{id}`].get,
    document.paths[`${path}/subscription-recovery/{id}/checkout`].post,
  ]) {
    operation.security = [{ checkoutCredential: [] }];
    operation.responses['401'] = errorResponse(
      'Missing, expired, or invalid checkout or recovery credential.',
    );
  }
  document.paths[`${path}/invoices/{id}/receipt.pdf`].get.responses['200'] = {
    description: 'Receipt PDF.',
    content: { 'application/pdf': { schema: { ...string, format: 'binary' } } },
  };
  document.paths['/health'].get.responses['503'] = errorResponse(
    'Database or Redis health check failed.',
  );
  document.paths['/metrics'].get.responses['200'] = {
    description: 'Prometheus metrics.',
    content: { 'text/plain': { schema: string } },
  };
}

async function generate() {
  if (process.env.NODE_ENV === 'production')
    throw new Error('Generate OpenAPI in a local development environment');
  compileControllers();

  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  Object.assign(process.env, {
    JWT_PUBLIC_KEY: publicKey.export({ type: 'spki', format: 'pem' }),
    JWT_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    CORS_ORIGIN: 'http://localhost:5173',
    DATABASE_URL: 'postgresql://127.0.0.1:1/identity',
    REDIS_URL: 'redis://127.0.0.1:1',
    RABBITMQ_URL: 'amqp://127.0.0.1:1',
    RABBITMQ_TLS: 'false',
    API_RATE_LIMIT_PER_MINUTE: '120',
    TRUST_PROXY: '',
  });

  const { createApp } = require(resolve(output, 'main.js'));
  const { publicRouteKey, rolesKey } = require(resolve(output, 'shared/auth-decorators.js'));
  const { apiPrefix } = require(resolve(output, 'environment.js'));
  const { refreshCookie, refreshCookiePath } = require(resolve(output, 'auth/auth-controller.js'));
  const { EmailDto } = require(resolve(output, 'auth/auth-dto.js'));
  const app = await createApp({ logger: false });
  try {
    const config = new DocumentBuilder()
      .setTitle('Facility Maintenance Identity API')
      .setVersion('1.0.0')
      .addBearerAuth({ bearerFormat: 'JWT' }, 'accessToken')
      .addBearerAuth(
        { description: 'Short-lived credential issued after verification.' },
        'checkoutCredential',
      )
      .addCookieAuth(refreshCookie, undefined, 'refreshCookie')
      .build();
    const document = SwaggerModule.createDocument(app, config, {
      operationIdFactory: (controller, method) => `${controller}.${method}`,
      extraModels: [EmailDto],
    });
    documentAccess(document, controllerAccess(app, publicRouteKey, rolesKey), apiPrefix);
    authExamples(document, apiPrefix, refreshCookie, refreshCookiePath);
    documentOtherCredentials(document, apiPrefix);
    await mkdir('docs', { recursive: true });
    const file = 'docs/openapi.json';
    const style = await resolveConfig(file);
    await writeFile(file, await format(JSON.stringify(document), { ...style, filepath: file }));
    process.stdout.write(
      `Wrote docs/openapi.json with ${Object.keys(document.paths).length} paths\n`,
    );
  } finally {
    await app.close();
  }
}

await generate();
