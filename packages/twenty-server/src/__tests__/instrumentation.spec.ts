import { execFile } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const SERVER_ROOT = join(__dirname, '../..');
const DIST_MAIN_PATH = join(SERVER_ROOT, 'dist/main.js');
const DIST_INSTRUMENT_PATH = join(SERVER_ROOT, 'dist/instrument.js');
const SRC_MAIN_PATH = join(SERVER_ROOT, 'src/main.ts');
const SRC_INSTRUMENT_PATH = join(SERVER_ROOT, 'src/instrument.ts');

const hasFreshDistBuild = () => {
  if (!existsSync(DIST_MAIN_PATH) || !existsSync(DIST_INSTRUMENT_PATH)) {
    return false;
  }

  const latestSourceMtimeMs = Math.max(
    statSync(SRC_MAIN_PATH).mtimeMs,
    statSync(SRC_INSTRUMENT_PATH).mtimeMs,
  );
  const oldestDistMtimeMs = Math.min(
    statSync(DIST_MAIN_PATH).mtimeMs,
    statSync(DIST_INSTRUMENT_PATH).mtimeMs,
  );

  return oldestDistMtimeMs >= latestSourceMtimeMs;
};

type InstrumentationProbeResult = {
  clickhouseSpans: string[];
  sentry: {
    initialized: boolean;
    dsn: string | null;
    environment: string | null;
    release: string | null;
    debug: boolean;
  };
  otel: {
    serviceName: string | null;
    collectorsCount: number;
    exporters: Array<string | null>;
    exportIntervalMillis: number | null;
    otlpUrl: string | null;
  };
};

// Sentry hooks Node's module loader, so each entry point needs a fresh process.
const PROBE_INSTRUMENTATION = `
const { writeFileSync } = require('node:fs');
const { createRequire, registerHooks } = require('node:module');
const { resolve } = require('node:path');

const [serverRoot, entryPath, outputPath, redirectRootModules] = process.argv.slice(1);
const serverRequire = createRequire(resolve(serverRoot, 'package.json'));

registerHooks({
  resolve(name, context, next) {
    if (
      name === './app.module' ||
      name === 'src/app.module' ||
      name === './queue-worker.module' ||
      name === 'src/queue-worker/queue-worker.module'
    ) {
      const { NestFactory } = serverRequire('@nestjs/core');
      NestFactory.create = NestFactory.createApplicationContext = () =>
        new Promise(() => {});

      if (redirectRootModules === 'true') {
        // Load just the ClickHouse branch of each root module without starting Nest.
        return next('src/database/clickhouse/clickhouse.module', context);
      }
    }

    return next(name, context);
  },
});

serverRequire(entryPath);

const Sentry = serverRequire('@sentry/node');
const { metrics } = serverRequire('@opentelemetry/api');
const clickhouseModulePath = serverRequire.resolve('@clickhouse/client');
// Use the client loaded by the entry point, never a first import from the test.
const { createClient } = serverRequire.cache[clickhouseModulePath].exports;
const client = createClient();
client.connection.insert = async () => ({ query_id: 'test' });

let clickhouseSpans = [];
const sentryClient = Sentry.getClient();

if (sentryClient) {
  const transport = sentryClient.getTransport();
  if (transport) {
    transport.send = async () => ({ statusCode: 200 });
  }

  Sentry.addEventProcessor((event) => {
    if (event.type === 'transaction') {
      const spans = (event.spans ?? []).filter(
        (span) => span.origin === 'auto.db.clickhouse',
      );
      clickhouseSpans = spans.map((span) => span.description);
    }

    return null;
  });
}

const sentryOptions = sentryClient?.getOptions();
const meterProvider = metrics.getMeterProvider();
const collectors = meterProvider?._sharedState?.metricCollectors ?? [];
const exporters = collectors.map(
  (collector) => collector?._metricReader?._exporter?.constructor?.name ?? null,
);
const exportIntervals = collectors.map(
  (collector) => collector?._metricReader?._exportInterval ?? null,
);
const otlpCollector = collectors.find(
  (collector) =>
    collector?._metricReader?._exporter?.constructor?.name ===
    'OTLPMetricExporter',
);
const otlpUrl =
  otlpCollector?._metricReader?._exporter?._delegate?._transport?._transport
    ?._parameters?.url ?? null;

Promise.resolve()
  .then(() =>
    Sentry.startSpan({ name: 'test' }, () =>
      client.insert({
        table: 'pageview',
        values: [{ id: 1 }],
        format: 'JSONEachRow',
      }),
    ),
  )
  .then(() => client.close())
  .then(() => (sentryClient ? Sentry.close(5000) : undefined))
  .then(() => {
    writeFileSync(
      outputPath,
      JSON.stringify({
        clickhouseSpans,
        sentry: {
          initialized: Boolean(sentryClient),
          dsn: sentryOptions?.dsn ?? null,
          environment: sentryOptions?.environment ?? null,
          release: sentryOptions?.release ?? null,
          debug: Boolean(sentryOptions?.debug),
        },
        otel: {
          serviceName:
            meterProvider?._sharedState?.resource?.attributes?.[
              'service.name'
            ] ?? null,
          collectorsCount: collectors.length,
          exporters,
          exportIntervalMillis: exportIntervals[0] ?? null,
          otlpUrl,
        },
      }),
    );
    process.exit(0);
  })
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
`;

const runProbe = async ({
  entryPath,
  cwd,
  env = {},
  useTsNode = true,
  redirectRootModules = true,
  timeoutMs = 40_000,
}: {
  entryPath: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  useTsNode?: boolean;
  redirectRootModules?: boolean;
  timeoutMs?: number;
}): Promise<InstrumentationProbeResult> => {
  const workDir = await mkdtemp(join(tmpdir(), 'twenty-instrumentation-'));
  const outputPath = join(workDir, 'result.json');

  try {
    const args = [
      ...(useTsNode
        ? ['-r', require.resolve('ts-node/register/transpile-only')]
        : []),
      '-e',
      PROBE_INSTRUMENTATION,
      SERVER_ROOT,
      entryPath,
      outputPath,
      String(redirectRootModules),
    ];

    await execFileAsync(process.execPath, args, {
      cwd: cwd ?? SERVER_ROOT,
      timeout: timeoutMs,
      env: {
        PATH: process.env.PATH,
        ...(useTsNode
          ? {
              TS_NODE_PROJECT: join(SERVER_ROOT, 'tsconfig.json'),
              TS_NODE_FILES: 'false',
            }
          : {}),
        ...env,
      },
    });

    return JSON.parse(
      await readFile(outputPath, 'utf8'),
    ) as InstrumentationProbeResult;
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
};

const withTempEnvDir = async (
  files: Record<string, string>,
  callback: (dir: string) => Promise<void>,
) => {
  const envDir = await mkdtemp(join(tmpdir(), 'twenty-dotenv-'));

  try {
    for (const [filename, content] of Object.entries(files)) {
      await writeFile(join(envDir, filename), content, 'utf8');
    }

    await callback(envDir);
  } finally {
    await rm(envDir, { recursive: true, force: true });
  }
};

describe('ClickHouse instrumentation', () => {
  it.each(['src/main', 'src/queue-worker/queue-worker'])(
    'traces the first sampled insert from %s',
    async (entryPoint) => {
      const result = await runProbe({
        entryPath: join(SERVER_ROOT, entryPoint),
        env: {
          NODE_ENV: 'test',
          EXCEPTION_HANDLER_DRIVER: 'SENTRY',
          SENTRY_DSN: 'http://test@localhost/1',
          SENTRY_TRACES_SAMPLE_RATE: '1',
          SENTRY_PROFILES_SAMPLE_RATE: '0',
        },
      });

      expect(result.clickhouseSpans).toEqual(['INSERT pageview']);
      expect(result.sentry.initialized).toBe(true);
      expect(result.sentry.dsn).toBe('http://test@localhost/1');
    },
    45_000,
  );

  it('loads Sentry, OpenTelemetry metrics, and ClickHouse tracing from .env', async () => {
    await withTempEnvDir(
      {
        '.env': [
          'NODE_ENV=development',
          'EXCEPTION_HANDLER_DRIVER=SENTRY',
          'SENTRY_DSN=http://dotenv@localhost/1',
          'SENTRY_ENVIRONMENT=from-dotenv',
          'APP_VERSION=2.77.0-dotenv',
          'SENTRY_TRACES_SAMPLE_RATE=1',
          'SENTRY_PROFILES_SAMPLE_RATE=0',
          'METER_DRIVER=console,opentelemetry',
          'METER_EXPORT_INTERVAL_MS=60000',
          'METER_TEMPORALITY=cumulative',
          'OTEL_SERVICE_NAME=twenty-from-dotenv',
          'OTLP_COLLECTOR_METRICS_ENDPOINT_URL=http://127.0.0.1:4318/v1/metrics',
        ].join('\n'),
      },
      async (envDir) => {
        const result = await runProbe({
          entryPath: join(SERVER_ROOT, 'src/main'),
          cwd: envDir,
        });

        expect(result).toEqual({
          clickhouseSpans: ['INSERT pageview'],
          sentry: {
            initialized: true,
            dsn: 'http://dotenv@localhost/1',
            environment: 'from-dotenv',
            release: '2.77.0-dotenv',
            debug: true,
          },
          otel: {
            serviceName: 'twenty-from-dotenv',
            collectorsCount: 2,
            exporters: ['ConsoleMetricExporter', 'OTLPMetricExporter'],
            exportIntervalMillis: 60_000,
            otlpUrl: 'http://127.0.0.1:4318/v1/metrics',
          },
        });
      },
    );
  }, 45_000);

  it('loads .env.test instead of .env when NODE_ENV=test', async () => {
    await withTempEnvDir(
      {
        '.env': [
          'EXCEPTION_HANDLER_DRIVER=CONSOLE',
          'SENTRY_ENVIRONMENT=from-dotenv',
          'APP_VERSION=2.77.0-dotenv',
          'OTEL_SERVICE_NAME=twenty-from-dotenv',
        ].join('\n'),
        '.env.test': [
          'EXCEPTION_HANDLER_DRIVER=SENTRY',
          'SENTRY_DSN=http://dotenvtest@localhost/2',
          'SENTRY_ENVIRONMENT=from-dotenv-test',
          'APP_VERSION=2.77.0-test',
          'SENTRY_TRACES_SAMPLE_RATE=1',
          'SENTRY_PROFILES_SAMPLE_RATE=0',
          'METER_DRIVER=console',
          'METER_EXPORT_INTERVAL_MS=45000',
          'OTEL_SERVICE_NAME=twenty-from-dotenv-test',
        ].join('\n'),
      },
      async (envDir) => {
        const result = await runProbe({
          entryPath: join(SERVER_ROOT, 'src/main'),
          cwd: envDir,
          env: {
            NODE_ENV: 'test',
          },
        });

        expect(result).toEqual({
          clickhouseSpans: ['INSERT pageview'],
          sentry: {
            initialized: true,
            dsn: 'http://dotenvtest@localhost/2',
            environment: 'from-dotenv-test',
            release: '2.77.0-test',
            debug: false,
          },
          otel: {
            serviceName: 'twenty-from-dotenv-test',
            collectorsCount: 1,
            exporters: ['ConsoleMetricExporter'],
            exportIntervalMillis: 45_000,
            otlpUrl: null,
          },
        });
      },
    );
  }, 45_000);

  it('keeps explicit environment variables over .env values', async () => {
    await withTempEnvDir(
      {
        '.env': [
          'EXCEPTION_HANDLER_DRIVER=CONSOLE',
          'SENTRY_DSN=http://dotenv@localhost/1',
          'SENTRY_ENVIRONMENT=from-dotenv',
          'APP_VERSION=2.77.0-dotenv',
          'METER_DRIVER=console',
          'METER_EXPORT_INTERVAL_MS=60000',
          'OTEL_SERVICE_NAME=twenty-from-dotenv',
        ].join('\n'),
      },
      async (envDir) => {
        const result = await runProbe({
          entryPath: join(SERVER_ROOT, 'src/main'),
          cwd: envDir,
          env: {
            EXCEPTION_HANDLER_DRIVER: 'SENTRY',
            SENTRY_DSN: 'http://shell@localhost/9',
            SENTRY_ENVIRONMENT: 'from-shell',
            SENTRY_TRACES_SAMPLE_RATE: '1',
            SENTRY_PROFILES_SAMPLE_RATE: '0',
            OTEL_SERVICE_NAME: 'twenty-from-shell',
          },
        });

        expect(result).toEqual({
          clickhouseSpans: ['INSERT pageview'],
          sentry: {
            initialized: true,
            dsn: 'http://shell@localhost/9',
            environment: 'from-shell',
            release: '2.77.0-dotenv',
            debug: false,
          },
          otel: {
            serviceName: 'twenty-from-shell',
            collectorsCount: 1,
            exporters: ['ConsoleMetricExporter'],
            exportIntervalMillis: 60_000,
            otlpUrl: null,
          },
        });
      },
    );
  }, 45_000);

  it('starts cleanly when neither .env nor .env.test exists', async () => {
    await withTempEnvDir({}, async (envDir) => {
      const result = await runProbe({
        entryPath: join(SERVER_ROOT, 'src/main'),
        cwd: envDir,
      });

      expect(result).toEqual({
        clickhouseSpans: [],
        sentry: {
          initialized: false,
          dsn: null,
          environment: null,
          release: null,
          debug: false,
        },
        otel: {
          serviceName: 'twenty-server',
          collectorsCount: 0,
          exporters: [],
          exportIntervalMillis: null,
          otlpUrl: null,
        },
      });
    });
  }, 45_000);

  if (hasFreshDistBuild()) {
    it('initializes Sentry, OpenTelemetry metrics, and ClickHouse tracing from .env in compiled dist/main.js', async () => {
      await withTempEnvDir(
        {
          '.env': [
            'NODE_ENV=development',
            'EXCEPTION_HANDLER_DRIVER=SENTRY',
            'SENTRY_DSN=http://distdotenv@localhost/3',
            'SENTRY_ENVIRONMENT=from-dist-dotenv',
            'APP_VERSION=2.77.0-dist',
            'SENTRY_TRACES_SAMPLE_RATE=1',
            'SENTRY_PROFILES_SAMPLE_RATE=0',
            'METER_DRIVER=console,opentelemetry',
            'METER_EXPORT_INTERVAL_MS=60000',
            'METER_TEMPORALITY=cumulative',
            'OTEL_SERVICE_NAME=twenty-dist-dotenv',
            'OTLP_COLLECTOR_METRICS_ENDPOINT_URL=http://127.0.0.1:4318/v1/metrics',
          ].join('\n'),
        },
        async (envDir) => {
          const result = await runProbe({
            entryPath: DIST_MAIN_PATH,
            cwd: envDir,
            useTsNode: false,
            redirectRootModules: false,
            timeoutMs: 85_000,
          });

          expect(result).toEqual({
            clickhouseSpans: ['INSERT pageview'],
            sentry: {
              initialized: true,
              dsn: 'http://distdotenv@localhost/3',
              environment: 'from-dist-dotenv',
              release: '2.77.0-dist',
              debug: true,
            },
            otel: {
              serviceName: 'twenty-dist-dotenv',
              collectorsCount: 2,
              exporters: ['ConsoleMetricExporter', 'OTLPMetricExporter'],
              exportIntervalMillis: 60_000,
              otlpUrl: 'http://127.0.0.1:4318/v1/metrics',
            },
          });
        },
      );
    }, 90_000);
  }
});
